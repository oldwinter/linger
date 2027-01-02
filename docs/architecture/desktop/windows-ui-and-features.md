# Desktop Windows, UI, IPC & Feature Modules Reference

> Extracted verbatim from `apps/desktop/AGENTS.md`. Covers OAuth callback, Web preview views, Module host, PowerGuard, Config, Local Plugins ZIP import, Diagnostics & Telemetry, WindowManager, Voice Window, Shell/i18n/Preload, Bundled Pi Prewarm, and Artifact/Storage IPC conventions.

## Core Shell, Preview, PowerGuard, Config & Local Plugins

- Connector OAuth opens in the system browser. The desktop prepares an
  expiring, one-time IPv4 loopback callback before TeamHub creates the link.
  The callback restores the originating window and forwards the return to its
  signed-in SPA, which requests TeamHub verification.

- The Web link preview panel shows other sites in native views
  (`src/main/preview-views.ts`, `preview.view` in the preload API). Each is a
  `WebContentsView` the page asks for by id (at most eight) and lays over its
  panel; a top-level page ignores framing rules (`X-Frame-Options`, CSP
  `frame-ancestors`), so every site shows. Previews share the persistent
  `persist:linger-preview` session, apart from the app's session with the
  Linger server: sign-ins made there last across restarts, and sites get no
  permissions beyond clipboard writes. They keep Electron's user agent, so
  sites that refuse embedded browsers, such as Google sign-in, need the
  system browser. Only the Linger page's main frame may drive the views. It
  learns each view's address and history after every navigation, never its
  content. A view loads only http and https; links asking for a new tab load
  in place, and only script popups (sign-in windows) open a window: at most
  two per view, titled with their site and closed with the view. A crashed
  view reloads once. While a layer of the page (a portal beside the app
  root, an open dialog or popover, or an element hit-tested over the panel)
  covers the panel, or the panel is inert or being resized, the page hides
  the view and the panel shows empty. The window closes every view when its
  page navigates, crashes or its window closes.
- Web builds without native previews still frame sites. The window drops
  framing refusals for frames of the app, except the panel's frame, named
  `linger-url-preview:<id>`. When that frame's final response refuses
  framing, the window sends `preview.frame-refused`, and the panel offers
  the system browser instead.
