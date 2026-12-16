---
name: verify
description: Verify Linger web, TeamHub, Document Runtime, and Local Computer features end-to-end against an isolated local stack. Use whenever proving UI flows, API/database side effects, runtime execution, regressions, or capturing screenshot and accessibility evidence.
---

# Verify Linger

Drive the running Linger product (React Web UI, TeamHub, Node Services, PostgreSQL, and Local Computer) on an isolated per-run stack. Each run uses `--run-id <id>` (`[a-z0-9-]`, 2-40 chars), stores mutable runtime state in a per-run scratch directory under the system temp dir (`run_dir` in `up.json`, e.g., `$TMPDIR/linger-verify-<id>`), isolates `LINGER_HOME` inside `run_dir`, and writes proof artifacts to `--evidence-dir` (outside `run_dir`) so evidence survives teardown.

This harness never targets host desktop instances (`127.0.0.1:3000`, default ports `3000/4319/4321/5432/7787/8080/17880/44177/48210/54339`, `~/.lingerx`, `~/LingerX`, `~/.linger`, `~/.simplexai`, `~/.herdr`, or `.linger-runtime/`).

## Launch

Prepare the evidence directory outside the per-run scratch `run_dir` (for example `/tmp/linger-verify-evidence-<id>` when `$TMPDIR` is `/var/folders/...`, or a distinct `/tmp/...-evidence` path), launch the stack, and record the JSON output. In environments where `$TMPDIR` contains spaces or long paths (such as macOS `"Application Support"` sandboxes), prefix `verify-linger.mjs` commands with `TMPDIR=/tmp` so Unix domain socket paths stay short and space-free:

```bash
EVIDENCE_DIR="/tmp/linger-verify-evidence-<id>"
mkdir -p "$EVIDENCE_DIR"
TMPDIR=/tmp ./.agents/skills/verify/scripts/verify-linger.mjs up \
  --run-id "<id>" \
  --evidence-dir "$EVIDENCE_DIR" \
  > "$EVIDENCE_DIR/up.json"
```

`up` builds `teamhub` (`cmd/migrate`, `cmd/account`, `cmd/teamhub`), `teamhub-cli`, `linger-computer`, and `linger-computer-daemon`, starts native PostgreSQL 17 with `pgvector` (scanning `$LINGER_HOME`, `~/.lingerx`, `~/.linger`, `~/.simplexai`, Homebrew/system paths — preferring installs without macOS AppleDouble `._*.control` files, and staging a clean per-run copy inside `<run_dir>/pg-runtime` without touching host directories if only AppleDouble-affected bundled components are present — or falling back to an isolated Docker Compose DB when native binaries are unavailable), creates a fresh owner account, starts TeamHub (with `TEAMHUB_MOBILE_RELAY_URL=off` and `TEAMHUB_MOBILE_LAN_ADDRESS=""` so isolated runs never bind host port `7787` or dial `relay.heylinger.com`), Node Services (`memory,llm-wiki,agent,document,voice,channels`, keeping `TEAMHUB_VOICE_MEDIA=off` while isolating `LIVEKIT_URL`, `VOICE_LOCAL_ASR_URL`, and `VOICE_LOCAL_TTS_URL` on unused loopback ports so the offline Voice Companion starts cleanly when `@linger/voice-runtime` is present without touching host voice ports), the Vite Web server, and an enrolled Local Computer daemon, then waits until `Another Me` is provisioned (`agent_actor_id` and `room_id`) and `/v1/voice-companion/voices` answers so both `LocalComputerGate` and `Bot FM & Briefing` are ready. `up.json` records `run_dir`, `evidence_dir`, `browser_backend`, `ports`, URLs, `tenant_id`, `another_me_actor_id`, `another_me_room_id`, and `computer_id`.

Options for `up`:

