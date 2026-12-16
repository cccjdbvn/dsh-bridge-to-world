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
import { canonicalVideoUrl, normalizeCommentText, noteIdFromUrl, scrollCommentsInPage, videoIdFromUrl } from './index.js'
import { interactionKey } from './gate.js'
import { COMMENT_DELETE, COMMENT_IMAGE, COMMENTS, INTERACT, NOTE, NOTE_COMMENT } from './selectors.js'
import { isBrowserClosedError } from '../browser/index.js'

/** 评论/回复正文上限（规格书 S-12-B 标 [待验证]，先用 200 字兜住）。 */
export const COMMENT_TEXT_MAX = 200

/** 点完开关后等多久再回读（规格书 800–1200ms，取中值）。 */
export const STAT_TOGGLE_WAIT_MS = 1000

/**
 * 判「本来就已经是目标态」时要再等一拍、读第二次，两次一致才算数。
 * 原因：真机上刚加载完的那几秒，状态镜像可能还是缓存值（2026-12-14 实测见过一次
 * 「实际未收藏、镜像先报 is-collected」）。一次就读到「已激活」会变成假 already
 * （=假 verified），所以这里多花 1.2 秒把它挡住。
 */
export const STAT_SETTLE_WAIT_MS = 1200

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

/**
 * 把页面上的数字文本解析成数值：`2319` → 精确值；`10.6万` / `1.2亿` → 约值。
 * `exact:false` 表示显示被四舍五入过（点赞数 106000 和 106001 都显示 `10.6万`），
 * 这种数**不能**拿来当「±1」的证据。
 */
export function parseDisplayCount(text) {
  const value = String(text ?? '').replace(/[\s,，]/g, '').trim()
  const match = value.match(/^(\d+(?:\.\d+)?)(万|w|W|亿)?$/)
  if (!match) return null
  const number = Number(match[1])
  if (!Number.isFinite(number)) return null
  const unit = match[2] ?? ''
  if (unit === '万' || unit === 'w' || unit === 'W') return { value: number * 10000, exact: false, unit: '万' }
  if (unit === '亿') return { value: number * 100000000, exact: false, unit: '亿' }
  return { value: number, exact: true, unit: '' }
}

/**
 * 数字文本的翻转证据：`yes` / `no` / `unknown`。
 * 只在**两边都是精确整数**时才敢说 ±1；`10.6万` 那种四舍五入值一律 `unknown`
 * （真机实测这条视频点赞显示 `10.6万`，点完还是 `10.6万`）。
 */
export function countToggleEvidence(target, beforeText, afterText) {
  const before = parseDisplayCount(beforeText)
  const after = parseDisplayCount(afterText)
  if (!before || !after) return 'unknown'
  if (!before.exact || !after.exact) return 'unknown'
  const delta = after.value - before.value
  if (delta === 0) return 'no'
  if (target === true && delta === 1) return 'yes'
  if (target === false && delta === -1) return 'yes'
  return 'unknown'
}

/**
 * 从「统计按钮那一排」的候选里按位置认角色（纯函数，可单测）。
 *
 * 真机上这一排只有顺序是稳定的：x 升序 0=点赞、1=评论、2=收藏、3=分享。
 * 两层筛选：
 *   1. **外层优先**：候选里可能同时命中「按钮」和它里面的一层 div，里层不是可点区域，
 *      留着会把位置序号带偏，所以被别的候选包住的先剔掉；
 *   2. 按 `x`（同 x 再按 `y`）升序排，按 `INTERACT.statsRow.index` 取第几个。
 *
 * 候选少于 `minCount` → `not-unique`（附候选数量与各自位置，便于排查），**不猜**。
 */
export function selectStatRows(candidates, { role } = {}) {
  const config = INTERACT.statsRow
  const rows = Array.isArray(candidates)
    ? candidates.filter((row) => row && Number.isFinite(Number(row.index)) && Number.isFinite(Number(row.x)))
    : []
  const contains = (row) => (Array.isArray(row.contains) ? row.contains.map(Number) : [])
  const outer = rows.filter((row) => !rows.some((other) => other !== row && contains(other).includes(Number(row.index))))
  const ordered = [...outer].sort((a, b) => Number(a.x) - Number(b.x) || Number(a.y) - Number(b.y))
  const positions = ordered.map((row) => ({
    index: Number(row.index),
    x: Math.round(Number(row.x)),
    y: Math.round(Number(row.y)),
    width: Math.round(Number(row.width ?? 0)),
    height: Math.round(Number(row.height ?? 0)),
    text: String(row.text ?? '').slice(0, 20),
  }))
  const wantIndex = config.index[String(role)]
  if (ordered.length < config.minCount || wantIndex === undefined || wantIndex >= ordered.length) {
    return { ok: false, reason: 'not-unique', hits: ordered.length, positions }
  }
  return { ok: true, chosen: positions[wantIndex], hits: ordered.length, positions }
}

/** 空白归一：回读比对时别被换行/全角空格骗了。 */
export function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 多重集差集：`after` 里比 `before` **多出来**的条目（同一条重复也按次数算）。
 * 评论回读必须用它 —— 只判「文本存在于页面」会把「页面里本来就有同一句话」
 * 误当成「我发的那条」（F2）。
 */
