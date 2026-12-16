// 抖音：登录态 / 单条观看 / 单条详情 / 评论按需翻页 / 站内搜索 / 互动消息。
//
// 能力清单（每个 action 的真实限制都写在这里，工具描述同步）：
//   · status    查登录态（cookie + DOM 双证据），不读视频、不改任何东西，也不抢页面；
//   · login     出登录二维码并存成本机 png，然后守着这一页等扫（最长 110 秒，只读）；
//   · watch     打开一条视频 → 标题/作者/时间/≤12 条评论文字/1 张画面/可选音轨（默认 600 秒）；
//               frames:true 时再抽 3 帧，并给出 covered/partial/evidence（帧号=文件名）；
//   · detail    单条作品的结构化详情：拦 /aweme/detail/ 响应（接口优先，DOM 兜底）；
//   · comments  评论区：默认只读首屏，mode=all 滚动加载，可展开楼中楼（按需，有预算）；
//   · search    站内关键词搜索（读页面自己的响应，不拼签名）；
//   · notices   收到的互动消息（谁评论我 / @我 / 回复我），只读、不标已读。
//
// 三条硬口径：
//   ① **登录墙/验证码不冒充成功**：命中就返回 reason:'need-login'|'need-verify' + 人话，
//      **不重试、不刷新、不换 profile、不动那个故意藏在屏幕外的窗口**（S-02 / Q7）；
//   ② **不完整观看**：任何返回体都要写清「看了多少、没看到什么」，不许让模型以为看完了；
//   ③ 写动作（点赞/评论/收藏/发布）不在这里 —— 它们走 lib/douyin/gate.js 的写闸，
//      由 lib/douyin/actions.js 实现（下一批），这里只保留读。
//
// 多帧抽帧（frames/frame）走通用 lib/media/frames.js，在工具层接（与 B 站同一套参数）。
import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readDm } from './im.js'
import { readNotices } from './notices.js'
import { COMMENTS, DETAIL, GATE, LOGIN, NOTE } from './selectors.js'
import {
  BROWSER_UA,
  canonicalVideoUrl,
  classifyDouyinContent,
  filterNoteImages,
  noteIdFromUrl,
  parseDouyinTarget,
  resolveDouyinTarget,
  timeoutSignal,
  videoIdFromUrl,
} from './target.js'

import {
  douyinSearchExtractInPage,
  mergeCommentRows,
  numberOrNull,
  probeCommentEmptyInPage,
  probeGateInPage,
  probeWatchContentInPage,
  projectAwemeDetail,
  readCommentsInPage,
  readDetailDomInPage,
  searchCardsInPage,
  searchInPage,
  scrollCommentsInPage,
} from './page-reads.js'

import { USER_CHIP_MAX_Y } from './login-support.js'
import { createLoginActions } from './login.js'

// 目标解析 / 图文图片筛选 / 内容类型判定整块搬去 ./target.js；公开名照旧从本模块导出。
export {
  canonicalVideoUrl,
  classifyDouyinContent,
  extractDouyinUrl,
  filterNoteImages,
  noteIdFromUrl,
  parseDouyinTarget,
  resolveDouyinTarget,
  videoIdFromUrl,
} from './target.js'

// 页内 page.evaluate helper / 评论纯函数 / 详情投影搬去 ./page-reads.js；公开名照旧从本模块导出。
export {
  douyinSearchExtractInPage,
  mergeCommentRows,
  normalizeCommentText,
  probeCommentEmptyInPage,
  projectAwemeDetail,
  readCommentsInPage,
  scrollCommentsInPage,
} from './page-reads.js'

// 登录 cookie / 二维码相关常量与 helper 搬去 ./login-support.js；公开名（resolveQrDir）照旧从本模块导出。
export { resolveQrDir } from './login-support.js'

/** 页内 fetch 的固定参数（照参考实现实测能过风控的一套；搜索接口另用 190600）。 */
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

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

/**
 * 创建抖音运行时。浏览器是共享的那一个（lib/browser/index.js 的单例）。
 * 写动作不在这里：它们从 apply() 拿 gate，再调 lib/douyin/actions.js。
 */
