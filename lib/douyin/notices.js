// 互动消息（谁评论我 / 谁 @ 我 / 谁回复我 / 关注 / 点赞）—— S-18。
//
// 只读，**不点进任何一条**（点进去要开视频、开评论，是 action=comments 的活）。
// 两条路：
//   ① 接口路：站在 www.douyin.com 页面里 `fetch('/aweme/v1/web/notice/...')`，
//      同源、自动带 cookie，**不调任何签名函数**（N6）。列表字段是 `notice_list_v2`，
//      `group` 与 `notice_group` 必须成对给（只给一个 status_code=5），
//      每读一组停 1.2 秒（studio lib/api.mjs:200-239 的三条实测）；
//   ② DOM 兜底：点 `[data-e2e="notice-entry"]` 开面板，读行，按关键字分类。
//
// 三条纪律：
//   · `is_mark_read` 永远给 `'0'` —— **绝不**把通知标已读（unreadOnly:false 也不标）；
//   · 拿不到就报失败，**不返回空数组冒充成功**；
//   · 类型码会扩：查不到就写 `type_<n>`，不猜。
import { NOTICE_KEYWORDS, NOTICE_TYPE_NAMES } from './selectors.js'
import { closePanel, openPanel, readPanelRows } from './panels.js'

/** 组默认四组（studio 的默认值）。一次最多 4 组，别把接口打急了。 */
const DEFAULT_GROUPS = [700, 960, 401, 601]
const MAX_GROUPS = 4
const GROUP_GAP_MS = 1200

/** `type` 参数 → 类型码白名单；`all` 不过滤。 */
const TYPE_FILTERS = {
  all: null,
  comment: [35],
  at: [45, 46],
  reply: [31, 32],
  follow: [33],
  like: [34, 41],
}

