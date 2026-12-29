// weather · 本地时间 / 定时边界（纯函数，无 IO）。
//
// 时区固定 Asia/Shanghai（与三天自然日、07:00–18:00 分段一致）。整点/唤醒
// 都按“本地墙钟”算下一次，不依赖进程启动时刻，也不会被手动/工具更新复位。

const pad2 = (n) => String(n).padStart(2, '0')
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const formatters = new Map()

function formatterFor(timeZone) {
  let f = formatters.get(timeZone)
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
    formatters.set(timeZone, f)
  }
  return f
}

/** YYYY-MM-DD 加 n 天（纯日历，不涉及时区）。 */
export function addDays(dateStr, n) {
  const [y, m, d] = String(dateStr).split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`
}

/** YYYY-MM-DD → 周一…周日。 */
export function weekdayZh(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  if (Number.isNaN(t.getTime())) return ''
  return WEEKDAYS[t.getUTCDay()]
}

/** 某时刻在指定时区的本地墙钟字段。 */
export function localParts(nowMs, timeZone = 'Asia/Shanghai') {
  const t = Number(nowMs)
  const ms = ((Math.round(t) % 1000) + 1000) % 1000
  const map = {}
  for (const part of formatterFor(timeZone).formatToParts(new Date(t))) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  const year = Number(map.year)
  const month = Number(map.month)
  const day = Number(map.day)
  const hour = Number(map.hour === '24' ? '0' : map.hour)
  const minute = Number(map.minute)
  const second = Number(map.second)
  const date = `${year}-${pad2(month)}-${pad2(day)}`
  return { year, month, day, hour, minute, second, ms, date, time: `${pad2(hour)}:${pad2(minute)}`, weekday: weekdayZh(date) }
}

/** 该时刻在指定时区的 UTC 偏移毫秒（东八区 = +28800000）。 */
export function timeZoneOffsetMs(nowMs, timeZone = 'Asia/Shanghai') {
  const p = localParts(nowMs, timeZone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(Number(nowMs) / 1000) * 1000
}

/** 本地墙钟字符串（YYYY-MM-DDTHH:mm[:ss]）→ epoch 毫秒。 */
export function localDateTimeToMs(local, timeZone = 'Asia/Shanghai') {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(String(local ?? '').trim())
  if (!m) throw new Error(`无效的本地时间：${local}`)
  const fraction = m[7] ? Number(String(m[7]).padEnd(3, '0')) : 0
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? '0'), fraction)
  return guess - timeZoneOffsetMs(guess, timeZone)
}

/** epoch → 带偏移的 ISO 本地时间（如 2026-12-30T03:00:00+08:00）。 */
export function toLocalIso(nowMs, timeZone = 'Asia/Shanghai') {
  const p = localParts(nowMs, timeZone)
  const offset = timeZoneOffsetMs(nowMs, timeZone)
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  const oh = Math.floor(abs / 3600000)
  const om = Math.floor((abs % 3600000) / 60000)
  return `${p.date}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${sign}${pad2(oh)}:${pad2(om)}`
}

/** epoch → 「MM-DD HH:mm」（摘要里显示用，本地时区）。 */
export function formatLocalShort(nowMs, timeZone = 'Asia/Shanghai') {
  const p = localParts(nowMs, timeZone)
  return `${p.date.slice(5)} ${p.time}`
}

/** 距离下一个本地整点（xx:00:00.000）的毫秒数。正好在整点 → 3600000。 */
export function msUntilNextLocalHour(nowMs, timeZone = 'Asia/Shanghai') {
  const p = localParts(nowMs, timeZone)
  const rem = ((60 - p.minute) * 60 - p.second) * 1000 - p.ms
  return rem > 0 ? rem : 3600000
}

/** 距离下一个本地 HH:mm:00.000 的毫秒数（严格在未来；正好到点 → 次日）。 */
export function msUntilLocalTime(nowMs, hhmm, timeZone = 'Asia/Shanghai') {
  const m = /^(\d{2}):(\d{2})$/.exec(String(hhmm ?? ''))
  if (!m) throw new Error(`无效的本地时刻：${hhmm}`)
  const p = localParts(nowMs, timeZone)
  const target = (date) => localDateTimeToMs(`${date}T${m[1]}:${m[2]}:00`, timeZone)
  let at = target(p.date)
  if (at <= nowMs) at = target(addDays(p.date, 1))
  return at - nowMs
}
