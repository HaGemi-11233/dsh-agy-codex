# dsh-agy-codex

本仓库是三端研发主线。运行 `npm run upgrade -- --dry-run` 预览，再用 `npm run upgrade` 从双端切换或更新现有安装。多套桥并存时可追加 `-- --profile=desktop`。共享模块的回移、回滚边界及验证步骤见[维护记录](docs/bridge-compat-20261212.md)。

零第三方依赖的 **DeepSeek Harness (DSH) × Antigravity (AGY) × Codex (GPT)** 三端统一桥接中心。

通过本地 HTTP 桥接服务、三域最小权限密钥（`read` / `consult` / `exec`）、零跳对端问诊/盲审通道与 `handoff/v2` CAS 交接协议，将三端能力分工协同：

- **DSH（宿主执行端）**：承载桥接服务插件（`@local/dsh-agy-codex`），负责写码实施、批量脚本与编译/单测验收（`dsh_exec`）。
- **AGY（薄客户端 `clients/agy-plugin`）**：负责架构设计、任务拆解、分块契约（`bridge_plan_chunks`）与结论裁决，提供 PreInvocation 转向钩子与 CLI Sessions 侧栏 UI。
- **Codex / GPT（薄客户端 `clients/codex-plugin`）**：负责只读算法问诊（`codex_consult`）与只读盲审（`codex_review`），不经过 DSH LLM 跳数（Zero-Hop），服务端强制锁定 `read-only` + `approvalPolicy: "never"`。

---

## 在 DSH 里外派和查看进度

在 DSH 输入框的模型选择器左侧，点 **外派 · 自动**，选 **优先 AGY** 或 **优先 Codex**。DSH 仍负责主对话。这个选择会在当前会话里告诉助手，适合外派的工作优先交给谁。可以随时切回自动。不会把每条消息原样转发，重启宿主后恢复自动。

从左栏 **自动化任务** 下方打开 **Bridge 会话**。如果收起了入口，可以在 **更多** 中找回。按状态筛选或搜索项目、任务和模型，也可以单看 AGY 或 Codex。展开一条记录看结果，点 **打开 DSH 原会话** 继续讨论。列表最多显示最近 200 项，优先显示仍在运行的任务。后台任务读取本地记录，普通同步调用只保留本次启动以来最近 100 项。

### 在 DSH 中找回旧的 Agent 调用

打开侧栏的 **会话 → 视图选项**。在「普通会话」中选「隐藏已归档」「全部普通会话」或「仅看手动归档」。下方的 **显示 Agent 会话** 默认关闭。打开后，任一普通会话视图都会额外显示已结束的纯 Agent 调用。切换普通会话筛选会保留开关状态。

点 **只看 Agent 会话** 可以单独查看这些调用，再点一次返回之前的列表。切换视图不会改变 DSH 归档状态或删除原文。

会话里的 `user` 也可能是插件代发。Bridge 会核对来源。只要有人工续聊、手动命令或不能确认来源的输入，就保留整条会话。

进入 **Bridge 会话 → 调用历史**，点 **识别旧会话 → 开始识别**。这一步在本机对照 DSH 会话、AGY 和 Codex 的工具调用回执、项目路径和派发时间，只建立索引。旧版已经带有 Bridge 调用标记的会话也可以识别。没有可靠证据的普通会话保持原状。索引不会授予外部客户端新的读写权限。

展开工作区可以看到发起会话对应的开发系列，再展开系列可按时间查看每一轮。同批并行任务列在同一轮。版本来自派发标题或系列标题里明确写出的版本号。可以搜索版本、任务或会话 ID，也可以复制发起会话 ID。

在调用历史中，点 **移回侧栏** 可保留自动归组的会话。点 **预览 DSH 归档**，核对并勾选本次要整理的任务。归档交给 DSH 执行，原文和 ID 都保留。要让某个项目今后自动整理，在项目下点 **开启 DSH 自动归档**。已完成的调用需静置 24 小时，空会话需静置 7 天。运行中、待确认、置顶、人工接手和来源不明的会话会跳过。点 **恢复** 后会保留该会话。

