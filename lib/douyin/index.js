// 抖音：登录态 / 单条观看 / 单条详情 / 评论按需翻页 / 站内搜索 / 互动消息。
//
// 能力清单（每个 action 的真实限制都写在这里，工具描述同步）：
//   · status    查登录态（cookie + DOM 双证据），不读视频、不改任何东西，也不抢页面；
//   · login     出登录二维码并存成本机 png，然后守着这一页等扫（最长 110 秒，只读）；
//   · watch     打开一条视频 → 标题/作者/时间/≤12 条评论文字/1 张画面/可选音轨（默认 600 秒）；
//               frames:true 时再抽 3 帧，并给出 covered/partial/evidence（帧号=文件名）；
//   · detail    单条作品的结构化详情：拦 /aweme/detail/ 响应（接口优先，DOM 兜底）；
//   · comments  评论区：默认只读首屏，mode=all 滚动加载，可展开楼中楼（按需，有预算）；
//   · search    站内关键词搜索（读页面自己的响应，不拼签名）；
//   · notices   收到的互动消息（谁评论我 / @我 / 回复我），只读、不标已读。
//
// 三条硬口径：
//   ① **登录墙/验证码不冒充成功**：命中就返回 reason:'need-login'|'need-verify' + 人话，
//      **不重试、不刷新、不换 profile、不动那个故意藏在屏幕外的窗口**（S-02 / Q7）；
//   ② **不完整观看**：任何返回体都要写清「看了多少、没看到什么」，不许让模型以为看完了；
//   ③ 写动作（点赞/评论/收藏/发布）不在这里 —— 它们走 lib/douyin/gate.js 的写闸，
//      由 lib/douyin/actions.js 实现（下一批），这里只保留读。
//
// 多帧抽帧（frames/frame）走通用 lib/media/frames.js，在工具层接（与 B 站同一套参数）。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readDm } from './im.js'
import { readNotices } from './notices.js'
import { COMMENTS, DETAIL, GATE, LOGIN, NOTE } from './selectors.js'

const URL_RE = /https?:\/\/[^\s<>"'）】]+/i
const VIDEO_RE = /\/video\/(\d{6,})/
const MODAL_RE = /[?&]modal_id=(\d{6,})/
const NOTE_RE = /\/note\/(\d{6,})/
/** 抖音分享短链（真机：分享文案里就是 `https://v.douyin.com/xxxx/`，302 到作品页）。 */
const SHORT_LINK_RE = /^https?:\/\/v\.douyin\.com\//i

/** 浏览器 UA：短链服务与图片 CDN 都按真机浏览器那一套去要（空 UA 容易被 403）。 */
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

/** 拿一个超时用的 AbortSignal；运行时没有这个 API 就返回 undefined（不因此拒绝执行）。 */
function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {
    /* 某些运行时不支持，忽略 */
  }
  return undefined
}

/** 抖音登录态在 cookie 里的名字（helper selectors.py:24 的口径，[待验证]）。 */
const LOGIN_COOKIE_NAMES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']

/**
 * 「扫码真的完成了」的硬证据：`sessionid` / `sessionid_ss`。
 *
 * 真机实测（2026-12-14）：扫码后关掉浏览器查 profile 的 Cookies 库，抖音相关
 * cookie 有 40 条（`passport_auth_mix_state`、`passport_csrf_token`、
 * `bd_ticket_guard_*`、`UIFID`、`ttwid`、`odin_tt`），**没有** sessionid —— 
 * 说明登录流程被启动过但没走完。所以「拿到 sessionid」是唯一能算成功的判据，
 * 其余 cookie 只能说明「来扫过」。
 */
const LOGIN_SESSION_COOKIES = ['sessionid', 'sessionid_ss']

/**
 * 命中判据（真机修正 2026-12-14）：`LOGIN_SESSION_COOKIES` 里「有这一条」**不算**成功。
 *
 * 过期但没被清掉的旧 sessionid 会一直躺在 profile 里，出码后第一轮按「存在」命中，
 * 于是没扫码就报成功（复验离线复现：`polls:1`、`waitedSec:0`、4 ms）。所以出码前先给
 * 登录态 cookie 拍一张**值指纹**基线，只有「基线没有 → 现在有了」或「基线有 → 值变了」
 * 才算命中；值没变 / 消失都不算（继续等）。
 *
 * `LOGIN_COOKIE_NAMES` 里另外两个（`sid_tt` / `uid_tt`）只进基线，用来判断「这台机器
 * 上原本就有旧登录 cookie」，**不参与命中** —— 宁可多等一轮，也不拿可能自行轮换的
 * cookie 冒充扫码结果。
 */

/**
 * 出码之后的等待：每 2 秒读一次 cookie（不动页面），最多守 110 秒。
 * 真机上「扫码 + 手机点确认」通常 20–60 秒；110 秒给足余量又不至于让一次工具
 * 调用挂太久。测试用 `options.waitMs` / `options.pollMs` 注入小值，不真等。
 */
const LOGIN_POLL_MS = 2000
const LOGIN_WAIT_MS = 110000

/**
 * 拍基线（出码前的登录态 cookie 快照）的参数（真机修正 2026-12-14 第 2 轮）：
 * - 读失败**不许**降级成空基线，重试 `LOGIN_BASELINE_RETRIES` 次（间隔 `LOGIN_BASELINE_RETRY_MS`），
 *   仍失败就不进入等待（`baseline-unavailable`）；
 * - 基线必须拍在「页面已经在抖音域、`document.readyState` 不再是 loading」之后，
 *   否则冷启动时首页加载轮换旧 cookie 会被当成「值变了 → 扫码成功」。
 */
const LOGIN_BASELINE_RETRIES = 3
const LOGIN_BASELINE_RETRY_MS = 500
const LOGIN_BASELINE_READY_ATTEMPTS = 5
const LOGIN_BASELINE_READY_MS = 300

/**
 * 「右上角自己的头像」的判据：可见 + 宽高 > 0 + 位置靠上（y < 90）。
 *
 * 真机实测（2026-12-14）：`[data-e2e="live-avatar"]` 在首页有 **2 个**
 * （34×34 @y=11、52×52 @y=61），两个都在 y<90；页面更下方的同名元素不该算。
 * 所以判 DOM 证据时不能裸 `querySelector` 取第一个，要逐个 locator 看 isVisible
 * 与 boundingBox().y，取第一个合格的（见 findUserChip）。
 */
const USER_CHIP_MAX_Y = 90

/** 抖音 cookie 的域后缀：退出登录只允许动它，别的站（QQ/B站…）一律不碰。 */
const DOUYIN_DOMAIN_SUFFIX = 'douyin.com'

/** 判断一个 cookie domain 是否属于抖音（`douyin.com` / `.douyin.com` / 任意子域）。 */
function isDouyinCookieDomain(domain) {
  const bare = String(domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
  return bare === DOUYIN_DOMAIN_SUFFIX || bare.endsWith(`.${DOUYIN_DOMAIN_SUFFIX}`)
}

/** 当前页是不是抖音域（`about:blank`/别站/空串都算否）。**只看，不导航。** */
function isDouyinPageUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return false
  try {
    const host = new URL(text).hostname.toLowerCase()
    return host === DOUYIN_DOMAIN_SUFFIX || host.endsWith(`.${DOUYIN_DOMAIN_SUFFIX}`)
  } catch {
    return false
  }
}

/**
 * 逐条作废一条 cookie：只带 Chromium 认的字段（name/value/domain/path/expires
 * + httpOnly/secure/sameSite）。
 *
 * 为什么要自己构造：`clearCookies({ domain })` 内部是把命中的 cookie 原样回写一边
 * （`expires: 0`），真机上会被 `Storage.setCookies: Invalid cookie fields` 整批拒掉；
 * 只带最小字段就能逐条走通。宿主有 `deleteCookies` 就用它（真删），
 * 否则用 `addCookies` 的「同名同域同路径 + expires:0」（Playwright 自己的等价写法）。
 */
async function expireCookie(context, cookie) {
  const sameSite = String(cookie?.sameSite ?? '')
  const payload = {
    name: String(cookie?.name ?? ''),
    value: '',
    domain: String(cookie?.domain ?? ''),
    path: String(cookie?.path ?? '/'),
    expires: 0,
  }
  if (typeof cookie?.httpOnly === 'boolean') payload.httpOnly = cookie.httpOnly
  if (typeof cookie?.secure === 'boolean') payload.secure = cookie.secure
  if (sameSite === 'Strict' || sameSite === 'Lax' || sameSite === 'None') payload.sameSite = sameSite
  const errors = []
  for (const method of ['deleteCookies', 'addCookies']) {
    if (typeof context?.[method] !== 'function') continue
    try {
      await context[method]([payload])
      return method
    } catch (error) {
      errors.push(`${method}: ${error?.message ?? error}`)
    }
  }
  if (errors.length) throw Error(errors.join('；'))
  throw Error('浏览器上下文既没有 deleteCookies 也没有 addCookies，没法逐条清除')
}

/**
 * 常见的抖音 cookie 域。playwright 的 `clearCookies({ domain })` 是**精确匹配**
 * （见 vendor/playwright-core 的 BrowserContext.clearCookies），不会连带清子域，
 * 所以已知道的几个要逐个给；运行时再补上 context 里实际读到的抖音子域。
 */
const DOUYIN_COOKIE_DOMAINS = ['douyin.com', '.douyin.com', 'www.douyin.com', '.www.douyin.com']

/** 判断路径是不是目录（探桌面用；不存在/没权限都算不是）。 */
function isRealDir(dir) {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * 找当前用户的桌面目录，按顺序试：
 *   %USERPROFILE%\Desktop → %OneDrive%\Desktop → %USERPROFILE%\OneDrive\Desktop
 * 全都不存在返回 `dir:null`（调用方退回 shotsDir）。**不写死** `C:\Users\xxx\Desktop`。
 * 返回里的 `tried` 记录试过哪些路径，方便失败时如实说明退到了哪。
 */
export function resolveQrDir({ env = process.env, home = homedir(), isDir = isRealDir } = {}) {
  const userProfile = String(env?.USERPROFILE || home || '').trim()
  const oneDrive = String(env?.OneDrive || env?.OneDriveConsumer || env?.OneDriveCommercial || '').trim()
  const candidates = []
  if (userProfile) candidates.push(join(userProfile, 'Desktop'))
  if (oneDrive) candidates.push(join(oneDrive, 'Desktop'))
  if (userProfile) candidates.push(join(userProfile, 'OneDrive', 'Desktop'))
  const tried = []
  for (const dir of candidates) {
    if (tried.some((row) => row.dir === dir)) continue
    const exists = isDir(dir)
    tried.push({ dir, exists })
    if (exists) return { dir, tried }
  }
  return { dir: null, tried }
}

/** 二维码文件名里的时间戳：`YYYYMMDD-HHmmss`（本机本地时间）。 */
function qrFileStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  )
}

/**
 * 用系统默认看图程序打开一张图。**异步派发**（不等程序退出），带 3 秒超时保护；
 * 失败只回报原因，不抛异常 —— 打开失败不能影响登录流程。
 */
function defaultOpenFile(file) {
  return new Promise((resolve) => {
    const platform = process.platform
    if (platform !== 'win32' && platform !== 'darwin' && !process.env.DISPLAY) {
      resolve({ opened: false, reason: '没有可用的图形界面，跳过自动打开' })
      return
    }
    const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ opened: false, reason: '打开超时（3 秒没有响应）' }), 3000)
    timer.unref?.()
    try {
      const child = spawn(command, [file], { detached: true, stdio: 'ignore' })
      child.once('error', (error) => finish({ opened: false, reason: String(error?.message ?? error) }))
      child.once('spawn', () => {
        child.unref()
        finish({ opened: true })
      })
    } catch (error) {
      finish({ opened: false, reason: String(error?.message ?? error) })
    }
  })
}

/** 页内 fetch 的固定参数（照参考实现实测能过风控的一套；搜索接口另用 190600）。 */
const API_COMMON = {
  device_platform: 'webapp',
  aid: '6383',
  channel: 'channel_pc_web',
  pc_client_type: '1',
  version_code: '190500',
  version_name: '19.5.0',
  cookie_enabled: 'true',
  screen_width: '1920',
  screen_height: '1080',
  browser_language: 'zh-CN',
  browser_platform: 'Win32',
  browser_name: 'Chrome',
  browser_version: '141.0.0.0',
  engine_name: 'Blink',
  engine_version: '141.0.0.0',
  os_name: 'Windows',
  os_version: '10',
  platform: 'PC',
}

/**
 * 评论接口的真机形状（2026-12-14 第 2 轮实测）：
 * - 域名是 `www-hj.douyin.com`（带 `-hj`），不是 `www.douyin.com` —— 只认 host 里
 *   **包含** `douyin.com` 的 URL，否则首个响应会被当成「不是抖音」丢掉；
 * - 列表：`/aweme/v1/web/comment/list/?...&a_bogus=<页面自己生成的签名>`；
 * - 楼中楼：`/aweme/v1/web/comment/list/reply/?...&comment_id=<父 cid>`（也兼容
 *   `/aweme/v1/web/comment/reply/` 这个形状）。签名由页面生成，我们只读响应，
 *   **不自己算 a_bogus**。
 */
const COMMENT_LIST_RE = /\/aweme\/v1\/web\/comment\/list\//
const COMMENT_REPLY_RE = /\/aweme\/v1\/web\/comment\/(?:list\/)?reply\//
/** 每次滚动之后的等待：真机实测 1.2–1.5 秒才把下一页评论挂上 DOM。 */
const COMMENT_SCROLL_WAIT_MS = 1400
/** 滚动轮数上限（兜底，正常是「到目标 / 连续两次不增长 / 预算」先停）。 */
const COMMENT_MAX_SCROLL_ROUNDS = 40
/** 最多点几个「展开」按钮（避免把一个视频的所有楼中楼都点一遍）。 */
const COMMENT_MAX_EXPAND_CLICKS = 15

