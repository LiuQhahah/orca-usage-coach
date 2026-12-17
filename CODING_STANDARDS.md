# Coding Standards

Judgement calls that linters and tests do not catch. Read before review and before changing recommendations or docs.

## Attribute numbers to the entity they describe

When a message or recommendation names a specific entity (an automation, worktree, agent, repo), every number in it — counts, totals, lists, severity — must be computed from that entity's own data. Account-wide aggregates belong only in fleet-level summaries, never in a per-entity recommendation.

Example from this repo: summing failed runs across all automations and quoting that count in each failing automation's recommendation overstates every entry. The per-automation loop in `src/analyzer.ts` uses each automation's own failed runs; `src/worker.test.ts` has a regression test for two failing automations.

## README mirrors

`README.md` and `README.zh-CN.md` are mirrors; update both in the same change. `scripts/check.sh` enforces matching section counts and identical shell command blocks, but prose still needs a human pass.

## Docs claims about host behavior

Claims in `README.md` or panel copy about Orca CLI or host behavior must be verified against `orca <command> --help` or the version-matched skill guide (`orca skills get orca-cli`, `orca skills get orca-plugin-authoring`). Do not document remembered behavior. When behavior is version-dependent or has an exception, state the condition (for example, that dev watch's Ctrl-C does not unload generated types).