## 在 AGY 中用新对话继续

在空闲对话底部点 **新对话继续**。Bridge 会在同一工作区开一个新对话，复制并填入一条简短的提示。输入框有未发送的文字时，选 **带上草稿** 可一起带过去。核对后自行发送。原对话保留，创建时不会调用模型。

点击后，Bridge 会为核实过的新对话申请 5 分钟的只读授权，仅限原 AGY 对话的可见文字。发送原样提示时会再次申请。等了 6 分钟也可以继续，空闲本身不会触发模型或生成交接文件。

如果上次的简短回复已经说清进度、请你做什么、反馈后检查什么，续聊提示会让 AI 先读这一条。比如“已同步登录修复，请重启客户端。回复后我会核对登录日志和版本。”其他情况先读最近 6 条。把“已重启”或实测现象写在提示下方再发送，AI 就能按反馈继续。

Bridge 只在准备续聊时检查原会话末尾，剪贴板不包含旧消息。新对话用 `dsh_quote_session` 的 `view="dialogue"` 和 `lastTurns=1` 或 `lastTurns=6` 读取文字，信息不足再按 `fromTurn`、`toTurn` 向前补读。明确指定轮次时优先按指定范围读取。

AGY 桌面通过插件自带的 `bridge_handoff` 后台服务加载按钮。底栏需要本机 AGY 已启用可验证的本地调试连接。未找到唯一窗口、窗口太窄或没有该按钮时，可在 **Bridge 会话** 选中一条 AGY 记录，点 **新对话继续**，复制草稿到新会话。若创建结果待确认，请先查看会话列表，避免重复创建。

## 插件设置

在 AGY 侧栏打开 **Bridge 设置**。拿不准就选「正常用」。只想让一个应用省着用，直接改它自己的选项。

| 想做什么 | 点哪里 |
| --- | --- |
| 只让 AGY 省一点 | 工作模式与预算 → AGY 用量偏好 → 尽量省 → 保存。保持默认用量偏好不变，不会影响 Codex |
| 恢复正常 | 选「正常用」固定为常规模式。想跟着默认设置一起变，选「跟随默认」 |
| 一起调整 | 工作模式与预算 → 默认用量偏好。先看预览再保存，应用单独选择、模型和权限会保留 |
| 不想按剩余额度调整外派 | 工作模式与预算 → 按应用单独设置 → 勾选「外派时不考虑 AGY 剩余额度」或对应的 Codex 开关。两者可分别开启 |
| 换默认模型，保留例外 | 模型与场景 → 默认模型。高级设置里可单独指定 AGY 或 Codex 的模型。优先使用本次指定，其次是应用单独选择，最后是默认模型。选「使用上面的默认模型」可取消例外 |
| 同一项目的会话放一起 | 协作与等待 → 按项目或任务分组、刷新与用量 → 默认分组 → 按项目 → 保存。同一系列开发任务可选「按任务」 |
| 收起已完成的 DSH 会话 | 协作与等待 → DSH 会话整理 → 设置自动归档与整理 → 选工作区。自动归档开关立即生效 |

日常开发选「正常用」。经常翻长记录、通常只看开头时，选「尽量省」。经常需要补读后半段时，可选「少做限制」。这些偏好不会改变订阅、模型速度、新回答长度或任务完成时返回的结果。关闭「用量提示」只改变提示。

勾选后，DSH 会收到该应用无需因剩余额度降档或改派的说明。Codex 侧目前没有独立的额度自动降档器。额度数字仍可查看，历史预览、会话提醒、读取去重和服务实际限额保持原样。两个设置入口都支持保存。

AGY 和 Codex 默认跟随全局偏好。单独选过的应用，即使选的和当前默认一样，也会保留自己的选择。手动填过的提醒数值同样保留，无需额外固定。要重新跟随，应用选「跟随默认」，单项数值点「恢复继承」。保存前的预览只列出实际会变的用量规则和前后数值。

