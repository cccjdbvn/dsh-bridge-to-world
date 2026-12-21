// QQ 侧消息递送 · 纯状态机 / 流式 [QQ] 块检测（T-QQ-DELIVERY-20261221）
//
// 不依赖插件其它模块，方便离线单测。
//
// 状态（持久化在 bridge-to-world-state.json 的 `delivery` 字段）：
//   { version, source, pending[], nextId, lastOwnerId, turnActive }
//   source  当前源 S（可为 null）：{ kind:'group', groupId, userId } / { kind:'private', userId }
//           / { kind:'user' }（主人 QQ 私聊）/ { kind:'request', userId }（好友申请通知）
//   pending 已通过进队条件、但当前还不能递进的消息（FIFO）：{ id, source, sourceKey, at, msg } 或
//           { id, source, sourceKey, at, text, request }（申请通知）
//
// 轮次边界（turn/end → takeNextBatch 把最早 pending 源的全部 pending 整批取走）不在这里做——
// 那是 index.js 的接线；这里只提供纯函数。

export const DEFAULT_SUMMON_NAMES = ['小鱼']
export const DEFAULT_LEAVE_TEXT = '主人有事找我，我先过去一下'
export const SUMMON_REMINDER = '主人似乎有事找自己，要不要先去回主人？'
/** 无当前源 / 无目的地时给智能体的固定措辞（验收要求逐字含这句）。 */
export const NO_RECIPIENT_TEXT = '需指定接收对象'

/** 出站方式：只认 'tool'；其它（含旧 'always' / 未知）一律按默认 'marker'。 */
export function normalizeReplyMode(raw) {
  return raw === 'tool' ? 'tool' : 'marker'
}

export function summonNames(list) {
  const arr = (Array.isArray(list) ? list : []).map((x) => String(x ?? '').trim()).filter(Boolean)
  return arr.length ? arr : DEFAULT_SUMMON_NAMES.slice()
}

/** 正文 trim 后「包含任一个称呼」即命中（简单子串，不做归一化）。 */
export function matchesSummon(text, list) {
  const t = String(text ?? '').trim()
  if (t === '') return false
  return summonNames(list).some((name) => t.includes(name))
}

function s(v) {
  return v === undefined || v === null ? '' : String(v)
}

/** 普通入站（message / 戳一戳 → handleInbound）的发信人源。 */
export function sourceOfInbound(msg, ownerIds) {
  const userId = s(msg?.userId).trim()
  if (msg?.groupId) return { kind: 'group', groupId: s(msg.groupId), userId }
  const owners = (Array.isArray(ownerIds) ? ownerIds : []).map((x) => s(x).trim())
  if (owners.includes(userId)) return { kind: 'user', userId }
  return { kind: 'private', userId }
}

/** 好友申请通知：申请人自己的一个源（与普通私聊源分开）。 */
export function requestSourceOf(userId) {
  return { kind: 'request', userId: s(userId).trim() }
}

export function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = s(raw.kind)
  if (kind === 'user') return { kind: 'user', ...(raw.userId ? { userId: s(raw.userId) } : {}) }
  if (kind === 'group') {
    if (!s(raw.groupId)) return null
    return { kind: 'group', groupId: s(raw.groupId), userId: s(raw.userId) }
  }
  if (kind === 'private' || kind === 'request') {
    if (!s(raw.userId)) return null
    return { kind, userId: s(raw.userId) }
  }
  return null
}

export function sourceKeyOf(source) {
  if (!source || typeof source !== 'object') return null
  if (source.kind === 'user') return 'user'
  if (source.kind === 'group') {
    const gid = s(source.groupId)
    if (!gid) return null
    return `group:${gid}:${s(source.userId)}`
  }
  if (source.kind === 'private') return `private:${s(source.userId)}`
  if (source.kind === 'request') return `request:${s(source.userId)}`
  return null
}

export function sameSource(a, b) {
  const ka = sourceKeyOf(a)
  return ka !== null && ka === sourceKeyOf(b)
}

/**
 * 当前源对应的 QQ 目的地（出站默认值 / 暂离话术目的地）。
 * 用户源 → 最近的 owner 私聊；调用方把 lastOwnerId 或 ownerIds[0] 作为 ownerId 传进来。
 */
export function sourceDestination(source, ownerId) {
  if (!source || typeof source !== 'object') return null
  if (source.kind === 'group' && s(source.groupId)) return { kind: 'group', groupId: s(source.groupId) }
  if (source.kind === 'user') {
    const uid = s(ownerId).trim()
    return uid ? { kind: 'private', userId: uid } : null
  }
  if ((source.kind === 'private' || source.kind === 'request') && s(source.userId)) {
    return { kind: 'private', userId: s(source.userId) }
  }
  return null
}

