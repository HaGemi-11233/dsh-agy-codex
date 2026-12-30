---
name: tri-bridge
description: Codex 侧使用三方统一桥（DSH x Antigravity x Codex）的规范：只读问诊 agy_consult / agy_review（零跳）、分块契约校验 bridge_plan_chunks、以及 dsh_exec / dsh_dispatch_chunks 等 6 个特权工具的逐次审批边界。适用于通过 tri_bridge MCP 服务器与 DSH / AGY 协作的 Codex 26.12 会话。
---

# 三方统一桥（tri_bridge）使用规范

你在 Codex 侧负责读与判断；DSH 在宿主侧执行与落盘，AGY 是本机对等模型。桥把三者串成一个本地回环 HTTP 服务，`tri-codex-mcp.mjs` 是只做转发的薄 stdio 客户端。

## 1. 三域分级：密钥决定你能做什么

| 域 | 工具 | 密钥 | 是否需要审批 |
| --- | --- | --- | --- |
| read | `tri_status`、`dsh_context`、`dsh_quote_session`、`dsh_dialogue_library`、`dsh_wait`、`dsh_notify`、`dsh_ask`、`dsh_approve`、`dsh_read_batch`、`dsh_search` | `readSecret` | 否 |
| consult | `agy_consult`、`agy_review`、`bridge_plan_chunks` | `consultSecret` | 否 |
| exec | `dsh_exec`、`dsh_create_session`、`dsh_send_message`、`dsh_cancel_turn`、`dsh_dialogue_sync`、`dsh_dispatch_chunks` | `execSecret` | **每次调用都弹审批** |

`.mcp.json` 使用精确免审列表：默认 `"default_tools_approval_mode": "prompt"`，仅目录标记 `codexAutoAllow=true` 的安全工具显式 `"approval_mode": "approve"`（含 `dsh_exec_status`），执行/破坏类工具（如 `dsh_exec`）显式 `"approval_mode": "prompt"`。**严禁为降摩擦全局取消或绕过 exec 审批**；但允许把同一条验收链「构建 + 测试 + `git diff --stat`」合并为单次 `dsh_exec` 审批（一次审批对应一件事，不要把无关操作硬塞在一起）。

## 2. 只读问诊：`agy_consult` / `agy_review`

这两个工具是 **零跳直连**：客户端只带 `consultSecret`，服务端强制 `sandboxMode: 'read-only'`、`approvalPolicy: 'never'`，并删掉任何 `hopDepth`。

- 常规问诊：`agy_consult({ prompt, title?, files? })`。
- 对抗式评审：`agy_review({ diffText?, requirementText?, prompt?, files? })`。
- **零跳铁律**：`hopDepth` 只能是 `0` 或干脆不传。传 `1`、`"1"` 或任何非零值会被服务端直接拒绝（`403 RECURSIVE_CONSULT_DENIED`），这不是故障，是防递归设计。被拒后不要换写法重试。
- 返回里的 `provider` 是 `agy`；`403 INSUFFICIENT_SCOPE` 说明你拿的是 read 密钥，去查发现文件是否被篡改。
- 遇到 `RATE_LIMITED`（429 / `RESOURCE_EXHAUSTED`，AGY OAuth 配额耗尽）时：需要继续用 AGY 可在桥接宿主启用 BYOK——在 `~/.gemini/antigravity-cli/settings.json` 配置 `"modelProvider": "gemini"`，并设置 `GEMINI_API_KEY` 与 `DSH_BRIDGE_ALLOW_AGY_BYOK=1`（可选 `GOOGLE_GEMINI_BASE_URL`）。该开关默认关闭，仅受控透传 `GEMINI_API_KEY`，不会放开 `OPENAI_API_KEY` / `CODEX_API_KEY` / `GOOGLE_API_KEY` / `*BRIDGE*`；不要把任何密钥写进日志或回包。

## 3. 分块契约：`bridge_plan_chunks`

多文件并行改动前先校验契约，避免两个块同时写同一个文件：

```
bridge_plan_chunks({
  chunks: [{ chunkId, ownedFiles: [...], readOnlyRefs: [...], verifyCmd, dependsOn: [...] }],
  maxConcurrency: 3
})
```

服务端返回 `ok`、`waves`（并行波次）、`layers` 与 `errors`。**`ok: false` 时不要开跑**：先按 `errors[].code` 修契约（文件独占冲突、依赖缺失、依赖成环）。它也接受 `{ contract: { chunks, maxConcurrency } }` 包装形式。

### 批量校验 + 派发：`dsh_dispatch_chunks`

