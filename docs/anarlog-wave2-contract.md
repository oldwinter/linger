# Anarlog Wave 2 Backend & Desktop Contract

- **Status**: Sections B2 and B3 frozen for Wave 2 Track A (`PR-W2-A2` Global Dictation UI, `PR-W2-A3` OS Call Auto-Detection & Countdown Banner); Section B1 reserved for parallel Wave 2 PR (`PR-W2-B1`).
- **Scope**: 100% clean-room LingerX implementation on Electron (`apps/desktop`), TeamHub (`apps/teamhub`), Node Services (`apps/node-services`), and Voice Runtime (`apps/voice-runtime`). Zero code, assets, or patterns from non-MIT proprietary trees.

---

## Section B1: Meeting Full-Lifecycle Closure (`PR-W2-B1` — Reserved)

> Placeholder reserved for `PR-W2-B1` (AN6: recurring series linkage via `calendar_series_id`, pre-meeting automatic briefs, in-session resume listening, 6-tier audio retention policy preserving memos/summaries/transcripts, and explicit confirmed re-transcription).

---

## Section B2: Electron System-Wide Cross-App Offline Global Dictation Capsule (`PR-W2-B2` — Frozen)

- **Status**: Frozen for `PR-W2-A2` (`Settings > Voice` Global Dictation panel & live test box)
- **Source-of-Truth Files**:

- Shared API & IPC contract: [global-dictation-api.ts](../apps/desktop/src/shared/global-dictation-api.ts)
- Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)
- Main-process controller & guards: [controller.ts](../apps/desktop/src/main/global-dictation-lingerx/controller.ts)
- Origin-checked IPC handlers: [ipc.ts](../apps/desktop/src/main/global-dictation-lingerx/ipc.ts)
- Shortcut validation & reserved denylist: [shortcut-policy.ts](../apps/desktop/src/main/global-dictation-lingerx/shortcut-policy.ts)
- Non-activating bottom-center capsule geometry: [capsule-window.ts](../apps/desktop/src/main/global-dictation-lingerx/capsule-window.ts)
- Local-first ASR & cloud attribution client: [asr-client.ts](../apps/desktop/src/main/global-dictation-lingerx/asr-client.ts)
- Platform secure-input probes & injector: [platform-probes.ts](../apps/desktop/src/main/global-dictation-lingerx/platform-probes.ts)
- RAM-only zeroizable fallback buffer: [memory-buffer.ts](../apps/desktop/src/main/global-dictation-lingerx/memory-buffer.ts)

### B2.1 Preload Surface (`window.lingerDesktop.globalDictation`)

Exposed exclusively to the authenticated main-frame LingerX SPA through the sandboxed Desktop preload (`contextBridge.exposeInMainWorld("lingerDesktop", ...)`). All main-SPA calls pass through `DesktopIpcModule`'s origin + `mainFrame` check and `rejectForbiddenKeys(...)`.

```ts
export interface DesktopGlobalDictationApi {
  getSettings(): Promise<GlobalDictationSettings>;
  updateSettings(
    patch: GlobalDictationSettingsPatch,
  ): Promise<GlobalDictationSettings>;
  getState(): Promise<GlobalDictationStateSnapshot>;
  subscribeState(
    listener: (state: GlobalDictationStateSnapshot) => void,
  ): () => void;
  startTestSession(): Promise<GlobalDictationActionResult>;
  stopTestSession(): Promise<GlobalDictationActionResult>;
  cancelSession(): Promise<GlobalDictationActionResult>;
  copyLastDictation(): Promise<GlobalDictationCopyResult>;
  clearLastDictation(): Promise<GlobalDictationStateSnapshot>;
  openAccessibilitySettings(): Promise<GlobalDictationPermissionActionResult>;
  setPreviewExpanded(expanded: boolean): Promise<GlobalDictationStateSnapshot>;
}
```

### B2.2 Electron IPC Channels

#### Main-Window SPA Channels (`GLOBAL_DICTATION_IPC`)