<details>
<summary>每档实际读多少，什么时候提醒交接？</summary>

下面用一条 6,000 字符的 DSH 历史回复举例。数字是默认回看时取到的原文字符数。

| 偏好 | AGY 回看 | Codex 回看 | AGY 首次提醒 | AGY 提示需要交接 | AGY 工具调用交接提醒 | AGY 连续大量读写提醒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 尽量省 | 1,200 | 1,200 | 40,000 Token | 80,000 Token | 12 轮 | 2 次 |
| 正常用 | 6,000 | 3,000 | 65,000 Token | 120,000 Token | 20 轮 | 4 次 |
| 少做限制 | 6,000 | 6,000 | 80,000 Token | 150,000 Token | 32 轮 | 5 次 |

只有助手未指定读取长度时才使用默认预览。原文保留，需要时可读全文。先读预览再取全文，有时反而会多读一次。

AGY 能读到当前上下文用量时，会在首次超过预警线时提醒收尾。回落后再超过会重新提醒。达到交接线时仍会单独提示。累计工具调用达到表中轮数也会提示交接，通常在八成时先预警。连续大量读写达到表中次数时，AGY 会建议减少重复操作。

切档不会自动中断或转交任务，也不会改变等待时间、读取去重、模型或权限。

</details>

也可以直接告诉 AGY「只把 AGY 的用量偏好改成尽量省，其他应用、模型和权限都不动。改完回读告诉我。」

<details>
<summary>给代改设置的 AI</summary>

1. 在有 `dsh_settings` 的客户端调用 `{"action":"get"}`，记下 `revision`，在 `view.fields` 确认目标字段以及 `savedValue`、`effectiveValue`、`source`。缺字段先检查安装和版本。没有工具时给出以上点击路径。
2. 只改指定项。例如读取到修订号 12，调用 `{"action":"patch","expectedRevision":12,"overrides":{"endpointQuota.agy.mode":"economy"}}`。实际使用刚读到的修订号。Codex 对应 `endpointQuota.codex.mode`。可选 `economy`、`balanced`、`turbo`、`inherit`，依次对应「尽量省」「正常用」「少做限制」「跟随默认」。旧数字字段 `tokenBudget` 和 `requestSoftLimit` 仅兼容保存，不能用来设置硬限额。
3. 只有要求改整体偏好才用 `basePreset`，先用 `{"action":"preview","nextPreset":"economy"}` 查看 `changes` 里的生效前后值。保留用户手调的数值，只有用户要求恢复继承时才用 `unsetKeys` 移除对应键，如 `modeBudget.maxRounds` 或 `modeBudget.rateLimitNudgeAfterCalls`。改默认模型用 `modelScene.defaultModel`，单独选模型用 `modelScene.agyModel` 或 `modelScene.codexModel`。取消单独模型选择用 `unsetKeys` 移除该键，指定 `auto` 仍属单独选择。
4. 重新 `get` 核对修改和未改项，遇版本冲突先重读。默认分组、刷新和面板用量查询只保存在面板本地，不写入共享设置。

</details>

## 环境要求

- Node.js `>= 22.0.0`（零外部 npm 依赖）
- DeepSeek Harness 桌面端。排障时记录「关于」中的 Harness 版本，另记桥插件版本。Electron 版本是桌面运行时版本。
- 可选对端 CLI：`agy` / `codex`

### 升级 DeepSeek Harness

