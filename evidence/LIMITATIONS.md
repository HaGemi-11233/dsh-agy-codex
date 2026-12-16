# 局限性与失败样本

本文件主动披露全部已知方法学漏洞、口径边界与失败样本，避免把证据包读成超出数据本身的结论。

## 1. 实测与合成物理分离

旧版演示模拟基线（`comparison: 95,400 → 14,800`、`anatomyRows`、`spikes`）已从实测主文件剥离，仅存放在 `synthetic/legacy-demo-baseline.json`，并标记：

- `grade: "E"`
- `verificationLevel: "synthetic_demo"`
- `observed: false`
- `doNotCiteAsMeasured: true`

任何 `observed/` 文件不得混入模拟数据；`verify.mjs` 断言 `observed/` 不含 `traditionalTotal` / `anatomyRows` 字段。

## 2. AGY 时间戳精度：167/167 按 `tEnd` 归桶

`version-offload-and-incident.json` 的 `scan.agyTimeSplit` 为：

```json
{
  "perCallSessions": 0,
  "fallbackSessions": 167,
  "crossingSessions": 0,
  "crossingTokens": 0,
  "tsField": null
}
```

即全部 **167/167** 个 AGY 会话均按会话结束时间 `tEnd` 单桶归入，没有任何会话按逐调用时间戳归桶。影响：

- 171h 的版本分桶对 AGY 是粗粒度归因，跨版本边界的会话不能精确拆分；
- 事故窗口的 AGY 会话同样按 `tEnd` 归桶；
- `verify.mjs` 显式输出 `[WARN] AGY_TEND_BUCKETING`；
- 不应将 171h 分桶结果当作逐调用精度的时间序列。

## 3. 4 条越界迟到记录未拆分单条 Token

`version-offload-and-incident.json` 的 4 条 `notes` 记录时间在 `2026-12-12 02:30:26` 至 `02:30:29 +08:00`，晚于冻结窗口 `[start, end)` 的上界 `2026-12-11T18:30:21.037Z`。源聚合器已将它们并入末段 `post:incident-fix`，但没有提供单条 Token 明细。

- `cycle-171h/periods.json` 的 `lateRecords` 单列 4 条时间与来源说明，`tokens: null`；
- `perRecordTokenBreakdownAvailable: false`；
- `fullCycle` 与 `periods` 总计仍保持 `1,281,393,984` 守恒；
- 无法把这些迟到记录重新分配到其他时段，也不应伪造单条份额；
- `verify.mjs` 输出 `[WARN] LATE_RECORDS`。

## 4. 103h 窗口是 171h 的时间子集（重叠）

- 103h：`2026-12-06T01:35:50.775Z → 2026-12-10T08:35:50.775Z`
- 171h：`2026-12-04T15:30:47.000Z → 2026-12-11T18:30:21.037Z`

103h 完整落在 171h 内，不是独立第二次观测。两窗口不得相加，也不得互为复现验证；`cycle-103h/summary.json`、`cycle-171h/periods.json`、`CLAIMS.json`、`METHODOLOGY.md` 与本文件均明确声明，`verify.mjs` 输出 `[WARN] WINDOW_OVERLAP`。

## 5. 样本口径不同：103h dispatched vs 171h 全量日志

| 窗口 | DSH 数据范围 | 会话 | Token |
| :--- | :--- | ---: | ---: |
| 103h | `dispatched` 委派会话（2 个手动会话不计入） | 75/77 | 529,514,731 |
| 171h | 版本窗口内 DSH 全量日志 | 225 | 1,142,026,650 |

103h 的 DSH 字段均带 `dispatched*` 前缀，171h 使用全量字段；二者不是同一口径，不能直接比较“会话数增长”或“Token 增长”而不说明范围差异。

## 6. 单位混淆风险与历史瑕疵

- `handoff-433b/sample.json` 使用 `measuredBytes: 433`、`maxChars: 2400`、`generatedInMs: 1`、`modelRewrite: false`，**不存在 `afterTokens` 字段**；
- 433 是 **UTF-8 bytes**，不是 chars 或 tokens；
- `charLimit`、`rawWorkChars`、`returnedChars` 是 chars，不是 bytes/tokens；
- `rawWorkChars / returnedChars` 是字符比，不是 Token 比或费用节省率；
- `synthetic/legacy-demo-baseline.json` 的 `stale-history` 仍保留原 `afterTokens: 433` 以维持历史形态，但已用 `dataQualityNotes.legacyUnitBug` 明确标注这是把 433B 误标为 Token 的历史瑕疵，禁止引用为 Token；
- `verify.mjs` 对 handoff 文件断言 `measuredBytes === 433` 且无 `afterTokens`。

