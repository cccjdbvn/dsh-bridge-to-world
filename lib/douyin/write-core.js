// 抖音写动作的共享写核心：从 actions.js 的 createDouyinActions 闭包纯搬运而来（行为不变）。
// 依赖由 createDouyinActions 注入：browser / gate / shotsDir / logger / guard / resolveTarget / keepAlive。
// clamp 从 toggles.js 搬到这里；toggles.js 保留 re-export。本文件不 import actions.js / toggles.js。
import { canonicalVideoUrl, noteIdFromUrl, videoIdFromUrl } from './index.js'
import { isBrowserClosedError } from '../browser/index.js'

/** 页面真的停在目标视频上吗（F1：导航失败后不许在旧页面上点）。 */
export function landedOnTarget(landedUrl, target) {
  const landed = String(landedUrl ?? '')
  const wanted = String(target?.videoId ?? '')
  if (wanted) {
    // 视频页 /video/{id} 与图文页 /note/{id} 都认：图文作品没有 /video/ 段，
    // 只用 videoIdFromUrl 会把「已经停在图文页」误判成 wrong-page。
    return videoIdFromUrl(landed) === wanted || noteIdFromUrl(landed) === wanted
  }
  // 图文（/note/）没有 /video/ 段：用规范地址比对。
  const canonical = canonicalVideoUrl(landed)
  return Boolean(canonical) && canonical === String(target?.url ?? '')
}

export function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

