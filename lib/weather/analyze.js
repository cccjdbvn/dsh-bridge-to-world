// weather · 预报归一化 / 三天逐小时 / 时段摘要 / 升降温 / 阈值极端事件（纯函数）。
//
// 分层：本文件只吃 Open-Meteo 原始 JSON 与本地时间，不触网、不落盘。

import {
  weatherText,
  weatherSeverity,
  windScale as beaufort,
  windDirectionName,
  formatVisibility,
} from './codes.js'
import { addDays, formatLocalShort, localDateTimeToMs, localParts, toLocalIso, weekdayZh } from './schedule.js'

const pad2 = (n) => String(n).padStart(2, '0')

function num(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

export function round1(n) {
  return Math.round(n * 10) / 10
}

/** 数值 → 去掉多余小数的文本（5 → "5"，5.25 → "5.3"）。 */
export function fmtNum(n) {
  if (!Number.isFinite(n)) return '—'
  return String(round1(n))
}

const arrNum = (value) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 归一化 raw.hourly：每个整点一条，带本地日期/小时/epoch 与天气字段。 */
export function normalizeForecastHourly(raw, { timeZone = 'Asia/Shanghai' } = {}) {
  const h = raw?.hourly ?? {}
  const times = Array.isArray(h.time) ? h.time : []
  const at = (key, i) => arrNum(Array.isArray(h[key]) ? h[key][i] : null)
  return times.map((time, i) => {
    const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):/.exec(String(time))
    const date = m ? m[1] : null
    const hour = m ? Number(m[2]) : null
    let ms = null
    if (date && hour !== null) {
      try {
        ms = localDateTimeToMs(`${date}T${pad2(hour)}:00`, timeZone)
      } catch {
        ms = null
      }
    }
    const weatherCode = at('weather_code', i)
    const windSpeed = at('wind_speed_10m', i)
    const windGusts = at('wind_gusts_10m', i)
    const windDirection = at('wind_direction_10m', i)
    return {
      time: String(time),
      date,
      hour,
      ms,
      temperature: at('temperature_2m', i),
      weatherCode,
      weather: weatherText(weatherCode),
      precipitation: at('precipitation', i),
      snowfall: at('snowfall', i),
      windSpeed,
      windGusts,
      windDirection,
      windDirectionLabel: windDirectionName(windDirection),
      windScale: beaufort(windSpeed),
      windGustScale: beaufort(windGusts),
      visibility: at('visibility', i),
      precipitationProbability: at('precipitation_probability', i),
    }
  })
}

/**
 * 把一组整点（可跨日期，按时间升序）汇总成一个时段：
 * 阴晴 + 雨/雪强度 + 雾/能见度 + 风力量级（有则写，没有不编）。
 */
