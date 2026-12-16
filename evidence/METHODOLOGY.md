# Evidence Pack v1 方法学

## 1. 目的与范围

本证据包把 DSH-AGY-Bridge 的公开数字收敛为可离线复算的单一事实源。所有 `observed/` 数据来自只读上游日志聚合文件，经字段重排、脱敏与口径标注后写入；未修改数值。

只读上游文件（仅文件名，不写入本机路径）：

- `real-metrics.json`
- `version-offload-and-incident.json`
- `cycle-103h-stats.json`
- `ep1-evidence-pack.json`

旧版 `comparison` / `anatomyRows` / `spikes` 模拟演示字段已从实测主文件剥离，单独放入 `synthetic/legacy-demo-baseline.json`。

## 2. 证据分级

| 等级 | 含义 |
| :---: | :--- |
| **A** | 真实观察数据，关键字段可离线复算，单位/口径边界明确。 |
| **B** | 真实观察聚合数据，但存在已知采样范围、归桶近似、窗口重叠或缺失逐会话分布等限制。 |
| **C** | 受控配对 A/B 实验；当前仅定义种子任务与指标，尚未实跑。 |
| **D** | 情景估算/模型推演，不是实测结果。 |
| **E** | 旧版合成演示基线，不是实测数据，禁止作为测量证据引用。 |

`verificationLevel` 取值：

- `event_verified`：可由事件级/会话级字段离线求和复算；
- `aggregate_verified`：只能由聚合字段复算总量或比例；
- `scenario_estimate`：基于公式与假设的推演；
- `synthetic_demo`：合成演示数据；
- `seeded_pending_runs`：已有种子规格但尚未执行。

## 3. 单位约定

全套文件严格区分三类字段：

| 单位 | 字段示例 | 说明 |
| :--- | :--- | :--- |
| **bytes** | `measuredBytes: 433` | UTF-8 字节数（B） |
| **chars** | `rawWorkChars`、`returnedChars`、`maxChars` | 字符数（chars），不是字节或 Token |
| **tokens** | `uncachedInputTokens`、`cacheReadTokens`、`outputTokens`、`totalTokens` | 模型 Token 计数 |
| **milliseconds** | `generatedInMs` | 生成耗时毫秒 |

`handoff-433b` 中 `433` 只允许解释为 **433 bytes**；`afterTokens: 433` 是历史单位混淆，已在 `synthetic/legacy-demo-baseline.json` 标注为旧版 `stale-history` 瑕疵，不得在 observed 文件中复用。

## 4. 时间窗口与归桶

### 4.1 171h 跨版本窗口

- 起点：v0.2.0 tag 时间 `2026-12-04T15:30:47.000Z`（本地 `2026-12-04 23:30:47+08:00`）
- 终点：快照生成时间 `2026-12-11T18:30:21.037Z`（本地 `2026-12-12 02:30:21+08:00`）
- 实际跨度：`170.9928h`，对外称 **171h**
- 冻结窗口边界：**`[start, end)`** 左闭右开
- 分桶：严格互斥，9 段 `periods` 的 `combined.totalTokens` 求和为 `1,281,393,984`，与 `fullCycle.combined.totalTokens` 相等，`delta = 0`

**AGY 时间戳精度（显式披露）**：源扫描结果为：

```json
"agyTimeSplit": {
  "perCallSessions": 0,
  "fallbackSessions": 167,
  "crossingSessions": 0,
  "crossingTokens": 0,
  "tsField": null
}
```

即全部 **167/167** 个 AGY 会话按 `tEnd` 单桶归入，**没有任何会话**按逐调用时间戳归桶。这是 B 级而非事件级时间归因的根源，`verify.mjs` 以 `[WARN] AGY_TEND_BUCKETING` 输出。

### 4.2 4 条越界迟到记录

源文件的 4 条 `notes` 显示有记录时间为 `2026-12-12 02:30:26` 至 `02:30:29 +08:00`（UTC `2026-12-11T18:30:26Z` 至 `18:30:29Z`），晚于冻结上界 `2026-12-11T18:30:21.037Z`，无法归入 `[start, end)`。源聚合器已将其并入末段 `post:incident-fix`。

处理方式：

- `cycle-171h/periods.json` 的 `lateRecords` 单列 4 条记录的时间、来源说明与 `tokens: null`；
- 明确声明 `perRecordTokenBreakdownAvailable: false`，源文件未拆分单条 Token，**不伪造**分配；
- `periods` 与 `fullCycle` 继续保留源聚合值，守恒量仍为 `1,281,393,984`；
- `verify.mjs` 输出 `[WARN] LATE_RECORDS`。

### 4.3 窗口重叠

