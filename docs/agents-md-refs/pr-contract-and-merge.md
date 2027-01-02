# PR Contract, Visual Proof & Atomic Merge

Every pull request should let a reviewer verify intent, proof, performance, and risk in under two minutes without wading through multi-kilobyte AI logs.

## 6-Section PR Contract

Keep PR titles and bodies strictly English-only (`AGENTS.md`). Structure every PR body with these six concise sections, and fold verbose command output or tables inside `<details>`:

1. **`## ELI5`** — 1 to 3 plain sentences explaining what changed and why it matters to users or developers.
2. **`## Problem`** — Concrete bug, gap, or linked issue. Never leave bare placeholders (`N/A`, `None`, `TODO`, `TBD`, `-`) without a brief reason.
3. **`## What Changed`** — Short bullet list of architectural/behavioral changes and touched areas.
4. **`## Visual Proof`** — Required whenever Web or Desktop UI/layout changes: link before/after screenshots or a short recording hosted outside the repo. For non-UI PRs, state briefly why no visual surface changed.
5. **`## Performance`** — Report measured before/after deltas for perf work, or explicitly confirm whether the user-message to `provider_ready` path, DB hot paths, or initial Web bundle (`apps/web/build-assets.mjs`) incur any added round trips, file walks, or overhead.
6. **`## Risk`** — Document cross-version compatibility (Desktop, Daemon, CLI, Web vs TeamHub, persisted state), rollback steps, protected-path edits, and any skipped or blocked verification.

## Visual Proof Stays Out of Main Git History

- Do **not** commit new binary screenshots or recordings (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.mp4`, `.webm`) into `docs/evidence/` or `docs/pr-assets/`.
- `scripts/ci/check-root-cleanliness.mjs` enforces this rule on PR diffs while leaving historical files untouched.
- Host visual evidence on a dedicated orphan branch (zero parent commits, excluded from `main` history) or upload via GitHub PR attachments, then embed the URLs under `## Visual Proof`.

## Fork Remotes & Branch Hygiene

- Verify `git remote -v` before creating a branch or pushing. In fork checkouts where `origin` points to upstream `simplexai-labs/linger` and `oldwinter` points to `oldwinter/linger`, always branch from `oldwinter/main`, push only to `oldwinter`, and open PRs with `--repo oldwinter/linger --base main`.
- Follow `docs/upstream-sync.md` for upstream syncs: use regular `--no-ff` merge commits and never rebase or squash upstream sync branches.
- Never share `git stash` recklessly across worktrees (all worktrees share one stash stack); prefer WIP commits on your branch, and never run bare `git stash pop`, `drop`, or `clear`.

## Review Resolution & Atomic Merge

Before merging any PR:

1. Ensure every CI check and affected verification gate is green on the **current** PR head commit.
2. Address every review thread with code fixes or concrete evidence (test output, code pointers, or screenshots), and request review on the latest head.
3. Pin the merge to the exact verified head SHA so a concurrent push or stale review cannot slip in:

```sh
# Standard feature/fix PR
gh pr merge <pr-number> --repo oldwinter/linger --squash --match-head-commit <head-sha>

# Upstream sync PR (must preserve upstream merge parent; see docs/upstream-sync.md)
gh pr merge <pr-number> --repo oldwinter/linger --merge --match-head-commit <head-sha>
```

- Never force-merge over failing checks, unresolved contract/evaluator warnings, or unreviewed protected-path edits (`evolution/policy.json`, `scripts/verification/contracts.mjs`).