## 7. 断桥事故双时长口径与费用估算边界

### 7.1 双时长

- **统计时间窗 55 分钟**：`2026-12-12 00:50:00 → 01:45:00 +08:00`
- **活跃时间窗 49 分钟**：`2026-12-12 00:55:00 → 01:44:00 +08:00`（4 个事故会话实际活跃时长，源口径按分钟取整）
- 4 个 focus 会话实际起止为 `00:55:26` 至 `01:43:40`（8 位短 ID：`5d573c01`、`f031a5ad`、`071e6143`、`86ab0d46`）

两个口径不可混用：说“统计窗”用 55m，说“活跃窗”用 49m，并注明差异来源。

### 7.2 费用损失仅为情景估算

- `$2.19~$3.12` 是费用损失情景区间：下界取自全周期基线 neon `$2.19`，上界取自纯工程期基线 carbon `$3.12`；
- 事故本身的 AGY tier 全价估算为 neon `$2.46`、carbon `$3.28`；
- 这些数字依赖公开价目、反事实 offload 基线与窗口归因假设，**不是精确归因损失，也不是最终账单**；
- 在 `CLAIMS.json` 中该主张独立标为 D 级 / `scenario_estimate`，`verify.mjs` 输出 `[WARN] INCIDENT_COST_ESTIMATE`。

## 8. 主动公开失败样本：盲测超字数

`v4Evidence.blindTest` 的原始请求要求 120 字以内：

- DeepSeek 原生输出 **92 字**，通过；
- AGY 路由输出 **152 字**，**超限 32 字**，失败；
- AGY 耗时 8.0s。

该失败样本记录在 `incident-window/summary.json` 的 `blindTestFailure`、`CLAIMS.json` 与 `METHODOLOGY.md`，`verify.mjs` 复算 `152 - 120 = 32` 并输出 `[WARN] BLIND_TEST_FAILURE`。它说明：在严格长度约束下，路由结果可能违反约束；不能因宣传需要隐藏或只报告原生侧结果。

## 9. 37 会话字符漏斗缺少逐会话明细

已核查 `cycle-103h-stats.json`：

- `dshSessions` 共 77 条，仅含 `sid / ws / title / mtime / fromBridge / inAudit / steps / toolCalls / inTok / outTok / totTok / cacheHit`；
- 没有逐会话 `rawWorkChars` 或 `returnedChars`；
- `ep1-evidence-pack.json` 仅提供 `topSamples` 5 条，不是全部 37 条；
- 因此 `funnel-37/summary.json` 只能标记 `aggregate_verified`，没有 `sessions` 数组，**无法计算 P50 / P90 / 最差值（min ratio）**；
- 当前仅能复算总比 `158.35:1`（展示 `158.3:1`）与减幅 `99.37%`，以及 1 条公开样本 Wave 3 C5（2000.5:1）；
- `verify.mjs` 对无明细分支输出 `[WARN] FUNNEL_AGGREGATE_ONLY`，且拒绝伪造非空 P50/P90/最差值。

未来若提供 37 条逐会话明细，应补入脱敏后的 `sessions`（匿名序号或 8 位短 ID、步数、工具数、字符数与比值），再升级为 `event_verified` 并由验算器复算分布。

## 10. ACP 冷暖启动只是微基准

- 仅两条固定提示词：`readme-baseline`（24,250 → 2,162 input tokens，91%）与 `live-blind-test`（17,688 → 2,356，86.7%）；
- 只衡量输入 Token 降幅与耗时（25.7s/3.0s、8.0s/3.2s）；
- 不是配对 A/B，不覆盖输出成本、重试、验收通过率或模型质量；
- 91% 是按整数显示（直算约 91.08%），不要新增虚假精度。

## 11. 89.1% 是负载分布，不是节省率

