# Linger Mobile Companion

Linger Mobile is the native Android companion app for [Linger](../README.md), built on the **Hybrid v2** architecture: a shared pure-Go core (`mobile/corebridge` compiled into `liblingercore.so` via `mobile/cmd/liblingercore`) paired with a native Jetpack Compose UI (`mobile/android`, Town Paper x Tactile Android design system).

It connects directly to your Linger Desktop Companion Gateway over TLS 1.3 with SPKI certificate pinning—or via Relay or a remote/Tailscale TeamHub server—to collaborate in Rooms, watch live Agent runs, approve Decision Cards, manage Local Models and Terminals, capture offline Pocket Notes, and browse Documents, Personal Wiki, and Memory, with live **System / Town Light / Town Dark** theming and **System / English / Simplified Chinese (`zh-rCN`)** localization.

For the wire-protocol specification and migration record, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) and [docs/HYBRID_V2_MIGRATION.md](./docs/HYBRID_V2_MIGRATION.md).

---

## Architecture

- **Shared Go Core (`mobile/corebridge`, `mobile/internal/*`, `mobile/cmd/liblingercore`)**:
  - Owns TLS 1.3 SPKI-pinned HTTP/SSE (`internal/api`, `internal/realtime`), Noise/Relay transport (`internal/relaytransport`), mDNS LAN discovery (`internal/discovery`), offline cache and outbox persistence (`internal/cache`), host & secret config storage (`internal/config`), `herdr` terminal streaming (`internal/herdr`), Edge AI local models (`internal/edgemodel`), voice session control (`internal/voice`), and in-app updater (`internal/updater`).
  - Exported across a stable JSON C ABI (`cmd/liblingercore` -> `liblingercore.so`, built with 16 KB ELF page alignment and `DT_SONAME=liblingercore.so`) bridged through a thin JNI shim (`mobile/android/app/src/main/cpp/`).
- **Native Android Jetpack Compose UI (`mobile/android/`)**:
  - Package / application ID: `dev.oldwinter.lingerx.mobile` (debug builds use `.debug` suffix; Kotlin namespace `dev.oldwinter.lingerx`).
  - Native platform capabilities: CameraX + ZXing QR scanner (no GMS dependency), Android Keystore / `EncryptedSharedPreferences` secrets, `androidx.biometric` app lock, `LiveKit` Android SDK (`io.livekit:livekit-android`) bidirectional voice media, `FileProvider` in-app APK updater, and native `AudioRecord` / `MediaPlayer` for QuickTalk, Briefing, and Memory playback.

---

## Features Across All 5 Tabs

1. **Rooms (Tab 1)**:
   - Filters (`All`, `Unread`, `Working`, `Direct`, `Groups`), inline search, Catch-Up Walk, room sections/organize, archive, and swipe actions (Pin/Unpin, Mark Read, Snooze/Rejoin).
   - Room Chat & Thread timeline with Markdown rendering, authenticated image attachments with pinch-to-zoom lightbox + share/download, photo & file upload chips, emoji reactions, message pin/forward, `@Mention` and `/Skill` pickers, Mail Canvas review, sandboxed `html_fragment` preview (`WebView` with JS disabled), Jury Verdict, and all 12 TeamHub Decision Card kinds (including zoomable `runtime_permission` screenshots).
   - **Live Run Watch**: streamed presentation events, execution plan checklist, expandable tool activity timeline, Stop Run, Redeliver Unconfirmed Inputs, and Background Tasks drawer.
   - **Live Voice**: bidirectional LiveKit WebRTC microphone streaming with runtime `RECORD_AUDIO` handling, live captions, mute/speaker controls, and TeamHub Voice Media Policy enforcement.
   - **Room Inspector**: settings, members & Agents, pins & documents, `team.md`, and share links.
2. **Live Ops (Tab 2)**:
   - **Runs & Approvals**: cross-room active runs, background tasks, pending Decision Cards, and snooze/unsnooze controls.
   - **Agents**: tenant Agent list, detail/editor, CRUD, starter templates, and Skill bindings.
   - **Compute**: Desktop Companion host health, Local Computers (permissions, app grants, Chrome browser link, skill scan), Local Models (memory pool bars, Download, Load, Make Room & Load, Unload, Remove, Recheck Hardware), and Model Source / BYOK switcher with connection test and provider model browser.
   - **Terminals & Workspaces**: `herdr` terminal sessions with live WebSocket attach, dark obsidian terminal plate, keycap bar, and confined read-only Workspace file & Git diff browser.
