// S-21 用户主页 + 该作者其他作品（给 sec_uid，或从一条视频反推）。
//
// 两条入口（都要支持）：
//   1. 直给：主页链接 `https://www.douyin.com/user/<sec_uid>` 或裸 `sec_uid`（`MS4wLj…` 形态）；
//   2. 反推（委托方最常用的一条）：给 `awemeId` / 视频链接 → 打开视频页 → **先校验
//      `page.url()` 真的停在目标视频上**（复用 `actions.js` 的 `landedOnTarget`，与 F1 同一判据；
//      不一致就 `wrong-page`、**不读作者卡**，否则共享 page 停在上一支视频时会拿到别的作者）→
//      取作者卡的 `[data-e2e="user-info"] a[href*="/user/"]`（helper `selectors.py:51`，已亲验）→
//      正则抽 sec_uid → 再 `goto` 主页。抽不到就 `author-not-found`，**不猜、不拿昵称去搜**。
//
// 作品列表优先走 `/aweme/v1/web/aweme/post/` 的 JSON 响应（`has_more` / `max_cursor`），
// 用 `max_cursor` 续拉；DOM 只作兜底：滚到底 → 等新卡片出现 → 计数增长就继续，
// **连续 2 次不增长立即停**（`stopReason:'no-growth'`）。
//
// 三条硬口径：
//   ① **如实标注**：`covered` / `more` / `partial` / `stopReason` 必返回（**失败返回也一样**）；
//      `more:true` 时不许说「看了全部作品」，`coverage` 固定写「这是该主页前 N 条作品，不是全部」；
//      一条作品都没读到 → `covered:0`；不知道有没有更多 → `more:null`（**绝不编成 false**）；
//   ② **取不到就给 null**（抖音号 / 点赞数），绝不编；
//   ③ 登录墙 / 验证码 → `need-login` / `need-verify` 原样返回，不动窗口、不刷新、不重试（S-02）。
//
// 风控：整件事过一次 `gate` 的**非配额档** `kind:'view'`（5 秒间隔 + 共用动作锁，
// 不占日额度、不落收据、不碰 ledger.json）—— 查看不是写操作，落进写账本会污染统计。
import { landedOnTarget } from './actions.js'
import { videoIdFromUrl } from './index.js'
import { PROFILE } from './selectors.js'

/**
 * 失败/没开始读时的四个如实标注字段：一条作品都没读到（`covered:0`）、
 * 不知道有没有更多（`more:null`，**不编成 false**）、没读完（`partial:true`）。
 * `stopReason` 取值与既有风格一致：`refused`（被拒/没开始）/`not-found`（人没找到）/
 * `need-login`·`need-verify`（登录墙/验证码）/`wrong-page`（没打开到目标视频）。
 */
function notReadFields(stopReason) {
  return { covered: 0, more: null, partial: true, stopReason }
}

