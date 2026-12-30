// weather · 城市地理编码 + 反向地理编码（只读 GET，无 key）。
//
// 城市坐标：Open-Meteo geocoding（免费、无 key）。真实测试里「南京市」会返回空，
// 所以按候选依次尝试：原名 → 去掉「市/区/县」等后缀（乃至省前缀）的名字；
// 多个同名结果时只认中国、优先同省（region 归一化后比较），不跨省硬凑。
// 反向地理编码：BigDataCloud reverse-geocode-client（免费、无 key、中文 locality），
// 用于页面只有区县/坐标、没有城市名时补城市/省/国家，并在 diagnostics 记录尝试。

import { fetchJson } from './http.js'

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const finite = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
const validLatLon = (lat, lon) =>
  lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180

const ADMIN_SUFFIX = /(特别行政区|自治区|自治州|地区|盟|省|市|区|县)$/

/** 国家名归一化：中华人民共和国 / China → 中国；其它保留原值。 */
export function normalizeCountryName(value) {
  const v = clean(value)
  if (!v) return null
  if (/^(中华人民共和国|中国|china|people's republic of china)$/i.test(v)) return '中国'
  return v
}

/** 行政区名归一化（比较用）：去行政后缀与自治区里的民族名，如「江苏省」→「江苏」。 */
export function normalizeAdminName(value) {
  let text = String(value ?? '').trim()
  if (!text) return ''
  text = text.replace(ADMIN_SUFFIX, '').trim()
  // 广西壮族自治区 → 广西、新疆维吾尔自治区 → 新疆（只去比较用的民族后缀）
  text = text
    .replace(
      /(壮族|回族|维吾尔|藏族|蒙古族|苗族|彝族|朝鲜族|满族|侗族|土家族|哈尼族|傣族|黎族|傈僳族|佤族|畲族|拉祜族|水族|东乡族|纳西族|景颇族|柯尔克孜族|土族|达斡尔族|仫佬族|羌族|布朗族|撒拉族|毛南族|仡佬族|锡伯族|阿昌族|普米族|塔吉克族|怒族|乌孜别克族|俄罗斯族|鄂温克族|德昂族|保安族|裕固族|京族|塔塔尔族|独龙族|鄂伦春族|赫哲族|门巴族|珞巴族|基诺族)$/,
      '',
    )
    .trim()
  return text
}

/**
 * 城市名候选（按优先级、去重）：
 *   「南京市」→ ['南京市', '南京']
 *   「无锡市惠山区」→ ['无锡市惠山区', '无锡市', '无锡']
 *   「江苏省南京市」→ ['江苏省南京市', '南京市', '南京']
 */
export function buildCityNameCandidates(city) {
  const raw = clean(city)
  if (!raw) return []
  const out = []
  const add = (value) => {
    const t = clean(value)
    if (t && !out.includes(t)) out.push(t)
  }
  add(raw)
  // 去掉省/自治区前缀（到第一个省后缀为止）
  let work = raw.replace(/^.*?(?:省|自治区|特别行政区)/, '')
  if (work && work !== raw) add(work)
  // 含「市」但后面还跟区县（无锡市惠山区）→ 截到市
  const cityIndex = work.search(/市/)
  if (cityIndex >= 0 && cityIndex < work.length - 1) {
    work = work.slice(0, cityIndex + 1)
    add(work)
  }
  const base = work.replace(ADMIN_SUFFIX, '').trim()
  if (base) add(base)
  const baseRaw = raw.replace(ADMIN_SUFFIX, '').trim()
  if (baseRaw) add(baseRaw)
  return out
}

/**
 * 从 Open-Meteo geocoding 的 results 里挑一个可信结果：
 * 只认目标国家（默认 CN）、有合法坐标；城市名候选命中；region 有值时优先/要求同省。
 * 返回归一化结果或 null（不编造）。
 */
export function selectGeocodeResult(results, { cityName, region, countryCode = 'CN' } = {}) {
  const list = (Array.isArray(results) ? results : []).filter(
    (r) => r && validLatLon(finite(r.latitude), finite(r.longitude)),
  )
  const code = clean(countryCode)?.toUpperCase() ?? null
  const inCountry = list.filter((r) => {
    if (!code) return true
    const rc = clean(r.country_code)?.toUpperCase()
    if (rc) return rc === code
    return code === 'CN' && normalizeCountryName(r.country) === '中国'
  })
  if (!inCountry.length) return null
  const targetNames = buildCityNameCandidates(cityName).map(normalizeAdminName).filter(Boolean)
  const targetRegion = normalizeAdminName(region)
  let best = null
  let bestScore = -Infinity
  for (const r of inCountry) {
    let score = 0
    const name = normalizeAdminName(r.name)
    if (targetNames.includes(name)) score += 4
    if (clean(cityName) && clean(r.name) && clean(cityName) === clean(r.name)) score += 2
    if (targetRegion) {
      if (normalizeAdminName(r.admin1) === targetRegion) score += 8
      else score -= 100 // region 已知时，跨省结果不可接受
    }
    const rc = clean(r.country_code)?.toUpperCase()
    if (code && rc === code) score += 1
    if (score > bestScore) {
      best = r
      bestScore = score
    }
  }
  if (!best || bestScore < 0) return null
  return {
    name: clean(best.name),
    latitude: Number(best.latitude),
    longitude: Number(best.longitude),
    country: normalizeCountryName(best.country),
    countryCode: clean(best.country_code)?.toUpperCase() ?? null,
    admin1: clean(best.admin1),
    timezone: clean(best.timezone),
  }
}

/**
 * 城市地理编码：按候选逐个请求 Open-Meteo；返回
 * { name, latitude, longitude, country, countryCode, admin1, timezone, matchedName, provider, attempts }。
 * 全部候选无结果/请求失败 → 抛错（调用方按回退处理，不编造坐标）。
 */
export async function geocodeCity(
  city,
  { region, countryCode = 'CN', fetchImpl, timeoutMs = 12000, language = 'zh', count = 10 } = {},
) {
  const candidates = buildCityNameCandidates(city)
  if (!candidates.length) throw new Error('Open-Meteo 城市地理编码失败：城市名为空')
  const attempts = []
  for (const candidate of candidates) {
    const params = new URLSearchParams({
      name: candidate,
      count: String(count),
      language,
      format: 'json',
    })
    const url = `https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`
    try {
      const json = await fetchJson(url, { fetchImpl, timeoutMs })
      const picked = selectGeocodeResult(json?.results, { cityName: city, region, countryCode })
      if (picked) {
        attempts.push({ provider: 'open-meteo-geocoding', candidate, ok: true })
        return { ...picked, matchedName: candidate, provider: 'open-meteo-geocoding', attempts }
      }
      attempts.push({ provider: 'open-meteo-geocoding', candidate, ok: false, error: '无匹配（或不在同一省份/国家）' })
    } catch (error) {
      attempts.push({ provider: 'open-meteo-geocoding', candidate, ok: false, error: String(error?.message ?? error) })
    }
  }
  const detail = attempts.map((a) => `${a.candidate}: ${a.error}`).join('；')
  throw new Error(`Open-Meteo 城市地理编码失败（候选：${candidates.join('、')}）：${detail}`)
}

/**
 * 反向地理编码（BigDataCloud，免费无 key）：坐标 → { city, district, region, country, countryCode }。
 * 响应缺少城市/区县或请求失败 → 抛错。
 */
export async function reverseGeocodeLocation(
  latitude,
  longitude,
  { fetchImpl, timeoutMs = 12000, language = 'zh' } = {},
) {
  const lat = finite(latitude)
  const lon = finite(longitude)
  if (!validLatLon(lat, lon)) throw new Error('反向地理编码失败：经纬度无效')
  const params = new URLSearchParams({
    latitude: String(lat),
    longitude: String(lon),
    localityLanguage: language,
  })
  const url = `https://api.bigdatacloud.net/data/reverse-geocode-client?${params.toString()}`
  const json = await fetchJson(url, { fetchImpl, timeoutMs })
  const city = clean(json?.city)
  const locality = clean(json?.locality)
  if (!city && !locality) throw new Error('反向地理编码失败：响应缺少城市/区县')
  return {
    city: city ?? locality,
    district: locality,
    region: clean(json?.principalSubdivision),
    country: normalizeCountryName(json?.countryName ?? json?.country),
    countryCode: clean(json?.countryCode)?.toUpperCase() ?? null,
    provider: 'bigdatacloud-reverse',
  }
}
