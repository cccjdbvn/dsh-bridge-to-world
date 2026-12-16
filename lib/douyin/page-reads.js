// 抖音页面读取函数：从 lib/douyin/index.js 搬出（纯搬运，行为不变）。
// page.evaluate 页内 helper（只吃 args，不能引用模块变量）+ 评论纯函数 + 详情投影。
// 无 import；不 import index.js（避免环）。内部 helper 由 index.js 私下 import，7 个公开名由 index.js re-export。

// ── 页内函数：**不能引用模块里的任何变量**（playwright 只把源码送过去）─────────

/** 读页面的风控信号（登录墙 / 验证码 / 视频能不能播）。 */
export async function probeGateInPage(args) {
  const loginRe = new RegExp(args.loginSource)
  const verifyRe = new RegExp(args.verifySource)
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0
  }
  const captchaNode = args.captchaContainers.map((selector) => document.querySelector(selector)).find(visible) || null
  const video = document.querySelector('video')
  const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
  const text = String(document.body?.innerText || '').slice(0, 4000)
  // 与 loginState 的 findUserChip 同一判据：可见 + 宽高>0 + y<90。
  // `[data-e2e="live-avatar"]` 真机上有 2 个，裸 querySelector 可能拿到下面的那个。
  const maxY = Number.isFinite(args.userChipMaxY) ? args.userChipMaxY : 90
  const chipInPlace = (selector) =>
    [...document.querySelectorAll(selector)].some((el) => visible(el) && el.getBoundingClientRect().y < maxY)
  return {
    loginText: loginRe.test(text),
    verifyText: verifyRe.test(text),
    captcha: Boolean(captchaNode),
    playable: duration > 0,
    duration,
    userChip: args.userChip.some(chipInPlace),
    title: document.title,
    snippet: text.slice(0, 200),
  }
}

/**
 * 打开作品页之后读一次「类型信号 + 图文/纯文字的内容」（页内函数，**不引用模块变量**）。
 *
 * 一次 evaluate 同时给出：
 *   · 类型信号：`noteDetail`（图文/纯文字的容器）、`video` + `duration`（能播才算视频）、`player`；
 *   · 作品图片的**原始候选**（`note-detail` 内所有 <img> 的 src + 实测宽高）——
 *     过滤（尺寸/图床/去重）在模块里的 `filterNoteImages` 做，这样那条规则可以单测；
 *   · 图文正文、作者、发布时间、≤12 条评论正文（与视频页同一套口径）。
 *
 * 只读 DOM：**不点任何按钮**（判类型不该动页面）。
 */
