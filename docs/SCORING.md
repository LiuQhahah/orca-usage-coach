# Scoring rubric

The score measures how closely local Orca usage follows the core workflow and supporting practices described in the official Orca documentation at <https://orca.dev/docs>. Every criterion links to the page that defines or recommends it. The plugin does not score third-party conventions such as `.scratch/` or `.pstack-review/`.

## What the benchmark is

- The core flow is **add → worktree → agent → watch → diff → ship**; the docs call it "the whole of Orca" ([Your first 3-agent session](https://orca.dev/docs/first-session)).
- Orca is worktree-native, and each task gets its own worktree so parallel agents do not step on each other's files ([Worktrees](https://orca.dev/docs/model/worktrees)).
- The docs assume people read diffs, care about commits, and keep worktrees tidy ([What is Orca?](https://orca.dev/docs)).
- Optional or experimental capabilities are shown for information and advice only. Using or not using them never changes the score. The optional-capability block contains exactly: `automations`, `mcp`, `bots`, `orchestration`, `remote`, `plugins`.

## Positive rubric

Each dimension has criteria worth points on a 100-point dimension scale. A criterion earns a ratio from 0 to 1 based on its evidence:

- `met`: full points;
- `partial`: some points, proportional to the evidence;
- `unmet`: 0 points;
- `not-applicable`: excluded from the dimension denominator.

A dimension score is `round(100 × earned points / applicable points)`. The total score is the weighted sum of the five dimensions. If every criterion in a dimension is not applicable while Orca usage exists, the dimension scores 0. No Orca worktrees or agent sessions means `insufficient` and the total is withheld.

## Dimensions and criteria

Practice criteria use a **14-day window** based on workspace `lastActivityAt` and agent `updatedAt`. Cleanup criteria always inspect every non-archived, non-main worktree or folder workspace so old leftovers cannot hide behind the window.

| Dimension | Weight | Criterion | Points | Official basis |
| --- | --- | --- | --- | --- |
| Worktree isolation (`isolation`) | 25% | `isolation-non-main` — Recent agent sessions run in non-main Git worktrees | 60 | [Worktrees](https://orca.dev/docs/model/worktrees), [Your first 3-agent session](https://orca.dev/docs/first-session) |
| | | `isolation-one-session` — No workspace runs multiple active agent sessions at once | 40 | [Worktrees](https://orca.dev/docs/model/worktrees), [Race three agents on the same task](https://orca.dev/docs/recipes/parallel-agents) |
| Agent supervision (`supervision`) | 15% | `supervision-hooks` — Agent status hooks are enabled and cover agents in use | 40 | [Agent hooks & memory](https://orca.dev/docs/agents/hooks-memory), [Agents & sessions](https://orca.dev/docs/model/agents-sessions) |
| | | `supervision-no-blocked` — No active agent session is blocked | 30 | [Agents & sessions](https://orca.dev/docs/model/agents-sessions) |
| | | `supervision-multi-agent` — The recent window uses multiple agent sessions across Git worktrees | 30 | [Your first 3-agent session](https://orca.dev/docs/first-session), [Race three agents on the same task](https://orca.dev/docs/recipes/parallel-agents) |
| Review & delivery (`delivery`) | 20% | `delivery-linked-context` — Recent active non-main Git worktrees have linked PR / issue / Linear / Jira / GitLab context | 50 | [Hosted reviews, issues & Actions](https://orca.dev/docs/review/github), [Diff viewer](https://orca.dev/docs/review/diff-viewer) |
| | | `delivery-stage-signal` — Recent active non-main Git worktrees show a review or ship stage signal (`in-review` / `completed` status, or a linked PR/MR) | 50 | [Worktree lifecycle](https://orca.dev/docs/model/worktrees#per-feature-lifecycle), [Annotate AI Diff](https://orca.dev/docs/review/annotate-ai-diff), [Commit & push from Orca](https://orca.dev/docs/review/commit-push) |
| Reproducible setup (`setup`) | 15% | `setup-hooks` — Active Git repos have a setup hook | 50 | [orca.yaml & .worktreeinclude](https://orca.dev/docs/model/orca-yaml), [Worktree setup hooks](https://orca.dev/docs/agents/hooks-memory#worktree-setup-hooks) |
| | | `setup-shared-paths` — Active Git repos configure shared directories or `.worktreeinclude` | 30 | [Shared directories & gitignored files](https://orca.dev/docs/model/worktrees#shared-directories--gitignored-files), [orca.yaml & .worktreeinclude](https://orca.dev/docs/model/orca-yaml) |
| | | `setup-archive` — Active Git repos have an archive hook | 20 | [orca.yaml & .worktreeinclude](https://orca.dev/docs/model/orca-yaml) |
| Checkpoints & cleanup (`hygiene`) | 25% | `hygiene-checkpoints` — Recent active non-main worktrees or folder workspaces have a comment checkpoint | 32 | [Worktree checkpoints](https://orca.dev/docs/cli/worktree-checkpoints) |
| | | `hygiene-stale` — No non-main worktree or folder workspace has been idle for more than 7 days without an active agent | 40 | [Jump between 10 worktrees — Hygiene](https://orca.dev/docs/recipes/jump-worktrees#hygiene) |
| | | `hygiene-inactive` — No inactive non-main worktree or folder workspace is left without an active agent | 28 | [Automatic workspace cleanup](https://orca.dev/docs/model/worktrees#automatic-workspace-cleanup) |

## Evidence and limits

- All Orca state comes from documented `orca` CLI commands (`worktree ps`, `agent list`, `agent hooks status`, `repo list`, and the optional capability lists) plus local repository configuration files (`orca.yaml` and `.worktreeinclude`) in the primary checkout.
- **Review & delivery is a metadata proxy.** The rubric checks linked PR and issue metadata and stage status on recent active non-main Git worktrees. Main worktrees are covered by isolation. Orca's CLI does not expose whether a person opened a diff, left inline annotations, or committed. The rubric never claims that a line-by-line review happened.
- Active Git repos are the Git repos attached to non-main Git worktrees active in the 14-day window or to agent sessions active in that window. Folder workspaces and unmatched repo labels are excluded from setup coverage; when repo IDs are present they are matched by ID so duplicate display names do not inherit hooks.
- Automation failure advice inspects only each automation's six most recent runs, even though the collector paginates the full run history for evidence.
- Recent sessions in folder workspaces or with no matching workspace count against `isolation-non-main`. Folder workspaces do not earn Git worktree credit for multi-agent supervision or delivery. They still count for workspace concurrency, checkpoints, and cleanup.
- The blocked-session criterion counts all active sessions, including those with no matching workspace. A worktree without `lastActivityAt` is not treated as proven fresh for the stale-cleanup criterion.
- A criterion is `not-applicable` only when the situation it measures does not exist (for example, no active sessions for the blocked-session criterion). A documented practice that is simply absent (no comments, no linked PRs, no setup hook) scores 0.
- Optional capabilities are advisory. Failing enabled automations, idle MCP servers, disconnected remote hosts, and orchestration stalls appear in recommendations, warnings, or the informational capabilities block without affecting the score.

## Data gaps

If a required source is incomplete, the affected dimension is `null` and the report withholds the total score (`NA`) and advice for that dimension. This includes malformed agent status hook data and active repo config files that cannot be read. Missing optional-capability sources mark that capability `unknown` and lower confidence to `partial` without withholding the score.
