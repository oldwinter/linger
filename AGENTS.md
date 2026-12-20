# Linger

Commands: `pnpm dev`, `make check BASE=<target-ref>` (`ALL=1` for all fast checks), `make check-repository-gate BASE=<target-ref>`, `pnpm contracts:generate && pnpm contracts:verify`.

## Agent verification

- Run `pnpm verify:quick` after each edit cycle, `pnpm verify:layer <name>...` to reproduce a failure and `pnpm verify:full` before handoff. Keep affected app checks and the repository gate. Report skipped or blocked work separately.
- Confirm changes to accepted browser behavior, fixtures, discovery, hooks and CI with a maintainer before editing. Show the old and new observable outcomes. Do not bypass hooks with shell writes or weaken a test to make it pass. Request review of the current PR head.
- See [Agent verification](docs/agent-verification.md) for setup, the risk map, evidence, hooks and review limits.

## Automated Enforcements

| Rule                                                                                                                                                                                                      | Enforced by                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| No cross-app source imports, no runtime `process.env` mutation, cross-language constant parity                                                                                                            | `scripts/architecture-invariants.test.ts`, `eslint.config.mjs`                                                           |
| Env var inventory and `.env.example` sync                                                                                                                                                                 | `pnpm env:inventory:check`                                                                                               |
| English-only repo (except `apps/{web,desktop}/src/i18n/locales/`, `docs/changelog/releases.json`), formatting, lint                                                                                       | `eslint.config.mjs` (`linger/english-only`), `scripts/ci/check-changed-files.sh`                                         |
| OpenAPI contract sync, layout, error code casing                                                                                                                                                          | `make check-contracts`                                                                                                   |
| TeamHub `internal/app` layering, `writeError` envelope, `river_job` notifications, `slog` secrets, config-only env, parallel test isolation                                                               | `apps/teamhub/tests/integration/layout`                                                                                  |
| Built-in Skill immutability and retirement migration                                                                                                                                                      | `apps/teamhub/scripts/check-builtin-skill-immutability.sh`                                                               |
| Structured logging (`no-console`), Web icons/CSS/Tailwind/`fetch`/collab/i18n, Node Services role isolation, Local Installation `renameRetrying`/lock isolation, Desktop IPC/Electron/Windows spawn rules | `eslint.config.mjs`, per-app `boundaries.test.ts` / `style-invariants.test.ts`, `scripts/windows-console-spawns.test.ts` |

## Judgment Calls

- Keep each checkout's `node_modules` local via `pnpm install --frozen-lockfile --prefer-offline`; never symlink or copy another checkout's tree.
- Implement the simplest in-scope solution; delete obsolete code and unused abstractions rather than keeping compatibility wrappers.
- Prefer forward and backward compatibility across mixed client/server versions (Desktop, Daemon, CLI, Web vs TeamHub) and persisted local state; explain unavoidable breaks explicitly in the PR.
- PRs touching the user message to `provider_ready` path must avoid added network round trips or file walks on the critical path, or justify them explicitly.
- Do not drive behavior by matching natural-language prose (user text, third-party errors, model prose, UI labels) or per-language keyword lists; carry decisions in structured fields, error codes, or structured model output.
- Apply conventions to new and changed code only; do not migrate untouched files solely for style.
- Extract a shared helper to `@linger/service-kit` or `internal/ids` once a second app needs it.
- Keep secrets in the ignored root `.env`; never commit or print credentials.
- Run focused tests and affected fast checks locally; run heavy integration/E2E/container suites only when changing their harness or proving DB/concurrency/recovery semantics.
- Read the nearest `AGENTS.md` (if one exists) and `GLOSSARY.md` for product naming (`Mobile App`, `Relay`, `Pairing`, `Bean`).
- See `docs/upstream-sync.md` for the fork upstream-sync runbook (`simplexai-labs/linger` to `oldwinter/linger`).
