// 抖音创作者中心「数据总览」只读查询（2026-12-15 新增）。
//
// 真机只读诊断（2026-12-14，已登录 profile）确认：
//   · 页面：https://creator.douyin.com/creator-micro/data-center/operation
//   · 概览接口：/aweme/janus/creator/data/overview/all/?last_days_type=N
//       N=1 → 7 天；N=2 → 15 天；N=3/4/…/90 → 30 天（封顶 30）。
//       在已登录的创作者中心页面里，同源 fetch 不带 a_bogus 也能拿 200 + 真数据；
//       每个指标一个 { current_count, last_period_incr, option_list:[{date,count}] }。
//   · 作品列表：/web/api/creator/item/list?count=..&fields=visibility,metrics,review&
//       status_list[]=102&status_list[]=143&start_time=<ms>&end_time=<ms>&need_long_article=true
//       同样可无签名同源 fetch；items[].metrics 里有 view_count/like_count/comment_count/
//       share_count/favorite_count/subscribe_count…（是作品累计值，按发布时间筛）。
//
// 纪律：**只在被主动调用时**去取（没有定时器、没有轮询、没有推送）；
// 缺的字段写 null，不编。每日「收藏」在 overview 接口里没有 → favoriteCount: null；
// 作品维度的 favoriteCount 是真的（有作品时），并在 note 里写清两者口径不同。
import { STATS } from './selectors.js'

/** 接口里每天都有、但页面口径先不硬命名的额外字段（照实保留）。 */
export const STATS_METRIC_FIELDS = Object.values(STATS.fields)

/** 跨天可相加的流式指标（fansCount 是存量，不能加）。 */
const SUM_FIELDS = [
  'playCount',
  'likeCount',
  'commentCount',
  'shareCount',
  'favoriteCount',
  'newFansCount',
  'cancelFansCount',
  'netFansCount',
  'profileVisitCount',
  'accountSearchCount',
  'postSearchCount',
  'musicCreateCount',
]

const SHANGHAI_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** 某个毫秒时刻的上海日期 `YYYY-MM-DD`（不依赖宿主时区）。 */
export function shanghaiDateOf(at) {
  return SHANGHAI_DATE.format(new Date(Number(at)))
}