/** 页内 fetch 的固定参数（与搜索/评论同一套；`/aweme/post/` 走同一组 webapp 参数）。 */
const API_COMMON = {
  device_platform: 'webapp',
  aid: '6383',
  channel: 'channel_pc_web',
  cookie_enabled: 'true',
  pc_client_type: '1',
  version_code: '190500',
  version_name: '19.5.0',
  browser_language: 'zh-CN',
  browser_platform: 'Win32',
  browser_name: 'Chrome',
  browser_version: '141.0.0.0',
  engine_name: 'Blink',
  engine_version: '141.0.0.0',
  os_name: 'Windows',
  os_version: '10',
  platform: 'PC',
  screen_width: '1920',
  screen_height: '1080',
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

/** 昵称比对前先抹掉空白与零宽字符（改版常塞这些东西）。 */
function normalizeName(value) {
  return String(value ?? '')
    .replace(/[\s\u200b-\u200d\ufeff]/g, '')
    .trim()
}

/** 主页链接 / 裸 sec_uid → sec_uid；认不出就返回空串。**纯数字是作品 id，不是 sec_uid**。 */
export function parseSecUid(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const fromUrl = raw.match(/(?:^|\/)user\/([A-Za-z0-9_-]{5,})/)
  if (fromUrl) return fromUrl[1]
  if (/^[0-9]+$/.test(raw)) return ''
  if (/^[A-Za-z0-9_-]{10,}$/.test(raw)) return raw
  return ''
}

/** 视频链接 / awemeId → 规范视频地址（认不出返回空串）。 */
export function canonicalVideoUrlOf(value) {
  const raw = String(value ?? '').trim()
  if (/^\d{6,}$/.test(raw)) return `https://www.douyin.com/video/${raw}`
  const match = raw.match(/\/video\/(\d{6,})/) || raw.match(/[?&]modal_id=(\d{6,})/)
  return match ? `https://www.douyin.com/video/${match[1]}` : ''
}

/** 「1.2万」/「3,045」/「4亿」→ 数字；不是纯数字就返回 null（**不猜**）。 */
export function parseCountText(raw) {
  const text = String(raw ?? '').replace(/[,，\s]/g, '')
  const match = text.match(/^([0-9]+(?:\.[0-9]+)?)([万亿])?/)
  if (!match) return null
  const n = Number(match[1])
  if (!Number.isFinite(n)) return null
  const unit = match[2]
  const mul = unit === '亿' ? 1e8 : unit === '万' ? 1e4 : 1
  return Math.round(n * mul)
}

/**
 * 从主页信息区的文本里按「粉丝 / 获赞 / 作品」分段取数。
 * 数字在词前（「1.2万粉丝」）和词后（「粉丝 1.2万」）都试；取不到给 null（**绝不编**）。
 */
export function parseProfileStats(text) {
  const body = String(text ?? '').replace(/\s+/g, ' ')
  const pick = (words) => {
    for (const word of words) {
      const before = body.match(new RegExp(`([0-9][0-9,.]*)\\s*([万亿]?)\\s*${word}`))
      if (before) {
        const n = parseCountText(`${before[1]}${before[2]}`)
        if (n !== null) return n
      }
      const after = body.match(new RegExp(`${word}\\s*[:：]?\\s*([0-9][0-9,.]*)\\s*([万亿]?)`))
      if (after) {
        const n = parseCountText(`${after[1]}${after[2]}`)
        if (n !== null) return n
      }
    }
    return null
  }
  return {
    followerCount: pick(['粉丝数', '粉丝']),
    diggCount: pick(['获赞数', '获赞', '点赞数', '点赞']),
    worksCount: pick(['作品数', '作品']),
  }
}

/**
 * 从主页「签名区」的原始文本里拆出真正的个人简介与各元信息行。
 *
 * 真机复现（2026-12-14）：`signature` 节点（或它的兜底 `p`）里混着
 * `抖音号：91236789715` / `IP属地：四川` / `28岁` / `四川·成都` 四行，
 * 直接当简介返回会把抖音号、IP 属地、年龄、地区全塞进 signature。
 * 这里只认**整行**的元信息格式，剩下的行才是个人简介；识别不出的就原样留在简介里。
 * 取不到就给 null（**不编**）。
 *
 * @param {string} raw 签名节点的 innerText
 * @returns {{signature: string|null, douyinId: string|null, ipLocation: string|null, age: number|null, location: string|null}}
 */
export function parseAuthorSignature(raw) {
  const lines = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  let douyinId = null
  let ipLocation = null
  let age = null
  let location = null
  const bio = []
  for (const line of lines) {
    let match = line.match(/^抖音号\s*[:：]\s*(.+)$/)
    if (match) {
      douyinId = match[1].trim() || null
      continue
    }
    match = line.match(/^IP\s*属地\s*[:：]\s*(.+)$/i)
    if (match) {
      ipLocation = match[1].trim() || null
      continue
    }
    match = line.match(/^(?:年龄\s*[:：]?\s*)?(\d{1,2})\s*岁$/)
    if (match) {
      age = Number(match[1])
      continue
    }
    match = line.match(/^(?:地区|所在地)\s*[:：]\s*(.+)$/)
    if (match) {
      location = match[1].trim() || null
      continue
    }
    // 无标签的地区形如「四川·成都」：只认整行且第一段是省级行政区，
    // 避免把「爱吃饭·爱睡觉」这种正常简介吞成地区。
    if (
      /^(?:北京|天津|上海|重庆|河北|山西|辽宁|吉林|黑龙江|江苏|浙江|安徽|福建|江西|山东|河南|湖北|湖南|广东|海南|四川|贵州|云南|陕西|甘肃|青海|台湾|内蒙古|广西|西藏|宁夏|新疆|香港|澳门)(?:\s*[·・•‧]\s*[\u4e00-\u9fa5A-Za-z]{1,12})+$/.test(
        line,
      )
    ) {
      location = line
      continue
    }
    bio.push(line)
  }
  return { signature: bio.length ? bio.join('\n') : null, douyinId, ipLocation, age, location }
}

/** 作品接口 JSON 里的 total → 非负数字；没有/非法就给 null（不猜）。 */
function workTotalOf(json) {
  if (!json || typeof json !== 'object') return null
  const raw = json.total
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : null
}

/** 解析入口：直给（主页链接 / sec_uid）或反推（url / awemeId）。 */
export function resolveAuthorEntry(options = {}) {
  const user = String(options.user ?? options.secUid ?? options.userUrl ?? options.profileUrl ?? '').trim()
  const awemeId = String(options.awemeId ?? '').trim()
  const url = String(options.url ?? '').trim()
  if (user) {
    const secUid = parseSecUid(user)
    if (!secUid) {
      return {
        ok: false,
        reason: 'need-target',
        说: `user 认不出 sec_uid：要么给主页链接（https://www.douyin.com/user/<sec_uid>），要么给裸 sec_uid（MS4wLj… 形态）。收到的是「${user.slice(0, 80)}」。`,
      }
    }
    return { ok: true, via: 'direct', secUid, profileUrl: `https://www.douyin.com/user/${secUid}` }
  }
  if (awemeId || url) {
    const videoUrl = canonicalVideoUrlOf(awemeId || url)
    if (!videoUrl) {
      return { ok: false, reason: 'need-target', 说: '给视频链接或 awemeId 才能反推作者主页（这个链接里没找到 /video/<id>）。' }
    }
    return { ok: true, via: 'video', videoUrl, secUid: '', profileUrl: '' }
  }
  return { ok: false, reason: 'need-target', 说: '要给 user（主页链接 / sec_uid），或者 url / awemeId（从视频反推作者）。' }
}

/** 接口行 → 作品（`desc` 截断 200 字；点赞数取不到给 null）。 */
function projectApiWork(row) {
  const awemeId = String(row?.aweme_id ?? row?.awemeId ?? '').trim()
  if (!awemeId) return null
  const diggRaw = row?.statistics?.digg_count ?? row?.diggCount
  const digg = Number.isFinite(Number(diggRaw)) ? Number(diggRaw) : null
  return { awemeId, desc: String(row?.desc ?? '').slice(0, 200), diggCount: digg }
}

// ── 页内函数：**不能引用模块里的任何变量**（playwright 只把源码送过去）─────────

/** 视频页：作者卡里的主页链接 + 作者名（反推入口）。 */
async function readAuthorCardInPage(args) {
  const link = document.querySelector(args.linkSelector)
  const info = document.querySelector(args.userInfoSelector || '[data-e2e="user-info"]')
  const raw = String(info?.innerText || '')
  const firstLine = raw.split('\n').map((line) => line.trim()).filter(Boolean)[0] || ''
  const nickname = (firstLine.match(/^(.*?)(?:粉丝|获赞|已关注|关注)/) || [null, firstLine])[1] || ''
  return { href: String(link?.href || link?.getAttribute?.('href') || ''), nickname: String(nickname).trim() }
}

/** 主页：昵称 / 抖音号 / 简介 / 信息区文本 + 私密 / 不存在文案。 */
async function readProfileInPage(args) {
  const pick = (list) => {
    for (const selector of list) {
      const el = document.querySelector(selector)
      if (el) return el
    }
    return null
  }
  const info = pick(args.userInfo)
  const nameNode = pick(args.name)
  const body = String(document.body?.innerText || '').slice(0, 12000)
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    userInfoFound: Boolean(info),
    nickname: String(nameNode?.innerText || info?.querySelector?.('h1')?.innerText || '').trim(),
    douyinId: String(pick(args.douyinId)?.innerText || '').trim(),
    signature: String(pick(args.signature)?.innerText || '').trim(),
    text: String(info?.innerText || '').slice(0, 3000),
    privateHit: args.privateWords.some((word) => body.includes(word)),
    notFoundHit: args.notFoundWords.some((word) => body.includes(word)),
  }
}