| Preload Method                                 | IPC Channel                                    | Direction          | Input Validation                                                            |
| ---------------------------------------------- | ---------------------------------------------- | ------------------ | --------------------------------------------------------------------------- |
| `globalDictation.getSettings()`                | `global-dictation.get-settings`                | `invoke`           | None                                                                        |
| `globalDictation.updateSettings(patch)`        | `global-dictation.update-settings`             | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys` + reserved shortcut denylist |
| `globalDictation.getState()`                   | `global-dictation.get-state`                   | `invoke`           | None                                                                        |
| `globalDictation.subscribeState(listener)`     | `global-dictation.state.event`                 | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin                       |
| `globalDictation.startTestSession()`           | `global-dictation.start-test-session`          | `invoke`           | None                                                                        |
| `globalDictation.stopTestSession()`            | `global-dictation.stop-test-session`           | `invoke`           | None                                                                        |
| `globalDictation.cancelSession()`              | `global-dictation.cancel-session`              | `invoke`           | None                                                                        |
| `globalDictation.copyLastDictation()`          | `global-dictation.copy-last-dictation`         | `invoke`           | None                                                                        |
| `globalDictation.clearLastDictation()`         | `global-dictation.clear-last-dictation`        | `invoke`           | None                                                                        |
| `globalDictation.openAccessibilitySettings()`  | `global-dictation.open-accessibility-settings` | `invoke`           | None                                                                        |
| `globalDictation.setPreviewExpanded(expanded)` | `global-dictation.set-preview-expanded`        | `invoke`           | `z.boolean()`                                                               |

#### Isolated Floating Capsule Window Channels (`GLOBAL_DICTATION_CAPSULE_IPC`)

Strictly scoped to the non-focusable `app://global-dictation/` BrowserWindow (`linger-global-dictation` non-persistent partition, strict CSP, zero network permissions, sender + mainFrame checked):

| Channel                                  | Direction         | Purpose                                                    |
| ---------------------------------------- | ----------------- | ---------------------------------------------------------- |
| `global-dictation.capsule.state.event`   | `main -> capsule` | Renders live preview, elapsed timer, and cloud/local badge |
| `global-dictation.capsule.toggle-expand` | `capsule -> main` | Toggles compact vs expanded preview capsule height         |
| `global-dictation.capsule.cancel`        | `capsule -> main` | Cancels active dictation without injecting partial text    |
| `global-dictation.capsule.copy-last`     | `capsule -> main` | Copies RAM-buffered fallback text to OS clipboard          |

### B2.3 Settings Schema, Defaults & Reserved Shortcut Denylist

Persisted in `<userData>/config.json` under optional `globalDictation` (non-sensitive preferences only — dictated text and `custom_vocabulary` are never persisted here).

| Field                | Type                             | Default                          | Validation Rules                                                                                                                                                                                                          |
| -------------------- | -------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `boolean`                        | `false`                          | Default disabled on install/upgrade to avoid disturbing users. Setting `false` immediately zeroizes RAM buffer.                                                                                                           |
| `mode`               | `"hold_to_talk" \| "hands_free"` | `"hold_to_talk"`                 | Strict enum.                                                                                                                                                                                                              |
| `shortcut`           | `string \| null` (in patch)      | `"CommandOrControl+Alt+Shift+D"` | Passing `null` resets to default. Non-empty, `<= 64` chars, no whitespace/control chars, requires a primary modifier (not Shift alone), no duplicate canonical modifiers, and fails closed against reserved OS shortcuts. |
| `livePreviewEnabled` | `boolean`                        | `true`                           | Controls whether interim ASR preview text renders while listening.                                                                                                                                                        |
| `autoInject`         | `boolean`                        | `true`                           | When `false`, skips OS text injection and retains the final transcript in the RAM-only copy fallback.                                                                                                                     |

Unknown fields and forbidden keys (`__proto__`, `constructor`, `prototype`) are rejected fail-closed.

#### Reserved Shortcuts (Fail-Closed `RESERVED_SHORTCUT`)

Canonical modifier normalization expands `CommandOrControl`/`CmdOrCtrl` against both `command` and `control`, `Cmd` to `command`, `Ctrl` to `control`, `Option` to `alt`, and `Meta` to `super`. The following bindings are always rejected:

