// 抖音顶层发评论功能模块：从 actions.js 的 createDouyinActions 闭包纯搬运而来（行为不变）。
// 共享依赖由 createDouyinActions 注入（write-core / comment-core 的 helper、normalizeCommentImages、
// COMMENT_TEXT_MAX、resolveTarget）；本文件不 import actions.js（actions → comment.js 单向）。
import { normalizeCommentText, noteIdFromUrl } from './index.js'
import { addedCommentEntries, addedCommentTexts, commentTextMatches } from './comment-text.js'
import { interactionKey } from './gate.js'
import { INTERACT, NOTE_COMMENT } from './selectors.js'

export function createCommentActions({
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
} = {}) {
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

  return { comment }
}