- HTML Document previews in the sidebar and document detail surface use a
  dedicated isolated `WebContentsView` host (`src/main/artifact-preview-views.ts`
  for IPC/lifecycle coordination, `src/main/artifact-preview-session.ts` for
  isolated session/network/permission/teardown control,
  `src/main/artifact-preview-proxy.ts`, `src/main/artifact-preview-upgrade.ts`,
  `src/main/artifact-preview-pac.ts`, and `src/main/artifact-preview-upstream.ts`
  for dual-branch 4-port scheme-separated loopback SSRF & upstream system-proxy
  HTTP/CONNECT/Upgrade/SOCKS proxying, `src/main/artifact-preview-wiring.ts`
  for WebContents event and fullscreen wiring,
  `src/main/artifact-preview-types.ts` for shared host/preview types,
  `src/main/artifact-preview-policy.ts` for pure SSRF/DNS/IP/permission policy,
  and `artifactPreview` in the preload API) where each open preview receives
  its own ephemeral in-memory Electron session partition
  (`linger-artifact-<nonce>`, `sandbox: true`, `contextIsolation: true`,
  `nodeIntegration: false`, no preload). This replaces restricted `<iframe>`
  embedding for HTTP(S) `/v0/document-previews/` URLs while preventing
  cross-document storage leakage on the shared preview origin and remaining
  physically isolated from both Linger's `defaultSession` and
  `persist:linger-preview`: `webRequest.onBeforeRequest` composes
  `checkDesktopSessionUrl()` (failing closed with `blocked_by_airgap` in
  Air-Gapped Mode) and cancels disallowed schemes (`file:`, `app:`,
  `devtools:`), Linger's main origin, and literal or alternate numeric
  loopback/private/link-local/unspecified/benchmark (`198.18.0.0/15`) IPv4/IPv6
  addresses synchronously, while `session.setProxy(electronProxyConfig(previewOrigin))`
  installs an inline `data:` PAC script (`mode: "pac_script"`) that returns
  `DIRECT` strictly for the active `previewOrigin` and routes `http://`,
  `https://`, `ws://`, and `wss://` to four dedicated scheme-pinned loopback
  listeners in `ArtifactPreviewProxy` (which also fails closed immediately and
  retires in-flight connections/tunnels synchronously via `setAirgapSuspended()`
  when Air-Gapped Mode turns on). On every route (both direct `DIRECT`/`NO_PROXY`
  and explicit upstream proxies `HTTP`, `HTTPS`, `SOCKS5`, `SOCKS4/4a`), the
  proxy enforces strict local SSRF validation without Clash/Surge Fake-IP
  (`198.18.0.0/15`) proxy delegation: it resolves every hostname locally once
  (`dns.lookup(..., { all: true })`, fail-closed on lookup errors/timeouts),
  unconditionally rejects all non-public ranges including `198.18.0.0/15`, and
  pins the validated public IP on both direct dials (plus re-verifying
  `socket.remoteAddress` on connect) and explicit upstream proxy forwards
  (preserving `Host` / TLS SNI) so SSRF enforcement is never delegated to an
  upstream proxy; external-link navigation (`isSafeExternalLink`) enforces
  Air-Gap and the same strict local DNS SSRF validation before `openExternal`,
  approved local preview origin discovery (`document-preview.env`, active only
  when `localServer.ownsWindow()` is true) fails closed if unreadable, and
  remote deployments verify isolated `DocumentPreviewPublicOrigin` directly
  against the trusted `serverUrl` while rejecting protocol downgrades and
  client-loopback origins from non-loopback servers; navigation stays inside the
  preview session root while safe external links and `window.open` launch in the
  OS browser; `<a download>` and Blob exports route through `will-download` into
  the OS Downloads folder; ergonomic capabilities (`fullscreen`, `pointerLock`,
  `clipboard-sanitized-write`, `mediaKeySystem`) are allowed for the active
  main-frame document while hardware and privacy requests (`camera`,
  `microphone`, `screen`, `geolocation`, `notifications`, `clipboard-read`,
  `midi`) are bound strictly to the requesting main frame and document URL,
  require an explicit per-preview user confirmation dialog (macOS camera
  entitlement `com.apple.security.device.camera` and `NSCameraUsageDescription`
  remain intentionally disabled in LingerX packaging), and are revoked on
  sibling navigation, file/tab switch, close-to-tray window hide, or close.
  Sidebar HTML previews layer a single shared transparent zero-preload
  `WebContentsView` hover pill (`src/main/artifact-preview-overlay.ts` and
  `src/main/artifact-preview-overlay-html.ts`, `artifactPreview.setOverlay` /
  `artifactPreview.onAction` in the preload API), and screen-sharing
  (`getDisplayMedia`) uses an isolated thumbnail picker window
  (`src/main/artifact-screen-picker.ts`, coordinated by
  `ArtifactScreenPickerController`).

- `src/main/modules.ts`: `Module` interface, typed bus and the host that starts
  modules in dependency layers and stops them in reverse.
- `src/main/*.ts`: one file per module (Enrollment, WorkspaceGrants,
  ComputerDaemon, Status, PowerGuard, WindowManager, Tray, IMessage,
  DesktopIpc). `status.ts`, `tray-menu.ts` and `tray-icon.ts` hold the pure
  status summary, tray menu and tray icons, drawn from the logo PNGs in
  `resources/tray/` with a status badge.
- `src/main/power-guard.ts`: Keep Online uses the saved `preventSleep`
  preference (off by default) on AC and battery, including after a restart.
  A `prevent-app-suspension` request lets the screen sleep and lock normally.
  Only the explicit preference requests closed-lid operation. A helper
  acknowledges the request with a byte and holds it until stdin closes,
  including when Electron crashes. The tray, setup and Settings report a
  failed request separately from the saved switch. A locked desktop still
  requires the user to unlock it for desktop control.
  - macOS runs the shell's signed `LingerWindowShare.app` in headless
    `--keep-online` mode. It refreshes the shared IOKit flag across power and
    display changes without capture, elevation or persistent settings.
    Wake and AC/battery events prompt an immediate refresh through stdin.
    A nonempty per-user lock file marks an outstanding claim. A separate
    `.change` lock serializes startup and release so a concurrent recovery
    can retry a failed release. The last holder releases the claim, preserving
    docked operation. If Desktop cancels startup before acknowledgement,
    the helper recovers abandoned claims and releases any pending hold.
    Termination signals wake the input loop through a separate pipe so
    repeated signals cannot close a reused lock descriptor. Failed releases
    and startup with the switch off run `--restore-power`.
  - Windows runs the shell's bundled `linger-computer-daemon.exe --keep-online`
    to save, set and verify the active plan's AC and battery lid actions and
    idle sleep timeouts. The last holder restores the saved values. Desktop
    retries interrupted restoration with `--restore-power` after failures
    and at startup with the switch off. The helper listens for plan changes
    and session end even without an Electron window. See `apps/computer/AGENTS.md`.
  - Linux runs `systemd-inhibit` or `elogind-inhibit` with blocking
    `handle-lid-switch` and `sleep` locks. It leaves screen locking and
    display timers alone. Missing tools or denied locks leave only the
    Electron request active.
