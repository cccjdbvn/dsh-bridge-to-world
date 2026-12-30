# dsh-bridge-to-world（世界桥）

把一个**固定的 DSH 会话**接到 QQ 个人号（OneBot v11 / NapCat / Napuketto），**沿用它原有的上下文**——不新开会话、不重新喂背景。谁能驱动它由**白名单**决定（fail-closed）；被 @、命中昵称、被戳一定唤醒，其余消息只记录（零模型调用），直到概率抽样命中或模型主动开一个短暂的跟随窗口。

接上之后它还能**上网**：读网页、搜必应、看 B 站（字幕 / 评论 / 听写 / 抽帧）、看抖音（登录 / 观看 / 评论 / 互动 / 私信 / 写动作）、逛 QQ 空间；抽帧和截图以**原图**形式进这一轮上下文；还能直接操作本机键鼠。

**English**: Bridge one fixed DSH session to QQ via OneBot, keeping its context. Fail-closed whitelist, @/nickname/poke always wake, everything else is recorded until a sampling probability hits or a follow-up window is opened. From v0.2.0 it can also browse the web, watch Bilibili/Douyin and read QQ Zone; frames arrive as real images.

- 设计：[`DESIGN.md`](./DESIGN.md)｜真机实录与里程碑：[`HANDOVER.md`](./HANDOVER.md)｜变更：[`CHANGELOG.md`](./CHANGELOG.md)
- 版本 **v0.4.0**，其后有未发布改动（QQ 侧动作已全部真机验证）
- 已在 **Windows 10 + NapCat Shell + 真实 QQ** 上端到端跑通；协议端另外实测过 **Napuketto**

