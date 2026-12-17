// QQ 好友/群申请：OneBot request 事件 → 目标会话里的**通知文本**。
//
// 只是通知：同意/拒绝由目标会话显式调 `bridge-qq-contact` 完成。
// 这里不产生任何 QQ action、不改出站目的地、不把该轮标成 QQ 来源。
// 事件字段（NapCat 4.18.42 已核实）：
//   好友 = { post_type:'request', request_type:'friend', user_id, comment, flag }
//   群   = { post_type:'request', request_type:'group', group_id, user_id, sub_type, comment, flag }
//
// 通知正文固定以 QQ_REQUEST_NOTICE_PREFIX 开头 —— index.js 的会话闸门靠这个前缀
// 认出「这不是一次 QQ 入站消息」，避免把这一轮当成 QQ 唤醒的轮（自动出站）。

export const QQ_REQUEST_NOTICE_PREFIX = '[QQ 申请]'

/** 附言最多保留多少字符（事件字段不可信，别让它把上下文撑爆）。 */
const MAX_COMMENT_CHARS = 500
/** flag 原样保留（工具要用它），但设上限防异常负载。 */
const MAX_FLAG_CHARS = 512

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function idText(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function cut(value, max) {
  const s = text(value)
  const list = [...s]
  if (list.length <= max) return s
  return `${list.slice(0, max).join('')}…（已截断）`
}

/**
 * OneBot request 事件 → 归一化的申请对象；不是 friend/group 申请返回 null。
 * flag 原样保留（空串 = 事件里没带）；**绝不**在这里编造或补一个 flag。
 */
export function mapOneBotRequest(event) {
  if (!event || typeof event !== 'object') return null
  if (event.post_type !== 'request') return null
  const requestType = text(event.request_type)
  if (requestType !== 'friend' && requestType !== 'group') return null
  const flag = cut(idText(event.flag), MAX_FLAG_CHARS)
  const comment = cut(event.comment, MAX_COMMENT_CHARS)
  if (requestType === 'friend') {
    return {
      requestType: 'friend',
      requestLabel: '好友申请',
      userId: idText(event.user_id),
      groupId: '',
      subType: '',
      comment,
      flag,
    }
  }
  return {
    requestType: 'group',
    requestLabel: '群申请',
    userId: idText(event.user_id),
    groupId: idText(event.group_id),
    subType: text(event.sub_type),
    comment,
    flag,
  }
}

/**
 * 申请对象 → 注入目标会话的通知正文（纯文本）。
 * 必带：申请类型、来源（QQ / 群）、附言、flag；并明确「不会自动同意/拒绝」。
 */
export function renderQQRequestNotice(request) {
  const r = request ?? {}
  const lines = []
  if (r.requestType === 'friend') {
    lines.push(`${QQ_REQUEST_NOTICE_PREFIX} 好友申请`)
    lines.push(`来源：QQ ${r.userId || '（事件里没有 QQ 号）'}`)
  } else {
    const subLabel =
      r.subType === 'add' ? '申请加群' : r.subType === 'invite' ? '被邀请入群' : r.subType ? `子类型 ${r.subType}` : ''
    lines.push(`${QQ_REQUEST_NOTICE_PREFIX} 群申请${subLabel ? `（${subLabel}）` : ''}`)
    lines.push(`来源：群 ${r.groupId || '（事件里没有群号）'}；申请人 QQ ${r.userId || '（事件里没有 QQ 号）'}`)
  }
  lines.push(`附言：${r.comment || '（无）'}`)
  lines.push(`flag：${r.flag || '（事件里没有 flag，无法处理）'}`)
  lines.push('这只是通知：不会自动同意或拒绝，也没有把这条当成 QQ 聊天消息（不会自动回复/出站）。')
  if (r.requestType === 'friend') {
    lines.push(
      '要处理请显式调用 bridge-qq-contact：' +
        `action=approve-friend 或 reject-friend，flag 必须用上面的值` +
        `${r.userId ? `；同意时带上 userId=${r.userId} 可回读好友列表确认` : ''}；同意可带 remark。`,
    )
  } else {
    lines.push(
      '要处理请显式调用 bridge-qq-contact：' +
        `action=approve-group 或 reject-group，flag 必须用上面的值；拒绝可带 reason。`,
    )
  }
  return lines.join('\n')
}
