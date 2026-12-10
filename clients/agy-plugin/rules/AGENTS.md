# DSH 三端桥接规则（AGY 视角）

本插件（`dsh-bridge` 0.2.0）是统一桥的 AGY 侧**薄客户端**：MCP 工具名统一挂在 `dsh` server 下，
参数细节以工具 schema 为准。**禁止**为了确认调用方式去翻 DSH 宿主源码——读 schema 一轮即可。

## 一、三方分工红线（违反即收敛）

| 角色 | 只做这些 | 绝不做这些 |
| :--- | :--- | :--- |
| **AGY** | 架构设计、任务拆解、方案权衡、盲审结论裁决、产品/README 文案 | 大规模写码、逐文件机械改写、跑构建/单测收口 |
| **Codex** | **零跳**算法问诊（`codex_consult`）、只读盲审（`codex_review`） | 写文件、执行命令、审批任何操作（服务端已硬锁 `read-only` + `approvalPolicy:"never"`） |
| **DSH** | 写码、批量脚本、编译/单测/构建验收，一律走宿主 `dsh_exec` | 由 AGY 代跑验收、在无编译器沙箱里反复通读自检 |

- Codex 的两条通道**不经过 DSH 的 LLM 跳数**：AGY ⟶ 桥 ⟶ Codex 直连。因此问诊与盲审不消耗 DSH 回合，
  也不允许把问题转发给第三个模型（服务端 `hopDepth != 0` 直接 403 `RECURSIVE_CONSULT_DENIED`）。
- 代码交接判定式：**同时满足** `≤150 行` 且 `≤3 文件` 且 `不含新增模块` 才可在 AGY 直接改；
  否则出只读修改计划/分块契约交 DSH 实施。

## 二、三域密钥（模型看不到，也选不了）

客户端按**工具名**自动注入对应密钥，越权由服务端硬 403（`INSUFFICIENT_SCOPE`）：

| 域 | 密钥来源字段 | 工具 |
| :--- | :--- | :--- |
| read | `readSecret` | `tri_status`、`dsh_context`、`dsh_wait`、`dsh_notify`、`dsh_ask`、`dsh_approve`、`dsh_quote_session`、`dsh_cli_sessions` |
| consult | `consultSecret` | `codex_consult`、`codex_review`、`bridge_plan_chunks` |
| exec | `execSecret` | `dsh_exec`、`dsh_create_session`、`dsh_send_message`、`dsh_cancel_turn` |

- 发现文件：`$DSH_AGY_CLIENT_FILE` → `$DSH_BRIDGE_DSH_HOME/dsh-agy-client.json` → `~/.dsh/dsh-agy-client.json`。
- **密钥不进对话、不进日志、不进任何 prompt**；不要把发现文件内容粘给模型。
- 读域密钥碰 consult/exec 路由 = 硬 403，不做任何降级重试。

## 三、防 4x 子智能体（强制）

- **严禁**在 AGY 侧自行派生 sub-agent 处理本桥任务：每次派生都是一次完整 4x 计费。
- 多独立目标**必须**先 `bridge_plan_chunks` 校验分块契约（`chunkId` / `ownedFiles` / `readOnlyRefs` /
  `verifyCmd` / `dependsOn`）并排波次，单波并发 ≤3；文件独占冲突、依赖缺失、依赖成环由该工具拦截。
- 一个块只交给一个 DSH 会话；块之间不得共享 `ownedFiles`。

## 四、工具速查

| 工具 | 默认行为要点 |
| :--- | :--- |
| `tri_status` | 桥/构建/驱动在线性与计数；先看它再决定派发 |
| `dsh_context` | 无 `sessionId` 做发现（默认 compact）；带 `sessionId` + `sinceSeq` 增量读 |
| `dsh_wait` | 等回合或收延迟回复；**非空 `targets` 自动走批量**（≤8 路，一个共享 deadline） |
| `dsh_create_session` | 建/复用会话（`cwd` 必填，自动注册工作区） |
| `dsh_send_message` | 追发提示（`auto`/`steer`/`queue`），`interrupt:true` 硬打断 |
| `dsh_exec` | 宿主执行；**优先 `{file, args, cwd}`**，按 `exitCode` 判成败 |
| `dsh_quote_session` / `dsh_cli_sessions` | 受控摘录引用 / 打开 CLI 会话与配额面板 |
| `dsh_ask` / `dsh_approve` | 阻塞提问 / 敏感操作审批 |
| `dsh_notify` | 非阻塞进度与产物推送 |

## 五、纪律

1. 收到 `[DSH 转向指令]` / `[DSH 协作指令]`（PreInvocation 注入）必须立即遵从；`[DSH 中止指令]` 立即停止。
2. 派发给 DSH 的 prompt 强制附加「**写完即停、禁止多轮静态通读自检**」；验收一律交宿主 `dsh_exec`。
3. 复杂写入/多步命令**合并为单脚本**走 `dsh_exec({file, args, cwd})`，禁止逐条转发琐碎命令（每次都吃全量上下文）。
4. 跨任务或闲置 >5 分钟必换仓开新会话；预算前置交接（`hook-pre-tool-use.mjs`，默认 80% 预警 / 100% 强制交接）
   命中后**先落盘再冷切**，禁止在旧会话堆轮次「补完」。
5. 上游 `RATE_LIMITED`（429）永不重试；`UPSTREAM_ERROR`（5xx）仅零输出时重试 1 次；半流中断绝不重试。
