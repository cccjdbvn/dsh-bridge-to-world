// weather · Edge 浏览器实时定位（Bing 搜「天气」结果页）。
//
// 分层：
//   - 纯解析：decodeBingLoc / parseBingLocLinks / parseBingText / parseBingObservation
//     （只吃页面文本与链接，不碰网络/浏览器，便于离线红→绿测试）；
//   - IO：detectBingLocation（复用 lib/browser 的 createBrowserController；独立
//     profile、屏幕外/最小化窗口、有整体超时、读完必定 close）。
//
// 不登录、不点「允许位置访问」、不改系统定位设置；只读 GET 页面。
// 不硬编码任何地区：地区完全来自页面文本与 MSN 链接的 loc 参数。

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeCountryName } from './geocode.js'

export const BING_WEATHER_URL =
  'https://cn.bing.com/search?q=%E5%A4%A9%E6%B0%94&setlang=zh-CN&cc=CN'
export const BING_WEATHER_PROVIDER = 'edge-bing'
/** 单次探测给 controller 的 idle 上限（读完马上 close；只是兜底，不依赖它）。 */
export const WEATHER_BROWSER_IDLE_MS = 60000

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const finite = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
const validLatLon = (lat, lon) =>
  lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180

/** 天气浏览器用的 Edge profile：weather 状态目录下的独立 edge-profile（不碰抖音/日常 profile）。 */
export function weatherEdgeProfileDir(stateDir) {
  return join(String(stateDir), 'edge-profile')
}

/**
 * 解 MSN 链接里的 loc 参数（base64url 或标准 base64，可带/不带 padding）。
 * 返回 loc JSON 对象；无效输入返回 null（不抛）。
 */
export function decodeBingLoc(value) {
  let raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return null
  if (raw.includes('%')) {
    try {
      raw = decodeURIComponent(raw)
    } catch {
      /* 保留原样再试 base64 */
    }
  }
  const b64 = raw.replace(/-/g, '+').replace(/_/g, '/')
  try {
    const text = Buffer.from(b64, 'base64').toString('utf8')
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed
  } catch {
    return null
  }
}

function hrefOf(link) {
  if (typeof link === 'string') return link
  if (!link || typeof link !== 'object') return null
  return clean(link.url) ?? clean(link.href) ?? null
}