1. 首次启动 0.4 前，如需保留回退条件，先按[官方工作区迁移说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/docs/upgrade-guide/v0.4.0-alpha.1/workspace-environment/guide.zh.md)备份工作区、定时任务和需保留的会话。新版写入的会话事件也可能影响回退。
2. 先只升级 Harness。重开后检查「Bridge 会话」和输入框旁的「外派」，再从客户端检查桥连接、工作区子目录和新建会话归属。若异常，先运行 `node scripts/upgrade.mjs --profile=desktop --dry-run --skip-permissions` 查看挂载或客户端是否需要修复，保留输出再决定是否重装。
3. 桥按宿主提供的接口读取旧版工作区路径或 0.4 默认环境的主目录。路径相同时无法唯一确定工作区，桥会返回 `WORKSPACE_AMBIGUOUS`。请为目标工作区选用唯一的主目录。遇到 `WORKSPACE_LOOKUP_FAILED`，先检查默认环境和目录是否可用。

---

## 目录结构

```text
dsh-agy-codex/
├── dsh-plugin/                 # DSH Cordis 宿主插件（桥接服务端、安全策略、双驱动、宿主适配器）
│   ├── index.js                # 插件入口（bootPlugin、挂载 hostAdapter 生命周期监听与 HTTP 桥）
│   ├── cordis.patch.yml        # Cordis 挂载补丁（默认 allowedWorkspaces: []）
│   └── lib/
│       ├── core/               # bridge-server / bridge-store / dsh-host-adapter / exec-engine / security-policy / unified-ledger / dialogue-library
│       ├── drivers/            # agy & codex 驱动与错误分类
│       ├── orchestration/      # chunk-planner（多块独占文件与 DAG 校验）
│       └── tools/              # DSH 侧工具定义
├── clients/
│   ├── agy-plugin/             # Antigravity 薄客户端（MCP stdio、hooks、rules、CLI Sessions UI）
│   └── codex-plugin/           # Codex 薄客户端（MCP stdio、tri-bridge skill）
├── contracts/                  # JSON Schemas（handoff-envelope / adversarial-finding / ledger-event）
├── scripts/
│   ├── install.mjs             # 可回滚安装与切流脚本（支持 --dry-run）
│   ├── upgrade.mjs             # 日常原子刷新与跨版本升级脚本（支持无 Codex CLI 时仅刷新 AGY）
│   ├── doctor.mjs              # 离线自检门禁（12 项检查，含已安装客户端 SHA-256 漂移校验）
│   ├── sync-dialogue-library.mjs # 离线对话库构建/诊断 CLI（--check-capabilities / --dry-run / --force）
│   └── gate-and-sync.mjs       # 单测 + 静态扫描 + doctor 一体化门禁
└── tests/                      # Phase 1 / Phase 2 自动化测试套件（161 tests）
```

---

## 快速开始与验收

```bash
# 1. 运行全量单元测试
npm test

# 2. 运行离线自检（仅使用临时目录与随机端口，不触碰本机 ~/.dsh）
npm run doctor

# 3. 一体化门禁（单测 + 静态安全扫描 + doctor）
node scripts/gate-and-sync.mjs --skip-live-sync

# 4. 预览安装计划（不修改本机配置）
npm run install:dry-run
```

---

## 核心安全与架构特性

1. **三域密钥隔离（3-Scope Auth）**
   - `readSecret`：`tri_status`、`dsh_context`、`dsh_wait`、`dsh_notify`、`dsh_ask`、`dsh_approve`、`dsh_quote_session`、`dsh_cli_sessions`
   - `consultSecret`：`codex_consult`、`codex_review`、`bridge_plan_chunks`
   - `execSecret`：`dsh_exec`、`dsh_create_session`、`dsh_send_message`、`dsh_cancel_turn`
   - 客户端按工具名自动注入对应域密钥，越权由服务端直接返回 `403 INSUFFICIENT_SCOPE`。
2. **零跳对端问诊/盲审与冷启动只读门禁**
   - `AGY ⇄ 桥 ⇄ Codex` 直连，服务端强制 `hopDepth === 0`（防递归调用 `403 RECURSIVE_CONSULT_DENIED`）。
   - 未配置 `allowedWorkspaces` 且尚未登记任何工作区时，只读 `codex_consult` / `codex_review` 仅对真实 Git 仓库开放冷启动只读入口，同时使用原始路径与 `fs.realpathSync` 双重校验敏感凭据路径黑名单；一旦存在已登记工作区，未登记目录立即返回 `WORKSPACE_OUT_OF_SCOPE`。
   - `/bridge/peer/codex/consult` 兼容 `question` 参数别名（显式 `prompt` 优先）。
