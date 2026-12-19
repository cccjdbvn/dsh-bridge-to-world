#!/usr/bin/env node
// BRIDGE-PARTNER-20261219 · apply-profile-coreApp.mjs 的硬链接安全自测（只在系统临时目录跑，不碰真实 profile）。
//
// 用法：
//   node patches/selftest-hardlink.mjs --original "<0.9.1 原版 lib/coreApp.js 的副本>"
// 原版副本可来自：profile 的 lib/coreApp.js.bak-bridge-partner-20261219（EF4D0943…），
// 或 F:\DSH\work\bridge-partner-input\evidence-impl\coreApp.orig.js。
//
// 自测给同一份原版内容建 3 条硬链接（模拟 pnpm store / 另一个 profile / 本次目标 profile 的 coreApp.js），
// 然后只对 target 跑 --check → --apply → --check → --revert → --check，断言：
//   apply  后 target=F6CDCF38…，另外两条链接（other profile / store）仍是 EF4D0943…，inode 与 target 分叉；
//   revert 后 target=EF4D0943…，其它两条仍 EF4D0943…，target 仍是独立目录项（inode 与其它链接不同）。
// 全程在 mkdtempSync 临时目录，finally 里清理并确认已删除。

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ORIGINAL = 'EF4D09437E6362C21CD34DE9C25F82CFB6D6A437E821513DF7E1D5A474057AF0'
const PATCHED = 'F6CDCF3816D1DA11F1DB1F6A818AF75BE07C1656C4BFAEF554C7BA9A9D322D3F'
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase()

const argv = process.argv.slice(2)
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
const originalArg = arg('--original')
if (!originalArg) {
  console.error('用法: node patches/selftest-hardlink.mjs --original "<0.9.1 原版 lib/coreApp.js 的副本>"')
  process.exit(2)
}
const originalText = readFileSync(resolve(originalArg), 'utf8')
assert.equal(sha256(originalText), ORIGINAL, '--original 必须是 0.9.1 原版 coreApp.js（EF4D0943…）')
const script = resolve(arg('--script') ?? join(fileURLToPath(new URL('.', import.meta.url)), 'apply-profile-coreApp.mjs'))

const root = mkdtempSync(join(tmpdir(), 'bridge-partner-hardlink-'))
console.log(`temp root: ${root}`)
try {
  const storeDir = join(root, 'store')
  const otherDir = join(root, 'other-profile')
  const targetDir = join(root, 'target-profile')
  const targetLib = join(targetDir, 'lib')
  for (const dir of [storeDir, otherDir, targetLib]) mkdirSync(dir, { recursive: true })

  const storeFile = join(storeDir, 'coreApp.js')
  const otherLink = join(otherDir, 'coreApp.js')
  const target = join(targetLib, 'coreApp.js')
  writeFileSync(storeFile, originalText, 'utf8')
  linkSync(storeFile, otherLink)
  linkSync(storeFile, target) // 目标与 store / 另一个 profile 共享同一个 inode
  // 脚本只读 archive.js 检查标记；package.json 仅供报告版本号。
  writeFileSync(join(targetLib, 'archive.js'), '// selftest: plugin:dsh-bridge-to-world plugin:dsh-qq-bridge qqBridge\n')
  writeFileSync(join(targetDir, 'package.json'), JSON.stringify({ name: 'dsh-world-core', version: '0.9.1' }))

  const fileState = (path) => {
    const stat = statSync(path, { bigint: true })
    return { sha256: sha256(readFileSync(path, 'utf8')), ino: stat.ino.toString(), nlink: stat.nlink.toString() }
  }
  const snapshot = () => ({ target: fileState(target), otherProfile: fileState(otherLink), store: fileState(storeFile) })
  const show = (label, value) => console.log(`${label}: ${JSON.stringify(value)}`)
  const tempLeftovers = () => readdirSync(targetLib).filter((name) => name.includes('.tmp-'))
  const run = (flag) => {
    const out = execFileSync(process.execPath, [script, '--dir', targetDir, flag], { encoding: 'utf8' })
    console.log(`$ node apply-profile-coreApp.mjs --dir <temp-target-profile> ${flag}\n${out.trimEnd()}`)
    return out
  }
  const short = (value) => value.slice(0, 8)

  const initial = snapshot()
  show('initial', initial)
  assert.equal(initial.target.sha256, ORIGINAL)
  assert.equal(initial.otherProfile.sha256, ORIGINAL)
  assert.equal(initial.store.sha256, ORIGINAL)
  assert.equal(initial.target.ino, initial.store.ino, '初始三条路径应共享一个 inode')
  assert.equal(initial.otherProfile.ino, initial.store.ino)
  assert.equal(initial.target.nlink, '3', '初始 nlink 应为 3')

  run('--check')
  run('--apply')

  const afterApply = snapshot()
  show('after apply', afterApply)
  assert.equal(afterApply.target.sha256, PATCHED, 'apply 后 target 应是 F6CD…')
  assert.equal(afterApply.otherProfile.sha256, ORIGINAL, 'apply 不得改写另一个硬链接（仍 EF4D…）')
  assert.equal(afterApply.store.sha256, ORIGINAL, 'apply 不得改写 store 硬链接（仍 EF4D…）')
  assert.notEqual(afterApply.target.ino, afterApply.store.ino, 'apply 后 target 应换成新的 inode（硬链接断开）')
  assert.equal(afterApply.otherProfile.ino, afterApply.store.ino, '另外两条链接应仍共享原 inode')
  assert.equal(afterApply.target.nlink, '1', 'apply 后 target nlink 应为 1')
  assert.equal(afterApply.otherProfile.nlink, '2', 'apply 后其它两条链接 nlink 应为 2')
  assert.deepEqual(tempLeftovers(), [], 'apply 后不应残留临时文件')
  assert.ok(existsSync(join(targetLib, 'coreApp.js.bak-bridge-partner-20261219')))
  assert.equal(sha256(readFileSync(join(targetLib, 'coreApp.js.bak-bridge-partner-20261219'), 'utf8')), ORIGINAL, '备份应为原版')

  run('--check')
  run('--revert')

  const afterRevert = snapshot()
  show('after revert', afterRevert)
  assert.equal(afterRevert.target.sha256, ORIGINAL, 'revert 后 target 应回到 EF4D…')
  assert.equal(afterRevert.otherProfile.sha256, ORIGINAL, 'revert 不得改写另一个硬链接（仍 EF4D…）')
  assert.equal(afterRevert.store.sha256, ORIGINAL, 'revert 不得改写 store 硬链接（仍 EF4D…）')
  assert.notEqual(afterRevert.target.ino, afterRevert.store.ino, 'revert 也应原子替换目录项，不回到共享 inode')
  assert.equal(afterRevert.target.nlink, '1')
  assert.equal(afterRevert.otherProfile.nlink, '2')
  assert.deepEqual(tempLeftovers(), [], 'revert 后不应残留临时文件')

  run('--check')
  console.log(`HARDLINK SELFTEST PASS (initial=${short(initial.target.sha256)} / apply=${short(afterApply.target.sha256)} / revert=${short(afterRevert.target.sha256)})`)
} finally {
  rmSync(root, { recursive: true, force: true })
  console.log(`cleanup: removed temp dir ${root} (exists=${existsSync(root)})`)
}