export function addedCommentTexts(before, after) {
  const left = new Map()
  for (const row of before ?? []) {
    // F1：比较用归一键（表情占位/emoji/标点/空白），返回的仍是原文（newTexts 是给人看的）。
    const key = normalizeCommentText(row)
    left.set(key, (left.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after ?? []) {
    const key = normalizeCommentText(row)
    const remain = left.get(key) ?? 0
    if (remain > 0) left.set(key, remain - 1)
    else added.push(String(row ?? ''))
  }
  return added
}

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
 * 评论条目多重集差集（带图回读用）：key = 正文 + 图片 src 列表。
 * 只要新出现的条目里有「正文匹配 + 至少一张图」才算发成功（F2 同款：不能拿旧条目充数）。
 */
export function addedCommentEntries(before, after) {
  const keyOf = (row) => {
    const text = normalizeCommentText(row?.text)
    const images = Array.isArray(row?.images) ? [...row.images].map(String).sort().join(',') : ''
    return `${text}|${images}`
  }
  const left = new Map()
  for (const row of before ?? []) {
    const key = keyOf(row)
    left.set(key, (left.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after ?? []) {
    const key = keyOf(row)
    const remain = left.get(key) ?? 0
    if (remain > 0) left.set(key, remain - 1)
    else added.push(row)
  }
  return added
}

/** 归一 key 的非空包含：wantKey 为空（纯表情/纯标点）或候选归一键为空 → 一律 false（fail closed）。 */
function commentTextMatches(candidate, wantKey) {
  if (!wantKey) return false
  const key = normalizeCommentText(candidate)
  return Boolean(key) && key.includes(wantKey)
}

/** 新增 nested 条目里找「正文匹配（带图时 imageCount>0）」的那一条；空 wantKey 不匹配任何东西。 */
function matchAddedNestedReply(addedEntries, wantKey, needImage) {
  if (!wantKey) return null
  for (const row of addedEntries ?? []) {
    if (!commentTextMatches(row?.text, wantKey)) continue
    if (needImage && !(Number(row?.imageCount) > 0)) continue
    return row
  }
  return null
}

/** 页面真的停在目标视频上吗（F1：导航失败后不许在旧页面上点）。 */
export function landedOnTarget(landedUrl, target) {
  const landed = String(landedUrl ?? '')
  const wanted = String(target?.videoId ?? '')
  if (wanted) {
    // 视频页 /video/{id} 与图文页 /note/{id} 都认：图文作品没有 /video/ 段，
    // 只用 videoIdFromUrl 会把「已经停在图文页」误判成 wrong-page。
    return videoIdFromUrl(landed) === wanted || noteIdFromUrl(landed) === wanted
  }
  // 图文（/note/）没有 /video/ 段：用规范地址比对。
  const canonical = canonicalVideoUrl(landed)
  return Boolean(canonical) && canonical === String(target?.url ?? '')
}

/** 把 stageCommentImage 失败时的定位诊断（候选列表 / 选择器命中数 / 激活编辑器摘要）带进公开结果。 */
function commentImageDiagnostics(staged) {
  const out = {}
  for (const key of ['candidates', 'selectors', 'activeEditor']) {
    if (staged && staged[key] !== undefined) out[key] = staged[key]
  }
  return out
}

// ── 页内函数：**不能引用模块里的任何变量**（playwright 只把源码送过去）─────────

/**
 * 收集「标题下方那一排统计按钮」的候选（只收集 + 打标记，不判断）。
 *
 * 为什么按几何 + 顺序认：真机上点赞/评论/收藏都没有 data-e2e（只有分享有），
 * 这一排里唯一稳定的线索就是「同一行、从左到右」的顺序。这里只负责把候选
 * 连同几何信息带出去，排序与取第几个在模块里的 `selectStatRows()`。
 *
 * 每个候选都打 `args.marker="<节点序号>"`，后面点它时用属性选择器精确落到元素本身，
 * 不用 nth-child 这种改一层 DOM 就错位的路径。
 */
async function collectStatRowsInPage(args) {
  const root = document.querySelector(args.root)
  if (!root) return { found: false, reason: 'no-root', candidates: [] }
  // 上一次定位留下的标记先清掉，免得同一页里旧标记和新标记撞车。
  for (const stale of document.querySelectorAll(`[${args.marker}]`)) stale.removeAttribute(args.marker)
  const nodes = [...root.querySelectorAll(args.cell)]
  const candidates = []
  for (let index = 0; index < nodes.length; index++) {
    const el = nodes[index]
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue
    if (rect.width < args.minWidth || rect.width > args.maxWidth) continue
    if (rect.height < args.minHeight || rect.height > args.maxHeight) continue
    if (!el.querySelector('svg')) continue
    const text = String(el.innerText || '').trim()
    if (!/^\d/.test(text)) continue
    const contains = []
    for (let other = 0; other < nodes.length; other++) {
      if (other !== index && el.contains(nodes[other])) contains.push(other)
    }
    candidates.push({
      index,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      text: text.slice(0, 40),
      contains,
    })
    el.setAttribute(args.marker, String(index))
  }
  return { found: true, candidates }
}

/**
 * 读一次「状态镜像 + 目标按钮自身」的快照。
 *
 * 状态镜像就是 `[data-e2e="video-player-digg"]` / `[data-e2e="video-player-collect"]`：
 * 真机上它们是 0×0 的隐藏元素，**不能点**，但带着 `data-e2e-state`
 * （点赞 `video-player-no-digged` ↔ `video-player-is-digged`，
 * 收藏 `video-player-no-collect` ↔ `video-player-is-collected`，实测点后 1.6s/3.6s 都稳定）。
 * 目标按钮自身的 class 与数字文本一起带回来，只在读不到镜像时当辅助证据。
 */
async function readToggleStateInPage(args) {
  const offWords = Array.isArray(args.offWords) ? args.offWords : []
  const samples = []
  for (const selector of args.selectors) {
    for (const el of document.querySelectorAll(selector)) {
      const state = String(el.getAttribute('data-e2e-state') || el.getAttribute('data-state') || '')
      const pressedRaw = el.getAttribute('aria-pressed')
      const pressed = pressedRaw === 'true' ? true : pressedRaw === 'false' ? false : null
      if (!state && pressed === null) continue
      if (pressed !== null) {
        samples.push({ selector, state, pressed, on: pressed, signal: 'aria-pressed' })
        continue
      }
      const lower = state.toLowerCase()
      const offHit = offWords.some((word) => lower.includes(String(word).toLowerCase()))
      samples.push({ selector, state, pressed: null, on: !offHit, signal: 'data-e2e-state' })
    }
  }
  const target = document.querySelector(`[${args.marker}="${args.index}"]`)
  const onSet = [...new Set(samples.map((sample) => sample.on))]
  let state
  if (!samples.length) state = { found: false, on: null, signal: '', state: '' }
  else if (onSet.length > 1) state = { found: true, on: null, signal: 'disagree', state: '', samples: samples.slice(0, 4) }
  else state = { found: true, on: onSet[0], signal: samples[0].signal, state: samples[0].state, samples: samples.length }
  return {
    state,
    target: {
      found: Boolean(target),
      cls: target && typeof target.className === 'string' ? target.className : '',
      text: target ? String(target.innerText || '').trim().slice(0, 40) : '',
    },
  }
}

/**
 * 第二套布局（图文页 / 沉浸式）：没有 `detail-video-info` 时，点赞/收藏就是播放器上
 * **可见的** `video-player-digg` / `video-player-collect` 按钮本身。
 *
 * 与「标题下方那一排」不同，这里不需要按顺序认：选择器直接指向角色（真机证据见
 * selectors.js 的 INTERACT.immersive）。只认「可见 + 宽高 > 门槛」的那一个，
 * 多于一个 → 不猜（`unique:false`），一个都没有 → `found:false` 并带回试过的选择器。
 * 命中后把 `marker="0"` 打在按钮本身，后续点它、读它状态都走这个属性，不走 nth-child。
 */
async function locateImmersiveButtonInPage(args) {
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (!(rect.width > 0 && rect.height > 0)) return false
    const style = getComputedStyle(el)
    return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) !== 0
  }
  for (const stale of document.querySelectorAll(`[${args.marker}]`)) stale.removeAttribute(args.marker)
  const hits = []
  for (const selector of args.selectors) {
    for (const el of document.querySelectorAll(selector)) {
      if (!visible(el)) continue
      const rect = el.getBoundingClientRect()
      if (rect.width < args.minWidth || rect.height < args.minHeight) continue
      hits.push({
        el,
        selector,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    }
  }
  if (!hits.length) {
    return {
      found: false,
      unique: false,
      hits: 0,
      positions: [],
      tried: args.selectors,
      statsRoot: Boolean(document.querySelector(args.root)),
    }
  }
  const positions = hits.map((row) => ({
    index: '0',
    selector: row.selector,
    x: row.x,
    y: row.y,
    width: row.width,
    height: row.height,
  }))
  if (hits.length > 1) return { found: true, unique: false, hits: hits.length, positions }
  hits[0].el.setAttribute(args.marker, '0')
  return { found: true, unique: true, hits: 1, positions, chosen: positions[0] }
}

/**
 * 读一次评论面板的布局（只读，**不点、不输入**）：
 *   · `videoInfo`：有 `[data-e2e="detail-video-info"]` = 视频页 → 走老链路；
 *   · `panelOpen`：评论区已经打开（输入容器/评论列表/Draft 编辑器在 DOM 里），
 *     用来避免「已经开着又点一次图标把它关掉」；
 *   · `items` / `firstText`：评论条目数与第一条正文（发送前的基线）。
 */
async function probeCommentPanelInPage(args) {
  const visible = (el) => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  // 图文页关闭态：评论项/输入容器都在 DOM 里，但**全是 0×0 的预渲染副本**。
  // 只看「有尺寸」的实例，否则会把「关着」误判成「已开」，点图标那步被跳过。
  const items = [...document.querySelectorAll(args.itemSelector)].filter(visible)
  const first = items[0] || null
  return {
    videoInfo: Boolean(document.querySelector(args.videoRoot)),
    noteDetail: Boolean(document.querySelector(args.noteDetail)),
    panelOpen: args.panelSelectors.some((selector) => [...document.querySelectorAll(selector)].some(visible)),
    items: items.length,
    firstText: String(first?.innerText || '').trim().slice(0, 400),
  }
}

/**
 * 当前焦点是不是可编辑的评论输入区：
 *   · `editable`：`contenteditable`（Draft.js 的 `.public-DraftEditor-content`）；
 *   · `width` / `height`：**必须 > 0** —— 真机上没激活时是 0×0，激活后才 188×22；
 *   · `text`：编辑器 `innerText`（输入后回读比对）；
 *   · `placeholder` / `replyMode`：回复评论时确认「真的在回复那条评论」，
 *     确认不了就绝不发送（否则会变成一条新的顶层评论）。
 */
export async function readActiveEditorInPage(args) {
  const el = document.activeElement
  const rect = el && typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
  const editable = Boolean(el && (el.isContentEditable === true || el.getAttribute?.('contenteditable') === 'true'))
  const width = Math.round(Number(rect?.width) || 0)
  const height = Math.round(Number(rect?.height) || 0)
  const inputHolder = args?.inputHolder || '.comment-input-container'
  let placeholder = ''
  let insideCommentItem = false
  let holder = el || null
  if (el?.closest) {
    holder = el.closest(inputHolder) || el
    const ph = holder.querySelector?.('[data-placeholder], [class*="placeholder"], [class*="Placeholder"]') || null
    placeholder = String(
      el.getAttribute?.('data-placeholder') ||
        el.getAttribute?.('placeholder') ||
        el.getAttribute?.('aria-label') ||
        ph?.getAttribute?.('data-placeholder') ||
        ph?.innerText ||
        '',
    ).trim()
    insideCommentItem = Boolean(el.closest(args.itemSelector))
  }
  const legacyReplyMode = /回复|@/.test(placeholder) || insideCommentItem
  const strictRequested = Boolean(args?.targetCid || args?.targetMarker)
  let replyMode = legacyReplyMode
  let replyChip = null
  let replyTarget = null
  let replyReason = ''

  if (strictRequested) {
    // §8（2026-12-16）：note 回复态 strict 判据。只有传了 targetCid/targetMarker 才走这里；
    // 其它旧调用（activateNoteInput / typeIntoNoteEditor）不受影响，仍用旧 replyMode。
    replyMode = false
    replyReason = 'no-editor'
    const editorOk = Boolean(el && editable && width > 0 && height > 0)
    if (editorOk) {
      const itemSelector = args.itemSelector || '[data-e2e="comment-item"]'
      const anchorPrefix = String(args.anchorPrefix || 'tooltip_')
      const targetCid = String(args.targetCid ?? '')
      const statsSelectors =
        Array.isArray(args.replyStatsSelectors) && args.replyStatsSelectors.length
          ? args.replyStatsSelectors
          : Array.isArray(args.statsSelectors) && args.statsSelectors.length
            ? args.statsSelectors
            : ['.comment-item-stats-container']
      const replyActiveWords =
        Array.isArray(args.replyActiveWords) && args.replyActiveWords.length ? args.replyActiveWords : ['回复中']
      const userSelectors =
        Array.isArray(args.userSelectors) && args.userSelectors.length
          ? args.userSelectors
          : [".comment-item-info-wrap a[href*='/user/']"]
      const textSelectors =
        Array.isArray(args.textSelectors) && args.textSelectors.length
          ? args.textSelectors
          : ['.comment-item-info-wrap + div', "[class*='comment-item-content']"]
      const visible = (node) => {
        if (!node || typeof node.getBoundingClientRect !== 'function') return false
        const r = node.getBoundingClientRect()
        return Number(r?.width) > 0 && Number(r?.height) > 0
      }
      const ownFirst = (item, selectors) => {
        for (const selector of selectors) {
          let nodes = []
          try {
            nodes = [...item.querySelectorAll(selector)]
          } catch {
            nodes = []
          }
          for (const node of nodes) {
            try {
              if (typeof node.closest !== 'function' || node.closest(itemSelector) !== item) continue
            } catch {
              continue
            }
            return String(node.innerText || node.textContent || '').trim()
          }
        }
        return ''
      }
      const ownStatsTexts = (item) => {
        const out = []
        for (const selector of statsSelectors) {
          let nodes = []
          try {
            nodes = [...item.querySelectorAll(selector)]
          } catch {
            nodes = []
          }
          for (const node of nodes) {
            try {
              if (typeof node.closest !== 'function' || node.closest(itemSelector) !== item) continue
            } catch {
              continue
            }
            out.push(String(node.innerText || node.textContent || ''))
          }
        }
        return out
      }
      const itemReplying = (item) =>
        ownStatsTexts(item).some((text) => replyActiveWords.some((word) => word && text.includes(String(word))))
      const ownCidOf = (item) => {
        let anchors = []
        try {
          anchors = [...item.querySelectorAll('[id]')]
        } catch {
          anchors = []
        }
        for (const node of anchors) {
          try {
            if (typeof node.closest !== 'function' || node.closest(itemSelector) !== item) continue
          } catch {
            continue
          }
          const raw = String(node.id ?? node.getAttribute?.('id') ?? '')
          if (!raw.startsWith(anchorPrefix)) continue
          const rest = raw.slice(anchorPrefix.length)
          if (/^\d{6,32}$/.test(rest)) return rest
        }
        return ''
      }
      const normalizeName = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().replace(/作者$/, '')
      const normalizeText = (value) => {
        let s = String(value ?? '')
          .replace(/[\u200b-\u200d\ufeff]/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        s = s.replace(/(?:…+|\.{3,}|。{2,})$/g, '').trim()
        return s.replace(/[\s，,。.!！?？、；;：:""''“”‘’（）()【】\[\]…]/g, '')
      }

      // 输入容器：取包含当前编辑器的最外层 inputHolder（真机 chip 在外层
      // .comment-input-container，编辑器所在内层 .comment-input-inner-container 没有 chip）。
      let scope = holder || el
      let cursor = scope?.parentElement || null
      while (cursor) {
        let outer = null
        try {
          outer = typeof cursor.closest === 'function' ? cursor.closest(inputHolder) : null
        } catch {
          outer = null
        }
        if (!outer || outer === scope) break
        scope = outer
        cursor = outer.parentElement || null
      }

      // 目标：可见 item 自己的 marker / 自己的 cid 锚点；隐藏 SSR 副本不参与。
      const visibleItems = [...document.querySelectorAll(itemSelector)].filter(visible)
      const markerName = String(args.targetMarker || 'data-dsh-reply-parent')
      const markerValue = args.targetMarkerValue === undefined ? '0' : String(args.targetMarkerValue)
      const markerHits = args.targetMarker
        ? visibleItems.filter((item) => {
            try {
              return item.getAttribute?.(markerName) === markerValue
            } catch {
              return false
            }
          })
        : []
      const wantedAnchor = targetCid ? `${anchorPrefix}${targetCid}` : ''
      const cidHits = targetCid
        ? visibleItems.filter((item) => {
            let anchors = []
            try {
              anchors = [...item.querySelectorAll('[id]')]
            } catch {
              anchors = []
            }
            return anchors.some((node) => {
              try {
                if (String(node.id ?? node.getAttribute?.('id') ?? '') !== wantedAnchor) return false
                return typeof node.closest === 'function' && node.closest(itemSelector) === item
              } catch {
                return false
              }
            })
          })
        : []
      let targetItem = null
      let foundVia = ''
      let targetAmbiguous = false
      if (markerHits.length > 1 || cidHits.length > 1) targetAmbiguous = true
      else if (markerHits.length === 1) {
        if (targetCid && cidHits.length === 1) {
          if (cidHits[0] === markerHits[0]) {
            targetItem = markerHits[0]
            foundVia = 'marker+cid'
          } else {
            targetAmbiguous = true
          }
        } else {
          targetItem = markerHits[0]
          foundVia = 'marker'
        }
      } else if (targetCid && cidHits.length === 1) {
        targetItem = cidHits[0]
        foundVia = 'cid'
      } else if (markerHits.length > 0 || cidHits.length > 0) {
        targetAmbiguous = true
      }

      const replyingItemCount = visibleItems.filter(itemReplying).length
      const targetReplying = targetItem ? itemReplying(targetItem) : false
      const targetOwnText = targetItem ? ownFirst(targetItem, textSelectors) : ''
      const targetOwnUser = targetItem ? ownFirst(targetItem, userSelectors) : ''
      if (targetItem) {
        replyTarget = {
          cid: targetCid || ownCidOf(targetItem),
          user: targetOwnUser,
          text: targetOwnText,
          replying: targetReplying,
          replyingItemCount,
          foundVia,
        }
      }

      // 回复标签：输入容器内、包含当前编辑器的最内层可见文本元素，^回复\s*@。
      let chipHits = []
      if (visible(scope)) {
        let all = []
        try {
          all = [...scope.querySelectorAll('*')]
        } catch {
          all = []
        }
        const matched = []
        for (const node of all) {
          if (el && typeof el.contains === 'function' && el.contains(node)) continue
          if (!visible(node)) continue
          const text = String(node.innerText ?? node.textContent ?? '').trim()
          if (/^回复\s*@/.test(text)) matched.push({ node, text })
        }
        chipHits = matched.filter(
          (cand) => !matched.some((other) => other.node !== cand.node && cand.node.contains?.(other.node)),
        )
      }
      const parseChip = (text) => {
        const m = /^回复\s*@(.+?)\s*[:：]\s*([\s\S]*)$/.exec(String(text ?? ''))
        if (!m) return { ok: false, nickname: '', snippet: '' }
        return { ok: true, nickname: m[1].trim(), snippet: m[2].trim() }
      }
      const chipInfos = chipHits.map((hit) => ({ ...hit, ...parseChip(hit.text) }))
      if (chipInfos.length) {
        replyChip = {
          text: chipInfos[0].text,
          nickname: chipInfos[0].nickname,
          snippet: chipInfos[0].snippet,
          visible: true,
        }
      }

      let chipReason = ''
      if (chipInfos.length === 0) chipReason = 'no-reply-chip'
      else if (chipInfos.length > 1) chipReason = 'ambiguous'
      else if (!chipInfos[0].ok) chipReason = 'no-reply-chip'

      let targetReason = ''
      if (!targetItem) targetReason = targetAmbiguous ? 'ambiguous' : 'no-target'
      else if (replyingItemCount > 1) targetReason = 'ambiguous'
      else if (!targetReplying) targetReason = 'target-not-replying'

      let nicknameOk = false
      let textOk = false
      if (chipInfos.length === 1 && chipInfos[0].ok && targetItem) {
        const chipName = normalizeName(chipInfos[0].nickname)
        const targetName = normalizeName(targetOwnUser)
        nicknameOk = Boolean(chipName) && chipName === targetName
        const targetTexts = [normalizeText(targetOwnText), normalizeText(args.targetText)].filter(Boolean)
        const snippetNorm = normalizeText(chipInfos[0].snippet)
        if (targetTexts.length === 0) textOk = true
        else if (!snippetNorm) textOk = false
        else {
          textOk = targetTexts.some(
            (candidate) => candidate === snippetNorm || candidate.startsWith(snippetNorm) || snippetNorm.startsWith(candidate),
          )
        }
      }

      replyReason =
        chipReason || targetReason || (nicknameOk ? '' : 'nickname-mismatch') || (textOk ? '' : 'text-mismatch') || ''
      replyMode = replyReason === ''
    }
  }

  return {
    found: Boolean(el),
    tag: String(el?.tagName || ''),
    editable,
    x: Math.round(Number(rect?.x) || 0),
    y: Math.round(Number(rect?.y) || 0),
    width,
    height,
    text: String(el?.innerText || '').trim().slice(0, 400),
    placeholder: placeholder.slice(0, 120),
    insideCommentItem,
    replyMode,
    replyChip,
    replyTarget,
    replyReason,
  }
}

/**
 * 评论带图：在**当前激活编辑器所在的那个输入区实例**里找 file input，并给它打 marker。
 *
 * 2026-12-15 真机（图文页 `/note/7699792569727551397`，1280×900，点开评论区并激活输入区后）：
 *   · 全页 `input[type=file]` 有 2 个，分别属于两个 `.comment-input-inner-container`
 *     （评论 / 回复各一份）；两个 input 的 accept/multiple/class/0×0 rect 与祖先链全相同
 *     → `.comment-input-inner-container input[type="file"]` 命中 2 个，属性上没法区分；
 *   · `document.activeElement` 是那一个可见的 `.public-DraftEditor-content`（Draft.js），
 *     它只在一个输入区实例里：向上 `closest(holder)` → 容器内 `input[type=file]` 恰好 1 个；
 *   · 只有容器内**恰好 1 个**时才打 marker；拿不到激活编辑器 / 找不到容器 / 容器内不是 1 个 →
 *     `found:false`，调用方退回原来的全局唯一判定（全局仍 >1 就照旧 image-input-not-found，
 *     不盲选）。返回值带出全部全局 file input 的候选（所属容器序号 + 属性 + rect），
 *     供不唯一时报告。
 */
export async function locateCommentImageInputInPage(args) {
  for (const stale of document.querySelectorAll(`[${args.marker}]`)) stale.removeAttribute(args.marker)
  const active = document.activeElement || null
  const editable = Boolean(
    active && (active.isContentEditable === true || active.getAttribute?.('contenteditable') === 'true'),
  )
  const editor = editable ? active.closest?.('[contenteditable="true"]') || active : null
  const holder = editor?.closest ? editor.closest(args.holder) : null
  const holders = [...document.querySelectorAll(args.holder)]
  const allInputs = [...document.querySelectorAll(args.fileInput)]
  const rectOf = (node) => {
    const r = node.getBoundingClientRect ? node.getBoundingClientRect() : null
    return {
      x: Math.round(Number(r?.x) || 0),
      y: Math.round(Number(r?.y) || 0),
      width: Math.round(Number(r?.width) || 0),
      height: Math.round(Number(r?.height) || 0),
    }
  }
  const holderOf = (input) => (input.closest ? input.closest(args.holder) : null)
  const candidates = allInputs.slice(0, 8).map((input, index) => {
    const owner = holderOf(input)
    return {
      index,
      holderIndex: owner ? holders.indexOf(owner) : -1,
      holderClass: String(owner?.className || '').slice(0, 80),
      accept: String(input.getAttribute?.('accept') || ''),
      multiple: Boolean(input.multiple),
      rect: rectOf(input),
    }
  })
  const holderInputs = holder ? [...holder.querySelectorAll(args.fileInput)] : []
  const base = {
    found: false,
    marker: args.marker,
    editable,
    activeTag: String(active?.tagName || ''),
    activeClass: String(typeof active?.className === 'string' ? active.className : '').slice(0, 80),
    holderMatched: Boolean(holder),
    holderIndex: holder ? holders.indexOf(holder) : -1,
    holderClass: String(holder?.className || '').slice(0, 80),
    holderInputs: holderInputs.length,
    globalInputs: allInputs.length,
    candidates,
  }
  if (!editable) return { ...base, reason: active ? 'active-not-editable' : 'no-active-element' }
  if (!holder) return { ...base, reason: 'active-editor-holder-not-found' }
  if (holderInputs.length !== 1) {
    return { ...base, reason: holderInputs.length ? 'holder-has-multiple-file-inputs' : 'holder-has-no-file-input' }
  }
  holderInputs[0].setAttribute(args.marker, '1')
  return {
    ...base,
    found: true,
    reason: 'active-editor-holder',
    selected: candidates.find((row) => row.index === allInputs.indexOf(holderInputs[0])) || null,
  }
}

/**
 * 定位图文页的发送按钮（真机上它没有文字，只能按几何认）。
 *
 * 在编辑器同一行（垂直中心差 < `rowTolerance`）、宽高 8–80、x 比编辑器更大的一批元素里，
 * 优先「带 svg + class 非空」（真机只有发送那个带 class），再按 x 最大取。
 * 取到后用 `elementFromPoint(中心)` 复核**真的可点**（命中它自己或它的子节点），
 * 不可点就不点 —— 未输入文字前它可能也在，但不能拿它当「能发」。
 */
export async function locateNoteSendInPage(args) {
  const editor = document.activeElement
  if (!editor) return { found: false, reason: 'no-editor', candidates: [] }
  const box = editor.getBoundingClientRect()
  if (!(box.width > 0 && box.height > 0)) return { found: false, reason: 'editor-invisible', candidates: [] }
  const centerY = box.y + box.height / 2
  const holder = args.holder && editor.closest ? editor.closest(args.holder) : null
  const seen = new Set()
  const candidates = []
  for (const tag of args.tags) {
    for (const el of document.querySelectorAll(tag)) {
      if (seen.has(el)) continue
      seen.add(el)
      const rect = el.getBoundingClientRect()
      if (!(rect.width >= args.minSize && rect.height >= args.minSize)) continue
      if (rect.width > args.maxSize || rect.height > args.maxSize) continue
      if (Math.abs(rect.y + rect.height / 2 - centerY) >= args.rowTolerance) continue
      if (rect.x <= box.x) continue
      const cx = rect.x + rect.width / 2
      const cy = rect.y + rect.height / 2
      const hit = document.elementFromPoint(cx, cy)
      const clickable = Boolean(hit && (hit === el || el.contains(hit)))
      candidates.push({
        tag: String(el.tagName || ''),
        cls: (typeof el.className === 'string' ? el.className.trim() : '').slice(0, 80),
        hasSvg: Boolean(el.querySelector('svg')),
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        cx: Math.round(cx),
        cy: Math.round(cy),
        clickable,
        hitTag: String(hit?.tagName || ''),
      })
    }
  }
  // 2026-12-15 真机（图文带图）：预览把编辑器顶高（编辑器中心 839 → 775），发送箭头还在
  // y=821..857（中心 839）→ 垂直差 64 > rowTolerance 40，原来「同一行」规则会漏掉它。
  // 放宽**只限 activeEditor.closest(holder) 这个输入区容器内**、而且带发送红箭头标记的候选；
  // 容器外照旧用 rowTolerance。容器内这类候选必须**恰好 1 个**：多了就停手报 not-unique，不盲选。
  const holderSends = []
  if (holder && args.sendMark) {
    const seenHolder = new Set()
    for (const tag of args.tags) {
      for (const el of holder.querySelectorAll(tag)) {
        if (seenHolder.has(el)) continue
        seenHolder.add(el)
        if (!el.querySelector?.(args.sendMark)) continue
        const rect = el.getBoundingClientRect()
        if (!(rect.width >= args.minSize && rect.height >= args.minSize)) continue
        if (rect.width > args.maxSize || rect.height > args.maxSize) continue
        if (rect.x <= box.x) continue
        const cx = rect.x + rect.width / 2
        const cy = rect.y + rect.height / 2
        const hit = document.elementFromPoint(cx, cy)
        if (!(hit && (hit === el || el.contains(hit)))) continue
        holderSends.push({
          tag: String(el.tagName || ''),
          cls: (typeof el.className === 'string' ? el.className.trim() : '').slice(0, 80),
          hasSvg: Boolean(el.querySelector?.('svg')),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          cx: Math.round(cx),
          cy: Math.round(cy),
          clickable: true,
          hitTag: String(hit?.tagName || ''),
          inHolder: true,
        })
      }
    }
  }
  if (holderSends.length > 1) {
    return { found: false, reason: 'not-unique', candidates: holderSends }
  }
  if (holderSends.length === 1) {
    return { found: true, chosen: holderSends[0], candidates: holderSends, sendSource: 'active-holder' }
  }
  const pool = candidates.filter((row) => row.clickable)
  if (!pool.length) {
    return { found: false, reason: candidates.length ? 'not-clickable' : 'no-candidate', candidates }
  }
  // 真机 DOM 里 `commentInput-right-ct` 是包住「@ + 发送」的 72×36 外层容器，它的中心点
  // 正好落在发送按钮上 —— 但它不是「36×36 的发送按钮」。所以先按是否有 svg 收窄，
  // 再按**左边界 x 最大**选最右边那个按钮；同 x 时取面积更小（里层）的。
  const withSvg = pool.filter((row) => row.hasSvg)
  const ranked = [...(withSvg.length ? withSvg : pool)].sort(
    (a, b) => b.x - a.x || a.width * a.height - b.width * b.height || (b.cls ? 1 : 0) - (a.cls ? 1 : 0),
  )
  return { found: true, chosen: ranked[0], candidates: ranked }
}

/** 评论区里所有条目的正文（回读基线/新条目比对用）。 */
async function readCommentTextsInPage(args) {
  const nodes = [...document.querySelectorAll(args.itemSelector)]
  const out = []
  for (const el of nodes) {
    if (args.visibleOnly) {
      const rect = el.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) continue
    }
    const textNode = args.textSelectors.map((selector) => el.querySelector(selector)).find(Boolean) || null
    const text = String(textNode?.innerText || textNode?.textContent || el.innerText || '').trim()
    out.push(text.slice(0, 400))
  }
  return out
}

/**
 * 评论区每条的「正文 + 图片证据」（带图回读用）。
 * 只在正文容器（`.comment-item-info-wrap + div`）里找图：头像在 info-wrap 里，不算；
 * twemoji 小表情的 src 带 twemoji 路径，也不算「发了图」。
 * 真机里用户带的图是正文容器里的 `<img>`（2026-12-14 诊断：class duf1cdUE WnXkj1im）。
 */
async function readCommentEntriesInPage(args) {
  const nodes = [...document.querySelectorAll(args.itemSelector)]
  const out = []
  for (const el of nodes) {
    if (args.visibleOnly) {
      const rect = el.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) continue
    }
    const textNode = (Array.isArray(args.textSelectors) ? args.textSelectors : []).map((selector) => {
      try {
        return el.querySelector(selector)
      } catch {
        return null
      }
    }).find(Boolean) || null
    const text = String(textNode?.innerText || textNode?.textContent || el.innerText || '').trim()
    const images = []
    if (textNode) {
      for (const img of textNode.querySelectorAll('img')) {
        const src = String(img.currentSrc || img.src || '')
        if (!src || /twemoji/i.test(src)) continue
        if (Number(img.naturalWidth) === 1 || Number(img.naturalHeight) === 1) continue
        images.push(src.slice(0, 300))
      }
    }
    out.push({ text: text.slice(0, 400), images, imageCount: images.length })
  }
  return out
}

/**
 * 读评论区每条**自己的**正文（不是整条 innerText：后者包含昵称/时间/楼中楼，会把子回复的话
 * 算到父评论头上）。归一在 Node 侧用 normalizeCommentText 做 — 页内不复制第二套正则。
 * `want`/`hits` 只为旧调用方保留（原样 includes）；新的比较一律看 `texts`。
 */
export async function findCommentIndexInPage(args) {
  const all = [...document.querySelectorAll(args.itemSelector)]
  const nodes = args.visibleOnly
    ? all.filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    : all
  const selectors = Array.isArray(args.textSelectors) ? args.textSelectors : []
  const texts = []
  for (const el of nodes) {
    let textNode = null
    for (const selector of selectors) {
      try {
        const hit = el.querySelector(selector)
        if (hit) {
          textNode = hit
          break
        }
      } catch {
        /* 选择器不合法/不命中就试下一个 */
      }
    }
    texts.push(String(textNode?.innerText || textNode?.textContent || '').trim().slice(0, 400))
  }
  const hits = []
  if (typeof args.want === 'string' && args.want) {
    for (let i = 0; i < texts.length; i++) if (texts[i].includes(args.want)) hits.push(i)
  }
  return { texts, hits, total: nodes.length }
}

/** 点「回复」之后确认输入框真的进了回复态（占位文字里应出现「回复」或 @）。 */
async function readReplyContextInPage(args) {
  const nodes = [...document.querySelectorAll(args.inputSelector)]
  const el = nodes[0] || null
  if (!el) return { found: false }
  const placeholder = String(
    el.getAttribute('data-placeholder') || el.getAttribute('placeholder') || el.getAttribute('aria-label') || '',
  )
  const focused = document.activeElement === el
  return {
    found: true,
    placeholder,
    focused,
    // 回复态：占位文字里出现「回复」，或者它自己就在某条评论节点里面。
    replyMode: /回复|@/.test(placeholder) || Boolean(el.closest(args.itemSelector || '__none__')),
  }
}

/**
 * 拍一条父评论下面 nested 条目的快照：每条取**自己的正文容器** raw text + 图片数（同
 * readCommentEntriesInPage 口径：img 排除 twemoji / 1px）。发送前后各拍一次，Node 侧对
 * `(归一 text, images)` 做多重集差 — 旧的同文条目绝不能当成这次新发的。
 * 父 item 用发送前打的 marker 重定位（`itemMarker="0"`）；marker 丢了才退回 index。
 */
export async function readNestedReplyEntriesInPage(args) {
  let parent = null
  if (args.itemMarker) parent = document.querySelector(`[${args.itemMarker}="0"]`)
  if (!parent && Number.isInteger(args.index)) {
    const all = [...document.querySelectorAll(args.itemSelector)]
    const nodes = args.visibleOnly
      ? all.filter((el) => {
          const rect = el.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        })
      : all
    parent = nodes[args.index] || null
  }
  if (!parent) return { found: false, entries: [], nestedTotal: 0, total: 0, parentText: '' }
  const allNested = [...parent.querySelectorAll(args.itemSelector)]
  const nested = args.visibleOnly
    ? allNested.filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    : allNested
  const selectors = Array.isArray(args.textSelectors) ? args.textSelectors : []
  const textNodeOf = (el) => {
    for (const selector of selectors) {
      try {
        const hit = el.querySelector(selector)
        if (hit) return hit
      } catch {
        /* 试下一个 */
      }
    }
    return null
  }
  const entries = []
  for (const el of nested) {
    const textNode = textNodeOf(el)
    const text = String(textNode?.innerText || textNode?.textContent || '').trim()
    const images = []
    if (textNode) {
      for (const img of textNode.querySelectorAll('img')) {
        const src = String(img.currentSrc || img.src || '')
        if (!src || /twemoji/i.test(src)) continue
        if (Number(img.naturalWidth) === 1 || Number(img.naturalHeight) === 1) continue
        images.push(src.slice(0, 300))
      }
    }
    entries.push({ text: text.slice(0, 400), images, imageCount: images.length })
  }
  const parentNode = textNodeOf(parent)
  const parentText = String(parentNode?.innerText || parentNode?.textContent || '').trim().slice(0, 400)
  return { found: true, entries, nestedTotal: entries.length, total: nested.length, parentText }
}

/**
 * 回复按钮的 owner 作用域过滤（F2）。
 * `[data-e2e="comment-item"]` 是嵌套容器：父 item 的子树里同时有父自己的「回复」和每个
 * 子回复各自的「回复」。只认 `el.closest(itemSelector) === 目标父 item` 的候选（恰好 1 个），
 * 0 个或多个一律不点 — 绝不 `.first()`。
 */
export async function markOwnReplyControlInPage(args) {
  if (args.marker) {
    for (const stale of document.querySelectorAll(`[${args.marker}]`)) stale.removeAttribute(args.marker)
  }
  const parent = args.itemMarker ? document.querySelector(`[${args.itemMarker}="0"]`) : null
  if (!parent) return { found: false, count: 0 }
  const own = []
  for (const selector of Array.isArray(args.selectors) ? args.selectors : []) {
    let nodes = []
    try {
      nodes = [...parent.querySelectorAll(selector)]
    } catch {
      nodes = []
    }
    for (const el of nodes) {
      if (own.includes(el)) continue
      if (String(el.textContent || '').trim() !== args.text) continue
      const rect = el.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) continue
      let owner = null
      try {
        owner = el.closest(args.itemSelector)
      } catch {
        owner = null
      }
      if (owner !== parent) continue
      own.push(el)
    }
  }
  if (own.length !== 1) return { found: false, count: own.length }
  own[0].setAttribute(args.marker, '0')
  return { found: true, count: 1 }
}

/**
 * 评论区里按 cid 找节点（F3）：抖音的评论节点不一定把 cid 暴露成 `data-cid`，
 * 所以扫 id / data-* 属性值与子元素的同类属性；找不到就返回 `found:false`。
 * **找不到时绝不能拿 parentText 凑合** —— 那正是「不存在的 cid 也照发」的 bug。
 */
async function findCommentByCidInPage(args) {
  const want = String(args.cid)
  const all = [...document.querySelectorAll(args.itemSelector)]
  const nodes = args.visibleOnly
    ? all.filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    : all
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i]
    const values = [el.id, el.getAttribute('data-cid'), el.getAttribute('data-id'), el.getAttribute('data-comment-id')]
    for (const attr of el.attributes) values.push(attr.value)
    for (const child of el.querySelectorAll('[id], [data-cid], [data-comment-id], [data-id]')) {
      values.push(child.id, child.getAttribute('data-cid'), child.getAttribute('data-comment-id'), child.getAttribute('data-id'))
    }
    if (!values.some((value) => String(value ?? '').includes(want))) continue
    const textNode = args.textSelectors.map((selector) => el.querySelector(selector)).find(Boolean) || null
    const text = String(textNode?.innerText || textNode?.textContent || el.innerText || '').trim()
    return { found: true, index: i, text: text.slice(0, 400), total: nodes.length }
  }
  return { found: false, index: -1, text: '', total: nodes.length }
}

