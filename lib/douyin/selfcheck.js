// 抖音诊断自检（S-10）：逐项探针一次说清「哪里坏了」。
//
// 纪律（规格书 S-10）：
//   · 只做探针：**不打开视频、不读评论、不发消息、不点任何按钮**；
//   · 每项给 ok | missing | not-installed | blocked + 一句人话建议；
//   · 搜索探针默认关（会消耗平台风控额度），只有显式 probeSearch:true 才跑；
//   · 单项失败不许把整条自检带崩：永远有一个 `ok` 字段。
//
// 探针依赖由工具层注入（edgePath / login / frameCapture / whisper / runFfmpeg / runSearch），
// 这样离线测试可以完全用假探针驱动，不需要真浏览器。
import { existsSync as fsExistsSync } from 'node:fs'

const ITEM_KEYS = ['edge', 'login', 'frames', 'whisper', 'ffmpeg']

/**
 * 工具层接线：默认（未 opt-in）**不启动浏览器**，login 探针直接不注入。
 * 只有显式 opt-in（工具层是 `dry:false`）才给出一个会 `getPage()` 的 login 探针。
 * 返回 `{login, loginNeedsBrowser}` 给 `runSelfcheck`。
 */
export function selfcheckLoginProbe({ enabled = false, getPage = null, readStatus = null } = {}) {
  if (enabled !== true) return { login: null, loginNeedsBrowser: true }
  return {
    loginNeedsBrowser: false,
    login: async () => {
      const page = await getPage()
      return readStatus(page)
    },
  }
}

/** ffmpeg 的失败算「没装」还是「被拦/出错」：只认明确的找不到二进制。 */
function ffmpegMissing(error) {
  const message = String(error?.message ?? error ?? '')
  return /ENOENT|not\s*found|没有安装|找不到|no such file|启动失败/i.test(message)
}