export function createDouyinRuntime({ browser, shotsDir, logger } = {}) {
  if (!browser) throw Error('抖音运行时缺少浏览器控制')
  if (!shotsDir) throw Error('抖音运行时缺少截图目录')

  /** 搜索 DOM 兜底连续失败次数：连续 2 次就不再试 DOM（避免刷验证码）。 */
  let searchDomFailStreak = 0

  async function goto(page, url, timeout = 30000) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout })
  }

  async function firstVisible(page, selectors) {
    for (const selector of selectors) {
      const loc = page.locator(selector).first()
      try {
        if ((await loc.count()) > 0 && (await loc.isVisible())) return loc
      } catch {
        /* 选择器不合法或页面在跳，试下一个 */
      }
    }
    return null
  }

  /**
   * 找「右上角自己的头像」：可见 + 宽高 > 0 + boundingBox().y < 90，取第一个合格的。
   *
   * 真机上 `[data-e2e="live-avatar"]` 有 2 个（y=11 / y=61），裸 querySelector 可能
   * 取到下面的那个；这里逐个候选按判据筛，命中不了就返回 null（不猜）。
   */
  async function findUserChip(page) {
    for (const selector of LOGIN.userChip) {
      try {
        const locator = page.locator(selector)
        const count = await locator.count()
        for (let index = 0; index < count; index++) {
          const item = locator.nth(index)
          if (!(await item.isVisible().catch(() => false))) continue
          const box = await item.boundingBox().catch(() => null)
          if (!box) continue
          if (!(Number(box.width) > 0 && Number(box.height) > 0)) continue
          if (!(Number(box.y) < USER_CHIP_MAX_Y)) continue
          return {
            selector,
            index,
            y: Number(box.y),
            width: Number(box.width),
            height: Number(box.height),
          }
        }
      } catch (error) {
        logger?.warn?.(`找登录头像失败（${selector}）：${error?.message ?? error}`)
      }
    }
    return null
  }

  /**
   * S-02 守卫：判「登录墙 / 验证码」。
   *
   * 降误报的双条件（规格书 S-02 第 2 条）：只有「命中登录/验证信号」**且**
   * 「视频不能播（没有 video 或 duration 不是有限正数）」才算被拦 —— 视频能播
   * 就说明没被墙，页面上的「登录后即可…」只是运营文案。
   * 视频页会多等最多 6 秒让播放器把 duration 读出来，避免「还没加载完」被误判。
   */
  async function detectGate(page, { kind = 'video', waitPlayableMs = kind === 'video' ? 6000 : 0 } = {}) {
    const probe = () =>
      page
        .evaluate(probeGateInPage, {
          loginSource: GATE.loginText.source,
          verifySource: GATE.verifyText.source,
          captchaContainers: GATE.captchaContainers,
          userChip: LOGIN.userChip,
          userChipMaxY: USER_CHIP_MAX_Y,
        })
        .catch((error) => ({
          probeError: String(error?.message ?? error).slice(0, 200),
          loginText: false,
          verifyText: false,
          captcha: false,
          playable: false,
          userChip: false,
          duration: 0,
        }))
    let info = await probe()
    const deadline = Date.now() + Math.max(0, waitPlayableMs)
    while (!info.playable && (info.loginText || info.captcha || info.verifyText) && Date.now() < deadline) {
      await page.waitForTimeout(500)
      info = await probe()
    }
    const verificationRequired = Boolean(info.captcha || info.verifyText) && !info.playable
    // 登录只认「有登录文案 + 没有自己的头像/昵称」：搜索页也可能出现登录入口，
    // 已登录时右上角有 user-info，不该被当成登录墙。
    const loginRequired = Boolean(info.loginText) && !info.playable && !info.userChip
    return {
      loginRequired: loginRequired && !verificationRequired,
      verificationRequired,
      playable: info.playable,
      duration: Number(info.duration) || 0,
      userChip: Boolean(info.userChip),
      title: String(info.title || ''),
      evidence: {
        loginText: Boolean(info.loginText),
        verifyText: Boolean(info.verifyText),
        captcha: Boolean(info.captcha),
        playable: Boolean(info.playable),
        userChip: Boolean(info.userChip),
        ...(info.probeError ? { probeError: info.probeError } : {}),
      },
    }
  }

  /**
   * 命中登录墙/验证码时的统一拒绝形状。
   * **不改窗口、不重试、不刷新、不换 profile** —— 只把状态说清楚，等人处理。
   */
  function gateRefusal(gate, extra = {}) {
    if (gate.verificationRequired) {
      return {
        ok: false,
        reason: 'need-verify',
        说:
          '抖音要求人工验证（滑块/验证码）。这个浏览器窗口是故意藏在屏幕外的，我没有去点它、也不会重试或刷新，' +
          '先停在这里等您处理（验证没法自动化，重试只会越撞越糟）。',
        evidence: gate.evidence,
        ...extra,
      }
    }
    if (gate.loginRequired) {
      return {
        ok: false,
        reason: 'need-login',
        说:
          '抖音要求先登录，而这个浏览器里还没有登录态：搜索、评论区、互动消息都读不到。' +
          '请让我用 action=login 出一张二维码发到 QQ，您用手机扫一下（2–3 分钟内有效），扫完再调 action=status 确认。',
        evidence: gate.evidence,
        ...extra,
      }
    }
    return null
  }

  /** 对外的守卫：返回拒绝对象或 null（给 notices 之类的子模块复用）。 */
  async function guard(page, options) {
    const gate = await detectGate(page, options)
    return gateRefusal(gate)
  }

  // 登录态 / 二维码 / 退出登录搬去 ./login.js（工厂注入闭包依赖）；status/login/logout 照旧从这里返回。
  const { loginState, loginQr, logout, currentPageUrl } = createLoginActions({
    logger,
    shotsDir,
    goto,
    firstVisible,
    findUserChip,
    detectGate,
  })

  /**
   * 图片扩展名：优先看 URL 路径后缀，认不出就 `.jpg`（抖音作品图基本是 jpeg/webp）。
   * 不靠 Content-Type —— 防盗链/CDN 回的就一个 `image/jpeg`，跟真实格式未必一致。
   */
  function noteImageExt(url) {
    try {
      const path = new URL(url).pathname.toLowerCase()
      const match = path.match(/\.(jpe?g|png|webp|gif|avif)$/)
      if (match) return `.${match[1] === 'jpeg' ? 'jpg' : match[1]}`
    } catch {
      /* 不是合法 URL，走默认扩展名 */
    }
    return '.jpg'
  }

  /**
   * 把图文作品图片下载到 shotsDir（`saveImages:true` 才走这里）。
   *
   * 单张失败**只记 imageErrors**，不影响整体：一张 403 不该让整条图文都读不成。
   * 带 `referer: https://www.douyin.com/` —— 抖音图床有防盗链，不带会被 403。
   */
  async function downloadNoteImages(images, { fetchImpl, dir, id } = {}) {
    const fetchFn = fetchImpl ?? globalThis.fetch
    if (typeof fetchFn !== 'function') {
      return { images, errors: [], unavailable: true }
    }
    mkdirSync(dir, { recursive: true })
    const out = []
    const errors = []
    for (const image of images) {
      try {
        const res = await fetchFn(image.url, {
          method: 'GET',
          headers: {
            referer: 'https://www.douyin.com/',
            'user-agent': BROWSER_UA,
            accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
          },
          signal: timeoutSignal(15000),
        })
        if (res && res.ok === false) throw Error(`HTTP ${Number(res.status) || '?'}`)
        const buffer = Buffer.from(await res.arrayBuffer())
        if (!buffer.length) throw Error('下载到 0 字节')
        const file = join(dir, `douyin-note-${id}-${image.index}${noteImageExt(image.url)}`)
        writeFileSync(file, buffer)
        out.push({ ...image, file })
      } catch (error) {
        errors.push({ index: image.index, url: image.url, error: String(error?.message ?? error) })
        out.push(image)
      }
    }
    return { images: out, errors }
  }

  // ── 单条观看（watch）：视频 / 图文 / 纯文字 ────────────────────────────────
  /**
   * 打开一条抖音作品，按**页面真实类型**返回对应内容：
   *   · 视频：保持原有行为（标题/作者/时间/≤12 条评论文字/一张画面/可选音轨）；
   *   · 图文：正文 + 作者/时间 + `images`（最多 20 张，`saveImages:true` 才下载）+ 评论 + 一张画面；
   *   · 纯文字：正文 + `images: []` + 一张画面；
   *   · 认不出：`type:'unknown'`，只给页面文字兜底。
   * 判据写进 `typeEvidence`；图文/纯文字**不抓音轨**，传了 audio 就回 `audioSkipped`。
   */
  async function watch(input, options = {}) {
    const raw = String(input ?? '').trim()
    // 短链要先跟一次 HTTP 重定向才知道是视频还是图文；其余输入纯本地解析。
    const target = await resolveDouyinTarget(raw, { fetchImpl: options.fetch })
    if (!target.ok) {
      return {
        ok: false,
        reason: target.reason,
        说: target.说,
        ...(target.shortUrl ? { shortUrl: target.shortUrl } : {}),
        ...(target.landed ? { landedUrl: target.landed } : {}),
        ...(target.hops ? { hops: target.hops } : {}),
      }
    }
    const canonical = target.url

    const page = await browser.page()
    await goto(page, canonical)
    await page.waitForTimeout(8000)

    // 打开后确认「停在目标作品上」：作品 id 对不上就不是「没找到 /video/」，
    // 而是页面跳走了（作品被删/私密/链接失效）—— 不继续读，也不点任何按钮。
    let landed = currentPageUrl(page)
    const onTarget = () => {
      const parsed = parseDouyinTarget(landed)
      return Boolean(parsed.ok && parsed.id && parsed.id === target.id)
    }
    if (!onTarget()) {
      // 与改造前一致：短链/平台跳转有时会先落到别处（分享页、推荐流），按规范地址再打开一次；
      // 仍然不在目标作品上才拒绝 —— 绝不在别的作品页上读内容。
      await goto(page, canonical)
      await page.waitForTimeout(8000)
      landed = currentPageUrl(page)
    }
    if (!onTarget()) {
      return {
        ok: false,
        reason: 'wrong-page',
        说:
          `打开以后页面没有停在目标作品上（落在 ${landed || '空白页'}）：可能作品已删/私密/链接失效，或者页面还在跳。` +
          '没有继续读，也没有点任何按钮。',
        wantUrl: canonical,
        wantId: target.id,
        landedUrl: landed,
      }
    }

    // 类型**不看 URL**：note-detail → 图文/纯文字；能播的 <video> → 视频。
    const probeArgs = {
      noteDetail: NOTE.detail,
      player: NOTE.player,
      video: NOTE.video,
      userInfo: NOTE.userInfo,
      publishTime: NOTE.publishTime,
      userChip: LOGIN.userChip[0],
      commentItem: COMMENTS.item[0],
      maxImageCandidates: NOTE.maxImageCandidates,
    }
    let probe = await page.evaluate(probeWatchContentInPage, probeArgs).catch(() => null)
    if (!probe) {
      // 可能是页面还在挂内容：等一拍重试**一次**（不循环，不做无限等待）。
      await page.waitForTimeout(1200)
      probe = await page.evaluate(probeWatchContentInPage, probeArgs).catch(() => null)
    }
    const filtered = filterNoteImages(probe?.imageCandidates, {
      hosts: NOTE.imageHosts,
      minSide: NOTE.minImageSide,
      max: NOTE.maxImages,
    })
    const classified = classifyDouyinContent(probe, {
      fallbackKind: target.kind,
      imageCount: filtered.imageCount,
      imageScanned: filtered.imageScanned,
    })
    if (!probe && target.kind === 'note') {
      return {
        ok: false,
        reason: 'page-unreadable',
        说: `页面打开了（${landed}），但读不出内容（可能还在加载 / 被弹层挡住）。看不出这是图文还是纯文字，所以没有猜，也没有点任何按钮。`,
        url: canonical,
        noteId: target.id,
        landedUrl: landed,
      }
    }

    // S-02：先判墙。命中就返回原因，**不带 comments 字段** —— 空数组会让模型
    // 误以为「这条作品没人评论」（这就是改造前的 bug）。
    const gate = await detectGate(page, { kind: classified.type === 'video' ? 'video' : 'page' })
    const refusal = gateRefusal(gate, {
      url: canonical,
      type: classified.type,
      ...(target.kind === 'video' ? { videoId: target.id } : { noteId: target.id }),
    })
    if (refusal) {
      if (options.frames === true) {
        // S-08：被登录/验证拦住时**不能**返回任何画面 —— 给空 frames 与一句说明。
        return {
          ...refusal,
          frames: [],
          frameIds: [],
          note:
            '命中登录/验证拦截：没有抽帧（frames: []），也没有返回任何画面。' +
            (refusal.note ? ` ${refusal.note}` : ''),
        }
      }
      return refusal
    }

    // 视频页的数据提取（**保持原样**：这条路径的行为一个字段都没动）。
    const videoId = classified.type === 'video' ? target.id : ''
    const data = await page.evaluate(() => {
      const lines = (selector) =>
        (document.querySelector(selector)?.innerText || '')
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean)
      // 作者：user-info 整段是「名字粉丝数获赞已关注」挤在一起，切掉后面的统计。
      const authorNode = document.querySelector('[data-e2e="user-info"]')
      const authorRaw = (authorNode?.innerText || '').replace(/\s+/g, '')
      const author =
        (authorRaw.match(/^(.*?)(?:粉丝|获赞|已关注|关注)/) || [null, ''])[1] || authorRaw.slice(0, 24)
      const publish = lines('[data-e2e="detail-video-publish-time"]').find((line) => line.includes('发布时间')) || ''
      // 评论节点第一行是头像占位/用户名，后面夹时间地点和点赞数；挑正文行并去掉「2月前·广东」。
      const comments = [...document.querySelectorAll('[data-e2e="comment-item"]')]
        .slice(0, 12)
        .map((el) => {
          const rows = el.innerText
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean)
            .filter((row) => row.length >= 2 && !/^\d+(\.\d+)?万?$/.test(row) && !/^(分享|回复|展开|举报)/.test(row))
          const body = (rows.slice(1).join(' ') || rows.join(' '))
            .replace(/^\.{2,}\s*/, '')
            .replace(/\d+[月天年]前·\S+/g, '')
            .trim()
          return body
        })
        .filter(Boolean)
      // 正文优先取视频详情区：整页 innerText 开头是抖音的页脚导航（ICP 备案那一串），
      // 1200 字里能有一半是它。没有详情区才退回 body，并滤掉这几类明显无关的行。
      const detailNode = document.querySelector('[data-e2e="video-detail"], main')
      const rawText = (detailNode?.innerText || document.body.innerText || '')
        .split('\n')
        .filter(
          (line) =>
            !/京ICP|京公网安备|许可证|备案|网络文化经营|电子营业执照|违法和不良|算法推荐|信息网络传播/.test(line),
        )
        .join('\n')
        // 「推荐视频」之后是别的视频的简介，跟这一条没关系，直接截掉。
        .split(/推荐视频|下载客户端，桌面快捷访问/)[0]
      return {
        title: document.title.replace(/\s*-\s*抖音\s*$/, ''),
        author,
        publish,
        comments,
        pageText: rawText.slice(0, 1200),
        fullText: rawText.slice(0, 12000),
      }
    })

    // ── 图文 / 纯文字 / 认不出：不抓音轨，返回正文 + 图片 + 一张画面 ──────────
    if (classified.type !== 'video') {
      const noteText = String(probe?.noteText || probe?.bodyText || '')
      // pageText 沿用原来的 1200 字截断；text 给更长的一份（最多 12000，与视频的 fullText 同口径）。
      const pageText = noteText.slice(0, 1200)
      const text = noteText.slice(0, 12000)
      let images = filtered.images
      let imageErrors = []
      let imageDownloadUnavailable = false
      if (options.saveImages === true && images.length) {
        const downloaded = await downloadNoteImages(images, { fetchImpl: options.fetch, dir: shotsDir, id: target.id })
        images = downloaded.images
        imageErrors = downloaded.errors
        imageDownloadUnavailable = downloaded.unavailable === true
      }
      const saved = images.filter((row) => row.file).length

      // 截图：先截内容容器（note-detail），拿不到再截整页；字段仍叫 shot。
      mkdirSync(shotsDir, { recursive: true })
      const shotFile = join(shotsDir, `douyin-note-${target.id}-${Date.now()}.png`)
      let captured = false
      try {
        const detail = page.locator(NOTE.detail).first()
        if (await detail.count()) {
          await detail.screenshot({ path: shotFile })
          captured = true
        }
      } catch (error) {
        logger?.warn?.(`抖音图文截图失败：${error?.message ?? error}`)
      }
      if (!captured) {
        try {
          await page.screenshot({ path: shotFile })
          captured = true
        } catch {
          /* 没有截图也不影响文字部分 */
        }
      }

      const audioSkipped =
        options.audio === true
          ? classified.type === 'text'
            ? '纯文字作品没有音轨'
            : classified.type === 'image'
              ? '图文作品没有音轨'
              : '这个页面上没有音轨可抓'
          : ''
      const imageLine =
        classified.type === 'image'
          ? `读到了正文、${filtered.imageCount} 张作品图片（返回 ${images.length} 张${saved ? `，已下载 ${saved} 张到本机` : '，没下载（saveImages 默认 false）'}）`
          : `读到了正文（${noteText.length} 字）`
      const noteComments = Array.isArray(probe?.comments) ? probe.comments : []
      const framesWanted = options.frames === true
      const noteEvidence = [
        { kind: 'text', chars: noteText.length },
        { kind: 'comments', count: noteComments.length },
        { kind: 'images', count: images.length, saved },
      ]
      return {
        ok: true,
        type: classified.type,
        typeLabel: classified.typeLabel,
        typeEvidence: classified.typeEvidence,
        url: canonical,
        ...(target.kind === 'video' ? { videoId: target.id } : { noteId: target.id }),
        ...(target.shortUrl ? { shortUrl: target.shortUrl } : {}),
        ...(target.resolvedUrl && target.resolvedUrl !== canonical ? { resolvedUrl: target.resolvedUrl } : {}),
        title: String(probe?.title || ''),
        author: probe?.author ? String(probe.author) : null,
        publish: probe?.publish ? String(probe.publish) : null,
        text,
        pageText,
        textChars: noteText.length,
        ...(noteText.length > text.length ? { textTruncated: true } : {}),
        images,
        imageCount: filtered.imageCount,
        imagesTruncated: filtered.imagesTruncated,
        imageScanned: filtered.imageScanned,
        imageDropped: filtered.dropped,
        ...(imageErrors.length ? { imageErrors } : {}),
        ...(saved ? { imagesSaved: saved } : {}),
        ...(imageDownloadUnavailable ? { imageDownloadUnavailable: true } : {}),
        comments: noteComments,
        shot: captured ? shotFile : '',
        audioFile: '',
        audioSeconds: 0,
        ...(audioSkipped ? { audioSkipped } : {}),
        coverage:
          `这是${classified.typeLabel}作品：${imageLine}、最多 12 条评论文字和一张画面；` +
          `图文/纯文字没有音轨${audioSkipped ? `（${audioSkipped}）` : ''}。` +
          '这不是完整观看：没有逐张看清每张图，评论只读了首屏文字。' +
          (framesWanted ? ' 图文/纯文字没有视频帧可抽（frames: []），也没抽到任何帧。' : ''),
        frames: [],
        frameIds: [],
        evidence: noteEvidence,
        covered: {
          frames: 0,
          frameTimes: [],
          audioSeconds: 0,
          comments: noteComments.length,
          textChars: noteText.length,
          images: images.length,
          imagesSaved: saved,
        },
        partial: true,
        complete: false,
      }
    }

    mkdirSync(shotsDir, { recursive: true })
    const shot = join(shotsDir, `douyin-${videoId}-${Date.now()}.png`)
    let captured = false
    try {
      const player = page.locator('[data-e2e="player-container"]').first()
      if (await player.count()) {
        await player.screenshot({ path: shot })
        captured = true
      }
    } catch (error) {
      logger?.warn?.(`抖音截图失败：${error?.message ?? error}`)
    }
    if (!captured) {
      try {
        await page.screenshot({ path: shot })
        captured = true
      } catch {
        /* 没有截图也不影响文字部分 */
      }
    }

    // 可选：从正在播放的 <video> 抓一段音频（抖音没有公开音频接口）。
    // S-04：默认 600 秒；**提前结束**有两个条件（视频 ended / 体积超 32MB），
    // 并把**实际录到的秒数**回传（以前回报的是请求值）。
    let audioFile = ''
    let audioSeconds = 0
    let audioStopReason = ''
    let audioTruncated = false
    if (options.audio === true) {
      const seconds = Math.max(5, Math.min(600, Number(options.seconds) || 600))
      try {
        const recorded = await page.evaluate(async (duration) => {
          const video = document.querySelector('video')
          if (!video || typeof video.captureStream !== 'function') return { data: '', recorded: 0, stopReason: 'no-video' }
          try {
            video.muted = false
            await video.play()
          } catch {
            /* 自动播放被拦时，仍尝试用已加载的流 */
          }
          const stream = video.captureStream()
          const tracks = stream.getAudioTracks()
          if (!tracks.length) return { data: '', recorded: 0, stopReason: 'no-audio-track' }
          const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType: 'audio/webm' })
          const chunks = []
          recorder.ondataavailable = (event) => {
            if (event.data && event.data.size) chunks.push(event.data)
          }
          const stopped = new Promise((resolve) => {
            recorder.onstop = resolve
          })
          const startAt = Number(video.currentTime) || 0
          let stopReason = 'duration'
          recorder.start()
          await new Promise((resolve) => {
            let done = false
            const finish = (reason) => {
              if (done) return
              done = true
              stopReason = reason
              cleanup()
              resolve()
            }
            const timer = setTimeout(() => finish('duration'), duration * 1000)
            const sizeTimer = setInterval(() => {
              const size = chunks.reduce((sum, chunk) => sum + chunk.size, 0)
              // 600 秒 webm 约 19MB；base64 后还要膨胀，所以 32MB 就停。
              if (size > 32 * 1024 * 1024) finish('size')
            }, 1000)
            const onEnded = () => finish('ended')
            const cleanup = () => {
              clearTimeout(timer)
              clearInterval(sizeTimer)
              video.removeEventListener('ended', onEnded)
            }
            video.addEventListener('ended', onEnded, { once: true })
          })
          recorder.stop()
          await stopped
          const played = Math.max(0, (Number(video.currentTime) || 0) - startAt)
          const blob = new Blob(chunks, { type: 'audio/webm' })
          if (!blob.size) return { data: '', recorded: Math.round(played), stopReason: 'empty' }
          const bytes = new Uint8Array(await blob.arrayBuffer())
          let binary = ''
          for (let i = 0; i < bytes.length; i += 0x8000) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
          }
          return { data: btoa(binary), recorded: Math.round(played), stopReason }
        }, seconds)
        audioStopReason = String(recorded?.stopReason || '')
        if (recorded?.data) {
          mkdirSync(shotsDir, { recursive: true })
          audioFile = join(shotsDir, `douyin-${videoId}-${Date.now()}.webm`)
          writeFileSync(audioFile, Buffer.from(recorded.data, 'base64'))
          // F6：**实际**录到多少秒就报多少（0 就是 0），绝不回落到请求值。
          audioSeconds = Math.max(0, Math.round(Number(recorded.recorded) || 0))
          // 被时长/体积截断 = 后面还有内容没录到（录到 0 秒不算「截断」）。
          audioTruncated = audioSeconds > 0 && (audioStopReason === 'duration' || audioStopReason === 'size')
        }
      } catch (error) {
        logger?.warn?.(`抖音音频抓取失败：${error?.message ?? error}`)
        audioStopReason = 'error'
      }
    }

    // 平台自己给部分视频生成的「章节要点」：文字比 whisper 听写稳，但它是
    // 抖音的 AI 摘要（不是作者原话、也不是字幕），用的时候要当成二手转述。
    const chapterMatch = String(data.fullText || '').match(/章节要点\s*([\s\S]*?)\s*内容由AI生成/)
    const chapters = chapterMatch ? chapterMatch[1].trim().slice(0, 3000) : ''

    const audioLine = audioFile
      ? audioSeconds > 0
        ? `抓了一段音轨，实际录到 ${audioSeconds} 秒${audioTruncated ? '（到上限就停了，后面没录）' : ''}`
        : `抓了一段音轨，但实际只录到 0 秒（停止原因：${audioStopReason || '未知'}），等于没录到声音`
      : options.audio === true
        ? `这次没抓到音轨（${audioStopReason || '未知原因'}）`
        : '没有抓音轨'

    // S-08：可选抽 3 帧（同一个 page，open 之后已经看过这一页）。失败只降级说明，
    // 不影响文案/评论/旧 shot；帧号直接用文件名（`<prefix>-<stamp>-<at>s.png`）。
    const framesWanted = options.frames === true
    let frames = []
    let frameIds = []
    let frameNote = ''
    if (framesWanted) {
      const capture = options.frameCapture
      if (!capture || typeof capture.capture !== 'function') {
        frameNote = '抽帧运行时不可用（frameCapture 没注入）'
      } else {
        try {
          const shotFrames = await capture.capture(canonical, {
            times: [0.15, 0.5, 0.85],
            prefix: `douyin-${videoId}`,
            verifySeek: true,
          })
          const list = Array.isArray(shotFrames?.frames) ? shotFrames.frames : []
          frames = list
            .filter((frame) => frame && frame.file)
            .map((frame) => ({ at: Number(frame.at), file: String(frame.file), id: basename(String(frame.file)) }))
          frameIds = frames.map((frame) => frame.id)
          if (!frames.length) frameNote = '抽帧没有拿到任何帧'
        } catch (error) {
          frameNote = `抽帧失败：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`
          logger?.warn?.(`抖音 watch 抽帧失败：${error?.message ?? error}`)
        }
      }
    }
    const videoComments = Array.isArray(data.comments) ? data.comments : []
    const evidence = [
      { kind: 'text', chars: String(data.pageText || '').length },
      { kind: 'comments', count: videoComments.length, via: 'dom' },
    ]
    if (audioFile) evidence.push({ kind: 'audio', id: basename(audioFile), file: audioFile, seconds: audioSeconds })
    if (captured) evidence.push({ kind: 'shot', file: shot })
    for (const frame of frames) evidence.push({ kind: 'frame', id: frame.id, at: frame.at, file: frame.file })
    let coverage = `读取了当前视频页的文案、评论（最多 12 条文字）和一张画面；${audioLine}。这不是完整观看，没截到的画面和没听的段落看不见。`
    if (framesWanted) {
      if (frames.length) {
        coverage += ` 抽到 ${frames.length} 帧（第 ${frames.map((frame) => frame.at).join('、')} 秒），帧号 ${frameIds.join('、')}；没抽到的秒数看不见，结论请引用帧号。`
      } else {
        coverage += ` 这次没抽到帧（frames=[]；${frameNote || '原因未知'}）：只有旧的 shot 画面，没抽到的秒数看不见。`
      }
    }

    return {
      ok: true,
      type: classified.type,
      typeLabel: classified.typeLabel,
      typeEvidence: classified.typeEvidence,
      url: canonical,
      videoId,
      title: data.title,
      author: data.author,
      publish: data.publish,
      comments: data.comments,
      shot: captured ? shot : '',
      audioFile,
      audioSeconds,
      ...(audioStopReason ? { audioStopReason } : {}),
      ...(audioTruncated ? { audioTruncated: true } : {}),
      ...(chapters ? { chapters, chaptersFrom: '抖音页面的「章节要点」，平台 AI 生成，不是原话' } : {}),
      pageText: String(data.pageText || '').replace(/章节要点[\s\S]*?内容由AI生成/, '［章节要点已单独放 chapters］'),
      coverage,
      frames,
      frameIds,
      evidence,
      covered: {
        frames: frames.length,
        frameTimes: frames.map((frame) => frame.at),
        audioSeconds,
        comments: videoComments.length,
        textChars: String(data.pageText || '').length,
      },
      partial: true,
      complete: false,
    }
  }

  // ── S-06 单条作品的结构化详情（接口优先、DOM 兜底）─────────────────────────
  /**
   * 拦 `/aweme/detail/` 的 JSON 响应（监听必须在 goto **之前**挂上），
   * 投影互动数 / 时长 / 播放直链 / authorSecUid。8 秒没等到就退 DOM；再读不到
   * 返回 `{ok:false, reason:'no-aweme-json'}`。监听在 finally 里**一定** off。
   */
  async function detail(input, options = {}) {
    const target = await resolveDouyinTarget(String(input ?? '').trim(), { fetchImpl: options.fetch })
    if (!target.ok) return target
    const canonical = target.url
    const videoId = target.id || videoIdFromUrl(canonical) || noteIdFromUrl(canonical)
    const rawTimeout = numberOrNull(options.responseTimeoutMs)
    const timeoutMs = rawTimeout === null ? 8000 : Math.max(0, Math.min(60000, rawTimeout))
    const page = await browser.page()
    let apiDetail = null
    let resolveHit = null
    let timeoutTimer = null
    const hit = new Promise((resolve) => {
      resolveHit = resolve
    })
    const onResponse = (response) => {
      let rawUrl = ''
      try {
        rawUrl = String(response?.url?.() ?? response?.url ?? '')
      } catch {
        return
      }
      if (!/\/aweme\/detail\/|\/aweme\/v1\/web\/aweme\/detail\//.test(rawUrl)) return
      Promise.resolve()
        .then(() => response.json())
        .then((json) => {
          if (!json || apiDetail) return
          const aweme = json.aweme_detail || (Array.isArray(json.aweme_details) ? json.aweme_details[0] : null)
          if (!aweme) return
          apiDetail = aweme
          resolveHit?.(aweme)
        })
        .catch(() => {})
    }
    page.on('response', onResponse)
    try {
      await goto(page, canonical)
      if (!apiDetail) {
        await Promise.race([
          hit,
          new Promise((resolve) => {
            timeoutTimer = setTimeout(resolve, timeoutMs)
          }),
        ])
      }
      const gate = await detectGate(page, { kind: 'video', waitPlayableMs: 0 })
      const refusal = gateRefusal(gate, { videoId })
      if (refusal) return { ...refusal, videoId }
      if (apiDetail) {
        const projected = projectAwemeDetail(apiDetail)
        return {
          ok: true,
          via: 'api',
          videoId,
          url: canonical,
          ...projected,
          awemeId: projected.awemeId || videoId,
          coverage:
            '来自详情接口 aweme_detail 的结构化字段：统计数 / 时长 / 直链是接口原值；' +
            '接口没给的字段是 null（不编 0）。',
        }
      }
      const dom = await page
        .evaluate(readDetailDomInPage, {
          digg: DETAIL.digg,
          comment: DETAIL.comment,
          share: DETAIL.share,
          collect: DETAIL.collect,
          statsRoot: DETAIL.statsRoot,
          desc: DETAIL.desc,
          author: DETAIL.author,
        })
        .catch(() => null)
      if (dom && typeof dom === 'object') {
        const hasAny = ['diggCount', 'commentCount', 'shareCount', 'collectCount', 'duration', 'playUrl', 'desc', 'author'].some(
          (key) => dom[key] !== null && dom[key] !== undefined && dom[key] !== '',
        )
        if (hasAny) {
          return {
            ok: true,
            via: 'dom',
            videoId,
            url: canonical,
            awemeId: videoId,
            desc: dom.desc || null,
            author: dom.author || null,
            authorSecUid: null,
            diggCount: dom.diggCount ?? null,
            commentCount: dom.commentCount ?? null,
            shareCount: dom.shareCount ?? null,
            collectCount: dom.collectCount ?? null,
            duration: dom.duration ?? null,
            durationMs: dom.durationMs ?? null,
            playUrl: dom.playUrl ?? null,
            note:
              `详情接口 ${timeoutMs} 毫秒内没响应；这些字段来自页面 DOM（via:dom），` +
              '取不到的是 null，可能不全。',
          }
        }
      }
      return {
        ok: false,
        reason: 'no-aweme-json',
        videoId,
        url: canonical,
        说:
          `等了 ${timeoutMs} 毫秒没拦到 /aweme/detail/ 的 JSON，页面上也没读到可确认的互动数/时长；` +
          '没有数据就不编。',
      }
    } finally {
      // 同一个 page 是长期复用的：监听器必须摘掉，否则每次 detail 都会多一个（S-06 验收）。
      if (timeoutTimer) clearTimeout(timeoutTimer)
      page.off('response', onResponse)
    }
  }

  // ── S-03 站内搜索 ─────────────────────────────────────────────────────────
  /** 把 S-11 的 browser.read 观察结果投影成与搜索接口/DOM 兜底相同的 item 形状。 */
  function searchItemsFromRead(observation, count) {
    const links = Array.isArray(observation?.links) ? observation.links : []
    const items = []
    const seen = new Set()
    for (const link of links) {
      const href = String(link?.url ?? link?.href ?? '')
      const match = href.match(/\/video\/(\d{6,})/)
      if (!match || seen.has(match[1])) continue
      seen.add(match[1])
      items.push({
        awemeId: match[1],
        desc: String(link?.title ?? '').slice(0, 160),
        author: '',
        diggCount: null,
        commentCount: null,
        durationSec: null,
        shareUrl: `https://www.douyin.com/video/${match[1]}`,
        cidConfidence: 'none',
      })
      if (items.length >= count) break
    }
    return items
  }

  async function search(keyword, options = {}) {
    const kw = String(keyword ?? '').trim()
    if (!kw) throw Error('搜索需要关键词')
    const count = clamp(options.count ?? 10, 1, 30)
    // TODO(S-03)：`order` 的 type / sort_type 参数名还没在真机上核实（规格书标 [待验证]），
    // 所以先只实现「综合」；传别的值不报错，但会如实说明按综合返回。
    const order = ['综合', '最多点赞', '最新'].includes(String(options.order ?? '综合'))
      ? String(options.order ?? '综合')
      : '综合'
    const page = await browser.page()
    await goto(page, `https://www.douyin.com/search/${encodeURIComponent(kw)}`)
    await page.waitForTimeout(2500)

    const gate = await detectGate(page, { kind: 'page' })
    const refusal = gateRefusal(gate, { keyword: kw })
    if (refusal) return refusal

    await page
      .waitForSelector('[data-e2e="search-result-card"], [id^="waterfall_item_"]', { timeout: 8000 })
      .catch(() => {})

    let items = []
    let via = ''
    let head = ''
    let spaRead = false
    let finalUrl = ''
    const api = await page
      .evaluate(searchInPage, { common: API_COMMON, keyword: kw, count })
      .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
    if (api?.ok && Array.isArray(api.items) && api.items.length) {
      items = api.items
      via = 'api'
      searchDomFailStreak = 0
    } else {
      head = String(api?.error ?? '接口没返回结果')
      if (api?.status_msg) head = `${head}：${api.status_msg}`
      // 连续 2 次 DOM 也没结果就不再试 DOM，避免一刷再刷撞验证码。
      if (searchDomFailStreak < 2) {
        // S-11：抖音搜索是 SPA —— 先用 browser.read 的 waitFor + 专用 extractor，
        // 只在 lib/douyin 内部换读法，**不改**通用 bridge-web-read。
        if (typeof browser.read === 'function') {
          try {
            const observed = await browser.read(`https://www.douyin.com/search/${encodeURIComponent(kw)}`, {
              waitFor: '[data-e2e="search-result-card"]',
              extract: douyinSearchExtractInPage,
              minText: 100,
              includeLinks: true,
            })
            const fromRead = searchItemsFromRead(observed, count)
            if (fromRead.length) {
              items = fromRead
              via = 'dom'
              spaRead = true
              finalUrl = String(observed?.finalUrl ?? '')
              searchDomFailStreak = 0
            }
          } catch (error) {
            logger?.warn?.(`抖音搜索 SPA 读取没走通：${error?.message ?? error}`)
          }
        }
        if (!items.length) {
          const dom = await page.evaluate(searchCardsInPage, { count }).catch(() => [])
          if (Array.isArray(dom) && dom.length) {
            items = dom
            via = 'dom'
            spaRead = false
            searchDomFailStreak = 0
          } else {
            searchDomFailStreak += 1
          }
        }
      }
    }

    if (!items.length) {
      return {
        ok: false,
        reason: 'no-result',
        keyword: kw,
        via: via || 'none',
        note: '没搜到结果：可能被验证码拦住，也可能这个关键词确实搜不到；连续失败两次后我会暂时不再试页面兜底。',
        ...(head ? { head } : {}),
      }
    }
    return {
      ok: true,
      keyword: kw,
      via,
      order,
      count: items.length,
      items,
      ...(order !== '综合'
        ? { orderNote: '排序参数（type / sort_type）还没在真机上核实，这次按「综合」返回。' }
        : {}),
      ...(Number.isFinite(api?.hasMore) || api?.hasMore ? { hasMore: Boolean(api.hasMore) } : {}),
      ...(via === 'dom' ? { note: '这些是页面卡片上读到的（接口没走通），可能不全，diggCount 可能为空。' } : {}),
      ...(spaRead ? { spaRead: true } : {}),
      ...(finalUrl ? { finalUrl } : {}),
    }
  }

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

  // ── S-18 互动消息 ─────────────────────────────────────────────────────────
  async function notices(page, options = {}) {
    return readNotices(page, options, {
      logger,
      guard: () => guard(page, { kind: 'page' }),
    })
  }

  // ── S-13 私信（只读）──────────────────────────────────────────────────────
  /**
   * 读抖音私信：`mode:'list' | 'read' | 'all'`。
   * 只读 —— 不发消息、不标已读、不落盘、不转发；打开会话会由平台清掉未读，
   * 这一点在返回体的 note 里如实写着（见 lib/douyin/im.js 的文件头）。
   */
  async function dm(page, options = {}) {
    return readDm(page, options, {
      logger,
      guard: () => guard(page, { kind: 'page' }),
    })
  }

  return { watch, detail, status: loginState, login: loginQr, logout, search, comments, notices, dm, detectGate, guard, gateRefusal }
}
