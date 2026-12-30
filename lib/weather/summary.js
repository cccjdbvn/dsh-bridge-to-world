// weather · 7:00 / 18:00 唤醒摘要（纯函数）+ 唤醒消息的 source。
//
// 只含非空栏；日期不匹配 / 缺该时段整点 → 返回 null（调用方跳过注入并记日志），
// 绝不用旧日期数据或空值拼出「看起来像预报」的内容。

import { addDays, formatLocalShort, localParts } from './schedule.js'
import { fmtNum, summarizePeriod } from './analyze.js'

/**
 * 唤醒消息的 producer-owned source：不是桥的 `plugin:dsh-bridge-to-world`，
 * 不是 `kind:'user'`（不带 bridgeInput/identity），也不是已废弃的 `kind:'plugin'`；
 * form:'notice' + summary 让它按「一次性上下文通知」呈现。
 */
export const WEATHER_SOURCE_KIND = 'plugin:dsh-bridge-to-world-weather'

export function weatherMessageSource(summary) {
  const text = String(summary ?? '天气播报').replace(/\s+/g, ' ').trim() || '天气播报'
  return {
    kind: WEATHER_SOURCE_KIND,
    form: 'notice',
    summary: text.length > 120 ? `${text.slice(0, 119)}…` : text,
  }
}

/** 事件在注入时是否仍然相关（阈值事件：预计开始落在 now..+72h；官方：发布至今 ≤24h 或未来 72h）。 */
export function extremeRelevant(event, nowMs) {
  if (!event || typeof event !== 'object') return false
  const start = Date.parse(event.startsAt)
  if (!Number.isFinite(start)) return false
  if (event.official === true) {
    const issued = Date.parse(event.issuedAt ?? event.startsAt)
    if (!Number.isFinite(issued)) return false
    return issued >= nowMs - 24 * 3600000 && issued <= nowMs + 72 * 3600000
  }
  return start >= nowMs && start <= nowMs + 72 * 3600000
}

/** 单条极端天气 → 摘要行（带所在地、时间、级别/强度、来源；官方与阈值分别措辞）。 */
export function formatExtremeEvent(event, timeZone = 'Asia/Shanghai') {
  const when = formatLocalShort(Date.parse(event.startsAt), timeZone)
  const label = event.startsAtKind === 'issued' ? '发布' : '预计开始'
  const loc = event.location || '所在地'
  if (event.official === true) {
    const title = event.title || `${event.type ?? '气象预警'}${event.level ? `${event.level}预警` : ''}`
    return `- ${title} · 所在地 ${loc} · ${label} ${when} · 级别 ${event.level ? `${event.level}预警` : '官方预警'} · nmc.cn 官方`
  }
  const level = event.level ? `（${event.level}）` : ''
  return `- ${event.type ?? '极端天气'}${level} · 所在地 ${loc} · ${label} ${when} · 强度：${event.intensity ?? '见预报'} · Open-Meteo 阈值`
}

function hasAllHours(day, from, to) {
  const set = new Set((Array.isArray(day?.hourly) ? day.hourly : []).map((h) => h?.hour))
  for (let h = from; h <= to; h += 1) if (!set.has(h)) return false
  return true
}

function hoursOfDay(day) {
  return (Array.isArray(day?.hourly) ? day.hourly : [])
    .filter((h) => h && typeof h === 'object')
    .slice()
    .sort((a, b) => (a.hour ?? 99) - (b.hour ?? 99))
}

const rangeText = (period) =>
  `最高 ${fmtNum(period.max)}℃ / 最低 ${fmtNum(period.min)}℃；${period.text}`

/**
 * 构造 7:00 / 18:00 的唤醒摘要。
 * @returns {{slot:string, date:string, text:string, summary:string}|null}
 */
export function buildWakeSummary(state, slot, nowMs, { timeZone = 'Asia/Shanghai' } = {}) {
  if (!state || typeof state !== 'object' || !Array.isArray(state.days)) return null
  const now = localParts(nowMs, timeZone)
  const todayDate = now.date
  // 状态必须是「今天」生成的：否则 days[0] 其实是昨天，changes 的“今天/明天”口径也错位。
  const anchorDate = typeof state.localDate === 'string' && state.localDate ? state.localDate : state.days[0]?.date
  if (anchorDate !== todayDate) return null
  const today = state.days.find((d) => d?.date === todayDate)
  if (!today) return null
  const tomorrowDate = addDays(todayDate, 1)
  const tomorrow = state.days.find((d) => d?.date === tomorrowDate)
  // 头部/摘要显示到区县（location.displayName，如「南京市栖霞区」）；旧状态没有该字段时退到城市。
  const city = state.location?.displayName || state.location?.city ? String(state.location.displayName || state.location.city) : '所在地'
  const activeExtreme = (Array.isArray(state.extreme) ? state.extreme : []).filter((e) => extremeRelevant(e, nowMs))
  const extremeLines = activeExtreme.length
    ? ['极端天气（未来 72 小时）：', ...activeExtreme.map((e) => formatExtremeEvent(e, timeZone))]
    : []

  if (slot === '07:00') {
    if (!hasAllHours(today, 7, 17)) return null
    const dayPeriod = summarizePeriod(hoursOfDay(today).filter((h) => h.hour >= 7 && h.hour < 18))
    if (!dayPeriod || dayPeriod.hours !== 11) return null
    const lines = [
      `[天气播报 · ${todayDate} 07:00 · ${city}]`,
      `今天白天（07:00–18:00）：${rangeText(dayPeriod)}`,
    ]
    if (extremeLines.length) lines.push(...extremeLines)
    const change = state.changes?.todayVsYesterday?.summary
    if (typeof change === 'string' && change.trim()) lines.push(`今天 vs 昨天：${change.trim()}`)
    return {
      slot,
      date: todayDate,
      text: lines.join('\n'),
      summary: weatherMessageSource(`天气播报：${city} ${todayDate} 07:00`).summary,
    }
  }

  if (slot === '18:00') {
    if (!tomorrow) return null
    if (!hasAllHours(today, 18, 23) || !hasAllHours(tomorrow, 0, 6) || !hasAllHours(tomorrow, 7, 17)) return null
    const nightPeriod = summarizePeriod([
      ...hoursOfDay(today).filter((h) => h.hour >= 18),
      ...hoursOfDay(tomorrow).filter((h) => h.hour < 7),
    ])
    const tomorrowDayPeriod = summarizePeriod(hoursOfDay(tomorrow).filter((h) => h.hour >= 7 && h.hour < 18))
    if (!nightPeriod || nightPeriod.hours !== 13 || !tomorrowDayPeriod || tomorrowDayPeriod.hours !== 11) return null
    const lines = [
      `[天气播报 · ${todayDate} 18:00 · ${city}]`,
      `今天夜间（18:00–次日 07:00）：${rangeText(nightPeriod)}`,
      `明天白天（07:00–18:00）：${rangeText(tomorrowDayPeriod)}`,
    ]
    if (extremeLines.length) lines.push(...extremeLines)
    const change = state.changes?.tomorrowVsToday?.summary
    if (typeof change === 'string' && change.trim()) lines.push(`明天 vs 今天：${change.trim()}`)
    return {
      slot,
      date: todayDate,
      text: lines.join('\n'),
      summary: weatherMessageSource(`天气播报：${city} ${todayDate} 18:00`).summary,
    }
  }

  return null
}
