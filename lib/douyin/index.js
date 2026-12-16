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
import { readDm } from './im.js'
import { readNotices } from './notices.js'

import { createCommentsActions } from './comments.js'
import { createLoginActions } from './login.js'
import { createReadActions } from './reads.js'
import { createRuntimeCore } from './runtime-core.js'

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

  // 共享导航/守卫 helper 搬去 ./runtime-core.js（工厂注入 logger）；login 等 feature 照旧从这里取。
  const { goto, firstVisible, findUserChip, detectGate, gateRefusal, guard } = createRuntimeCore({ logger })

  // 登录态 / 二维码 / 退出登录搬去 ./login.js（工厂注入闭包依赖）；status/login/logout 照旧从这里返回。
  const { loginState, loginQr, logout, currentPageUrl } = createLoginActions({
    logger,
    shotsDir,
    goto,
    firstVisible,
    findUserChip,
    detectGate,
  })

  // 观看 / 详情 / 搜索运行时搬去 ./reads.js（工厂注入闭包依赖）；watch/detail/search 照旧从这里返回。
  const { watch, detail, search } = createReadActions({
    browser,
    logger,
    shotsDir,
    goto,
    detectGate,
    gateRefusal,
    currentPageUrl,
    clamp,
  })

  // 评论按需扩展（S-07）搬去 ./comments.js（工厂注入闭包依赖）；comments 照旧从这里返回。
  const { comments } = createCommentsActions({
    browser,
    logger,
    goto,
    firstVisible,
    detectGate,
    gateRefusal,
    clamp,
  })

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