/** 主页：读当前已经渲染出来的作品卡片（按 /video/<id> 去重）。 */
async function readWorksInPage(args) {
  const seen = new Set()
  const rows = []
  for (const anchor of document.querySelectorAll(args.linkSelector)) {
    const href = String(anchor.href || anchor.getAttribute?.('href') || '')
    const match = href.match(/\/video\/(\d{6,})/)
    if (!match || seen.has(match[1])) continue
    seen.add(match[1])
    const card = anchor.closest('li, [data-e2e="user-post-list"] > div, div')
    const text = String((card && card.innerText) || anchor.innerText || '').trim()
    const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
    const desc = lines[0] || ''
    const last = lines.length > 1 ? lines[lines.length - 1] : ''
    rows.push({
      awemeId: match[1],
      desc: desc.slice(0, 200),
      // 点赞数在卡片右下角（「1.2万」形态）；不像数字就不当点赞数，绝不用 0 顶替。
      diggRaw: /^[0-9][0-9,.]*\s*[万亿]?$/.test(last) ? last : '',
    })
    if (rows.length >= args.cap) break
  }
  return { count: rows.length, rows }
}

/** 主页：往作品网格底部滚一格，报告「滚没滚动」和「是不是真的到底了」。 */
async function scrollProfileInPage() {
  const before = Number(window.scrollY) || 0
  const doc = document.documentElement
  const height = Math.max(document.body?.scrollHeight || 0, doc?.scrollHeight || 0)
  window.scrollTo(0, height)
  const after = Number(window.scrollY) || 0
  // 「到底」必须是「滚不动了 + 已经贴着底」，否则懒加载还没触发就会误判没有更多。
  const atEnd = after <= before + 2 && after + window.innerHeight >= height - 8
  return { scrolled: after !== before, atEnd, scrollY: after, height }
}

