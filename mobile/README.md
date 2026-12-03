# Linger Mobile Companion

Linger Mobile is a native iOS, Android, and macOS/desktop-preview companion app for [Linger](../README.md), written in Go with [MyGo](https://github.com/egoist/mygo) (`github.com/egoist/mygo`). It connects directly to your Linger Desktop Companion Gateway over TLS 1.3 with SPKI certificate pinning—or to a remote/Tailscale TeamHub server—to monitor live Agents, approve Decision Cards, manage Local Models, capture Pocket Notes offline, and browse Documents, Personal Wiki, and Memory on the go, with live **System / Town Light / Town Dark** theming and **System / English / Simplified Chinese (`zh-Hans`)** localization.

For the full design rationale and wire-protocol specification, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

---

## Features Across All 5 Tabs

1. **Rooms (Tab 1)**:
   - 5 room filters (`All`, `Unread`, `Working`, `Direct`, `Rooms`), pull-to-refresh, member avatar mosaics, unread and working-Agent badges, and `SwipeRow` quick actions (Pin/Unpin, Mark Read, Snooze/Rejoin).
   - Catch-Up Walk sheet for clearing unread Rooms and New Room / Direct Message creator.
   - Room Chat & Thread timeline with Town Light / Town Dark bubbles, Markdown rendering, authenticated image attachments with pinch-to-zoom lightbox, file share sheet, emoji reactions, pin/forward/thread creation, sandboxed `html_fragment` preview sheets, inline Mail Canvas approval, and all **12 TeamHub Decision Cards** (including unified code diffs and zoomable screenshots on `runtime_permission`).
   - IME-safe multiline composer with configurable `Return Key Sends Message` (`Cmd/Ctrl+Enter` always sends on hardware keyboards), photo/file attachment upload chips, `@Mention` and `/Skill` pickers, **Live Voice** sheet launcher (bidirectional LiveKit WebRTC microphone streaming & dictation), and per-room draft persistence.
   - **Live Run Watch**: real-time incremental streaming over `runtime-presentation-events`, structured Execution Plan checklist, expandable Tool & Activity timeline, Stop Run confirmation with haptics, Redeliver Unconfirmed Inputs, and Background Tasks drawer.
   - **Room Inspector**: room settings, members & Agents, pins & documents, `team.md`, and history share links.
2. **Live Ops (Tab 2)**:
   - **Runs**: active Agent runs across every Room with `Watch Live` and `Stop`.
   - **Approvals**: cross-room Pending Approvals Inbox reusing the shared 12-kind Decision Card component with duplicate-tap busy protection.
   - **Agents**: tenant Agent availability, swipe-to-DM, Agent detail/editor, Skill manifest bindings, templates, and Agent CRUD.
   - **Compute**: Desktop Companion host health card, Local Computers (host permissions, Chrome browser link, skill scan), Local Models manager (memory pool utilization bars, Download, Cancel Download, Load, `Make Room & Load` via `unload_first`, Unload, Remove, Recheck Hardware), and Model Source / BYOK switcher + connection tester + provider model browser.
3. **Work (Tab 3)**:
   - **Issues & Tasks**: filtered issue/task views (`Mine`, `Open`, `In Progress`, `Resolved`, `Archived`), creation sheet, detail view with transitions, assignees, comments, timeline, and task execution status.
   - **Routines**: room-filtered scheduled routines with create/edit schedule builder, enable/pause toggle, Run Now trigger, and delete confirmation.
   - **Pocket Notes**: offline-first daily scratchpad backed by a per-host SQLite outbox queue that survives offline restarts and syncs automatically on reconnect, optional on-device **Structure Note** cleanup (filler removal, title, tags, and `- [ ]` todo extraction), plus Send to Another Me.
4. **Library (Tab 4)**:
   - Persistent **Global Search** combining instant offline SQLite FTS5 + pure-Go quantized vector **Hybrid RRF Search** (when Edge AI is enabled) with live TeamHub message and document search.
   - **Docs**: My Docs, Shared Docs, and Room Docs trees, native Markdown/Code/Image/HTML Document Reader, version history, comment threads, link shares, and uploads.
   - **Personal Wiki**: interactive pan/zoom Knowledge Graph canvas (`ui.Painter`) with category filters, accessible node chips, and wiki page detail sheet.
   - **Memory**: Daily, Weekly, and Meeting journals plus active Voice Capture transcript stream and question-to-task handoff.
5. **More (Tab 5)**:
   - **Overview**: Desktop host status card, **Appearance & Language** quick-switch card (`System` / `Town Light` / `Town Dark` and `System` / `English` / `Simplified Chinese`), multi-host switcher, Connection Hub launcher, one-tap Bearer token rotation, diagnostics export, and Unpair / Sign Out (appearance & language controls remain accessible even before pairing or offline).
   - **My Rules**: active and shadow Proactive Rules review (Promote, Pin, Edit, Mandate, Delete).
   - **Profile**: Account Profile editor, Personal Profile Markdown viewer/editor, and Personal Insights management.
   - **Connectors**: External Apps/Connections with per-Agent access grants, Web Search backend keys/default selection, and Voice provider key management (`Soniox`, `xAI`).
   - **Prefs**: Biometric App Lock (Face ID / Touch ID), live Theme (`System` synced with OS appearance + `SystemBars`, `Town Light`, `Town Dark`) and Language (`System`, `English`, `Simplified Chinese` via native MyGo `i18n` ICU MessageFormat catalogs and `mygo.App.SetLocale`), density, haptics, Composer Return Key preference, **On-Device Small Models (Edge AI)** controls (opt-in toggle, built-in vs. loopback bridge backend, 4-model catalog, memory/battery/thermal guardrails, per-scenario toggles, vector reindex), and SQLite offline cache stats + clear action.

---

## Security Model

- **Opt-In Desktop Gateway (Default OFF)**: Linger Desktop's Companion Gateway only starts when explicitly enabled from the tray menu (`Mobile Companion…`) or via the standalone CLI.
- **TLS 1.3 + SPKI Certificate Pinning**: Desktop generates an ECDSA P-256 certificate (`0600` private key) and embeds its SHA-256 SPKI fingerprint in the QR URI (`linger://pair?v=1&...&fp=...`). Linger Mobile verifies the exact SPKI pin on every TLS 1.3 handshake (`VerifyPeerCertificate`) and refuses mismatched certificates. Plaintext HTTP is rejected unless the user explicitly opts in (for example over a private Tailscale tailnet).
- **Short-Lived Pairing Windows & Lockout**: Pairing accepts either a high-entropy QR `code` or a 6-digit `pin` during a 5-minute window and locks immediately after 5 failed attempts (`PAIRING_LOCKED`).
- **Scoped Bearer Tokens & Instant Revocation**: Each paired device receives a unique `lmc_` Bearer token stored in OS Keychain / Android Keystore (`mygo.Secrets`, never in plain preferences). Tokens can be rotated (`POST /companion/v1/token/rotate`) or revoked (`POST /companion/v1/unpair`), immediately severing active `/v0/events` SSE streams.
- **CSRF, DNS-Rebinding, & Path Guards**: The Desktop gateway rejects browser `Origin` headers, `Sec-Fetch-Site: cross-site`, unrecognized `Host` headers, path traversal sequences, and sensitive auth/enrollment endpoints (`/v0/local/identity`, `/v0/auth/login`, `/v0/auth/logout`, `/v0/account/password`, `/v0/local-computer-enrollments`).

---

## Quick Start

### 1. Start the Desktop Companion Gateway

**Option A — Linger Desktop App (Electron)**:

1. Launch Linger Desktop and click the system tray icon -> **Mobile Companion…**.
2. Toggle **Enable Mobile Companion Gateway** ON and click **Open Pairing Window**.
3. Scan the QR code (or copy the `linger://pair?...` URI / 6-digit PIN) in Linger Mobile's Connection Hub.

**Option B — Headless Standalone Gateway (for servers or CLI testing)**:

```sh
pnpm exec tsx apps/desktop/src/main/companion/standalone.ts \
  --teamhub-url http://127.0.0.1:8080 \
  --port 48210 \
  --tls \
  --open-pairing \
  --email you@example.com \
  --password your-password
```

The command prints the TLS SPKI short fingerprint, 6-digit PIN, and `linger://pair?...` URI. Use `--no-tls` only when fronting over Tailscale or a trusted tunnel, and `--json` for machine-readable output.

### 2. Run the macOS / Desktop Live Preview

From `mobile/`:

```sh
make preview
```

To jump straight into a running Companion Gateway or pairing URI in an isolated preview directory (or switch theme/language immediately from the Connect Hub quick pills before pairing):

```sh
make preview ARGS="--pair-uri 'linger://pair?...' --data-dir /tmp/linger-preview"
# or with an already-minted token, explicit theme, and Simplified Chinese locale:
make preview ARGS="--host-url https://127.0.0.1:48210 --token lmc_... --tls-fp <spki-fp> --theme dark --lang zh-Hans --data-dir /tmp/linger-preview"
```

Supported CLI flags (`mobile/cmd/linger-mobile/main.go`):

- `--host-url`: Direct Companion Gateway or TeamHub URL for preview.
- `--token`: Companion `lmc_` Bearer token.
- `--tls-fp`: Base64url SHA-256 SPKI fingerprint for TLS 1.3 pinning.
- `--pair-uri`: Open Connection Hub directly with a `linger://pair?...` URI.
- `--data-dir`: Isolated directory for preferences, secrets, and SQLite cache.
- `--theme`: Force session theme override (`system`, `light`, or `dark`; live OS sync when `system`, does not overwrite saved preferences).
- `--lang`: Force session language override (`system`, `en`, or `zh-Hans`; overrides `MYGO_LOCALE`, does not overwrite saved preferences).
- `--plain-http`: Explicitly opt in to plaintext HTTP (Tailscale / local dev).

### 3. Connection Methods

- **LAN mDNS Radar**: Automatically discovers Desktop hosts advertising `_linger._tcp.local.` on your local network.
- **QR Code / Deep Link**: Scan Desktop's QR code or open a `linger://pair?...` link (`mygo.App.OnOpenURL`).
- **6-Digit PIN (TOFU)**: Enter host address and 6-digit PIN, verify the 16-character hex SPKI verification code (`XXXX-XXXX-XXXX-XXXX`) shown on Desktop, and pair.
- **Tailscale / Direct URL**: Automatic LAN-to-Tailscale failover (1.5s LAN probe timeout) or direct TeamHub HTTPS login (`POST /v0/auth/login` with cookie auth).

---

## Testing & Verification

From `mobile/`:

```sh
# Vet, run all unit/golden/cross-stack E2E tests with -race, and build e2e + release binaries:
make check

# Run individual targets:
make vet
make test
make golden
make build-e2e
make build-release

# Run real Android device/emulator E2E (auto-detects ABI, installs APK, tests camera permissions,
# TLS 1.3 deep-link pairing over adb reverse, 5-tab navigation, screenshots, and logcat):
make test-android-e2e
# Or test a prebuilt APK on a specific USB/wireless device (watch live with `scrcpy -s <serial>`):
make test-android-e2e SERIAL=<device-serial> APK=/path/to/lingerx-0.1.0.apk
```

The `go test -race -count=1 ./...` suite includes:

- **Cross-Stack E2E (`internal/e2e/companion_gateway_e2e_test.go`)**: Boots a real TeamHub-compatible HTTP/SSE upstream and the real Node `apps/desktop/src/main/companion/standalone.ts` TLS 1.3 gateway, proving SPKI pinning rejection/acceptance, QR & PIN pairing, 5-attempt `PAIRING_LOCKED`, live `/v0/events` SSE delivery, all 5 tabs' `/v0/*` proxy flows, SQLite offline Pocket Note outbox drain, token rotation (`401` on old token), unpair instant SSE termination, and CSRF/Host/forbidden-path `403` defenses.
- **Android Emulator & Physical Device E2E (`internal/androide2e`, `cmd/android-e2e`, `scripts/android-e2e.sh`)**: Installs and runs the real APK on an Android emulator or USB/wireless phone, verifies `AndroidManifest` permissions and `lingerx://` / `linger://` deep-link registration, tests `CAMERA` permission revoke/grant + Scan QR behavior, executes a real TLS 1.3 SPKI-pinned deep-link pairing handshake against an in-process Companion Gateway over `adb reverse`, sweeps all 5 tabs via MyGo's `AccessibilityNodeProvider` + UIAutomator (supporting both English and Simplified Chinese locales), validates every captured screenshot is non-blank, and audits `logcat` for zero crashes/ANRs/panics. See [docs/ANDROID_E2E.md](./docs/ANDROID_E2E.md) for local phone (`adb` + `scrcpy`) and CI setup.
- **Golden UI, Foldable, & Bilingual Safety Tests**: Pixel-verified `390x844` Town Light & Town Dark snapshots in both English and Simplified Chinese (`zh-Hans`), `320x640` / `390x844` / `420x800` Chinese viewport overflow checks (`internal/shell/theme_i18n_test.go`), dynamic fold/unfold & hinge-aligned layout tests covering Android foldables (`344x882` cover, `720x840` Z Fold, `800x840` Pixel Fold) and iPhone Duo (`466x678` cover with right-edge status pillar, `669x951` unfolded portrait, `951x669` unfolded landscape) (`internal/layout/layout_test.go`, `internal/shell/foldable_test.go`), and ICU MessageFormat catalog parity & plural/interpolation checks (`internal/i18n/catalog_test.go`).
- **Desktop Companion Tests**: Run `make check-desktop` from the repository root to validate the Electron gateway, mDNS responder, pairing store, QR generator, TLS material, tray wiring, and bilingual Mobile Companion pairing window (`apps/desktop/src/shell/mobile-companion.html`).

---

## Building for iOS & Android

`mobile/mygo.json` declares the app name (`LingerX`), bundle identifier (`dev.oldwinter.lingerx.mobile`), `lingerx://` and `linger://` URL schemes, iOS portrait/landscape orientations and `#F5F4EF` launch screen background, iOS Bonjour/Camera/Microphone/Face ID Info.plist permissions, Android `#F5F4EF` splash and permissions (`minSdk: 26`, including `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS`), and MyGo native plugins (`sqlite`, `preferences`, `biometrics`, `imagepicker`, `permissionflow`, plus the bundled `linger_qr_scanner` CameraX/AVFoundation QR scanner plugin in `mobile/internal/qrscan/` and `linger_voice_mic` Swift/Kotlin audio capture plugin in `mobile/internal/voice/`). On unfolded foldables and landscape tablets (`width >= 600pt/dp`), the shell switches automatically from the bottom dock bar to an editorial left Navigation Rail, upgrades Tab 1 Rooms (`width >= 640pt/dp`) to a hinge-aligned two-pane Master/Detail layout with seamless fold/unfold back-stack continuity, and expands Live Compute, Work, Library Wiki Knowledge Graph, and Settings Overview into multi-column layouts. Android ARM64 release APKs are built and attached alongside Desktop installers in [`.github/workflows/release.yml`](../.github/workflows/release.yml).

Install the pinned MyGo CLI:

```sh
go install github.com/egoist/mygo/cmd/mygo@v0.10.1-0.20261123162213-5fe46f2dd0be
```

Build from `mobile/`:

```sh
# Check local Xcode / Android SDK prerequisites:
mygo doctor

# iOS Simulator bundle (macOS with Xcode):
mygo build -platform ios/simulator

# iOS Device (requires Apple signing team configured in Xcode / mygo.json):
mygo build -platform ios/arm64

# Android ARM64 APK for physical devices (requires JDK 17 + Android SDK/NDK + CMake):
mygo build -platform android/arm64

# Android x86_64 APK for Linux KVM emulators:
mygo build -platform android/amd64
```

GitHub Actions automates Go vet/race tests, iOS Simulator builds (`macos-26-intel`), Android ARM64 APK builds (`ubuntu-latest`), Android x86_64 KVM Emulator E2E verification (`ubuntu-latest`), and Desktop Companion checks in [`.github/workflows/mobile-ci.yml`](../.github/workflows/mobile-ci.yml).

---

## Bidirectional LiveKit WebRTC Voice & Honest Limitations

- **Native Bidirectional Voice (`internal/voice`, `internal/screens/voice`)**: Room Chat launches a Town Atelier Live Voice sheet wired to TeamHub's Voice Media Policy (`GET /v0/tenants/:t/voice-media-policy`), Voice Sessions (`POST/GET/DELETE /v0/rooms/:r/voice-sessions`, `/v0/voice-sessions/:id`), LiveKit publisher credentials (`POST /v0/voice-sessions/:id/connection-credentials`), and dictation commit/SSE endpoints. Audio streams end-to-end over pure-Go LiveKit WebRTC (`livekit/server-sdk-go/v2` + `pion/webrtc/v4`) with pure-Go RFC 6716 Opus encode/decode (`darui3018823/opus`, zero CGO):
  - **iOS**: `AVAudioSession` (`.playAndRecord`, `.voiceChat`) + `AVAudioEngine` 48 kHz mono capture via MyGo native plugin (`internal/voice/ios/VoiceMicPlugin.swift`), `permissionflow.Microphone`, and `mygo/audio` playback.
  - **Android**: `AudioRecord` (`VOICE_COMMUNICATION`, `AcousticEchoCanceler`, `NoiseSuppressor`) via MyGo native plugin (`internal/voice/android/VoiceMicPlugin.kt`), `permissionflow.Microphone`, and `mygo/audio` playback.
  - **macOS Desktop Preview**: Pure-Go `AudioQueueNewInput` CoreAudio capture via `purego` (`internal/voice/audio_input_darwin.go`) and `mygo/audio` playback.
  - **Policy, Permissions & Lifecycle Safety**: Strictly enforces TeamHub's Voice Media Policy without bypassing disabled modes or missing keys (`xAI` / `Soniox`), surfaces actionable mic permission prompt/denied recovery, tears down active calls cleanly on disconnect, sheet dismiss, OS permission revocation, and app background/suspend transitions, and rejects unreachable localhost LiveKit endpoints when paired from a remote device (requiring `LIVEKIT_PUBLIC_URL` on the host for LAN/remote devices).
- **Native Mobile Packaging & Hardware Verification**: Local iOS and Android builds require Xcode (on macOS) and the Android SDK/NDK + JDK 17 respectively; when those SDKs are not installed locally, use `make preview` / `make check` locally and verify mobile native compilation via `.github/workflows/mobile-ci.yml`. Physical iPhone/Android hardware microphone verification still requires running a signed device build against a host exposing a reachable `LIVEKIT_PUBLIC_URL`.
- **Single-Host Active Stream**: Multiple Desktop and remote TeamHub hosts can be saved and switched in one tap, with one active `/v0/events` SSE connection and isolated per-host SQLite cache at a time.

---

## Companion vNext Remote Viewing & Remote Control

- **Confined Read-Only Workspace & Git Diff Inspector (`internal/screens/workspace`, `GET /companion/v1/workspaces`, `/tree`, `/file`, `/git`)**: Automatically discovers local `herdr-core` terminal workspaces (elevated to their Git repository root) and optional `--workspace` configured directories. Provides branch/ahead/behind status, working-tree vs. staged color-coded unified diffs, bounded recursive file search, line-numbered read-only file viewing with in-file line filtering, and native Share. All paths enforce strict relative confinement (`400 INVALID_PATH`), symlink escape rejection (`403 PATH_OUTSIDE_WORKSPACE`), `.git` metadata blocking (`403 FORBIDDEN_PATH`), secret-file filtering (`.env`, private keys, credentials -> `403 SENSITIVE_FILE_BLOCKED`), and 256 KiB bounded reads/diffs.
- **Live System Telemetry Monitor (`internal/screens/live/telemetry.go`)**: Streams real-time hardware & local LLM inference telemetry (`GET .../system-telemetry` + SSE `.../system-telemetry/stream`) over TLS 1.3 Companion Gateway with Pause/Resume controls and automatic fallback to `GET /companion/v1/health` host OS telemetry. Displays CPU/GPU/Memory gauges, SoC temperature, fan RPM, package watts, disk headroom, Decode/Prefill tok/s, active/total inference slots, KV Cache %, TTFT, and loaded models.
- **Remote Local Speech Runtime Control (`internal/screens/live/speech.go`)**: Manages desktop local ASR models and runtime settings (`GET/POST .../local-speech`, `POST .../local-speech/actions`) including GPU acceleration toggle, recognition language selection, and Download / Cancel / Load / Unload / confirmed Remove actions.
- **Multi-Host Quick Switcher, Parallel Reachability Probes & Peer Device Revocation (`internal/shell/host_switcher.go`, `GET /companion/v1/health`, `GET /companion/v1/devices`, `POST /companion/v1/devices/:deviceId/revoke`)**: Tapping the TopBar connection health pill opens a quick-control cockpit showing live gateway uptime/SSE/WS telemetry, one-tap Reconnect, parallel LAN/Tailscale RTT probing across all saved desktops, one-tap Host Switching, Host display name / Tailscale failover editing, and ActionSheet-confirmed peer device revocation that immediately tears down the revoked device's active streams.
- **Richer Run Watch & Terminal Ergonomics**: Live Active Runs filter pills + search, Run Watch Activity search/filter + Expand/Collapse All + Room Run History picker, and `herdr-core` Terminals overview search, output line filter, scrollback depth cycler (`120L` / `500L` / `2000L`), extended power keys (`Ctrl+D`, `Ctrl+Z`, `Ctrl+L`, `Shift+Tab`, arrows, `PgUp`, `PgDn`, `Space`), Share output, and one-tap jump from a local terminal directly into its Workspace Inspector.

---

## On-Device Small Models (Edge AI)

LingerX Mobile ships an opt-in, zero-CGO pure-Go Edge AI runtime (`internal/edgemodel`) that keeps 5 practical mobile workflows fast and private offline without requiring external model downloads:

- **Pluggable Runtime & Guardrails (`internal/edgemodel`, `More -> Prefs`)**:
  - **Built-In Pure-Go Engine**: Always available out of the box (including `make preview` and unit tests) using deterministic lexical/TF-IDF structuring, pure-Go 64-dim quantized `int8`/`float32` concept embeddings, rule-based secret & command-risk inspection, and grounded local retrieval.
  - **Optional Loopback Local Bridge**: Connects over strictly loopback HTTP (`127.0.0.1` / `::1` / `localhost`) or `unix://` IPC to an on-device `llama.cpp`, Apple Foundation Models, `MLX-Swift`, or `LiteRT` runner exposing OpenAI-compatible `/v1/health`, `/v1/models`, `/v1/chat/completions`, and `/v1/embeddings`, syncing native thermal/battery/memory telemetry into `GuardrailStatus` and falling back transparently to the built-in engine on timeout or guardrail throttling.
  - **Native iOS & Android Loopback Bridge Modules (`mobile/native/`)**: Ships a compiling SwiftPM package (`mobile/native/ios/LingerEdgeBridge`, wrapping Apple Foundation Models, `MLX-Swift`, `ProcessInfo` thermal/low-power guardrails, and a `127.0.0.1`-only `Network.framework` HTTP/1.1 server) and an Android Kotlin/Gradle library (`mobile/native/android/linger-edge-bridge`, wrapping `LiteRT` / MediaPipe GenAI, `PowerManager`/`BatteryManager` guardrails, a `127.0.0.1`-only `ServerSocket` server, and foreground/background lifecycle management). See [`mobile/native/README.md`](./native/README.md) for integration and testing instructions.
  - **Model Catalog & Device Budgets**: Tracks 4 edge profiles (`tiny-text-0.5b`, `edge-chat-1.5b`, `embed-multilingual-small`, `asr-whisper-tiny`) with configurable RAM ceiling, minimum battery floor (bypassed while charging), thermal state guard, and per-scenario toggles.
- **5 Offline & Low-Latency Mobile Scenarios**:
  1. **Scenario A — Offline Voice-to-Structured Pocket Notes (`internal/screens/work/pocket.go`)**: Cleans raw voice transcripts/scratchpad text, removes filler words, extracts a structured title, `#tags`, and `- [ ]` todo checkboxes, and saves directly into the SQLite `pocket_note.put` outbox to sync to Another Me on reconnect.
  2. **Scenario B — Offline Semantic + FTS5 Hybrid Search (`internal/cache/vectors.go`, `internal/screens/library`)**: Stores compact quantized `int8` + `float32` vectors alongside FTS5 in SQLite (`entity_embeddings`) and fuses BM25 + pure-Go cosine similarity rankings via Reciprocal Rank Fusion (`RRF`) across Rooms, Messages, Docs, Pocket Notes, Memory, and Wiki.
  3. **Scenario C — Commute One-Hand Decision Card Risk Triage (`internal/components/decision_card.go`, `internal/screens/terminals`)**: Sub-500ms traffic-light risk badge (`SAFE` green / `REVIEW` amber / `HIGH RISK` red) plus 1–3 concise summary bullets mounted directly on Room/Approvals Decision Cards and blocked `herdr-core` terminal prompts.
  4. **Scenario D — Pre-Send Polish & Local Secret Guard (`internal/screens/rooms/chat.go`)**: Scans outgoing drafts locally for API keys, private keys, JWTs, bearer/GitHub/AWS/Slack/Stripe tokens, and DB passwords before send (Block or Warn mode with one-tap local Redact & Send Anyway), paired with one-tap offline typo/tone polish and Undo.
  5. **Scenario E — Offline Desktop-Asleep "Mini Emergency Another Me" (`internal/shell/edge_assistant.go`, `internal/state/store_edge.go`)**: Answers quick questions strictly grounded in cached SQLite Memory, Wiki, Routines, and Pocket Notes with source citations when Desktop is offline/asleep, and queues a structured handoff note (`edge_handoff.another_me` outbox) that automatically relays to full Another Me on reconnect.