- `--live-provider`: use the local runtime binaries directly instead of the default `codex-app-server-fixture` stand-in (fixture mode scopes `enabled_runtimes: ["codex"]`; Runner Gateway `RuntimeDiagnostics` and public `LocalComputer.runtimes` support all 8 local runtimes).
- `--browser-backend <auto|agent-browser|playwright>`: choose the browser driver (default `auto`: uses `agent-browser` when on `PATH`, otherwise falls back to [playwright-browser-session.mjs](scripts/playwright-browser-session.mjs) backed by the workspace's `@playwright/test`).
- Stand-in boundary: default mode runs the Vite dev server instead of the production static-host container and substitutes `codex-app-server-fixture` (scoped to `enabled_runtimes: ["codex"]`, which ends its turn with `"fixture complete"` without running `teamhub message send` into the Room timeline, so `room-reply-guard` terminates Room runs with `agent_local_runs.status = 'failed'` and `terminal.failure.code = 'reply_not_sent'`, rendering an inline chronologically anchored timeline pill `.room-notice-row[role="alert"]` [`data-run-status-id`, `data-terminal-run-anchored="history"|"latest"`] reading `"<Agent>: Couldn't finish. It finished without replying. Ask again. Details"` while unmounting `[data-testid="agent-streaming-status-dock"]`; during `LINGER_POLICY_MODE=read_only_sweep` Look Around sweeps, the fixture wrapper omits `--persist-threads` so it respects the OS read-only sandbox on `CODEX_HOME`). Pass `--live-provider` when testing real agent replies or live model behavior.
- No-backend Web shell smoke: unreachable TeamHub recovery (`"Can't reach LingerX"`, loopback 502/503/504 `"Local service isn't responding"`, `HEAD /readyz` -> `GET /v0/me` auto-retry countdown, and `Connection diagnostics`) cannot be reached while the isolated stack's TeamHub is healthy; verify those states via `apps/web/src/app/route-error-surfaces.test.tsx` (`pnpm --filter @linger/web test src/app/route-error-surfaces.test.tsx` — omit `--`, which under pnpm v11 runs the entire web test suite) or run `pnpm test:e2e:smoke` (`e2e.config.ts` / `tests/web-smoke.e2e.ts`) for pre-auth `/login`, unreachable local TeamHub retry, and revoked `/shared-room-history` coverage without booting PostgreSQL or TeamHub.

## Doctor

Run read-only health verification right after `up` (and before debugging failures):

```bash
./.agents/skills/verify/scripts/verify-linger.mjs doctor \
  --run-id "<id>" \
  > "$EVIDENCE_DIR/doctor.json"
```

`doctor` exits non-zero unless all checks pass: owned process PIDs match the active loopback listeners (falling back from `ps` to `lsof` when `/bin/ps` is blocked by an OS sandbox), `/healthz` probes succeed for TeamHub, Node Services, Document Runtime, and Web (plus `/readyz` for Node Services and Document Runtime), owner sign-in works via HTTP, `Another Me` is present, `/v1/voice-companion/voices` answers `200`, `linger-computer daemon status --json` reports `gateway_state: "connected"` with a ready runtime (on macOS, `linger-computer-daemon` uses native Darwin `sysctl` for process identity instead of `/bin/ps`, so `daemon start` succeeds even in sandboxes that forbid setuid `/bin/ps`), and the selected `browser.backend` is healthy. Inspect `<run_dir>/logs/*.log` and `<run_dir>/computer/state/daemon.log` whenever `up` or `doctor` fails, then run [Cleanup](#cleanup).

## Drive

Sign into the isolated browser session first:

```bash
./.agents/skills/verify/scripts/verify-linger.mjs sign-in \
  --run-id "<id>"
```

All browser actions go through the run-scoped `browser` wrapper so every command automatically targets the run's isolated session (`--session linger-verify-<id>` for `agent-browser`, or `<run_dir>/browser-session.json` for Playwright):

```bash
./.agents/skills/verify/scripts/verify-linger.mjs browser \
  --run-id "<id>" -- <browser-args...>
```

Execution rules while driving the UI:

- Drive product mutations exclusively through the Web UI (`browser`) and `linger-computer` CLI (`computer`). Use `api` (`GET` only) and `sql` (read-only transaction) strictly for second-view verification, never to create or mutate state.
- Wait on visible text, roles, DOM attributes, or path predicates (`wait --text "..."`, `wait --fn "window.location.pathname.includes('/rooms/')"`, or `wait --fn "document.querySelector('[data-room-document-save-status]')?.getAttribute('data-room-document-save-status') === 'Saved' && Number(document.querySelector('[data-room-document-durable-sequence]')?.getAttribute('data-room-document-durable-sequence')) > 0"`). Never run `wait --load networkidle` because `/v0/events` SSE and `/document-collaboration` WebSocket keep open connections, and avoid bare `wait '[data-room-document-save-status="Saved"]'` because that probe sits on a `hidden` element. Note that `--fn` path checks are more reliable than `--url` globs across nested SPA routes.
- Re-snapshot (`snapshot -i`) after navigation, dialog open/close, menu selection, or form submission because interactive `@e` refs become stale when elements mount or unmount. Call `scrollintoview <ref>` before clicking controls that sit below the fold inside scrollable panels or dialogs.
- **Default Simple mode vs Expert mode**: Fresh owner accounts land in **Simple mode** (`.app-shell[data-interface="simple"]` — note `data-interface` lives on `.app-shell`, not `document.documentElement`) on Room routes, hiding `Primary navigation`, `Room navigation`, and `[data-testid="shell-topbar"]` behind Simple Chat's `Recent chats`, `New helper`, `Search chats and tools`, `Guide 0/6`, `Reply rhythm`, and `More actions`. On brand-new spaces (`roomCount <= 1` and no chat history), `[data-testid="onboarding-lx-modal"]` auto-opens once (`Skip` `[data-testid="onboarding-lx-skip"]` or `Escape` dismisses it); during Dec 1 – Jan 15 local time, `[data-testid="wrapped-gift-banner"]` also renders at the top of `.app-page-card` (`Dismiss` `[data-testid="wrapped-gift-banner-dismiss"]`). Before driving full-rail, Room-sidebar, or all-Settings recipes, switch to **Expert mode** (`data-interface="expert"`) via `More actions for <Room>` -> `Interface mode` -> `Expert mode`, `Control+k` -> `Switch to Expert mode`, or `/t/:tenantId/settings/general` -> `combobox "Interface mode"` -> `Expert mode` (persisted in `localStorage["linger.interface.v1:<encodedAccountId>"]`).
- **Opt-in Experimental features (`/settings/labs`)**: Seven preview/diagnostic features (`living-ui`, `life-alchemy`, `tear-off-pinned-cards`, `live-studio`, `local-jury`, `voice-companion-bot-fm`, `instant-replay`) default to **off**. Navigating directly to `/briefing`, `/radio`, `/studio`, or `/library/life-alchemy` while off renders `[data-testid="experimental-route-gate-<featureId>"]` (`button "Enable and open"`), and their `More` menu / `Library time views` / `/jump` entries stay hidden until enabled there or under `Settings › Experimental features`. By contrast, `/library/pinned-cards` (upgraded to persistent **Live Panels & Interactive Pages**) is directly accessible without a route gate, while `tear-off-pinned-cards` still gates the `Pinned live cards` link inside `Library time views` and legacy commute tear-off popups.
- Prefer accessible semantic locators (`find role ... --exact`, `find label ...`, `find text ...`) when stable; use `snapshot -i` to discover dynamic buttons or disambiguate colliding accessible names (such as modal `Close` vs header `Close <Room> details`, or `WorkItemPeek`/`WorkItemDetailDrawer` `Archive` vs Tasks `Archive completed` / `More` popover `Archived`).

Follow the feature map starting at [features/README.md](features/README.md) for routes, controls, preconditions, and gotchas per area:

- [Auth and session](features/auth-and-session.md)
- [Rooms and messaging](features/rooms-and-messaging.md)
- [Documents and library](features/documents-and-library.md)
- [Personal Pulse (Moments, Ideas, and Goals)](features/personal-pulse.md)
- [Work items and hand-off](features/work-items-dashboard.md)
- [Bot FM, World Radio, and Briefing](features/bot-fm-and-briefing.md)
- [Live Studio and overnight timelapse](features/live-studio.md)
- [Navigation, search, and settings](features/navigation-search-and-settings.md)
- [Automations, proactive rules, mandates, and Look Around](features/proactive-rules.md)

## Evidence

Capture three independent proofs inside `$EVIDENCE_DIR` before finishing a verification pass:

1. **Visual state**: screenshots (`browser --run-id "<id>" -- screenshot "$EVIDENCE_DIR/<step>.png"`) for initial state, key interactions, and post-reload persistence; inspect the saved PNG files with `read_file` to verify layout, text readability, and absence of error banners or unintended dialogs.
2. **Semantic DOM / accessibility state**: interactive snapshots (`browser --run-id "<id>" -- snapshot -i`) or full ARIA snapshots (`snapshot`) redirected to `$EVIDENCE_DIR/<step>.aria.txt`.
3. **Second-view side effects**: persisted TeamHub API responses (`api --run-id "<id>" GET /v0/...`), read-only PostgreSQL rows (`sql --run-id "<id>" "SELECT ..."`), and Local Computer state (`computer --run-id "<id>" -- daemon status --json`).

Save files directly under `$EVIDENCE_DIR` (outside `run_dir`) and confirm they remain readable and non-empty after `down`.

## Cleanup

Always tear down the stack when verification finishes or aborts:

```bash
./.agents/skills/verify/scripts/verify-linger.mjs down \
  --run-id "<id>" \
  > "$EVIDENCE_DIR/down.json"
```

`down` closes the run's browser session (stopping the Playwright daemon or closing the `agent-browser` session), stops the Local Computer daemon, Web server, Node Services, TeamHub, and PostgreSQL (or removes the Docker Compose project and volumes), unlocks permissions on `run_dir`, and removes the entire scratch directory while leaving `$EVIDENCE_DIR` intact. Verify `test ! -e "$(jq -r .run_dir "$EVIDENCE_DIR/up.json")"` and confirm no listeners remain on any port listed in `.ports` inside `$EVIDENCE_DIR/up.json`.

## Helpers

| Command                                                                                         | Purpose                                                     | Notes                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [verify-linger.mjs](scripts/verify-linger.mjs) `up`                                             | Launch isolated stack and wait for `Another Me`             | Optional `--run-id`, `--evidence-dir`, `--live-provider`, `--browser-backend`                                                                                                         |
| [verify-linger.mjs](scripts/verify-linger.mjs) `doctor`                                         | Check PIDs, ports, `/healthz`, owner login, gateway, driver | Exits non-zero on any failed check                                                                                                                                                    |
| [verify-linger.mjs](scripts/verify-linger.mjs) `sign-in`                                        | Log owner into `/login` inside run browser session          | Optional `--return-to /connect-computer?<query>`; waits for form or auth redirect; restores English UI if needed                                                                      |
| [verify-linger.mjs](scripts/verify-linger.mjs) `browser`                                        | Run browser action scoped to this run's session             | Pass command args after `--`                                                                                                                                                          |
| [verify-linger.mjs](scripts/verify-linger.mjs) `api`                                            | Execute read-only `GET /v0/...` as run owner                | Rejects non-`GET` methods                                                                                                                                                             |
| [verify-linger.mjs](scripts/verify-linger.mjs) `sql`                                            | Run PostgreSQL query with read-only transaction             | Forces `SET default_transaction_read_only = on`                                                                                                                                       |
| [verify-linger.mjs](scripts/verify-linger.mjs) `computer`                                       | Run `linger-computer` against isolated config               | Appends `--config <run-dir>/computer/config.json`                                                                                                                                     |
| [verify-linger.mjs](scripts/verify-linger.mjs) `down`                                           | Stop run processes and delete `run_dir`                     | Preserves `--evidence-dir`                                                                                                                                                            |
| [playwright-browser-session.mjs](scripts/playwright-browser-session.mjs) `exec`/`serve`/`close` | Built-in Playwright browser daemon fallback                 | Invoked automatically by `verify-linger.mjs` when `--browser-backend playwright`/auto; auto-exits via 15m idle TTL (`--idle-ttl-ms`) and liveness watchdog (`--watchdog-interval-ms`) |
