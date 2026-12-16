// 抖音评论 / 回复共用的 UI 辅助层：从 actions.js 的 createDouyinActions 闭包纯搬运而来（行为不变）。
// 依赖由 createDouyinActions 注入：keepAlive / findUnique / clickOnce。
// 不含 comment / reply / delete-comment 的业务逻辑；本文件不 import actions.js（actions → comment-core 单向）。
import { normalizeText } from './comment-text.js'
import {
  locateCommentImageInputInPage,
  locateNoteSendInPage,
  probeCommentPanelInPage,
  probeSecondVerifyInPage,
  readActiveEditorInPage,
  readCommentEntriesInPage,
  readCommentTextsInPage,
} from './page-helpers.js'
import { COMMENT_IMAGE, COMMENTS, INTERACT, NOTE, NOTE_COMMENT } from './selectors.js'

/** 把 stageCommentImage 失败时的定位诊断（候选列表 / 选择器命中数 / 激活编辑器摘要）带进公开结果。 */
export function commentImageDiagnostics(staged) {
  const out = {}
  for (const key of ['candidates', 'selectors', 'activeEditor']) {
    if (staged && staged[key] !== undefined) out[key] = staged[key]
  }
  return out
}

export function createCommentCore({ keepAlive, findUnique, clickOnce } = {}) {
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

  return {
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
    commentImageDiagnostics,
  }
}