export function summarizePeriod(hours) {
  const list = (Array.isArray(hours) ? hours : []).filter((h) => h && typeof h === 'object')
  if (list.length === 0) return null
  const temps = list.map((h) => num(h.temperature)).filter((n) => n !== null)
  const max = temps.length ? Math.max(...temps) : null
  const min = temps.length ? Math.min(...temps) : null
  const codes = list.map((h) => num(h.weatherCode)).filter((n) => n !== null)
  const startCode = codes.length ? codes[0] : null
  let peakCode = null
  let peakSeverity = -Infinity
  for (const code of codes) {
    const sev = weatherSeverity(code)
    if (sev > peakSeverity) {
      peakSeverity = sev
      peakCode = code
    }
  }
  let weather
  if (startCode !== null && peakCode !== null && startCode !== peakCode && weatherSeverity(peakCode) > weatherSeverity(startCode)) {
    weather = `${weatherText(startCode)}转${weatherText(peakCode)}`
  } else if (peakCode !== null) {
    weather = weatherText(peakCode)
  } else {
    weather = '未知天气'
  }

  const precip = list.map((h) => num(h.precipitation)).filter((n) => n !== null)
  const rainMm = precip.length ? round1(precip.reduce((a, b) => a + b, 0)) : 0
  const maxPrecipHourly = precip.length ? round1(Math.max(...precip)) : 0
  const snow = list.map((h) => num(h.snowfall)).filter((n) => n !== null)
  const snowCm = snow.length ? round1(snow.reduce((a, b) => a + b, 0)) : 0
  const vis = list.map((h) => num(h.visibility)).filter((n) => n !== null)
  const minVisibilityM = vis.length ? Math.min(...vis) : null

  const details = []
  if (rainMm > 0) details.push(`降雨 ${fmtNum(rainMm)} mm（最大小时 ${fmtNum(maxPrecipHourly)} mm）`)
  if (snowCm > 0) details.push(`降雪 ${fmtNum(snowCm)} cm`)
  const fogCode = codes.some((c) => c === 45 || c === 48)
  if (minVisibilityM !== null && (minVisibilityM < 1000 || fogCode)) details.push(`最低能见度 ${formatVisibility(minVisibilityM)}`)

  const windRows = list
    .map((h) => ({ speed: num(h.windSpeed), level: beaufort(num(h.windSpeed)), dir: num(h.windDirection), gust: num(h.windGusts), gustLevel: beaufort(num(h.windGusts)) }))
    .filter((r) => r.level !== null || r.gustLevel !== null)
  let windText = null
  let maxWindLevel = null
  let minWindLevel = null
  let maxGustLevel = null
  let windMaxKmh = null
  let gustMaxKmh = null
  let windDirection = null
  if (windRows.length) {
    const levels = windRows.map((r) => r.level).filter((n) => n !== null)
    if (levels.length) {
      maxWindLevel = Math.max(...levels)
      minWindLevel = Math.min(...levels)
    }
    const gusts = windRows.map((r) => r.gustLevel).filter((n) => n !== null)
    if (gusts.length) maxGustLevel = Math.max(...gusts)
    const speeds = windRows.map((r) => r.speed).filter((n) => n !== null)
    if (speeds.length) windMaxKmh = Math.max(...speeds)
    const gustSpeeds = windRows.map((r) => r.gust).filter((n) => n !== null)
    if (gustSpeeds.length) gustMaxKmh = Math.max(...gustSpeeds)
    // 风向取风速最大那个整点的方向（同为最大取较先出现者）
    let pick = null
    for (const r of windRows) {
      if (r.speed === null) continue
      if (!pick || r.speed > pick.speed) pick = r
    }
    windDirection = pick && pick.dir !== null ? windDirectionName(pick.dir) : null
    const parts = []
    if (maxWindLevel !== null) {
      const range = minWindLevel !== null && minWindLevel !== maxWindLevel ? `${minWindLevel}–${maxWindLevel}` : String(maxWindLevel)
      parts.push(`${windDirection ? `${windDirection} ` : ''}${range} 级`)
    }
    if (maxGustLevel !== null && (maxWindLevel === null || maxGustLevel > maxWindLevel)) parts.push(`阵风 ${maxGustLevel} 级`)
    windText = parts.length ? parts.join('、') : null
  }

  const text =
    `${weather}` +
    (details.length ? `（${details.join('；')}）` : '') +
    (windText ? `，${windText}` : '')
  return {
    hours: list.length,
    max,
    min,
    weatherCode: peakCode,
    weather,
    details,
    windText,
    text,
    rainMm,
    snowCm,
    maxPrecipHourly,
    minVisibilityM,
    maxWindKmh: windMaxKmh,
    maxGustKmh: gustMaxKmh,
    maxWindScale: maxWindLevel,
    minWindScale: minWindLevel,
    maxGustScale: maxGustLevel,
    windDirection,
  }
}

/** 明显升降温阈值（℃）：任一（最高对最高 / 最低对最低）差值 ≥ 5 才报。 */
export const THRESHOLD_C = 5

function trendItem(diff, which, thresholdC) {
  const rounded = round1(diff)
  if (!Number.isFinite(rounded) || Math.abs(rounded) < thresholdC - 1e-9) return null
  const direction = rounded > 0 ? 'up' : 'down'
  return {
    diff: rounded,
    direction,
    magnitude: Math.abs(rounded),
    text: `${which === 'max' ? '最高温' : '最低温'}${rounded > 0 ? '升' : '降'} ${fmtNum(Math.abs(rounded))}℃`,
  }
}

/**
 * 一组「当前 vs 对比」的明显升降温。
 * subject='today' → 今天比昨天；subject='tomorrow' → 明天会明显升温/降温。
 * 两组都不显著返回 null（空/不报）。
 */
