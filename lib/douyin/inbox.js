// 抖音互动消息 / 私信包装：从 lib/douyin/index.js 的 createDouyinRuntime 闭包纯搬运（行为不变）。
// 闭包依赖由 createDouyinRuntime 注入（logger / guard）；两个包装按调用页捕获 guard
// （guard(page, { kind: 'page' })）；只 import ./notices.js 的 readNotices 与 ./im.js 的 readDm，
// 不 import index.js（避免环）。
import { readDm } from './im.js'
import { readNotices } from './notices.js'

export function createInboxActions({ logger, guard }) {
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

  return { notices, dm }
}