export function createWriteCore({
  browser,
  gate,
  shotsDir,
  logger,
  guard,
  resolveTarget,
  keepAlive: keepAliveInjected,
} = {}) {
  /**
   * 显式心跳：重置浏览器 controller 的 idle 定时器（只重置，不关掉它）。
   * index.js 会把 browserController.keepAlive 注入进来；没注入就退回 browser 上的同名方法。
   * 心跳失败绝不影响写动作本身。
   */
  const keepAlive =
    typeof keepAliveInjected === 'function'
      ? () => {
          try {
            keepAliveInjected()
          } catch {
            /* 心跳失败不影响写动作 */
          }
        }
      : () => {
          try {
            if (typeof browser.keepAlive === 'function') browser.keepAlive()
            else if (typeof browser.touch === 'function') browser.touch()
          } catch {
            /* 心跳失败不影响写动作 */
          }
        }

  /** 失败时存一张整页截图（只给人看，不自动处理）。截图失败不影响返回。 */
  async function dumpShot(page, label) {
    if (!shotsDir) return ''
    const file = `${shotsDir}/douyin-${label}-fail-${Date.now()}.png`
    try {
      await page.screenshot({ path: file })
      return file
    } catch (error) {
      logger?.warn?.(`抖音失败截图没存下来：${error?.message ?? error}`)
      return ''
    }
  }

  /**
   * 在候选选择器里找**唯一可见**的那个控件。
   * 候选按顺序试：前一个选择器命中 1 个就返回；某个选择器命中多个 → `not-unique`；
   * 全都没有 → `not-unique`（count 0）。**从不按坐标猜**。
   */
  async function findUnique(page, selectors) {
    for (const selector of selectors) {
      let loc
      try {
        loc = page.locator(selector)
      } catch {
        continue
      }
      let count = 0
      try {
        count = await loc.count()
      } catch {
        continue
      }
      if (!count) continue
      const visible = []
      for (let index = 0; index < count; index++) {
        const one = loc.nth(index)
        try {
          if (await one.isVisible()) visible.push({ index, loc: one })
        } catch {
          /* 这一项不可见/取不到，跳过 */
        }
      }
      if (visible.length === 1) return { ok: true, selector, index: visible[0].index, loc: visible[0].loc, count: 1 }
      if (visible.length > 1) return { ok: false, reason: 'not-unique', selector, count: visible.length }
    }
    return { ok: false, reason: 'not-unique', selector: '', count: 0 }
  }

  /** 点一次。**只点一次**，失败不补点。`position` 是元素内的相对坐标（默认中心）。 */
  async function clickOnce(loc, position) {
    try {
      await loc.click({ timeout: 5000, ...(position ? { position } : {}) })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  /**
   * 一次写动作的公共外壳：查重 → begin（预占）→ page → body → 收据 → commit → finally 释放。
   *
   * `body(page)` 必须返回 `{ result, status, note }`：`status` 为 `null` 表示
   * 「什么都没做」（例如 dry 只填不发），这种不落收据、也不扣额度；否则落 `ok|failed|unknown`，
   * 只有 `ok` 会 `commit()` 扣额度（F16：失败不扣，但留收据）。
   */
  async function writeSession({ kind, key, awemeId, text, file, unique = false }, body) {
    // F7：**先查重再 begin** —— 重复/被收据挡住的调用不消耗额度。
    // 删除评论（commentDelete）必须传 unique:true：成功过同键就是 duplicate，
    // 不能因为 unique:false 的旧口径再进一次删除流程。
    const dup = gate.duplicate(key, { unique })
    if (dup) return dup
    const begin = gate.begin({ kind, key, count: 1 })
    if (!begin || begin.ok !== true) return begin
    try {
      const page = await browser.page()
      keepAlive()
      // 守卫（S-02）不在这里做：目标页要先 goto 过去，再看那个页面是不是登录墙（F4）。
      const outcome = await body(page)
      const status = outcome?.status ?? null
      if (status) gate.receipt({ key, kind, awemeId, text, file, status, note: outcome.note })
      if (status === 'ok') {
        // 成功确认：这一刻才扣额度（失败不扣）。
        try {
          begin.commit?.(1)
        } catch {
          /* 额度记账失败不影响这次动作的结果 */
        }
      }
      return {
        ...outcome.result,
        ...(status ? { receipt: { key, kind, status } } : {}),
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind,
        awemeId,
        text,
        file,
        status: 'unknown',
        note: browserClosed ? `执行里抛异常，浏览器被关（browser-closed）：${message}` : `执行里抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `这个写动作执行到一半，浏览器被关掉了（browser-closed：${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`
          : `这个写动作执行到一半出了异常（${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`,
        receipt: { key, kind, status: 'unknown' },
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
      try {
        await browser.close()
      } catch {
        /* 关不掉就交给空闲回收 */
      }
    }
  }

  /**
   * 打开目标视频页并**确认真的停在那个视频上**（F1）。
   * 返回拒绝对象（`wrong-page`）或 `null`。导航失败时共享 page 可能还停在上一支视频，
   * 那时绝不能继续点 —— 评论/回复会公开落到别的视频下。
   */
  async function openVideoPage(page, one) {
    await page.goto(one.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((error) => {
      logger?.warn?.(`打不开 ${one.url}：${error?.message ?? error}`)
    })
    await page.waitForTimeout(6000)
    const landed = String(page.url() ?? '')
    if (landedOnTarget(landed, one)) return null
    return {
      ok: false,
      reason: 'wrong-page',
      说: '页面没有打开到目标视频，已停止，不会在那个页面上点任何东西',
      wantUrl: one.url,
      wantVideoId: one.videoId || '',
      landedUrl: landed,
    }
  }

  /** 目标页导航后过一次 S-02 守卫；被拦下时返回 `{status:'failed'}` 的 body 结果。 */
  async function gateAfterNav(page) {
    const blocked = await guard(page)
    if (!blocked) return null
    return { status: 'failed', note: `入口被守卫拦下：${blocked.reason}`, result: blocked }
  }

  /** 解析一批目标（`url` / `awemeId` / `urls`），去重并夹到 batchMax。 */
  function resolveTargets(input, options = {}) {
    const raw = []
    const push = (value) => {
      const text = String(value ?? '').trim()
      if (text) raw.push(text)
    }
    push(input)
    const list = options.urls
    if (Array.isArray(list)) for (const item of list) push(item)
    else if (typeof list === 'string') for (const item of list.split(/[\n,，;；\s]+/)) push(item)
    const seen = new Set()
    const targets = []
    for (const one of raw) {
      const resolved = resolveTarget(one)
      if (!resolved?.url) continue
      // 图文作品（/note/{id}）没有 /video/ 段：id 从规范地址取（与 landedOnTarget 同口径）。
      const id = String(resolved.videoId || noteIdFromUrl(resolved.url) || '')
      if (!id) continue
      if (seen.has(id)) continue
      seen.add(id)
      targets.push({ ...resolved, videoId: id })
    }
    const batchMax = clamp(gate.caps?.().batchMax ?? 50, 1, 50)
    return { targets: targets.slice(0, batchMax), rest: Math.max(0, targets.length - batchMax), batchMax }
  }

  return { keepAlive, dumpShot, findUnique, clickOnce, writeSession, openVideoPage, gateAfterNav, resolveTargets }
}