171h 的 `offloadRatePct = 89.1` 定义为 `DSH Total / (AGY Total + DSH Total)`，是两侧记录 Token 的占比。它不能表述为“节省 89.1%”，也不能替代 `costPerAcceptedTask` 等配对实验指标。同理，103h 的 83.8% 也是 Token 占比。

## 12. D 级续航推演是情景，不是实测

`estimates/endurance-scenarios.json`：

- `grade = "D"`、`verificationLevel = "scenario_estimate"`、`doNotCiteAsMeasured = true`；
- 公式 `(A + D * k) / A`，`A=22.94`、`D=105.65`，`k ∈ {0.5, 0.65, 0.8}`；
- 结果为加权等效 Token，不是美元成本，也不是实测续航；
- `k` 是反事实假设；公开区间 `3.3x~4.7x` 只覆盖三档主情景；
- 源文件另含 `k=1` 的敏感性 5.61x，不纳入主区间；
- `k=0.8` 时源显示 107.45 与公式直算 107.46 有 0.01 舍入差，已在文件 caveats 披露。

## 13. C 级配对 A/B 仅完成首批最小种子实跑（n=1）

- `status = "seed_runs_completed"`、`verificationLevel = "seed_runs_completed"`、`observed = true`、`grade = "C"`；
- `repoCommit = "54dc978"`、`executedAt = "2026-12-15T13:31:22Z"`、`completedRuns = 8`（4 任务 × 2 臂，每格 n=1）；
- 聚合：`native-controller` 4/4 通过，`acceptancePassRate = 1.0`、`totalControllerWakeups = 8`、`controllerWakeupsPerAcceptedTask = 2.0`、`totalControllerToolCalls = 18`；`full-bridge` 2/4 通过，`acceptancePassRate = 0.5`、`totalControllerWakeups = 7`、`controllerWakeupsPerAcceptedTask = 3.5`、`totalControllerToolCalls = 8`；
- **真实宿主副作用 `DSH_HOST_METADATA_SIDEEFFECT`（2/4 失败）**：`full-bridge` 在 `ab-01-single-file-bugfix` 与 `ab-03-readonly-large-survey` 中因 DSH 自动创建工作区根下的 `.dsh-context` 与 `.dsh-ops`，触发严格目录洁净度/零变更检查失败；`ab-01` 功能修复实际通过 `rate-window.test.mjs` 2/2，`ab-03` 调查 JSON 结论准确。失败运行唤醒保留在分子中，推动 `controllerWakeupsPerAcceptedTask` 升至 3.5；该项列为 Wave B 头号修复项；
- **订阅制 USD 未计量**：AGY 主控为订阅制，会话内不暴露单轮实时 USD 与 Token，8 条运行的 `costUsd` 均为 `null`，`costPerAcceptedTask` 与 `controllerEffectiveCostPerAcceptedTask` 的 `currentValue` 均为 `null`；不得估算或编造 USD / 加权 Token；
- **`ab-04` 负收益基线坐实**：单行常量/注释改动用桥实测 `elapsedMs = 36554`（约 36.6s，`tinyEditElapsedMs = 36554`），证明极小任务不应委派；
- 本轮仅为每任务每臂 n=1 的最小种子规模，不是统计显著结论，不得外推为普遍“降幅”“节省”或通过率；
- 4 套 `tasks/<taskId>/prompt.txt` 与 `verify.mjs` 的 LF 归一化 SHA-256 已由验算器与 `runs` 记录逐一核对；
- `verify.mjs` 输出 `[WARN] PAIRED_AB_SEED_CAVEATS`，披露 2/4 宿主元数据目录副作用失败、订阅制 USD 未计量与 n=1 最小种子规模。

## 14. 聚合、脱敏与截断边界

- 所有 `evidence/` 文件已脱敏：无本机盘符路径、无用户主目录路径、无完整 UUID（仅 8 位短 ID 或匿名标识）；`verify.mjs` 扫描 JSON 文件验证；
- 数据是历史日志的聚合/摘要，缺少完整原始事件日志，因此无法重做逐调用时间归因、无法修正源聚合器的 4 条迟到记录分配；
- 周额度 68% 使用 / 32% 剩余为账号级观测，不是配对实验归因；
- 所有已公开失败样本与限制均应随主张一并引用。
