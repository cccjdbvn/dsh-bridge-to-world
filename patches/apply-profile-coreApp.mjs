#!/usr/bin/env node
// BRIDGE-PARTNER-20261219 · 只给 Lead 在安装阶段用：
// 把 dsh-world-core@0.9.1 的 lib/coreApp.js 换成本次补丁的编译版本（或还原）。
// 只改 dsh-world-core/lib/coreApp.js，只读 lib/archive.js；不会也不能碰 profile 配置 / package.json。
// apply / revert 都是「同目录临时文件 → 读回校验 → rename 替换目录项」，不原地写目标：
// pnpm 的 node_modules 文件是硬链接，原地写会连带改写 pnpm store / 另一个 profile（见 README §5 硬链接说明）。
//
// 用法（在桥仓库根，或任意目录用绝对路径）：
//   node patches/apply-profile-coreApp.mjs --dir "<...>/profiles/desktop/node_modules/dsh-world-core" --check
//   node patches/apply-profile-coreApp.mjs --dir "<同上>" --apply
//   node patches/apply-profile-coreApp.mjs --dir "<同上>" --revert
//
// --apply 只接受 SHA256 = EF4D0943…（0.9.1 原版）；成功后的 SHA256 必须是 F6CDCF38…。
// 改前把原版备份为 lib/coreApp.js.bak-bridge-partner-20261219（已存在则不覆盖）。
// 安装配置（qqNative.ownerQQ）由 Lead 按 README §5 做，本脚本不碰。
// 生效：2026-12-19 本次是改配置触发 HMR 重组合、未重启 DSH 即生效；若 HMR 未启用/重组合未生效，再请用户重启。

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

const ORIGINAL = 'EF4D09437E6362C21CD34DE9C25F82CFB6D6A437E821513DF7E1D5A474057AF0'
const PATCHED = 'F6CDCF3816D1DA11F1DB1F6A818AF75BE07C1656C4BFAEF554C7BA9A9D322D3F'
const BACKUP_NAME = 'coreApp.js.bak-bridge-partner-20261219'

const IMPORT_OLD = 'import { cfcPartnerInput } from "./cfc/partnerInput.js";\n'
const IMPORT_NEW = 'import { cfcPartnerInput } from "./cfc/partnerInput.js";\nimport { speakerIdentity } from "./channelIdentity.js";\n'

const HELPER = "/**\n * BRIDGE-PARTNER-20261219（dsh-world-core 0.9.1 本地补丁）：\n * dsh-bridge-to-world 注入的主人私聊带 `{ kind:'user', bridgeInput:true, identity, sentAt? }`。\n * 只认这个 marker（原生 QQ/微信 identity 没有它，不能重复计数），identity 必须过世界的\n * speakerIdentity 校验；私人聊天与 partnerAccounts 由 life.contact.receive 自己再判。\n * `sentAt` 是 ISO 字符串时转成毫秒；缺失或非法返回 undefined（调用方用入库时间）。\n */\nexport function bridgePartnerInput(source) {\n    if (!source || typeof source !== 'object' || Array.isArray(source))\n        return undefined;\n    const input = source;\n    if (input.kind !== 'user' || input.bridgeInput !== true || !('identity' in input))\n        return undefined;\n    try {\n        const identity = speakerIdentity(input.identity);\n        const sentAt = typeof input.sentAt === 'string' ? Date.parse(input.sentAt) : Number.NaN;\n        return Number.isFinite(sentAt) ? { identity, sentAt } : { identity };\n    }\n    catch {\n        return undefined;\n    }\n}\n"

const HELPER_ANCHOR = '/**\n * Shared digital-life core assembly used by both standalone `dsh-world-core` and full `dsh-world`.\n * Her world runs only after her partner presses start in the world console, and stops when they press stop.\n */\n'

const HOOK_OLD = '            if (directPartnerInput(message.source))\n                life.contact?.receive(undefined, text, Date.now());\n'
const HOOK_NEW = "            if (directPartnerInput(message.source))\n                life.contact?.receive(undefined, text, Date.now());\n            else {\n                // 桥来的主人私聊带 QQ 私人 identity；原生 QQ identity 没有 bridgeInput，不进这里（不重复计数）。\n                const bridged = bridgePartnerInput(message.source);\n                if (bridged)\n                    life.contact?.receive(bridged.identity, text, bridged.sentAt ?? Date.now());\n            }\n"

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase()

/**
 * 先写目标同目录临时文件 → 读回校验 SHA256 → renameSync 替换目标目录项（不原地写目标）。
 * pnpm 的 node_modules 文件是硬链接（pnpm store / 别的 profile 共用同一 inode）：原地 writeFileSync
 * 会连带改写所有硬链接；rename 只换目标这一个目录项，新 inode 与旧 inode 断开，其它链接与 store 不变。
 * 写 / 校验 / rename 任一步失败都会清理临时文件（目标在成功 rename 前保持原样）。
 */
