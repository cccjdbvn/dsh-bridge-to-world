// QQ 写闸：KILL 总闸 + 分池日额度 + 最小间隔 + 全局动作锁 + 收据（T-20261217-13）。
//
// 抖音写闸（lib/douyin/gate.js）管的是浏览器里的抖音写动作；QQ 侧这 7 类写
// （好友/群申请的同意/拒绝、删好友、改备注、改头像）都走 OneBot action，
// 语义跟抖音不同（收据同键 **ok 也挡重放**，KILL 文件 **存在即停**），所以单独一份，
// 不改抖音写闸的既有行为。
//
// 纪律：
//   1. KILL 文件存在即全停（`$DSH_HOME/bridge-to-world-qq/KILL`），**最先判**；
//   2. 按动作分池：request（四类申请共一池）/ friendDelete / remark / avatar，
//      每池日额度 + 最小间隔，`0 = 不限`；额度按 Asia/Shanghai 自然日；
//   3. 全局动作锁：同一时刻只做一个 QQ 写（进程内 + 跨进程 lock 文件）；
//   4. 收据：`receipts.jsonl` 一行一条；**同一个键无论上次是 ok / failed / unknown
//      都不重放**（QQ 写多半不可逆，比抖音互动更严格）；
//   5. 失败不重试：begin 后没 commit 就不扣额度，但 gap 冷却照记。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** QQ 写动作种类 → 额度键 / 默认日上限 / 最小间隔键 / 默认间隔（秒）。 */
export const QQ_KINDS = {
  // 好友/群申请的同意/拒绝共用一个池：四类申请处理合计 20 次/日、最小间隔 5 秒。
  request: {
    label: '好友/群申请处理',
    capKey: 'qqRequestPerDay',
    defCap: 20,
    gapKey: 'qqRequestMinGapSec',
    defGap: 5,
  },
  friendDelete: {
    label: '删除好友',
    capKey: 'qqFriendDeletePerDay',
    defCap: 5,
    gapKey: 'qqFriendDeleteMinGapSec',
    defGap: 60,
  },
  remark: {
    label: '改好友备注',
    capKey: 'qqRemarkPerDay',
    defCap: 30,
    gapKey: 'qqRemarkMinGapSec',
    defGap: 5,
  },
  avatar: {
    label: '改 QQ 头像',
    capKey: 'qqAvatarPerDay',
    defCap: 2,
    gapKey: 'qqAvatarMinGapSec',
    defGap: 600,
  },
}

/** 跨进程锁超过这么久、或持有进程已不在，视为 stale 可夺。 */
const LOCK_STALE_MS = 5 * 60000

const DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

function partsOf(fmt, at) {
  const out = {}
  for (const part of fmt.formatToParts(new Date(at))) out[part.type] = part.value
  return out
}

/** 上海自然日，形如 `2026-12-17`。**不用**本地时区 —— 宿主可能跑在 UTC 的机器上。 */
export function qqShanghaiDay(at = Date.now()) {
  const p = partsOf(DATE_FMT, at)
  return `${p.year}-${p.month}-${p.day}`
}

/** 下一个上海自然日 0 点（给 resetAt 用，人看得懂即可）。 */
export function qqNextResetAt(at = Date.now()) {
  return `${qqShanghaiDay(at + 86400000)}T00:00:00+08:00`
}

/** 进程内动作锁。**模块级**：同一进程里所有 QQ 写动作共用一把。 */
let running = null

/** 测试/排障用：当前有没有 QQ 写动作在跑（返回副本，不给外部改）。 */
export function currentQQWrite() {
  return running ? { ...running } : null
}