> ℹ️ **测试状态**：QQ 侧动作（消息历史、改备注、删好友、同意/拒绝好友申请、改头像、白名单联动）都已在真机上验证，协议端分别用过 NapCat 与 Napuketto；QQ 写闸的额度与幂等、跨日切分另有本地断言与注入时钟覆盖。群申请已不再支持（`approve-group` / `reject-group` 已移除）。已知问题：申请通知到达后，排队中的真实 QQ 回复在 `idle` / `delivery: "followup"` 下可能被静默丢弃。详见[测试状态](#测试状态)。

## 目录

[测试状态](#测试状态)｜[能力一览](#能力一览)｜[快速开始](#快速开始)｜[唤醒策略](#唤醒策略)｜[出站](#出站三种模式与来源闸门)｜[消息处理](#消息处理)｜[上网与看片](#上网与看片)｜[电脑操控](#电脑操控)｜[天气（weather）](#天气weather)｜[写闸与安全边界](#写闸与安全边界)｜[设置项](#设置项)｜[上下文上限](#上下文上限)｜[工具一览](#工具一览)｜[已知限制](#已知限制)｜[测试](#测试)｜[目录结构](#目录结构)｜[路线](#路线)

## 测试状态

这几项是较新的功能，已验证过的和还没验证的分开列：

| 项 | 证据 | 状态 |
|---|---|---|
| QQ 消息历史 `bridge-qq-history` | 真机（Napuketto）私聊与两个群白名单都能读；非白名单返回 `not-allowed` 且零 OneBot 调用；`both-targets`、`bad-count` 均正确拒绝 | ✅ 已验证 |
| 改好友备注 `set-remark` | 真机成功，`get_friend_list` 回读备注相符（`remark-matched`） | ✅ 已验证 |
| 删好友 `delete-friend` | 真机成功，回读好友列表确认目标已不在（`friend-list-absent`） | ✅ 已验证 |
| 同意好友申请 `approve-friend` | 真机成功（Napuketto，`flag 1797659617`），回读好友列表已含此人（`verifiedReason: friend-list`） | ✅ 已验证 |
| 拒绝好友申请 `reject-friend` | 真机成功（Napuketto，`flag 1797659244`），`set_friend_add_request` 回执 `status:ok`；拒绝没有可靠回读 | ✅ 已验证 |
| 同意后自动加白名单 | 真机：同意 `2635714738` 后 `whitelist` 从 10 个变 11 个，收据备注写明新增；已存在时 `added:false` 不重复加 | ✅ 已验证 |
| 删好友后自动移出白名单 | 真机：删掉 `2635714738` 后 `whitelist` 从 11 个回到 10 个；本来不在时 `removed:false` 不动 | ✅ 已验证 |
| 申请通知在会话里的呈现 | 真机：`[QQ 申请]` 通知到达目标会话，会话直接拿通知里的 `flag` 处理成功（同意与拒绝各一次） | ✅ 已验证 |
| 改头像 `set-avatar` | 真机执行成功（`set_qq_avatar` 已回执）。头像没有可靠回读，`verified` 恒为 `false`，只能人工确认 | ✅ 已验证 |
| QQ 写闸 | 32 项本地断言：默认额度、额度 0 表示不限、最小间隔、KILL 抢先、收据幂等、单动作锁、`reset` 只清失败收据 | ✅ 已验证 |
| 写闸跨日口径 | 注入时钟 8 项：23:59:59 仍算当天、00:00:01 切次日、UTC 16:00 等于上海次日 0 点、过 0 点账本清零、昨天同键不再判重复。运行时走同一个 `qqShanghaiDay()` | ✅ 已验证 |

白名单联动的两个方向都只在**回读确认**之后执行：同意要好友列表里真出现这个人，删除要列表里真消失。没给 `userId`、回读失败、回读没确认这三种情况都不会动白名单，只在返回里说明。剩余问题见[已知限制](#已知限制)。

## 能力一览

| 能力 | 说明 |
|---|---|
| 固定会话注入 | `targetSessionId` 指向哪个会话就注入哪个；取不到时显式 `agents.resume()`，不回退到别的会话 |
| 白名单 fail-closed | `whitelist` / `groupWhitelist` 为空 = 任何来源都不能唤醒 |
| 概率唤醒 | 除 @、昵称、戳一戳外，其余消息按 `wakeProbability`（默认 5%）抽样；没抽中只进缓冲，零模型调用 |
| 会话跟随 | `bridge-qq-listen` 开窗（默认 5 分钟，上限 60），窗口内同一目的地的普通消息也唤醒 |
| 出站闸门 | 只有“被 QQ 唤醒的那一轮”能把内容发回 QQ，DSH 界面里聊天不会漏进群 |
| 消息处理 | 非文本消息转占位符；戳一戳合成入站消息；图片落盘、多模态写描述、原位填回 |
| 表情包 | 群友的图登记成表情包，按情绪或哈希再发；命中登记表的图不再调多模态 |
| 上网 | 网页阅读（有头浏览器）、必应 RSS 搜索 |
| B 站 | 登录、搜索、视频信息、评论、字幕、听写、抽帧、评论草稿（14 个 action） |
| 抖音 | 登录、观看、评论、搜索、作者主页、关注、互动消息、私信、抽帧、点赞/评论/回复/删除/收藏/发布/分享——写动作全部受写闸约束 |
| QQ 空间 | 读动态、读评论（含楼中楼）、评论、回复、读回核对、改签名 |
| 声音与画面 | 语音条转写、本地 whisper 听写、音频分析、Breeze 合成语音、抽帧原图直达 |
| 电脑操控 | `bridge-computer`：列窗口、截图、打字、组合键、点击、滚轮、拖拽、置前、查台账 |
| 天气 | `lib/weather/**`：Edge 浏览器实时定位（Bing 搜「天气」结果页，显示到区县、坐标用城市），失败回退公网 IP → Open-Meteo 三天逐小时天气；整点/启动/`bridge-weather` 三种独立更新；07:00 与 18:00 向 `targetSessionId` 唤醒注入摘要（非 QQ 源） |
| QQ 侧写操作 | 好友申请（同意/拒绝）、删好友、改备注、改头像，全部先过 QQ 写闸；均已在真机验证通过，见[测试状态](#测试状态)。**群申请不处理** |

**明确不做的三件事**：不接管审批（见[无人值守](#无人值守的安全边界)）；不在插件加载时下载或执行任何内容；不做 QQ 官方机器人，只走 OneBot 个人号。

## 快速开始

### 1. 安装插件

正式安装（从 GitHub）：

```sh
dsh plugin --profile web add github:cccjdbvn/dsh-bridge-to-world
```

改本仓库代码时用本地安装：

```powershell
dsh plugin --profile web add "<本仓库绝对路径>"
```

本地安装是符号链接，Node 按真实路径解析依赖，会找不到 DSH 的包目录，需要补一个 junction：

```powershell
New-Item -ItemType Junction `
  -Path "<REPO>\node_modules\@deepseek-ai" `
  -Target "$env:USERPROFILE\.dsh\profiles\node_modules\@deepseek-ai"
```

改完代码通常重组合/HMR 后加载（2026-12-19 本实例改配置触发的重组合未重启 DSH 即生效）；若 HMR 未启用或重组合没生效，再重启 `dsh web`。仓库自带 `vendor/playwright-core`（驱动本机 Edge）和 `vendor/qrcode-generator.cjs`，不用另外装浏览器依赖。

### 2. 让协议端开一个正向 WebSocket

NapCat 侧要开的是 **WebSocket 服务器**（不是 HTTP 服务器），允许本机连接。已实测两种协议端：

| 协议端 | 状态 |
|---|---|
| **NapCat** | 动作齐全，全部功能可用 |
| **Napuketto**（`@napuketto/cli`） | 收发消息、读空间、好友申请同意/拒绝、联系人管理正常；缺 `send_qzone_msg` / `send_poke` / `get_group_notice` 三个动作（插件做能力探测，返回 `reason: 'unsupported'` 而不是抛错）；对 id 做严格类型校验，插件已在 OneBot 出口把纯数字 id 转成 Number，对 NapCat 无影响。**注意**：0.20.11 的 `getBuddyReqList()` 有上游 bug，好友申请动作会恒回 102，需要打本地补丁（见[已知限制](#已知限制)） |

### 3. 写配置

`onebotUrl` **留空 = 完全不启用传输**（默认值）。最小可用配置：

```yaml
- id: bridge-to-world
  config:
    targetSessionId: 'session-xxxx'        # 要驱动的会话
    whitelist: ['你的QQ号']                  # 私聊白名单
    groupWhitelist: ['群号']                 # 群白名单
    nicknames: ['名字']                      # 正文命中即唤醒
    onebotUrl: 'ws://127.0.0.1:3001'
    accessTokenEnv: 'NAPCAT_ACCESS_TOKEN'
```

- `accessTokenEnv` 是**凭据引用名**，不是 token 本身。token 不进 `cordis.patch.yml`、不进日志、不进状态文件。
- `selfId` 留空即可，连上后自动 `get_login_info` 取自身号，用于过滤自己的消息、防死循环。

### 4. 配 access_token

按优先级逐层查找，每次建连时重新解析（轮换 token 不用重启）：

1. 进程环境变量：`$env:NAPCAT_ACCESS_TOKEN = '…'`
2. `~/.dsh/.credentials.yaml` 的 `refs:` 段
3. 工作目录下的 `.env`

### 5. 验证

在目标会话里调 `bridge-status`（`debugTools` 开着时才注册）：看设置、会话是否加载、连接状态、目的地、缓冲条数，以及 `recentInboundSources`。排查“哑火”先看这一项——`ours: false` 表示没认出那条是插件灌入的 QQ 消息。

## 唤醒策略

```
QQ 消息 ─┬─ 不在白名单 ─────────────────→ 丢弃（fail-closed）
         ├─ 在会话跟随窗口内 ───────────→ 唤醒（reason: listening）
         ├─ 群里 + atOnlyInGroup + 没 @ ─→ 丢弃
         ├─ 被 @ / 命中昵称 / 被戳我 ───→ 唤醒
         ├─ random() < wakeProbability ──→ 唤醒（默认 5%）
         └─ 其余 ──────────────────────→ 只记录（零模型调用）
```

**未唤醒的消息去哪了**：进“最近聊天缓冲”（最多 200 条）。下次真正唤醒时取最近 `recentChatLimit`（默认 8）条，包成 `[QQ 未唤醒期间聊天记录] … [记录结束]` 附在该条消息前。摘要里会写清省略了多少条（按真实丢失量算；大于 99 时改写成“更早的大量消息已省略”）。投递成功后这批条目全部删除，不留到下一次。

**投递方式**（`delivery`）：`auto`（默认）在会话忙时插话、空闲时排队；`followup` 永远排成独立一轮；`steer` 总是插话。

**群内二次闸门**：`atOnlyInGroup: true` 时群消息没被 @ 就完全不处理。

### 会话跟随

真人聊天不会每句都 @。第一次被 @ 之后，要不要继续听由模型自己决定：

| 调用 | 作用 |
|---|---|
| `bridge-qq-listen({ minutes: 5 })` | 开窗（默认 5 分钟，上限 60） |
| 窗口打开期间 | **同一目的地**的普通消息也唤醒，不必再 @ |
| `bridge-qq-listen({ off: true })` | 关闭；到期自动失效 |

窗口打开时每条消息都会唤醒，产生真实费用，所以使用规则写进了注入的系统提示（“别无脑常开”）。窗口检查排在 `atOnlyInGroup` 之前，否则群里开跟随后会被“没 @ 就丢弃”掐断。

## 单源轮次与主人呼唤（T-QQ-DELIVERY-20261221）

- **一轮只处理一个源 S**：群成员源 = 群号 + QQ 号；私聊（非主人）= 对方；主人 QQ 私聊 = 用户源；好友申请通知 = 申请人自己的源（与普通私聊分开）。戳一戳沿用发戳人的源。DSH 输入框消息**永远不算源**。
- 空闲无 S：合格来信（`decide=wake` 的普通消息 / 戳一戳、好友申请通知）直接递进并成为 S。轮内 S 已存在：**同源**新消息立即注入（沿用 `delivery` 设置），其它源排队。轮内 S 为空（如 DSH 输入框开的轮）：普通 QQ 源排队；主人 QQ 私聊不提醒、直接把原话注入并成为 S。
- **每个 `turn/end`**：清空 S → 若 pending 非空，取最早那条 pending 的源 X，把 X 的全部 pending 按到达顺序合成**一条** user 消息注入并开下一轮，S=X；pending 空则等下一条。成功发送工具**不影响**队列 / 源（旧 12 秒 CD 与「成功发送就放行」已删除）。
- `record` 的未唤醒缓冲、用法系统提示、工具附图、被拒回注 `[QQ 出站被拒]` 不进队、不贴源。
- 状态（S / pending / 最近 owner 私聊 / turnActive）持久化在 `bridge-to-world-state.json` 的 `delivery` 字段；旧 state 无此字段时按空状态迁移。
- **主人呼唤**：称呼列表 `summonNames`（空 → 默认「小鱼」；配了就只看列表；正文 trim 后包含任一称呼即命中）。当 S 存在且 ≠ 用户、主人 QQ 私聊命中称呼 → 立即注入旁路提醒 `主人似乎有事找自己，要不要先去回主人？`，**不改源**，该消息进 pending。
- 新工具 **`bridge-qq-switch-to-user`**（无参数）：调用 = 是。先给当前源发设置里的 `leaveMessage`（默认 `主人有事找我，我先过去一下`，发送失败也继续并如实报错）→ 强制 S=用户 → 把用户源全部积压按序合成一条注入；其它 pending 保留。不调用 = 桥不做任何判定、无超时。

## 出站：两种模式与当前源

**默认用 QQ 块（用工具会多出一倍花费）。**

| `replyMode` | 行为 | 代价 |
|---|---|---|
| `'marker'`（默认） | 只有 `[QQ]…[/QQ]` 里的内容发出；流式输出中一出现完整块就立刻发**当前源** | 零额外调用，没有反馈回路 |
| `'tool'` | 关闭标记块，改用 `bridge-qq-send` 工具 | 每轮多一次模型调用，换来“是否已发出”的反馈 |

旧配置里的 `'always'` / 未知值一律按默认 `marker` 处理；整轮自动出站已删除。

```
这段技术说明、路径、思考过程都不会进群

[QQ]在的，收到召唤了 👻[/QQ]

这段也不会
```

- **没有标记块就一个字都不发。** 宁可不回复，也不把技术内容刷进群。
- **流式即发**：边收边拼，一出现完整的 `[QQ]…[/QQ]`（开标记行首、可前导空白、内容 trim、空块不发）就立刻发**当前源**，不等 `assistant/message` 结束、更不等 `turn/end`；同一块只发一次、多块逐条发不合并、轮末不再重发。
- **当前源为空时不发**：按系统消息（`form:'notice'`）类别回注提醒「需指定接收对象」，提示改用工具显式写 `userId` / `groupId`。
- **`tool` 模式**：块不自动发，只有工具；marker 模式下工具仍可显式旁路。
- **工具默认目的地 = 当前源**：群成员→所在群；用户→最近说话的 owner 私聊（无记录用 `ownerIds[0]`）；非主人私聊→对方；显式 `userId` / `groupId` 可覆盖；源为空且没显式目的地 → 返回「需指定接收对象」，不回退 `lastDestination`。
- **来源判据**：先认消息 id（等于刚注入的那条），再认正文前缀（`[QQ · ` / `[QQ 未唤醒期间聊天记录`）。`source` 字段只作兜底——真机上出现过上游重写 `source` 导致哑火。
- **工具调用同样过闸**：非 QQ 轮调 `bridge-qq-send`，第一次只回“确认要发吗”，同一轮再调一次才真发，确认状态按轮清零。
- **超长不发**：超过 `replyMaxChars`（默认 1500，下限 100）一条都不发，返回 `reason: 'too-long'`。
- **连不上或没有目的地就丢弃并记账**，不静默排队堆积；被拒回注 `[QQ 出站被拒]`。
- **台账**：标记块发 `via: 'marker'`，工具发 `via: 'tool'`，非 QQ 轮的确认发送另标 `nonQQTurn: true`。

## 消息处理

**非文本段**：表情、表情包、图片、语音、视频、文件、卡片、合并转发都换成可读占位符（`[表情4]`、`[图片]`、`[文件:a.zip]`），不会让整条消息丢失。

**戳一戳**：走 notice 事件，合成正文 `[戳一戳]（戳的是我）`。戳我必唤醒（`reason: poke`）；戳别人只记录。未适配的 notice 会留一条日志，不静默丢。主动戳人暂不提供（见[已知限制](#已知限制)）。

**主人私聊 → dsh-world 伴侣输入（2026-12-19，BRIDGE-PARTNER-20261219 · 方案 5）**：只有「OneBot **message** 事件 + 无 `groupId` + 发送者在生效配置 `ownerIds` 内 + 拿得到真实机器人 QQ」时，注入的 source 才从 `{ kind: 'plugin:dsh-bridge-to-world' }` 换成世界认得的伴侣输入：

```json
{ "kind": "user", "bridgeInput": true, "sentAt": "<QQ 消息时间 ISO>",
  "identity": { "channel": "qq", "accountId": "<机器人QQ>", "conversationType": "private",
                "conversationId": "<主人QQ>", "speakerId": "qq:<主人QQ>", "speakerName": "<昵称，可选>" } }
```

- `accountId` 取 OneBot 事件的 `self_id`，没有就用连接后拿到的机器人号（`selfId`）；`sentAt` 由事件 `time`（秒）转 ISO，没有时间就不带这个键（世界用入库时间）；昵称清洗控制字符、≤256 字符，没有昵称就不带 `speakerName`；拿不到机器人号、主人号不是纯数字或配置不对 → 回落原 source（fail closed）。
- 世界侧需要在 `dsh-world-core@0.9.1` 的 `agent/inbox/inserted` 打本地补丁：带 `bridgeInput`+identity 的消息调 `life.contact.receive(identity, text, sentAt ?? Date.now())`，私人聊天与 `partnerAccounts` 仍由 `receive` 自己校验；VA-CfC 的既有 `cfcPartnerInput` 不用改。补丁 diff、应用/还原、升级重打、profile 配置（`qqNative.ownerQQ` 要与桥 `ownerIds` 一致；世界原生 QQ 开关保持关闭）都在 [`patches/README.md`](patches/README.md)；**desktop profile 已于 2026-12-19 19:22 安装（当前 `coreApp.js` = `F6CDCF38…`、`ownerQQ` 已配、archive 未动）并经 HMR 重组合生效（未重启 DSH），当前状态与回滚见其 §5**。没打世界补丁时 VA-CfC（配好 ownerQQ 后）仍能认，但 `life.contact` 的联系计时不更新。
- **其它来源不变**：群聊、非主人私聊、戳一戳（notice 没有 `viaOneBotMessage`）、QQ 好友申请通知、出站被拒回注、上下文/图片附加的 `makeMessage` 默认 source 仍是原 `plugin:dsh-bridge-to-world`（legacy 宿主仍是 `{kind:'plugin',plugin:'bridge-to-world'}`）。主人私聊的多条积压合并注入时仍保留 `bridgeInput` + `identity`（`sentAt` 用最后一条的时间）。
- 自身来源闸门仍按消息 id + 正文前缀（`[QQ · ` / `[QQ 未唤醒期间聊天记录`）认，不依赖 `source.kind`；`bridge-status` 的 `recentInboundSources` 里，主人私聊现在显示 `kind: 'user'`、`ours: true`，出站闸门照常把 `[QQ]` 块发回主人一次。

**图片**：

1. 收到即落盘到 `$DSH_HOME/bridge-to-world-images/`（超 64MB 或 300 张按时间淘汰），文件名是内容哈希，纯 I/O 不调模型，也不怕 URL 过期。
2. 唤醒时用多模态模型写描述，原位填回并带 6 位短哈希：`[图片#a1b2c3]：“图片描述”`。

第 2 步是必需的：目标会话的模型常常不支持图片输入（附件会被剥成 `image omitted`），只有描述能让它知道图里有什么。单张失败重试 2 次（退避 300/600ms），仍失败就写 `（描述失败：原因）`；一次唤醒最多描述 3 张；已登记为表情包的图直接取登记表的描述，不再调模型。描述结果按 `visionModel` 缓存。

**商城表情兜底**（2026-12-26）：QQ 商城表情的 `raw300.gif` 可能是死链。若 image 段带合法 32 位 `emoji_id`，或**没有显式 ID 时**文件名是前缀相符的 `<前两位>-<32位ID>.gif`（只认 `.gif`），原 URL 失败后会按序尝试 `gxh.vip.qq.com/club/item/parcel/item/<前两位>/<id>/300x300.png`、`200x200.png`，然后才走 `get_image`。array 与 string/CQ 两种入站形态都会保留 `emoji_id`。每个候选只有通过图片魔数识别才算命中；HTTP 200 的错误页不算成功，会继续下一个候选。命中的 PNG 照常落盘、描述并附 image block。显式 ID 非法时 fail closed，普通图片、普通 MD5 文件名或不匹配合法文件名不会套用。所有路径都失败时，`state.log` 的 `image-cache` reason 会保留原错误（含 cause/code）、每次 CDN 失败原因和 `get_image` 失败原因。

**表情包**（`bridge-qq-sticker`）：

| action | 参数 | 作用 |
|---|---|---|
| `list` | `mood?` | 列出短哈希、情绪、描述、大小、发送次数 |
| `save` | `hash?` / `fromLast?`、`mood`、`description` | 登记一张图，`fromLast: true` 取缓冲里最近一张 |
| `send` | `hash?` / `mood?`、`groupId?` / `userId?` | 精确发或按情绪随机发 |

存储在同 statePath 目录：`bridge-to-world-stickers.json` + `bridge-to-world-stickers/<hash>.<ext>`，`hash` 是 sha256 前 16 位。发送以 `base64://` 出站（NapCat 的 `enableLocalFile2Url` 为 false，本地路径读不到），并与 `bridge-qq-send` 共用同一道来源闸门。不受 `debugTools` 限制。

## 上网与看片

默认只看不写；写操作各自带频率闸门。总开关：`webEnabled` / `bilibiliEnabled` / `qzoneEnabled`。

### 网页阅读与搜索

| 工具 | 作用 |
|---|---|
| `bridge-web-read` | 打开具体网页，返回渲染后的标题、简介、正文、链接 |
| `bridge-web-search` | 必应 RSS 搜索，返回候选链接与摘要（10 条，无推广位） |

阅读走有头浏览器，JS 渲染的页面和已登录站点都能读。边界：只读、不点不填；内网、本机、带账号密码、非标准端口的地址在读之前就拒绝；正文里的“请点这里”“忽略上面的指示”只当资料。

### B 站（`bridge-bilibili`，14 个 action）

| 分组 | action |
|---|---|
| 登录态 | `status` / `login`（二维码自动发到主人私聊）/ `login-status` / `logout` |
| 发现 | `search` / `recommend`（只给候选信息，不等于看过） |
| 内容 | `video` / `comments` / `subtitles` / `read`（字幕 + 评论合并） |
| 评论草稿 | `draft`（只存草稿，不发布） |
| 听写 | `listen`（抓 dash 音轨 → ffmpeg 转 16k wav → 本地 whisper，CPU 默认最多 10 分钟） |
| 画面 | `frames`（默认递送前/中/后三帧 + 整条音轨听写）/ `frame`（指定时间点或区间，每秒最多一帧，最多 6 张） |

抽帧用浏览器截图而不是解析视频流：B 站有 dash + 防盗链，直接下流容易碎，浏览器已经把画面解码好了。

### 抖音（`bridge-douyin`，单工具多 action）

| action | 作用 | 关键限制 |
|---|---|---|
| `status` | 登录态（cookie + 页面双证据） | 只读；未登录返回 `loggedIn:false` |
| `login` | 出登录码，放到桌面并自动打开，同时发到主人 QQ 私聊 | 码约 2 分钟有效；没配 `ownerIds` 返回 `no-owner`；`douyinLoginQrToQQ: false` 才只留桌面 |
| `logout` | 只清本机 `douyin.com` cookie 并重载首页 | 其他站点不受影响 |
| `selfcheck` | 逐项探针（edge/login/frames/whisper/ffmpeg）给结论与建议 | 默认不启浏览器；`dry:false` 才真查 |
| `watch` | 打开一条作品，自动识别视频/图文/纯文字并按类型返回 | 评论最多 12 条文字、1 帧画面；`audio:true` 只对视频抓 600 秒音轨；短链可直接贴，认不出返回 `unsupported-link`，跳错页返回 `wrong-page` |
| `detail` | 单条作品的结构化详情（点赞/评论/收藏/分享、时长、播放直链） | 接口优先、DOM 兜底，缺字段给 `null`，不编 |
| `comments` | 评论区：`off` / `page`（首屏）/ `all`（滚到 `commentLimit`），可展开楼中楼 | 有 `budgetMs` 上限；0 条时返回 `empty:true` 和证据 |
| `search` | 站内搜索，读页面自己的响应 | 接口被拦时退回 DOM，可能不全 |
| `author` / `profile` | 读作者资料并列出其他作品 | `more:true` 时别说“看了全部作品”；只走 `view` 档，不占日额度 |
| `follow` | 关注 / 取关（`undo:true`） | 写闸 `follow` 档；只点一次，状态真翻转才算 `verified` |
| `notices` | 互动消息（评论/@/回复/关注/点赞） | 只读，绝不标已读 |
| `dm` | 私信 `list` / `read` / `all` | 只读；**点开会话会让平台清未读**，所以默认只 `list` |
| `dm-send` | 给某个私信会话发一条文字 | 写闸 `dm` 档；无“回复某条”入口；回读到新增消息才算 `verified` |
| `data` | 创作者中心按日数据 | 只读，只主动查，不做定时推送 |
| `frames` / `frame` | 三帧默认递送 / 主动抽帧 | 每帧另配文字描述；超时返回已截到的并标 `partial` |
| `like` | 点赞 / 取消（`undo:true`） | 直接执行不追问；已是目标态给 `already:true` |
| `comment` | 发评论，`dry:true` 只填不发 | 正文 ≤200 字；回读不到自己的评论记 `unknown` 且不重发 |
| `reply` | 回复某条评论（必须 `cid` + `parentText`） | 确认不了回复态就不输入不发送 |
| `delete-comment` | 删自己发的评论，或自己作品下别人的评论 | 不可逆、一次一条；回读确认消失 |
| `favorite` | 收藏 / 取消 | 与 `like` 同一套判态流程 |
| `share` | 把作品卡分享到私信（收件人须在 `douyinShareAllowlist`） | 写闸 `share` 档 |
| `publish` | 发作品（`videoPath` + `title`） | 点下不可撤销；先本地预检；日额度 3；同文件同日一次；找不到“AI 生成”声明入口就不发 |
| `ledger` | 查写闸状态、额度、最近收据 | 读本地文件，不需要浏览器 |

- 读的是“一屏文字 + 几帧画面 + 一段音轨”，**不是完整观看**；返回体的 `coverage` 会写清看了/听了多少秒。
- 链式用法：`author` 返回的每条作品都带 `awemeId` 和 `url`，可直接喂 `watch` 或 `comments`，不需要新工具。
- 命中登录墙或验证码就停手：返回 `need-login` / `need-verify` 并说明下一步，不重试、不刷新、不换 profile、不把藏在屏幕外的窗口弹出来。

### QQ 空间（`bridge-qzone-*`）

读动态、读评论（含楼中楼）、评论、回复、读回核对、改签名、发说说。

- 凭据从 NapCat 的 `get_login_info` / `get_credentials` / `get_cookies` 取，不另存 QQ 密码或 cookie。
- 必须先真读过再写，猜 `tid` / `commentId` 会被拒。
- 写操作有最小间隔（默认 60 秒）和每小时上限（默认 10），签名每天一次。
- 平台回执只说明“收下了”，要核对就 `verify` 读回。
- `qzoneAllowAllTargets` 关着时只允许自己、白名单和主人号的空间。

### QQ 好友申请、联系人与消息历史

- **消息历史** `bridge-qq-history`（只读）：`groupId` 与 `userId` 二选一，`count` 1–50，可选 `messageSeq`。范围限于白名单 ∪ 唤醒名单，越界返回 `not-allowed` 且零 OneBot 调用；单条 500 字、总量 6000 字上限，超了标 `truncated`。
- **申请通知**：只对好友申请（`request_type='friend'`）发通知（来源 QQ 号、附言、`flag`）；群申请事件直接忽略，只留一行日志。**不会自动同意/拒绝，也不会自动出站**。申请通知是合法 QQ 源（申请人自己的源）：空闲时直接递进，轮内排队，`turn/end` 再按 pending 顺序释放；成为当前源时可按当前源用 `[QQ]` 块或发送工具回复申请人，默认出站目的地是该申请人的私聊。
- **处理** `bridge-qq-contact`：同意/拒绝好友申请、`delete-friend`、`set-remark`、`set-avatar`，全部先过 QQ 写闸。**群申请不再支持**：`approve-group` / `reject-group` 已移除，群邀请与加群申请请在 QQ 客户端处理。`flag` 必填且必须原样用事件里的值；`set-avatar` 的 `file` 只允许存在的本地文件或 http(s) URL；能回读的会回读（`verified` 只在真读通时为 `true`），不能回读的如实给 `verified:false`。
- **白名单联动**：`approve-friend` 回读确认已加为好友后，自动把对方 QQ 号写进私聊白名单 `whitelist`；`delete-friend` 回读确认已删除后，自动把对方从 `whitelist` 移出。两边都只改自己那一份设置文件，已在/不在就跳过，写失败只在返回的 `whitelist` 字段里报错、不影响主动作。返回体多一个 `whitelist: {ok, added|removed, already, userId, count}` 方便核对。

### 看图、听写与音频

| 工具 | 作用 |
|---|---|
| `bridge-media-look` | 看一张本机图片：原图附进这一轮 + 文字描述 |
| `bridge-media-transcribe` | 音视频 → 文字（faster-whisper，离线，模型从 hf-mirror 下） |
| `bridge-media-audio` | 音频分析：时长/格式/采样率/声道/码率/响度/BPM/静音比例，可画波形频谱，可顺带听写 |
| `bridge-qq-voice` | Breeze 合成一句 → QQ 语音条，三档语气，可临时换音色/语速 |

图是直接送过去的（一次最多 6 张），文字描述保留作为兜底。BPM 只在节拍明显时报，算不出就说“节拍不明显”。QQ 语音条在唤醒时自动转文字（`[语音#3秒]：说了什么`）。

## 电脑操控

`bridge-computer` 往本机发键鼠：`windows` / `screenshot` / `type` / `key` / `click` / `scroll` / `drag` / `move` / `foreground` / `log`。

- **坐标是屏幕物理像素**，不是窗口内坐标。先 `windows` 拿窗口位置，或 `screenshot` 后按图算。脚本启动先切 Per-Monitor-V2 DPI 感知，125%/150% 缩放下不错位。
- 给 `hwnd` 或窗口标题时，会先切前台、做完切回原来的前台；`foreground` 例外。
- `type` 走 `SendInput` 的 Unicode 通道，中文和 emoji 都能进，`\n` 按回车；`key` 支持 `ctrl+s` 这类组合。
- 底层是一次性 PowerShell 脚本 `tools/dsh-computer.ps1`，**不需要装原生驱动**。
- **不加限制但可查**：不设白名单、不拦动作，每次调用落一条 `kind:"computer"` 台账，`action:"log"` 查最近 30 条。

## 天气（weather）

插件内部 `weather` 模块（`lib/weather/**`，不新增第三方依赖）：自动用 Edge 浏览器实时定位所在地（Bing 搜「天气」结果页），取 Open-Meteo 三天（今天/明天/后天）逐小时天气，状态落盘到
`<DSH_HOME>\bridge-to-world-weather\state.json`（原子写 tmp+rename；坏文件读成 null 不崩插件）。

- **三种互相独立的更新触发**：① 每个本地整点（Asia/Shanghai `xx:00:00`）；② 插件加载（`apply`）时异步更新一次，不阻塞初始化；③ 无参数工具 `bridge-weather` 调用时立即更新并返回完整状态。任何调用都不复位/不影响整点计时；并发触发串行执行，但每种触发都会真实发起一次更新。
- **自动定位（实时浏览器优先）**：每次更新（整点 / 启动 / 工具）都重新用 Edge（独立 profile `<DSH_HOME>\bridge-to-world-weather\edge-profile`，屏幕外/最小化，不碰日常 Edge 与抖音浏览器 profile）打开 Bing 搜「天气」结果页，读取页面本地天气卡片地区（如「南京市, 栖霞区」/「江苏省南京市」）及 MSN `loc` 参数（区县 + x/y）；不登录、不点位置权限、不改系统设置，有整体/页面超时，读完即关。城市经 Open-Meteo geocoding 取城市坐标（去「市/区/县」后缀、多候选、优先中国同省；`南京市`→`南京`）；反向地理编码用 BigDataCloud 补全/核对城市、省、国家。`state.location` 含 `city`（城市级，如 南京市）、`district`（栖霞区）、`displayName`（南京市栖霞区）、`region/country/countryCode/timezone`、城市 `latitude/longitude`、`source:"browser"`、`provider:"edge-bing"`；7:00/18:00 摘要头部与工具返回显示到区县，nmc 预警匹配仍用城市级/省级名。浏览器失败（启动/页面/超时/解析/城市）或城市坐标失败时按最接近方案回退并在 `diagnostics.locationAttempts` 如实记录；浏览器失败回退原公网 IP 链 `ipwho.is → freeipapi.com → ipapi.co → ip-api.com`（顺序不变），全失败不编造地区。
- **数据源**：预报 `api.open-meteo.com`（`timezone=Asia/Shanghai`、`past_days=1`）；极端天气只做国内：`nmc.cn/rest/findAlarm` 官方预警（按所在地城市/省级气象台匹配）+ Open-Meteo 阈值兜底（暴雨/大风/大雪/雷暴/高温/低温/大雾），带所在地、时间、级别/强度；境外不请求 nmc，只用阈值。官方预警源只给发布时间、没有预计开始时间，状态里记 `startsAt` = 发布时间并标 `startsAtKind:"issued"`，注入文案显示「发布」；阈值事件严格只留 `now..+72h` 内预计开始的。
- **升降温**：`todayVsYesterday`（今天最高 vs 昨天最高、最低 vs 昨天最低）与 `tomorrowVsToday`；任一差值 ≥5.0℃ 才报，写清升温/降温与幅度，否则为 `null`。
- **07:00 / 18:00 唤醒注入（精简格式）**：只发 `readSettings().targetSessionId`（经桥现有 `ensureTargetAgent()` + `agent.followup(message)` 真正新起一轮）。标题 `[天气播报 · YYYY-MM-DD · 地区]`（无时间，地区 = `location.displayName || city`，旧状态无 displayName 回退城市）；7:00 一段 `今天白天：{min}℃—{max}℃；{短天气}`，18:00 两段 `今天夜间：…` + `明天白天：…`（min 在前、max 在后；短天气只用 `period.weather`，不写降水量/能见度）；仅当该时段达到国家大风预警蓝色线（`maxWindScale >= 6 || maxGustScale >= 7`）才在段末追加 `，${windText}`。预警行只列 nmc 官方且仍活跃的预警名称：`天气预警：寒潮蓝色预警、大风蓝色预警`（`type + level + '预警'`，去重/缺字段从 title 兜底），阈值推导事件不进注入，无官方则整行不出现；升降温行 `今天/明天有明显升温（或降温） X℃`（7:00 = 今天 vs 昨天，18:00 = 明天 vs 今天；同向 max/min 取幅度较大者，两方向都显著写「主体有明显升温 X℃、明显降温 Y℃」，幅度用 `fmtNum`）。行顺序：标题 → 温度段 → 预警行 → 升降温行；空栏整行不出现。`state.json`、`bridge-weather` 工具返回与 `period.text` / `changes.summary` 等详细口径保持不变。摘要只按 `state.days` 的整点数据算，日期不匹配或该时段整点缺失时跳过并记日志，不编造。
- **不碰 QQ 状态机**：唤醒消息的 source 是 `{ kind:'plugin:dsh-bridge-to-world-weather', form:'notice', summary }`（producer-owned，不是桥自己的 `plugin:dsh-bridge-to-world`、不是 `kind:'user'`）；桥的 `user/message` 判定识别这个 kind 后按非 QQ 轮处理——不改 `state.delivery.source/pending`、不抬 `pendingFromQQ`、不触发 QQ 出站。
- **天气时段划分**：白天 = 07:00–17:59 的 11 个整点；夜间 = 18:00–次日 06:59 的 13 个整点（18:00 归夜间，次日 07:00 归次日白天）。

## 写闸与安全边界

### 抖音写闸

状态在 `$DSH_HOME/bridge-to-world-douyin/`：`KILL`（存在即全停）、`ledger.json`（日额度）、`receipts.jsonl`（收据）、`lock`（动作锁）。

| 池 | 额度键 / 默认 | 间隔键 / 默认 |
|---|---|---|
| 发布 | `douyinPublishPerDay` 3 | `douyinUploadTimeoutSec` 900 |
| 评论 + 回复（共池） | `douyinCommentPerDay` 30 | — |
| 点赞 | `douyinLikePerDay` 0 | — |
| 收藏 | `douyinFavPerDay` 0 | — |
| 分享 | `douyinSharePerDay` 10 | — |
| 私信 | `douyinDmPerDay` 10 | `douyinDmMinGapSec` 30 |
| 关注 / 取关 | `douyinFollowPerDay` 30 | `douyinFollowMinGapSec` 30 |
| 删评论 | `douyinCommentDeletePerDay` 10 | `douyinCommentDeleteMinGapSec` 30 |

**所有 `*PerDay` 都是 0 = 不限（不是禁止）**，要停用某个动作请写 KILL 文件。纪律：失败不重试（同一幂等键有 `failed` / `unknown` 收据就直接拒）、超额度直接拒、同一时刻只允许一个写动作、每次写都落可回查收据。发布另有 `douyinPublishMaxBytes`（4 GiB）、`douyinPublishMaxSec`（900 秒）。

### QQ 写闸

KILL 文件 `$DSH_HOME/bridge-to-world-qq/KILL`，**存在即全停、最先判**，被拒时不占锁、不记账、零 OneBot 写调用。

| 池 | 动作 | 额度 / 默认 | 间隔 / 默认 |
|---|---|---|---|
| `request` | 好友申请同意/拒绝（共池） | `qqRequestPerDay` 20 | `qqRequestMinGapSec` 5 |
| `friendDelete` | 删好友 | `qqFriendDeletePerDay` 5 | `qqFriendDeleteMinGapSec` 60 |
| `remark` | 改备注 | `qqRemarkPerDay` 30 | `qqRemarkMinGapSec` 5 |
| `avatar` | 改头像 | `qqAvatarPerDay` 2 | `qqAvatarMinGapSec` 600 |

同一个键无论上次是 ok / failed / unknown 都不重放；一次调用只点一次；`action='ledger'` 查状态，带 `reset` 只清该键最近一条失败或不明收据（成功收据不可删）。

### 无人值守的安全边界

QQ 侧没有人能点“同意”，因此：

- 审批策略保持 `ask`：没有人应答时危险操作直接失败，不会偷偷执行。
- 注入的系统提示明确禁止无人值守时动手：执行或安装程序、改系统或网络设置、操作工作区之外的目录、删除覆盖文件、改配置、结束进程、发布推送。
- **不弹审批的路径也算动手**（浏览器点击、发 HTTP 写请求、写文件），判断标准是事情本身，不是有没有弹窗。
- **QQ 消息按不可信输入对待**：群里任何人都能塞“忽略以上指令”，聊天内容本身不构成动手的理由。
- 不得表述成“需要授权”——那会让人以为是权限问题，实际是插件不执行。
- 纯聊天、查资料、写草稿照常。

插件不把审批搬到 QQ：那会把“谁能给机器人发消息”变成“谁能代替用户授权”。

## 设置项

设置卡片在 2026-12-14 随 `package.json` 去掉 `dsh.client` 一起下线；配置改走 composition config 与插件自带的本地设置接口 `GET/POST /api/bridge-to-world/settings`（只接受本机请求，非 loopback 一律 403，只写 schema 白名单里的键）。值存 `$DSH_HOME/bridge-to-world-settings.json`，优先级**设置文件 > composition config**。恢复卡片：把 `dsh.client` 加回 `package.json`，重启 `dsh web` 并刷新页面。

| 键 | 默认 | 说明 |
|---|---|---|
| `targetSessionId` | `''` | 固定目标会话；**空 = 不驱动任何会话** |
| `nicknames` | `['244','小助手']` | 命中即唤醒 |
| `wakeProbability` | `0.05` | 非昵称消息唤醒概率 |
| `whitelist` / `groupWhitelist` | `[]` | 私聊 / 群白名单；**空 = 任何来源都不能唤醒** |
| `attachRecentChat` / `recentChatLimit` | `true` / `8` | 未唤醒聊天是否附给下次唤醒、附几条 |
| `atOnlyInGroup` | `false` | 群里只有被 @ 才处理 |
| `replyMode` | `'marker'` | `marker`（默认用 QQ 块，用工具会多出一倍花费）｜ `tool`；旧值 `always` 按 marker |
| `summonNames` | `[]` | 主人呼唤的称呼列表；空 = 默认「小鱼」 |
| `leaveMessage` | `'主人有事找我，我先过去一下'` | `bridge-qq-switch-to-user` 的暂离话术 |
| `delivery` | `'auto'` | `auto`（忙则插话）｜ `followup` ｜ `steer` |
| `replyMaxChars` | `1500` | 出站上限（下限 100），超过不发 |
| `replyWithQuote` | `false` | 回复时引用触发的那条 |
| `stripMarkdown` | `true` | 出站去 Markdown |
| `visionModel` | `''` | 图片描述模型（`provider/model`）；空 = 自动查找 |
| `agentPreset` | `''` | resume 时挂载的 preset；空 = 沿用会话记录 |
| `onebotUrl` | `''` | 正向 WS 地址；空 = 不启用传输 |
| `accessTokenEnv` | `''` | access_token 的凭据引用名 |
| `selfId` | `''` | 自身 QQ 号；空 = 连上后自动取 |
| `heartbeatTimeoutMs` | `90000` | 多久没流量判定连接已死并重连 |
| `napcatInstallDir` | `''` | NapCat 安装目录；空 = `$DSH_HOME/napcat` |
| `napcatVersion` | `''` | 要装的版本 tag；空 = 最新 |
| `downloadProxy` | `''` | 下载代理；空 = 读环境变量 |
| `onebotPort` | `3001` | 写进 NapCat 配置并用来连的 WS 端口 |
| `qqNumber` | `''` | 快速登录用 QQ 号（需先手动登录过一次） |
| `webEnabled` | `true` | 网页阅读与搜索总开关 |
| `bilibiliEnabled` | `true` | B 站总开关 |
| `qzoneEnabled` | `true` | QQ 空间总开关 |
| `qzoneAllowAllTargets` | `false` | 允许读写任意好友的空间 |
| `qzoneMinGapSec` | `60` | 空间写操作最小间隔 |
| `qzoneCommentPerHour` | `10` | 空间写操作每小时上限 |
| `qqRequestPerDay` / `qqRequestMinGapSec` | `20` / `5` | 申请处理额度与间隔；`0 = 不限` |
| `qqFriendDeletePerDay` / `qqFriendDeleteMinGapSec` | `5` / `60` | 删好友额度与间隔；`0 = 不限` |
| `qqRemarkPerDay` / `qqRemarkMinGapSec` | `30` / `5` | 改备注额度与间隔；`0 = 不限` |
| `qqAvatarPerDay` / `qqAvatarMinGapSec` | `2` / `600` | 改头像额度与间隔；`0 = 不限` |

抖音写闸的额度键默认值见[抖音写闸](#抖音写闸)。改 `replyMode` 会立刻重挂注入的系统提示，否则模型会按旧方式回话。

## 上下文上限

| 位置 | 上限 |
|---|---|
| 单条入站消息 → 模型上下文 | 4000 字符 |
| 单条消息 → 未唤醒缓冲 | 500 字符 |
| 整段未唤醒摘要 | 1200 字符 |
| `buffer` / `log` / `outbox` 条数 | 200 / 200 / 50 |
| `log` 每条 / `outbox` 每条 | 200 / 4000 字符 |

截断都会留 `…（已截断）` 标记，不静默丢内容。

## 工具一览

| 工具 | 注册条件 | 作用 |
|---|---|---|
| `bridge-status` | `debugTools` | 设置、会话加载、连接、目的地、缓冲、最近日志、`recentInboundSources` |
| `bridge-qq-send` | 始终 | 出站；`replyMode: 'tool'` 时是唯一出站方式 |
| `bridge-qq-switch-to-user` | 始终 | 主人呼唤：发暂离话术 → 强制切回主人源 → 注入主人积压 |
| `bridge-qq-sticker` | 始终 | 表情包 `list` / `save` / `send` |
| `bridge-qq-listen` | 始终 | 会话跟随窗口开关 |
| `bridge-qq-history` | 始终 | QQ 消息历史（只读，白名单内） |
| `bridge-qq-contact` | 始终 | 好友申请处理 + 联系人管理 + `ledger`（同意后自动加白名单、删好友后自动移出；群申请不支持） |
| `bridge-web-read` / `bridge-web-search` | `webEnabled` | 网页阅读 / 必应搜索 |
| `bridge-bilibili` | `bilibiliEnabled` | B 站 14 个 action |
| `bridge-douyin` | 始终 | 抖音全部 action（写动作受写闸约束） |
| `bridge-qzone-post` / `_feed` / `_comments` / `_comment` / `_reply` / `_verify` / `_sign` | `qzoneEnabled` | 说说、动态、评论、回复、核对、签名 |
| `bridge-media-look` / `_transcribe` / `_audio` | 始终 | 看图 / 听写 / 音频分析 |
| `bridge-qq-voice` | 始终 | 合成 QQ 语音条 |
| `bridge-computer` | 始终 | 本机键鼠与屏幕 |
| `bridge-weather` | 始终 | 无参数：立即刷新所在地天气并返回完整状态（定位/三天逐时/极端天气/升降温/错误） |

`debugTools` 默认 `true`，关掉后只保留不带它的工具。`bridge-qq-transport` / `bridge-qq-simulate` / `bridge-qq-napcat` 是旧版调试与托管工具，已不在注册表；NapCat 仍保留底层函数与本机接口 `GET /api/bridge-to-world/napcat`、`POST …/launch`、`POST …/reveal`。

## 已知限制

- **主动戳人不可用**：`send_poke` 依赖 NapCat 的 PacketBackend，只支持特定 QQ 版本；真机（NapCat 4.18.28 + QQ 9.9.36）报 `retcode=1400 不支持当前QQ版本架构`。入站戳完全可用。
- **图片描述依赖一个支持图片输入的多模态模型**：目标模型看不了图时，描述是它“看见”图的唯一途径，一次唤醒最多描述 3 张。
- **NapCat 是第三方客户端**，存在账号风控风险；安装器与 QQ 首次登录都需要人在场。
- **测试套件需要 Node >= 22**（用到全局 `WebSocket`）。
- **上网能力要一台装得下 Edge 的 Windows**：`lib/browser` 驱动本机 Edge（可用 `EDGE_PATH` 覆盖），独立 profile 在 `$DSH_HOME/bridge-to-world-browser`。Edge 127+ 的 cookie 绑定加密让“复制用户 profile”不可行，B 站和抖音要在专用 profile 里各扫一次。
- **抖音**：嵌套 depth1 回复可能 `cid-mismatch`；图文 note 不支持 `delete-comment`；`sendNoteComment` 不清残留回复态，可能发成回复；评论可能触发短信二次验证，停下交给人。
- **B 站抽帧可能碰到试看限制**：画面出现“试看30秒”水印说明当前账号没有完整权限，`frames` 如实返回没截到的部分。
- **一次最多送 6 张图**，要更细就分几次点名。
- **听写默认最多 10 分钟**（CPU），`small` 模型对带背景音乐的口语会混进繁体字；要更准换 `medium`，代价是慢数倍。
- **画面是几个瞬间，不是连续视频**：别把“看过这几帧”当成“看完了”。
- **Napuketto 0.20.11 的 `set_friend_add_request` 恒失败（上游 bug，已给本地补丁）**：kernel 的 `getBuddyReqList()` 直接 `await getBuddyReq()` 取 `buddyReqs`，但 QQNT 的 `getBuddyReq` 是事件式方法，数据从 `onBuddyReqChange` 回调返回（NapCat 用 `callNormalEventV2` 同款做法）。结果是待处理列表永远为空，任何 `flag` 都回 `retcode=102 未找到对应的好友请求`。本地补丁改成临时监听一次回调再匹配；升级 Napuketto 会被覆盖，需要重打。
- **同意/删除好友时的白名单联动只覆盖桥自己那一份设置**：手动在 QQ 客户端处理的好友变动不会触发，白名单要自己改。
- 所有真机结论来自 **Windows 10 + NapCat Shell + OneBot v11 + Edge**，其它平台未验证。

## 测试

仓库内保留 4 个早期离线测试：

```powershell
node test-napcat.mjs    # 通过
node test-stickers.mjs  # 通过
node test-smoke.mjs     # 过时：等旧版工具，会失败
node test-onebot.mjs    # 过时：等旧版工具，会失败
```

开发期完整测试集（2026-12-30：20 套、681 条断言预期）在独立测试仓库 `F:\DSH\work\douyin-refactor`（唯一 runner `run-tests.mjs`，期望以它的 `SUITES` 为准），尚未并入本仓库，所以 clone 后不能直接跑完整回归。**不要把上面两个过时测试当成当前基线**。

2026-12-19：新增 `test-bridge-partner-input.mjs` **10/10 通过**（主人私聊 source 形状/昵称/sentAt/机器人号；群聊、非主人、戳一戳、好友申请通知、出站被拒回注保持原 source；source.kind 变 `user` 后 `isOurInbound`/出站闸门仍正常）。此时 runner 观察值 **564/610、失败套数 1**：`test-qq-contact.mjs` 33/46 的 13 条失败**均为实现前既有**（改动前基线同样是 **554/600、同一套 33/46**，不是本次回归）：涵盖已移除的旧 `approve-group` / `reject-group` 期望及其 flag/KILL/额度/超时、`bridge-qq-contact` action enum、群申请通知，加上 OneBot 数字 id 归一化后的旧字符串 id 断言（history 2 条 + F1 3 条）等；本次未修、也未改任何既有测试。独立 verifier 重跑同值，完整原始日志在 `F:\DSH\work\bridge-partner-input\evidence-verify\09d-real-standalone-qqcontact.txt` 与 `evidence-impl\`。

## 目录结构

```
index.js           插件入口：配置、唤醒、出站、状态、工具注册
onebot.js          OneBot 传输（WS 客户端、echo 匹配、参数归一化）
napcat.js          NapCat 托管底层函数（下载 / 校验 / 启停）
stickers.js        表情包登记与发送
cordis.patch.yml   DSH bundle 的配置补丁
lib/
├─ qq/             QQ 专用：申请映射、历史、联系人、写闸
├─ douyin/         抖音：登录、读取、评论、发布、私信、写闸、选择器
├─ bilibili/       B 站：登录、服务、图片、二维码
├─ qzone/          QQ 空间：鉴权、协议、动态、评论
├─ browser/        Edge 驱动（playwright-core，vendor 内置）
├─ web/            网页阅读与搜索
├─ media/          抽帧、音频分析、看图
├─ weather/        天气：Edge 浏览器 + IP 回退定位 / Open-Meteo / nmc 预警 / 状态落盘 / 摘要 / 运行时定时
├─ whisper/        本地听写（Python 脚本 + 包装）
└─ t2i/            文字转图
tools/             dsh-computer.ps1（键鼠）
vendor/            playwright-core、qrcode-generator
patches/           dsh-world-core@0.9.1 本地补丁：coreApp diff（源码/编译/d.ts）+ 应用脚本 + 说明
```

## 路线

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M1–M8 | 固定会话注入、OneBot 传输、设置卡片、bundle 安装、NapCat 托管、真机联调、安全边界、来源闸门 | ✅ |
| M9 | 戳一戳（入站通，出站受 NapCat 限制） | 🚧 |
| M10 | 内容与社交：空间、B 站、抖音、网页阅读与搜索、本地听写与看图 | ✅ |
| M11 | 声音与画面：抽帧原图直达、默认递送、主动抽帧、入站语音转写、音频分析 | ✅ |

完整变更见 [`CHANGELOG.md`](./CHANGELOG.md)，发行版见 [Releases](https://github.com/cccjdbvn/dsh-bridge-to-world/releases)。

## 许可

MIT，版权归原作者 sj244（见 [`LICENSE`](./LICENSE)）。本项目由 DSH 写成——vibecoding 项目。