- `src/main/config.ts`: the desktop settings, `<userData>/config.json`. A
  leading UTF-8 byte order mark (Windows PowerShell writes one) is skipped.
  Only a missing file means a new computer: one that exists but cannot be
  read, is not JSON or has the wrong shape stops the start before any module
  runs (setup shows only while `computerId` is unset). The app logs
  `desktop.config_unreadable` with the file and reason and shows a dialog
  naming them, with Try Again (reads it again), Show File and Quit; the file
  is never written over.
- `src/main/local-plugins.ts`: `window.lingerDesktop.plugins.importZip(computerId)` opens
  a native `.zip` file picker in the main process. `plugin-archive.ts` validates
  and extracts ZIP entries (16 MiB archive, 64 entries, 8 MiB per file,
  24 MiB expanded). `plugin-manifest.ts` passes metadata to the active
  Computer's `plugin-manifest` command before publishing it. Explicit platform
  lists must include the current Computer. Only offline catalog inspection in an
  isolated directory accepts other targets. This uses
  discovery's manifest, SVG, YAML frontmatter and Skill size rules. A Skill
  allows 4 MiB per file, 16 MiB total and 64 KiB for `SKILL.md`. If the
  Computer lacks the command, update it before importing. A package cannot claim trust or read a host
  credential file. Desktop accepts composite
  `manifest.json` bundles (`runtime`, `connectors`, `skills/<name>/SKILL.md`) or
  standalone `SKILL.md` archives (synthesizing `manifest.json` from frontmatter).
  Require a version-aware Computer parser and check that each channel command
  is bundled. Like the publisher's package check, ignore
  loose documentation, `docs/`, `tests/` and hidden files beside a plugin,
  without counting them against the ZIP limits. Reject any other file or
  folder, since the plugin may need it. Importing only extracts bundled `bin/`
  executables and `skills/` trees. It downloads and runs nothing, so the plugin
  appears at once. The Computer installs its npm packages from Setup, described
  in the daemon README. All npm declarations require an exact package
  version, even when the command is already installed. Write owner-only
  `~/.lingerx/plugins/<id>/manifest.json` (`0600` in a `0700` directory, plus
  Windows private ACLs) without sending archive bytes or executable commands
  over TeamHub. Check the selected Computer before and after file selection and
  again before publishing. Stage the entire package in a hidden directory
  on the same filesystem and rename it into place in one operation. Count flat
  manifests, plugin directories and live staging reservations against the
  32-plugin limit. Interrupted stages do not occupy IDs or slots, and the next
  import removes those whose Desktop process has ended. Never remove
  a pre-existing folder with no manifest. Ask the owner to move it aside.
  Imported packages start disabled. Replacing a local ZIP requires explicit
  uninstall followed by a fresh import and owner approval.
- `src/main/plugin-marketplace.ts` owns GitHub subscriptions for this Desktop
  profile. The main frame can select a repository and a reviewed release,
  never a download URL or target path. Load the public latest `catalog.json`
  without credentials, keeping the last valid catalog in
  `<userData>/plugin-marketplaces.json` on refresh failure. Leave out entries
  this Desktop cannot read and keep the rest of the catalog. Refresh also caches
  listed icons that match their SHA-256, up to 2 MiB per source. A missing icon
  never fails the refresh. No Git checkout or plugin code runs while browsing. Before
  installing, recheck that the latest catalog still lists the reviewed entry,
  download only its pinned ZIP from the same repository, verify size and SHA-256,
  and refuse a staged package whose capabilities, programs, npm packages,
  connector URLs or local code exceed that entry. The digest binds the
  ZIP to a catalog, not to a verified author.
  Store the reviewed capabilities, local code flag and dependencies with the
  repository, ID, version, ZIP hash and installed content digest in
  `.linger-source`. The digest leaves out `runtime/`, which the Computer installs later.
  The Computer runs unmodified packages from the official repository without its
  switch for unverified plugins. Require an unmodified installation and a newer release
  from the same source for updates. Removing a source keeps installed packages.
  Isolate an invalid cached catalog to its subscription. Preserve unreadable
  cache files with an `.invalid` suffix before restoring the default source.
- `src/main/local-plugins.ts` owns publication and recovery for both import
  paths. Check flat IDs with Computer. During updates keep the previous package
  in the hidden import stage until the new directory moves into place. At
  startup restore the previous directory only if the new directory is still
  staged and the destination is absent. A completed move commits installation
  independently of cleanup and inventory refresh. A changed package
  fingerprint requires fresh approval.

