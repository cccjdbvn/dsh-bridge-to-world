// 抖音登录态 / 二维码 / 退出登录运行时：从 lib/douyin/index.js 的 createDouyinRuntime 闭包纯搬运（行为不变）。
// 闭包依赖由 createDouyinRuntime 注入（logger / shotsDir / goto / firstVisible / findUserChip / detectGate）；
// 常量与 cookie/QR helper 来自 login-support.js，选择器来自 selectors.js；不 import index.js（避免环）。

import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultOpenFile,
  DOUYIN_COOKIE_DOMAINS,
  expireCookie,
  isDouyinCookieDomain,
  isDouyinPageUrl,
  LOGIN_BASELINE_READY_ATTEMPTS,
  LOGIN_BASELINE_READY_MS,
  LOGIN_BASELINE_RETRIES,
  LOGIN_BASELINE_RETRY_MS,
  LOGIN_COOKIE_NAMES,
  LOGIN_POLL_MS,
  LOGIN_SESSION_COOKIES,
  LOGIN_WAIT_MS,
  qrFileStamp,
  resolveQrDir,
} from './login-support.js'
import { LOGIN } from './selectors.js'

export function createLoginActions({
  logger,
  shotsDir,
  goto,
  firstVisible,
  findUserChip,
  detectGate,
} = {}) {
  // ── S-01 登录态与二维码 ────────────────────────────────────────────────────
  /**
   * 只读 cookie 名字（不导航、不刷新、不点击）。读失败按「没有」处理并记日志。
   * HttpOnly 的 sessionid 也能从 context.cookies 读到。
   */
  async function readDouyinCookieNames(page) {
    try {
      const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
      return (Array.isArray(cookies) ? cookies : []).map((cookie) => String(cookie?.name ?? ''))
    } catch (error) {
      logger?.warn?.(`读抖音 cookie 失败：${error?.message ?? error}`)
      return []
    }
  }

  /**
   * cookie 值的指纹（sha256 前 16 位十六进制）。只用于「变没变」的比对：
   * 原值一律不进日志、不进返回体（隐私）。空值返回 `''`（等于「没有登录态」）。
   */
  function fingerprintCookieValue(value) {
    const raw = String(value ?? '')
    if (!raw) return ''
    return createHash('sha256').update(raw).digest('hex').slice(0, 16)
  }

  /**
   * 把一次 `context.cookies` 结果压成「登录态 cookie 名 → 值指纹（同名多条用 | 连接）」。
   * 同名多条（`.douyin.com` 与 `www.douyin.com`）先按 name/domain/path 排序再拼，
   * 与返回顺序无关 —— 否则顺序一变就会被误判成「值变了」。
   * 返回 Map；**不含任何 cookie 原值**。
   */
  function loginCookieFingerprints(cookies) {
    const rows = []
    for (const cookie of Array.isArray(cookies) ? cookies : []) {
      const name = String(cookie?.name ?? '')
      if (!LOGIN_COOKIE_NAMES.includes(name)) continue
      const fingerprint = fingerprintCookieValue(cookie?.value)
      if (!fingerprint) continue
      rows.push({
        name,
        where: `${String(cookie?.domain ?? '')}|${String(cookie?.path ?? '')}`,
        fingerprint,
      })
    }
    const keyOf = (row) => `${row.name}|${row.where}`
    rows.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))
    const map = new Map()
    for (const row of rows) {
      map.set(row.name, map.has(row.name) ? `${map.get(row.name)}|${row.fingerprint}` : row.fingerprint)
    }
    return map
  }

  /** 读一次登录态 cookie 的指纹快照（读失败按「没有」处理，与 readDouyinCookieNames 同口径）。 */
  async function readLoginCookieFingerprints(page) {
    try {
      const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
      return loginCookieFingerprints(cookies)
    } catch (error) {
      logger?.warn?.(`读抖音 cookie 指纹失败（按没有处理）：${error?.message ?? error}`)
      return new Map()
    }
  }

  /**
   * 命中判据（真机修正）：只看 `LOGIN_SESSION_COOKIES`，且只认**变化** ——
   * 基线没有、现在有了 → 命中；基线有、值变了 → 命中；
   * 值没变 / 基线有但现在消失了 → 不命中（继续等，绝不拿旧 cookie 冒充扫码）。
   */
  function changedSessionCookies(baseline, current) {
    const hit = []
    for (const name of LOGIN_SESSION_COOKIES) {
      const after = current.get(name)
      if (!after) continue
      if (after !== baseline.get(name)) hit.push(name)
    }
    return hit
  }

  /** 当前页面 URL（读不到给空串）。只读，不导航。 */
  function currentPageUrl(page) {
    try {
      return String(page.url() ?? '')
    } catch {
      return ''
    }
  }

  /** 页内函数：给 `page.evaluate` 读 `document.readyState`（有名字，假 page 按名字派发）。 */
  function pageReadyStateInPage() {
    return document.readyState
  }

  /** 读 `document.readyState`；读不到返回 `''`（当作「判断不了」，不阻塞出码）。 */
  async function readDocumentReadyState(page) {
    try {
      const value = await page.evaluate(pageReadyStateInPage)
      return typeof value === 'string' ? value : ''
    } catch {
      return ''
    }
  }

  /**
   * 拍基线前的页面稳定检查（真机修正 2）：基线必须在「页面已经在抖音域、
   * 文档不再是 loading」之后拍 —— 冷启动时首页加载会把旧 `sessionid` 轮换成新值，
   * 基线拍早了就会把这次轮换当成「扫码成功」。
   *
   * - 不在抖音域：补一次 goto（只有 `loginState()` 里那次 goto 失败了才会走到）；
   * - `readyState === 'loading'`：短暂等待后重读（最多 `LOGIN_BASELINE_READY_ATTEMPTS` 次）；
   * - 读不到 readyState（假 page / 宿主不支持）：当作稳定，不阻塞。
   */
  async function waitForLoginBaselinePageReady(page) {
    if (!isDouyinPageUrl(currentPageUrl(page))) {
      await goto(page, 'https://www.douyin.com/').catch((error) => {
        logger?.warn?.(`拍基线前打开抖音首页失败（继续用当前页）：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
    }
    let readyState = ''
    for (let attempt = 0; attempt < LOGIN_BASELINE_READY_ATTEMPTS; attempt += 1) {
      readyState = await readDocumentReadyState(page)
      if (readyState !== 'loading') break
      await page.waitForTimeout(LOGIN_BASELINE_READY_MS)
    }
    return { url: currentPageUrl(page), readyState }
  }

  /**
   * 拍基线专用（真机修正 2）：**读失败不许降级成空基线** —— 空基线会把「这台机器上
   * 本来就有的旧 `sessionid`」误判成「刚扫码拿到」，第一轮轮询就报成功（复验实测
   * `2 ms / polls:1 / ok:true`）。失败重试 `LOGIN_BASELINE_RETRIES` 次（间隔
   * `LOGIN_BASELINE_RETRY_MS`），仍失败返回 `{ok:false}` 让 `loginQr` 直接收尾。
   */
  async function readLoginCookieBaseline(page) {
    const attempts = LOGIN_BASELINE_RETRIES + 1
    let lastError = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const cookies = await page.context().cookies(['https://www.douyin.com', 'https://douyin.com'])
        return { ok: true, fingerprints: loginCookieFingerprints(cookies), attempts: attempt }
      } catch (error) {
        lastError = error
        logger?.warn?.(`读抖音 cookie 指纹失败（第 ${attempt}/${attempts} 次）：${error?.message ?? error}`)
        if (attempt < attempts) await page.waitForTimeout(LOGIN_BASELINE_RETRY_MS)
      }
    }
    return { ok: false, attempts, error: lastError }
  }

  /**
   * 查登录态：cookie（HttpOnly 也能读到，走 context.cookies）+ DOM（右上角自己的头像/昵称）。
   * 两者**都命中**才判已登录（双证据）；只有一个时 loggedIn:false 并说明原因 ——
   * 宁可报「没登」，也不要让后面的动作拿着半张票去撞登录墙。
   *
   * **不抢页面**（真机缺陷 2）：当前页已经在抖音域时只读不导航 —— 以前每次都
   * `goto` 首页，正在等扫码的二维码页会被这一下导航走，扫码会话直接作废。
   * 只有「当前页不是抖音域」（含 about:blank / 别站 / 空）才允许打开首页；
   * 返回体的 `navigated` 如实说明这次有没有导航，方便排查。
   */
  async function loginState(page) {
    let currentUrl = ''
    try {
      currentUrl = String(page.url() ?? '')
    } catch {
      currentUrl = ''
    }
    const navigated = !isDouyinPageUrl(currentUrl)
    if (navigated) {
      await goto(page, 'https://www.douyin.com/').catch((error) => {
        logger?.warn?.(`打开抖音首页失败（继续用当前页判登录）：${error?.message ?? error}`)
      })
      await page.waitForTimeout(3000)
    }
    const cookieNames = await readDouyinCookieNames(page)
    const cookies = LOGIN_COOKIE_NAMES.filter((name) => cookieNames.includes(name))
    const cookieHit = cookies.length > 0
    // DOM 证据：右上角自己的头像（可见 + 宽高>0 + y<90，取第一个合格的）。
    const chip = await findUserChip(page)
    const domHit = Boolean(chip)
    const evidence = []
    if (cookieHit) evidence.push('cookie')
    if (domHit) evidence.push('dom')
    const loggedIn = cookieHit && domHit
    // F5：两种证据冲突（只有 cookie 或只有 DOM）时按「未登录/需确认」处理，绝不猜成已登录。
    const conflict = cookieHit !== domHit
    const gate = await detectGate(page, { kind: 'home', waitPlayableMs: 0 })
    return {
      ok: loggedIn,
      loggedIn,
      navigated,
      evidence,
      ...(conflict ? { conflict: true, needConfirm: true } : {}),
      cookies,
      dom: domHit,
      ...(chip ? { domChip: chip } : {}),
      url: page.url(),
      title: String(gate.title || ''),
      ...(loggedIn
        ? {}
        : {
            note: cookieHit
              ? '有登录 cookie，但页面上没看到自己的头像/昵称：可能选择器改版了，也可能登录态已经过期。两种证据冲突时按「未登录/需确认」处理，不猜成已登录。'
              : '没有抖音登录 cookie（这个浏览器还没登过，或者登录态已失效）。',
          }),
      ...(gate.verificationRequired ? { verificationRequired: true, note: '页面上出现了验证码容器，需要人工处理。' } : {}),
    }
  }

  /**
   * 出登录二维码并落成 png。
   *
   * **投递方式**：二维码默认存到当前用户桌面 `douyin-qr-<YYYYMMDD-HHmmss>.png`
   * 并用系统看图程序打开；桌面探测失败才退回 shotsDir（返回体如实说明）。
   * QQ 投递由调用方通过 `options.onQr` 完成：在落盘 + 尝试打开之后、进入等扫码
   * 轮询**之前**回调（工具层默认发到主人 QQ 私聊）。不能等 loginQr 返回再发：
   * 那时最多已守了 110 秒，二维码约 2 分钟有效，可能已经过期。
   *
   * 不缓存：二维码每次刷新都会变。失败存整页截图，方便人工看一眼改选择器。
   *
   * **出码之后不返回**（真机缺陷 1）：立刻进入「守着这一页等扫」的只读轮询 ——
   * 每 `pollMs`（默认 2 秒）读一次 `context.cookies`；**出码前先给登录态 cookie 拍
   * 一张值指纹基线**，只有 `sessionid` / `sessionid_ss` 从「没有 → 有」或「有 → 值
   * 变了」才算扫完（真机修正：以前只认「存在」，profile 里躺着一条过期 sessionid 时
   * 会没扫码就报成功）。最多守 `waitMs`（默认 110 秒）。等待期间**不导航、不刷新、
   * 不点击**，出口只有四种：命中 / 超时 / 验证码 / 异常。
   *
   * `options`：`onQr(qrInfo)` 是出码后的可选回调（可 async；抛错只记 warning，
   * 不影响后面的等待）。其余给离线测试用：`env/home/isDir`（桌面探测）、
   * `desktopDir`（强制指定）、`openFile`（替身打开器）、`now`（固定时间戳）、
   * `waitMs`/`pollMs`（把上限与间隔换小，测试不真等 110 秒）。
   */
  async function loginQr(page, options = {}) {
    // ① 先判登录态：它在非抖音域时会导航到首页 —— 基线必须拍在这次导航**之后**。
    const state = await loginState(page)
    if (state.loggedIn) {
      // 已经登着：不出码、不弹图（连登录入口都不点）。
      return {
        ok: true,
        loggedIn: true,
        evidence: state.evidence,
        说: '已经登着，不用扫（要换账号就先 action=logout，再 action=login）。',
      }
    }
    // ② 页面稳定（抖音域 + readyState 不再是 loading）之后再拍基线，然后才点入口/拿码。
    //    真机修正 2：以前基线拍在 loginState() 之前，冷启动时首页加载会轮换旧 sessionid，
    //    基线拿的是轮换前的旧值 → 第一轮轮询就判「值变了」→ 假成功。
    //    读失败更不许降级成空基线（空基线会让「旧 cookie 本来就在」变成「从无到有」）。
    await waitForLoginBaselinePageReady(page)
    const baselineRead = await readLoginCookieBaseline(page)
    if (!baselineRead.ok) {
      return {
        ok: false,
        reason: 'baseline-unavailable',
        说:
          '读不到浏览器当前的登录状态，没法判断你是不是刚扫的码，所以我不会把任何 cookie 当成结果。' +
          '请过几秒再让我出一次码。',
      }
    }
    const baseline = baselineRead.fingerprints
    const baselineLoginCookies = LOGIN_COOKIE_NAMES.filter((name) => baseline.has(name))
    // 「这台机器上原本就有旧登录 cookie」标记：超时文案据此区分（便于排查）。
    let sawLoginCookie = baselineLoginCookies.length > 0
    const entry = await firstVisible(page, LOGIN.entry)
    if (entry) {
      try {
        await entry.click({ timeout: 5000 })
        await page.waitForTimeout(1200)
      } catch (error) {
        logger?.warn?.(`点抖音登录入口失败（继续找二维码）：${error?.message ?? error}`)
      }
    }
    const qr = await firstVisible(page, LOGIN.qr)
    const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
    const stamp = now.getTime()
    const explicitDesktop = Object.prototype.hasOwnProperty.call(options, 'desktopDir')
    const desktop = explicitDesktop
      ? {
          dir: typeof options.desktopDir === 'string' && options.desktopDir ? options.desktopDir : null,
          tried: [],
        }
      : resolveQrDir({ env: options.env, home: options.home, isDir: options.isDir })
    const saveDir = desktop.dir || shotsDir
    const onDesktop = Boolean(desktop.dir)
    mkdirSync(saveDir, { recursive: true })
    if (!qr) {
      const failShot = join(shotsDir, `douyin-login-fail-${stamp}.png`)
      await page.screenshot({ path: failShot }).catch(() => {})
      return {
        ok: false,
        reason: 'qr-not-found',
        说:
          '没找到抖音的扫码二维码（登录弹层可能改版了，或者没有点开登录入口）。' +
          '整页截图已存到 qrFailShot，看一眼再改 lib/douyin/selectors.js 里的 LOGIN.qr。',
        qrFailShot: failShot,
        evidence: state.evidence,
        loginEntryFound: Boolean(entry),
      }
    }
    const qrFile = join(saveDir, `douyin-qr-${qrFileStamp(now)}.png`)
    try {
      await qr.screenshot({ path: qrFile })
    } catch (error) {
      const failShot = join(shotsDir, `douyin-login-fail-${stamp}.png`)
      await page.screenshot({ path: failShot }).catch(() => {})
      return {
        ok: false,
        reason: 'qr-shot-failed',
        说: `二维码元素找到了，但截图失败：${error?.message ?? error}。整页截图在 qrFailShot。`,
        qrFailShot: failShot,
      }
    }

    // 自动打开：默认用系统看图程序；打开失败只记日志 + 返回 openFailed，不影响登录。
    const opener = typeof options.openFile === 'function' ? options.openFile : defaultOpenFile
    let opened = false
    let openFailed = false
    let openError = ''
    try {
      const result = await opener(qrFile)
      opened = Boolean(result?.opened)
      if (!opened) {
        openFailed = true
        openError = String(result?.reason ?? '未知原因')
      }
    } catch (error) {
      openFailed = true
      openError = String(error?.message ?? error)
    }
    if (openFailed) logger?.warn?.(`抖音二维码已保存，但自动打开失败：${openError}`)

    const expiry = '过期就再说一次让我重出。'
    const qrMessage = onDesktop
      ? opened
        ? `二维码已放到桌面并打开，用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
        : `二维码已放到桌面，但没能自动打开（${openError}）；请手动打开 ${qrFile} 再用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
      : `没找到当前用户的桌面目录，二维码先存在 ${saveDir}（不在桌面）；请手动打开 ${qrFile} 再用手机对着屏幕扫（约 2 分钟内有效）。${expiry}`
    // 二维码信息：三种出口（成功 / 超时 / 验证码）都要带，超时后再看不至于找不到图。
    const qrInfo = {
      qrFile,
      qrDesktopPath: onDesktop ? qrFile : '',
      qrSavedTo: onDesktop ? 'desktop' : 'shotsDir',
      opened,
      ...(openFailed ? { openFailed: true, openError } : {}),
      ...(onDesktop ? {} : { qrFallbackDir: shotsDir, qrDesktopTried: desktop.tried }),
      qrBytes: statSync(qrFile).size,
      evidence: state.evidence,
      qrMessage,
      ...(entry ? {} : { loginEntryNote: '没找到明确的「登录」按钮，是直接找的二维码元素。' }),
    }

    // ── 出码即投递：落盘/打开之后、进入等待之前回调 onQr ────────────────────
    // 人不在电脑前时靠这一步把还有效的码送出去；等 login 返回再发就过期了。
    // 回调可以就地往 qrInfo 上写字段，也可以返回一个对象合并进来（例如 qrDelivery）。
    // 回调抛错不拖垮登录等待：记 warning，qrDelivery 里写明原因。
    if (typeof options.onQr === 'function') {
      try {
        const extra = await options.onQr(qrInfo)
        if (extra && typeof extra === 'object' && !Array.isArray(extra)) Object.assign(qrInfo, extra)
      } catch (error) {
        const reason = String(error?.message ?? error)
        logger?.warn?.(`抖音登录二维码投递回调失败（继续等扫码）：${reason}`)
        if (!qrInfo.qrDelivery) qrInfo.qrDelivery = { sent: 0, dropped: true, reason }
      }
    }

    // ── 出码之后：守着这一页等扫（真机缺陷 1）──────────────────────────────
    // 以前出码就返回，浏览器随即被下一次调用导航走（`status` 会 goto 首页），
    // 扫码结果没人接 → 手机说成功、电脑端还是未登录。这里**只读**地轮询：
    // 不导航、不刷新、不点击、不关页；命中/超时/验证码/异常四种出口之一才收尾。
    const waitMs = Number.isFinite(Number(options.waitMs))
      ? Math.max(0, Math.round(Number(options.waitMs)))
      : LOGIN_WAIT_MS
    const pollMs = Number.isFinite(Number(options.pollMs)) && Number(options.pollMs) > 0
      ? Math.round(Number(options.pollMs))
      : LOGIN_POLL_MS
    const waitCapSec = Math.round(waitMs / 1000)
    const startedAt = Date.now()
    const waited = () => Number(((Date.now() - startedAt) / 1000).toFixed(1))
    let polls = 0
    try {
      for (;;) {
        polls += 1
        // ① 验证码/滑块优先：出现了就立刻停手（不点、不刷新、不重试）。
        const gate = await detectGate(page, { kind: 'home', waitPlayableMs: 0 })
        if (gate.verificationRequired) {
          return {
            ...qrInfo,
            ok: false,
            reason: 'need-verify',
            loggedIn: false,
            waitedSec: waited(),
            polls,
            url: page.url(),
            说:
              '扫码等待期间页面出现了验证码/滑块，我立刻停手了（没有点它、没有刷新）。' +
              '这个窗口是故意藏在屏幕外的，先停在这里等您处理，处理完再说一次让我重出二维码。',
          }
        }
        // ② 只看 cookie 的**变化**（真机修正）：基线没有→有了 / 基线有→值变了 = 扫码真的完成了；
        //    基线有但没变（过期旧 cookie）= 不命中，继续等。
        const cookieState = await readLoginCookieFingerprints(page)
        if (LOGIN_COOKIE_NAMES.some((name) => cookieState.has(name))) sawLoginCookie = true
        const sessionCookies = changedSessionCookies(baseline, cookieState)
        if (sessionCookies.length) {
          // ③ DOM 只作补充证据（头像可能要等页面自己刷一下），拿不到也不否掉真 cookie。
          const chip = await findUserChip(page)
          const domConfirmed = Boolean(chip)
          return {
            ...qrInfo,
            ok: true,
            loggedIn: true,
            waitedSec: waited(),
            polls,
            cookies: sessionCookies,
            dom: domConfirmed,
            domConfirmed,
            ...(chip ? { domChip: chip } : {}),
            url: page.url(),
            说: domConfirmed
              ? '登录成功，已用上你扫的账号（sessionid 与右上角头像都对上了）。'
              : '登录成功，已用上你扫的账号（sessionid 已到手；页面右上角的头像还没刷新出来，不影响使用）。',
            note: '不用再调 action=status 确认了：这里已经等到确认才返回。',
          }
        }
        // ④ 超时：只等这一步，不指望后续调用接手（二维码早就过期了）。
        const elapsed = Date.now() - startedAt
        if (elapsed >= waitMs) {
          const loginCookies = LOGIN_COOKIE_NAMES.filter((name) => cookieState.has(name))
          // 两种超时要能分清：全程没见过登录 cookie / 见过旧 cookie 但一直没变化。
          const staleNote = sawLoginCookie
            ? '（这台机器上原本就有一条可能已过期的登录 cookie，我没把它当成你扫的结果）'
            : ''
          return {
            ...qrInfo,
            ok: false,
            reason: 'qr-timeout',
            loggedIn: false,
            waitedSec: Number((elapsed / 1000).toFixed(1)),
            polls,
            ...(loginCookies.length ? { cookiesSeen: loginCookies } : {}),
            ...(baselineLoginCookies.length
              ? { baselineLoginCookies, staleLoginCookie: true }
              : {}),
            url: page.url(),
            说: `等了 ${waitCapSec} 秒没等到确认。二维码可能过期了，再说一次让我重出。${staleNote}`,
            note: '二维码文件在 qrFile；需要重出码就再调一次 action=login。',
          }
        }
        // ⑤ 只等，不动页面。
        await page.waitForTimeout(Math.min(pollMs, Math.max(0, waitMs - elapsed)))
      }
    } catch (error) {
      return {
        ...qrInfo,
        ok: false,
        reason: 'qr-wait-failed',
        loggedIn: false,
        waitedSec: waited(),
        polls,
        说: `等待扫码时出错：${error?.message ?? error}。二维码在 qrFile，可以重试 action=login。`,
      }
    }
  }

  // ── 退出登录（换账号用）────────────────────────────────────────────────────
  /**
   * 退出抖音登录态，给「同一个 profile 里换一个新抖音号」用。
   *
   * 为什么不点 DOM 菜单：菜单结构未知、改版就坏。cookie 是登录态的唯一硬证据，
   * 所以只做两件事 —— 清 douyin.com（含子域）的 cookie，再重新加载首页让内存态失效。
   * **其他站的 cookie 一律不动**（QQ、B站…），这是硬约束：只对抖音域调 clearCookies。
   *
   * 返回 `{ok:true, loggedOut:true, cleared, after}`，after 是退出后 loginState() 的
   * 复核结果（正常情况下 loggedIn:false）。
   *
   * 成功判据是**再读一次 context.cookies 确认为空**（真机缺陷 3）：`clearCookies`
   * 带 domain 过滤时内部走 `Storage.setCookies` 把 cookie 的 expires 改成 0，真机上
   * 会被 Chromium 以 `Invalid cookie fields` 整批拒掉 —— 可实际已经清掉了，
   * 于是「清成功 + 收尾报错」。所以：
   *   ① 每个域先试 clearCookies，失败**不中断**，改成逐条精确作废（deleteCookies
   *      或 addCookies expires:0，只带 Chromium 认的字段）；
   *   ② 以「再读为空」判成功，中间所有异常只进 warnings（不吞、不留假成功）；
   *   ③ 仍非空 → `{ok:false, reason:'logout-incomplete', remaining}`。
   */
  async function logout(page) {
    let context = null
    try {
      context = page.context()
    } catch {
      context = null
    }
    if (!context || typeof context.clearCookies !== 'function') {
      return {
        ok: false,
        reason: 'no-context',
        说: '拿不到浏览器上下文，没法清除抖音登录态（没有清任何 cookie）。',
      }
    }

    const warnings = []
    const warn = (stage, error) => {
      const row = { stage, error: String(error?.message ?? error) }
      warnings.push(row)
      logger?.warn?.(`退出抖音：${stage} 失败：${row.error}`)
    }
    const readDouyinCookies = async () => {
      const all = await context.cookies()
      return (Array.isArray(all) ? all : []).filter((cookie) => isDouyinCookieDomain(cookie?.domain))
    }

    let douyinCookies = []
    let cookieReadFailed = false
    try {
      douyinCookies = await readDouyinCookies()
    } catch (error) {
      cookieReadFailed = true
      warn('read', error)
    }
    // clearCookies({domain}) 是精确匹配：已知域 + context 里实际读到的子域逐个清。
    const domains = new Set(DOUYIN_COOKIE_DOMAINS)
    for (const cookie of douyinCookies) domains.add(String(cookie.domain))

    for (const domain of domains) {
      try {
        await context.clearCookies({ domain })
      } catch (error) {
        // 真机形状：整批被 Storage.setCookies 拒掉。不中断，下面逐条兜底。
        warn(`clearCookies(${domain})`, error)
      }
    }

    // 兜底：逐条精确作废（只带 Chromium 认的字段，绕开 Invalid cookie fields）。
    let remaining = []
    try {
      remaining = await readDouyinCookies()
    } catch (error) {
      warn('re-read', error)
      remaining = null
    }
    if (remaining === null) {
      return {
        ok: false,
        reason: 'logout-incomplete',
        说: '清完抖音 cookie 后读不回来，没法确认是否清空（没有假装成功）。其他网站的 cookie 一条都没动。',
        remaining: [],
        confirmFailed: true,
        warnings,
      }
    }
    if (remaining.length) {
      for (const cookie of remaining) {
        try {
          await expireCookie(context, cookie)
        } catch (error) {
          warn(`expire(${cookie?.name ?? '?'})`, error)
        }
      }
      try {
        remaining = await readDouyinCookies()
      } catch (error) {
        warn('re-read-after-expire', error)
        remaining = null
      }
    }

    const stillThere = remaining === null ? 0 : remaining.length
    const cleared = Math.max(0, douyinCookies.length - stillThere)
    if (remaining === null || stillThere > 0) {
      return {
        ok: false,
        reason: 'logout-incomplete',
        说:
          (remaining === null
            ? '清完抖音 cookie 后读不回来，没法确认是否清空（没有假装成功）。'
            : `抖音 cookie 没删干净，还剩 ${stillThere} 条（其他网站的 cookie 一条都没动）。`) +
          (warnings.length ? `中间有 ${warnings.length} 个异常，见 warnings。` : ''),
        cleared,
        remaining: (remaining ?? []).map((cookie) => ({
          name: String(cookie?.name ?? ''),
          domain: String(cookie?.domain ?? ''),
        })),
        ...(remaining === null ? { confirmFailed: true } : {}),
        warnings,
      }
    }

    // 重新加载首页：让页面里的内存态（内存 cookie / 已渲染的登录 UI）失效。
    try {
      await goto(page, 'https://www.douyin.com/')
    } catch (error) {
      warn('reload', error)
    }

    const after = await loginState(page)
    const countNote = cookieReadFailed
      ? 'cookie 条数没读到，按已知抖音域清理'
      : `本次清掉 ${cleared} 条 cookie（只动 douyin.com 及其子域）`
    const 说 = `已退出，抖音 cookie 已清空（需要重新扫码）。${countNote}；QQ、B站等其他网站的登录不受影响。`
    if (after?.loggedIn) {
      return {
        ok: false,
        reason: 'logout-not-effective',
        说: `${说}但重新加载后页面仍显示已登录，请人工看一眼。`,
        cleared,
        after,
        warnings,
      }
    }
    return { ok: true, loggedOut: true, cleared, after, 说, ...(warnings.length ? { warnings } : {}) }
  }

  return { loginState, loginQr, logout, currentPageUrl }
}
