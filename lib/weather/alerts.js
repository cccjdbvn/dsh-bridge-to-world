// weather · 国内官方预警（中国气象局 nmc.cn，免 key，只读 GET）+ 标题解析/匹配。
//
// 用户明确「不考虑海外」：nmc.cn 只在定位在中国时请求；境外不请求、不接海外
// 预警源，只由 Open-Meteo 阈值兜底（见 analyze.js deriveThresholdEvents）。
// nmc 的 findAlarm 列表只给 title / issuetime / url，没有「预计开始时间」：
//   - 匹配：按所在地城市名（标题含城市）或省级气象台（标题含「<省>气象台」/「<省>发布」）；
//   - 时间：nmc 只给发布时间，故 startsAt = 发布时间，并标 startsAtKind='issued'，
//     不冒充预报开始时间；活跃窗口 = 发布至今 ≤24h（或未来 72h 内的发布）。
//   - 拿不到可匹配预警 / 请求失败：不编造官方预警，只记录 status，交给阈值兜底。

import { fetchJson } from './http.js'
import { formatLocalShort, localDateTimeToMs, toLocalIso } from './schedule.js'
import { locationLabel } from './analyze.js'

export const NMC_ORIGIN = 'https://www.nmc.cn'
export const NMC_ALARM_URL = `${NMC_ORIGIN}/rest/findAlarm`
export const NMC_PAGE_SIZE = 500
/** 官方预警「仍活跃」窗口：发布不超过 24 小时（nmc 没有开始时间，只能按发布时间宽松保留当前预警）。 */
export const NMC_ACTIVE_MS = 24 * 3600000
/** 未来窗口：发布/开始时间在 now..+72h 内的事件才列。 */
export const EXTREME_WINDOW_HOURS = 72

const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)

/** 去掉行政区划后缀，便于标题子串匹配。 */
export function placeBase(name) {
  return String(name ?? '')
    .trim()
    .replace(/(特别行政区|自治区|自治州|地区|盟|省|市|区|县)$/, '')
    .trim()
}

/** 从预警标题解析类型与级别：『…发布<类型><级别>预警[信号]』。 */
export function parseNmcTitle(title) {
  const text = String(title ?? '')
  const m = /发布(.+?)(蓝色|黄色|橙色|红色)?预警/.exec(text)
  if (m) return { type: clean(m[1]), level: clean(m[2]) }
  const m2 = /(.+?)(蓝色|黄色|橙色|红色)?预警/.exec(text)
  if (m2) return { type: clean(m2[1]), level: clean(m2[2]) }
  return { type: null, level: (/(蓝色|黄色|橙色|红色)/.exec(text) ?? [])[1] ?? null }
}

/** 标题里的发布单位所在地（『…气象台』/『…发布』之前的部分）。 */
export function localityFromTitle(title) {
  const m = /^(.+?)(?:气象台|发布)/.exec(String(title ?? ''))
  if (!m) return null
  return clean(m[1].replace(/中心$/, ''))
}

/** 按所在地匹配预警：城市名命中，或省级气象台 / 省级发布的全省预警。 */
export function matchNmcAlerts(alerts, location) {
  const cityBase = placeBase(location?.city)
  const regionFull = clean(location?.region)
  const regionBase = placeBase(location?.region)
  return (Array.isArray(alerts) ? alerts : []).filter((alert) => {
    const title = String(alert?.title ?? '')
    if (!title) return false
    if (cityBase && title.includes(cityBase)) return true
    // 省级台/省级发布的全省性预警可以匹配到省内城市；但「海区/海上」这类
    // 只针对海域的预警与内陆城市的所在地无关，省级匹配时排除（城市名命中仍保留）。
    if (title.includes('海区') || title.includes('海上')) return false
    if (regionFull && (title.includes(`${regionFull}气象台`) || title.startsWith(`${regionFull}发布`))) return true
    if (regionBase && (title.includes(`${regionBase}省气象台`) || title.includes(`${regionBase}市气象台`) || title.includes(`${regionBase}气象台`) || title.startsWith(`${regionBase}发布`))) return true
    return false
  })
}

/** nmc 的 issuetime 形如 2026/12/30 00:15（本地时间）。 */
export function parseNmcIssuetime(text, timeZone = 'Asia/Shanghai') {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(String(text ?? '').trim())
  if (!m) return null
  const pad = (s) => String(s).padStart(2, '0')
  try {
    return localDateTimeToMs(`${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}`, timeZone)
  } catch {
    return null
  }
}