export function computeTrend(current, previous, { subject = 'today', thresholdC = THRESHOLD_C } = {}) {
  if (!current || !previous) return null
  const maxDiff = num(current.max) !== null && num(previous.max) !== null ? num(current.max) - num(previous.max) : null
  const minDiff = num(current.min) !== null && num(previous.min) !== null ? num(current.min) - num(previous.min) : null
  const max = maxDiff === null ? null : trendItem(maxDiff, 'max', thresholdC)
  const min = minDiff === null ? null : trendItem(minDiff, 'min', thresholdC)
  const up = [max, min].filter((item) => item && item.direction === 'up')
  const down = [max, min].filter((item) => item && item.direction === 'down')
  if (!up.length && !down.length) return null
  const segments = []
  if (subject === 'tomorrow') {
    if (up.length) segments.push(`明天会明显升温（${up.map((i) => i.text).join('、')}）`)
    if (down.length) segments.push(`明天会明显降温（${down.map((i) => i.text).join('、')}）`)
  } else {
    if (up.length) segments.push(`今天比昨天明显升温（${up.map((i) => i.text).join('、')}）`)
    if (down.length) segments.push(`今天比昨天明显降温（${down.map((i) => i.text).join('、')}）`)
  }
  return { significant: true, max, min, summary: segments.join('；') }
}

/** 两组对比一次算完：{ thresholdC, todayVsYesterday, tomorrowVsToday }。 */
export function computeTrends({ yesterday, today, tomorrow, thresholdC = THRESHOLD_C } = {}) {
  return {
    thresholdC,
    todayVsYesterday: computeTrend(today, yesterday, { subject: 'today', thresholdC }),
    tomorrowVsToday: computeTrend(tomorrow, today, { subject: 'tomorrow', thresholdC }),
  }
}

function dailyMap(raw, timeZone) {
  const daily = raw?.daily ?? {}
  const times = Array.isArray(daily.time) ? daily.time : []
  const map = new Map()
  times.forEach((date, i) => {
    if (typeof date !== 'string') return
    const code = arrNum(daily.weather_code?.[i])
    map.set(date, {
      date,
      max: arrNum(daily.temperature_2m_max?.[i]),
      min: arrNum(daily.temperature_2m_min?.[i]),
      weatherCode: code,
      weather: weatherText(code),
      precipitationSum: arrNum(daily.precipitation_sum?.[i]),
      snowfallSum: arrNum(daily.snowfall_sum?.[i]),
      windSpeedMax: arrNum(daily.wind_speed_10m_max?.[i]),
      windGustsMax: arrNum(daily.wind_gusts_10m_max?.[i]),
      windDirectionDominant: arrNum(daily.wind_direction_10m_dominant?.[i]),
      sunrise: daily.sunrise?.[i] ?? null,
      sunset: daily.sunset?.[i] ?? null,
    })
  })
  return map
}

function hourlyFor(hourlyAll, date) {
  return hourlyAll.filter((h) => h.date === date).sort((a, b) => (a.hour ?? 99) - (b.hour ?? 99))
}

function tempsOf(hours) {
  return hours.map((h) => h.temperature).filter((n) => typeof n === 'number' && Number.isFinite(n))
}

function maxMinOf(hours) {
  const temps = tempsOf(hours)
  return temps.length ? { max: Math.max(...temps), min: Math.min(...temps) } : { max: null, min: null }
}

function pickHours(dayHours, nextDayHours, kind) {
  if (kind === 'day') return dayHours.filter((h) => h.hour >= 7 && h.hour < 18)
  return [...dayHours.filter((h) => h.hour >= 18), ...nextDayHours.filter((h) => h.hour < 7)]
}

/**
 * 归一化整份 Open-Meteo 预报 → 昨天（对比用）+ 今天/明天/后天三天 + 升降温。
 * 每段时段天气都来自整点数据；缺的整点不补、不编。
 */
