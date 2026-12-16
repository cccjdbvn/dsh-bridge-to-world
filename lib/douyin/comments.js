// 抖音评论读取运行时：从 lib/douyin/index.js 的 createDouyinRuntime 闭包纯搬运（行为不变）。
// 闭包依赖由 createDouyinRuntime 注入（browser / logger / goto / firstVisible / detectGate / gateRefusal / clamp）；
// 评论常量与 helper 随本模块搬运，纯模块 import ./target.js、./page-reads.js、./selectors.js；不 import index.js（避免环）。

import { COMMENTS } from './selectors.js'
import { canonicalVideoUrl, videoIdFromUrl } from './target.js'
import {
  mergeCommentRows,
  probeCommentEmptyInPage,
  readCommentsInPage,
  scrollCommentsInPage,
} from './page-reads.js'

/**
 * 评论接口的真机形状（2026-12-14 第 2 轮实测）：
 * - 域名是 `www-hj.douyin.com`（带 `-hj`），不是 `www.douyin.com` —— 只认 host 里
 *   **包含** `douyin.com` 的 URL，否则首个响应会被当成「不是抖音」丢掉；
 * - 列表：`/aweme/v1/web/comment/list/?...&a_bogus=<页面自己生成的签名>`；
 * - 楼中楼：`/aweme/v1/web/comment/list/reply/?...&comment_id=<父 cid>`（也兼容
 *   `/aweme/v1/web/comment/reply/` 这个形状）。签名由页面生成，我们只读响应，
 *   **不自己算 a_bogus**。
 */
const COMMENT_LIST_RE = /\/aweme\/v1\/web\/comment\/list\//
const COMMENT_REPLY_RE = /\/aweme\/v1\/web\/comment\/(?:list\/)?reply\//
/** 每次滚动之后的等待：真机实测 1.2–1.5 秒才把下一页评论挂上 DOM。 */
const COMMENT_SCROLL_WAIT_MS = 1400
/** 滚动轮数上限（兜底，正常是「到目标 / 连续两次不增长 / 预算」先停）。 */
const COMMENT_MAX_SCROLL_ROUNDS = 40
/** 最多点几个「展开」按钮（避免把一个视频的所有楼中楼都点一遍）。 */
const COMMENT_MAX_EXPAND_CLICKS = 15

/** 这条响应是不是抖音的（host 含 douyin.com，覆盖 www-hj 这类子域）。 */
function isDouyinCommentUrl(rawUrl) {
  const text = String(rawUrl ?? '')
  if (!/douyin\.com/i.test(text)) return false
  try {
    return new URL(text).hostname.toLowerCase().includes('douyin.com')
  } catch {
    return true
  }
}

/** 从楼中楼接口的 URL 里取父评论 cid（`comment_id` 参数；取不到就空串，不猜）。 */
function commentParentCidFromUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl ?? ''))
    return String(url.searchParams.get('comment_id') ?? url.searchParams.get('cid') ?? '')
  } catch {
    return ''
  }
}