3. **DSH 宿主派发与事件回执同步（DSH 44.7.0+）**
   - `sessionController.prompt(request, abortSignal)` 传入结构化 `content`、唯一 `requestId` 与独立 `AbortSignal`，仅在宿主返回 `accepted: true` 时报告 `transport: "host"`。
   - 会话创建期按宿主签名调用 `permissionPresets.set(agent.session, mode)` 与 `approval.setPolicy(agent, policy)`。
   - 插件启动时挂载 `hostAdapter.attachLifecycleListeners()`，按 `(session, event)` 双参数监听 `session/event`：跟踪 `turn/start` / `turn/end` 运行态，过滤 `reasoning` / `thinking` 块，将 `assistant/message` 写入 `BridgeStore` 并实时唤醒 `dsh_wait`。
4. **三端对话库与默认稀疏回传**
   - `dsh_dialogue_library`（read 域）提供 `list` / `search` / `status`，支持 `query`、`providers`、`scope`、`limit`、`cursor`、`jobId`、`verbose`；回包行与 `dsh_quote_session` 入参同构，构成 `list → search → quote` **零转换闭环**，翻页只用 `cursor`。
- `dsh_quote_session` 读取 `view="dialogue"` 时，若返回 `nextCharOffset`，请保持 `provider`、`sessionId` 和 `returnedRange` 中的 `fromTurn`、`toTurn` 不变，将它作为 `charOffset` 继续读取，直接拼接每页 `text`，直到 `truncated=false`。`nextTurn` 用于重读所在轮，超长单轮也能按偏移量续读。
   - `dsh_dialogue_sync`（exec 域）触发**异步**后台增量同步并立即返回 `202 + jobId`，支持 `providers`、`sinceMs`、`limit`、`concurrency`；MCP 侧**不暴露 `force`**，全量重建仅限离线 CLI `node scripts/sync-dialogue-library.mjs --force`。
   - `dsh_cli_sessions` 附带受鉴权过滤的轻量 `hostSessions` 摘要（`sessionId` / `workspaceRoot` / `title` / `running` / `updatedAt`），不隐式触发全量同步。
   - 所有桥接工具与 HTTP 响应**默认稀疏**：省略零值、空数组与冗余诊断字段并输出紧凑 JSON，显著降低 Token 开销；排查时显式传 `verbose: true`（或 `DSH_BRIDGE_VERBOSE_RESPONSE=1`）展开全量字段。
   - 工作区鉴权：`scope: "current" | "allowed" | "all"`（默认 `current`），可见面 = 服务白名单 ∩ 调用方授权 ∩ `scope`；`all` 需服务与调用方开关同时为真，缺省失败关闭且零本机绝对路径泄露。白名单环境变量 `DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`。
   - 列表和搜索默认由 MCP 传入启动目录。启动目录不同于项目根时，传 `currentWorkspace` 指定项目。直接调用 HTTP 时缺少当前工作区会返回 `WORKSPACE_UNKNOWN`。跨项目检索需显式传 `scope: "allowed"`，仅覆盖已授权工作区。
   - 离线 CLI：`node scripts/sync-dialogue-library.mjs [--check-capabilities] [--dry-run] [--providers dsh,agy,codex] [--limit N] [--since 7d] [--force] [--json]`；无 zstd 解码器时显式返回 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`，能力恢复后增量同步自动重试。
5. **AGY BYOK 受控透传（默认关闭）**
   - 默认关闭：AGY 子进程环境经 `sanitizePeerSpawnEnv` 剥离 `GEMINI_API_KEY`、`OPENAI_API_KEY`、`CODEX_API_KEY`、`GOOGLE_API_KEY`、`*_AUTH_TOKEN` 与全部 `*BRIDGE*`。
   - 显式 opt-in：仅当桥接宿主设置 `DSH_BRIDGE_ALLOW_AGY_BYOK=1`（也接受 `true` / `yes` / `on`）并在 `~/.gemini/antigravity-cli/settings.json` 配置 `"modelProvider": "gemini"` 时，AGY 子进程才受控透传 `GEMINI_API_KEY` 与可选的 `GOOGLE_GEMINI_BASE_URL`。
   - 安全边界：`DSH_BRIDGE_ALLOW_AGY_BYOK` 自身不会进入子进程；`CodexDriver`、`ExecEngine`、`usage-probe` 不受该开关影响，仍硬剥离 `GEMINI_API_KEY`；密钥不进入日志、错误回包或 `doctor`。
   - 设计取舍与上游边界说明：Antigravity Desktop App 将 BYOK Key 保存在系统凭据库（`antigravity.byok`），而当前上游 `agy` CLI 明确不与 Desktop App 共享该凭据库、仅认 `GEMINI_API_KEY` 环境变量。本桥接层**刻意拒绝**跨应用读取 OS 凭据库（宁可不做自动同步，也不在桥接代码中引入任何读系统凭据库的逻辑，确保最小权限与可审计清白）；因此该能力默认关闭，若手动启用请注意在 Desktop App 删除 Key 不会自动清除独立的 `GEMINI_API_KEY` 环境变量，待上游 `agy` CLI 原生支持共享 App 凭据后再自然衔接。
   - 错误分类：AGY 遇到 429 / `RESOURCE_EXHAUSTED` 等配额耗尽信号时统一返回 `RATE_LIMITED`（保留 `CANCELLED` / `AGY_TIMEOUT` / `SENSITIVE_PATH_DENIED` / `PEER_UNAVAILABLE`），并附可选 BYOK 配置提示。

---

## 用任务整理会话

同一项开发工作常常分成几次对话。在 AGY 打开 **Bridge 会话 → 按任务**，就能把它们放在一起看。每条会话仍有自己的原文、ID 和收信目标。

- **把已有对话放在一起**。在任一条上点 **归组**，输入任务名或选已有名称，再勾选其他对话。例如把需求、开发和回归都放进“登录页改版”。可以搜索任务名，也可以点 **取消归组** 单独移出。
- **接着开发**。通过桥成功新建的 AGY 接续会话会沿用原任务。进入 **DSH 会话 → 按任务**，同一工作区里由同一主对话或同一批派发产生的会话会排在一起。展开一组可以同时看到进行中、已完成和已归档的记录。仅仅标题相同、项目相同不会自动合并。
- **每次默认这样看**。打开 **Bridge 设置 → 协作与等待 → 按项目或任务分组、刷新与用量 → 默认分组**，选 **按任务** 并保存。按时间和按项目的视图仍然可用。

### 让完成的 DSH 会话自动收起来

打开 **Bridge 设置 → 协作与等待 → DSH 会话整理 → 设置自动归档与整理**。也可从 **Bridge 会话 → DSH 会话 → 整理设置** 进入。选择工作区，打开 **自动归档** 即时生效。初始默认关闭。

| 想做什么 | 在哪里操作 |
| --- | --- |
| 让工作区保持整洁 | 开启后，已完成且闲置 24 小时、或空置 7 天的会话会自动收起。首次检查约在 1 分钟后，此后每小时检查。 |
| 整理旧的 Agent Invoke | 点 **预览可归档会话**，核对并勾选，再点 **归档已选**。历史记录必须能核实桥调用来源、最后一轮已完成且闲置 7 天。标题相似不足以确认来源。 |
| 保留或找回会话 | 在 **DSH 会话** 点 **保留**，或到 **已归档** 点 **恢复**。恢复后默认保留，随时可以取消保留。 |
| 交给 AI 处理 | 可以说“看看这个工作区哪些旧会话能收起来，先给我看清单”，或者“把这几次登录页联调放在一起”。 |

**归档保留原文和 ID。** 仍可按原有权限查阅，查阅不会恢复会话。向本桥创建并归档的会话按 ID 续发时，桥会先核对工作区和权限，确认恢复后再发送。手动在宿主归档或缺少登记资料的旧会话需要先恢复。

DSH 插件设置里的 `autoArchiveBridgeSessions` 控制未单独设置的工作区。AGY 面板的开关只调整所选工作区内 AGY 创建的 DSH 会话。DSH 本地助手可为当前工作区统一设置。定时和批量整理都跳过正在工作、待答复或审批、已固定、已保留、人工接手、异常中止及无法核实的会话。未登记的历史会话只在手动整理时检查。旧记录只有三端桥标记、分不出具体客户端时，在 DSH 里请助手预览。

<details>
<summary>给 AI 和脚本使用的接口与可选命令</summary>

AGY 的 `dsh_session_manage` 和 DSH 的 `bridge_sessions_manage` 支持 `dshList`、`dshSettings`、`dshSetAuto`、`dshPreview`、`dshTidy`、`dshAssignTask`。AGY 还支持 `agyAssignTask`。归组传 `sessionIds` 和 `taskName`，空名移出。AGY 整理时传已授权的 `workspaceRoot`，开关传布尔值 `value`。确认归档需带预览返回的 `previewId` 及选中的 `sessionIds`，每次最多 100 条，10 分钟内使用一次。提交会重新核对资格。

| 在 DSH 输入 | 用途 |
| --- | --- |
| `/bridge old` | 分类查看旧会话。加页码翻页，例如 `/bridge old 2`。仅凭标题或普通 UUID 无法确认来源时，需按 ID 手动处理。 |
| `/bridge preview-old`、`/bridge tidy-old` | 预览、批量整理历史会话。仅处理用户消息全部带桥调用标记、最后一轮已完成且静置满 7 天的会话。 |
| `/bridge preview`、`/bridge tidy` | 预览、立即整理本桥登记的会话。已完成的会话静置 24 小时，未发过消息的空会话静置 7 天。 |
| `/bridge auto on`、`/bridge auto off` | 按工作区开启或关闭定时整理，默认关闭。开启后约 1 分钟首次检查，之后每小时检查。只处理 `preview` 范围。 |
| `/bridge keep <ID>`、`/bridge release <ID>` | 保留会话或取消保留。请填完整 ID。 |
| `/bridge archive <ID>`、`/bridge archived`、`/bridge restore <ID>` | 手动归档、查看归档列表、恢复并保留。 |

</details>

## 变更记录（版本里程碑）

- **对话库与稀疏回传（Wave 3 增量）**
  - 三端对话库 MCP 契约：`dsh_dialogue_library`（`list`/`search`/`status`，`query`/`providers`/`scope`/`limit`/`cursor`/`jobId`/`verbose`）与 `dsh_dialogue_sync`（异步增量同步，`202 + jobId`，不暴露 `force`）；`dsh_cli_sessions` 增补轻量 `hostSessions` 摘要。
  - 默认稀疏回传：省略零值、空数组与冗余诊断字段并输出紧凑 JSON，`verbose: true` 显式展开全量字段。
  - 工作区鉴权：`DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS` 白名单 + `scope`（`current`/`allowed`/`all`），缺省失败关闭、零本机绝对路径泄露。
  - 离线 CLI `scripts/sync-dialogue-library.mjs`：`--check-capabilities` / `--dry-run` / `--providers` / `--limit` / `--since` / `--force` / `--json`；无 zstd 解码器时返回 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`，能力恢复后增量同步自动重试。