export async function probeWatchContentInPage(args) {
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return false
    const style = window.getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0
  }
  const textOf = (selector) => String(document.querySelector(selector)?.innerText || '')
  const lines = (selector) =>
    (document.querySelector(selector)?.innerText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  // 与视频页同一套清洗：页脚备案信息、以及「推荐视频」之后的别人的简介，都跟这条作品无关。
  const clean = (raw) =>
    String(raw || '')
      .split('\n')
      .filter(
        (line) =>
          !/京ICP|京公网安备|许可证|备案|网络文化经营|电子营业执照|违法和不良|算法推荐|信息网络传播/.test(line),
      )
      .join('\n')
      .split(/推荐视频|下载客户端，桌面快捷访问/)[0]
      .trim()

  const noteNode = document.querySelector(args.noteDetail)
  const video = document.querySelector(args.video) || null
  const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
  const playerNode = document.querySelector(args.player)

  // 作者：user-info 整段是「名字粉丝数获赞已关注」挤在一起，切掉后面的统计（与视频页同口径）。
  const authorRaw = textOf(args.userInfo).replace(/\s+/g, '')
  const author = (authorRaw.match(/^(.*?)(?:粉丝|获赞|已关注|关注)/) || [null, ''])[1] || authorRaw.slice(0, 24)

  // 发布时间：先看视频页那个节点；图文页通常没有，只在页面上找「发布时间：xxx」这种明确写法。
  let publish = lines(args.publishTime).find((line) => line.includes('发布时间')) || ''
  if (!publish) {
    // 只扫前 3000 个块级节点兜住性能：正常图文页时间就在上部。
    for (const el of [...document.querySelectorAll('span, div, p')].slice(0, 3000)) {
      const text = String(el.textContent || '').trim()
      if (!text || text.length > 60) continue
      if (!/^(发布时间|发布于|编辑于)[:：]?\s*\S/.test(text)) continue
      publish = text
      break
    }
  }

  // 作品图片的原始候选：只从 note-detail 里取（头像/装饰在容器外，天然排除一部分）。
  const imageCandidates = []
  if (noteNode) {
    for (const el of noteNode.querySelectorAll('img')) {
      if (imageCandidates.length >= args.maxImageCandidates) break
      const src = String(el.currentSrc || el.src || '').trim()
      if (!src) continue
      const rect = el.getBoundingClientRect()
      imageCandidates.push({ src, width: Math.round(rect.width), height: Math.round(rect.height) })
    }
  }

  // 评论：与视频页同一套「挑正文行」规则（第一行常是头像占位/用户名，时间地点和点赞数要剔掉）。
  const comments = [...document.querySelectorAll(args.commentItem)]
    .slice(0, 12)
    .map((el) => {
      const rows = String(el.innerText || '')
        .split('\n')
        .map((row) => row.trim())
        .filter(Boolean)
        .filter((row) => row.length >= 2 && !/^\d+(\.\d+)?万?$/.test(row) && !/^(分享|回复|展开|举报)/.test(row))
      const body = (rows.slice(1).join(' ') || rows.join(' '))
        .replace(/^\.{2,}\s*/, '')
        .replace(/\d+[月天年]前·\S+/g, '')
        .trim()
      return body
    })
    .filter(Boolean)

  const noteText = noteNode ? clean(noteNode.innerText || '') : ''
  const bodyText = clean(document.body?.innerText || '')
  const chipNode = document.querySelector(args.userChip)
  return {
    title: document.title.replace(/\s*-\s*抖音\s*$/, ''),
    noteDetail: Boolean(noteNode),
    video: Boolean(video),
    duration,
    player: Boolean(playerNode),
    userChip: Boolean(chipNode && visible(chipNode)),
    author,
    publish,
    comments,
    noteText,
    bodyText: bodyText.slice(0, 4000),
    imageCandidates,
  }
}

/** 站内搜索：站在页面里 fetch 搜索接口（同源、带 cookie、不调签名函数）。 */
export async function searchInPage(args) {
  const { common, keyword, count } = args
  const qs = (dict) =>
    Object.keys(dict)
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(dict[key])}`)
      .join('&')
  const params = Object.assign({}, common, {
    // 搜索接口的 version_code 是 190600，与别的接口不同（实测）。
    version_code: '190600',
    version_name: '19.6.0',
    search_channel: 'aweme_general',
    enable_history: '1',
    keyword,
    search_source: 'normal_search',
    query_correct_type: '1',
    is_filter_search: '0',
    from_group_id: '',
    disable_rs: '0',
    offset: '0',
    count: String(count),
    need_filter_settings: '1',
    list_type: 'single',
    search_id: '',
  })
  try {
    const res = await fetch(`/aweme/v1/web/general/search/single/?${qs(params)}`, {
      credentials: 'include',
      headers: { accept: 'application/json' },
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!json) return { ok: false, error: '搜索没返回 JSON', http: res.status, head: String(text).slice(0, 160) }
    if (json.status_code !== 0) {
      return {
        ok: false,
        error: '搜索被拒',
        status_code: json.status_code,
        status_msg: String(json.status_msg || ''),
        http: res.status,
      }
    }
    const items = []
    for (const row of Array.isArray(json.data) ? json.data : []) {
      const aweme = row && row.aweme_info
      if (!aweme) continue
      const stat = aweme.statistics || {}
      const author = aweme.author || {}
      const awemeId = String(aweme.aweme_id || '')
      items.push({
        awemeId,
        desc: String(aweme.desc || '').slice(0, 160),
        author: String(author.nickname || ''),
        diggCount: Number(stat.digg_count || 0),
        commentCount: Number(stat.comment_count || 0),
        durationSec: Math.round(Number((aweme.video || {}).duration || 0) / 1000),
        shareUrl: String(aweme.share_url || (awemeId ? `https://www.douyin.com/video/${awemeId}` : '')),
      })
      if (items.length >= count) break
    }
    return { ok: true, items, hasMore: Boolean(json.has_more) }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