/** 匹配到的 nmc 预警 → 极端天气事件（带所在地 / 级别 / 发布时间）。 */
export function normalizeNmcEvents(alerts, location, { nowMs, timeZone = 'Asia/Shanghai' } = {}) {
  const out = []
  for (const alert of Array.isArray(alerts) ? alerts : []) {
    const issuedMs = parseNmcIssuetime(alert?.issuetime, timeZone)
    if (issuedMs === null) continue
    if (issuedMs < nowMs - NMC_ACTIVE_MS || issuedMs > nowMs + EXTREME_WINDOW_HOURS * 3600000) continue
    const { type, level } = parseNmcTitle(alert?.title)
    const issuedAt = toLocalIso(issuedMs, timeZone)
    out.push({
      id: `nmc:${alert.alertid ?? issuedMs}`,
      kind: 'official',
      official: true,
      source: 'nmc.cn',
      type: type ?? '气象预警',
      level: level ?? null,
      title: clean(alert?.title) ?? null,
      location: localityFromTitle(alert?.title) ?? locationLabel(location),
      city: location?.city ?? null,
      region: location?.region ?? null,
      country: location?.country ?? null,
      issuedAt,
      // nmc 只给发布时间；startsAt 用发布时间并标记 issued，避免冒充「预计开始时间」。
      startsAt: issuedAt,
      startsAtKind: 'issued',
      intensity: level ? `${level}预警` : null,
      localTime: formatLocalShort(issuedMs, timeZone),
      url: alert?.url ? `${NMC_ORIGIN}${alert.url}` : null,
      summary: clean(alert?.title) ?? `${type ?? '气象'}预警`,
    })
  }
  return out.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
}

/** 拉取全部预警列表（pageSize=500 通常一页；totalPage>1 时顺序翻页，最多 maxPages）。 */
export async function fetchNmcAlarmList({ fetchImpl, timeoutMs = 15000, maxPages = 5 } = {}) {
  const alerts = []
  let pageNo = 1
  let totalPage = 1
  let pages = 0
  do {
    const url = `${NMC_ALARM_URL}?pageNo=${pageNo}&pageSize=${NMC_PAGE_SIZE}`
    const json = await fetchJson(url, { fetchImpl, timeoutMs })
    if (json?.code !== 0 || !json?.data?.page || !Array.isArray(json.data.page.list)) {
      throw new Error(`nmc.cn 预警响应格式异常（code=${json?.code ?? '?'}）`)
    }
    alerts.push(...json.data.page.list)
    totalPage = Math.max(1, Number(json.data.page.totalPage) || 1)
    pages += 1
    pageNo += 1
  } while (pageNo <= totalPage && pageNo <= maxPages)
  return { alerts, pages, totalPage }
}

/** 定位是否在国内（只有国内才请求 nmc.cn）。 */
export function isInChina(location) {
  const code = String(location?.countryCode ?? '').trim().toUpperCase()
  if (code === 'CN') return true
  return /中国|china/i.test(String(location?.country ?? ''))
}

/**
 * 取官方预警事件 + 状态（永不抛错：失败/境外/不匹配都如实写进 status）。
 * @returns {Promise<{events:object[], status:object}>}
 */
export async function collectOfficialEvents(location, { fetchImpl, timeoutMs = 15000, nowMs, timeZone = 'Asia/Shanghai' } = {}) {
  const status = {
    source: 'nmc.cn',
    attempted: false,
    ok: false,
    reason: null,
    alertsTotal: 0,
    matched: 0,
    kept: 0,
    pages: 0,
    error: null,
    fetchedAt: new Date(nowMs).toISOString(),
  }
  if (!isInChina(location)) {
    status.reason = 'not-china'
    return { events: [], status }
  }
  status.attempted = true
  try {
    const feed = await fetchNmcAlarmList({ fetchImpl, timeoutMs })
    status.pages = feed.pages
    status.alertsTotal = feed.alerts.length
    const matched = matchNmcAlerts(feed.alerts, location)
    status.matched = matched.length
    const events = normalizeNmcEvents(matched, location, { nowMs, timeZone })
    status.kept = events.length
    status.ok = true
    return { events, status }
  } catch (error) {
    status.ok = false
    status.error = String(error?.message ?? error)
    return { events: [], status }
  }
}