3. **Work (Tab 3)**:
   - **Issues & Tasks**: filtered views (`Mine`, `Open`, `In Progress`, `Resolved`, `Archived`), creation, detail view, transitions, archive, assignees, comments CRUD, timeline, and task execution.
   - **Routines**: room filter, create/edit cadence builder, enable/pause toggle, Run Now, and delete.
   - **Pocket Notes**: offline-first daily scratchpad with auto-save outbox queue, conflict resolution preview, on-device **Structure Note**, and Send to Another Me.
   - **Briefing, QuickTalk & Pinned Cards**: audio briefings with chapter playback & barge-in, QuickTalk voice capture/transcription/outbox, and pinned widget cards.
4. **Library (Tab 4)**:
   - **Global Search**: live TeamHub + cached offline search across messages and documents.
   - **Docs**: My, Shared, and Room document trees + Document Reader (Markdown, code, image, HTML, binary), version history & restore, comments, upload, and export.
   - **Personal Wiki**: interactive pan/zoom Knowledge Graph canvas with category filters and page detail reader.
   - **Memory**: daily/weekly/meeting journals, active Voice Capture live transcript, Q&A-to-task handoff, and audio playback.
5. **More (Tab 5)**:
   - Multi-host switcher, Connection Hub (Camera QR scan, LAN mDNS discovery, 6-digit PIN, Relay pairing, preferred route, Tailscale/Direct login), Bearer token rotation, paired devices list & revoke, diagnostics export, and Unpair.
   - **My Rules**, **Profile & Insights**, **Connectors & Keys** (External Apps/grants, Web Search keys, Voice keys), **Privacy Router**, **Edge AI**, **Push Notifications** (GMS-free local channels & settings), **Biometric App Lock**, **Composer Return Key**, **In-App Updater**, **Offline Cache** stats/clear, and live **Theme / Language** switching.

---

## Security Model

- **Opt-In Desktop Gateway (Default OFF)**: Linger Desktop's Companion Gateway only starts when explicitly enabled from the tray menu (`Mobile Companion…`) or via `apps/desktop/src/main/companion/standalone.ts`.
- **TLS 1.3 + SPKI Certificate Pinning**: Desktop generates an ECDSA P-256 certificate and embeds its SHA-256 SPKI fingerprint in the pairing URI (`linger://pair?v=1&...&fp=...`). Linger Mobile verifies the exact SPKI pin on every TLS 1.3 handshake (`VerifyPeerCertificate`).
- **Short-Lived Pairing Windows & Scoped Bearer Tokens**: Pairing accepts a QR code or 6-digit PIN during a 5-minute window and locks after 5 failed attempts (`PAIRING_LOCKED`). Paired devices store their `lmc_` Bearer token in Android Keystore-backed storage and support one-tap rotation or revocation.

---

## Resumable attachment downloads

Android and iOS show the execution computer separately from the shared TeamHub space where files sync. Switching computers changes where the agent runs. It does not move the files. If the selected computer is offline, use **Switch computer** or keep the draft and return later.

On an attachment card, tap **Download**, then **Pause**, **Resume**, or **Cancel**. **Open** uses the verified private copy through Android FileProvider or the iOS share sheet. A new session checks the local cache on the first download request. Older messages without download metadata keep their existing preview and sharing controls.

Transfers continue when you leave a Room. Android uses a data sync foreground service with one combined progress notification. iOS requests background time and asks the core to pause when that time expires. Notifications contain byte counts without filenames and disappear when transfers stop or workspace access ends. Device notification settings control visibility.

CoreBridge accepts these workspace-scoped actions in a verified online session. Send the current `workspace_scope` and `workspace_generation` in the action envelope. Subscribe to `attachment.progress` before dispatch.