## Diagnostics, Upload & Setup Telemetry

- `src/main/diagnostics.ts`: Diagnostics, "Show Logs" (opens
  `<userData>/logs`) and "Save Diagnostics" (a redacted
  `linger-diagnostics-<time>.zip` in Downloads) for the setup page's failed
  step, the start failure page and the tray; the Web client's Account popover
  ("Save diagnostics…") and error/recovery surfaces (the unreachable
  connection-diagnostics modal, the pure-local `/login` recovery card, and the
  local speech runtime failure card) run the same save through the preload's
  `diagnostics.save`. The zip holds the
  Desktop logs and `config.json`, the installer job JSON, private installer
  region cache (`installer/region.json`, which stores only schema, region,
  timestamp, and method — never proxy URLs or credentials), and logs
  (including the last two `installer --resume` runs' `resume.log`), the
  instance JSON and service logs under each install home. Credential files (`gateway.json`, `caller.key`,
  `control.key`, `credential.json`, `launch.html`, `*.env`, `*.input.json`,
  keys, cookies, databases) never go in, every saved voice key is replaced
  wherever a log printed it, and every text passes through `redact` plus a
  secret-key JSON filter, and the person's home folder becomes `~`. It also
  bundles the newest bounded `localmodels` active source state
  (`runtime/localmodels/state/model-source.json`), state files
  (`runtime/localmodels/state/region.json`, `runtime-index.json`), domain job
  records and logs (`runtime/localmodels/state/{library,speech,tts}/jobs/*.{json,log}`),
  per-model library records (`runtime/localmodels/state/library/models/*.json`),
  kit selection metadata (`tools/localmodels/{active,bundled,rejected}.json`),
  daemon job JSONL streams (`<userData>/computer/state/local-models/jobs/*.jsonl`),
  stack run records (`runtime/localmodels/state/stacks/*.run.json` and `.progress`),
  local deployment records (`runtime/localmodels/state/deployments/local/*.json`),
  and deployment engine logs (`runtime/localmodels/models/deployments/*/server.log` and `engine.log`),
  capped in count and byte size and excluding `byok.json`, `self-hosted.json`,
  `byok-credentials.json`, `api-key` (including speech/TTS sidecar keys), `*.key`, and model weights. `summary.json`
  and `local_server.install_failed` record the installer's own `stage` (such as
  `runtime` vs `services`) and structured `errorCode` / `errorCauseCode`
  alongside the setup UI `step`. It imports no Electron API, so it is tested
  with Windows paths on any platform.
