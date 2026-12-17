// QQ 消息历史（只读）：`bridge-qq-history` 的实现。
//
// 只做三件事：参数/白名单校验 → 调 OneBot 的 get_group_msg_history /
// get_friend_msg_history → 把消息格式化成可读条目。
//
// 安全口径（验收单 T-20261217-13）：
//   · 群只允许 groupWhitelist ∪ alwaysWakeGroups ∪ nicknameWakeGroups；
//     私聊只允许 whitelist ∪ ownerIds ∪ alwaysWakeIds；范围外 not-allowed 且零 OneBot 调用；
//   · 只调用这两个**读** action，不碰任何写 action、写闸、收据、额度、桥状态；
//   · 单条正文与整份结果都有上限（超了截断并如实标 truncated / omitted）。
const DEFAULT_COUNT = 20
const MAX_COUNT = 50

/** 单条消息正文最多保留多少字符（含截断标记）。 */
export const QQ_HISTORY_MESSAGE_MAX_CHARS = 500
/** 整份结果正文总预算（含截断标记），超过就丢弃更后面的消息并标 omitted。 */
export const QQ_HISTORY_TOTAL_MAX_CHARS = 6000

const TRUNC_MARK = '…（已截断）'

// 与 index.js 的 SEGMENT_LABELS 同一套口径（历史查询要跟入站占位符长得一样）。
// 不直接 import index.js：lib 不能反过来依赖入口（会成环）。
const SEGMENT_LABELS = {
  face: (d) => (d?.id !== undefined ? `[表情${d.id}]` : '[表情]'),
  mface: (d) => (d?.summary ? `[表情包:${d.summary}]` : '[表情包]'),
  image: '[图片]',
  record: '[语音]',
  video: '[视频]',
  file: (d) => (d?.name ? `[文件:${d.name}]` : '[文件]'),
  json: '[卡片]',
  xml: '[卡片]',
  markdown: '[富文本]',
  forward: '[合并转发]',
  poke: '[戳一戳]',
  shake: '[窗口抖动]',
  location: '[位置]',
  music: '[音乐]',
  contact: '[推荐联系人]',
  reply: undefined,
  rps: undefined,
  dice: undefined,
}

/** 非文本消息段 → 可读占位符（未收录的段返回 '' = 跳过）。 */
export function labelForQQHistorySegment(type, data) {
  const label = SEGMENT_LABELS[type]
  if (label === undefined) return ''
  return typeof label === 'function' ? label(data) : label
}

/** OneBot 历史消息 → 纯文本（数组段 / CQ 码字符串 / raw_message 都认）。 */
export function historyMessageText(raw) {
  const msg = raw ?? {}
  if (Array.isArray(msg.message)) {
    const parts = []
    for (const seg of msg.message) {
      const type = seg?.type
      const data = seg?.data ?? {}
      if (type === 'text') {
        parts.push(String(data.text ?? ''))
        continue
      }
      const label = labelForQQHistorySegment(type, data)
      if (label !== '') parts.push(label)
    }
    return parts.join('')
  }
  if (typeof msg.message === 'string' && msg.message.trim() !== '') {
    return msg.message.replace(/\[CQ:([a-z_]+)(?:,[^\]]*)?\]/g, (_m, key) => labelForQQHistorySegment(key, null) || '').trim()
  }
  if (typeof msg.raw_message === 'string' && msg.raw_message.trim() !== '') {
    return msg.raw_message
      .replace(/\[CQ:([a-z_]+)(?:,[^\]]*)?\]/g, (_m, key) => labelForQQHistorySegment(key, null) || '')
      .trim()
  }
  if (typeof msg.content === 'string') return msg.content
  return ''
}

function chars(text) {
  return [...String(text ?? '')]
}

function boundSingle(text) {
  const list = chars(text)
  if (list.length <= QQ_HISTORY_MESSAGE_MAX_CHARS) return { text: String(text ?? ''), truncated: false }
  const keep = Math.max(0, QQ_HISTORY_MESSAGE_MAX_CHARS - TRUNC_MARK.length)
  return { text: `${list.slice(0, keep).join('')}${TRUNC_MARK}`, truncated: true }
}

function isoTime(rawTime) {
  if (rawTime === undefined || rawTime === null || rawTime === '') return null
  const n = Number(rawTime)
  if (!Number.isFinite(n) || n <= 0) return null
  try {
    return new Date(n < 1e12 ? n * 1000 : n).toISOString()
  } catch {
    return null
  }
}

function formatMessage(raw, index) {
  const msg = raw ?? {}
  const sender = msg.sender?.card || msg.sender?.nickname || msg.sender?.user_id || msg.user_id || null
  const userId = msg.user_id ?? msg.sender?.user_id ?? null
  const messageId = msg.message_id ?? msg.messageId ?? msg.message_seq ?? msg.messageSeq ?? null
  const time = msg.time ?? msg.timestamp ?? null
  const timeIso = isoTime(time)
  const rawText = historyMessageText(msg)
  return {
    index,
    messageId: messageId === null || messageId === undefined ? null : String(messageId),
    sender: sender === null || sender === undefined ? null : String(sender),
    userId: userId === null || userId === undefined ? null : String(userId),
    time: time === null || time === undefined ? null : time,
    ...(timeIso ? { timeIso } : {}),
    text: rawText === '' ? '（无可读内容）' : rawText,
  }
}

