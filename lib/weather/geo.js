// weather · 公网 IP 自动定位（只读 GET，无 key）。
//
// 参考插件链：dsh-plugin-weather 的 ipwho.is → freeipapi.com → ip-api.com，
// dsh-weather-plugin / dsh-weather 的 ipwho.is → ipapi.co。本模块按验收单 v2 的
// 顺序串成 4 个候选：ipwho.is → freeipapi.com → ipapi.co → ip-api.com，任一失败
// 按序回退；ipwho.is 与 ip-api.com 带 lang=zh-CN，尽量直接拿中文城市/省份，
// 便于与 nmc.cn 中文预警标题匹配。定位失败如实抛错（不编造城市）。

import { fetchJson } from './http.js'

function finite(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function validLatLon(lat, lon) {
  return lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
}

const clean = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)

/** 4 个候选：各自把响应归一化成 { city, region, country, countryCode, latitude, longitude, timezone }。 */
export const LOCATION_PROVIDERS = [
  {
    name: 'ipwho.is',
    url: 'https://ipwho.is/?lang=zh-CN',
    parse(json) {
      if (!json || json.success === false) return null
      const latitude = finite(json.latitude)
      const longitude = finite(json.longitude)
      if (!validLatLon(latitude, longitude)) return null
      const tz = typeof json.timezone === 'string' ? json.timezone : json.timezone?.id
      return {
        city: clean(json.city) ?? clean(json.region) ?? clean(json.country),
        region: clean(json.region),
        country: clean(json.country),
        countryCode: clean(json.country_code),
        latitude,
        longitude,
        timezone: clean(tz),
      }
    },
  },
  {
    name: 'freeipapi.com',
    url: 'https://freeipapi.com/api/json',
    parse(json) {
      const latitude = finite(json?.latitude)
      const longitude = finite(json?.longitude)
      if (!validLatLon(latitude, longitude)) return null
      const zones = Array.isArray(json?.timeZones) ? json.timeZones : []
      return {
        city: clean(json.cityName) ?? clean(json.regionName) ?? clean(json.countryName),
        region: clean(json.regionName),
        country: clean(json.countryName),
        countryCode: clean(json.countryCode),
        latitude,
        longitude,
        timezone: clean(zones[0]),
      }
    },
  },
  {
    name: 'ipapi.co',
    url: 'https://ipapi.co/json/',
    parse(json) {
      if (!json || json.error === true) return null
      const latitude = finite(json.latitude)
      const longitude = finite(json.longitude)
      if (!validLatLon(latitude, longitude)) return null
      return {
        city: clean(json.city) ?? clean(json.region) ?? clean(json.country_name),
        region: clean(json.region),
        country: clean(json.country_name),
        countryCode: clean(json.country_code),
        latitude,
        longitude,
        timezone: clean(json.timezone),
      }
    },
  },
  {
    name: 'ip-api.com',
    url: 'http://ip-api.com/json/?fields=status,message,country,countryCode,regionName,city,lat,lon,timezone&lang=zh-CN',
    parse(json) {
      if (!json || json.status !== 'success') return null
      const latitude = finite(json.lat)
      const longitude = finite(json.lon)
      if (!validLatLon(latitude, longitude)) return null
      return {
        city: clean(json.city) ?? clean(json.regionName) ?? clean(json.country),
        region: clean(json.regionName),
        country: clean(json.country),
        countryCode: clean(json.countryCode),
        latitude,
        longitude,
        timezone: clean(json.timezone),
      }
    },
  },
]

/**
 * 按序尝试候选，返回第一个可用的 { city, region, country, countryCode, latitude,
 * longitude, timezone, source:'ip', provider, attempts }。全部失败抛错。
 */
export async function locateByIp({ fetchImpl, timeoutMs = 12000, timeZone = 'Asia/Shanghai' } = {}) {
  const attempts = []
  for (const provider of LOCATION_PROVIDERS) {
    try {
      const json = await fetchJson(provider.url, { fetchImpl, timeoutMs })
      const parsed = provider.parse(json)
      if (!parsed) {
        attempts.push({ provider: provider.name, ok: false, error: '响应不可用（缺经纬度或状态失败）' })
        continue
      }
      attempts.push({ provider: provider.name, ok: true })
      return {
        ...parsed,
        city: parsed.city ?? null,
        timezone: parsed.timezone ?? timeZone,
        source: 'ip',
        provider: provider.name,
        attempts,
      }
    } catch (error) {
      attempts.push({ provider: provider.name, ok: false, error: String(error?.message ?? error) })
    }
  }
  const detail = attempts.map((a) => `${a.provider}: ${a.error}`).join('；')
  const error = new Error(`公网 IP 定位失败（ipwho.is → freeipapi.com → ipapi.co → ip-api.com）：${detail}`)
  // 调用方（locate.js / runtime）要把每次 IP 候选的尝试写进 diagnostics.locationAttempts；
  // 抛错时仍保留原 message，只额外挂上 attempts。
  error.attempts = attempts
  throw error
}
