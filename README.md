# Orca Usage Coach

[中文](README.zh-CN.md)

An Orca plugin that reads your local Orca usage, scores six dimensions on a 0–100 scale, profiles the orchestration workflows you actually use, points out what is going well, and ranks concrete improvements. When a source is missing or incomplete, the report shows that data gap instead of pretending the source was empty.

Data stays on your machine: Orca state is read through the local `orca` CLI, workflow-artifact detection reads local `.scratch/` and `.pstack-review/` directories in worktrees, and the latest report is stored in the plugin's own storage. No external service is contacted.

## Install

Requires Orca >= 1.4.247.

```sh
orca plugin install LiuQhahah/orca-usage-coach --json
```

Plugins that run code (this one is `trusted-worker`) require approval. The first install exits with code 3 and prints a fingerprint. Review the requested permissions, then approve the printed fingerprint:

```sh
orca plugin install LiuQhahah/orca-usage-coach --approve <fingerprint> --json
```

The install result reports the installed plugin key (`<publisher>.usage-coach`). Open the panel:

```sh
orca plugin open <plugin-key> --panel usage-coach
```

With no version specified, Orca installs the newest `vX.Y.Z` tag (or the default branch if there is none). To pin a version:

```sh
orca plugin install LiuQhahah/orca-usage-coach@v0.2.0 --json
```

## What it looks at

| Dimension | Weight | Signals |
| --- | --- | --- |
| Workspace isolation | 25% | non-main worktrees, active agent sessions on main, parallel active sessions in one workspace |
| Agent collaboration | 15% | active vs historical sessions, working/waiting/blocked states |
| Workflow orchestration | 15% | workflow profile patterns, ready-for-agent `.scratch` queue, pending decision gates / blocked orchestration tasks |
| Automation reliability | 15% | enabled automations, per-automation failed runs, failure output (for example `command not found`) |
| Configuration & integration | 10% | setup/archive hooks on repos in active use, remote host connections, MCP servers default-enabled for new workspaces |
| Daily tidiness | 20% | non-main worktrees idle for 7 days, inactive worktrees left behind, status/comment coverage, terminal count |

The **workflow profile** lists eight patterns detected from local state: serial Pipeline, parallel worktrees, skill pipelines, verification loops, scheduled automations, Bot role workflows, Orca built-in orchestration, and handoff/mail collaboration. It is descriptive, not a count of patterns to maximize; using more patterns is never rewarded by itself. Only measurable flow stalls — a `ready-for-agent` queue with at least 3 tickets, or unresolved decision gates / blocked orchestration tasks — deduct points.

## How scoring works

- Each dimension starts at 100. A rule deducts points only when its signal is present in the snapshot; the panel lists those deductions under the dimension.
- The total is the weighted sum of the six dimension scores. Recommendations carry the exact overall points recovered by removing that finding (0 when the dimension is already at its floor), and are ranked by that impact. When the overall score is withheld, the estimated points are withheld too instead of being shown as 0.
- A failed or incomplete source (missing CLI output, a truncated page, omitted hosts) is marked in the report. If any dimension has no trustworthy data, the total score is withheld (`NA`) and recommendations that depend on that data are suppressed. Sources used only for the informational profile (Bots, orchestration mail, orchestration runs) show their patterns as unavailable instead of withholding the workflow score; workflow artifacts are required for the workflow dimension.
- A report with no usable Orca usage is `insufficient`, not a low score. A stored report created by an older report schema is rescanned.
- The score is a **nudge, not an audit**: it rewards reproducible isolation, reliable automation, and clean handoffs, not simply opening more terminals.

## Development

```sh
./scripts/check.sh
```

The script runs `orca plugin types .`, `orca plugin validate .`, `orca plugin test .`, `orca plugin check .` and a TypeScript check. For TypeScript it uses an installed `tsc` when available; otherwise it uses a pinned TypeScript version through `npx`, with the npm cache under the system temporary directory so the global npm cache is not touched.

GitHub Actions runs the same checks on Ubuntu against Orca 1.4.312. The workflow pins the action revisions and the Orca download checksum, and checks out the exact Orca commit before copying its plugin authoring resources.

`orca plugin check` renders the panel with the deterministic report in `src/fixtures.ts` and does not depend on the live CLI. The real data path runs when the worker opens the panel without a cached report, or when you click **Rescan**.