/** 搜索的 DOM 兜底：只读结果卡片上的链接与文字，投影成同样的形状。 */
export async function searchCardsInPage(args) {
  const seen = new Set()
  const items = []
  for (const anchor of document.querySelectorAll('a[href*="/video/"]')) {
    const href = anchor.href || ''
    const match = href.match(/\/video\/(\d{6,})/)
    if (!match || seen.has(match[1])) continue
    seen.add(match[1])
    const box = anchor.closest('li, [data-e2e="search-result-card"], div')
    const text = String((box && box.innerText) || anchor.innerText || '').trim()
    const lines = text
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    items.push({
      awemeId: match[1],
      desc: lines.slice(0, 2).join(' ').slice(0, 160),
      author: '',
      diggCount: null,
      commentCount: null,
      durationSec: null,
      shareUrl: `https://www.douyin.com/video/${match[1]}`,
      cidConfidence: 'none',
    })
    if (items.length >= args.count) break
  }
  return items
}

/**
 * S-11 抖音专用搜索提取器（**页面上下文函数，不能引用模块里的任何变量**）。
 *
 * 通用 `browser.read` 的默认提取器只等 body 有 200 字；抖音搜索结果页首屏骨架
 * 常常超过 200 字 → 被误判成 read。这里配合 `waitFor:'[data-e2e="search-result-card"]'`
 * 与 `minText:100` 使用：只取 document.title / 结果卡文本 / a[href*="/video/"]。
 */
export function douyinSearchExtractInPage(includeLinks) {
  const norm = (value) => String(value || '').replace(/\s+/g, ' ').trim()
  const links = []
  const seen = new Set()
  for (const anchor of document.querySelectorAll('a[href*="/video/"]')) {
    const href = String((anchor && (anchor.href || anchor.getAttribute?.('href'))) || '')
    const match = href.match(/\/video\/(\d{6,})/)
    if (!match || seen.has(match[1])) continue
    seen.add(match[1])
    let box = null
    try {
      box = anchor.closest ? anchor.closest('[data-e2e="search-result-card"], li') : null
    } catch {
      box = null
    }
    const raw = String((box && box.innerText) || anchor.innerText || anchor.textContent || '')
    const lines = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    links.push({
      url: `https://www.douyin.com/video/${match[1]}`,
      title: (lines.length ? lines.slice(0, 2).join(' ') : norm(raw)).slice(0, 200),
    })
  }
  let bodyText = ''
  try {
    bodyText = String((document.body && document.body.innerText) || '')
  } catch {
    bodyText = ''
  }
  return {
    title: String(document.title || ''),
    description: '',
    body: norm(bodyText).slice(0, 20000),
    links,
    url: String((typeof location !== 'undefined' && location.href) || ''),
  }
}

