# Orca Usage Coach

[English](README.md)

一个 Orca 插件：读取本机 Orca 的使用状态，给出 0–100 分、六个维度的评分、你实际使用的工作流画像、值得表扬的做法，以及按优先级排序的改进建议。某个数据源缺失或不完整时，报告会明确标出数据缺口，而不是把它当作空数据来打分。

数据只在本机读取：Orca 状态通过 `orca` CLI 获取，工作流产物识别会读取 worktree 里本地的 `.scratch/` 与 `.pstack-review/` 目录，最后一次报告保存在插件自己的存储里；不向任何外部服务发送数据。

## 安装

需要 Orca >= 1.4.247。

```sh
orca plugin install LiuQhahah/orca-usage-coach --json
```

会运行代码的插件（本插件是 `trusted-worker`）需要审批。首次安装会以退出码 3 结束并打印 fingerprint；确认申请的权限后，用该 fingerprint 批准：

```sh
orca plugin install LiuQhahah/orca-usage-coach --approve <fingerprint> --json
```

安装结果会给出插件 key（`<publisher>.usage-coach`）。打开面板：

```sh
orca plugin open <plugin-key> --panel usage-coach
```

不指定版本时，Orca 会安装最新的 `vX.Y.Z` tag；没有 tag 时安装默认分支。指定版本：

```sh
orca plugin install LiuQhahah/orca-usage-coach@v0.2.0 --json
```

## 它看什么

| 维度 | 权重 | 信号 |
| --- | --- | --- |
| 工作区隔离 | 25% | 非 main 工作区、main 上的活跃 agent 会话、同一工作区的并行活跃会话 |
| Agent 协作 | 15% | 活跃与历史会话、working/waiting/blocked 状态 |
| 工作流编排 | 15% | 工作流画像中的模式、`.scratch` 中 `ready-for-agent` 队列、待处理决策门/阻塞编排任务 |
| 自动化可靠性 | 15% | 启用的自动化、逐个自动化的失败运行、失败日志（例如 `command not found`） |
| 配置与集成 | 10% | 常用仓库的 setup/archive hook、远程主机连接、标记为新工作区默认启用的 MCP 服务 |
| 日常整理 | 20% | 7 天无活动的非 main 工作区、inactive 未清理、状态/评论覆盖、终端数量 |

**工作流画像**会列出从本机状态识别出的 8 种模式：串行 Pipeline、并行工作区、技能阶段流水线、独立验证闭环、定时自动化、Bot 角色工作流、Orca 内置编排、交接/消息协作。它是描述性的，不鼓励“模式越多越好”，也不会因为模式数量加分；只有可观测的流转停滞才扣分——`ready-for-agent` 队列有至少 3 个票据，或存在未解决的决策门/阻塞的编排任务。

## 评分方式

- 每个维度从 100 分开始，只在快照里出现对应信号时扣分；面板会在维度卡片下列出这些扣分项。
- 总分是六个维度的加权和。每条建议会给出按“移除这条扣分项”重算得到的准确综合分增量（该维度已到下限时为 0），并按影响排序。总分暂不给出时，建议也不会把这些增量显示成 0。
- 读取失败或不完整的数据源（CLI 输出缺失、结果截断、主机未覆盖）会在报告里单独标出。只要有维度缺少可信数据，总分就暂不给出（`NA`），依赖该数据的建议也不会生成。只用于画像展示的数据源（Bot、编排消息、编排运行）缺失时，对应模式标为“数据不可用”，不会扣掉工作流分数；工作流产物是工作流维度评分的必要数据。
- 完全没有可评估的 Orca 使用数据时标记为 `insufficient`，而不是给低分。旧 schema 的缓存报告会重新扫描。
- 评分是**改进提示**而不是审计结论：它偏好可复现的隔离、可靠自动化和整洁的交接，不奖励单纯“开了更多终端”。

## 开发与验证

```sh
./scripts/check.sh
```

脚本依次执行 `orca plugin types .`、`orca plugin validate .`、`orca plugin test .`、`orca plugin check .` 和 TypeScript 检查。类型检查优先使用已安装的 `tsc`；没有时通过 `npx` 使用固定版本的 TypeScript，并把 npm 缓存放进系统临时目录，避免污染全局 npm 缓存。

GitHub Actions 会在 Ubuntu 上针对 Orca 1.4.312 运行同一套检查。工作流锁定 action 版本和 Orca 下载文件的校验和，并在复制插件编写资源前核对 Orca 的精确 commit。

`orca plugin check` 使用 `src/fixtures.ts` 里的确定性报告渲染面板，不依赖实时 CLI；真实数据路径由 worker 在还没有缓存报告时首次打开，或点击“重新扫描”时执行。