- `src/main/diagnostics-upload.ts`: "Send Diagnostics" (the setup page's Report issue), the
  start failure page and the tray, shown only while a receiver is set up
  (`diagnosticsUploadUrl` in `config.json`, else `HOSTED_DIAGNOSTICS_UPLOAD_URL`, which `build.mjs` bakes
  in from the release pipeline's `LINGER_DIAGNOSTICS_UPLOAD_URL` secret and
  leaves unset in other builds). `DiagnosticsSender` builds the zip
  into `<userData>/diagnostics-outbox`, waits for consent showing every file,
  the size and the host, uploads it with the
  [`linger.diagnostics-upload/v1`](../../diagnostics-upload.md)
  protocol and shows the receiver's report id; a retryable failure keeps the
  zip for Try Again. The setup page draws the flow itself; the tray and the
  start failure page use native dialogs (`diagnostics-dialogs.ts`).
- `src/main/setup-telemetry.ts`: one-time post-update anonymous setup telemetry
  (`docs/setup-telemetry.md`). Uses `setupTelemetryUrl` in `config.json`, else
  `HOSTED_SETUP_TELEMETRY_URL` baked in by `build.mjs` from the
  `LINGER_SETUP_TELEMETRY_URL` Actions secret (`scripts/diagnostics-upload-url.mjs`).
  First launch records `setupTelemetryBaselineVersion` without prompting; only a
  subsequent SemVer upgrade (`compareVersions(current, baseline) > 0`) with a
  configured receiver becomes eligible, and any decision immediately persists
  `setupTelemetryPrompted: true`. Clicking Share sends one fire-and-forget `POST`
  with strictly six anonymous fields (`deployment_id`, `os_type`, `os_version`,
  `ram_tier`, `app_version`, `channel`) and a matching `X-Linger-Channel` header
  (resolved dynamically at send time via `resolveSetupTelemetryChannel`: active
  non-`stable` 2+1 release channel from `BundleStore.currentRelease()`, else
  SemVer prerelease suffix `-beta*`/`-rc*` -> `"beta"` or other prerelease ->
  `"canary"`, else `LINGER_UPDATE_CHANNEL` via `configuredUpdateChannelEnv()`,
  else `config.updateChannel` defaulting to `"stable"`).

## Window Manager, Voice Window, Shell, i18n, Preload & Pi Prewarm

- `src/main/window-manager.ts`: one `BaseWindow` with two views, the title bar
  (`app://shell/titlebar`) and the SPA. macOS keeps native traffic lights,
  Windows uses `titleBarOverlay`, Linux draws its own controls. The title bar
  shows only the name Linger: no navigation buttons and no server address.
  Closing hides
  the window to the tray when a tray host can reopen it; on Linux,
  `TrayModule.checkAvailable()` probes `org.freedesktop.DBus.NameHasOwner` and
  `IsStatusNotifierHostRegistered` live on close (`src/main/linux-tray-probe.ts`),
  and only a confirmed registered host allows hiding. If `DBUS_SESSION_BUS_ADDRESS`
  is unset, the probe runs only when an absolute `XDG_RUNTIME_DIR` contains
  a `bus` socket. Without a reachable host, close requests an orderly quit
  and `tray.linux_host_unavailable` records the reason. Closing the setup
  window quits the app while un-enrolled and
  idle/failed, and stays alive when an installation (`preparing`/`installing`/`ready`),
  subscription runtime install/sign-in, Windows NVIDIA driver install, or visible
  main window is active; opening Linger again (a second launch, the Dock, the
  tray) shows setup until the computer is enrolled (`app-window.ts`), the main
  window after. `AppLifecycle` in `app-window.ts` queues `second-instance` and
  `activate` requests arriving before `ModuleHost.start()` finishes and flushes
  them once modules start (dropping them on quit or startup failure), and
  `SetupWindowModule.showApp()` / `show()` ignore calls before start or after
  stop. The main window's server form
  without a server says Back to Setup instead of Cancel.
  Main window loading policy (`windowLoadDecision` in `src/main/navigation.ts`):
  all server loads (`boot`, `local_ready`, `resume_ready`, `resume_revived`,
  `server_changed`, `port_moved`, `retry`, `prewarm`) pass through one decision
  helper so duplicate `loadURL` calls on hot start are skipped when the target
  origin is already loaded or pending without a shell page or load failure,
  while `resume_revived` (emitted when `--resume` reports a cold start)
  reloads the same origin without hijacking a window
  viewing another server. `BaseWindow`
  is created with `show: false` and revealed on the first `did-finish-load` or
  `did-fail-load` after `show()`, with a short 1500 ms timeout fallback so a
  stalled load still reveals the window; `preloadAuthenticated` loads the
  enrolled server in the hidden window without showing it, and `prewarmAssets`
  warms `/` and `/assets/*` in `session.defaultSession`'s HTTP cache. Setup
  handoff (`finish` -> `WindowManager.openFromSetup()`) verifies a hidden
  preloaded window is cleanly loaded on the server origin and not showing a Web
  route error surface (bounded 250 ms DOM probe for `[data-route-error-surface]`
  or legacy `main.unreachable-stage[data-state]`), reloading while hidden if it
  failed or landed on an error surface and waiting on `#pendingShow` if a
  preload is still in flight. Reopening a hidden window via `show()` likewise
  reloads when it is stuck on a failed load
  (`showingShellPage === "none" && loadFailed`) or `app://offline` for a
  configured server, while leaving `starting` and `start-failed` shell recovery
  pages intact. On
  launch the window loads `serverUrl` without a blocking HTTP probe; if
  `did-fail-load` fires for the current `serverUrl` and
  `localServer.isStarting(serverUrl)` sees an active resume (or a valid
  matching `local-server.json` before `LocalServer.start()` runs), it shows the
  Starting page instead of `offline.html`; stale failures from an older port
  are ignored. `window.did_finish_load` logs
  `{ reason, duration_ms, target }` with origin + pathname only (never query or
  hash), and `LocalServer` resume emits `local_server.resume_started`,
  `local_server.resume_stage` (`stage`, `ms`),
  `local_server.installer_resume_timings` (`path`, `probe_ms`, `total_ms`, and
  optional stage durations when reported by `installer.js --resume`),
  `local_server.resume_succeeded` (`total_ms`), and `local_server.resume_failed`
  (`stage`, `total_ms`,
  redacted `error` bounded to 500 chars with query/hash stripped). A resume
  whose saved BYOK gateway did not come back still succeeds and logs
  `local_server.byok_gateway_unavailable` (`code`, `message`); the Computer
  mounts the gateway again before the next Run on it. Once ready, a server
  the window shows can still stop: its supervisor restarts it, and the
  desktop resumes it like a launch when it does not answer
  (`local_server.unreachable_resume` with `trigger`): at once on
  `local-server.retry`, and after `UNREACHABLE_GRACE_MS` (longer than the
  supervisor's restart delays) on `local-server.unreachable` (WindowManager
  emits it when it shows `offline.html` for a failed load) or the
  `WATCH_MS` watch. Readiness probes (`answers`) check `HEAD /readyz` first
  (falling back to `HEAD /` when an older server returns 404) so a web host
  whose TeamHub or database upstream is down is not mistaken for ready. Those
  two resume at most once a minute, and only after
  `UNREACHABLE_PROBES` checks in a row spread over the grace went unanswered,
  each allowed `UNREACHABLE_PROBE_TIMEOUT_MS` (longer than the launch's 1 s
  fast check), so a server slowed by heavy load is not taken for a stopped
  one; a resume that fails shows the start failure page as on launch.
- `src/main/voice-window.ts`: the floating voice window. Electron cannot open
  Document Picture-in-Picture windows, so the SPA opens a small native window
  with `window.open("")` under the target `linger-voice-window-<n>`
  (`voiceWindowRequest` in `navigation.ts` allows only that, from the server's
  page; every other `window.open` is still denied) and renders its Voice Mode
  or Recording window into it, so the call and its state stay in the main
  page. The window is always on top (on every macOS Space), has no
  parent so it stays up when the main window is minimized or closed to the
  tray, and closes with the page (reload, crash, main window closed). On Linux,
  a direct user/WM `close` (never main-process teardown) cancels Electron's
  default `beforeunload`/graceful-close wait on the `about:blank` popup and
  calls `child.destroy()`, which emits `closed` and destroys the guest
  `WebContents` so X11 never leaves a lingering CDP target or traps Voice Mode
  open; macOS and Windows keep normal `close` / `pagehide` dispatch for older
  Web releases, and `closed` notifies the opener over `voice-window.closed`
  with the window's frame name on all platforms.
  While it is open the page is not background-throttled. Only a window the main
  page
  itself opened is kept; one from a frame in it is destroyed. It opens at the
  bottom right of the main window's screen. Recording (`linger-voice-window-<n>`)
  keeps its native title bar and resizes down to 240x96. On macOS (`darwin`)
  and Windows (`win32`), Voice Mode (`linger-voice-window-island-inset-<n>`,
  negotiated via `lingerDesktop.voiceWindow.framelessIsland` and
  `framelessIslandInset`, while legacy `linger-voice-window-island-<n>` pages
  keep `inset: 0` at `360x48` for mixed-version compatibility) opens as a
  frameless transparent capsule (`392x80`, wrapping the `360x48` pill in a
  16 px transparent outer shadow buffer so CSS draws the floating drop shadow
  while `hasShadow: false`, `roundedCorners: false`, and on Windows
  `thickFrame: false` prevent macOS's 1 px dark NSWindow border line and
  Windows DWM rectangular frame/shadow/focus-loss corner artifacts outside the
  CSS pill, and initial placement subtracts the inset so the visible pill keeps
  the same 24 px screen margin), with explicit initial bounds clamped to the
  display work area so Chromium's `window.open` popup minimum height does not
  clamp it and `resizable: false` throughout to avoid Electron's unsupported
  resizable-transparent window combination, matching the in-page pill and moved
  via `-webkit-app-region: drag`; expanding or collapsing the conversation
  drawer resizes it programmatically through `lingerDesktop.voiceWindow.setBounds`
  (`IPC.voiceWindowSetBounds`, clamping both `setMinimumSize` and `setBounds`
  to the display work area, returning `{ applied, bounds }` measured from the
  native window so the SPA never assumes an unapplied resize, returning to
  `360x48` plus any active banner/footer and shadow buffer when collapsed and at
  least `360x200` plus shadow buffer when expanded). Linux stays on the
  framed window path because transparent windows depend on an active
  compositor. Its title is the one
  the page gives it in the interface language (in English, "Meeting"); a blank
  title keeps "Linger". It cannot be minimized, and closing it ends the call or
  the recording. `lingerDesktop.voiceWindow.floats` tells the SPA the app
  supports floating voice windows (an app without `voiceWindow` keeps in-page
  windows), and `lingerDesktop.voiceWindow.showMainWindow` (main-frame
  same-origin IPC) restores and focuses the main window when a floating voice
  window navigates it (for example to Settings › Voice).
  Stacking (`voiceWindowLevel`, `voiceWindowOptions`): macOS floats it at
  `floating` on every Space and over full-screen apps; Windows and Linux use
  `pop-up-menu`, because Electron moves a Windows window at the levels up to
  `status` behind the taskbar each time it is activated. It is left out of
  the Windows taskbar. The main window showing, restoring or taking focus,
  and a display being added, removed or changed, call `setAlwaysOnTop(true)`
  again, which only restacks it; never toggle it off and on (on Windows that
  drops other apps' always-on-top windows).
- `src/shell/*.html`: app-owned pages (title bar, offline/setup page). They
  have no network access and talk to the main process via `src/preload/shell.ts`.
  Their text lives in the `*.messages.ts` beside them; the main process
  serves each page through `localizePage` (`src/i18n/page.ts`), which adds the
  page's messages in the current language and the small runtime in
  `src/shell/messages.html` (`t`, `tSpans`, and `data-t` / `data-t-<attribute>`
  fill-in). Markup carries message names, never English or translated text.
  The setup page stays sandboxed with `window.open` and navigation blocked;
  its NVIDIA driver links call
  `setup.run({ op: "external.open", url })`, which accepts only the exact
  HTTPS URLs listed in `SETUP_EXTERNAL_URLS` (`src/shared/setup.ts`) and opens
  them through `shell.openExternal`.
- `src/i18n`: the shell's languages (English and Simplified Chinese) on the
  shared core `@linger/service-kit/messages`. `language.ts` matches a language
  and formats messages; `locales/zh-CN.json` is the shell's Chinese catalog,
  one namespace per `*.messages.ts`, following the Web glossary
  (`apps/web/src/i18n/locales/zh-CN.glossary.md`). `catalog.test.ts` finds
  every `*.messages.ts` and fails on a missing or extra translation, a changed
  placeholder or tag, or a page naming a message it lacks.
- `src/main/language.ts`: Language. The shell follows the language picked in
  the Web client's Settings, which the SPA reports (`language.set`) once a
  choice is stored; the main process keeps it in its config. Before any
  choice it follows the system's preferred languages (Simplified Chinese for
  `zh`, `zh-CN`, `zh-Hans-*`; English otherwise). A change emits
  `language.changed`: the tray menu and status rebuild, the title bar reloads,
  and the offline page takes it on its next load. The setup page takes the
  language when it opens; it runs before the SPA has ever reported one, so it
  uses the stored choice or the system's language. Main-process text (menus,
  dialogs, notifications) uses `Language.t` with the messages in
  `src/main/*.messages.ts`; a message missing from the catalog shows in
  English. Errors from transfers and servers stay in English.