export function analyzeForecast(raw, { nowMs, timeZone = 'Asia/Shanghai' } = {}) {
  const hourlyAll = normalizeForecastHourly(raw, { timeZone })
  const daily = dailyMap(raw, timeZone)
  const todayParts = localParts(nowMs, timeZone)
  const todayDate = todayParts.date
  const dates = [todayDate, addDays(todayDate, 1), addDays(todayDate, 2)]
  const labels = ['今天', '明天', '后天']

  const dayInfo = (date) => {
    const base = daily.get(date) ?? { date, max: null, min: null, weatherCode: null, weather: weatherText(null) }
    const hours = hourlyFor(hourlyAll, date)
    const fallback = maxMinOf(hours)
    return {
      ...base,
      max: base.max ?? fallback.max,
      min: base.min ?? fallback.min,
      hourly: hours,
    }
  }

  const infoByDate = new Map()
  // 多取 today-1（昨天对比）与 today+3（后天的夜段跨到次日 0–6 点）。
  for (const d of [addDays(todayDate, -1), ...dates, addDays(todayDate, 3)]) {
    if (!infoByDate.has(d)) infoByDate.set(d, dayInfo(d))
  }

  const days = dates.map((date, index) => {
    const info = infoByDate.get(date)
    const next = infoByDate.get(addDays(date, 1)) ?? { hourly: [] }
    const hourly = info.hourly.map((h) => ({
      hour: h.hour,
      time: h.time,
      temperature: h.temperature,
      weatherCode: h.weatherCode,
      weather: h.weather,
      precipitation: h.precipitation,
      snowfall: h.snowfall,
      windSpeed: h.windSpeed,
      windGusts: h.windGusts,
      windDirection: h.windDirection,
      windDirectionLabel: h.windDirectionLabel,
      windScale: h.windScale,
      windGustScale: h.windGustScale,
      visibility: h.visibility,
      precipitationProbability: h.precipitationProbability,
    }))
    const dayPeriod = summarizePeriod(pickHours(info.hourly, next.hourly, 'day'))
    if (dayPeriod) {
      dayPeriod.fromHour = 7
      dayPeriod.toHour = 18
    }
    const nightPeriod = summarizePeriod(pickHours(info.hourly, next.hourly, 'night'))
    if (nightPeriod) {
      nightPeriod.fromHour = 18
      nightPeriod.toHour = 7
    }
    const periods = { day: dayPeriod, night: nightPeriod }
    return {
      date,
      label: labels[index],
      weekday: weekdayZh(date),
      max: info.max,
      min: info.min,
      weatherCode: info.weatherCode,
      weather: info.weather,
      precipitationSum: info.precipitationSum ?? null,
      snowfallSum: info.snowfallSum ?? null,
      windSpeedMax: info.windSpeedMax ?? null,
      windGustsMax: info.windGustsMax ?? null,
      windDirectionDominant: info.windDirectionDominant ?? null,
      sunrise: info.sunrise ?? null,
      sunset: info.sunset ?? null,
      hourly,
      periods,
    }
  })

  const yInfo = infoByDate.get(addDays(todayDate, -1))
  const yesterday = yInfo && (yInfo.max !== null || yInfo.min !== null)
    ? { date: yInfo.date, max: yInfo.max, min: yInfo.min }
    : null
  const today = { date: todayDate, max: days[0].max, min: days[0].min }
  const tomorrow = { date: days[1].date, max: days[1].max, min: days[1].min }
  return {
    timezone: typeof raw?.timezone === 'string' ? raw.timezone : timeZone,
    localDate: todayDate,
    yesterday,
    days,
    changes: computeTrends({ yesterday, today, tomorrow }),
    hourly: hourlyAll,
  }
}

// ── 阈值极端天气 ────────────────────────────────────────────────────────────

/** 天气事件所在地：「省 + 市」，缺则退到有值的那个，再缺写「所在地」。 */
export function locationLabel(location) {
  const region = typeof location?.region === 'string' ? location.region.trim() : ''
  const cityRaw = typeof location?.city === 'string' ? location.city.trim() : ''
  // 中文城市名补「市」（南京 → 南京市），英文/已带行政后缀的不动。
  const city = cityRaw && /[\u4e00-\u9fff]/.test(cityRaw) && !/(市|区|县|州|盟|旗)$/.test(cityRaw) ? `${cityRaw}市` : cityRaw
  const label = `${region}${city}`
  return label || city || region || '所在地'
}

function levelBy(value, bands) {
  for (const [min, name] of bands) {
    if (value >= min) return name
  }
  return null
}

function levelByLow(value, bands) {
  for (const [max, name] of bands) {
    if (value <= max) return name
  }
  return null
}

