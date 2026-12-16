// 抖音关注 / 取关（2026-12-15 追加）：复用 author 的入口解析，单独走写闸的 follow 档。
//
// 真机只读诊断（2026-12-15，登录态 profile）：
//   · 作者主页的按钮是 `button[data-e2e="user-info-follow-btn"]`；
//   · 未关注：文本「关注」，class `semi-button semi-button-primary ...`；
//   · 已关注（互相关注）：文本「相互关注」，class `semi-button semi-button-secondary ... n5jOy41g`；
//   · 「已关注」「互相关注」这类文本也按已关注认（不同关系下可能出现的写法）。
//   · 页面导航栏还有一个「关注」入口链接（div.tab-follow a）——**不能**拿它当按钮，
//     所以只认 `[data-e2e="user-info-follow-btn"]`，并要求可见候选恰好 1 个。
//
// 纪律：写闸（follow 档默认 30/日、30 秒间隔）→ guard → 读按钮状态 → 只点一次 →
// 回读状态真的翻转才 ok → 失败/不明不重试。真机只做了只读诊断，没有去关注陌生人。
import { parseSecUid, resolveAuthorEntry } from './author.js'
import { PROFILE } from './selectors.js'
import { videoIdFromUrl } from './index.js'

/** 关注按钮的选择器（真机确认，唯一）。 */
export const FOLLOW_BUTTON = '[data-e2e="user-info-follow-btn"]'

/** 按钮文案归一：去掉所有空白，便于比较。 */
export function normalizeFollowButtonText(text) {
  return String(text ?? '').replace(/\s+/g, '')
}

/**
 * 按钮文本 → 状态：`following`（已关注/相互关注/已关注…）/ `not-following`（关注/回关）/
 * `unknown`（读不出、认不出）。真机只有「关注」和「相互关注」两种实测；其余写法保守并进对应状态。
 */
export function classifyFollowButton(text) {
  const t = normalizeFollowButtonText(text)
  if (!t) return 'unknown'
  if (t === '已关注' || t === '相互关注' || t === '互相关注' || t === '取消关注') return 'following'
  if (t === '关注' || t === '回关' || t === '+关注' || t === '＋关注') return 'not-following'
  return 'unknown'
}

/** 页内函数（playwright 只送源码，不能引用模块变量）：读当前主页的 follow 按钮。 */
export async function readFollowButtonInPage(selector) {
  const nodes = [...document.querySelectorAll(selector)].filter((el) => {
    const r = el.getBoundingClientRect()
    const s = getComputedStyle(el)
    return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden'
  })
  if (nodes.length !== 1) return { count: nodes.length }
  const b = nodes[0]
  return {
    count: 1,
    text: String(b.innerText || '').replace(/\s+/g, ' ').trim(),
    cls: String(b.className || ''),
    ariaDisabled: b.getAttribute('aria-disabled') || '',
    html: b.outerHTML.slice(0, 500),
  }
}

/** 页内函数：从视频页的作者卡里读作者主页链接。 */
export async function readFollowAuthorHrefInPage(selector) {
  const a = document.querySelector(selector)
  return a ? String(a.href || a.getAttribute('href') || '') : ''
}

/**
 * @param {object} deps
 * @param {{page:Function, close:Function}} deps.browser
 * @param {object} deps.gate
 * @param {(page:object, options?:object)=>Promise<object|null>} deps.guard
 */
