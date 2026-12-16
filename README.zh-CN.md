# Orca Usage Coach

[English](README.md)

一个 Orca 插件：读取本机 Orca 的使用状态，给出 0–100 分、五个维度的评分、值得表扬的做法，以及按优先级排序的改进建议。

数据只在本机通过 `orca` CLI 读取，最后一次报告保存在插件自己的存储里；不向任何外部服务发送数据。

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
orca plugin install LiuQhahah/orca-usage-coach@v0.1.0 --json
```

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
./scripts/check.sh
```

脚本依次执行 `orca plugin types .`、`orca plugin validate .`、`orca plugin test .`、`orca plugin check .` 和 TypeScript 检查。类型检查优先使用已安装的 `tsc`；没有时通过 `npx` 使用固定版本的 TypeScript，并把 npm 缓存放进系统临时目录，避免污染全局 npm 缓存。

`orca plugin check` 使用 `src/panel.check.ts` 里的固定报告渲染面板，不依赖实时 CLI；真实数据路径由 worker 在还没有缓存报告时首次打开，或点击“重新扫描”时执行。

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

- `src/collector.ts`：通过 `orca worktree ps`、`repo list`、`agent list`、`host list`、`automations list/runs`、`plugin list`、`mcp list`、`agent installed` 采集快照；单个来源失败会进入 `warnings`。
- `src/analyzer.ts`：纯函数评分与建议生成，不依赖 Orca API，可用固定快照测试。
- `src/worker.ts`：注册 `usage.get` / `usage.refresh`；优先读取插件存储，没有报告时扫描，刷新时强制重新采集。
- `src/panel.tsx`：评分、维度进度条、建议折叠项、值得表扬、关键信号。
- `src/fixtures.ts`：测试与 `panel.check.ts` 的确定性样例。
- `src/protocol.ts`：跨 worker/panel 的数据契约与 Orca 请求声明。

## 注意

- 设置/归档脚本覆盖率只统计“当前会用到的仓库”（非 main git worktree 或 agent 会话涉及的仓库），不会被大量休眠仓库稀释。
- 自动化失败会逐个读取已启用自动化运行输出中的 `command not found: <agent>`，因此能直接把“agent 未安装/不在 PATH”这类原因说出来。
- 报告里的分数会随着 Orca 状态变化；面板按钮会强制重新采集。若 CLI 暂时不可用，面板显示失败原因，不会用旧数据静默覆盖新结果。

## License

MIT，见 [LICENSE](LICENSE)。