export function createDeliveryState() {
  return { version: 1, source: null, pending: [], nextId: 1, lastOwnerId: null, turnActive: false }
}

function normalizeEntry(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null
  const source = normalizeSource(raw.source)
  const sourceKey = sourceKeyOf(source) ?? (typeof raw.sourceKey === 'string' ? raw.sourceKey : null)
  if (!source || sourceKey === null) return null
  const id = Number.isInteger(raw.id) && raw.id > 0 ? raw.id : fallbackId
  const entry = { id, source, sourceKey, at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : 0 }
  if (raw.msg && typeof raw.msg === 'object') entry.msg = raw.msg
  if (typeof raw.text === 'string') entry.text = raw.text
  if (raw.request && typeof raw.request === 'object') entry.request = raw.request
  return entry
}

/** 旧 state（没有 delivery）→ 新的空状态；已有则逐字段校验/补齐。 */
export function normalizeDeliveryState(raw) {
  const fresh = createDeliveryState()
  if (!raw || typeof raw !== 'object') return fresh
  fresh.source = normalizeSource(raw.source)
  const pending = []
  if (Array.isArray(raw.pending)) {
    for (const item of raw.pending) {
      const entry = normalizeEntry(item, pending.length + 1)
      if (entry) pending.push(entry)
    }
  }
  fresh.pending = pending
  const maxId = pending.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0)
  fresh.nextId = Math.max(Number.isInteger(raw.nextId) ? raw.nextId : 1, maxId + 1)
  fresh.lastOwnerId = raw.lastOwnerId ? s(raw.lastOwnerId) : null
  fresh.turnActive = raw.turnActive === true
  return fresh
}

export function enqueueDelivery(delivery, entry) {
  const id = Number.isInteger(entry.id) && entry.id > 0 ? entry.id : delivery.nextId++
  if (id >= delivery.nextId) delivery.nextId = id + 1
  const source = normalizeSource(entry.source)
  const pendingEntry = {
    ...entry,
    id,
    source,
    sourceKey: sourceKeyOf(source) ?? entry.sourceKey ?? null,
    at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : Date.now(),
  }
  delivery.pending.push(pendingEntry)
  return pendingEntry
}

/**
 * turn/end 后调用：取最早那条 pending 的源 X，把 X 当前的全部 pending 按到达顺序取走，
 * 并把当前源设为 X。没有 pending → 返回 null（S 保持 null）。
 */
export function takeNextBatch(delivery) {
  if (!Array.isArray(delivery.pending) || delivery.pending.length === 0) return null
  const first = delivery.pending.find((p) => sourceKeyOf(p.source) !== null)
  if (!first) {
    delivery.pending = []
    return null
  }
  const key = sourceKeyOf(first.source)
  const items = []
  const rest = []
  for (const p of delivery.pending) {
    if (sourceKeyOf(p.source) === key) items.push(p)
    else rest.push(p)
  }
  delivery.pending = rest
  delivery.source = normalizeSource(first.source)
  return { source: delivery.source, items }
}

/** 把某个源的全部 pending 取走（主人呼唤强制换源时用），不改变当前源外的其它 pending。 */
export function takeAllForSource(delivery, sourceLike) {
  const key = typeof sourceLike === 'string' ? sourceLike : sourceKeyOf(sourceLike)
  if (key === null) return []
  const items = []
  const rest = []
  for (const p of delivery.pending) {
    if (sourceKeyOf(p.source) === key) items.push(p)
    else rest.push(p)
  }
  delivery.pending = rest
  return items
}

/**
 * 流式 [QQ]…[/QQ] 块检测器。
 *
 * - 开标记必须位于行首（允许行首空白）——与 extractQQReply 的既有语法一致。
 * - 只返回「本次 feed 之后新出现完整」的块；同一块（按起始下标）只返回一次。
 * - 相同文本、不同位置的第二个块会正常返回（去重键是起始下标，不是文本）。
 * - reset() 用于新 attempt / revision（重新生成、surface replace）。
 */
export function createQQBlockDetector() {
  let buffer = ''
  const sent = new Set()
  return {
    feed(chunk) {
      const piece = s(chunk)
      if (piece !== '') buffer += piece
      const out = []
      const re = /^[ \t]*\[QQ\]([\s\S]*?)\[\/QQ\]/gim
      let m
      while ((m = re.exec(buffer)) !== null) {
        if (sent.has(m.index)) continue
        sent.add(m.index)
        const text = m[1].trim()
        if (text !== '') out.push({ text })
      }
      return out
    },
    reset() {
      buffer = ''
      sent.clear()
    },
    get text() {
      return buffer
    },
  }
}
