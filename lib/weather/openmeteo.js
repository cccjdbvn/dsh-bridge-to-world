// weather · Open-Meteo 预报（免费无 key，只读 GET）。
//
// 参考 F:\download\weather\dsh-plugin-weather\lib\openmeteo.js：沿用它的
// URLSearchParams 请求形状 / 逐时逐日变量清单 / 数值归一化思路；本模块按需求
// 固定 timezone=Asia/Shanghai、past_days=1（拿昨天最高/最低做对比），并补齐
// weather_code / precipitation / snowfall / visibility / wind_gusts / 风向。

import { fetchJson } from './http.js'

export const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast'

/** 逐小时变量：气温、天气码、降水、降雪、风速/阵风/风向、能见度、降水概率。 */
export const HOURLY_FIELDS = [
  'temperature_2m',
  'weather_code',
  'precipitation',
  'snowfall',
  'wind_speed_10m',
  'wind_gusts_10m',
  'wind_direction_10m',
  'visibility',
  'precipitation_probability',
]

/** 逐日变量：最高/最低温、天气码、降水/降雪合计、最大风/阵风、主导风向、日出日落。 */
export const DAILY_FIELDS = [
  'weather_code',
  'temperature_2m_max',
  'temperature_2m_min',
  'precipitation_sum',
  'snowfall_sum',
  'wind_speed_10m_max',
  'wind_gusts_10m_max',
  'wind_direction_10m_dominant',
  'sunrise',
  'sunset',
]

/** 构造 Open-Meteo 请求 URL（时区固定 Asia/Shanghai；past_days=1；forecast_days≥4 覆盖昨天+今天+明天+后天+补一天夜段）。 */
export function buildForecastUrl({
  latitude,
  longitude,
  timeZone = 'Asia/Shanghai',
  pastDays = 1,
  forecastDays = 4,
} = {}) {
  const params = new URLSearchParams({
    latitude: String(latitude),
    longitude: String(longitude),
    timezone: timeZone,
    past_days: String(pastDays),
    forecast_days: String(forecastDays),
    hourly: HOURLY_FIELDS.join(','),
    daily: DAILY_FIELDS.join(','),
    wind_speed_unit: 'kmh',
  })
  return `${OPEN_METEO_URL}?${params.toString()}`
}

/** 请求并校验 Open-Meteo 原始响应（至少要有逐小时 time 数组）。 */
export async function fetchForecastRaw(location, { fetchImpl, timeoutMs = 15000, timeZone = 'Asia/Shanghai' } = {}) {
  if (!location || !Number.isFinite(Number(location.latitude)) || !Number.isFinite(Number(location.longitude))) {
    throw new Error('Open-Meteo 预报失败：缺少经纬度')
  }
  const url = buildForecastUrl({ latitude: location.latitude, longitude: location.longitude, timeZone })
  const json = await fetchJson(url, { fetchImpl, timeoutMs })
  if (!Array.isArray(json?.hourly?.time) || json.hourly.time.length === 0) {
    throw new Error('Open-Meteo 响应缺少逐小时数据')
  }
  if (json.error === true) {
    throw new Error(`Open-Meteo 返回错误：${json.reason ?? '未知原因'}`)
  }
  return json
}
