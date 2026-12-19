# dsh-world-core 0.9.1 本地补丁：桥来的 QQ 主人私聊 → `life.contact.receive`

任务：`BRIDGE-PARTNER-20261219`（方案 5）· 2026-12-19 · 状态：实现者自测绿、独立验证 PASS；**已于 2026-12-19 19:22 由 Lead 安装到 desktop profile（`coreApp.js` = `F6CDCF38…`），未重启 DSH、经 HMR 重组合生效**。下面保留源码树重放（§4）、从原版起的安装步骤（§5）与回滚方法；本文档按 verifier 报告 §8 做过措辞订正（不改行为/测试）。

本目录是给 `dsh-world@0.9.1` / `dsh-world-core@0.9.1` 的一件小补丁的完整说明，全部 diff 只碰 `coreApp` 的 3 个文件，不含整份 dsh-world 源文件。补丁的**桥侧**改动（`index.js` 等）在同一仓库其他文件里。

## 1. 为什么需要它

桥把 QQ 主人私聊注入家会话时，现在用世界认得的伴侣输入 source：

```js
{
  kind: 'user',
  bridgeInput: true,
  sentAt: '2026-12-19T01:02:03.000Z',       // 有 QQ 消息时间才带
  identity: { channel: 'qq', accountId: '<机器人QQ>', conversationType: 'private',
              conversationId: '<主人QQ>', speakerId: 'qq:<主人QQ>', speakerName: '...' },
}
```

世界 0.9.1 的 `agent/inbox/inserted` 只对 `directPartnerInput(source)`（无 identity 的 `kind:'user'`）调
`life.contact.receive`；带 identity 的 `kind:'user'` 虽然会被 `cfcPartnerInput` 认成伴侣输入（VA-CfC 的
`chat` 观察已经能发生），但**不会**更新 `life.contact` 的联系计时。本补丁在同一个钩子里加：

```ts
if (directPartnerInput(message.source)) life.contact?.receive(undefined, text, Date.now());
else {
  const bridged = bridgePartnerInput(message.source);          // 新增的纯函数
  if (bridged) life.contact?.receive(bridged.identity, text, bridged.sentAt ?? Date.now());
}
```

`bridgePartnerInput` 只认 `kind === 'user' && bridgeInput === true && 'identity' in source`，并用世界的
`speakerIdentity()` 校验 identity（不合法就返回 `undefined`，不抛错），`sentAt` 是合法 ISO 字符串时转成 ms，
否则不返回 `sentAt`。**私人聊天 + `partnerAccounts` 校验仍由 `life.contact.receive` 自己完成**：
`speakerId` 不在 `partnerAccounts`（`partnerAccounts` = `qq:<qqNative.ownerQQ>` ∪ `wechat:<wechatPartner>`）
或 `conversationType !== 'private'` 的消息不会进联系状态。

- 原生 QQ / 微信通道的 `contact.receive(identity, ...)` 调用**没有改**；它们的 identity 没有 `bridgeInput`，
  不会进这个新分支（不重复计数）。
- 旧 `directPartnerInput`（DSH 输入框 / 本地 HTTP 桥）分支保持不变。
- 归档：本补丁不碰 `lib/archive.js`。当前 profile 的 `lib/archive.js` 有 2026-12-12 的本地补丁
  （放行 `plugin:dsh-bridge-to-world` / `plugin:dsh-qq-bridge` 来源归档），**必须保留**；见 §5。

## 2. 目标版本与文件 SHA256

目标：`dsh-world@0.9.1` / `dsh-world-core@0.9.1`（DSH 0.3.0-rc.2，profile `desktop`）。
当前世界源码：`F:\download\dsh-world-main`；当前 profile 包：`F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core`。

