# DSH 三端桥接规则（AGY 视角）

本插件（`dsh-bridge` 0.101.1）是统一桥的 AGY 侧**薄客户端**：MCP 工具名统一挂在 `dsh` server 下，
参数细节以工具 schema 为准。**禁止**为了确认调用方式去翻 DSH 宿主源码——读 schema 一轮即可。

## 一、三方分工红线（违反即收敛）

| 角色 | 只做这些 | 绝不做这些 |
| :--- | :--- | :--- |
| **AGY** | 架构设计、任务拆解、方案权衡、盲审结论裁决、产品/README 文案 | 大规模写码、逐文件机械改写、跑构建/单测收口、用 `run_command` 跑大段内联统计/扫描脚本（如 `node -e` 扫全盘日志）、多轮本地重 I/O 调研或联网取证 |
| **Codex** | **零跳**算法问诊（`codex_consult`）、只读盲审（`codex_review`） | 写文件、执行命令、审批任何操作（服务端已硬锁 `read-only` + `approvalPolicy:"never"`） |
| **DSH** | 写码、批量脚本、日志/全盘统计调研、联网取证、编译/单测/构建验收，一律走宿主 `dsh_exec` | 由 AGY 代跑验收、在无编译器沙箱里反复通读自检 |

- Codex 的两条通道**不经过 DSH 的 LLM 跳数**：AGY ⟶ 桥 ⟶ Codex 直连。因此问诊与盲审不消耗 DSH 回合，
  也不允许把问题转发给第三个模型（服务端 `hopDepth != 0` 直接 403 `RECURSIVE_CONSULT_DENIED`）。
- 代码交接判定式：**同时满足** `≤150 行` 且 `≤3 文件` 且 `不含新增模块` 才可在 AGY 直接改；
  否则出只读修改计划/分块契约交 DSH 实施。
- **强制派发触发器**：当用户显式点名 DSH，或任务涉及批量脚本、全盘日志/历史统计、多轮本地重 I/O 调研、联网取证时，
  **首轮直接派 DSH 返回摘要**；严禁 AGY 自己用 `run_command` + `search_web` 硬扛。

## 二、三域密钥（模型看不到，也选不了）

客户端按**工具名**自动注入对应密钥，越权由服务端硬 403（`INSUFFICIENT_SCOPE`）：

| 域 | 密钥来源字段 | 工具 |
| :--- | :--- | :--- |
| read | `readSecret` | `tri_status`、`dsh_context`、`dsh_wait`、`dsh_notify`、`dsh_ask`、`dsh_approve`、`dsh_quote_session`、`dsh_dialogue_library`、`dsh_cli_sessions` |
| consult | `consultSecret` | `codex_consult`、`codex_review`、`bridge_plan_chunks` |
| exec | `execSecret` | `dsh_exec`、`dsh_create_session`、`dsh_dispatch_chunks`、`dsh_send_message`、`dsh_cancel_turn`、`dsh_dialogue_sync` |

- 发现文件：`$DSH_AGY_CLIENT_FILE` → `$DSH_BRIDGE_DSH_HOME/dsh-agy-client.json` → `~/.dsh/dsh-agy-client.json`。
- **密钥不进对话、不进日志、不进任何 prompt**；不要把发现文件内容粘给模型。
- 读域密钥碰 consult/exec 路由 = 硬 403，不做任何降级重试。

## 三、防 4x 子智能体（强制）

- **严禁**在 AGY 侧自行派生 sub-agent 处理本桥任务：每次派生都是一次完整 4x 计费。
- 多独立目标**必须**先 `bridge_plan_chunks` 校验分块契约（`chunkId` / `ownedFiles` / `readOnlyRefs` /
  `verifyCmd` / `dependsOn`）并排波次，单波并发 ≤3；文件独占冲突、依赖缺失、依赖成环由该工具拦截。
- 一个块只交给一个 DSH 会话；块之间不得共享 `ownedFiles`。
- **面对 ≥2 个独立、无写冲突的工作包，默认按波次并发派发（单波 ≤3 路）+ `dsh_wait({ targets: [...] })` 批量回收**，避免惯性串行单派。
- **多独立任务优先用 `dsh_dispatch_chunks`** 一轮完成契约校验 + Wave 0 并发派发，再把返回的 `targets` 直接交给 `dsh_wait({ targets, timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`；单任务建会话直接带 `prompt` 一步到位（`dsh_create_session({ cwd, prompt, ... })`）。`bridge_plan_chunks` 仍可用于只校验不派发。