/** 每个阈值事件类型：判定 + 强度文本 + 级别。 */
const THRESHOLDS = [
  {
    type: '暴雨',
    hit: (h) => typeof h.precipitation === 'number' && h.precipitation >= 20,
    measure: (h) => h.precipitation,
    level: (v) => levelBy(v, [[50, '红色'], [30, '橙色'], [20, '黄色']]),
    intensity: (v) => `小时降水量 ${fmtNum(v)} mm`,
  },
  {
    type: '大风',
    hit: (h) => typeof h.windGusts === 'number' && h.windGusts >= 62,
    measure: (h) => h.windGusts,
    level: (v) => levelBy(v, [[89, '红色'], [75, '橙色'], [62, '黄色']]),
    intensity: (v) => `阵风 ${fmtNum(v)} km/h（${beaufort(v)} 级）`,
  },
  {
    type: '大雪',
    hit: (h) => typeof h.snowfall === 'number' && h.snowfall >= 2.5,
    measure: (h) => h.snowfall,
    level: (v) => levelBy(v, [[10, '红色'], [5, '橙色'], [2.5, '黄色']]),
    intensity: (v) => `小时降雪 ${fmtNum(v)} cm`,
  },
  {
    type: '雷暴',
    hit: (h) => typeof h.weatherCode === 'number' && h.weatherCode >= 95,
    measure: (h) => h.weatherCode,
    level: (v) => (v >= 99 ? '红色' : v >= 96 ? '橙色' : '黄色'),
    intensity: (v) => `天气码 ${v}，${weatherText(v)}`,
  },
  {
    type: '高温',
    hit: (h) => typeof h.temperature === 'number' && h.temperature >= 35,
    measure: (h) => h.temperature,
    level: (v) => levelBy(v, [[40, '红色'], [37, '橙色'], [35, '黄色']]),
    intensity: (v) => `气温 ${fmtNum(v)}℃`,
  },
  {
    type: '低温',
    hit: (h) => typeof h.temperature === 'number' && h.temperature <= -10,
    measure: (h) => h.temperature,
    level: (v) => levelByLow(v, [[-20, '红色'], [-15, '橙色'], [-10, '黄色']]),
    intensity: (v) => `气温 ${fmtNum(v)}℃`,
  },
  {
    type: '大雾',
    hit: (h) => (h.weatherCode === 45 || h.weatherCode === 48) && typeof h.visibility === 'number' && h.visibility <= 500,
    measure: (h) => h.visibility,
    level: (v) => levelByLow(v, [[50, '红色'], [200, '橙色'], [500, '黄色']]),
    intensity: (v) => `最低能见度 ${formatVisibility(v)}`,
  },
]

/**
 * 从逐小时预报按阈值推导极端事件（官方源拿不到可匹配预警时的兜底，也用于境外）。
 * 只保留预计开始时间在 [nowMs, nowMs + 72h] 的事件；连续小时合并成一条。
 */
export function deriveThresholdEvents(hourly, location, nowMs, { timeZone = 'Asia/Shanghai', windowHours = 72 } = {}) {
  const windowEnd = nowMs + windowHours * 3600000
  const slots = (Array.isArray(hourly) ? hourly : [])
    .filter((h) => h && typeof h.ms === 'number' && Number.isFinite(h.ms) && h.ms >= nowMs && h.ms <= windowEnd)
    .sort((a, b) => a.ms - b.ms)
  const loc = locationLabel(location)
  const events = []
  for (const rule of THRESHOLDS) {
    let run = []
    const flush = () => {
      if (!run.length) return
      const first = run[0]
      const last = run[run.length - 1]
      const values = run.map(rule.measure).filter((n) => typeof n === 'number' && Number.isFinite(n))
      const peak = rule.type === '低温' ? Math.min(...values) : rule.type === '大雾' ? Math.min(...values) : Math.max(...values)
      const level = rule.level(peak)
      const intensity = rule.intensity(peak)
      const startsAt = toLocalIso(first.ms, timeZone)
      events.push({
        id: `threshold:${rule.type}:${startsAt}`,
        kind: 'threshold',
        official: false,
        source: 'open-meteo-threshold',
        type: rule.type,
        level,
        intensity,
        location: loc,
        city: location?.city ?? null,
        region: location?.region ?? null,
        country: location?.country ?? null,
        startsAt,
        startsAtKind: 'forecast',
        endsAt: toLocalIso(last.ms + 3600000, timeZone),
        localTime: formatLocalShort(first.ms, timeZone),
        hours: run.length,
        summary: `${rule.type}${level ? `（${level}）` : ''}：${intensity}`,
      })
      run = []
    }
    for (const slot of slots) {
      const hit = rule.hit(slot)
      if (!hit) {
        flush()
        continue
      }
      if (run.length) {
        const prev = run[run.length - 1]
        if (slot.ms - prev.ms > 3600000 * 1.5) flush()
      }
      run.push(slot)
    }
    flush()
  }
  return events.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
}

/** 合并官方预警与阈值事件：按「类型 + 开始时间」去重（先到先得，官方优先传入），按时间排序。 */
export function mergeExtremeEvents(...lists) {
  const seen = new Set()
  const out = []
  for (const list of lists) {
    for (const event of Array.isArray(list) ? list : []) {
      if (!event || typeof event !== 'object') continue
      const key = `${event.type ?? ''}|${event.startsAt ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(event)
    }
  }
  return out.sort((a, b) => (Date.parse(a.startsAt) || 0) - (Date.parse(b.startsAt) || 0))
}
