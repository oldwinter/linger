---
name: review-and-submit
description: "Autonomous PR delivery: baseline check, diff preflight, 6-section PR contract, GraphQL review thread resolution, and head-locked merge."
---

# Review and Submit (`oldwinter/linger`)

Run from the repository root with `gh` authenticated for `oldwinter/linger`. Follow all six steps in order so every pull request lands on the right baseline, stays scannable, resolves every review thread with evidence, and merges atomically only when authorized.

## Step 1: Confirm `oldwinter/main` Baseline and Remote Hygiene

1. Inspect remotes with `git remote -v`. In this repository, `origin` points to upstream `simplexai-labs/linger` and `oldwinter` points to the owner fork `oldwinter/linger`.
2. Refresh the fork base before branching or submitting:
   ```bash
   git fetch --no-tags oldwinter main
   git merge-base --is-ancestor oldwinter/main HEAD
   ```
3. Rebase onto `oldwinter/main` if needed. Never branch from `origin/main` and never push to `origin`.

## Step 2: Blast Radius and Regression Self-Audit

Inspect `git diff --stat oldwinter/main...HEAD` and verify before pushing:

- **Invariants**: No cross-app imports, no runtime `process.env` mutation, English-only code/docs outside allowed locale/manual paths (see [docs/architecture-invariants.md](../../../docs/architecture-invariants.md)).
- **Compatibility**: Preserves mixed-version behavior across Desktop, Daemon, CLI, Web, TeamHub, and persisted local state.
- **Hot paths**: If touching the user-message to `provider_ready` path or database queries, verify no unnecessary network round trips, extra queries, or file walks were introduced.
- **Media hygiene**: Do not commit screenshots or recordings under `docs/evidence/` or `docs/pr-assets/`; upload via GitHub PR attachments or an orphan `pr-assets/*` branch.
- **Protected contracts**: If touching protected verification or workflow files, note the exact observable delta for maintainer review.

## Step 3: Run One Incremental Preflight Pass

Run focused, diff-scoped checks once instead of full-repo builds or full suites:

```bash
# Context budget & changed-file formatting / lint / English-only check
node scripts/ci/check-agent-context-budget.mjs
bash scripts/ci/check-changed-files.sh oldwinter/main --worktree

# Focused tests for touched areas (cap local workers to avoid OOM)
pnpm vitest run <affected-tests> --maxWorkers=2

# Workflow lint when .github/workflows/*.yml changed
bash scripts/ci/check-workflows.sh
```

Validate your drafted PR body locally before creating or editing the PR:

```bash
node scripts/ci/check-pr-sections.mjs --body-file /tmp/pr-body.md --mode blocking
```

## Step 4: Fill the 6-Section PR Contract and Record `HEAD` SHA

Write the PR description using [.github/pull_request_template.md](../../../.github/pull_request_template.md):

- `## ELI5`
- `## Problem`
- `## What Changed` (collapse long logs/matrices inside `<details>`)
- `## Visual Proof` (attach screenshots/links for UI changes, or give a specific non-visual rationale)
- `## Performance` (complete `None, because <concrete reason>` or report measured impact)
- `## Risk`

Push only to `oldwinter`, open the PR against `oldwinter/linger` `main`, and record the exact commit SHA:

```bash
git push -u oldwinter HEAD
gh pr create --repo oldwinter/linger --base main --title "<type(scope): summary>" --body-file /tmp/pr-body.md
HEAD_SHA="$(git rev-parse HEAD)"
```

## Step 5: Drain All GraphQL Review Threads and PR Comments

Fetch every paginated review thread (active and outdated) plus top-level PR comments using [scripts/pr-review-threads.mjs](scripts/pr-review-threads.mjs):

```bash
# Concise Markdown checklist (default, read-only)
node .agents/skills/review-and-submit/scripts/pr-review-threads.mjs \
  --repo oldwinter/linger \
  --pr <number>

# Machine-readable JSON (includes unresolved/outdated counts and merge preview)
node .agents/skills/review-and-submit/scripts/pr-review-threads.mjs \
  --repo oldwinter/linger \
  --pr <number> \
  --json
```

For each unresolved thread or actionable comment:

1. Fix the root cause in code/tests (or verify why no code change is needed).
2. Re-run focused tests and push the updated commit (`HEAD_SHA="$(git rev-parse HEAD)"`).
3. Reply with concrete evidence (commit SHA and command/test outcome) rather than bare acknowledgements.
4. Re-run `pr-review-threads.mjs` until zero unresolved actionable threads remain.

## Step 6: Verify Green CI and Head-Locked Merge (Owner-Authorized Only)

1. Confirm all required checks pass on the current `HEAD` commit:
   ```bash
   gh pr checks <number> --repo oldwinter/linger
   ```
2. Generate the read-only atomic merge preview and check for blockers:
   ```bash
   node .agents/skills/review-and-submit/scripts/pr-review-threads.mjs \
     --repo oldwinter/linger \
     --pr <number> \
     --merge-preview
   ```
3. **Never merge automatically unless the owner explicitly authorized merging this PR.** When authorized and all checks + threads are clean, execute the head-locked command:
   ```bash
   gh pr merge <number> --repo oldwinter/linger --squash --match-head-commit "$HEAD_SHA"
   ```
