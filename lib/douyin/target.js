// 抖音目标解析纯函数：从 lib/douyin/index.js 搬出（纯搬运，行为不变）。
// 分享文案取链 / 作品地址规范化 / 短链跟一次重定向 / 图文图片筛选 / 内容类型判定。
// 依赖 ./selectors.js 的 NOTE；不 import index.js（避免环）。BROWSER_UA / timeoutSignal
// 还留在 index.js 的详情图片下载里用，所以由本文件导出、index.js 私下 import。
import { NOTE } from './selectors.js'

const URL_RE = /https?:\/\/[^\s<>"'）】]+/i
const VIDEO_RE = /\/video\/(\d{6,})/
const MODAL_RE = /[?&]modal_id=(\d{6,})/
const NOTE_RE = /\/note\/(\d{6,})/
/** 抖音分享短链（真机：分享文案里就是 `https://v.douyin.com/xxxx/`，302 到作品页）。 */
const SHORT_LINK_RE = /^https?:\/\/v\.douyin\.com\//i

/** 浏览器 UA：短链服务与图片 CDN 都按真机浏览器那一套去要（空 UA 容易被 403）。 */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

/** 拿一个超时用的 AbortSignal；运行时没有这个 API 就返回 undefined（不因此拒绝执行）。 */
export function timeoutSignal(ms) {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(ms)
    }
  } catch {
    /* 某些运行时不支持，忽略 */
  }
  return undefined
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
