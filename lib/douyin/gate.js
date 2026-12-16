// 抖音写闸：KILL 总闸 + 日额度 + 动作锁 + 收据（S-09）。
//
// 为什么单独一个文件：抖音的写动作（点赞 / 评论 / 回复 / 收藏 / 分享 / 发布）
// 全都落在**同一个**浏览器 page 上（lib/browser/index.js 的 page() 直接返回
// ctx.pages()[0]），并发必然互相踩。这里把「能不能动手」的四件事收在一处：
//
//   1. KILL 文件       —— 存在即全停，**且必须在启动浏览器之前**判；
//   2. 日额度          —— 按 Asia/Shanghai 自然日计，超了直接拒，不排队；
//   3. 动作锁          —— 进程内 busy + 跨进程 lock 文件（stale 可夺）；
//   4. 收据            —— receipts.jsonl 每行一条，幂等键可回查。
//
// 两条纪律（规格书 S-09 第 5/6 条）：
//   · **失败不重试**：同一幂等键已有 failed/unknown 收据时，再次调用直接拒；
//   · **统一拒绝形状**：{ok:false, reason:'killed'|'quota'|'busy'|'gap'|'duplicate'|
//     'receipt-failed'|'receipt-unknown', ...}，模型只看 reason 就能说清为什么没发。
//
// 额度口径（2026-12-14 修正）：begin() 只**预占**（做额度检查 + 记最小间隔），
// **成功后 commit() 才真正扣**；失败/不明不扣额度但仍落收据 —— 否则「同一文件重复
// 调用被 duplicate 拒」也会把当天的发布额度扣光，真正的作品反而发不出去。
// 动作锁保证同一时刻只有一个写动作，所以「先检查、后扣」之间不会被别的动作插进来。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 写动作种类 → 额度键 / 默认日上限 / 最小间隔。数值定稿见规格书 S-09 第 2 条。
 *
 * `view` 是 S-21 新增的**非配额档**（「查看」不是写操作）：只受最小间隔与动作锁约束，
 * **不占日额度、不落收据、不碰 ledger.json** —— 落进写账本会污染额度统计。
 * 它的「上次查看时间」只存在本进程内存里（跨进程不继承），够 5 秒间隔用。
 */
export const DOUYIN_KINDS = {
  publish: { label: '发布作品', capKey: 'douyinPublishPerDay', defCap: 3, gapSec: 600 },
  comment: { label: '评论/回复', capKey: 'douyinCommentPerDay', defCap: 30, gapSec: 45 },
  like: { label: '点赞', capKey: 'douyinLikePerDay', defCap: 0, gapSec: 8 },
  fav: { label: '收藏', capKey: 'douyinFavPerDay', defCap: 0, gapSec: 8 },
  share: { label: '分享视频卡', capKey: 'douyinSharePerDay', defCap: 10, gapSec: 60 },
  // 私信正文发送（2026-12-15 新增）：默认 10 条/日、最小间隔 30 秒；
  // 间隔也能通过 douyinDmMinGapSec 调（gapKey）。额度仍按上海自然日。
  dm: { label: '私信发送', capKey: 'douyinDmPerDay', defCap: 10, gapSec: 30, gapKey: 'douyinDmMinGapSec' },
  // 关注/取关（2026-12-15 追加）：单独一档，不和 like 混；默认 30/日、30 秒间隔。
  follow: { label: '关注/取关', capKey: 'douyinFollowPerDay', defCap: 30, gapSec: 30, gapKey: 'douyinFollowMinGapSec' },
  // 删除评论（2026-12-15 追加，DIAG-delete §5）：不可逆的破坏性动作，单独一档；
  // 默认 10 条/日、最小间隔 30 秒（都可用下面两个设置键调整，0 = 不限）。
  commentDelete: { label: '删除评论', capKey: 'douyinCommentDeletePerDay', defCap: 10, gapSec: 30, gapKey: 'douyinCommentDeleteMinGapSec' },
  view: { label: '查看主页', capKey: null, defCap: 0, gapSec: 5, quota: false, receipt: false },
}