export async function runSelfcheck({
  edgePath = '',
  existsSync = fsExistsSync,
  login = null,
  loginNeedsBrowser = false,
  frameCapture = null,
  whisper = null,
  runFfmpeg = null,
  runSearch = null,
  probeSearch = false,
  query = '',
  logger = null,
  now = () => Date.now(),
} = {}) {
  const items = {}
  const advice = {}
  const details = {}

  // ── 1. edge：可执行文件在不在 ────────────────────────────────────────────
  let edgeExists = false
  try {
    edgeExists = Boolean(edgePath) && existsSync(edgePath) === true
  } catch {
    edgeExists = false
  }
  items.edge = edgeExists ? 'ok' : 'missing'
  details.edge = { status: items.edge, path: String(edgePath || '') }
  advice.edge = edgeExists
    ? 'Edge 可执行文件存在，浏览器这条依赖没问题。'
    : `没找到 Edge 可执行文件：${edgePath || '（路径为空）'}。确认装了 Edge，或把环境变量 EDGE_PATH 指到 msedge.exe。`

  // ── 2. login：复用 S-01 的 loginState（cookie + DOM 双证据）──────────────
  //    默认（loginNeedsBrowser:true）不调 login（工具层也就不会 page()/起浏览器）。
  let loginProbed = false
  if (items.edge !== 'ok') {
    items.login = 'blocked'
    details.login = { status: 'blocked', reason: 'edge-missing' }
    advice.login = 'Edge 都不可用，登录探针没跑；先修好 Edge，再重跑 selfcheck 看登录态。'
  } else if (loginNeedsBrowser === true) {
    items.login = 'needs-browser'
    details.login = { status: 'needs-browser', reason: 'browser-not-started' }
    advice.login =
      '自检默认不启动浏览器，所以登录态没确认（needs-browser）。要看登录态：用 action=status，' +
      '或 action=selfcheck 显式传 dry:false（会启动浏览器并可能访问抖音）。'
  } else if (typeof login !== 'function') {
    items.login = 'missing'
    details.login = { status: 'missing', reason: 'no-login-probe' }
    advice.login = '没有接上登录态探针（运行时没起来）；重启插件再看。'
  } else {
    try {
      loginProbed = true
      const state = (await login()) || {}
      const loggedIn = Boolean(state.loggedIn)
      const verificationRequired = state.verificationRequired === true
      const status = loggedIn ? 'ok' : verificationRequired ? 'blocked' : 'missing'
      items.login = status
      details.login = {
        status,
        loggedIn,
        ...(Array.isArray(state.evidence) ? { evidence: state.evidence } : {}),
        ...(verificationRequired ? { verificationRequired: true } : {}),
        ...(state.conflict ? { conflict: true } : {}),
      }
      advice.login = loggedIn
        ? '登录态正常（cookie 和页面头像两重证据都在）。'
        : verificationRequired
          ? '页面要求滑块/验证码：先在屏外浏览器里人工处理，或稍后再试；自动化不会去点。'
          : '这个浏览器还没登录抖音（或登录态失效）：用 action=login 出二维码，手机对着屏幕扫，扫完用 action=status 确认。'
    } catch (error) {
      items.login = 'blocked'
      details.login = { status: 'blocked', error: String(error?.message ?? error).slice(0, 240) }
      advice.login = '登录态探针报错（浏览器可能没起来）：先确认 Edge 能正常启动，再看刚才的错误。'
      logger?.warn?.(`selfcheck 登录探针失败：${error?.message ?? error}`)
    }
  }

  // ── 3. frames：抽帧运行时有没有建起来 ───────────────────────────────────
  if (frameCapture) {
    items.frames = 'ok'
    details.frames = { status: 'ok', available: true }
    advice.frames = '抽帧运行时可用（frameCapture 非 null）。'
  } else {
    items.frames = 'missing'
    details.frames = { status: 'missing', available: false }
    advice.frames = '抽帧运行时没建起来：检查浏览器控制是否加载成功（其余文字阅读不受影响）。'
  }

  // ── 4. whisper：faster-whisper 的 venv 与脚本在不在 ─────────────────────
  let whisperOk = false
  try {
    whisperOk = Boolean(whisper && typeof whisper.available === 'function' && whisper.available())
  } catch {
    whisperOk = false
  }
  items.whisper = whisperOk ? 'ok' : 'not-installed'
  details.whisper = { status: items.whisper, available: whisperOk }
  advice.whisper = whisperOk
    ? '本地听写可用（faster-whisper venv 在）。'
    : '本地听写没安装（whisper venv 或脚本缺失）：不影响看文字，要听音轨再装环境。'

  // ── 5. ffmpeg：真跑一次 `ffmpeg -version`（复用 audioTools.run）──────────
  if (typeof runFfmpeg !== 'function') {
    items.ffmpeg = 'not-installed'
    details.ffmpeg = { status: items.ffmpeg, available: false, reason: 'no-ffmpeg-runner' }
    advice.ffmpeg = 'ffmpeg 工具没加载成功：装 ffmpeg 并把 FFMPEG_PATH 指对（或用 PATH 里的 ffmpeg）。'
  } else {
    try {
      await runFfmpeg()
      items.ffmpeg = 'ok'
      details.ffmpeg = { status: 'ok', available: true }
      advice.ffmpeg = 'ffmpeg 能跑起来（ffmpeg -version 成功）。'
    } catch (error) {
      const missing = ffmpegMissing(error)
      items.ffmpeg = missing ? 'not-installed' : 'blocked'
      details.ffmpeg = {
        status: items.ffmpeg,
        available: false,
        error: String(error?.message ?? error).slice(0, 240),
      }
      advice.ffmpeg = missing
        ? 'ffmpeg 没装或路径不对：装 ffmpeg，或把环境变量 FFMPEG_PATH 指到 ffmpeg.exe。'
        : 'ffmpeg 存在但跑 `ffmpeg -version` 失败/超时：看一眼刚才的错误，或稍后重试。'
    }
  }

  // ── 可选：search 探针（默认关，会耗平台风控额度）─────────────────────────
  const search = {
    probed: false,
    status: 'skipped',
    note: '搜索探针默认关闭（会消耗平台风控额度）；只有显式传 probeSearch:true（工具层 dry:false）才跑。',
  }
  if (probeSearch === true) {
    search.probed = true
    search.keyword = String(query || '')
    if (typeof runSearch !== 'function') {
      search.status = 'missing'
      search.note = '要跑搜索探针，但运行时没接上搜索函数。'
    } else {
      try {
        const result = await runSearch(String(query || ''))
        if (result && result.ok === true) {
          search.status = 'ok'
          search.count = Number(
            result.count ?? (Array.isArray(result.items) ? result.items.length : 0),
          ) || 0
          search.note = '搜索探针成功返回了结果。'
        } else {
          search.status = 'blocked'
          search.reason = String(result?.reason ?? 'no-result')
          search.note = '搜索探针没拿到结果：可能被验证码/风控拦住，也可能关键词确实搜不到。'
        }
      } catch (error) {
        search.status = 'blocked'
        search.error = String(error?.message ?? error).slice(0, 240)
        search.note = '搜索探针抛异常了：可能被风控拦住或页面改版。'
      }
    }
  }

  const failed = ITEM_KEYS.filter((key) => items[key] !== 'ok')
  return {
    ok: true,
    checkedAt: new Date(now()).toISOString(),
    ready: failed.length === 0,
    items,
    advice,
    details,
    failed,
    search,
    loginProbed,
    note:
      '自检默认只查本地依赖（edge/frames/whisper/ffmpeg）：不启动浏览器、不访问网络，登录态报 needs-browser。' +
      '显式传 dry:false 才会启动浏览器查登录态并跑搜索探针。' +
      '不管哪一档都没有打开视频、没有读评论、没有发消息、没有点任何按钮。',
  }
}
