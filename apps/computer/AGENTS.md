# Local Computer Conventions

## Boundary & Ownership

- Owns the Local Computer Daemon, control CLI (`cli/linger-computer`), Runner Gateway transport, workspace grants, provider supervision, local-model/audio bridges, CUA, and local web access.
- `local-daemon/` (Go) is the sole Daemon and Runtime execution implementation (`cmd/linger-computer` is the CLI); bundled Node runs only `teamhub` CLI, managed Computer tools, and bundled Pi.
- **Must not** import another `apps/*` source tree or own TeamHub records, Agent orchestration, model selection, or Room callbacks.
- **Never** add a second Runtime detector/executor, Gateway client, operation ledger, or daemon entrypoint outside `local-daemon/`, nor export-only barrels. Keep `internal/computercli` delegating to `computerconfig`/`control`.
- **Naming**: Always `local-daemon` or Local Computer Daemon — never `host`, `runtime host`, or `local host`.

## Commands & Verification

- Iteration: focused `@linger/computer` Vitest (`tests/`) or `go test ./...` in `apps/computer/local-daemon/`.
- Pre-delivery: `make check BASE=<target-branch>` (includes `check-computer`).
- Bundle / shared Runtime / Runner Gateway changes: also `make check-computer-release`.
- Installer / uninstaller / release-generator / publish / image paths only: `make check-scripts-heavy` (temp `HOME`).
- Desktop packaging: `make check-desktop` (`build-daemon.mjs --all`).
- Cursor theme: `python3 apps/computer/scripts/build-linger-cursor-theme.py --cua-driver <path>`.

## Hard Constraints & Guardrails

### Wire, Versioning & Compatibility

- **Never** accept local paths, executables, env, or credentials from wire requests; resolve canonical workspace grants first.
- Upgrades trigger on `app-sha256` diff, **not** `package.json`. Bump `apps/computer/package.json` only for version floors, strict-decoded `runner.welcome`/Agent frames, or new Web-detected CLI commands.
- Daemons can outlive Agent Service: gate every new protocol-2 Daemon-to-Agent frame or optional field on `runner.welcome.service_features` (`local_voice_asr`, `local_voice_tts`, `local_models_kit_*`, `local_models_engine_upgrade`, `activity_progress`, `prestart_runtime_stages`, `byok_concurrency`, `runtime_available_version`, `antigravity_model_source`).
- Enforce **2×2 version-skew compatibility** (`Old/New Linger × Old/New kit`) across `internal/localmodels`: single-writer files, additive-only schemas, fail-closed disk fast paths. Never set `SIMPLEX_REGION_FILE` or mutate `$LOCALMODELS_STATE/region.json`.

### Privacy, Safety & Hygiene

- **Never** log prompts, replies, raw provider errors, arbitrary stop reasons, TTS text/instructions, or Kit management credentials. **Never** emit `base_url`/`key_file` in `runner.local_speech`/`runner.local_tts` snapshots. **Never** commit runtime state, PID files, sockets, logs, credentials, or build output.
- Default tests use deterministic providers and fixture processes — **never** live models. **Never** weaken lifecycle, process-identity, or cleanup assertions or add timing retries.

### Desktop, Windows & Context Refresh

- A `desktop` config selects Desktop mode: no self-update, exit on stdin close, stdout status lines, `localmodels.apply_unified` stdio RPC (Schema 3 `app-manifest.json`), and disables independent `KitUpdater` polling/auto-apply.
- `apply-windows-update` must move cwd out of `installDir` before renaming. `winpower` (`--keep-online`/`--restore-power`) requires all four AC/DC lid+sleep values and keeps corrupt records intact on dual failure.
- Context refresh publishes atomically, **never** deletes local writable output or a running provider's cwd, and **never** overwrites Agent-modified `agent/pyproject.toml` or `agent/package.json`.

### Local Models, Kit & Runtime Discovery