## Load locally in Orca

Loading a `trusted-worker` plugin for the first time needs approval. First get the fingerprint for the current files:

```sh
orca plugin dev load . --json
```

Review the permissions in the output, then load with the returned fingerprint:

```sh
orca plugin dev load . --approve <fingerprint>
orca plugin open local.usage-coach --panel usage-coach
```

The fingerprint changes with file contents and requested permissions; do not hard-code it.

During development you can call the worker directly:

```sh
orca plugin dev request . usage.refresh
```

`orca plugin dev watch .` loads the directory and prints logs and reload events. Ctrl-C unloads the plugin, but only if it was not loaded before watch started; if it was already loaded, press Ctrl-C again to exit.

## Files

- `src/collector.ts`: collects a snapshot through `orca worktree ps`, `repo list`, `agent list`, `host list`, `automations list/runs`, `plugin list`, `mcp list`, `bot list`, `orchestration run-list` (plus `task-list` / `gate-list` for non-legacy runs), and `orchestration inbox`. Every source gets coverage (`ok` / `partial` / `failed`); malformed payloads, unparseable rows, truncated pages, and omitted hosts are recorded. Automation run history follows `nextCursor` until it is exhausted, with a bounded page cap. Agent sessions embedded in worktree rows are merged with `agent list` so sessions outside the current host's agent list are not silently lost. It also runs the local workflow-artifact scan against current worktree paths.
- `src/workflow-artifacts.ts`: scans local worktree roots for `.scratch/<feature>/` spec/issues pipelines (counting `done`, `ready-for-agent`, `ready-for-human`, `needs-triage`) and `.pstack-review/` review bundles. Duplicate checkout paths are scanned once; the same repo/feature across worktrees merges by max per bucket so copied checkouts are not double counted. Remote-host worktrees are skipped.
- `src/analyzer.ts`: pure scoring, workflow-profile detection, and advice; no Orca API dependency, testable with fixed snapshots.
- `src/worker.ts`: registers `usage.get` / `usage.refresh`; reads the cached report from plugin storage only when its schema and structure are current, scans when absent, and always rescans on refresh.
- `src/panel.tsx`: score or data-gap state, dimension bars with deductions, workflow profile cards, collapsible recommendations, wins, and key signals.
- `src/fixtures.ts`: deterministic sample data for tests and `panel.check.ts`.
- `src/protocol.ts`: shared worker/panel data contract and Orca request declarations.

## Notes

- Setup/archive script coverage counts only repos in active use (non-main git worktrees or repos with active agent sessions), so it is not diluted by dormant repositories. It matches repos by Orca repo ID when available, so two repos with the same display name do not inherit each other's hooks.
- Failing automations use each automation's own run list and only its six most recent runs; older failures do not count against the current score. The report can name "agent missing / not on PATH" when that automation's output contains `command not found: <agent>`.
- An unresolved active agent session withholds the workspace-isolation score only; the agent-collaboration and daily-tidiness dimensions still score what they can see.
- Cleanup advice starts with `orca workspace cleanup preview --json`; the preview decides what Orca would actually remove, so the report does not assume every inactive worktree is removable.
- An MCP deduction applies only to servers marked as enabled for new workspaces that have no enabled workspace. Servers deliberately disabled for new workspaces are left alone.
- Plugin praise ignores Orca Usage Coach itself, official/bundled plugins, and local dev plugins.
- Workflow profile details: the serial pattern reflects current `agent list` + worktree-embedded sessions, parallel worktrees counts non-main workspaces, built-in orchestration ignores legacy state, and the handoff pattern reflects the current readable orchestration mailbox (older mail may be trimmed by Orca). Artifact conventions are optional: missing `.scratch` / `.pstack-review` directories simply mean those patterns are not detected. `.scratch` issue buckets treat `needs-info` as `needs-triage`; other statuses are counted as `其他` without a separate bucket name.
- The panel copy and recommendations are currently in Chinese; this README is bilingual. Contributions adding other languages are welcome.
- Scores change with Orca state; the panel button forces a fresh scan. If the CLI is temporarily unavailable, the panel shows the failure instead of silently overwriting new results with stale data.

## License

MIT. See [LICENSE](LICENSE).