- Spotlight / IME / Launchers: `Cmd+Space`, `Command+Space`, `Ctrl+Space`, `Control+Space`, `CommandOrControl+Space`, `Alt+Space`, `Option+Space`, `Super+Space`
- Quit / Close / Hide / Minimize: `Cmd+Q`, `Ctrl+Q`, `CommandOrControl+Q`, `Cmd+Shift+Q`, `Ctrl+Shift+Q`, `Alt+F4`, `Cmd+W`, `Ctrl+W`, `CommandOrControl+W`, `Cmd+H`, `Cmd+M`
- App Switch / Lock / Task Manager / Force Quit: `Cmd+Tab`, `Alt+Tab`, `Ctrl+Tab`, `Super+Tab`, `CommandOrControl+Tab`, `Cmd+Control+Q`, `Super+L`, `Ctrl+Alt+Delete`, `Ctrl+Shift+Esc`, `Alt+Esc`, `Cmd+Alt+Esc`
- Universal Text Editing Primitives: `Cmd/Ctrl/CommandOrControl + {C, V, X, A, Z, S, F}`

### B2.4 TypeScript Types & State Snapshot

```ts
export const GLOBAL_DICTATION_MAX_DURATION_MS = 300_000;

export type GlobalDictationMode = "hold_to_talk" | "hands_free";

export type GlobalDictationState =
  | "disabled"
  | "idle"
  | "listening"
  | "transcribing"
  | "injecting"
  | "fallback_memory_only"
  | "blocked";

export type GlobalDictationBlockedReason =
  | "meeting_recording_active"
  | "secure_text_field"
  | "accessibility_permission_missing"
  | "microphone_permission_missing"
  | "focus_lost"
  | "no_editable_target"
  | "clipboard_preserve_failed"
  | "injection_failed"
  | "max_duration_reached"
  | "shortcut_reserved"
  | "shortcut_conflict"
  | "asr_unavailable"
  | "airgap_cloud_blocked";

export type GlobalDictationStopReason =
  | "user_release"
  | "user_toggle"
  | "user_escape"
  | "max_duration_reached"
  | "meeting_recording_active"
  | "disabled"
  | "error"
  | "disposed";

export type GlobalDictationTranscriptionDestination = "local" | "cloud";

export interface GlobalDictationPermissionsState {
  readonly platform: NodeJS.Platform;
  readonly accessibility:
    | "granted"
    | "denied"
    | "not_determined"
    | "unknown"
    | "not_required";
  readonly microphone: "granted" | "denied" | "not_determined" | "unknown";
  readonly secureInputProbeSupported: boolean;
  readonly textInjectionSupported: boolean;
  readonly accessibilityGuidanceRequired: boolean;
}

export interface GlobalDictationStateSnapshot {
  readonly state: GlobalDictationState;
  readonly enabled: boolean;
  readonly mode: GlobalDictationMode;
  readonly shortcut: string;
  readonly defaultShortcut: string;
  readonly shortcutRegistered: boolean;
  readonly shortcutConflict: boolean;
  readonly livePreviewEnabled: boolean;
  readonly autoInject: boolean;
  readonly testSession: boolean;
  readonly activeSessionId: string | null;
  readonly previewText: string;
  readonly previewExpanded: boolean;
  readonly transcriptionDestination: GlobalDictationTranscriptionDestination;
  readonly providerLabel: string;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
  readonly hasLastDictation: boolean;
  readonly lastDictationCharCount: number;
  readonly blockedReason: GlobalDictationBlockedReason | null;
  readonly stopReason: GlobalDictationStopReason | null;
  readonly noticeMessage: string | null;
  readonly permissions: GlobalDictationPermissionsState;
  readonly capsuleVisible: boolean;
  readonly updatedAtMs: number;
}

export interface GlobalDictationActionResult {
  readonly ok: boolean;
  readonly state: GlobalDictationStateSnapshot;
  readonly blockedReason?: GlobalDictationBlockedReason;
  readonly testTranscript?: string;
  readonly error?: string;
}

export interface GlobalDictationCopyResult {
  readonly ok: boolean;
  readonly copiedChars: number;
  readonly hasLastDictation: boolean;
  readonly error?: string;
}

export interface GlobalDictationPermissionActionResult {
  readonly ok: boolean;
  readonly opened: boolean;
  readonly permissions: GlobalDictationPermissionsState;
  readonly error?: string;
}
```

