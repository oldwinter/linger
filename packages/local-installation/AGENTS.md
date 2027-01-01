# Local installation core

This package (`@linger/local-installation`) owns instance state, the Native service lifecycle, local account provisioning, and Computer enrollment. The installer service (`apps/linger-installer`) adapts its structured inputs and redacted events; this core must not import app source or depend on browser/terminal UI.

## Common Commands

- `pnpm --filter @linger/local-installation check`: run package typecheck, lint, and unit tests (`make check-packages` runs it too).
- `make check-installer`: run the installer consumer checks whenever public behavior changes.

## Hard Constraints and Guardrails

- **State safety & recovery**:
  - Keep instance mutations locked (`withInstanceLock`) and private state owner-only.
  - Never infer real Room execution from HTTP readiness.
  - Never reset existing accounts or Computer IDs, stop unrelated processes, pull mutable images, or delete volumes as recovery.
  - Every installation runs natively from a Linger source checkout; Docker is not used.
  - `atomicPrivate` must close and remove its temp file on failed writes/syncs/publication so the previous private file stays intact.
- **Windows private paths & PostgreSQL**:
  - `windowsPrivatePath` enforces a protected DACL (`owner + SYSTEM` FullControl) and rejects UNC paths, reparse points/links on target or any existing ancestor (`UNSAFE_PARENT_LINK`), foreign target ownership, inherited access, and shared access on the target. Ancestors are checked only for links/reparse points and container type (not ancestor ownership/ACLs).
  - Launch fixed PowerShell fallback scripts with `-Command` (never encoded command) and pass paths/params over stdin JSON only; never leak raw stderr prose in refusal diagnostics (`WINDOWS_PRIVATE_PATH_UNSAFE`).
  - On Windows, `postgres.exe` refuses an Administrators-enabled token; stage UTF-8 manifests beside bundled binaries.
  - Verified Windows kit files carry read-only attributes; Linux kit files are owner-writable (`0700` dirs / `0600` or `0700` files).
- **Environment, voice & proxy**:
  - `user.env` (`0600`) is the only user-editable file (`COMPOSIO_API_KEY`, `SONIOX_API_KEY`, `XAI_API_KEY`, `OPENAI_LIVE_API_KEY`, `TZ`); never read the desktop source package's `.env`, and never rewrite `user.env` on ordinary reads.
  - `LINGER_LOCAL_SPEECH` defaults to `on` unless disabled with `off`. If voice tools fail or LiveKit cannot reserve a port, set `TEAMHUB_VOICE_MEDIA=off` and `LINGER_LOCAL_SPEECH=off` and continue installing.
  - Forward `LINGER_SYSTEM_HTTPS_PROXY` / `LINGER_SYSTEM_NO_PROXY` to TeamHub, node-services, and `linger-computer-daemon model-source` only when the user set no `HTTPS_PROXY`; never pass it to installer commands, LiveKit, local models, or the web server.
- **Account provisioning & migrations**:
  - `local-account.json` records provisioning history, not DB readiness or current password validity. Never send passwords over HTTP or skip origin verification. On HTTP 401, a provisioned owner whose password was deliberately changed remains ready if the idempotent owner command succeeds.
  - Every release creates TeamHub's schema from the 852 baseline.
- **Localmodels, downloads & supervisor**:
  - Setup sets the Computer's model source exclusively through `linger-computer-daemon model-source`.
  - Verified downloads must stop reading on explicit cancellation and move into place atomically (`renameRetrying`).
  - Native services run under a detached supervisor (`[linger-supervisor] <name>`); `runProcess` decodes stdout and stderr as separate UTF-8 streams.
- **V2 modular releases**:
  - Enforce `isSafeRelativePath` / `resolveSafeHomePath` on release descriptors and tar extraction (`extractArchiveFallback` rejects escaping symlinks/hardlinks).
  - Pin `HOST: "127.0.0.1,::1"` after inherited env vars, redact `TEAMHUB_LOCAL_IDENTITY_KEY`, and set `TEAMHUB_WRITE_FENCE_FILE` to `<home>/state/upgrade-write-fence`.
  - Release switches and service stops leave PostgreSQL and LiveKit running.
- **Local acceptance**:
  - Never touch the machine's real install (`~/.simplexai`, `~/Library/Application Support/Linger`) or stop unrelated processes. Isolate `HOME`, `LINGER_HOME`, `PATH`, `LINGER_DESKTOP_USER_DATA`, and `LINGER_BRIDGE_STATE_DIR` using real paths (`/private/tmp/...` on macOS, never `/tmp`).

## Detailed Architecture References

Read the relevant reference doc before modifying a subsystem:

| Topic                                                                                                                                                                              | Reference Doc                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `windowsPrivatePath`, `windowsPrivateLocation`, daemon/PowerShell workers, `atomicPrivate`, Windows PostgreSQL token/manifests, Linux/Windows kit permissions                      | `docs/architecture/local-installation/windows-security-and-private-paths.md` |
| `user.env`, `LINGER_LOCAL_SPEECH`, LiveKit & cold-install background voice tools, `acquireNativeArtifact` locks, OS proxy forwarding, search tools, legacy adoption, env quoting   | `docs/architecture/local-installation/environment-voice-and-proxy.md`        |
| `preProvisionLocalAccount` / `ensureLocalAccount` / 401 handling, `inspectSetup`, `home` / `targetHome`, Native PostgreSQL `initdb`, bundled TeamHub binaries, 852 schema baseline | `docs/architecture/local-installation/account-postgres-and-migrations.md`    |
| Computer `local_models` config, daemon `model-source` setup, kit verification, global vs mainland-China mirror downloads, cancellation, atomic move, dev env overrides             | `docs/architecture/local-installation/localmodels-and-downloads.md`          |
| `runProcess` UTF-8 streams, detached supervisor, POSIX orphan recovery, `installNativeSource` stage timings, V2 modular releases, local acceptance runbook                         | `docs/architecture/local-installation/supervisor-timings-and-v2-releases.md` |