/** 点赞/收藏单次调用最多处理几条（护栏，不是额度）。硬上限 50，配置只能调小。 */
export const BATCH_MAX = 50

/** 跨进程锁超过这么久、或持有进程已不在，视为 stale 可夺。 */
const LOCK_STALE_MS = 5 * 60000

const DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const HOUR_FMT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hourCycle: 'h23' })

function partsOf(fmt, at) {
  const out = {}
  for (const part of fmt.formatToParts(new Date(at))) out[part.type] = part.value
  return out
}

/** 上海自然日，形如 `2026-12-13`。**不用**本地时区 —— 宿主可能跑在 UTC 的机器上。 */
export function shanghaiDay(at = Date.now()) {
  const p = partsOf(DATE_FMT, at)
  return `${p.year}-${p.month}-${p.day}`
}

/** 上海小时，`00`–`23`（只用于台账可读性，不设小时上限）。 */
export function shanghaiHour(at = Date.now()) {
  return partsOf(HOUR_FMT, at).hour
}

/** 下一个上海自然日 0 点（给 `resetAt` 用，人看得懂即可）。 */
export function nextResetAt(at = Date.now()) {
  return `${shanghaiDay(at + 86400000)}T00:00:00+08:00`
}

/** 互动类的幂等键：`kind:awemeId`。 */
export function interactionKey(kind, awemeId) {
  return `${String(kind ?? '')}:${String(awemeId ?? '').trim()}`
}

/**
 * 发布类的幂等键：`publish:<文件绝对路径>:<sha256 前 12 位>:<YYYY-MM-DD>`。
 * 同一天同一文件只发一次；文件内容变了（sha 变了）算另一件事。
 */
export function publishKey(file, sha256Hex, day = shanghaiDay()) {
  const sha12 = String(sha256Hex ?? '').slice(0, 12)
  return `publish:${String(file ?? '')}:${sha12}:${day}`
}

/** 进程内动作锁。**模块级**：同一进程里所有抖音写动作共用一把。 */
let running = null

/** 测试/排障用：当前有没有写动作在跑（返回副本，不给外部改）。 */
export function currentWrite() {
  return running ? { ...running } : null
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (error) {
    // EPERM = 进程在，只是没权限；ESRCH = 不在了。
    return error?.code === 'EPERM'
  }
}

/**
 * 创建写闸。`dir` 是状态目录（`$DSH_HOME/bridge-to-world-douyin/`），
 * `readSettings` 是插件的设置读取器（额度键从这里来，改设置立即生效）。
 */