多独立任务并行时，**优先用一轮 `dsh_dispatch_chunks` 同时完成契约校验 + Wave 0 并发派发**（exec 域，1 次审批覆盖整批；契约校验失败零副作用拒单，不会误建会话）：

```
dsh_dispatch_chunks({
  cwd,
  chunks: [{ chunkId, ownedFiles: [...], verifyCmd, prompt, ... }],
  maxConcurrency: 3
})
```

- 回包里的 `targets` **直接传给** `dsh_wait({ targets, timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`，不要逐路拆开轮询。
- 长任务等待优先长阻塞（`timeoutSec: 210`），**严禁** 2s 短等待高频轮询。

## 4. 特权执行规范

### `dsh_exec`

- `file` 用工作区相对路径；`args` 是字符串数组，**不要拼 shell 字符串**。
- `cwd` 必须落在已注册工作区内，否则 `PATH_OUTSIDE_WORKSPACE` / `WORKSPACE_NOT_ALLOWED`。
- 返回 `EXEC_TIMEOUT`、`EXEC_SPAWN_ERROR`、`EXEC_INTERPRETER_MISSING`、`EXEC_POLICY_DENIED` 时结论只能是 **inconclusive**：既证明不了缺陷存在，也证明不了不存在。
- 若桥运行在 tier B（`requireServerTicket: true`），先取一次性 `execTicket` 并放进 `dsh_exec({ execTicket })`；缺票据会被 `403 EXEC_TICKET_REQUIRED` 拒绝，票据一次性、用完即废。

### 会话三件套

```
dsh_create_session({ cwd | workspaceRoot, title?, preset?, prompt?, requestId?, waitTimeoutSec?, waitId? })
                                                → 建一个绑定工作区的会话；cwd 与 workspaceRoot 互为可选
dsh_send_message({ sessionId, text })           → 派活，要求产出 diff / 报告
dsh_cancel_turn({ sessionId, reason? })         → 只取消本桥拥有的在飞回合
```

- `dsh_create_session` 的 `cwd` 与 `workspaceRoot` 互为可选（任给其一即可，不必同时提供）。
- 短任务可带 `waitTimeoutSec`（0–150 秒）：调用会同步等待任务收口后再返回，最多等 150s；超时后按回包结果继续收敛，不要把它当成长任务通道。
- `requestId` 是幂等键：网络重试时带同一个 `requestId`，服务端复用已创建的会话/回合，不会重复建会话。
- `waitId` 透传服务端用于关联一次等待，按回包原样带回即可。
- **单任务或首轮建会话**：优先一步到位调用 `dsh_create_session({ cwd, prompt })`（不要先建空会话再多一轮 `dsh_send_message`，省 1 轮交互 + 1 次审批）。
- **派发给 DSH 的 Prompt 防阻塞纪律（强制）**：派发给 DSH 的 `prompt` / `text` 必须附加「**写完即停、禁止多轮静态通读自检、禁止调用 `ask_user_question`、禁止触发 Ask user Approval 人工审批阻塞（如越界写工作区外路径、高危/需宿主弹窗确认的命令或阻塞式审批请求；遇范围冲突、歧义或需特权操作直接书面汇报并结束回合交由主控裁决）**」。
- **多独立任务并行**：优先使用 `dsh_dispatch_chunks({ cwd, chunks: [{ chunkId, ownedFiles, verifyCmd, prompt, ... }], maxConcurrency: 3 })` 一轮完成契约校验 + Wave 0 并发派发（仅需 1 次审批，校验失败零副作用拒单）；随后把回包里的 `targets` 直接传给 `dsh_wait({ targets, timeoutSec: 210, returnWhen: 'all_or_urgent', waitMode: 'turn_end' })`。
- 若确实需要分别调用多个互不依赖的工具（如多路 `dsh_create_session` / `dsh_send_message`），**同轮并发发出**而非串行拆轮。
- 长任务等待优先长阻塞（`timeoutSec: 210`），**严禁** 2s 短等待高频轮询。

`text` 是唯一正式字段；`message` / `prompt` 仅为兼容旧调用的别名（优先级 `text > message > prompt`）。

### 对话库：`dsh_dialogue_library` / `dsh_dialogue_sync`

