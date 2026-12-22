# Glossary

**Benchmark**: The behavior described by the official Orca documentation at `https://orca.dev/docs`. Every scored criterion cites the page that owns it.

**Dimension**: A weighted area of Orca usage — worktree isolation, agent supervision, review and delivery, reproducible setup, or checkpoints and cleanup.

**Criterion**: One verifiable practice inside a dimension, with a point value and an evidence rule.

**Evidence**: The observable Orca metadata or local repository configuration used to decide how fully a criterion is met.

**Practice window**: The 14-day period used for criteria about recent usage.

**Active Git repo**: A Git repository attached to a recent non-main worktree or a recent agent session.

**Not applicable**: A criterion whose situation does not exist in the snapshot, such as a blocked-session check when there are no active sessions. It is excluded from the dimension denominator.

**Data gap**: A required source that failed or was truncated, making the dependent dimension untrustworthy and withholding the total score.

**Optional capability**: A documented Orca feature that is useful in some situations but not required by the core workflow — automations, MCP servers, Bots, orchestration, remote hosts, or plugins. Optional capabilities are informational and never change the score.

**Metadata proxy**: An observable signal that stands in for an activity Orca does not expose, such as using linked PR data to estimate delivery progress without claiming that a diff review occurred.
