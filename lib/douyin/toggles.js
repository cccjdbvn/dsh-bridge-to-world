// 抖音点赞 / 收藏（toggle）功能模块：从 actions.js 抽出的第一个「按功能」模块。
// 共享依赖由 createDouyinActions 注入：browser/gate/guard/keepAlive/dumpShot/findUnique/clickOnce/resolveTargets/openVideoPage。
// 无自己的全局状态；错误与写闸语义与抽取前一致。
import { INTERACT } from './selectors.js'
import { interactionKey } from './gate.js'
import { isBrowserClosedError } from '../browser/index.js'
import { collectStatRowsInPage, locateImmersiveButtonInPage, readToggleStateInPage, probeOverlayInPage } from './page-helpers.js'

/** 点完开关后等多久再回读（规格书 800–1200ms，取中值）。 */
export const STAT_TOGGLE_WAIT_MS = 1000

/**
 * 判「本来就已经是目标态」时要再等一拍、读第二次，两次一致才算数。
 * 原因：真机上刚加载完的那几秒，状态镜像可能还是缓存值（2026-12-14 实测见过一次
 * 「实际未收藏、镜像先报 is-collected」）。一次就读到「已激活」会变成假 already
 * （=假 verified），所以这里多花 1.2 秒把它挡住。
 */
export const STAT_SETTLE_WAIT_MS = 1200

export function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

/**
 * 把页面上的数字文本解析成数值：`2319` → 精确值；`10.6万` / `1.2亿` → 约值。
 * `exact:false` 表示显示被四舍五入过（点赞数 106000 和 106001 都显示 `10.6万`），
 * 这种数**不能**拿来当「±1」的证据。
 */
export function parseDisplayCount(text) {
  const value = String(text ?? '').replace(/[\s,，]/g, '').trim()
  const match = value.match(/^(\d+(?:\.\d+)?)(万|w|W|亿)?$/)
  if (!match) return null
  const number = Number(match[1])
  if (!Number.isFinite(number)) return null
  const unit = match[2] ?? ''
  if (unit === '万' || unit === 'w' || unit === 'W') return { value: number * 10000, exact: false, unit: '万' }
  if (unit === '亿') return { value: number * 100000000, exact: false, unit: '亿' }
  return { value: number, exact: true, unit: '' }
}

/**
 * 数字文本的翻转证据：`yes` / `no` / `unknown`。
 * 只在**两边都是精确整数**时才敢说 ±1；`10.6万` 那种四舍五入值一律 `unknown`
 * （真机实测这条视频点赞显示 `10.6万`，点完还是 `10.6万`）。
 */
export function countToggleEvidence(target, beforeText, afterText) {
  const before = parseDisplayCount(beforeText)
  const after = parseDisplayCount(afterText)
  if (!before || !after) return 'unknown'
  if (!before.exact || !after.exact) return 'unknown'
  const delta = after.value - before.value
  if (delta === 0) return 'no'
  if (target === true && delta === 1) return 'yes'
  if (target === false && delta === -1) return 'yes'
  return 'unknown'
}

/**
 * 从「统计按钮那一排」的候选里按位置认角色（纯函数，可单测）。
 *
 * 真机上这一排只有顺序是稳定的：x 升序 0=点赞、1=评论、2=收藏、3=分享。
 * 两层筛选：
 *   1. **外层优先**：候选里可能同时命中「按钮」和它里面的一层 div，里层不是可点区域，
 *      留着会把位置序号带偏，所以被别的候选包住的先剔掉；
 *   2. 按 `x`（同 x 再按 `y`）升序排，按 `INTERACT.statsRow.index` 取第几个。
 *
 * 候选少于 `minCount` → `not-unique`（附候选数量与各自位置，便于排查），**不猜**。
 */