- `dsh_dialogue_library` 是只读检索：`action: "list" | "search" | "status"`，可带 `query`、`providers`、`scope`、`limit`、`cursor`、`jobId`、`verbose`。
- **零转换闭环**：`list` / `search` 返回的行与 `dsh_quote_session({ sessionId, provider })` 的入参同构，直接串接即可，**不要**在中间做字段改写，也不要先整篇读原始 `transcript_full.jsonl` / `rollout-*.jsonl` 再筛。
- 翻页只用 `cursor`；`limit` 是页大小，不要靠反复加大 `limit` 重取同一批。
- `dsh_dialogue_sync` 属 exec 域，触发**异步后台增量同步**：立刻返回 `202 + jobId`，随后用 `dsh_dialogue_library({ action: "status", jobId })` 或 `dsh_wait({ jobId })` 收敛，不要空转轮询。
- 服务端**不暴露 `force`**：全量重建只能离线执行 `node scripts/sync-dialogue-library.mjs --force`，不要试图绕桥强行全量。

## 5. 等待与回执

- **`dsh_wait` 是等待 DSH 会话回合结束（`turn_end`）的首选阻塞工具**：默认 `waitMode: 'turn_end'`，阻塞到回合真正结束（或收件箱产生回答/审批/通知）才返回。**严禁**用 `dsh_context` / `tri_status` 轮询来盯回合进度。
- 单目标：`dsh_wait({ sessionId | askId | approvalId, sinceSeq?, timeoutSec?, timeoutMs?, messagesMode?, waitId? })`。`timeoutSec` 是秒级字段（默认 180，上限 270），优先于 `timeoutMs`；两者同时给出时以 `timeoutSec` 为准。
- 多目标：`dsh_wait({ targets: [{ sessionId }], returnWhen: 'all_or_urgent', maxConcurrency? })`；客户端会自动改走 `/bridge/wait-batch`，不要自己猜路由。`returnWhen` 取值 `all`（默认）| `any` | `all_or_urgent`，批量协调优先用 `all_or_urgent`。
- 提问用 `dsh_ask({ question, options? })` 拿 `askId`，再用 `dsh_wait({ askId })` 等回答；回答已有问题用 `dsh_ask({ askId, reply })`。
- `messagesMode: 'final_only' | 'all'` 控制回传消息范围；`waitId` 透传服务端便于关联单次等待，按回包原样带回。
- 长写入时比较同一回合的 phase、lastActivityAt、lastStreamChunkAt 和 streamedChars。计数增长或阶段变化时继续等待，超过 90 秒无活动且阶段不变才排查。不要仅凭 lastSeq 不变、未落盘或等待超时取消。
- `waitMode` 默认 `turn_end`：回合仍在跑时，只有内容冻结才算 stall；`legacy` 仅用于兼容旧行为（按聚合静默计时）。`compactUnsettled: false` 可强制保留未定局的空占位（默认 true 省略）。
- **优先增量游标与摘要**：`dsh_context({ sessionId, sinceSeq })` 只取新增正文；回包 `unchanged: true` 表示没有新活动，立即转 `dsh_wait`，不要原地重复轮询。单条回包过大时传 `maxMessageChars` 取摘要（附 `truncated` / `originalChars`），确需全文再显式 `full: true` 展开。

## 6. 发现文件与密钥边界

解析优先级：

1. `DSH_CODEX_CLIENT_FILE`
2. `$DSH_BRIDGE_DSH_HOME/dsh-codex-client.json`
3. `~/.dsh/dsh-codex-client.json`

文件里是 `{ clientId, bootId, buildId, host, port, url, pid, startedAt, requireServerTicket, readSecret, consultSecret, execSecret }`。

- **不要打印、转发或写入任何 `*Secret`**；客户端只把它们放进 HTTP 头，不会出现在工具结果里。
- 只连 `127.0.0.1` / `localhost` / `::1`；发现文件里出现别的 host 会被客户端直接拒绝（`NON_LOOPBACK_DISCOVERY`）。
- 文件缺失或 JSON 损坏时返回 `BRIDGE_DISCOVERY_MISSING` / `BRIDGE_DISCOVERY_INVALID`：先确认 DSH 侧桥已启动，不要手搓密钥。
- 不要按进程名批量杀进程；不要读写 `~/.codex/auth.json`、`~/.dsh`、`~/.ssh` 等凭据目录。

## 7. Codex 接入要点（26.12）

- MCP 客户端需要**本机回环网络权限**（`network_access` / 允许 127.0.0.1）；被沙箱禁掉时表现为连接被拒，不是桥没起来。
- 服务器名是 `tri_bridge`，命令 `node ./bin/tri-codex-mcp.mjs`，启动超时 10s、单工具超时 300s。
- 遇到 `401 UNAUTHORIZED` 先重启 DSH 侧桥再重连客户端（旧发现文件里的密钥已失效），不要在旧文件上重试。

## 8. Read 分流与大回包控制

### 8.1 只读卸载工具：`dsh_read_batch` / `dsh_search`