function pidAlive(pid) {
  const n = Number(pid)
  if (!Number.isFinite(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * 创建 QQ 写闸。`dir` 是状态目录（默认 `$DSH_HOME/bridge-to-world-qq/`），
 * `readSettings` 是插件的设置读取器（额度键从这里来，改设置立即生效）。
 */
export function createQQGate({ dir, logger, readSettings, now = () => Date.now() } = {}) {
  if (!dir) throw Error('QQ 写闸缺少状态目录')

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
  // QQ 侧口径比抖音严：**文件存在即拒**（不用先去解析它）。内容能解析就带上
  // reason / at 方便事后看；坏了也一样停 —— 宁可不做，也不要在写了 KILL 之后还动手。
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
    } catch {
      return { killed: true, at: null, reason: '', unreadable: true }
    }
  }

  // ── 2. 账本（日额度 + 上次动作时间）────────────────────────────────────────
  function emptyLedger(day) {
    return { version: 1, day, counts: {}, last: {} }
  }

  function readLedger() {
    const day = qqShanghaiDay(now())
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
      }
      return ledger.day === day ? ledger : emptyLedger(day)
    } catch (error) {
      try {
        renameSync(file, `${file}.broken-${now()}`)
      } catch {
        /* 改名失败就只记日志 */
      }
      logger?.warn?.(`QQ 写闸账本损坏，已改名保留并新建：${error?.message ?? error}`)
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
    for (const [kind, def] of Object.entries(QQ_KINDS)) {
      const raw = Number(settings[def.capKey])
      out[kind] = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : def.defCap
    }
    return out
  }

  function gapSecOf(kind, def = QQ_KINDS[kind]) {
    if (!def) return 0
    const settings = readSettings?.() ?? {}
    const raw = Number(settings[def.gapKey])
    return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : def.defGap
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
        return { ok: false, reason: 'lock-failed', 说: `QQ 动作锁建不起来：${error?.message ?? error}` }
      }
    }
    const held = readLock()
    const ageMs = held?.at ? now() - Number(held.at) : Number.POSITIVE_INFINITY
    if (!held || !pidAlive(held.pid) || ageMs > LOCK_STALE_MS) {
      try {
        rmSync(file, { force: true })
        writeFileSync(file, body, { flag: 'wx' })
        logger?.warn?.(`QQ 动作锁上一把已失效（pid=${held?.pid ?? '?'}），已接管`)
        return { ok: true, stole: true }
      } catch {
        return {
          ok: false,
          reason: 'busy',
          holder: held ?? null,
          说: `QQ 写动作正被另一个进程占着（pid=${held?.pid ?? '?'}），等它结束。`,
        }
      }
    }
    return {
      ok: false,
      reason: 'busy',
      holder: held,
      说: `QQ 写动作正被另一个进程占着（pid=${held?.pid ?? '?'}），等它结束。`,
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
        /* 单行坏了跳过 */
      }
    }
    return rows
  }

  function receipt(entry = {}) {
    const status = ['pending', 'ok', 'failed', 'unknown'].includes(String(entry.status))
      ? String(entry.status)
      : 'unknown'
    // 证据字段：能定位到哪个 flag / 哪个 QQ 号 / 哪个文件 / 哪条备注。
    const extras = {}
    for (const field of ['flag', 'userId', 'file', 'remark', 'action', 'verified']) {
      if (entry[field] === undefined || entry[field] === null || entry[field] === '') continue
      extras[field] = typeof entry[field] === 'boolean' ? entry[field] : String(entry[field]).slice(0, 500)
    }
    const row = {
      key: String(entry.key ?? ''),
      kind: String(entry.kind ?? ''),
      ...extras,
      status,
      at: now(),
      atIso: new Date(now()).toISOString(),
      day: qqShanghaiDay(now()),
      ...(entry.note ? { note: String(entry.note).slice(0, 300) } : {}),
    }
    try {
      ensureDir()
      appendFileSync(files().receipts, `${JSON.stringify(row)}\n`, 'utf8')
    } catch (error) {
      logger?.warn?.(`QQ 收据写不进去（${error?.message ?? error}），留痕只在本轮返回体里`)
    }
    return row
  }

  /** 同一幂等键的最后一条收据（跨日不算）。 */
  function lastReceipt(key) {
    if (!key) return null
    const day = qqShanghaiDay(now())
    let found = null
    for (const row of readReceiptLines()) {
      if (String(row.key) !== String(key)) continue
      if (row.day && String(row.day) !== day) continue
      found = row
    }
    return found
  }

  /**
   * 幂等/失败查重：**同键的 ok / failed / unknown / pending 一律不放行**。
   * QQ 写（删好友、批申请、改头像）一旦做过就不能靠重放试第二次；
   * 要重试必须先 `ledger reset <key>` 清掉那条 failed/unknown 收据。
   */
  function duplicate(key) {
    const row = lastReceipt(key)
    if (!row) return null
    if (row.status === 'failed') {
      return {
        ok: false,
        reason: 'receipt-failed',
        说: '上次这个 QQ 写动作没成功，不会自动重来；确认过原因后用 ledger reset 清掉这条收据再显式重试。',
        receipt: row,
      }
    }
    if (row.status === 'unknown' || row.status === 'pending') {
      return {
        ok: false,
        reason: 'receipt-unknown',
        说: '上次这个 QQ 写动作结果不明（或还在进行），不会自动重来；先去 QQ 上看一眼再决定，必要时 ledger reset。',
        receipt: row,
      }
    }
    return {
      ok: false,
      reason: 'duplicate',
      说: '同一个键今天已经成功做过一次，不重复做（QQ 写默认幂等）。',
      receipt: row,
    }
  }

  /** 写前预检（只读、无副作用）：只查 KILL。 */
  function preflight() {
    const kill = killState()
    if (kill.killed) {
      return {
        ok: false,
        reason: 'killed',
        kill,
        说: `QQ 写动作已被 KILL 文件停用（原因：${kill.reason || '文件里没写原因'}）。删掉它才会恢复。`,
      }
    }
    return null
  }

  /**
   * 写动作入口：KILL → 进程内 busy → 额度 → 最小间隔 → 跨进程锁 → 预占。
   * 通过后**必须**在 finally 里调 `release()`；额度只在成功路径 `commit()` 真正扣。
   */
  function begin({ kind, key } = {}) {
    const def = QQ_KINDS[kind]
    if (!def) {
      return { ok: false, reason: 'kind-unknown', 说: `不知道这个 QQ 写动作种类：${String(kind)}` }
    }
    const pre = preflight()
    if (pre) return pre
    if (running) {
      return {
        ok: false,
        reason: 'busy',
        holder: { ...running },
        说: `QQ 写动作正在跑（${running.kind}${running.key ? `:${running.key}` : ''}），一次只做一个。`,
      }
    }
    const allCaps = caps()
    const cap = allCaps[kind]
    const ledger = readLedger()
    const used = Number(ledger.counts[kind] ?? 0)
    if (cap > 0 && used + 1 > cap) {
      return {
        ok: false,
        reason: 'quota',
        kind,
        used,
        cap,
        resetAt: qqNextResetAt(now()),
        说: `今天${def.label}已经用了 ${used}/${cap}，不再做。明天 0 点（上海）恢复，或去设置里调额度。`,
      }
    }
    const lastAt = Number(ledger.last[kind] ?? 0)
    if (lastAt > 0) {
      const waitedMs = now() - lastAt
      const gapSec = gapSecOf(kind, def)
      if (gapSec > 0 && waitedMs < gapSec * 1000) {
        return {
          ok: false,
          reason: 'gap',
          kind,
          retryAfterSec: Math.ceil((gapSec * 1000 - waitedMs) / 1000),
          说: `距上次${def.label}才 ${Math.round(waitedMs / 1000)} 秒，最短要隔 ${gapSec} 秒。`,
        }
      }
    }
    const lock = acquireLock(kind, key)
    if (!lock.ok) return lock

    running = { kind, key: String(key ?? ''), at: now(), pid: process.pid }
    // 预占只记「上次动作时间」（最小间隔用）：额度等 commit() 才扣。
    ledger.last[kind] = now()
    try {
      writeLedger(ledger)
    } catch (error) {
      logger?.warn?.(`QQ 写闸账本写不进去：${error?.message ?? error}`)
    }

    let released = false
    return {
      ok: true,
      kind,
      key: String(key ?? ''),
      cap,
      used,
      commit() {
        try {
          const next = readLedger()
          next.counts[kind] = Number(next.counts[kind] ?? 0) + 1
          writeLedger(next)
        } catch (error) {
          logger?.warn?.(`QQ 写闸额度没记上（动作已经做了）：${error?.message ?? error}`)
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

  /** 只读状态：给 `bridge-qq-contact action='ledger'` 和排障用。 */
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
        request: allCaps.request,
        friendDelete: allCaps.friendDelete,
        remark: allCaps.remark,
        avatar: allCaps.avatar,
      },
      used: { ...ledger.counts },
      lastAt: { ...ledger.last },
      gaps: Object.fromEntries(Object.entries(QQ_KINDS).map(([kind, def]) => [kind, gapSecOf(kind, def)])),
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
   * 清一条 failed / unknown 收据（解除同键挡路；ok / pending 不给删）。
   * 口径照抖音写闸：只认该键**最近一条**、一次只删一行、不碰账本。
   */
  function resetReceipt(key) {
    const want = String(key ?? '').trim()
    if (!want) {
      return { ok: false, reason: 'need-key', 说: 'reset 要带 key（ledger 收据上的 key，形如 request:<flag>）' }
    }
    const file = files().receipts
    if (!existsSync(file)) {
      return { ok: false, reason: 'receipt-not-found', key: want, 说: '还没有 receipts.jsonl，没什么可清的' }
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
        说: `这个键最近一条收据是 ${status}，只有 failed / unknown 才允许清理（成功/进行中的收据不给删）。`,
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

  return { begin, duplicate, preflight, receipt, receipts, resetReceipt, status, killState, caps, shanghaiDay: qqShanghaiDay, nextResetAt: qqNextResetAt }
}