- `src/preload/index.ts`: the only SPA API, `window.lingerDesktop`. Its
  `update` reads the Updater's state (without the release page URL) and runs
  the tray's install and check, for the SPA's account menu; `settings` exposes
  `preventSleep` (`get`, `set`, `onChange`) and the optional read-only
  `closedLid` status so Settings › General and a local host's Settings › Phones
  mirror the tray's Keep Online toggle. `driverUpdate`
  (`src/main/driver-updater.ts`, `src/main/windows-driver-platform.ts`) detects
  and launches NVIDIA App / GeForce Experience on Windows, opens the allowlisted
  NVIDIA download/guide URLs, and on Windows x64 runs verified one-click GeForce
  RTX DCH WHQL downloads (allowlisted CDN, Windows Authenticode check, elevated
  `-s -noreboot -noeula` install, `PowerGuard` sleep block, and `config.json`
  `pendingDriverUpdate` post-reboot resume) with `getInstallState` /
  `onInstallState` / `startInstall` / `clearInstallState`; and
  `localServer.owned()` reports whether the window points at this app's own
  local installation regardless of startup/resume readiness, so the SPA can hide
  CLI daemon download entry points even during hot start or install-time
  preload; and optional `piRuntime.prewarm(reason)` (main-frame, same-origin
  guarded `pi-runtime.prewarm`) lets Settings › Models trigger intent-based Pi
  prewarming on the local Desktop computer.