两个工具都属于 read 域（`readSecret`，免审批），服务端硬锁只读、确定性 I/O，不做任何写入或执行；响应 JSON 硬封顶 `min(maxTotalBytes || 4096, 4096)` 字节。

**`dsh_read_batch`**：一次读取多个工作区文件的切片 / 头部 / 符号大纲。

```
dsh_read_batch({
  cwd: "相对工作区根或已注册工作区的子目录",
  items: [
    { path: "src/app.mjs", startLine: 1, endLine: 120 },
    { path: "docs/spec.md", headLines: 40 },
    { path: "src/core/engine.mjs", outlineOnly: true }
  ],
  maxTotalBytes: 4096
})
```

- 路径必须落在已注册/允许的工作区内；`..` 穿越、symlink/junction 越界一律 `403 PATH_OUTSIDE_WORKSPACE`，凭据形状路径（`.env*`、`*.key`、`*.pem`、`id_rsa`、`dsh-agy-client.json`、`dsh-codex-client.json` 等）一律 `403 SENSITIVE_PATH_DENIED`。
- 返回每项 `{ path, totalLines, startLine, endLine, truncated, nextStartLine?, content | outline }`；`outlineOnly` 返回 `outline: [{ line, text }]`（Markdown 标题、JS/TS/Python 等符号行）。
- 预算不足时从末尾裁剪并置 `truncated: true`；按 `nextStartLine` 续读，不要重复整读。

**`dsh_search`**：一次合并多个检索词（literal 或 regex），避免多轮 `rg`。

```
dsh_search({
  cwd: "工作区根",
  queries: [
    { pattern: "readonlyReadBatch", glob: "*.mjs", maxHits: 20 },
    { pattern: "TODO|FIXME", regex: true, path: "dsh-plugin", maxHits: 20 }
  ],
  maxTotalBytes: 4096
})
```

- 纯 Node ESM 递归扫描，自动跳过 `.git`、`node_modules`、`.venv`、`__pycache__`、`dist`、`.tmp` 等大目录；跳过符号链接、二进制文件与凭据路径。
- 每条 query 返回 `{ pattern, regex, totalMatches, filesWithHits, truncated, hits: [{ path, line, text }] }`，顶层附 `totalMatches` / `truncated`；`hits` 是紧凑 `file:line` 摘录。
- `pattern` 默认大小写不敏感字面量；`regex: true` 时按正则编译（非法正则返回 `400 INVALID_REGEX`）。`glob` 支持 `*` / `**` / `?`，无 `/` 时匹配文件名。

- 精准查看 1–3 个已知文件时直接就地阅读；未知大文件先看结构再读关键片段。
- 面向跨 6+ 文件盲搜、大范围日志/构建输出扫描或全盘统计调研时，**优先派 DSH 返回紧凑摘要与精确 `file:L1-L2` 指针**，避免把原始大回包灌入长会话前缀。
- 审查或验收代码变更时优先基于 `git diff --stat` 与关键 diff 片段，避免无差别整文件重读。
- 用户给 Session ID 要看某会话的「可见输入输出 / 纯对话 / 历史讨论」时，首选 `dsh_quote_session({ sessionId, provider: "auto", view: "dialogue", fromTurn?, toTurn? })`，**禁止直接读原生** `transcript_full.jsonl` / `rollout-*.jsonl`；多宿主同 ID 会返回 `AMBIGUOUS_SESSION_ID`，按 `candidates` 显式指定宿主。
- 仅当用户追问某轮的工具原始日志时切 `view: "evidence"` 并给 `turn`；旧版 `startSeq`/`endSeq`/`maxBytes` 调用保持可用（服务端仍走旧路径）。
- 优先用 `dsh_dialogue_library` 的 `search` 定位，再 `dsh_quote_session` 取原文；不要为了找一段对话而把整份会话日志读进上下文。
- **稀疏回传是默认**：桥接工具与 HTTP 响应默认省略零值、空数组与冗余诊断字段并输出紧凑 JSON；只有排查异常才显式传 `verbose: true`（HTTP 侧亦可用 `DSH_BRIDGE_VERBOSE_RESPONSE=1`），不要为"看清结构"常态打开。
- `scope: "current" | "allowed" | "all"`（默认 `current`）决定可见工作区：可见面 = 服务白名单 ∩ 调用方授权 ∩ `scope`；`all` 需服务与调用方开关同时为真，否则失败关闭，且响应不含本机绝对路径。白名单：`DSH_BRIDGE_DIALOGUE_ALLOW_ROOTS`。
- **跨区读取确认（强制）**：当 `dsh_quote_session` 返回 `403 WORKSPACE_SCOPE_DENIED` 且包含 `grantToken` 与 `sessionWorkspaceRoot` 时，**禁止**模型私自传 `grantToken` 重试；必须立刻在用户贴 Session ID 的当前宿主就地弹窗确认（AGY 用 `ask_question`、DSH 用 `ask_user_question`、Codex 向用户显式确认），提供「仅本次读取（`once`）」「永久信任该工作区并热生效（`workspace`）」「拒绝」三个选项；只有用户确认后才允许带回 `grantToken` + `grantMode` 重试。
- 无 zstd 解码器时对话库返回 `degraded` + `ZSTD_DECODER_UNAVAILABLE` + `retryable: true`：不是空库、也不是永久失败，能力恢复后增量同步自动重试；离线自检用 `node scripts/sync-dialogue-library.mjs --check-capabilities`（可加 `--dry-run` / `--json`）。

