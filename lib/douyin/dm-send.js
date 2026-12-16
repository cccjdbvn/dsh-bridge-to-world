// 抖音私信发送（2026-12-15 新增）：写闸 + 浏览器外壳，真正的页面流程在 im.js 的 sendDm()。
//
// 和 share.js / actions.js 同一条纪律：
//   gate.duplicate → gate.begin('dm', key) → browser.page() → guard → 打开会话 → 输入 →
//   **只点一次**发送 → 回读新增的匹配消息 → gate.receipt → 成功才 commit → finally release + 关浏览器。
//   失败不重试；点了发送但没回读到 → unknown。
//
// 幂等键：`dm:<会话昵称>:<sha256(正文) 前 12 位>`。同一天同一会话同一句话成功过一次之后，
// 再发同一句是允许的（unique:false，和评论的 key 语义一致）；但如果上次是 failed/unknown，
// 同一个键会被收据挡住，防止自动重发。
import { createHash } from 'node:crypto'
import { sendDm, validateDmSendOptions } from './im.js'

function normalizeThread(value) {
  return String(value ?? '')
    .replace(/\u00a0|\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 私信写闸的幂等键：会话昵称 + 正文哈希。 */
export function dmMessageKey(thread, text) {
  const who = normalizeThread(thread)
  const hash = createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 12)
  return `dm:${who}:${hash}`
}

/**
 * @param {object} deps
 * @param {{page:Function, close:Function}} deps.browser 浏览器控制（共享单例）
 * @param {object} deps.gate createDouyinGate 的返回
 * @param {(page:object, options?:object) => Promise<object|null>} deps.guard 登录/验证守卫
 */
export function createDouyinDmSend({ browser, gate, logger, guard } = {}) {
  if (!browser) throw Error('抖音私信发送缺少浏览器控制')
  if (!gate) throw Error('抖音私信发送缺少写闸')
  if (typeof guard !== 'function') throw Error('抖音私信发送缺少登录/验证守卫')

  /**
   * @param {{thread:string, text:string, exactOnly?:boolean}} options
   * @returns {Promise<object>} 错误形状统一 {ok:false, reason, 说}
   */
  async function send(options = {}) {
    const invalid = validateDmSendOptions(options)
    if (invalid) return invalid
    const thread = normalizeThread(options.thread)
    const text = String(options.text ?? '').trim()
    const exactOnly = options.exactOnly !== false
    const key = dmMessageKey(thread, text)

    // F7 同款：先查重再 begin —— 被收据挡住的调用不消耗额度、不碰浏览器。
    const dup = gate.duplicate(key, { unique: false })
    if (dup) return { ...dup, thread }

    const begin = gate.begin({ kind: 'dm', key, count: 1 })
    if (!begin || begin.ok !== true) return { ...begin, thread }

    try {
      const page = await browser.page()
      const outcome = await sendDm(page, { thread, text, exactOnly }, { guard, logger })
      const status = outcome?.status ?? 'unknown'
      const note = String(outcome?.note ?? '').slice(0, 300)
      return finish(outcome, status, note)
    } catch (error) {
      const message = String(error?.message ?? error)
      logger?.warn?.(`抖音私信发送异常：${String(error?.stack ?? error).slice(0, 1200)}`)
      try {
        gate.receipt({ key, kind: 'dm', text, status: 'unknown', note: `执行里抛异常：${message}`.slice(0, 300) })
      } catch {
        /* 收据写不进去不影响结论 */
      }
      return {
        ok: false,
        reason: 'unknown',
        thread,
        text,
        说: `发私信执行到一半出了异常（${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`,
        receipt: { key, kind: 'dm', status: 'unknown' },
      }
    } finally {
      try {
        begin.release()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
      try {
        await browser.close()
      } catch {
        /* 关不掉就交给空闲回收 */
      }
    }

    function finish(outcome, status, note) {
      try {
        gate.receipt({ key, kind: 'dm', text, status, note })
      } catch (error) {
        logger?.warn?.(`抖音私信收据没写进去：${error?.message ?? error}`)
      }
      if (status === 'ok') {
        try {
          begin.commit?.(1)
        } catch {
          /* 额度记账失败不影响这次动作的结果 */
        }
      }
      return {
        ...(outcome?.result ?? { ok: false, reason: 'unknown', 说: '发私信没有得到结果。' }),
        thread,
        ...(status ? { receipt: { key, kind: 'dm', status } } : {}),
      }
    }
  }

  return { send }
}