export function createDouyinFollow({ browser, gate, logger, guard } = {}) {
  if (!browser) throw Error('抖音关注缺少浏览器控制')
  if (!gate) throw Error('抖音关注缺少写闸')
  if (typeof guard !== 'function') throw Error('抖音关注缺少登录/验证守卫')

  async function dumpShot(page, label) {
    try {
      if (typeof page?.screenshot !== 'function') return ''
      const file = `${process.cwd()}/.follow-fail-${label}-${Date.now()}.png`
      await page.screenshot({ path: file })
      return file
    } catch {
      return ''
    }
  }

  /** 读当前主页的 follow 按钮（必须可见且唯一）。返回 `{ok,state,text,cls,hits}` 或 `{ok:false,reason,hits}`。 */
  async function readFollowButton(page) {
    const raw = await page
      .evaluate(readFollowButtonInPage, FOLLOW_BUTTON)
      .catch(() => null)
    if (!raw) return { ok: false, reason: 'follow-button-unreadable', hits: 0 }
    if (raw.count === 0) return { ok: false, reason: 'follow-button-not-found', hits: 0 }
    if (raw.count !== 1) return { ok: false, reason: 'follow-button-not-unique', hits: raw.count }
    return {
      ok: true,
      state: classifyFollowButton(raw.text),
      text: raw.text,
      cls: raw.cls,
      ariaDisabled: raw.ariaDisabled,
      html: raw.html,
      hits: 1,
    }
  }

  /**
   * 关注 / 取关。`options` 用 author.profile 那一套入口：
   * `user`（主页链接或裸 sec_uid）/ `secUid` / `userUrl` / `url` / `awemeId`；`undo:true` = 取关。
   */
  async function follow(options = {}) {
    const undo = options.undo === true
    const entry = resolveAuthorEntry(options)
    if (!entry.ok) return entry
    const target = () => ({ secUid: entry.secUid || '', profileUrl: entry.profileUrl || '', via: entry.via || '' })

    // 写闸的 KILL 预检必须早于**任何**浏览器启动/导航：awemeId/url 入口要先开视频页
    // 才能解析 sec_uid（此时还没有幂等键）。额度/间隔/锁/收据仍由拿到 secUid 之后的
    // duplicate + begin 在真正执行写操作（打开目标主页、点按钮）之前检查。
    if (typeof gate.preflight === 'function') {
      const pre = gate.preflight()
      if (pre) return { ...pre, target: target() }
    } else if (gate.killState?.()?.killed) {
      const kill = gate.killState()
      return {
        ok: false,
        reason: 'killed',
        kill,
        说: `抖音写动作已被 KILL 文件停用（原因：${kill.reason || '文件里没写原因'}）。删掉它才会恢复。`,
        target: target(),
      }
    }
    let page = null
    let begin = null
    let key = ''

    const finish = (status, note, result) => {
      try {
        gate.receipt({ key, kind: 'follow', text: `${undo ? 'undo' : 'do'} ${entry.secUid || ''}`, status, note: String(note ?? '').slice(0, 300) })
      } catch (error) {
        logger?.warn?.(`抖音关注收据写不进去：${error?.message ?? error}`)
      }
      if (status === 'ok') {
        try {
          begin?.commit?.(1)
        } catch {
          /* 额度记账失败不影响结论 */
        }
      }
      return {
        ...result,
        target: { secUid: entry.secUid || '', profileUrl: entry.profileUrl || '', via: entry.via || '' },
        ...(status ? { receipt: { key, kind: 'follow', status } } : {}),
      }
    }

    try {
      // 入口 2：从视频页反推作者。KILL 预检已通过，这里才允许开浏览器解析；
      // 拿到 sec_uid 后照常 duplicate + begin，再打开目标主页/点按钮。
      if (entry.via === 'video') {
        page = await browser.page()
        await page.goto(entry.videoUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
        await page.waitForTimeout(4000)
        const blocked = await guard(page, { kind: 'video' })
        if (blocked) return { ...blocked, via: 'video', videoUrl: entry.videoUrl }
        const landed = String(page.url() ?? '')
        if (videoIdFromUrl(landed) !== videoIdFromUrl(entry.videoUrl)) {
          return {
            ok: false,
            reason: 'wrong-page',
            via: 'video',
            videoUrl: entry.videoUrl,
            landedUrl: landed,
            说: '页面没有打开到目标视频，已停止，不会在那个页面上点任何东西。',
          }
        }
        const href = await page
          .evaluate(readFollowAuthorHrefInPage, PROFILE.authorLink)
          .catch(() => '')
        const secUid = parseSecUid(href)
        if (!secUid) {
          return {
            ok: false,
            reason: 'author-not-found',
            via: 'video',
            videoUrl: entry.videoUrl,
            说: '视频页里没取到作者的主页链接（作者卡可能改版，或被登录墙/验证码挡住）。没有关注任何人。',
          }
        }
        entry.secUid = secUid
        entry.profileUrl = `https://www.douyin.com/user/${secUid}`
      }

      // 关注 / 取关分开幂等键：do 的 unknown 不能把当天纠正用的 undo 也挡死。
      key = `follow:${entry.secUid}:${undo ? 'off' : 'on'}`
      const dup = gate.duplicate(key, { unique: false })
      if (dup) return { ...dup, target: { secUid: entry.secUid, profileUrl: entry.profileUrl, via: entry.via } }
      const started = gate.begin({ kind: 'follow', key, count: 1 })
      if (!started || started.ok !== true) {
        return { ...started, target: { secUid: entry.secUid, profileUrl: entry.profileUrl, via: entry.via } }
      }
      begin = started

      if (!page) page = await browser.page()
      await page.goto(entry.profileUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
      await page.waitForTimeout(4000)
      const blocked = await guard(page, { kind: 'page' })
      if (blocked) return finish('failed', `入口被守卫拦下：${blocked.reason ?? 'guard'}`, blocked)

      const landed = String(page.url() ?? '')
      if (!entry.secUid || !landed.includes(entry.secUid)) {
        return finish('failed', `主页没打开到目标：${landed}`, {
          ok: false,
          reason: 'user-not-found',
          landedUrl: landed,
          说: '页面没有停在目标用户主页上，没点任何按钮。',
        })
      }

      // 等按钮出现（最多 5 秒，只读）。
      let before = await readFollowButton(page)
      for (let i = 0; i < 8 && (!before.ok || before.state === 'unknown'); i++) {
        await page.waitForTimeout(600)
        before = await readFollowButton(page)
      }
      if (!before.ok) {
        const shot = await dumpShot(page, 'follow-button')
        return finish('failed', `关注按钮读不到（${before.reason}，hits=${before.hits}）`, {
          ok: false,
          reason: before.reason,
          hits: before.hits,
          ...(shot ? { failShot: shot } : {}),
          说:
            before.reason === 'follow-button-not-found'
              ? '主页上没找到关注按钮（可能是自己的主页，或页面/入口改版）。没点任何东西。'
              : `关注按钮可见候选有 ${before.hits} 个（必须恰好 1 个），没点。`,
        })
      }
      if (before.state === 'unknown' || before.ariaDisabled === 'true') {
        const shot = await dumpShot(page, 'follow-state')
        return finish('failed', `关注按钮状态读不出：text=${before.text}`, {
          ok: false,
          reason: 'state-unknown',
          buttonText: before.text,
          buttonClass: before.cls,
          ...(shot ? { failShot: shot } : {}),
          说: `找到了关注按钮，但读不出它现在是「关注」还是「已关注/相互关注」（文案：${before.text || '(空)'}）；没点。`,
        })
      }

      const want = undo ? 'not-following' : 'following'
      // 已经是目标状态：不点、不扣额度、不落收据（重复点会把它切回去）。
      if (before.state === want) {
        return {
          ok: true,
          already: true,
          verified: true,
          undo,
          stateBefore: before.state,
          stateAfter: before.state,
          buttonText: before.text,
          target: { secUid: entry.secUid || '', profileUrl: entry.profileUrl || '', via: entry.via || '' },
          note: undo
            ? '本来就是未关注状态，没有再点一下。'
            : '本来就是已关注/相互关注，没有再点一下（重复点会取关）。',
        }
      }

      const loc = page.locator(FOLLOW_BUTTON).first()
      let clickError = ''
      try {
        // **只点一次**；点了以后无论结果如何都不再点。
        await loc.click({ timeout: 5000 })
      } catch (error) {
        clickError = String(error?.message ?? error)
      }
      if (clickError) {
        const shot = await dumpShot(page, 'follow-click')
        return finish('unknown', `点关注按钮抛异常（可能已生效）：${clickError}`, {
          ok: false,
          reason: 'unknown',
          undo,
          stateBefore: before.state,
          stateAfter: null,
          buttonText: before.text,
          ...(shot ? { failShot: shot } : {}),
          说: `点${undo ? '「取关」' : '「关注」'}按钮时抛了异常（${clickError.split('\n')[0].slice(0, 160)}）。这次点击可能已经生效，不会重试；先去主页看一眼。`,
        })
      }

      await page.waitForTimeout(1200)
      let after = await readFollowButton(page)
      for (let i = 0; i < 4 && (!after.ok || after.state !== want); i++) {
        await page.waitForTimeout(800)
        after = await readFollowButton(page)
      }
      const flipped = after.ok && after.state === want
      if (flipped) {
        return finish('ok', `关注状态翻转：${before.state} → ${after.state}（${before.text} → ${after.text}）`, {
          ok: true,
          verified: true,
          undo,
          stateBefore: before.state,
          stateAfter: after.state,
          buttonTextBefore: before.text,
          buttonTextAfter: after.text,
          classBefore: before.cls,
          classAfter: after.cls,
          note: `按钮状态从「${before.text}」变成了「${after.text}」，确认翻转。`,
        })
      }
      const shot = await dumpShot(page, 'follow-readback')
      return finish(
        'unknown',
        `点过关注按钮，但状态没翻转：${before.state} → ${after.ok ? after.state : `unreadable(${after.reason})`}（${before.text} → ${after.ok ? after.text : '?'}）`,
        {
          ok: false,
          reason: 'unknown',
          undo,
          stateBefore: before.state,
          stateAfter: after.ok ? after.state : null,
          buttonTextBefore: before.text,
          buttonTextAfter: after.ok ? after.text : '',
          ...(shot ? { failShot: shot } : {}),
          说: `点过${undo ? '「取关」' : '「关注」'}，但按钮状态没有真的翻转（${before.text} → ${after.ok ? after.text : '读不出'}），不会重试；先去主页看一眼。`,
        },
      )
    } catch (error) {
      const message = String(error?.message ?? error)
      if (begin) {
        try {
          gate.receipt({ key, kind: 'follow', text: `${undo ? 'undo' : 'do'} ${entry.secUid || ''}`, status: 'unknown', note: `执行里抛异常：${message}`.slice(0, 300) })
        } catch {
          /* 收据写不进去不影响结论 */
        }
      }
      return {
        ok: false,
        reason: 'unknown',
        undo,
        说: `关注动作执行到一半出了异常（${message.split('\n')[0].slice(0, 160)}），不确定有没有生效；不会重试。`,
        ...(begin ? { receipt: { key, kind: 'follow', status: 'unknown' } } : {}),
      }
    } finally {
      try {
        begin?.release?.()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
      try {
        await browser.close()
      } catch {
        /* 关不掉交给空闲回收 */
      }
    }
  }

  return { follow }
}