- `src/main/bundled-pi-prewarm.ts`: `BundledPiPrewarmer` silently runs the
  bundled Pi CLI (`resources/cli/computer-tools/bin/pi.exe` on Windows,
  `bin/pi` on POSIX) with hardcoded `["--version"]` and sanitized child
  environment (`ELECTRON_RUN_AS_NODE`, `NODE_PATH`, and `NODE_OPTIONS`
  stripped) at most once per app session to warm OS/AV scanning and Node.js
  compile cache. It never runs on app startup, initial setup load, auto-advice,
  arrow-key traversal across setup cards, or any Codex, Claude Code,
  Antigravity, Subscription, remote-computer, or Voice path; it triggers only
  on explicit user intent for Local Model, BYOK, or Pi in the Setup wizard
  (`local.pi.prewarm` on explicit card click/commit, continuing into Local/BYOK
  settings, opening the sign-in BYOK form, or deterministic Pi-only setup
  commands) or Settings › Models on this local Desktop computer (when already
  on `local`/`byok`, when explicitly opening the `BYOK` tab, or when initiating
  a local model `Download`, `Load`, or `Use for Agents` action — never when a
  Subscription computer opens Settings › Models or visits `Voice`). A bounded
  45 s timeout and a `BundledPiPrewarm` shutdown module in `ModuleHost.stop()`
  tear down any in-flight process tree (`taskkill /T /F` with direct
  `child.kill()` fallback on spawn error, non-zero exit, or `stopWaitMs`
  timeout on Windows; `SIGTERM` -> `SIGKILL` on POSIX, bounded to 2.5 s) so
  quit, restart, and updates never leak handles.