### B2.5 State Machine & Transitions

```text
disabled ──(enabled=true, no meeting)──▶ idle
disabled ──(enabled=true, meeting active)──▶ blocked (meeting_recording_active)

idle / fallback_memory_only / blocked(recoverable)
  ├─(shortcut press / startTestSession, meeting active)──▶ blocked (meeting_recording_active)
  ├─(shortcut press / startTestSession, mic denied)──▶ blocked (microphone_permission_missing)
  └─(shortcut press / startTestSession, ready)──▶ listening (capsule showInactive, 5-min timer armed, Esc hook armed)

listening
  ├─(Esc / cancelSession)──▶ idle (capture cancelled, ASR aborted, preview cleared, NEVER injects)
  ├─(meeting recording starts)──▶ blocked (meeting_recording_active, preempted, NEVER injects)
  ├─(enabled=false)──▶ disabled (capture cancelled, RAM buffer zeroized)
  ├─(hold_to_talk release | hands_free 2nd press | 5-min circuit breaker)──▶ transcribing

transcribing
  ├─(empty transcript)──▶ idle (capsule hidden)
  ├─(ASR error / airgap_cloud_blocked)──▶ blocked
  ├─(testSession=true)──▶ idle (returns testTranscript directly; never injects OS keystrokes)
  ├─(autoInject=false)──▶ fallback_memory_only (RAM buffer only)
  └─(autoInject=true)──▶ injecting

injecting
  ├─(macOS accessibility != granted)──▶ fallback_memory_only (accessibility_permission_missing)
  ├─(secure field OR ambiguous probe error)──▶ fallback_memory_only (secure_text_field, NEVER injects)
  ├─(clipboard unreadable OR non-text/rich format)──▶ fallback_memory_only (clipboard_preserve_failed, clipboard untouched)
  ├─(atomic pre-paste re-check detects secure field)──▶ fallback_memory_only (secure_text_field, paste aborted, clipboard restored)
  ├─(no_focus | not_editable | injection_failed)──▶ fallback_memory_only
  └─(verified editable + inject ok)──▶ idle (RAM fallback cleared, capsule hidden)

fallback_memory_only
  ├─(copyLastDictation)──▶ copies RAM buffer to clipboard (stays fallback_memory_only)
  ├─(clearLastDictation)──▶ idle (RAM buffer zeroized)
  └─(enabled=false | app quit)──▶ disabled / disposed (RAM buffer zeroized)
```

### B2.6 Mandatory Fail-Closed Security & Privacy Invariants

1. **Guard 1 — 5-Minute Auto-Circuit-Breaker (`MAX_DICTATION_DURATION_MS = 300_000`)**: Every listening session arms a hard 300,000 ms timer that automatically stops microphone capture and finalizes cleanly (`stopReason: "max_duration_reached"`), preventing accidental open-mic capture. Audio recorder child termination sends `SIGTERM` to the recorder process group, escalates to `SIGKILL` after a bounded grace period (`1500 ms` default) if the child ignores `SIGTERM`, and awaits bounded exit on stop/dispose so the microphone handle cannot stay pinned open.
2. **Guard 2 — Mutual Exclusion with Active Meeting Recording**: Subscribed to `WindowManager`'s floating meeting recording window (`meeting-recording.changed`) and live recording monitor. Refuses to start when a meeting recording is active and immediately preempts mid-dictation without injecting partial text (`blockedReason: "meeting_recording_active"`).
3. **Guard 3 — OS Password / Secure Input Field Hard Exclusion (Fail-Closed + Atomic TOCTOU Guard)**:
   - macOS checks `IsSecureEventInputEnabled` and focused `AXSecureTextField` / `AXPasswordField` role & subrole during pre-check **and** atomically re-verifies both inside the same JXA execution immediately prior to sending `Cmd+V`.
   - Windows checks UI Automation `AutomationElement.FocusedElement.Current.IsPassword` and editable patterns during pre-check **and** atomically re-verifies both inside the same PowerShell execution immediately prior to `SendKeys("^v")`.
   - Linux runs a bounded read-only AT-SPI2 (`pyatspi`) probe inspecting focused accessible roles (`password text` / `password-text` -> `secure_text_field`, editable roles -> `editable`, non-editable -> `not_editable`; fails closed to `probe_error` / `secure_text_field` whenever `pyatspi` or AT-SPI is unavailable, errors, or times out). Direct cross-app keystroke injection reports `textInjectionSupported: false` on Linux so dictated text safely lands in the RAM-only `copyLastDictation()` fallback.
   - **Fail-Closed Rule**: Any explicit secure/password detection, atomic pre-paste abort, or probe timeout/exception/malformed output immediately blocks text injection (`blockedReason: "secure_text_field"`), never pastes into the password field, restores prior clipboard contents if mutated, and routes the text to the RAM-only fallback.