export function selectStatRows(candidates, { role } = {}) {



  const config = INTERACT.statsRow
  const rows = Array.isArray(candidates)
    ? candidates.filter((row) => row && Number.isFinite(Number(row.index)) && Number.isFinite(Number(row.x)))
    : []
  const contains = (row) => (Array.isArray(row.contains) ? row.contains.map(Number) : [])
  const outer = rows.filter((row) => !rows.some((other) => other !== row && contains(other).includes(Number(row.index))))
  const ordered = [...outer].sort((a, b) => Number(a.x) - Number(b.x) || Number(a.y) - Number(b.y))
  const positions = ordered.map((row) => ({
    index: Number(row.index),
    x: Math.round(Number(row.x)),
    y: Math.round(Number(row.y)),
    width: Math.round(Number(row.width ?? 0)),
    height: Math.round(Number(row.height ?? 0)),
    text: String(row.text ?? '').slice(0, 20),
  }))
  const wantIndex = config.index[String(role)]
  if (ordered.length < config.minCount || wantIndex === undefined || wantIndex >= ordered.length) {
    return { ok: false, reason: 'not-unique', hits: ordered.length, positions }
  }
  return { ok: true, chosen: positions[wantIndex], hits: ordered.length, positions }
}


export function createToggleActions({
  browser,
  gate,
  guard,
  keepAlive,
  dumpShot,
  findUnique,
  clickOnce,
  resolveTargets,
  openVideoPage,
} = {}) {

  /** 关掉可能压住控件的弹层（商品卡 / 新手引导），最多各关一次。 */
  async function clearOverlay(page) {
    const probe = await page
      .evaluate(probeOverlayInPage, {
        productCard: INTERACT.productCard,
        tipsClose: INTERACT.tipsClose,
      })
      .catch(() => null)
    if (!probe) return { cleared: false }
    if (probe.tip && probe.tipSelector) {
      await page.locator(probe.tipSelector).first().click({ timeout: 3000 }).catch(() => {})
      await page.waitForTimeout(300)
    }
    if (probe.productCard) {
      const close = await findUnique(page, INTERACT.productCardClose)
      if (close.ok) {
        await clickOnce(close.loc)
        await page.waitForTimeout(400)
        return { cleared: true, what: 'product-card' }
      }
    }
    return { cleared: false }
  }



  /**
   * 定位点赞 / 收藏按钮（role = 'like' | 'favorite'），**两种布局都认**：
   *
   *   ① 视频页：`[data-e2e="detail-video-info"]` 下方那一排 —— 只按几何 + x 升序认
   *      （真机唯一稳定线索）；候选不够、容器不在、页面在跳都拒绝。
   *   ② 图文页 / 沉浸式：没有 detail-video-info，但播放器上的
   *      `video-player-digg` / `video-player-collect` 是可见可点的按钮 → 点按钮本身。
   *   ③ 两套都不命中 → `not-unique`，并带回 `tried`（试过哪些定位），绝不按坐标猜。
   */
  async function locateStatButton(page, role) {
    const collected = await page
      .evaluate(collectStatRowsInPage, {
        root: INTERACT.statsRow.root,
        cell: INTERACT.statsRow.cell,
        minWidth: INTERACT.statsRow.minWidth,
        maxWidth: INTERACT.statsRow.maxWidth,
        minHeight: INTERACT.statsRow.minHeight,
        maxHeight: INTERACT.statsRow.maxHeight,
        marker: INTERACT.statsRow.marker,
      })
      .catch(() => null)
    if (collected?.found) {
      const picked = selectStatRows(collected.candidates, { role })
      return { ...picked, layout: 'stats-row', locatedBy: 'stats-row-x-order' }
    }

    const selectors = INTERACT.immersive.buttons[role] ?? []
    const immersive = await page
      .evaluate(locateImmersiveButtonInPage, {
        root: INTERACT.immersive.root,
        selectors,
        marker: INTERACT.statsRow.marker,
        minWidth: INTERACT.immersive.minWidth,
        minHeight: INTERACT.immersive.minHeight,
      })
      .catch(() => null)
    if (immersive?.found && immersive.unique === true && immersive.chosen) {
      return {
        ok: true,
        chosen: immersive.chosen,
        hits: Number(immersive.hits) || 1,
        positions: Array.isArray(immersive.positions) ? immersive.positions : [],
        layout: 'immersive',
        locatedBy: 'immersive-player-button',
      }
    }
    if (immersive?.found) {
      return {
        ok: false,
        reason: 'not-unique',
        hits: Number(immersive.hits) || 0,
        positions: Array.isArray(immersive.positions) ? immersive.positions : [],
        layout: 'immersive',
        locatedBy: 'immersive-player-button',
        note: `${selectors.join(' / ')} 在页面上可见的有 ${Number(immersive.hits) || 0} 个，认不出该点哪个`,
      }
    }
    return {
      ok: false,
      reason: 'not-unique',
      hits: 0,
      positions: [],
      layout: 'none',
      locatedBy: 'none',
      tried: ['标题下方一排统计按钮（[data-e2e="detail-video-info"]）', ...selectors.map((one) => `播放器上的可见按钮（${one}）`)],
      note:
        collected?.reason === 'no-root'
          ? '页面上没有 detail-video-info，播放器上也没有可见的唯一按钮'
          : '收集候选时页面跳走了',
    }
  }

  /** 读一次状态镜像 + 目标按钮的快照；页面跳走/读不到返回 null。 */
  async function readToggleState(page, role, index) {
    const snapshot = await page
      .evaluate(readToggleStateInPage, {
        marker: INTERACT.statsRow.marker,
        index,
        selectors: INTERACT.stateMirror[role] ?? [],
        offWords: INTERACT.offStateWords,
      })
      .catch(() => null)
    return snapshot ?? null
  }

  /** 元素内相对坐标的中心点（没有几何信息就交给 click 默认中心）。 */
  function centerOf(row) {
    const width = Number(row?.width ?? 0)
    const height = Number(row?.height ?? 0)
    if (!(width > 0 && height > 0)) return undefined
    return { x: Math.round(width / 2), y: Math.round(height / 2) }
  }

  /**
   * 开关类动作（点赞 / 收藏）的共用实现：
   * 定位 → 读状态 → 已是目标态就不点 → 否则点**一次** → 等 1s 回读翻转。
   *
   * 返回 `{status, result}`：
   *   - `status:null` = 什么都没做（已是要的状态 / 状态读不出所以没点 / 已取消）；
   *   - `status:'ok'` 才会 `commit()` 扣额度；
   *   - 点过一次但没翻转 = `'unknown'`，**绝不补点**。
   */
  async function toggleOnce(page, { role, target, label }) {
    const overlay = await clearOverlay(page).catch(() => ({ cleared: false }))
    const located = await locateStatButton(page, role)
    if (!located.ok) {
      const shot = await dumpShot(page, label)
      const count = located.hits ?? 0
      const candidates = located.positions ?? []
      const tried = Array.isArray(located.tried) ? located.tried : []
      const why =
        located.layout === 'stats-row'
          ? `这一排统计按钮只找到 ${count} 个（至少要 ${INTERACT.statsRow.minCount} 个才敢按顺序认）`
          : count
            ? `播放器上的${label}按钮可见的有 ${count} 个，认不出该点哪个`
            : `两套布局都没找到${label}按钮`
      return {
        status: 'failed',
        note: `${label}按钮定位失败：${why}${located.note ? `，${located.note}` : ''}`,
        result: {
          ok: false,
          reason: 'not-unique',
          说: count
            ? `${why}，认不出哪个是${label}，所以没点（不按坐标猜）。`
            : `${why}：既没有标题下方那一排统计按钮（[data-e2e="detail-video-info"]），` +
              `也没有可见的播放器按钮（${(INTERACT.immersive.buttons[role] ?? []).join(' / ')}）。` +
              '试过的两种定位都没命中，所以一次都没点（不按坐标猜）。',
          hits: count,
          ...(candidates.length ? { candidates } : {}),
          ...(tried.length ? { tried } : {}),
          locatedBy: located.locatedBy ?? 'unknown',
          ...(located.layout ? { layout: located.layout } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const targetLoc = page.locator(`[${INTERACT.statsRow.marker}="${located.chosen.index}"]`)
    const targetCount = await targetLoc.count().catch(() => 0)
    if (targetCount !== 1) {
      const shot = await dumpShot(page, label)
      return {
        status: 'failed',
        note: `${label}按钮打上标记后不是唯一命中（${targetCount} 个）`,
        result: {
          ok: false,
          reason: 'not-unique',
          说: `定位到${label}按钮以后又对不上它了（标记命中 ${targetCount} 个），页面在跳，这次没点。`,
          hits: targetCount,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    let before = await readToggleState(page, role, located.chosen.index)
    let stateBefore = before?.state?.found ? before.state.on : null
    // 判「已经是目标态」之前再等一拍读第二次：刚加载时镜像可能是缓存值，
    // 一次就读到「已激活」会变成假 already（=假 verified）。两次一致才算。
    if (stateBefore === target) {
      keepAlive()
      await page.waitForTimeout(STAT_SETTLE_WAIT_MS)
      const settled = await readToggleState(page, role, located.chosen.index)
      before = settled ?? before
      stateBefore = settled?.state?.found ? settled.state.on : null
    }
    if (stateBefore === null) {
      const shot = await dumpShot(page, label)
      return {
        status: null,
        note: `${label}按钮找到了，但当前状态读不出（状态镜像 ${(INTERACT.stateMirror[role] ?? []).join(' / ')} 上没有状态）`,
        result: {
          ok: false,
          reason: 'state-unknown',
          说: `找到${label}按钮了，但读不出它现在是「已${label}」还是「没${label}」；贸然点可能把已经${label}的取消掉，所以一次都没点。`,
          stateConfidence: 'low',
          stateSignal: before?.state?.signal ?? '',
          hits: located.hits,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    if (stateBefore === target) {
      return {
        status: null,
        result: {
          ok: true,
          already: true,
          verified: true,
          stateConfidence: 'high',
          stateBefore,
          stateAfter: stateBefore,
          stateSignal: before.state.signal,
          note: `本来就是要的状态（${target ? '已激活' : '未激活'}），没有再点一下 —— 重复点会把它切回去。`,
        },
      }
    }
    const clicked = await clickOnce(targetLoc, centerOf(located.chosen))
    if (!clicked.ok) {
      const shot = await dumpShot(page, label)
      // 点的时候抛异常 = **不确定有没有点上**，按 unknown 落收据，不重试。
      return {
        status: 'unknown',
        note: `点${label}按钮抛异常（不确定是否点成）：${clicked.error}`,
        result: {
          ok: false,
          reason: 'unknown',
          说: `点${label}按钮的时候出错（${clicked.error}），不确定这一下有没有点上；不会重试，先去网页上看一眼。`,
          stateBefore,
          stateAfter: null,
          stateConfidence: 'low',
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    keepAlive()
    await page.waitForTimeout(STAT_TOGGLE_WAIT_MS)
    const after = await readToggleState(page, role, located.chosen.index)
    const stateAfter = after?.state?.found ? after.state.on : null
    const evidence = {
      stateSignal: after?.state?.signal || before?.state?.signal || '',
      classNameBefore: before?.target?.cls ?? '',
      classNameAfter: after?.target?.cls ?? '',
      countBefore: before?.target?.text ?? '',
      countAfter: after?.target?.text ?? '',
    }
    const classChanged = evidence.classNameBefore !== evidence.classNameAfter
    if (stateAfter === target) {
      return {
        status: 'ok',
        note: `${label}成功（${stateBefore} → ${stateAfter}）`,
        result: {
          ok: true,
          verified: true,
          stateConfidence: 'high',
          stateBefore,
          stateAfter,
          ...evidence,
          ...(overlay.cleared ? { overlayClosed: overlay.what } : {}),
        },
      }
    }
    const countEvidence = countToggleEvidence(target, evidence.countBefore, evidence.countAfter)
    // 点前读得出、点后读不出（镜像没了 / 互相打架）：退回「类名变了 + 数字 ±1」两条
    // 辅助证据，只敢标 stateConfidence:'low'，不谎报高置信。
    if (stateAfter === null) {
      if (classChanged && countEvidence === 'yes') {
        return {
          status: 'ok',
          note: `${label}按辅助证据判定成功（状态镜像读不到；按钮 class 变了 + 数字 ${evidence.countBefore} → ${evidence.countAfter}）`,
          result: {
            ok: true,
            verified: true,
            stateConfidence: 'low',
            stateBefore,
            stateAfter: null,
            classChanged,
            countEvidence,
            ...evidence,
            ...(overlay.cleared ? { overlayClosed: overlay.what } : {}),
          },
        }
      }
      const shot = await dumpShot(page, label)
      return {
        status: 'unknown',
        note: `点过${label}按钮，但状态镜像读不出、数字也看不出 ±1（before=${stateBefore}, classChanged=${classChanged}, count=${countEvidence}）`,
        result: {
          ok: false,
          reason: 'unknown',
          说: `按过一次${label}按钮，但点完之后状态读不出、数字也没变化，确认不了有没有生效。不会重试，先去网页上看一眼。`,
          stateBefore,
          stateAfter: null,
          stateConfidence: 'low',
          classChanged,
          countEvidence,
          ...evidence,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    // 状态读得出、但没翻转：**明确报 unknown**，绝不再点第二下。
    const shot = await dumpShot(page, label)
    return {
      status: 'unknown',
      note: `点过${label}按钮，回读状态没翻转（before=${stateBefore}, after=${stateAfter}）`,
      result: {
        ok: false,
        reason: 'unknown',
        说: `按过一次${label}按钮，但回读没看到状态翻转（可能没生效，也可能页面还没更新）。不会重试，先去网页上看一眼；确认没生效再单独调一次。`,
        stateBefore,
        stateAfter,
        stateConfidence: 'high',
        classChanged,
        countEvidence,
        ...evidence,
        ...(shot ? { failShot: shot } : {}),
      },
    }
  }

  // ── S-12-A 点赞 ───────────────────────────────────────────────────────────
  /**
   * @param {string} input 视频链接 / 分享文案 / 作品 id
   * @param {{undo?:boolean, urls?:string[]|string}} options `undo:true` 取消点赞
   */
  async function like(input, options = {}) {
    const { targets, rest, batchMax } = resolveTargets(input, options)
    if (!targets.length) {
      return { ok: false, reason: 'need-url', 说: '点赞需要抖音视频链接（或作品 id / 带链接的分享文案）。' }
    }
    const target = options.undo === true ? false : true
    const label = target ? '点赞' : '取消点赞'
    const key = interactionKey('like', targets[0].videoId)
    const begin = gate.begin({ kind: 'like', key, count: targets.length })
    if (!begin || begin.ok !== true) return begin

    const results = []
    let page = null
    try {
      page = await browser.page()
      let blocked = null
      for (let i = 0; i < targets.length; i++) {
        keepAlive()
        const one = targets[i]
        const nav = await openVideoPage(page, one)
        if (nav) {
          // F1：页面没开成目标视频 —— 立刻停手，绝不在旧页面上点。
          gate.receipt({ key: interactionKey('like', one.videoId), kind: 'like', awemeId: one.videoId, status: 'failed', note: `导航后页面不是目标视频：${nav.landedUrl}` })
          results.push({ videoId: one.videoId, url: one.url, ...nav })
          break
        }
        // S-02：目标页打开了再判墙；命中就整体停手。
        blocked = await guard(page)
        if (blocked) {
          gate.receipt({ key: interactionKey('like', one.videoId), kind: 'like', awemeId: one.videoId, status: 'failed', note: `守卫拦下：${blocked.reason}` })
          results.push({ videoId: one.videoId, url: one.url, ...blocked })
          break
        }
        const dup = gate.duplicate(interactionKey('like', one.videoId), { unique: false })
        if (dup) {
          results.push({ videoId: one.videoId, url: one.url, ...dup })
          continue
        }
        const { status, result, note } = await toggleOnce(page, {
          role: 'like',
          target,
          label,
        })
        const itemKey = interactionKey('like', one.videoId)
        if (status) gate.receipt({ key: itemKey, kind: 'like', awemeId: one.videoId, status, note })
        if (status === 'ok') {
          try {
            begin.commit?.(1)
          } catch {
            /* 额度记账失败不影响结果 */
          }
        }
        results.push({ videoId: one.videoId, url: one.url, ...result, ...(status ? { receipt: { key: itemKey, status } } : {}) })
        if (targets.length > 1) await page.waitForTimeout(600)
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind: 'like',
        status: 'unknown',
        note: browserClosed ? `批量点赞里浏览器被关（browser-closed）：${message}` : `批量点赞里抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `点赞执行中浏览器被关掉了（browser-closed：${message}），不确定做到哪一步；不会重试。`
          : `点赞执行中出错：${message}，不确定做到哪一步；不会重试。`,
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 忽略 */
      }
      try {
        await browser.close()
      } catch {
        /* 忽略 */
      }
    }

    if (results.length === 1) return results[0]
    const okAll = results.every((row) => row.ok === true || row.already === true)
    return {
      ok: okAll,
      action: target ? 'like' : 'unlike',
      processed: results.length,
      results,
      ...(rest > 0 ? { partial: true, rest, batchMax } : {}),
      note: `一次调用最多处理 ${batchMax} 个目标；每个目标只点一次。`,
    }
  }

  // ── S-19 收藏 / 取消收藏 ─────────────────────────────────────────────────
  async function favorite(input, options = {}) {
    const { targets, rest, batchMax } = resolveTargets(input, options)
    if (!targets.length) {
      return { ok: false, reason: 'need-url', 说: '收藏需要抖音视频链接（或作品 id / 带链接的分享文案）。' }
    }
    const target = options.undo === true ? false : true
    const label = target ? '收藏' : '取消收藏'
    const key = interactionKey('fav', targets[0].videoId)
    const begin = gate.begin({ kind: 'fav', key, count: targets.length })
    if (!begin || begin.ok !== true) return begin

    const results = []
    let page = null
    try {
      page = await browser.page()
      for (let i = 0; i < targets.length; i++) {
        keepAlive()
        const one = targets[i]
        const nav = await openVideoPage(page, one)
        if (nav) {
          // F1：页面没开成目标视频 —— 立刻停手。
          gate.receipt({ key: interactionKey('fav', one.videoId), kind: 'fav', awemeId: one.videoId, status: 'failed', note: `导航后页面不是目标视频：${nav.landedUrl}` })
          results.push({ videoId: one.videoId, url: one.url, ...nav })
          break
        }
        const blocked = await guard(page)
        if (blocked) {
          gate.receipt({ key: interactionKey('fav', one.videoId), kind: 'fav', awemeId: one.videoId, status: 'failed', note: `守卫拦下：${blocked.reason}` })
          results.push({ videoId: one.videoId, url: one.url, ...blocked })
          break
        }
        const dup = gate.duplicate(interactionKey('fav', one.videoId), { unique: false })
        if (dup) {
          results.push({ videoId: one.videoId, url: one.url, ...dup })
          continue
        }
        const { status, result, note } = await toggleOnce(page, {
          role: 'favorite',
          target,
          label,
        })
        const itemKey = interactionKey('fav', one.videoId)
        if (status) gate.receipt({ key: itemKey, kind: 'fav', awemeId: one.videoId, status, note })
        if (status === 'ok') {
          try {
            begin.commit?.(1)
          } catch {
            /* 额度记账失败不影响结果 */
          }
        }
        results.push({ videoId: one.videoId, url: one.url, ...result, ...(status ? { receipt: { key: itemKey, status } } : {}) })
        if (targets.length > 1) await page.waitForTimeout(600)
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind: 'fav',
        status: 'unknown',
        note: browserClosed ? `收藏执行中浏览器被关（browser-closed）：${message}` : `收藏执行中抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `收藏执行中浏览器被关掉了（browser-closed：${message}），不确定做到哪一步；不会重试。`
          : `收藏执行中出错：${message}，不确定做到哪一步；不会重试。`,
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 忽略 */
      }
      try {
        await browser.close()
      } catch {
        /* 忽略 */
      }
    }

    if (results.length === 1) {
      return {
        ...results[0],
        ...(results[0].verified === true ? { note: '如果页面上弹了收藏夹选择框，这次用的是默认收藏夹（没有替你挑夹子）。' } : {}),
      }
    }
    const okAll = results.every((row) => row.ok === true || row.already === true)
    return {
      ok: okAll,
      action: target ? 'favorite' : 'unfavorite',
      processed: results.length,
      results,
      ...(rest > 0 ? { partial: true, rest, batchMax } : {}),
      note: `一次调用最多处理 ${batchMax} 个目标；每个目标只点一次。`,
    }
  }


  return { like, favorite }
}
