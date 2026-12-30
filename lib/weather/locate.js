// weather · 定位编排：浏览器实时探测为主，失败回退原 IP 链；全程记录 attempts。
//
// 输入依赖（由 runtime 注入，便于离线测试）：
//   browserDetect() → 浏览器观测（见 browser.js parseBingObservation）
//   reverseGeocode(lat, lon, opts) → BigDataCloud（补城市/省/国家 + diagnostics）
//   geocodeCity(city, opts) → Open-Meteo geocoding（城市坐标）
//   locateByIp(opts) → 原 IP 链（顺序/解析都在 geo.js，不改）
//
// 原则：
//   - 每次更新都调用 browserDetect（本模块不缓存）；
//   - 浏览器结果至少要有城市（页面文本或反向地理编码得到）才能用于预报；
//   - 城市坐标优先用城市 geocoding；geocoding 失败时可用浏览器 x/y 并在 attempts 标注；
//   - 浏览器失败/解析失败/城市拿不到 → 回退 IP 链；全部失败返回 ok:false，不编造。

import { normalizeCountryName } from './geocode.js'

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
const finite = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
const validLatLon = (lat, lon) =>
  lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
const errorText = (error) => String(error?.message ?? error)

/** 显示名：城市 + 区县（如「南京市栖霞区」）；无区县时退到城市。 */
export function formatDisplayName(city, district) {
  const c = clean(city)
  const d = clean(district)
  if (c && d) {
    if (c.endsWith(d)) return c
    if (d.startsWith(c)) return d
    return `${c}${d}`
  }
  return c ?? d ?? null
}

/**
 * 解析一次定位。返回 { ok, attempts, location?, error? }（永不抛）。
 * location 统一带 city/district/displayName/region/country/countryCode/latitude/longitude/
 * timezone/source/provider/attempts（浏览器成功时再带 browserLatitude/browserLongitude/
 * coordinatesSource）。
 */