`103h` 窗口为 `2026-12-06T01:35:50.775Z → 2026-12-10T08:35:50.775Z`，完整落在 `171h` 窗口内。它是 **171h 的时间子集**，不是独立样本：

- 不得把两窗口 Token 相加；
- 不得把两窗口结果称作两次独立复现；
- `cycle-103h/summary.json` 与 `cycle-171h/periods.json` 的 `windowOverlap` 均声明 `comparable: false`；
- `verify.mjs` 输出 `[WARN] WINDOW_OVERLAP`。

### 4.4 样本口径区分

| 窗口 | DSH 口径 | 会话数 | Token |
| :--- | :--- | :--- | :--- |
| `103h` | **dispatched 委派会话**（75/77；2 个手动会话不计入） | 75（总 77） | 529,514,731 |
| `171h` | **版本窗口内 DSH 全量日志** | 225 | 1,142,026,650 |

两者字段命名与文档均区分 `dispatched*` 与全量口径，不能混用。

## 5. 各指标计算方法

### 5.1 103h 窗口

- AGY total = `uncachedInputTokens + cacheReadTokens + outputTokens` = `6,883,565 + 94,016,757 + 1,330,268 = 102,230,590`
- AGY cache hit = `cacheRead / (uncached + cacheRead)` = `93.2%`（四舍五入到 1 位小数）
- DSH dispatched total = `35,269,348 + 489,969,408 + 4,275,975 = 529,514,731`
- DSH dispatched cache hit = `93.3%`
- DSH 总 Token 占比 = `529,514,731 / (102,230,590 + 529,514,731) = 83.8%`
- DSH 输出占比 = `4,275,975 / (4,275,975 + 1,330,268) = 76.3%`

### 5.2 171h 守恒与 89.1%

- AGY total = `139,367,334`；DSH total = `1,142,026,650`
- combined = `1,281,393,984`
- `offloadRatePct = DSH Total / (AGY Total + DSH Total) × 100 = 89.1237...% → 89.1%`
- 该比例是 **DSH Token 占两侧记录 Token 的工作负载分布**，不是费用节省率，不能写成“省了 89.1%”

### 5.3 37 会话字符漏斗

源聚合值：

- `matchedSessions = 37`
- `rawWorkChars = 11,984,839`
- `returnedChars = 75,687`
- `ratio = 11,984,839 / 75,687 = 158.3473... → 158.35`（展示 `158.3:1`）
- `reductionPct = (1 - 75,687 / 11,984,839) × 100 = 99.3684...% → 99.37%`

**逐会话明细核查结论**：`cycle-103h-stats.json` 的 77 条 `dshSessions` 字段为 `sid / ws / title / mtime / fromBridge / inAudit / steps / toolCalls / inTok / outTok / totTok / cacheHit`，其中没有 `rawWorkChars` 或 `returnedChars`。`ep1-evidence-pack.json` 只有 `topSamples` 5 条，不是全部 37 条。因此：

- 当前 `verificationLevel = "aggregate_verified"`；
- **不提供 `sessions` 数组，不声称 P50、P90、最差值**；
- 仅保留 1 条公开样本 Wave 3 C5（steps 42 / toolCalls 59 / 422,116 chars → 211 chars / 2000.5:1）；
- 若未来拿到 37 条逐会话明细，再补 `sessions`，由 `verify.mjs` 复算总和、P50、P90 与最差值并升级为 `event_verified`。

### 5.4 433B 确定性交接

源字段 `v4Evidence.handoffNote`：

- `constantName = "HANDOFF_EXCERPT_MAX_CHARS"`
- `measuredBytes = 433`（UTF-8 bytes）
- `maxChars = 2400`（字符上限）
- `generatedInMs = 1`
- `modelRewrite = false`
- `sections = 4`

`verify.mjs` 断言 `measuredBytes === 433` 且不存在 `afterTokens`。

### 5.5 ACP 冷暖启动微基准

两项固定提示词微基准（源 `v4Evidence.acpColdVsWarm`）：

| id | cold input tokens | warm input tokens | drop |
| :--- | ---: | ---: | ---: |
| readme-baseline | 24,250 | 2,162 | 91%（直算约 91.08%） |
| live-blind-test | 17,688 | 2,356 | 86.7% |

该数据保存在 `observed/cycle-103h/summary.json` 的 `microbenchmarks.acpColdVsWarm`，只在输入 Token 与耗时层面成立，不是配对 A/B 或质量结论。

### 5.6 断桥事故双时长、双口径与费用情景