4. **Guard 4 — Clipboard Preservation, Focus-Loss / Injection-Failure RAM-Only Fallback & Zeroization**:
   - Before writing dictated text to the clipboard for paste injection, inspects `clipboard.availableFormats()` and reads existing text; refuses to mutate the clipboard (`blockedReason: "clipboard_preserve_failed"`) whenever reading throws or non-plain-text formats (images, files, HTML, RTF) would be lost, and retries clipboard restore with explicit warning (`clipboardRestoreFailed`) if post-paste restoration fails.
   - Retains only the single most recent dictated string in a process-RAM `Uint8Array` buffer (`LastDictationMemoryBuffer`).
   - Broadcast state snapshots (`getState()` / `subscribeState`) expose only `hasLastDictation: boolean` and `lastDictationCharCount: number`, with `previewText: ""` during fallback so raw fallback text never leaks over status broadcasts.
   - Immediately overwrites the backing `Uint8Array` with `0` bytes (`zeroize()`) when dictation is disabled (`enabled: false`), explicitly cleared (`clearLastDictation()`), replaced by a newer fallback or successful direct injection, or when the app quits (`before-quit`, `will-quit`, `ModuleHost.stop()`, `process.once("exit")`).
5. **Zero Plaintext Disk & Log Policy**: Neither dictated text nor PR #2756 `custom_vocabulary` entries are ever written to `config.json`, disk files, SQLite, CLI `argv`, or structured logs (only counts/lengths and safe status codes are logged).
6. **Local ASR First & Honest Cloud Attribution**: Prefers LingerX's ready local loopback ASR sidecar (`SenseVoice`, `Qwen3-ASR`, `FunASR`, `Whisper`, `Parakeet`), passes PR #2756 `custom_vocabulary` and `spoken_languages`, never creates TeamHub meeting records, blocks cloud calls fail-closed under Air-Gap Mode (`airgap_cloud_blocked`), and emits honest `transcriptionDestination: "local" | "cloud"` + `providerLabel` on both the floating capsule and Track A2 state snapshots.

### B2.7 Track A2 (`PR-W2-A2`) Integration Checklist

- Render `Settings > Voice` Global Dictation panel using `window.lingerDesktop.globalDictation`:
  - Toggle (`enabled`, default off), shortcut recorder (`updateSettings({ shortcut })`, surfacing `RESERVED_SHORTCUT` / `INVALID_FORMAT` messages inline), mode toggle (`hold_to_talk` / `hands_free`), live preview switch (`livePreviewEnabled`), auto-insert switch (`autoInject`).
  - "Try Dictation" box calling `startTestSession()` / `stopTestSession()` / `cancelSession()`, rendering live `previewText` while listening and `result.testTranscript` on completion.
  - "Copy Last Dictation" button enabled strictly when `state.hasLastDictation === true`, calling `copyLastDictation()` (plus optional `clearLastDictation()`).
  - Accessibility permission guidance card when `state.permissions.accessibilityGuidanceRequired === true`, wired to `openAccessibilitySettings()`.
  - High-contrast amber attribution banner whenever `state.transcriptionDestination === "cloud"`.

---

## Section B3: OS Call Auto-Detection, 5-Second Countdown Banner & Floating Voice Window Focus Protection (`PR-W2-B3` — Frozen)