- `src/shared/api.ts`, `src/shared/shell.ts`: preload contract types and IPC
  channel names.

## Important Conventions

- Brand artwork lives in `apps/assets/logo`. Its exporter synchronizes desktop
  resources; macOS tray assets contain only the monochrome L and dot, while
  other platforms use the full-color dark tile with runtime status badges.

- Business logic stays in the main process or the backend. The daemon only
  executes Runner commands.
- The gateway credential lives only in the credential file and the daemon's
  environment, never in `config.json` or logs. Never log cookies, credentials
  or channel bodies.
- Every IPC handler checks that the sender frame is on the configured server
  origin and validates input with zod. The SPA cannot change the server URL.
  `localModelsStorage` (`src/main/local-models-storage.ts`, exposed on
  `window.lingerDesktop.localModelsStorage`) additionally requires the main
  window's `mainFrame`. Its root is `<base_dir>/models`, where `base_dir` is
  the `LINGER_LOCALMODELS_BASE_DIR` of the environment the Computer daemon
  launches with (`ComputerDaemonModule.localmodelsBaseDirectory()`), never
  renderer input. It canonicalizes with `realpath` to enforce strict
  containment, passes only the root itself to `shell.openPath`, reveals every
  file or directory below it with `shell.showItemInFolder` (a macOS `.app`
  bundle is never launched), and reports a headless Linux session or a
  failing `xdg-open` as `OPEN_FAILED`.
- `artifactFolders` (`src/main/artifact-folders.ts`, exposed on
  `window.lingerDesktop.artifactFolders`) also requires the trusted main window
  `mainFrame` and caches downloaded publication-group ZIP archives strictly
  under `<userData>/artifact-folders/<publicationGroupId>/` (never accepting a
  filesystem path or URL from the renderer). It fetches `/archive.zip` from the
  configured `serverUrl` via the window session, enforces zip-slip, symlink,
  count (`<= 64`), single-file (`<= 50 MiB`), and total-size (`<= 512 MiB`)
  limits during extraction, cancels in-flight fetches on `DesktopIpcModule.stop()`,
  reveals macOS executable package extensions / `Contents/Info.plist` folders
  in Finder via `shell.showItemInFolder` instead of `shell.openPath`, and
  provides `downloadZip` / `revealZip` to save archives atomically without
  clobbering under the user's Downloads directory and reveal or transparently
  re-download them if moved or deleted.
- `artifactFiles` (`src/main/artifact-files.ts`, exposed on
  `window.lingerDesktop.artifactFiles`) shares the same trusted main-frame IPC
  guard and manages single-file `openWithDefaultApp`, `downloadFile`, and
  `revealInFolder`. Immutable versions cache privately (`0o600`) under
  `<userData>/artifact-files/v-<versionId>/`, while mutable unversioned
  documents always re-fetch fresh from `/v0/documents/{documentId}/downloads`.
  User downloads are placed atomically without clobbering in the OS Downloads
  directory (`placeFileWithoutClobber`). HTML artifacts (`.html`/`.htm`) opened
  via `openWithDefaultApp` request a signed `/v0/document-versions/{id}/preview-sessions`
  URL and launch the system browser (`shell.openExternal` / Linux `xdg-open`)
  directly on the preview HTTP origin instead of `file://`, preserving
  `isSecureContext` and relative sibling assets. Direct launches via
  `shell.openPath` (or Linux `xdg-open`) enforce the canonical
  `@linger/service-kit/executable-artifact` blocklist against request metadata,
  server `Content-Type` / `Content-Disposition` headers, and final on-disk
  filenames.
- `context-menu.ts` (`src/main/context-menu.ts`) attaches a localized native
  Electron `context-menu` handler to the main content view (providing Copy
  Image, Save Image As…, Copy Link Address, and standard text edit items while
  yielding automatically to renderer `preventDefault()` custom menus).
- Keep Electron imports out of files with unit tests; inject Electron APIs.
