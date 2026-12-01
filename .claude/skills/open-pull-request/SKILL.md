---
name: open-pull-request
description: Review, open and land a PR on this repo, then clean up after the owner merges. Use when finishing a branch, opening or updating a PR, or cleaning up after a merge.
---

# Open a pull request

## 1. Review

A PR that changes code gets skill `code-review` first, the vendored copy in
`.claude/skills/code-review/` rather than a plugin's: fixed point `origin/main`, the issue as spec,
CLAUDE.md's Code section as standards. Size it to the risk; a trivial fix can be reviewed inline.
Every finding is fixed, or rejected with its reason in the PR body. A docs-only change needs lint
and no review.

## 2. Open

`gh pr create --body-file <path>`, the body written to the scratchpad first. It says `Closes #N`
exactly, stays sized to the diff, and its test plan names the checks run and how a new test was
seen to fail. Later commits reach the PR with a plain `git push`.

Wait with `gh pr checks <n> --watch`; right after creation it can report "no checks" before the
run registers, so ask again. Green means **awaiting merge**: the owner merges on github.com, never
`gh pr merge`. When the owner verifies by hand (a game on the phone), give the worktree's full
path and the test server's command to run there (CLAUDE.md → Workflow).

## 3. After the merge

Done when the PR reads `MERGED`, `main` is pulled, and the branch and worktree are gone.

1. `gh pr view <n> --json state` reads `MERGED`. Anything else: stop and tell the owner, because
   deleting an open PR's head branch closes the PR.
2. Get to the main checkout. Claude, if this session entered the worktree: `ExitWorktree` with
   `action: "keep"` first, which returns its shell there; a worktree-isolated session may not run
   git against the main checkout. Codex: work from the main checkout.
3. `git switch main` and `git pull --ff-only`, so the main checkout has the current script.
4. `pwsh -ExecutionPolicy Bypass -File scripts\remove-worktree.ps1 -Name <dir under .claude\worktrees>`,
   or `-Path <absolute path from git worktree list>` for a worktree elsewhere. It removes the
   worktree, its local branch and any leftover remote branch, or refuses with nothing changed:
   branch or remote branch not merged into `origin/main`, uncommitted work, a git lock, or the
   folder in use. In use means the owner may still be playing on that worktree's test server: tell
   them, never stop it yourself. A git lock naming this session (`claude session <name>`) after
   `ExitWorktree`: `git worktree unlock <path>` and run it again. Uncommitted work goes to the owner;
   the script has no discard switch on purpose.