- Only the Daemon holds the supervised Kit management credential (keep out of Pi, logs, persisted state). Independent Kit URLs (even loopback) have **no** lifecycle authority.
- **Never** autonomously choose, download, or unload models; **never** infer engine capabilities from URLs/names/direct probes; **never** fall back from Kit errors to an engine or BYOK; **never** rerun a failed HTTP Kit op via legacy CLI.
- Managed inference requires Kit `>= 0.2.10rc1`; independent Kit audio/TTS requires explicit consent (`--kit-audio` / Settings).
- `model-source apply` is the sole atomic writer of `model-source.json` and **never** persists Pi paths. Pi discovery is strictly Linger-managed (`ConfiguredPaths -> ManagedPaths -> BundledPaths`, never user `PATH`).
- `KitUpdater` defaults fail-closed to `["stable"]`, verifies Ed25519 signatures, never bypasses `rollout.percent == 0` or `rejected.json`, never falls back to npm on HTTP 403/404, and silently auto-applies only signed non-prerelease `stable` `npm-package-v2` kits (standalone headless only).

### Providers, Projection, CUA & Web Access

- Antigravity background calls & resident Claude sessions retire immediately on any frame `> 4 MiB` (newline included). `model_not_found` maps to `runtime_incompatible`.
- Codex `thread/resume` refuses `modelProvider` mismatch with `session_not_found`; `willRetry: true` errors and input echoes never reset liveness timers; backlog capped at 8,192 events / 64 MiB.
- Pi `user_stop` resident reuse requires empty confirmed queue, matched abort/settle, and no pending steer. Layer-2 `warm_prefix: true` fails closed on `PiSessionHasHistory` and cancels on `operation.start`, `session.compact`, `model_invoke`, stop, fan-out, or newer eligible compose.
- Activity Input writes `status_actions`, `status_steps`, and `status_title` first within 4,000 runes; successful web search results stay out of public Activity.
- `feishu_mail` allows only `/open-apis/mail/v1/user_mailboxes/me` and holds login device codes in memory only.
- macOS CUA enforces per-app window-only approval, always denies `permission.ProtectedMacAppBundleIDs`, fails closed on mixed/unresolved targets, and uses the user's real browser bundle ID for `agent_browser: true`. `LINGER_COMPUTER_UI_FEATURES` (`internal/computerconfig/ui_features.go`) is the unified rollback switch.
- Web Access CH3/CH4 **never** pass CDP flags (`--remote-debugging-port`/`--remote-debugging-pipe`) or fall back to CDP on login/captcha/unreadable pages; CH4 re-verifies `(Human, Agent, eTLD+1)` grants directly with TeamHub (never caller URLs) and enforces `SiteBudgetConfig` (50/task, 300/day).

## Architecture Reference Docs

Read the matching reference doc before changing a subsystem (full verbatim specs & checklists):

| Topic                                                                                                             | Reference Doc                                                   |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Daemon layout, Desktop mode, Windows power/launchers/update, Native Messaging                                     | `docs/architecture/computer/daemon-structure-and-platform.md`   |
| Activity projection, prefill, Codex/Claude/Pi/Antigravity, `model_invoke`, Layer-2 warm-up, `feishu_mail`         | `docs/architecture/computer/provider-runtime-and-projection.md` |
| Local-model library, Kit HTTP/lifecycle, `KitUpdater`, engine upgrades, `setup-*`, Speech/TTS bridges             | `docs/architecture/computer/local-models-kit-and-audio.md`      |
| macOS CUA approvals, `LingerWindowShare.app`/PiP, `LINGER_COMPUTER_UI_FEATURES`, cursor theme, Web Access CH2–CH4 | `docs/architecture/computer/cua-and-web-access.md`              |
| Unified Runtime Setup, Subscription Runtime/CLI checklists, Release Versioning & Verification                     | `docs/architecture/computer/runtime-setup-and-release.md`       |

## Release Versioning

See [runtime-setup-and-release.md](../../docs/architecture/computer/runtime-setup-and-release.md#release-versioning).