/**
 * 把「第 index 条**可见**评论」打上标记，后面直接点这个元素（不走 nth-child）。
 * 图文页的 DOM 里同时存在隐藏的预渲染副本（0×0），`page.locator(...).nth(i)` 会把
 * 隐藏副本算进去 —— 所以要按可见列表取第 index 个再打标记。
 */
async function markVisibleCommentInPage(args) {
  for (const stale of document.querySelectorAll(`[${args.marker}]`)) stale.removeAttribute(args.marker)
  const all = [...document.querySelectorAll(args.itemSelector)]
  const nodes = args.visibleOnly
    ? all.filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    : all
  const el = nodes[args.index] || null
  if (!el) return { found: false, total: nodes.length }
  el.setAttribute(args.marker, '0')
  return {
    found: true,
    total: nodes.length,
    text: String(el.innerText || '').trim().slice(0, 120),
  }
}

// ── 删除评论（2026-12-15，DIAG-delete §4）页内 helper ───────────────────────
// 下面每个函数都会被 page.evaluate 序列化，所以只能用参数，不能引用模块变量。

/** 登录账号自己的 uid：在 www.douyin.com 页面里带上 cookie 读 self profile（只读 GET）。 */
export async function fetchSelfIdentityInPage() {
  try {
    const response = await fetch('/aweme/v1/web/user/profile/self/?device_platform=webapp&aid=6383', {
      credentials: 'include',
    })
    if (!response || Number(response.status) !== 200) {
      return { ok: false, httpStatus: Number(response?.status) || 0 }
    }
    let json = null
    try {
      json = await response.json()
    } catch {
      return { ok: false, httpStatus: 200, error: 'invalid-json' }
    }
    if (Number(json?.status_code) !== 0) {
      return { ok: false, httpStatus: 200, statusCode: json?.status_code }
    }
    const user = json?.user && typeof json.user === 'object' ? json.user : {}
    const uid = String(user.uid ?? '').trim()
    const secUid = String(user.sec_uid ?? user.secUid ?? '').trim()
    if (!uid) return { ok: false, httpStatus: 200, statusCode: 0, error: 'missing-uid' }
    return { ok: true, uid, secUid, nickname: String(user.nickname ?? '') }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

/**
 * 视频页按 cid 定位评论 item：优先用 `#tooltip_<cid>` 的 closest(comment-item)；
 * 找不到锚点才退到属性扫描（扫描会把父 item 里子回复的 tooltip id 也算进来 → 多命中即拒）。
 * 只会给唯一的那个 item 打 marker，并返回该 item 自己的正文供 Node 用归一 key 复核。
 */
export function markVideoDeleteTargetInPage(args) {
  try {
    for (const el of document.querySelectorAll(`[${args.marker}]`)) el.removeAttribute(args.marker)
    const anchor =
      typeof document.getElementById === 'function'
        ? document.getElementById(`${args.anchorPrefix || 'tooltip_'}${args.cid}`)
        : null
    let target = anchor && typeof anchor.closest === 'function' ? anchor.closest(args.itemSelector) : null
    const byId = Boolean(target)
    if (!target) {
      const hits = []
      for (const el of document.querySelectorAll(args.itemSelector)) {
        const values = []
        if (el.id) values.push(el.id)
        for (const attr of el.attributes) values.push(attr.value)
        for (const child of el.querySelectorAll('[id], [data-cid], [data-id], [data-comment-id]')) {
          if (child.id) values.push(child.id)
          for (const name of ['data-cid', 'data-id', 'data-comment-id']) {
            const value = child.getAttribute(name)
            if (value) values.push(value)
          }
        }
        if (values.some((value) => String(value ?? '').includes(String(args.cid)))) hits.push(el)
      }
      const unique = [...new Set(hits)]
      if (unique.length !== 1) return { found: false, count: unique.length }
      target = unique[0]
    }
    let text = ''
    for (const selector of args.textSelectors || []) {
      const node = target.querySelector(selector)
      if (node) {
        text = String(node.innerText || node.textContent || '').trim()
        break
      }
    }
    target.setAttribute(args.marker, '0')
    return { found: true, count: 1, text, byId }
  } catch (error) {
    return { found: false, count: 0, error: String(error?.message ?? error) }
  }
}

/**
 * 在目标 item 的**自己的** more 候选里取恰好 1 个（owner 作用域）：
 * `el.closest(comment-item) === 目标 item`，且 boundingRect 非 0。父 item 的子树里有
 * 子回复的 more，不过滤就会多命中（然后可能 .first() 点到子回复）。
 */
export function markVideoDeleteMoreInPage(args) {
  try {
    for (const el of document.querySelectorAll(`[${args.moreMarker}]`)) el.removeAttribute(args.moreMarker)
    const target = document.querySelector(`[${args.targetMarker}="${args.targetValue || '0'}"]`)
    if (!target) return { found: false, count: 0 }
    const candidates = []
    for (const el of document.querySelectorAll(args.moreSelector)) {
      if (typeof el.closest !== 'function' || el.closest(args.itemSelector) !== target) continue
      const rect = el.getBoundingClientRect()
      if (!(rect.width > 0 && rect.height > 0)) continue
      candidates.push(el)
    }
    if (candidates.length !== 1) return { found: false, count: candidates.length }
    candidates[0].setAttribute(args.moreMarker, '0')
    return { found: true, count: 1 }
  } catch (error) {
    return { found: false, count: 0, error: String(error?.message ?? error) }
  }
}

/**
 * delete5（真机 D2）：删掉唯一的楼中楼回复后，顶层 list 的父行 reply_comment 变成 null、
 * reply_comment_total 仍停在旧值 1；DOM 上还留着「展开1条回复」。点开后 reply 接口
 * 返回 **成功空列表**（status_code:0, comments:null, total:0）——这是「回复确实读到了、
 * 里面没有目标」的可靠 loaded 证据。这里在父 item 子树里按 owner 作用域标出唯一的
 * 「展开/查看 N 条回复」文字（最内层），让调用方只点它；0/多 不点。
 */
export function markVideoReplyDeleteExpandInPage(args) {
  try {
    for (const el of document.querySelectorAll(`[${args.marker}]`)) el.removeAttribute(args.marker)
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const anchor =
      typeof document.getElementById === 'function'
        ? document.getElementById(`${args.anchorPrefix || 'tooltip_'}${args.parentCid}`)
        : null
    const item = anchor && typeof anchor.closest === 'function' ? anchor.closest(args.itemSelector) : null
    if (!item) return { found: false, count: 0 }
    const matches = []
    for (const el of item.querySelectorAll('*')) {
      if (!visible(el)) continue
      if (typeof el.closest !== 'function' || el.closest(args.itemSelector) !== item) continue
      const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
      if (!/^(?:展开|查看)\s*\d+\s*条回复$/.test(text)) continue
      matches.push(el)
    }
    const leaves = matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)))
    if (leaves.length !== 1) return { found: false, count: leaves.length }
    leaves[0].setAttribute(args.marker, '0')
    return { found: true, count: 1, text: String(leaves[0].innerText || leaves[0].textContent || '').trim() }
  } catch (error) {
    return { found: false, count: 0, error: String(error?.message ?? error) }
  }
}

/**
 * 在**可见的** tooltip 菜单里找文字精确等于 `删除评论` 的项（最内层），唯一才打 marker。
 * 只认精确文字，不会把「举报评论」/ video-comment-more-report 当成删除。
 */
export function markVideoDeleteOptionInPage(args) {
  try {
    for (const el of document.querySelectorAll(`[${args.marker}]`)) el.removeAttribute(args.marker)
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const roots = []
    const seenRoots = new Set()
    for (const selector of args.menuSelectors || []) {
      for (const el of document.querySelectorAll(selector)) {
        if (!visible(el) || seenRoots.has(el)) continue
        seenRoots.add(el)
        roots.push(el)
      }
    }
    const set = new Set()
    for (const root of roots) {
      for (const el of [root, ...root.querySelectorAll('*')]) {
        if (!visible(el)) continue
        const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
        if (text === args.text) set.add(el)
      }
    }
    const all = [...set]
    const candidates = all.filter((el) => !all.some((other) => other !== el && el.contains(other)))
    if (candidates.length !== 1) return { found: false, count: candidates.length }
    candidates[0].setAttribute(args.marker, '0')
    return { found: true, count: 1 }
  } catch (error) {
    return { found: false, count: 0, error: String(error?.message ?? error) }
  }
}

/**
 * 点掉「删除评论 / 删除」后是否出现确认框（真机没实证会弹，按两种都处理）。
 * 只看可见的 dialog/modal 根；确认按钮文字命中 确认删除 / 确定 / 确认，唯一才打 marker。
 * `dialogFound` 与 `count` 分开：有框没按钮 → count 0 → Node 记 confirm-not-unique（unknown）。
 */
export function probeDeleteConfirmInPage(args) {
  try {
    for (const el of document.querySelectorAll(`[${args.marker}]`)) el.removeAttribute(args.marker)
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const roots = []
    const seenRoots = new Set()
    for (const selector of args.dialogSelectors || []) {
      for (const el of document.querySelectorAll(selector)) {
        if (!visible(el) || seenRoots.has(el)) continue
        seenRoots.add(el)
        roots.push(el)
      }
    }
    if (!roots.length) return { dialogFound: false, count: 0, marked: false }
    const buttonSelector = 'button, [role="button"], [class*="button"]'
    const wanted = new Set(args.buttonTexts || [])
    const collect = (predicate) => {
      const set = new Set()
      for (const root of roots) {
        for (const el of root.querySelectorAll(buttonSelector)) {
          if (!visible(el)) continue
          const text = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim()
          if (text && predicate(text, el)) set.add(el)
        }
      }
      const all = [...set]
      return all.filter((el) => !all.some((other) => other !== el && el.contains(other)))
    }
    let candidates = collect((text) => wanted.has(text))
    if (!candidates.length) {
      // 兜底：dialog 里唯一一个不是「取消/关闭」的主按钮（规格：或该框只有一个主按钮）。
      candidates = collect((text) => !['取消', '关闭', '再想想', '我知道了'].includes(text))
    }
    if (candidates.length !== 1) return { dialogFound: true, count: candidates.length, marked: false }
    candidates[0].setAttribute(args.marker, '0')
    return { dialogFound: true, count: 1, marked: true }
  } catch (error) {
    return { dialogFound: false, count: 0, marked: false, error: String(error?.message ?? error) }
  }
}

/**
 * 创作者中心评论管理页：按文档顺序把「comment-content-text」节点与其自己的
 * operations 容器配对（operations 在正文之后、下一条正文之前才算这一行的）。
 * 返回行列表（text/user/hasMore），并给每行自身的「删除」控件打上
 * data-dsh-delete-control="<rowIndex>"、给「查看N条回复」打 data-dsh-delete-loadmore。
 * 这样后续只点这个 marker，不会被行下方子回复里的「删除」骗走。
 */
