// QQ 好友申请：OneBot request 事件 → 目标会话里的**通知文本**。
//
// 申请通知是合法 QQ 源（申请人自己的源）：轮到它成为当前源时，可按当前源用
// `[QQ]` 块或发送工具回复申请人。同意/拒绝仍不自动进行，由目标会话显式调
// `bridge-qq-contact` 完成；这里不产生任何 QQ action、不自动发送。
// 事件字段（NapCat 4.18.42 已核实）：
//   好友 = { post_type:'request', request_type:'friend', user_id, comment, flag }
//
// 群申请（request_type='group'）已按需求停用：不映射、不通知，只在日志里留一行。
//
// 通知正文固定以 QQ_REQUEST_NOTICE_PREFIX 开头：日志 / 测试 / 旧的通知识别路径
// 靠这个前缀认出「这是一条好友申请通知」。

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
 * OneBot request 事件 → 归一化的申请对象；只认好友申请，其余返回 null。
 * flag 原样保留（空串 = 事件里没带）；**绝不**在这里编造或补一个 flag。
 */
export function mapOneBotRequest(event) {
  if (!event || typeof event !== 'object') return null
  if (event.post_type !== 'request') return null
  const requestType = text(event.request_type)
  if (requestType !== 'friend') return null
  const flag = cut(idText(event.flag), MAX_FLAG_CHARS)
  const comment = cut(event.comment, MAX_COMMENT_CHARS)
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

/**
 * 申请对象 → 注入目标会话的通知正文（纯文本）。
 * 必带：申请类型、来源 QQ、附言、flag；并明确「不会自动同意/拒绝」。
 */
export function renderQQRequestNotice(request) {
  const r = request ?? {}
  const lines = []
  lines.push(`${QQ_REQUEST_NOTICE_PREFIX} 好友申请`)
  lines.push(`来源：QQ ${r.userId || '（事件里没有 QQ 号）'}`)
  lines.push(`附言：${r.comment || '（无）'}`)
  lines.push(`flag：${r.flag || '（事件里没有 flag，无法处理）'}`)
  lines.push('这是申请人自己的 QQ 源：轮到它成为当前源时，可以按当前源用 [QQ] 块或发送工具回复申请人。')
  lines.push('不会自动同意或拒绝，也不会自动发送任何 QQ 消息。')
  lines.push(
    '要处理请显式调用 bridge-qq-contact：' +
      `action=approve-friend 或 reject-friend，flag 必须用上面的值` +
      `${r.userId ? `；同意时带上 userId=${r.userId} 可回读好友列表确认` : ''}；同意可带 remark。`,
  )
  lines.push('同意成功（好友列表回读有此人）后，会把对方 QQ 号自动加进私聊白名单 whitelist。')
  return lines.join('\n')
}
