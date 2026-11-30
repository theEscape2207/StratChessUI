# AGENTS.md – StratChessUI

Read `CLAUDE.md` in full before any work in this repository, and `docs/Requirements.md` before
exploring behaviour. `CLAUDE.md` is the policy for every agent; where it names a Claude tool, it
also gives the route without one.

## Skills

Project skills live in `.claude/skills/<name>/SKILL.md`; `.agents/skills/` holds adapters that
point there.

- **Finishing or pushing a branch, opening or updating a PR, or cleaning up after a merge:**
  `open-pull-request`.
- **Reviewing an issue, design or PR another agent wrote, or answering the review of your own:**
  `cross-agent-review`; the fixes then reach the PR through `open-pull-request`.
- **Any other skill `CLAUDE.md` names** (`triage-issue`, `write-powershell`): read it from
  `.claude/skills/`.

Without a Skill tool, read the named `SKILL.md` and the files it requires directly. When a skill
cannot be loaded, report its exact path and stop the workflow that depends on it.
