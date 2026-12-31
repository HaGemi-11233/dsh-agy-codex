# Changelog

## v0.100.0 — 2027-01-01

- 新增独立设置页与会话管理面板，支持切换预设、固定单项设置和查看派发结果。
- 保存设置时检查版本冲突和配置完整性。用量统计、上下文水位与重复读取保护使用同一份有效配置。
- 按需获取可用模型。选择“跟随目标端”会保留目标会话的模型，手动选择时可查看实际执行型号。
- 改进多实例识别，隐藏诊断信息中的本地路径和连接地址。
- 限制会话列表、分组、派发历史和提醒的可见范围。批量等待时，输入事件只会唤醒对应的会话。

## v0.99.2 — 2026-12-29

- 修复 DSH v4 消息漏读和部分 Node.js 运行时只解压首个 Zstandard 帧的问题。旧空索引会在增量同步时重新解析。
- 长 AGY 会话在完整导出时逐文件核对工作区来源。列表、搜索和引用会检查所有关联目录，来源信息不全时继续拒绝访问。用户输入和工具输出不能授予目录权限。
- 重启后按需向宿主确认已登记的目录，读取对话无需先执行命令。
- 修复并发启动时健康快照被其他实例覆盖的问题，并完善 Codex 权限诊断，保护带嵌套数组或复杂表定义的 TOML 配置。
- Codex 支持经用户确认单独登记工作区。改善重叠目录识别和 AGY 子进程退出清理。

## v0.99.1 — 2026-12-25

### 核心变更

- **跨平台 CI/CD 兼容性加固**：修复 GitHub Actions `windows-latest` 默认 `core.autocrlf=true` 检出 CRLF 导致的 UI 源文件同步测试误报；改为基于 LF 归一化文本校验内容非空与 LF 结尾，同时保持既有 LF 归一化字节比对契约不变。
- **测试稳定性加固**：放宽 `stall clock ignores other sessions and tracks content-free heartbeats` 用例在 Windows 高负载 Runner 上的等待裕度，并在等待期间稳定产生进度计数，避免调度抖动造成流式字符计数断言偶发失败；无关会话噪声隔离与 `stalled` 断言语义保持不变。
- **版本号统一递增**：全仓五处版本锁及对应测试、客户端文档中的当前版本统一升级为 `0.99.1`；独立上游 `clients/agy-plugin/bin/vendor/agy-fast` 保持 `0.3.4` 不变。

### 升级说明

- 仓库继续保持零外部依赖，不声明 `dependencies` / `devDependencies`，不生成 `package-lock.json`。
- 除版本号与跨平台 CI 稳定性修复外，v0.99.0 的全部能力与接口保持不变。

## v0.99.0 — 2026-12-25

### 核心变更

- **Codex App Server 传输生命周期加固与默认 `auto`**：`AppServerTransport` 增加连接池、跨回合复用、空闲回收、取消确认与三态受理标记（在受理前允许受控回退，受理后绝不盲目重发）；`CodexDriver` 在未显式传入模式且未设置环境变量时默认使用 `auto`，保留 `DSH_BRIDGE_CODEX_TRANSPORT=exec` 一键回退。
- **`codex_steer` 极简控制面**：为运行中的异步 Codex consult/review 作业提供只接受 `jobId` 与 `text` 的转向入口，拒绝 sandbox、approval、model、reasoning 等覆盖字段，维持只读且不自动审批的硬约束。
- **AGY 多根工作区安全鉴权**：多根工作区路径按 Every-Root 逐根鉴权，收紧越界访问，并修复多根场景下的路径漏检问题。
- **`dsh_exec` 内联脚本词法扫描修复**：以零依赖 JS 词法扫描替换易误判的正则判断，避免字符串与注释中的片段触发误杀，同时保持危险构造拦截。
- **progress-rules 合入**：统一进度规则实现，供桥接服务与客户端共享使用。
- **双仓防漂移契约与零依赖发版门禁**：新增桥接同步清单、漂移契约检查与开源发布卫生门禁；仓库保持零外部依赖，不生成 lockfile。
- **单一权威版本源**：根 `package.json` 成为唯一版本权威源；安装、诊断、升级、Codex 传输与两个薄客户端均动态读取版本，五处版本锁统一为 `0.99.0`。

### 升级说明

- 默认 transport 由 `exec` 切换为 `auto`；如需回退到旧行为，设置环境变量 `DSH_BRIDGE_CODEX_TRANSPORT=exec`。
- 安装与升级会校验 `~/.codex/plugins/cache/.../<version>` 下两个 Codex 插件的版本化缓存激活状态；旧版本缓存目录保留，便于回滚。
- `clients/agy-plugin/bin/vendor/agy-fast` 保持独立上游版本 `0.3.4`，不随主仓版本号变化。
- 根 `package.json` 与 `dsh-plugin/package.json` 不声明任何 `dependencies` / `devDependencies`，仓库不提交 `package-lock.json`。