## 本地加载到 Orca

首次加载 `trusted-worker` 插件需要审批。先拿到当前文件对应的 fingerprint：

```sh
orca plugin dev load . --json
```

确认输出里的授权范围后，用返回的 fingerprint 加载：

```sh
orca plugin dev load . --approve <fingerprint>
orca plugin open local.usage-coach --panel usage-coach
```

fingerprint 会随文件内容和访问权限变化；不要把它写死。

开发时也可直接调用 worker：

```sh
orca plugin dev request . usage.refresh
```

`orca plugin dev watch .` 会加载目录、打印日志与重载信息。Ctrl-C 会卸载该插件，但仅当它在 watch 前尚未加载；若此前已加载，需再按一次 Ctrl-C 退出。

## 文件

- `src/collector.ts`：通过 `orca worktree ps`、`repo list`、`agent list`、`host list`、`automations list/runs`、`plugin list`、`mcp list`、`bot list`、`orchestration run-list`（非 legacy Run 还会调用 `task-list` / `gate-list`）、`orchestration inbox` 采集快照。每个来源都有 `ok` / `partial` / `failed` 覆盖状态；返回结构异常、无法解析的记录、结果截断和主机未覆盖都会被记录。自动化运行历史按 `nextCursor` 翻页直到取完，并设置页数上限。worktree 行里内嵌的 agent 会话会和 `agent list` 合并，避免当前主机列表之外的会话被静默丢掉；同时对当前 worktree 路径执行本地工作流产物扫描。
- `src/workflow-artifacts.ts`：扫描本地 worktree 根目录下的 `.scratch/<feature>/` spec/issues 流水线（统计 `done`、`ready-for-agent`、`ready-for-human`、`needs-triage`）和 `.pstack-review/` 评审产物。重复的 checkout 路径只扫描一次；同一仓库/特性目录跨 worktree 时按每个状态桶取最大值合并，避免复制出来的 checkout 被重复计数。远程主机上的 worktree 会跳过。
- `src/analyzer.ts`：纯函数评分、工作流画像识别与建议生成，不依赖 Orca API，可用固定快照测试。
- `src/worker.ts`：注册 `usage.get` / `usage.refresh`；只在缓存报告的 schema 与结构都与当前版本一致时读取，缺少报告时扫描，刷新时强制重新采集。
- `src/panel.tsx`：评分或数据缺口状态、带扣分项的维度条、工作流画像卡片、建议折叠项、值得表扬、关键信号。
- `src/fixtures.ts`：测试与 `panel.check.ts` 的确定性样例。
- `src/protocol.ts`：跨 worker/panel 的数据契约与 Orca 请求声明。

## 注意

- 设置/归档脚本覆盖率只统计“当前会用到的仓库”（非 main git worktree 或活跃 agent 会话涉及的仓库），不会被大量休眠仓库稀释。匹配时优先使用 Orca 的仓库 ID，因此两个显示名相同的仓库不会互相套用 hook。
- 自动化失败按每个自动化自己的运行记录计算，且只取最近 6 次运行；更早的失败不计入当前分数。当该自动化的输出包含 `command not found: <agent>` 时，报告能直接指出“agent 未安装/不在 PATH”。
- 活跃 agent 会话无法匹配到工作区时，只暂不给出工作区隔离维度分数；Agent 协作和日常整理维度仍按可见数据评分。
- 清理建议以 `orca workspace cleanup preview --json` 开头；最终是否移除由 Orca 的预览规则决定，报告不会假设所有 inactive 工作区都能删。
- MCP 扣分只针对标记为“新工作区默认启用”、却没有任何启用工作区的服务；明确关闭默认启用的服务不会被误判。
- 表扬扩展插件时会排除 Orca Usage Coach 自身、官方/内置插件和本地开发插件。
- 工作流画像说明：串行模式反映当前 `agent list` 与 worktree 行内嵌会话；并行工作区统计非 main 工作区；Orca 内置编排不计 legacy 状态；交接模式反映当前可读的编排邮箱（历史邮件可能已被 Orca 清理）。产物约定是可选的：没有 `.scratch` / `.pstack-review` 目录只是不识别这些模式。`.scratch` 票据状态里 `needs-info` 归入 `needs-triage`，其他状态统一计入“其他”但不单列。
- 面板文案和改进建议目前为中文，README 提供中英双语；欢迎补充其他语言。
- 报告里的分数会随着 Orca 状态变化；面板按钮会强制重新采集。若 CLI 暂时不可用，面板显示失败原因，不会用旧数据静默覆盖新结果。

## License

MIT，见 [LICENSE](LICENSE)。
