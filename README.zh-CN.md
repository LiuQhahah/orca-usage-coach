# Orca Usage Coach

[English](README.md)

一个 Orca 插件：以 Orca 官方文档 <https://orca.dev/docs> 为基准，为本机 Orca 使用情况打分。它从官方核心工作流的五个维度——工作区隔离、Agent 监督、评审与交付、可复现配置、检查点与清理——给出带证据和官方文档链接的评分，列出仅作信息展示的可选能力，并按影响排序给出具体改进建议。某个数据源缺失或不完整时，报告会明确标出数据缺口，而不是把它当作空数据来打分。

数据只在本机读取：Orca 状态通过本地 `orca` CLI 获取，仓库 setup/共享路径覆盖率还会读取活跃仓库主 checkout 的 `orca.yaml` 与 `.worktreeinclude`，最后一次报告保存在插件自己的存储里；不向任何外部服务发送数据。

完整 rubric 与官方文档对照见 [`docs/SCORING.md`](docs/SCORING.md)。

## 安装

需要 Orca >= 1.4.247。

```sh
orca plugin install LiuQhahah/orca-usage-coach --json
```

会运行代码的插件（本插件为 `trusted-worker`）需要审批。首次安装以退出码 3 结束并打印 fingerprint；确认请求的权限后，用打印出的 fingerprint 审批：

```sh
orca plugin install LiuQhahah/orca-usage-coach --approve <fingerprint> --json
```

安装结果会给出插件 key（`<publisher>.usage-coach`）。打开面板：

```sh
orca plugin open <plugin-key> --panel usage-coach
```

不指定版本时，Orca 会安装最新的 `vX.Y.Z` tag（没有 tag 时使用默认分支）。固定版本：

```sh
orca plugin install LiuQhahah/orca-usage-coach@v0.3.0 --json
```

## 评分内容