export function collectCreatorCommentRowsInPage(args) {
  try {
    const visible = (el) => {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const clsOf = (el) => String(el.className || '')
    const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
    // VERIFY-delete F1：作者自己的评论，username 元素里带 `<span class="tag-…">作者</span>`。
    // 取昵称时要把徽标子节点的文字剔掉（不能用 endsWith('作者') 猜——真昵称可能就带作者）。
    const badgeSelector = args.usernameBadgeSelector || '[class*="tag"]'
    const isBadgeNode = (node) => {
      try {
        return Boolean(node && typeof node.matches === 'function' && node.matches(badgeSelector))
      } catch {
        return false
      }
    }
    const userTextOf = (el) => {
      if (!el) return ''
      // 真 DOM：沿 childNodes 走，跳过徽标元素节点，只收文本节点的文字。
      if (typeof el.childNodes !== 'undefined' && el.childNodes) {
        const walk = (node) => {
          if (!node) return ''
          if (node.nodeType === 3) return String(node.nodeValue ?? '')
          if (node.nodeType !== 1) return ''
          if (node !== el && isBadgeNode(node)) return ''
          let text = ''
          for (const child of node.childNodes) text += walk(child)
          return text
        }
        return norm(walk(el))
      }
      // 离线 fake DOM（没有 childNodes）：ownText 是元素自己的直接文字。
      let text = typeof el.ownText === 'string' ? el.ownText : ''
      for (const child of el.children || []) {
        if (isBadgeNode(child)) continue
        text += ` ${userTextOf(child)}`
      }
      return norm(text)
    }
    for (const el of document.querySelectorAll(`[${args.controlMarker}], [${args.loadMoreMarker}]`)) {
      el.removeAttribute(args.controlMarker)
      el.removeAttribute(args.loadMoreMarker)
    }
    const states = []
    let current = null
    for (const el of document.querySelectorAll('*')) {
      if (!visible(el)) continue
      const cls = clsOf(el)
      if (cls.includes(args.textClassPart)) {
        current = { textEl: el, ops: [], more: null }
        states.push(current)
        continue
      }
      if (!current) continue
      if (cls.includes(args.operationsClassPart)) {
        current.ops.push(el)
        continue
      }
      if (!current.more && cls.includes(args.loadMoreClassPart)) {
        // 「收起」跟「查看N条回复」可能共用 load-more 的哈希 class；收起不是展开入口。
        const moreText = norm(el.innerText || el.textContent || '')
        if (moreText !== '收起') current.more = el
      }
    }
    const out = []
    for (let i = 0; i < states.length; i++) {
      const state = states[i]
      let user = ''
      let parent = state.textEl.parentElement
      for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) {
        const userEl = [...parent.querySelectorAll(args.usernameSelector || '[class*="username"]')].find(visible)
        if (userEl) {
          user = userTextOf(userEl)
          break
        }
      }
      const opsEl =
        state.ops.find((el) => norm(el.innerText || el.textContent || '').includes(args.deleteText || '删除')) ||
        state.ops[0] ||
        null
      let deletes = []
      if (opsEl) {
        const all = [...opsEl.querySelectorAll('*')].filter(
          (el) => visible(el) && norm(el.innerText || el.textContent || '') === (args.deleteText || '删除'),
        )
        deletes = all.filter((el) => !all.some((other) => other !== el && el.contains(other)))
      }
      if (deletes.length === 1) deletes[0].setAttribute(args.controlMarker, String(i))
      if (state.more) state.more.setAttribute(args.loadMoreMarker, String(i))
      out.push({
        text: norm(state.textEl.innerText || state.textEl.textContent || ''),
        user,
        hasMore: Boolean(state.more),
        deleteCount: deletes.length,
        loadMoreCount: state.more ? 1 : 0,
      })
    }
    return out
  } catch (error) {
    return { error: String(error?.message ?? error), rows: [] }
  }
}

/**
 * 创作者中心「选择作品」抽屉：枚举可见的 `.creator-unified-work`，返回标题，
 * 并给该行的 `.creator-unified-work-title`（或行本身）打 `data-dsh-delete-work="<i>"`。
 */
export function collectCreatorWorkOptionsInPage(args) {
  try {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    for (const el of document.querySelectorAll(`[${args.marker}]`)) el.removeAttribute(args.marker)
    const rows = []
    for (const el of document.querySelectorAll(args.workRowSelector)) {
      if (!visible(el)) continue
      const titleEl = el.querySelector(args.workTitleSelector) || el
      const title = String(titleEl.innerText || titleEl.textContent || '').replace(/\s+/g, ' ').trim()
      const index = rows.length
      ;(visible(titleEl) ? titleEl : el).setAttribute(args.marker, String(index))
      rows.push({ title })
    }
    return rows
  } catch (error) {
    return { error: String(error?.message ?? error), rows: [] }
  }
}

/**
 * 发送后是否被**二次验证**挡住（真机 2026-12-14 图文页发评论实测：点发送后弹出
 * 「接收短信验证码 / 为确保是本人操作抖音账号…」）。只读，不点、不填、不绕。
 * 用文案 + 容器双判据：容器选择器改版时还有文案兜底。
 */
async function probeSecondVerifyInPage(args) {
  const text = String(document.body?.innerText || '')
  const matched = args.words.filter((word) => text.includes(word))
  const panel = args.selectors.some((selector) => Boolean(document.querySelector(selector)))
  return { needVerify: matched.length > 0 || panel, matched: matched.slice(0, 5) }
}