function locFromHref(href) {
  if (!href) return null
  let raw = null
  try {
    raw = new URL(href).searchParams.get('loc')
  } catch {
    const m = /[?&]loc=([^&#]+)/.exec(href)
    if (m) {
      try {
        raw = decodeURIComponent(m[1])
      } catch {
        raw = m[1]
      }
    }
  }
  if (!raw) return null
  return decodeBingLoc(raw)
}

/** 从页面链接数组里解析全部可用 loc（保留重复枚数，供诊断；不依赖链接文字）。 */
export function parseBingLocLinks(links) {
  const out = []
  for (const link of Array.isArray(links) ? links : []) {
    const loc = locFromHref(hrefOf(link))
    if (loc) out.push(loc)
  }
  return out
}

/** 多枚 loc 中挑一枚：优先带区县 + 合法经纬度 + CN 的；同分取先出现的那枚。 */
export function pickBingLoc(locs) {
  let best = null
  let bestScore = -1
  for (const loc of Array.isArray(locs) ? locs : []) {
    if (!loc || typeof loc !== 'object') continue
    let score = 0
    if (clean(loc.l)) score += 4
    if (validLatLon(finite(loc.y), finite(loc.x))) score += 4
    if (String(loc.i ?? '').trim().toUpperCase() === 'CN') score += 2
    if (score > bestScore) {
      best = loc
      bestScore = score
    }
  }
  return best
}

/**
 * 从 Bing 天气结果页正文解析本地天气卡片上的地区（如「南京市, 栖霞区」/「江苏省南京市」）。
 * 依次优先：城市+区县配对 > 市+区县紧邻 > 省+市；解析不到写 null，不猜测。
 */
export function parseBingText(body) {
  const text = String(body ?? '').replace(/\r/g, '').replace(/\u00a0/g, ' ').trim()
  const result = { city: null, district: null, region: null }
  if (!text) return result

  // 「南京市, 栖霞区」/「南京市 栖霞区」/「南京市、栖霞区」
  const pair = /([\u4e00-\u9fa5]{2,8}?(?:市|自治州|地区|盟))\s*[,，、·|]\s*([\u4e00-\u9fa5]{2,8}?(?:区|县|旗))/.exec(text)
  if (pair) {
    result.city = pair[1]
    result.district = pair[2]
  } else {
    // 「南京市栖霞区」紧邻
    const adjacent = /([\u4e00-\u9fa5]{2,8}?市)\s*([\u4e00-\u9fa5]{2,8}?(?:区|县|旗))/.exec(text)
    if (adjacent) {
      result.city = adjacent[1]
      result.district = adjacent[2]
    }
  }

  // 「江苏省南京市」/「江苏省, 南京市」
  const province = /([\u4e00-\u9fa5]{2,8}?(?:省|自治区|特别行政区))\s*[,，、]?\s*([\u4e00-\u9fa5]{2,8}?(?:市|自治州|地区|盟))/.exec(text)
  if (province) {
    result.region = province[1]
    if (!result.city) result.city = province[2]
  }
  return result
}

/**
 * 合并页面文本 + MSN loc → 浏览器观测：
 * { city, district, region, country, countryCode, latitude, longitude, provider, source }。
 * 至少要有城市/区县/坐标之一；完全读不到 → null。
 */
export function parseBingObservation({ body, links, url, title } = {}) {
  const text = parseBingText(body)
  const locs = parseBingLocLinks(links)
  const loc = pickBingLoc(locs)
  const city = text.city ?? null
  const district = text.district ?? clean(loc?.l) ?? null
  const region = text.region ?? null
  let countryCode = clean(loc?.i)?.toUpperCase() ?? null
  let country = normalizeCountryName(loc?.c)
  const latitude = loc ? finite(loc.y) : null
  const longitude = loc ? finite(loc.x) : null
  const lat = validLatLon(latitude, longitude) ? latitude : null
  const lon = validLatLon(latitude, longitude) ? longitude : null
  if (!countryCode && region && /(省|自治区|特别行政区)$/.test(region)) {
    countryCode = 'CN'
    country = country ?? '中国'
  }
  if (!city && !district && lat === null) return null
  return {
    city,
    district,
    region,
    country,
    countryCode,
    latitude: lat,
    longitude: lon,
    provider: BING_WEATHER_PROVIDER,
    source: 'browser',
    page: { url: clean(url), title: clean(title) },
    evidence: {
      locCount: locs.length,
      loc: loc ?? null,
      text: { city: text.city, district: text.district, region: text.region },
    },
  }
}

// 在页面上下文里跑（Playwright 会把函数源码送过去，不能引用外部变量）。
function extractBingPage() {
  const norm = (s) =>
    String(s || '')
      .replace(/\r/g, '')
      .replace(/[ \t\u00a0]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  const body = norm(document.body?.innerText).slice(0, 40000)
  const links = []
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href') || ''
    let absolute = href
    try {
      absolute = new URL(href, location.href).href
    } catch {
      /* 保留原始 href */
    }
    if (!/^https?:/i.test(absolute)) continue
    links.push({
      url: absolute,
      title: norm(a.innerText || a.getAttribute('aria-label') || '').slice(0, 180),
    })
    if (links.length >= 600) break
  }
  return { title: document.title, description: '', body, links, url: location.href }
}

/**
 * 用浏览器打开 Bing「天气」结果页并解析本地地区。
 * 每次调用新建 controller（独立 profile）→ 读一页 → finally 必定 close。
 * 整体超时默认 45s、单页读取超时默认 20s；Edge 可执行文件不存在时直接失败，不尝试启动。
 */
export async function detectBingLocation({
  createController,
  profileDir,
  executablePath,
  logger,
  url = BING_WEATHER_URL,
  readTimeoutMs = 20000,
  overallTimeoutMs = 45000,
  waitMs = 1200,
  minText = 200,
} = {}) {
  if (!profileDir) throw new Error('weather: 浏览器 profile 目录未配置')
  if (typeof createController !== 'function') throw new Error('weather: 缺少 createBrowserController 依赖')
  if (executablePath && !existsSync(executablePath)) {
    throw new Error(`weather: Edge 可执行文件不存在（${executablePath}）`)
  }
  const controller = createController({
    profileDir,
    executablePath,
    logger,
    idleMs: WEATHER_BROWSER_IDLE_MS,
  })
  let timer = null
  const work = (async () => {
    const page = await controller.read(url, {
      timeout: readTimeoutMs,
      waitMs,
      minText,
      includeLinks: true,
      extract: extractBingPage,
    })
    const observation = parseBingObservation({
      body: page?.body,
      links: page?.links,
      url: page?.finalUrl ?? page?.url ?? url,
      title: page?.title,
    })
    if (!observation) throw new Error('weather: Bing 天气页解析失败（读不到本地地区/loc）')
    return { ...observation, httpStatus: page?.httpStatus ?? 0, finalUrl: page?.finalUrl ?? page?.url ?? url }
  })()
  // 超时后工作可能迟到失败；先挂一个处理器，避免未处理的 Promise 拒绝。
  work.catch(() => {})
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`weather: 浏览器定位超时（${overallTimeoutMs}ms）`))
    }, overallTimeoutMs)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
    try {
      await controller.close()
    } catch {
      /* 关闭失败不盖住原始结果/错误 */
    }
  }
}
