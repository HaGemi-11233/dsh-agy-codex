# 双端桥 v0.2.6 审查与三端桥维护记录

2026-12-12 · 对照 dsh-agy-bridge 的 v0.2.6（3b93082）、本地 HEAD（1d86262）和 dsh-agy-codex 工作树。

**三端桥负责主线研发，双端桥继续维护并接收共用架构改进。** 两套桥共享工具名和部分事件语义，但鉴权、路由与等待结果有差异。直接替换安装目录或共用发现文件会带来兼容问题。本次已同步两仓源码，并更新本机在用的三端安装。

## 双端实现审查（改动前基线）

| 优先级 | 代码证据与影响 | 建议与验收 |
| --- | --- | --- |
| P0 | 双端 dsh-plugin/lib/bridge-server.mjs 的 startBridgeServer 使用单一 secret。三端按客户端和 read、consult、exec 分域。 | 兼容层只转换协议字段，继续走三端鉴权。用旧路由验证读权限可等待、不可执行。不要将旧密钥映射成 exec 权限。 |
| P0 | 双端 dsh-plugin/index.js 监听 agent/status 与 session/event。waitForTurn 用活动时间和 seq 轮询补偿。长工具参数生成期间，两者都可能静止。内置 progress-rules 在标签后的 1d86262 才加入。 | 将瞬时流作为独立输入，保留持久消息作为最终回复。重放无正文写入、重复帧、结束后迟到帧，确认 seq 不受心跳影响。不要用强制插入消息维持存活。 |
| P1 | 双端 agy-plugin/bin/dsh-bridge-mcp.mjs 已按秒数加 10 秒发起请求，单路走 /bridge/wait-turn。三端 AGY 曾传秒，Store 仅读毫秒。不能用固定 30 秒解释全部现象。 | 按实际安装版本记录路由、请求预算、服务端耗时、返回状态。回归 0、45、90、150 秒和批量排队场景。旧路由别名只提供路径兼容，仍返回三端结构。 |
| P1 | 双端 bridge-server.mjs 在同一模块处理会话创建、等待、批量调度、工具执行、MCP 和 HTTP。waitForTurnBatch 已有共享截止时间与模式校验，值得保留。 | 先固定请求与响应样例，再把等待判定和批量调度抽成无网络依赖的模块。用同一组输入校验两端的顺序、超时、零等待和单路错误。独立发布的客户端不要跨目录导入源码。 |
| P2 | 双端有 ACP、CLI、模型路由及进度规则。三端另有 Codex 驱动、handoff 和账本。 | 共享事件和等待契约，保留厂商驱动。迁移前单独验证 runId、chunkId 游标、trace 时序及旧 status 字段。当前未承诺这些字段等价。 |

## 三端变更与运行约定

1. **活动可见性**。core/host-progress.mjs 接收 agent/assistant-stream 与旧 assistant/chunk，按 agent 的 revision 去重。core/bridge-store.mjs 在 context.session、单路 wait 和批量 results 中提供 phase、activeToolName、lastActivityAt、lastStreamChunkAt、streamedChars。时间为本地接收时的毫秒时间戳，计数为本回合增量字符串的 UTF-16 长度，包含推理、正文和工具参数。推理和参数仅计长度，运行中 liveTextPreview 保留公开正文尾部 512 个 UTF-16 单元，结束清空。没有增量时为 null 和 0，运行中缺少具体流信号时默认显示 thinking。工具名表示最近一次观测，不能列出所有并行工具。
2. **避免误取消**。对比同回合快照。字符增长、活动时间推进或阶段变化时继续等。超过 90 秒没有活动且阶段不变时才排查宿主。stalled 是观察信号，不能证明死锁。宿主未发送帧时无法推断上游 SSE 活动。显式取消仍可用。
3. **只读续接**。drivers/codex/codex-driver.mjs 在已注册非 Git 工作区的冷启动和 resume 使用 --skip-git-repo-check，保留只读沙箱和禁止审批的约束。写入、原生 review 仍需 Git。files 作为路径清单随提示传递。超过 6 个文件或超时返回 contextSummary，最多列 12 条请求路径和 1024 个字符的部分回复，不能据此认定文件已读。超时已收到线程 ID 时可在同一进程热缓存有效期内续接。未收到 ID 或进程重启时不保证复用。
4. **等待预算**。AGY 默认 120 秒，上限 150 秒，HTTP 多留 15 秒。Codex 继续使用独立的毫秒契约。Store 同时接收 timeoutSec 和 timeoutMs、stallTimeoutSec 和 stallTimeoutMs，毫秒优先。批量共享截止时间，排队到期仍读取快照。传输故障继续报错，避免伪造 running 状态。

