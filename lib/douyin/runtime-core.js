// 抖音共享 runtime helper：导航 / 可见元素 / 登录头像 / 登录墙判定 / 守卫。
// 从 index.js 的 createDouyinRuntime 闭包纯搬出来（行为不变）；login / watch / search 等共用。
import { GATE, LOGIN } from './selectors.js'
import { probeGateInPage } from './page-reads.js'
import { USER_CHIP_MAX_Y } from './login-support.js'

/** 创建共享 runtime helper：工厂注入 logger，其余依赖直接 import。 */
export function createRuntimeCore({ logger } = {}) {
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

  return { goto, firstVisible, findUserChip, detectGate, gateRefusal, guard }
}