/** 严格的 `YYYY-MM-DD` 且是真实存在的日期（2026-02-30 不算）。 */
export function isIsoDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''))
  if (!m) return false
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31) return false
  const t = new Date(Date.UTC(y, mo - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** to 缺省时就是当天（上海）——只用于默认展示，不用于伪造数据。 */
function todayShanghai() {
  return shanghaiDateOf(Date.now())
}

/**
 * 参数校验（**不碰浏览器**）。date 与 from/to 互斥；from/to 必须成对。
 * 返回 `{ok:true, mode:'date'|'range'|'default', ...}` 或 `{ok:false, reason, 说}`。
 */
export function validateStatsOptions(options = {}) {
  const date = String(options.date ?? '').trim()
  const from = String(options.from ?? '').trim()
  const to = String(options.to ?? '').trim()
  if (date && (from || to)) {
    return { ok: false, reason: 'bad-request', 说: 'date 和 from/to 只能给一种，不要混着写。' }
  }
  if (date) {
    if (!isIsoDate(date)) {
      return { ok: false, reason: 'bad-date', date, 说: `date 要是真实的 YYYY-MM-DD 日期（收到「${date}」）。` }
    }
    return { ok: true, mode: 'date', date, from: date, to: date }
  }
  if (from || to) {
    if (!from || !to) {
      return { ok: false, reason: 'bad-range', from, to, 说: 'from/to 要成对给：两个都写（或都不写，默认最近 7 天）。' }
    }
    if (!isIsoDate(from) || !isIsoDate(to)) {
      return { ok: false, reason: 'bad-date', from, to, 说: 'from/to 要是真实的 YYYY-MM-DD 日期。' }
    }
    if (from > to) {
      return { ok: false, reason: 'bad-range', from, to, 说: `from（${from}）不能晚于 to（${to}）。` }
    }
    return { ok: true, mode: 'range', from, to }
  }
  return { ok: true, mode: 'default', from: '', to: '' }
}

/** 把接口里的计数字符串转成数字；不是数字就 null（不拿 '-' 当 0）。 */
function toCount(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function optionMap(metric) {
  const map = new Map()
  const list = Array.isArray(metric?.option_list) ? metric.option_list : []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const date = String(row.date ?? '')
    if (!isIsoDate(date)) continue
    map.set(date, toCount(row.count))
  }
  return map
}

/**
 * 把 `/aweme/janus/creator/data/overview/all/` 的 JSON 投影成「按日期」的返回体。
 * 纯函数（离线可测）。`options` 是 validateStatsOptions 的结果形状。
 */
export function projectOverview(payload, options = { mode: 'default' }) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'stats-bad-payload', 说: '创作者中心概览接口返回的不是对象，没法读。' }
  }
  if (Number(payload.status_code ?? 0) !== 0) {
    return {
      ok: false,
      reason: 'stats-api-error',
      code: payload.status_code,
      apiMessage: String(payload.status_msg ?? ''),
      说: `创作者中心概览接口返回失败（status_code=${payload.status_code}）。先确认登录态，再试一次。`,
    }
  }
  const data = payload.data
  if (!data || typeof data !== 'object') {
    return { ok: false, reason: 'stats-bad-payload', 说: '创作者中心概览接口没有 data，读不到页面上的真实数据。' }
  }
  // 日序列以 play（播放量）的 option_list 为准（真机：30 天时它正好 30 个日期、升序）。
  const baseMetric = data.play && Array.isArray(data.play.option_list) && data.play.option_list.length ? data.play : null
  const fallback = Object.values(data).find((m) => Array.isArray(m?.option_list) && m.option_list.length)
  const baseList = (baseMetric ?? fallback)?.option_list ?? []
  const dates = [...new Set(baseList.map((row) => String(row?.date ?? '')).filter(isIsoDate))].sort()
  if (!dates.length) {
    return { ok: false, reason: 'stats-empty', 说: '创作者中心概览接口的 option_list 里没有任何日期（可能账号还没有数据或接口改版）。' }
  }
  const maps = {}
  for (const key of Object.keys(STATS.fields)) maps[key] = optionMap(data[key])

  const availableFrom = dates[0]
  const availableTo = dates[dates.length - 1]
  const mode = options.mode ?? 'default'
  let wanted = []
  let requested = { mode }
  let missingDates = []
  if (mode === 'date') {
    requested = { mode, date: options.date }
    if (!dates.includes(options.date)) {
      return {
        ok: false,
        reason: 'date-not-covered',
        date: options.date,
        available: { from: availableFrom, to: availableTo, days: dates.length },
        说: `创作者中心概览接口目前只覆盖 ${availableFrom} ~ ${availableTo}（最近 ${dates.length} 天），没有 ${options.date} 这一天；没编数据。`,
      }
    }
    wanted = [options.date]
  } else if (mode === 'range') {
    requested = { mode, from: options.from, to: options.to }
    wanted = dates.filter((d) => d >= options.from && d <= options.to)
    if (!wanted.length) {
      return {
        ok: false,
        reason: 'date-not-covered',
        requested,
        available: { from: availableFrom, to: availableTo, days: dates.length },
        说: `要的范围 ${options.from} ~ ${options.to} 和接口覆盖的 ${availableFrom} ~ ${availableTo} 没有交集；没编数据。`,
      }
    }
    // 范围内接口没有的日期如实列出（不补 0）。
    const have = new Set(dates)
    const cursor = new Date(`${options.from}T00:00:00Z`)
    const end = new Date(`${options.to}T00:00:00Z`)
    for (let i = 0; i < 400 && cursor <= end; i++, cursor.setUTCDate(cursor.getUTCDate() + 1)) {
      const d = cursor.toISOString().slice(0, 10)
      if (!have.has(d)) missingDates.push(d)
    }
  } else {
    wanted = dates.slice(-Math.min(7, dates.length))
    requested = { mode: 'default', note: '没给日期时默认最近 7 天' }
  }

  const days = wanted.map((date) => {
    const row = { date }
    for (const [apiKey, field] of Object.entries(STATS.fields)) {
      row[field] = maps[apiKey].has(date) ? maps[apiKey].get(date) : null
    }
    row.favoriteCount = null // overview 接口没有按日收藏字段（不编）
    row.netFansCount =
      row.newFansCount !== null && row.cancelFansCount !== null ? row.newFansCount - row.cancelFansCount : null
    return row
  })

  const totals = {}
  for (const field of SUM_FIELDS) {
    const values = days.map((row) => row[field])
    totals[field] = values.length && values.every((v) => v !== null) ? values.reduce((a, b) => a + b, 0) : null
  }

  const partial = mode === 'range' ? missingDates.length > 0 : false
  return {
    ok: true,
    readOnly: true,
    mode,
    requested,
    range: { from: wanted[0], to: wanted[wanted.length - 1], days: wanted.length },
    available: { from: availableFrom, to: availableTo, days: dates.length },
    partial,
    missingDates,
    days,
    totals,
    fieldMap: { ...STATS.fields, favoriteCount: null },
    notes: [
      `数据来自创作者中心「数据中心 / 数据总览」接口（overview/all，最近 ${dates.length} 天窗口）。`,
      '每日 favoriteCount（收藏）在概览接口里没有，按口径给 null；作品累计收藏看 works[].favoriteCount。',
      '日期按 Asia/Shanghai；创作者中心的数据通常在次日更新。',
      ...(partial ? [`范围内有 ${missingDates.length} 天不在接口返回里（missingDates），没有补 0。`] : []),
    ],
  }
}