/** 把 OneBot 返回的 messages 格式化并有界化。导出便于单测。 */
export function formatQQHistoryMessages(rawMessages) {
  const list = Array.isArray(rawMessages) ? rawMessages : []
  const out = []
  let total = 0
  let singleTruncated = false
  let totalTruncated = false
  let omitted = 0
  for (let i = 0; i < list.length; i++) {
    const formatted = formatMessage(list[i], out.length)
    const bounded = boundSingle(formatted.text)
    if (bounded.truncated) singleTruncated = true
    let text = bounded.text
    const len = chars(text).length
    const remaining = QQ_HISTORY_TOTAL_MAX_CHARS - total
    if (len > remaining) {
      if (out.length === 0 && remaining > 0) {
        text = `${chars(text).slice(0, Math.max(0, remaining - 1)).join('')}…`
        totalTruncated = true
      } else {
        totalTruncated = true
        omitted = list.length - out.length
        break
      }
    }
    out.push({ ...formatted, text })
    total += chars(text).length
  }
  return {
    messages: out,
    truncated: singleTruncated || totalTruncated,
    singleTruncated,
    totalTruncated,
    omitted,
  }
}

function asIdList(value) {
  return (Array.isArray(value) ? value : []).map((v) => String(v ?? '').trim()).filter((v) => v !== '')
}

function historySettings(readSettings) {
  try {
    return readSettings?.() ?? {}
  } catch {
    return {}
  }
}

/**
 * @param {object} deps
 * @param {(action: string, params: object) => Promise<any>} deps.call OneBot action 调用
 * @param {() => boolean} [deps.isOpen] 传输是否已连接
 * @param {() => object} deps.readSettings 插件设置读取器
 * @param {{warn?: Function}} [deps.logger]
 */
export function createQQHistory({ call, isOpen, readSettings, logger } = {}) {
  if (typeof call !== 'function') throw Error('QQ 消息历史缺少 OneBot call')

  /**
   * @param {{groupId?: string, userId?: string, count?: number, messageSeq?: string}} args
   */
  async function history(args = {}) {
    const groupId = String(args?.groupId ?? '').trim()
    const userId = String(args?.userId ?? '').trim()
    if (groupId === '' && userId === '') {
      return { ok: false, reason: 'need-target', 说: '要给 groupId 或 userId 其中一个（只读消息历史）。' }
    }
    if (groupId !== '' && userId !== '') {
      return { ok: false, reason: 'both-targets', 说: 'groupId 与 userId 二选一，不能同时给。' }
    }

    const rawCount = args?.count === undefined || args?.count === null || args?.count === '' ? DEFAULT_COUNT : Number(args.count)
    if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > MAX_COUNT) {
      return {
        ok: false,
        reason: 'bad-count',
        说: `count 只支持 1–${MAX_COUNT} 的整数（默认 ${DEFAULT_COUNT}）；收到：${String(args?.count)}`,
      }
    }

    const s = historySettings(readSettings)
    if (groupId !== '') {
      const allowed = new Set([
        ...asIdList(s.groupWhitelist),
        ...asIdList(s.alwaysWakeGroups),
        ...asIdList(s.nicknameWakeGroups),
      ])
      if (!allowed.has(groupId)) {
        return {
          ok: false,
          reason: 'not-allowed',
          kind: 'group',
          target: groupId,
          说: `群 ${groupId} 不在允许读历史的名单里（groupWhitelist / alwaysWakeGroups / nicknameWakeGroups）；没有调 OneBot。`,
        }
      }
    } else {
      const allowed = new Set([...asIdList(s.whitelist), ...asIdList(s.ownerIds), ...asIdList(s.alwaysWakeIds)])
      if (!allowed.has(userId)) {
        return {
          ok: false,
          reason: 'not-allowed',
          kind: 'private',
          target: userId,
          说: `QQ ${userId} 不在允许读历史的名单里（whitelist / ownerIds / alwaysWakeIds）；没有调 OneBot。`,
        }
      }
    }

    if (typeof isOpen === 'function' && !isOpen()) {
      return { ok: false, reason: 'not-connected', 说: 'OneBot 还没连上，读不到消息历史。' }
    }

    const messageSeq = String(args?.messageSeq ?? '').trim()
    const params = groupId !== ''
      ? { group_id: groupId, count: rawCount, ...(messageSeq !== '' ? { message_seq: messageSeq } : {}) }
      : { user_id: userId, count: rawCount, ...(messageSeq !== '' ? { message_seq: messageSeq } : {}) }
    const action = groupId !== '' ? 'get_group_msg_history' : 'get_friend_msg_history'
    const kind = groupId !== '' ? 'group' : 'private'
    const target = groupId !== '' ? groupId : userId

    let res
    try {
      res = await call(action, params)
    } catch (error) {
      logger?.warn?.(`QQ 消息历史查询失败（${action}）：${error?.message ?? error}`)
      return {
        ok: false,
        reason: 'onebot-failed',
        kind,
        target,
        action,
        说: `OneBot 查询失败：${String(error?.message ?? error)}`,
      }
    }

    const rawMessages = Array.isArray(res?.messages) ? res.messages : Array.isArray(res) ? res : null
    if (!rawMessages) {
      return {
        ok: false,
        reason: 'bad-response',
        kind,
        target,
        action,
        说: 'OneBot 返回里没有 messages 数组，读不到就是读不到（不当成空历史）。',
      }
    }

    const formatted = formatQQHistoryMessages(rawMessages)
    return {
      ok: true,
      kind,
      target,
      action,
      requestedCount: rawCount,
      ...(messageSeq !== '' ? { messageSeq } : {}),
      count: formatted.messages.length,
      ...(formatted.truncated ? { truncated: true } : { truncated: false }),
      ...(formatted.omitted > 0 ? { omitted: formatted.omitted } : {}),
      messages: formatted.messages,
    }
  }

  return { history }
}