export function createDouyinGate({ dir, logger, readSettings, now = () => Date.now() } = {}) {
  if (!dir) throw Error('抖音写闸缺少状态目录')

  const files = () => ({
    kill: join(dir, 'KILL'),
    ledger: join(dir, 'ledger.json'),
    receipts: join(dir, 'receipts.jsonl'),
    lock: join(dir, 'lock'),
  })

  function ensureDir() {
    mkdirSync(dir, { recursive: true })
  }

  // ── 1. KILL 总闸 ───────────────────────────────────────────────────────────
  //
  // 口径照参考实现：文件**坏了**按「没停」处理（不能因为一个坏文件把功能锁死），
  // 但要在日志里留一句，否则「写了 KILL 却还在发」会查不出来。
  function killState() {
    const file = files().kill
    if (!existsSync(file)) return { killed: false }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      return {
        killed: true,
        at: raw?.at ?? null,
        reason: String(raw?.reason ?? '').trim(),
      }
    } catch (error) {
      logger?.warn?.(`抖音 KILL 文件读不出来，按「没停」处理：${error?.message ?? error}`)
      return { killed: false, unreadable: true }
    }
  }

  // ── 2. 账本（日额度 + 上次动作时间）────────────────────────────────────────
  function emptyLedger(day) {
    return { version: 1, day, counts: {}, last: {}, hours: {} }
  }

  function readLedger() {
    const day = shanghaiDay(now())
    const file = files().ledger
    if (!existsSync(file)) return emptyLedger(day)
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (!raw || typeof raw !== 'object') throw Error('账本不是对象')
      const ledger = {
        version: 1,
        day: String(raw.day ?? day),
        counts: { ...(raw.counts ?? {}) },
        last: { ...(raw.last ?? {}) },
        hours: { ...(raw.hours ?? {}) },
      }
      // 跨日自动清零（额度按上海自然日）。
      return ledger.day === day ? ledger : emptyLedger(day)
    } catch (error) {
      // 坏了不能静默丢：改名留档，再新建一份。
      try {
        renameSync(file, `${file}.broken-${now()}`)
      } catch {
        /* 改名失败就只记日志 */
      }
      logger?.warn?.(`抖音写闸账本损坏，已改名保留并新建：${error?.message ?? error}`)
      return emptyLedger(day)
    }
  }

  function writeLedger(ledger) {
    ensureDir()
    const file = files().ledger
    const tmp = `${file}.${process.pid}.${now()}.tmp`
    writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  function caps() {
    const settings = readSettings?.() ?? {}
    const out = {}
    for (const [kind, def] of Object.entries(DOUYIN_KINDS)) {
      // 非配额档（view）没有 capKey：额度恒为 0 = 不限，也不出现在 status().caps 里。
      if (def.quota === false) {
        out[kind] = 0
        continue
      }
      const raw = Number(settings[def.capKey])
      out[kind] = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : def.defCap
    }
    const batch = Number(settings.douyinBatchMax)
    out.batchMax = Number.isFinite(batch) && batch > 0 ? Math.min(BATCH_MAX, Math.floor(batch)) : BATCH_MAX
    return out
  }

  /** 某个写动作的最短间隔（秒）：默认 def.gapSec；带 gapKey 的档可从设置改。 */
  function gapSecOf(kind, def = DOUYIN_KINDS[kind]) {
    if (!def) return 0
    if (!def.gapKey) return def.gapSec
    const settings = readSettings?.() ?? {}
    const raw = Number(settings[def.gapKey])
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : def.gapSec
  }

  // ── 3. 跨进程锁 ────────────────────────────────────────────────────────────
  function readLock() {
    try {
      return JSON.parse(readFileSync(files().lock, 'utf8'))
    } catch {
      return null
    }
  }

  function acquireLock(kind, key) {
    ensureDir()
    const file = files().lock
    const body = JSON.stringify({ pid: process.pid, at: now(), kind, key: String(key ?? '') })
    try {
      writeFileSync(file, body, { flag: 'wx' })
      return { ok: true }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return { ok: false, reason: 'lock-failed', 说: `抖音动作锁建不起来：${error?.message ?? error}` }
      }
    }
    // 已有锁：stale 双判据（pid 存活 + 时间）。
    const held = readLock()
    const ageMs = held?.at ? now() - Number(held.at) : Number.POSITIVE_INFINITY
    if (!held || !pidAlive(held.pid) || ageMs > LOCK_STALE_MS) {
      try {
        rmSync(file, { force: true })
        writeFileSync(file, body, { flag: 'wx' })
        logger?.warn?.(`抖音动作锁上一把已失效（pid=${held?.pid ?? '?'} 存活=${pidAlive(held?.pid)}），已接管`)
        return { ok: true, stole: true }
      } catch {
        return {
          ok: false,
          reason: 'busy',
          holder: held ?? null,
          说: `抖音写动作正被另一个进程占着（pid=${held?.pid ?? '?'}，${Math.round(ageMs / 1000)} 秒前），等它结束。`,
        }
      }
    }
    return {
      ok: false,
      reason: 'busy',
      holder: held,
      说: `抖音写动作正被另一个进程占着（pid=${held?.pid ?? '?'}，${Math.round(ageMs / 1000)} 秒前），等它结束。`,
    }
  }

  function releaseLock() {
    try {
      const held = readLock()
      if (!held || Number(held.pid) === process.pid) rmSync(files().lock, { force: true })
    } catch {
      /* 释放失败下次 stale 判定会接管 */
    }
  }

  // 非配额档（view）的「上次动作时间」：只在**本进程内存**里，不落 ledger.json。
  const viewLast = {}

  // ── 4. 收据 ────────────────────────────────────────────────────────────────
  function readReceiptLines() {
    const file = files().receipts
    if (!existsSync(file)) return []
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    const rows = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row && typeof row === 'object') rows.push(row)
      } catch {
        /* 单行坏了跳过，不因一行废掉整个台账 */
      }
    }
    return rows
  }

  function receipt(entry = {}) {
    const status = ['pending', 'ok', 'failed', 'unknown'].includes(String(entry.status))
      ? String(entry.status)
      : 'unknown'
    const row = {
      key: String(entry.key ?? ''),
      kind: String(entry.kind ?? ''),
      ...(entry.awemeId ? { awemeId: String(entry.awemeId) } : {}),
      ...(entry.text ? { text: String(entry.text).slice(0, 500) } : {}),
      ...(entry.file ? { file: String(entry.file) } : {}),
      status,
      at: now(),
      atIso: new Date(now()).toISOString(),
      day: shanghaiDay(now()),
      ...(entry.note ? { note: String(entry.note).slice(0, 300) } : {}),
    }
    // 非配额档（view）不落收据：写进写账本会污染「谁被做过写操作」的统计。
    if (DOUYIN_KINDS[String(row.kind)]?.receipt === false) {
      logger?.warn?.(`抖音收据：kind=${row.kind} 是非配额档，按口径不落盘（只在返回体里）`)
      return row
    }
    try {
      ensureDir()
      appendFileSync(files().receipts, `${JSON.stringify(row)}\n`, 'utf8')
    } catch (error) {
      logger?.warn?.(`抖音收据写不进去（${error?.message ?? error}），这条动作的留痕只在本轮返回体里`)
    }
    return row
  }

  /** 同一幂等键的最后一条收据（跨日不算：除发布外都不跨日继承）。 */
  function lastReceipt(key) {
    if (!key) return null
    const day = shanghaiDay(now())
    let found = null
    for (const row of readReceiptLines()) {
      if (String(row.key) !== String(key)) continue
      if (row.day && String(row.day) !== day) continue
      found = row
    }
    return found
  }

  /**
   * 幂等/失败查重。返回拒绝对象，或 `null`（可以动手）。
   * `unique: true` 时「已经成功过」也算重复（发布类必用；互动类不要用，
   * 否则「已经点过赞」会被当成重复，连 `already:true` 都回不去）。
   */
  function duplicate(key, { unique = false } = {}) {
    const row = lastReceipt(key)
    if (!row) return null
    if (row.status === 'failed') {
      return { ok: false, reason: 'receipt-failed', 说: '上次这个动作没成功，不会自动重来（抖音对连续失败敏感，先人工看一眼）。', receipt: row }
    }
    if (row.status === 'unknown') {
      return { ok: false, reason: 'receipt-unknown', 说: '上次这个动作结果不明，不会自动重来；先去网页上看一眼再决定。', receipt: row }
    }
    if (row.status === 'ok' && unique) {
      return { ok: false, reason: 'duplicate', 说: '同一件事今天已经成功做过一次，不重复做（幂等键相同）。', receipt: row }
    }
    return null
  }

  /**
   * 写前预检（只读、无副作用）：只查 KILL。
   *
   * 给「必须先开浏览器解析目标，才能算出幂等键」的动作（如 follow 的 awemeId/url 入口）
   * 在**启动浏览器之前**用：KILL 存在就直接拒，一次 page()/goto 都不发生。
   * 它不占锁、不记账、不查收据；之后的 begin() 仍会重查 KILL 并做额度 / 间隔 / 锁检查。
   */
  function preflight() {
    const kill = killState()
    if (kill.killed) {
      return {
        ok: false,
        reason: 'killed',
        kill,
        说: `抖音写动作已被 KILL 文件停用（原因：${kill.reason || '文件里没写原因'}）。删掉它才会恢复。`,
      }
    }
    return null
  }

  /**
   * 写动作入口：KILL → 进程内 busy → 额度 → 最小间隔 → 跨进程锁 → 预占。
   * 通过后**必须**在 finally 里调 `release()`，否则锁会一直挂到 stale。
   * 额度只在**成功**路径上通过 `commit()` 真正扣掉；没 commit 就 release = 失败不扣。
   */
  function begin({ kind, key, count = 1 } = {}) {
    const def = DOUYIN_KINDS[kind]
    if (!def) {
      return { ok: false, reason: 'kind-unknown', 说: `不知道这个写动作种类：${String(kind)}` }
    }
    const pre = preflight()
    if (pre) return pre
    if (running) {
      return {
        ok: false,
        reason: 'busy',
        holder: { ...running },
        说: `抖音写动作正在跑（${running.kind}${running.key ? `:${running.key}` : ''}），一次只做一个。`,
      }
    }
    // 非配额档（view）：**不读账本、不写账本、不占额度**，只受最小间隔 + 动作锁约束。
    const quotaKind = def.quota !== false
    const allCaps = caps()
    const cap = allCaps[kind]
    const ledger = quotaKind ? readLedger() : null
    const used = quotaKind ? Number(ledger.counts[kind] ?? 0) : 0
    const batch = Math.max(1, Math.min(BATCH_MAX, Math.floor(Number(count) || 1)))
    if (quotaKind && cap > 0 && used + batch > cap) {
      return {
        ok: false,
        reason: 'quota',
        kind,
        used,
        cap,
        resetAt: nextResetAt(now()),
        说: `今天${def.label}已经用了 ${used}/${cap}，不再做。明天 0 点（上海）恢复，或去设置里调额度。`,
      }
    }
    const lastAt = quotaKind ? Number(ledger.last[kind] ?? 0) : Number(viewLast[kind] ?? 0)
    if (lastAt > 0) {
      const waitedMs = now() - lastAt
      const gapSec = gapSecOf(kind, def)
      if (waitedMs < gapSec * 1000) {
        return {
          ok: false,
          reason: 'gap',
          kind,
          retryAfterSec: Math.ceil((gapSec * 1000 - waitedMs) / 1000),
          说: `距上次${def.label}才 ${Math.round(waitedMs / 1000)} 秒，最短要隔 ${gapSec} 秒（防连点被风控）。`,
        }
      }
    }
    const lock = acquireLock(kind, key)
    if (!lock.ok) return lock

    running = { kind, key: String(key ?? ''), at: now(), pid: process.pid }
    if (quotaKind) {
      // 预占只记「上次动作时间」（最小间隔用）：额度等 commit() 时才扣，
      // 失败/不明的调用不消耗额度，但照样受 gap 冷却约束（防失败重试把账号刷成风控）。
      ledger.last[kind] = now()
      try {
        writeLedger(ledger)
      } catch (error) {
        logger?.warn?.(`抖音写闸账本写不进去：${error?.message ?? error}`)
      }
    } else {
      viewLast[kind] = now()
    }

    let released = false
    return {
      ok: true,
      kind,
      key: String(key ?? ''),
      cap: quotaKind ? cap : 0,
      used,
      batchMax: allCaps.batchMax,
      /**
       * 成功确认：这一刻才真正扣额度（默认扣 begin 时预占的 count）。
       * 失败路径不要调用 —— 没 commit 就 release = 这次不消耗额度。
       * 非配额档（view）没有额度可扣，commit 是空操作（调用方误调也不会记账）。
       */
      commit(amount = batch) {
        if (!quotaKind) return
        const add = Math.max(0, Math.min(BATCH_MAX, Math.floor(Number(amount) || 0)))
        if (!add) return
        try {
          const next = readLedger()
          next.counts[kind] = Number(next.counts[kind] ?? 0) + add
          const hour = shanghaiHour(now())
          next.hours[hour] = Number(next.hours[hour] ?? 0) + add
          writeLedger(next)
        } catch (error) {
          logger?.warn?.(`抖音写闸额度没记上（动作已经做了）：${error?.message ?? error}`)
        }
      },
      release() {
        if (released) return
        released = true
        running = null
        releaseLock()
      },
    }
  }

  /** 只读状态：给 `action:'ledger'` 和排障用。 */
  function status() {
    const kill = killState()
    const ledger = readLedger()
    const allCaps = caps()
    const held = readLock()
    return {
      dir,
      killed: kill.killed,
      ...(kill.killed ? { killReason: kill.reason, killAt: kill.at } : {}),
      ...(kill.unreadable ? { killUnreadable: true } : {}),
      day: ledger.day,
      caps: {
        publish: allCaps.publish,
        comment: allCaps.comment,
        like: allCaps.like,
        fav: allCaps.fav,
        share: allCaps.share,
        dm: allCaps.dm,
        follow: allCaps.follow,
        commentDelete: allCaps.commentDelete,
        batchMax: allCaps.batchMax,
      },
      used: { ...ledger.counts },
      lastAt: { ...ledger.last },
      gaps: Object.fromEntries(Object.entries(DOUYIN_KINDS).map(([kind, def]) => [kind, gapSecOf(kind, def)])),
      running: running ? { ...running } : null,
      lock: held ?? null,
    }
  }

  /** 最近 N 条收据（新的在后）。 */
  function receipts(limit = 20) {
    const n = Math.max(1, Math.min(200, Number(limit) || 20))
    return readReceiptLines().slice(-n)
  }

  /**
   * 清理一条「失败 / 结果不明」的收据 —— 只为了解除同一个幂等键的挡路状态。
   *
   * 收据本来是只增不删的；这是唯一的、收得很窄的例外：
   *   · 只认该 key **最近一条**收据，且状态必须是 `failed` 或 `unknown`；
   *   · `ok` / `pending` 一律不给删；找不到这个键就明确报 `receipt-not-found`；
   *   · 一次只删一行，**没有批量/清空**的口子；
   *   · 只动 receipts.jsonl，不碰 ledger.json 的额度统计
   *     （额度记的是「今天做过几次」，不是「能不能重做」）。
   */
  function resetReceipt(key) {
    const want = String(key ?? '').trim()
    if (!want) {
      return { ok: false, reason: 'need-key', 说: 'reset 要带 key（action=ledger 里收据上的 key，形如 like:<作品id>）' }
    }
    const file = files().receipts
    if (!existsSync(file)) {
      return { ok: false, reason: 'receipt-not-found', key: want, 说: '还没有 receipts.jsonl（一次写动作都没跑过），没什么可清的' }
    }
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      return { ok: false, reason: 'receipt-unreadable', key: want, 说: `读不了 receipts.jsonl：${error?.message ?? error}` }
    }
    const lines = text.split('\n')
    let lastIndex = -1
    let lastRow = null
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      let row = null
      try {
        row = JSON.parse(lines[i])
      } catch {
        continue
      }
      if (row && typeof row === 'object' && String(row.key) === want) {
        lastIndex = i
        lastRow = row
      }
    }
    if (lastIndex < 0) {
      return { ok: false, reason: 'receipt-not-found', key: want, 说: `收据里没有这个键：${want}（key 要一字不差）` }
    }
    const status = String(lastRow?.status ?? '')
    if (status !== 'failed' && status !== 'unknown') {
      return {
        ok: false,
        reason: 'receipt-not-removable',
        key: want,
        status,
        说: `这个键最近一条收据是 ${status}，只有 failed / unknown 才允许清理（成功的收据不给删）。`,
      }
    }
    const kept = lines.slice(0, lastIndex).concat(lines.slice(lastIndex + 1))
    const tmp = `${file}.tmp`
    try {
      writeFileSync(tmp, kept.join('\n'), 'utf8')
      renameSync(tmp, file)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* 临时文件清不掉也不影响结论 */
      }
      return { ok: false, reason: 'receipt-write-failed', key: want, 说: `收据删了但没写回去：${error?.message ?? error}` }
    }
    return {
      ok: true,
      key: want,
      removed: {
        key: lastRow.key,
        kind: lastRow.kind ?? '',
        status,
        at: lastRow.at ?? 0,
        atIso: lastRow.atIso ?? '',
        note: lastRow.note ?? '',
      },
      remaining: kept.filter((line) => line.trim()).length,
      说: `已删掉这个键最近一条 ${status} 收据；同一个键的动作可以重新执行了（别的收据没动）。`,
    }
  }

  return { begin, duplicate, preflight, receipt, receipts, resetReceipt, status, killState, caps, shanghaiDay, nextResetAt }
}