// ── S-06 详情：接口字段投影 + DOM 兜底（页内函数，不能引用模块变量）─────────
export function numberOrNull(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * 把 `/aweme/detail/` 响应里的 `aweme_detail` 投影成 S-06 的字段。
 * 接口没有的字段一律 `null`（**不拿 0 冒充**）；duration 同时给秒与毫秒。
 */
export function projectAwemeDetail(aweme) {
  const a = aweme && typeof aweme === 'object' ? aweme : {}
  const statistics = a.statistics && typeof a.statistics === 'object' ? a.statistics : {}
  const video = a.video && typeof a.video === 'object' ? a.video : {}
  const author = a.author && typeof a.author === 'object' ? a.author : {}
  const durationMs = numberOrNull(video.duration)
  const addr = video.play_addr_h264 || video.play_addr || null
  const playList = addr && Array.isArray(addr.url_list) ? addr.url_list : []
  const playUrl = playList.length && typeof playList[0] === 'string' && playList[0] ? playList[0] : null
  return {
    awemeId: String(a.aweme_id ?? ''),
    desc: String(a.desc ?? ''),
    author: String(author.nickname ?? ''),
    authorSecUid: author.sec_uid ? String(author.sec_uid) : null,
    diggCount: numberOrNull(statistics.digg_count),
    commentCount: numberOrNull(statistics.comment_count),
    shareCount: numberOrNull(statistics.share_count),
    collectCount: numberOrNull(statistics.collect_count),
    duration: durationMs === null ? null : Math.round(durationMs / 100) / 10,
    durationMs,
    playUrl,
  }
}

/**
 * S-06 的 DOM 兜底：接口 8 秒没回来时，从页面文字读互动数 / 时长 / 直链。
 * 页内函数——只使用参数，不引用模块变量。读不到的字段给 null。
 */
export async function readDetailDomInPage(args) {
  const isShown = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const pickText = (selectors) => {
    let fallback = ''
    for (const selector of selectors || []) {
      let nodes = []
      try {
        nodes = [...document.querySelectorAll(selector)]
      } catch {
        nodes = []
      }
      for (const el of nodes) {
        const text = String(el.innerText || el.textContent || '').trim()
        if (!text) continue
        if (isShown(el)) return text
        if (!fallback) fallback = text
      }
    }
    return fallback
  }
  const parseCount = (raw) => {
    const match = String(raw || '')
      .replace(/,/g, '')
      .match(/(\d+(?:\.\d+)?)\s*(万|亿)?/)
    if (!match) return null
    const base = Number(match[1])
    if (!Number.isFinite(base)) return null
    const unit = match[2] === '万' ? 10000 : match[2] === '亿' ? 100000000 : 1
    return Math.round(base * unit)
  }
  let diggCount = parseCount(pickText(args.digg))
  let commentCount = parseCount(pickText(args.comment))
  let shareCount = parseCount(pickText(args.share))
  let collectCount = parseCount(pickText(args.collect))

  // 视频页的 data-e2e 统计按钮可能是 0×0 状态镜像（读不到文字）。退路：
  // 真机可见的统计按钮在 detail-video-info 里按 x 升序 = 点赞/评论/收藏/分享。
  try {
    const root = document.querySelector(args.statsRoot)
    if (root && (diggCount === null || commentCount === null)) {
      const cells = [...root.querySelectorAll('div')]
        .filter((el) => {
          const rect = el.getBoundingClientRect()
          return rect.width >= 40 && rect.width <= 220 && rect.height >= 20 && rect.height <= 90 && Boolean(el.querySelector('svg'))
        })
        .filter((el, _i, all) => !all.some((other) => other !== el && el.contains(other)))
        .sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x)
      if (cells.length >= 3) {
        const counts = cells.map((el) => parseCount(el.innerText || ''))
        if (diggCount === null && counts[0] !== null && counts[0] !== undefined) diggCount = counts[0]
        if (commentCount === null && counts[1] !== null && counts[1] !== undefined) commentCount = counts[1]
        if (collectCount === null && counts[2] !== null && counts[2] !== undefined) collectCount = counts[2]
        if (shareCount === null && counts[3] !== null && counts[3] !== undefined) shareCount = counts[3]
      }
    }
  } catch {
    /* DOM 兜底失败就让字段留 null */
  }

  const video = document.querySelector('video')
  const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? Number(video.duration) : null
  const playUrl = video ? String(video.currentSrc || video.src || '') || null : null
  const authorRaw = pickText(args.author).replace(/\s+/g, '')
  const author = authorRaw
    ? (authorRaw.match(/^(.*?)(?:粉丝|获赞|已关注|关注)/) || [null, ''])[1] || authorRaw.slice(0, 24)
    : ''
  return {
    diggCount,
    commentCount,
    shareCount,
    collectCount,
    duration: duration === null ? null : Math.round(duration * 10) / 10,
    durationMs: duration === null ? null : Math.round(duration * 1000),
    playUrl,
    desc: pickText(args.desc).slice(0, 500),
    author,
    title: String(document.title || ''),
  }
}

