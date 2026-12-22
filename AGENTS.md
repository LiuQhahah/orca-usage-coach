# Orca Usage Coach

Read `README.md` for the panel and data sources, `docs/SCORING.md` for the official-doc scoring rubric and evidence rules, and `GLOSSARY.md` for domain terms.

Before changing plugin code, load the version-matched guides:

- `orca skills get orca-plugin-authoring`
- `orca skills get orca-cli`

Checks: `scripts/check.sh`, also run by the tracked `.githooks/pre-commit` (enabled via `git config core.hooksPath .githooks`).

Read `CODING_STANDARDS.md` before review or when changing recommendations and docs. Verify Orca host behavior claims against `orca <command> --help` or the version-matched guides above.
