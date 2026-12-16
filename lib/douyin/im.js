// 抖音私信读取（S-13）：列会话 / 读指定会话 / 逐个读任意会话 + 积压未读。
//
// 术语：这里的「会话」= **抖音私信里的会话**（消息列表里某个人的聊天），
// 不是 DSH 的 session，所以变量名用 thread，不用 session（规格书 S-13 术语澄清）。
//
// 三条硬纪律：
//   ① **只读**：不发消息、不点「标为已读」、不落盘截图、不把聊天内容转发到 QQ；
//   ② 返回体必须如实带 `markedRead:false`，并说明「点开会话会把未读清掉」（平台行为，
//      mode=read/all 一打开就等于替用户消费了未读）；
//   ③ **面板必须关**：它会盖住整个页面，不关的话下一次读页面读到的是面板内容。
//
// 三档都是正式能力（v3 定稿）：list 只列会话；read 读指定会话；all 枚举会话并逐个读。
import { IM } from './selectors.js'
import { closePanel, openPanel, waitAny } from './panels.js'

const MODES = ['list', 'read', 'all']
const MAX_THREADS = 50

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ── 页内函数（不能引用模块里的任何变量）────────────────────────────────────

/** 读会话列表：标题 / 预览 / 未读角标 / 是不是群聊（只读文字，不点任何一条）。 */
async function readThreadsInPage(args) {
  const rows = [...document.querySelectorAll(args.rowSelector)]
  const pick = (root, selectors) => {
    for (const selector of selectors) {
      let node = null
      try {
        node = root.querySelector(selector)
      } catch {
        node = null
      }
      if (node) return node
    }
    return null
  }
  const out = []
  for (let index = 0; index < rows.length && index < args.max; index++) {
    const el = rows[index]
    const lines = String(el.innerText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    const titleNode = pick(el, args.titleSelectors)
    const title = normalize(el, titleNode) || lines[0] || ''
    // 未读角标：找不到角标元素 = 没有红点（0）；角标元素在但数字读不出 = null（不猜）。
    let unread = 0
    let badgeSeen = false
    for (const selector of args.badgeSelectors) {
      let node = null
      try {
        node = el.querySelector(selector)
      } catch {
        node = null
      }
      if (!node) continue
      badgeSeen = true
      const digits = String(node.textContent || '').replace(/[^\d]/g, '')
      unread = digits ? Number(digits) : null
      break
    }
    const text = lines.join(' ')
    out.push({
      index,
      title: String(title).slice(0, 60),
      preview: lines.slice(1).join(' ').slice(0, 160),
      unread,
      unreadBasis: badgeSeen ? 'badge' : 'no-badge',
      isGroup: args.groupSelectors.some((selector) => {
        try {
          return Boolean(el.querySelector(selector))
        } catch {
          return false
        }
      }),
      rawLength: text.length,
    })
  }
  return out

  function normalize(_el, node) {
    return node ? String(node.textContent || node.innerText || '').trim() : ''
  }
}

/** 读当前会话的消息：方向用 `closest(isFromMe)` 判，空正文的当不支持的类型。 */
async function readMessagesInPage(args) {
  const nodes = [...document.querySelectorAll(args.itemSelector)]
  const rows = []
  for (const el of nodes) {
    const text = String(el.innerText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ')
      .trim()
    const fromMe = Boolean(args.fromMeSelector && el.closest(args.fromMeSelector))
    let shareCard = false
    let cardMatchesThisVideo = false
    let shareSignals = null
    if (args.cardSelector) {
      try {
        let cardNode = el.querySelector(args.cardSelector)
        if (!cardNode && typeof el.matches === 'function' && el.matches(args.cardSelector)) cardNode = el
        if (!cardNode && typeof el.closest === 'function') cardNode = el.closest(args.cardSelector)
        if (cardNode) {
          shareCard = true
          const anchors = [...cardNode.querySelectorAll('a[href]')]
          const hrefs = anchors.map((a) => String(a.getAttribute('href') || a.href || ''))
          if (args.cardAwemeId && hrefs.some((href) => href.includes(String(args.cardAwemeId)))) {
            cardMatchesThisVideo = true
          }
          if (!cardMatchesThisVideo && args.cardTitle && text.includes(String(args.cardTitle))) {
            cardMatchesThisVideo = true
          }
          // 2026-12-15：把「这张卡指向什么」的原始 DOM 信号带出去（href / data-* / 文本），
          // Node 侧用 buildShareCardInfo() 解析成 cardType / awemeId / cid / url。
          // 在页内只负责取信号，不做判断——这样纯函数可以离线单测。
          const attrs = []
          const scanNodes = [cardNode, ...cardNode.querySelectorAll('*')]
          for (const node of scanNodes) {
            if (!node.attributes) continue
            for (const at of node.attributes) {
              if (/^(href|data-.*(id|aweme|comment|cid))/i.test(at.name)) attrs.push([at.name, String(at.value).slice(0, 500)])
              if (attrs.length >= 80) break
            }
            if (attrs.length >= 80) break
          }
          shareSignals = {
            hrefs: hrefs.slice(0, 12),
            anchorTexts: anchors
              .map((a) => String(a.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120))
              .slice(0, 12),
            attrs,
            text: text.slice(0, 400),
            commentHint: /评论/.test(text),
          }
        }
      } catch {
        /* 卡片识别失败只影响这个附加字段，不影响消息读取 */
      }
    }
    rows.push(
      text
        ? {
            from: fromMe ? 'me' : 'them',
            text: text.slice(0, 1000),
            ...(shareCard ? { shareCard: true, shareSignals } : {}),
            ...(cardMatchesThisVideo ? { cardMatchesThisVideo: true } : {}),
          }
        : {
            from: fromMe ? 'me' : 'them',
            text: '',
            type: 'unsupported',
            ...(shareCard ? { shareCard: true, shareSignals } : {}),
            ...(cardMatchesThisVideo ? { cardMatchesThisVideo: true } : {}),
          },
    )
  }
  // 聊天窗口一般「最新在底部」：取最后 limit 条（顺序口径标在返回体里，真机核对后再收紧）。
  const sliced = rows.slice(-args.limit)
  return { total: rows.length, rows: sliced, order: 'dom-tail' }
}

/** 把 //host/x 或 /path 这种 href 补成完整的 https URL；认不出原样返回。 */
function normalizeShareHref(href) {
  const raw = String(href ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith('//')) return `https:${raw}`
  if (raw.startsWith('/')) return `https://www.douyin.com${raw}`
  return raw
}

/** 从分享卡的 href 里解析目标：作品 id（video/note/modal_id…）和评论 id（cid/comment_id…）。 */
export function parseShareHref(href) {
  const raw = String(href ?? '').trim()
  if (!raw) return { awemeId: null, cid: null }
  let awemeId = null
  let cid = null
  const path = raw.match(/\/(?:video|note|slides)\/(\d{6,})/)
  if (path) awemeId = path[1]
  let query = ''
  const qIndex = raw.indexOf('?')
  if (qIndex >= 0) query = raw.slice(qIndex + 1)
  const hashIndex = query.indexOf('#')
  if (hashIndex >= 0) query = query.slice(0, hashIndex)
  const params = {}
  for (const pair of query.split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    const k = eq >= 0 ? pair.slice(0, eq) : pair
    const v = eq >= 0 ? pair.slice(eq + 1) : ''
    try {
      params[decodeURIComponent(k)] = decodeURIComponent(v)
    } catch {
      params[k] = v
    }
  }
  if (!awemeId) {
    for (const k of ['modal_id', 'aweme_id', 'awemeId', 'item_id', 'itemId']) {
      if (params[k] && /^\d{6,}$/.test(params[k])) {
        awemeId = params[k]
        break
      }
    }
  }
  for (const k of ['cid', 'comment_id', 'commentId', 'commentid']) {
    if (params[k]) {
      cid = String(params[k])
      break
    }
  }
  return { awemeId, cid }
}

/**
 * 把页内读到的分享卡信号（hrefs / attrs / text）解析成「指向什么」。
 * 拿不到的字段一律 null（不编）；cardTypeBasis 说明类型是怎么判的。
 * 真机会话里目前没有分享卡（2026-12-15 诊断：只有 3 条文字消息）——这套结构按
 * `MessageItemShareAweme` 常见 DOM（a[href] + data-*）写，待真机有卡时确认。
 */
export function buildShareCardInfo(signals = {}) {
  const hrefs = Array.isArray(signals.hrefs) ? signals.hrefs.map((h) => String(h ?? '')) : []
  const attrs = Array.isArray(signals.attrs) ? signals.attrs : []
  let awemeId = null
  let cid = null
  let url = null
  for (const href of hrefs) {
    const parsed = parseShareHref(href)
    if (parsed.awemeId && !awemeId) {
      awemeId = parsed.awemeId
      url = normalizeShareHref(href)
    }
    if (parsed.cid && !cid) cid = parsed.cid
  }
  for (const pair of attrs) {
    if (!Array.isArray(pair)) continue
    const name = String(pair[0] ?? '').toLowerCase()
    const value = String(pair[1] ?? '').trim()
    if (!awemeId && /(^|[-_])(aweme|item)[-_]?id$/.test(name) && /^\d{6,}$/.test(value)) awemeId = value
    if (!cid && /(^|[-_])(cid|comment[-_]?id)$/.test(name) && value) cid = value
  }
  if (!awemeId) {
    const fromText = String(signals.text ?? '').match(/(?:douyin\.com)?\/(?:video|note)\/(\d{6,})/)
    if (fromText) awemeId = fromText[1]
  }
  if (!awemeId && !cid) {
    return { cardType: null, cardTypeBasis: null, awemeId: null, cid: null, url: null, title: null, commentSummary: null }
  }
  if (!url) {
    if (awemeId && cid) url = hrefs.find((h) => parseShareHref(h).cid) ? normalizeShareHref(hrefs.find((h) => parseShareHref(h).cid)) : null
    if (!url) url = hrefs.find((h) => parseShareHref(h).awemeId || parseShareHref(h).cid) ? normalizeShareHref(hrefs.find((h) => parseShareHref(h).awemeId || parseShareHref(h).cid)) : null
  }
  if (!url && awemeId) url = `https://www.douyin.com/video/${awemeId}`
  const commentType = Boolean(cid) || signals.commentHint === true
  const cardType = commentType ? 'comment' : 'video'
  const cardTypeBasis = cid ? 'cid' : signals.commentHint === true ? 'commentText' : 'videoHref'
  const cleanText = String(signals.text ?? '').replace(/\s+/g, ' ').trim()
  return {
    cardType,
    cardTypeBasis,
    awemeId: awemeId ?? null,
    cid: cid ?? null,
    url: url ?? null,
    title: cardType === 'video' && cleanText ? cleanText.slice(0, 120) : null,
    commentSummary: cardType === 'comment' && cleanText ? cleanText.slice(0, 160) : null,
  }
}

/** 把页内带回来的 shareSignals 变成对外的卡片字段；非分享卡原样返回。 */
export function finalizeShareCardRow(row) {
  if (!row || row.shareCard !== true) return row
  const { shareSignals, ...rest } = row
  return { ...rest, ...buildShareCardInfo(shareSignals || {}) }
}

/** 读会话标题（用来确认真的切过去了）。 */
async function readChatTitleInPage(args) {
  for (const selector of args.titleSelectors) {
    let node = null
    try {
      node = document.querySelector(selector)
    } catch {
      node = null
    }
    if (node) {
      const text = String(node.textContent || node.innerText || '').trim()
      if (text) return text
    }
  }
  return ''
}

/**
 * 参数校验（**不碰页面**）。工具层在 `page()` 之前先调一次，
 * 这样参数不合法时连浏览器都不会启动；readDm 内部也再调一次（模块被直接调用时同样安全）。
 * 返回拒绝对象，或 `null`（参数可用）。
 */
export function validateDmOptions(options = {}) {
  const mode = String(options.mode ?? 'list').trim() || 'list'
  if (!MODES.includes(mode)) {
    return { ok: false, reason: 'bad-mode', mode, modes: MODES, 说: 'mode 只能是 list（只列会话）/ read（读指定会话）/ all（逐个读）。' }
  }
  const thread = String(options.thread ?? '').trim()
  if (mode === 'read' && !thread) {
    return { ok: false, reason: 'need-thread', 说: 'mode=read 必须给 thread（会话昵称或标识）。' }
  }
  return null
}

/**
 * 读抖音私信。
 *
 * @param {import('playwright-core').Page} page
 * @param {{mode?:string, thread?:string, limit?:number, threadLimit?:number, budgetMs?:number, includeUnread?:boolean}} options
 * @param {{guard?: () => Promise<object|null>, logger?: any}} helpers `guard` 返回拒绝对象或 null（S-02）
 */
export async function readDm(page, options = {}, helpers = {}) {
  const { guard, logger } = helpers
  // 参数校验在最前面：不合法的 mode 连页面都不碰。
  const invalid = validateDmOptions(options)
  if (invalid) return invalid
  const mode = String(options.mode ?? 'list').trim() || 'list'
  const thread = String(options.thread ?? '').trim()
  const limit = clamp(options.limit ?? 10, 1, 50)
  const threadLimit = clamp(options.threadLimit ?? 10, 1, MAX_THREADS)
  const budgetMs = clamp(options.budgetMs ?? 120000, 10000, 300000)
  const includeUnread = options.includeUnread !== false
  const deadline = Date.now() + budgetMs

  await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  await page.waitForTimeout(2500)
  // S-02：登录墙/验证码优先于一切读动作。
  // 传 page 进去：写动作注入的 guard 是 (page, options) => douyin.guard(page, options)；
  // 不传 page 会让守卫里的 detectGate(undefined) 抛异常（2026-12-15 真机第一跑踩到）。
  const blocked = typeof guard === 'function' ? await guard(page, { kind: 'page' }) : null
  if (blocked) return blocked

  const opened = await openPanel(page, 'im', { timeoutMs: 8000 }).catch((error) => ({
    ok: false,
    error: String(error?.message ?? error),
  }))
  if (!opened.ok) {
    return {
      ok: false,
      reason: 'panel-unavailable',
      mode,
      说: '打开抖音私信面板失败（入口没找到或列表一直不出现）。可能没登录、页面改版，或者被风控拦住。',
      detail: opened.error,
    }
  }

  const partial = { markedRead: false }
  try {
    const threads = await page
      .evaluate(readThreadsInPage, {
        rowSelector: IM.conversationRow,
        titleSelectors: IM.convTitle,
        badgeSelectors: IM.unreadBadge,
        groupSelectors: IM.groupMark,
        max: 20,
      })
      .catch((error) => {
        logger?.warn?.(`抖音私信会话列表读取失败：${error?.message ?? error}`)
        return []
      })
    const list = Array.isArray(threads) ? threads : []
    const unreadTotal = list.reduce((sum, row) => sum + Math.max(0, Number(row.unread) || 0), 0)
    const unreadThreads = list.filter((row) => Number(row.unread) > 0).length

    if (mode === 'list') {
      return {
        ok: true,
        mode,
        via: 'dom',
        ...partial,
        threads: list.map((row) => ({
          title: row.title,
          preview: row.preview,
          unread: row.unread,
          ...(row.unreadBasis === 'no-badge' ? { unreadNote: '这条没有红点（按 0 算）' } : {}),
          ...(row.unread === null ? { unreadUnreadable: true } : {}),
          ...(row.isGroup ? { isGroup: true } : {}),
        })),
        unreadTotal,
        unreadThreads,
        note:
          '这是会话列表；点开会话会把未读清掉，所以只列不点。没有红点不等于没有新消息。' +
          (includeUnread ? '' : '（includeUnread=false：仍然列出全部会话，只是没特别标积压。）'),
      }
    }

    if (mode === 'read' || mode === 'all') {
      const match = pickThread(list, thread, mode === 'read', { exactOnly: options.exactOnly === true })
      if (mode === 'read' && match.error === 'ambiguous') {
        return {
          ok: false,
          reason: 'ambiguous',
          mode,
          thread,
          candidates: match.candidates.slice(0, 10),
          说: `「${thread}」在会话列表里命中 ${match.candidates.length} 个，不猜是哪个；换个更完整的昵称再试。`,
        }
      }
      if (mode === 'read' && match.error === 'not-found') {
        return {
          ok: false,
          reason: 'thread-not-found',
          mode,
          thread,
          threads: list.map((row) => row.title).slice(0, 20),
          说: `会话列表里没找到「${thread}」。上面是这次读到的会话标题，挑一个再试。`,
        }
      }

      if (mode === 'read') {
        const one = match.thread
        if (one.isGroup) {
          return { ok: false, reason: 'group-skip', mode, thread, 说: '这条看起来是群聊；群聊识别不可靠，本期一律跳过（怕读错人的消息）。' }
        }
        const read = await readOne(page, one, limit)
        return {
          ok: read.ok,
          mode,
          ...partial,
          thread: { title: one.title, unread: one.unread, ...(one.isGroup ? { isGroup: true } : {}) },
          ...(read.ok
            ? {
                messages: read.messages,
                total: read.total,
                order: read.order,
                openedThreads: 1,
                note: '只读这次会话；没有发消息，也没有主动标已读。打开会话会让平台把这条的未读清掉（点了就算已读）。',
              }
            : { reason: read.reason, 说: read.说 }),
        }
      }

      // mode=all：按「有未读优先、其次最近有预览的」排序，逐个读。
      const grouped = list.filter((row) => !row.isGroup)
      const ordered = [...grouped].sort((a, b) => {
        const ua = Number(a.unread) || 0
        const ub = Number(b.unread) || 0
        if (ua !== ub) return ub - ua
        return a.index - b.index
      })
      const picked = ordered.slice(0, threadLimit)
      const results = []
      let stopped = ''
      for (const one of picked) {
        if (Date.now() >= deadline) {
          stopped = 'budget'
          break
        }
        const read = await readOne(page, one, limit, deadline)
        if (read.ok) {
          results.push({
            title: one.title,
            unread: one.unread,
            messages: read.messages,
            total: read.total,
            order: read.order,
          })
        } else {
          results.push({ title: one.title, unread: one.unread, error: read.reason, detail: read.说 })
        }
      }
      if (!stopped && ordered.length > picked.length) stopped = 'thread-limit'
      const readOk = results.filter((row) => !row.error)
      return {
        ok: readOk.length > 0,
        mode,
        via: 'dom',
        ...partial,
        threadsRead: readOk.length,
        threads: results,
        listedThreads: list.length,
        groupsSkipped: list.filter((row) => row.isGroup).length,
        // F11：跑完也必须显式给 partial:false（只有预算/上限耗尽才是 true）。
        ...(stopped ? { partial: true, stopReason: stopped } : { partial: false }),
        ...(readOk.length ? {} : { reason: 'no-thread-read', 说: '一个会话都没读成：可能都打不开，或者时间预算一到就停了。' }),
        note:
          '逐个读了这些会话；没有发消息、也没有主动标已读。' +
          '打开会话会让平台把该会话的未读清掉，所以这也是「会消费未读」的操作。没有红点不等于没有新消息。' +
          (stopped === 'budget' ? '（时间预算用完就停了，part 是因为预算，不是读全了。）' : ''),
      }
    }

    return { ok: false, reason: 'bad-mode', mode, modes: MODES, 说: 'mode 只能是 list / read / all。' }
  } finally {
    // 面板必须关：它会盖住整个页面。
    await closePanel(page, 'im').catch(() => {})
  }

  /** 打开一个会话 → 读最近 limit 条 → 点返回箭头回列表。 */
  async function readOne(p, one, perThreadLimit, stopAt = Number.POSITIVE_INFINITY) {
    const rowLocator = p.locator(IM.conversationRow).nth(one.index)
    try {
      await rowLocator.click({ timeout: 5000 })
    } catch (error) {
      return { ok: false, reason: 'open-failed', 说: `点开会话「${one.title}」失败：${error?.message ?? error}` }
    }
    // 等聊天区出现（最多 6 秒）。
    const ready = await waitAny(p, [...IM.messageItem, ...IM.chatTitle], 6000)
    if (!ready && Date.now() >= stopAt) {
      await backToList(p)
      return { ok: false, reason: 'budget', 说: `读「${one.title}」时时间预算用完了。` }
    }
    let payload = null
    try {
      payload = await p.evaluate(readMessagesInPage, {
        itemSelector: IM.messageItem[0],
        fromMeSelector: IM.fromMe,
        limit: perThreadLimit,
        cardSelector: String(options.cardSelector ?? '') || IM.shareCard,
        cardAwemeId: String(options.cardAwemeId ?? ''),
        cardTitle: String(options.cardTitle ?? ''),
      })
    } catch (error) {
      await backToList(p)
      return { ok: false, reason: 'read-failed', 说: `读「${one.title}」的消息失败：${error?.message ?? error}` }
    }
    await backToList(p)
    if (!payload || !Array.isArray(payload.rows)) {
      return { ok: false, reason: 'read-failed', 说: `读「${one.title}」的消息没拿到结果。` }
    }
    // F10：一条消息都没读到 = 没读成功（选择器漂移/没加载完），不能当「读完了」。
    if (!payload.rows.length) {
      return {
        ok: false,
        reason: 'empty-thread',
        说: `打开了「${one.title}」，但一条消息都没读到（选择器可能改版，或者聊天区还没加载出来）；这次不算读成功。`,
      }
    }
    return {
      ok: true,
      messages: payload.rows.map(finalizeShareCardRow),
      total: Number(payload.total) || 0,
      order: String(payload.order || ''),
    }
  }

  /** 点返回箭头回会话列表（找不到就按 Esc 兜底）。只点一次。 */
  async function backToList(p) {
    for (const selector of IM.back) {
      try {
        const loc = p.locator(selector).first()
        if (await loc.count()) {
          await loc.click({ timeout: 3000 })
          await p.waitForTimeout(800)
          return true
        }
      } catch {
        /* 试下一个候选 */
      }
    }
    try {
      await p.keyboard.press('Escape')
      await p.waitForTimeout(500)
    } catch {
      /* 忽略 */
    }
    return false
  }
}

/**
 * 在会话列表里找目标（F9）：**先精确全名，再前缀匹配**；不做「反向包含」——
 * `thread:'小明同学'` 绝不能落到「小明」头上（那会读错人的私聊），宁可 not-found。
 * 返回 `{thread}` 或 `{error:'not-found'|'ambiguous', candidates}`。
 */
export function pickThread(list, thread, mustMatch = true, options = {}) {
  const wanted = normalizeText(thread)
  if (!wanted) return { error: 'not-found', candidates: [] }
  if (!mustMatch) return { thread: null, candidates: [] }
  const titles = list.map((row) => ({ row, title: normalizeText(row.title) }))
  const exact = titles.filter((item) => item.title === wanted)
  if (exact.length === 1) return { thread: exact[0].row }
  if (exact.length > 1) return { error: 'ambiguous', candidates: exact.map((item) => item.row.title) }
  if (options?.exactOnly === true) return { error: 'not-found', candidates: [] }
  const prefix = titles.filter((item) => item.title.startsWith(wanted))
  if (prefix.length === 1) return { thread: prefix[0].row, match: 'prefix' }
  if (prefix.length > 1) return { error: 'ambiguous', candidates: prefix.map((item) => item.row.title) }
  return { error: 'not-found', candidates: [] }
}

// ── 私信发送（2026-12-15 新增）───────────────────────────────────────────────
//
// 真机只读诊断（2026-12-14，会话「零号_夏生_ZZZ」）确认的页面结构：
//   · 点私信入口 → 会话行可见 → 单击会话行 → `[data-e2e="msg-input"]` 可见；
//   · 输入框 = `[data-e2e="msg-input"] [contenteditable="true"]`（Slate，data-placeholder="发送消息"）；
//   · 发送按钮 = 唯一一个 `svg.e2e-send-msg-btn`（`messageMsgInputpublishBtn`），点它发送；
//   · 这张页面上**没有**「回复某条消息」的菜单/按钮（hover 最后一条也不会出现），
//     所以不做「引用某条私信」这个参数（不猜、不写假实现）。
//
// 回读判据：发送前拍下消息的（方向 + 正文）多重集，发送后必须有**新增的、from:'me' 的**
// 匹配正文才算 verified；只判「页面里存在这句话」或只看正文不看方向，都会把旧消息 /
// 对方发来的同文本消息当成自己刚发出去的（与评论 F2 同一条纪律）。

/** 私信正文上限（本插件护栏；平台的真实上限没有测过）。 */
export const DM_TEXT_MAX = 500

/** 发私信的参数校验（不碰页面）。返回拒绝对象或 null。 */
export function validateDmSendOptions(options = {}) {
  const thread = normalizeText(options.thread)
  if (!thread) {
    return { ok: false, reason: 'need-thread', 说: '发私信需要 thread：目标会话的昵称（精确全名，不能有歧义）。' }
  }
  const text = String(options.text ?? '').trim()
  if (!text) return { ok: false, reason: 'need-text', 说: '发私信需要 text（要发的文字）。' }
  if (text.length > DM_TEXT_MAX) {
    return {
      ok: false,
      reason: 'text-too-long',
      length: text.length,
      cap: DM_TEXT_MAX,
      说: `私信正文 ${text.length} 字，超过本插件护栏 ${DM_TEXT_MAX} 字，没发（平台上限没测过，先用保守值）。`,
    }
  }
  return null
}

/** 多重集差集：after 里比 before 多出来的正文（归一化后）。 */
export function addedDmTexts(before, after) {
  const left = new Map()
  for (const row of before ?? []) {
    const key = normalizeText(row)
    left.set(key, (left.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after ?? []) {
    const key = normalizeText(row)
    const remain = left.get(key) ?? 0
    if (remain > 0) left.set(key, remain - 1)
    else added.push(key)
  }
  return added
}

/**
 * 私信回读的多重集差集（带方向）：只返回 after 里比 before 多出来的、`from === 'me'` 的正文。
 *
 * 键是「方向 + 归一化正文」：对方发来的同文本新消息不算自己发出去的；即使对方之前发过同文，
 * 自己新增的那条仍算新增（按方向分别计数，不会互相抵消）。
 */
export function addedOwnDmTexts(beforeRows, afterRows) {
  const keyOf = (row) => `${row?.from === 'me' ? 'me' : 'them'}\u0000${normalizeText(row?.text)}`
  const left = new Map()
  for (const row of beforeRows ?? []) {
    const k = keyOf(row)
    left.set(k, (left.get(k) ?? 0) + 1)
  }
  const added = []
  for (const row of afterRows ?? []) {
    const k = keyOf(row)
    const remain = left.get(k) ?? 0
    if (remain > 0) {
      left.set(k, remain - 1)
      continue
    }
    if (row?.from === 'me') added.push(normalizeText(row?.text))
  }
  return added
}

function flatDmText(value) {
  return normalizeText(value).replace(/[\u200b-\u200d\ufeff]/g, '').trim()
}

/**
 * 打开一个会话并发送一条私信（**不碰写闸**：gate 的 begin/receipt/commit 在 dm-send.js 里）。
 * 返回 `{status:'ok'|'failed'|'unknown', result, note}`，与 actions.js 的 writeSession body 同形状。
 * `helpers.guard(page)` 返回拒绝对象或 null。
 */
export async function sendDm(page, options = {}, helpers = {}) {
  const { guard, logger } = helpers
  const invalid = validateDmSendOptions(options)
  if (invalid) return { status: 'failed', note: '参数不合法', result: invalid }

  const wantedThread = normalizeText(options.thread)
  const text = String(options.text ?? '').trim()
  const want = normalizeText(text)
  const exactOnly = options.exactOnly !== false

  await page.goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
  await page.waitForTimeout(2500)
  const blocked = typeof guard === 'function' ? await guard(page, { kind: 'page' }) : null
  if (blocked) {
    return { status: 'failed', note: `入口被守卫拦下：${blocked.reason ?? 'guard'}`, result: blocked }
  }

  const opened = await openPanel(page, 'im', { timeoutMs: 8000 }).catch((error) => ({
    ok: false,
    error: String(error?.message ?? error),
  }))
  if (!opened.ok) {
    return {
      status: 'failed',
      note: `打开私信面板失败：${String(opened.error ?? '').slice(0, 160)}`,
      result: {
        ok: false,
        reason: 'panel-unavailable',
        说: '打开抖音私信面板失败（入口没找到或列表一直不出现）。可能没登录、页面改版，或者被风控拦住。',
        detail: opened.error,
      },
    }
  }

  const threads = await page
    .evaluate(readThreadsInPage, {
      rowSelector: IM.conversationRow,
      titleSelectors: IM.convTitle,
      badgeSelectors: IM.unreadBadge,
      groupSelectors: IM.groupMark,
      max: 50,
    })
    .catch((error) => {
      logger?.warn?.(`发私信：会话列表读取失败：${error?.message ?? error}`)
      return []
    })
  const list = Array.isArray(threads) ? threads : []
  const match = pickThread(list, wantedThread, true, { exactOnly })
  if (match.error === 'ambiguous') {
    return {
      status: 'failed',
      note: `目标会话有 ${match.candidates.length} 个同名/前缀候选`,
      result: {
        ok: false,
        reason: 'ambiguous',
        thread: wantedThread,
        candidates: match.candidates.slice(0, 10),
        说: `「${wantedThread}」在会话列表里命中 ${match.candidates.length} 个，不猜是哪个；换个更完整的昵称再试。`,
      },
    }
  }
  if (match.error === 'not-found') {
    return {
      status: 'failed',
      note: `会话列表里没找到「${wantedThread}」`,
      result: {
        ok: false,
        reason: 'thread-not-found',
        thread: wantedThread,
        threads: list.map((row) => row.title).slice(0, 20),
        说: `会话列表里没找到「${wantedThread}」。上面是这次读到的会话标题，挑一个再试。`,
      },
    }
  }
  if (match.thread?.isGroup) {
    return {
      status: 'failed',
      note: '目标是群聊，跳过',
      result: {
        ok: false,
        reason: 'group-skip',
        thread: wantedThread,
        说: '这条看起来是群聊；群聊识别不可靠，本期私信发送一律跳过（怕发错人）。',
      },
    }
  }

  // 点开这条会话（单击，真机里 readDm 就是这样打开的；只点一次）。
  try {
    await page.locator(IM.conversationRow).nth(Number(match.thread.index) || 0).click({ timeout: 5000 })
  } catch (error) {
    return {
      status: 'failed',
      note: `点开会话「${match.thread.title}」失败`,
      result: {
        ok: false,
        reason: 'open-failed',
        thread: wantedThread,
        说: `点开会话「${match.thread.title}」失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}。没有发任何消息。`,
      },
    }
  }

  // 等到输入框可见（最多 8 秒）；可见才说明会话真的打开了。
  let editorReady = false
  const readyDeadline = Date.now() + 8000
  while (Date.now() < readyDeadline) {
    try {
      const loc = page.locator(IM.editor[0]).first()
      if ((await loc.count()) && (typeof loc.isVisible !== 'function' || (await loc.isVisible()))) {
        editorReady = true
        break
      }
    } catch {
      /* 还没渲染好，继续等 */
    }
    await page.waitForTimeout(250)
  }
  if (!editorReady) {
    return {
      status: 'failed',
      note: '点了会话但输入框一直不可见',
      result: {
        ok: false,
        reason: 'chat-not-open',
        thread: wantedThread,
        说: '点了会话，但 8 秒内没看到私信输入框出现（可能没点开、页面改版，或聊天区没加载）。没有输入、没有发送。',
      },
    }
  }

  // 发送前的基线：消息条数 + 正文（回读必须看到“新增的匹配消息”）。
  const readArgs = {
    itemSelector: IM.messageItem[0],
    fromMeSelector: IM.fromMe,
    limit: 100,
    cardSelector: '',
    cardAwemeId: '',
    cardTitle: '',
  }
  const baseline = await page.evaluate(readMessagesInPage, readArgs).catch(() => null)
  const beforeRows = Array.isArray(baseline?.rows) ? baseline.rows : []
  const beforeTotal = Number.isFinite(Number(baseline?.total)) ? Number(baseline.total) : beforeRows.length

  const editorLoc = page.locator(IM.editor[0]).first()
  const editorCount = await page.locator(IM.editor[0]).count().catch(() => 0)
  if (editorCount !== 1) {
    return {
      status: 'failed',
      note: `私信输入框命中 ${editorCount} 个，不唯一`,
      result: {
        ok: false,
        reason: 'editor-not-unique',
        hits: editorCount,
        thread: wantedThread,
        说: `私信输入框命中 ${editorCount} 个（必须恰好 1 个），没有输入、没有发送。`,
      },
    }
  }

  // 输入：fill 会派发 input 事件，Slate 编辑器能收到（2026-12-15 真机 staging 验证：
  // fill 后 innerText 就是正文，未点发送、随后 reload 丢弃；没给任何人发过测试消息）。
  try {
    await editorLoc.click({ timeout: 3000 }).catch(() => {})
    await editorLoc.fill(text, { timeout: 5000 })
  } catch (error) {
    return {
      status: 'failed',
      note: `私信输入框填不进去：${String(error?.message ?? error).slice(0, 200)}`,
      result: {
        ok: false,
        reason: 'input-failed',
        thread: wantedThread,
        draft: text,
        说: `私信输入框填不进去：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}。没有点发送。`,
      },
    }
  }
  await page.waitForTimeout(400)
  let typedValue = ''
  try {
    typedValue = await editorLoc.innerText()
  } catch {
    typedValue = ''
  }
  const gotFlat = flatDmText(typedValue)
  const wantFlat = flatDmText(text)
  const head = wantFlat.slice(0, 20)
  if (!gotFlat || !gotFlat.includes(head)) {
    return {
      status: 'failed',
      note: `输入后回读不一致（编辑器里是「${gotFlat.slice(0, 40)}」）`,
      result: {
        ok: false,
        reason: 'input-mismatch',
        thread: wantedThread,
        draft: text,
        editorText: gotFlat.slice(0, 80),
        说: '文字没有可靠地写进私信输入框（回读对不上）；没点发送，不会重发。',
      },
    }
  }

  // 发送按钮：必须唯一、可见；只点一次，点了就绝不补点。
  const sendCount = await page.locator(IM.sendButton[0]).count().catch(() => 0)
  if (sendCount !== 1) {
    return {
      status: 'failed',
      note: `私信发送按钮命中 ${sendCount} 个（应为 1）`,
      result: {
        ok: false,
        reason: 'send-not-unique',
        hits: sendCount,
        thread: wantedThread,
        draft: text,
        说: `私信发送按钮命中 ${sendCount} 个（必须恰好 1 个），没点。话在 draft 里。`,
      },
    }
  }
  const sendLoc = page.locator(IM.sendButton[0]).first()
  if (typeof sendLoc.isVisible === 'function' && !(await sendLoc.isVisible().catch(() => true))) {
    return {
      status: 'failed',
      note: '私信发送按钮不可见',
      result: {
        ok: false,
        reason: 'send-not-visible',
        thread: wantedThread,
        draft: text,
        说: '私信发送按钮在 DOM 里但不可见，没点。话在 draft 里。',
      },
    }
  }
  try {
    await sendLoc.click({ timeout: 5000 })
  } catch (error) {
    return {
      status: 'unknown',
      note: `点私信发送按钮时抛异常（可能已发出）：${String(error?.message ?? error).slice(0, 200)}`,
      result: {
        ok: false,
        reason: 'unknown',
        thread: wantedThread,
        text,
        draft: text,
        说:
          `点「发送」时抛了异常（${String(error?.message ?? error).split('\n')[0].slice(0, 160)}）。这次点击**可能已经生效**；` +
          '不确定发没发出，不会重发。先去那条会话看一眼再决定。收据记 unknown。',
      },
    }
  }

  // 回读：等 2.5 秒；没看到就再等 1.5 秒补读一次（**不重发**）。
  await page.waitForTimeout(2500)
  let after = await page.evaluate(readMessagesInPage, readArgs).catch(() => null)
  let afterRows = Array.isArray(after?.rows) ? after.rows : []
  let added = addedOwnDmTexts(beforeRows, afterRows)
  let afterTotal = Number.isFinite(Number(after?.total)) ? Number(after.total) : afterRows.length
  const matches = () => added.some((row) => row === want || (row.length > 0 && row.includes(want)))
  if (!(afterTotal > beforeTotal && matches())) {
    await page.waitForTimeout(1500)
    after = await page.evaluate(readMessagesInPage, readArgs).catch(() => null)
    afterRows = Array.isArray(after?.rows) ? after.rows : []
    added = addedOwnDmTexts(beforeRows, afterRows)
    afterTotal = Number.isFinite(Number(after?.total)) ? Number(after.total) : afterRows.length
  }
  // 判据是「（方向 + 正文）多重集里多出一条 from:'me' 的正文匹配新消息」，**不**额外要求总数 +1：
  // 2026-12-15 真机首条自测证实，发出后平台同时把「打个招呼吧」的提示移走了
  // （before 2 条 → after 2 条，但新增里确实是我们的正文），要求总数 +1 会把成功误判成 unknown。
  if (matches()) {
    return {
      status: 'ok',
      note: '回读到新增的匹配消息（发送前不存在、发送后多出来）',
      result: {
        ok: true,
        verified: true,
        thread: match.thread.title,
        text,
        beforeTotal,
        afterTotal,
        addedCount: added.length,
        note:
          '点完发送后，这条会话里多了一条正文匹配的新消息（发送前不存在、发送后新增）。' +
          '消息总数不保证 +1：平台可能同时收起打招呼提示等占位条目（真机 2026-12-15 实测 before 2 → after 2）。',
      },
    }
  }
  return {
    status: 'unknown',
    note: `点过发送，但没看到新增的匹配消息（消息数 ${beforeTotal} → ${afterTotal}，新条目 ${added.length} 条）`,
    result: {
      ok: false,
      reason: 'unknown',
      thread: wantedThread,
      text,
      beforeTotal,
      afterTotal,
      ...(added.length ? { newTexts: added.slice(0, 3).map((row) => row.slice(0, 80)) } : {}),
      说: '点过发送，但没看到新增的匹配消息出现，不会重发；先去会话里看一眼，再决定要不要手动处理。',
    },
  }
}
