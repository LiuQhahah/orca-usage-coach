# Orca Usage Coach

[中文](README.zh-CN.md)

An Orca plugin that scores local Orca usage against the official Orca documentation at <https://orca.dev/docs>. It measures five dimensions of the documented core workflow — worktree isolation, agent supervision, review and delivery, reproducible setup, and checkpoints and cleanup — shows the evidence and doc link behind every criterion, lists optional capabilities for information only, and ranks concrete improvements. When a source is missing or incomplete, the report shows that data gap instead of pretending the source was empty.

Data stays on your machine: Orca state is read through the local `orca` CLI, repository setup/shared-path coverage also reads each active repo's local `orca.yaml` and `.worktreeinclude`, and the latest report is stored in the plugin's own storage. No external service is contacted.

Full rubric and official doc citations: [`docs/SCORING.md`](docs/SCORING.md).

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
orca plugin install LiuQhahah/orca-usage-coach@v0.3.0 --json
```

## What it looks at

| Dimension | Weight | Criteria | Official basis |
| --- | --- | --- | --- |
| Worktree isolation | 25% | recent agent sessions in non-main Git worktrees; one active session per workspace | [Worktrees](https://orca.dev/docs/model/worktrees), [Your first 3-agent session](https://orca.dev/docs/first-session), [Race three agents](https://orca.dev/docs/recipes/parallel-agents) |
| Agent supervision | 15% | agent status hooks enabled and covering agents in use; no blocked active sessions; multiple sessions across Git worktrees in the recent window | [Agents & sessions](https://orca.dev/docs/model/agents-sessions), [Agent hooks & memory](https://orca.dev/docs/agents/hooks-memory), [Your first 3-agent session](https://orca.dev/docs/first-session) |
| Review & delivery | 20% | recent active non-main Git worktrees have linked PR/issue context and a PR/MR or `in-review`/`completed` stage signal | [Hosted reviews](https://orca.dev/docs/review/github), [Diff viewer](https://orca.dev/docs/review/diff-viewer), [Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff), [Commit & push](https://orca.dev/docs/review/commit-push), [Worktree lifecycle](https://orca.dev/docs/model/worktrees#per-feature-lifecycle) |
| Reproducible setup | 15% | active Git repos with setup hook, shared directories or `.worktreeinclude`, and archive hook | [orca.yaml & .worktreeinclude](https://orca.dev/docs/model/orca-yaml), [Shared directories & gitignored files](https://orca.dev/docs/model/worktrees#shared-directories--gitignored-files), [Worktree setup hooks](https://orca.dev/docs/agents/hooks-memory#worktree-setup-hooks) |
| Checkpoints & cleanup | 25% | recent non-main worktrees or folder workspaces with comment checkpoints; no stale worktrees or folder workspaces beyond 7 days without an active agent; no inactive leftovers | [Worktree checkpoints](https://orca.dev/docs/cli/worktree-checkpoints), [Hygiene](https://orca.dev/docs/recipes/jump-worktrees#hygiene), [Automatic workspace cleanup](https://orca.dev/docs/model/worktrees#automatic-workspace-cleanup) |

Practice criteria use a **14-day window**; cleanup criteria inspect every non-archived non-main worktree. The official docs define the core flow as **add → worktree → agent → watch → diff → ship** and describe optional or experimental features separately. Optional capabilities (scheduled automations, MCP, Bots, orchestration, remote hosts, plugins) are shown in an informational block and never change the score. Third-party conventions such as `.scratch/` or `.pstack-review/` are not part of the benchmark.

## How scoring works

- The score is a **positive rubric**, not a 100-minus-deductions model. Each criterion earns `met`, `partial`, `unmet`, or `not-applicable` status with evidence and an official Orca doc link.
- A dimension score is `round(100 × earned points / applicable points)`; the total is the weighted sum of the five dimensions. Missing a documented practice scores 0, while a criterion whose situation does not exist (for example, no active sessions for the blocked-session check) is excluded from the denominator. If every criterion in a dimension is not applicable while Orca usage exists, that dimension scores 0.
- **Review & delivery is a metadata proxy.** The plugin reads linked PR/issue/Linear/GitLab metadata and workspace stage status; it cannot observe whether you opened a diff, annotated it, or committed, and does not claim that a line-by-line review happened.
- A failed or incomplete required source (missing CLI output, truncated page, omitted hosts, failed agent hooks status) marks the affected dimension unscored. If any dimension is unscored, the total score is withheld (`NA`) and recommendations for that dimension are suppressed. Missing optional-capability sources mark that capability unavailable and lower confidence to `partial` without withholding the score.
- A report with no usable Orca worktrees or agent sessions is `insufficient`, not a low score. The plugin rescans if a cached report uses an older schema or lacks the full set of dimensions, criteria, or optional capabilities.
- Recommendations for scored dimensions carry the overall points they are expected to recover, or `null` when the total score is withheld. Optional capabilities produce advisory recommendations with 0 points; failing enabled automations, idle MCP servers, disconnected remote hosts, and orchestration stalls appear there or in the capability block without changing the score.

## Development

```sh
./scripts/check.sh
```

The script runs `orca plugin types .`, `orca plugin validate .`, `orca plugin test .`, `orca plugin check .` and a TypeScript check. For TypeScript it uses an installed `tsc` when available; otherwise it uses a pinned TypeScript version through `npx`, with the npm cache under the system temporary directory so the global npm cache is not touched.

GitHub Actions runs the same checks on Ubuntu against Orca 1.4.312. The workflow pins the action revisions and the Orca download checksum, and checks out the exact Orca commit before copying its plugin authoring resources.

For a read-only live check against the local Orca CLI, run `./scripts/live-report.sh`; it compiles the core and prints the current score, criteria, and recommendations.

`orca plugin check` renders the panel with the deterministic sample and healthy reports in `src/fixtures.ts` and does not depend on the live CLI. The real data path runs when the worker opens the panel without a cached report, or when you click **Rescan**.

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

- `docs/SCORING.md`: rubric, weights, windows, evidence limits, and links to the official Orca documentation.
- `GLOSSARY.md`: domain terms used by the scoring model.
- `src/collector.ts`: collects a snapshot through `orca worktree ps`, `repo list`, `agent list`, `agent hooks status`, `host list`, `automations list/runs`, `plugin list`, `mcp list`, `bot list`, `orchestration run-list` (plus `task-list` / `gate-list` for non-legacy runs), and `orchestration inbox`. Every source gets coverage (`ok` / `partial` / `failed`); malformed payloads, unparseable rows, truncated pages, and omitted hosts are recorded. Automation run history follows `nextCursor` until it is exhausted with a bounded page cap. Agent sessions embedded in worktree rows are merged with `agent list`, and linked PR/issue/Linear/Jira/GitLab metadata from worktree rows is mapped into links.
- `src/repo-config.ts`: reads `scripts.setup`, `scripts.archive`, `worktree.sharedDirectories` from `orca.yaml` and literal paths from `.worktreeinclude` in each active repo's primary checkout.
- `src/worktree-index.ts`: shared 14-day/7-day activity helpers, worktree lookup, and active Git repo selection used by the collector and analyzer.
- `src/analyzer.ts`: pure five-dimension positive-rubric scoring, optional capability summaries, and advice; no Orca API dependency, testable with fixed snapshots.
- `src/worker.ts`: registers `usage.get` / `usage.refresh`; reads the cached report from plugin storage only when its schema and nested structure are current, scans when absent, and always rescans on refresh.
- `src/panel.tsx`: score or data-gap state, dimension cards with criteria, evidence, and official doc links, informational optional capabilities, collapsible recommendations, wins, and key signals.
- `src/fixtures.ts`: deterministic sample and healthy snapshots for tests and `panel.check.ts`.
- `src/protocol.ts`: shared worker/panel data contract and Orca request declarations.

## Notes

- Active Git repos are the Git repos attached to non-main Git worktrees active in the 14-day window or to agent sessions active in that window, so setup coverage is not diluted by dormant repositories; folder workspaces and unmatched repo labels are excluded. Repos match by Orca repo ID when available, so duplicate display names do not inherit each other's hooks.
- Automation run history is stored in full (bounded pagination), but failure advice only looks at each automation's six most recent runs; optional advice can name "agent missing / not on PATH" when that automation's output contains `command not found: <agent>`.
- MCP idle advice only flags servers marked default-enabled for new workspaces with zero enabled workspaces; deliberately disabled servers are left alone. External plugin counts exclude Orca Usage Coach itself, official/bundled plugins, and local dev plugins.
- Cleanup advice starts with `orca workspace cleanup preview --json`; the preview decides what Orca would actually remove, so the report does not assume every stale or inactive worktree is removable.
- Agent status hooks come from `orca agent hooks status --json`; the supervision criterion checks the global switch and managed hooks for the agents used in the recent window.
- Scores change with Orca state; the panel button forces a fresh scan. If the CLI is temporarily unavailable, the panel shows the failure instead of silently overwriting new results with stale data.

## License

MIT. See [LICENSE](LICENSE).