## 两仓同步与升级

- 三端 core/host-progress.mjs 和 core/wait-contract.mjs 是共用模块源文件。双端独立打包，保留本地副本。三端执行 `node scripts/sync-bridge-core.mjs` 比对，确认双端没有需保留的独立修改后用 `--write` 覆盖这两个文件。提交前跑两套门禁。鉴权、厂商驱动和宿主 API 接线分别维护。
- 共享有界并发、结果保序、单路错误隔离和等待状态判定。双端零等待时运行中的消息仅为预览，返回 still_running。双端原有 sessionRunning、nextSeq 和客户端跟踪字段保留。双端 AGY 等待上限也调整为 150 秒，HTTP 额外预留 15 秒。
- 三端新游标按会话、鉴权客户端、runId、chunkId 隔离，每会话最多 128 项，进程重启不持久化。首次等待需要捕获快速回包时传派发前的 sinceSeq，可显式传 0。后续省略时复用已记录游标，运行中的中间结果不会提前消费最终回复。traceId 可由调用方提供，批量分路附加序号，_timing 返回耗时和游标来源。双端仍使用其磁盘 RunStore，未迁移旧运行记录。
- 三端旧路径 /bridge/wait-turn 要求域密钥。无凭据拒绝，read 可等待、不可执行。不能沿用双端发现文件或把旧密钥升级为 exec。
- 双端仓库运行 `npm run upgrade:tri`，或在三端运行 `npm run upgrade`。两仓需放在同一父目录。需 Node 22+ 和 Codex CLI。加 `-- --dry-run` 预览，必要时加 `-- --profile=desktop` 选定配置。识别唯一使用桥的 profile，跳过其他 profile。首次安装 Codex 客户端使用本地 marketplace。同版本更新保留已运行的工作目录，只替换变化文件，写入后逐文件比对。
- 首次切换的 DSH 和 AGY 快照在 ~/.dsh/backups/tri-cutover-latest，日常客户端更新独立备份到 tri-update-*。回退双端前用 `node scripts/install.mjs --rollback-legacy --dry-run` 核对，再移除 --dry-run 执行。旧快照只覆盖 DSH 与 AGY，Codex 的本地插件和市场注册保留。三端 DSH 使用源码目录链接，客户端备份不含仓库历史。

## 验收范围

- 三端运行 `node scripts/gate-and-sync.mjs --skip-live-sync`，双端运行 `node scripts/gate-and-sync.mjs --skip-sync`。临时目录演练真实 Codex CLI 安装、升级、二次零写入和旧配置恢复。
- 重启后，Codex MCP 与已安装 AGY 客户端的 HTTP 模块均连到同一 DSH 实例，bootId 为 fe9de274-81b0-47a7-9108-0f689d3821fc，buildId 为 78d20179c13f8610，与源码扫描一致，stale=false。
- 在 Workspace-Bridge 创建一个空会话。AGY /bridge/wait-turn 与 Codex /bridge/wait 零等待均耗时 0 ms。AGY 请求 45 秒，HTTP 预算 60 秒，服务端在 45008 ms 返回 timeout，stalled=false。Codex 批量等待 300 ms，旧会话缺失未影响有效目标。结束时无等待者、在跑回合或消息。
- 工具参数心跳通过隔离宿主事件回放，确认旧路由能读到 streaming_tool_call 和字符数，且未泄露参数。未发起模型调用或真实长写入，未验证 AGY 桌面进程内的调用。修正 Doctor 显示版本并补测后，三端 134 项通过，静态扫描 50 文件零违规，Doctor 11/11。

## 12 月 13 日内测补充

新会话默认 workspace-write + ask。三端的 wait 可按单路或每个 target 指定 completionMarker，要求助手最后一行精确匹配。停下但缺少约定标记时返回 incomplete，批量计入 failed，不推进结果游标。标记只证明有收尾声明，仍需独立验收。AGY 问诊请明确传已注册的 cwd，默认首个已注册工作区。AGY print 使用 plan 和本次会话的拒绝规则。旧 DSH 进程不能证明新代码已加载。