| 文件 | 原版 SHA256（0.9.1） | 补丁后 SHA256 | 说明 |
|---|---|---|---|
| `packages/core/src/coreApp.ts` | `71F54324128A4B3942630119EFA72BD2FA8BE2AC69F1EC6BA15773EF117E188A`（42730 B） | `0CF7CA3D30D918B60BAA2A253BA11672B1870786D7BA17E7173EE9B1E147AA8E`（44308 B） | 实现者已改并 `npm run typecheck` |
| `packages/core/lib/coreApp.js` | `EF4D09437E6362C21CD34DE9C25F82CFB6D6A437E821513DF7E1D5A474057AF0`（41854 B） | `F6CDCF3816D1DA11F1DB1F6A818AF75BE07C1656C4BFAEF554C7BA9A9D322D3F`（43367 B） | `npm run build -w packages/core` 产物；**desktop profile 已于 2026-12-19 19:22 安装为同哈希 `F6CDCF38…`**，原版备份 `lib/coreApp.js.bak-bridge-partner-20261219` = `EF4D0943…` |
| `packages/core/lib/coreApp.d.ts` | `1D6AD493C10CB8462DC27F0456A463EAACD4351B3CDDBD681759E580DCCF1481` | `7BAFBD9EC08226B7F654153726C41C2639676BAFB93A3DD9034EEDDD0A5B3650` | 只多了 `bridgePartnerInput` 声明 |
| `lib/archive.js`（profile 本地归档补丁） | 0.9.1 原版：`A6F8712EF1597C2F1A38CE2950F9E95BF332FE3AF21594BC1F7336B8547857AA` | profile 现状：`9D151372E7F027855D8BFC6519EA8619A4E901E70BD433AAFC284B92E4485879` | **本补丁不碰它**；安装前后都应保持 `9D151372…` |

重新生成 diff 的脚本和验证记录在 `F:\DSH\work\bridge-partner-input\evidence-impl\`（不随仓库提交）。

## 3. 文件清单

- `dsh-world-core-0.9.1-coreApp.src.patch`：`packages/core/src/coreApp.ts` 的 unified diff（3 处：import、新增 helper、inbox 钩子）。
- `dsh-world-core-0.9.1-coreApp.lib.patch`：`packages/core/lib/coreApp.js` 的 unified diff。
- `dsh-world-core-0.9.1-coreApp.dts.patch`：`packages/core/lib/coreApp.d.ts` 的 diff（类型声明，供源码构建对照）。
- `apply-profile-coreApp.mjs`：把**编译后的** `lib/coreApp.js` 应用到 profile（或 `--check` / `--revert`）的小脚本；
  不碰配置、`package.json`、`archive.js`；apply / revert 用同目录临时文件 + `renameSync` 替换目录项（硬链接安全，见 §5 末尾）。
- `selftest-hardlink.mjs`：只在系统临时目录里给原版 coreApp 建 3 条硬链接（模拟 store / 另一个 profile / 目标）并跑
  `--check → --apply → --check → --revert → --check` 的自测；用法 `node patches/selftest-hardlink.mjs --original "<0.9.1 原版 coreApp.js 副本>"`。

三份 patch 都用 `git diff --no-index` 生成；在本机 `core.autocrlf=true` 下 `git apply` 会把 LF 写成 CRLF 导致哈希对不上，
所以**应用时必须 `git -c core.autocrlf=false apply`**（已实测：原版文件应用三份 patch 后 SHA256 正好等于上表补丁后值）。

## 4. 在源码树上重放（`F:\download\dsh-world-main`，实现者已做）

```powershell
cd F:\download\dsh-world-main
# 先确认原版哈希（若源码已被改/升级，不要盲打；先看 §7）
(Get-FileHash -Algorithm SHA256 .\packages\core\src\coreApp.ts).Hash   # 71F54324…