/** 评论区 DOM 读取：user / text / 点赞数 / 层级 / 折叠回复按钮 / 自己的 cid 锚点。 */
export async function readCommentsInPage(args) {
  const rows = []
  const hash = (text) => {
    let h = 5381
    for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0
    return h.toString(16)
  }
  const items = [...document.querySelectorAll(args.itemSelector)]
  for (const el of items) {
    const parent = el.parentElement ? el.parentElement.closest(args.itemSelector) : null
    const userNode = args.userSelectors.map((s) => el.querySelector(s)).find(Boolean) || null
    const textNode = args.textSelectors.map((s) => el.querySelector(s)).find(Boolean) || null
    const diggNode = args.diggSelectors.map((s) => el.querySelector(s)).find(Boolean) || null
    const user = String(userNode?.textContent || '').trim()
    const text = String(textNode?.innerText || textNode?.textContent || '').trim()
    const diggRaw = String(diggNode?.textContent || '').trim()
    const digg = /^\d+(\.\d+)?万$/.test(diggRaw)
      ? Math.round(Number.parseFloat(diggRaw) * 10000)
      : /^\d+$/.test(diggRaw)
        ? Number(diggRaw)
        : null
    const replyNode = [...el.querySelectorAll('button, span')].find((node) =>
      /条回复|展开更多|展开\d/.test(String(node.textContent || '')),
    )
    const replyCount = replyNode ? Number((String(replyNode.textContent).match(/(\d+)\s*条回复/) || [0, 0])[1]) || null : null
    // S1（DIAG-comments 2026-12-16）：note 的 cid 只在评论自己的 #tooltip_<cid> 锚点。
    // 必须 owner-scoped：只有 closest(itemSelector) === 本 item 的锚点才属于这条评论；
    // 不能按可见性过滤（note SSR/隐藏副本的锚点是 0×0 但有效）。
    const anchorSelector = args.cidAnchorSelector || '[id^="tooltip_"]'
    const anchorPrefix = args.cidAnchorPrefix || 'tooltip_'
    const cidSet = new Set()
    for (const candidate of el.querySelectorAll(anchorSelector)) {
      try {
        if (typeof candidate.closest !== 'function' || candidate.closest(args.itemSelector) !== el) continue
      } catch {
        continue
      }
      const rawId = String(candidate.id ?? candidate.getAttribute?.('id') ?? '')
      if (!rawId.startsWith(anchorPrefix)) continue
      const cidPart = rawId.slice(anchorPrefix.length)
      if (!/^\d{6,32}$/.test(cidPart)) continue
      cidSet.add(cidPart)
    }
    const cid = cidSet.size === 1 ? [...cidSet][0] : ''
    rows.push({
      cid,
      cidConfidence: cid ? 'dom-anchor' : 'none',
      depth: parent ? 1 : 0,
      user,
      text: text.slice(0, 300),
      diggCount: digg,
      replyCount,
      key: hash(`${user}|${text}`),
    })
  }
  return rows
}

/**
 * S4（DIAG-comments 2026-12-16）：0 评论空状态的 DOM 证据。
 * 只有「所有 comment-item 都不可见」+「至少一个可见 comment-list 内含空态词」才 empty:true。
 * note 同时有隐藏 SSR 副本和可见的面板：必须遍历所有 comment-list，不能只看第一个；
 * 不用 body 全文、不用「抢首评」、不把 error-page 当错误。
 */
export function probeCommentEmptyInPage(args) {
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const items = [...document.querySelectorAll(args.itemSelector || '[data-e2e="comment-item"]')]
  for (const item of items) if (visible(item)) return { empty: false }
  const words = Array.isArray(args.emptyWords) && args.emptyWords.length ? args.emptyWords : ['暂无评论']
  for (const list of document.querySelectorAll(args.listSelector || '[data-e2e="comment-list"]')) {
    if (!visible(list)) continue
    const text = String(list.innerText || list.textContent || '')
    const hit = words.find((word) => word && text.includes(String(word)))
    if (hit) return { empty: true, text: String(hit) }
  }
  return { empty: false }
}

/**
 * 评论容器滚到底。
 *
 * 真机实测（2026-12-14 第 2 轮）：真正带懒加载的容器不是 window，也不是
 * `[data-e2e="comment-list"]`（页面上没有这个节点），而是**包含 `[data-e2e="comment-item"]`
 * 的最近可滚祖先**（实测是 `.parent-route-container.route-scroll-container`，
 * scrollHeight 1950 > clientHeight 844）。滚窗口不会触发翻页，只会滚走整个页面。
 */