/** 作品列表接口的 metrics 里的真实字段 → 输出字段（仅列页面能对得上的）。 */
export function projectWork(item) {
  const metrics = item?.metrics && typeof item.metrics === 'object' ? item.metrics : {}
  const createTime = toCount(item?.create_time)
  return {
    awemeId: String(item?.id ?? ''),
    title: String(item?.description ?? '').slice(0, 300),
    createTime,
    createDate: createTime === null ? null : shanghaiDateOf(createTime * 1000),
    visibility: item?.visibility ?? null,
    viewCount: toCount(metrics.view_count),
    likeCount: toCount(metrics.like_count),
    commentCount: toCount(metrics.comment_count),
    shareCount: toCount(metrics.share_count),
    favoriteCount: toCount(metrics.favorite_count),
    subscribeCount: toCount(metrics.subscribe_count),
    unsubscribeCount: toCount(metrics.unsubscribe_count),
    homepageVisitCount: toCount(metrics.homepage_visit_count),
    metrics, // 原样保留接口里的所有 metrics（字符串值）
  }
}

/**
 * 作品列表接口的 `id` 在响应文本里可能是**不带引号的 19 位整数**
 * （2026-12-15 真机抓到 `"id":7719139432833600795`）——`JSON.parse` 直接吃会按
 * IEEE754 双精度丢精度（变成 ...1000）。把 `"id":<16+ 位数字>` 先改成字符串再 parse。
 */
export function parseWorkListText(text) {
  const safe = String(text ?? '').replace(/("id"\s*:\s*)(\d{16,})/g, '$1"$2"')
  return JSON.parse(safe)
}

/** 把作品列表响应投影成按发布时间落在 [from,to] 的作品数组。 */
export function projectWorks(payload, range = {}) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'works-bad-payload', 说: '作品列表接口返回的不是对象。' }
  }
  const code = payload.BaseResp?.StatusCode ?? payload.status_code ?? 0
  if (Number(code) !== 0) {
    return { ok: false, reason: 'works-api-error', code, apiMessage: String(payload.status_msg ?? '') }
  }
  const items = Array.isArray(payload.items) ? payload.items : []
  const from = String(range.from ?? '')
  const to = String(range.to ?? '')
  const projected = items.map(projectWork).filter((w) => {
    if (!w.createDate) return false
    if (from && w.createDate < from) return false
    if (to && w.createDate > to) return false
    return true
  })
  return {
    ok: true,
    items: projected,
    total: Number(payload.total ?? items.length) || 0,
    hasMore: payload.has_more === true || payload.has_more === 1,
  }
}

/**
 * 只读查询：主动调用一次 → 打开创作者中心数据页 → 同源 fetch 概览（+ 作品列表）。
 * 没有定时器、没有轮询、不收据、不过写闸。
 */
