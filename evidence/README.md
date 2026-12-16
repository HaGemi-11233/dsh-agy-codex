# Evidence Pack v1

本目录是 DSH-AGY-Bridge 的离线可复算证据包。无需 API Key、无需安装插件、无需联网；任何外部审查者只需运行：

```bash
node evidence/verify.mjs
```

机器可读输出：

```bash
node evidence/verify.mjs --json
```

单元测试：

```bash
node --test --test-isolation=none tests/evidence-verify.test.mjs
```

> 约定：`evidence/` 下仅保留相对路径、8 位短 ID 与脱敏后的聚合/事件字段；不包含本机绝对路径、完整 UUID 或密钥。

## 目录与分级

| 文件 | 等级 | verificationLevel | 说明 |
| :--- | :---: | :--- | :--- |
| [observed/cycle-103h/summary.json](observed/cycle-103h/summary.json) | B | `aggregate_verified` | 103h 窗口 AGY 聚合与 DSH dispatched 委派口径；含 ACP 微基准 |
| [observed/cycle-171h/periods.json](observed/cycle-171h/periods.json) | B | `aggregate_verified` | 171h 跨版本全周期与 9 段分桶守恒对账 |
| [observed/funnel-37/summary.json](observed/funnel-37/summary.json) | B | `aggregate_verified` | 37 个匹配会话的字符漏斗聚合值（无逐会话明细） |
| [observed/handoff-433b/sample.json](observed/handoff-433b/sample.json) | A | `event_verified` | 433 UTF-8 bytes / 1ms / 0 模型改写的确定性交接样本 |
| [observed/incident-window/summary.json](observed/incident-window/summary.json) | A | `event_verified` | 断桥事故 49m/55m 双口径、4 会话求和、盲测失败样本与费用情景 |
| [paired-ab/results.json](paired-ab/results.json) | C | `seeded_pending_runs` | 4 个配对任务与 4 个北极星指标脚手架，尚未实跑 |
| [estimates/endurance-scenarios.json](estimates/endurance-scenarios.json) | D | `scenario_estimate` | 3.3x~4.7x 续航情景推演 |
| [synthetic/legacy-demo-baseline.json](synthetic/legacy-demo-baseline.json) | E | `synthetic_demo` | 旧版 95,400 → 14,800 模拟基线，已物理隔离 |
| [CLAIMS.json](CLAIMS.json) | — | — | 12 条机器可读主张及 caveats |
| [METHODOLOGY.md](METHODOLOGY.md) | — | — | 统计口径、单位、窗口边界与公式 |
| [LIMITATIONS.md](LIMITATIONS.md) | — | — | 主动披露的局限性与失败样本 |
| [verify.mjs](verify.mjs) | — | — | 零外部依赖离线验算器 |
| [manifest.sha256](manifest.sha256) | — | — | 全部 JSON 的 LF 规范化 SHA-256 |

## 当前可公开引用的主张（带边界）

| 主题 | 结论 | 必要限定 |
| :--- | :--- | :--- |
| 字符漏斗 | 11,984,839 / 75,687 = 158.35:1（展示 **158.3:1**），减幅 **99.37%** | 仅 **37 个匹配 DSH 委派会话**的聚合字符比（chars），不是 Token/费用/质量结论；**源文件没有逐会话明细，因此当前无法提供 P50、P90、最差值**，仅 1 条公开样本 Wave 3 C5（2000.5:1） |
| 长周期对账 | **1,281,393,984 Token / 171h**（AGY 139,367,334 + DSH 1,142,026,650），9 段合计与全周期 **delta = 0** | 171h 实际 170.99h（v0.2.0 起）；AGY 167 个会话全部按 `tEnd` 归桶；4 条迟到记录被源聚合器并入末段且无单条 Token |
| 工作负载分布 | 171h 内 DSH 占 AGY+DSH Token 的 **89.1%** | 是负载占比，**不是费用节省率**；不是配对因果结论 |
| 103h 窗口 | AGY 57 会话 / 102,230,590 Token（缓存 93.2%）；DSH **dispatched** 75/77 会话 / 529,514,731 Token（缓存 93.3%）；DSH 占 83.8%，输出占 76.3% | 103h **完整落在 171h 内**，是时间子集，禁止相加或当作独立复现；DSH 是委派子集口径，不是全量日志 |
| 433B 交接 | `measuredBytes: 433`（UTF-8 bytes）、`maxChars: 2400`、`generatedInMs: 1`、`modelRewrite: false`、4 sections | **433 是 bytes，不是 chars 或 tokens**；单条样本，1ms 依赖机器 |
| ACP 冷暖启动 | 输入 Token 降幅 **91%**（24,250→2,162）与 **86.7%**（17,688→2,356） | 仅两项固定提示词微基准，只衡量输入 Token 与耗时，不是广泛 A/B |
| 断桥事故 | 统计窗 **55m**（00:50→01:45），活跃窗 **49m**（00:55→01:44）；4 个 focus 会话合计 **2,000,209** Token（缓存 81.4%），DSH 608,998，合并 2,609,207（DSH 23.3%） | 49m/55m 双口径不可混用；`$2.19~$3.12` 费用损失仅为情景估算，非精确归因损失 |
| 盲测失败样本 | 限 120 字：DeepSeek 原生 **92** 字通过；AGY 路由 **152** 字、超限 **32** 字，耗时 8.0s | 单条失败样本公开保留，说明严格字数约束下路由可能失败 |
| D 级续航推演 | 按 `(A + D * k) / A` 得 **3.3x~4.7x** | 加权等效 Token 情景推演，不是实测续航或美元账单 |
| E 级旧模拟基线 | 95,400 → 14,800（可省 84.5%） | 合成演示，`doNotCiteAsMeasured: true`；旧 stale-history 的 `afterTokens: 433` 实为 433 bytes 的历史单位瑕疵 |
| C 级配对 A/B | 已定义 4 个任务 + 4 个北极星指标 | `status: seeded_pending_runs`、`completedRuns: 0`；**当前没有任何实跑结果数字** |