- **统计时间窗**：`2026-12-12 00:50:00 → 01:45:00 +08:00`，`windowMinutes = 55`
- **活跃时间窗**：`2026-12-12 00:55:00 → 01:44:00 +08:00`，`activeMinutes = 49`
- 4 个 focus 会话（仅 8 位短 ID）：`5d573c01`、`f031a5ad`、`071e6143`、`86ab0d46`
- 会话 token 求和：`661,576 + 534,978 + 442,706 + 360,949 = 2,000,209`，与 `actual.agyTotal` 一致
- 分项：uncached 361,199 + cached 1,578,719 + output 60,291 = 2,000,209；缓存命中 `1,578,719 / (361,199 + 1,578,719) = 81.4%`
- DSH total = 608,998；合并 = 2,609,207；DSH 占比 `608,998 / 2,609,207 = 23.3%`
- 费用损失：`$2.19~$3.12` 由 `full-cycle` 的 neon `$2.19` 至 `pure-engineering` 的 carbon `$3.12` 组成，是价目与反事实基线上的 **D 级情景估算**，不是精确归因损失，也不是账单；事故本身的 tier 估算（neon `$2.46` / carbon `$3.28`）另行标出。

### 5.7 盲测超字数失败样本

源 `v4Evidence.blindTest`：

- 字数上限：120 字
- DeepSeek 原生：92 字（通过）
- AGY 路由：152 字（失败），超限 `152 - 120 = 32` 字
- AGY 耗时：8.0s
- 结论：`passed = false`，作为失败样本公开保留在 `incident-window/summary.json` 的 `blindTestFailure`、`LIMITATIONS.md`、`CLAIMS.json`，并由 `verify.mjs` 复算与 `[WARN]` 输出。

### 5.8 D 级续航情景推演

公式：

```text
enduranceMultiplier = (A + D × k) / A
```

输入：`A = 22.94`（AGY 实测加权等效 Token，M）、`D = 105.65`（DSH dispatched 加权等效 Token，M），加权公式为 `uncachedInput + 0.1 × cacheRead + 5 × output`。

三档主情景：

| k | nativeTotalEqM | quotaPctNeeded | enduranceMultiplier |
| ---: | ---: | ---: | ---: |
| 0.5 | 75.76 | 224.6 | 3.3 |
| 0.65 | 91.61 | 271.6 | 3.99 |
| 0.8 | 107.45 | 318.6 | 4.68 |

公开区间 `3.3x~4.7x`。源 `ep1-evidence-pack.json` 另含 `k=1` 的敏感性（5.61x），不在本文件主区间内。`k=0.8` 时公式直算 `nativeTotalEqM = 107.46`，源显示 107.45（0.01 舍入差），`enduranceMultiplier` 复算仍为 4.68。所有结果为 D 级情景，不是实测。

### 5.9 E 级模拟演示基线

旧版 `comparison`（95,400 → 14,800，可省 80,600 / 84.5%）、`anatomyRows`、`spikes` 全部迁入 `synthetic/legacy-demo-baseline.json`，标记：

- `grade: "E"`
- `verificationLevel: "synthetic_demo"`
- `observed: false`
- `doNotCiteAsMeasured: true`

并在 `dataQualityNotes.legacyUnitBug` 标注 `stale-history` 的 `afterTokens: 433` 实为 433 bytes 的历史单位错误。`verify.mjs` 同时扫描 `observed/`，确保其中不含 `traditionalTotal` 或 `anatomyRows` 字段。

### 5.10 C 级配对 A/B 种子

`paired-ab/` 仅定义 4 个任务（单文件 bugfix、跨 3 文件重构、大目录只读调查、极小改动负收益基线）、两条臂与 4 个北极星指标：

- `costPerAcceptedTask`
- `controllerEffectiveCostPerAcceptedTask`
- `controllerWakeupsPerAcceptedTask`
- `acceptancePassRate`

当前 `status = "seeded_pending_runs"`、`completedRuns = 0`、`runs = []`、`aggregate = null`，所有 `currentValue = null`。未实跑，不得引用任何结果数字。

## 6. 离线验算与哈希

`evidence/verify.mjs` 仅依赖 `node:fs`、`node:path`、`node:crypto`、`node:url`：

- 文本文件统一将 `\r\n` 规范化为 `\n` 后计算 SHA-256，保证 Windows/Linux 一致；
- `manifest.sha256` 按相对 `evidence/` 的路径字典序列出全部 JSON 文件（含 `CLAIMS.json`），每行 `sha256␠␠relative/path`；
- 验算器检查清单与文件集合一致、无遗漏/重复/越界、哈希全等；
- 脱敏检查扫描全部 JSON 文件，模式包括盘符绝对路径、用户主目录路径与完整 UUID；
- 所有检查均执行完毕后汇总，`[WARN]` 不改变退出码 `0`，任意 `[FAIL]` 返回 `1`。

复现命令：

```bash
node evidence/verify.mjs
node evidence/verify.mjs --json
node --test --test-isolation=none tests/evidence-verify.test.mjs
```