- **Status**: Frozen for Wave 2 Track A (`Settings > Voice` Call Auto-Detection settings + unrecorded meeting note 5-second countdown banner)
- **Source-of-Truth Files**:
  - Shared API & IPC contract: [meeting-call-detector-api.ts](../apps/desktop/src/shared/meeting-call-detector-api.ts)
  - Desktop preload bridge: [index.ts](../apps/desktop/src/preload/index.ts)
  - Recognized meeting apps catalog & exclusion matching: [catalog.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/catalog.ts)
  - Metadata-only OS probes & bounded subprocess hygiene: [platform-probes.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/platform-probes.ts)
  - Pure state-machine & fail-closed attribution rules: [state-machine.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/state-machine.ts)
  - Main-process controller & lifecycle module: [controller.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/controller.ts)
  - Origin-checked IPC handlers: [ipc.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/ipc.ts)
  - Electron host wiring: [wire.ts](../apps/desktop/src/main/meeting-call-detector-lingerx/wire.ts)
  - Floating voice window focus protection & workArea rebound: [voice-window.ts](../apps/desktop/src/main/voice-window.ts)

### B3.1 Privacy Guarantee & Platform Capability Declaration

- **Strict Metadata-Only Privacy Guarantee**: OS call detection probes ONLY microphone-occupancy and running-process / Do-Not-Disturb metadata. The detector **NEVER** opens an audio input stream, **NEVER** records, buffers, or inspects audio samples, and **NEVER** invokes audio-capture utilities (`rec`, `sox`, `ffmpeg`, `arecord`, `parec`, `pw-record`).
- **Process Hygiene**: Every OS probe child process rejects pre-aborted `AbortSignal`s prior to spawn, passes explicit `windowsHide: true`, caps stdout/stderr buffers, enforces a bounded timeout, escalates `SIGTERM -> SIGKILL` across its POSIX process group (or terminates the full Windows process tree via bounded hidden `taskkill /PID <pid> /T /F`) on timeout/abort, and awaits clean teardown on `dispose()`.
- **Honest Platform Capability Declaration** (`platformCapability`):
  - `darwin`: `{ supported: true, platform: "darwin", mode: "native_coreaudio_probe" }` — inspects `ioreg -r -w0 -c IOAudioEngine` (`IOAudioStreamDirection = 1` + `IOAudioEngineState = 1`) and `pmset -g assertions` (input-only assertions, never music/output playback), resolves running meeting apps via read-only `NSWorkspace.sharedWorkspace.runningApplications`, and reads Focus/DND state from `~/Library/DoNotDisturb/DB/Assertions.json`.
  - `win32`: `{ supported: true, platform: "win32", mode: "windows_audio_session_probe" }` — hidden PowerShell (`windowsHide: true`) read-only query of `HKCU:\Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore\microphone` (`LastUsedTimeStop == 0`) cross-checked with live `Get-Process` entries + optional browser `MainWindowTitle` call hints + Quiet Hours / Notification settings registry check.
  - `linux`: `{ supported: true, platform: "linux", mode: "linux_pipewire_pulse_probe" }` when `pactl` (PulseAudio / PipeWire-Pulse `pactl list source-outputs`, skipping `Corked: yes` and meter monitors) or `wpctl` (`wpctl status`) is available; otherwise degrades honestly to `{ supported: false, platform: "linux", mode: "unsupported", reason: "..." }` and never polls blindly.
  - Other platforms: `{ supported: false, platform, mode: "unsupported", reason: "..." }`.

### B3.2 Preload Surface (`window.lingerDesktop.meetingCallDetector`)

Exposed exclusively to the authenticated main-frame LingerX SPA through `contextBridge.exposeInMainWorld("lingerDesktop", ...)`. All calls pass through `DesktopIpcModule`'s origin + `mainFrame` check, `rejectForbiddenKeys(...)`, and strict Zod `.strict()` schemas.

