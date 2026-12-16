// 抖音分享视频卡到私信（S-16）—— **写动作**，必须走 S-09 写闸的 `share` 档。
//
// 链路：打开视频页 → hover 分享按钮（hover 不出面板才补点一次）→ 面板里按**精确全名**
// 找人（可搜索，但候选仍必须恰好一个）→ 点一次发送 → 回读私信里的新卡片。
//
// 纪律：
//   · 先过 `gate.duplicate` 与 `gate.begin('share', 'share:<awemeId>')`
//     （KILL → 额度 10/日 → 60 秒间隔 → 动作锁 → 预占），成功才 `commit`；
//   · 好友 == 允许名单里的**精确全名**且唯一命中：`douyinShareAllowlist` 为空就拒（fail-closed）；
//   · 失败不重试：只点一次；没点发送 → `failed`，点过但回读没确认 → `unknown`（reason 'unverified'）；
//   · 回读复用 S-13 的 `readDm`（同一个私信面板打开/定位胶水），只读确认；
//   · 找不到入口/面板/好友/发送按钮 → 明确 reason，不按坐标盲点。
import { isBrowserClosedError } from '../browser/index.js'
import { landedOnTarget } from './actions.js'
import { readDm } from './im.js'
import { SHARE } from './selectors.js'

function normalizeName(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * S-16 F-1：回读只能认「这次点击新增」的匹配卡片 —— 会话里本来就有的同视频旧卡片不算。
 * 这里只做纯比较：从 readDm 的 messages 里挑出「我发的、匹配本视频」的卡片，
 * 用「指纹多重集」比较点击前基线与点击后回读。
 */
function matchingOwnCards(messages) {
  return (Array.isArray(messages) ? messages : []).filter(
    (message) => message && message.from === 'me' && message.cardMatchesThisVideo === true,
  )
}

/** 同一条卡片重复读多少次都是同一个指纹（不含位置/时间，因为 DOM 里没有稳定 id）。 */
function cardFingerprint(message) {
  return JSON.stringify([
    String(message?.from ?? ''),
    String(message?.text ?? ''),
    message?.type === 'unsupported' ? 'unsupported' : 'text',
  ])
}

/** after 里有没有 before 中「多出来的」指纹（多重集差 > 0：同样的旧卡再来一张也算新增）。 */
function hasAddedFingerprint(before, after) {
  const left = new Map()
  for (const fp of before) left.set(fp, (left.get(fp) || 0) + 1)
  for (const fp of after) {
    const n = left.get(fp) || 0
    if (n > 0) left.set(fp, n - 1)
    else return true
  }
  return false
}

/** 搜索框里用的关键词：和 helper 一样只留字/数字，截前 12 个。 */
function searchKeyword(name) {
  const plain = String(name ?? '')
    .replace(/[^\p{L}\p{N}_]+/gu, '')
    .replace(/_/g, '')
    .slice(0, 12)
  return plain || String(name ?? '').slice(0, 12)
}

// ── 页内函数：不能引用模块里的任何变量（playwright 只送源码）──────────────────

/**
 * 扫分享面板：找**文字精确等于好友昵称**的可见元素，并沿祖先最多 6 层找同一行的
 * 「分享/发送」按钮。给唯一候选打标记（`data-dsh-share-target`），由 Node 侧 click。
 * 返回 `{panel, count, candidates}`；count 为 0 或多于 1 时调用方必须停手。
 */
function scanShareFriendsInPage(args) {
  const norm = (value) =>
    String(value || '')
      .replace(/\u00a0|\u3000/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return false
    const style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0
  }
  const clear = (attr) => {
    try {
      for (const el of document.querySelectorAll(`[${attr}]`)) el.removeAttribute(attr)
    } catch {
      /* 属性名坏了也不该让整个扫描失败 */
    }
  }
  clear(args.targetAttr)
  clear(args.sendAttr)
  const panel = document.querySelector(args.panelSelector)
  if (!panel) return { panel: false, count: 0, candidates: [] }
  const want = norm(args.friend)
  if (!want) return { panel: true, count: 0, candidates: [] }
  const labels = (Array.isArray(args.sendTexts) ? args.sendTexts : []).map(norm)
  const names = [...panel.querySelectorAll('div,span,p')].filter((el) => {
    if (!visible(el)) return false
    if (norm(el.innerText) !== want) return false
    // 只留最里层：父元素 innerText 也可能恰好等于同一昵称。
    return ![...el.children].some((child) => norm(child.innerText) === want)
  })
  const candidates = []
  const rows = []
  for (const el of names) {
    let row = el
    let button = null
    for (let depth = 0; depth < 6 && row && row !== panel; depth += 1) {
      const controls = [...row.querySelectorAll('button,[role="button"],div,span')].filter(
        (node) =>
          node !== el &&
          !node.contains(el) &&
          visible(node) &&
          node.children.length <= 2 &&
          labels.includes(norm(node.innerText)),
      )
      if (controls.length) {
        button = controls[0]
        break
      }
      row = row.parentElement
    }
    if (rows.includes(row)) continue
    rows.push(row)
    const index = candidates.length
    ;(button || el).setAttribute(args.targetAttr, String(index))
    candidates.push({ index, hasButton: Boolean(button), buttonText: button ? norm(button.innerText) : '' })
  }
  return { panel: true, count: candidates.length, candidates }
}

/**
 * 「点了好友名之后才出现的发送按钮」兜底：在对话框/分享面板里找文字精确等于
 * 发送文案的可见控件；恰好一个才打 `data-dsh-share-send="0"` 标记。
 */
function markShareSendInPage(args) {
  const norm = (value) =>
    String(value || '')
      .replace(/\u00a0|\u3000/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return false
    const style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0
  }
  try {
    for (const el of document.querySelectorAll(`[${args.sendAttr}]`)) el.removeAttribute(args.sendAttr)
  } catch {
    /* 忽略 */
  }
  const labels = (Array.isArray(args.sendTexts) ? args.sendTexts : []).map(norm)
  let scope = null
  for (const selector of ['[role="dialog"]', '.semi-modal', '[class*="Modal"]']) {
    try {
      const node = [...document.querySelectorAll(selector)].find(visible)
      if (node) {
        scope = node
        break
      }
    } catch {
      /* 试下一个 */
    }
  }
  if (!scope) scope = document.querySelector(args.panelSelector) || document.body
  if (!scope) return { count: 0, candidates: [] }
  const all = [...scope.querySelectorAll('button,[role="button"],div,span')].filter(
    (el) => visible(el) && labels.includes(norm(el.innerText)) && el.children.length <= 2,
  )
  // 只留叶子：父元素 innerText 可能也等于同一文案。
  const leaves = all.filter((el) => !all.some((other) => other !== el && el.contains(other)))
  if (leaves.length === 1) leaves[0].setAttribute(args.sendAttr, '0')
  return {
    count: leaves.length,
    candidates: leaves.slice(0, 10).map((el) => norm(el.innerText)),
  }
}

/**
 * @param {{
 *   browser: { page: () => Promise<any>, close?: () => Promise<any> },
 *   gate: any,
 *   logger?: any,
 *   guard: (page:any, options?:any) => Promise<any>,
 *   resolveTarget: (input:string) => {url:string, videoId?:string},
 *   shotsDir?: string,
 *   keepAlive?: () => void,
 * }} deps
 */
export function createDouyinShare({
  browser,
  gate,
  logger,
  guard,
  resolveTarget,
  shotsDir,
  keepAlive: keepAliveInjected,
} = {}) {
  if (!browser) throw Error('抖音分享缺少浏览器控制')
  if (!gate) throw Error('抖音分享缺少写闸')
  if (typeof guard !== 'function') throw Error('抖音分享缺少登录/验证守卫')
  if (typeof resolveTarget !== 'function') throw Error('抖音分享缺少链接解析')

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
          } catch {
            /* 忽略 */
          }
        }

  async function dumpShot(page, label) {
    if (!shotsDir || !page) return ''
    const file = `${shotsDir}/douyin-${label}-fail-${Date.now()}.png`
    try {
      await page.screenshot({ path: file })
      return file
    } catch {
      return ''
    }
  }

  /** 候选选择器里找**唯一可见**的控件；0 或多于 1 都返回 not-unique。 */
  async function findUniqueVisible(page, selectors) {
    for (const selector of selectors) {
      let locator
      try {
        locator = page.locator(selector)
      } catch {
        continue
      }
      let count = 0
      try {
        count = await locator.count()
      } catch {
        continue
      }
      if (!count) continue
      let visible = 0
      let chosen = null
      for (let index = 0; index < count; index += 1) {
        const one = locator.nth(index)
        try {
          if (await one.isVisible()) {
            visible += 1
            chosen = one
          }
        } catch {
          /* 这一项不可见/取不到，跳过 */
        }
      }
      if (visible === 1) return { ok: true, selector, locator: chosen }
      if (visible > 1) return { ok: false, reason: 'not-unique', selector, hits: visible }
    }
    return { ok: false, reason: 'not-unique', selector: '', hits: 0 }
  }

  /**
   * 分享视频卡到一位好友的私信。`options`:
   *   `to`：对方抖音昵称（必须精确全名，且必须在 allowlist 里）；
   *   `allowlist`：当前设置里的 `douyinShareAllowlist`（空 = 拒绝）。
   */
  async function share(input, options = {}) {
    const target = resolveTarget(String(input ?? ''))
    if (!target || !target.url) {
      return { ok: false, reason: 'need-url', 说: '分享需要抖音视频链接（或作品 id / 带链接的分享文案）。' }
    }
    const to = normalizeName(options.to)
    if (!to) return { ok: false, reason: 'need-to', 说: '分享需要 to：对方抖音私信昵称（精确全名）。' }
    const allowlist = (Array.isArray(options.allowlist) ? options.allowlist : [])
      .map(normalizeName)
      .filter(Boolean)
    if (!allowlist.length) {
      return {
        ok: false,
        reason: 'no-allowlist',
        to,
        说:
          '还没配置分享允许名单（douyinShareAllowlist）。先在设置里写明允许分享的好友昵称（精确全名）；' +
          '空名单不会分享。',
      }
    }
    if (!allowlist.includes(to)) {
      return {
        ok: false,
        reason: 'not-allowed',
        to,
        说: `「${to}」不在分享允许名单（douyinShareAllowlist）里，不发。`,
      }
    }
    const awemeId = String(
      target.videoId || (String(target.url).match(/\/(?:video|note)\/(\d{6,})/) || [])[1] || '',
    )
    if (!awemeId) {
      return { ok: false, reason: 'need-url', to, 说: '分享需要带作品 id 的抖音链接。' }
    }

    const key = `share:${awemeId}`
    // F7：先查重再 begin —— 被 failed/unknown 收据挡住的调用不消耗额度、不碰浏览器。
    const dup = gate.duplicate(key, { unique: false })
    if (dup) return { ...dup, to, awemeId }
    const begin = gate.begin({ kind: 'share', key, count: 1 })
    if (!begin || begin.ok !== true) return { ...begin, to, awemeId }

    let page = null
    let sentClicked = false
    let title = ''
    let lastReason = 'share-failed'

    const settle = (result, status, note) => {
      try {
        gate.receipt({ key, kind: 'share', awemeId, text: to, status, note: String(note ?? '').slice(0, 300) })
      } catch (error) {
        logger?.warn?.(`抖音分享收据没写进去：${error?.message ?? error}`)
      }
      if (status === 'ok') {
        try {
          begin.commit?.(1)
        } catch {
          /* 额度记账失败不影响这次动作的结果 */
        }
      }
      return {
        ...result,
        to,
        awemeId,
        ...(result?.reason ? { reason: result.reason } : {}),
        receipt: { key, kind: 'share', status },
      }
    }

    try {
      page = await browser.page()
      keepAlive()
      await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((error) => {
        logger?.warn?.(`分享：打不开 ${target.url}：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
      const landed = String(page.url() ?? '')
      if (!landedOnTarget(landed, { url: target.url, videoId: awemeId })) {
        return settle(
          {
            ok: false,
            reason: 'wrong-page',
            url: target.url,
            说: '页面没有打开到目标视频，已停止，不会在那个页面上点任何东西。',
            landedUrl: landed,
          },
          'failed',
          `导航后页面不是目标视频：${landed}`,
        )
      }
      const blocked = await guard(page, { kind: 'page' })
      if (blocked) {
        return settle({ ...blocked, ok: false }, 'failed', `入口被守卫拦下：${blocked.reason ?? 'guard'}`)
      }

      try {
        title = String((await page.title()) ?? '')
          .replace(/\s*-\s*抖音\s*$/, '')
          .trim()
          .slice(0, 120)
      } catch {
        title = ''
      }

      // ①-0 S-16 F-1：点发送前先拍目标会话的私信基线（只读）。
      // 旧卡片会让「当前有匹配卡」被误当成成功；必须比较点击前后有没有新增。
      // readDm 会把页面切到私信首页再关面板，所以拍完基线要重新打开视频页，再继续分享流程。
      let baseline = { ok: false, reason: 'baseline-not-run', matched: 0, fingerprints: [], total: 0 }
      try {
        const baselineRead = await readDm(
          page,
          {
            mode: 'read',
            thread: to,
            limit: 10,
            exactOnly: true,
            cardSelector: SHARE.shareCard,
            cardAwemeId: awemeId,
            cardTitle: title,
          },
          { guard: () => guard(page, { kind: 'page' }), logger },
        )
        const baselineMessages = Array.isArray(baselineRead?.messages) ? baselineRead.messages : []
        const baselineCards = matchingOwnCards(baselineMessages)
        baseline = {
          ok: baselineRead?.ok === true,
          ...(baselineRead?.reason ? { reason: baselineRead.reason } : {}),
          matched: baselineCards.length,
          fingerprints: baselineCards.map(cardFingerprint),
          total: Number(baselineRead?.total) || baselineMessages.length,
        }
      } catch (error) {
        baseline = {
          ok: false,
          reason: 'baseline-error',
          matched: 0,
          fingerprints: [],
          total: 0,
          error: String(error?.message ?? error).slice(0, 200),
        }
      }
      if (!baseline.ok) {
        logger?.warn?.(`分享：点发送前拍私信基线失败（${baseline.reason ?? 'unknown'}）；没有基线就不会点发送`)
      }

      // 重新打开目标视频页（只是导航，不点任何东西）；后面的入口/候选流程照旧。
      await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((error) => {
        logger?.warn?.(`分享：重开目标视频页失败 ${target.url}：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
      const landedAgain = String(page.url() ?? '')
      if (!landedOnTarget(landedAgain, { url: target.url, videoId: awemeId })) {
        return settle(
          {
            ok: false,
            reason: 'wrong-page',
            url: target.url,
            说: '回完私信基线后页面没有回到目标视频，已停止，不会在那个页面上点任何东西。',
            landedUrl: landedAgain,
          },
          'failed',
          `回到视频页后页面不是目标视频：${landedAgain}`,
        )
      }
      const blockedAgain = await guard(page, { kind: 'page' })
      if (blockedAgain) {
        return settle(
          { ...blockedAgain, ok: false },
          'failed',
          `回到视频页后被守卫拦下：${blockedAgain.reason ?? 'guard'}`,
        )
      }

      // ① 唯一可见的分享入口（0 / >1 都不点）。
      const entry = await findUniqueVisible(page, SHARE.button)
      if (!entry.ok) {
        lastReason = 'share-entry-not-found'
        return settle(
          {
            ok: false,
            reason: 'share-entry-not-found',
            hits: entry.hits,
            url: target.url,
            说: '没找到唯一可见的「分享」按钮（0 个或多个）；没有点任何东西。',
          },
          'failed',
          `分享入口不唯一：hits=${entry.hits}`,
        )
      }

      // ② hover 出面板；新 UI hover 不出才补点一次入口（不是重试发送）。
      try {
        await entry.locator.hover({ timeout: 3000 })
      } catch {
        /* hover 不支持/超时：靠下面的点击兜底 */
      }
      await page.waitForTimeout(1200)
      const scanArgs = {
        panelSelector: SHARE.panel,
        friend: to,
        sendTexts: SHARE.sendTexts,
        targetAttr: SHARE.targetAttr,
        sendAttr: SHARE.sendAttr,
      }
      let scan = await page.evaluate(scanShareFriendsInPage, scanArgs).catch(() => null)
      if (!scan || scan.panel !== true) {
        try {
          await entry.locator.click({ timeout: 5000 })
        } catch (error) {
          logger?.warn?.(`分享入口点击失败：${error?.message ?? error}`)
        }
        await page.waitForTimeout(1200)
        scan = await page.evaluate(scanShareFriendsInPage, scanArgs).catch(() => null)
      }
      if (!scan || scan.panel !== true) {
        lastReason = 'share-panel-not-found'
        const shot = await dumpShot(page, 'share-panel')
        return settle(
          {
            ok: false,
            reason: 'share-panel-not-found',
            url: target.url,
            ...(shot ? { shot } : {}),
            说: '分享入口点过也没有出现分享面板（选择器可能改版，或者被风控拦住）。没有发送。',
          },
          'failed',
          '分享面板没打开',
        )
      }

      // ③ 精确全名找人（不做前缀匹配）；最近联系人里没有才用搜索框搜一次。
      let hits = Number(scan.count) || 0
      let searched = false
      if (hits === 0) {
        const input = await findUniqueVisible(page, SHARE.searchInput)
        if (input.ok) {
          const keyword = searchKeyword(to)
          try {
            await input.locator.fill(keyword)
          } catch {
            try {
              await input.locator.click({ timeout: 3000 })
              await page.keyboard.type(keyword)
            } catch (error) {
              logger?.warn?.(`分享搜索框输入失败：${error?.message ?? error}`)
            }
          }
          searched = true
          await page.waitForTimeout(1500)
          const again = await page.evaluate(scanShareFriendsInPage, scanArgs).catch(() => null)
          if (again && again.panel === true) scan = again
          hits = Number(scan?.count) || 0
        }
      }
      if (hits !== 1) {
        lastReason = 'not-unique'
        const shot = await dumpShot(page, 'share-friend')
        return settle(
          {
            ok: false,
            reason: 'not-unique',
            hits,
            searched,
            stage: 'friend',
            candidates: (scan?.candidates ?? []).map((row) => ({ index: row.index, hasButton: row.hasButton })),
            url: target.url,
            ...(shot ? { shot } : {}),
            说:
              `分享面板里精确匹配「${to}」的候选有 ${hits} 个（必须恰好 1 个）；` +
              '不猜、不按前缀匹配，也没有发送。',
          },
          'failed',
          `好友候选不唯一：hits=${hits}, searched=${searched}`,
        )
      }

      // 没有基线就不点发送：不知道点前有几张同视频卡片，就无法确认这次是不是「新增」。
      if (baseline.ok !== true) {
        return settle(
          {
            ok: false,
            reason: 'baseline-unavailable',
            url: target.url,
            ...(baseline.reason ? { baselineReason: baseline.reason } : {}),
            说:
              '点发送前没能读到目标会话的私信基线（读不到或读不准），' +
              '无法确认点击后是不是新增了卡片；没有发送。',
          },
          'failed',
          `点前私信基线不可用：${baseline.reason ?? 'unknown'}`,
        )
      }

      // ④ 唯一候选：有「分享」按钮就点它（一次）；否则点名字，再找唯一发送按钮。
      const candidate = (scan.candidates && scan.candidates[0]) || { index: 0, hasButton: true }
      const candidateIndex = Number.isFinite(Number(candidate.index)) ? Number(candidate.index) : 0
      const candidateSelector = `[${SHARE.targetAttr}="${candidateIndex}"]`
      if (candidate.hasButton) {
        try {
          await page.locator(candidateSelector).first().click({ timeout: 5000 })
        } catch (error) {
          lastReason = 'send-click-failed'
          return settle(
            {
              ok: false,
              reason: 'send-click-failed',
              url: target.url,
              说: `点分享按钮失败（没有重试，也没有补点）：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`,
            },
            'failed',
            '点分享按钮失败，未重试',
          )
        }
        sentClicked = true
      } else {
        try {
          await page.locator(candidateSelector).first().click({ timeout: 5000 })
        } catch (error) {
          lastReason = 'friend-click-failed'
          return settle(
            {
              ok: false,
              reason: 'friend-click-failed',
              url: target.url,
              说: `点好友候选失败（没有重试）：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`,
            },
            'failed',
            '点好友候选失败，未重试',
          )
        }
        await page.waitForTimeout(900)
        const send = await page
          .evaluate(markShareSendInPage, {
            panelSelector: SHARE.panel,
            sendTexts: SHARE.sendTexts,
            sendAttr: SHARE.sendAttr,
          })
          .catch(() => null)
        const sendCount = Number(send?.count) || 0
        if (sendCount !== 1) {
          lastReason = sendCount > 1 ? 'not-unique' : 'send-control-not-found'
          return settle(
            {
              ok: false,
              reason: lastReason,
              stage: 'send',
              hits: sendCount,
              url: target.url,
              说:
                sendCount > 1
                  ? '选中好友后出现了多个发送按钮，不知道点哪个；没有发送。'
                  : '选中好友后没找到发送按钮；没有发送。',
            },
            'failed',
            `发送按钮不唯一/不存在：hits=${sendCount}`,
          )
        }
        try {
          await page.locator(`[${SHARE.sendAttr}="0"]`).first().click({ timeout: 5000 })
        } catch (error) {
          lastReason = 'send-click-failed'
          return settle(
            {
              ok: false,
              reason: 'send-click-failed',
              url: target.url,
              说: `点发送按钮失败（没有重试）：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`,
            },
            'failed',
            '点发送按钮失败，未重试',
          )
        }
        sentClicked = true
      }

      // ⑤ 只点一次之后：等一拍，回读私信里有没有这次视频的卡片（复用 S-13 的 readDm）。
      await page.waitForTimeout(1500)
      const readback = await readDm(
        page,
        {
          mode: 'read',
          thread: to,
          limit: 10,
          exactOnly: true,
          cardSelector: SHARE.shareCard,
          cardAwemeId: awemeId,
          cardTitle: title,
        },
        { guard: () => guard(page, { kind: 'page' }), logger },
      )
      const messages = Array.isArray(readback?.messages) ? readback.messages : []
      const afterCards = matchingOwnCards(messages)
      const afterTotal = Number(readback?.total) || messages.length
      const added = hasAddedFingerprint(
        baseline.fingerprints,
        afterCards.map(cardFingerprint),
      )
      if (readback?.ok === true && afterCards.length > 0 && added) {
        return settle(
          {
            ok: true,
            verified: true,
            url: target.url,
            thread: to,
            readback: {
              ok: true,
              total: afterTotal,
              matchedCard: true,
              added: true,
              matched: afterCards.length,
              baselineMatched: baseline.matched,
              baselineTotal: baseline.total,
            },
            说: `已把视频卡分享给「${to}」，并在私信里回读到点击后新增的这张卡片。`,
          },
          'ok',
          `分享给「${to}」并回读确认到新增视频卡（点前 ${baseline.matched} 张 → 点后 ${afterCards.length} 张）`,
        )
      }
      return settle(
        {
          ok: false,
          reason: 'unverified',
          url: target.url,
          说:
            '已经把分享点了出去，但回读私信没确认到「这次新增」的卡片（可能没发成，也可能卡片文字/链接对不上；' +
            '如果会话里本来就有同视频的旧卡片，不会把旧卡片算成这次成功）。' +
            '不会重试；先用 action=dm 人工看一眼，再决定要不要 action=ledger reset。',
          readback: {
            ok: Boolean(readback?.ok),
            ...(readback?.reason ? { reason: readback.reason } : {}),
            matchedCard: afterCards.length > 0,
            added: false,
            matched: afterCards.length,
            baselineMatched: baseline.matched,
            baselineTotal: baseline.total,
            total: afterTotal,
          },
        },
        'unknown',
        `已点发送但回读没确认到新增卡片（readDm: ${readback?.reason ?? (readback?.ok ? 'no-new-match' : 'failed')}；` +
          `点前 ${baseline.matched} 张 → 点后 ${afterCards.length} 张）`,
      )
    } catch (error) {
      const message = String(error?.message ?? error)
      const closed = isBrowserClosedError(error)
      if (sentClicked) {
        return settle(
          {
            ok: false,
            reason: closed ? 'browser-closed' : 'unknown',
            ...(closed ? { browserClosed: true } : {}),
            说: '分享已经点过发送，但后一步出了异常，不确定有没有发出去；不会重试，先用 action=ledger 看收据。',
          },
          'unknown',
          `执行里抛异常${closed ? '（browser-closed）' : ''}：${message}`,
        )
      }
      return settle(
        {
          ok: false,
          reason: closed ? 'browser-closed' : lastReason || 'share-failed',
          ...(closed ? { browserClosed: true } : {}),
          说: `分享还没点发送就失败了，没有发出去：${message}`,
        },
        'failed',
        `执行里抛异常：${message}`,
      )
    } finally {
      try {
        begin.release?.()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
      try {
        await browser.close?.()
      } catch {
        /* 关不掉就交给空闲回收 */
      }
    }
  }

  return { share }
}