git -c core.autocrlf=false apply "F:\DSH\work\plugins\dsh-bridge-to-world\patches\dsh-world-core-0.9.1-coreApp.src.patch"
npm run build -w packages/core        # 会重建 packages/core/lib；本次只变 coreApp.js / coreApp.d.ts 两个文件
npm run typecheck                     # build:core + 根 tsc --noEmit；exit 0
```

还原：`git -c core.autocrlf=false apply -R "…\dsh-world-core-0.9.1-coreApp.src.patch"` 再 build。
（源码树没有 git 仓库；`git apply` 可对普通目录工作，本机已验证。）

## 5. desktop profile：当前已安装状态、安装步骤与回滚

目标目录：`F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core`。

**当前状态（2026-12-19 19:22 起，已安装并经独立校验；只读核对）**：

- `lib/coreApp.js` = `F6CDCF38…`（patched）；原版备份 `lib/coreApp.js.bak-bridge-partner-20261219` = `EF4D0943…`；包版本 0.9.1。
- `lib/archive.js` = `9D151372E7F027855D8BFC6519EA8619A4E901E70BD433AAFC284B92E4485879`（未被本补丁碰；`qqBridge` 行仍在）。
- `cordis.patch.yml` 的 dsh-world `config` 下已有 `qqNative.ownerQQ: '3538115602'`（:86-89）；备份 `F:\DSH\.dsh\profiles\desktop\cordis.patch.yml.bak-20261219-bridge-ownerQQ` = `346ECA76…`（改前原版），当前 cordis 文件 SHA256 `135E50C1…1A6C`。
- `F:\DSH\.dsh\worlds\lian\world.json` **没有 `qqEnabled` 键**（默认 false）；原生 QQ 保持关闭。
- **没有重启 DSH**：PID 15340 自 18:53:26 一直存活。19:22:25 改配置触发重组合；桥 transport 的 `connectedAt`=1797679349448（19:22:29，`state=open`、`selfId=3760265761`、`reconnects=0`），world 状态 19:22:27–28 更新（archive.sqlite / cfc state）。19:30:07 主人号真实 QQ 私聊进来、19:30:12 回复发出；`life.json` 的 `partnerContact.incoming['qq:3538115602']` 的 `at=1797679807000`、`unansweredPings=0`。证据见 `F:\DSH\work\bridge-partner-input\evidence-install\INSTALL-EVIDENCE.md` 与 `evidence-verify\`。

下面的第 1–3 步是从 0.9.1 原版开始的操作记录（也用于升级后重装）；**当前已安装，直接再跑 `--apply` 会提示 already patched（幂等）**。第 4 步是完整的回滚/备份恢复。

1. **安装前的只读核对**（从原版开始/升级后重装时；期望值是安装前状态。当前已安装时 coreApp 是 `F6CDCF38…`、`--check` 应显示 patched）：
   ```powershell
   (Get-Content "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core\package.json" -Raw | ConvertFrom-Json).version  # 0.9.1
   (Get-FileHash -Algorithm SHA256 "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core\lib\coreApp.js").Hash        # 安装前 EF4D0943… / 安装后 F6CDCF38…
   (Get-FileHash -Algorithm SHA256 "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core\lib\archive.js").Hash         # 9D151372…（安装前后都必须不变）
   ```
   `archive.js` 的本地补丁标记（`lib/archive.js` 第 32–35 行）：
   ```js
   const qqBridge = event.type === 'user/message' && (message.source.kind === 'plugin:dsh-bridge-to-world' || message.source.kind === 'plugin:dsh-qq-bridge') ? message.source : undefined;
   if (event.type === 'user/message' && message.source.kind !== 'user' && !outgoing && !qqBridge)
   ```
   归档补丁**不在**本次 patch 里，安装时不要覆盖 `archive.js`、`archive.js.bak-*` 或任何 `.bak-*`。

2. **应用 lib 补丁**（已由 Lead 在 19:22:18 执行；会先备份原版到 `lib\coreApp.js.bak-bridge-partner-20261219`；只接受原版哈希，其它情况拒绝）：
   ```powershell
   cd F:\DSH\work\plugins\dsh-bridge-to-world
   node patches\apply-profile-coreApp.mjs --dir "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core" --check
   node patches\apply-profile-coreApp.mjs --dir "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core" --apply
   node patches\apply-profile-coreApp.mjs --dir "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core" --check
   ```
   预期：`lib/coreApp.js SHA256: F6CDCF38… (patched)`，`归档补丁: 本地归档补丁仍在`。脚本输出还会提醒下一步。
   也可以手工用 `git -c core.autocrlf=false apply` 打 `…lib.patch`（dts 可选）；脚本方式不依赖 git。

3. **profile 配置**（`F:\DSH\.dsh\profiles\desktop\cordis.patch.yml`；已由 Lead 在 19:22:25 加上，改前备份 `cordis.patch.yml.bak-20261219-bridge-ownerQQ`）：
   在 `- id: dsh-world` 的 `config:` 下加（缩进 4 空格是 config 子键，具体以现有文件缩进为准）：
   ```yaml
       qqNative:
         ownerQQ: '3538115602'
   ```
   - `ownerQQ` 必须与**桥生效配置的 `ownerIds`** 一致：当前是 profile `cordis.patch.yml` 里 `bridge-to-world.config.ownerIds: [ '3538115602' ]`（当前约在第 147 行，以实际文件为准）；`F:\DSH\.dsh\bridge-to-world-settings.json` 里没有 `ownerIds` 覆盖项（2026-12-19 只读核对）。若以后 settings 文件里写了 `ownerIds`，以它为准。
   - 它只影响世界的 `partnerAccounts()`（`src/index.ts`：`qqOwner()` → `partnerAccounts` = `qq:<ownerQQ>`）；`qqNative` 的其它字段保持默认 / 原样。
   - **QQ 原生开关保持关闭**：QQ 模块只在世界开关 `power.qqEnabled()` 为 true 时才启动（`src/index.ts` 的 `startQqNative`）；开关存在世界数据 `F:\DSH\.dsh\worlds\lian\world.json` 的 `qqEnabled`（当前该键不存在 = 默认 false），不是 `cordis.patch.yml` 的字段。**不要**向 `/dsh-world/worlds/lian/console/modules` POST `{qq:true}`，也不要在控制台打开 QQ。否则桥 + 原生 QQ 双通道会重复收/回复。
   - **生效方式（实测）**：本次改配置后**未重启 DSH**，由 HMR 重组合生效（见上面时间线；19:22:25 改配置 → 19:22:29 桥 transport 重连、19:22:27–28 world 状态更新 → 19:30 真实 QQ 消息走通）。若 HMR 没有启用、或重组合后没生效（`bridge-status` 的 `connectedAt` 没变、world 状态文件不更新），再**请用户**重启 DSH；实现者/脚本不重启、不杀进程。

4. **回滚 / 备份恢复（三步，按顺序）**：
   a) **coreApp 回到 0.9.1 原版**：
      ```powershell
      node patches\apply-profile-coreApp.mjs --dir "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core" --revert
      node patches\apply-profile-coreApp.mjs --dir "F:\DSH\.dsh\profiles\desktop\node_modules\dsh-world-core" --check
      ```
      预期 `EF4D0943… (original)`；备份保留，`archive.js` 仍 `9D151372…` 且 `qqBridge` 行仍在。
   b) **profile 配置恢复**（`F:\DSH\.dsh\profiles\desktop\cordis.patch.yml`）：把改前备份 `cordis.patch.yml.bak-20261219-bridge-ownerQQ` 复制回 `cordis.patch.yml`（备份之后若没有别的配置改动），或手工删掉 dsh-world `config` 下的 `qqNative: { ownerQQ: '3538115602' }` 两行（`qqNative` 若还有别的字段，只删 `ownerQQ`）。核对：
      ```powershell
      Select-String -Path "F:\DSH\.dsh\profiles\desktop\cordis.patch.yml" -Pattern 'qqNative|ownerQQ'   # 恢复备份后应无输出
      Compare-Object (Get-Content "F:\DSH\.dsh\profiles\desktop\cordis.patch.yml") (Get-Content "F:\DSH\.dsh\profiles\desktop\cordis.patch.yml.bak-20261219-bridge-ownerQQ")   # 应无差异
      ```
      确认备份原 SHA256 = `346ECA7628F5616970F5C010ECF379215D0163F4ACA365DF12C47C99963A6052`。**不要为了回滚去改 `world.json` 的 `qqEnabled`**：保持该键不存在或为 false，绝不改成 true（不要 POST `/console/modules {qq:true}`）。
   c) **重载后核对**：恢复配置会像安装时一样触发 HMR 重组合（无需重启）；若未生效（`bridge-status` 的 `connectedAt` 仍旧、world 状态不更新）再请用户重启 DSH。重载后：`--check` 为 original；`archive.js` 仍 `9D151372…`；`cordis.patch.yml` 无 `qqNative/ownerQQ`；`world.json` 无 `qqEnabled` 或为 false；再看 `bridge-status` 的 transport `connectedAt` 是否更新。只回滚世界侧（a+b）时，桥仍会注入新 source，只是 `life.contact` 不再因桥消息更新；只有同时做 d) 回滚桥插件后，下一次主人 QQ 私聊的入站 source 才会回到旧的 `plugin:dsh-bridge-to-world`（无需真实写 QQ）。
   d) 若连桥插件也回滚：提交后用 `git revert <本次提交>`；未提交前由 Lead 决定（不要顺手用 `git restore` 丢掉 `patches/` 文档）。本补丁只负责 world coreApp + profile 配置的安装/回滚。

### 硬链接（pnpm node_modules）注意：2026-12-19 事故与修复

- **硬链接事实**：pnpm 安装的 `node_modules` 文件是硬链接。本机 desktop profile 的 `dsh-world-core/lib/coreApp.js`、LITTLE profile 的同名文件、以及 `F:\.pnpm-store\v11\files\52\8b44…` 是**同一个 inode**（`fsutil hardlink list` 核对）。
- **本次事故**：最初的安装脚本 `--apply` / `--revert` 用 `writeFileSync(file, …)` **原地写目标**。Lead 对 desktop profile 执行 `--apply` 后，同一个 inode 被改写，**LITTLE 的 `coreApp.js` 与 pnpm store 也一起变成了 `F6CDCF38…`**（不是只改 desktop）。这次修复只改脚本和文档；LITTLE / store 已发生的连带变更不是本脚本修复能倒回的，由 Lead 另行处置（实现者未动任何真实 profile）。
- **修复后的行为**：`replaceFileAtomically()` 先在**目标同目录**写临时文件 `.coreApp.js.tmp-<pid>-<rand>` → 读回校验 SHA256 → 用 `renameSync(tmp, target)` 替换目标这个**目录项**。因此目标换成新 inode（`nlink=1`），其它硬链接与 pnpm store 仍指向旧 inode、内容保持原样；写/校验/rename 任一步失败会清理临时文件（rename 成功前目标保持原样）。`--apply` 与 `--revert` 都走这个函数；原有的原版/补丁 SHA256 校验、备份文件名、`--check` / 幂等行为与输出哈希均不变。
- **以后不要原地写 pnpm `node_modules` 里的文件**：`writeFileSync`、`Copy-Item -Force`、编辑器原地保存都会改写共享 inode 的内容，连带改到 pnpm store / 其它 profile。升级或重打世界核心时也用本脚本（内部已原子替换）；若手工改，必须先在同目录写独立新文件再 rename（或先断开硬链接）。回滚同理。
- **自测**：`node patches/selftest-hardlink.mjs --original "<0.9.1 原版 coreApp.js 副本>"` 只在系统临时目录建 3 条硬链接（store / other-profile / target），只对 target 跑脚本。2026-12-19 实跑：apply 后 target=`F6CDCF38…`（新 inode，nlink=1），另两条链接和 store 仍 `EF4D0943…`（同旧 inode，nlink=2）；revert 后 target 回 `EF4D0943…`（独立新 inode），其它仍是 `EF4D0943…`；临时目录已删除。原始输出在 `F:\DSH\work\bridge-partner-input\evidence-impl\hardlink-selftest-raw.txt`。

## 6. 验证（离线 + 安装后只读 smoke）

离线（世界根；详细数字见 `F:\DSH\work\bridge-partner-input\evidence-impl\`）：

```powershell
cd F:\download\dsh-world-main
npm run typecheck
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/bridgePartnerInput.test.mjs
# → 2 tests, 2 pass：纯函数矩阵 + 真实 createWorldCore 的 inbox 钩子/真实 life.contact：
#   主人私聊 bridgeInput 恰好调用 receive 一次、at=sentAt、life.json 落盘；原生 identity 不触发；
#   非主人 / 群聊被 receive 拒绝；无效 identity 忽略；无 sentAt 用 Date.now；directPartnerInput 分支照旧。
```

实现者跑过的相关全量（2026-12-19）：约 18 个文件 **378 tests，376 pass，2 fail，0 skipped**；全量
`tests/**/*.test.{js,mjs,ts}`：**1323 tests，1317 pass，2 fail，4 skipped**。两个失败都是 `tests/plugin.test.ts`
里既有的 CfC 相关用例（`CfC observation follows…`、`CfC native room writes…`），**在把 `coreApp.ts`
临时还原成 0.9.1 原版后同样失败**（对照日志 `world-cfc-baseline-original.txt`），与本次补丁无关；本次没有修它们。
独立 verifier 重跑（`--test-concurrency=4`）：相关 29 文件 **469 tests / 467 pass / 2 fail / 0 skipped**，全量同值
**1317/1323、4 skipped**；默认并发在本机当前负载下会多出若干 CfC/timeout flakes（原版 `coreApp` 全量同样出现），
建议用 `--test-concurrency=4` 复跑，不是本次回归。另外桥 runner 复跑 **564/610**，唯一失败 `test-qq-contact 33/46` 与实现前相同。

安装后只读 smoke（2026-12-19 已做；证据 `evidence-install\INSTALL-EVIDENCE.md`、`evidence-verify\`）：

- `node patches\apply-profile-coreApp.mjs --dir "…\dsh-world-core" --check` → `patched`，`归档补丁仍在`。
- `bridge-status`：新的主人私聊入站时 `recentInboundSources` 应有 `ours: true` 且 `kind: 'user'`（不是旧的 `plugin:dsh-bridge-to-world`）；该字段是 `slice(-5)`，本次 19:30 验证时已被随后的 runtime-context/cfc-mood 等 5 条挤出，所以实际证据是 `gate.pendingFromQQ=true` + 会话 `user/message` 的 source 原文 + `outbox` 仅一条回复。`outbox` 中照常一条 `send_private_msg`。
- 世界 `F:\DSH\.dsh\worlds\lian\life.json`（或对应 worldId）的 `partnerContact.incoming['qq:3538115602']` 的 `at` 等于 QQ 消息 `time`（毫秒），`text` 摘录是刚收到的话；`unansweredPings` 被清零。若是 QQ 群 / 非主人私聊，这个键不更新。
- `GET /dsh-world/worlds/lian/console/snapshot` 在本次环境返回 401（未持会话认证），没有直接读到 `faults`；本次以 `world.json.running=true`、`cfc/state.json` / `cfc/inner-voice.jsonl` / `mood/state.json` 继续写入、真实轮 completed 作为“世界仍在正常跑”的间接证据。`life.json` 写入是证据，不需要、也不要触发真实 QQ 写动作。
- 安装前后核对 `lib/archive.js` SHA256 仍为 `9D151372…`；`archive.js` 的 `qqBridge` 行仍在。
- 回归 `tests/partnerContact.test.ts`、`tests/cfc*.test.*`、`tests/qqNative.test.ts`、`tests/coreStandalone.test.ts`、`tests/plugin.test.ts`。

## 7. 世界升级后如何重打

`dsh-world-core` 升级会替换整个 `lib/`，补丁会被覆盖（本地归档补丁也一样）。升级后：

1. 先看 `package.json` 版本与 `lib/coreApp.js` SHA256；**哈希不等于本说明的 0.9.1 值就不要套 0.9.1 的 patch / 脚本**（脚本会拒绝）。
2. 在 `packages/core/src/coreApp.ts` 找 `agent/inbox/inserted` 的 `directPartnerInput(message.source)` 钩子；
   若上游还保留它，就把本仓库 `dsh-world-core-0.9.1-coreApp.src.patch` 里的三块重新按结构加进去：
   import `speakerIdentity`/`SpeakerIdentity`、`bridgePartnerInput` 函数、`else` 分支；`npm run build -w packages/core`、
   `npm run typecheck`；跑 `tests/bridgePartnerInput.test.mjs` + `partnerContact` + `cfc` + `qqNative` 相关测试。
   上游若重构了钩子，按相同的**行为断言**（只认 bridgeInput+合法 identity；交给 receive 校验；sentAt 或入库时间；原生 identity 不重复）重写。
3. 重新生成 diff / 更新本说明的哈希（`evidence-impl/make-patches.mjs` 的做法可作为参考）；把新 patch 放同一目录（新版本号文件名），旧 0.9.1 patch 保留作历史。
4. 重打后确认 `lib/archive.js` 的本地归档放行仍在（升级可能覆盖它；若丢了要按原样补回，不要当成这次补丁的一部分）。
5. 重新起一次只读 smoke（§6）。

## 8. 变更审计（文件 / 行）

- `packages/core/src/coreApp.ts:12` 加 `import { speakerIdentity, type SpeakerIdentity } from './channelIdentity.ts';`
- `packages/core/src/coreApp.ts:218-234` 新增 `export function bridgePartnerInput(...)`（注释 + 校验 + sentAt）。
- `packages/core/src/coreApp.ts:452-457`：`if (directPartnerInput(...)) ...; else { const bridged = bridgePartnerInput(...); if (bridged) life.contact?.receive(bridged.identity, text, bridged.sentAt ?? Date.now()); }`
- `packages/core/lib/coreApp.js` 对应为 import 第 8 行、helper 第 107–128 行、钩子第 377–384 行。
- `packages/core/lib/coreApp.d.ts` 只多了 `bridgePartnerInput` 声明。
- 未改：`life/partner.ts`、`cfc/partnerInput.ts`、`life/runtime.ts`、原生 QQ/微信通道、`lib/archive.js`。