```ts
export interface DesktopMeetingCallDetectorApi {
  getSettings(): Promise<MeetingCallDetectorSettings>;
  updateSettings(
    patch: MeetingCallDetectorSettingsPatch,
  ): Promise<MeetingCallDetectorSettings>;
  getState(): Promise<MeetingCallDetectorStateSnapshot>;
  getCapability(): Promise<MeetingCallDetectorPlatformCapability>;
  reportMeetingNoteContext(
    context: MeetingNoteContextInput,
  ): Promise<MeetingCallDetectorStateSnapshot>;
  startNow(countdownId: string): Promise<MeetingCallDetectorActionResult>;
  skipCurrentCall(
    countdownId: string,
  ): Promise<MeetingCallDetectorActionResult>;
  subscribeState(
    listener: (state: MeetingCallDetectorStateSnapshot) => void,
  ): () => void;
  subscribeEvents(
    listener: (event: MeetingCallDetectorEvent) => void,
  ): () => void;
}
```

### B3.3 Electron IPC Channels (`MEETING_CALL_DETECTOR_IPC`)

| Preload Method                                          | IPC Channel                               | Direction          | Input Validation                                      |
| ------------------------------------------------------- | ----------------------------------------- | ------------------ | ----------------------------------------------------- |
| `meetingCallDetector.getSettings()`                     | `meeting-call-detector.get-settings`      | `invoke`           | None                                                  |
| `meetingCallDetector.updateSettings(patch)`             | `meeting-call-detector.update-settings`   | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys`        |
| `meetingCallDetector.getState()`                        | `meeting-call-detector.get-state`         | `invoke`           | None                                                  |
| `meetingCallDetector.getCapability()`                   | `meeting-call-detector.get-capability`    | `invoke`           | None                                                  |
| `meetingCallDetector.reportMeetingNoteContext(context)` | `meeting-call-detector.report-context`    | `invoke`           | Strict Zod `.strict()` + `rejectForbiddenKeys`        |
| `meetingCallDetector.startNow(countdownId)`             | `meeting-call-detector.start-now`         | `invoke`           | Non-empty control-char-free string (`<= 128` chars)   |
| `meetingCallDetector.skipCurrentCall(countdownId)`      | `meeting-call-detector.skip-current-call` | `invoke`           | Non-empty control-char-free string (`<= 128` chars)   |
| `meetingCallDetector.subscribeState(listener)`          | `meeting-call-detector.state.event`       | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin |
| `meetingCallDetector.subscribeEvents(listener)`         | `meeting-call-detector.event`             | `main -> renderer` | Pushed only to verified main-frame `serverUrl` origin |

### B3.4 Settings Schema & Defaults

Persisted in `<userData>/config.json` under optional `meetingCallDetector`:

| Field                  | Type       | Default | Validation Rules                                                                                                        |
| ---------------------- | ---------- | ------- | ----------------------------------------------------------------------------------------------------------------------- |
| `enabled`              | `boolean`  | `false` | Opt-in default disabled so upgrades never surprise users with popups.                                                   |
| `detectDelaySeconds`   | `number`   | `15`    | Integer `5`..`120`. Target non-excluded meeting app must hold active mic continuously for this duration before trigger. |
| `excludedApps`         | `string[]` | `[]`    | Up to `100` entries (`<= 128` chars each, no control chars); normalized & deduplicated case-insensitively.              |
| `autoStopOnCallEnd`    | `boolean`  | `false` | Opt-in automatic recording stop when a monitored meeting app releases the mic past the debounce grace period.           |
| `autoStopGraceSeconds` | `number`   | `10`    | Integer `5`..`60` (default `10`). Sustained mic-release debounce protecting against Bluetooth/headset switch drops.     |
| `respectDoNotDisturb`  | `boolean`  | `true`  | Suppresses countdown triggers while OS Focus / Do-Not-Disturb / Quiet Hours is active.                                  |

Unknown fields and forbidden keys (`__proto__`, `constructor`, `prototype`) are rejected fail-closed.

### B3.5 Event Payloads & Honest Cloud Attribution

```ts
export interface DetectedMeetingApp {
  readonly id: string;
  readonly name: string;
  readonly bundleId?: string;
  readonly executable?: string;
}

