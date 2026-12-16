// 抖音页内函数：通过 page.evaluate(fn, args) 送进浏览器执行。
// **不能引用模块级变量**（playwright 只序列化函数源码）；只吃 args，返回值给 Node 侧判断。
// 2026-12-16 从 actions.js 抽出（第一层共享内核）。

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
export async function collectStatRowsInPage(args) {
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
export async function readToggleStateInPage(args) {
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
export async function locateImmersiveButtonInPage(args) {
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
export async function probeCommentPanelInPage(args) {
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
export async function readCommentTextsInPage(args) {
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
export async function readCommentEntriesInPage(args) {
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
export async function readReplyContextInPage(args) {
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
export async function findCommentByCidInPage(args) {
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
export async function markVisibleCommentInPage(args) {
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
export async function probeSecondVerifyInPage(args) {
  const text = String(document.body?.innerText || '')
  const matched = args.words.filter((word) => text.includes(word))
  const panel = args.selectors.some((selector) => Boolean(document.querySelector(selector)))
  return { needVerify: matched.length > 0 || panel, matched: matched.slice(0, 5) }
}

/** 点之前先关掉可能压住控件的东西（商品卡 / 新手引导）。只关一次，不循环。 */
export async function probeOverlayInPage(args) {
  const visible = (el) => {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const card = args.productCard.map((selector) => document.querySelector(selector)).find(visible) || null
  const tip = args.tipsClose.map((selector) => document.querySelector(selector)).find(visible) || null
  return { productCard: Boolean(card), tip: Boolean(tip), tipSelector: tip ? args.tipsClose.find((s) => document.querySelector(s) === tip) : '' }
}
