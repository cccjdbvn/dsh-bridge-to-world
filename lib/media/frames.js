// 视频抽帧：打开一个视频页，把播放器里的画面按时间点截下来。
//
// 用浏览器截图而不是解析视频流：B站有 dash + 防盗链 + 登录校验，直接下流容易碎；
// 而浏览器已经把画面解码好了，截元素就是「她能看到的那一帧」。
// 注意：截的是播放器的渲染结果，暂停/黑屏时截到的就是黑的，所以每帧先等 seeked。
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

export function createFrameCapture({ browser, logger, dir } = {}) {
  if (!browser) throw Error('抽帧缺少浏览器控制')
  if (!dir) throw Error('抽帧缺少截图目录')

  /**
   * @param {string} url 视频页地址
   * @param {{ times?: number[], seconds?: number[], waitSelector?: string, prefix?: string, maxFrames?: number, verifySeek?: boolean }} options
   *        times：0–1 之间的时间比例（默认取开头、中间、结尾附近各一帧）
   *        seconds：绝对秒数（她主动点名要看哪几秒时用），优先级高于 times
   *        每秒最多一帧：相邻时间点不足 1 秒的会被丢掉，免得同一瞬间截出几张一样的图。
   *        verifySeek（默认 false）：抖音那类「有元素、没画面」的播放器专用。
   *        先 play 一下再 pause 让首帧解出来，seek 后等 readyState >= 2，最多重试 2 次。
   *        B 站不需要（它 seek 后画面就绪），所以默认关，行为与以前完全一致。
   */
  async function capture(
    url,
    {
      times = [0.15, 0.5, 0.85],
      seconds,
      waitSelector = 'video',
      prefix = 'video',
      maxFrames = 6,
      verifySeek = false,
    } = {},
  ) {
    const p = await browser.page()
    await p.goto(String(url), { waitUntil: 'domcontentloaded', timeout: 45000 })
    await p.waitForSelector(waitSelector, { timeout: 20000 }).catch(() => {
      throw Error('视频播放器没有出现在页面上（可能要登录或页面结构变了）')
    })

    // 等元数据：duration 出来才能按比例算时间点。
    let duration = 0
    for (let attempt = 0; attempt < 20; attempt++) {
      duration = await p
        .evaluate((selector) => {
          const video = document.querySelector(selector)
          if (!video) return 0
          return Number.isFinite(video.duration) && video.duration > 1 ? video.duration : 0
        }, waitSelector)
        .catch(() => 0)
      if (duration > 1) break
      await p.waitForTimeout(500)
    }
    if (!duration) {
      logger?.warn?.('视频时长没取到，抽帧可能失败')
      duration = 0
    }

    mkdirSync(dir, { recursive: true })
    const stamp = Date.now()
    const frames = []
    // 目标时间点：主动抽帧给的是绝对秒数，默认递送给的是比例。
    let targets = Array.isArray(seconds) && seconds.length
      ? seconds.map(Number).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b)
      : times.map((ratio) => (duration ? duration * ratio : 0))
    if (duration > 0) targets = targets.filter((t) => t <= duration - 0.3)
    // 每秒最多一帧：相邻不足 1 秒的丢掉，免得同一瞬间截出几张一样的。
    const picked = []
    for (const target of targets) {
      if (!picked.length || target - picked[picked.length - 1] >= 1) picked.push(target)
    }
    for (const at of picked.slice(0, Math.max(1, maxFrames))) {
      try {
        await p.evaluate(
          async ({ selector, seconds, verify }) => {
            const video = document.querySelector(selector)
            if (!video) return
            // verify：先播一下再暂停，让解码器把首帧画出来（抖音常见「有元素没画面」）。
            if (verify) {
              const wasMuted = video.muted
              try {
                video.muted = true
                const playing = video.play()
                if (playing && typeof playing.catch === 'function') playing.catch(() => {})
              } catch {
                /* 自动播放被拦就算了，下面照常 seek */
              }
              await new Promise((resolve) => setTimeout(resolve, 120))
              try {
                video.pause()
              } catch {
                /* 暂停失败不影响截帧 */
              }
              try {
                video.muted = wasMuted
              } catch {
                /* 忽略 */
              }
            } else {
              try {
                video.pause()
              } catch {
                /* 暂停失败不影响截帧 */
              }
            }
            if (!seconds) return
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
                video.currentTime = seconds
              } catch {
                finish()
              }
            })
            // verify：seeked 之后不一定已经画出可截的帧（readyState 1 = HAVE_METADATA），
            // 最多再等 2 次 × 300ms；仍然不到就照截（外层还会按文件大小判疑似黑屏）。
            if (verify) {
              for (let attempt = 0; attempt < 2 && video.readyState < 2; attempt++) {
                await new Promise((resolve) => setTimeout(resolve, 300))
              }
            }
          },
          { selector: waitSelector, seconds: at, verify: verifySeek },
        )
        await p.waitForTimeout(400)
        const file = join(dir, `${prefix}-${stamp}-${Math.round(at)}s.png`)
        await p.locator(waitSelector).first().screenshot({ path: file })
        frames.push({ at: Math.round(at), file })
      } catch (error) {
        logger?.warn?.(`抽帧失败（${Math.round(at)} 秒）：${error?.message ?? error}`)
      }
    }
    return { duration: Math.round(duration), frames }
  }

  return { capture }
}