/** 点之前先关掉可能压住控件的东西（商品卡 / 新手引导）。只关一次，不循环。 */
async function probeOverlayInPage(args) {
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const card = args.productCard.map((selector) => document.querySelector(selector)).find(visible) || null
  const tip = args.tipsClose.map((selector) => document.querySelector(selector)).find(visible) || null
  return { productCard: Boolean(card), tip: Boolean(tip), tipSelector: tip ? args.tipsClose.find((s) => document.querySelector(s) === tip) : '' }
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

  /**
   * 显式心跳：重置浏览器 controller 的 idle 定时器（只重置，不关掉它）。
   * index.js 会把 browserController.keepAlive 注入进来；没注入就退回 browser 上的同名方法。
   * 心跳失败绝不影响写动作本身。
   */
  const keepAlive =
    typeof keepAliveInjected === 'function'
      ? () => {
          try {
            keepAliveInjected()
          } catch {
            /* 心跳失败不影响写动作 */
          }
        }
      : () => {
          try {
            if (typeof browser.keepAlive === 'function') browser.keepAlive()
            else if (typeof browser.touch === 'function') browser.touch()
          } catch {
            /* 心跳失败不影响写动作 */
          }
        }

  /** 失败时存一张整页截图（只给人看，不自动处理）。截图失败不影响返回。 */
  async function dumpShot(page, label) {
    if (!shotsDir) return ''
    const file = `${shotsDir}/douyin-${label}-fail-${Date.now()}.png`
    try {
      await page.screenshot({ path: file })
      return file
    } catch (error) {
      logger?.warn?.(`抖音失败截图没存下来：${error?.message ?? error}`)
      return ''
    }
  }

  /**
   * 在候选选择器里找**唯一可见**的那个控件。
   * 候选按顺序试：前一个选择器命中 1 个就返回；某个选择器命中多个 → `not-unique`；
   * 全都没有 → `not-unique`（count 0）。**从不按坐标猜**。
   */
  async function findUnique(page, selectors) {
    for (const selector of selectors) {
      let loc
      try {
        loc = page.locator(selector)
      } catch {
        continue
      }
      let count = 0
      try {
        count = await loc.count()
      } catch {
        continue
      }
      if (!count) continue
      const visible = []
      for (let index = 0; index < count; index++) {
        const one = loc.nth(index)
        try {
          if (await one.isVisible()) visible.push({ index, loc: one })
        } catch {
          /* 这一项不可见/取不到，跳过 */
        }
      }
      if (visible.length === 1) return { ok: true, selector, index: visible[0].index, loc: visible[0].loc, count: 1 }
      if (visible.length > 1) return { ok: false, reason: 'not-unique', selector, count: visible.length }
    }
    return { ok: false, reason: 'not-unique', selector: '', count: 0 }
  }

  /** 点一次。**只点一次**，失败不补点。`position` 是元素内的相对坐标（默认中心）。 */
  async function clickOnce(loc, position) {
    try {
      await loc.click({ timeout: 5000, ...(position ? { position } : {}) })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  /**
   * F2：只在目标父评论「自己的」回复控件里找唯一一个（owner 作用域）。
   * 页内 helper 已按 `el.closest(comment-item) === 父 item` 过滤；这里再确认 marker locator
   * 恰好 1 个且可见才返回。0 个 / 多个 → ok:false（绝不 `.first()` 点到子回复）。
   */
  async function findOwnReplyControl(page, itemMarker, marker = 'data-dsh-reply-control') {
    const picked = await page
      .evaluate(markOwnReplyControlInPage, {
        itemSelector: COMMENTS.item[0],
        itemMarker,
        marker,
        selectors: INTERACT.replyButtonDom,
        text: '回复',
      })
      .catch(() => null)
    if (!picked?.found || Number(picked.count) !== 1) return { ok: false, count: Number(picked?.count) || 0 }
    const loc = page.locator(`[${marker}="0"]`)
    let count = 0
    try {
      count = await loc.count()
    } catch {
      count = 0
    }
    if (count !== 1) return { ok: false, count }
    let visible = false
    try {
      visible = await loc.isVisible()
    } catch {
      visible = false
    }
    if (!visible) return { ok: false, count: 1 }
    return { ok: true, count: 1, loc }
  }

  /** 关掉可能压住控件的弹层（商品卡 / 新手引导），最多各关一次。 */
  async function clearOverlay(page) {
    const probe = await page
      .evaluate(probeOverlayInPage, {
        productCard: INTERACT.productCard,
        tipsClose: INTERACT.tipsClose,
      })
      .catch(() => null)
    if (!probe) return { cleared: false }
    if (probe.tip && probe.tipSelector) {
      await page.locator(probe.tipSelector).first().click({ timeout: 3000 }).catch(() => {})
      await page.waitForTimeout(300)
    }
    if (probe.productCard) {
      const close = await findUnique(page, INTERACT.productCardClose)
      if (close.ok) {
        await clickOnce(close.loc)
        await page.waitForTimeout(400)
        return { cleared: true, what: 'product-card' }
      }
    }
    return { cleared: false }
  }

  /**
   * 一次写动作的公共外壳：查重 → begin（预占）→ page → body → 收据 → commit → finally 释放。
   *
   * `body(page)` 必须返回 `{ result, status, note }`：`status` 为 `null` 表示
   * 「什么都没做」（例如 dry 只填不发），这种不落收据、也不扣额度；否则落 `ok|failed|unknown`，
   * 只有 `ok` 会 `commit()` 扣额度（F16：失败不扣，但留收据）。
   */
  async function writeSession({ kind, key, awemeId, text, file, unique = false }, body) {
    // F7：**先查重再 begin** —— 重复/被收据挡住的调用不消耗额度。
    // 删除评论（commentDelete）必须传 unique:true：成功过同键就是 duplicate，
    // 不能因为 unique:false 的旧口径再进一次删除流程。
    const dup = gate.duplicate(key, { unique })
    if (dup) return dup
    const begin = gate.begin({ kind, key, count: 1 })
    if (!begin || begin.ok !== true) return begin
    try {
      const page = await browser.page()
      keepAlive()
      // 守卫（S-02）不在这里做：目标页要先 goto 过去，再看那个页面是不是登录墙（F4）。
      const outcome = await body(page)
      const status = outcome?.status ?? null
      if (status) gate.receipt({ key, kind, awemeId, text, file, status, note: outcome.note })
      if (status === 'ok') {
        // 成功确认：这一刻才扣额度（失败不扣）。
        try {
          begin.commit?.(1)
        } catch {
          /* 额度记账失败不影响这次动作的结果 */
        }
      }
      return {
        ...outcome.result,
        ...(status ? { receipt: { key, kind, status } } : {}),
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind,
        awemeId,
        text,
        file,
        status: 'unknown',
        note: browserClosed ? `执行里抛异常，浏览器被关（browser-closed）：${message}` : `执行里抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `这个写动作执行到一半，浏览器被关掉了（browser-closed：${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`
          : `这个写动作执行到一半出了异常（${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`,
        receipt: { key, kind, status: 'unknown' },
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
      try {
        await browser.close()
      } catch {
        /* 关不掉就交给空闲回收 */
      }
    }
  }

  /**
   * 打开目标视频页并**确认真的停在那个视频上**（F1）。
   * 返回拒绝对象（`wrong-page`）或 `null`。导航失败时共享 page 可能还停在上一支视频，
   * 那时绝不能继续点 —— 评论/回复会公开落到别的视频下。
   */
  async function openVideoPage(page, one) {
    await page.goto(one.url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((error) => {
      logger?.warn?.(`打不开 ${one.url}：${error?.message ?? error}`)
    })
    await page.waitForTimeout(6000)
    const landed = String(page.url() ?? '')
    if (landedOnTarget(landed, one)) return null
    return {
      ok: false,
      reason: 'wrong-page',
      说: '页面没有打开到目标视频，已停止，不会在那个页面上点任何东西',
      wantUrl: one.url,
      wantVideoId: one.videoId || '',
      landedUrl: landed,
    }
  }

  /** 目标页导航后过一次 S-02 守卫；被拦下时返回 `{status:'failed'}` 的 body 结果。 */
  async function gateAfterNav(page) {
    const blocked = await guard(page)
    if (!blocked) return null
    return { status: 'failed', note: `入口被守卫拦下：${blocked.reason}`, result: blocked }
  }

  /** 解析一批目标（`url` / `awemeId` / `urls`），去重并夹到 batchMax。 */
  function resolveTargets(input, options = {}) {
    const raw = []
    const push = (value) => {
      const text = String(value ?? '').trim()
      if (text) raw.push(text)
    }
    push(input)
    const list = options.urls
    if (Array.isArray(list)) for (const item of list) push(item)
    else if (typeof list === 'string') for (const item of list.split(/[\n,，;；\s]+/)) push(item)
    const seen = new Set()
    const targets = []
    for (const one of raw) {
      const resolved = resolveTarget(one)
      if (!resolved?.url) continue
      // 图文作品（/note/{id}）没有 /video/ 段：id 从规范地址取（与 landedOnTarget 同口径）。
      const id = String(resolved.videoId || noteIdFromUrl(resolved.url) || '')
      if (!id) continue
      if (seen.has(id)) continue
      seen.add(id)
      targets.push({ ...resolved, videoId: id })
    }
    const batchMax = clamp(gate.caps?.().batchMax ?? 50, 1, 50)
    return { targets: targets.slice(0, batchMax), rest: Math.max(0, targets.length - batchMax), batchMax }
  }

  /**
   * 定位点赞 / 收藏按钮（role = 'like' | 'favorite'），**两种布局都认**：
   *
   *   ① 视频页：`[data-e2e="detail-video-info"]` 下方那一排 —— 只按几何 + x 升序认
   *      （真机唯一稳定线索）；候选不够、容器不在、页面在跳都拒绝。
   *   ② 图文页 / 沉浸式：没有 detail-video-info，但播放器上的
   *      `video-player-digg` / `video-player-collect` 是可见可点的按钮 → 点按钮本身。
   *   ③ 两套都不命中 → `not-unique`，并带回 `tried`（试过哪些定位），绝不按坐标猜。
   */
  async function locateStatButton(page, role) {
    const collected = await page
      .evaluate(collectStatRowsInPage, {
        root: INTERACT.statsRow.root,
        cell: INTERACT.statsRow.cell,
        minWidth: INTERACT.statsRow.minWidth,
        maxWidth: INTERACT.statsRow.maxWidth,
        minHeight: INTERACT.statsRow.minHeight,
        maxHeight: INTERACT.statsRow.maxHeight,
        marker: INTERACT.statsRow.marker,
      })
      .catch(() => null)
    if (collected?.found) {
      const picked = selectStatRows(collected.candidates, { role })
      return { ...picked, layout: 'stats-row', locatedBy: 'stats-row-x-order' }
    }

    const selectors = INTERACT.immersive.buttons[role] ?? []
    const immersive = await page
      .evaluate(locateImmersiveButtonInPage, {
        root: INTERACT.immersive.root,
        selectors,
        marker: INTERACT.statsRow.marker,
        minWidth: INTERACT.immersive.minWidth,
        minHeight: INTERACT.immersive.minHeight,
      })
      .catch(() => null)
    if (immersive?.found && immersive.unique === true && immersive.chosen) {
      return {
        ok: true,
        chosen: immersive.chosen,
        hits: Number(immersive.hits) || 1,
        positions: Array.isArray(immersive.positions) ? immersive.positions : [],
        layout: 'immersive',
        locatedBy: 'immersive-player-button',
      }
    }
    if (immersive?.found) {
      return {
        ok: false,
        reason: 'not-unique',
        hits: Number(immersive.hits) || 0,
        positions: Array.isArray(immersive.positions) ? immersive.positions : [],
        layout: 'immersive',
        locatedBy: 'immersive-player-button',
        note: `${selectors.join(' / ')} 在页面上可见的有 ${Number(immersive.hits) || 0} 个，认不出该点哪个`,
      }
    }
    return {
      ok: false,
      reason: 'not-unique',
      hits: 0,
      positions: [],
      layout: 'none',
      locatedBy: 'none',
      tried: ['标题下方一排统计按钮（[data-e2e="detail-video-info"]）', ...selectors.map((one) => `播放器上的可见按钮（${one}）`)],
      note:
        collected?.reason === 'no-root'
          ? '页面上没有 detail-video-info，播放器上也没有可见的唯一按钮'
          : '收集候选时页面跳走了',
    }
  }

  /** 读一次状态镜像 + 目标按钮的快照；页面跳走/读不到返回 null。 */
  async function readToggleState(page, role, index) {
    const snapshot = await page
      .evaluate(readToggleStateInPage, {
        marker: INTERACT.statsRow.marker,
        index,
        selectors: INTERACT.stateMirror[role] ?? [],
        offWords: INTERACT.offStateWords,
      })
      .catch(() => null)
    return snapshot ?? null
  }

  /** 元素内相对坐标的中心点（没有几何信息就交给 click 默认中心）。 */
  function centerOf(row) {
    const width = Number(row?.width ?? 0)
    const height = Number(row?.height ?? 0)
    if (!(width > 0 && height > 0)) return undefined
    return { x: Math.round(width / 2), y: Math.round(height / 2) }
  }

  /**
   * 开关类动作（点赞 / 收藏）的共用实现：
   * 定位 → 读状态 → 已是目标态就不点 → 否则点**一次** → 等 1s 回读翻转。
   *
   * 返回 `{status, result}`：
   *   - `status:null` = 什么都没做（已是要的状态 / 状态读不出所以没点 / 已取消）；
   *   - `status:'ok'` 才会 `commit()` 扣额度；
   *   - 点过一次但没翻转 = `'unknown'`，**绝不补点**。
   */
  async function toggleOnce(page, { role, target, label }) {
    const overlay = await clearOverlay(page).catch(() => ({ cleared: false }))
    const located = await locateStatButton(page, role)
    if (!located.ok) {
      const shot = await dumpShot(page, label)
      const count = located.hits ?? 0
      const candidates = located.positions ?? []
      const tried = Array.isArray(located.tried) ? located.tried : []
      const why =
        located.layout === 'stats-row'
          ? `这一排统计按钮只找到 ${count} 个（至少要 ${INTERACT.statsRow.minCount} 个才敢按顺序认）`
          : count
            ? `播放器上的${label}按钮可见的有 ${count} 个，认不出该点哪个`
            : `两套布局都没找到${label}按钮`
      return {
        status: 'failed',
        note: `${label}按钮定位失败：${why}${located.note ? `，${located.note}` : ''}`,
        result: {
          ok: false,
          reason: 'not-unique',
          说: count
            ? `${why}，认不出哪个是${label}，所以没点（不按坐标猜）。`
            : `${why}：既没有标题下方那一排统计按钮（[data-e2e="detail-video-info"]），` +
              `也没有可见的播放器按钮（${(INTERACT.immersive.buttons[role] ?? []).join(' / ')}）。` +
              '试过的两种定位都没命中，所以一次都没点（不按坐标猜）。',
          hits: count,
          ...(candidates.length ? { candidates } : {}),
          ...(tried.length ? { tried } : {}),
          locatedBy: located.locatedBy ?? 'unknown',
          ...(located.layout ? { layout: located.layout } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const targetLoc = page.locator(`[${INTERACT.statsRow.marker}="${located.chosen.index}"]`)
    const targetCount = await targetLoc.count().catch(() => 0)
    if (targetCount !== 1) {
      const shot = await dumpShot(page, label)
      return {
        status: 'failed',
        note: `${label}按钮打上标记后不是唯一命中（${targetCount} 个）`,
        result: {
          ok: false,
          reason: 'not-unique',
          说: `定位到${label}按钮以后又对不上它了（标记命中 ${targetCount} 个），页面在跳，这次没点。`,
          hits: targetCount,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    let before = await readToggleState(page, role, located.chosen.index)
    let stateBefore = before?.state?.found ? before.state.on : null
    // 判「已经是目标态」之前再等一拍读第二次：刚加载时镜像可能是缓存值，
    // 一次就读到「已激活」会变成假 already（=假 verified）。两次一致才算。
    if (stateBefore === target) {
      keepAlive()
      await page.waitForTimeout(STAT_SETTLE_WAIT_MS)
      const settled = await readToggleState(page, role, located.chosen.index)
      before = settled ?? before
      stateBefore = settled?.state?.found ? settled.state.on : null
    }
    if (stateBefore === null) {
      const shot = await dumpShot(page, label)
      return {
        status: null,
        note: `${label}按钮找到了，但当前状态读不出（状态镜像 ${(INTERACT.stateMirror[role] ?? []).join(' / ')} 上没有状态）`,
        result: {
          ok: false,
          reason: 'state-unknown',
          说: `找到${label}按钮了，但读不出它现在是「已${label}」还是「没${label}」；贸然点可能把已经${label}的取消掉，所以一次都没点。`,
          stateConfidence: 'low',
          stateSignal: before?.state?.signal ?? '',
          hits: located.hits,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    if (stateBefore === target) {
      return {
        status: null,
        result: {
          ok: true,
          already: true,
          verified: true,
          stateConfidence: 'high',
          stateBefore,
          stateAfter: stateBefore,
          stateSignal: before.state.signal,
          note: `本来就是要的状态（${target ? '已激活' : '未激活'}），没有再点一下 —— 重复点会把它切回去。`,
        },
      }
    }
    const clicked = await clickOnce(targetLoc, centerOf(located.chosen))
    if (!clicked.ok) {
      const shot = await dumpShot(page, label)
      // 点的时候抛异常 = **不确定有没有点上**，按 unknown 落收据，不重试。
      return {
        status: 'unknown',
        note: `点${label}按钮抛异常（不确定是否点成）：${clicked.error}`,
        result: {
          ok: false,
          reason: 'unknown',
          说: `点${label}按钮的时候出错（${clicked.error}），不确定这一下有没有点上；不会重试，先去网页上看一眼。`,
          stateBefore,
          stateAfter: null,
          stateConfidence: 'low',
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    keepAlive()
    await page.waitForTimeout(STAT_TOGGLE_WAIT_MS)
    const after = await readToggleState(page, role, located.chosen.index)
    const stateAfter = after?.state?.found ? after.state.on : null
    const evidence = {
      stateSignal: after?.state?.signal || before?.state?.signal || '',
      classNameBefore: before?.target?.cls ?? '',
      classNameAfter: after?.target?.cls ?? '',
      countBefore: before?.target?.text ?? '',
      countAfter: after?.target?.text ?? '',
    }
    const classChanged = evidence.classNameBefore !== evidence.classNameAfter
    if (stateAfter === target) {
      return {
        status: 'ok',
        note: `${label}成功（${stateBefore} → ${stateAfter}）`,
        result: {
          ok: true,
          verified: true,
          stateConfidence: 'high',
          stateBefore,
          stateAfter,
          ...evidence,
          ...(overlay.cleared ? { overlayClosed: overlay.what } : {}),
        },
      }
    }
    const countEvidence = countToggleEvidence(target, evidence.countBefore, evidence.countAfter)
    // 点前读得出、点后读不出（镜像没了 / 互相打架）：退回「类名变了 + 数字 ±1」两条
    // 辅助证据，只敢标 stateConfidence:'low'，不谎报高置信。
    if (stateAfter === null) {
      if (classChanged && countEvidence === 'yes') {
        return {
          status: 'ok',
          note: `${label}按辅助证据判定成功（状态镜像读不到；按钮 class 变了 + 数字 ${evidence.countBefore} → ${evidence.countAfter}）`,
          result: {
            ok: true,
            verified: true,
            stateConfidence: 'low',
            stateBefore,
            stateAfter: null,
            classChanged,
            countEvidence,
            ...evidence,
            ...(overlay.cleared ? { overlayClosed: overlay.what } : {}),
          },
        }
      }
      const shot = await dumpShot(page, label)
      return {
        status: 'unknown',
        note: `点过${label}按钮，但状态镜像读不出、数字也看不出 ±1（before=${stateBefore}, classChanged=${classChanged}, count=${countEvidence}）`,
        result: {
          ok: false,
          reason: 'unknown',
          说: `按过一次${label}按钮，但点完之后状态读不出、数字也没变化，确认不了有没有生效。不会重试，先去网页上看一眼。`,
          stateBefore,
          stateAfter: null,
          stateConfidence: 'low',
          classChanged,
          countEvidence,
          ...evidence,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    // 状态读得出、但没翻转：**明确报 unknown**，绝不再点第二下。
    const shot = await dumpShot(page, label)
    return {
      status: 'unknown',
      note: `点过${label}按钮，回读状态没翻转（before=${stateBefore}, after=${stateAfter}）`,
      result: {
        ok: false,
        reason: 'unknown',
        说: `按过一次${label}按钮，但回读没看到状态翻转（可能没生效，也可能页面还没更新）。不会重试，先去网页上看一眼；确认没生效再单独调一次。`,
        stateBefore,
        stateAfter,
        stateConfidence: 'high',
        classChanged,
        countEvidence,
        ...evidence,
        ...(shot ? { failShot: shot } : {}),
      },
    }
  }

  // ── S-12-A 点赞 ───────────────────────────────────────────────────────────
  /**
   * @param {string} input 视频链接 / 分享文案 / 作品 id
   * @param {{undo?:boolean, urls?:string[]|string}} options `undo:true` 取消点赞
   */
  async function like(input, options = {}) {
    const { targets, rest, batchMax } = resolveTargets(input, options)
    if (!targets.length) {
      return { ok: false, reason: 'need-url', 说: '点赞需要抖音视频链接（或作品 id / 带链接的分享文案）。' }
    }
    const target = options.undo === true ? false : true
    const label = target ? '点赞' : '取消点赞'
    const key = interactionKey('like', targets[0].videoId)
    const begin = gate.begin({ kind: 'like', key, count: targets.length })
    if (!begin || begin.ok !== true) return begin

    const results = []
    let page = null
    try {
      page = await browser.page()
      let blocked = null
      for (let i = 0; i < targets.length; i++) {
        keepAlive()
        const one = targets[i]
        const nav = await openVideoPage(page, one)
        if (nav) {
          // F1：页面没开成目标视频 —— 立刻停手，绝不在旧页面上点。
          gate.receipt({ key: interactionKey('like', one.videoId), kind: 'like', awemeId: one.videoId, status: 'failed', note: `导航后页面不是目标视频：${nav.landedUrl}` })
          results.push({ videoId: one.videoId, url: one.url, ...nav })
          break
        }
        // S-02：目标页打开了再判墙；命中就整体停手。
        blocked = await guard(page)
        if (blocked) {
          gate.receipt({ key: interactionKey('like', one.videoId), kind: 'like', awemeId: one.videoId, status: 'failed', note: `守卫拦下：${blocked.reason}` })
          results.push({ videoId: one.videoId, url: one.url, ...blocked })
          break
        }
        const dup = gate.duplicate(interactionKey('like', one.videoId), { unique: false })
        if (dup) {
          results.push({ videoId: one.videoId, url: one.url, ...dup })
          continue
        }
        const { status, result, note } = await toggleOnce(page, {
          role: 'like',
          target,
          label,
        })
        const itemKey = interactionKey('like', one.videoId)
        if (status) gate.receipt({ key: itemKey, kind: 'like', awemeId: one.videoId, status, note })
        if (status === 'ok') {
          try {
            begin.commit?.(1)
          } catch {
            /* 额度记账失败不影响结果 */
          }
        }
        results.push({ videoId: one.videoId, url: one.url, ...result, ...(status ? { receipt: { key: itemKey, status } } : {}) })
        if (targets.length > 1) await page.waitForTimeout(600)
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind: 'like',
        status: 'unknown',
        note: browserClosed ? `批量点赞里浏览器被关（browser-closed）：${message}` : `批量点赞里抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `点赞执行中浏览器被关掉了（browser-closed：${message}），不确定做到哪一步；不会重试。`
          : `点赞执行中出错：${message}，不确定做到哪一步；不会重试。`,
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 忽略 */
      }
      try {
        await browser.close()
      } catch {
        /* 忽略 */
      }
    }

    if (results.length === 1) return results[0]
    const okAll = results.every((row) => row.ok === true || row.already === true)
    return {
      ok: okAll,
      action: target ? 'like' : 'unlike',
      processed: results.length,
      results,
      ...(rest > 0 ? { partial: true, rest, batchMax } : {}),
      note: `一次调用最多处理 ${batchMax} 个目标；每个目标只点一次。`,
    }
  }

  // ── S-19 收藏 / 取消收藏 ─────────────────────────────────────────────────
  async function favorite(input, options = {}) {
    const { targets, rest, batchMax } = resolveTargets(input, options)
    if (!targets.length) {
      return { ok: false, reason: 'need-url', 说: '收藏需要抖音视频链接（或作品 id / 带链接的分享文案）。' }
    }
    const target = options.undo === true ? false : true
    const label = target ? '收藏' : '取消收藏'
    const key = interactionKey('fav', targets[0].videoId)
    const begin = gate.begin({ kind: 'fav', key, count: targets.length })
    if (!begin || begin.ok !== true) return begin

    const results = []
    let page = null
    try {
      page = await browser.page()
      for (let i = 0; i < targets.length; i++) {
        keepAlive()
        const one = targets[i]
        const nav = await openVideoPage(page, one)
        if (nav) {
          // F1：页面没开成目标视频 —— 立刻停手。
          gate.receipt({ key: interactionKey('fav', one.videoId), kind: 'fav', awemeId: one.videoId, status: 'failed', note: `导航后页面不是目标视频：${nav.landedUrl}` })
          results.push({ videoId: one.videoId, url: one.url, ...nav })
          break
        }
        const blocked = await guard(page)
        if (blocked) {
          gate.receipt({ key: interactionKey('fav', one.videoId), kind: 'fav', awemeId: one.videoId, status: 'failed', note: `守卫拦下：${blocked.reason}` })
          results.push({ videoId: one.videoId, url: one.url, ...blocked })
          break
        }
        const dup = gate.duplicate(interactionKey('fav', one.videoId), { unique: false })
        if (dup) {
          results.push({ videoId: one.videoId, url: one.url, ...dup })
          continue
        }
        const { status, result, note } = await toggleOnce(page, {
          role: 'favorite',
          target,
          label,
        })
        const itemKey = interactionKey('fav', one.videoId)
        if (status) gate.receipt({ key: itemKey, kind: 'fav', awemeId: one.videoId, status, note })
        if (status === 'ok') {
          try {
            begin.commit?.(1)
          } catch {
            /* 额度记账失败不影响结果 */
          }
        }
        results.push({ videoId: one.videoId, url: one.url, ...result, ...(status ? { receipt: { key: itemKey, status } } : {}) })
        if (targets.length > 1) await page.waitForTimeout(600)
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      gate.receipt({
        key,
        kind: 'fav',
        status: 'unknown',
        note: browserClosed ? `收藏执行中浏览器被关（browser-closed）：${message}` : `收藏执行中抛异常：${message}`,
      })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : 'unknown',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? `收藏执行中浏览器被关掉了（browser-closed：${message}），不确定做到哪一步；不会重试。`
          : `收藏执行中出错：${message}，不确定做到哪一步；不会重试。`,
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 忽略 */
      }
      try {
        await browser.close()
      } catch {
        /* 忽略 */
      }
    }

    if (results.length === 1) {
      return {
        ...results[0],
        ...(results[0].verified === true ? { note: '如果页面上弹了收藏夹选择框，这次用的是默认收藏夹（没有替你挑夹子）。' } : {}),
      }
    }
    const okAll = results.every((row) => row.ok === true || row.already === true)
    return {
      ok: okAll,
      action: target ? 'favorite' : 'unfavorite',
      processed: results.length,
      results,
      ...(rest > 0 ? { partial: true, rest, batchMax } : {}),
      note: `一次调用最多处理 ${batchMax} 个目标；每个目标只点一次。`,
    }
  }

  /** 读一次评论面板布局（视频页/图文页的分流依据；读不到就返回 null → 走老链路）。 */
  async function probeCommentPanel(page) {
    return page
      .evaluate(probeCommentPanelInPage, {
        videoRoot: INTERACT.immersive.root,
        noteDetail: NOTE.detail,
        itemSelector: COMMENTS.item[0],
        panelSelectors: NOTE_COMMENT.panelOpen,
      })
      .catch(() => null)
  }

  /**
   * 打开评论区。
   *
   * 两条链路，按 `[data-e2e="detail-video-info"]` 分流（真机：视频页有、图文页没有）：
   *   · 视频页：原样保留旧逻辑（可见输入框 → 评论图标 → 占位行）；
   *   · 图文页：点评论图标（已开则**不重复点**，避免关掉）→ 最多等 6 秒评论项 →
   *     按视口比例点输入区激活它（输入区是 0×0，常规 locator 点不到）。
   *
   * `options.activate:false` 供回复评论用：先点那条评论的「回复」，再决定要不要激活输入区。
   */
  async function openCommentArea(page, options = {}) {
    const panel = await probeCommentPanel(page)
    if (!panel || panel.videoInfo === true) {
      // 视频页（或布局探测失败）→ 旧链路，不改动。
      const already = await findUnique(page, INTERACT.commentInput)
      if (already.ok) return { ok: true, input: already }
      const icon = await findUnique(page, COMMENTS.icon)
      if (icon.ok) {
        await clickOnce(icon.loc)
        await page.waitForTimeout(1200)
      }
      const input = await findUnique(page, INTERACT.commentInput)
      if (input.ok) return { ok: true, input }
      // 有时候先要点一下占位行，可编辑输入框才出现。
      const open = await findUnique(page, INTERACT.commentInputOpen)
      if (open.ok) {
        await clickOnce(open.loc)
        await page.waitForTimeout(800)
      }
      const again = await findUnique(page, INTERACT.commentInput)
      if (again.ok) return { ok: true, input: again, viaPlaceholder: true }
      return { ok: false, reason: 'input-not-found' }
    }
    return openNoteCommentArea(page, panel, options)
  }

  /**
   * 图文页：打开评论面板 → 等评论项（最多 6 秒）→ 需要时按视口比例激活输入区。
   * 只点一次评论图标；已经开着就不点（再点会关掉）。
   */
  async function openNoteCommentArea(page, panel, options = {}) {
    let state = panel
    let iconClicked = false
    const open = () => Boolean(state?.panelOpen) || Number(state?.items) > 0
    if (!open()) {
      const icon = await findUnique(page, COMMENTS.icon)
      if (!icon.ok) {
        return {
          ok: false,
          reason: 'comment-panel-not-found',
          via: 'note',
          iconCount: icon.count,
          layout: state,
          说: '没找到评论入口（[data-e2e="feed-comment-icon"]），评论区打不开。',
        }
      }
      const clicked = await clickOnce(icon.loc)
      if (!clicked.ok) {
        return {
          ok: false,
          reason: 'comment-panel-not-found',
          via: 'note',
          note: `点评论图标失败：${clicked.error}`,
          layout: state,
        }
      }
      iconClicked = true
    }
    // 等评论区出现：每 300ms 一次，最多 6 秒。只轮询，不再点任何东西。
    const polls = Math.max(1, Math.ceil(NOTE_COMMENT.waitPanelMs / NOTE_COMMENT.pollMs))
    for (let i = 0; i < polls; i++) {
      if (open()) break
      keepAlive()
      await page.waitForTimeout(NOTE_COMMENT.pollMs)
      const now = await probeCommentPanel(page)
      if (!now) break
      state = now
    }
    if (!open()) {
      return {
        ok: false,
        reason: 'comment-panel-not-found',
        via: 'note',
        iconClicked,
        layout: state,
        说: '点了评论入口，但 6 秒内没等到评论条目/评论面板出现。没输入、没发送。',
      }
    }
    const items = Number(state?.items) || 0
    const base = { ok: true, kind: 'note', via: 'note', items, firstText: String(state?.firstText ?? ''), layout: state, iconClicked }
    if (options.activate === false) return { ...base, activation: { skipped: true } }
    const activation = await activateNoteInput(page)
    if (!activation.ok) {
      return {
        ok: false,
        reason: 'input-not-focusable',
        via: 'note',
        items,
        layout: state,
        iconClicked,
        activation,
      }
    }
    return { ...base, activation }
  }

  /**
   * 图文页输入区是 0×0，常规 locator 点不到 → 按视口比例点。
   * 真机：1280×900 下 (1090, 845) 能激活（≈ 85% / 94%）。点完必须校验
   * `document.activeElement` 是可编辑的且 rect 宽高 > 0；失败再偏移 ±20px 重试，
   * 最多 3 次。三次都失败 → `input-not-focusable`，调用方**不输入、不发送**。
   */
  async function activateNoteInput(page) {
    let size = null
    try {
      size = typeof page.viewportSize === 'function' ? page.viewportSize() : null
    } catch {
      size = null
    }
    if (!size || !(Number(size.width) > 0) || !(Number(size.height) > 0)) {
      return { ok: false, reason: 'input-not-focusable', attempts: [], 说: '读不到视口尺寸，没法按比例点评论输入区。' }
    }
    const baseX = Math.round(Number(size.width) * NOTE_COMMENT.activateRatio.x)
    const baseY = Math.round(Number(size.height) * NOTE_COMMENT.activateRatio.y)
    const offsets = [
      [0, 0],
      [-NOTE_COMMENT.activateOffset, 0],
      [NOTE_COMMENT.activateOffset, 0],
    ]
    const attempts = []
    for (const [dx, dy] of offsets.slice(0, NOTE_COMMENT.activateRetries)) {
      const x = Math.round(baseX + dx)
      const y = Math.round(baseY + dy)
      let error = ''
      try {
        await page.mouse.click(x, y)
      } catch (err) {
        error = String(err?.message ?? err)
      }
      await page.waitForTimeout(NOTE_COMMENT.activateWaitMs)
      const editor = await readNoteEditor(page)
      const width = Number(editor?.width) || 0
      const height = Number(editor?.height) || 0
      attempts.push({ x, y, error: error || null, editable: Boolean(editor?.editable), width, height })
      if (!error && editor?.editable && width > 0 && height > 0) {
        return { ok: true, editor, attempts, point: { x, y } }
      }
    }
    return {
      ok: false,
      reason: 'input-not-focusable',
      attempts,
      说: '图文页的评论输入区点不到焦点（按视口比例点了 3 次，activeElement 都不是可见的 contenteditable）。',
    }
  }

  /** 读当前焦点编辑器的状态（图文页）。 */
  async function readNoteEditor(page, extra = {}) {
    return page
      .evaluate(readActiveEditorInPage, {
        itemSelector: COMMENTS.item[0],
        inputHolder: NOTE_COMMENT.editorHolder,
        ...extra,
      })
      .catch(() => null)
  }

  /** 图文页输入：`keyboard.type`（Draft.js 要真实按键事件）→ 回读 innerText 必须含正文。 */
  async function typeIntoNoteEditor(page, text) {
    try {
      await page.keyboard.type(text, { delay: NOTE_COMMENT.typeDelayMs })
    } catch (error) {
      return { ok: false, reason: 'input-failed', error: String(error?.message ?? error) }
    }
    await page.waitForTimeout(400)
    const editor = await readNoteEditor(page)
    const value = normalizeText(editor?.text)
    const want = normalizeText(text)
    if (!editor?.editable || !value.includes(want)) {
      return { ok: false, reason: 'input-mismatch', value, want, editor }
    }
    return { ok: true, value, editor }
  }

  /** 定位图文页的发送按钮（几何见 locateNoteSendInPage）。 */
  async function locateNoteSend(page) {
    return page
      .evaluate(locateNoteSendInPage, {
        tags: NOTE_COMMENT.sendTags,
        minSize: NOTE_COMMENT.sendMinSize,
        maxSize: NOTE_COMMENT.sendMaxSize,
        rowTolerance: NOTE_COMMENT.rowTolerance,
        holder: NOTE_COMMENT.editorHolder,
        sendMark: NOTE_COMMENT.sendMark,
      })
      .catch(() => null)
  }

  /** 发送后是否弹出二次验证（只读；见 probeSecondVerifyInPage）。 */
  async function probeSecondVerify(page) {
    return page
      .evaluate(probeSecondVerifyInPage, {
        words: NOTE_COMMENT.verifyWords,
        selectors: NOTE_COMMENT.verifySelectors,
      })
      .catch(() => null)
  }

  /**
   * 图文页的顶层评论：输入 → 回读 → 定位发送（只点一次）→ 回读新条目。
   * 任何一步不确定都**不点发送**；点过发送没看到新条目 → `unknown`，不重发。
   */
  async function sendNoteComment(page, { text, workId, options = {}, images = [] }) {
    const typed = await typeIntoNoteEditor(page, text)
    if (!typed.ok) {
      if (typed.reason === 'input-mismatch') {
        const shot = await dumpShot(page, 'comment')
        return {
          status: 'unknown',
          note: `输入后回读不一致（编辑器里是「${String(typed.value).slice(0, 40)}」）`,
          result: {
            ok: false,
            reason: 'unknown',
            via: 'note',
            awemeId: workId,
            说: '字打进去了，但回读编辑器内容对不上要发的正文；没点发送，不会重发。',
            draft: text,
            editorText: typed.value,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
      return {
        status: 'failed',
        note: `输入失败：${typed.error}`,
        result: {
          ok: false,
          reason: 'input-failed',
          via: 'note',
          awemeId: workId,
          说: `评论输入区填不进去：${typed.error}。没点发送。`,
          draft: text,
        },
      }
    }
    if (options.dry === true) {
      return {
        status: null,
        result: {
          ok: true,
          dry: true,
          verified: false,
          drafted: text,
          inputValue: typed.value,
          via: 'note',
          awemeId: workId,
          ...(images.length ? { images, imageStaged: false } : {}),
          note: images.length
            ? 'dry=true：只把话填进输入框（没有上传图片、没有点发送），评论区不会有新条目。'
            : 'dry=true：只把话填进输入框，**没有点发送**，评论区不会有新条目。',
        },
      }
    }
    if (images.length) {
      const staged = await stageCommentImage(page, images)
      if (!staged.ok) {
        const shot = await dumpShot(page, 'comment')
        return {
          status: 'failed',
          note: `图文页评论图片没塞进去：${staged.reason}`,
          result: {
            ok: false,
            reason: staged.reason,
            via: 'note',
            awemeId: workId,
            draft: text,
            ...(staged.hits !== undefined ? { hits: staged.hits } : {}),
            ...commentImageDiagnostics(staged),
            说: staged.说,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
    }
    // 点击前记录基线：条目数 + 第一条正文（对齐真机回读口径）。
    const beforeTexts = await readCommentTexts(page, { visibleOnly: true })
    const before = { count: beforeTexts.length, texts: beforeTexts, firstText: beforeTexts[0] ?? '' }
    const beforeEntries = images.length ? await readCommentEntries(page, { visibleOnly: true }) : null
    const send = await locateNoteSend(page)
    if (!send?.found) {
      const shot = await dumpShot(page, 'comment')
      const sendNotUnique = send?.reason === 'not-unique'
      return {
        status: 'failed',
        note: sendNotUnique
          ? `发送按钮在输入区容器里命中 ${send?.candidates?.length ?? 0} 个，不唯一，没点`
          : `发送按钮没定位到（${send?.reason ?? 'probe-null'}）`,
        result: {
          ok: false,
          reason: sendNotUnique ? 'not-unique' : 'send-not-found',
          via: 'note',
          awemeId: workId,
          说:
            sendNotUnique
              ? `输入区容器里命中 ${send?.candidates?.length ?? 0} 个像发送按钮的候选（红箭头），不唯一；没点发送、不盲选。话还在 draft 里。`
              : '话已经打进输入框，但没找到/认不准那个没有文字的发送按钮（或它中心点不可点），所以没点。' +
                '话在 draft 里，人工可以粘。',
          draft: text,
          ...(Array.isArray(send?.candidates) ? { candidates: send.candidates.slice(0, 6) } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    let clickError = ''
    try {
      // **只点一次**：点了就是点了，抛异常也不补点。
      await page.mouse.click(Number(send.chosen.cx), Number(send.chosen.cy))
    } catch (error) {
      clickError = String(error?.message ?? error)
    }
    if (clickError) {
      return {
        status: 'unknown',
        note: `点发送时抛异常（可能已发出）：${clickError}`,
        result: {
          ok: false,
          reason: 'unknown',
          via: 'note',
          awemeId: workId,
          说:
            `点「发送」时抛了异常（${clickError}）。这次点击**可能已经生效**，只是没等到页面回应；` +
            '不确定是否已发出，不会重发。先去评论区看一眼，确认没发出去再单独调一次。收据记 unknown。',
          draft: text,
          sendPoint: { x: Number(send.chosen.cx), y: Number(send.chosen.cy) },
        },
      }
    }
    keepAlive()
    await page.waitForTimeout(NOTE_COMMENT.sendWaitMs)
    let after = await readCommentTexts(page, { visibleOnly: true })
    let added = addedCommentTexts(before.texts, after)
    const wantKey = normalizeCommentText(text)
    const textBlank = !String(text ?? '').trim()
    let matched = added.find((row) => commentTextMatches(row, wantKey)) || ''
    if (!matched) {
      // 评论渲染可能慢半拍：再等 1.5 秒补读一次（**不重发**）。
      keepAlive()
      await page.waitForTimeout(NOTE_COMMENT.sendExtraWaitMs)
      after = await readCommentTexts(page, { visibleOnly: true })
      added = addedCommentTexts(before.texts, after)
      matched = added.find((row) => commentTextMatches(row, wantKey)) || ''
    }
    let addedImageEntries = []
    let imageOk = !images.length
    if (images.length) {
      const afterEntries = await readCommentEntries(page, { visibleOnly: true })
      addedImageEntries = addedCommentEntries(beforeEntries, afterEntries)
      imageOk = addedImageEntries.some(
        (row) => (textBlank ? true : commentTextMatches(row?.text, wantKey)) && Number(row?.imageCount) > 0,
      )
    }
    // B-06：仅图无正文的顶层评论没有可比较的文本 key——只用「新增条目自身有图」这一条证据。
    // 只对 text 空白 + images 生效；text 非空白但归一 key 为空（纯表情）仍按 fail closed。
    const imageOnlyVerified = images.length > 0 && textBlank && after.length > before.count && imageOk
    if ((matched && imageOk) || imageOnlyVerified) {
      return {
        status: 'ok',
        note: images.length ? '图文页回读到新评论（新增条目正文匹配，且带图）' : '图文页回读到新评论（新增条目正文匹配）',
        result: {
          ok: true,
          verified: true,
          via: 'note',
          awemeId: workId,
          pageTitle: await page.title().catch(() => ''),
          text,
          beforeCount: before.count,
          afterCount: after.length,
          beforeFirstText: before.firstText,
          addedCount: added.length,
          newCommentText: matched || added[0] || '',
          evidence: 'text-match',
          ...(images.length
            ? {
                images,
                imageVerified: true,
                addedEntries: addedImageEntries.slice(0, 3).map((row) => ({
                  text: String(row?.text ?? '').slice(0, 80),
                  imageCount: Number(row?.imageCount) || 0,
                })),
              }
            : {}),
          sendPoint: { x: Number(send.chosen.cx), y: Number(send.chosen.cy) },
          note: '评论区里新出现了刚发的那条。',
        },
      }
    }
    // 没看到新评论时，先分清「被二次验证挡住」和「不知道发没发出去」——
    // 前者能让人直接去完成验证，后者只能提醒别重发。
    const verify = await probeSecondVerify(page)
    if (verify?.needVerify) {
      const shot = await dumpShot(page, 'comment')
      return {
        status: 'unknown',
        note: `点过发送，但被二次验证挡住（${(verify.matched || []).join('/') || 'verify-panel'}）`,
        result: {
          ok: false,
          reason: 'need-verify',
          via: 'note',
          awemeId: workId,
          说:
            '点了「发送」之后，抖音弹出了短信/扫码二次验证（「为确保是本人操作抖音账号…」），' +
            '评论没有发出去。这不是没点上，也不绕过验证：需要本人完成验证后再试；不会自动重发。',
          text,
          beforeCount: before.count,
          afterCount: after.length,
          draft: text,
          verify: { matched: verify.matched ?? [] },
          sendPoint: { x: Number(send.chosen.cx), y: Number(send.chosen.cy) },
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const shot = await dumpShot(page, 'comment')
    return {
      status: 'unknown',
      note: `点过发送，但没看到新的评论出现（条目 ${before.count} → ${after.length}，新条目 ${added.length} 条）`,
      result: {
        ok: false,
        reason: 'unknown',
        via: 'note',
        awemeId: workId,
        说: images.length
          ? '按过发送，但没看到新增的带图匹配评论（图+文都要在新条目里），不会重发'
          : '按过发送，没看到新评论出现，不会重发',
        text,
        beforeCount: before.count,
        afterCount: after.length,
        beforeFirstText: before.firstText,
        ...(added.length ? { newTexts: added.slice(0, 5) } : {}),
        ...(images.length ? { images, imageVerified: false, addedImageEntries: addedImageEntries.length } : {}),
        ...(shot ? { failShot: shot } : {}),
      },
    }
  }

  /**
   * 图文页回复：先点**那条评论**的「回复」，确认进了回复态才输入/发送。
   * 定位不到「回复」按钮 → `reply-target-not-found`；确认不了回复态 → `reply-mode-unconfirmed`。
   * 两种情况都**绝不落到顶层**（不输入、不发送）。
   */
  async function sendNoteReply(
    page,
    { text, cid, position, nestedBefore, nestedEntriesBefore = [], parentMarker, options = {}, workId, images = [] },
  ) {
    // 父评论的 marker 由调用方按「可见列表第 position 条」打过（图文页有 0×0 隐藏副本）；
    // 这里只认 owner 作用域内唯一一个「回复」控件。
    const replyBtn = await findOwnReplyControl(page, parentMarker)
    if (!replyBtn.ok) {
      const shot = await dumpShot(page, 'reply')
      return {
        status: 'failed',
        note: `那条评论的「回复」按钮没定位到（${replyBtn.count} 个）`,
        result: {
          ok: false,
          reason: 'reply-target-not-found',
          via: 'note',
          cid,
          position: position + 1,
          replyButtonCount: replyBtn.count,
          说:
            '在那条评论下面没找到唯一的「回复」按钮，怕回复落到顶层（变成一条新评论），' +
            '所以没输入、也没发送。',
          draft: text,
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const opened = await clickOnce(replyBtn.loc)
    if (!opened.ok) {
      return {
        status: 'failed',
        note: `点「回复」失败：${opened.error}`,
        result: {
          ok: false,
          reason: 'click-failed',
          via: 'note',
          cid,
          position: position + 1,
          说: `点那条评论的「回复」失败：${opened.error}。没输入、没发送。`,
          draft: text,
        },
      }
    }
    await page.waitForTimeout(900)
    // §8（2026-12-16）：note 的回复态必须 strict 确认「回复标签 + 目标『回复中』+ 昵称/正文匹配」；
    // 传了 targetMarker/targetCid 后 readActiveEditorInPage 才走 strict 判据（视频 helper 不改）。
    const targetReplyArgs = {
      targetMarker: parentMarker,
      targetCid: cid,
      targetText: String(options.parentText ?? ''),
      anchorPrefix: COMMENT_DELETE.videoAnchorPrefix,
      userSelectors: COMMENTS.user,
      textSelectors: COMMENTS.text,
      replyActiveWords: COMMENTS.replyActiveWords,
      replyStatsSelectors: COMMENTS.stats,
    }
    // 点「回复」有时会直接聚焦输入框；没聚焦就用同一套「按视口比例激活」兜底。
    let editor = await readNoteEditor(page, targetReplyArgs)
    let activation = null
    if (!editor?.editable || !(Number(editor.width) > 0 && Number(editor.height) > 0)) {
      activation = await activateNoteInput(page)
      editor = await readNoteEditor(page, targetReplyArgs)
    }
    if (!editor?.editable || !(Number(editor.width) > 0 && Number(editor.height) > 0)) {
      return {
        status: 'failed',
        note: '回复输入区点不到焦点',
        result: {
          ok: false,
          reason: 'input-not-focusable',
          via: 'note',
          cid,
          position: position + 1,
          attempts: activation?.attempts ?? [],
          说: '点了「回复」，但评论输入区点不到焦点；没输入、没发送。',
          draft: text,
        },
      }
    }
    if (!editor.replyMode) {
      const shot = await dumpShot(page, 'reply')
      return {
        status: 'failed',
        note: '确认不了回复态（怕落到顶层）',
        result: {
          ok: false,
          reason: 'reply-mode-unconfirmed',
          via: 'note',
          cid,
          position: position + 1,
          placeholder: editor.placeholder ?? '',
          说:
            '点了「回复」，但确认不了输入框真的在回复那条评论：输入区的「回复@…」标签、目标评论自己的「回复中」状态、' +
            '或标签里的昵称/正文对不上（也可能输入区还没激活）。' +
            '这种时候发出去会变成一条新的顶层评论，所以没输入、没发送。',
          replyChip: editor.replyChip ?? null,
          replyTarget: editor.replyTarget ?? null,
          replyReason: editor.replyReason ?? '',
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const typed = await typeIntoNoteEditor(page, text)
    if (!typed.ok) {
      if (typed.reason === 'input-mismatch') {
        const shot = await dumpShot(page, 'reply')
        return {
          status: 'unknown',
          note: `输入后回读不一致（编辑器里是「${String(typed.value).slice(0, 40)}」）`,
          result: {
            ok: false,
            reason: 'unknown',
            via: 'note',
            cid,
            awemeId: workId,
            说: '字打进去了，但回读编辑器内容对不上要回复的正文；没点发送，不会重发。',
            draft: text,
            editorText: typed.value,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
      return {
        status: 'failed',
        note: `输入失败：${typed.error}`,
        result: {
          ok: false,
          reason: 'input-failed',
          via: 'note',
          cid,
          awemeId: workId,
          说: `回复输入区填不进去：${typed.error}。没点发送。`,
          draft: text,
        },
      }
    }
    if (options.dry === true) {
      return {
        status: null,
        result: {
          ok: true,
          dry: true,
          verified: false,
          drafted: text,
          via: 'note',
          cid,
          position: position + 1,
          ...(images.length ? { images, imageStaged: false } : {}),
          note: images.length
            ? 'dry=true：只把回复填进输入框（没有上传图片、没有点发送）。'
            : 'dry=true：只把回复填进输入框，**没有点发送**。',
        },
      }
    }
    if (images.length) {
      const staged = await stageCommentImage(page, images)
      if (!staged.ok) {
        const shot = await dumpShot(page, 'reply')
        return {
          status: 'failed',
          note: `图文页回复图片没塞进去：${staged.reason}`,
          result: {
            ok: false,
            reason: staged.reason,
            via: 'note',
            cid,
            awemeId: workId,
            draft: text,
            ...(staged.hits !== undefined ? { hits: staged.hits } : {}),
            ...commentImageDiagnostics(staged),
            说: staged.说,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
    }
    const send = await locateNoteSend(page)
    if (!send?.found) {
      const shot = await dumpShot(page, 'reply')
      const sendNotUnique = send?.reason === 'not-unique'
      return {
        status: 'failed',
        note: sendNotUnique
          ? `发送按钮在输入区容器里命中 ${send?.candidates?.length ?? 0} 个，不唯一，没点`
          : `发送按钮没定位到（${send?.reason ?? 'probe-null'}）`,
        result: {
          ok: false,
          reason: sendNotUnique ? 'not-unique' : 'send-not-found',
          via: 'note',
          cid,
          awemeId: workId,
          说: sendNotUnique
            ? `输入区容器里命中 ${send?.candidates?.length ?? 0} 个像发送按钮的候选（红箭头），不唯一；没点发送、不盲选。回复还在 draft 里。`
            : '回复已经打进输入框，但没找到/认不准那个没有文字的发送按钮（或中心点不可点），没点。',
          draft: text,
          ...(Array.isArray(send?.candidates) ? { candidates: send.candidates.slice(0, 6) } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    let clickError = ''
    try {
      // **只点一次**。
      await page.mouse.click(Number(send.chosen.cx), Number(send.chosen.cy))
    } catch (error) {
      clickError = String(error?.message ?? error)
    }
    if (clickError) {
      return {
        status: 'unknown',
        note: `点发送时抛异常（可能已发出）：${clickError}`,
        result: {
          ok: false,
          reason: 'unknown',
          via: 'note',
          cid,
          awemeId: workId,
          说:
            `点「发送」时抛了异常（${clickError}）。这次点击**可能已经生效**，不确定是否已发出，不会重发。`,
          draft: text,
        },
      }
    }
    const readbackArgs = {
      itemSelector: COMMENTS.item[0],
      itemMarker: parentMarker,
      index: position,
      visibleOnly: true,
      textSelectors: COMMENTS.text,
    }
    const wantTextKey = normalizeCommentText(text)
    const parentTextKey = normalizeCommentText(options.parentText)
    const readNested = async () => {
      const snapshot = await page.evaluate(readNestedReplyEntriesInPage, readbackArgs).catch(() => null)
      const valid =
        snapshot?.found === true && (!parentTextKey || commentTextMatches(snapshot.parentText, parentTextKey))
      const entries = valid && Array.isArray(snapshot.entries) ? snapshot.entries : []
      const added = addedCommentEntries(nestedEntriesBefore, entries)
      return { entries, added, matched: matchAddedNestedReply(added, wantTextKey, images.length > 0) }
    }
    keepAlive()
    await page.waitForTimeout(NOTE_COMMENT.sendWaitMs)
    let readback = await readNested()
    if (!readback.matched) {
      keepAlive()
      await page.waitForTimeout(NOTE_COMMENT.sendExtraWaitMs)
      readback = await readNested()
    }
    const nestedAfter = readback.entries.length
    if (readback.matched) {
      return {
        status: 'ok',
        note: images.length ? '回读到新增的嵌套回复且正文匹配（带图）' : '回读到新增的嵌套回复且正文匹配',
        result: {
          ok: true,
          verified: true,
          via: 'note',
          cid,
          awemeId: workId,
          position: position + 1,
          text,
          nestedBefore,
          nestedAfter,
          ...(images.length ? { images, imageVerified: true } : {}),
          note: images.length
            ? '回复出现在那条父评论下面（新增条目正文匹配，且新回复里带了图）。'
            : '回复出现在那条父评论下面（新增条目正文匹配）。',
        },
      }
    }
    const verify = await probeSecondVerify(page)
    if (verify?.needVerify) {
      const shot = await dumpShot(page, 'reply')
      return {
        status: 'unknown',
        note: `点过发送，但被二次验证挡住（${(verify.matched || []).join('/') || 'verify-panel'}）`,
        result: {
          ok: false,
          reason: 'need-verify',
          via: 'note',
          cid,
          awemeId: workId,
          text,
          nestedBefore,
          nestedAfter,
          draft: text,
          verify: { matched: verify.matched ?? [] },
          说:
            '点了「发送」之后，抖音弹出了短信/扫码二次验证（「为确保是本人操作抖音账号…」），' +
            '回复没有发出去。不绕过验证、不自动重发；需要本人完成验证后再试。',
          ...(shot ? { failShot: shot } : {}),
        },
      }
    }
    const shot = await dumpShot(page, 'reply')
    return {
      status: 'unknown',
      note: `点过发送，回读没确认回复挂到父评论下（嵌套 ${nestedBefore} → ${nestedAfter}）`,
      result: {
        ok: false,
        reason: 'unknown',
        via: 'note',
        cid,
        awemeId: workId,
        text,
        nestedBefore,
        nestedAfter,
        ...(images.length ? { images, imageVerified: false } : {}),
        说: images.length
          ? '点过发送，但没看到新增的带图匹配回复（嵌套条目 +1 且图+文都在），不会重发'
          : readback.added.length
            ? '点过发送，但新增的嵌套回复里没有匹配正文，没看到新的回复出现，不会重发'
            : '点过发送，但没看到新的回复出现，不会重发',
        ...(shot ? { failShot: shot } : {}),
      },
    }
  }

  async function readCommentTexts(page, options = {}) {
    return page
      .evaluate(readCommentTextsInPage, {
        itemSelector: COMMENTS.item[0],
        textSelectors: COMMENTS.text,
        visibleOnly: options.visibleOnly === true,
      })
      .catch(() => [])
  }

  async function readCommentEntries(page, options = {}) {
    return page
      .evaluate(readCommentEntriesInPage, {
        itemSelector: COMMENTS.item[0],
        textSelectors: COMMENTS.text,
        visibleOnly: options.visibleOnly === true,
      })
      .catch(() => [])
  }

  /**
   * 把一张本地图塞进评论区（**只选文件，不点发送**）。
   * 真机 2026-12-14：`input[type=file][accept=.png,.webp,...]` 是隐藏的，
   * `locator.setInputFiles([path])` 后 `.comment-input-inner-container img` 出现 blob 预览（64×64）。
   * 可选：先打字后塞图、先塞图后用 keyboard.insertText 打字，两种顺序都保留文字（真机 staging 验证过，
   * 没有点发送，随后 reload 丢弃）。这里按「先文字后图」的路线工作。
   *
    * 2026-12-15 真机（图文页）：全页有两个 input（两个输入区实例各一个，属性全一样）→ 先按
    * 「当前激活编辑器最近的输入区容器内恰好 1 个」定位并打 marker；拿不到激活编辑器 / 容器内没有
    * 才退回全局唯一。全局仍 >1 → image-input-not-found 并带出全部候选，绝不盲选。
   */
  async function stageCommentImage(page, images) {
    if (!Array.isArray(images) || !images.length) return { ok: true, staged: 0 }
    let inputLoc = null
    let hits = 0
    let inputSource = ''
    let scopeProbe = null
    const selectorCounts = []
    // 优先：当前激活编辑器 → 最近的输入区容器 → 容器内 input[type=file]（应恰好 1 个）。
    try {
      scopeProbe = await page.evaluate(locateCommentImageInputInPage, {
        holder: COMMENT_IMAGE.activeHolder,
        fileInput: COMMENT_IMAGE.fileInputInHolder,
        marker: COMMENT_IMAGE.marker,
      })
    } catch {
      scopeProbe = null
    }
    if (scopeProbe?.found === true) {
      // 页内只给容器内那一个打了 marker；确认它现在还在（页面重渲染会把它冲掉）才用。
      const markerSelector = `[${COMMENT_IMAGE.marker}="1"]`
      let marked = 0
      try {
        marked = await page.locator(markerSelector).count()
      } catch {
        marked = 0
      }
      if (marked === 1) {
        inputLoc = page.locator(markerSelector).first()
        hits = 1
        inputSource = 'active-editor-holder'
      }
    }
    if (!inputLoc) {
      // 兜底：旧行为不变 —— 全局选择器唯一才用；先命中的那个选择器命中 >1 就判不唯一（不盲选）。
      let unique = null
      let ambiguous = false
      let decided = false
      for (const selector of COMMENT_IMAGE.fileInput) {
        let count = 0
        try {
          count = await page.locator(selector).count()
        } catch {
          count = 0
        }
        selectorCounts.push({ selector, count })
        if (decided) continue
        if (count === 1) {
          unique = page.locator(selector).first()
          hits = 1
          decided = true
        } else if (count > 1) {
          ambiguous = true
          hits = count
          decided = true
        }
      }
      if (ambiguous) unique = null
      if (unique) {
        inputLoc = unique
        inputSource = 'global-unique'
      }
    }
    if (!inputLoc) {
      const globalCandidates = Array.isArray(scopeProbe?.candidates) ? scopeProbe.candidates.slice(0, 8) : []
      const globalInputs = Number.isFinite(Number(scopeProbe?.globalInputs))
        ? Number(scopeProbe.globalInputs)
        : globalCandidates.length
      hits = Math.max(hits, globalInputs, globalCandidates.length)
      const activeEditor = scopeProbe
        ? {
            editable: Boolean(scopeProbe.editable),
            holderMatched: Boolean(scopeProbe.holderMatched),
            holderIndex: Number.isFinite(Number(scopeProbe.holderIndex)) ? Number(scopeProbe.holderIndex) : -1,
            holderInputs: Number(scopeProbe.holderInputs) || 0,
            globalInputs: Number(scopeProbe.globalInputs) || 0,
            reason: String(scopeProbe.reason ?? ''),
          }
        : null
      return {
        ok: false,
        reason: 'image-input-not-found',
        hits,
        ...(selectorCounts.length ? { selectors: selectorCounts } : {}),
        ...(globalCandidates.length ? { candidates: globalCandidates } : {}),
        ...(activeEditor ? { activeEditor } : {}),
        说:
          hits > 1
            ? `评论区里图片上传 input 命中 ${hits} 个，不唯一；没选图、没点发送。`
            : '评论区里没找到图片上传用的 file input（可能页面改版，或这个账号没有图片评论入口）；没点发送。',
      }
    }
    try {
      await inputLoc.setInputFiles(images)
    } catch (error) {
      return {
        ok: false,
        reason: 'image-upload-failed',
        说: `选择图片失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}。没点发送。`,
      }
    }
    // 等预览图出现（最多 uploadWaitMs）：没有预览 = 平台没收这张图，不能盲点发送。
    // 用「轮询次数」而不是 Date.now 截止：离线假 page 的 waitForTimeout 会压缩成 5ms，
    // 这样失败用例也能在几百毫秒内跑完，不用真等 15 秒。
    const pollMs = Math.max(1, Number(COMMENT_IMAGE.uploadPollMs) || 300)
    const polls = Math.max(1, Math.ceil(Number(COMMENT_IMAGE.uploadWaitMs || 15000) / pollMs))
    let previewCount = 0
    for (let i = 0; i < polls; i++) {
      await page.waitForTimeout(pollMs)
      previewCount = await page.locator(COMMENT_IMAGE.previewInHolder).count().catch(() => 0)
      if (Number(previewCount) > 0) break
    }
    if (!(Number(previewCount) > 0)) {
      return {
        ok: false,
        reason: 'image-upload-failed',
        说: '选了图，但评论区输入框旁一直没出现图片预览（平台可能拒了这张图）；没点发送，不会重试。',
      }
    }
    await page.waitForTimeout(Number(COMMENT_IMAGE.uploadSettleMs) || 0)
    return { ok: true, staged: images.length, previewCount: Number(previewCount), inputSource }
  }

  /** 填入正文并回读（contenteditable 用 fill；回读不出内容就报 failed，不发）。 */
  async function typeInto(page, locator, text) {
    try {
      await locator.click({ timeout: 3000 }).catch(() => {})
      await locator.fill(text, { timeout: 5000 })
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    await page.waitForTimeout(400)
    let value = ''
    try {
      value = await locator.inputValue({ timeout: 2000 })
    } catch {
      try {
        value = await locator.innerText({ timeout: 2000 })
      } catch {
        value = ''
      }
    }
    return { ok: true, value: normalizeText(value) }
  }

  // ── S-12-B 发评论 ─────────────────────────────────────────────────────────
  /**
   * @param {string} input 视频链接
   * @param {{text:string, dry?:boolean}} options `dry:true` 只输入不点发送（排障用）
   */
  async function comment(input, options = {}) {
    const text = String(options.text ?? '').trim()
    const imagePlan = normalizeCommentImages(options)
    if (!imagePlan.ok) return imagePlan
    const images = imagePlan.images
    if (!text && !images.length) {
      return { ok: false, reason: 'need-text', 说: '发评论需要 text（或 imagePath/imagePaths 给一张图）。' }
    }
    if (text.length > COMMENT_TEXT_MAX) {
      return {
        ok: false,
        reason: 'text-too-long',
        length: text.length,
        cap: COMMENT_TEXT_MAX,
        说: `评论正文 ${text.length} 字，超过 ${COMMENT_TEXT_MAX} 字上限，没发。`,
      }
    }
    const target = resolveTarget(input)
    if (!target.url) return { ok: false, reason: 'need-url', 说: '发评论需要抖音视频链接（或作品 id）。' }
    // 图文作品（/note/{id}）没有 /video/ 段：target.videoId 是空串，幂等键/收据要退回作品 id，
    // 否则所有图文作品会挤在同一个 `comment:` 键上。
    const workId = String(target.videoId || noteIdFromUrl(target.url) || '')
    // F8：顶层评论与回复各用各的幂等键（一条失败的顶层评论不该挡住当天的回复）。
    const key = `${interactionKey('comment', workId)}:top`
    return writeSession({ kind: 'comment', key, awemeId: workId, text }, async (page) => {
      // F1：先确认页面真的开到了目标视频，再动手（导航失败后共享 page 可能还是上一支）。
      const nav = await openVideoPage(page, target)
      if (nav) return { status: 'failed', note: `导航后不是目标视频：${nav.landedUrl}`, result: { ...nav, awemeId: workId } }
      // F4：守卫在**导航之后**判，否则目标页的登录墙会被报成 input-not-found。
      const blocked = await gateAfterNav(page)
      if (blocked) return blocked
      const area = await openCommentArea(page)
      if (!area.ok) {
        const shot = await dumpShot(page, 'comment')
        if (area.reason === 'input-not-focusable') {
          return {
            status: 'failed',
            note: '图文页评论输入区按视口比例点 3 次都没拿到焦点',
            result: {
              ok: false,
              reason: 'input-not-focusable',
              via: 'note',
              attempts: area.activation?.attempts ?? [],
              说:
                '这是图文作品页：评论输入区在 DOM 里是 0×0，常规点击点不到；按视口 85%/94% ' +
                '点了 3 次（含 ±20px 偏移），document.activeElement 都不是可见的 contenteditable。' +
                '所以这次没有输入、也没有点发送，不假装发成功。话放在 draft 里，人工可以粘。',
              draft: text,
              ...(shot ? { failShot: shot } : {}),
            },
          }
        }
        if (area.reason === 'comment-panel-not-found') {
          return {
            status: 'failed',
            note: '图文页评论区没打开',
            result: {
              ok: false,
              reason: 'comment-panel-not-found',
              via: 'note',
              说: area.说 ?? '点了评论入口，但没等到评论区出现，没输入也没发送。',
              ...(area.iconCount !== undefined ? { iconCount: area.iconCount } : {}),
              draft: text,
              ...(shot ? { failShot: shot } : {}),
            },
          }
        }
        return {
          status: 'failed',
          note: '评论输入框没找到',
          result: {
            ok: false,
            reason: 'input-not-found',
            说: '评论区打开了，但没找到能打字的输入框（可能改版）。已经把要发的话放在 draft 里，人工可以粘。',
            draft: text,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
      // 图文页：输入区已按比例激活 → 走「键盘输入 + 几何认发送」这套。
      if (area.kind === 'note') return sendNoteComment(page, { text, workId, options, images })
      const baseline = await readCommentTexts(page)
      const baselineEntries = images.length ? await readCommentEntries(page) : null
      let typed = { ok: true, value: '' }
      if (text) {
        typed = await typeInto(page, area.input.loc, text)
        if (!typed.ok) {
          return {
            status: 'failed',
            note: `输入失败：${typed.error}`,
            result: { ok: false, reason: 'input-failed', 说: `评论输入框填不进去：${typed.error}。`, draft: text },
          }
        }
      }
      if (options.dry === true) {
        return {
          status: null,
          result: {
            ok: true,
            dry: true,
            verified: false,
            drafted: text,
            inputValue: typed.value,
            awemeId: workId,
            ...(images.length ? { images, imageStaged: false } : {}),
            note: images.length
              ? 'dry=true：只把话填进输入框（没有上传图片、没有点发送），评论区不会有新条目。'
              : 'dry=true：只把话填进输入框，**没有点发送**，评论区不会有新条目。',
          },
        }
      }
      if (images.length) {
        const staged = await stageCommentImage(page, images)
        if (!staged.ok) {
          const shot = await dumpShot(page, 'comment')
          return {
            status: 'failed',
            note: `评论图片没塞进去：${staged.reason}`,
            result: {
              ok: false,
              reason: staged.reason,
              awemeId: workId,
              draft: text,
              ...(staged.hits !== undefined ? { hits: staged.hits } : {}),
              ...commentImageDiagnostics(staged),
              说: staged.说,
              ...(shot ? { failShot: shot } : {}),
            },
          }
        }
      }
      const send = await findUnique(page, INTERACT.commentSend)
      if (!send.ok) {
        const shot = await dumpShot(page, 'comment')
        return {
          status: 'failed',
          note: `发送按钮不是唯一命中（${send.count} 个）`,
          result: {
            ok: false,
            reason: 'not-unique',
            说: `输入框有字，但发送按钮命中 ${send.count} 个，没点。话在 draft 里，人工可以粘。`,
            draft: text,
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
      const clicked = await clickOnce(send.loc)
      if (!clicked.ok) {
        // 对齐 F12：点发送时抛异常 ≠ 没点上（点击可能已经派发，只是等待/导航超时）。
        // 只能记 unknown：不重试，也不让人误以为「肯定没发」而手动再发一条公开评论。
        return {
          status: 'unknown',
          note: `点发送按钮时抛异常（可能已发出）：${clicked.error}`,
          result: {
            ok: false,
            reason: 'unknown',
            说:
              `点「发送」时抛了异常（${clicked.error}）。这次点击**可能已经生效**，只是没等到页面回应；` +
              '不确定是否已发出，不会重发。先去评论区看一眼，确认没发出去再单独调一次。收据记 unknown。',
            awemeId: workId,
            draft: text,
          },
        }
      }
      keepAlive()
      await page.waitForTimeout(2500)
      const after = await readCommentTexts(page)
      // F2：不只要「页面里有这句话」，还要**新出现一条**（条目数 +1 且多出来的那条是我的话）。
      const beforeCount = baseline.length
      const afterCount = after.length
      const added = addedCommentTexts(baseline, after)
      const wantKey = normalizeCommentText(text)
      const textBlank = !String(text ?? '').trim()
      let addedEntries = []
      let imageOk = true
      if (images.length) {
        const afterEntries = await readCommentEntries(page)
        addedEntries = addedCommentEntries(baselineEntries, afterEntries)
        imageOk = addedEntries.some(
          (row) => (textBlank ? true : commentTextMatches(row?.text, wantKey)) && Number(row?.imageCount) > 0,
        )
      }
      const textOk = images.length ? imageOk : added.some((row) => commentTextMatches(row, wantKey))
      const appeared = afterCount > beforeCount && textOk
      if (appeared) {
        return {
          status: 'ok',
          note: images.length ? '回读到新条目、正文匹配、且带了图' : '回读到新条目且正文匹配',
          result: {
            ok: true,
            verified: true,
            awemeId: workId,
            pageTitle: await page.title().catch(() => ''),
            text,
            beforeCount,
            afterCount,
            addedCount: added.length,
            ...(images.length
              ? {
                  images,
                  imageVerified: true,
                  addedEntries: addedEntries.slice(0, 3).map((row) => ({
                    text: String(row?.text ?? '').slice(0, 80),
                    imageCount: Number(row?.imageCount) || 0,
                  })),
                }
              : {}),
            note: images.length
              ? '评论区里新出现了我刚发的那条（条目数 +1，新条目里既有匹配的正文、也有图）。'
              : '评论区里新出现了我刚发的那条（条目数 +1）。',
          },
        }
      }
      const shot = await dumpShot(page, 'comment')
      return {
        status: 'unknown',
        note: images.length
          ? `点过发送，但没回读到新增的带图匹配评论（条目 ${beforeCount} → ${afterCount}，新条目 ${added.length} 条，带图新条目 ${addedEntries.length} 条）`
          : `点过发送，但没看到新的评论出现（条目 ${beforeCount} → ${afterCount}，新条目 ${added.length} 条）`,
        result: {
          ok: false,
          reason: 'unknown',
          说: images.length
            ? '点过发送，但没看到新增的带图匹配评论（图+文都要能在新条目里看到），不会重发'
            : '点过发送，但没看到新的评论出现，不会重发',
          awemeId: workId,
          text,
          beforeCount,
          afterCount,
          ...(added.length ? { newTexts: added.slice(0, 5) } : {}),
          ...(images.length ? { images, imageVerified: false, addedImageEntries: addedEntries.length } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    })
  }

  // ── S-12-C 回复评论 ───────────────────────────────────────────────────────
  /**
   * @param {string} input 视频链接
   * @param {{text:string, cid?:string, parentText?:string, index?:number, allowIndex?:boolean, dry?:boolean}} options
   *        `cid` 必填（来自 action=comments 的 cid）；`parentText` 是用 cid 换到的父评论正文，
   *        用来在 DOM 里定位那一条；`allowIndex:true` 才允许按序号落点（并在返回里标 risky）。
   */
  async function reply(input, options = {}) {
    const text = String(options.text ?? '').trim()
    if (!text) return { ok: false, reason: 'need-text', 说: '回复评论需要 text。' }
    const imagePlan = normalizeCommentImages(options)
    if (!imagePlan.ok) return imagePlan
    const images = imagePlan.images
    if (text.length > COMMENT_TEXT_MAX) {
      return { ok: false, reason: 'text-too-long', length: text.length, cap: COMMENT_TEXT_MAX, 说: `回复 ${text.length} 字，超过 ${COMMENT_TEXT_MAX} 字上限。` }
    }
    const target = resolveTarget(input)
    if (!target.url) return { ok: false, reason: 'need-url', 说: '回复评论需要抖音视频链接（或作品 id）。' }
    const cid = String(options.cid ?? '').trim()
    const allowIndex = options.allowIndex === true
    const index = Number(options.index)
    if (!cid) {
      return {
        ok: false,
        reason: 'need-cid',
        说: '回复评论必须给 cid（action=comments 返回的 cid）：没有 cid 只能按位置猜，猜错就落到别处了，所以不做。',
      }
    }
    if (!allowIndex && !String(options.parentText ?? '').trim()) {
      return {
        ok: false,
        reason: 'need-parent-text',
        说:
          '回复评论还需要 parentText（那条父评论的正文，用来在网页上定位它）。' +
          '抖音网页的评论节点上没有 cid，不给正文就只能按位置猜。也可以传 allowIndex:true + index 强制按序号落点（会标 risky）。',
      }
    }
    // F8：回复用自己的幂等键（带 cid），一条失败的顶层评论不该挡住当天的回复。
    // 图文作品（/note/{id}）没有 /video/ 段：id 退回 noteId，幂等键才不会被挤到 `comment:`。
    const workId = String(target.videoId || noteIdFromUrl(target.url) || '')
    const key = `${interactionKey('comment', workId)}:reply:${cid}`
    return writeSession({ kind: 'comment', key, awemeId: workId, text }, async (page) => {
      // F4（RC5）：/comment/list/ 的响应常在 goto 后 3–4 秒就回来；监听必须在 **goto 之前** 挂上。
      // 这不是 gate 的一环，只读响应；写闸次序仍是 writeSession：duplicate → begin → page → body。
      const captured = []
      const onResponse = async (response) => {
        try {
          const url = response.url()
          if (!/\/comment\/list\//.test(url) || /\/reply\//.test(url)) return
          const json = await response.json()
          if (json && Array.isArray(json.comments) && json.comments.length) captured.push(...json.comments)
        } catch {
          /* 非 JSON / 被取消的响应，跳过 */
        }
      }
      const listening = typeof page.on === 'function'
      if (listening) page.on('response', onResponse)
      const detach = () => {
        if (!listening || typeof page.off !== 'function') return
        try {
          page.off('response', onResponse)
        } catch {
          /* 忽略 */
        }
      }
      // F1：先确认页面真的开到了目标视频。
      const nav = await openVideoPage(page, target)
      if (nav) {
        return { status: 'failed', note: `导航后不是目标视频：${nav.landedUrl}`, result: { ...nav, cid, awemeId: workId } }
      }
      // F4：守卫在**导航之后**判（否则目标页的登录墙会被报成 input-not-found）。
      const blocked = await gateAfterNav(page)
      if (blocked) return blocked

      // 回复要先点那条评论的「回复」：图文页这里不预先激活顶层输入框（activate:false），
      // 否则「回复态」可能被顶掉，最后落到顶层。
      const area = await openCommentArea(page, { activate: false })
      if (!area.ok) {
        if (area.reason === 'comment-panel-not-found') {
          return {
            status: 'failed',
            note: '图文页评论区没打开（要回复得先有评论区）',
            result: {
              ok: false,
              reason: 'comment-panel-not-found',
              via: 'note',
              说: area.说 ?? '点了评论入口，但没等到评论区出现；没法回复。',
              cid,
              draft: text,
            },
          }
        }
        if (area.reason === 'input-not-focusable') {
          return {
            status: 'failed',
            note: '图文页评论输入区点不到焦点',
            result: {
              ok: false,
              reason: 'input-not-focusable',
              via: 'note',
              attempts: area.activation?.attempts ?? [],
              cid,
              draft: text,
            },
          }
        }
        return {
          status: 'failed',
          note: '评论输入框没找到（要回复得先有评论区）',
          result: { ok: false, reason: 'input-not-found', 说: '评论区打不开，没法回复。', draft: text, cid },
        }
      }
      // 接口响应可能比面板渲染晚一点：最多等 3 秒补到 cid → 正文的映射。
      if (listening) {
        const waitUntil = Date.now() + 3000
        while (!captured.length && Date.now() < waitUntil) {
          keepAlive()
          await page.waitForTimeout(300)
        }
      }
      // F3：cid 必须真的能在这条视频的评论区里找到（接口数据或 DOM），否则不输入、不发送。
      let cidText = ''
      const apiRow = captured.find((row) => String(row?.cid ?? '') === cid)
      if (apiRow) {
        cidText = String(apiRow.text ?? '')
      } else {
        const domHit = await page
          .evaluate(findCommentByCidInPage, {
            itemSelector: COMMENTS.item[0],
            cid,
            textSelectors: COMMENTS.text,
            visibleOnly: area.kind === 'note',
          })
          .catch(() => null)
        if (!domHit?.found) {
          return {
            status: 'failed',
            note: `cid=${cid} 在评论区找不到`,
            result: {
              ok: false,
              reason: 'comment-not-found',
              说: `在当前评论区里找不到 cid=${cid} 对应的那条评论（可能还没加载出来，或者已经删了）。怕回复落到别的评论下面，所以没输入、没发送。`,
              cid,
              draft: text,
            },
          }
        }
        cidText = String(domHit.text ?? '')
      }
      detach()
      const parentTextRaw = String(options.parentText ?? '')
      const parentTextKey = normalizeCommentText(parentTextRaw)
      const cidTextKey = normalizeCommentText(cidText)
      // cid 换出来的正文与调用方给的 parentText 对不上（拿错 cid 的典型）→ 不猜。
      // F1：两边都先归一再比（API 全文含 [捂脸] 占位，DOM ownText 没有）；空 key fail closed。
      if (
        parentTextKey &&
        (!cidTextKey || (!cidTextKey.includes(parentTextKey) && !parentTextKey.includes(cidTextKey)))
      ) {
        return {
          status: 'failed',
          note: 'cid 与 parentText 对不上',
          result: {
            ok: false,
            reason: 'cid-mismatch',
            说: `cid=${cid} 对应的评论正文和 parentText 对不上，不知道要回哪一条，所以没点击。`,
            cid,
            cidText: cidText.slice(0, 120),
            parentText: String(options.parentText ?? ''),
          },
        }
      }
      // 定位父评论：优先按正文（唯一命中），否则才允许按序号（risky）。
      let position = null
      let risky = false
      if (parentTextKey) {
        const found = await page
          .evaluate(findCommentIndexInPage, {
            itemSelector: COMMENTS.item[0],
            want: parentTextRaw,
            textSelectors: COMMENTS.text,
            visibleOnly: area.kind === 'note',
          })
          .catch(() => ({ hits: [], total: 0 }))
        // 新页内 helper 只返回每条自己的正文（texts），归一与命中判断全在 Node 侧做。
        // 旧测试的 stub 只给 hits 时保留兼容（真实页面一定会带 texts）。
        let hits
        if (Array.isArray(found?.texts)) {
          hits = []
          for (let i = 0; i < found.texts.length; i++) {
            if (commentTextMatches(found.texts[i], parentTextKey)) hits.push(i)
          }
        } else {
          hits = Array.isArray(found?.hits) ? found.hits : []
        }
        if (hits.length === 1) position = hits[0]
        else if (hits.length > 1) {
          return {
            status: 'failed',
            note: `父评论文本命中 ${hits.length} 条，不猜`,
            result: { ok: false, reason: 'not-unique', 说: `父评论文本在页面上命中 ${hits.length} 条，不猜是哪条，这次没点。`, cid, hits: hits.length },
          }
        }
      }
      if (position === null && allowIndex && Number.isFinite(index) && index >= 1) {
        position = Math.floor(index) - 1
        risky = true
      }
      if (position === null) {
        return {
          status: 'failed',
          note: '父评论在页面上没定位到',
          result: {
            ok: false,
            reason: 'comment-not-found',
            说: `按正文没找到那条父评论（cid=${cid}）。可能是折叠着、还没加载出来，或者这条评论已删。没有点击。`,
            cid,
            draft: text,
          },
        }
      }
      const items = page.locator(COMMENTS.item[0])
      const total = await items.count().catch(() => 0)
      if (position >= total) {
        return {
          status: 'failed',
          note: `序号越界：${position} / ${total}`,
          result: { ok: false, reason: 'comment-not-found', 说: `序号 ${position + 1} 超出评论区现有 ${total} 条。`, cid },
        }
      }
      // F2：先在选中的父评论上打稳定 marker——之后一律用 marker 重定位（不再跨异步读取靠
      // nth(position)）；回复按钮也只能认「最近评论祖先 === 这个 marker 的父 item」的。
      const parentMarker = 'data-dsh-reply-parent'
      const markedParent = await page
        .evaluate(markVisibleCommentInPage, {
          itemSelector: COMMENTS.item[0],
          index: position,
          visibleOnly: area.kind === 'note',
          marker: parentMarker,
        })
        .catch(() => null)
      if (!markedParent?.found) {
        return {
          status: 'failed',
          note: `可见评论第 ${position + 1} 条没定位到`,
          result: {
            ok: false,
            reason: 'comment-not-found',
            说: `第 ${position + 1} 条父评论在页面上没定位到，没有点击。`,
            cid,
            draft: text,
          },
        }
      }
      const nestedReadArgs = {
        itemSelector: COMMENTS.item[0],
        itemMarker: parentMarker,
        index: position,
        visibleOnly: area.kind === 'note',
        textSelectors: COMMENTS.text,
      }
      // F3 基线：发送前拍 nested 条目快照（自己的正文 + 图片），之后做多重集差。
      const baselineNested = await page.evaluate(readNestedReplyEntriesInPage, nestedReadArgs).catch(() => null)
      // 基线拍不到就不发：没有 before 快照就没法证明「新增」，不能拿空基线当什么都没发。
      if (!baselineNested?.found || !Array.isArray(baselineNested.entries)) {
        return {
          status: 'failed',
          note: '发送前没读到父评论下的 nested 条目快照',
          result: {
            ok: false,
            reason: 'comment-not-found',
            说: '父评论下的回复快照没读到（页面可能还在加载/改版），没输入、没发送。',
            cid,
            draft: text,
          },
        }
      }
      const nestedEntriesBefore = baselineNested.entries
      const nestedBefore = nestedEntriesBefore.length
      // 图文页：同一套「激活输入区 + 键盘输入 + 几何认发送」，但先点那条评论的「回复」，
      // 并确认回复态（确认不了就绝不落到顶层）。
      if (area.kind === 'note') {
        return sendNoteReply(page, {
          text,
          cid,
          position,
          nestedBefore,
          nestedEntriesBefore,
          parentMarker,
          options,
          workId,
          images,
        })
      }
      const replyBtn = await findOwnReplyControl(page, parentMarker)
      if (!replyBtn.ok) {
        return {
          status: 'failed',
          note: `那条评论的「回复」按钮不是唯一命中（${replyBtn.count} 个）`,
          result: {
            ok: false,
            reason: 'not-unique',
            说: '那一条下面的「回复」按钮找不到或不唯一，没点。',
            cid,
            position: position + 1,
            replyButtonCount: replyBtn.count,
          },
        }
      }
      const opened = await clickOnce(replyBtn.loc)
      if (!opened.ok) {
        return {
          status: 'failed',
          note: `点「回复」失败：${opened.error}`,
          result: { ok: false, reason: 'click-failed', 说: `点那条评论的「回复」失败：${opened.error}。`, cid },
        }
      }
      keepAlive()
      await page.waitForTimeout(1000)
      // **关键安全点**：确认真的进了回复态，否则宁可不发（不然会变成新的顶层评论）。
      const context = await page
        .evaluate(readReplyContextInPage, { inputSelector: INTERACT.replyInput[0], itemSelector: COMMENTS.item[0] })
        .catch(() => ({ found: false }))
      if (!context?.found || !context.replyMode) {
        const shot = await dumpShot(page, 'reply')
        return {
          status: 'failed',
          note: '确认不了回复态（怕落到顶层）',
          result: {
            ok: false,
            reason: 'reply-mode-unconfirmed',
            说:
              '点了「回复」，但没法确认输入框真的是在回复那条评论（占位文字里没有「回复」）。' +
              '这种时候发出去会变成一条新的顶层评论，所以没输入、没发送。',
            cid,
            placeholder: context?.placeholder ?? '',
            ...(shot ? { failShot: shot } : {}),
          },
        }
      }
      const inputLocator = await findUnique(page, INTERACT.replyInput)
      if (!inputLocator.ok) {
        return { status: 'failed', note: '回复输入框找不到', result: { ok: false, reason: 'input-not-found', 说: '回复态下没找到输入框。', cid, draft: text } }
      }
      const typed = await typeInto(page, inputLocator.loc, text)
      if (!typed.ok) {
        return { status: 'failed', note: `输入失败：${typed.error}`, result: { ok: false, reason: 'input-failed', 说: `回复输入框填不进去：${typed.error}。`, cid, draft: text } }
      }
      if (options.dry === true) {
        return {
          status: null,
          result: {
            ok: true,
            dry: true,
            verified: false,
            drafted: text,
            cid,
            position: position + 1,
            risky,
            ...(images.length ? { images, imageStaged: false } : {}),
            note: images.length
              ? 'dry=true：只填了回复框（没有上传图片、没有点发送）。'
              : 'dry=true：只填了回复框，没有点发送。',
          },
        }
      }
      if (images.length) {
        const staged = await stageCommentImage(page, images)
        if (!staged.ok) {
          const shot = await dumpShot(page, 'reply')
          return {
            status: 'failed',
            note: `回复图片没塞进去：${staged.reason}`,
            result: {
              ok: false,
              reason: staged.reason,
              cid,
              awemeId: workId,
              draft: text,
              ...(staged.hits !== undefined ? { hits: staged.hits } : {}),
              ...commentImageDiagnostics(staged),
              说: staged.说,
              ...(shot ? { failShot: shot } : {}),
            },
          }
        }
      }
      const send = await findUnique(page, INTERACT.commentSend)
      if (!send.ok) {
        return {
          status: 'failed',
          note: `发送按钮不是唯一命中（${send.count} 个）`,
          result: { ok: false, reason: 'not-unique', 说: `发送按钮命中 ${send.count} 个，没点。`, cid, draft: text },
        }
      }
      const sent = await clickOnce(send.loc)
      if (!sent.ok) {
        // 对齐 F12：点击抛异常时无法确定是否已发出 → unknown + 不重发（与发布按钮同口径）。
        return {
          status: 'unknown',
          note: `点发送按钮时抛异常（可能已发出）：${sent.error}`,
          result: {
            ok: false,
            reason: 'unknown',
            说:
              `点「发送」时抛了异常（${sent.error}）。这次点击**可能已经生效**，只是没等到页面回应；` +
              '不确定是否已发出，不会重发。先去看那条父评论下面的回复，确认没发出去再单独调一次。收据记 unknown。',
            cid,
            awemeId: workId,
            draft: text,
          },
        }
      }
      keepAlive()
      await page.waitForTimeout(2500)
      const wantTextKey = normalizeCommentText(text)
      const snapshot = await page.evaluate(readNestedReplyEntriesInPage, nestedReadArgs).catch(() => null)
      // 回读前确认 parent 自己的正文仍对得上（marker 没丢、页面没换成别的评论）。
      const snapshotValid = snapshot?.found === true && (!parentTextKey || commentTextMatches(snapshot.parentText, parentTextKey))
      const nestedAfterEntries = snapshotValid && Array.isArray(snapshot.entries) ? snapshot.entries : []
      const nestedAfter = nestedAfterEntries.length
      // F3：只认「after 比 before 多出来」的条目里，正文匹配（带图则 imageCount>0）的那一条。
      // 旧同文不动、只新增了别的回复 → added 里没有匹配项 → unknown（不再拿旧同文假 verified）。
      const addedNested = addedCommentEntries(nestedEntriesBefore, nestedAfterEntries)
      const matchedNested = matchAddedNestedReply(addedNested, wantTextKey, images.length > 0)
      if (matchedNested) {
        return {
          status: 'ok',
          note: images.length ? '回读到新增的嵌套回复且正文匹配（带图）' : '回读到新增的嵌套回复且正文匹配',
          result: {
            ok: true,
            verified: true,
            cid,
            awemeId: workId,
            position: position + 1,
            risky,
            text,
            nestedBefore,
            nestedAfter,
            ...(images.length ? { images, imageVerified: true } : {}),
            note: images.length
              ? '回复出现在那条父评论下面（新增条目正文匹配，且新回复里带了图）。'
              : '回复出现在那条父评论下面（新增条目正文匹配）。',
          },
        }
      }
      const shot = await dumpShot(page, 'reply')
      return {
        status: 'unknown',
        note: `点过发送，回读没确认回复挂到父评论下（嵌套 ${nestedBefore} → ${nestedAfter}）`,
        result: {
          ok: false,
          reason: 'unknown',
          说: images.length
            ? '点过发送，但没看到新增的带图匹配回复（嵌套条目 +1 且图+文都在），不会重发'
            : addedNested.length
              ? '点过发送，但新增的嵌套回复里没有匹配正文，没看到新的回复出现，不会重发'
              : '点过发送，但没看到新的回复出现，不会重发',
          cid,
          awemeId: workId,
          text,
          risky,
          nestedBefore,
          nestedAfter,
          ...(images.length ? { images, imageVerified: false } : {}),
          ...(shot ? { failShot: shot } : {}),
        },
      }
    })
  }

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

  return { like, comment, reply, deleteComment, favorite }
}
