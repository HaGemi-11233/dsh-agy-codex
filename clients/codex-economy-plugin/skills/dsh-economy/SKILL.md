---
name: dsh-economy
description: Codex 侧极轻经济性插件规范（零 MCP 前缀税）：30min 读取续期 TTL、65k–80k 软预警 / 120k–150k 硬止损、$K^* = 24U/J$ 换仓判定、合单脚本禁 wait 轮询与长会话禁内联截图、PreToolUse 本地读扫硬门禁（pre-tool-guard.mjs / DSH_ECONOMY_GUARD=off），以及按需运行本地 rollout 体检脚本 audit-rollout.mjs 的用法说明。
---

# dsh-economy：Codex 经济性规范

本插件是极轻子插件：**不声明 `mcpServers`、不放置 `.mcp.json`**，因此不会产生任何 MCP 工具前缀税，也不额外注入工具；只固化经济性规范、提供零依赖本地体检脚本，并通过 `hooks.json` 注册零依赖的 PreToolUse 硬门禁。

## 1. 分端 TTL 与续期

- **Codex Astra 读取续期 TTL 为 30min（1800s）**：不要为了追 5 分钟窗口而高频重开会话、重复派发或发送无意义心跳。
- **禁心跳保缓存**：不要空轮询 `dsh_context` / `tri_status` 或重发 consult；等待一律用单次阻塞等待，超时只续等同一任务/游标。
- TTL 过期（或触及硬止损）时才冷切新会话，并携带 ≤4k 瘦交接包。

## 2. 两层上下文水位门禁

- **`65k–80k` 软预警**（`<120k`）：温和收口——把重构建、全量测试、批量脚本卸载给执行侧，**禁止开新支线**；**严禁打断在途任务**。
- **`120k–150k` 硬止损**（`>=120k`）：先落盘 **≤4k 瘦交接包**（目标、`file:L1-L2` 锚点、证据、未决项、验收命令），再冷切新会话；硬止损后禁止在旧会话继续堆工具轮次。
- 阈值可用 `DSH_BRIDGE_CONTEXT_SOFT_TOKENS` / `DSH_BRIDGE_CONTEXT_HARD_TOKENS` 覆盖。

## 3. $K^* = 24U/J$ 换仓判定

- 换仓回本步数 **$K^* = 24 \cdot U / J$**（`U = U_reread`：新会话重读未缓存 token；`J = J_dropped`：换仓丢弃的上下文 token）。
- 仅在「主控压出 ≤4k 瘦交接包且预期剩余步数 `> K*`」或「TTL 过期 / 触及 `120k–150k` 硬止损」时换仓。
- 在 `K*` 回本步数内硬换仓净亏：**禁止盲目强拆强依赖任务**，不要按固定 token 一刀切切换。

## 4. 工具与长会话纪律

- **合单脚本禁 `wait` 轮询**：把「构建 + 测试 + `git diff --stat`」合并为单次执行审批/单条命令；等待统一用一次长阻塞（如 `timeoutSec: 210`），**禁止** `wait` 循环、2s 高频轮询或反复空查询。
- **长会话禁内联截图**：不要在长会话里内联粘贴截图/图片；需要查看画面时交给隔离的短会话或工具处理，主会话只保留结论与 `file:L1-L2` 指针。
- 多 pattern 检索合并为一条命令，优先带路径/类型过滤；同一文件未变更禁止重复整读；大文件只读必要片段。
- 重复读取前先比对哈希/mtime/尺寸；小改动优先精确补丁，改完附 `git diff --stat` 验收。

## 5. Codex PreToolUse 硬门禁（pre-tool-guard.mjs）

`hooks.json` 声明 Codex `PreToolUse` hook（matcher 覆盖 `Bash|exec_command|shell|shell_command`），由零依赖脚本 `bin/pre-tool-guard.mjs` 在本地读/扫命令执行前拦截，命中即返回 Codex 标准 deny JSON（`hookSpecificOutput.permissionDecision = "deny"`）。

- **无界整读大文件**：`Get-Content`（含 `gc`/`cat`/`type`）带 `-Raw` 或缺少 `-TotalCount`/`-Tail`/`-First`/`-Last`/`Select-Object -Skip`/`head`/`tail` 等有界切片参数，且目标文件存在并 `size > 16384 B`（可用 `DSH_ECONOMY_MAX_READ_BYTES` 覆盖）。
- **单条命令多文件整读**：循环（如 `foreach ($f in ...)` + `Get-Content`）或分号/逗号拼接读取 `≥ 3` 个文件。
- **全仓无界递归扫描**：`Get-ChildItem -Recurse` 缺少 `-Depth 1`/`-Depth 2` 且缺少 `Select-Object -First` 上限。
- **同 Turn 读扫预算**：同一 `session_id + turn_id` 累计本地读/扫命令第 5 次 DENY（默认前 4 次放行；可用 `DSH_ECONOMY_MAX_READS_PER_TURN` 覆盖）。
- **放行**：小文件（≤16KB）读取、有界小切片、单步 `git status`/`git diff`、常规代码编辑、显式构建/单脚本命令（不封禁 `python`/`powershell`）。
- **免弹窗替代路**：只读检索与多文件切片改调 `tri_bridge.dsh_search` / `tri_bridge.dsh_read_batch`；复杂批量统计或测试合并为单脚本走 `tri_bridge.dsh_exec`。
- **旁路开关**：`DSH_ECONOMY_GUARD=off`（或 `0`/`false`/`no`/`disabled`）一键关闭门禁；异常/非法输入 fail-open 输出 `{}`。

## 6. 本地 rollout 体检（按需）

零依赖 ESM 脚本 `bin/audit-rollout.mjs` 扫描 Codex `rollout-*.jsonl`，统计总会话数、轮次、上下文峰值 token、缓存命中率、工具调用 / `wait` 频次，以及触发 65k 软预警 / 120k 硬止损的会话清单。**按需运行，不要每轮都跑。**

```bash
# 默认扫描 ~/.codex/sessions（由 os.homedir() 动态拼接）
node ./bin/audit-rollout.mjs

# 单文件体检（结构化 JSON）
node ./bin/audit-rollout.mjs --file <path/to/rollout-*.jsonl> --json

# 扫描指定目录，只看最近 7 天修改的文件
node ./bin/audit-rollout.mjs --dir <dir> --days 7 --json
```

- 选项：`--file <path>`、`--dir <dir>`、`--days <N>`、`--json`、`--help`。
- 输出字段：`totals.sessions`、`totals.turns`、`totals.peakContextTokens`、`totals.cacheHitRate`、`totals.toolCalls`、`totals.waitCalls`、`softWarnSessions`、`hardStopSessions`。
- 体检只读本地文件，不上传任何数据，也不读取凭据；默认目录不存在时返回空报告（0 会话）。