/** 这条响应是不是抖音的（host 含 douyin.com，覆盖 www-hj 这类子域）。 */
function isDouyinCommentUrl(rawUrl) {
  const text = String(rawUrl ?? '')
  if (!/douyin\.com/i.test(text)) return false
  try {
    return new URL(text).hostname.toLowerCase().includes('douyin.com')
  } catch {
    return true
  }
}

/** 从楼中楼接口的 URL 里取父评论 cid（`comment_id` 参数；取不到就空串，不猜）。 */
function commentParentCidFromUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl ?? ''))
    return String(url.searchParams.get('comment_id') ?? url.searchParams.get('cid') ?? '')
  } catch {
    return ''
  }
}

/** 从一段分享文案里挑出第一个链接。 */
export function extractDouyinUrl(text) {
  const match = String(text ?? '').match(URL_RE)
  return match ? match[0].replace(/[，。！？、；：]+$/, '') : ''
}

/** 从 /video/{id} 或 ?modal_id={id} 提取视频 id。 */
export function videoIdFromUrl(value) {
  const text = String(value ?? '')
  const match = text.match(VIDEO_RE) || text.match(MODAL_RE)
  return match ? match[1] : ''
}

/** 视频/图文的规范地址（不认识的链接返回空串）。裸作品 id 也认。 */
export function canonicalVideoUrl(value) {
  const raw = String(value ?? '').trim()
  if (/^\d{6,}$/.test(raw)) return `https://www.douyin.com/video/${raw}`
  const url = /^https?:/i.test(raw) ? raw : extractDouyinUrl(raw)
  const videoId = videoIdFromUrl(url) || videoIdFromUrl(raw)
  if (videoId) return `https://www.douyin.com/video/${videoId}`
  const note = String(url || raw).match(NOTE_RE)
  return note ? `https://www.douyin.com/note/${note[1]}` : ''
}

/** 从 `/note/{id}`（含 iesdouyin 分享页）里取图文作品 id；不是图文页返回空串。 */
export function noteIdFromUrl(value) {
  const match = String(value ?? '').match(NOTE_RE)
  return match ? match[1] : ''
}

/** 相对 Location → 绝对地址（短链的 302 有时候给的是 `/share/note/...`）。 */
function absolutizeUrl(value, base) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  try {
    return new URL(text, base).href
  } catch {
    return text
  }
}

/**
 * 把用户给的东西解析成「作品地址」（**纯本地判断，不发网络请求**）。
 *
 * 认四种输入（真机实测都出现过）：
 *   · `/video/{id}`、`?modal_id={id}`、裸作品 id → `kind:'video'`；
 *   · `/note/{id}` 以及 `iesdouyin.com/share/note/{id}` → `kind:'note'`（图文或纯文字，打开后再分）；
 *   · `v.douyin.com` 短链 → `kind:'short'`（**这里不猜**，交给 resolveDouyinTarget 跟重定向）；
 *   · 带中文的分享文案 → 先抽链接，再走上面几条。
 *
 * @returns {{ok:true, kind:'video'|'note'|'short', id:string, url:string, via:string, shortUrl?:string}
 *   | {ok:false, reason:'unsupported-link', 说:string}}
 */
export function parseDouyinTarget(input) {
  const raw = String(input ?? '').trim()
  if (!raw) {
    return { ok: false, reason: 'unsupported-link', 说: '没给链接。给一条抖音作品地址就行：/video/{id}、/note/{id}、v.douyin.com 短链，或者整段分享文案。' }
  }
  if (/^\d{6,}$/.test(raw)) {
    return { ok: true, kind: 'video', id: raw, url: `https://www.douyin.com/video/${raw}`, via: 'id' }
  }
  const link = /^https?:/i.test(raw) ? raw : extractDouyinUrl(raw)
  if (!link) {
    return { ok: false, reason: 'unsupported-link', 说: `这段文字里没有找到链接（认得 http/https 开头的作品地址）：${raw.slice(0, 120)}` }
  }
  const via = /^https?:/i.test(raw) ? 'url' : 'share-text'
  const modal = link.match(MODAL_RE)
  if (modal) {
    return { ok: true, kind: 'video', id: modal[1], url: `https://www.douyin.com/video/${modal[1]}`, via: 'modal_id' }
  }
  const video = link.match(VIDEO_RE)
  if (video) {
    return { ok: true, kind: 'video', id: video[1], url: `https://www.douyin.com/video/${video[1]}`, via }
  }
  const note = link.match(NOTE_RE)
  if (note) {
    return { ok: true, kind: 'note', id: note[1], url: `https://www.douyin.com/note/${note[1]}`, via }
  }
  // 短链放在最后：真正的短链路径（`/pre_3DIap7E/`）里既没有 /video/ 也没有 /note/，
  // 但解析重定向时可能会拿到「v.douyin.com 自己域下带 id 的地址」，那种要当成作品页。
  if (SHORT_LINK_RE.test(link)) {
    return { ok: true, kind: 'short', id: '', url: '', via, shortUrl: link }
  }
  return {
    ok: false,
    reason: 'unsupported-link',
    说: `这个链接认不出来：${link.slice(0, 160)}（只认抖音作品页 /video/{id}、/note/{id}、?modal_id= 或 v.douyin.com 短链）`,
  }
}

/**
 * 在 `parseDouyinTarget` 之上把短链解开：**只跟一次 HTTP 重定向**，不装新依赖。
 *
 * 真机路径（2026-12-14 实测）：
 *   `https://v.douyin.com/pre_3DIap7E/` → 302 →
 *   `https://www.iesdouyin.com/share/note/7699792569727551397/?...` → 落到
 *   `https://www.douyin.com/note/7699792569727551397`（图文）。
 * 所以 Location 只要含 `/note/{id}` 就归图文、含 `/video/{id}` 就归视频。
 *
 * @param {string} input 链接 / 分享文案
 * @param {{fetchImpl?:Function}} options 注入 fetch（自测用；默认用全局 fetch）
 */
export async function resolveDouyinTarget(input, options = {}) {
  const parsed = parseDouyinTarget(input)
  if (!parsed.ok) return parsed
  if (parsed.kind !== 'short') return parsed

  const shortUrl = parsed.shortUrl
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      reason: 'short-link-unresolved',
      说: '这条是抖音短链，需要联网跟一次重定向才能判断是视频还是图文；当前环境里没有可用的 fetch，所以没猜。',
      shortUrl,
    }
  }

  const hops = []
  let target = ''
  let failure = ''
  try {
    const res = await fetchImpl(shortUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml' },
      signal: timeoutSignal(8000),
    })
    const status = Number(res?.status) || 0
    const location = String(res?.headers?.get?.('location') || '')
    hops.push({ status, location })
    if (location) target = absolutizeUrl(location, shortUrl)
    else if (res?.url) target = String(res.url)
    // 有些实现会把 302 变成 opaque redirect（读不到 Location）→ 用「跟随重定向后的最终 URL」兜底。
    if (!target) {
      const followed = await fetchImpl(shortUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml' },
        signal: timeoutSignal(8000),
      })
      target = String(followed?.url || '')
      hops.push({ status: Number(followed?.status) || 0, location: '', final: target })
    }
  } catch (error) {
    failure = String(error?.message ?? error)
  }

  const reparsed = target ? parseDouyinTarget(target) : { ok: false }
  if (!reparsed.ok) {
    return {
      ok: false,
      reason: 'short-link-unresolved',
      说:
        `短链没能解析成作品地址${failure ? `（${failure}）` : ''}` +
        `${target ? `，跳到了 ${target}` : '（没拿到跳转地址）'}。没有猜它是视频还是图文。`,
      shortUrl,
      ...(target ? { landed: target } : {}),
      hops,
    }
  }
  return { ...reparsed, via: 'short', shortUrl, resolvedUrl: target, hops }
}

/**
 * 从图文页里「所有 <img> 候选」筛出**作品图片**（纯函数，可单测）。
 *
 * 真机上页面有 35 个可见 <img>：头像、角标、装饰都在里面，直接全给会把噪声当作品图。
 * 三条筛子（缺一不可）：图床是 douyinpic/byteimg、宽高都 > 200px、URL 去重。
 *
 * @param {Array<{src:string,width:number,height:number}>} candidates
 * @returns {{images:Array<{url:string,width:number,height:number,index:number}>, imageCount:number,
 *   imageScanned:number, imagesTruncated:boolean, dropped:{small:number,host:number,duplicate:number}}}
 */
export function filterNoteImages(candidates, options = {}) {
  const minSide = Number(options.minSide ?? NOTE.minImageSide)
  const hosts =
    Array.isArray(options.hosts) && options.hosts.length ? options.hosts.map((host) => String(host)) : NOTE.imageHosts
  const max = Math.max(1, Number(options.max ?? NOTE.maxImages) || NOTE.maxImages)
  const list = Array.isArray(candidates) ? candidates : []
  const dropped = { small: 0, host: 0, duplicate: 0 }
  const seen = new Set()
  const kept = []
  for (const raw of list) {
    const url = String(raw?.src ?? raw?.url ?? '').trim()
    if (!url) continue
    if (!hosts.some((host) => url.includes(host))) {
      dropped.host += 1
      continue
    }
    const width = Math.round(Number(raw?.width) || 0)
    const height = Math.round(Number(raw?.height) || 0)
    if (width < minSide || height < minSide) {
      dropped.small += 1
      continue
    }
    if (seen.has(url)) {
      dropped.duplicate += 1
      continue
    }
    seen.add(url)
    kept.push({ url, width, height, index: kept.length + 1 })
  }
  return {
    images: kept.slice(0, max),
    imageCount: kept.length,
    imageScanned: list.length,
    imagesTruncated: kept.length > max,
    dropped,
  }
}

/**
 * 打开页面后按 DOM 判类型（纯函数，可单测）。
 *
 * 判据（真机证据）：
 *   · 有 `[data-e2e="note-detail"]` → 图文或纯文字：容器内筛到作品图 = 图文，否则纯文字；
 *   · 有能播的 `<video>`（duration 是有限正数）→ 视频（**不**用 player-container，
 *     因为图文页也有 player-container）；
 *   · 页面探测不到（假 page / 还在加载）→ 按链接兜底，但证据里写明「兜底」；
 *   · 其余 → unknown，不猜。
 */
