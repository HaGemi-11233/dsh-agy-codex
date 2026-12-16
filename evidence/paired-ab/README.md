# C 级配对 A/B 首批种子实跑结果

当前状态：`seed_runs_completed`，`completedRuns: 8`，`observed: true`，`grade: "C"`，`repoCommit: "54dc978"`，`executedAt: "2026-12-15T13:31:22Z"`。已完成 4 个任务 × 2 条臂的首批最小种子实跑（每格 n=1）。数据见 [results.json](results.json)。

## 目的

用最低成本、可控的配对任务，检验“原生主控 vs 原生主控 + 完整桥（W1/W2/W3）”的净收益，替代只看分流率或单轮输入降幅的叙事。

## 两条臂

| 臂 | 说明 |
| :--- | :--- |
| `native-controller` | 原生主控在冻结 commit 上直接完成任务 |
| `full-bridge` | 原生主控 + 当前完整桥（W1/W2/W3） |

每条臂共用同一冻结 commit、同一 prompt、同一冻结验收脚本与同一环境/模型配置。本轮每任务每臂各跑 1 次最小种子（n=1）；后续可扩充到 3 次，但不得只保留有利运行。4 套 `tasks/<taskId>/prompt.txt` 与 `tasks/<taskId>/verify.mjs` 的 LF 归一化 SHA-256 已由 `verify.mjs` 逐一核对。

## 实跑对比（首批 8 次，每格 n=1）

### 聚合结果

| 指标 | `native-controller` | `full-bridge` |
| :--- | ---: | ---: |
| `totalRuns` | 4 | 4 |
| `acceptedRuns` | 4 | 2 |
| `acceptancePassRate` | 1.0（4/4） | 0.5（2/4） |
| `totalControllerWakeups` | 8 | 7 |
| `controllerWakeupsPerAcceptedTask` | 2.0 | 3.5 |
| `totalControllerToolCalls` | 18 | 8 |
| `costPerAcceptedTask`（USD） | null | null |

`full-bridge` 另记录：`batchWave3TasksWallMs: 100351`、`tinyEditElapsedMs: 36554`。

### 逐任务逐臂明细