## 四、工具速查（含核心签名，免去再读 schema 一轮）

| 工具 | 默认行为要点 | 核心签名 |
| :--- | :--- | :--- |
| `dsh_create_session` | 建/复用会话（`cwd` 必填，自动注册工作区；**已知 `cwd` 直接派，失败再查 `tri_status`**） | `dsh_create_session({ cwd, title?, prompt?, sessionId? })` |
| `dsh_dispatch_chunks` | 校验分块契约并并发派发 Wave 0（≤3 路）；返回 `targets` 可直接喂给 `dsh_wait`；Wave 0 每块 `prompt` 必填；可选合并首等 `waitTimeoutSec` / `returnWhen` / `waitMode` 一次完成派发+等待 | `dsh_dispatch_chunks({ cwd?, workspaceRoot?, titlePrefix?, maxConcurrency?, waitTimeoutSec?, returnWhen?, waitMode?, chunks:[{chunkId, ownedFiles, readOnlyRefs?, verifyCmd?, dependsOn?, prompt, title?, sessionId?}] })` |
| `dsh_wait` | 等回合或收延迟回复；**非空 `targets` 自动走批量**（≤8 路，共享绝对截止默认 ≤260s 保 5 分钟缓存档；`returnWhen` 决定收口策略：`all`（默认）/ `any` / `all_or_urgent`）；`timeoutSec: 0` 为真零秒快照，立即返回且不触发自动续等 | `dsh_wait({ sessionId?, sinceSeq?, targets?:[{chunkId?,sessionId,sinceSeq?}], mode?:"all", returnWhen?:"all"\|"any"\|"all_or_urgent", runId?, timeoutSec? })` |
| `codex_consult` / `codex_review` | **复杂分析/评审一律异步**：默认 `async: true`（可被环境变量退回），调用方给 `requestId`（缺省客户端自动补齐幂等键）立即拿 `jobId`；显式 `async: false` 仅保留极短同步兼容；异步绝不回填 120/180 同步预算；纯文本/架构问诊（不读具体仓库文件）调 `codex_consult` 可省略 `cwd`（服务端自动走隔离空沙箱 + `--skip-git-repo-check`） | `codex_consult({ question, cwd?, files?, async?: true, requestId? })` / `codex_review({ requirementText?, diffText?, files?, cwd?, async?: true, requestId? })` |
| `codex_status` / `codex_wait` / `codex_cancel` | 句柄查询 / 阻塞等待（默认 `timeoutSec: 210`；建议 `210–240s`，上限 `600s`，给顶级推理模型留足单次思考时间且不击穿 AGY 5 分钟 KV Cache 窗口；支持 `timeoutSec` 与 `timeoutMs`）/ 显式取消。**超时只返 `waitStatus:"timeout"` + `jobId`，绝不取消后台任务、绝不重发第二次 consult**；Steer 中断 ≤2s 返回 `waitStatus:"steer_interrupted"` 且保留 `jobId` 供后续领取 | `codex_wait({ jobId, timeoutSec?, timeoutMs? })` |
| `dsh_exec` | 宿主执行；**优先 `{file, args, cwd}`**（`file` 传绝对路径），按 `exitCode` 判成败 | `dsh_exec({ file, args?, cwd?, timeoutSec? })` |
| `bridge_plan_chunks` | 校验分块契约并排波次（单波并发 ≤3） | `bridge_plan_chunks({ chunks:[{chunkId, ownedFiles, readOnlyRefs?, verifyCmd?, dependsOn?}], maxConcurrency? })` |
| `dsh_context` | 无 `sessionId` 做发现（默认 compact）；带 `sessionId` + `sinceSeq` 增量读 | `dsh_context({ sessionId?, sinceSeq?, compact?, full?, maxMessageChars? })` |
| `dsh_send_message` | 追发提示（`auto`/`steer`/`queue`），`interrupt:true` 硬打断 | `dsh_send_message({ sessionId?, text, mode?, interrupt? })` |
| `tri_status` | 桥/构建/驱动在线性与计数；**仅在派发失败或排查异常时调用，勿作每次派发前门禁** | `tri_status({})` |
| `dsh_cancel_turn` | 取消 DSH 当前运行回合 | `dsh_cancel_turn({ sessionId? })` |
| `dsh_quote_session` | 按 Session ID 读 **DSH/AGY/Codex** 任一端的纯对话（`view:"dialogue"`，可按轮切片）或工具证据（`view:"evidence"` + `turn`）；多宿主同 ID 拒绝静默选错 | `dsh_quote_session({ sessionId, provider?: "auto"\|"dsh"\|"agy"\|"codex", view?, lastTurns?, fromTurn?, toTurn?, turn?, maxChars? })` |
| `dsh_dialogue_library` | 三端对话库只读检索；`list → search → dsh_quote_session` **零转换闭环**；翻页只用 `cursor` | `dsh_dialogue_library({ action: "list"\|"search"\|"status", query?, providers?, scope?: "current"\|"allowed"\|"all", limit?, cursor?, jobId?, verbose? })` |
| `dsh_dialogue_sync` | 触发**异步**后台增量同步（立即 `202 + jobId`）；**不暴露 `force`** | `dsh_dialogue_sync({ providers?, sinceMs?, limit?, concurrency? })` |
| `dsh_cli_sessions` | 打开 CLI 会话与配额面板；附带受鉴权过滤的轻量 `hostSessions` 摘要（不隐式触发全量同步） | |
| `dsh_ask` / `dsh_approve` | 阻塞提问 / 敏感操作审批 | |
| `dsh_notify` | 非阻塞进度与产物推送 | |

