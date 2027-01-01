# Independent Local Installer (`apps/linger-installer`)

Headless loopback installation manager and CLI helper used by Desktop. Starts without Docker or product services and calls `@linger/local-installation`.

## Boundary & Commands

- **Ownership**: Never import other apps' source or add product business logic. Consume generated `linger-installer` contract types; edit OpenAPI source first.
- **Checks**: Run `make check-installer`. Never stop a user's existing stack or global Computer for acceptance.
- **CLI Modes**:
  - `serve` — loopback manager API (`/api/instances/{name}/runtime`, `/api/runtime-login`, `/api/stop`).
  - `--resume` (`--instance`, native source) — headless restart/reconcile; 1 JSON line on stdout + redacted 512 KiB log at `<home>/installer/resume.log` (`resume.1.log`).
  - `--stop` (`--instance`, `--extra-home`, `--requested-at`, `--skip-localmodels`, `--daemon-state-dir`) — standalone teardown using only `installer.js`.
  - Setup (`src/server/setup-commands.ts`, JSONL stdout): `--runtime-status`, `--prepare-runtime <runtime>`, `--runtime-login <codex|claude> [--device-login]`, `--download-local-model <id:quant>`.
  - `--inspect [--inspect-target <dir>]` — checks disk/runtimes without migrating (`--home` owns tool cache/state).
  - `--prepare-voice-tools --home <dir> --instance <name>` — detached cold-install voice worker (`"go\n"` vs `"abort\n"`/EOF on stdin); skips legacy migration.
  - `--migrate` — converts pre-rename Simplex installs only and exits.
  - V2 flags (`--home`, `--instance`): `--switch-release <appVersion|baseline> [--services teamhub,node-services,web]`, `--stop-services <services>` (keep Postgres/LiveKit up), `--start-database` (private Postgres only for crash recovery).

## Hard Constraints & Invariants

- **Secrets & Redaction**: Keep bootstrap/control/session capabilities out of argv, logs, and diagnostics. Only the authorized no-store login endpoint may expose passwords; redact events, diagnostics, and persisted job snapshots. Setup commands never print/log secrets, sign-in codes, or passwords.
- **Source & Account**: Every install runs natively from `--source-repo`; start failures print their real cause on stderr. New installs default to `admin@gmail.com` (`DEFAULT_OWNER_EMAIL`) + generated password; existing `local-account.json` is kept.
- **Jobs & Locking**:
  - Client disconnect never cancels installs; repeated launches reuse the manager; instance mutations stay locked; cancel retains account/data/device.
  - Queued jobs are busy while saving initial private files (cancel blocks execution; shutdown drains save; initial input-save errors do not block shutdown cleanup).
  - Different `setupChoice` (or BYOK for another runtime) cancels the active job and returns a `queued` job immediately; `waiting_user` jobs are canceled and replaced; omitted choice follows the active job. Idle desktop-owned managers step aside on relaunch with another checkout.
- **Native Sign-In**: Scoped to instance + runtime; changed `setupChoice` never reuses another runtime's URL/code and stops prior login. Cancel/shutdown invalidates pending inspections before launch; closed input fails without stopping the installer. Linux Codex `browser` sets `BROWSER=true`; timeouts stay `timed_out` after exit.
- **Resume, Local Models & BYOK**:
  - Desktop never reads `--resume` stderr (detached services hold pipes open). An instance follows a new `--source-repo` only once services are ready (`instance.json` keeps old checkout; migrations wait for blocking runtime checks).
  - Go Computer Daemon solely owns local model startup restore (`Library.StartStartupRestore`). Resumes never restore local models in TS, never acquire `operation.sqlite` for stop/resume, and never restart the Daemon post-resume.
  - Apply only user-approved plans (no Bifrost or `stack up`). Keep `model-source.json` untouched on `subscription`/`byok`; leave `resume-models.json` for Go Daemon. Warm resume reconciles legacy BYOK only (`restoreByokSource`, 0 subprocesses for direct-Pi) and reports errors in `details.byokGateway` without failing resume.
- **Runtime Lookup & Handoff**: `GET /api/instances/{name}/runtime` (`runtime-lookup.ts`) deduplicates in-flight lookups and caches 10 min (cleared on install start/finish or key save). Timings emit only as stderr JSON (`installer.runtime_lookup_timings`), never in HTTP responses. Saved/listed jobs omit `runtime`; handoff failure still succeeds and logs `installer.runtime_handoff_failed`.
- **Stop, Migration & Windows**: `--stop` serializes on `<active home>/installer/operation.sqlite` (never `runtime/localmodels/operation.sqlite`), writes `stop-completed.json` to deduplicate late `--requested-at` stops, deletes nothing, and fails nonzero without running/downloading a tool if a present pinned kit fails verification. Desktop Quit stops models via Go Daemon and passes `--skip-localmodels`. Only `--migrate` emits skipped legacy warnings/JSON (`{"skipped":[...]}`); other modes stay silent and refuse skipped instances on open. Windows private-path failure on `--inspect` emits `WINDOWS_PRIVATE_PATH_UNSAFE` on stderr + `{ error, refusal }` on stdout and exits nonzero.

## Detailed Reference

| Topic                                                                                                                            | Reference                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Jobs, sign-in, `--resume`, runtime lookup, `--stop`, setup commands, `--inspect`, `--prepare-voice-tools`, `--migrate`, V2 flags | [`docs/architecture/linger-installer/reference.md`](../../docs/architecture/linger-installer/reference.md) |
