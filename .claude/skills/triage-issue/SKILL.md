---
name: triage-issue
description: Investigate a GitHub issue on this repo, check its claims against the code, state its impact on players and the codebase, recommend a plan, a prototype or closure, and reconcile its category and readiness labels. Use when asked to triage, clarify, scope, label, make ready, or recommend closing an issue.
---

# Triage an issue

Finish with an issue an agent or the owner can act on from the issue alone, a bounded prototype
that settles whether to build, or a documented recommendation to close. The labels agree with that
outcome.

## 1. Gather evidence

Read `docs/agents/issue-tracker.md` (GitHub operations, `--body-file`), `docs/agents/triage-labels.md`
and `docs/agents/domain.md`. Fetch the issue's body, comments, state and labels, and the live
label catalog (`gh label list`).

Every statement in the issue about what the code or a library does is a claim (CLAUDE.md → Code):
check it on `origin/main` or in `node_modules`, and say which held. Search open and closed
issues and PRs for duplicates and for the change that may already have fixed it. A cheap probe
(a test run, a script against the fake engine, a look on the test server) may run inside the
triage; record its command and result.

## 2. Make the why concrete

- **Player:** what someone sees on the phone, and how often. Layout, touch and accessibility
  count; outside tools are no substitute for an in-app feature.
- **Correctness:** the violated rule or contract (server owns the game, chessops for rules,
  protocol) and the observable failure.
- **Threat model:** whether the change touches a defence in `docs/Requirements.md` →
  Architecture constraints. Weakening one needs the owner's agreement, so the issue is
  `ready-for-human` until it is given.
- **Decisions:** whether it contradicts a decision in `docs/Requirements.md`; if so, give the
  reason to reopen it rather than overriding it.
- **Design system:** whether the change needs the design system or its `docs/design` copy, which
  is `design-update`.

When the value is unclear and building is not cheap, the outcome is a throwaway prototype
(`mattpocock-skills:prototype`) with its question and what each answer would decide stated first.

## 3. Publish without erasing history

Keep the reporter's text unless the owner asked for a rewrite. Post the investigation as a comment
through `gh issue comment <n> --body-file <path>`; then add a short dated section to the body
linking that comment's `#issuecomment-<id>` URL, from
`gh issue view <n> --json comments --jq '.comments[] | {url, createdAt}'`.

For a kept issue the comment covers: the checked claims; impact; scope and non-goals;
dependencies and open choices; slices, each startable in a fresh session; acceptance criteria;
validation; and whether CLAUDE.md's **Design first** applies, and why.

For closure, link the duplicate, the fixing change, or the failed premise, and state the residual
risk. Close only when the owner asked.

An issue that already holds the owner's decision and passes every check still gets a short comment
saying what was checked and that it stands.

## 4. Reconcile labels

- Exactly one category (`bug`, `enhancement`, `documentation`, …) and one state label.
- Remove `needs-triage` once triage is done.
- `ready-for-agent` only when scope, choices, acceptance criteria and validation are settled;
  otherwise `ready-for-human` (direction, cost or a call only the owner can make) or `needs-info`
  (waiting on the reporter).
- Add `design-update` or `accessibility` when they apply; remove stale labels.

`docs/agents/triage-labels.md` gives the role names; the live catalog says what exists. If they
disagree, report it and leave that label alone. List the label changes before applying them.

## 5. Verify

Re-fetch the issue and compare body, comment and labels with what you meant to publish; repair any
mismatch. Report the outcome, the changes, what blocks it and its readiness.