| Action                                       | Payload                                                                                                                              | Result                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `attachments.download`, `attachments.resume` | TeamHub attachment metadata with `document_version_id`, lowercase `sha256`, `size_bytes`, `available: true`, and optional `filename` | A verified `cache_hit`, the current progress of an identical request, or a new `queued` attempt |
| `attachments.pause`                          | `document_version_id`                                                                                                                | Requests a stop and preserves the partial file. Wait for `paused` before resuming.              |
| `attachments.cancel`                         | `document_version_id`                                                                                                                | Stops the active or paused attempt and removes its partial file.                                |

The action result and event data share `workspace_scope`, `workspace_generation`, `download_id`, `document_version_id`, `state`, `downloaded_bytes`, `total_bytes`, `percent`, `resumed`, and `cache_hit`. Ignore events for another workspace, generation, or attempt. A transfer emits `queued`, `downloading`, and `verifying`. Only `completed` and `cache_hit` include a verified `relative_path` under the app's `cache_dir`. A `failed` event includes a safe `code`. A transport interruption preserves the prefix for another attempt. `INTEGRITY_MISMATCH` discards it. A successful cancel emits `canceled`.

Downloads accept files up to 512 MiB. The Go core streams from TeamHub's immutable version endpoint and resumes with a strong `If-Range`. It verifies size and SHA-256 before atomic publication and again on every local hit. Each workspace has a private `0700` directory with `0600` files. Filenames and computer routing IDs never select destinations.

Clean shutdown and same-host reconnect stop transfers and retain verified files and `.part` prefixes. After TeamHub verifies the same account and tenant, a local hit needs no content request and a resume requests only the remaining bytes. Cancel takes precedence over a pending pause. A caller timing out does not stop a transfer shared with other callers.

Logout, `host.disconnect`, unpair, `cache.clear`, and switching hosts, accounts, or tenants stop transfers and purge the previous workspace's files. HTTP 401 and Relay phone revocation (4403) purge the files and expire the session. TeamHub can hide loss of document access behind HTTP 404. Both 403 and 404 stop all transfers and purge the workspace's files while keeping the session signed in. HTTP 503 preserves the prefix for retry. These cleanup rules also cover files left on disk if the app was killed before the next sign-in.

## Development & Building

### Prerequisites

- **Go** matching `mobile/go.mod`
- **JDK 17+** (Temurin 17 or 21)
- **Android SDK** (`platforms;android-36`, `build-tools;36.0.0`, `ndk;27.2.12479018`, `cmake;3.22.1`)

### Common Commands

From `mobile/`:

```sh
# Format check, go vet, Go -race tests, dependency isolation, host C ABI smoke build,
# Android EN/zh-rCN string parity, and 24 canonical avatar checks:
make check

# Cross-compile liblingercore.so for arm64-v8a (or ANDROID_ABI=x86_64 / ANDROID_ABI=all):
make build-android-core

# Run Compose JVM unit tests and assemble the debug APK:
make build-android-debug

# Assemble the R8-minified release APK:
make build-android-release
```

From `mobile/android/`:

```sh
./gradlew --no-daemon :app:testDebugUnitTest :app:assembleDebug
./gradlew --no-daemon -PlingerVersionName=0.1.0 :app:assembleRelease
```

Release signing uses environment variables when present (`ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`) and falls back to the debug keystore for local verification.

### Verification & CI

- **Core & Asset Gate (`mobile/scripts/check-hybrid-v2.sh`)**: verifies zero forbidden legacy imports, Go `-race` tests across all shared packages and `corebridge`, host `c-shared` smoke build, 1:1 Android EN/zh-rCN `strings*.xml` parity, 24 avatar `.webp` parity, and `--verify-elf` / `--verify-apk` 16 KB page alignment + `DT_SONAME` checks.
- **Cross-Stack Companion Gateway E2E (`internal/e2e/companion_gateway_e2e_test.go`)**: runs real Go mobile client flows against the real Node `apps/desktop/src/main/companion/standalone.ts` TLS 1.3 gateway.
- **GitHub Actions**: [`.github/workflows/mobile-ci.yml`](../.github/workflows/mobile-ci.yml) runs Go checks, Android Compose unit tests + debug/release APK builds with 16 KB `zipalign`/`apksigner` checks, Desktop Companion tests, and Cross-Stack E2E; [`.github/workflows/release.yml`](../.github/workflows/release.yml) builds and publishes `LingerX-<version>-android-arm64.apk`.