export async function resolveWeatherLocation({
  browserDetect,
  reverseGeocode,
  geocodeCity,
  locateByIp,
  fetchImpl,
  timeoutMs = 15000,
  timeZone = 'Asia/Shanghai',
} = {}) {
  const attempts = []

  // ── 1. 浏览器实时探测（每次更新都真实调用） ──────────────────────────────
  let observation = null
  let browserError = null
  if (typeof browserDetect === 'function') {
    try {
      const result = await browserDetect()
      if (!result || typeof result !== 'object') {
        browserError = '浏览器定位无结果'
      } else {
        observation = result
        const lat = finite(result.latitude)
        const lon = finite(result.longitude)
        attempts.push({
          provider: clean(result.provider) ?? 'edge-bing',
          ok: true,
          stage: 'browser',
          city: clean(result.city),
          district: clean(result.district),
          latitude: validLatLon(lat, lon) ? lat : null,
          longitude: validLatLon(lat, lon) ? lon : null,
        })
      }
    } catch (error) {
      browserError = errorText(error)
    }
  } else {
    browserError = '浏览器定位未配置'
  }
  if (browserError) {
    attempts.push({ provider: 'edge-bing', ok: false, stage: 'browser', error: browserError })
  }

  if (observation) {
    let city = clean(observation.city)
    let district = clean(observation.district)
    let region = clean(observation.region)
    let country = normalizeCountryName(observation.country)
    let countryCode = clean(observation.countryCode)?.toUpperCase() ?? null
    let browserLat = finite(observation.latitude)
    let browserLon = finite(observation.longitude)
    if (!validLatLon(browserLat, browserLon)) {
      browserLat = null
      browserLon = null
    }

    // 反向地理编码（有坐标就查一次：补缺字段，同时留 diagnostics；失败不致命）
    if (browserLat !== null && browserLon !== null && typeof reverseGeocode === 'function') {
      try {
        const rev = await reverseGeocode(browserLat, browserLon, { fetchImpl, timeoutMs, timeZone })
        if (rev && typeof rev === 'object' && (clean(rev.city) || clean(rev.locality) || clean(rev.district))) {
          attempts.push({ provider: clean(rev.provider) ?? 'bigdatacloud-reverse', ok: true, stage: 'reverse' })
          city = city ?? clean(rev.city) ?? clean(rev.locality)
          district = district ?? clean(rev.district) ?? clean(rev.locality)
          region = region ?? clean(rev.region)
          country = country ?? normalizeCountryName(rev.country)
          countryCode = countryCode ?? clean(rev.countryCode)?.toUpperCase() ?? null
        } else {
          attempts.push({ provider: 'bigdatacloud-reverse', ok: false, stage: 'reverse', error: '反向地理编码无结果' })
        }
      } catch (error) {
        attempts.push({ provider: 'bigdatacloud-reverse', ok: false, stage: 'reverse', error: errorText(error) })
      }
    }

    // 仅凭中国行政区划名（如「江苏省」）推出国家；不猜地区
    if (!countryCode && region && /(省|自治区|特别行政区)$/.test(region)) {
      countryCode = 'CN'
      country = country ?? '中国'
    }
    if (countryCode === 'CN' && !country) country = '中国'

    if (city) {
      let cityGeo = null
      if (typeof geocodeCity === 'function') {
        try {
          const picked = await geocodeCity(city, {
            region,
            countryCode: countryCode ?? 'CN',
            fetchImpl,
            timeoutMs,
            timeZone,
          })
          if (picked && validLatLon(finite(picked.latitude), finite(picked.longitude))) {
            cityGeo = picked
            attempts.push({
              provider: clean(picked.provider) ?? 'open-meteo-geocoding',
              ok: true,
              stage: 'geocode',
              matchedName: clean(picked.matchedName) ?? clean(picked.name),
              latitude: Number(picked.latitude),
              longitude: Number(picked.longitude),
            })
          } else {
            attempts.push({ provider: 'open-meteo-geocoding', ok: false, stage: 'geocode', error: '城市地理编码无匹配' })
          }
        } catch (error) {
          attempts.push({ provider: 'open-meteo-geocoding', ok: false, stage: 'geocode', error: errorText(error) })
        }
      } else {
        attempts.push({ provider: 'open-meteo-geocoding', ok: false, stage: 'geocode', error: '城市地理编码未配置' })
      }

      const useGeo = Boolean(cityGeo)
      if (useGeo || validLatLon(browserLat, browserLon)) {
        const latitude = useGeo ? Number(cityGeo.latitude) : browserLat
        const longitude = useGeo ? Number(cityGeo.longitude) : browserLon
        return {
          ok: true,
          attempts,
          location: {
            city,
            district: district ?? null,
            displayName: formatDisplayName(city, district),
            region: region ?? clean(cityGeo?.admin1) ?? null,
            country: country ?? normalizeCountryName(cityGeo?.country) ?? null,
            countryCode: countryCode ?? clean(cityGeo?.countryCode)?.toUpperCase() ?? null,
            latitude,
            longitude,
            timezone: clean(observation.timezone) ?? timeZone,
            source: 'browser',
            provider: clean(observation.provider) ?? 'edge-bing',
            browserLatitude: browserLat,
            browserLongitude: browserLon,
            geoProvider: useGeo ? (clean(cityGeo.provider) ?? 'open-meteo-geocoding') : null,
            coordinatesSource: useGeo ? 'city-geocode' : 'browser-coordinates',
            attempts,
          },
        }
      }
      attempts.push({ provider: 'edge-bing', ok: false, stage: 'resolve', error: '浏览器结果缺少可用于预报的坐标' })
    } else {
      attempts.push({
        provider: 'edge-bing',
        ok: false,
        stage: 'resolve',
        error: '浏览器结果缺少城市名/无法通过反向地理编码得到城市',
      })
    }
  }

  // ── 2. 回退：原 IP 链（顺序仍由 geo.js 决定） ──────────────────────────────
  if (typeof locateByIp === 'function') {
    try {
      const ip = await locateByIp({ fetchImpl, timeoutMs, timeZone })
      const ipAttempts = Array.isArray(ip?.attempts) ? ip.attempts : []
      attempts.push(...ipAttempts)
      return {
        ok: true,
        attempts,
        location: {
          ...ip,
          city: clean(ip.city) ?? null,
          district: null,
          displayName: formatDisplayName(ip.city, null),
          region: clean(ip.region) ?? null,
          country: normalizeCountryName(ip.country),
          countryCode: clean(ip.countryCode)?.toUpperCase() ?? null,
          latitude: finite(ip.latitude),
          longitude: finite(ip.longitude),
          timezone: clean(ip.timezone) ?? timeZone,
          source: 'ip',
          provider: clean(ip.provider) ?? null,
          attempts,
        },
      }
    } catch (error) {
      if (Array.isArray(error?.attempts)) attempts.push(...error.attempts)
      return { ok: false, attempts, error: errorText(error) }
    }
  }

  return { ok: false, attempts, error: '自动定位失败：没有可用的浏览器或 IP 定位实现' }
}