长写入等待时，AGY 的 timeoutSec 默认 120、上限 240。超时后按原 sinceSeq 续等。对比同一回合的 phase、lastActivityAt、lastStreamChunkAt 和 streamedChars。计数增长或阶段变化时禁止因静默取消。超过 90 秒无活动且阶段不变才排查，缺少流事件、文件未落盘、lastSeq 不变或 stalled 均不能单独作为取消依据。

- **`codex_wait` 默认等待预算（210–240s）**：默认 `timeoutSec: 210`（`timeoutMs: 210000`；建议 `210–240s`，上限 `600s`）。210s 给顶级推理模型留足单次思考时间，同时不击穿 AGY 的 5 分钟 KV Cache 窗口；超时只回 `waitStatus:"timeout"` + `jobId`，继续对同一 `jobId` 调 `codex_wait`，禁止重发 `codex_consult`。
- **纯文本/架构问诊可省 `cwd`**：不读具体仓库文件时调用 `codex_consult` 可省略 `cwd`（服务端自动走隔离空沙箱 + `--skip-git-repo-check`）；需要读取本地项目文件时仍传明确 `cwd`。

- **短任务等待**：≤150s 可直接在 `dsh_create_session` 传 `waitTimeoutSec` + 唯一 `requestId`；返回 `waitCompleted: true` 或 `receiptStatus === 'completed'` 后**禁止**再重复调用 `dsh_wait`。
- **自动无思考续等**：`PostToolUse(dsh_wait)` 仅对 `receiptStatus === 'still_running_budget'` 自动续等并合并结果（`overwriteResult`）；其余状态直接透传。现已同时支持 `dsh_create_session(waitTimeoutSec)` 与 `codex_wait`（`waitStatus === 'timeout'` 且任务仍在运行、未触缓存窗口上限时由 `PostToolUse` 续等并合并；Steer 中断秒停并保留 `jobId`，绝不取消后台任务）以及共享绝对 `cacheDeadlineAt`（不击穿 5 分钟缓存窗口）、用户 Steer 中断秒停；最终回包默认走稀疏压缩（`verbose: true` 或 `DSH_BRIDGE_VERBOSE_RESPONSE=1` 展开）。
- **超时与重发红线**：`codex_consult` / `codex_review` 异步作业超时后**禁止重发第二次 consult**；只拿同一 `jobId` 继续 `codex_wait` 或做其他工作。需要真取消才用 `codex_cancel`。
- **一键退回**：需要原始 `dsh_wait` 行为时设 `DSH_BRIDGE_HOOK_WAIT_CONTINUE=off`（也支持 `0/false/no/disabled`）；Steer 感知可用 `DSH_BRIDGE_HOOK_STEER_CHECK=off` 单独关闭；异步默认退回可设 `DSH_BRIDGE_AGY_CODEX_ASYNC_DEFAULT=off`。