function replaceFileAtomically(target, text, expectedHash) {
  const tmp = join(dirname(target), `.${basename(target)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
    const got = sha256(readFileSync(tmp, 'utf8'))
    if (got !== expectedHash) throw new Error(`临时文件 SHA256 不符：${got} != ${expectedHash}`)
    renameSync(tmp, target)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 临时文件可能不存在，或 rename 成功后已不存在 */ }
    throw error
  }
}

function usage() {
  console.log('用法: node patches/apply-profile-coreApp.mjs --dir "<...>/dsh-world-core" [--check|--apply|--revert]')
  process.exitCode = 2
}

const argv = process.argv.slice(2)
const dirIndex = argv.indexOf('--dir')
if (dirIndex < 0 || !argv[dirIndex + 1]) { usage(); process.exit() }
const mode = argv.includes('--apply') ? '--apply' : argv.includes('--revert') ? '--revert' : '--check'
const dir = resolve(argv[dirIndex + 1])
const libDir = join(dir, 'lib')
const file = join(libDir, 'coreApp.js')
const archiveFile = join(libDir, 'archive.js')

if (!existsSync(file)) {
  console.error(`找不到 ${file}`)
  process.exit(1)
}

function archiveReport() {
  if (!existsSync(archiveFile)) return 'archive.js 缺失（无法确认归档补丁）'
  const text = readFileSync(archiveFile, 'utf8')
  const hasMarker = text.includes('plugin:dsh-bridge-to-world') && text.includes('plugin:dsh-qq-bridge') && text.includes('qqBridge')
  return hasMarker
    ? '本地归档补丁仍在（archive.js 含 qqBridge 放行；本脚本只读它）'
    : '没有找到本地归档补丁标记（请人工确认，本脚本未改 archive.js）'
}

function readState() {
  const text = readFileSync(file, 'utf8')
  const hash = sha256(text)
  return { text, hash, state: hash === ORIGINAL ? 'original' : hash === PATCHED ? 'patched' : 'other' }
}

function report(state) {
  const pkgFile = join(dir, 'package.json')
  let version = '?'
  try { version = JSON.parse(readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, '')).version ?? '?' } catch { /* 只做提示 */ }
  console.log(`dir: ${dir}`)
  console.log(`dsh-world-core version: ${version}`)
  console.log(`lib/coreApp.js SHA256: ${state.hash}  (${state.state})`)
  console.log(`期望：original=${ORIGINAL} / patched=${PATCHED}`)
  console.log(`归档补丁: ${archiveReport()}`)
  if (existsSync(join(libDir, BACKUP_NAME))) console.log(`备份: lib/${BACKUP_NAME} 存在`)
}

const state = readState()

if (mode === '--check') {
  report(state)
  if (state.state === 'other') {
    console.error('coreApp.js 既不是 0.9.1 原版也不是本次补丁版本：不要套用，先核对版本/差异。')
    process.exit(1)
  }
  process.exit(0)
}

if (mode === '--apply') {
  if (state.state === 'patched') {
    report(state)
    console.log('已经是补丁版本，无需重复应用。')
    process.exit(0)
  }
  if (state.state !== 'original') {
    report(state)
    console.error('目标文件不是 0.9.1 原版 SHA256：拒绝应用（避免覆盖别的本地补丁/新版本）。')
    process.exit(1)
  }
  let next = state.text
  if (next.includes('bridgePartnerInput')) throw new Error('原版文件里意外已有 bridgePartnerInput，停止')
  if (!next.includes(IMPORT_OLD)) throw new Error('找不到 import 锚点')
  next = next.replace(IMPORT_OLD, () => IMPORT_NEW)
  if (!next.includes(HELPER_ANCHOR)) throw new Error('找不到 helper 插入锚点')
  next = next.replace(HELPER_ANCHOR, () => HELPER + HELPER_ANCHOR)
  if (!next.includes(HOOK_OLD)) throw new Error('找不到 inbox 钩子锚点')
  next = next.replace(HOOK_OLD, () => HOOK_NEW)
  const nextHash = sha256(next)
  if (nextHash !== PATCHED) throw new Error(`补丁结果 SHA256 不符：${nextHash} != ${PATCHED}`)
  const backup = join(libDir, BACKUP_NAME)
  if (!existsSync(backup)) writeFileSync(backup, state.text, 'utf8')
  replaceFileAtomically(file, next, PATCHED)
  report(readState())
  console.log('已应用。若 profile 的 dsh-world.config 还没有 qqNative.ownerQQ，由 Lead 按 README §5 加上（= 桥 ownerIds），并确认 QQ 开关仍关闭。本次实测由配置改动触发 HMR 重组合、未重启 DSH 即生效；若未生效再请用户重启。')
  process.exit(0)
}

if (mode === '--revert') {
  if (state.state === 'original') {
    report(state)
    console.log('已经是 0.9.1 原版，无需还原。')
    process.exit(0)
  }
  if (state.state !== 'patched') {
    report(state)
    console.error('目标文件不是本次补丁版本：拒绝自动还原（避免覆盖别的改动）。')
    process.exit(1)
  }
  const backup = join(libDir, BACKUP_NAME)
  let restored = ''
  if (existsSync(backup)) {
    const candidate = readFileSync(backup, 'utf8')
    if (sha256(candidate) === ORIGINAL) restored = candidate
  }
  if (!restored) {
    // 没有可用备份时按补丁反向还原（同样做 SHA256 校验）。
    let prev = state.text
    prev = prev.replace(IMPORT_NEW, () => IMPORT_OLD)
    if (!prev.includes(HELPER)) throw new Error('找不到 helper 块，无法反向还原')
    prev = prev.replace(HELPER, () => '')
    prev = prev.replace(HOOK_NEW, () => HOOK_OLD)
    if (sha256(prev) !== ORIGINAL) throw new Error('反向还原后 SHA256 不符，停止写入')
    restored = prev
  }
  replaceFileAtomically(file, restored, ORIGINAL)
  report(readState())
  console.log('已还原为 0.9.1 原版 lib/coreApp.js（备份保留）。')
  process.exit(0)
}
