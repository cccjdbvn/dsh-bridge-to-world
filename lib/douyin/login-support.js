// 抖音登录 / 退出登录的 cookie、二维码与打开文件相关常量 + helper：从 lib/douyin/index.js 搬出（纯搬运，行为不变）。
// 运行时（loginState / loginQr / logout 等）仍留 index.js；本文件只放常量与纯 helper，不 import index.js（避免环）。
// resolveQrDir 由 index.js 公开 re-export，其余由 index.js 私下 import。

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 抖音登录态在 cookie 里的名字（helper selectors.py:24 的口径，[待验证]）。 */
export const LOGIN_COOKIE_NAMES = ['sessionid', 'sessionid_ss', 'sid_tt', 'uid_tt']

/**
 * 「扫码真的完成了」的硬证据：`sessionid` / `sessionid_ss`。
 *
 * 真机实测（2026-12-14）：扫码后关掉浏览器查 profile 的 Cookies 库，抖音相关
 * cookie 有 40 条（`passport_auth_mix_state`、`passport_csrf_token`、
 * `bd_ticket_guard_*`、`UIFID`、`ttwid`、`odin_tt`），**没有** sessionid —— 
 * 说明登录流程被启动过但没走完。所以「拿到 sessionid」是唯一能算成功的判据，
 * 其余 cookie 只能说明「来扫过」。
 */
export const LOGIN_SESSION_COOKIES = ['sessionid', 'sessionid_ss']

/**
 * 命中判据（真机修正 2026-12-14）：`LOGIN_SESSION_COOKIES` 里「有这一条」**不算**成功。
 *
 * 过期但没被清掉的旧 sessionid 会一直躺在 profile 里，出码后第一轮按「存在」命中，
 * 于是没扫码就报成功（复验离线复现：`polls:1`、`waitedSec:0`、4 ms）。所以出码前先给
 * 登录态 cookie 拍一张**值指纹**基线，只有「基线没有 → 现在有了」或「基线有 → 值变了」
 * 才算命中；值没变 / 消失都不算（继续等）。
 *
 * `LOGIN_COOKIE_NAMES` 里另外两个（`sid_tt` / `uid_tt`）只进基线，用来判断「这台机器
 * 上原本就有旧登录 cookie」，**不参与命中** —— 宁可多等一轮，也不拿可能自行轮换的
 * cookie 冒充扫码结果。
 */

/**
 * 出码之后的等待：每 2 秒读一次 cookie（不动页面），最多守 110 秒。
 * 真机上「扫码 + 手机点确认」通常 20–60 秒；110 秒给足余量又不至于让一次工具
 * 调用挂太久。测试用 `options.waitMs` / `options.pollMs` 注入小值，不真等。
 */
export const LOGIN_POLL_MS = 2000
export const LOGIN_WAIT_MS = 110000

/**
 * 拍基线（出码前的登录态 cookie 快照）的参数（真机修正 2026-12-14 第 2 轮）：
 * - 读失败**不许**降级成空基线，重试 `LOGIN_BASELINE_RETRIES` 次（间隔 `LOGIN_BASELINE_RETRY_MS`），
 *   仍失败就不进入等待（`baseline-unavailable`）；
 * - 基线必须拍在「页面已经在抖音域、`document.readyState` 不再是 loading」之后，
 *   否则冷启动时首页加载轮换旧 cookie 会被当成「值变了 → 扫码成功」。
 */
export const LOGIN_BASELINE_RETRIES = 3
export const LOGIN_BASELINE_RETRY_MS = 500
export const LOGIN_BASELINE_READY_ATTEMPTS = 5
export const LOGIN_BASELINE_READY_MS = 300

/**
 * 「右上角自己的头像」的判据：可见 + 宽高 > 0 + 位置靠上（y < 90）。
 *
 * 真机实测（2026-12-14）：`[data-e2e="live-avatar"]` 在首页有 **2 个**
 * （34×34 @y=11、52×52 @y=61），两个都在 y<90；页面更下方的同名元素不该算。
 * 所以判 DOM 证据时不能裸 `querySelector` 取第一个，要逐个 locator 看 isVisible
 * 与 boundingBox().y，取第一个合格的（见 findUserChip）。
 */
export const USER_CHIP_MAX_Y = 90

/** 抖音 cookie 的域后缀：退出登录只允许动它，别的站（QQ/B站…）一律不碰。 */
const DOUYIN_DOMAIN_SUFFIX = 'douyin.com'

/** 判断一个 cookie domain 是否属于抖音（`douyin.com` / `.douyin.com` / 任意子域）。 */
export function isDouyinCookieDomain(domain) {
  const bare = String(domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
  return bare === DOUYIN_DOMAIN_SUFFIX || bare.endsWith(`.${DOUYIN_DOMAIN_SUFFIX}`)
}

/** 当前页是不是抖音域（`about:blank`/别站/空串都算否）。**只看，不导航。** */
export function isDouyinPageUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return false
  try {
    const host = new URL(text).hostname.toLowerCase()
    return host === DOUYIN_DOMAIN_SUFFIX || host.endsWith(`.${DOUYIN_DOMAIN_SUFFIX}`)
  } catch {
    return false
  }
}