export function classifyDouyinContent(probe, options = {}) {
  const fallbackKind = String(options.fallbackKind ?? '')
  const imageCount = Math.max(0, Number(options.imageCount) || 0)
  const imageScanned = Math.max(0, Number(options.imageScanned) || 0)
  if (probe && probe.noteDetail) {
    if (imageCount > 0) {
      return {
        type: 'image',
        typeLabel: '图文',
        typeEvidence:
          `页面有 [data-e2e="note-detail"]，容器内筛到 ${imageCount} 张作品图片` +
          `（宽高 > ${NOTE.minImageSide}px、图床 ${NOTE.imageHosts.join('/')}；扫到 ${imageScanned} 个 <img>），没有可播放的 <video>`,
      }
    }
    return {
      type: 'text',
      typeLabel: '纯文字',
      typeEvidence: `页面有 [data-e2e="note-detail"]，容器内没有作品图片（扫到 ${imageScanned} 个 <img>，都被尺寸/图床筛掉），按纯文字处理`,
    }
  }
  if (probe && probe.video === true) {
    const duration = Number(probe.duration) || 0
    return {
      type: 'video',
      typeLabel: '视频',
      typeEvidence: duration > 0
        ? `页面有能播的 <video>（duration=${Math.round(duration)}s），且没有 note-detail`
        : '页面有 <video> 元素（时长还没读出来），且没有 note-detail，按视频处理',
    }
  }
  if (fallbackKind === 'video') {
    return {
      type: 'video',
      typeLabel: '视频',
      typeEvidence: '页面没能读出类型信号（note-detail / 可播放的 video 都没读到），按链接兜底：这条是 /video/ 页',
    }
  }
  return {
    type: 'unknown',
    typeLabel: '未知',
    typeEvidence: '既没有 [data-e2e="note-detail"] 也没有可播放的 <video>，只能按页面文字兜底，类型无法确认',
  }
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

// ── 页内函数：**不能引用模块里的任何变量**（playwright 只把源码送过去）─────────

/** 读页面的风控信号（登录墙 / 验证码 / 视频能不能播）。 */
async function probeGateInPage(args) {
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
async function probeWatchContentInPage(args) {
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
async function searchInPage(args) {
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
async function searchCardsInPage(args) {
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
function numberOrNull(value) {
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
async function readDetailDomInPage(args) {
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

/**
 * 创建抖音运行时。浏览器是共享的那一个（lib/browser/index.js 的单例）。
 * 写动作不在这里：它们从 apply() 拿 gate，再调 lib/douyin/actions.js。
 */
export function createDouyinRuntime({ browser, shotsDir, logger } = {}) {
  if (!browser) throw Error('抖音运行时缺少浏览器控制')
  if (!shotsDir) throw Error('抖音运行时缺少截图目录')

  /** 搜索 DOM 兜底连续失败次数：连续 2 次就不再试 DOM（避免刷验证码）。 */
  let searchDomFailStreak = 0

  async function goto(page, url, timeout = 30000) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
  }

  async function firstVisible(page, selectors) {
    for (const selector of selectors) {
      const loc = page.locator(selector).first()
      try {
        if ((await loc.count()) > 0 && (await loc.isVisible())) return loc
      } catch {
        /* 选择器不合法或页面在跳，试下一个 */
      }
    }
    return null
  }

  /**
   * 找「右上角自己的头像」：可见 + 宽高 > 0 + boundingBox().y < 90，取第一个合格的。
   *
   * 真机上 `[data-e2e="live-avatar"]` 有 2 个（y=11 / y=61），裸 querySelector 可能
   * 取到下面的那个；这里逐个候选按判据筛，命中不了就返回 null（不猜）。
   */
  async function findUserChip(page) {
    for (const selector of LOGIN.userChip) {
      try {
        const locator = page.locator(selector)
        const count = await locator.count()
        for (let index = 0; index < count; index++) {
          const item = locator.nth(index)
          if (!(await item.isVisible().catch(() => false))) continue
          const box = await item.boundingBox().catch(() => null)
          if (!box) continue
          if (!(Number(box.width) > 0 && Number(box.height) > 0)) continue
          if (!(Number(box.y) < USER_CHIP_MAX_Y)) continue
          return {
            selector,
            index,
            y: Number(box.y),
            width: Number(box.width),
            height: Number(box.height),
          }
        }
      } catch (error) {
        logger?.warn?.(`找登录头像失败（${selector}）：${error?.message ?? error}`)
      }
    }
    return null
  }

  /**
   * S-02 守卫：判「登录墙 / 验证码」。
   *
   * 降误报的双条件（规格书 S-02 第 2 条）：只有「命中登录/验证信号」**且**
   * 「视频不能播（没有 video 或 duration 不是有限正数）」才算被拦 —— 视频能播
   * 就说明没被墙，页面上的「登录后即可…」只是运营文案。
   * 视频页会多等最多 6 秒让播放器把 duration 读出来，避免「还没加载完」被误判。
   */
  async function detectGate(page, { kind = 'video', waitPlayableMs = kind === 'video' ? 6000 : 0 } = {}) {
    const probe = () =>
      page
        .evaluate(probeGateInPage, {
          loginSource: GATE.loginText.source,
          verifySource: GATE.verifyText.source,
          captchaContainers: GATE.captchaContainers,
          userChip: LOGIN.userChip,
          userChipMaxY: USER_CHIP_MAX_Y,
        })
        .catch((error) => ({
          probeError: String(error?.message ?? error).slice(0, 200),
          loginText: false,
          verifyText: false,
          captcha: false,
          playable: false,
          userChip: false,
          duration: 0,
        }))
    let info = await probe()
    const deadline = Date.now() + Math.max(0, waitPlayableMs)
    while (!info.playable && (info.loginText || info.captcha || info.verifyText) && Date.now() < deadline) {
      await page.waitForTimeout(500)
      info = await probe()
    }
    const verificationRequired = Boolean(info.captcha || info.verifyText) && !info.playable
    // 登录只认「有登录文案 + 没有自己的头像/昵称」：搜索页也可能出现登录入口，
    // 已登录时右上角有 user-info，不该被当成登录墙。
    const loginRequired = Boolean(info.loginText) && !info.playable && !info.userChip
    return {
      loginRequired: loginRequired && !verificationRequired,
      verificationRequired,
      playable: info.playable,
      duration: Number(info.duration) || 0,
      userChip: Boolean(info.userChip),
      title: String(info.title || ''),
      evidence: {
        loginText: Boolean(info.loginText),
        verifyText: Boolean(info.verifyText),
        captcha: Boolean(info.captcha),
        playable: Boolean(info.playable),
        userChip: Boolean(info.userChip),
        ...(info.probeError ? { probeError: info.probeError } : {}),
      },
    }
  }

  /**
   * 命中登录墙/验证码时的统一拒绝形状。
   * **不改窗口、不重试、不刷新、不换 profile** —— 只把状态说清楚，等人处理。
   */
  function gateRefusal(gate, extra = {}) {
    if (gate.verificationRequired) {
      return {
        ok: false,
        reason: 'need-verify',
        说:
          '抖音要求人工验证（滑块/验证码）。这个浏览器窗口是故意藏在屏幕外的，我没有去点它、也不会重试或刷新，' +
          '先停在这里等您处理（验证没法自动化，重试只会越撞越糟）。',
        evidence: gate.evidence,
        ...extra,
      }
    }
    if (gate.loginRequired) {
      return {
        ok: false,
        reason: 'need-login',
        说:
          '抖音要求先登录，而这个浏览器里还没有登录态：搜索、评论区、互动消息都读不到。' +
          '请让我用 action=login 出一张二维码发到 QQ，您用手机扫一下（2–3 分钟内有效），扫完再调 action=status 确认。',
        evidence: gate.evidence,
        ...extra,
      }
    }
    return null
  }

  /** 对外的守卫：返回拒绝对象或 null（给 notices 之类的子模块复用）。 */
  async function guard(page, options) {
    const gate = await detectGate(page, options)
    return gateRefusal(gate)
  }

  // ── S-01 登录态与二维码 ────────────────────────────────────────────────────
  /**
   * 只读 cookie 名字（不导航、不刷新、不点击）。读失败按「没有」处理并记日志。
   * HttpOnly 的 sessionid 也能从 context.cookies 读到。
   */
  async function readDouyinCookieNames(page) {
    try {
      const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
      return (Array.isArray(cookies) ? cookies : []).map((cookie) => String(cookie?.name ?? ''))
    } catch (error) {
      logger?.warn?.(`读抖音 cookie 失败：${error?.message ?? error}`)
      return []
    }
  }

  /**
   * cookie 值的指纹（sha256 前 16 位十六进制）。只用于「变没变」的比对：
   * 原值一律不进日志、不进返回体（隐私）。空值返回 `''`（等于「没有登录态」）。
   */
  function fingerprintCookieValue(value) {
    const raw = String(value ?? '')
    if (!raw) return ''
    return createHash('sha256').update(raw).digest('hex').slice(0, 16)
  }

  /**
   * 把一次 `context.cookies` 结果压成「登录态 cookie 名 → 值指纹（同名多条用 | 连接）」。
   * 同名多条（`.douyin.com` 与 `www.douyin.com`）先按 name/domain/path 排序再拼，
   * 与返回顺序无关 —— 否则顺序一变就会被误判成「值变了」。
   * 返回 Map；**不含任何 cookie 原值**。
   */
  function loginCookieFingerprints(cookies) {
    const rows = []
    for (const cookie of Array.isArray(cookies) ? cookies : []) {
      const name = String(cookie?.name ?? '')
      if (!LOGIN_COOKIE_NAMES.includes(name)) continue
      const fingerprint = fingerprintCookieValue(cookie?.value)
      if (!fingerprint) continue
      rows.push({
        name,
        where: `${String(cookie?.domain ?? '')}|${String(cookie?.path ?? '')}`,
        fingerprint,
      })
    }
    const keyOf = (row) => `${row.name}|${row.where}`
    rows.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))
    const map = new Map()
    for (const row of rows) {
      map.set(row.name, map.has(row.name) ? `${map.get(row.name)}|${row.fingerprint}` : row.fingerprint)
    }
    return map
  }

  /** 读一次登录态 cookie 的指纹快照（读失败按「没有」处理，与 readDouyinCookieNames 同口径）。 */
  async function readLoginCookieFingerprints(page) {
    try {
      const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
      return loginCookieFingerprints(cookies)
    } catch (error) {
      logger?.warn?.(`读抖音 cookie 指纹失败（按没有处理）：${error?.message ?? error}`)
      return new Map()
    }
  }

  /**
   * 命中判据（真机修正）：只看 `LOGIN_SESSION_COOKIES`，且只认**变化** ——
   * 基线没有、现在有了 → 命中；基线有、值变了 → 命中；
   * 值没变 / 基线有但现在消失了 → 不命中（继续等，绝不拿旧 cookie 冒充扫码）。
   */
  function changedSessionCookies(baseline, current) {
    const hit = []
    for (const name of LOGIN_SESSION_COOKIES) {
      const after = current.get(name)
      if (!after) continue
      if (after !== baseline.get(name)) hit.push(name)
    }
    return hit
  }

  /** 当前页面 URL（读不到给空串）。只读，不导航。 */
  function currentPageUrl(page) {
    try {
      return String(page.url() ?? '')
    } catch {
      return ''
    }
  }

  /** 页内函数：给 `page.evaluate` 读 `document.readyState`（有名字，假 page 按名字派发）。 */
  function pageReadyStateInPage() {
    return document.readyState
  }

  /** 读 `document.readyState`；读不到返回 `''`（当作「判断不了」，不阻塞出码）。 */
  async function readDocumentReadyState(page) {
    try {
      const value = await page.evaluate(pageReadyStateInPage)
      return typeof value === 'string' ? value : ''
    } catch {
      return ''
    }
  }

  /**
   * 拍基线前的页面稳定检查（真机修正 2）：基线必须在「页面已经在抖音域、
   * 文档不再是 loading」之后拍 —— 冷启动时首页加载会把旧 `sessionid` 轮换成新值，
   * 基线拍早了就会把这次轮换当成「扫码成功」。
   *
   * - 不在抖音域：补一次 goto（只有 `loginState()` 里那次 goto 失败了才会走到）；
   * - `readyState === 'loading'`：短暂等待后重读（最多 `LOGIN_BASELINE_READY_ATTEMPTS` 次）；
   * - 读不到 readyState（假 page / 宿主不支持）：当作稳定，不阻塞。
   */
  async function waitForLoginBaselinePageReady(page) {
    if (!isDouyinPageUrl(currentPageUrl(page))) {
      await goto(page, 'https://www.douyin.com/').catch((error) => {
        logger?.warn?.(`拍基线前打开抖音首页失败（继续用当前页）：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
    }
    let readyState = ''
    for (let attempt = 0; attempt < LOGIN_BASELINE_READY_ATTEMPTS; attempt += 1) {
      readyState = await readDocumentReadyState(page)
      if (readyState !== 'loading') break
      await page.waitForTimeout(LOGIN_BASELINE_READY_MS)
    }
    return { url: currentPageUrl(page), readyState }
  }

  /**
   * 拍基线专用（真机修正 2）：**读失败不许降级成空基线** —— 空基线会把「这台机器上
   * 本来就有的旧 `sessionid`」误判成「刚扫码拿到」，第一轮轮询就报成功（复验实测
   * `2 ms / polls:1 / ok:true`）。失败重试 `LOGIN_BASELINE_RETRIES` 次（间隔
   * `LOGIN_BASELINE_RETRY_MS`），仍失败返回 `{ok:false}` 让 `loginQr` 直接收尾。
   */
  async function readLoginCookieBaseline(page) {
    const attempts = LOGIN_BASELINE_RETRIES + 1
    let lastError = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
        return { ok: true, fingerprints: loginCookieFingerprints(cookies), attempts: attempt }
      } catch (error) {
        lastError = error
        logger?.warn?.(`读抖音 cookie 指纹失败（第 ${attempt}/${attempts} 次）：${error?.message ?? error}`)
        if (attempt < attempts) await page.waitForTimeout(LOGIN_BASELINE_RETRY_MS)
      }
    }
    return { ok: false, attempts, error: lastError }
  }

  /**
   * 查登录态：cookie（HttpOnly 也能读到，走 context.cookies）+ DOM（右上角自己的头像/昵称）。
   * 两者**都命中**才判已登录（双证据）；只有一个时 loggedIn:false 并说明原因 ——
   * 宁可报「没登」，也不要让后面的动作拿着半张票去撞登录墙。
   *
   * **不抢页面**（真机缺陷 2）：当前页已经在抖音域时只读不导航 —— 以前每次都
   * `goto` 首页，正在等扫码的二维码页会被这一下导航走，扫码会话直接作废。
   * 只有「当前页不是抖音域」（含 about:blank / 别站 / 空）才允许打开首页；
   * 返回体的 `navigated` 如实说明这次有没有导航，方便排查。
   */
  async function loginState(page) {
    let currentUrl = ''
    try {
      currentUrl = String(page.url() ?? '')
    } catch {
      currentUrl = ''
    }
    const navigated = !isDouyinPageUrl(currentUrl)
    if (navigated) {
      await goto(page, 'https://www.douyin.com/').catch((error) => {
        logger?.warn?.(`打开抖音首页失败（继续用当前页判登录）：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
    }
    const cookieNames = await readDouyinCookieNames(page)
    const cookies = LOGIN_COOKIE_NAMES.filter((name) => cookieNames.includes(name))
    const cookieHit = cookies.length > 0
    // DOM 证据：右上角自己的头像（可见 + 宽高>0 + y<90，取第一个合格的）。
    const chip = await findUserChip(page)
    const domHit = Boolean(chip)
    const evidence = []
    if (cookieHit) evidence.push('cookie')
    if (domHit) evidence.push('dom')
    const loggedIn = cookieHit && domHit
    // F5：两种证据冲突（只有 cookie 或只有 DOM）时按「未登录/需确认」处理，绝不猜成已登录。
    const conflict = cookieHit !== domHit
    const gate = await detectGate(page, { kind: 'home', waitPlayableMs: 0 })
    return {
      ok: loggedIn,
      loggedIn,
      navigated,
      evidence,
      ...(conflict ? { conflict: true, needConfirm: true } : {}),
      cookies,
      dom: domHit,
      ...(chip ? { domChip: chip } : {}),
      url: page.url(),
      title: String(gate.title || ''),
      ...(loggedIn
        ? {}
        : {
            note: cookieHit
              ? '有登录 cookie，但页面上没看到自己的头像/昵称：可能选择器改版了，也可能登录态已经过期。两种证据冲突时按「未登录/需确认」处理，不猜成已登录。'
              : '没有抖音登录 cookie（这个浏览器还没登过，或者登录态已失效）。',
          }),
      ...(gate.verificationRequired ? { verificationRequired: true, note: '页面上出现了验证码容器，需要人工处理。' } : {}),
    }
  }

  /**
   * 出登录二维码并落成 png。
   *
   * **投递方式**：二维码默认存到当前用户桌面 `douyin-qr-<YYYYMMDD-HHmmss>.png`
   * 并用系统看图程序打开；桌面探测失败才退回 shotsDir（返回体如实说明）。
   * QQ 投递由调用方通过 `options.onQr` 完成：在落盘 + 尝试打开之后、进入等扫码
   * 轮询**之前**回调（工具层默认发到主人 QQ 私聊）。不能等 loginQr 返回再发：
   * 那时最多已守了 110 秒，二维码约 2 分钟有效，可能已经过期。
   *
   * 不缓存：二维码每次刷新都会变。失败存整页截图，方便人工看一眼改选择器。
   *
   * **出码之后不返回**（真机缺陷 1）：立刻进入「守着这一页等扫」的只读轮询 ——
   * 每 `pollMs`（默认 2 秒）读一次 `context.cookies`；**出码前先给登录态 cookie 拍
   * 一张值指纹基线**，只有 `sessionid` / `sessionid_ss` 从「没有 → 有」或「有 → 值
   * 变了」才算扫完（真机修正：以前只认「存在」，profile 里躺着一条过期 sessionid 时
   * 会没扫码就报成功）。最多守 `waitMs`（默认 110 秒）。等待期间**不导航、不刷新、
   * 不点击**，出口只有四种：命中 / 超时 / 验证码 / 异常。
   *
   * `options`：`onQr(qrInfo)` 是出码后的可选回调（可 async；抛错只记 warning，
   * 不影响后面的等待）。其余给离线测试用：`env/home/isDir`（桌面探测）、
   * `desktopDir`（强制指定）、`openFile`（替身打开器）、`now`（固定时间戳）、
   * `waitMs`/`pollMs`（把上限与间隔换小，测试不真等 110 秒）。
   */
  async function loginQr(page, options = {}) {
    // ① 先判登录态：它在非抖音域时会导航到首页 —— 基线必须拍在这次导航**之后**。
    const state = await loginState(page)
    if (state.loggedIn) {
      // 已经登着：不出码、不弹图（连登录入口都不点）。
      return {
        ok: true,
        loggedIn: true,
        evidence: state.evidence,
        说: '已经登着，不用扫（要换账号就先 action=logout，再 action=login）。',
      }
    }
    // ② 页面稳定（抖音域 + readyState 不再是 loading）之后再拍基线，然后才点入口/拿码。
    //    真机修正 2：以前基线拍在 loginState() 之前，冷启动时首页加载会轮换旧 sessionid，
    //    基线拿的是轮换前的旧值 → 第一轮轮询就判「值变了」→ 假成功。
    //    读失败更不许降级成空基线（空基线会让「旧 cookie 本来就在」变成「从无到有」）。
    await waitForLoginBaselinePageReady(page)
    const baselineRead = await readLoginCookieBaseline(page)
    if (!baselineRead.ok) {
      return {
        ok: false,
        reason: 'baseline-unavailable',
        说:
          '读不到浏览器当前的登录状态，没法判断你是不是刚扫的码，所以我不会把任何 cookie 当成结果。' +
          '请过几秒再让我出一次码。',
      }
    }
    const baseline = baselineRead.fingerprints
    const baselineLoginCookies = LOGIN_COOKIE_NAMES.filter((name) => baseline.has(name))
    // 「这台机器上原本就有旧登录 cookie」标记：超时文案据此区分（便于排查）。
    let sawLoginCookie = baselineLoginCookies.length > 0
    const entry = await firstVisible(page, LOGIN.entry)
    if (entry) {
      try {
        await entry.click({ timeout: 5000 })
        await page.waitForTimeout(1200)
      } catch (error) {
        logger?.warn?.(`点抖音登录入口失败（继续找二维码）：${error?.message ?? error}`)
      }
    }
    const qr = await firstVisible(page, LOGIN.qr)
    const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
    const stamp = now.getTime()
    const explicitDesktop = Object.prototype.hasOwnProperty.call(options, 'desktopDir')
    const desktop = explicitDesktop
      ? {
          dir: typeof options.desktopDir === 'string' && options.desktopDir ? options.desktopDir : null,
          tried: [],
        }
      : resolveQrDir({ env: options.env, home: options.home, isDir: options.isDir })
    const saveDir = desktop.dir || shotsDir
    const onDesktop = Boolean(desktop.dir)
    mkdirSync(saveDir, { recursive: true })
    if (!qr) {
      const failShot = join(shotsDir, `douyin-login-fail-${stamp}.png`)
      await page.screenshot({ path: failShot }).catch(() => {})
      return {
        ok: false,
        reason: 'qr-not-found',
        说:
          '没找到抖音的扫码二维码（登录弹层可能改版了，或者没有点开登录入口）。' +
          '整页截图已存到 qrFailShot，看一眼再改 lib/douyin/selectors.js 里的 LOGIN.qr。',
        qrFailShot: failShot,
        evidence: state.evidence,
        loginEntryFound: Boolean(entry),
      }
    }
    const qrFile = join(saveDir, `douyin-qr-${qrFileStamp(now)}.png`)
    try {
      await qr.screenshot({ path: qrFile })
    } catch (error) {
      const failShot = join(shotsDir, `douyin-login-fail-${stamp}.png`)
      await page.screenshot({ path: failShot }).catch(() => {})
      return {
        ok: false,
        reason: 'qr-shot-failed',
        说: `二维码元素找到了，但截图失败：${error?.message ?? error}。整页截图在 qrFailShot。`,
        qrFailShot: failShot,
      }
    }

    // 自动打开：默认用系统看图程序；打开失败只记日志 + 返回 openFailed，不影响登录。
    const opener = typeof options.openFile === 'function' ? options.openFile : defaultOpenFile
    let opened = false
    let openFailed = false
    let openError = ''
    try {
      const result = await opener(qrFile)
      opened = Boolean(result?.opened)
      if (!opened) {
        openFailed = true
        openError = String(result?.reason ?? '未知原因')
      }
    } catch (error) {
      openFailed = true
      openError = String(error?.message ?? error)
    }
    if (openFailed) logger?.warn?.(`抖音二维码已保存，但自动打开失败：${openError}`)

    const expiry = '过期就再说一次让我重出。'
    const qrMessage = onDesktop
      ? opened
        ? `二维码已放到桌面并打开，用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
        : `二维码已放到桌面，但没能自动打开（${openError}）；请手动打开 ${qrFile} 再用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
      : `没找到当前用户的桌面目录，二维码先存在 ${saveDir}（不在桌面）；请手动打开 ${qrFile} 再用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
    // 二维码信息：三种出口（成功 / 超时 / 验证码）都要带，超时后再看不至于找不到图。
    const qrInfo = {
      qrFile,
      qrDesktopPath: onDesktop ? qrFile : '',
      qrSavedTo: onDesktop ? 'desktop' : 'shotsDir',
      opened,
      ...(openFailed ? { openFailed: true, openError } : {}),
      ...(onDesktop ? {} : { qrFallbackDir: shotsDir, qrDesktopTried: desktop.tried }),
      qrBytes: statSync(qrFile).size,
      evidence: state.evidence,
      qrMessage,
      ...(entry ? {} : { loginEntryNote: '没找到明确的「登录」按钮，是直接找的二维码元素。' }),
    }

    // ── 出码即投递：落盘/打开之后、进入等待之前回调 onQr ────────────────────
    // 人不在电脑前时靠这一步把还有效的码送出去；等 login 返回再发就过期了。
    // 回调可以就地往 qrInfo 上写字段，也可以返回一个对象合并进来（例如 qrDelivery）。
    // 回调抛错不拖垮登录等待：记 warning，qrDelivery 里写明原因。
    if (typeof options.onQr === 'function') {
      try {
        const extra = await options.onQr(qrInfo)
        if (extra && typeof extra === 'object' && !Array.isArray(extra)) Object.assign(qrInfo, extra)
      } catch (error) {
        const reason = String(error?.message ?? error)
        logger?.warn?.(`抖音登录二维码投递回调失败（继续等扫码）：${reason}`)
        if (!qrInfo.qrDelivery) qrInfo.qrDelivery = { sent: 0, dropped: true, reason }
      }
    }

    // ── 出码之后：守着这一页等扫（真机缺陷 1）──────────────────────────────
    // 以前出码就返回，浏览器随即被下一次调用导航走（`status` 会 goto 首页），
    // 扫码结果没人接 → 手机说成功、电脑端还是未登录。这里**只读**地轮询：
    // 不导航、不刷新、不点击、不关页；命中/超时/验证码/异常四种出口之一才收尾。
    const waitMs = Number.isFinite(Number(options.waitMs))
      ? Math.max(0, Math.round(Number(options.waitMs)))
      : LOGIN_WAIT_MS
    const pollMs = Number.isFinite(Number(options.pollMs)) && Number(options.pollMs) > 0
      ? Math.round(Number(options.pollMs))
      : LOGIN_POLL_MS
    const waitCapSec = Math.round(waitMs / 1000)
    const startedAt = Date.now()
    const waited = () => Number(((Date.now() - startedAt) / 1000).toFixed(1))
    let polls = 0
    try {
      for (;;) {
        polls += 1
        // ① 验证码/滑块优先：出现了就立刻停手（不点、不刷新、不重试）。
        const gate = await detectGate(page, { kind: 'home', waitPlayableMs: 0 })
        if (gate.verificationRequired) {
          return {
            ...qrInfo,
            ok: false,
            reason: 'need-verify',
            loggedIn: false,
            waitedSec: waited(),
            polls,
            url: page.url(),
            说:
              '扫码等待期间页面出现了验证码/滑块，我立刻停手了（没有点它、没有刷新）。' +
              '这个窗口是故意藏在屏幕外的，先停在这里等您处理，处理完再说一次让我重出二维码。',
          }
        }
        // ② 只看 cookie 的**变化**（真机修正）：基线没有→有了 / 基线有→值变了 = 扫码真的完成了；
        //    基线有但没变（过期旧 cookie）= 不命中，继续等。
        const cookieState = await readLoginCookieFingerprints(page)
        if (LOGIN_COOKIE_NAMES.some((name) => cookieState.has(name))) sawLoginCookie = true
        const sessionCookies = changedSessionCookies(baseline, cookieState)
        if (sessionCookies.length) {
          // ③ DOM 只作补充证据（头像可能要等页面自己刷一下），拿不到也不否掉真 cookie。
          const chip = await findUserChip(page)
          const domConfirmed = Boolean(chip)
          return {
            ...qrInfo,
            ok: true,
            loggedIn: true,
            waitedSec: waited(),
            polls,
            cookies: sessionCookies,
            dom: domConfirmed,
            domConfirmed,
            ...(chip ? { domChip: chip } : {}),
            url: page.url(),
            说: domConfirmed
              ? '登录成功，已用上你扫的账号（sessionid 与右上角头像都对上了）。'
              : '登录成功，已用上你扫的账号（sessionid 已到手；页面右上角的头像还没刷新出来，不影响使用）。',
            note: '不用再调 action=status 确认了：这里已经等到确认才返回。',
          }
        }
        // ④ 超时：只等这一步，不指望后续调用接手（二维码早就过期了）。
        const elapsed = Date.now() - startedAt
        if (elapsed >= waitMs) {
          const loginCookies = LOGIN_COOKIE_NAMES.filter((name) => cookieState.has(name))
          // 两种超时要能分清：全程没见过登录 cookie / 见过旧 cookie 但一直没变化。
          const staleNote = sawLoginCookie
            ? '（这台机器上原本就有一条可能已过期的登录 cookie，我没把它当成你扫的结果）'
            : ''
          return {
            ...qrInfo,
            ok: false,
            reason: 'qr-timeout',
            loggedIn: false,
            waitedSec: Number((elapsed / 1000).toFixed(1)),
            polls,
            ...(loginCookies.length ? { cookiesSeen: loginCookies } : {}),
            ...(baselineLoginCookies.length
              ? { baselineLoginCookies, staleLoginCookie: true }
              : {}),
            url: page.url(),
            说: `等了 ${waitCapSec} 秒没等到确认。二维码可能过期了，再说一次让我重出。${staleNote}`,
            note: '二维码文件在 qrFile；需要重出码就再调一次 action=login。',
          }
        }
        // ⑤ 只等，不动页面。
        await page.waitForTimeout(Math.min(pollMs, Math.max(0, waitMs - elapsed)))
      }
    } catch (error) {
      return {
        ...qrInfo,
        ok: false,
        reason: 'qr-wait-failed',
        loggedIn: false,
        waitedSec: waited(),
        polls,
        说: `等待扫码时出错：${error?.message ?? error}。二维码在 qrFile，可以重试 action=login。`,
      }
    }
  }

  // ── 退出登录（换账号用）────────────────────────────────────────────────────
  /**
   * 退出抖音登录态，给「同一个 profile 里换一个新抖音号」用。
   *
   * 为什么不点 DOM 菜单：菜单结构未知、改版就坏。cookie 是登录态的唯一硬证据，
   * 所以只做两件事 —— 清 douyin.com（含子域）的 cookie，再重新加载首页让内存态失效。
   * **其他站的 cookie 一律不动**（QQ、B站…），这是硬约束：只对抖音域调 clearCookies。
   *
   * 返回 `{ok:true, loggedOut:true, cleared, after}`，after 是退出后 loginState() 的
   * 复核结果（正常情况下 loggedIn:false）。
   *
   * 成功判据是**再读一次 context.cookies 确认为空**（真机缺陷 3）：`clearCookies`
   * 带 domain 过滤时内部走 `Storage.setCookies` 把 cookie 的 expires 改成 0，真机上
   * 会被 Chromium 以 `Invalid cookie fields` 整批拒掉 —— 可实际已经清掉了，
   * 于是「清成功 + 收尾报错」。所以：
   *   ① 每个域先试 clearCookies，失败**不中断**，改成逐条精确作废（deleteCookies
   *      或 addCookies expires:0，只带 Chromium 认的字段）；
   *   ② 以「再读为空」判成功，中间所有异常只进 warnings（不吞、不留假成功）；
   *   ③ 仍非空 → `{ok:false, reason:'logout-incomplete', remaining}`。
   */
  async function logout(page) {
    let context = null
    try {
      context = page.context()
    } catch {
      context = null
    }
    if (!context || typeof context.clearCookies !== 'function') {
      return {
        ok: false,
        reason: 'no-context',
        说: '拿不到浏览器上下文，没法清除抖音登录态（没有清任何 cookie）。',
      }
    }

    const warnings = []
    const warn = (stage, error) => {
      const row = { stage, error: String(error?.message ?? error) }
      warnings.push(row)
      logger?.warn?.(`退出抖音：${stage} 失败：${row.error}`)
    }
    const readDouyinCookies = async () => {
      const all = await context.cookies()
      return (Array.isArray(all) ? all : []).filter((cookie) => isDouyinCookieDomain(cookie?.domain))
    }

    let douyinCookies = []
    let cookieReadFailed = false
    try {
      douyinCookies = await readDouyinCookies()
    } catch (error) {
      cookieReadFailed = true
      warn('read', error)
    }
    // clearCookies({domain}) 是精确匹配：已知域 + context 里实际读到的子域逐个清。
    const domains = new Set(DOUYIN_COOKIE_DOMAINS)
    for (const cookie of douyinCookies) domains.add(String(cookie.domain))

    for (const domain of domains) {
      try {
        await context.clearCookies({ domain })
      } catch (error) {
        // 真机形状：整批被 Storage.setCookies 拒掉。不中断，下面逐条兜底。
        warn(`clearCookies(${domain})`, error)
      }
    }

    // 兜底：逐条精确作废（只带 Chromium 认的字段，绕开 Invalid cookie fields）。
    let remaining = []
    try {
      remaining = await readDouyinCookies()
    } catch (error) {
      warn('re-read', error)
      remaining = null
    }
    if (remaining === null) {
      return {
        ok: false,
        reason: 'logout-incomplete',
        说: '清完抖音 cookie 后读不回来，没法确认是否清空（没有假装成功）。其他网站的 cookie 一条都没动。',
        remaining: [],
        confirmFailed: true,
        warnings,
      }
    }
    if (remaining.length) {
      for (const cookie of remaining) {
        try {
          await expireCookie(context, cookie)
        } catch (error) {
          warn(`expire(${cookie?.name ?? '?'})`, error)
        }
      }
      try {
        remaining = await readDouyinCookies()
      } catch (error) {
        warn('re-read-after-expire', error)
        remaining = null
      }
    }

    const stillThere = remaining === null ? 0 : remaining.length
    const cleared = Math.max(0, douyinCookies.length - stillThere)
    if (remaining === null || stillThere > 0) {
      return {
        ok: false,
        reason: 'logout-incomplete',
        说:
          (remaining === null
            ? '清完抖音 cookie 后读不回来，没法确认是否清空（没有假装成功）。'
            : `抖音 cookie 没删干净，还剩 ${stillThere} 条（其他网站的 cookie 一条都没动）。`) +
          (warnings.length ? `中间有 ${warnings.length} 个异常，见 warnings。` : ''),
        cleared,
        remaining: (remaining ?? []).map((cookie) => ({
          name: String(cookie?.name ?? ''),
          domain: String(cookie?.domain ?? ''),
        })),
        ...(remaining === null ? { confirmFailed: true } : {}),
        warnings,
      }
    }

    // 重新加载首页：让页面里的内存态（内存 cookie / 已渲染的登录 UI）失效。
    try {
      await goto(page, 'https://www.douyin.com/')
    } catch (error) {
      warn('reload', error)
    }

    const after = await loginState(page)
    const countNote = cookieReadFailed
      ? 'cookie 条数没读到，按已知抖音域清理'
      : `本次清掉 ${cleared} 条 cookie（只动 douyin.com 及其子域）`
    const 说 = `已退出，抖音 cookie 已清空（需要重新扫码）。${countNote}；QQ、B站等其他网站的登录不受影响。`
    if (after?.loggedIn) {
      return {
        ok: false,
        reason: 'logout-not-effective',
        说: `${说}但重新加载后页面仍显示已登录，请人工看一眼。`,
        cleared,
        after,
        warnings,
      }
    }
    return { ok: true, loggedOut: true, cleared, after, 说, ...(warnings.length ? { warnings } : {}) }
  }

  /**
   * 图片扩展名：优先看 URL 路径后缀，认不出就 `.jpg`（抖音作品图基本是 jpeg/webp）。
   * 不靠 Content-Type —— 防盗链/CDN 回的就一个 `image/jpeg`，跟真实格式未必一致。
   */
  function noteImageExt(url) {
    try {
      const path = new URL(url).pathname.toLowerCase()
      const match = path.match(/\.(jpe?g|png|webp|gif|avif)$/)
      if (match) return `.${match[1] === 'jpeg' ? 'jpg' : match[1]}`
    } catch {
      /* 不是合法 URL，走默认扩展名 */
    }
    return '.jpg'
  }

  /**
   * 把图文作品图片下载到 shotsDir（`saveImages:true` 才走这里）。
   *
   * 单张失败**只记 imageErrors**，不影响整体：一张 403 不该让整条图文都读不成。
   * 带 `referer: https://www.douyin.com/` —— 抖音图床有防盗链，不带会被 403。
   */
  async function downloadNoteImages(images, { fetchImpl, dir, id } = {}) {
    const fetchFn = fetchImpl ?? globalThis.fetch
    if (typeof fetchFn !== 'function') {
      return { images, errors: [], unavailable: true }
    }
    mkdirSync(dir, { recursive: true })
    const out = []
    const errors = []
    for (const image of images) {
      try {
        const res = await fetchFn(image.url, {
          method: 'GET',
          headers: {
            referer: 'https://www.douyin.com/',
            'user-agent': BROWSER_UA,
            accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
          },
          signal: timeoutSignal(15000),
        })
        if (res && res.ok === false) throw Error(`HTTP ${Number(res.status) || '?'}`)
        const buffer = Buffer.from(await res.arrayBuffer())
        if (!buffer.length) throw Error('下载到 0 字节')
        const file = join(dir, `douyin-note-${id}-${image.index}${noteImageExt(image.url)}`)
        writeFileSync(file, buffer)
        out.push({ ...image, file })
      } catch (error) {
        errors.push({ index: image.index, url: image.url, error: String(error?.message ?? error) })
        out.push(image)
      }
    }
    return { images: out, errors }
  }

  // ── 单条观看（watch）：视频 / 图文 / 纯文字 ────────────────────────────────
  /**
   * 打开一条抖音作品，按**页面真实类型**返回对应内容：
   *   · 视频：保持原有行为（标题/作者/时间/≤12 条评论文字/一张画面/可选音轨）；
   *   · 图文：正文 + 作者/时间 + `images`（最多 20 张，`saveImages:true` 才下载）+ 评论 + 一张画面；
   *   · 纯文字：正文 + `images: []` + 一张画面；
   *   · 认不出：`type:'unknown'`，只给页面文字兜底。
   * 判据写进 `typeEvidence`；图文/纯文字**不抓音轨**，传了 audio 就回 `audioSkipped`。
   */
  async function watch(input, options = {}) {
    const raw = String(input ?? '').trim()
    // 短链要先跟一次 HTTP 重定向才知道是视频还是图文；其余输入纯本地解析。
    const target = await resolveDouyinTarget(raw, { fetchImpl: options.fetch })
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        说: target.说,
        ...(target.shortUrl ? { shortUrl: target.shortUrl } : {}),
        ...(target.landed ? { landedUrl: target.landed } : {}),
        ...(target.hops ? { hops: target.hops } : {}),
      }
    }
    const canonical = target.url

    const page = await browser.page()
    await goto(page, canonical)
    await page.waitForTimeout(8000)

    // 打开后确认「停在目标作品上」：作品 id 对不上就不是「没找到 /video/」，
    // 而是页面跳走了（作品被删/私密/链接失效）—— 不继续读，也不点任何按钮。
    let landed = currentPageUrl(page)
    const onTarget = () => {
      const parsed = parseDouyinTarget(landed)
      return Boolean(parsed.ok && parsed.id && parsed.id === target.id)
    }
    if (!onTarget()) {
      // 与改造前一致：短链/平台跳转有时会先落到别处（分享页、推荐流），按规范地址再打开一次；
      // 仍然不在目标作品上才拒绝 —— 绝不在别的作品页上读内容。
      await goto(page, canonical)
      await page.waitForTimeout(8000)
      landed = currentPageUrl(page)
    }
    if (!onTarget()) {
      return {
        ok: false,
        reason: 'wrong-page',
        说:
          `打开以后页面没有停在目标作品上（落在 ${landed || '空白页'}）：可能作品已删/私密/链接失效，或者页面还在跳。` +
          '没有继续读，也没有点任何按钮。',
        wantUrl: canonical,
        wantId: target.id,
        landedUrl: landed,
      }
    }

    // 类型**不看 URL**：note-detail → 图文/纯文字；能播的 <video> → 视频。
    const probeArgs = {
      noteDetail: NOTE.detail,
      player: NOTE.player,
      video: NOTE.video,
      userInfo: NOTE.userInfo,
      publishTime: NOTE.publishTime,
      userChip: LOGIN.userChip[0],
      commentItem: COMMENTS.item[0],
      maxImageCandidates: NOTE.maxImageCandidates,
    }
    let probe = await page.evaluate(probeWatchContentInPage, probeArgs).catch(() => null)
    if (!probe) {
      // 可能是页面还在挂内容：等一拍重试**一次**（不循环，不做无限等待）。
      await page.waitForTimeout(1200)
      probe = await page.evaluate(probeWatchContentInPage, probeArgs).catch(() => null)
    }
    const filtered = filterNoteImages(probe?.imageCandidates, {
      hosts: NOTE.imageHosts,
      minSide: NOTE.minImageSide,
      max: NOTE.maxImages,
    })
    const classified = classifyDouyinContent(probe, {
      fallbackKind: target.kind,
      imageCount: filtered.imageCount,
      imageScanned: filtered.imageScanned,
    })
    if (!probe && target.kind === 'note') {
      return {
        ok: false,
        reason: 'page-unreadable',
        说: `页面打开了（${landed}），但读不出内容（可能还在加载 / 被弹层挡住）。看不出这是图文还是纯文字，所以没有猜，也没有点任何按钮。`,
        url: canonical,
        noteId: target.id,
        landedUrl: landed,
      }
    }

    // S-02：先判墙。命中就返回原因，**不带 comments 字段** —— 空数组会让模型
    // 误以为「这条作品没人评论」（这就是改造前的 bug）。
    const gate = await detectGate(page, { kind: classified.type === 'video' ? 'video' : 'page' })
    const refusal = gateRefusal(gate, {
      url: canonical,
      type: classified.type,
      ...(target.kind === 'video' ? { videoId: target.id } : { noteId: target.id }),
    })
    if (refusal) {
      if (options.frames === true) {
        // S-08：被登录/验证拦住时**不能**返回任何画面 —— 给空 frames 与一句说明。
        return {
          ...refusal,
          frames: [],
          frameIds: [],
          note:
            '命中登录/验证拦截：没有抽帧（frames: []），也没有返回任何画面。' +
            (refusal.note ? ` ${refusal.note}` : ''),
        }
      }
      return refusal
    }

    // 视频页的数据提取（**保持原样**：这条路径的行为一个字段都没动）。
    const videoId = classified.type === 'video' ? target.id : ''
    const data = await page.evaluate(() => {
      const lines = (selector) =>
        (document.querySelector(selector)?.innerText || '')
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      // 作者：user-info 整段是「名字粉丝数获赞已关注」挤在一起，切掉后面的统计。
      const authorNode = document.querySelector('[data-e2e="user-info"]')
      const authorRaw = (authorNode?.innerText || '').replace(/\s+/g, '')
      const author =
        (authorRaw.match(/^(.*?)(?:粉丝|获赞|已关注|关注)/) || [null, ''])[1] || authorRaw.slice(0, 24)
      const publish = lines('[data-e2e="detail-video-publish-time"]').find((line) => line.includes('发布时间')) || ''
      // 评论节点第一行是头像占位/用户名，后面夹时间地点和点赞数；挑正文行并去掉「2月前·广东」。
      const comments = [...document.querySelectorAll('[data-e2e="comment-item"]')]
        .slice(0, 12)
        .map((el) => {
          const rows = el.innerText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
            .filter((row) => row.length >= 2 && !/^\d+(\.\d+)?万?$/.test(row) && !/^(分享|回复|展开|举报)/.test(row))
          const body = (rows.slice(1).join(' ') || rows.join(' '))
            .replace(/^\.{2,}\s*/, '')
            .replace(/\d+[月天年]前·\S+/g, '')
            .trim()
          return body
        })
        .filter(Boolean)
      // 正文优先取视频详情区：整页 innerText 开头是抖音的页脚导航（ICP 备案那一串），
      // 1200 字里能有一半是它。没有详情区才退回 body，并滤掉这几类明显无关的行。
      const detailNode = document.querySelector('[data-e2e="video-detail"], main')
      const rawText = (detailNode?.innerText || document.body.innerText || '')
        .split('\n')
        .filter(
          (line) =>
            !/京ICP|京公网安备|许可证|备案|网络文化经营|电子营业执照|违法和不良|算法推荐|信息网络传播/.test(line),
        )
        .join('\n')
        // 「推荐视频」之后是别的视频的简介，跟这一条没关系，直接截掉。
        .split(/推荐视频|下载客户端，桌面快捷访问/)[0]
      return {
        title: document.title.replace(/\s*-\s*抖音\s*$/, ''),
        author,
        publish,
        comments,
        pageText: rawText.slice(0, 1200),
        fullText: rawText.slice(0, 12000),
      }
    })

    // ── 图文 / 纯文字 / 认不出：不抓音轨，返回正文 + 图片 + 一张画面 ──────────
    if (classified.type !== 'video') {
      const noteText = String(probe?.noteText || probe?.bodyText || '')
      // pageText 沿用原来的 1200 字截断；text 给更长的一份（最多 12000，与视频的 fullText 同口径）。
      const pageText = noteText.slice(0, 1200)
      const text = noteText.slice(0, 12000)
      let images = filtered.images
      let imageErrors = []
      let imageDownloadUnavailable = false
      if (options.saveImages === true && images.length) {
        const downloaded = await downloadNoteImages(images, { fetchImpl: options.fetch, dir: shotsDir, id: target.id })
        images = downloaded.images
        imageErrors = downloaded.errors
        imageDownloadUnavailable = downloaded.unavailable === true
      }
      const saved = images.filter((row) => row.file).length

      // 截图：先截内容容器（note-detail），拿不到再截整页；字段仍叫 shot。
      mkdirSync(shotsDir, { recursive: true })
      const shotFile = join(shotsDir, `douyin-note-${target.id}-${Date.now()}.png`)
      let captured = false
      try {
        const detail = page.locator(NOTE.detail).first()
        if (await detail.count()) {
          await detail.screenshot({ path: shotFile })
          captured = true
        }
      } catch (error) {
        logger?.warn?.(`抖音图文截图失败：${error?.message ?? error}`)
      }
      if (!captured) {
        try {
          await page.screenshot({ path: shotFile })
          captured = true
        } catch {
          /* 没有截图也不影响文字部分 */
        }
      }

      const audioSkipped =
        options.audio === true
          ? classified.type === 'text'
            ? '纯文字作品没有音轨'
            : classified.type === 'image'
              ? '图文作品没有音轨'
              : '这个页面上没有音轨可抓'
          : ''
      const imageLine =
        classified.type === 'image'
          ? `读到了正文、${filtered.imageCount} 张作品图片（返回 ${images.length} 张${saved ? `，已下载 ${saved} 张到本机` : '，没下载（saveImages 默认 false）'}）`
          : `读到了正文（${noteText.length} 字）`
      const noteComments = Array.isArray(probe?.comments) ? probe.comments : []
      const framesWanted = options.frames === true
      const noteEvidence = [
        { kind: 'text', chars: noteText.length },
        { kind: 'comments', count: noteComments.length },
        { kind: 'images', count: images.length, saved },
      ]
      return {
        ok: true,
        type: classified.type,
        typeLabel: classified.typeLabel,
        typeEvidence: classified.typeEvidence,
        url: canonical,
        ...(target.kind === 'video' ? { videoId: target.id } : { noteId: target.id }),
        ...(target.shortUrl ? { shortUrl: target.shortUrl } : {}),
        ...(target.resolvedUrl && target.resolvedUrl !== canonical ? { resolvedUrl: target.resolvedUrl } : {}),
        title: String(probe?.title || ''),
        author: probe?.author ? String(probe.author) : null,
        publish: probe?.publish ? String(probe.publish) : null,
        text,
        pageText,
        textChars: noteText.length,
        ...(noteText.length > text.length ? { textTruncated: true } : {}),
        images,
        imageCount: filtered.imageCount,
        imagesTruncated: filtered.imagesTruncated,
        imageScanned: filtered.imageScanned,
        imageDropped: filtered.dropped,
        ...(imageErrors.length ? { imageErrors } : {}),
        ...(saved ? { imagesSaved: saved } : {}),
        ...(imageDownloadUnavailable ? { imageDownloadUnavailable: true } : {}),
        comments: noteComments,
        shot: captured ? shotFile : '',
        audioFile: '',
        audioSeconds: 0,
        ...(audioSkipped ? { audioSkipped } : {}),
        coverage:
          `这是${classified.typeLabel}作品：${imageLine}、最多 12 条评论文字和一张画面；` +
          `图文/纯文字没有音轨${audioSkipped ? `（${audioSkipped}）` : ''}。` +
          '这不是完整观看：没有逐张看清每张图，评论只读了首屏文字。' +
          (framesWanted ? ' 图文/纯文字没有视频帧可抽（frames: []），也没抽到任何帧。' : ''),
        frames: [],
        frameIds: [],
        evidence: noteEvidence,
        covered: {
          frames: 0,
          frameTimes: [],
          audioSeconds: 0,
          comments: noteComments.length,
          textChars: noteText.length,
          images: images.length,
          imagesSaved: saved,
        },
        partial: true,
        complete: false,
      }
    }

    mkdirSync(shotsDir, { recursive: true })
    const shot = join(shotsDir, `douyin-${videoId}-${Date.now()}.png`)
    let captured = false
    try {
      const player = page.locator('[data-e2e="player-container"]').first()
      if (await player.count()) {
        await player.screenshot({ path: shot })
        captured = true
      }
    } catch (error) {
      logger?.warn?.(`抖音截图失败：${error?.message ?? error}`)
    }
    if (!captured) {
      try {
        await page.screenshot({ path: shot })
        captured = true
      } catch {
        /* 没有截图也不影响文字部分 */
      }
    }

    // 可选：从正在播放的 <video> 抓一段音频（抖音没有公开音频接口）。
    // S-04：默认 600 秒；**提前结束**有两个条件（视频 ended / 体积超 32MB），
    // 并把**实际录到的秒数**回传（以前回报的是请求值）。
    let audioFile = ''
    let audioSeconds = 0
    let audioStopReason = ''
    let audioTruncated = false
    if (options.audio === true) {
      const seconds = Math.max(5, Math.min(600, Number(options.seconds) || 600))
      try {
        const recorded = await page.evaluate(async (duration) => {
          const video = document.querySelector('video')
          if (!video || typeof video.captureStream !== 'function') return { data: '', recorded: 0, stopReason: 'no-video' }
          try {
            video.muted = false
            await video.play()
          } catch {
            /* 自动播放被拦时，仍尝试用已加载的流 */
          }
          const stream = video.captureStream()
          const tracks = stream.getAudioTracks()
          if (!tracks.length) return { data: '', recorded: 0, stopReason: 'no-audio-track' }
          const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: 'audio/webm' })
          const chunks = []
          recorder.ondataavailable = (event) => {
            if (event.data && event.data.size) chunks.push(event.data)
          }
          const stopped = new Promise((resolve) => {
            recorder.onstop = resolve
          })
          const startAt = Number(video.currentTime) || 0
          let stopReason = 'duration'
          recorder.start()
          await new Promise((resolve) => {
            let done = false
            const finish = (reason) => {
              if (done) return
              done = true
              stopReason = reason
              cleanup()
              resolve()
            }
            const timer = setTimeout(() => finish('duration'), duration * 1000)
            const sizeTimer = setInterval(() => {
              const size = chunks.reduce((sum, chunk) => sum + chunk.size, 0)
              // 600 秒 webm 约 19MB；base64 后还要膨胀，所以 32MB 就停。
              if (size > 32 * 1024 * 1024) finish('size')
            }, 1000)
            const onEnded = () => finish('ended')
            const cleanup = () => {
              clearTimeout(timer)
              clearInterval(sizeTimer)
              video.removeEventListener('ended', onEnded)
            }
            video.addEventListener('ended', onEnded, { once: true })
          })
          recorder.stop()
          await stopped
          const played = Math.max(0, (Number(video.currentTime) || 0) - startAt)
          const blob = new Blob(chunks, { type: 'audio/webm' })
          if (!blob.size) return { data: '', recorded: Math.round(played), stopReason: 'empty' }
          const bytes = new Uint8Array(await blob.arrayBuffer())
          let binary = ''
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
          }
          return { data: btoa(binary), recorded: Math.round(played), stopReason }
        }, seconds)
        audioStopReason = String(recorded?.stopReason || '')
        if (recorded?.data) {
          mkdirSync(shotsDir, { recursive: true })
          audioFile = join(shotsDir, `douyin-${videoId}-${Date.now()}.webm`)
          writeFileSync(audioFile, Buffer.from(recorded.data, 'base64'))
          // F6：**实际**录到多少秒就报多少（0 就是 0），绝不回落到请求值。
          audioSeconds = Math.max(0, Math.round(Number(recorded.recorded) || 0))
          // 被时长/体积截断 = 后面还有内容没录到（录到 0 秒不算「截断」）。
          audioTruncated = audioSeconds > 0 && (audioStopReason === 'duration' || audioStopReason === 'size')
        }
      } catch (error) {
        logger?.warn?.(`抖音音频抓取失败：${error?.message ?? error}`)
        audioStopReason = 'error'
      }
    }

    // 平台自己给部分视频生成的「章节要点」：文字比 whisper 听写稳，但它是
    // 抖音的 AI 摘要（不是作者原话、也不是字幕），用的时候要当成二手转述。
    const chapterMatch = String(data.fullText || '').match(/章节要点\s*([\s\S]*?)\s*内容由AI生成/)
    const chapters = chapterMatch ? chapterMatch[1].trim().slice(0, 3000) : ''

    const audioLine = audioFile
      ? audioSeconds > 0
        ? `抓了一段音轨，实际录到 ${audioSeconds} 秒${audioTruncated ? '（到上限就停了，后面没录）' : ''}`
        : `抓了一段音轨，但实际只录到 0 秒（停止原因：${audioStopReason || '未知'}），等于没录到声音`
      : options.audio === true
        ? `这次没抓到音轨（${audioStopReason || '未知原因'}）`
        : '没有抓音轨'

    // S-08：可选抽 3 帧（同一个 page，open 之后已经看过这一页）。失败只降级说明，
    // 不影响文案/评论/旧 shot；帧号直接用文件名（`<prefix>-<stamp>-<at>s.png`）。
    const framesWanted = options.frames === true
    let frames = []
    let frameIds = []
    let frameNote = ''
    if (framesWanted) {
      const capture = options.frameCapture
      if (!capture || typeof capture.capture !== 'function') {
        frameNote = '抽帧运行时不可用（frameCapture 没注入）'
      } else {
        try {
          const shotFrames = await capture.capture(canonical, {
            times: [0.15, 0.5, 0.85],
            prefix: `douyin-${videoId}`,
            verifySeek: true,
          })
          const list = Array.isArray(shotFrames?.frames) ? shotFrames.frames : []
          frames = list
            .filter((frame) => frame && frame.file)
            .map((frame) => ({ at: Number(frame.at), file: String(frame.file), id: basename(String(frame.file)) }))
          frameIds = frames.map((frame) => frame.id)
          if (!frames.length) frameNote = '抽帧没有拿到任何帧'
        } catch (error) {
          frameNote = `抽帧失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`
          logger?.warn?.(`抖音 watch 抽帧失败：${error?.message ?? error}`)
        }
      }
    }
    const videoComments = Array.isArray(data.comments) ? data.comments : []
    const evidence = [
      { kind: 'text', chars: String(data.pageText || '').length },
      { kind: 'comments', count: videoComments.length, via: 'dom' },
    ]
    if (audioFile) evidence.push({ kind: 'audio', id: basename(audioFile), file: audioFile, seconds: audioSeconds })
    if (captured) evidence.push({ kind: 'shot', file: shot })
    for (const frame of frames) evidence.push({ kind: 'frame', id: frame.id, at: frame.at, file: frame.file })
    let coverage = `读取了当前视频页的文案、评论（最多 12 条文字）和一张画面；${audioLine}。这不是完整观看，没截到的画面和没听的段落看不见。`
    if (framesWanted) {
      if (frames.length) {
        coverage += ` 抽到 ${frames.length} 帧（第 ${frames.map((frame) => frame.at).join('、')} 秒），帧号 ${frameIds.join('、')}；没抽到的秒数看不见，结论请引用帧号。`
      } else {
        coverage += ` 这次没抽到帧（frames=[]；${frameNote || '原因未知'}）：只有旧的 shot 画面，没抽到的秒数看不见。`
      }
    }

    return {
      ok: true,
      type: classified.type,
      typeLabel: classified.typeLabel,
      typeEvidence: classified.typeEvidence,
      url: canonical,
      videoId,
      title: data.title,
      author: data.author,
      publish: data.publish,
      comments: data.comments,
      shot: captured ? shot : '',
      audioFile,
      audioSeconds,
      ...(audioStopReason ? { audioStopReason } : {}),
      ...(audioTruncated ? { audioTruncated: true } : {}),
      ...(chapters ? { chapters, chaptersFrom: '抖音页面的「章节要点」，平台 AI 生成，不是原话' } : {}),
      pageText: String(data.pageText || '').replace(/章节要点[\s\S]*?内容由AI生成/, '［章节要点已单独放 chapters］'),
      coverage,
      frames,
      frameIds,
      evidence,
      covered: {
        frames: frames.length,
        frameTimes: frames.map((frame) => frame.at),
        audioSeconds,
        comments: videoComments.length,
        textChars: String(data.pageText || '').length,
      },
      partial: true,
      complete: false,
    }
  }

  // ── S-06 单条作品的结构化详情（接口优先、DOM 兜底）─────────────────────────
  /**
   * 拦 `/aweme/detail/` 的 JSON 响应（监听必须在 goto **之前**挂上），
   * 投影互动数 / 时长 / 播放直链 / authorSecUid。8 秒没等到就退 DOM；再读不到
   * 返回 `{ok:false, reason:'no-aweme-json'}`。监听在 finally 里**一定** off。
   */
  async function detail(input, options = {}) {
    const target = await resolveDouyinTarget(String(input ?? '').trim(), { fetchImpl: options.fetch })
    if (!target.ok) return target
    const canonical = target.url
    const videoId = target.id || videoIdFromUrl(canonical) || noteIdFromUrl(canonical)
    const rawTimeout = numberOrNull(options.responseTimeoutMs)
    const timeoutMs = rawTimeout === null ? 8000 : Math.max(0, Math.min(60000, rawTimeout))
    const page = await browser.page()
    let apiDetail = null
    let resolveHit = null
    let timeoutTimer = null
    const hit = new Promise((resolve) => {
      resolveHit = resolve
    })
    const onResponse = (response) => {
      let rawUrl = ''
      try {
        rawUrl = String(response?.url?.() ?? response?.url ?? '')
      } catch {
        return
      }
      if (!/\/aweme\/detail\/|\/aweme\/v1\/web\/aweme\/detail\//.test(rawUrl)) return
      Promise.resolve()
        .then(() => response.json())
        .then((json) => {
          if (!json || apiDetail) return
          const aweme = json.aweme_detail || (Array.isArray(json.aweme_details) ? json.aweme_details[0] : null)
          if (!aweme) return
          apiDetail = aweme
          resolveHit?.(aweme)
        })
        .catch(() => {})
    }
    page.on('response', onResponse)
    try {
      await goto(page, canonical)
      if (!apiDetail) {
        await Promise.race([
          hit,
          new Promise((resolve) => {
            timeoutTimer = setTimeout(resolve, timeoutMs)
          }),
        ])
      }
      const gate = await detectGate(page, { kind: 'video', waitPlayableMs: 0 })
      const refusal = gateRefusal(gate, { videoId })
      if (refusal) return { ...refusal, videoId }
      if (apiDetail) {
        const projected = projectAwemeDetail(apiDetail)
        return {
          ok: true,
          via: 'api',
          videoId,
          url: canonical,
          ...projected,
          awemeId: projected.awemeId || videoId,
          coverage:
            '来自详情接口 aweme_detail 的结构化字段：统计数 / 时长 / 直链是接口原值；' +
            '接口没给的字段是 null（不编 0）。',
        }
      }
      const dom = await page
        .evaluate(readDetailDomInPage, {
          digg: DETAIL.digg,
          comment: DETAIL.comment,
          share: DETAIL.share,
          collect: DETAIL.collect,
          statsRoot: DETAIL.statsRoot,
          desc: DETAIL.desc,
          author: DETAIL.author,
        })
        .catch(() => null)
      if (dom && typeof dom === 'object') {
        const hasAny = ['diggCount', 'commentCount', 'shareCount', 'collectCount', 'duration', 'playUrl', 'desc', 'author'].some(
          (key) => dom[key] !== null && dom[key] !== undefined && dom[key] !== '',
        )
        if (hasAny) {
          return {
            ok: true,
            via: 'dom',
            videoId,
            url: canonical,
            awemeId: videoId,
            desc: dom.desc || null,
            author: dom.author || null,
            authorSecUid: null,
            diggCount: dom.diggCount ?? null,
            commentCount: dom.commentCount ?? null,
            shareCount: dom.shareCount ?? null,
            collectCount: dom.collectCount ?? null,
            duration: dom.duration ?? null,
            durationMs: dom.durationMs ?? null,
            playUrl: dom.playUrl ?? null,
            note:
              `详情接口 ${timeoutMs} 毫秒内没响应；这些字段来自页面 DOM（via:dom），` +
              '取不到的是 null，可能不全。',
          }
        }
      }
      return {
        ok: false,
        reason: 'no-aweme-json',
        videoId,
        url: canonical,
        说:
          `等了 ${timeoutMs} 毫秒没拦到 /aweme/detail/ 的 JSON，页面上也没读到可确认的互动数/时长；` +
          '没有数据就不编。',
      }
    } finally {
      // 同一个 page 是长期复用的：监听器必须摘掉，否则每次 detail 都会多一个（S-06 验收）。
      if (timeoutTimer) clearTimeout(timeoutTimer)
      page.off('response', onResponse)
    }
  }

  // ── S-03 站内搜索 ─────────────────────────────────────────────────────────
  /** 把 S-11 的 browser.read 观察结果投影成与搜索接口/DOM 兜底相同的 item 形状。 */
  function searchItemsFromRead(observation, count) {
    const links = Array.isArray(observation?.links) ? observation.links : []
    const items = []
    const seen = new Set()
    for (const link of links) {
      const href = String(link?.url ?? link?.href ?? '')
      const match = href.match(/\/video\/(\d{6,})/)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      items.push({
        awemeId: match[1],
        desc: String(link?.title ?? '').slice(0, 160),
        author: '',
        diggCount: null,
        commentCount: null,
        durationSec: null,
        shareUrl: `https://www.douyin.com/video/${match[1]}`,
        cidConfidence: 'none',
      })
      if (items.length >= count) break
    }
    return items
  }

  async function search(keyword, options = {}) {
    const kw = String(keyword ?? '').trim()
    if (!kw) throw Error('搜索需要关键词')
    const count = clamp(options.count ?? 10, 1, 30)
    // TODO(S-03)：`order` 的 type / sort_type 参数名还没在真机上核实（规格书标 [待验证]），
    // 所以先只实现「综合」；传别的值不报错，但会如实说明按综合返回。
    const order = ['综合', '最多点赞', '最新'].includes(String(options.order ?? '综合'))
      ? String(options.order ?? '综合')
      : '综合'
    const page = await browser.page()
    await goto(page, `https://www.douyin.com/search/${encodeURIComponent(kw)}`)
    await page.waitForTimeout(2500)

    const gate = await detectGate(page, { kind: 'page' })
    const refusal = gateRefusal(gate, { keyword: kw })
    if (refusal) return refusal

    await page
      .waitForSelector('[data-e2e="search-result-card"], [id^="waterfall_item_"]', { timeout: 8000 })
      .catch(() => {})

    let items = []
    let via = ''
    let head = ''
    let spaRead = false
    let finalUrl = ''
    const api = await page
      .evaluate(searchInPage, { common: API_COMMON, keyword: kw, count })
      .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
    if (api?.ok && Array.isArray(api.items) && api.items.length) {
      items = api.items
      via = 'api'
      searchDomFailStreak = 0
    } else {
      head = String(api?.error ?? '接口没返回结果')
      if (api?.status_msg) head = `${head}：${api.status_msg}`
      // 连续 2 次 DOM 也没结果就不再试 DOM，避免一刷再刷撞验证码。
      if (searchDomFailStreak < 2) {
        // S-11：抖音搜索是 SPA —— 先用 browser.read 的 waitFor + 专用 extractor，
        // 只在 lib/douyin 内部换读法，**不改**通用 bridge-web-read。
        if (typeof browser.read === 'function') {
          try {
            const observed = await browser.read(`https://www.douyin.com/search/${encodeURIComponent(kw)}`, {
              waitFor: '[data-e2e="search-result-card"]',
              extract: douyinSearchExtractInPage,
              minText: 100,
              includeLinks: true,
            })
            const fromRead = searchItemsFromRead(observed, count)
            if (fromRead.length) {
              items = fromRead
              via = 'dom'
              spaRead = true
              finalUrl = String(observed?.finalUrl ?? '')
              searchDomFailStreak = 0
            }
          } catch (error) {
            logger?.warn?.(`抖音搜索 SPA 读取没走通：${error?.message ?? error}`)
          }
        }
        if (!items.length) {
          const dom = await page.evaluate(searchCardsInPage, { count }).catch(() => [])
          if (Array.isArray(dom) && dom.length) {
            items = dom
            via = 'dom'
            spaRead = false
            searchDomFailStreak = 0
          } else {
            searchDomFailStreak += 1
          }
        }
      }
    }

    if (!items.length) {
      return {
        ok: false,
        reason: 'no-result',
        keyword: kw,
        via: via || 'none',
        note: '没搜到结果：可能被验证码拦住，也可能这个关键词确实搜不到；连续失败两次后我会暂时不再试页面兜底。',
        ...(head ? { head } : {}),
      }
    }
    return {
      ok: true,
      keyword: kw,
      via,
      order,
      count: items.length,
      items,
      ...(order !== '综合'
        ? { orderNote: '排序参数（type / sort_type）还没在真机上核实，这次按「综合」返回。' }
        : {}),
      ...(Number.isFinite(api?.hasMore) || api?.hasMore ? { hasMore: Boolean(api.hasMore) } : {}),
      ...(via === 'dom' ? { note: '这些是页面卡片上读到的（接口没走通），可能不全，diggCount 可能为空。' } : {}),
      ...(spaRead ? { spaRead: true } : {}),
      ...(finalUrl ? { finalUrl } : {}),
    }
  }

  // ── S-07 评论按需扩展 ─────────────────────────────────────────────────────
  /**
   * 把接口返回的评论行投影成统一形状（cid 是硬证据，所以 cidConfidence 给 high）。
   * `depth` 显式传：楼中楼即使没拿到父 cid，也仍然是 depth:1（parentCid 留空并 note）。
   */
  function projectApiComment(row, parentCid = '', depth = parentCid ? 1 : 0) {
    const user = row.user || {}
    const text = String(row.text ?? '').trim()
    return {
      cid: String(row.cid ?? ''),
      ...(parentCid ? { parentCid } : {}),
      depth,
      text: text.slice(0, 300),
      user: String(user.nickname ?? ''),
      uid: String(user.uid ?? ''),
      diggCount: Number(row.digg_count ?? 0),
      replyCount: Number(row.reply_comment_total ?? row.sub_comment_count ?? row.reply_count ?? 0),
      createTime: Number(row.create_time ?? 0),
      cidConfidence: 'high',
      ...(text ? {} : { note: '这条没有文字（可能是图片/表情评论）' }),
    }
  }

  function dedupeComments(rows) {
    const seen = new Set()
    const out = []
    for (const row of rows) {
      const key = row.cid ? `cid:${row.cid}` : `text:${row.user || ''}|${row.text || ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(row)
    }
    return out
  }

  /**
   * 点评论图标把评论区打开（桌面版视频页通常本来就展开着）。
   *
   * 真机修正：**已经有评论项时不要再点图标** —— 这个图标是开关，点一下会把已经打开的
   * 评论区收起来，后面的 DOM / 滚动读数全落空。
   */
  async function openCommentPanel(page) {
    let existing = 0
    try {
      existing = await page.locator(COMMENTS.item[0]).count()
    } catch {
      existing = 0
    }
    if (!existing) {
      const icon = await firstVisible(page, COMMENTS.icon)
      if (icon) {
        try {
          await icon.click({ timeout: 5000 })
        } catch (error) {
          logger?.warn?.(`点评论图标失败：${error?.message ?? error}`)
        }
      }
    }
    try {
      if (await page.locator(COMMENTS.item[0]).count()) return true
    } catch {
      /* 忽略 */
    }
    await page.waitForSelector(COMMENTS.item[0], { timeout: 6000 }).catch(() => {})
    try {
      return (await page.locator(COMMENTS.item[0]).count()) > 0
    } catch {
      return false
    }
  }

  /**
   * 读评论。mode：'off'（完全不开评论区）/ 'page'（只读首屏）/ 'all'（滚动加载到目标或预算耗尽）。
   *
   * 真机修正（2026-12-14 第 2 轮）：
   *   ① 响应监听**在 goto 之前**挂上 —— 桌面版视频页默认展开评论区，首个
   *      `/aweme/v1/web/comment/list/` 请求在 goto 后几秒内就发完，事后注册只能捡到
   *      DOM 里的 5 条（cid 全空）；
   *   ② 滚动目标改成「包含 comment-item 的最近可滚祖先」，不是 window；
   *   ③ 楼中楼不再自己拼签名 fetch（`a_bogus` 由页面生成，我们算不了），改成点页面上的
   *      「展开」并读页面自己发出的 `/comment/list/reply/` 响应。
   * 接口路命中时 cidConfidence:'high'；只有 DOM 时 'none'。
   */
  async function comments(input, options = {}) {
    const target = canonicalVideoUrl(input)
    if (!target) throw Error('请提供抖音视频链接（或作品 id）')
    const mode = options.mode === 'off' ? 'off' : options.mode === 'all' ? 'all' : 'page'
    const want = clamp(options.limit ?? 20, 1, 100)
    const expandReplies = options.expandReplies === true
    const replyLimit = clamp(options.replyLimit ?? 5, 1, 20)
    const budgetMs = clamp(options.budgetMs ?? 45000, 5000, 90000)
    // TODO(S-07)：sortBy 的平台参数名 [待验证]，先只实现 hot；new 不报错，返回时说明。
    const sortBy = String(options.sortBy ?? 'hot') === 'new' ? 'new' : 'hot'
    const deadline = Date.now() + budgetMs
    const videoId = videoIdFromUrl(target)

    if (mode === 'off') {
      return {
        ok: true,
        videoId,
        mode,
        commentsOmitted: true,
        got: 0,
        note: 'comments=off：这次完全没有打开评论区，也没有读任何评论。',
      }
    }

    const page = await browser.page()

    // ── 接口路：监听必须**在 goto 之前**挂上（桌面版视频页默认展开评论区，首个请求
    //    在 goto 后几秒内就发完了）。列表与楼中楼共用这一个监听，结束时在 finally 摘掉。
    const listPages = []
    const replyPages = []
    const pending = new Set()
    let listHits = 0
    let replyHits = 0
    let emptyListEvidence = null
    let domEmptyEvidence = null
    const onResponse = (response) => {
      const task = (async () => {
        const rawUrl = String(response?.url?.() ?? response?.url ?? '')
        if (!isDouyinCommentUrl(rawUrl)) return
        const isReply = COMMENT_REPLY_RE.test(rawUrl)
        const isList = !isReply && COMMENT_LIST_RE.test(rawUrl)
        if (!isList && !isReply) return
        let json = null
        try {
          json = await response.json()
        } catch {
          return // 非 JSON / 被取消的响应，跳过
        }
        if (!json) return
        if (isList) {
          const rows = Array.isArray(json.comments) ? json.comments : []
          if (rows.length) {
            listPages.push(rows)
            listHits += 1
            return
          }
          // S4 路径1（DIAG-comments 2026-12-16）：0 评论视频的接口是成功空
          // （status_code:0, comments:null, total:0, has_more:0），旧代码直接 return
          // 丢掉了证据，最后误报 no-comments。条件全满足才记为 api-empty。
          const statusOk = json.status_code === undefined || json.status_code === 0
          const emptyComments =
            json.comments === undefined ||
            json.comments === null ||
            (Array.isArray(json.comments) && json.comments.length === 0)
          const totalZero = json.total === 0 || json.total === '0'
          const noMore =
            json.has_more === undefined ||
            json.has_more === null ||
            json.has_more === false ||
            json.has_more === 0 ||
            json.has_more === '0'
          let awemeId = ''
          try {
            awemeId = String(new URL(rawUrl).searchParams.get('aweme_id') ?? '')
          } catch {
            awemeId = ''
          }
          if (statusOk && emptyComments && totalZero && noMore && awemeId && awemeId === videoId) {
            if (!emptyListEvidence) {
              emptyListEvidence = {
                source: 'api-empty',
                awemeId,
                status_code: json.status_code ?? null,
                total: json.total,
                has_more: json.has_more ?? null,
              }
            }
          }
          return
        }
        const rows = Array.isArray(json.comments)
          ? json.comments
          : Array.isArray(json.replies)
            ? json.replies
            : []
        if (!rows.length) return
        replyPages.push({ parentCid: commentParentCidFromUrl(rawUrl), rows })
        replyHits += 1
      })().catch(() => {})
      pending.add(task)
      task.finally(() => pending.delete(task))
    }
    const settle = async () => {
      if (pending.size) await Promise.allSettled([...pending])
    }
    page.on('response', onResponse)

    let rows = []
    let via = ''
    let apiCount = 0
    let domCount = 0
    let stopReason = 'reached'
  let replyNote = ''
  let replyExpanded = false
  let expandClicks = 0
  let expandAttempts = 0
  let replyTotal = 0

    try {
      await goto(page, target)
      await page.waitForTimeout(5000)

      const gate = await detectGate(page)
      const refusal = gateRefusal(gate, { videoId })
      if (refusal) return refusal

      const panelOpen = await openCommentPanel(page)

      // 等接口或 DOM 出现内容（最多 8 秒，受总预算约束）
      const waitDeadline = Math.min(deadline, Date.now() + 8000)
      while (Date.now() < waitDeadline) {
        await settle()
        if (listHits || replyHits || emptyListEvidence) break
        let domItems = 0
        try {
          domItems = await page.locator(COMMENTS.item[0]).count()
        } catch {
          domItems = 0
        }
        if (domItems) break
        // S4 路径2（DIAG-comments）：轮询 DOM 空状态（只认可见 comment-list 的「暂无评论」）。
        const emptyProbe = await page
          .evaluate(probeCommentEmptyInPage, {
            listSelector: COMMENTS.list[0],
            itemSelector: COMMENTS.item[0],
            emptyWords: COMMENTS.emptyWords,
          })
          .catch(() => null)
        if (emptyProbe?.empty) {
          domEmptyEvidence = { source: 'dom-empty', text: String(emptyProbe.text || '暂无评论') }
          break
        }
        await page.waitForTimeout(400)
      }
      await settle()
      // 循环后再兜一次 DOM 空状态（可能刚好在最后一轮等待后出现）。
      if (!emptyListEvidence && !domEmptyEvidence && !listHits && !replyHits) {
        const emptyProbe = await page
          .evaluate(probeCommentEmptyInPage, {
            listSelector: COMMENTS.list[0],
            itemSelector: COMMENTS.item[0],
            emptyWords: COMMENTS.emptyWords,
          })
          .catch(() => null)
        if (emptyProbe?.empty) {
          domEmptyEvidence = { source: 'dom-empty', text: String(emptyProbe.text || '暂无评论') }
        }
      }

      /** 把当前的接口响应与页面 DOM 合起来（接口优先，DOM 只补缺）。 */
      const collect = async () => {
        await settle()
        const apiRows = dedupeComments(listPages.flat().map((row) => projectApiComment(row)))
        let domRows = []
        try {
          domRows = await page.evaluate(readCommentsInPage, {
            itemSelector: COMMENTS.item[0],
            userSelectors: COMMENTS.user,
            textSelectors: COMMENTS.text,
            diggSelectors: COMMENTS.digg,
            cidAnchorSelector: COMMENTS.cidAnchorSelector,
            cidAnchorPrefix: COMMENTS.cidAnchorPrefix,
          })
        } catch {
          domRows = []
        }
        domRows = Array.isArray(domRows) ? domRows : []
        const merged = mergeCommentRows(apiRows, domRows)
        apiCount = apiRows.length
        domCount = domRows.length
        rows = merged.rows
        via = apiCount ? (merged.added ? 'api+dom' : 'api') : domCount ? 'dom' : ''
      }

      await collect()

      if (!via && (emptyListEvidence || domEmptyEvidence)) {
        const emptyEvidence = emptyListEvidence || domEmptyEvidence
        return {
          ok: true,
          videoId,
          mode,
          via: 'none',
          cidConfidence: 'none',
          got: 0,
          want,
          partial: false,
          stopReason: 'empty',
          items: [],
          empty: true,
          emptyEvidence,
          coverage: '接口拿到 0 条 / 页面读到 0 条；平台/页面明确「暂无评论」（0 条）。',
          note: '这条作品确实没有评论（成功的空，不是加载失败/被拦截）。',
        }
      }

      if (!via) {
        const emptyCoverage = '接口拿到 0 条 / 页面读到 0 条；没有展开楼中楼。'
        if (panelOpen) {
          return {
            ok: true,
            videoId,
            mode,
            via: 'none',
            cidConfidence: 'none',
            got: 0,
            want,
            partial: true,
            stopReason: 'limit',
            items: [],
            coverage: emptyCoverage,
            note: '页面上没有读到评论，可能是这条真的没评论，也可能是没加载出来（评论区打开了，但一条都没读到）。',
          }
        }
        return {
          ok: false,
          reason: 'no-comments',
          videoId,
          note: '评论区打不开，也没拦到评论接口：可能被平台拦住，或者页面结构变了。',
        }
      }

      // mode=all：滚「包含评论项的最近可滚祖先」，每次等 1.4 秒；连续两次不增长 / 到目标 /
      // 预算耗尽即停。每轮都把新到达的接口响应并进结果。
      if (mode === 'all') {
        let rounds = 0
        let noGrowth = 0
        while (rows.length < want && Date.now() < deadline && rounds < COMMENT_MAX_SCROLL_ROUNDS) {
          rounds += 1
          const before = rows.length
          await page
            .evaluate(scrollCommentsInPage, { listSelector: COMMENTS.list[0], itemSelector: COMMENTS.item[0] })
            .catch(() => null)
          await page.waitForTimeout(COMMENT_SCROLL_WAIT_MS)
          await collect()
          if (rows.length > before) {
            noGrowth = 0
          } else {
            noGrowth += 1
            if (noGrowth >= 2) {
              stopReason = 'no-growth'
              break
            }
          }
        }
        if (rows.length >= want) stopReason = 'reached'
        else if (Date.now() >= deadline) stopReason = 'budget'
        else if (rounds >= COMMENT_MAX_SCROLL_ROUNDS) stopReason = 'limit'
      } else {
        stopReason = rows.length >= want ? 'reached' : 'limit'
      }

      // 楼中楼：点页面上的「展开」，读平台自己发的回复响应。不点赞、不发评论。
      if (expandReplies && rows.length) {
        const byCid = new Map(rows.filter((row) => row.cid).map((row) => [row.cid, row]))
        const attach = (parent, row) => {
          if (!parent) return false
          parent.replies = Array.isArray(parent.replies) ? parent.replies : []
          if (row.cid && parent.replies.some((item) => item.cid && item.cid === row.cid)) return false
          parent.replies.push(row)
          replyTotal += 1
          return true
        }
        // §4.5（2026-12-15）：/comment/list/ 的顶层行里常内嵌 reply_comment[]（有时
        // 楼中楼默认就显示、根本没有「展开」按钮）。以前只读 listPages 的顶层行，
        // projectApiComment 把 reply_comment 丢了 → 楼中楼 cid 永远空、删评论拿不到 cid。
        // 这里只在 expandReplies:true 时把内嵌子回复也投影出来（depth:1、parentCid=父 cid），
        // 按 cid 去重后挂到对应父评论；不造顶层、不改 expandReplies:false 的返回形状。
        for (const pageRows of listPages) {
          for (const rawParent of pageRows) {
            if (replyTotal >= replyLimit) break
            const parentCid = String(rawParent?.cid ?? '')
            if (!parentCid) continue
            const kids = Array.isArray(rawParent?.reply_comment) ? rawParent.reply_comment : []
            if (!kids.length) continue
            const parent = byCid.get(parentCid) || null
            if (!parent) continue
            for (const rawChild of kids) {
              if (replyTotal >= replyLimit) break
              if (!rawChild || typeof rawChild !== 'object') continue
              if (!String(rawChild.cid ?? '')) continue
              attach(parent, projectApiComment(rawChild, parentCid, 1))
            }
          }
        }
        let replyCursor = 0
        let unknownParent = false
        const itemLocator = page.locator(COMMENTS.item[0])
        let itemCount = 0
        try {
          itemCount = await itemLocator.count()
        } catch {
          itemCount = 0
        }
        for (let index = 0; index < itemCount; index++) {
          if (replyTotal >= replyLimit || expandClicks >= COMMENT_MAX_EXPAND_CLICKS) break
          if (Date.now() >= deadline) {
            if (rows.length < want) stopReason = 'budget'
            break
          }
          const item = itemLocator.nth(index)
          let button = null
          for (const selector of COMMENTS.expand) {
            const candidate = item.locator(selector).first()
            try {
              if ((await candidate.count()) > 0 && (await candidate.isVisible())) {
                button = candidate
                break
              }
            } catch {
              /* 试下一个候选 */
            }
          }
          if (!button) continue
          expandAttempts += 1
          try {
            await button.click({ timeout: 3000 })
          } catch (error) {
            // Playwright 的点击超时 message 有几十行，返回体里只留第一行。
            replyNote = `点「展开」失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`
            continue
          }
          expandClicks += 1
          replyExpanded = true
          await page.waitForTimeout(800)
          await settle()
          const fresh = replyPages.slice(replyCursor)
          replyCursor = replyPages.length
          for (const pageHit of fresh) {
            for (const raw of pageHit.rows) {
              if (replyTotal >= replyLimit) break
              const row = projectApiComment(raw, '', 1)
              const parentCid =
                pageHit.parentCid || String(raw?.reply_id ?? '') || String(raw?.reply_comment?.cid ?? '')
              const parent = (parentCid && byCid.get(parentCid)) || rows[index] || null
              if (!parent) continue
              if (parentCid) {
                row.parentCid = parentCid
              } else {
                // 拿不到父 cid 就如实留空，并说明这条挂在哪（不猜 cid）。
                unknownParent = true
                row.note = '楼中楼的父评论 cid 没拿到（响应里没有 comment_id / reply_id），parentCid 留空'
              }
              attach(parent, row)
            }
          }
        }
        if (unknownParent && !replyNote) {
          replyNote = '有些楼中楼没拿到父评论 cid：parentCid 留空，见对应条目的 note。'
        }
      }
    } finally {
      // 长期复用的同一个 page：监听器必须摘掉，否则会累积（S-06 同款纪律）。
      page.off('response', onResponse)
    }

    const got = rows.length
    const partial = got < want
    const replyLine = replyExpanded
      ? `点开 ${expandClicks} 个「展开」，读到 ${replyTotal} 条楼中楼`
      : expandAttempts
        ? `尝试点开 ${expandAttempts} 个「展开」但都没成功（楼中楼没读到，见 replyNote）`
        : '没有展开楼中楼'
    const scrollLine =
      mode === 'all'
        ? `滚动加载：${
            stopReason === 'budget'
              ? '预算用完'
              : stopReason === 'no-growth'
                ? '连续两次不再增长'
                : stopReason === 'limit'
                  ? '到单次读取上限'
                  : '读到目标'
          }`
        : '只读首屏'
    const anyCid = rows.some((row) => Boolean(row?.cid))
    const missingCidCount = rows.filter((row) => !row?.cid).length
    return {
      ok: true,
      videoId,
      mode,
      via,
      cidConfidence: apiCount ? 'high' : anyCid ? 'dom-anchor' : 'none',
      sortBy,
      ...(sortBy === 'new' ? { sortNote: '排序参数还没在真机上核实，这次按平台默认（热门）返回。' } : {}),
      got,
      want,
      partial,
      stopReason,
      ...(replyNote ? { replyNote } : {}),
      items: rows,
      coverage:
        `接口拿到 ${apiCount} 条 / 页面读到 ${domCount} 条；${replyLine}；${scrollLine}。` +
        `目标 ${want} 条，实际 ${got} 条；没读到的不代表不存在，没点开的楼中楼也看不见。` +
        (via === 'dom'
          ? anyCid
            ? `这次是页面上读的（接口没走通）；cid 来自评论自己的 #tooltip_<cid> DOM 锚点（cidConfidence:dom-anchor）。` +
              (missingCidCount ? `其中 ${missingCidCount} 条没有 cid。` : '')
            : '这次是页面上读的（接口没走通），没有 cid，回复评论要靠接口路。'
          : ''),
    }
  }

  // ── S-18 互动消息 ─────────────────────────────────────────────────────────
  async function notices(page, options = {}) {
    return readNotices(page, options, {
      logger,
      guard: () => guard(page, { kind: 'page' }),
    })
  }

  // ── S-13 私信（只读）──────────────────────────────────────────────────────
  /**
   * 读抖音私信：`mode:'list' | 'read' | 'all'`。
   * 只读 —— 不发消息、不标已读、不落盘、不转发；打开会话会由平台清掉未读，
   * 这一点在返回体的 note 里如实写着（见 lib/douyin/im.js 的文件头）。
   */
  async function dm(page, options = {}) {
    return readDm(page, options, {
      logger,
      guard: () => guard(page, { kind: 'page' }),
    })
  }

  return { watch, detail, status: loginState, login: loginQr, logout, search, comments, notices, dm, detectGate, guard, gateRefusal }
}