- **`v0.3.0`**（当前版本，161/161 单测全绿 · Doctor 12/12）
  - **协议减税与长写入等待**：`dsh_wait` 新增 `waitMode: "turn_end"`（会话仍在输出时重置静默基线，仅进度冻结才 `stalled`）与 `compactUnsettled` 未就绪瘦身；`dsh_context` 新增按 `(clientId, sessionId)` LRU-256 游标去重（`unchanged: true`）、`maxMessageChars` 摘要截断与 `full: true` 全文展开。
  - **异步对端问诊与字段统一**：`codex_consult` 支持异步作业模式（`async` / `jobId` + `/bridge/peer/codex/status`）；`dsh_send_message` 统一正文为 `text` 并兼容 `message`/`prompt` 别名（严格优先级 `text > message > prompt`）。
  - **防漂移自检与弹性升级**：`doctor.mjs` 升级至 12 项门禁，新增 `installed-client-drift`（8 个核心客户端文件逐字节 SHA-256 比对）；`upgrade.mjs` 兼容跨版本升级时本机缺少 `codex` CLI 的场景（优雅跳过 Codex 缓存并完成 AGY 原子刷新）。
  - **Read 分流与防卡死纪律**：在 AGY `AGENTS.md` 与 Codex `SKILL.md` 同步落地「Read 分流纪律」（精准小读留原生并行读、广域盲搜与日志扫描外派 DSH 只回摘要 + 行号指针、写后用 diff 验收禁整文件重读），并强制要求派发 DSH 禁止调用 `ask_user_question`（遇冲突直接汇报结束回合）。
