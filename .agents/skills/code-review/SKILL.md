---
name: code-review
description: 'Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo''s documented coding standards?) and Spec (does the code match what the originating issue/spec asked for?). Runs both reviews in parallel sub-agents and reports them side by side. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to "review since X".'
---

Read `../../../.claude/skills/code-review/SKILL.md` in full and follow it: it is the canonical skill,
and this file only makes it discoverable. Resolve the relative paths it names against its own
directory. If it cannot be read, report that path and stop the workflow.