| 维度 | 权重 | 标准 | 官方依据 |
| --- | --- | --- | --- |
| 工作区隔离 | 25% | 最近 Agent 会话运行在非 main Git worktree；同一工作区不并行多个活跃会话 | [Worktrees](https://orca.dev/docs/model/worktrees)、[Your first 3-agent session](https://orca.dev/docs/first-session)、[Race three agents](https://orca.dev/docs/recipes/parallel-agents) |
| Agent 监督 | 15% | Agent status hooks 已启用并覆盖在用 Agent；没有 blocked 的活跃会话；最近窗口跨 Git worktree 使用多个会话 | [Agents & sessions](https://orca.dev/docs/model/agents-sessions)、[Agent hooks & memory](https://orca.dev/docs/agents/hooks-memory)、[Your first 3-agent session](https://orca.dev/docs/first-session) |
| 评审与交付 | 20% | 最近活跃的非 main Git worktree 有关联 PR/issue 上下文，以及 PR/MR 或 `in-review`/`completed` 阶段信号 | [Hosted reviews](https://orca.dev/docs/review/github)、[Diff viewer](https://orca.dev/docs/review/diff-viewer)、[Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff)、[Commit & push](https://orca.dev/docs/review/commit-push)、[Worktree lifecycle](https://orca.dev/docs/model/worktrees#per-feature-lifecycle) |
| 可复现配置 | 15% | 活跃 Git 仓库配置 setup hook、共享目录或 `.worktreeinclude`、archive hook | [orca.yaml & .worktreeinclude](https://orca.dev/docs/model/orca-yaml)、[Shared directories & gitignored files](https://orca.dev/docs/model/worktrees#shared-directories--gitignored-files)、[Worktree setup hooks](https://orca.dev/docs/agents/hooks-memory#worktree-setup-hooks) |
| 检查点与清理 | 25% | 最近活跃非 main worktree 或文件夹工作区有 comment checkpoint；没有超过 7 天无活动且无活跃 Agent 的非 main worktree 或文件夹工作区；没有 inactive 遗留工作区 | [Worktree checkpoints](https://orca.dev/docs/cli/worktree-checkpoints)、[Hygiene](https://orca.dev/docs/recipes/jump-worktrees#hygiene)、[Automatic workspace cleanup](https://orca.dev/docs/model/worktrees#automatic-workspace-cleanup) |

实践类标准使用 **14 天窗口**；清理类标准检查全部未归档的非 main 工作区。官方文档把核心流程定义为 **add → worktree → agent → watch → diff → ship**，并把可选/实验能力单独描述。可选能力（定时自动化、MCP、Bot、Orchestration、远程主机、插件）放在不计分的信息块里展示，不会改变分数。`.scratch/`、`.pstack-review/` 等第三方约定不属于评分基准。

## 评分方式

- 评分是**正向 rubric**，不是“100 分起扣分”。每条标准会给出 `满足` / `部分满足` / `未满足` / `不适用` 状态、证据和 Orca 官方文档链接。
- 维度分数为 `round(100 × 已得分 / 适用标准总分)`，总分是五个维度的加权和。缺失文档推荐的做法记 0 分；逻辑上不适用的标准（例如没有活跃会话时的“无 blocked 会话”）不计入分母。有 Orca 使用数据但某维度所有标准都不适用时，该维度记 0 分。
- **评审与交付是元数据代理。** 插件只读取 linked PR/issue/Linear/GitLab 元数据和 workspace 阶段状态；它无法观察你是否打开过 diff、是否留过行内批注或是否 commit，也不会声称发生过逐行审查。
- 必要数据源失败或不完整（CLI 输出缺失、结果截断、主机未覆盖、Agent hooks 状态读取失败）时，受影响维度不评分；只要有维度未评分，总分就暂不给出（`NA`），该维度的建议也被抑制。可选能力的数据源缺失只会把对应能力标为不可用，并把置信度降为 `partial`，不会扣总分。
- 完全没有可评估的 Orca 工作区或 Agent 会话时标记为 `insufficient`，而不是给低分。缓存报告使用旧 schema，或维度、标准、可选能力不完整时，插件会重新扫描。
- 计分维度的建议会给出预计可改善的综合分；总分暂不给出时，预计改善分也显示为 `null` 而不估算。可选能力只给 0 分的提示建议；已启用自动化失败、MCP 闲置、远程主机未连接和编排停滞会出现在建议或能力信息块里，不改变分数。

## 开发

```sh
./scripts/check.sh
```

脚本会运行 `orca plugin types .`、`orca plugin validate .`、`orca plugin test .`、`orca plugin check .` 和 TypeScript 检查。有已安装的 `tsc` 时使用它；否则通过 `npx` 使用固定版本的 TypeScript，并把 npm 缓存放在系统临时目录下，避免触碰全局 npm 缓存。

GitHub Actions 会在 Ubuntu 上针对 Orca 1.4.312 运行同样的检查；workflow 固定 action revision、Orca 下载校验和以及 Orca 源码 commit 来复制插件 authoring resources。

如需对本机 Orca CLI 做只读实时检查，运行 `./scripts/live-report.sh`；它会编译纯核心并打印当前分数、标准状态和建议。

`orca plugin check` 使用 `src/fixtures.ts` 中的确定性 sample / healthy 报告渲染面板，不依赖实时 CLI。真实数据路径会在 worker 首次打开面板且没有缓存报告时运行，或在点击**重新扫描**时运行。

## 在 Orca 中本地加载

首次加载 `trusted-worker` 插件需要审批。先获取当前文件的 fingerprint：

```sh
orca plugin dev load . --json
```

确认输出中的权限后，用返回的 fingerprint 加载：

```sh
orca plugin dev load . --approve <fingerprint>
orca plugin open local.usage-coach --panel usage-coach
```

fingerprint 会随文件内容和请求权限变化，不要硬编码。

开发时可以直接调用 worker：

```sh
orca plugin dev request . usage.refresh
```

`orca plugin dev watch .` 会加载目录并打印日志和 reload 事件。Ctrl-C 会卸载插件，但只在该目录之前未加载过时生效；如果之前已经加载，再按一次 Ctrl-C 退出。

## 文件

- `docs/SCORING.md`：rubric、权重、时间窗口、证据边界和 Orca 官方文档链接。
- `GLOSSARY.md`：评分模型使用的领域术语。
- `src/collector.ts`：通过 `orca worktree ps`、`repo list`、`agent list`、`agent hooks status`、`host list`、`automations list/runs`、`plugin list`、`mcp list`、`bot list`、`orchestration run-list`（非 legacy Run 还会调用 `task-list` / `gate-list`）与 `orchestration inbox` 采集快照。每个来源都有 `ok` / `partial` / `failed` 覆盖状态；返回格式异常、无法解析的记录行、结果截断和主机未覆盖都会被记录。自动化运行记录会按 `nextCursor` 翻页直到结束，并设置页数上限。worktree 行里内嵌的 Agent 会话会和 `agent list` 合并，worktree 行里的 linked PR/issue/Linear/Jira/GitLab 元数据会映射为 links。
- `src/repo-config.ts`：读取活跃仓库主 checkout 的 `orca.yaml` 中 `scripts.setup`、`scripts.archive`、`worktree.sharedDirectories`，以及 `.worktreeinclude` 中的字面量路径。
- `src/worktree-index.ts`：采集器与分析器共用的 14 天/7 天活动判断、worktree 解析和活跃 Git 仓库选择逻辑。
- `src/analyzer.ts`：纯函数五维度正向 rubric 评分、可选能力摘要和建议生成；不依赖 Orca API，可用固定快照测试。
- `src/worker.ts`：注册 `usage.get` / `usage.refresh`；只在缓存报告 schema 与嵌套结构都符合当前版本时读取，缺少或格式异常时扫描，刷新时强制重新采集。
- `src/panel.tsx`：评分或数据缺口状态、带标准/证据/官方文档链接的维度卡片、不计分的可选能力信息块、建议折叠项、值得表扬和关键信号。
- `src/fixtures.ts`：测试与 `panel.check.ts` 的确定性 sample / healthy 快照。
- `src/protocol.ts`：跨 worker/panel 的数据契约与 Orca 请求声明。

## 注意

- 活跃 Git 仓库指最近 14 天内活跃的非 main Git worktree 或 Agent 会话涉及的仓库，避免 setup 覆盖率被休眠仓库稀释；目录工作区和匹配不到仓库的标签不计入。仓库列表带 repo ID 时按 ID 匹配，避免同名仓库互相继承 hook。
- 自动化运行历史会完整采集（有界翻页），但失败建议只检查每个自动化最近 6 次运行；可选建议在输出包含 `command not found: <agent>` 时能直接指出“Agent 未安装/不在 PATH”。
- MCP 闲置建议只针对“新工作区默认启用但启用工作区数为 0”的服务；刻意关闭默认启用的服务不会触发。外部插件计数排除 Orca Usage Coach 自身、官方/内置插件和本地开发插件。
- 清理建议以 `orca workspace cleanup preview --json` 开头；最终是否移除由 Orca 的预览规则决定，报告不会假设所有 stale / inactive 工作区都能删。
- Agent status hooks 来自 `orca agent hooks status --json`；监督维度会检查全局开关以及最近窗口在用 Agent 的 managed hooks。
- 报告里的分数会随着 Orca 状态变化；面板按钮会强制重新采集。若 CLI 暂时不可用，面板显示失败原因，不会用旧数据静默覆盖新结果。

## License

MIT. See [LICENSE](LICENSE).
