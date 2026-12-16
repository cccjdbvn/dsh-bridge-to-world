// 抖音回复评论功能模块：从 actions.js 的 createDouyinActions 闭包纯搬运而来（行为不变）。
// 共享依赖由 createDouyinActions 注入（write-core / comment-core 的 helper、normalizeCommentImages、
// COMMENT_TEXT_MAX、resolveTarget）；本文件不 import actions.js（actions → reply.js 单向）。
import { normalizeCommentText, noteIdFromUrl } from './index.js'
import { addedCommentEntries, commentTextMatches, matchAddedNestedReply } from './comment-text.js'
import {
  findCommentIndexInPage,
  readReplyContextInPage,
  readNestedReplyEntriesInPage,
  markOwnReplyControlInPage,
  findCommentByCidInPage,
  markVisibleCommentInPage,
} from './page-helpers.js'
import { interactionKey } from './gate.js'
import { COMMENT_DELETE, COMMENTS, INTERACT, NOTE_COMMENT } from './selectors.js'

export function createReplyActions({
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
} = {}) {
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

  return { reply }
}
