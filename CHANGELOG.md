# Changelog

本文件记录本插件的所有重要变更。

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

后续开发的新功能在此累积，**不影响已发布的稳定版本**。
需要长期跑在某个稳定点上的实例，请按下方「安装方式」锁定 tag 安装。

### 新增

- **兼容 OpenClaw 7.1（跨版本支持）**。此前插件只在 9.4 上验证过，实际在 7.1 上
  **整个插件加载不起来**：ESM 的具名导入是**链接期**校验的，缺名直接抛
  `SyntaxError: … does not provide an export named 'X'`，模块图实例化失败 ⇒
  现象是"渠道压根不出现"，而不是报个错还能跑。具体有 3 个符号在 7.1 上不存在，
  外加 1 个"运行时对象成员"（不是 import，静态检查查不出来）：

  | 位置 | 9.4 原生写法 | 7.1 回退写法 | 7.1 |
  |---|---|---|---|
  | `gateway.ts` 就绪/停止状态补丁 | `channelReadyPatch` / `channelStoppedPatch` | 本地等价字面量（字段形状照 9.4） | ❌ 无 |
  | `inbound.ts` 路由 + 信封 | `resolveChannelInboundRouteEnvelope` | `resolveInboundRouteEnvelopeBuilderWithRuntime`（喂 `channelRuntime`） | ❌ 无 |
  | `inbound.ts` turn 派发 | `channelRuntime.inbound.dispatch` | `inbound.dispatchReply` + 插件侧补齐装配字段 | ❌ 无 |
  | **8.2** | 上面前两项已有；第三项 `inbound.dispatch` 也有了 | — | — |

  统一收口在新的 `src/sdk-compat.ts`：**命名空间导入 + 运行时能力探测 + 就近回退**，
  有三条约束：
  1. **不判断版本号**（版本与能力不是一一对应，白名单会过期）；
  2. **9.4 一律走原生分支**，回退分支在 9.4 上是死代码 ⇒ 对 9.4 **行为零变化**；
  3. **回退必须留痕**：第一次走到回退时打一条 `[whatsapp-evo][compat]` 的 warn，
     说明"降到了哪一级、为什么降"，否则线上问题无法回溯。
     两条路都没有时**明确抛错**，不静默降级（静默只会变成"消息全丢"）。
- `peerDependencies.openclaw` 从 `>=2026.9.4` 放宽到 **`>=2026.7.1`**（不改就是自相矛盾）。
- `src/sdk-compat.ts` 顶部带一张 **7.1 / 8.2 / 9.4 三版符号差异表**，作为改这层时的判据来源。

### 修复

- **`verify:sdk` 门禁的两个盲区**（这正是 7.1 破损能溜过去的原因）：
  ① 原脚本只认 `import { A } from "…"`。跨版本兼容层改用 `import * as ns` 后，
  那些 import 会从门禁里**静默消失**（不报错，只是不再被检查）⇒ 现在两种写法都覆盖，
  并把 `ns.member` 当"必须存在"、`probe(ns, "member")` 当"允许缺席"（探测的语义），
  源码里的 `// sdk-required: X` 可把探测点升回"必须存在"。
  ② 原脚本只对着 `../openclaw` 一套核对，而那是 **9.4 源码仓库** ⇒
  "符号全绿"只说明 9.4 没问题。现在 `--openclaw=` **可重复**，默认把本机能找到的版本各跑一遍，
  并按版本打印"探测点生效 / 缺席(走回退)"，一眼看出哪些回退分支会在哪版生效。
  ③ 顺带修掉一个假阳性：正则跑在**原始文本**上，注释里出现的
  `import { X } from "…"` 会被当成真导入 ⇒ 现在先去掉整行注释再匹配。
  ❌ 仍未覆盖**运行时对象上的成员**（如 `channelRuntime.inbound.dispatch`），
  这类差异只能靠真实例测试兜，脚本结论里会显式提醒。
