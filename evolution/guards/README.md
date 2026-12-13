# LingerX Anti-Regression Ratchet Guards (`evolution/guards/`)

Zero-dependency Node.js static and contract ratchet guards automatically executed by `.github/workflows/evolution-ratchet.yml` on every pull request (`find evolution -type f -name '*.test.mjs'`).

## Design Principle

Every guard encodes a real production or chaos-testing regression class into a deterministic, low-false-positive pre-merge check without modifying protected evaluator thresholds in `evolution/policy.json`:

- **Monotonic ceiling ratchets** (`actual <= baseline`): block any new regression immediately while keeping parallel remediation PRs green when they shrink legacy debt (emitting `ratchetDownCandidates` so baselines can be tightened afterward).
- **Zero-debt security invariants** (`0` allowed violations): permanently lock hardened server-side security boundaries once fixed on `main`.

## Active Guards

| Guard ID                                      | Incident Class                        | Mode                         | What It Enforces                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------- | ------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `daemon-polling-spawns`                       | `#922`                                | Monotonic ceiling            | Caps `exec.Command*` and `runCommandBounded()` call sites inside resident polling packages (`internal/telemetry`, `internal/computemesh`, `internal/daemon`, `internal/lookaroundprobe`).                                                                                                                                                  |
| `daemon-bin-ps`                               | `#782`                                | Monotonic ceiling            | Blocks new bare `"/bin/ps"` invocations in `apps/computer/local-daemon/internal/` to prevent setuid sandbox `EPERM` crashes on macOS.                                                                                                                                                                                                      |
| `daemon-spawn-allowlist`                      | `#951`                                | Monotonic ceiling            | Caps `frozenSpawnAllowlist` entries in `internal/process/spawn_layout_test.go` so new subprocesses use `internal/process` helpers (`HideWindow` / Job Object).                                                                                                                                                                             |
| `agent-api-secret-isolation`                  | `#931` / `#971`                       | Zero-debt                    | Scans every handler registered in `routes_agent_api.go` and Agent response builders to ensure sensitive fields (`Secret`, `IngestPath`, `AccessToken`, `RefreshToken`, `PrivateKey`, `ApiKey`, `Password`) are never returned in plaintext.                                                                                                |
| `avatar-validation-parity`                    | `#928` / `#971`                       | Zero-debt                    | Enforces that both Human (`UpdateTenantAgentAvatarTx`) and shared (`ValidAgentAvatarImage`) avatar upload paths route through `NormalizeUploadedAgentAvatarImage` with strict PNG/JPEG/WebP container validation and full pixel decoding (no raw WebP passthrough).                                                                        |
| `runtime-status-event-db-parity`              | `#943`                                | Monotonic subset             | Ensures every `event_type` accepted by `normalizeOfferedPresentationEvent()` in `apps/teamhub/internal/agentruntimestate/status.go` is allowed in the latest Up-migration definitions of both `agent_runtime_status_events_metadata_check` and `agent_runtime_status_events_type_check`.                                                   |
| `daemon-darwin-malloc-guard`                  | `#922` / `#976`                       | Zero-debt                    | Ensures darwin resident `linger-computer-daemon` startup keeps the `MallocStackLogging=0` / `MallocDebugReport=none` re-exec and cleanup guard wired in `closeInheritedFDs()`.                                                                                                                                                             |
| `tear-model-inventory`                        | `#1058`                               | Monotonic floor              | Recursively discovers all `*.tear.ts` / `*.tear.tsx` / `*.system.ts` models (fixing `tear test` depth >= 5 blind spots), enforces `count >= 19`, and provides a scorecard-compatible `--formal-out` runner.                                                                                                                                |
| `slim-pack-runtime-parity`                    | `#1048` / `#1049` / `#1044` / `#1062` | Zero-debt + monotonic subset | Enforces consistency between Slim optional capability pack declarations (`optional-packs-catalog.mjs`, `distribution/*.json`, `optional-packs-api.ts`) and runtime graceful-degradation preconditions across `local-daemon` (`computer-use`, `windows-shell`), `node-services` (`voice`), Pi core (`jiti`), and Desktop production wiring. |
| `tear-known-bug-ceiling`                      | `#977` / `#1058`                      | Monotonic subset             | Caps `knownBug("...")` annotations across all recursively discovered Tear models so formal invariant failures cannot be silently masked instead of fixed.                                                                                                                                                                                  |
| `task-wiki-context-auth`                      | `#946` / `#1004`                      | Zero-debt                    | Enforces `UserArtifactOwnerActorID` parity, taint suppression, multi-human Room isolation, and fail-closed selector canonicalization for Task `--wiki-context` mounting.                                                                                                                                                                   |
| `voicemedia-livekit-hardening`                | `#1076`                               | Zero-debt                    | Enforces redirect blocking (`http.ErrUseLastResponse`), bounded client timeouts, and strict JSON/Twirp `Content-Type` allowlisting on LiveKit Twirp RPCs.                                                                                                                                                                                  |
| `windows-spawn-hide-window`                   | `#951` / `#1066`                      | Zero-debt                    | Enforces `HideWindow = true` + `CREATE_NO_WINDOW` and 1:1 `hideSubprocessWindow()` pairing on every `exec.Command*` site inside `internal/linger/herdrcore` and `internal/worktree`.                                                                                                                                                       |
| `go-casefold-byte-slice-safety`               | `#1124` / `#929` / `#1172`            | Monotonic ceiling            | Scans all non-test Go files across `apps/`, `services/`, and `packages/` for `strings.ToLower`/`ToUpper` byte-offset indices used to slice original strings (preventing expanding-Unicode panics such as U+023A and Turkish dotted-I span corruption).                                                                                     |
| `agent-package-security-boundary`             | `#1118` / `#1120` / `#1121` / `#1113` | Zero-debt                    | Locks Another Me–only authority for `import_agent_package` across policy, capability, and CLI handlers; enforces post-redaction manifest re-parse + `scanFilesForExport` + `netaddr` SSRF host validation; and requires `updateAgentAvatar` auth before body buffering/decode.                                                             |
| `desktop-pointchat-privacy-boundary`          | `#1129` / `#1130` / `#1131`           | Zero-debt                    | Prevents hardcoded `isSecure: false` or region-mode exemptions in Point & Chat capture, keeps password-manager/private-browsing detection and webhook/LingerX token redaction wired, locks `#submitInFlight`, and enforces session-scoped `cachedSummaryMedia` cleanup.                                                                    |
| `worldradio-csp-airgap-boundary`              | `#1124` / `#1125`                     | Zero-debt                    | Locks `default-src 'none'; sandbox` CSP, `nosniff`, and strict audio MIME allowlisting (blocking `text/html`/`image/svg+xml`) on World Radio daemon proxy endpoints, and ensures Desktop `WorldRadioModule` subscribes to `airgap.changed`.                                                                                                |
| `cross-platform-ipv6-ssrf-parity`             | `#1153` / `#1126` / `#1179`           | Monotonic subset             | Keeps all 5 outbound SSRF validators across Go (`secguard-go`, `mobile`, `web-installer`), TypeScript (`desktop` updater), and Kotlin (`android`) aligned on reserved IPv6 tunneling/NAT64/site-local prefixes (`64:ff9b::/96`, `64:ff9b:1::/48`, `2002::/16`, `fec0::/10`).                                                               |
| `permission-output-guard-parity`              | `#1150` / `#1174`                     | Zero-debt                    | Enforces exact 1:1 parity between `teamhub-cli` `explicitCommandJudgeFlags` (`-o`/`--output`) and `local-daemon` `defaultTeamHubOutputFlagCommands`, plus Claude/Codex judge-flag exclusion and POSIX/PowerShell `teamhubStepPaths` path checks.                                                                                           |
| `apfs-symlink-and-webhook-redaction-boundary` | `#1152` / `#1151`                     | Zero-debt                    | Locks macOS APFS case-insensitive Antigravity seed symlink isolation (`antigravityPathEqual`, `canonicalizeDarwinRootAlias` with `os.Readlink`) and Agent API webhook delivery/check redaction (`RedactSensitiveToken*` + `RedactSubjectKey`).                                                                                             |

## Local Execution

```bash
# Run CLI summary (exits 0 on pass, 1 on violation)
node evolution/guards/anti-regression-ratchet.mjs

# Run JSON output for automation / ratchet-down checks
node evolution/guards/anti-regression-ratchet.mjs --json

# List all recursively discovered Tear models or emit collect-scorecard --formal JSON
node evolution/guards/run-tear-suite.mjs --list --json
node evolution/guards/run-tear-suite.mjs --runs 200 --formal-out /tmp/formal-summary.json

# Run Slim / optional capability pack parity guard standalone
node evolution/guards/slim-pack-contract-ratchet.mjs --json

# Run v0.6.0 hardening & Go Unicode casefold-slice guard standalone
node evolution/guards/v060-hardening-ratchet.mjs --json

# Run cross-platform IPv6 SSRF & TS<->Go permission parity guard standalone
node evolution/guards/cross-layer-security-ratchet.mjs --json

# Run full test suites (live repo checks + synthetic regression-catch fixtures)
node --test evolution/guards/*.test.mjs
```
