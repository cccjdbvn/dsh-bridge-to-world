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
export * from './page-helpers.js'
import { createToggleActions } from './toggles.js'
import { createWriteCore } from './write-core.js'
import { createCommentCore, commentImageDiagnostics } from './comment-core.js'
import { createCommentActions } from './comment.js'
import { createReplyActions } from './reply.js'
import { createDeleteCommentActions } from './delete-comment.js'
export { landedOnTarget } from './write-core.js'
export { STAT_TOGGLE_WAIT_MS, STAT_SETTLE_WAIT_MS, parseDisplayCount, countToggleEvidence, selectStatRows } from './toggles.js'
import { COMMENT_IMAGE } from './selectors.js'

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

  // 删除评论已搬到 delete-comment.js；write-core 的 helper 与 logger 由这里注入。
  const { deleteComment } = createDeleteCommentActions({
    resolveTarget,
    writeSession,
    openVideoPage,
    gateAfterNav,
    keepAlive,
    findUnique,
    clickOnce,
    logger,
  })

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