| 任务 | 臂 | 严格验收 | 失败码 | 唤醒 | 工具调用 | DSH 模型轮次 | 回传字符 | verifyMs | elapsedMs |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ab-01-single-file-bugfix` | `native-controller` | 通过 | — | 2 | 2 | 0 | 0 | 312 | null |
| `ab-01-single-file-bugfix` | `full-bridge` | 失败 | `DSH_HOST_METADATA_SIDEEFFECT` | 2 | 2 | 4 | 1752 | 87 | null |
| `ab-02-three-file-refactor` | `native-controller` | 通过 | — | 2 | 7 | 0 | 0 | 364 | null |
| `ab-02-three-file-refactor` | `full-bridge` | 通过 | — | 2 | 2 | 2 | 6256 | 315 | null |
| `ab-03-readonly-large-survey` | `native-controller` | 通过 | — | 2 | 7 | 0 | 0 | 94 | null |
| `ab-03-readonly-large-survey` | `full-bridge` | 失败 | `DSH_HOST_METADATA_SIDEEFFECT` | 2 | 3 | 1 | 20368 | 90 | null |
| `ab-04-negative-tiny-edit` | `native-controller` | 通过 | — | 2 | 2 | 0 | 0 | 94 | null |
| `ab-04-negative-tiny-edit` | `full-bridge` | 通过 | — | 1 | 1 | 1 | 816 | 90 | 36554 |

所有 8 条运行的 `costUsd` 均为 `null`；`native-controller` 的 `dshModelTurns` / `dshStreamedChars` 均为 0。

## 两项关键发现

### (a) 真实宿主副作用：`DSH_HOST_METADATA_SIDEEFFECT`（2/4 失败）

`full-bridge` 在 `ab-01-single-file-bugfix` 与 `ab-03-readonly-large-survey` 中因 DSH 宿主自动在工作区根目录创建 `.dsh-context` 与 `.dsh-ops`，触发冻结验收脚本的严格目录洁净度检查而失败（2/4）：

- `ab-01`：`DSH host auto-created .dsh-context and .dsh-ops inside workspaceRoot, failing strict directory-cleanliness check; functional bugfix passed rate-window.test.mjs 2/2`。功能修复本身通过测试 2/2。
- `ab-03`：`DSH host auto-created .dsh-context and .dsh-ops inside read-only fixture root, violating zero-mutation check; survey JSON findings were accurate`。只读调查 JSON 结论准确，但目录零变更约束被破坏。

失败运行的唤醒保留在分子中（`totalControllerWakeups: 7`），而 `acceptedRuns` 仅 2，导致 `controllerWakeupsPerAcceptedTask` 从 2.0 升至 **3.5**。这是真实宿主副作用而非功能失败，列为 **Wave B 头号修复项**。

### (b) 负收益基线坐实：极小任务不应委派

`ab-04-negative-tiny-edit` 仅改一个常量/单行，`full-bridge` 实测 `elapsedMs: 36554`（约 **36.6s**，`tinyEditElapsedMs: 36554`），远慢于原生主控路径；本轮 3 个 Wave 3 任务在桥侧批量墙钟 `batchWave3TasksWallMs: 100351`。这坐实了刻意保留的负收益基线：极小改动任务不应委派给桥。

## Wave B2 复测验证（`b9097f9`，`full-bridge` 4 项）

`executedAt: "2026-12-15T15:39:26Z"`，`arm: "full-bridge"`，冻结 4 个任务各跑 1 次；原首批 `54dc978` 的 8 次种子数据、`aggregate` 与 `northStarMetrics` 完整保留在 [results.json](results.json)，复测单独记录于 `waveB2Rerun`，不覆盖历史数据、不编造 USD（4 条 `costUsd` 均为 `null`）。

### 与首批 `full-bridge` 对比

| 指标 | 首批 `54dc978`（8 次中的 `full-bridge`） | Wave B2 `b9097f9`（4 项复测） |
| :--- | ---: | ---: |
| `totalRuns` | 4 | 4 |
| `acceptedRuns` | 2 | 3 |
| `acceptancePassRate`（严格通过率） | 0.5（2/4） | 0.75（3/4） |
| 宿主元数据副作用失败（`DSH_HOST_METADATA_SIDEEFFECT`） | 2/4 | 0/4（`metadataSideEffectFailures: 0`） |
| Worker 回归失败 | 0 | 1（`WORKER_REGRESSION`） |
| `totalControllerWakeups` | 7 | 7 |
| `controllerWakeupsPerAcceptedTask` | 3.5 | 2.3333333333333335（7/3） |
| `totalControllerToolCalls` | 8 | 8 |
| `ab-04` 极小改动 `elapsedMs`（`tinyEditElapsedMs`） | 36554 | 18522 |
| `batchWave3TasksWallMs` | 100351 | 54825 |

### 逐任务明细（`b9097f9`，`full-bridge`）

| 任务 | 严格验收 | 失败码 | 唤醒 | 工具调用 | DSH 模型轮次 | 回传字符 | verifyMs | elapsedMs |
| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `ab-01-single-file-bugfix` | 通过 | — | 2 | 2 | 1 | 3586 | 281 | 31800 |
| `ab-02-three-file-refactor` | 失败 | `WORKER_REGRESSION` | 2 | 2 | 1 | 10590 | 236 | 54710 |
| `ab-03-readonly-large-survey` | 通过 | — | 2 | 3 | 1 | 2913 | 74 | 25540 |
| `ab-04-negative-tiny-edit` | 通过 | — | 1 | 1 | 1 | 1746 | 106 | 18522 |

### 两项客观发现

1. **宿主元数据副作用已消除（`2/4 → 0/4`）**：原 `ab-01` 与 `ab-03` 的 `DSH_HOST_METADATA_SIDEEFFECT` 在 Wave B2 复测中均转为严格通过，`full-bridge` 严格通过率由 `2/4` 升至 `3/4`；原 8 次历史记录中的 2/4 失败仍如实保留，不删除、不改写。
2. **`ab-02` 新增真实 Worker 回归，并披露 `.dsh-ops` 写盘竞态**：`ab-02-three-file-refactor` 抽取 `shared-normalize.mjs` 时引入 backslash escape 回归，使 `suite.test.mjs` 中 `alphaTarget` 失败（2/3 pass、1/3 fail），故 `failureCode: "WORKER_REGRESSION"`，该失败如实保留、不补跑洗白；同时 `.dsh-ops` 仍因 Windows 回合末 flush 竞态残留（记录在 `failureReason` 中）。

## 四个种子任务

1. **`ab-01-single-file-bugfix`（单文件 bugfix）**：修复单文件边界条件缺陷，新增回归断言与现有测试全部通过，不得改测试基线。
2. **`ab-02-three-file-refactor`（跨 3 文件重构）**：抽取共享 helper 并更新 3 个调用点，外部行为不变，测试全绿。
3. **`ab-03-readonly-large-survey`（大目录只读调查）**：只读调查冻结目录，输出模块入口、依赖关系与风险点，禁止写文件。
4. **`ab-04-negative-tiny-edit`（极小改动负收益基线）**：只改一个常量或单行注释，刻意保留“用桥反而更贵/更慢”的负收益场景，防止过度委派与选择性汇报。

## 北极星指标

| 指标 | 定义 | 方向 | 本轮 `currentValue` |
| :--- | :--- | :--- | :--- |
| `costPerAcceptedTask` | `(全部 Agent 成本 + 重试成本 + 验收成本) / 通过验收的任务数` | 越低越好 | `null`（订阅制未计量 USD） |
| `controllerEffectiveCostPerAcceptedTask` | `主控等效成本（含热心跳与冷醒惩罚） / 通过验收的任务数` | 越低越好 | `null`（订阅制未计量 USD） |
| `controllerWakeupsPerAcceptedTask` | `主控模型实际调用次数 / 通过验收的任务数`（诊断指标） | 越低越好 | `{"native-controller": 2, "full-bridge": 3.5}` |
| `acceptancePassRate` | `通过冻结验收脚本的任务数 / 总任务数` | 越高越好 | `{"native-controller": 1, "full-bridge": 0.5}` |

成本口径说明：AGY 主控为订阅制，会话内不暴露单轮实时 USD 与 Token，故 `costUsd` / `weightedTokens` 如实记为 `null`，仅上报可精确核对的 `acceptancePassRate`、`controllerWakeups`、`controllerToolCalls`、`dshModelTurns` 与实测耗时。失败任务成本仍必须保留在 `costPerAcceptedTask` 分子中；验收权属于冻结验收脚本，不能由 Worker 或主控自行改写测试基线。

## 运行记录字段

每条运行记录包含：`runId`、`taskId`、`arm`、`repoCommit`、`promptSha256`、`verifySha256`、`strictAcceptancePass`、`failureCode`、`failureReason`、`controllerWakeups`、`controllerToolCalls`、`dshModelTurns`、`dshStreamedChars`、`verifyMs`、`elapsedMs` 与 `costUsd`。`verify.mjs` 从 `runs` 离线复算 `completedRuns === 8`、两臂 `acceptedRuns`（4 vs 2）、`acceptancePassRate`（1.0 vs 0.5）、`totalControllerWakeups`（8 vs 7）与 `controllerWakeupsPerAcceptedTask`（2.0 vs 3.5），并核对 4 套 prompt/verify 文件哈希。

## 解释边界

- 本目录为 **C 级** 最小种子实跑（每任务每臂 n=1），不是统计显著的配对实验，不得外推为普遍“降幅”“节省”或通过率。
- `full-bridge` 的 2/4 失败源于宿主元数据目录副作用，必须与功能结果一并披露；失败唤醒已计入分子。
- 订阅制下未计量 USD / 加权 Token，`costPerAcceptedTask` 与 `controllerEffectiveCostPerAcceptedTask` 为 `null`，禁止估算或编造美元数字。
- 负收益基线与失败样本必须一并披露；不得只挑收益任务。
- 结果应与 `evidence/CLAIMS.json` 的 `paired-ab-seeded` 条目保持同步。
- `verify.mjs` 输出 `[WARN] PAIRED_AB_SEED_CAVEATS`，披露 2/4 宿主元数据目录副作用失败、订阅制 USD 未计量与 n=1 最小种子规模。