export interface MeetingCallCountdownPayload {
  readonly countdownId: string;
  readonly sessionId: string;
  readonly meetingId: string;
  readonly countdown_seconds: number; // 5 -> 0
  readonly total_countdown_seconds: 5;
  readonly detected_app: DetectedMeetingApp;
  readonly transcription_destination: "local" | "cloud";
  readonly providerLabel: string;
  readonly reason: MeetingCallDetectorReason;
  readonly startedAtMs: number;
  readonly expiresAtMs: number;
}
```

- **Countdown Events** (`meeting-call-detector.event`):
  - `countdown_started` (`countdown.countdown_seconds = 5`, `detected_app`, `transcription_destination: "local" | "cloud"`)
  - `countdown_tick` (`countdown.countdown_seconds = 4..0`)
  - `countdown_cancelled` (`reason`: `"active_call_detected"` when a stale `"local"` countdown is cancelled to immediately restart a fresh 5-second `"cloud"` warning countdown, plus `"note_switched" | "screen_locked" | "call_ended" | "user_skipped" | "dnd_active" | "app_excluded" | "already_recording" | "dictation_active" | "disabled" | "disposed"`)
  - `auto_capture_triggered` (`reason`: `"countdown_completed" | "user_started_now"`, carries `detected_app`, `transcription_destination`, `sessionId`, `meetingId`, `countdownId`)
- **Auto-Stop Events** (`meeting-call-detector.event`, only when `autoStopOnCallEnd === true` and an active recording was paired with a detected OS call):
  - `auto_stop_pending` (`graceSecondsRemaining`, `totalGraceSeconds`, `detected_app`, `reason: "call_ended"`)
  - `auto_stop_cancelled` (`reason`: `"active_call_detected"` on Bluetooth/headset reconnect, `"recording_stopped"`, `"disabled"`, `"disposed"`)
  - `auto_stop_triggered` (`autoStopTriggered: true`, `sessionId`, `meetingId`, `detected_app`, `reason: "call_ended"` — emitted strictly once per ended call session)
- **Fail-Closed `transcription_destination` Rule**: Resolved from the active local-first ASR route (`DefaultGlobalDictationAsrClient.resolveRoute`) and renderer note context, and **revalidated live before every countdown tick, `startNow()`, and countdown completion (`auto_capture_triggered`)**. If either source indicates `"cloud"`, or if local ASR readiness cannot be confirmed, `transcription_destination` fails closed to `"cloud"` so Track A renders a high-contrast disclosure that audio uploads to the selected cloud provider. Any `local -> cloud` transition during an active countdown NEVER emits `auto_capture_triggered` under stale `"local"` consent; it cancels the stale countdown (`countdown_cancelled` with `reason: "active_call_detected"` and `transcription_destination: "cloud"`) and restarts a full 5-second `"cloud"` warning countdown (with a fresh `countdownId`), while `cloud -> local` transitions update live to `"local"`.
- **Session Suppression & Re-Arming**: `skipCurrentCall(countdownId)` suppresses countdowns for the remainder of the current call `sessionId`; once the call ends (microphone released), the detector re-arms cleanly for the next call.
- **Instant Cancellation Triggers**: Switching away from the unrecorded meeting note (`note_switched`), system screen lock/suspend (`screen_locked`), call hangup (`call_ended`), manual recording start (`already_recording`), DND activation (`dnd_active`), app exclusion (`app_excluded`), or Global Dictation activation (`dictation_active`) immediately cancel any running countdown.

### B3.6 Floating Recording Window Focus Protection (`voice-window.ts`)

- **Non-Focus-Stealing Creation & Reveal (`showInactive`)**: On macOS (`darwin`) and Windows (`win32`), `voiceWindowOptions(...)` creates floating recording and Voice Mode island windows with `show: false`, positions them within the target display's `workArea`, and reveals/restores/nudges them strictly via `showVoiceWindowInactive(...)` (`child.showInactive()` + `setAlwaysOnTop(true, level)`), ensuring the floating recording bar never steals keyboard focus from Zoom, Microsoft Teams, Feishu/Lark, Tencent Meeting, or the main LingerX window.
- **Multi-Display `workArea` Clamping & Rebound**: `clampVoiceWindowBounds(...)` and `reboundVoiceWindowBounds(...)` clamp the floating window strictly inside `screen.getDisplayMatching(bounds).workArea` (including negative multi-monitor coordinates, macOS menubar/Dock insets, and Windows taskbar insets) on creation, post-drag `moved` events, `show`/`restore`, and `screen` hotplug/resolution changes (`display-added`, `display-removed`, `display-metrics-changed`).