## 9. 分端 TTL、两层水位、瘦交接与防退化规范（Wave 2-B）

### 9.1 分端 TTL

- **Codex Astra 读取续期 TTL 为 30min（1800s）**（写约 `1.25x` / 读约 `0.05x`），**废止 5min 换仓焦虑**：不要为了追 5 分钟窗口而高频重开会话、重复派发或发无意义心跳。
- **AGY 为 5min（300s）** 缓存窗口；跨端调用时按各自 TTL 校准，不要把单次 HTTP/MCP 传输超时粗暴拉到 `1800s`。
- **禁心跳保缓存**：禁止发送空心跳、空轮询或重复 `dsh_context` / `tri_status` 来"保缓存"；等待一律用单次阻塞 `dsh_wait` / `codex_wait`，超时只续等同一 `jobId` / 游标，绝不重发 consult。

### 9.2 两层上下文水位门禁

- `65k–80k` **软预警**（`<120k`）：只做温和提示——建议立即收口当前任务、把重构建/全量测试/批量脚本卸载给 `dsh_exec`、**禁止开新支线**；**严禁打断在途任务**（不触发 `handoff-required`、不阻断已有 tool call）。
- `120k–150k` **硬止损**（`>=120k`）：触发 `handoff-required`，先落盘 **≤4k 瘦交接包**，再冷切新会话；硬止损后禁止在旧会话继续堆工具轮次"补完"。
- 水位数据来自桥注入的 `contextTokens` / `DSH_BRIDGE_CONTEXT_TOKENS`；阈值可用 `DSH_BRIDGE_CONTEXT_SOFT_TOKENS` / `DSH_BRIDGE_CONTEXT_HARD_TOKENS` 覆盖。

### 9.3 $K^*$ 换仓经济学与 ≤4k 瘦交接

- 换仓回本步数 **$K^* = 24 \cdot U / J$**（`U=U_re-read`，`J=J_dropped`）：在 $K^*$ 回本步数内硬换仓净亏，**禁止盲目强拆强依赖任务**；废弃 `60k–65k` 一刀切强切。
- 仅在「主控压出 ≤4k 瘦交接包（Worker 免探索直做）」或「TTL 过期 / 触及 `120k–150k` 硬止损」时换仓。
- **瘦交接包 ≤4k** 必须包含五项：**目标、`file:L1-L2` 锚点、证据、未决项、验收命令**；新会话先读交接包与原文契约，禁止凭记忆重建。

### 9.4 Codex 防退化规范

- **多 pattern 合并 `rg`**：一次 `rg` 用 `-e pat1 -e pat2` 或正则 alternation 合并多个检索词，禁止为每个 pattern 各起一轮命令；优先带路径/类型过滤（`-g`、`--glob`）缩小回包。
- **文件哈希/内容去重**：重复读取前先比对文件哈希（mtime/尺寸/sha）或已有内容缓存，同一文件未变更禁止重复整读；大文件只读必要片段与 `file:L1-L2` 锚点。
- **`apply_patch` 优先修改**：需要落盘改动时优先用 `apply_patch` 做精确小补丁，避免整文件重写与全量重读；改完附 `git diff --stat` 验收。
- **重构建/全量测试/批量脚本卸载给 `dsh_exec`**：构建、全量测试、跨文件扫描、批量脚本一律交宿主 `dsh_exec`，只回传退出码、失败摘要与日志引用；允许把「**构建 + 测试 + `git diff --stat`**」合并为单次 exec 审批，但不得取消既有审批边界。
- **静默长任务**：派发后用单次阻塞等待收口，禁止 2s 高频轮询；遇到审批/提问/故障应秒醒处理。