## 验算器做什么

`node evidence/verify.mjs` 离线执行以下检查，任意 `[FAIL]` 退出码为 `1`；全部通过时即使有 `[WARN]` 也返回 `0`：

1. `manifest.sha256` 哈希校验：所有 JSON 按 LF 规范化后计算 SHA-256，并检查清单覆盖全部 JSON 文件与字典序；
2. JSON 脱敏巡检：拦截盘符绝对路径、用户主目录路径与完整 UUID；
3. 171h 分桶守恒：`sum(periods.combined.totalTokens) === fullCycle.combined.totalTokens === 1281393984`，`delta = 0`，`offloadRatePct` 复算为 `89.1`；
4. 103h AGY/DSH 总量、缓存命中率、占比复算，以及 ACP 微基准字段校验；
5. 漏斗字符比 `11984839 / 75687 = 158.35`、减幅 `99.37%` 复算；若未来提供 `sessions` 数组则再复算总和、P50/P90/最差值；
6. 433B 单位断言：`measuredBytes === 433` 且不含 `afterTokens`；
7. 事故 `55m/49m` 双口径、4 个 focus 会话求和 `2,000,209`、盲测 `152 - 120 = 32` 复算；
8. D 级续航公式 `(A + D * k) / A` 复算；
9. E 级合成基线 `grade === "E"`、`doNotCiteAsMeasured === true` 与历史单位瑕疵标注；
10. `CLAIMS.json` 所有 `sourceFile` 存在且在 `evidence/` 内、分级/验证级别合法、必需 12 条主张齐全；
11. C 级 `paired-ab` 种子状态（4 任务、4 指标、`completedRuns = 0`、无伪造值）。

## 必须显示的 `[WARN]`

验算器会显式输出：

- **AGY 时间戳精度**：167/167 个会话按 `tEnd` 归桶（`perCallSessions = 0`）；
- **4 条迟到记录**：2026-12-12 02:30:26~29 +08:00 超出 `[start, end)`，源文件无单条 Token；
- **窗口重叠**：103h 是 171h 的时间子集，不得相加或视作独立复现；
- **漏斗无逐会话明细**：无法计算 P50/P90/最差值，当前不伪造分布；
- **事故费用情景**：`$2.19~$3.12` 仅为情景估算，非精确归因损失；
- **盲测失败样本**：120 字上限下 AGY 路由 152 字、超限 32 字（8.0s）；
- **C 级配对种子待实跑**：`completedRuns = 0`，没有结果数字。

## 解释原则

- **实测、推演、合成物物理分离**：`observed/` 只放真实观察；`estimates/` 标 D；`synthetic/` 标 E 且禁止作为实测引用。
- **不把占比写成节省**：89.1%、83.8% 都是 Token 占比，不是费用节省率。
- **不隐藏失败样本**：断桥事故与盲测超字数失败均保留。
- **不伪造分布或实验结果**：缺逐会话明细就不算 P50/P90；配对 A/B 未跑就保持 `completedRuns: 0`。