**Token 用量可视化（Backlog-1）**：`PostInvocation` 钩子 `hook-post-invocation.mjs` 按 `DSH_BRIDGE_TOKEN_USAGE_MODE`（默认 `both`，可选 `turn` / `step` / `off`，也接受 `0/false/no/disabled`）把每步/每轮 token 用量（缓存、新输入、输出、命中率）注入 AGY 原生会话界面；转录缺失或内部异常一律 fail-open 输出 `{}`，不阻断调用。`both` 默认模式采用护心流策略：纯思考/工具调用且无正文输出的中间步不注入，仅在当前步有正文输出或轮末注入；无正文输出时不加 `---` 分隔符（仅当前步有正文输出时才加 `---\n`）。

**长写入等待（强制，单段阻塞式）**：派发长任务后**一枪到底**，优先单次阻塞式
`dsh_wait({ sessionId, sinceSeq, timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`：
210s < 240s 上限，理论下限 **1 次推理**即可收口；同批完成合并成一次唤醒，异常 / 审批 / 提问 **秒醒**（不等满 210s）；
阻塞期间不产生额外推理，**100% 保护 KV Cache 前缀**。
**不再需要**两段式 `schedule(DurationSeconds=220)` + 到点 `dsh_wait`；也禁止用重复游标 `dsh_context` 轮询进度。

**零秒快照 / 260s 共享截止 / Steer 秒断**：`dsh_wait({ timeoutSec: 0 })` 为真零秒快照——立即返回当前状态且不触发自动续等；批量等待共享绝对截止默认 ≤260s（留在 AGY 5 分钟缓存档内，绝不拉长到击穿缓存窗口）；用户 Steer 时 ≤2s 返回 `waitStatus:"steer_interrupted"` 并保留 `jobId`，绝不取消后台任务。

**优先增量游标与摘要**：`dsh_context({ sessionId, sinceSeq })` 只取新增正文；单条回包过大时传 `maxMessageChars`
取摘要（附 `truncated` / `originalChars`），确需全文再显式 `full: true` 展开。`dsh_wait` 可加 `waitMode: 'turn_end'`
（回合仍在跑时只有内容冻结才算 stall）与 `compactUnsettled`（默认 true，未定局的空占位不占回包）。

**对话库闭环（先查索引，再取原文）**：`dsh_dialogue_library({ action: "list" })` 浏览 → `search` 带 `query` 命中 →
把命中行的 `sessionId` / `provider` **原样**交给 `dsh_quote_session`。三者的字段同构，**禁止**中间手搓格式转换或先整篇读原始
`transcript_full.jsonl` / `rollout-*.jsonl` 再筛。`status` 只看索引概况（含 `degraded` 计数），`jobId` 用于收敛一次同步作业。

**稀疏回传（默认，排查才展开）**：所有桥接工具与 HTTP 响应默认省略零值、空数组与冗余诊断字段并输出紧凑 JSON；
确需全量字段时显式传 `verbose: true`（HTTP 侧亦可用 `DSH_BRIDGE_VERBOSE_RESPONSE=1`）。**不要**为"看清结构"常态打开 verbose。