/** 主页：站在页面里 fetch `/aweme/v1/web/aweme/post/`（同源、带 cookie、不调签名函数）。 */
async function fetchWorksInPage(args) {
  const qs = (dict) =>
    Object.keys(dict)
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(dict[key])}`)
      .join('&')
  const params = Object.assign({}, args.common, {
    sec_user_id: args.secUid,
    max_cursor: String(args.cursor ?? 0),
    count: String(args.count ?? 20),
    locate_query: 'false',
    show_live_replay_strategy: '1',
    need_time_list: '1',
    time_list_query: '0',
    publish_video_strategy_type: '2',
  })
  try {
    const res = await fetch(`/aweme/v1/web/aweme/post/?${qs(params)}`, {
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
    if (!json) return { ok: false, error: '作品列表没返回 JSON', head: String(text).slice(0, 160) }
    if (json.status_code && json.status_code !== 0) {
      return { ok: false, error: '作品列表被拒', status_code: json.status_code, status_msg: String(json.status_msg || '') }
    }
    const items = []
    for (const row of Array.isArray(json.aweme_list) ? json.aweme_list : []) {
      const awemeId = String(row?.aweme_id || '')
      if (!awemeId) continue
      items.push({
        awemeId,
        desc: String(row?.desc || '').slice(0, 200),
        diggCount: Number.isFinite(Number(row?.statistics?.digg_count)) ? Number(row.statistics.digg_count) : null,
      })
    }
    const rawTotal = json.total
    const total = rawTotal === undefined || rawTotal === null || rawTotal === '' ? null : Number(rawTotal)
    return {
      ok: true,
      items,
      hasMore: Boolean(json.has_more),
      maxCursor: Number(json.max_cursor) || 0,
      total: Number.isFinite(total) ? total : null,
    }
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) }
  }
}

/**
 * 创建抖音「用户主页 + 该作者其他作品」运行时。
 *
 * 依赖都是注入的（便于离线自测）：`browser.page()` / `gate`（写闸，取 view 档）/
 * `guard`（S-02 守卫）/ `frameCapture`（可选，`withCover` 用）/ `now`（可打桩的时钟）。
 */
export function createDouyinAuthor({ browser, gate = null, logger = null, guard = null, frameCapture = null, now = () => Date.now() } = {}) {
  if (!browser) throw Error('抖音主页运行时缺少浏览器控制')

  async function goto(page, url, timeout = 30000) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout }).catch((error) => {
      logger?.warn?.(`打开 ${url} 失败（继续用当前页判断）：${error?.message ?? error}`)
    })
  }

  /** S-02 守卫：命中登录墙/验证码就原样返回拒绝体（不动窗口）。 */
  async function runGuard(page, kind) {
    if (typeof guard !== 'function') return null
    try {
      return await guard(page, { kind })
    } catch (error) {
      logger?.warn?.(`抖音主页：守卫判定抛异常（按没被拦继续）：${error?.message ?? error}`)
      return null
    }
  }

  /** 读一次当前渲染出来的作品卡片。 */
  async function readDomWorks(page) {
    const got = await page
      .evaluate(readWorksInPage, {
        linkSelector: PROFILE.videoLink[0],
        listSelectors: PROFILE.postList,
        cap: 200,
      })
      .catch(() => null)
    const rows = Array.isArray(got?.rows) ? got.rows : []
    return { count: rows.length, rows }
  }

  /**
   * 收作品列表：接口优先（`/aweme/post/` 响应 + `max_cursor` 续拉），DOM 兜底。
   * 返回 `{ rows, available, more, partial, stopReason, worksVia, scrollsUsed }`。
   */
  async function collectWorks(page, { captured, secUid, limit, scrolls, deadline, onScroll }) {
    const rows = []
    const seen = new Set()
    const pushRow = (row) => {
      if (!row || !row.awemeId || seen.has(row.awemeId)) return
      seen.add(row.awemeId)
      rows.push({ awemeId: row.awemeId, desc: String(row.desc ?? '').slice(0, 200), diggCount: row.diggCount ?? null })
    }
    let hasMore = false
    let cursor = 0
    let via = ''
    let apiBroken = false
    let apiTotal = null

    const absorbApi = (json) => {
      const list = Array.isArray(json?.aweme_list) ? json.aweme_list : []
      for (const item of list) pushRow(projectApiWork(item))
      if (json && typeof json.has_more !== 'undefined') hasMore = Boolean(json.has_more)
      if (json && json.max_cursor !== undefined) cursor = Number(json.max_cursor) || 0
      const total = workTotalOf(json)
      if (total !== null) apiTotal = total
      return list.length
    }

    // 首批：页面自己加载作品列表时就会发 /aweme/post/ 请求（监听在 goto 之前挂好）。
    const waitUntil = Math.min(deadline, now() + 8000)
    let waits = 0
    while (!captured.length && now() < waitUntil && waits < 10) {
      waits += 1
      await page.waitForTimeout(800)
    }
    if (captured.length) {
      via = 'api'
      for (const json of captured) absorbApi(json)
    }

    // 续拉：用 max_cursor 精确翻页（比滚动稳，has_more 也是平台给的）。
    while (via === 'api' && rows.length < limit && hasMore && now() < deadline) {
      const next = await page
        .evaluate(fetchWorksInPage, { common: API_COMMON, secUid, cursor, count: Math.min(20, limit) })
        .catch(() => null)
      if (!next || next.ok !== true) {
        apiBroken = true
        break
      }
      let added = 0
      for (const item of Array.isArray(next.items) ? next.items : []) {
        const before = rows.length
        pushRow(item)
        if (rows.length > before) added += 1
      }
      hasMore = Boolean(next.hasMore)
      cursor = Number(next.maxCursor) || 0
      if (next.total !== undefined && next.total !== null && next.total !== '') {
        const n = Number(next.total)
        if (Number.isFinite(n) && n >= 0) apiTotal = n
      }
      if (!added) {
        // 接口说还有、但这一页一条新的都没有 → 不当成「还有更多」，停下来如实标注。
        hasMore = false
        break
      }
    }

    if (via === 'api' && !apiBroken) {
      const available = rows.length
      let stopReason
      if (available > limit) stopReason = 'limit'
      else if (available === limit) stopReason = hasMore ? 'limit' : 'no-more'
      else if (!hasMore) stopReason = 'no-more'
      else stopReason = 'budget'
      const covered = Math.min(available, limit)
      const more = stopReason === 'no-more' ? available > limit : true
      return {
        rows: rows.slice(0, covered),
        available,
        covered,
        more,
        partial: more,
        stopReason,
        worksVia: 'api',
        scrollsUsed: 0,
        total: apiTotal,
      }
    }

    // ── DOM 兜底：滚到底 → 等新卡片出现 → 计数增长就继续；连续 2 次无增长立即停 ──
    const initial = await readDomWorks(page)
    for (const row of initial.rows) pushRow({ ...row, diggCount: row.diggRaw ? parseCountText(row.diggRaw) : null })
    let round = 0
    let noGrowth = 0
    let stopReason = ''
    while (rows.length < limit && round < scrolls && now() < deadline) {
      round += 1
      try {
        onScroll?.(round)
      } catch {
        /* 计数回调失败不影响主流程 */
      }
      const before = rows.length
      const scroll = await page.evaluate(scrollProfileInPage, {}).catch(() => null)
      // 等新卡片出现（最多 3 秒，最多 4 次探测）。
      const waitUntil2 = Math.min(deadline, now() + 3000)
      let got = await readDomWorks(page)
      let tries = 0
      while (got.count <= before && tries < 4 && now() < waitUntil2) {
        tries += 1
        await page.waitForTimeout(700)
        got = await readDomWorks(page)
      }
      for (const row of got.rows) pushRow({ ...row, diggCount: row.diggRaw ? parseCountText(row.diggRaw) : null })
      if (rows.length <= before) {
        if (scroll?.atEnd) {
          stopReason = 'no-more'
          break
        }
        noGrowth += 1
        if (noGrowth >= 2) {
          stopReason = 'no-growth'
          break
        }
      } else {
        noGrowth = 0
      }
    }
    if (!stopReason) {
      if (rows.length >= limit) stopReason = 'limit'
      else if (now() >= deadline) stopReason = 'budget'
      else if (round >= scrolls) stopReason = 'scrolls'
      else stopReason = 'no-more'
    }
    const available = rows.length
    const covered = Math.min(available, limit)
    const more = stopReason === 'no-more' ? available > limit : true
    return {
      rows: rows.slice(0, covered),
      available,
      covered,
      more,
      partial: more,
      stopReason,
      worksVia: via === 'api' ? 'api+dom' : 'dom',
      scrollsUsed: round,
      total: apiTotal,
    }
  }

  /**
   * 读一个用户的主页资料 + 该作者的其他作品。
   * @param {{user?:string, secUid?:string, userUrl?:string, url?:string, awemeId?:string,
   *          authorWorks?:boolean, limit?:number, scrolls?:number, budgetMs?:number, withCover?:boolean}} options
   */
  async function profile(options = {}) {
    const entry = resolveAuthorEntry(options)
    // 入口都认不出来（need-target）：一条作品都没读、也没开始读，同样如实标注。
    if (!entry.ok) return { ...entry, ...notReadFields('refused') }

    const authorWorks = options.authorWorks !== false
    const limit = clamp(options.limit ?? 20, 1, 60)
    const scrolls = clamp(options.scrolls ?? 10, 0, 30)
    const budgetMs = clamp(options.budgetMs ?? 45000, 5000, 120000)
    const deadline = now() + budgetMs

    // 风控：查看档（非配额、5 秒间隔、共用动作锁、不落收据）。
    const begin = gate?.begin ? gate.begin({ kind: 'view', key: `view:${entry.secUid || entry.videoUrl}` }) : { ok: true, release() {} }
    // 被写闸拦下（killed / busy / gap / quota…）：连页面都没开，四个标注字段照样给。
    if (!begin || begin.ok !== true) return { ...begin, ...notReadFields('refused') }

    let page = null
    let onResponse = null
    try {
      page = await browser.page()

      // ── 入口 2：从视频页反推作者 ────────────────────────────────────────────
      let nicknameFromVideo = ''
      if (entry.via === 'video') {
        await goto(page, entry.videoUrl)
        await page.waitForTimeout(4000)
        const blocked = await runGuard(page, 'video')
        if (blocked) {
          return {
            ...blocked,
            via: 'video',
            videoUrl: entry.videoUrl,
            ...notReadFields(String(blocked.reason || 'need-login')),
          }
        }
        // F1 同类：goto 失败时共享 page 可能还停在上一支视频上。先确认落地页就是目标视频，
        // 不一致就立刻停 —— 绝不从旧页取作者卡（那会拿到**别的作者**，后面全靠昵称比对兜不住）。
        const landedVideo = typeof page.url === 'function' ? String(page.url() ?? '') : ''
        const wantVideoId = videoIdFromUrl(entry.videoUrl)
        if (!landedOnTarget(landedVideo, { videoId: wantVideoId, url: entry.videoUrl })) {
          return {
            ok: false,
            reason: 'wrong-page',
            ...notReadFields('wrong-page'),
            说: '页面没有打开到目标视频，没有取作者信息',
            wantUrl: entry.videoUrl,
            wantVideoId,
            landedUrl: landedVideo,
          }
        }
        const card = await page
          .evaluate(readAuthorCardInPage, { linkSelector: PROFILE.authorLink, userInfoSelector: PROFILE.userInfo[0] })
          .catch(() => null)
        const secUid = parseSecUid(card?.href)
        if (!secUid) {
          return {
            ok: false,
            reason: 'author-not-found',
            ...notReadFields('not-found'),
            说:
              '视频页里没取到作者的主页链接（作者卡可能改版了，或者被登录墙/验证码挡住了）。' +
              '不猜、也不拿昵称去搜，所以没有继续；给我 sec_uid 或主页链接可以直连。',
            videoUrl: entry.videoUrl,
          }
        }
        entry.secUid = secUid
        entry.profileUrl = `https://www.douyin.com/user/${secUid}`
        nicknameFromVideo = String(card?.nickname ?? '').trim()
      }

      // 「作品列表响应」监听必须在打开主页**之前**挂上，否则首批响应会漏。
      const captured = []
      onResponse = async (response) => {
        try {
          const url = String(response?.url?.() ?? '')
          if (!url.includes(PROFILE.worksApiPath)) return
          const json = await response.json()
          if (json && typeof json === 'object') captured.push(json)
        } catch {
          /* 非 JSON / 被取消的响应，跳过 */
        }
      }
      page.on?.('response', onResponse)

      await goto(page, entry.profileUrl)
      await page.waitForTimeout(4000)

      const blocked = await runGuard(page, 'page')
      if (blocked) {
        return {
          ...blocked,
          secUid: entry.secUid,
          profileUrl: entry.profileUrl,
          ...notReadFields(String(blocked.reason || 'need-login')),
        }
      }

      const info = await page
        .evaluate(readProfileInPage, {
          userInfo: PROFILE.userInfo,
          name: PROFILE.name,
          douyinId: PROFILE.douyinId,
          signature: PROFILE.signature,
          privateWords: PROFILE.privateWords,
          notFoundWords: PROFILE.notFoundWords,
        })
        .catch(() => null)

      const landed = String(info?.url || page.url() || '')
      const nickname = String(info?.nickname ?? '').trim()
      const bodyText = String(info?.text ?? '')
      const stats = parseProfileStats(bodyText)
      // 签名区可能混进「抖音号 / IP属地 / 年龄 / 地区」：拆开，只把剩下的真正简介写进 signature。
      const sig = parseAuthorSignature(info?.signature)
      const bodySig = parseAuthorSignature(bodyText)
      const douyinId =
        String(info?.douyinId ?? '').trim() ||
        sig.douyinId ||
        bodySig.douyinId ||
        (bodyText.match(/抖音号\s*[:：]?\s*([A-Za-z0-9_.-]+)/) || [])[1] ||
        ''
      const signature =
        sig.signature ||
        (bodyText.match(/简介\s*[:：]\s*([^\n]{1,200})/) || [])[1] ||
        ''
      // 主页一打开就可能已经发过 /aweme/post/ 响应；里面的 total 也是可用来源。
      let capturedTotal = null
      for (const json of captured) {
        const total = workTotalOf(json)
        if (total !== null) capturedTotal = total
      }
      const author = {
        nickname: nickname || null,
        douyinId: douyinId || null,
        signature: signature || null,
        ipLocation: sig.ipLocation ?? bodySig.ipLocation ?? null,
        age: sig.age ?? bodySig.age ?? null,
        location: sig.location ?? bodySig.location ?? null,
        followerCount: stats.followerCount,
        diggCount: stats.diggCount,
        worksCount: stats.worksCount ?? capturedTotal,
        profileUrl: entry.profileUrl,
        secUid: entry.secUid,
      }
      const base = { secUid: entry.secUid, profileUrl: entry.profileUrl, via: entry.via }

      // 页面没停在主页上（跳登录墙 / 跳到别处）→ 当「用户不存在」，别拿视频页的作者卡冒充主页。
      if (entry.secUid && !landed.includes(`/user/${entry.secUid}`)) {
        return {
          ok: false,
          reason: 'user-not-found',
          ...notReadFields('not-found'),
          说: `主页没打开（页面停在 ${landed || '未知地址'}，不是 /user/${entry.secUid}）。没有再点任何东西。`,
          ...base,
          landedUrl: landed,
        }
      }
      if (!nickname && !info?.userInfoFound) {
        return {
          ok: false,
          reason: 'user-not-found',
          ...notReadFields('not-found'),
          说:
            '主页上没读到用户信息（没有昵称、也没有主页头部）。可能是这个 sec_uid 不存在，或者页面结构变了。' +
            (info?.notFoundHit ? '页面上还出现了「用户不存在」类文案。' : ''),
          ...base,
          notFoundHint: Boolean(info?.notFoundHit),
        }
      }
      if (!nickname && info?.notFoundHit) {
        return {
          ok: false,
          reason: 'user-not-found',
          ...notReadFields('not-found'),
          说: '页面明确写着「用户不存在 / 找不到该用户」，所以没有继续。',
          ...base,
        }
      }
      // 反推入口：主页昵称必须和视频页作者名对得上（对不上说明反推错了人）。
      // 视频页作者卡是「名字+粉丝数+获赞」挤在一行，切出来的昵称可能带数字尾巴，
      // 所以比对前先剥掉尾部的「数字+单位」，再做**互相包含**比较（宁放过、不误杀真主页）。
      if (nicknameFromVideo && nickname) {
        const videoName = normalizeName(nicknameFromVideo).replace(/[0-9][0-9,.]*[万亿]?(?:粉丝|获赞|关注|已关注)?$/, '')
        const pageName = normalizeName(nickname)
        if (videoName && pageName && !pageName.includes(videoName) && !videoName.includes(pageName)) {
          return {
            ok: false,
            reason: 'user-not-found',
            ...notReadFields('not-found'),
            说: `反推出来的主页昵称「${nickname}」和视频页作者名「${nicknameFromVideo}」对不上，可能拿错了作者链接；不猜、不继续。`,
            ...base,
            nicknameFromVideo,
          }
        }
      }
      if (info?.privateHit) {
        return {
          ok: false,
          reason: 'private-account',
          说: '这个账号是私密账号（或作品仅好友可见）：只能读到主页资料，作品列表读不到。没有滚主页、也没有重试。',
          ...base,
          author,
          works: [],
          covered: 0,
          more: false,
          partial: true,
          stopReason: 'private',
          note: '这个账号的作品不可见（私密/仅好友）',
          coverage: `只读到主页资料；作品 0 条，因为对方设了私密。`,
        }
      }

      if (!authorWorks) {
        return {
          ok: true,
          ...base,
          author,
          works: [],
          worksOmitted: true,
          covered: 0,
          more: null,
          partial: true,
          stopReason: 'works-off',
          limit,
          budgetMs,
          coverage: '只读了主页资料（authorWorks=false）：没有滚主页、没有列作品，所以不知道他有多少条，也谈不上看完。',
          note: '只要资料就把 authorWorks 设成 false；要「该作者的其他作品」得 authorWorks=true（默认）。',
        }
      }

      const collected = await collectWorks(page, {
        captured,
        secUid: entry.secUid,
        limit,
        scrolls,
        deadline,
        onScroll: () => {},
      })
      const works = collected.rows.map((row) => ({
        awemeId: row.awemeId,
        desc: String(row.desc ?? '').slice(0, 200),
        url: `https://www.douyin.com/video/${row.awemeId}`,
        diggCount: row.diggCount ?? null,
      }))

      // worksCount 兜底：主页信息没给 → 作品接口 total → 这次读到的 available。
      // 三个来源都没有数字才保持 null（不编）；主页信息已有的数字优先。
      if (author.worksCount === null) {
        if (typeof collected.total === 'number' && Number.isFinite(collected.total) && collected.total >= 0) {
          author.worksCount = collected.total
        } else if (Number.isFinite(Number(collected.available))) {
          author.worksCount = Number(collected.available)
        }
      }

      // withCover（可选，S-04）：只截前 3 条，失败就跳过（不标黑、不重试）。
      if (options.withCover === true && frameCapture && works.length) {
        for (const work of works.slice(0, 3)) {
          try {
            const shot = await frameCapture.capture(work.url, { seconds: [0.5], prefix: `douyin-cover-${work.awemeId}` })
            const frame = Array.isArray(shot?.frames) ? shot.frames[0] : null
            if (frame?.file) work.coverFile = frame.file
          } catch (error) {
            logger?.warn?.(`抖音主页：作品 ${work.awemeId} 封面抽帧失败，跳过：${error?.message ?? error}`)
          }
        }
      }

      return {
        ok: true,
        ...base,
        author,
        works,
        covered: works.length,
        more: collected.more,
        partial: collected.partial,
        stopReason: collected.stopReason,
        worksVia: collected.worksVia,
        available: collected.available,
        scrollsUsed: collected.scrollsUsed,
        limit,
        budgetMs,
        coverage: `这是该主页前 ${works.length} 条作品，不是全部${collected.more ? '（页面/接口说还有更多，这次没读完）' : ''}。`,
        note: collected.more
          ? `只读到 ${works.length} 条，more:true —— 别说「看了他的全部作品」。要更多就调大 limit / scrolls / budgetMs 再调一次。`
          : `读到 ${works.length} 条，没有更多卡片了；但「页面没有更多」不等于「这是他的全部作品」。`,
      }
    } finally {
      try {
        if (page && onResponse) page.off?.('response', onResponse)
      } catch {
        /* 解监听失败不影响返回体 */
      }
      try {
        begin.release?.()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
    }
  }

  return { profile, author: profile }
}
