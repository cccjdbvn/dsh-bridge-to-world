// 抖音发布作品（S-20）：本机视频 → 创作者中心 → 填表 → 点一次发布 → 回读判定。
//
// 这是整条改造里**唯一不可撤销**的动作（点下「发布」就收不回来，也不设人工确认），
// 所以安全不靠弹窗，靠下面五件事：
//   ① **本地预检不过就不开浏览器**（路径/后缀/大小/时长/标题字数）；
//   ② S-09 写闸：KILL → 发布日额度（默认 3）→ 动作锁 → 幂等键 `publish:<path>:<sha12>:<日期>`；
//   ③ **失败/不明都不重试**：点过发布按钮就再也不点第二下，收据记 unknown 让人去作品管理页看；
//   ④ **合规兜底**：「作品声明 → 内容由AI生成」找不到就**不发**（照参考实现 publish.py:122-123）；
//   ⑤ 封面失败**不中止发布**：退回平台默认封面并如实标 `cover:'platform-default'`（v3 定稿）。
//
// 素材来源：`videoPath` 必填（本机绝对路径，用户当场给）。插件不自己找素材、不设固定目录。
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { publishKey } from './gate.js'
import { CREATOR } from './selectors.js'
import { isBrowserClosedError } from '../browser/index.js'

/** 允许的视频后缀（照参考实现 publish-rules.mjs:22-23）。 */
export const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi']

/** 视频标题上限（平台：视频 30 字 / 图文 20 字，publish-rules.mjs:16）。本期只做视频。 */
export const TITLE_MAX = 30

/** 默认上限：单文件 4 GiB、时长 900 秒、上传等待 900 秒（都可在设置里改）。 */
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024
const DEFAULT_MAX_SEC = 900
const DEFAULT_UPLOAD_TIMEOUT_SEC = 900

