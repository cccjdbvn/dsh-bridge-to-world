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

// ── 注入播报（精简口径，只给 7:00 / 18:00 唤醒的正文用）──────────────────────
// 状态与 bridge-weather 工具返回仍是详细口径（period.text / changes.summary / extreme 等不动），
// 这里只在注入时换一种更短的呈现。官方预警、阈值事件、风、升降温都由状态里的既有字段派生。

/** 国家大风预警蓝色线：平均风 ≥6 级，或阵风 ≥7 级，才在该时段末尾写风。 */
const WIND_WARNING_MIN_SCALE = 6
const WIND_WARNING_MIN_GUST = 7

function windReachesWarning(period) {
  const wind = Number(period?.maxWindScale)
  const gust = Number(period?.maxGustScale)
  return (
    (Number.isFinite(wind) && wind >= WIND_WARNING_MIN_SCALE) ||
    (Number.isFinite(gust) && gust >= WIND_WARNING_MIN_GUST)
  )
}

/**
 * 一个时段的注入文本：`<标签>：{min}℃—{max}℃；{weather}`（min 在前、max 在后）。
 * 只有该时段达到大风预警蓝色线才在末尾追加 `，{windText}`；weather 只用短天气短语。
 */
function periodLine(period, label) {
  const weather = typeof period.weather === 'string' && period.weather ? period.weather : '未知天气'
  const base = `${label}：${fmtNum(period.min)}℃—${fmtNum(period.max)}℃；${weather}`
  const windText = typeof period.windText === 'string' ? period.windText.trim() : ''
  if (windText && windReachesWarning(period)) return `${base}，${windText}`
  return base
}

/** 官方预警名称：type + level + '预警'；type 已含「预警」不重复；缺 type/level 时从 title 提取兜底。 */
function officialAlertName(event) {
  if (!event || typeof event !== 'object') return ''
  const title = typeof event.title === 'string' ? event.title.trim() : ''
  let type = typeof event.type === 'string' ? event.type.trim() : ''
  let level = typeof event.level === 'string' ? event.level.trim() : ''
  // 事件自己带的 type 已含「预警」→ 不再拼第二个「预警」；有 level 且 type 未含它时插到「预警」前。
  if (type && type.includes('预警')) {
    if (!level || type.includes(level)) return type
    if (/预警$/.test(type)) return `${type.slice(0, -2)}${level}预警`
    return type
  }
  if (!type || !level) {
    const m = /发布(.+?)(蓝色|黄色|橙色|红色)?预警/.exec(title) ?? /(.+?)(蓝色|黄色|橙色|红色)?预警/.exec(title)
    if (m) {
      const fromTitleType = typeof m[1] === 'string' ? m[1].trim() : ''
      if (!type && fromTitleType) type = fromTitleType
      if (!level && m[2]) level = m[2]
    }
  }
  if (!type) return '气象预警'
  return `${type}${level}预警`
}

/** 官方预警行（只列 nmc 官方、仍活跃的事件；名称去重保序）；没有则不出现。 */
function officialAlertLine(extreme, nowMs) {
  const names = []
  const seen = new Set()
  for (const event of Array.isArray(extreme) ? extreme : []) {
    if (!event || event.official !== true) continue // 阈值推导事件（official:false / kind:'threshold'）不进注入
    if (!extremeRelevant(event, nowMs)) continue
    const name = officialAlertName(event)
    if (!name || seen.has(name)) continue
    seen.add(name)
    names.push(name)
  }
  return names.length ? `天气预警：${names.join('、')}` : ''
}

/**
 * 升降温行：`<主体>有明显升温 X℃` / `<主体>有明显降温 X℃`；同方向取 magnitude 较大者；
 * 两个方向都显著时主体只写一次，方向短语用「、」连接。不显著 / 无内容返回空串。
 */
function changeLine(change, subject) {
  if (!change || typeof change !== 'object' || change.significant !== true) return ''
  const largest = (direction) => {
    let best = null
    for (const item of [change.max, change.min]) {
      if (!item || typeof item !== 'object' || item.direction !== direction) continue
      const raw =
        item.magnitude === null || item.magnitude === undefined
          ? Math.abs(Number(item.diff))
          : Number(item.magnitude)
      if (!Number.isFinite(raw) || raw <= 0) continue
      if (best === null || raw > best) best = raw
    }
    return best
  }
  const up = largest('up')
  const down = largest('down')
  // 主体（今天 / 明天）只写一次：单方向写「<主体>有明显升温/降温 X℃」；
  // 两个方向都显著时写「<主体>有明显升温 X℃、明显降温 Y℃」（第二段不再带「有」）。
  if (up !== null && down !== null) return `${subject}有明显升温 ${fmtNum(up)}℃、明显降温 ${fmtNum(down)}℃`
  if (up !== null) return `${subject}有明显升温 ${fmtNum(up)}℃`
  if (down !== null) return `${subject}有明显降温 ${fmtNum(down)}℃`
  return ''
}

/**
 * 构造 7:00 / 18:00 的唤醒摘要。
 * 正文行顺序：标题 → 温度段（7:00 一段 / 18:00 两段）→ 天气预警行（如有）→ 升降温行（如有）。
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
  const title = `[天气播报 · ${todayDate} · ${city}]`
  const alertLine = officialAlertLine(state.extreme, nowMs)

  if (slot === '07:00') {
    if (!hasAllHours(today, 7, 17)) return null
    const dayPeriod = summarizePeriod(hoursOfDay(today).filter((h) => h.hour >= 7 && h.hour < 18))
    if (!dayPeriod || dayPeriod.hours !== 11) return null
    const lines = [title, periodLine(dayPeriod, '今天白天')]
    if (alertLine) lines.push(alertLine)
    const change = changeLine(state.changes?.todayVsYesterday, '今天')
    if (change) lines.push(change)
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
      title,
      periodLine(nightPeriod, '今天夜间'),
      periodLine(tomorrowDayPeriod, '明天白天'),
    ]
    if (alertLine) lines.push(alertLine)
    const change = changeLine(state.changes?.tomorrowVsToday, '明天')
    if (change) lines.push(change)
    return {
      slot,
      date: todayDate,
      text: lines.join('\n'),
      summary: weatherMessageSource(`天气播报：${city} ${todayDate} 18:00`).summary,
    }
  }

  return null
}