- **薄客户端与紧凑回包优化（`dsh_wait` / `/bridge/context`）**
  - AGY 传 timeoutSec（默认 120，上限 150），Codex 传 timeoutMs（默认 180000，上限 270000）。服务端以毫秒优先，零值立即快照。HTTP 至少额外预留 15 秒。详见 [兼容审查与验收](docs/bridge-compat-20261212.md)。
  - `/bridge/context` 在 `compact` 且指定 `sessionId` 时收窄回包：不再重复返回 `sessions`，省略冗长 `counts` 与空的 `pendingAsks` / `pendingApprovals` / `inbox`；`role === 'user'` 文本超过 120 字截断为 `…[truncated]`，`assistant` 正文保持完整（实测回包体积下降 80%+）。无 `sessionId` 的工作区视角与 `compact: false` 保持旧结构。
  - 新增回归：紧凑回包字段与体积、工作区视角向后兼容、双客户端等待预算一致性（测试 118 → 121）。
- **`363a420` 已修复项归档**
  - `dsh_wait` 等 `turn/end`：修正启动期生命周期订阅遗漏，助手回复落地后 `lastSeq` 正常推进，不再在服务端仍等待时超时。
  - `dsh_exec` 跨盘受信任可执行文件：位于另一盘符的受信任可执行文件不再被判越界，跨盘合法调用恢复可用。
  - `CREDENTIAL_PATH_DENIED` 误拦：参数安全检查不再把 `--skip-live-sync` 这类非路径 CLI flag 当成敏感凭据路径。
- **DSH 宿主派发与回执同步修复（已并入 `v0.3.0`）**
  - 修复 `dsh-plugin/index.js` 启动期遗漏 `hostAdapter.attachLifecycleListeners()` 导致 `dsh_wait` 收不到助手回复（`lastSeq` 停滞超时）的根因，并移除重复的 `attachSessionActivityListeners`。
  - 适配 DSH 44.7.0 `sessionController.prompt(request, signal)`、`permissionPresets.set(session, preset)` 与 `approval.setPolicy(agent, policy)` 真实签名。
  - 修复 `session/event` 双参数解析与 `reasoning`/`thinking` 过滤，补齐启动到 HTTP `dsh_wait` 的端到端回归测试（基线 118/118 PASS；当前 121）。
- **`v0.2.0`**
  - 统一三端桥接服务、双薄客户端与可回滚安装器；加固 Cordis 实时启动、收紧版冷启动只读问诊门禁与 `question` 参数别名。

---

## 已知待跟进项
- `agy` CLI `1.5.28` 不支持 `--ignore-user-config` 参数（当前可通过显式 `ignoreUserConfig: false` 规避，待后续调整驱动默认参数）。