export async function scrollCommentsInPage(args) {
  const items = document.querySelectorAll(args.itemSelector)
  let target = null
  const first = items[0] || null
  for (let node = first ? first.parentElement : null; node && node !== document.documentElement; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 4) {
      target = node
      break
    }
  }
  // 退路：显式列表容器 → 任何包含评论项的可滚容器（保留旧候选，改版时不至于全断）。
  if (!target) target = document.querySelector(args.listSelector) || null
  if (!target) {
    target = [...document.querySelectorAll('div')].find(
      (el) => el.scrollHeight > el.clientHeight + 20 && el.querySelector(args.itemSelector),
    ) || null
  }
  if (!target) {
    // 实在找不到容器就滚窗口，至少让懒加载有机会触发。
    const before = window.scrollY
    window.scrollTo(0, document.body.scrollHeight)
    return { found: false, scrolled: window.scrollY !== before, atEnd: false, itemCount: items.length }
  }
  const before = target.scrollTop
  target.scrollTop = target.scrollHeight
  return {
    found: true,
    scrolled: target.scrollTop !== before,
    atEnd: target.scrollTop + target.clientHeight >= target.scrollHeight - 8,
    itemCount: items.length,
  }
}

// ── S-07 评论去重：接口行与 DOM 行的归一化比较 ─────────────────────────────
/**
 * 评论文本 / 昵称的归一化键：去掉 `[表情]` 标记、emoji、变体选择符、空白、
 * 常见标点与全半角差异。纯表情或纯标点归一后是空串（这时文字判不出来）。
 */
export function normalizeCommentText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\[[^\[\]]*\]/g, '')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0e\ufe0f\u20e3]/gu, '')
    .replace(/[\s\u200b-\u200d\ufeff]/g, '')
    .replace(/[\p{P}\p{S}]/gu, '')
    .toLowerCase()
}

/**
 * 把接口行与 DOM 行合起来：接口行优先（cid 可信），DOM 行只补「接口里没有的」。
 *
 * 真机复现（2026-12-14）：接口那条 `用户:徐大喵🐾 | 文本:...还给我[看]`，页面 DOM
 * 那条被剥成 `徐大喵 | ...还给我`。按原始 `user|text` 比较会判成两条，同一评论重复。
 * 所以比较前两边都做 `normalizeCommentText`（文本与昵称同款归一化）：
 *   - 归一化文本非空：`用户+文本` 都相同 → DOM 那条算接口已覆盖，丢弃；
 *   - 归一化文本为空（纯表情/纯标点）：保留接口那条；DOM 那条只在用户和接口
 *     所有人都对不上时才留；
 *   - 文本不同（或同文本不同用户）一律不合并，两条都留。
 * 不来回改入参行：返回的接口行原样保留（cid / 原始表情文本都不丢）。
 */
export function mergeCommentRows(apiRows, domRows) {
  const api = Array.isArray(apiRows) ? apiRows : []
  const dom = Array.isArray(domRows) ? domRows : []
  const seenCid = new Set(api.map((row) => row?.cid).filter(Boolean))
  // S3（DIAG-comments 2026-12-16）：note 打开面板后同一条评论有隐藏 SSR + 可见两份。
  // 同一 DOM cid 只留第一次出现的那条（API 优先由下面的 seenCid 保证）；不改 API 行。
  const seenDomCid = new Set()
  const normUser = (row) => normalizeCommentText(row?.user)
  const normText = (row) => normalizeCommentText(row?.text)
  const covered = new Set()
  const apiUsers = new Set()
  for (const row of api) {
    const user = normUser(row)
    const text = normText(row)
    apiUsers.add(user)
    if (text) covered.add(`${user}|${text}`)
  }
  const extra = []
  const seenDomKey = new Set()
  for (const row of dom) {
    if (row?.cid) {
      if (seenCid.has(row.cid) || seenDomCid.has(row.cid)) continue
      seenDomCid.add(row.cid)
    }
    const user = normUser(row)
    const text = normText(row)
    if (text) {
      const key = `${user}|${text}`
      if (covered.has(key)) continue
      if (seenDomKey.has(key)) continue
      seenDomKey.add(key)
      extra.push(row)
    } else {
      // 文字判不出来（纯表情/空文本）：接口那条已经覆盖了这个用户 → 丢 DOM 那条；
      // 用户不同的 DOM 行才可能是另一个人的评论，留下。
      if (apiUsers.has(user)) continue
      const key = `raw:${user}|${String(row?.text ?? '').trim()}`
      if (seenDomKey.has(key)) continue
      seenDomKey.add(key)
      extra.push(row)
    }
  }
  return { rows: [...api, ...extra], added: extra.length }
}