/** 页内 fetch 用的固定参数（照 studio 的 PRELUDE，改之前先想清楚为什么）。 */
const API_COMMON = {
  device_platform: 'webapp',
  aid: '6383',
  channel: 'channel_pc_web',
  pc_client_type: '1',
  version_code: '190500',
  version_name: '19.5.0',
  cookie_enabled: 'true',
  screen_width: '1920',
  screen_height: '1080',
  browser_language: 'zh-CN',
  browser_platform: 'Win32',
  browser_name: 'Chrome',
  browser_version: '141.0.0.0',
  engine_name: 'Blink',
  engine_version: '141.0.0.0',
  os_name: 'Windows',
  os_version: '10',
  platform: 'PC',
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

/** `groups: '700,960'` → `[700, 960]`；不合法就回落默认四组。 */
export function parseGroups(value) {
  const text = String(value ?? '').trim()
  if (!text) return [...DEFAULT_GROUPS]
  const list = text
    .split(/[,，\s]+/)
    .map((part) => Number(part))
    .filter((n) => Number.isFinite(n) && n > 0)
  return list.length ? list.slice(0, MAX_GROUPS) : [...DEFAULT_GROUPS]
}

/**
 * 页内执行的接口读取（**不能引用模块里的任何变量**，playwright 只把函数源码送过去）。
 * 返回 `{ok, counts, warns, items, failedGroups}`。
 */
async function fetchNoticesInPage(args) {
  const { common, groups, perGroup } = args
  const qs = (dict) =>
    Object.keys(dict)
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(dict[key])}`)
      .join('&')
  const get = async (path) => {
    try {
      const res = await fetch(path, { credentials: 'include', headers: { accept: 'application/json' } })
      const text = await res.text()
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      return { http: res.status, json, head: String(text).slice(0, 160) }
    } catch (error) {
      return { http: 0, json: null, head: String((error && error.message) || error) }
    }
  }
  const TYPE = {
    31: '回复了评论',
    32: '回复了你的评论',
    33: '关注了你',
    34: '点赞了你的作品',
    35: '评论了你的作品',
    41: '点赞了你的评论',
    45: '@了你（评论区）',
    46: '@了你（作品）',
  }
  const counts = {}
  const warns = []
  const items = []
  const seen = {}
  let failedGroups = 0

  const countRes = await get(
    `/aweme/v1/web/notice/count/?${qs(Object.assign({}, common, { is_new_notice: '1', need_social_count: '1' }))}`,
  )
  if (countRes.json) {
    for (const row of countRes.json.notice_count || []) counts[String(row.group)] = Number(row.count || 0)
  } else {
    warns.push('未读概览没返回 JSON')
  }

  for (const group of groups) {
    const query = qs(
      Object.assign({}, common, {
        is_new_notice: '1',
        // 永远不标已读：这一行是 S-18 的硬纪律。
        is_mark_read: '0',
        count: String(perGroup),
        min_time: '0',
        group: String(group),
        notice_group: String(group),
      }),
    )
    const res = await get(`/aweme/v1/web/notice/?${query}`)
    if (!res.json) {
      failedGroups += 1
      warns.push(`group=${group} 没返回 JSON（http=${res.http}）`)
      await new Promise((resolve) => setTimeout(resolve, 1200))
      continue
    }
    if (res.json.status_code !== 0 && res.json.status_code !== null && res.json.status_code !== undefined) {
      warns.push(`group=${group} status_code=${res.json.status_code}`)
    }
    for (const it of res.json.notice_list_v2 || []) {
      if (!it || typeof it !== 'object') continue
      const nid = String(it.nid || '')
      if (nid && seen[nid]) continue
      if (nid) seen[nid] = 1
      const type = Number(it.type)
      const row = {
        type,
        typeName: TYPE[type] || `type_${type}`,
        nid,
        createTime: Number(it.create_time || 0),
        createDate: it.create_time
          ? new Date(it.create_time * 1000).toISOString().slice(0, 19).replace('T', ' ')
          : '',
        group: String(group),
      }
      const blocks = ['at', 'comment', 'digg', 'follow', 'fans', 'im', 'system']
      for (const key of blocks) {
        const block = it[key]
        if (!block || typeof block !== 'object') continue
        const from = block.user_info || block.from_user || {}
        let nickname = String(from.nickname || '')
        let uid = String(from.uid || '')
        const inner = block.comment && typeof block.comment === 'object' ? block.comment : null
        if (inner) {
          const innerUser = inner.user || {}
          if (innerUser.nickname) nickname = String(innerUser.nickname)
          if (innerUser.uid) uid = String(innerUser.uid)
          if (inner.cid) row.commentId = String(inner.cid)
          if (inner.text) row.text = String(inner.text).trim().slice(0, 200)
        }
        row.user = { nickname, uid }
        if (!row.text) row.text = String(block.content || '').trim().slice(0, 200)
        const schema = String(block.schema_url || '')
        if (schema.indexOf('aweme/detail/') >= 0) {
          row.awemeId = schema.split('aweme/detail/')[1].split('?')[0].split('&')[0]
          if (schema.indexOf('cid=') >= 0) row.commentId = row.commentId || schema.split('cid=')[1].split('&')[0]
        }
        if (block.aweme_id) row.awemeId = row.awemeId || String(block.aweme_id)
        if (block.aweme && block.aweme.aweme_id) {
          row.awemeId = row.awemeId || String(block.aweme.aweme_id)
          row.awemeDesc = String(block.aweme.desc || '').slice(0, 80)
        }
        if (block.parent_id) row.rootCommentId = String(block.parent_id)
        break
      }
      // studio 实测：type 31 的 parent_id 可能等于 aweme_id（不是评论 cid），撞上就丢。
      if (row.rootCommentId && row.awemeId && row.rootCommentId === row.awemeId) delete row.rootCommentId
      items.push(row)
    }
    await new Promise((resolve) => setTimeout(resolve, 1200))
  }

  return { ok: true, counts, warns, items, failedGroups }
}

/** 把面板读到的行按关键字分类（DOM 兜底）。 */
function classifyDomRows(lines) {
  const items = []
  for (const rows of lines) {
    if (!Array.isArray(rows) || !rows.length) continue
    const text = rows.join(' ').slice(0, 400)
    const hit = NOTICE_KEYWORDS.find((entry) => entry.words.some((word) => text.includes(word)))
    const type = hit ? hit.type : 0
    const nickname = rows.length > 1 ? rows[0] : ''
    const body = rows.length > 1 ? rows.slice(1).join(' ') : rows[0]
    items.push({
      type,
      typeName: NOTICE_TYPE_NAMES[type] || (type ? `type_${type}` : '未知类型'),
      nid: '',
      user: { nickname: nickname.slice(0, 40), uid: '' },
      text: body.slice(0, 200),
      group: '',
      via: 'dom',
    })
  }
  return items
}

/**
 * 读互动消息。
 *
 * @param {import('playwright-core').Page} page
 * @param {{type?:string, limit?:number, unreadOnly?:boolean, groups?:string, withTarget?:boolean}} options
 * @param {{guard?: () => Promise<object|null>, logger?: any}} helpers `guard` 返回拒绝对象或 null（S-02 守卫）
 */
export async function readNotices(page, options = {}, helpers = {}) {
  const { guard, logger } = helpers
  const filterName = Object.prototype.hasOwnProperty.call(TYPE_FILTERS, String(options.type ?? 'all'))
    ? String(options.type ?? 'all')
    : 'all'
  const filter = TYPE_FILTERS[filterName]
  const limit = clamp(options.limit ?? 20, 1, 60)
  const unreadOnly = options.unreadOnly !== false
  const withTarget = options.withTarget === true
  const groups = parseGroups(options.groups)

  await page
    .goto('https://www.douyin.com/', { waitUntil: 'domcontentloaded', timeout: 30000 })
    .catch(() => {})
  await page.waitForTimeout(2500)

  // S-02：先过登录/验证守卫，命中就停手（不改窗口、不重试）。
  const blocked = typeof guard === 'function' ? await guard() : null
  if (blocked) return blocked

  const api = await page
    .evaluate(fetchNoticesInPage, { common: API_COMMON, groups, perGroup: Math.max(limit, 20) })
    .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))

  let via = ''
  let items = []
  let counts = {}
  let warns = []
  if (api?.ok) {
    via = 'api'
    items = Array.isArray(api.items) ? api.items : []
    counts = api.counts ?? {}
    warns = Array.isArray(api.warns) ? api.warns : []
  } else {
    warns.push(String(api?.error ?? '接口路没跑起来'))
  }

  // 接口路完全没拿到东西才走 DOM 兜底（能走接口就别去点面板）。
  if (!items.length && (via !== 'api' || warns.length)) {
    const opened = await openPanel(page, 'notice', { timeoutMs: 8000 }).catch((error) => ({
      ok: false,
      error: String(error?.message ?? error),
    }))
    if (opened.ok) {
      try {
        const read = await readPanelRows(page, 'notice', Math.max(limit, 20))
        const domItems = classifyDomRows(read.rows)
        if (domItems.length) {
          items = domItems
          via = 'dom'
        } else if (read.empty) {
          via = via || 'dom'
        }
      } catch (error) {
        warns.push(`面板读取失败：${error?.message ?? error}`)
      } finally {
        // 面板必须关：它会盖住整个页面。
        await closePanel(page, 'notice').catch(() => {})
      }
    } else {
      warns.push(String(opened.error ?? '通知面板打不开'))
    }
  }

  if (filter) items = items.filter((row) => filter.includes(Number(row.type)))
  if (!withTarget) {
    for (const row of items) {
      delete row.awemeId
      delete row.awemeDesc
      delete row.commentId
      delete row.rootCommentId
    }
  }
  items.sort((a, b) => Number(b.createTime || 0) - Number(a.createTime || 0))
  const total = items.length
  items = items.slice(0, limit)
  const unreadTotal = Object.values(counts).reduce((sum, n) => sum + Math.max(0, Number(n) || 0), 0)

  if (!via) {
    return {
      ok: false,
      reason: 'no-notices',
      note: '互动消息没读到：可能没登录、被平台拦住，或者接口/面板结构变了。不是「没有人评论你」。',
      groups,
      warns: warns.slice(0, 5),
    }
  }

  return {
    ok: true,
    via,
    type: filterName,
    unreadOnly,
    markedRead: false,
    groups,
    counts,
    unreadTotal,
    n: items.length,
    ...(total > items.length ? { truncated: total - items.length } : {}),
    items,
    ...(warns.length ? { warns: warns.slice(0, 5) } : {}),
    ...(via === 'dom'
      ? { note: '这是通知面板上读到的，可能不全；没有把任何通知标成已读。' }
      : { note: '这只是通知列表，要看某条的实际评论请用 action=comments 打开对应视频。' }),
    ...(items.length === 0
      ? { emptyNote: '这次没读到互动消息：可能真的没有新消息，也可能被平台拦住；没读到不代表没有。' }
      : {}),
  }
}
