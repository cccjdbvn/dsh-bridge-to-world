// 抖音视频页的写动作：点赞 / 发评论 / 回复评论（S-12）、收藏（S-19）。
//
// 为什么单独一个文件：四个动作共用同一条链路 ——
//   查重 → `gate.begin()`（S-09：KILL → 额度 → 动作锁，额度先预占）→ `page()` →
//   **先导航到目标视频并校验 `page.url()`** → `guard()`（S-02：登录墙/验证码，必须在导航之后）
//   → **唯一命中才点、只点一次** → 800ms 后回读状态 → `gate.receipt()` → 成功才 `commit()` 额度 → `finally` 关浏览器。
// 复制四份以后改一次选择器要改四处，所以共用 `findUnique` / `clickOnce` / `readToggle`。
//
// 四条纪律（规格书 S-12 / S-19 原文）：
//   ① **不设人工确认**（委托方定：全部直接发），安全由 S-09 的三道护栏 + 「失败不重试」承担；
//   ② **失败不重试**：点过一次就只回读一次，回读不出结论就报 `unknown`，绝不补点第二下；
//   ③ **按顺序认按钮，不盲点**：点赞/收藏按钮本身没有 data-e2e（真机实测，见
//      selectors.js 的 INTERACT.statsRow），只按「标题下方那一排统计按钮、x 升序」认，
//      候选少于 3 个、或当前状态读不出，就一次都不点；点击落在打了标记的那个元素上，
//      不走 nth-child 这种脆弱路径；
//   ④ 回复评论**必须落在那条父评论下面**：确认不了「回复态」就不输入、不发送
//      （`root=''` 会变成一条新的顶层评论，见规格书 S-12-C）。
//
// 写动作的额度归属见 gate.js 的 DOUYIN_KINDS：like / fav 不限日但串行，
// comment 与 reply **合并共用一个池**（都从 `comment` 扣）。
import { existsSync, statSync } from 'node:fs'
import { extname, isAbsolute } from 'node:path'
import { normalizeCommentText, noteIdFromUrl, scrollCommentsInPage } from './index.js'
import {
  fetchSelfIdentityInPage,
  markVideoDeleteTargetInPage,
  markVideoDeleteMoreInPage,
  markVideoReplyDeleteExpandInPage,
  markVideoDeleteOptionInPage,
  probeDeleteConfirmInPage,
  collectCreatorCommentRowsInPage,
  collectCreatorWorkOptionsInPage,
} from './page-helpers.js'
export * from './page-helpers.js'
import { createToggleActions } from './toggles.js'
import { createWriteCore } from './write-core.js'
import { createCommentCore, commentImageDiagnostics } from './comment-core.js'
import { createCommentActions } from './comment.js'
import { createReplyActions } from './reply.js'
export { landedOnTarget } from './write-core.js'
export { STAT_TOGGLE_WAIT_MS, STAT_SETTLE_WAIT_MS, parseDisplayCount, countToggleEvidence, selectStatRows } from './toggles.js'
import { COMMENT_DELETE, COMMENT_IMAGE, COMMENTS } from './selectors.js'

// 这些纯函数原在 actions.js 里；移到 comment-text.js 后仍从 actions.js 再导出，测试与调用方不用改。
export {
  addedCommentEntries,
  addedCommentTexts,
  commentTextMatches,
  matchAddedNestedReply,
  normalizeText,
} from './comment-text.js'

/** 评论/回复正文上限（规格书 S-12-B 标 [待验证]，先用 200 字兜住）。 */
export const COMMENT_TEXT_MAX = 200

/**
 * 评论带图的参数校验（纯函数，不碰页面）。
 * 真机确认的 accept：`.png,.webp,.jpeg,.pjpeg,.bmp,.jpg`，input 没有 multiple → 只收 1 张。
 * 返回 `{ok:true, images:[绝对路径]}` 或 `{ok:false, reason, 说}`。
 */
export function normalizeCommentImages(options = {}) {
  const raw = []
  if (typeof options.imagePath === 'string' && options.imagePath.trim()) raw.push(options.imagePath.trim())
  if (Array.isArray(options.imagePaths)) {
    for (const value of options.imagePaths) if (typeof value === 'string' && value.trim()) raw.push(value.trim())
  } else if (typeof options.imagePaths === 'string' && options.imagePaths.trim()) {
    raw.push(options.imagePaths.trim())
  }
  const images = []
  for (const item of raw) if (!images.includes(item)) images.push(item)
  if (!images.length) return { ok: true, images }
  if (images.length > COMMENT_IMAGE.max) {
    return {
      ok: false,
      reason: 'too-many-images',
      count: images.length,
      max: COMMENT_IMAGE.max,
      说:
        `真机评论区的图片 input 是 multiple=false（accept=${COMMENT_IMAGE.accept.join(',')}），` +
        `只确认一次 1 张；给了 ${images.length} 张，没有证据支持多张，所以一张都不发。`,
    }
  }
  for (const file of images) {
    if (!isAbsolute(file)) {
      return { ok: false, reason: 'image-not-absolute', path: file, 说: `图片要本机绝对路径（收到「${file}」），没发。` }
    }
    if (!existsSync(file)) return { ok: false, reason: 'image-missing', path: file, 说: `图片不在磁盘上：${file}，没发。` }
    let st
    try {
      st = statSync(file)
    } catch (error) {
      return { ok: false, reason: 'image-unreadable', path: file, 说: `图片读不到：${String(error?.message ?? error)}` }
    }
    if (!st.isFile()) return { ok: false, reason: 'image-not-file', path: file, 说: `这不是一个文件：${file}` }
    if (!(st.size > 0)) return { ok: false, reason: 'image-empty', path: file, 说: `图片是空文件：${file}` }
    const ext = extname(file).toLowerCase()
    if (!COMMENT_IMAGE.accept.includes(ext)) {
      return {
        ok: false,
        reason: 'image-bad-type',
        path: file,
        ext,
        accept: [...COMMENT_IMAGE.accept],
        说: `真机评论区 file input 的 accept 是 ${COMMENT_IMAGE.accept.join(',')}，${ext || '(无后缀)'} 不在里面，没发。`,
      }
    }
  }
  return { ok: true, images }
}

/**
 * 创建抖音写动作运行时。
 *
 * @param {object} deps
 * @param {{page:Function, close:Function}} deps.browser 浏览器控制（共享单例）
 * @param {object} deps.gate S-09 写闸（createDouyinGate 的返回）
 * @param {string} deps.shotsDir 失败截图目录
 * @param {(page:object, options?:object) => Promise<object|null>} deps.guard S-02 守卫：拒绝对象或 null
 * @param {(input:string) => {url:string, videoId:string}} deps.resolveTarget 链接→规范地址
 */
