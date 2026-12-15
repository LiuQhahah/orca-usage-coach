# Orca Usage Coach

一个 Orca 插件（`local.usage-coach`）：读取本机 Orca 的使用状态，给出 0–100 分、五个维度的评分、值得表扬的做法，以及按优先级排序的改进建议。

数据只在本机通过 `orca` CLI 读取，最后一次报告保存在插件自己的 `storage` 里；不发送到任何外部服务。

## 它看什么

| 维度 | 权重 | 信号 |
| --- | --- | --- |
| 工作区隔离 | 25% | 非 main 工作区、main 上的 agent、同一工作区的并行会话、状态与评论 |
| Agent 协作 | 20% | 会话数、working/waiting/blocked、agent 类型、同一工作区并发写者 |
| 自动化可靠性 | 20% | 启用的自动化、最近失败次数、失败日志（例如 `command not found`） |
| 配置与集成 | 15% | 常用仓库的 setup/archive hook、远程主机连接、MCP 启用情况、插件 |
| 日常整理 | 20% | 7 天无活动的非 main 工作区、inactive 未清理、评论覆盖率、终端数量 |

评分是**改进提示**而不是审计结论：它偏好可复现的隔离、可靠自动化和整洁的交接，不奖励单纯“开了更多终端”。

## 开发与验证

```sh
orca plugin validate .
orca plugin test .
orca plugin check .
npx tsc -p .
```

`orca plugin check` 使用 `src/panel.check.ts` 里的固定报告渲染面板，不依赖实时 CLI；真实数据路径由 worker 在面板首次打开或点击“重新扫描”时执行。

加载到自己的 Orca 并在侧边栏打开：

```sh
orca plugin dev load .
orca plugin open local.usage-coach --panel usage-coach
```

开发时也可直接调用 worker：

```sh
orca plugin dev request . usage.refresh
```

`orca plugin dev watch .` 会加载目录、打印日志与重载信息，Ctrl-C 卸载。

## 文件

- `src/collector.ts`：通过 `orca worktree ps`、`repo list`、`agent list`、`host list`、`automations list/runs`、`plugin list`、`mcp list`、`agent installed` 采集快照；单个来源失败会进入 `warnings`。
- `src/analyzer.ts`：纯函数评分与建议生成，不依赖 Orca API，可用固定快照测试。
- `src/worker.ts`：注册 `usage.get` / `usage.refresh`，缓存并写入插件 storage。
- `src/panel.tsx`：评分、维度进度条、建议折叠项、值得表扬、关键信号。
- `src/fixtures.ts`：测试与 `panel.check.ts` 的确定性样例。
- `src/protocol.ts`：跨 worker/panel 的数据契约与 Orca 请求声明。

## 注意

- 设置/归档脚本覆盖率只统计“当前会用到的仓库”（非 main git worktree 或 agent 会话涉及的仓库），不会被 84 个休眠仓库稀释。
- 自动化失败会读取运行输出中的 `command not found: <agent>`，因此能直接把“agent 未安装/不在 PATH”这类原因说出来。
- 报告里的分数会随着 Orca 状态变化；面板按钮会强制重新采集。若 CLI 暂时不可用，面板显示失败原因，不会用旧数据静默覆盖新结果。
