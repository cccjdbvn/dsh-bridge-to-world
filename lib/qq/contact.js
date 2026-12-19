// QQ 联系人管理 + 好友申请处理：`bridge-qq-contact` 的实现（T-20261217-13）。
//
// 5 类写全部先过 QQ 写闸（lib/qq/gate.js）：
//   KILL → 收据查重 → 分池额度/最小间隔 → 全局动作锁 → 一次 OneBot 写 → 回读 → 收据 → 成功才 commit。
// 被闸门拒绝时**零 OneBot 调用**；失败/unknown 不重试（同键收据挡住，只能 ledger reset）。
//
// 群申请（approve-group / reject-group）已按需求移除：桥不再处理群申请。
//
// 回读口径：
//   · delete-friend：get_friend_list 确认目标不在列表才算 verified；
//   · set-remark：get_friend_list 确认 remark 相符才算 verified；
//   · approve-friend：给了 userId 就用 get_friend_list 确认有此人；没给就如实 verified:false；
//   · 拒绝申请 / set-avatar：没有可靠回读 → verified:false（不谎报）。
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

export const QQ_CONTACT_ACTIONS = [
  'approve-friend',
  'reject-friend',
  'delete-friend',
  'set-remark',
  'set-avatar',
  'ledger',
]

/** 写 action（除 ledger 外的 5 个）。 */
export const QQ_WRITE_ACTIONS = QQ_CONTACT_ACTIONS.filter((a) => a !== 'ledger')

/** 头像文件允许的本地根目录（任务书指定的两个）。 */
export const QQ_AVATAR_LOCAL_ROOTS = ['F:\\DSH\\work', 'F:\\download']

const REQUEST_ACTIONS = new Set(['approve-friend', 'reject-friend'])
const KIND_BY_ACTION = {
  'approve-friend': 'request',
  'reject-friend': 'request',
  'delete-friend': 'friendDelete',
  'set-remark': 'remark',
  'set-avatar': 'avatar',
}