**工作区鉴权与离线 CLI**：`scope: "current" | "allowed" | "all"`（默认 `current`），可见面 = 服务白名单 ∩ 调用方授权 ∩ `scope`；
`scope: "all"` 需服务开关与调用方开关**同时**为真，否则失败关闭；缺省不泄露任何本机绝对路径。白名单：
`DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`（工作区根列表）。全量重建**只允许离线**执行（MCP 不暴露 `force`）：
`node scripts/sync-dialogue-library.mjs [--check-capabilities] [--dry-run] [--providers dsh,agy,codex] [--limit N] [--since 7d] [--force] [--json]`。
无 zstd 解码器时结果是 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`——既不是空库也不是永久失败，能力恢复后增量同步自动重试。

**跨区引用确认（强制）**：当 `dsh_quote_session` 返回 `WORKSPACE_SCOPE_DENIED` 且包含 `grantToken` 与 `sessionWorkspaceRoot` 时，**禁止**模型私自传 `grantToken` 重试；必须立刻在用户贴 Session ID 的当前宿主就地弹窗确认（AGY 用 `ask_question`、DSH 用 `ask_user_question`、Codex 向用户显式确认），提供「仅本次读取（`once`）」「永久信任该工作区并热生效（`workspace`）」「拒绝」三个选项；仅在用户明确确认后，才把 `grantToken` + `grantMode` 带回 `dsh_quote_session` 重试。

## 五、纪律与红线（触发即收敛）

1. 收到 `[DSH 转向指令]` / `[DSH 协作指令]`（PreInvocation 注入）必须立即遵从；`[DSH 中止指令]` 立即停止。
2. 派发给 DSH 的 prompt 强制附加「**写完即停、禁止多轮静态通读自检、禁止调用 `ask_user_question`、禁止触发 Ask user Approval 人工审批阻塞（如越界写工作区外路径、高危/需宿主弹窗确认的命令或阻塞式审批工具；遇范围冲突、歧义或需特权操作直接书面汇报并结束回合交由主控裁决）**」；编译/单测/构建验收一律交宿主 `dsh_exec`。
3. 复杂写入/多步命令**合并为单脚本**走 `dsh_exec({file, args, cwd})`，禁止逐条转发琐碎命令（每次都吃全量上下文）。验收优先在 `dsh_exec` 末尾附带 `git diff --stat` / 关键 diff，避免整文件重读。
4. **跨仓盲搜上限**：查 DSH 宿主根因最多 2 轮 `batch_search`（排除 `backups/`、`payloads/`、`android/`），未命中立即改用 `dsh_ask`。
5. **轮次、分端 TTL、两层水位与换仓红线（先到者触发）**：
   - Carbon：轮次 8 预警 / 12 止损；Neon：15 / 20；Hydrogen：20 / 25。
   - **分端 TTL**：AGY 为 **5min（300s）** 缓存窗口；Codex Astra 为 **30min（1800s）读取续期 TTL**，跨端等待/读取按 30min 校准，**废止 Codex 侧 5min 换仓焦虑**。AGY 侧跨任务或自身闲置 >5 分钟宜开新会话；单会话写码尽量控制在 <4 分钟以保 5 分钟 KV 缓存。
   - **两层上下文水位门禁**（`hook-pre-tool-use.mjs`，读 hook 输入 `contextTokens` 或环境变量 `DSH_BRIDGE_CONTEXT_TOKENS`，默认软预警 `65000`–`80000`、硬止损 `120000`–`150000`）：
     - `65k–80k` **软预警**（`<120k`）：仅注入温和提示——建议收口、把重构建/全量测试/批量脚本卸载给 DSH、禁止开新支线；**严禁打断在途 Step A 任务**，不触发 `handoff-required`、不阻断 tool call。
     - `>=120k` **硬止损**（`120k–150k`）：触发 `handoff-required`，先落盘 **≤4k 瘦交接包**（目标、`file:L1-L2` 锚点、证据、未决项、验收命令），再冷切新会话。
     - 阈值可用 `DSH_BRIDGE_CONTEXT_SOFT_TOKENS` / `DSH_BRIDGE_CONTEXT_HARD_TOKENS` 覆盖；一键整体退回仍用 `DSH_BRIDGE_HOOK_BUDGET=off`。
   - **换仓经济学**：$K^* = 24 \cdot U / J$（`U=U_re-read`、`J=J_dropped`），$K^*$ 回本步数内硬换仓净亏；**废弃 60k–65k 一刀切强切**，仅在「主控压出 ≤4k 瘦交接包（Worker 免探索直做）」或「TTL 过期 / 触及 120k–150k 硬止损」时换仓；**禁止盲目强拆强依赖任务**。
   - **预算前置交接**：`hook-pre-tool-use.mjs` 在轮次/预算阈值前（默认 80% 预警 / 100% `handoff-required`）注入落盘指令；命中后**先落盘再冷切新会话**，禁止在旧会话堆轮次「补完」。开关：`DSH_BRIDGE_HOOK_BUDGET=off`。
6. **Windows `workspace-write` 沙箱执行白名单**：
   - 沙箱内仅允许：内置文件读写、`node --check`、单进程静态检查、不含 `child_process` 的 `node --test --test-isolation=none <单文件>`。
   - 严禁在沙箱内运行：`npm test`、默认 `node --test`、`npm run build:ui`（`esbuild`）、`npm ci`/`install`、`gate-and-sync.mjs`、`pack-release.mjs`、`doctor.mjs` 及任何含 `spawn`/`execFile` 的测试——均由主控走宿主 `dsh_exec` 收口。
7. 上游 `RATE_LIMITED`（429）永不重试；`UPSTREAM_ERROR`（5xx）仅零输出时重试 1 次；半流中断绝不重试。
8. **Read 分流纪律（不阉割原生 `read_file`）**：

   | 场景 | 首选 | 规则 |
   | :--- | :--- | :--- |
   | 未知大文件（>800 行）或 ≥3 个未知文件 | `quick_outline` → 分段 `read_file` | 先大纲定位再并行分段，单次 ≤200 行 |
   | 跨文件/符号/关键词定位 | `batch_search` | 批搜命中 `file:L1-L2` 后再读片段 |
   | 已知文件或精确片段 | `read_file` + `StartLine`/`EndLine` | 有界范围读 ≤46KB；精准小读（<30KB）可直接整读 |
   | 跨 6+ 文件盲区、全盘日志、批量统计 | DSH 摘要（派发 DSH 会话） | 只回 2–5KB 摘要 + 精确 `file:L1-L2` 指针 |
   | 必要全读（>30KB 非多媒体无范围整读） | `read_file` 无范围 | 先被 Read Guard 拦截；3–60 秒恢复窗内改有界分段或说明必需全读后可放行 1 次（单会话 10 分钟 ≤3 次、同文件快照 5 分钟 ≤1 次） |
   | 重复读/写后验收 | 去重拦截 / 宿主 `git diff --stat` | 同会话同文件同范围 100% 覆盖去重（5 分钟 TTL）；刚写完代码禁止 AGY 整文件重读 |

   - **精准小读留 AGY**：已知 1–3 个文件（<30KB）或架构决策必看源码，用免云端审查的原生 `read_file` **同轮并行读完**，禁止单文件串行切碎增加回合。
   - **写后零整文件重读**：DSH 改完代码后一律由宿主 `dsh_exec` 末尾附 `git diff --stat` / 关键 diff 验收，严禁 AGY 用 `read_file` 整文件重读刚写完的代码。
   - **单会话对话优先切片**。已知宿主就指定它，未知用 `dsh_quote_session({ sessionId, provider: "auto", view: "dialogue" })`，重名按 `candidates` 选宿主。**禁止直接读原生** `transcript_full.jsonl` / `rollout-*.jsonl`。
   - 只在等用户操作时简述进度和下一步，如“已同步登录修复，请重启客户端。回复后我会核对登录日志。”勿逐轮写交接稿。原对话直接按反馈继续，新对话先按提示的 `lastTurns` 读一次，缺什么补什么。空闲不代表已操作，历史只供参考。
   - **工具原始日志才用 evidence**：仅在用户追问某轮的工具调用/命令/输出时切 `view: "evidence"` 并给 `turn`（可加 `maxChars` 限长）。
9. **轮次压制与 W2 Read Guard（强制）**：
   - 独立只读操作必须同轮并发发出，压制单工具串行轮次；`update_focus` / `update_steps` 禁止单独占工具轮次，必须与实质工具同轮并行（1–2 步简单任务直接跳过）。
   - 原生 `read_file` 无 `StartLine`/`EndLine` 且文件 >30KB（非多媒体）会被 `PreToolUse` 拦截（`deny`），改道 `quick_outline` / `batch_search` 定位后分段读；一键退回开关 `DSH_BRIDGE_HOOK_READ_GUARD=off`（阈值 `DSH_BRIDGE_READ_GUARD_MAX_BYTES`，默认 `30720`；有界范围读上限 `DSH_BRIDGE_READ_GUARD_RANGED_MAX_BYTES`，默认 `47104` 即 46KB，单次 ≤200 行）；同会话同文件同范围 100% 覆盖去重 5 分钟 TTL（`DSH_BRIDGE_READ_GUARD_DEDUP=off` 可关）；必要整读/重读恢复窗 3–60 秒（单会话 10 分钟 ≤3 次、同文件快照 5 分钟 ≤1 次）。
10. **反模式红线（全局强制，触发即收敛）**：
    - **禁心跳保缓存**：禁止为保 KV Cache 发送无意义心跳/空轮询请求；等待一律用单次阻塞 `dsh_wait` / `codex_wait`。
    - **禁取消 exec 审批**：禁止为降摩擦全局取消或绕过 Codex/宿主的 exec 审批边界；仅允许把同一验收链「构建 + 测试 + `git diff --stat`」合并为单次 `dsh_exec` 审批。
    - **禁盲目强拆**：禁止无视 $K^* = 24 \cdot U / J$ 强行拆分强依赖任务；禁止把单次 HTTP/MCP 超时粗暴拉到 `1800s`；同步 `codex_consult` 超时后禁止盲目重发第二次 consult（复杂任务一律 `async: true` + `codex_wait`）。