export async function readCreatorStats(page, options = {}, helpers = {}) {
  const { logger } = helpers
  const valid = validateStatsOptions(options)
  if (!valid.ok) return valid

  let navError = ''
  try {
    await page.goto(STATS.pageUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
  } catch (error) {
    navError = String(error?.message ?? error)
  }
  if (navError) {
    return { ok: false, reason: 'nav-failed', 说: `打不开创作者中心数据页：${navError.split('\n')[0].slice(0, 160)}` }
  }
  await page.waitForTimeout(3500)

  let pageUrl = ''
  try {
    pageUrl = String(page.url() ?? '')
  } catch {
    pageUrl = ''
  }
  let bodyHead = ''
  try {
    bodyHead = await page.evaluate(() => String(document.body?.innerText ?? '').slice(0, 4000))
  } catch {
    bodyHead = ''
  }
  if (/登录|扫码/.test(bodyHead) && /passport|login/i.test(pageUrl)) {
    return {
      ok: false,
      reason: 'need-login',
      pageUrl,
      说: '创作者中心的登录态不在这个浏览器 profile 里（被带到登录页了）。先在创作者中心登录，再查数据。',
    }
  }

  let first
  try {
    first = await page.evaluate(async (url) => {
      try {
        const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } })
        const text = await res.text()
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
        return { status: res.status, json, bytes: text.length, ...(json ? {} : { head: text.slice(0, 200) }) }
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
    }, STATS.overviewUrl)
  } catch (error) {
    return { ok: false, reason: 'stats-fetch-failed', 说: `在创作者中心页面里取概览数据失败：${String(error?.message ?? error).slice(0, 200)}` }
  }
  if (!first || first.error) {
    return { ok: false, reason: 'stats-fetch-failed', 说: `创作者中心概览 fetch 失败：${String(first?.error ?? 'unknown').slice(0, 200)}` }
  }
  if (!first.json) {
    const head = String(first.head ?? '')
    if (/登录|passport|login/i.test(head)) {
      return { ok: false, reason: 'need-login', 说: '创作者中心概览接口返回了登录相关的内容（登录态失效），没有拿到数据。' }
    }
    return { ok: false, reason: 'stats-bad-json', status: first.status, head, 说: '创作者中心概览接口返回的不是 JSON（可能被验证/限流或页面改版），没编数据。' }
  }
  const projected = projectOverview(first.json, valid)
  if (!projected.ok) return projected

  // 作品列表（同范围按发布时间筛）——主要用于给出真实的「收藏」等作品累计指标。
  let works = null
  let worksError = ''
  try {
    const fromMs = Date.parse(`${projected.range.from}T00:00:00+08:00`)
    const toMs = Date.parse(`${projected.range.to}T23:59:59.999+08:00`)
    const params = new URLSearchParams({
      count: '20',
      fields: 'visibility,metrics,review',
      need_long_article: 'true',
      start_time: String(fromMs),
      end_time: String(toMs),
    })
    params.append('status_list[]', '102')
    params.append('status_list[]', '143')
    const itemsUrl = `${STATS.itemsUrl}?${params.toString()}`
    const second = await page.evaluate(async (url) => {
      try {
        const res = await fetch(url, { credentials: 'include', headers: { accept: 'application/json' } })
        const text = await res.text()
        try {
          // 响应文本里的 "id" 可能是 19 位裸整数（真机实测），先加引号保住精度再 parse。
          const safe = text.replace(/("id"\s*:\s*)(\d{16,})/g, '$1"$2"')
          return { status: res.status, json: JSON.parse(safe) }
        } catch {
          return { status: res.status, json: null, head: text.slice(0, 200) }
        }
      } catch (error) {
        return { error: String(error?.message ?? error) }
      }
    }, itemsUrl)
    if (second?.json) {
      const w = projectWorks(second.json, projected.range)
      if (w.ok) works = w
      else worksError = `${w.reason}${w.code !== undefined ? ` code=${w.code}` : ''}`
    } else {
      worksError = second?.error ? String(second.error).slice(0, 200) : `bad-json status=${second?.status ?? '?'}`
    }
  } catch (error) {
    worksError = String(error?.message ?? error).slice(0, 200)
  }
  if (worksError) logger?.warn?.(`抖音数据查询：作品列表没取到（${worksError}）；按日概览仍然返回`) 

  return {
    ...projected,
    pageUrl: pageUrl || STATS.pageUrl,
    works: works ? works.items : null,
    worksTotal: works ? works.total : null,
    worksPartial: works ? works.hasMore : null,
    ...(worksError ? { worksError } : {}),
    ...(works ? { worksNote: 'works 是作品列表接口的累计指标（viewCount/likeCount/commentCount/shareCount/favoriteCount…），按作品发布时间落在查询范围内筛出；和 days 的按日口径不同。' } : {}),
    source: {
      page: STATS.pageUrl,
      overviewApi: '/aweme/janus/creator/data/overview/all/?last_days_type=3',
      itemsApi: '/web/api/creator/item/list',
      fetchedAt: new Date().toISOString(),
      today: todayShanghai(),
    },
  }
}