- **安装命令写错了 spec 前缀**：本文档此前给的是 `git+https://…`，而该写法不满足 openclaw 的
  `startsWith("git:")` 判定，会被当成 npm spec 拒掉，报
  `unsupported npm spec: URLs are not allowed`（日志还会先打
  `WARNING - Installing plugin from npm registry`，极易误判成网络/权限问题）。
  现统一为 `git:<repo>@<ref>`，并补上非交互 shell 必需的 `--force --accept-capabilities`。
- **agent 主动发送失败时没有任何日志**：`message` 工具与定时任务走的两条出站路径此前传的是
  `noopLogger`，而它们的 ctx 上本来就没有 logger（`ChannelMessageSendTextContext` 只有
  `cfg/to/text/accountId`）⇒ 一旦 EVO 拒绝（401 / 400 / 超时）就是**静默失败**。
  现改为从模块级取日志器（`logger.ts` 的 `setChannelLogger` / `getChannelLogger`，
  由 gateway 启动账户时用宿主的 `ctx.log` 注入），并在 `sendEvoText` 抛出前记一条含
  **状态码 + 实例名 + 脱敏号码**的失败日志。被动回复路径（`inbound.ts`）行为不变。
- **gateway 只用 `console` 打日志**，绕过了宿主的日志路由。现改为 `ctx.log ?? console`
  （`ChannelGatewayContext.log` 是宿主提供的 `ChannelLogSink`）。

### 文档

- 新增 **`.gitattributes`**（`* text=auto eol=lf`）与 **`.editorconfig`**：把行尾钉死为 LF。
  此前 Windows（默认 `core.autocrlf=true`）上 `git add` 会刷一串
  `warning: … LF will be replaced by CRLF the next time Git touches it`。
  提交内容本来就已经是 LF（正确），但那串警告真正预告的是「下次 checkout 会把**工作区**改成 CRLF」，
  也就是"整文件 diff"的来源。加上本文件后，仓库行尾不再依赖每位开发者的本地 git 配置。
  ⚠️ 其中 `dist/**` 刻意保持 **text**（不可标 `binary`）：Windows 的 tsc 输出 CRLF、CI 的 Linux 重建输出 LF，
  标成 binary 会让两者永远对不上，CI 的 dist 新鲜度检查就会误报失败。
- README「开发与验证」的闸门说明从"四道"更正为**六道**（此前漏了 `verify:manifest` 与
  `verify:exports`），并注明 `verify:sdk` 需要同级 openclaw 源码、**CI 里故意不跑**。
- 修正 README 内两处过期交叉引用：「两个硬要求」→「四个硬要求」、「四个校验脚本」→「六个校验脚本」。

### 内部整理

- 号码形状判据（E.164 纯数字，10~15 位）从 `channel.ts` 的内联正则提到 `constants.ts`
  成为具名常量（`WHATSAPP_NUMBER_MIN_DIGITS` / `WHATSAPP_NUMBER_MAX_DIGITS`），
  并在 `evo-client.ts` 的 `toEvoNumber` 处交叉引用，说明它**刻意不校验位数**
  （群 JID 的号码段本身也是纯数字，拦不住，由 `payload.ts` 更早一步按 `@g.us` 丢弃）。
  **行为不变**，只是消除"改一处忘另一处"的风险。

---

## [0.2.0] - 2026-09-24

**当前稳定可用版本。** 经 UAT 端到端联调验证：入站回调 → agent 应答 → 出站送达全链路正常。

### 修复

- **插件清单的分类枚举**：`openclaw.plugin.json` 的 `categories` 之前用了宿主不认的值，
  导致插件"装上去但不加载"，且只在实例日志里留一条 warn 级别的提示，很难察觉。
  现改为合法的 `["channels"]`，并新增 `verify:manifest` 脚本从宿主源码反查枚举，防止再次写错。
- **移除 `zod` 依赖**：该依赖并非必需，却会拖累实例内的安装过程。
  移除后 `package-lock.json` 只剩 3 个 `resolved`，全部指向公共 registry。
- **lockfile registry 规范化**：原先 lockfile 里混入了内网 registry 主机名，
  在实例内 `npm install` 会报 `EALLOWREMOTE`，同时把内网域名泄漏到公开仓库。
  现统一为 `https://registry.npmjs.org`，并新增 `verify:lockfile` 门禁。