function text(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** QQ 号：纯数字 1–12 位、不能是 0（不猜、不补位）。 */
export function isQQNumber(value) {
  const s = text(value)
  return /^\d{1,12}$/.test(s) && Number(s) > 0
}

function isPathUnder(root, file) {
  const rel = relative(resolve(root), resolve(file))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * set-avatar 的 file 校验：
 *   · 只允许 `F:\DSH\work` 或 `F:\download` 下**存在的本地文件**（必须是文件，不是目录）；
 *   · 或 http(s):// URL；
 *   · 其余（base64://、file://、相对路径、越界目录、其它盘）一律拒。
 * @returns {{ok:true, file:string, kind:'local'|'url'} | {ok:false, reason:string, 说:string}}
 */
export function checkQQAvatarFile(file) {
  const raw = text(file)
  if (raw === '') {
    return { ok: false, reason: 'need-file', 说: 'set-avatar 需要 file：F:\\DSH\\work 或 F:\\download 下存在的本地文件，或 http(s):// URL。' }
  }
  if (/^https?:\/\//i.test(raw)) {
    if (/\s/.test(raw)) return { ok: false, reason: 'bad-file', 说: '头像 URL 不能带空白字符。' }
    try {
      const parsed = new URL(raw)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return { ok: true, file: raw, kind: 'url' }
    } catch {
      /* 下面统一报 bad-file */
    }
    return { ok: false, reason: 'bad-file', 说: '不是合法的 http(s) URL。' }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return { ok: false, reason: 'bad-file', 说: 'set-avatar 只接受本地文件（F:\\DSH\\work 或 F:\\download 下）或 http(s):// URL，不接受其它协议。' }
  }
  if (!isAbsolute(raw)) {
    return { ok: false, reason: 'bad-file', 说: '本地路径必须是绝对路径（F:\\DSH\\work 或 F:\\download 下）。' }
  }
  const resolved = resolve(raw)
  const under = QQ_AVATAR_LOCAL_ROOTS.some((root) => isPathUnder(root, resolved))
  if (!under) {
    return { ok: false, reason: 'bad-file', 说: 'set-avatar 只允许 F:\\DSH\\work 或 F:\\download 下的本地文件。' }
  }
  if (!existsSync(resolved)) {
    return { ok: false, reason: 'file-missing', 说: `头像文件不存在：${resolved}` }
  }
  try {
    if (!statSync(resolved).isFile()) {
      return { ok: false, reason: 'bad-file', 说: `头像路径不是文件：${resolved}` }
    }
  } catch (error) {
    return { ok: false, reason: 'bad-file', 说: `读不到头像文件信息：${error?.message ?? error}` }
  }
  return { ok: true, file: resolved, kind: 'local' }
}

/**
 * @param {object} deps
 * @param {(action:string, params:object) => Promise<any>} deps.call OneBot action 调用
 * @param {object} deps.gate createQQGate 的返回
 * @param {() => object} deps.readSettings 插件设置读取器
 * @param {(userId:string) => object} [deps.addWhitelist] 同意好友后加私聊白名单（注入了才生效）
 * @param {(userId:string) => object} [deps.removeWhitelist] 删好友后移出私聊白名单（注入了才生效）
 * @param {{warn?: Function}} [deps.logger]
 */
export function createQQContact({ call, gate, readSettings, addWhitelist, removeWhitelist, logger } = {}) {
  if (typeof call !== 'function') throw Error('QQ 联系人工具缺少 OneBot call')
  if (!gate) throw Error('QQ 联系人工具缺少写闸')

  function settings() {
    try {
      return readSettings?.() ?? {}
    } catch {
      return {}
    }
  }

  function ledger(args = {}) {
    const limit = Number(args?.limit ?? 20)
    const out = {
      ok: true,
      gate: gate.status(),
      receipts: gate.receipts(Number.isFinite(limit) ? limit : 20),
    }
    const resetKey = text(args?.reset)
    if (resetKey !== '') out.reset = gate.resetReceipt(resetKey)
    return out
  }

  /** 参数校验（不合格就不碰闸、不调 OneBot）。返回 {ok:true, ...字段} 或拒绝对象。 */
  function validate(action, args) {
    if (REQUEST_ACTIONS.has(action)) {
      const flag = text(args?.flag)
      if (flag === '') {
        return { ok: false, reason: 'need-flag', 说: '处理好友申请必须带事件里收到的 flag；不能空，也不能猜。' }
      }
      const out = { flag }
      if (action === 'approve-friend') {
        const remark = text(args?.remark)
        if (remark !== '') out.remark = remark
        const userId = text(args?.userId)
        if (userId !== '') {
          if (!isQQNumber(userId)) return { ok: false, reason: 'bad-userId', 说: `userId 应是纯数字 QQ 号：${userId}` }
          out.userId = userId
        }
      }
      if (action === 'reject-friend') {
        // set_friend_add_request 没有 reason 字段（NapCat 4.18.42 已核实）。不硬塞，如实告诉调用方。
        if (text(args?.reason) !== '') out.reasonIgnored = true
      }
      return { ok: true, ...out }
    }

    if (action === 'delete-friend') {
      const userId = text(args?.userId)
      if (userId === '') return { ok: false, reason: 'need-userId', 说: 'delete-friend 必须给 userId（纯数字 QQ 号）。' }
      if (!isQQNumber(userId)) return { ok: false, reason: 'bad-userId', 说: `userId 应是纯数字 QQ 号：${userId}` }
      const owners = (Array.isArray(settings().ownerIds) ? settings().ownerIds : []).map((v) => String(v))
      if (owners.includes(userId)) {
        return { ok: false, reason: 'owner-protected', 说: `QQ ${userId} 在 ownerIds（主人号）里，拒绝删除好友。` }
      }
      return { ok: true, userId }
    }

    if (action === 'set-remark') {
      const userId = text(args?.userId)
      if (userId === '') return { ok: false, reason: 'need-userId', 说: 'set-remark 必须给 userId（纯数字 QQ 号）。' }
      if (!isQQNumber(userId)) return { ok: false, reason: 'bad-userId', 说: `userId 应是纯数字 QQ 号：${userId}` }
      const remark = text(args?.remark)
      if (remark === '') return { ok: false, reason: 'need-remark', 说: 'set-remark 必须给非空的 remark。' }
      return { ok: true, userId, remark }
    }

    if (action === 'set-avatar') {
      const checked = checkQQAvatarFile(args?.file)
      if (!checked.ok) return checked
      return { ok: true, file: checked.file, sourceKind: checked.kind }
    }

    return { ok: false, reason: 'bad-action', 说: `未知 action：${action || '（空）'}；可用：${QQ_CONTACT_ACTIONS.join(' / ')}` }
  }

  function keyOf(action, v) {
    if (REQUEST_ACTIONS.has(action)) return `request:${v.flag}`
    if (action === 'delete-friend') return `delete-friend:${v.userId}`
    if (action === 'set-remark') return `set-remark:${v.userId}`
    if (action === 'set-avatar') return `set-avatar:${v.file}`
    return `${action}:${v.userId ?? v.flag ?? ''}`
  }

  function identityOf(v) {
    const out = {}
    if (v.flag) out.flag = v.flag
    if (v.userId) out.userId = v.userId
    if (v.file) out.file = v.file
    if (v.remark) out.remark = v.remark
    return out
  }

  async function readFriendList() {
    let res
    try {
      res = await call('get_friend_list', {})
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    const list = Array.isArray(res)
      ? res
      : Array.isArray(res?.friends)
        ? res.friends
        : Array.isArray(res?.data)
          ? res.data
          : null
    if (!list) return { ok: false, error: 'get_friend_list 返回不是数组' }
    return { ok: true, friends: list }
  }

  const friendIdOf = (entry) => String(entry?.user_id ?? entry?.userId ?? '')

  /**
   * 同意好友申请成功后的白名单动作。没注入写入器就返回 null（老宿主不报错）。
   * 返回 { ok, added, userId, count?, error? }。
   */
  function applyWhitelist(userId) {
    if (typeof addWhitelist !== 'function') return null
    try {
      const res = addWhitelist(String(userId))
      if (res && typeof res === 'object') return res
      return { ok: true, added: true, userId: String(userId) }
    } catch (error) {
      return { ok: false, added: false, userId: String(userId), error: String(error?.message ?? error) }
    }
  }

  /** 白名单结果 → 追加在“说”后面的人话。 */
  function whitelistSentence(result) {
    if (!result) return ''
    if (result.ok !== true) return `白名单没写进去（${result.error ?? '未知原因'}），要用得手动加。`
    if (result.added === true) return `已把 QQ ${result.userId} 加入私聊白名单（现有 ${result.count} 个）。`
    if (result.already === true) return `QQ ${result.userId} 本来就在私聊白名单里，没重复加。`
    return ''
  }

  /**
   * 删好友成功后的白名单移除。没注入移除器就返回 null（老宿主不报错）。
   * 返回 { ok, removed, userId, count?, error? }。
   */
  function applyWhitelistRemoval(userId) {
    if (typeof removeWhitelist !== 'function') return null
    try {
      const res = removeWhitelist(String(userId))
      if (res && typeof res === 'object') return res
      return { ok: true, removed: true, userId: String(userId) }
    } catch (error) {
      return { ok: false, removed: false, userId: String(userId), error: String(error?.message ?? error) }
    }
  }

  /** 移除结果 → 追加在“说”后面的人话。 */
  function whitelistRemovalSentence(result) {
    if (!result) return ''
    if (result.ok !== true) return `白名单没移除成功（${result.error ?? '未知原因'}），要手动删。`
    if (result.removed === true) return `已把 QQ ${result.userId} 从私聊白名单移除（现有 ${result.count} 个）。`
    if (result.already === true) return `QQ ${result.userId} 本来就不在白名单里，没动。`
    return ''
  }

  /**
   * 真正执行 OneBot 写 + 回读。返回 { ok, status, verified, verifiedReason, reason?, evidence?, 说? }。
   * 抛错 = OneBot 写调用本身失败/不明（由外层统一记收据）。
   */
  async function perform(action, v) {
    if (action === 'approve-friend') {
      const params = { flag: v.flag, approve: true }
      if (v.remark) params.remark = v.remark
      await call('set_friend_add_request', params)
      if (!v.userId) {
        return {
          ok: true,
          status: 'ok',
          verified: false,
          verifiedReason: 'no-userId',
          说: 'set_friend_add_request 已回执成功；没有给 userId，无法回读好友列表，也没法自动加白名单（未验证）。',
        }
      }
      const list = await readFriendList()
      if (!list.ok) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'readback-failed',
          reason: 'readback-failed',
          说: `同意请求已发出，但 get_friend_list 回读失败（${list.error}）；按未验证/unknown 记，不算成功。`,
        }
      }
      const found = list.friends.some((f) => friendIdOf(f) === v.userId)
      if (!found) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'not-in-friend-list',
          reason: 'unverified',
          evidence: { userId: v.userId, friendListCount: list.friends.length, found: false },
          说: '同意请求已发出，但好友列表回读里没有这个 QQ 号；按未验证/unknown 记，不算成功。',
        }
      }
      const whitelist = applyWhitelist(v.userId)
      const tail = whitelistSentence(whitelist)
      return {
        ok: true,
        status: 'ok',
        verified: true,
        verifiedReason: 'friend-list',
        evidence: { userId: v.userId, friendListCount: list.friends.length, found: true },
        ...(whitelist ? { whitelist } : {}),
        说: `已同意好友申请；好友列表回读有此人。${tail}`,
      }
    }

    if (action === 'reject-friend') {
      await call('set_friend_add_request', { flag: v.flag, approve: false })
      return {
        ok: true,
        status: 'ok',
        verified: false,
        verifiedReason: 'no-readback',
        说: 'set_friend_add_request 已回执（拒绝）；拒绝申请没有可靠回读，未验证。',
      }
    }

    if (action === 'delete-friend') {
      const res = await call('delete_friend', { user_id: v.userId })
      if (res && typeof res === 'object' && res.valid === false) {
        return {
          ok: false,
          status: 'failed',
          verified: false,
          verifiedReason: 'delete-refused',
          reason: 'delete-refused',
          evidence: { valid: false, message: res.message ?? null },
          说: `delete_friend 回执说没有删（${res.message ?? 'valid:false'}）；不算成功。`,
        }
      }
      const list = await readFriendList()
      if (!list.ok) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'readback-failed',
          reason: 'readback-failed',
          说: `delete_friend 已回执，但 get_friend_list 回读失败（${list.error}）；按未验证/unknown 记，不算成功。`,
        }
      }
      const still = list.friends.some((f) => friendIdOf(f) === v.userId)
      if (still) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'still-in-friend-list',
          reason: 'unverified',
          evidence: { userId: v.userId, friendListCount: list.friends.length, still: true },
          说: 'delete_friend 已回执，但好友列表回读里还有此人；不算成功，按 unknown 记。',
        }
      }
      const whitelist = applyWhitelistRemoval(v.userId)
      const tail = whitelistRemovalSentence(whitelist)
      return {
        ok: true,
        status: 'ok',
        verified: true,
        verifiedReason: 'friend-list-absent',
        evidence: { userId: v.userId, friendListCount: list.friends.length, still: false },
        ...(whitelist ? { whitelist } : {}),
        说: `已删除好友；好友列表回读确认目标不在列表里。${tail}`,
      }
    }

    if (action === 'set-remark') {
      await call('set_friend_remark', { user_id: v.userId, remark: v.remark })
      const list = await readFriendList()
      if (!list.ok) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'readback-failed',
          reason: 'readback-failed',
          说: `set_friend_remark 已回执，但 get_friend_list 回读失败（${list.error}）；按未验证/unknown 记。`,
        }
      }
      const friend = list.friends.find((f) => friendIdOf(f) === v.userId)
      if (!friend) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'not-in-friend-list',
          reason: 'unverified',
          evidence: { userId: v.userId, friendListCount: list.friends.length, found: false },
          说: 'set_friend_remark 已回执，但好友列表里找不到这个 QQ 号；不算成功。',
        }
      }
      const actual = String(friend.remark ?? '')
      if (actual !== v.remark) {
        return {
          ok: false,
          status: 'unknown',
          verified: false,
          verifiedReason: 'remark-mismatch',
          reason: 'unverified',
          evidence: { userId: v.userId, expected: v.remark, actual, friendListCount: list.friends.length },
          说: `set_friend_remark 已回执，但回读备注是「${actual}」，跟要设的「${v.remark}」不一致；不算成功。`,
        }
      }
      return {
        ok: true,
        status: 'ok',
        verified: true,
        verifiedReason: 'remark-matched',
        evidence: { userId: v.userId, remark: actual, friendListCount: list.friends.length },
        说: '已改好友备注；好友列表回读备注相符。',
      }
    }

    if (action === 'set-avatar') {
      await call('set_qq_avatar', { file: v.file })
      return {
        ok: true,
        status: 'ok',
        verified: false,
        verifiedReason: 'no-readback',
        sourceKind: v.sourceKind ?? (v.file.startsWith('http') ? 'url' : 'local'),
        说: 'set_qq_avatar 已回执；头像没有可靠回读，未验证。',
      }
    }

    return { ok: false, status: 'failed', verified: false, verifiedReason: 'bad-action', reason: 'bad-action', 说: `未知 action：${action}` }
  }

  /** 写动作入口（含 ledger）。 */
  async function contact(args = {}) {
    const action = text(args?.action)
    if (action === 'ledger') return ledger(args)
    if (!QQ_WRITE_ACTIONS.includes(action)) {
      return {
        ok: false,
        action,
        reason: 'bad-action',
        说: `未知 action：${action || '（空）'}；可用：${QQ_CONTACT_ACTIONS.join(' / ')}`,
      }
    }

    // KILL 最先判：只要 KILL 文件在，任何 QQ 写都直接拒（不先做参数校验、不占锁、
    // 不记账、零 OneBot 调用）。这样「停写」永远压过别的理由。
    const pre = typeof gate.preflight === 'function' ? gate.preflight() : null
    if (pre) return { ...pre, action }

    const validated = validate(action, args)
    if (validated.ok === false) return { ...validated, action }

    const kind = KIND_BY_ACTION[action]
    const key = keyOf(action, validated)
    const identity = identityOf(validated)

    // 同键收据（ok / failed / unknown）一律不重放。
    const dup = gate.duplicate(key)
    if (dup) return { ...dup, action, key }
    const begin = gate.begin({ kind, key })
    if (!begin || begin.ok !== true) return { ...begin, action, key }

    try {
      const performed = await perform(action, validated)
      gate.receipt({
        key,
        kind,
        ...identity,
        status: performed.status,
        verified: performed.verified === true,
        note: String(performed.说 ?? '').slice(0, 300),
      })
      if (performed.status === 'ok') {
        try {
          begin.commit?.()
        } catch {
          /* 额度记账失败不影响动作结果 */
        }
      }
      return {
        ok: performed.ok === true,
        action,
        key,
        verified: performed.verified === true,
        verifiedReason: performed.verifiedReason ?? (performed.verified ? 'verified' : 'unverified'),
        ...(performed.ok === false ? { reason: performed.reason ?? 'unverified' } : {}),
        ...(performed.evidence ? { evidence: performed.evidence } : {}),
        ...(performed.sourceKind ? { sourceKind: performed.sourceKind } : {}),
        ...(performed.whitelist ? { whitelist: performed.whitelist } : {}),
        ...(validated.reasonIgnored ? { reasonIgnored: true } : {}),
        ...(performed.说 ? { 说: performed.说 } : {}),
        receipt: { key, kind, status: performed.status },
      }
    } catch (error) {
      const message = String(error?.message ?? error)
      // 连接没建立/明确被 OneBot 拒绝 = failed；超时/断链 = 可能已经发出 = unknown。
      const maybeSent = /timed out|transport closed|transport disposed/i.test(message)
      const status = maybeSent ? 'unknown' : 'failed'
      try {
        gate.receipt({ key, kind, ...identity, status, note: `OneBot 调用失败：${message}`.slice(0, 300) })
      } catch {
        /* 收据写不进去不影响结论 */
      }
      if (status === 'unknown') {
        return {
          ok: false,
          action,
          key,
          verified: false,
          reason: 'unknown',
          说: `QQ 写动作的 OneBot 调用超时/断链（${message}），不确定有没有生效；不会重试，先用 action=ledger 看收据。`,
          receipt: { key, kind, status },
        }
      }
      return {
        ok: false,
        action,
        key,
        verified: false,
        reason: 'onebot-failed',
        说: `OneBot 写调用失败：${message}（不会自动重试；失败收据挡住同键重放）`,
        receipt: { key, kind, status },
      }
    } finally {
      try {
        begin.release?.()
      } catch {
        /* 释放失败下一次 stale 判定会接管 */
      }
    }
  }

  return { contact, ledger }
}