export function createCommentsActions({
  browser,
  logger,
  goto,
  firstVisible,
  detectGate,
  gateRefusal,
  clamp,
} = {}) {
  // ── S-07 评论按需扩展 ─────────────────────────────────────────────────────
  /**
   * 把接口返回的评论行投影成统一形状（cid 是硬证据，所以 cidConfidence 给 high）。
   * `depth` 显式传：楼中楼即使没拿到父 cid，也仍然是 depth:1（parentCid 留空并 note）。
   */
  function projectApiComment(row, parentCid = '', depth = parentCid ? 1 : 0) {
    const user = row.user || {}
    const text = String(row.text ?? '').trim()
    return {
      cid: String(row.cid ?? ''),
      ...(parentCid ? { parentCid } : {}),
      depth,
      text: text.slice(0, 300),
      user: String(user.nickname ?? ''),
      uid: String(user.uid ?? ''),
      diggCount: Number(row.digg_count ?? 0),
      replyCount: Number(row.reply_comment_total ?? row.sub_comment_count ?? row.reply_count ?? 0),
      createTime: Number(row.create_time ?? 0),
      cidConfidence: 'high',
      ...(text ? {} : { note: '这条没有文字（可能是图片/表情评论）' }),
    }
  }

  function dedupeComments(rows) {
    const seen = new Set()
    const out = []
    for (const row of rows) {
      const key = row.cid ? `cid:${row.cid}` : `text:${row.user || ''}|${row.text || ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(row)
    }
    return out
  }

  /**
   * 点评论图标把评论区打开（桌面版视频页通常本来就展开着）。
   *
   * 真机修正：**已经有评论项时不要再点图标** —— 这个图标是开关，点一下会把已经打开的
   * 评论区收起来，后面的 DOM / 滚动读数全落空。
   */
  async function openCommentPanel(page) {
    let existing = 0
    try {
      existing = await page.locator(COMMENTS.item[0]).count()
    } catch {
      existing = 0
    }
    if (!existing) {
      const icon = await firstVisible(page, COMMENTS.icon)
      if (icon) {
        try {
          await icon.click({ timeout: 5000 })
        } catch (error) {
          logger?.warn?.(`点评论图标失败：${error?.message ?? error}`)
        }
      }
    }
    try {
      if (await page.locator(COMMENTS.item[0]).count()) return true
    } catch {
      /* 忽略 */
    }
    await page.waitForSelector(COMMENTS.item[0], { timeout: 6000 }).catch(() => {})
    try {
      return (await page.locator(COMMENTS.item[0]).count()) > 0
    } catch {
      return false
    }
  }

  /**
   * 读评论。mode：'off'（完全不开评论区）/ 'page'（只读首屏）/ 'all'（滚动加载到目标或预算耗尽）。
   *
   * 真机修正（2026-12-14 第 2 轮）：
   *   ① 响应监听**在 goto 之前**挂上 —— 桌面版视频页默认展开评论区，首个
   *      `/aweme/v1/web/comment/list/` 请求在 goto 后几秒内就发完，事后注册只能捡到
   *      DOM 里的 5 条（cid 全空）；
   *   ② 滚动目标改成「包含 comment-item 的最近可滚祖先」，不是 window；
   *   ③ 楼中楼不再自己拼签名 fetch（`a_bogus` 由页面生成，我们算不了），改成点页面上的
   *      「展开」并读页面自己发出的 `/comment/list/reply/` 响应。
   * 接口路命中时 cidConfidence:'high'；只有 DOM 时 'none'。
   */
  async function comments(input, options = {}) {
    const target = canonicalVideoUrl(input)
    if (!target) throw Error('请提供抖音视频链接（或作品 id）')
    const mode = options.mode === 'off' ? 'off' : options.mode === 'all' ? 'all' : 'page'
    const want = clamp(options.limit ?? 20, 1, 100)
    const expandReplies = options.expandReplies === true
    const replyLimit = clamp(options.replyLimit ?? 5, 1, 20)
    const budgetMs = clamp(options.budgetMs ?? 45000, 5000, 90000)
    // TODO(S-07)：sortBy 的平台参数名 [待验证]，先只实现 hot；new 不报错，返回时说明。
    const sortBy = String(options.sortBy ?? 'hot') === 'new' ? 'new' : 'hot'
    const deadline = Date.now() + budgetMs
    const videoId = videoIdFromUrl(target)

    if (mode === 'off') {
      return {
        ok: true,
        videoId,
        mode,
        commentsOmitted: true,
        got: 0,
        note: 'comments=off：这次完全没有打开评论区，也没有读任何评论。',
      }
    }

    const page = await browser.page()

    // ── 接口路：监听必须**在 goto 之前**挂上（桌面版视频页默认展开评论区，首个请求
    //    在 goto 后几秒内就发完了）。列表与楼中楼共用这一个监听，结束时在 finally 摘掉。
    const listPages = []
    const replyPages = []
    const pending = new Set()
    let listHits = 0
    let replyHits = 0
    let emptyListEvidence = null
    let domEmptyEvidence = null
    const onResponse = (response) => {
      const task = (async () => {
        const rawUrl = String(response?.url?.() ?? response?.url ?? '')
        if (!isDouyinCommentUrl(rawUrl)) return
        const isReply = COMMENT_REPLY_RE.test(rawUrl)
        const isList = !isReply && COMMENT_LIST_RE.test(rawUrl)
        if (!isList && !isReply) return
        let json = null
        try {
          json = await response.json()
        } catch {
          return // 非 JSON / 被取消的响应，跳过
        }
        if (!json) return
        if (isList) {
          const rows = Array.isArray(json.comments) ? json.comments : []
          if (rows.length) {
            listPages.push(rows)
            listHits += 1
            return
          }
          // S4 路径1（DIAG-comments 2026-12-16）：0 评论视频的接口是成功空
          // （status_code:0, comments:null, total:0, has_more:0），旧代码直接 return
          // 丢掉了证据，最后误报 no-comments。条件全满足才记为 api-empty。
          const statusOk = json.status_code === undefined || json.status_code === 0
          const emptyComments =
            json.comments === undefined ||
            json.comments === null ||
            (Array.isArray(json.comments) && json.comments.length === 0)
          const totalZero = json.total === 0 || json.total === '0'
          const noMore =
            json.has_more === undefined ||
            json.has_more === null ||
            json.has_more === false ||
            json.has_more === 0 ||
            json.has_more === '0'
          let awemeId = ''
          try {
            awemeId = String(new URL(rawUrl).searchParams.get('aweme_id') ?? '')
          } catch {
            awemeId = ''
          }
          if (statusOk && emptyComments && totalZero && noMore && awemeId && awemeId === videoId) {
            if (!emptyListEvidence) {
              emptyListEvidence = {
                source: 'api-empty',
                awemeId,
                status_code: json.status_code ?? null,
                total: json.total,
                has_more: json.has_more ?? null,
              }
            }
          }
          return
        }
        const rows = Array.isArray(json.comments)
          ? json.comments
          : Array.isArray(json.replies)
            ? json.replies
            : []
        if (!rows.length) return
        replyPages.push({ parentCid: commentParentCidFromUrl(rawUrl), rows })
        replyHits += 1
      })().catch(() => {})
      pending.add(task)
      task.finally(() => pending.delete(task))
    }
    const settle = async () => {
      if (pending.size) await Promise.allSettled([...pending])
    }
    page.on('response', onResponse)

    let rows = []
    let via = ''
    let apiCount = 0
    let domCount = 0
    let stopReason = 'reached'
  let replyNote = ''
  let replyExpanded = false
  let expandClicks = 0
  let expandAttempts = 0
  let replyTotal = 0

    try {
      await goto(page, target)
      await page.waitForTimeout(5000)

      const gate = await detectGate(page)
      const refusal = gateRefusal(gate, { videoId })
      if (refusal) return refusal

      const panelOpen = await openCommentPanel(page)

      // 等接口或 DOM 出现内容（最多 8 秒，受总预算约束）
      const waitDeadline = Math.min(deadline, Date.now() + 8000)
      while (Date.now() < waitDeadline) {
        await settle()
        if (listHits || replyHits || emptyListEvidence) break
        let domItems = 0
        try {
          domItems = await page.locator(COMMENTS.item[0]).count()
        } catch {
          domItems = 0
        }
        if (domItems) break
        // S4 路径2（DIAG-comments）：轮询 DOM 空状态（只认可见 comment-list 的「暂无评论」）。
        const emptyProbe = await page
          .evaluate(probeCommentEmptyInPage, {
            listSelector: COMMENTS.list[0],
            itemSelector: COMMENTS.item[0],
            emptyWords: COMMENTS.emptyWords,
          })
          .catch(() => null)
        if (emptyProbe?.empty) {
          domEmptyEvidence = { source: 'dom-empty', text: String(emptyProbe.text || '暂无评论') }
          break
        }
        await page.waitForTimeout(400)
      }
      await settle()
      // 循环后再兜一次 DOM 空状态（可能刚好在最后一轮等待后出现）。
      if (!emptyListEvidence && !domEmptyEvidence && !listHits && !replyHits) {
        const emptyProbe = await page
          .evaluate(probeCommentEmptyInPage, {
            listSelector: COMMENTS.list[0],
            itemSelector: COMMENTS.item[0],
            emptyWords: COMMENTS.emptyWords,
          })
          .catch(() => null)
        if (emptyProbe?.empty) {
          domEmptyEvidence = { source: 'dom-empty', text: String(emptyProbe.text || '暂无评论') }
        }
      }

      /** 把当前的接口响应与页面 DOM 合起来（接口优先，DOM 只补缺）。 */
      const collect = async () => {
        await settle()
        const apiRows = dedupeComments(listPages.flat().map((row) => projectApiComment(row)))
        let domRows = []
        try {
          domRows = await page.evaluate(readCommentsInPage, {
            itemSelector: COMMENTS.item[0],
            userSelectors: COMMENTS.user,
            textSelectors: COMMENTS.text,
            diggSelectors: COMMENTS.digg,
            cidAnchorSelector: COMMENTS.cidAnchorSelector,
            cidAnchorPrefix: COMMENTS.cidAnchorPrefix,
          })
        } catch {
          domRows = []
        }
        domRows = Array.isArray(domRows) ? domRows : []
        const merged = mergeCommentRows(apiRows, domRows)
        apiCount = apiRows.length
        domCount = domRows.length
        rows = merged.rows
        via = apiCount ? (merged.added ? 'api+dom' : 'api') : domCount ? 'dom' : ''
      }

      await collect()

      if (!via && (emptyListEvidence || domEmptyEvidence)) {
        const emptyEvidence = emptyListEvidence || domEmptyEvidence
        return {
          ok: true,
          videoId,
          mode,
          via: 'none',
          cidConfidence: 'none',
          got: 0,
          want,
          partial: false,
          stopReason: 'empty',
          items: [],
          empty: true,
          emptyEvidence,
          coverage: '接口拿到 0 条 / 页面读到 0 条；平台/页面明确「暂无评论」（0 条）。',
          note: '这条作品确实没有评论（成功的空，不是加载失败/被拦截）。',
        }
      }

      if (!via) {
        const emptyCoverage = '接口拿到 0 条 / 页面读到 0 条；没有展开楼中楼。'
        if (panelOpen) {
          return {
            ok: true,
            videoId,
            mode,
            via: 'none',
            cidConfidence: 'none',
            got: 0,
            want,
            partial: true,
            stopReason: 'limit',
            items: [],
            coverage: emptyCoverage,
            note: '页面上没有读到评论，可能是这条真的没评论，也可能是没加载出来（评论区打开了，但一条都没读到）。',
          }
        }
        return {
          ok: false,
          reason: 'no-comments',
          videoId,
          note: '评论区打不开，也没拦到评论接口：可能被平台拦住，或者页面结构变了。',
        }
      }

      // mode=all：滚「包含评论项的最近可滚祖先」，每次等 1.4 秒；连续两次不增长 / 到目标 /
      // 预算耗尽即停。每轮都把新到达的接口响应并进结果。
      if (mode === 'all') {
        let rounds = 0
        let noGrowth = 0
        while (rows.length < want && Date.now() < deadline && rounds < COMMENT_MAX_SCROLL_ROUNDS) {
          rounds += 1
          const before = rows.length
          await page
            .evaluate(scrollCommentsInPage, { listSelector: COMMENTS.list[0], itemSelector: COMMENTS.item[0] })
            .catch(() => null)
          await page.waitForTimeout(COMMENT_SCROLL_WAIT_MS)
          await collect()
          if (rows.length > before) {
            noGrowth = 0
          } else {
            noGrowth += 1
            if (noGrowth >= 2) {
              stopReason = 'no-growth'
              break
            }
          }
        }
        if (rows.length >= want) stopReason = 'reached'
        else if (Date.now() >= deadline) stopReason = 'budget'
        else if (rounds >= COMMENT_MAX_SCROLL_ROUNDS) stopReason = 'limit'
      } else {
        stopReason = rows.length >= want ? 'reached' : 'limit'
      }

      // 楼中楼：点页面上的「展开」，读平台自己发的回复响应。不点赞、不发评论。
      if (expandReplies && rows.length) {
        const byCid = new Map(rows.filter((row) => row.cid).map((row) => [row.cid, row]))
        const attach = (parent, row) => {
          if (!parent) return false
          parent.replies = Array.isArray(parent.replies) ? parent.replies : []
          if (row.cid && parent.replies.some((item) => item.cid && item.cid === row.cid)) return false
          parent.replies.push(row)
          replyTotal += 1
          return true
        }
        // §4.5（2026-12-15）：/comment/list/ 的顶层行里常内嵌 reply_comment[]（有时
        // 楼中楼默认就显示、根本没有「展开」按钮）。以前只读 listPages 的顶层行，
        // projectApiComment 把 reply_comment 丢了 → 楼中楼 cid 永远空、删评论拿不到 cid。
        // 这里只在 expandReplies:true 时把内嵌子回复也投影出来（depth:1、parentCid=父 cid），
        // 按 cid 去重后挂到对应父评论；不造顶层、不改 expandReplies:false 的返回形状。
        for (const pageRows of listPages) {
          for (const rawParent of pageRows) {
            if (replyTotal >= replyLimit) break
            const parentCid = String(rawParent?.cid ?? '')
            if (!parentCid) continue
            const kids = Array.isArray(rawParent?.reply_comment) ? rawParent.reply_comment : []
            if (!kids.length) continue
            const parent = byCid.get(parentCid) || null
            if (!parent) continue
            for (const rawChild of kids) {
              if (replyTotal >= replyLimit) break
              if (!rawChild || typeof rawChild !== 'object') continue
              if (!String(rawChild.cid ?? '')) continue
              attach(parent, projectApiComment(rawChild, parentCid, 1))
            }
          }
        }
        let replyCursor = 0
        let unknownParent = false
        const itemLocator = page.locator(COMMENTS.item[0])
        let itemCount = 0
        try {
          itemCount = await itemLocator.count()
        } catch {
          itemCount = 0
        }
        for (let index = 0; index < itemCount; index++) {
          if (replyTotal >= replyLimit || expandClicks >= COMMENT_MAX_EXPAND_CLICKS) break
          if (Date.now() >= deadline) {
            if (rows.length < want) stopReason = 'budget'
            break
          }
          const item = itemLocator.nth(index)
          let button = null
          for (const selector of COMMENTS.expand) {
            const candidate = item.locator(selector).first()
            try {
              if ((await candidate.count()) > 0 && (await candidate.isVisible())) {
                button = candidate
                break
              }
            } catch {
              /* 试下一个候选 */
            }
          }
          if (!button) continue
          expandAttempts += 1
          try {
            await button.click({ timeout: 3000 })
          } catch (error) {
            // Playwright 的点击超时 message 有几十行，返回体里只留第一行。
            replyNote = `点「展开」失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`
            continue
          }
          expandClicks += 1
          replyExpanded = true
          await page.waitForTimeout(800)
          await settle()
          const fresh = replyPages.slice(replyCursor)
          replyCursor = replyPages.length
          for (const pageHit of fresh) {
            for (const raw of pageHit.rows) {
              if (replyTotal >= replyLimit) break
              const row = projectApiComment(raw, '', 1)
              const parentCid =
                pageHit.parentCid || String(raw?.reply_id ?? '') || String(raw?.reply_comment?.cid ?? '')
              const parent = (parentCid && byCid.get(parentCid)) || rows[index] || null
              if (!parent) continue
              if (parentCid) {
                row.parentCid = parentCid
              } else {
                // 拿不到父 cid 就如实留空，并说明这条挂在哪（不猜 cid）。
                unknownParent = true
                row.note = '楼中楼的父评论 cid 没拿到（响应里没有 comment_id / reply_id），parentCid 留空'
              }
              attach(parent, row)
            }
          }
        }
        if (unknownParent && !replyNote) {
          replyNote = '有些楼中楼没拿到父评论 cid：parentCid 留空，见对应条目的 note。'
        }
      }
    } finally {
      // 长期复用的同一个 page：监听器必须摘掉，否则会累积（S-06 同款纪律）。
      page.off('response', onResponse)
    }

    const got = rows.length
    const partial = got < want
    const replyLine = replyExpanded
      ? `点开 ${expandClicks} 个「展开」，读到 ${replyTotal} 条楼中楼`
      : expandAttempts
        ? `尝试点开 ${expandAttempts} 个「展开」但都没成功（楼中楼没读到，见 replyNote）`
        : '没有展开楼中楼'
    const scrollLine =
      mode === 'all'
        ? `滚动加载：${
            stopReason === 'budget'
              ? '预算用完'
              : stopReason === 'no-growth'
                ? '连续两次不再增长'
                : stopReason === 'limit'
                  ? '到单次读取上限'
                  : '读到目标'
          }`
        : '只读首屏'
    const anyCid = rows.some((row) => Boolean(row?.cid))
    const missingCidCount = rows.filter((row) => !row?.cid).length
    return {
      ok: true,
      videoId,
      mode,
      via,
      cidConfidence: apiCount ? 'high' : anyCid ? 'dom-anchor' : 'none',
      sortBy,
      ...(sortBy === 'new' ? { sortNote: '排序参数还没在真机上核实，这次按平台默认（热门）返回。' } : {}),
      got,
      want,
      partial,
      stopReason,
      ...(replyNote ? { replyNote } : {}),
      items: rows,
      coverage:
        `接口拿到 ${apiCount} 条 / 页面读到 ${domCount} 条；${replyLine}；${scrollLine}。` +
        `目标 ${want} 条，实际 ${got} 条；没读到的不代表不存在，没点开的楼中楼也看不见。` +
        (via === 'dom'
          ? anyCid
            ? `这次是页面上读的（接口没走通）；cid 来自评论自己的 #tooltip_<cid> DOM 锚点（cidConfidence:dom-anchor）。` +
              (missingCidCount ? `其中 ${missingCidCount} 条没有 cid。` : '')
            : '这次是页面上读的（接口没走通），没有 cid，回复评论要靠接口路。'
          : ''),
    }
  }

  return { comments }
}