export function createDouyinActions({
  browser,
  gate,
  shotsDir,
  logger,
  guard,
  resolveTarget,
  keepAlive: keepAliveInjected,
} = {}) {
  if (!browser) throw Error('抖音写动作缺少浏览器控制')
  if (!gate) throw Error('抖音写动作缺少写闸')
  if (typeof guard !== 'function') throw Error('抖音写动作缺少登录/验证守卫')
  if (typeof resolveTarget !== 'function') throw Error('抖音写动作缺少链接解析')

  // 共享写核心（keepAlive / dumpShot / findUnique / clickOnce / writeSession /
  // openVideoPage / gateAfterNav / resolveTargets）已搬到 write-core.js。
  const { keepAlive, dumpShot, findUnique, clickOnce, writeSession, openVideoPage, gateAfterNav, resolveTargets } =
    createWriteCore({
      browser,
      gate,
      shotsDir,
      logger,
      guard,
      resolveTarget,
      keepAlive: keepAliveInjected,
    })
  // 评论/回复共用的 UI 辅助（probeCommentPanel / openCommentArea / 激活输入区 / 读回 / 塞图 / typeInto）
  // 已搬到 comment-core.js；依赖由这里注入。
  const {
    probeCommentPanel,
    openCommentArea,
    openNoteCommentArea,
    activateNoteInput,
    readNoteEditor,
    typeIntoNoteEditor,
    locateNoteSend,
    probeSecondVerify,
    readCommentTexts,
    readCommentEntries,
    stageCommentImage,
    typeInto,
  } = createCommentCore({ keepAlive, findUnique, clickOnce })

  // ── 2026-12-15 删除评论（DIAG-delete §4–§5）────────────────────────────────
  /**
   * 删除一条评论/回复（不可逆，无 undo）。只允许两种 scope：
   *   · own-comment：comment.user.uid === self.uid → 视频页评论菜单「删除评论」；
   *   · others-comment-on-own-work：评论者不是我、但作品 author.uid === self.uid
   *     → 创作者中心「评论管理」里删。
   * 其余（别人作品下的别人评论）一律 not-allowed。scope 由服务端从接口数据按 uid 算，
   * 不接受调用方传 uid/scope/作者名；空 uid、缺 uid 一律 fail closed（绝不比昵称）。
   *
   * 写闸：新池 commentDelete（默认 10 条/日、30 秒），幂等键
   * `commentDelete:<awemeId>:<cid>`，**unique:true**（成功后同键 = duplicate）。
   * 只点一次：more 一次 → 唯一的「删除评论」一次 → 若弹确认框再点唯一确认一次；
   * 之后只回读、不补点；回读不清楚 → unknown 收据、不 commit、不重试。
   */
  async function deleteComment(input, options = {}) {
    const target = resolveTarget(input)
    if (!target?.url) {
      return { ok: false, reason: 'need-url', 说: '删除评论需要抖音作品链接（/video 或 /note，或者作品 id）。' }
    }
    const cid = String(options.cid ?? '').trim()
    if (!/^\d{6,}$/.test(cid)) {
      return {
        ok: false,
        reason: 'need-cid',
        说:
          '删除评论需要 cid：要删的那条评论/回复**自己的** cid（不是父评论 cid）。' +
          '来自 action=comments 的 items[].cid 或 replies[].cid；空/不像 cid 时不会碰浏览器。',
      }
    }
    const workId = String(target.videoId || noteIdFromUrl(target.url) || '')
    const key = `commentDelete:${workId}:${cid}`
    const expectRaw = String(options.expectText ?? '')
    const expectKey = normalizeCommentText(expectRaw)
    const dry = options.dry === true
    return writeSession({ kind: 'commentDelete', key, awemeId: workId, unique: true }, async (page) => {
      const cap = {
        before: { lists: [], replies: [], details: [] },
        after: { lists: [], replies: [], details: [] },
      }
      let phase = 'before'
      const pending = new Set()
      const track = (task) => {
        pending.add(task)
        task.then(
          () => pending.delete(task),
          () => pending.delete(task),
        )
      }
      const settle = async () => {
        if (pending.size) await Promise.allSettled([...pending])
      }
      const paramsOf = (rawUrl) => {
        const out = { awemeId: '', parentCid: '', itemId: '', cursor: 0 }
        try {
          const u = new URL(String(rawUrl))
          out.awemeId = String(u.searchParams.get('aweme_id') ?? '')
          out.parentCid = String(u.searchParams.get('comment_id') ?? '')
          out.itemId = String(u.searchParams.get('item_id') ?? '')
          out.cursor = Number(u.searchParams.get('cursor') ?? 0)
        } catch {
          /* 非标准 URL：参数留空，由调用方 fail closed */
        }
        return out
      }
      // F2（delete4）：HTTP 200 里也可能是业务失败（status_code 2154, comments:[]）。
      // 只有成功载荷（没带 status_code 或 Number(status_code)===0）才能计入 cap[...]；
      // 失败响应不能进 replyLoadedFor / after cids，否则会把「没读到」当成「已删除」。
      const payloadOk = (json) => {
        if (!json || typeof json !== 'object') return false
        return json.status_code === undefined || Number(json.status_code) === 0
      }
      const onResponse = (response) => {
        const task = (async () => {
          try {
            const rawUrl = String(response?.url?.() ?? response?.url ?? '')
            const isCreator = /creator\.douyin\.com/i.test(rawUrl)
            const isReply = /\/comment\/list\/reply\//.test(rawUrl)
            const isList = !isReply && /\/comment\/list\//.test(rawUrl)
            const isDetail = /\/aweme\/detail\//.test(rawUrl)
            if (!isReply && !isList && !isDetail) return
            const json = await response.json()
            if (isDetail) {
              if (json?.aweme_detail && typeof json.aweme_detail === 'object') {
                cap[phase].details.push(json.aweme_detail)
              }
              return
            }
            if (isReply) {
              if (!payloadOk(json)) return
              // F3（delete6）：has_more 必须对**所有** reply 载荷生效（数组分支也一样）。
              // has_more 明确还有下一页时，这一页不能当「回复列表已经加载完」。
              // 缺省/null/false/0/'0' 视为没有下一页（真机 D2 空回复带 0；旧 fixture 常不带）。
              const replyHasMore = !(
                json.has_more === undefined ||
                json.has_more === null ||
                json.has_more === false ||
                json.has_more === 0 ||
                json.has_more === '0'
              )
              // F3：total 必须严格是数字 0 或字符串 '0'；不能 Number(null)===0 / '' / false 混过去。
              const replyTotalZero = json.total === 0 || json.total === '0'
              let rows = Array.isArray(json?.comments)
                ? json.comments
                : Array.isArray(json?.replies)
                  ? json.replies
                  : null
              if (replyHasMore) return
              if (!rows) {
                // delete5 真机 D2：删掉唯一回复后点「展开1条回复」，reply 接口成功返回
                // {status_code:0, comments:null, total:0, has_more:0}。成功 + total 严格 0 +
                // 没有下一页才能当「回复列表读到了（只是空的）」；失败/形状不明仍不收。
                const noArrayFields =
                  (json.comments === null || json.comments === undefined) &&
                  (json.replies === null || json.replies === undefined)
                if (!(noArrayFields && replyTotalZero)) return
                rows = []
              } else if (rows.length === 0 && !replyTotalZero) {
                // 空数组分支同样不能凭「缺 total」冒充成功空列表。
                return
              }
              const p = paramsOf(rawUrl)
              cap[phase].replies.push({
                rows,
                parentCid: p.parentCid,
                itemId: p.itemId || p.awemeId,
                platform: isCreator ? 'creator' : 'video',
              })
              return
            }
            if (isList && payloadOk(json)) {
              // delete7 真机 D3：创作者中心默认最新作品评论数为 0 时，list/select 成功响应是
              // {status_code:0, comments:null, total:0, has_more:0}（comments 不是数组）。
              // 以前会丢掉整个 list 响应 → 连当前选中作品 aweme_id 都读不到。
              // 只在成功 + comments 为 null/undefined + total 严格 0 + 没有下一页时把
              // 它当作空列表接受；其它非数组形状仍拒绝（和其它回读的严格口径一致）。
              let listRows = Array.isArray(json.comments) ? json.comments : null
              if (!listRows) {
                const nullComments = json.comments === null || json.comments === undefined
                const zeroTotal = json.total === 0 || json.total === '0'
                const noMore =
                  json.has_more === undefined ||
                  json.has_more === null ||
                  json.has_more === false ||
                  json.has_more === 0 ||
                  json.has_more === '0'
                if (!(nullComments && zeroTotal && noMore)) return
                listRows = []
              }
              const p = paramsOf(rawUrl)
              cap[phase].lists.push({
                rows: listRows,
                total: Number(json.total ?? NaN),
                hasMore: json.has_more === 1 || json.has_more === true,
                awemeId: p.awemeId,
                cursor: p.cursor,
                platform: isCreator ? 'creator' : 'video',
              })
            }
          } catch {
            /* 非 JSON / 请求被取消 / 页面跳走：跳过这份响应 */
          }
        })()
        track(task)
        return task
      }
      const listening = typeof page.on === 'function'
      if (listening) page.on('response', onResponse)
      let detached = false
      const detach = () => {
        if (detached || !listening || typeof page.off !== 'function') return
        detached = true
        try {
          page.off('response', onResponse)
        } catch {
          /* 忽略 */
        }
      }

      const waitFor = async (check, ms = 8000) => {
        const deadline = Date.now() + ms
        while (Date.now() < deadline) {
          await settle()
          if (check()) return true
          await page.waitForTimeout(250)
          keepAlive()
        }
        await settle()
        return Boolean(check())
      }
      const replyCountOf = (row) => {
        if (!row) return null
        for (const field of ['reply_comment_total', 'sub_comment_count', 'reply_count']) {
          if (row[field] === undefined || row[field] === null || row[field] === '') continue
          const n = Number(row[field])
          if (Number.isFinite(n)) return n
        }
        return null
      }
      const listsFor = (bucketName, platform) =>
        cap[bucketName].lists.filter(
          (l) => l.platform === platform && (platform !== 'creator' || l.awemeId === workId),
        )
      const locateTargetIn = (bucketName, platform) => {
        const topRows = listsFor(bucketName, platform).flatMap((l) => l.rows)
        for (const row of topRows) {
          if (String(row?.cid ?? '') === cid) return { row, depth: 0, parentCid: '', parentRow: null }
        }
        for (const row of topRows) {
          const kids = Array.isArray(row?.reply_comment) ? row.reply_comment : []
          for (const child of kids) {
            if (String(child?.cid ?? '') === cid) {
              return { row: child, depth: 1, parentCid: String(row?.cid ?? ''), parentRow: row }
            }
          }
        }
        for (const rec of cap[bucketName].replies) {
          if (rec.platform !== platform) continue
          for (const row of rec.rows) {
            if (String(row?.cid ?? '') !== cid) continue
            const parentCid = rec.parentCid || String(row?.reply_id ?? '')
            const parentRow = topRows.find((r) => String(r?.cid ?? '') === parentCid) || null
            return { row, depth: 1, parentCid, parentRow }
          }
        }
        return null
      }
      const buildSnapshot = (bucketName, platform) => {
        const lists = listsFor(bucketName, platform)
        const tops = lists.flatMap((l) => l.rows)
        const topCids = new Set()
        const cids = new Set()
        const replyLoadedFor = new Set()
        for (const row of tops) {
          const c = String(row?.cid ?? '')
          if (!c) continue
          topCids.add(c)
          cids.add(c)
        }
        for (const row of tops) {
          // 只有 response 里确实带了 reply_comment 数组（哪怕是 []）才算「这个父评论的回复列表读到了」；
          // 没有这个字段 = 没展开/没加载，不能拿「cid 不在」当已删除。
          // delete4（D2 假阴性）：平台回复数为 0 时 reply_comment 常是 null/缺失；成功的
          // list 响应如果该父评论的 reply_comment_total/reply_count 明确是 0，也可视为
          // 「没有回复可加载」（依然要求这是成功载荷，失败响应已在上游被丢弃）。
          if (Array.isArray(row?.reply_comment)) {
            const c = String(row?.cid ?? '')
            if (c) replyLoadedFor.add(c)
          } else if (String(row?.cid ?? '') && replyCountOf(row) === 0) {
            replyLoadedFor.add(String(row.cid))
          }
          const kids = Array.isArray(row?.reply_comment) ? row.reply_comment : []
          for (const kid of kids) {
            const c = String(kid?.cid ?? '')
            if (c) cids.add(c)
          }
        }
        for (const rec of cap[bucketName].replies) {
          if (rec.platform !== platform) continue
          if (rec.parentCid) replyLoadedFor.add(String(rec.parentCid))
          for (const row of rec.rows) {
            const c = String(row?.cid ?? '')
            if (c) cids.add(c)
          }
        }
        return { lists, tops, topCids, cids, replyLoadedFor }
      }

      try {
        // 1) 视频页：只读判定（先注册监听再 goto，防漏首个 /comment/list/）。
        const nav = await openVideoPage(page, target)
        if (nav) {
          return {
            status: 'failed',
            note: `导航后不是目标作品：${nav.landedUrl}`,
            result: { ...nav, cid, awemeId: workId },
          }
        }
        const blocked = await gateAfterNav(page)
        if (blocked) return blocked

        await waitFor(
          () => cap.before.details.length > 0 && (cap.before.lists.length > 0 || cap.before.replies.length > 0),
          8000,
        )
        const vendoredBefore = locateTargetIn('before', 'video')
        if (!vendoredBefore) {
          return {
            status: 'failed',
            note: `cid=${cid} 不在当前加载到的评论数据里`,
            result: {
              ok: false,
              reason: 'comment-not-found',
              说: `在当前视频页已加载的评论数据里找不到 cid=${cid} 的那条（可能没加载/已删/不在首屏）。不滚动硬猜、没点任何东西。`,
              awemeId: workId,
              cid,
            },
          }
        }
        const found = vendoredBefore
        let targetRow = found.row
        let targetText = String(targetRow?.text ?? '')
        let commentUid = String(targetRow?.user?.uid ?? '').trim()
        const commentSecUid = String(targetRow?.user?.sec_uid ?? targetRow?.user?.secUid ?? '').trim()
        const detail = cap.before.details[cap.before.details.length - 1] || null
        const authorUid = String(detail?.author?.uid ?? '').trim()
        const authorSecUid = String(detail?.author?.sec_uid ?? detail?.author?.secUid ?? '').trim()
        const workTitle = String(detail?.desc ?? '').trim()
        const selfRaw = await page.evaluate(fetchSelfIdentityInPage).catch(() => null)
        const selfUid = String(selfRaw?.uid ?? '').trim()
        const selfSecUid = String(selfRaw?.secUid ?? selfRaw?.sec_uid ?? '').trim()
        if (!selfRaw?.ok || !/^\d+$/.test(selfUid)) {
          return {
            status: 'failed',
            note: `拿不到登录账号 uid（identity-unavailable）：${selfRaw?.error ?? selfRaw?.statusCode ?? selfRaw?.httpStatus ?? 'unknown'}`,
            result: {
              ok: false,
              reason: 'identity-unavailable',
              说: '读不到登录账号自己的 uid（self profile 接口失败/超时/缺 uid）。没法确认归属，没点任何东西。',
              awemeId: workId,
              cid,
              self: { ok: Boolean(selfRaw?.ok), httpStatus: selfRaw?.httpStatus ?? null, statusCode: selfRaw?.statusCode ?? null },
            },
          }
        }
        if (!commentUid) {
          return {
            status: 'failed',
            note: '评论 user.uid 缺失（comment-owner-unverified）',
            result: {
              ok: false,
              reason: 'comment-owner-unverified',
              说: '这条评论的 user.uid 缺失/为空，没法确认是不是自己的评论（不按昵称猜）。没点任何东西。',
              awemeId: workId,
              cid,
            },
          }
        }

        let scope = ''
        if (commentUid === selfUid) {
          if (selfSecUid && commentSecUid && selfSecUid !== commentSecUid) {
            return {
              status: 'failed',
              note: 'uid 相同但评论 user.sec_uid 与 self 冲突（identity-mismatch）',
              result: {
                ok: false,
                reason: 'identity-mismatch',
                说: '评论的 uid 和登录账号一样，但 sec_uid 对不上（identity-mismatch），不把它当自己的评论。没点任何东西。',
                awemeId: workId,
                cid,
                commentUid,
              },
            }
          }
          scope = 'own-comment'
        } else {
          if (!authorUid) {
            return {
              status: 'failed',
              note: '评论不是自己 + 作品作者 uid 缺失（identity-unavailable）',
              result: {
                ok: false,
                reason: 'identity-unavailable',
                说: '这条评论不是登录账号的，但没拿到作品的 author.uid，没法确认是不是自己作品下别人的评论（identity-unavailable）。没点任何东西。',
                awemeId: workId,
                cid,
                commentUid,
              },
            }
          }
          if (authorUid === selfUid) {
            if (selfSecUid && authorSecUid && selfSecUid !== authorSecUid) {
              return {
                status: 'failed',
                note: '作品 author.uid 相同但 sec_uid 冲突（identity-mismatch）',
                result: {
                  ok: false,
                  reason: 'identity-mismatch',
                  说: '作品的 author.uid 和登录账号一样，但 sec_uid 对不上（identity-mismatch），不能当自己作品。没点任何东西。',
                  awemeId: workId,
                  cid,
                  commentUid,
                  workAuthorUid: authorUid,
                },
              }
            }
            scope = 'others-comment-on-own-work'
          } else {
            return {
              status: 'failed',
              note: `not-allowed：既不是自己的评论，也不是自己作品下的评论（comment uid ${commentUid.slice(0, 8)}…）`,
              result: {
                ok: false,
                reason: 'not-allowed',
                说: '这是别人作品下的别人评论——只能作品作者或评论本人删。不是登录账号自己的评论，也不是登录账号自己作品下别人的评论，所以没点任何东西。',
                awemeId: workId,
                cid,
                commentUid,
                workAuthorUid: authorUid,
              },
            }
          }
        }

        if (expectRaw.trim()) {
          const textKey = normalizeCommentText(targetText)
          const match =
            Boolean(expectKey) && Boolean(textKey) && (textKey.includes(expectKey) || expectKey.includes(textKey))
          if (!match) {
            return {
              status: 'failed',
              note: `expectText 与 API 行正文对不上（cid-mismatch）；scope=${scope}`,
              result: {
                ok: false,
                reason: 'cid-mismatch',
                说: `cid=${cid} 对应的评论正文和 expectText 对不上（或归一化后为空），不知道要删哪一条，所以没点击。`,
                scope,
                awemeId: workId,
                cid,
                commentUid,
                workAuthorUid: authorUid,
              },
            }
          }
        }

        const scopeInfo = () => ({
          scope,
          awemeId: workId,
          cid,
          text: targetText,
          commentUid,
          workAuthorUid: authorUid,
          depth: found.depth,
          ...(found.parentCid ? { parentCid: found.parentCid } : {}),
          via: scope === 'own-comment' ? 'video-menu' : 'creator-comment-manage',
        })
        const failedResult = (reason, 说, extra = {}) => ({
          status: 'failed',
          note: `${reason}; scope=${scope}`,
          result: { ...scopeInfo(), ok: false, reason, 说, ...extra },
        })
        const unknownResult = (reason, 说, extra = {}, note = '') => ({
          status: 'unknown',
          note: note || `scope=${scope}; ${reason}`,
          result: { ...scopeInfo(), ok: false, reason, 说, verified: false, ...extra },
        })

        // 2) dry：只读演练——归属与 cid/正文校验都过了，在任何菜单/删除点击之前返回。
        if (dry) {
          return {
            status: null,
            result: {
              ...scopeInfo(),
              ok: true,
              dry: true,
              verified: false,
              wouldClick: {
                via: scope === 'own-comment' ? 'video-menu' : 'creator-comment-manage',
                ...(scope === 'own-comment'
                  ? { control: 'video-comment-more', then: COMMENT_DELETE.deleteOptionText }
                  : { control: 'creator-comment-delete', then: COMMENT_DELETE.creatorDeleteText }),
                count: 1,
              },
              note: 'dry 只读：归属与 cid/正文已校验；没有点任何菜单、删除或确认，评论区不会有变化。',
            },
          }
        }

        /** 点「删除」/「删除评论」之后：等 → 有确认框则最多点一次唯一确认 → 等。返回 unknown 结果或 null。 */
        const performDeletionClick = async (controlLoc) => {
          const clicked = await clickOnce(controlLoc)
          if (!clicked.ok) {
            return unknownResult(
              'unknown',
              `点「删除」时抛了异常（${clicked.error}）。这次点击**可能已经生效**，不会重试；先人工看一眼再决定。`,
              {},
              `scope=${scope}; delete-click-error`,
            )
          }
          await page.waitForTimeout(1000)
          const probe = await page
            .evaluate(probeDeleteConfirmInPage, {
              dialogSelectors: COMMENT_DELETE.dialogs,
              buttonTexts: COMMENT_DELETE.confirmButtonTexts,
              marker: 'data-dsh-delete-confirm',
            })
            .catch(() => null)
          if (probe?.dialogFound) {
            if (Number(probe.count) !== 1 || probe.marked !== true) {
              return unknownResult(
                'confirm-not-unique',
                `点过删除后出现了确认框，但确认按钮不是唯一的（${Number(probe.count) || 0} 个）。已点过一次删除，不会重开菜单/补点。`,
                {},
                `scope=${scope}; confirm-not-unique`,
              )
            }
            const confirmLoc = page.locator('[data-dsh-delete-confirm="0"]')
            const confirmCount = await confirmLoc.count().catch(() => 0)
            if (confirmCount !== 1) {
              return unknownResult(
                'confirm-not-unique',
                '确认按钮的标记不唯一，没法确认哪一个是主按钮；不补点。',
                {},
                `scope=${scope}; confirm-not-unique`,
              )
            }
            const confirmed = await clickOnce(confirmLoc)
            if (!confirmed.ok) {
              return unknownResult(
                'unknown',
                `点确认按钮时抛了异常（${confirmed.error}）。可能已经删了，不会重试。`,
                {},
                `scope=${scope}; confirm-click-error`,
              )
            }
            await page.waitForTimeout(2000)
          }
          await page.waitForTimeout(2500)
          return null
        }

        /**
         * 回读证据判定（delete3 真机 D1 后）：
         *   主证据 = fresh read 里 target cid 消失 + 其它 before cid 全在；
         *   楼中楼还要求「该父评论的回复列表确实读到了」（reply_comment 数组 / reply 响应）。
         *   计数（topCount / 父 replyCount）仍如实算 countOk，但**不再是硬门槛**——真机
         *   D1 显示平台 replyCount 删除楼中楼后仍停在旧值 2；此时 countOk:false / countStale:true
         *   仍可 verified。只有数量变少但 target cid 还在 → targetGone:false → unknown。
         */
        const evidenceOf = (beforeSnap, afterSnap) => {
          const targetGone = beforeSnap.cids.has(cid) && !afterSnap.cids.has(cid)
          const missingOthers = [...beforeSnap.cids].filter((id) => id !== cid && !afterSnap.cids.has(id))
          const othersIntact = missingOthers.length === 0
          const beforeTopCount = beforeSnap.topCids.size
          const afterTopCount = afterSnap.topCids.size
          let parentReplyCountBefore = null
          let parentReplyCountAfter = null
          let countOk = false
          let countKind = 'topCount'
          if (found.depth === 1) {
            countKind = 'replyCount'
            const pc = found.parentCid
            parentReplyCountBefore = replyCountOf(beforeSnap.tops.find((r) => String(r?.cid ?? '') === pc))
            parentReplyCountAfter = replyCountOf(afterSnap.tops.find((r) => String(r?.cid ?? '') === pc))
            countOk =
              parentReplyCountBefore !== null &&
              parentReplyCountAfter !== null &&
              parentReplyCountAfter === parentReplyCountBefore - 1
          } else {
            countOk = afterTopCount === beforeTopCount - 1
          }
          const repliesLoadedBefore =
            found.depth === 1 ? beforeSnap.replyLoadedFor.has(String(found.parentCid)) : false
          const repliesLoadedAfter =
            found.depth === 1 ? afterSnap.replyLoadedFor.has(String(found.parentCid)) : false
          // 计数是否「没跌、像旧值」：楼中楼看父 replyCount；顶层看 topCids 数。
          const countStale =
            found.depth === 1
              ? parentReplyCountBefore !== null &&
                parentReplyCountAfter !== null &&
                parentReplyCountAfter === parentReplyCountBefore
              : afterTopCount === beforeTopCount
          const cidEvidence = targetGone && othersIntact
          const verified = found.depth === 1 ? cidEvidence && repliesLoadedAfter : cidEvidence
          return {
            targetGone,
            othersIntact,
            missingOthers,
            beforeTopCount,
            afterTopCount,
            parentReplyCountBefore,
            parentReplyCountAfter,
            countOk,
            countKind,
            countStale,
            repliesLoadedBefore,
            repliesLoadedAfter,
            verified,
          }
        }
        const verifyAndReturn = (beforeSnap, afterSnap) => {
          const ev = evidenceOf(beforeSnap, afterSnap)
          const beforeView = {
            present: true,
            ...(found.depth === 1 ? { replyCount: ev.parentReplyCountBefore } : {}),
            topCount: ev.beforeTopCount,
          }
          const afterView = {
            present: afterSnap.cids.has(cid),
            ...(found.depth === 1 ? { replyCount: ev.parentReplyCountAfter } : {}),
            topCount: ev.afterTopCount,
            othersIntact: ev.othersIntact,
            ...(found.depth === 1 ? { repliesLoaded: ev.repliesLoadedAfter } : {}),
          }
          const countLine =
            found.depth === 1
              ? `replyCount ${ev.parentReplyCountBefore}→${ev.parentReplyCountAfter}`
              : `topCount ${ev.beforeTopCount}→${ev.afterTopCount}`
          if (ev.verified) {
            return {
              status: 'ok',
              note: `scope=${scope}; targetGone=true; othersIntact=true; ${countLine}; countOk=${ev.countOk}${ev.countStale ? '; countStale=true' : ''}`,
              result: {
                ...scopeInfo(),
                ok: true,
                verified: true,
                before: beforeView,
                after: afterView,
                targetGone: true,
                othersIntact: true,
                countOk: ev.countOk,
                countStale: ev.countStale,
                countKind: ev.countKind,
                ...(found.depth === 1 ? { repliesLoaded: ev.repliesLoadedAfter } : {}),
                verifiedBy: 'cid-absent-after-reload',
              },
            }
          }
          const why = !ev.targetGone
            ? '目标 cid 还在新读到的评论数据里'
            : !ev.othersIntact
              ? `有 ${ev.missingOthers.length} 条本来在的其它评论不见了`
              : found.depth === 1 && !ev.repliesLoadedAfter
                ? '回读时没读到该父评论的回复列表（可能没展开/没加载），不能仅凭 cid 集合里没有它就当删除成功'
                : `条目数没有按预期变化（${countLine}）`
          return {
            status: 'unknown',
            note: `scope=${scope}; targetGone=${ev.targetGone}; othersIntact=${ev.othersIntact}; countOk=${ev.countOk}; countStale=${ev.countStale}; repliesLoaded=${ev.repliesLoadedAfter}; ${countLine}`,
            result: {
              ...scopeInfo(),
              ok: false,
              reason: 'unknown',
              verified: false,
              说: `点过删除，但回读没法确认：${why}。不会补点/重试；收据记 unknown。`,
              before: beforeView,
              after: afterView,
              targetGone: ev.targetGone,
              othersIntact: ev.othersIntact,
              missingOthers: ev.missingOthers.slice(0, 10),
              countOk: ev.countOk,
              countStale: ev.countStale,
              countKind: ev.countKind,
              ...(found.depth === 1
                ? { repliesLoaded: ev.repliesLoadedAfter, repliesLoadedBefore: ev.repliesLoadedBefore }
                : {}),
            },
          }
        }

        // 3) scope A：视频页「...」→「删除评论」。
        if (scope === 'own-comment') {
          const marked = await page
            .evaluate(markVideoDeleteTargetInPage, {
              cid,
              itemSelector: COMMENTS.item[0],
              textSelectors: COMMENTS.text,
              marker: 'data-dsh-delete-target',
              anchorPrefix: COMMENT_DELETE.videoAnchorPrefix,
            })
            .catch(() => null)
          if (!marked?.found) {
            return failedResult('comment-not-found', '评论接口里有这个 cid，但页面上按 cid 锚点没找到唯一的目标评论 item（或 attribute 扫到多个）。没点任何东西。', {
              byId: Boolean(marked?.byId),
              count: Number(marked?.count) || 0,
            })
          }
          const apiTextKey = normalizeCommentText(targetText)
          const domTextKey = normalizeCommentText(marked.text)
          if (apiTextKey !== domTextKey) {
            return failedResult('comment-ambiguous', '页面上按 cid 找到的评论 item 的正文和接口行对不上（归一后也不等），不敢删。没点任何东西。', {
              domText: String(marked.text ?? '').slice(0, 120),
            })
          }
          const targetLoc = page.locator('[data-dsh-delete-target="0"]')
          if ((await targetLoc.count().catch(() => 0)) !== 1) {
            return failedResult('comment-ambiguous', '目标评论的 marker 不唯一，没点。')
          }
          try {
            await targetLoc.hover({ timeout: 5000 })
          } catch {
            /* hover 失败不致命：下面 more 的唯一性/可见性仍会兜底 */
          }
          await page.waitForTimeout(500)
          const moreMarked = await page
            .evaluate(markVideoDeleteMoreInPage, {
              itemSelector: COMMENTS.item[0],
              moreSelector: COMMENT_DELETE.videoMore[0],
              targetMarker: 'data-dsh-delete-target',
              targetValue: '0',
              moreMarker: 'data-dsh-delete-more',
            })
            .catch(() => null)
          if (!moreMarked?.found || Number(moreMarked.count) !== 1) {
            return failedResult('menu-not-unique', `那条评论自己的「...」more 控件不是唯一（${Number(moreMarked?.count) || 0} 个）。没点任何东西。`, {
              moreCount: Number(moreMarked?.count) || 0,
            })
          }
          const moreLoc = page.locator('[data-dsh-delete-more="0"]')
          if ((await moreLoc.count().catch(() => 0)) !== 1) {
            return failedResult('menu-not-unique', 'more 控件的 marker 不唯一，没点。')
          }
          const opened = await clickOnce(moreLoc)
          if (!opened.ok) return failedResult('click-failed', `点「...」打开评论菜单失败：${opened.error}。没点删除。`)
          await page.waitForTimeout(900)
          const option = await page
            .evaluate(markVideoDeleteOptionInPage, {
              menuSelectors: COMMENT_DELETE.menuRoot,
              text: COMMENT_DELETE.deleteOptionText,
              marker: 'data-dsh-delete-option',
            })
            .catch(() => null)
          if (!option?.found) {
            const hits = Number(option?.count) || 0
            if (hits > 1) {
              return failedResult('delete-option-not-unique', `可见菜单里「删除评论」有 ${hits} 个，不猜点哪个。不会去点举报评论。`, { hits })
            }
            return failedResult('delete-option-not-found', '可见菜单里没有文字精确为「删除评论」的项（只有举报评论时不会去点它）。没点删除。')
          }
          const optionLoc = page.locator('[data-dsh-delete-option="0"]')
          if ((await optionLoc.count().catch(() => 0)) !== 1) {
            return failedResult('delete-option-not-unique', '「删除评论」的 marker 不唯一，不点。')
          }
          const beforeSnap = buildSnapshot('before', 'video')
          const early = await performDeletionClick(optionLoc)
          if (early) return early

          // 回读：重新导航目标视频页（监听器还在），等评论接口回来。
          phase = 'after'
          const nav2 = await openVideoPage(page, target)
          if (nav2) {
            return unknownResult('unknown', `点过删除后回读时页面没回到目标视频（${nav2.reason}）。不会重试。`, { stage: 'reload' })
          }
          const blocked2 = await gateAfterNav(page)
          if (blocked2) {
            return {
              status: 'unknown',
              note: `回读被守卫拦下：${blocked2.result?.reason}`,
              result: { ...scopeInfo(), ...blocked2.result, ok: false, verified: false },
            }
          }
          await waitFor(() => listsFor('after', 'video').length > 0 && cap.after.details.length > 0, 8000)
          if (listsFor('after', 'video').length === 0) {
            return unknownResult('unknown', '点过删除后回读没等到新的评论列表（可能网络/登录问题）。不会补点。', { stage: 'reload-no-data' })
          }

          // delete5 真机 D2：reload 后页面可能只自动加载首屏 5 条，而 before 是之前
          // action=comments(comments:all) 滚动出来的 11 条 → 不能把「还没加载」误判成
          // 10 条别人评论消失。像 comments() 一样滚「包含 comment-item 的最近可滚祖先」，
          // 直到 after 的 cid 集合覆盖 before 的其它 cid，或连续两轮不增长（真消失则到此为止）。
          const beforeOthers = [...beforeSnap.cids].filter((id) => id !== cid)
          let afterSnap = buildSnapshot('after', 'video')
          let noGrowth = 0
          for (let round = 0; round < 40 && !beforeOthers.every((id) => afterSnap.cids.has(id)); round++) {
            const sizeBefore = afterSnap.cids.size
            await page
              .evaluate(scrollCommentsInPage, { listSelector: COMMENTS.list[0], itemSelector: COMMENTS.item[0] })
              .catch(() => null)
            await waitFor(() => buildSnapshot('after', 'video').cids.size > sizeBefore, 4000)
            await settle()
            keepAlive()
            afterSnap = buildSnapshot('after', 'video')
            if (afterSnap.cids.size > sizeBefore) noGrowth = 0
            else if (++noGrowth >= 2) break
          }

          // delete5 真机 D2：唯一回复删掉后，顶层 list 的父行 reply_comment 变 null、
          // reply_comment_total 仍停在旧值 1（DOM 上仍留着「展开1条回复」）。不能把
          // 「顶层 list 没有 reply_comment 数组」直接当作没读到：点开这个展开入口，
          // 若 reply 接口**成功**返回 {comments:null,total:0,has_more:0}，就是「回复
          // 列表确实读到了、里面没有目标」的证据。只有 depth1 且当前快照没有 loaded
          // 证据时才尝试一次；0/多/点击失败都不补点，最终仍是 unknown。
          if (found.depth === 1 && !afterSnap.replyLoadedFor.has(String(found.parentCid))) {
            const repliesBeforeExpand = cap.after.replies.length
            const expand = await page
              .evaluate(markVideoReplyDeleteExpandInPage, {
                parentCid: found.parentCid,
                itemSelector: COMMENTS.item[0],
                anchorPrefix: COMMENT_DELETE.videoAnchorPrefix,
                marker: 'data-dsh-delete-expand',
              })
              .catch(() => null)
            if (expand?.found && Number(expand.count) === 1) {
              const expandLoc = page.locator('[data-dsh-delete-expand="0"]')
              if ((await expandLoc.count().catch(() => 0)) === 1) {
                const expanded = await clickOnce(expandLoc)
                if (expanded.ok) {
                  await waitFor(() => cap.after.replies.length > repliesBeforeExpand, 4000)
                  await settle()
                  afterSnap = buildSnapshot('after', 'video')
                }
              }
            }
          }
          return verifyAndReturn(beforeSnap, afterSnap)
        }

        // 4) scope B：创作者中心「评论管理」。
        await page
          .goto(COMMENT_DELETE.creatorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
          .catch((error) => logger?.warn?.(`打不开创作者中心评论管理：${error?.message ?? error}`))
        const blockedCreator = await gateAfterNav(page)
        if (blockedCreator) return blockedCreator
        // 按当前 phase 取 creator list：after reload 后 pickCreatorWork 还要能再选一次作品。
        const creatorLists = () => cap[phase].lists.filter((l) => l.platform === 'creator')
        await page.waitForTimeout(800)
        let creatorListReady = await waitFor(() => creatorLists().length > 0, 20000)
        if (!creatorListReady) {
          // delete7：首次冷启动可能 >8s（真机实测首次 list/select 3.2–3.5s，仍留足余量）。
          // 等 20s 仍没有：只读 reload 一次（不点任何控件），再等 20s。
          await page
            .goto(COMMENT_DELETE.creatorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
            .catch((error) => logger?.warn?.(`重载创作者中心评论管理失败：${error?.message ?? error}`))
          const blockedReload = await gateAfterNav(page)
          if (blockedReload) return blockedReload
          await page.waitForTimeout(800)
          creatorListReady = await waitFor(() => creatorLists().length > 0, 20000)
        }
        if (!creatorListReady) {
          return failedResult(
            'work-mismatch',
            '创作者中心评论管理页等了 20s×2（含一次只读 reload）仍没等到评论列表请求，确认不了当前选中作品是不是目标的（work-mismatch）。没点任何东西。',
          )
        }
        const currentCreatorRecord = () => creatorLists()[creatorLists().length - 1]
        const pickCreatorWork = async () => {
          if (!workTitle) {
            return { ok: false, 说: '当前创作者中心选中的不是目标作品，且没拿到作品标题，没法在抽屉里认它（work-mismatch）。' }
          }
          const picker = await findUnique(page, COMMENT_DELETE.creatorWorkPicker)
          if (!picker.ok) {
            return { ok: false, 说: '当前选中的不是目标作品，也没找到唯一的「选择作品」按钮（work-mismatch）。没点任何东西。', count: picker.count }
          }
          const pickerClicked = await clickOnce(picker.loc)
          if (!pickerClicked.ok) return { ok: false, 说: `点「选择作品」失败：${pickerClicked.error}。没点删除。` }
          await page.waitForTimeout(1200)
          const options = await page
            .evaluate(collectCreatorWorkOptionsInPage, {
              workRowSelector: COMMENT_DELETE.creatorWorkRow,
              workTitleSelector: COMMENT_DELETE.creatorWorkTitle,
              marker: 'data-dsh-delete-work',
            })
            .catch(() => null)
          const list = Array.isArray(options) ? options : []
          const wantTitle = normalizeCommentText(workTitle)
          const hits = list
            .map((option, index) => ({ ...option, index }))
            .filter((option) => wantTitle && normalizeCommentText(option.title) === wantTitle)
          if (hits.length !== 1) {
            return { ok: false, 说: `「选择作品」抽屉里按作品标题命中 ${hits.length} 个（要恰好 1 个）；不猜（work-mismatch）。没点删除。`, hits: hits.length }
          }
          const listBefore = creatorLists().length
          const optionLoc = page.locator(`[data-dsh-delete-work="${hits[0].index}"]`)
          if ((await optionLoc.count().catch(() => 0)) !== 1) {
            return { ok: false, 说: '选择作品的目标选项不唯一，没点（work-mismatch）。' }
          }
          const optionClicked = await clickOnce(optionLoc)
          if (!optionClicked.ok) return { ok: false, 说: `点目标作品选项失败：${optionClicked.error}（work-mismatch）。` }
          await page.waitForTimeout(1200)
          await waitFor(
            () => creatorLists().length > listBefore && currentCreatorRecord()?.awemeId === workId,
            20000,
          )
          if (currentCreatorRecord()?.awemeId === workId) {
            await page.waitForTimeout(600)
            return { ok: true }
          }
          return { ok: false, 说: '选择作品后评论列表请求的 aweme_id 仍不是目标（work-mismatch）。没点删除。' }
        }
        if (currentCreatorRecord()?.awemeId !== workId) {
          const picked = await pickCreatorWork()
          if (!picked.ok) return failedResult('work-mismatch', picked.说, { ...(picked.hits !== undefined ? { hits: picked.hits } : {}) })
          if (currentCreatorRecord()?.awemeId !== workId) {
            return failedResult('work-mismatch', '评论列表请求的 aweme_id 不是目标作品，没点任何东西。')
          }
        }

        const collectCreatorRows = async () => {
          const rows = await page
            .evaluate(collectCreatorCommentRowsInPage, {
              textClassPart: 'comment-content-text',
              usernameSelector: COMMENT_DELETE.creatorUsername,
              usernameBadgeSelector: COMMENT_DELETE.creatorUsernameBadge,
              operationsClassPart: 'operations',
              loadMoreClassPart: 'load-more',
              deleteText: COMMENT_DELETE.creatorDeleteText,
              controlMarker: 'data-dsh-delete-control',
              loadMoreMarker: 'data-dsh-delete-loadmore',
            })
            .catch(() => null)
          return Array.isArray(rows) ? rows : null
        }
        const matchCreatorRows = (rows, wantText, wantUser) => {
          const textKey = normalizeCommentText(wantText)
          const userKey = normalizeCommentText(wantUser)
          if (!textKey || !userKey) return []
          return rows
            .map((row, index) => ({ row, index }))
            .filter(
              ({ row }) =>
                normalizeCommentText(row?.text) === textKey && normalizeCommentText(row?.user) === userKey,
            )
        }
        const expandCreatorReplies = async (parentRow) => {
          const rows = await collectCreatorRows()
          if (!rows) return { ok: false, reason: 'not-unique', hits: 0 }
          const hits = matchCreatorRows(rows, parentRow?.text, parentRow?.user?.nickname)
          if (hits.length !== 1) return { ok: false, reason: 'not-unique', hits: hits.length, stage: 'parent-row' }
          const loadMoreLoc = page.locator(`[data-dsh-delete-loadmore="${hits[0].index}"]`)
          const lmCount = await loadMoreLoc.count().catch(() => 0)
          if (lmCount !== 1) return { ok: false, reason: 'comment-not-found', stage: 'load-more', count: lmCount }
          const clicked = await clickOnce(loadMoreLoc)
          if (!clicked.ok) return { ok: false, reason: 'click-failed', error: clicked.error }
          await page.waitForTimeout(1000)
          await settle()
          return { ok: true }
        }

        let creatorFound = locateTargetIn('before', 'creator')
        if (!creatorFound) {
          if (found.depth === 1) {
            const creatorSnap0 = buildSnapshot('before', 'creator')
            const parentRowForExpand =
              creatorSnap0.tops.find((r) => String(r?.cid ?? '') === found.parentCid) || found.parentRow
            if (!parentRowForExpand) {
              return failedResult('comment-not-found', '创作者中心的评论列表里找不到这条楼中楼的父评论，没法展开定位。没点任何东西。')
            }
            const repliesBeforeExpand = cap.before.replies.filter((r) => r.platform === 'creator').length
            const expanded = await expandCreatorReplies(parentRowForExpand)
            if (!expanded.ok) {
              return failedResult(
                expanded.reason === 'click-failed' ? 'click-failed' : expanded.reason,
                expanded.reason === 'not-unique'
                  ? `创作者中心里父评论行不唯一/找不到（${expanded.hits} 行），没点任何东西。`
                  : '创作者中心的「查看N条回复」按钮找不到/唯一性不足，没法展开目标楼中楼。没点任何东西。',
                { stage: expanded.stage ?? '', hits: expanded.hits ?? expanded.count ?? 0 },
              )
            }
            await waitFor(() => cap.before.replies.filter((r) => r.platform === 'creator').length > repliesBeforeExpand, 8000)
            creatorFound = locateTargetIn('before', 'creator')
          }
        }
        if (!creatorFound) {
          return failedResult('comment-not-found', '创作者中心的评论数据里找不到目标 cid（首屏/展开后的回复里都没有）。不滚不猜，没点任何东西。')
        }
        const creatorRow = creatorFound.row
        targetRow = creatorRow
        targetText = String(creatorRow?.text ?? targetText)
        const creatorRowNickname = String(creatorRow?.user?.nickname ?? '')
        const rowsForClick = await collectCreatorRows()
        if (!rowsForClick) {
          return failedResult('not-unique', '创作者中心评论行 DOM 读不到，没点任何东西。')
        }
        const rowHits = matchCreatorRows(rowsForClick, creatorRow?.text, creatorRowNickname)
        if (rowHits.length !== 1) {
          return failedResult('not-unique', `创作者中心评论行按「昵称+归一正文」命中 ${rowHits.length} 行（要恰好 1 行）。没点任何东西。`, {
            hits: rowHits.length,
          })
        }
        const rowHit = rowHits[0]
        if (rowHit.row?.deleteCount !== undefined && Number(rowHit.row.deleteCount) !== 1) {
          return failedResult('delete-control-not-unique', `这条评论自己的「删除」控件有 ${Number(rowHit.row.deleteCount) || 0} 个，不点。`, {
            deleteCount: Number(rowHit.row.deleteCount) || 0,
          })
        }
        const controlLoc = page.locator(`[data-dsh-delete-control="${rowHit.index}"]`)
        const controlCount = await controlLoc.count().catch(() => 0)
        if (controlCount !== 1) {
          return failedResult('delete-control-not-unique', `这条评论自己的「删除」控件 marker 不唯一（${controlCount} 个），不点。`, {
            deleteCount: controlCount,
          })
        }

        const beforeSnap = buildSnapshot('before', 'creator')
        const creatorParentRow =
          beforeSnap.tops.find((r) => String(r?.cid ?? '') === found.parentCid) || found.parentRow || null
        const early = await performDeletionClick(controlLoc)
        if (early) return early

        phase = 'after'
        await page
          .goto(COMMENT_DELETE.creatorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
          .catch((error) => logger?.warn?.(`回读打不开创作者中心：${error?.message ?? error}`))
        const blockedAfterCreator = await gateAfterNav(page)
        if (blockedAfterCreator) {
          return {
            status: 'unknown',
            note: `回读被守卫拦下：${blockedAfterCreator.result?.reason}`,
            result: { ...scopeInfo(), ...blockedAfterCreator.result, ok: false, verified: false },
          }
        }
        await page.waitForTimeout(800)
        let afterCreatorListReady = await waitFor(() => creatorLists().length > 0, 20000)
        if (!afterCreatorListReady) {
          // 回读时也可能冷启动/首屏漏发：只读 reload 一次，再等 20s。
          await page
            .goto(COMMENT_DELETE.creatorUrl, { waitUntil: 'domcontentloaded', timeout: 30000 })
            .catch((error) => logger?.warn?.(`回读重载创作者中心失败：${error?.message ?? error}`))
          const blockedAfterReload = await gateAfterNav(page)
          if (blockedAfterReload) {
            return {
              status: 'unknown',
              note: `回读 reload 后被守卫拦下：${blockedAfterReload.result?.reason}`,
              result: { ...scopeInfo(), ...blockedAfterReload.result, ok: false, verified: false },
            }
          }
          await page.waitForTimeout(800)
          afterCreatorListReady = await waitFor(() => creatorLists().length > 0, 20000)
        }
        if (!afterCreatorListReady) {
          return unknownResult('unknown', '点过删除后回读没等到创作者中心的评论列表。不会补点。', { stage: 'reload-no-data' })
        }
        if (currentCreatorRecord()?.awemeId !== workId) {
          // delete7 真机 D3：重新进入评论管理页后默认又回到最新作品（之前选过的不保持）。
          // 回读若不在目标作品，需要像删除前一样按标题重选一次（只读切换，不算重试删除）。
          const pickedAfter = await pickCreatorWork()
          if (!pickedAfter.ok) {
            return unknownResult(
              'unknown',
              `回读时创作者中心当前作品不是目标，自动重选目标作品失败：${pickedAfter.说}`,
              { stage: 'after-work-mismatch' },
            )
          }
        }
        if (currentCreatorRecord()?.awemeId !== workId) {
          return unknownResult('unknown', '回读时创作者中心当前选中的作品不是目标（aweme_id 对不上）。不会补点。', {
            stage: 'after-work-mismatch',
          })
        }
        if (found.depth === 1 && creatorParentRow) {
          const repliesBeforeExpand = cap.after.replies.filter((r) => r.platform === 'creator').length
          const expandedAfter = await expandCreatorReplies(creatorParentRow)
          if (expandedAfter.ok) {
            await waitFor(
              () => cap.after.replies.filter((r) => r.platform === 'creator').length > repliesBeforeExpand,
              8000,
            )
          }
        }
        const afterSnap = buildSnapshot('after', 'creator')
        return verifyAndReturn(beforeSnap, afterSnap)
      } finally {
        detach()
      }
    })
  }

  // 顶层发评论已搬到 comment.js；write-core / comment-core 的 helper 与参数校验由这里注入。
  const { comment } = createCommentActions({
    normalizeCommentImages,
    COMMENT_TEXT_MAX,
    resolveTarget,
    writeSession,
    openVideoPage,
    gateAfterNav,
    keepAlive,
    dumpShot,
    findUnique,
    clickOnce,
    openCommentArea,
    readCommentTexts,
    readCommentEntries,
    stageCommentImage,
    typeInto,
    typeIntoNoteEditor,
    locateNoteSend,
    probeSecondVerify,
    commentImageDiagnostics,
  })

  // 回复评论已搬到 reply.js；write-core / comment-core 的 helper 与参数校验由这里注入。
  const { reply } = createReplyActions({
    normalizeCommentImages,
    COMMENT_TEXT_MAX,
    resolveTarget,
    writeSession,
    openVideoPage,
    gateAfterNav,
    keepAlive,
    dumpShot,
    findUnique,
    clickOnce,
    openCommentArea,
    stageCommentImage,
    typeInto,
    readNoteEditor,
    activateNoteInput,
    typeIntoNoteEditor,
    locateNoteSend,
    probeSecondVerify,
    commentImageDiagnostics,
  })

  const { like, favorite } = createToggleActions({ browser, gate, guard, keepAlive, dumpShot, findUnique, clickOnce, resolveTargets, openVideoPage })
  return { like, comment, reply, deleteComment, favorite }
}