- **`config-schema` 的过期导出**：修正了一处失效的模块导出，
  并新增 `verify:exports` 脚本校验全部 94 处相对具名导入。

### 新增

- `verify:sdk` —— 校验用到的 `openclaw/plugin-sdk/*` 子路径与符号在宿主源码中真实存在。
- `verify:manifest` —— 校验插件清单的分类枚举与宿主一致。
- `verify:exports` —— 校验相对模块的具名导入都能找到对应导出。
- `verify:legacy` —— 确认仓库内无旧方案（Meta Cloud API）残留。
- `verify:imports` —— 确认所有相对 import 都能解析到实际文件。
- `verify:lockfile` —— 确认 lockfile 的 `resolved` 只指向公共 registry。
- `npm run verify` —— 上述 6 项的一次性聚合入口。
- `src/__tests__/manifest-parity.test.ts` —— 清单与 schema 的一致性测试。
- CI 工作流新增 **dist 新鲜度检查**：`dist/` 是刻意入库的编译产物（Git 方式安装的插件
  必须自带），忘记 `npm run build` 就提交的后果是"插件不加载"，该检查用于兜住这类静默故障。

### 说明

本次变更集中在**"能被正确安装与加载"**上，不涉及业务逻辑改动，
因此既有渠道行为保持不变，可平滑替换。

---

## [0.1.0] - 2026-09-22

首个版本。

### 新增

- WhatsApp 渠道插件（经 EVO 平台 / Evolution API 接入）。
- 接收 EVO 标准化后的入站消息，交由 agent 运行时处理，
  再经 EVO 把回复发回客户。
- 插件结构：`index.ts` / `api.ts` / `runtime-api.ts` / `setup-entry.ts` + `src/`。

### 设计要点

- **Meta 凭证不经过本插件也不经过 controller**：验签、去重、标准化与凭证保管全部由 EVO 负责，
  本插件只处理 EVO 已经标准化的报文。
- 出站走 EVO 的发送接口，回复链路的最终投递由 EVO 完成。

---

## 安装方式

> ⚠️ spec 前缀是 **`git:`**，不是 `git+https://` —— 见 README「安装与启用」。
> 写成 `git+https://` 会被当成 npm spec 拒掉，报 `unsupported npm spec: URLs are not allowed`。
> `--force` 与 `--accept-capabilities` 在非交互 shell（post-start 脚本）里是必需的。

### 方式一：跟随最新（开发环境）

```bash
# 安装 main 分支最新代码；改完 push 即可在实例里重装生效
openclaw plugins install git:github.com/ChihiroAF/openclaw-channel-whatsapp-evo@main \
  --force --accept-capabilities
```

### 方式二：锁定稳定版本（推荐用于联调与生产）

```bash
# 锁定到某个 tag，后续 main 上的开发不会影响该实例
openclaw plugins install git:github.com/ChihiroAF/openclaw-channel-whatsapp-evo@v0.2.0 \
  --force --accept-capabilities
```

> ⚠️ `dist/` 是入库的编译产物。若从源码目录直接安装而非走 git，
> 请先执行 `npm run build` 再安装，否则插件不会加载。

---

## 维护备忘

发布新版本前请依次执行，全绿再打 tag：

```bash
npm run build      # 重新编译 dist（必须，且结果需与入库版本一致）
npm run verify     # 6 项门禁
npm test           # 纯逻辑层单测
git status --porcelain   # 应无输出，确认 dist 已是最新且无遗留改动
```

然后更新本文件的 `[Unreleased]` 区块，改 `package.json` 版本号，再打 tag。

[Unreleased]: https://github.com/ChihiroAF/openclaw-channel-whatsapp-evo/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/ChihiroAF/openclaw-channel-whatsapp-evo/releases/tag/v0.2.0
[0.1.0]: https://github.com/ChihiroAF/openclaw-channel-whatsapp-evo/releases/tag/v0.1.0