/**
 * 逐条作废一条 cookie：只带 Chromium 认的字段（name/value/domain/path/expires
 * + httpOnly/secure/sameSite）。
 *
 * 为什么要自己构造：`clearCookies({ domain })` 内部是把命中的 cookie 原样回写一边
 * （`expires: 0`），真机上会被 `Storage.setCookies: Invalid cookie fields` 整批拒掉；
 * 只带最小字段就能逐条走通。宿主有 `deleteCookies` 就用它（真删），
 * 否则用 `addCookies` 的「同名同域同路径 + expires:0」（Playwright 自己的等价写法）。
 */
export async function expireCookie(context, cookie) {
  const sameSite = String(cookie?.sameSite ?? '')
  const payload = {
    name: String(cookie?.name ?? ''),
    value: '',
    domain: String(cookie?.domain ?? ''),
    path: String(cookie?.path ?? '/'),
    expires: 0,
  }
  if (typeof cookie?.httpOnly === 'boolean') payload.httpOnly = cookie.httpOnly
  if (typeof cookie?.secure === 'boolean') payload.secure = cookie.secure
  if (sameSite === 'Strict' || sameSite === 'Lax' || sameSite === 'None') payload.sameSite = sameSite
  const errors = []
  for (const method of ['deleteCookies', 'addCookies']) {
    if (typeof context?.[method] !== 'function') continue
    try {
      await context[method]([payload])
      return method
    } catch (error) {
      errors.push(`${method}: ${error?.message ?? error}`)
    }
  }
  if (errors.length) throw Error(errors.join('；'))
  throw Error('浏览器上下文既没有 deleteCookies 也没有 addCookies，没法逐条清除')
}

/**
 * 常见的抖音 cookie 域。playwright 的 `clearCookies({ domain })` 是**精确匹配**
 * （见 vendor/playwright-core 的 BrowserContext.clearCookies），不会连带清子域，
 * 所以已知道的几个要逐个给；运行时再补上 context 里实际读到的抖音子域。
 */
export const DOUYIN_COOKIE_DOMAINS = ['douyin.com', '.douyin.com', 'www.douyin.com', '.www.douyin.com']

/** 判断路径是不是目录（探桌面用；不存在/没权限都算不是）。 */
function isRealDir(dir) {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/**
 * 找当前用户的桌面目录，按顺序试：
 *   %USERPROFILE%\Desktop → %OneDrive%\Desktop → %USERPROFILE%\OneDrive\Desktop
 * 全都不存在返回 `dir:null`（调用方退回 shotsDir）。**不写死** `C:\Users\xxx\Desktop`。
 * 返回里的 `tried` 记录试过哪些路径，方便失败时如实说明退到了哪。
 */
export function resolveQrDir({ env = process.env, home = homedir(), isDir = isRealDir } = {}) {
  const userProfile = String(env?.USERPROFILE || home || '').trim()
  const oneDrive = String(env?.OneDrive || env?.OneDriveConsumer || env?.OneDriveCommercial || '').trim()
  const candidates = []
  if (userProfile) candidates.push(join(userProfile, 'Desktop'))
  if (oneDrive) candidates.push(join(oneDrive, 'Desktop'))
  if (userProfile) candidates.push(join(userProfile, 'OneDrive', 'Desktop'))
  const tried = []
  for (const dir of candidates) {
    if (tried.some((row) => row.dir === dir)) continue
    const exists = isDir(dir)
    tried.push({ dir, exists })
    if (exists) return { dir, tried }
  }
  return { dir: null, tried }
}

/** 二维码文件名里的时间戳：`YYYYMMDD-HHmmss`（本机本地时间）。 */
export function qrFileStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return (
    `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}` +
    `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
  )
}

/**
 * 用系统默认看图程序打开一张图。**异步派发**（不等程序退出），带 3 秒超时保护；
 * 失败只回报原因，不抛异常 —— 打开失败不能影响登录流程。
 */
export function defaultOpenFile(file) {
  return new Promise((resolve) => {
    const platform = process.platform
    if (platform !== 'win32' && platform !== 'darwin' && !process.env.DISPLAY) {
      resolve({ opened: false, reason: '没有可用的图形界面，跳过自动打开' })
      return
    }
    const command = platform === 'win32' ? 'explorer.exe' : platform === 'darwin' ? 'open' : 'xdg-open'
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => finish({ opened: false, reason: '打开超时（3 秒没有响应）' }), 3000)
    timer.unref?.()
    try {
      const child = spawn(command, [file], { detached: true, stdio: 'ignore' })
      child.once('error', (error) => finish({ opened: false, reason: String(error?.message ?? error) }))
      child.once('spawn', () => {
        child.unref()
        finish({ opened: true })
      })
    } catch (error) {
      finish({ opened: false, reason: String(error?.message ?? error) })
    }
  })
}