/** 可见性取值 → 选择器候选（文案 [待验证]，照 studio stepWho / publish-steps.mjs:440）。 */
const WHO_OPTIONS = {
  public: CREATOR.whoPublic,
  friends: CREATOR.whoFriends,
  private: CREATOR.whoPrivate,
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function extOf(file) {
  const match = String(file).match(/(\.[^./\\]+)$/)
  return match ? match[1].toLowerCase() : ''
}

/** 流式计算 sha256（4 GiB 的一次性 readFileSync 会直接把内存打满）。 */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * 本地预检：**不开浏览器**。返回 `{ok:true, ...}` 或统一的失败形状。
 * 单独导出是为了离线自测能直接验这三个原因码。
 */
export function preflightPublish(options = {}, settings = {}) {
  const maxBytes = Number(settings.douyinPublishMaxBytes) > 0 ? Number(settings.douyinPublishMaxBytes) : DEFAULT_MAX_BYTES
  const maxSec = Number(settings.douyinPublishMaxSec) >= 0 ? Number(settings.douyinPublishMaxSec) : DEFAULT_MAX_SEC
  const raw = String(options.videoPath ?? '').trim()
  if (!raw) {
    return {
      ok: false,
      reason: 'video-missing',
      说: '发布必须给 videoPath（本机视频文件的绝对路径）。插件不自己找素材，也不设固定素材目录。',
    }
  }
  if (!isAbsolute(raw)) {
    return { ok: false, reason: 'video-missing', videoPath: raw, 说: `videoPath 必须是本机绝对路径，收到的是相对路径：${raw}` }
  }
  if (!existsSync(raw)) {
    return { ok: false, reason: 'video-missing', videoPath: raw, 说: `文件不存在：${raw}` }
  }
  let stat = null
  try {
    stat = statSync(raw)
  } catch (error) {
    return { ok: false, reason: 'video-missing', videoPath: raw, 说: `读不到这个文件（${error?.message ?? error}）：${raw}` }
  }
  if (!stat.isFile()) {
    return { ok: false, reason: 'video-missing', videoPath: raw, 说: `这不是一个文件：${raw}` }
  }
  const ext = extOf(raw)
  if (!VIDEO_EXTENSIONS.includes(ext)) {
    return {
      ok: false,
      reason: 'video-unsupported',
      videoPath: raw,
      ext,
      allowed: VIDEO_EXTENSIONS,
      说: `不认识这个后缀（${ext || '没有后缀'}）。允许：${VIDEO_EXTENSIONS.join(' / ')}`,
    }
  }
  if (stat.size > maxBytes) {
    return { ok: false, reason: 'video-too-large', bytes: stat.size, cap: maxBytes, 说: `文件 ${stat.size} 字节，超过上限 ${maxBytes}（douyinPublishMaxBytes，可改配置）。` }
  }
  if (stat.size < 1024) {
    // 不是平台限制，是「明显不是一个视频」：宁可现在拒，也别上传完才发现。
    return { ok: false, reason: 'video-missing', bytes: stat.size, 说: `文件只有 ${stat.size} 字节，不像一个视频；没上传。` }
  }
  const title = String(options.title ?? '').trim()
  if (!title) return { ok: false, reason: 'need-title', 说: '发布必须给 title。' }
  if (title.length > TITLE_MAX) {
    return { ok: false, reason: 'title-too-long', length: title.length, cap: TITLE_MAX, 说: `标题 ${title.length} 字，超过 ${TITLE_MAX} 字上限（抖音视频标题上限）。` }
  }
  const topics = Array.isArray(options.topics)
    ? options.topics.map((t) => String(t ?? '').trim().replace(/^#+/, '')).filter(Boolean)
    : String(options.topics ?? '')
        .split(/[,，\s]+/)
        .map((t) => t.trim().replace(/^#+/, ''))
        .filter(Boolean)
  const who = ['public', 'friends', 'private'].includes(String(options.who ?? '')) ? String(options.who) : 'public'
  const declare = ['ai', 'none'].includes(String(options.declare ?? '')) ? String(options.declare) : 'ai'
  const coverPath = String(options.coverPath ?? '').trim()
  if (coverPath && !existsSync(coverPath)) {
    return { ok: false, reason: 'cover-missing', coverPath, 说: `给了 coverPath 但文件不存在：${coverPath}（不想用抽帧就直接不传这个参数）。` }
  }
  return {
    ok: true,
    path: raw,
    bytes: stat.size,
    ext,
    title,
    desc: String(options.desc ?? ''),
    topics,
    who,
    declare,
    coverPath,
    coverFromFrame: options.coverFromFrame !== false,
    coverAt: clamp(options.coverAt ?? 0.5, 0, 0.95),
    maxBytes,
    maxSec,
    uploadTimeoutSec: clamp(settings.douyinUploadTimeoutSec ?? DEFAULT_UPLOAD_TIMEOUT_SEC, 60, 3600),
  }
}

// ── 页内函数（不能引用模块里的任何变量）────────────────────────────────────

/**
 * 上传进度探针。
 *
 * 真机实测（2026-12-14，final_voice.mp4 上传约 5 秒就完成）：发布按钮旁那个
 * semi-popover 一直挂在 DOM 里（div.semi-popover-content，rect y≈1250–1334，视口 1280×900
 * 之外），文字是「点击发布后，如作品还在上传中，请勿关闭页面，等待上传发布完成。」。
 * 它 computed 可见，所以 body.innerText 一直含「上传中 / 请勿关闭页面」——老的通篇子串匹配
 * 让 uploading 恒为 true，完成信号「重新上传」出现也放行不了，死等 900 秒。
 *
 * 现在的判据：
 *   ① 完成词（重新上传/更换视频/替换视频）出现 = 明确完成，uploading 直接置 false；
 *   ② uploading 只认「真的在屏」的证据：先看可见的上传进度容器（upload-progress /
 *      uploading-container），再看在屏文案（取消上传 等）——逐 text node 用宿主元素的 rect
 *      与视口相交判断（TreeWalker）；屏外 popover 不算；
 *   ③ 失败文案照旧从全文找（没改这条）。
 */
export async function probeUploadInPage(args) {
  const text = String(document.body?.innerText || '')
  const hit = (words) => words.find((word) => text.includes(word)) || ''

  // 元素是否真的显示在屏幕上：computed 可见 + 有尺寸 + 与视口相交（屏外的 popover 不算）。
  const onScreen = (el) => {
    if (!el) return false
    try {
      if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    } catch {
      /* 没有 checkVisibility 就靠下面的计算样式 */
    }
    let style = null
    try {
      style = getComputedStyle(el)
    } catch {
      style = null
    }
    if (
      style &&
      (style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        Number(style.opacity) === 0)
    ) {
      return false
    }
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null
    if (!rect || !(rect.width > 0 && rect.height > 0)) return false
    const vw = Number(window.innerWidth || 0)
    const vh = Number(window.innerHeight || 0)
    if (!(vw > 0 && vh > 0)) return false
    return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw
  }

  // 在屏文字：逐 text node 判断宿主元素在不在屏里（body.innerText 会把屏外 popover 也算进去）。
  const onScreenWord = (words) => {
    try {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node = null
      while ((node = walker.nextNode())) {
        const value = String(node.nodeValue || '')
        if (!value) continue
        const word = words.find((one) => value.includes(one))
        if (word && onScreen(node.parentElement)) return word
      }
    } catch {
      /* DOM 走不了就不认（宁可多等完成词，也别把屏外文字当上传中） */
    }
    return ''
  }

  const doneWord = hit(args.done)
  const failedWord = hit(args.failed)
  let progressSelector = ''
  let uploadingWord = ''
  if (!doneWord) {
    for (const selector of args.progressSelectors || []) {
      let nodes = []
      try {
        nodes = [...document.querySelectorAll(selector)]
      } catch {
        nodes = []
      }
      if (nodes.some(onScreen)) {
        progressSelector = selector
        break
      }
    }
    if (!progressSelector) uploadingWord = onScreenWord(args.uploading)
  }
  const uploading = Boolean(!doneWord && (progressSelector || uploadingWord))
  let publishEnabled = false
  for (const selector of args.publishSelectors) {
    let el = null
    try {
      el = document.querySelector(selector)
    } catch {
      el = null
    }
    if (!el) continue
    const aria = el.getAttribute('aria-disabled')
    const disabled = el.disabled === true || aria === 'true' || /\bdisabled\b/i.test(String(el.className || ''))
    if (!disabled) {
      publishEnabled = true
      break
    }
  }
  return {
    uploading,
    doneWord,
    uploadDone: Boolean(doneWord),
    failedWord,
    publishEnabled,
    title: document.title,
    uploadingWord,
    progressSelector,
  }
}

/** 发布后的结果探针：短信/滑块验证 > 发布成功 > 失败文案。 */
async function probeOutcomeInPage(args) {
  const text = String(document.body?.innerText || '')
  const visible = (selector) => {
    let el = null
    try {
      el = document.querySelector(selector)
    } catch {
      el = null
    }
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  return {
    verify: args.secondVerify.some(visible) || args.smsWords.some((word) => text.includes(word)),
    done: args.doneWords.some((word) => text.includes(word)),
    failedWord: args.failedWords.find((word) => text.includes(word)) || '',
    onManage: String(location.href).includes(args.manageUrlPart),
    url: String(location.href),
  }
}

/** 读输入框的值（标题用 input，正文用 contenteditable）。 */
async function readFieldInPage(args) {
  const nodes = [...document.querySelectorAll(args.selector)]
  const el = nodes[0] || null
  if (!el) return { found: false }
  const value = 'value' in el ? String(el.value ?? '') : String(el.innerText ?? el.textContent ?? '')
  return { found: true, value }
}

/**
 * 读「内容由AI生成」这一项到底选没选中（F13：点完必须回读，读不出按未确认处理）。
 * 真机（2026-12-14）的 Semi UI radio：`<label class="semi-radio semi-radio-checked">
 * <input type="radio" name="default">` —— 选中后 **原生 `input.checked` 还是 false**，
 * 真正的选中信号是 label 上的 `semi-radio-checked` class。所以先看 `aria-checked` /
 * `aria-selected` 与选中 class，再看原生 `checked`；都读不出时 `selected:null`，**不假设已选中**。
 */
export async function readDeclareInPage(args = {}) {
  const aiWord = String(args.aiWord ?? '内容由AI生成')
  const nodes = []
  for (const selector of args.aiSelectors ?? []) {
    let found = []
    try {
      found = [...document.querySelectorAll(selector)]
    } catch {
      found = []
    }
    for (const node of found) nodes.push(node)
  }
  // 注意：CREATOR.declareAi 里的是 Playwright 选择器（`label.semi-radio:has-text(...)` /
  // `text=...`），在 page.evaluate 里的 document.querySelectorAll 会抛 SyntaxError ——
  // 旧循环把异常吞掉后 nodes 恒为空 → **真机永远 found:false**（2026-12-14 实测）。
  // 兜底用合法 CSS `label.semi-radio` 扫，按文案筛出目标项。
  if (nodes.length === 0) {
    try {
      for (const node of document.querySelectorAll('label.semi-radio')) {
        const text = String(node.innerText || node.textContent || '')
        if (text.includes(aiWord)) nodes.push(node)
      }
    } catch {
      /* 查询不了就当没找到 */
    }
  }
  const el =
    nodes.find((node) => String(node.innerText || node.textContent || '').includes(aiWord)) || nodes[0] || null
  if (!el) return { found: false, selected: null }
  const host = (typeof el.closest === 'function' && el.closest('label')) || el
  const input = host.matches && host.matches('input') ? host : host.querySelector && host.querySelector('input[type="radio"], input[type="checkbox"]')
  const aria = host.getAttribute && (host.getAttribute('aria-checked') ?? host.getAttribute('aria-selected'))
  if (aria === 'true') return { found: true, selected: true, basis: 'aria' }
  if (aria === 'false') return { found: true, selected: false, basis: 'aria' }
  const classOf = (node) =>
    String(node && node.className && node.className.baseVal !== undefined ? node.className.baseVal : (node && node.className) || '')
  const cls = `${classOf(host)} ${classOf(el)}`
  if (/(^|[\s_-])(checked|selected|active)([\s_-]|$)/i.test(cls)) return { found: true, selected: true, basis: 'class' }
  if (input) return { found: true, selected: input.checked === true, basis: 'checked' }
  return { found: true, selected: null, basis: 'none' }
}

/**
 * 点完声明弹层的「确定」后，回读发布页那一行是不是已经从「请选择自主声明」变成
 * 「内容由AI生成」。真机实测（2026-12-14）：确定后原 section 的 innerText 是
 * 「自主声明 内容由AI生成」。
 */
export async function readDeclareTriggerInPage(args = {}) {
  const label = String(args.label ?? '自主声明')
  const aiWord = String(args.aiWord ?? '内容由AI生成')
  const visible = (el) => {
    try {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    } catch {
      return false
    }
  }
  let best = ''
  for (const el of document.querySelectorAll('section, div')) {
    if (!visible(el)) continue
    const text = String(el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 240) continue
    if (!text.includes(label) || !text.includes(aiWord)) continue
    if (!best || text.length < best.length) best = text
  }
  if (!best) return { found: false, applied: false, text: '' }
  return { found: true, applied: true, text: best }
}

/** 创作者中心的登录墙 / 验证码探针（比视频页那套简单：这里没有 video 可播）。 */
async function probeCreatorGateInPage(args) {
  const text = String(document.body?.innerText || '').slice(0, 4000)
  const loginRe = new RegExp(args.loginSource)
  const verifyRe = new RegExp(args.verifySource)
  const visible = (selector) => {
    let el = null
    try {
      el = document.querySelector(selector)
    } catch {
      el = null
    }
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  return {
    url: String(location.href),
    loginText: loginRe.test(text),
    verifyText: verifyRe.test(text),
    captcha: args.captchaContainers.some(visible),
  }
}

/** 上传预览播放器：读时长 + seek 到指定比例（封面抽帧用，与 S-04 同一套 seek 口径）。 */
async function seekPreviewInPage(args) {
  const video = document.querySelector(args.selector)
  if (!video) return { found: false }
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
  try {
    video.muted = true
    const playing = video.play()
    if (playing && typeof playing.catch === 'function') playing.catch(() => {})
  } catch {
    /* 自动播放被拦就照常 seek */
  }
  await new Promise((resolve) => setTimeout(resolve, 150))
  try {
    video.pause()
  } catch {
    /* 忽略 */
  }
  if (duration) {
    await new Promise((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        resolve()
      }
      video.addEventListener('seeked', finish, { once: true })
      setTimeout(finish, 4000)
      try {
        video.currentTime = duration * args.ratio
      } catch {
        finish()
      }
    })
    for (let attempt = 0; attempt < 2 && video.readyState < 2; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
  return { found: true, duration }
}

/**
 * 封面抽帧（2026-12-14 真机）：在发布页的上传预览 `<video>` 上 seek 到 coverAt 比例，
 * 再用 canvas 取一帧干净画面。
 *
 * 为什么不用 `page.locator('video').screenshot()`：真机那个 <video> 的框里叠加了手机壳、
 * 点赞/评论图标、文案等页内 DOM —— 截出来是 244×505 的整张预览（带 UI），不能当封面。
 * video 的 src 是跨域 https 地址，但实测同一页面 `drawImage` 后 `toDataURL` 可读
 * （1080×1920 jpeg，base64 约 78 万字符）。取帧失败只返回 {ok:false}，由 buildCover
 * 退回 platform-default（封面失败绝不中止发布）。
 */
export async function captureCoverFrameInPage(args = {}) {
  const selector = String(args.selector ?? 'video')
  const ratio = Math.max(0, Math.min(1, Number(args.ratio)))
  const video = document.querySelector(selector)
  if (!video) return { ok: false, error: '找不到预览 video' }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // 刚上传完时 duration 可能还是 NaN / readyState=0，等 metadata 到（真机实测最常见 0.4–2s）。
  const metaDeadline = Date.now() + 8000
  while (!(Number.isFinite(video.duration) && video.duration > 0) && Date.now() < metaDeadline) {
    try {
      if (video.readyState === 0 && typeof video.load === 'function') video.load()
    } catch {
      /* 加载失败就靠下面报错 */
    }
    await sleep(200)
  }
  const duration = Number(video.duration)
  if (!Number.isFinite(duration) || duration <= 0) return { ok: false, error: '预览 video 的时长还读不到' }
  try {
    video.muted = true
    const playing = video.play()
    if (playing && typeof playing.catch === 'function') playing.catch(() => {})
  } catch {
    /* 自动播放被拦就照常 seek */
  }
  await sleep(150)
  try {
    video.pause()
  } catch {
    /* 忽略 */
  }
  const target = duration * ratio
  await new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    try {
      video.addEventListener('seeked', finish, { once: true })
    } catch {
      /* 没有 addEventListener 就靠超时 */
    }
    setTimeout(finish, 5000)
    try {
      video.currentTime = target
    } catch {
      finish()
    }
  })
  for (let i = 0; i < 10 && (video.readyState < 2 || !video.videoWidth); i++) await sleep(200)
  const width = Number(video.videoWidth || 0)
  const height = Number(video.videoHeight || 0)
  if (!width || !height) return { ok: false, error: `预览 video 还没画面（readyState=${video.readyState}）` }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  let dataUrl = ''
  try {
    const ctx = canvas.getContext('2d')
    if (!ctx) return { ok: false, error: 'canvas 2d context 不可用' }
    ctx.drawImage(video, 0, 0, width, height)
    dataUrl = canvas.toDataURL('image/jpeg', 0.92)
  } catch (error) {
    return { ok: false, error: `canvas 取帧失败（可能跨域）：${String(error?.message ?? error)}` }
  }
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return { ok: false, error: 'canvas toDataURL 返回空' }
  return { ok: true, dataUrl, width, height, duration, currentTime: Number(video.currentTime), target, ratio }
}

/**
 * 创建发布运行时。
 *
 * @param {object} deps
 * @param {{page:Function, close:Function}} deps.browser
 * @param {object} deps.gate S-09 写闸
 * @param {string} deps.shotsDir
 * @param {(page:object, options?:object) => Promise<object|null>} deps.guard S-02 守卫
 * @param {() => object} [deps.readSettings] 设置读取（额度/上限每次现读）
 * @param {(file:string) => Promise<{duration:number}>} [deps.probeDuration] ffprobe（可选）
 */
export function createDouyinPublish({
  browser,
  gate,
  shotsDir,
  logger,
  guard,
  readSettings,
  probeDuration,
  keepAlive: keepAliveInjected,
} = {}) {
  if (!browser) throw Error('抖音发布缺少浏览器控制')
  if (!gate) throw Error('抖音发布缺少写闸')
  if (typeof guard !== 'function') throw Error('抖音发布缺少登录/验证守卫')

  /**
   * 显式心跳：重置浏览器 controller 的 idle 定时器（只重置，不关掉它）。
   * index.js 会把 browserController.keepAlive 注入进来；没注入就退回 browser 上的同名方法。
   * 心跳失败绝不影响发布本身。
   */
  const keepAlive =
    typeof keepAliveInjected === 'function'
      ? () => {
          try {
            keepAliveInjected()
          } catch {
            /* 心跳失败不影响发布 */
          }
        }
      : () => {
          try {
            if (typeof browser.keepAlive === 'function') browser.keepAlive()
            else if (typeof browser.touch === 'function') browser.touch()
          } catch {
            /* 心跳失败不影响发布 */
          }
        }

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
          /* 跳过不可见项 */
        }
      }
      if (visible.length === 1) return { ok: true, selector, index: visible[0].index, loc: visible[0].loc, count: 1 }
      if (visible.length > 1) return { ok: false, reason: 'not-unique', selector, count: visible.length }
    }
    return { ok: false, reason: 'not-unique', selector: '', count: 0 }
  }

  /**
   * 多个命中时取**第一个可见**。专给封面入口用：真机「设置封面」区有竖封面3:4 / 横封面4:3
   * 两个 tile，文案都是「选择封面」→ findUnique 只会返回 not-unique（旧版因此根本没点开）。
   * 先取第一个（竖封面；视频是 1080×1920 的竖屏）。
   */
  async function findFirstVisible(page, selectors) {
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
      for (let index = 0; index < count; index++) {
        const one = loc.nth(index)
        try {
          if (await one.isVisible()) return { ok: true, selector, index, loc: one, count }
        } catch {
          /* 跳过不可见项 */
        }
      }
    }
    return { ok: false, selector: '', count: 0 }
  }

  async function clickOnce(loc) {
    try {
      await loc.click({ timeout: 5000 })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  /**
   * 找文件输入框：**不看可见性**（创作者中心的上传 input 是隐藏的，
   * `input[type=file]` 与 `.semi-upload-hidden-input` 都拿不到 isVisible）。
   * 只要第一个命中的选择器有元素就返回，`setInputFiles` 对隐藏 input 同样有效。
   */
  async function findFileInput(page, selectors) {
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
      if (count > 0) return { ok: true, selector, loc: loc.first() }
    }
    return { ok: false, count: 0 }
  }

  async function dumpShot(page, label) {
    if (!shotsDir) return ''
    const file = `${shotsDir}/douyin-${label}-fail-${Date.now()}.png`
    try {
      await page.screenshot({ path: file })
      return file
    } catch (error) {
      logger?.warn?.(`发布失败截图没存下来：${error?.message ?? error}`)
      return ''
    }
  }

  /** 等上传完成：完成信号（重新上传等）出现就是完成；否则要「上传中」消失且发布按钮可用。 */
  async function waitUpload(page, timeoutSec) {
    const deadline = Date.now() + timeoutSec * 1000
    let sawUploading = false
    const startedAt = Date.now()
    while (Date.now() < deadline) {
      // 上传可能跑十几分钟且不调用 page()：每轮都重置 idle 定时器，别让浏览器被自己关掉。
      keepAlive()
      const probe = await page
        .evaluate(probeUploadInPage, {
          uploading: CREATOR.uploading,
          done: CREATOR.uploadDone,
          failed: CREATOR.uploadFailed,
          progressSelectors: CREATOR.uploadProgress,
          publishSelectors: CREATOR.publishButton,
        })
        .catch((error) => {
          // 「浏览器被关了」不能被当成「页面还没准备好」吞掉，要往上抛成 browser-closed。
          if (isBrowserClosedError(error)) throw error
          return null
        })
      if (!probe) {
        await page.waitForTimeout(2000)
        continue
      }
      if (probe.failedWord) {
        return { ok: false, reason: 'upload-failed', failedWord: probe.failedWord, waitedSec: Math.round((Date.now() - startedAt) / 1000) }
      }
      if (probe.uploading) sawUploading = true
      // 明确完成信号：出现就完成——uploading 若还在误报也不能挡住。
      if (probe.uploadDone) {
        return { ok: true, sawUploading, waitedSec: Math.round((Date.now() - startedAt) / 1000), signal: 'uploadDone', doneWord: probe.doneWord || '' }
      }
      if (!probe.uploading && probe.publishEnabled) {
        return { ok: true, sawUploading, waitedSec: Math.round((Date.now() - startedAt) / 1000), signal: 'publishEnabled' }
      }
      await page.waitForTimeout(2000)
    }
    return { ok: false, reason: 'upload-timeout', waitedSec: timeoutSec, sawUploading }
  }

  /** 发布成功后 / 不明时：等「上传中」彻底消失再关页（防断传）。 */
  async function settle(page, timeoutSec = 60) {
    const deadline = Date.now() + timeoutSec * 1000
    while (Date.now() < deadline) {
      keepAlive()
      const probe = await page
        .evaluate(probeUploadInPage, {
          uploading: CREATOR.uploading,
          done: CREATOR.uploadDone,
          failed: CREATOR.uploadFailed,
          progressSelectors: CREATOR.uploadProgress,
          publishSelectors: CREATOR.publishButton,
        })
        .catch((error) => {
          if (isBrowserClosedError(error)) throw error
          return null
        })
      if (!probe?.uploading) return true
      await page.waitForTimeout(2000)
    }
    return false
  }

  /**
   * 填完正文（末尾带 #话题）后，编辑器会弹出 mention-suggest 清单，盖住「设置封面」、
   * 「谁可以看」等区域（真机 2026-12-14：elementFromPoint 命中的是 .mention-suggest-mount-dom；
   * Escape 和 document.activeElement.blur() 都关不掉——它是 React state，不是焦点）。
   * 实测点「基础信息」这个**纯文本标题**能关掉，且不会动 preview `<video>`。
   * 早先试过 page.mouse.click 左侧空白（222,300）也能关，但之后 preview video 就不在 DOM
   * 里了（captureCoverFrameInPage 报「找不到预览 video」）→ 所以这里点标题，不用坐标点空白。
   * 必须在 buildCover 之前调用：coverPath 的分支在 buildCover 一进来就 return，不能靠里面关。
   */
  async function dismissMentionSuggest(page) {
    try {
      const neutral = page.locator('text=基础信息')
      if ((await neutral.count()) > 0) {
        await neutral.first().click({ timeout: 3000 })
        await page.waitForTimeout(400)
      }
    } catch {
      /* 关不掉时：后面点不到封面的话平台默认兜底；可见性/声明点不到会按既有纪律返回未确认 */
    }
  }

  /**
   * 封面（2026-12-14 真机改）：有 coverPath 就用它；否则 coverFromFrame 时：
   *   ① 先在发布页的上传预览 `<video>` 上 seek 到 coverAt 比例，用 canvas 取干净帧
   *      （`locator('video').screenshot()` 会带上手机壳/点赞/文案蒙层，不能用）。
   *      **必须在点开封面弹层之前做**：真机点开后预览 `<video>` 会从 DOM 消失，
   *      弹层里只剩 canvas / 时间轴，再 evaluate 就 querySelector('video') 找不到了。
   *   ② 点「选择封面」tile（真机有两个：竖封面3:4 / 横封面4:3 → 取第一个可见，**不能**用
   *      findUnique，两个可见会 not-unique 直接放弃）；
   *   ③ 等封面编辑弹层 `.dy-creator-content-modal` 出现；
   *   ④ 把这帧 `setInputFiles` 进弹层里「上传封面」的 `.semi-upload-hidden-input`
   *      （弹层里有两个同名 input：第一个是「参考图」，**最后一个**才是上传封面——实测过）；
   *   ⑤ 点「完成」；若弹「设置横封面获得更多流量」只点「暂不设置」；等弹层关掉才算成。
   * 任何一步失败都退回平台默认封面，**绝不因为封面失败中止发布**。
   * 这里刻意不用 lib/media/frames.js（它会 browser.page()+goto，把发布页导航走）。
   */
  async function buildCover(page, pre) {
    if (!pre.coverPath && !pre.coverFromFrame) {
      return { cover: 'platform-default', reason: 'coverFromFrame=false 且没给 coverPath' }
    }

    // ① 封面图片来源：
    //    · coverPath：用户给的本地图片。**也要走下面同一个「选择封面 → 上传封面 → 完成」流程**
    //      —— 以前 buildCover 在这里直接 `return {cover:'file', file:coverPath}`，只是把本地路径
    //      写进返回体，**从没上传给平台**（2026-12-14 真发时管理页仍是 0 秒标题帧）。现在改成
    //      把 coverPath 当作要上传的 shot，不抽帧。
    //    · 否则在发布页预览 <video> 上 seek 到 coverAt，canvas 取帧 → 落盘。
    //      （必须在封面弹层打开之前：弹层一开，这个 <video> 真机就不在 DOM 里了。）
    let shot = ''
    const coverKind = pre.coverPath ? 'file' : 'frame'
    if (pre.coverPath) {
      shot = pre.coverPath
    } else {
      try {
        const grabbed = await page
          .evaluate(captureCoverFrameInPage, { selector: 'video', ratio: pre.coverAt })
          .catch((error) => ({ ok: false, error: String(error?.message ?? error) }))
        if (!grabbed?.ok || !grabbed.dataUrl) {
          return { cover: 'platform-default', reason: `预览播放器取帧失败：${grabbed?.error ?? '没有拿到画面'}` }
        }
        const match = /^data:image\/[a-zA-Z0-9+.-]+;base64,(.*)$/.exec(String(grabbed.dataUrl))
        if (!match) return { cover: 'platform-default', reason: '预览取帧返回的不是 base64 图片' }
        mkdirSync(shotsDir, { recursive: true })
        shot = `${shotsDir}/douyin-cover-${Date.now()}.jpg`
        writeFileSync(shot, Buffer.from(match[1], 'base64'))
        let size = 0
        try {
          size = statSync(shot).size
        } catch {
          size = 0
        }
        if (size < 10 * 1024) return { cover: 'platform-default', reason: `截出来的封面只有 ${size} 字节（疑似黑屏），不用它` }
      } catch (error) {
        return { cover: 'platform-default', reason: `抽帧当封面失败：${error?.message ?? error}` }
      }
    }

    // ② 封面入口：真机「设置封面」区有两个文案都是「选择封面」的 tile。
    const entry = await findFirstVisible(page, CREATOR.coverEntry)
    if (!entry.ok) {
      return { cover: 'platform-default', reason: `封面入口没找到（试过：${CREATOR.coverEntry.join(' / ')}）`, frameShot: shot }
    }
    const opened = await clickOnce(entry.loc)
    if (!opened.ok) return { cover: 'platform-default', reason: `封面入口点不动：${opened.error}`, frameShot: shot }

    // ③ 等封面编辑弹层出现（真机：.dy-creator-content-modal，canvas 编辑器 + 时间轴）。
    let modalReady = false
    for (let i = 0; i < 20; i++) {
      let count = 0
      try {
        count = await page.locator(CREATOR.coverEditor).count()
      } catch {
        count = 0
      }
      if (count > 0) {
        modalReady = true
        break
      }
      await page.waitForTimeout(500)
    }
    if (!modalReady) {
      return { cover: 'platform-default', reason: '点了「选择封面」但封面编辑弹层没出现（不中止发布）', frameShot: shot }
    }

    // ④ 弹层里「上传封面」的 hidden input：.semi-upload-hidden-input 有 2 个，
    //    第一个属于左侧「参考图」，最后一个才是封面（真机 2026-12-14 实测）。
    let uploadInput = null
    try {
      const inputs = page.locator(CREATOR.coverUploadInput)
      const count = await inputs.count()
      if (count > 0) uploadInput = count === 1 ? inputs : inputs.nth(count - 1)
    } catch {
      uploadInput = null
    }
    if (!uploadInput) {
      return { cover: 'platform-default', reason: '封面弹层里没找到「上传封面」的文件控件（不中止发布）', frameShot: shot }
    }
    try {
      await uploadInput.setInputFiles(shot, { timeout: 15000 })
      // 上传封面后要等封面预览渲染（真机约 1.5–2.5 秒）再点「完成」。
      await page.waitForTimeout(2000)
    } catch (error) {
      return { cover: 'platform-default', reason: `封面塞不进去：${error?.message ?? error}`, frameShot: shot }
    }

    // ⑤ 点「完成」→ 可能弹「设置横封面获得更多流量」(暂不设置 / 设置横封面) → 弹层关掉才算成。
    const done = await findUnique(page, CREATOR.coverDone)
    if (!done.ok) {
      return { cover: 'platform-default', reason: '封面弹层里没找到唯一的「完成」按钮（不中止发布）', frameShot: shot }
    }
    const doneClicked = await clickOnce(done.loc)
    if (!doneClicked.ok) {
      return { cover: 'platform-default', reason: `封面「完成」点不动：${doneClicked.error}`, frameShot: shot }
    }
    let closed = false
    let skipped = false
    for (let i = 0; i < 30; i++) {
      await page.waitForTimeout(500)
      if (!skipped) {
        try {
          const skip = page.locator(CREATOR.coverSkipSecond)
          if ((await skip.count()) > 0 && (await skip.first().isVisible())) {
            skipped = true
            await skip.first().click({ timeout: 3000 }).catch(() => {})
          }
        } catch {
          /* 没有可选弹层就继续等弹层关 */
        }
      }
      let left = 0
      try {
        left = await page.locator(CREATOR.coverEditor).count()
      } catch {
        left = 0
      }
      if (left === 0) {
        closed = true
        break
      }
    }
    if (!closed) {
      return { cover: 'platform-default', reason: '点了封面「完成」但封面弹层 15 秒内没关（不中止发布）', frameShot: shot }
    }
    return {
      cover: coverKind,
      file: shot,
      ...(coverKind === 'frame' ? { coverAt: pre.coverAt } : {}),
    }
  }

  /** 可见性：默认公开。点不到就如实说明（不中止发布）。 */
  async function applyWho(page, who) {
    const selectors = WHO_OPTIONS[who]
    if (!selectors) return { applied: false, note: `不认识的可见性取值：${who}` }
    const option = await findUnique(page, selectors)
    if (!option.ok) return { applied: false, note: `没找到可见性选项（${who} 的文案可能改了），这次按平台默认。` }
    const clicked = await clickOnce(option.loc)
    if (!clicked.ok) return { applied: false, note: `可见性选项点不动：${clicked.error}` }
    await page.waitForTimeout(600)
    return { applied: true }
  }

  /**
   * 作品声明：找不到入口 / 选不中 / 回读确认不了都**不发**（唯一的硬中止点）。
   *
   * 真机 2026-12-14 的流程：
   *   入口那一行：`自主声明` + `请选择自主声明`（旧代码只认 `text=自主声明` 会被多个命中挡掉）
   *   → 点开 `.semi-modal`「对作品内容添加声明」→ 6 个 label.semi-radio 里点「内容由AI生成」
   *   → 回读 label 的 `semi-radio-checked` class（原生 input.checked 恒 false）
   *   → 点弹层里的「确定」→ 发布页那一行回显成「内容由AI生成」。
   *
   * 原代码顺序是「先点确定再回读」：确定后弹层直接消失，readDeclareInPage 只剩 found:false
   * → 永远 declare-unconfirmed。现在改成**选中后先回读，再点确定**，确定后再回读行上文案。
   */
  async function applyDeclare(page, declare) {
    if (declare === 'none') return { ok: true, applied: false, note: '按 declare=none 跳过了作品声明。' }
    const entryTried = CREATOR.declareEntry.join(' / ')
    const entry = await findUnique(page, CREATOR.declareEntry)
    if (!entry.ok) {
      return {
        ok: false,
        reason: 'declare-not-found',
        说: `找不到可唯一命中的「作品声明 / 自主声明」入口（试过这些文案：${entryTried}），按合规纪律不发（参考实现也是找不到 AI 声明就不发）。`,
        tried: [...CREATOR.declareEntry],
      }
    }
    const opened = await clickOnce(entry.loc)
    if (!opened.ok) {
      return { ok: false, reason: 'declare-not-found', 说: `作品声明入口点不动：${opened.error}（试过：${entryTried}）`, tried: [...CREATOR.declareEntry] }
    }
    // 点开后等声明面板出现（真机马上出；给 5 秒余量）。
    let ai = await findUnique(page, CREATOR.declareAi)
    for (let i = 0; !ai.ok && i < 10; i++) {
      await page.waitForTimeout(500)
      ai = await findUnique(page, CREATOR.declareAi)
    }
    if (!ai.ok) {
      return {
        ok: false,
        reason: 'declare-not-found',
        说: `声明面板打开了，但没找到可唯一点选的「内容由AI生成」这一项（试过这些文案：${CREATOR.declareAi.join(' / ')}）—— 按合规纪律不发。`,
        tried: [...CREATOR.declareAi],
      }
    }
    const picked = await clickOnce(ai.loc)
    if (!picked.ok) return { ok: false, reason: 'declare-not-found', 说: `「内容由AI生成」点不动：${picked.error}` }
    await page.waitForTimeout(600)

    // F13：选中后**先**回读选中态（弹层还开着）。读不出/没选中都按「未确认」处理（不得假设成功）。
    const state = await page
      .evaluate(readDeclareInPage, { aiSelectors: CREATOR.declareAi, aiWord: '内容由AI生成' })
      .catch(() => null)
    if (state?.found === false) {
      return {
        ok: false,
        reason: 'declare-unconfirmed',
        说: '点了「内容由AI生成」，但回读时那一项已经不在页面上了（面板可能关了）；没法确认声明生效，按合规纪律不发。',
        declareState: state ?? null,
      }
    }
    if (state?.selected !== true) {
      return {
        ok: false,
        reason: 'declare-unconfirmed',
        说: `点了「内容由AI生成」，但回读没确认它真被选中（${state?.selected === false ? '显示未选中' : '状态读不出'}）；没法确认声明，按合规纪律不发。`,
        declareState: state ?? null,
      }
    }

    // 选中后「确定」才从 disabled 变可点；它必须是唯一的（找不到或不唯一 = 没法确认）。
    const confirm = await findUnique(page, CREATOR.declareOk)
    if (!confirm.ok) {
      return {
        ok: false,
        reason: 'declare-unconfirmed',
        说: `回读到「内容由AI生成」已选中，但找不到可唯一命中的「确定」按钮（试过这些文案：${CREATOR.declareOk.join(' / ')}）—— 没法确认声明生效，按合规纪律不发。`,
        declareState: state,
      }
    }
    const confirmed = await clickOnce(confirm.loc)
    if (!confirmed.ok) {
      return { ok: false, reason: 'declare-unconfirmed', 说: `「确定」点不动：${confirmed.error}`, declareState: state }
    }
    await page.waitForTimeout(800)

    // 弹层关掉后，发布页那一行应该已经从「请选择自主声明」回显成「内容由AI生成」。
    // 弹层关闭有动画，给它最多 6 秒轮询；**不再点任何按钮**。
    let shown = await page
      .evaluate(readDeclareTriggerInPage, { label: '自主声明', aiWord: '内容由AI生成' })
      .catch(() => null)
    for (let i = 0; shown?.applied !== true && i < 12; i++) {
      await page.waitForTimeout(500)
      shown = await page
        .evaluate(readDeclareTriggerInPage, { label: '自主声明', aiWord: '内容由AI生成' })
        .catch(() => null)
    }
    if (shown?.applied !== true) {
      return {
        ok: false,
        reason: 'declare-unconfirmed',
        说: '点了「内容由AI生成」→「确定」，但回到发布页没回读到「自主声明：内容由AI生成」这一行；按合规纪律不发。',
        declareState: state,
        declareShown: shown ?? null,
      }
    }
    return { ok: true, applied: true, ...(shown.text ? { shown: shown.text } : {}) }
  }

  /** 发布后判定：短信/滑块验证 → need-verify；成功文案或跳到作品管理页 → ok；失败文案 → failed；其余 unknown。 */
  async function waitOutcome(page, timeoutMs = 90000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      // 等结果也靠心跳续命（发布结果窗口 90 秒，但上传/等待可能早已超过 idleMs）。
      keepAlive()
      const probe = await page
        .evaluate(probeOutcomeInPage, {
          secondVerify: CREATOR.secondVerify,
          smsWords: CREATOR.smsVerifyWords,
          doneWords: CREATOR.doneWords,
          failedWords: CREATOR.failedWords,
          manageUrlPart: CREATOR.manageUrlPart,
        })
        .catch((error) => {
          if (isBrowserClosedError(error)) throw error
          return null
        })
      if (probe) {
        if (probe.verify) return { status: 'need-verify', url: probe.url }
        if (probe.done || probe.onManage) return { status: 'ok', url: probe.url }
        if (probe.failedWord) return { status: 'failed', failedWord: probe.failedWord, url: probe.url }
      } else if (String(page.url?.() ?? '').includes(CREATOR.manageUrlPart)) {
        return { status: 'ok', url: page.url() }
      }
      await page.waitForTimeout(3000)
    }
    return { status: 'unknown', url: String(page.url?.() ?? '') }
  }

  /**
   * 发布一条作品。参数见规格书 S-20 的参数表。
   * @param {{videoPath:string, title:string, desc?:string, topics?:string[]|string, coverPath?:string,
   *          coverFromFrame?:boolean, coverAt?:number, who?:string, declare?:string}} options
   */
  async function publish(options = {}) {
    const settings = typeof readSettings === 'function' ? readSettings() ?? {} : {}
    // 1. 本地预检（**不开浏览器**）：三种素材原因都在这里拒。
    const pre = preflightPublish(options, settings)
    if (!pre.ok) return pre

    // 时长（ffprobe 可选）：没有就跳过并注明，不猜。
    let durationSec = 0
    let durationNote = ''
    if (typeof probeDuration === 'function') {
      try {
        const info = await probeDuration(pre.path)
        durationSec = Number(info?.duration) || 0
      } catch (error) {
        durationNote = `ffprobe 读时长失败，跳过时长检查：${error?.message ?? error}`
      }
    } else {
      durationNote = '没有 ffprobe，跳过时长检查'
    }
    if (durationSec > 0 && pre.maxSec > 0 && durationSec > pre.maxSec) {
      return {
        ok: false,
        reason: 'video-too-long',
        seconds: Math.round(durationSec),
        cap: pre.maxSec,
        说: `视频 ${Math.round(durationSec)} 秒，超过 douyinPublishMaxSec=${pre.maxSec} 秒（可改配置）。`,
      }
    }

    const sha = await sha256File(pre.path)
    const key = publishKey(pre.path, sha)
    // 2. 先查重（F7）：同一文件今天已经发过 → duplicate，且**不消耗额度**。
    const dup = gate.duplicate(key, { unique: true })
    if (dup) return { ...dup, key, note: '同一份文件今天已经发过一次（幂等键相同），不重复发；这次没有消耗额度。' }
    // 3. 过闸：KILL → 额度 → 锁（begin 内部按这个顺序；额度等成功后 commit 才扣）。
    const begin = gate.begin({ kind: 'publish', key, count: 1 })
    if (!begin || begin.ok !== true) return begin

    let clickedPublish = false
    let page = null
    // F14：只要**开始上传过**（setInputFiles 成功）就必须在 finally 里 settle ——
    // 上传超时/失败时上传可能还在进行，直接关页等于把半截上传掐断。
    let uploadStarted = false
    try {
      page = await browser.page()
      // 3. 创作者中心的登录墙 / 验证码。
      await page.goto(CREATOR.uploadVideo, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((error) => {
        logger?.warn?.(`打开创作者中心失败：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
      const blocked = await guard(page, { kind: 'page' })
      if (blocked) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `创作者中心被守卫拦下：${blocked.reason}` })
        return { ...blocked, key, receipt: { key, kind: 'publish', status: 'failed' } }
      }
      const creatorGate = await page
        .evaluate(probeCreatorGateInPage, {
          loginSource: CREATOR.loginWords.source,
          verifySource: /请完成下方验证|请完成验证|安全验证|拖动滑块/.source,
          captchaContainers: CREATOR.captchaContainers,
        })
        .catch(() => null)
      if (creatorGate?.captcha) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '创作者中心出现验证码' })
        return {
          ok: false,
          reason: 'need-verify',
          说: '创作者中心弹了人机验证；发布没法自动化，先去浏览器里手动处理，再重试一次。收据记 failed。',
          key,
          receipt: { key, kind: 'publish', status: 'failed' },
        }
      }
      if (creatorGate?.loginText || /passport|login/i.test(String(creatorGate?.url ?? ''))) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '创作者中心要登录' })
        return {
          ok: false,
          reason: 'need-login',
          说: '创作者中心要求单独登录（和 www.douyin.com 的登录态可能不是一回事）。先用 action=login 扫码，再来发布。',
          key,
          receipt: { key, kind: 'publish', status: 'failed' },
        }
      }

      // 4. 选文件（隐藏 input 也算命中：setInputFiles 不需要元素可见）。
      const fileInput = await findFileInput(page, CREATOR.fileInput)
      if (!fileInput.ok) {
        const shot = await dumpShot(page, 'publish-upload')
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '找不到上传 input' })
        return {
          ok: false,
          reason: 'upload-input-not-found',
          说: '创作者中心的上传控件没找到（可能改版，或页面还没加载完）。没有上传，也没有点发布。',
          key,
          receipt: { key, kind: 'publish', status: 'failed' },
          ...(shot ? { failShot: shot } : {}),
        }
      }
      try {
        await fileInput.loc.setInputFiles(pre.path, { timeout: 30000 })
      } catch (error) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `塞文件失败：${error?.message ?? error}` })
        return { ok: false, reason: 'upload-failed', 说: `把文件塞给上传控件失败：${error?.message ?? error}`, key, receipt: { key, kind: 'publish', status: 'failed' } }
      }
      await page.waitForTimeout(2000)
      // 从这一刻起上传可能在进行：后面无论成功/超时/失败，关页前都要 settle（F14）。
      uploadStarted = true

      // 5. 等上传完成（两条判据）。
      const uploaded = await waitUpload(page, pre.uploadTimeoutSec)
      if (!uploaded.ok) {
        const shot = await dumpShot(page, 'publish-upload')
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `${uploaded.reason}（等了 ${uploaded.waitedSec} 秒）` })
        return {
          ok: false,
          reason: uploaded.reason,
          说:
            uploaded.reason === 'upload-timeout'
              ? `等上传超过 ${uploaded.waitedSec} 秒还没完成。文件可能太大/网络慢；没点发布，去创作者中心看看能不能续传。`
              : `上传失败（${uploaded.failedWord || '页面报错'}）。没点发布。`,
          key,
          waitedSec: uploaded.waitedSec,
          receipt: { key, kind: 'publish', status: 'failed' },
          draftHint: '创作者中心的上传页里可能有半成品，别重复发。',
          ...(shot ? { failShot: shot } : {}),
        }
      }
      // 上传已经完成：后面任何一步失败，关页前都要 settle，别把还在传的东西关掉（F14）。
      // （finally 的条件是「上传开始过」，所以 uploaded.ok 这条路径也已被覆盖。）

      // 6. 标题 / 正文 / 话题。
      const titleInput = await findUnique(page, CREATOR.title)
      if (!titleInput.ok) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '标题输入框没找到' })
        return { ok: false, reason: 'title-input-not-found', 说: '上传完了，但找不到标题输入框；没点发布。', key, receipt: { key, kind: 'publish', status: 'failed' } }
      }
      try {
        await titleInput.loc.fill(pre.title, { timeout: 5000 })
      } catch (error) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `填标题失败：${error?.message ?? error}` })
        return { ok: false, reason: 'title-input-failed', 说: `标题填不进去：${error?.message ?? error}`, key, receipt: { key, kind: 'publish', status: 'failed' } }
      }
      const titleRead = await page
        .evaluate(readFieldInPage, { selector: titleInput.selector })
        .catch(() => ({ found: false, value: '' }))
      if (!titleRead?.found || normalizeText(titleRead.value) !== normalizeText(pre.title)) {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '标题回读不一致' })
        return {
          ok: false,
          reason: 'title-truncated',
          说: `标题填进去后被平台改了/截断了（输入「${pre.title}」，读回「${titleRead?.value ?? ''}」）。没点发布。`,
          key,
          wanted: pre.title,
          readback: titleRead?.value ?? '',
          receipt: { key, kind: 'publish', status: 'failed' },
        }
      }
      const descText = [pre.desc, pre.topics.map((topic) => `#${topic}`).join(' ')].filter(Boolean).join(' ').trim()
      let descRead = ''
      if (descText) {
        const descInput = await findUnique(page, CREATOR.desc)
        if (!descInput.ok) {
          gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: '简介输入框没找到' })
          return { ok: false, reason: 'desc-input-not-found', 说: '标题填好了，但找不到正文/简介输入框；没点发布。', key, receipt: { key, kind: 'publish', status: 'failed' } }
        }
        try {
          await descInput.loc.fill(descText, { timeout: 5000 })
        } catch (error) {
          gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `填正文失败：${error?.message ?? error}` })
          return { ok: false, reason: 'desc-input-failed', 说: `正文填不进去：${error?.message ?? error}`, key, receipt: { key, kind: 'publish', status: 'failed' } }
        }
        const read = await page.evaluate(readFieldInPage, { selector: descInput.selector }).catch(() => ({ found: false, value: '' }))
        descRead = normalizeText(read?.value)
        // 富文本编辑器会吃掉多余空格/换行，所以只要求「不是空的」；完全一致是可选项，不一致记一条 warn。
        if (!descRead) logger?.warn?.('抖音发布：正文填进去了，但回读是空的（可能是富文本编辑器没同步）')
        else if (descRead !== normalizeText(descText)) logger?.warn?.(`抖音发布：正文回读与输入不完全一致（输入 ${descText.length} 字，读回 ${descRead.length} 字）`)
      }

      // 正文尾部的 #话题 会弹 mention-suggest 清单，盖住封面/可见性/声明区；在封面之前先关掉。
      // （coverPath 分支会直接 return，所以不能把它放在 buildCover 里面。）
      await dismissMentionSuggest(page)

      // 7. 封面（失败不中止）/ 8. 可见性 + 声明。
      const cover = await buildCover(page, pre)
      const who = await applyWho(page, pre.who)
      const declare = await applyDeclare(page, pre.declare)
      if (!declare.ok) {
        const shot = await dumpShot(page, 'publish-declare')
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: declare.reason })
        return {
          ok: false,
          reason: declare.reason,
          说: declare.说,
          key,
          cover: cover.cover,
          ...(cover.reason ? { coverReason: cover.reason } : {}),
          receipt: { key, kind: 'publish', status: 'failed' },
          ...(shot ? { failShot: shot } : {}),
        }
      }

      // 9. 点发布：**唯一命中 + 只点一次**。
      let button = await findUnique(page, CREATOR.publishButton)
      if (!button.ok) {
        const loose = await findUnique(page, CREATOR.publishButtonLoose)
        if (loose.ok) button = loose
      }
      if (!button.ok) {
        const shot = await dumpShot(page, 'publish-button')
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `发布按钮不是唯一命中（${button.count} 个）` })
        return {
          ok: false,
          reason: 'not-unique',
          说: `发布按钮命中 ${button.count} 个，不知道点哪个，所以**没有点发布**（宁可不发，也不误点）。`,
          key,
          cover: cover.cover,
          receipt: { key, kind: 'publish', status: 'failed' },
          ...(shot ? { failShot: shot } : {}),
        }
      }
      const clicked = await clickOnce(button.loc)
      if (!clicked.ok) {
        // F12：点「发布」时抛异常 ≠ 没点上（点击可能已经派发，只是等待/导航超时）。
        // 这种只能记 unknown：不重试，也不让人误以为「肯定没发」而手动重发。
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'unknown', note: `点发布按钮时抛异常：${clicked.error}` })
        return {
          ok: false,
          reason: 'unknown',
          说:
            `点「发布」按钮时抛了异常（${clicked.error}）。这次点击**可能已经生效**，只是没等到页面回应；` +
            '不会重试，先去创作者中心的「作品管理」看一眼，确认没发出去再决定。收据记 unknown。',
          key,
          receipt: { key, kind: 'publish', status: 'unknown' },
        }
      }
      clickedPublish = true

      // 成功 / 失败 / 不明 判定（90 秒）。
      const outcome = await waitOutcome(page, 90000)
      // settle 的第二个参数是**秒**（函数内部 ×1000）：以前传 60000 会等 60000 秒（16.7 小时）。
      await settle(page, 60).catch(() => {})
      const base = {
        key,
        title: pre.title,
        videoPath: pre.path,
        bytes: pre.bytes,
        cover: cover.cover,
        ...(cover.file ? { coverFile: cover.file } : {}),
        ...(cover.reason ? { coverReason: cover.reason } : {}),
        who: pre.who,
        whoApplied: who.applied,
        ...(who.note ? { whoNote: who.note } : {}),
        declareApplied: declare.applied === true,
        ...(durationSec ? { durationSec: Math.round(durationSec) } : {}),
        ...(durationNote ? { durationNote } : {}),
      }
      if (outcome.status === 'ok') {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'ok', note: '页面出现发布成功/跳到作品管理页' })
        // F16：成功才扣发布额度（失败/不明不扣，但都留了收据）。
        try {
          begin.commit?.(1)
        } catch {
          /* 额度记账失败不影响这次发布的结果 */
        }
        return {
          ok: true,
          verified: true,
          ...base,
          workUrl: outcome.url,
          receipt: { key, kind: 'publish', status: 'ok' },
          note: '发布成功。',
        }
      }
      if (outcome.status === 'need-verify') {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'unknown', note: '发布后被短信/滑块验证拦下' })
        return {
          ok: false,
          reason: 'need-verify',
          说:
            '点过一次发布，但被短信/滑块验证拦下了。**不要重复点发布**：先去创作者中心手动完成验证，' +
            '并在「作品管理」里确认这条到底发出去没有。收据记 unknown。',
          ...base,
          receipt: { key, kind: 'publish', status: 'unknown' },
          draftHint: '去 creator.douyin.com 的作品管理看一眼。',
        }
      }
      if (outcome.status === 'failed') {
        gate.receipt({ key, kind: 'publish', file: pre.path, status: 'failed', note: `页面报错：${outcome.failedWord}` })
        return {
          ok: false,
          reason: 'publish-failed',
          说: `点过一次发布，页面报错「${outcome.failedWord}」。不会重试；确认原因后再单独调一次（同一天同一文件会被幂等键挡住）。`,
          ...base,
          failedWord: outcome.failedWord,
          receipt: { key, kind: 'publish', status: 'failed' },
        }
      }
      gate.receipt({ key, kind: 'publish', file: pre.path, status: 'unknown', note: '90 秒内没看到成功/失败信号' })
      return {
        ok: false,
        reason: 'unknown',
        说:
          '点了发布，但 90 秒内没看到「发布成功」也没看到报错 —— 可能已经发出去了。' +
          '**不要重复点发布**：去创作者中心的「作品管理」看一眼，确认没有再单独调。收据记 unknown。',
        ...base,
        receipt: { key, kind: 'publish', status: 'unknown' },
        draftHint: '去 creator.douyin.com 的草稿箱/作品管理找这条。',
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      const browserClosed = isBrowserClosedError(error)
      const note = browserClosed
        ? `发布流程被浏览器关闭打断（browser-closed）${clickedPublish ? '，已点过发布，结果不明' : '，还没点发布'}：${message}`
        : `发布流程抛异常：${message}`
      gate.receipt({ key, kind: 'publish', file: pre.path, status: clickedPublish ? 'unknown' : 'failed', note })
      return {
        ok: false,
        reason: browserClosed ? 'browser-closed' : clickedPublish ? 'unknown' : 'publish-failed',
        ...(browserClosed ? { browserClosed: true } : {}),
        说: browserClosed
          ? clickedPublish
            ? `点过发布之后浏览器被关掉了（browser-closed：${message}），不确定发没发出去；不会重发，先去作品管理看一眼。`
            : `发布过程中浏览器被关掉了（browser-closed：${message}），还没点发布；不会重试。`
          : clickedPublish
            ? `点过发布之后出了异常（${message}），不确定发没发出去；不会重发。`
            : `发布流程出错（${message}），还没点发布；不会重试。`,
        key,
        receipt: { key, kind: 'publish', status: clickedPublish ? 'unknown' : 'failed' },
      }
    } finally {
      // F14：只要开始过上传（成功/超时/失败任一条路径）就先 settle 再关页，
      // 否则关浏览器时可能还在上传，草稿会丢。收尾**失败也只记日志**，不许盖掉返回体。
      try {
        if (page && uploadStarted) {
          const settled = await settle(page, 60)
          if (settled === false) logger?.warn?.('抖音发布：settle 60 秒内没等到「上传中」消失，仍然关页（返回体不变）')
        }
      } catch (error) {
        logger?.warn?.(`抖音发布：收尾 settle 失败（不影响返回体）：${error?.message ?? error}`)
      }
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
  }

  return { publish, waitUpload }
}
