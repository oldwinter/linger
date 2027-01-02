# Linger

Commands: `pnpm dev`, `make check BASE=<target-ref>` (`ALL=1` for all fast checks), `make check-repository-gate BASE=<target-ref>`, `pnpm contracts:generate && pnpm contracts:verify`.

## Verification Gates

- Done requires passing `pnpm verify:quick` (and `pnpm verify:full` before handoff), affected app checks, and the repository gate. Report skipped or blocked work separately.
- Confirm changes to accepted browser behavior, fixtures, discovery, hooks, and CI with a maintainer before editing, showing old and new observable outcomes. Never bypass hooks with shell writes or weaken tests to pass. Request review of the current PR head.
- Details, risk map, and layer reruns (`pnpm verify:layer <name>...`): [docs/agent-verification.md](docs/agent-verification.md).
- Automated lint, boundary, OpenAPI, and layout enforcements: [docs/architecture-invariants.md](docs/architecture-invariants.md). Repo is English-only except `apps/{web,desktop}/src/i18n/locales/`, `docs/changelog/releases.json`, and `docs/manual/`.

## Hard Constraints

- Keep each checkout's `node_modules` local via `pnpm install --frozen-lockfile --prefer-offline`; never symlink or copy another checkout's tree.
- Delete obsolete code and unused abstractions instead of keeping compatibility wrappers.
- Preserve forward and backward compatibility across mixed client/server versions (Desktop, Daemon, CLI, Web vs TeamHub) and persisted local state; document unavoidable breaks in the PR.
- PRs touching the user-message to `provider_ready` path must avoid added network round trips or file walks on the critical path, or justify them explicitly.
- Never drive behavior by matching natural-language prose (user text, third-party errors, model prose, UI labels) or per-language keyword lists; carry decisions in structured fields, error codes, or structured model output.
- Apply conventions to new and changed code only; never migrate untouched files solely for style.
- Extract a shared helper to `@linger/service-kit` or `internal/ids` once a second app needs it.
- Keep secrets in the ignored root `.env`; never commit or print credentials.
- Run focused tests and affected fast checks locally; run heavy integration/E2E/container suites only when changing their harness or proving DB/concurrency/recovery semantics.
- Read the nearest `AGENTS.md` (if one exists) and `GLOSSARY.md` for product naming (`Mobile App`, `Relay`, `Pairing`, `Bean`).
- Fork upstream-sync runbook (`simplexai-labs/linger` to `oldwinter/linger`): [docs/upstream-sync.md](docs/upstream-sync.md).

## Reference Playbooks

- [Where Does X Go?](docs/agents-md-refs/where-does-x-go.md): subsystem ownership router.
- [Testing & Anti-Slop](docs/agents-md-refs/testing-and-anti-slop.md): anti-slop bar, fake clocks, op-count perf, background runs.
- [Ratchets & Code Health](docs/agents-md-refs/ratchets-and-code-health.md): one-way ratchets, `--prune`, `perf-scan.mjs`.
- [PR Contract & Merge](docs/agents-md-refs/pr-contract-and-merge.md): 6-section PRs, out-of-repo media, `--match-head-commit`.
