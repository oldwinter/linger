# Desktop Local Server & Setup Reference

> Extracted verbatim from `apps/desktop/AGENTS.md`. Covers `src/main/local-server.ts`, setup flow, onboarding UI, local models / BYOK / subscription, local identity HMAC proof, proxy routing, port moves, source upgrades, recovery, and pre-staging.

## LocalServer & Setup

- `src/main/local-server.ts`: LocalServer, the setup page's install
  path. Install preflight rejects a previously refused location, checks
  location writability, and on Windows checks both the install home and the
  Computer daemon directory (`<userData>/computer`) non-destructively via
  `windowsPrivateLocation` before migrating settings, pruning unused source
  folders, fetching Node or unpacking, so private-path validation failures
  (such as symlink/junction ancestors or foreign target ownership) fail
  immediately with the offending ancestor path or SID instead of after
  enrollment. A rejected selection blocks install until the user chooses a
  valid folder or resets to the default. Setup reuses the pinned Node.js
  binary shipped with Computer
  tools (`resources/runtime/bin/node(.exe)` via `bundledNodePath`, copied and
  SHA-256 verified into `<home>/desktop/node/v<version>/`, falling back to
  legacy bundled manifests or downloading in the download region's order,
  `scripts/installs/README.md`) and unpacks the linger source package
  into the install location (the default home, or a folder picked in
  setup, which shows the location only when the default one has a problem
  or too little free space). The selected folder's disk must have enough
  room for the services (`LOCATION_FREE_BYTES`) plus the local model when it
  is the source (the model picked in setup, priced by its check, else the
  kit's pick): `freeDiskBytes` performs a read-only `statfs`
  pre-check (refreshed when opening Setup, picking or resetting a folder,
  rechecking, or refocusing Setup) so the setup page warns by plan, and
  `checkLocation` enforces write access and free space on all platforms
  before unpacking. Windows also validates private access when a folder is
  picked. Tar runs inside the target with relative paths, falling back to
  the pure-Node extractor when `tar.exe` is missing with `ENOENT` on stripped
  Windows images or when the archive path is non-ASCII (which `tar.exe`
  reads in the ANSI code page). The
  finished folder is moved into place with `renameRetrying`, which waits out
  Windows' short-lived locks on new files, and starts the bundled
  `dist/installer/installer.js` headless (`--no-open`), which runs every
  service natively. It drives the installer's local API itself (`InstallerApi`):
  the session from `installer/launch.html`, one job for instance `desktop`
  with the chosen AI runtime and local models, then the job's progress, which
  the setup page shows as one progress bar with one short line that changes
  with the step (a download, such as the local model's, folds into the same
  line with its bytes); there is no checklist and no timings. The page's
  animated element is Linger's mark, the wedge and dot of
  `apps/web/public/favicon.svg` embedded verbatim. While installing it is a
  pale outline that an ink trace draws around as the bar fills (the trace
  follows the bar's value), with the dot's ring pulsing; a failure greys it
  with the trace stopped. When the job completes the bar fills, folds up
  into the mark, the mark fills with ink, its dot pops with one ripple and
  its check draws, and "Linger is ready" and Open Linger rise in while the
  agent cards settle (about 1.5 s, no confetti). Every motion moves only
  transform and opacity, except the trace's `stroke-dashoffset`; with
  `prefers-reduced-motion` nothing flies, bounces, pulses or draws, and parts
  fade in briefly instead. Each Install
  is a new attempt: its timers and bar start over, and the bar never moves
  back within one. A failure shows the full error message with Back to choices
  (returning to step 1 to pick another source or adjust settings) and Report
  issue: Send Diagnostics' consent flow when a receiver is set up, else Save
  Diagnostics to Downloads. There is no
  installer window. When the job waits for the runtime sign-in (its
  `runtime` stage `waiting_user`, or `RUNTIME_AUTH_REQUIRED`), it asks the
  installer (`GET /api/runtime-login`) whether the runtime is signed in
  after all; only when it is not does a "Sign in to <Runtime>" step show,
  with a dialog. Authorize starts the runtime's own login through the
  installer (`POST /api/runtime-login`). On macOS and Windows the runtime
  opens the browser on its localhost callback page itself. On Linux Desktop
  asks for Codex's `method: "browser"` login, which keeps the CLI from
  opening a browser, and opens the link itself through `xdg-open`, waiting
  for its result (`open-url.ts`), because Electron's `shell.openExternal`
  never reports failure there; when no browser opens the dialog says so.
  "Use a code on another device" restarts Codex with `method: "device"` on
  any platform, and Desktop opens that device page too. While a login runs
  the dialog shows its link with Open in browser and Copy link, and a
  Codex device code with Copy code; it checks every few seconds, closes
  once signed in and brings the window forward. A failed login's `reason`
  (`unavailable`, `timed_out`, `ended`) picks its message. Claude Code's
  paste-code form sits behind "Having trouble?"; Cancel stops the login
  (`DELETE /api/runtime-login`); the
  dialog also offers installing another runtime instead (a new job with
  that `setupChoice`). No sign-in secret passes through the page. The
  dialog also offers BYOK, with the same form as the BYOK source's
  (`byokFields` in `setup.html`): a base URL used verbatim, an optional path
  (default `/v1`) and endpoint (default the runtime's own), key and model.
  Its refresh button and Test run the installer headless
  (`--list-byok-models`, `--check-byok`, the endpoint and key on stdin),
  which lists `base + path + /models` and sends one request to
  `base + path + endpoint` in the format the page derived from that address.
  Then it saves the installed runtime's executable and profile paths
  from the live completed job as `runtimeEnvironment` in the
  Desktop config. After sign-in, when reusing a completed job, or when the installer
  omits the runtime, it reads `GET /api/instances/desktop/runtime` for the current
  environment. The job's setup choice identifies the runtime for sign-in when available.
  On Windows that lookup can take minutes (#385, #549): the
  desktop waits for it while the installer answers, asks again after a
  dropped connection (the installer joins the running lookup), and gives up
  only after `RUNTIME_LOOKUP_LIMIT_MS` (10 minutes) with the typed `failure`
  `runtime_lookup_timed_out` or, once unreachable for the reconnect window,
  `runtime_lookup_unreachable`; the setup page words both. An install job
  the installer stops answering for that window fails with
  `installer_unreachable`, worded without asking to try again; any failed
  install shows the full error message with Back to choices and Report issue.
  After 15 seconds
  the status carries `waiting: "runtime"` and the page says what the bar
  waits on. Desktop also saves the runtime its `setupChoice` runs (`local-models` runs
  on Pi) as `preferredRuntime`. The daemon config carries that as
  `preferred_runtime`, and the daemon marks that runtime's diagnostic
  `preferred`, so TeamHub creates Another Me and the starter Agents on it
  while it is ready instead of on the first ready runtime. Then it signs in
  with the local owner account, switches the window to the server and
  enrolls this computer, so setup ends on a clean passwordless "Linger is ready"
  screen (title + "Open Linger" button, without exposing email/password or a
  redundant subtitle). The main process still keeps the owner-only
  `local-account.json` file (`setup-account.ts`) and `local.account.*` IPC
  handlers for internal/backward compatibility, while the ready page never
  renders local credentials. When the
  installer set a database from the earlier Simplex app aside
  (`simplex-backup-*` in the instance, see the local-installation package),
  the desktop logs `local_server.legacy_data_set_aside`, clears its
  enrollment so it enrolls this computer again in the fresh database, keeps
  that folder as `legacyBackup` in its config so this happens once, and the
  ready screen says where the earlier data went. On `/login` in pure-local
  Desktop mode (`window.lingerDesktop.localServer.owned()`), the web app
  silently runs `localAccount.available()` + `localAccount.signIn()` without
  rendering an email/password form (falling back to a minimal Retry / Save
  diagnostics recovery card if local services are not yet ready); `available()`
  is true only while the window shows the origin in `local-server.json`, the
  services are `ready` and TeamHub proves it is this installation's server
  (one check per 2 s at most). The proof: `proveLocalServer` posts a fresh
  32-byte nonce to TeamHub's own port (`POST /v0/local/identity` on
  `127.0.0.1:<source.ports.teamhub>` from `instance.json`) and compares,
  in constant time, its HMAC-SHA256 under `TEAMHUB_LOCAL_IDENTITY_KEY` (the
  instance's private `local-identity.key`, read by `readLocalIdentity`) over
  the nonce and the window's origin. The installer puts the key only in
  TeamHub's process environment, never in `services.env`, `native.env` or
  another service's environment, so no other local service can answer. A
  new key restarts TeamHub. It asks TeamHub's port rather than the web
  port, which a program could take and relay through. "Sign in with this
  computer's account": `localAccount.signIn()` (and install-time owner
  sign-in) first tries passwordless `signInWithLocalIdentity`, which proves
  the server and then posts a fresh nonce, Unix timestamp and domain-separated
  HMAC-SHA256 proof to `POST /v0/local/session` on TeamHub's port to mint a
  long-lived local owner session without reading `local-account.json`
  (surviving password and email changes, and refreshing the saved email in
  `local-account.json` from the verified `identity.account.email` payload);
  if an older TeamHub answers 404, it falls back
  to reading `local-account.json` in the main process and signing in with
  `signInWithPassword`. After the SPA changes the login email in Settings
  (`POST /v0/account/email`), it calls `window.lingerDesktop.localAccount.syncEmail()`
  (`local-account.sync-email`), which uses `fetchLocalOwnerEmail` (verifying
  the server, probing `POST /v0/local/session` for `identity.account.email`,
  and immediately logging that probe session out) to update `local-account.json`
  through `writeLocalLoginEmail` without trusting any renderer-supplied email
  and logs `local_server.account_email_synced`. After changing the password in
  Settings (`POST /v0/account/password`), the SPA calls
  `window.lingerDesktop.localAccount.syncPassword(newPassword)`
  (`local-account.sync-password`), which verifies the new password directly
  against the installed TeamHub server (`POST /v0/auth/login`, immediately
  logging the verification session out) before updating `local-account.json`
  through `writeLocalLoginPassword` and logging
  `local_server.account_password_synced`. On a 401 from TeamHub, the SPA silently calls
  `localAccount.signIn()` (with a 30 s failure cooldown and concurrent
  deduplication) unless the person explicitly logged out (persisted in
  `localStorage` across app restarts and new windows until the user signs back
  in), in which case it stays on `/login`. A failed
  proof logs `local_server.identity_unverified`
  with a reason (never the key, nonce or proof) and says "Linger on this
  computer is not responding."; the page gets only `{ ok }` or the reason it
  failed (mapped by status and error kind by `signInFailure`), never the
  password. Known gap: the proof covers TeamHub, not the web listener. If
  the web process dies and another program takes the web port while
  TeamHub stays up, the proof still passes and the sign-in sets the session
  cookies for the web origin, which that program then receives. The
  password never leaves for it, but the session does. Asking the web origin
  for a proof would not help, because the web server forwards `/v0` to
  TeamHub and a relay forwards it the same way; a fix needs a check that
  the web port belongs to the web process the installer started. Every
  existing session cookie for the origin has the same exposure.
  On a Mac older than `MIN_MACOS` (14.0, the `LSMinimumSystemVersion`
  `packaging/mac/package.py` writes), read with Electron's
  `process.getSystemVersion()`, it neither fetches Node.js nor runs the
  installer, and the failed step says "Linger needs macOS 14.0 or later.
  This Mac runs macOS <version>. Update macOS in System Settings > General >
  Software Update, then try again."; see
  [Packaging Details](../../desktop-release.md#packaging-details) for
  where the minimum comes from.
  The welcome has three steps in one window of fixed size, with the main
  button in a fixed place (`data-stage` on the section: `intro`,
  `choose`, `settings`, `profile`). The intro shows only the mark and "Welcome to
  Linger"; its outline draws, it fills with ink, the dot drops in with one
  soft bounce, and the words rise. It never waits for the check of this
  computer: after `introMs` (2.6 s, 1.2 s with reduced motion; the page
  tests pass 0 unless they watch the intro) the mark flies along a curve
  into the picked card's mark (a
  shared-element move with a soft spring, about 780 ms) while the title
  fades and the cards rise in one after another. Step 1 ("Create your first
  agent") offers three source cards, each a title and one short line: Local
  model ("Running AI models on this device"), Model API key ("Connect with
  your own model API key") and Subscription ("Use your existing AI
  subscription"). Every card
  carries the same mark, with no colour per source: the picked one fills
  with ink and its dot pops in, the others show only its outline.
  Subscription is initially selected. Probe subscription CLIs independently
  on entry. Only a Local model selection or recheck may start the local
  eligibility check and any required Kit download. During that check the card
  says "Checking this computer…" and the model details stay disabled until
  the answer arrives. Do not move a selection when a probe completes.
  A local model that cannot run, or is held, shows its card
  disabled ("Not available here" or "Temporarily unavailable") with the reason and any
  Check again / driver actions inside the Local model card itself (keeping
  step 1 card heights and stage top offset stable across check completion),
  and Continue stays off while it is picked; a
  failed check says "Couldn't check this computer." Model API key and Subscription
  never wait for the check or use its answer. Step 2 (`settings`) shows the
  chosen source's settings with a one-line context lead, Workspace folder,
  Back (or Escape) and Continue. Step 3 (`profile`) collects a required
  display name (UTF-8 `<= 120` bytes) and an optional custom avatar via the
  clickable letter-avatar preview (aligning with Settings: JPEG/PNG/WebP
  client-side scaled to `<= 512px` and encoded to `<= 512 KiB` JPEG), with Back
  (or Escape) and Set up workspace before entering Step 4 (`installing`).
  `LocalServerModule.#applyProfile` applies the chosen profile best-effort via
  `PATCH /v0/tenants/{tenant}/account-profile` (sending `name`, UTF-8
  `<= 120` bytes, and optional `avatar_image`) before the workspace opens. The install location shows only
  when the default one fails its check, with the error and Change inline;
  setup takes no app keys. The Local model installs Pi with the planned
  model (`runtime: "local"`). Step 1 previews the eligible local model name and
  `PolyStrata` engine in the Local model card subtitle when catalog metadata is
  available. Step 2 shows it as a card: clean base name (`displayName` when
  present, else the kit name with any redundant ` · <engine>` suffix stripped
  when multiple engines exist), publisher (plus the inference engine suffix
  when the picker lists 2+ distinct engines), structured `Recommended` /
  `quantFidelity` / `PolyStrata` badges, `baselineComparison` savings line,
  quality (keeping the peer `docs/local-inference.md` names for high-fidelity
  builds while falling back to score bands for compact/ultra-compact builds),
  estimated speed, context window when reported, and a memory bar that splits
  discrete GPU VRAM from hybrid host System RAM on `fit === "gpu"` with
  `hostRamBytes > 0` instead of plotting VRAM against System RAM. Change opens
  a sheet that slides up with every model the kit lists here
  (`localModels.models`, from `listSetupModels` in the local-installation
  package), grouped cleanly by `groupId` when sibling builds share a family:
  name, publisher/quant/context/savings, size, engine chip (`llama.cpp` /
  `PolyStrata` / `Strata`, carrying `engineLabel` as its tooltip) whenever 2+
  distinct engines appear or an accelerated engine is listed, Best fit / Fastest
  / fidelity chips, and small Quality and Speed bars from the kit's numbers; a
  model that cannot fit is dimmed with its structured reason (`GPU_UNSUPPORTED`,
  `DRIVER_UPDATE_REQUIRED`, `DISK_INSUFFICIENT`, discrete GPU VRAM size when
  `memoryKind === "vram"`, or system/unified memory rounded up to a common tier
  of which a model may use three quarters, with 6% tolerance for hardware- or
  iGPU-reserved host RAM so a 64 GB machine at ~63.4 GiB never reports needing
  64 GB). When local models are ineligible, held, or have no fitting catalog
  model, Change stays hidden and disabled and any open model sheet closes.
  Step 4 names the accelerated engine (e.g. "Downloading PolyStrata engine")
  while downloading it. Setup's words name no operating system except
  where a step is truly specific to one (the macOS permissions). A pick other than the kit's is priced again for
  this computer (`local.model.check`, the answer as state's `modelCheck`);
  Install waits for it and passes `model` only when one was picked. A check
  refused for its ports (`PORTS_IN_USE`, `PORT_PROBE_FAILED`) says so, and
  picking a refused model again checks it again. BYOK
  asks for the URL, API key and Model ID (with a refresh button that lists
  `/models` into the model combobox via `local.byok.models` and a `Test` button
  that checks the endpoint via `local.byok.check` inline) and always runs on Pi
  (`runtime: "pi"`); the URL picks the format (a path ending in a format's
  endpoint such as `/messages` or `/chat/completions` uses that format, a
  bare host gets `/v1`), and Install also checks the endpoint quietly
  (`local.byok.check`), showing an inline error only when it fails: the
  usual codes (`BYOK_UNREACHABLE`, `BYOK_CHECK_TIMEOUT`, `BYOK_AUTH_FAILED`,
  `BYOK_NOT_FOUND`, `BYOK_UPSTREAM_REJECTED`) get one short line, any other
  keeps the check's own message.
  Subscription lists Claude Code and Codex, each a name and one status
  line (Not connected, Preparing… with a bar, Authorizing…,
  Connected), read from this computer through the
  installer's headless commands (`setup-sources.ts`: `--runtime-status`,
  `--prepare-runtime`, `--runtime-login`); Claude Code and Codex offer a
  unified Connect button that installs the runtime when needed (`Preparing…`
  with a progress bar) and then automatically continues into OAuth
  authorization (`Authorizing…`, with the link, a code to paste or a device
  code, and Cancel) while the user stays on the Subscription settings step.
  Pi has no row: the installer installs
  it by itself when a source needs it. Continue is enabled
  only while Claude Code or Codex is connected and no subscription runtime is
  preparing or authorizing. With both connected, Codex is the default runtime and Claude Code
  is configured too (`linkedRuntimes`, `linked-runtimes.json` in the
  instance). BYOK and Subscription download no local model; Settings ›
  Models adds one later. While the Local model's installation downloads,
  its wait offers "Use Subscription or a model API key meanwhile"
  (`local.leave-local`), back to step 1: the installer's job is cancelled,
  the model keeps downloading into the model library in the background
  (`--download-local-model`, for Settings › Models), step 1's Local
  model card says "Downloading · NN%" and step 2 of the other source shows
  "Local model NN%". Setup asks nothing about the
  sign-in: the installer gives a new installation's owner `admin@gmail.com`
  (`DEFAULT_OWNER_EMAIL`) and a generated password in the owner-only
  `local-account.json`, and an existing or upgraded installation keeps its
  own. The ready screen stays completely passwordless (only the title, "Open
  Linger" CTA, and any legacy Simplex backup note); `local.account.*` IPC
  handlers remain in `setup-window.ts` for protocol compatibility only, while
  normal pure-local desktop launches authenticate silently through
  `localAccount.signIn()`.
  The recommendation follows the localmodels setup
  report (`installer.js --inspect`, run for the selected install location
  as the setup window opens and again when that location changes, including
  after a failed install). Checks keep their tool cache in the default home,
  leave alternative locations untouched, and never migrate installations.
  In the report, `local-models` is the planned model served by Pi, shown on
  step 2 by name and download size; otherwise the named runtime, with why
  there is no local model. The page words each reason by its code and the structured
  counts, GPU vendor, or numeric versions it carries (`gpuIndex`, `freeBytes`,
  `requiredBytes`, `detectedCudaVersion`, `requiredCudaVersion`,
  `driverVersion`, `gpuVendor`); the tool's message goes only to the main process log
  (`local_server.inspected`), never to the page. When `localmodels` reports an
  unavailable plan on a host without a supported GPU (from library `GPU_UNSUPPORTED`
  or `facts.gpu_vendor_class` when the library document is absent),
  `setup-plan.ts` surfaces `gpu-unsupported` with `gpuVendor` so Setup explains
  that managed local models require an NVIDIA GPU or Apple Silicon and points
  users toward a model API key (including an existing local server) or Subscription instead
  of saying no local model fits. The Local model card stays
  visible once the check ends: disabled, "Not available here", with that
  reason inside the card. For `cuda-driver-update-required` and
  `cuda-driver-version-unknown`, the page explains the NVIDIA graphics driver
  requirement (with required driver branch via `@linger/service-kit/nvidia-driver`),
  offers one-click verified Windows GeForce RTX driver installation
  (`driver.start-install`, downloading from NVIDIA's allowlisted CDN, verifying
  NVIDIA Authenticode signature before elevated silent install, and persisting
  `pendingDriverUpdate` across reboots), NVIDIA App launch on Windows
  (`driver.open-nvidia-app`), NVIDIA's official download and upgrade guide links
  (`SETUP_EXTERNAL_URLS`), and Check again (`local.recheck`), and auto-rechecks
  when installation completes or the setup window regains focus after a driver
  action.
  Off macOS the page names the system tray, not the menu bar.
  When the tool reports local models blocked now (`stack.state:
"blocked-now"`: the model fits the hardware, but other programs hold the
  memory it needs now; a tool before that field marks it by `basis:
"capacity"` or reason `free-memory-required`, either one), `setup-plan.ts`
  promotes the best confirmed fitting model (`fits_now: true` or
  `state: "loaded"`) from `localModels.models` when a memory or plan-selection
  hold still leaves a fitting library build, while `LocalServer` forwards that
  verdict directly and clears any prior `modelCheck` and picked model on
  `inspect()` / `recheck()`. In `setup.html`, Step 2 ignores a stale
  `pickedModel` that no longer fits after a recheck (unless `modelCheck` is
  actively reporting for it), gates Step 2 Continue on the selected model, and
  surfaces a memory reason whenever the selected model does not fit. When no
  fitting model is available, the local model shows on hold with `#local-recheck`
  and is not offered. `gpu-memory-required`
  names the GPU and its free against needed memory and says to close programs
  that use the GPU; `free-memory-required` names the target model alongside the
  required and available RAM counts when known (falling back to generic RAM
  counts when no model name is present). The page still words
  `gpu-ownership-unknown`, which localmodels 0.1.0.dev39 reports.
  `port-check-failed` (no port the stack needs could be confirmed free) is
  retryable: it says to wait and Check again rather than close programs.
  `ports-in-use` (other programs hold every LLM or decision port) is
  retryable too: it says to close those programs and Check again. Either
  port reason may follow another blocker, so the page words and rechecks
  every reason, not only the first. Step 1
  picks Subscription instead, and Check again
  (`local.recheck`) runs the check again. A tool before `stack.state` still
  recommends `local-models` there, so the installer's setup adapter
  (`packages/local-installation/src/setup-plan.ts`) replaces that pick with
  an installed runtime (signed-in first), else Codex; that override and the
  fallbacks go once the pinned tool reports `state`. The page adds no host rule of its own; while
  the check runs step 1 shows only a quiet loader (the first run also
  downloads the localmodels tool, counted by `download` event lines before
  the report). While installing, a step that downloads
  shows its bytes, what remains and the rate from the installer's byte
  counter (`localmodels.stack-progress/v1` for the local model and
  engine); a counter of one file (`partial`) shows only that file. When
  the check fails the installer picks, or Codex when it cannot inspect the
  computer either. It records the install location, source, origin and engine in
  `desktop/local-server.json` under the default home (written to a temporary
  file and renamed, so a power loss leaves the old record or none) and, while
  the window still uses that origin and the computer is enrolled, restarts the
  services on launch with `installer.js --resume`, which also restarts them
  when the instance's `user.env` changed. On a non-update warm launch when the
  saved origin already answers, `validateSourceRepository` passes, the HMAC
  `#checkServer` identity proof succeeds, `runtimeEnvironment` is non-empty,
  and no legacy source keys were moved, `LocalServer` enters `ready`
  immediately (`local_server.resume_fast_ready`) and runs `--resume`
  reconciliation asynchronously in the background (abortable on stop, reset, or
  a new resume, preserving the ready window on transient background failures
  while still adopting runtime updates). Bundled `.tar.zst` offline runtimes hash the
  compressed stream while decompressing into a staging directory and promote it
  only after digest and byte-count verification; Windows NSIS packaging stores
  pre-compressed archives (`.tar.gz`, `.tar.zst`, `.tgz`, `.zip`) with
  `SetCompress off`. Before it starts the installer
  (`--resume`, or the installer that sets up) it resolves an HTTP(S) proxy
  (`system-proxy.ts`, alongside the Node runtime check) in precedence order:
  `HTTPS_PROXY`/`https_proxy` in `process.env` (`environment`, inherited as-is),
  then the login shell's `HTTPS_PROXY`/`https_proxy` (`login shell`, waiting at
  most 1.5 s on `loginShellEnv` and accepting `http://`/`https://` URLs only so
  `socks5://` and hangs fall through), then Chromium's `session.resolveProxy`
  for the Soniox websocket URL (`system`, at most 1.5 s, taking the first
  choice of a fixed or PAC setting). It passes the resolved HTTP proxy as
  `LINGER_SYSTEM_HTTPS_PROXY` and any login-shell `NO_PROXY`/`no_proxy` as
  `LINGER_SYSTEM_NO_PROXY`; the installer gives them to TeamHub, node-services,
  and daemon `model-source` commands (including `#byokCommand`, which resolves
  against the BYOK endpoint URL so local/bypassed hosts stay direct).
  For the Computer daemon, an explicit `HTTPS_PROXY` or `ALL_PROXY` wins.
  Otherwise Desktop opens an authenticated HTTP proxy on a random IPv4
  loopback port per daemon. Desktop passes the relay in private
  `LINGER_RUNTIME_HTTPS_PROXY` and, unless HTTP is already configured,
  `LINGER_RUNTIME_HTTP_PROXY`. Only the Runtime environment receives those
  as standard proxy variables, replacing empty aliases regardless of case.
  The daemon, detached downloads and managed services retain the existing
  host proxy settings. The proxy asks Chromium for the actual HTTP or CONNECT
  origin on each new request or tunnel, independent of the Runtime and model vendor.
  The first DIRECT, HTTP(S) or SOCKS route wins. The pinned proxy-chain patch
  removes IPv6 URL brackets at the socket boundary. SOCKS4 resolves HTTP
  and CONNECT names locally to IPv4 and rejects IPv6 literals. SOCKS5
  resolves names upstream. A rejected, unsupported or timed-out (1.5 s)
  lookup fails that request without silently going direct.
  TLS stays end to end. Existing tunnels keep their route. An existing
  `HTTP_PROXY` is preserved. `NO_PROXY` keeps user entries, loopback and
  gateway/server hosts marked DIRECT at launch. The listener closes on
  cancelled launch or daemon exit. `computer_daemon.system_proxy` logs the
  source of routing and setup duration, never credentials or destinations.
  The installer logs `local_server.system_proxy` and still resolves its own
  proxy at launch. A failed lookup there starts the services without the
  proxy, and the next successful launch restarts them with
  it again. `UpdaterModule`'s release checks and downloads use
  `createProxiedFetch` (`system-proxy.ts`), which routes through an isolated
  in-memory Electron session (`linger-outbound-proxy`, `cache: false`)
  configured via `setProxy` when `process.env` or `loginShellEnv` defines an
  HTTPS proxy (merging `NO_PROXY` with loopback bypass rules) and otherwise
  uses `net.fetch` so macOS/Windows/Linux system proxies (fixed, PAC, SOCKS)
  work automatically, logging `desktop.outbound_proxy` (`source`, `ms`) once
  without the address (manual-redirect downloaders such as `followHttps` and
  `DriverUpdater` keep Node `fetch`, since Electron's `net.fetch` rejects 3xx
  responses under `redirect: "manual"`). When another program took the web
  port, the installer moves the services to a free one and reports the new
  origin (`details.origin`, or the setup job's `origin`). The record, the
  window's `serverUrl` and the `savedEnrollments` entry follow it together
  (`setServer` with the previous origin emits `server.moved`, not
  `server.changed`), so the Computer stays enrolled and the session cookies
  are not port-scoped. When `node-services` also (or independently) moved off
  a taken port, `LocalServer` reads the instance's `source.ports.nodeServices`
  after resume or a fast-ready move and updates the saved loopback `gatewayUrl`
  in `credential.json` through `Enrollment.syncLocalGatewayUrl` (emitting
  `computer.changed` to restart the daemon on the new port without changing the
  Computer identity or token; remote gateway URLs are never rewritten). The
  record and `serverUrl` change only together, so a later launch still resumes. A source folder removed since, or
  one the installer no longer accepts as a Linger checkout (such as one the
  earlier Simplex app unpacked, or this package's own folder with files
  missing since), is unpacked again from the app's package first and
  replaces the recorded one. The record also names the app
  version that unpacked the source; when this app brings another source
  package (it was installed over an older one), that launch unpacks it and
  resumes on it, showing "Updating Linger" when the app version increased and
  "Starting Linger" for a same-version source bundle refresh. Only when the
  installer reports the services serving from the new folder (`details.source`,
  compared after canonicalizing symlinks/paths on both sides) and the origin
  answers does it record that folder and schedule pruning the older one
  asynchronously after signaling `resume_ready` so removing the previous
  checkout never delays opening the window; otherwise the older services keep
  running from their folder, the record keeps naming it, and the start failure
  page's Retry moves them again. `LocalServer` marks `localServer: true` in
  `config.json` when it owns the active server (explicitly set to `false` on
  `server.changed` to another origin, preserved on `server.moved`, and cleared
  with `serverUrl` on reset while keeping `preferredRuntime`/`runtimeEnvironment`);
  during `LocalServer.start()`, when a Desktop-managed loopback config has
  `ENOENT` on `desktop/local-server.json` and the server does not answer, it
  logs `local_server.orphaned_config_reset` and runs `#reset()` (clearing
  credentials and enrollment via `Enrollment.unenroll()` and hiding the main
  window) so `SetupWindow.start()`, which evaluates `show` after `LocalServer`
  starts, opens Setup cleanly without disturbing external loopback dev servers.
  On macOS, bundled runtime copies clone via APFS when available and probe for
  `com.apple.quarantine` before running recursive `xattr -dr`. Before
  `UpdaterModule` announces an unpacked macOS bundle or Windows archive `ready`,
  `prepareUpdateTool` (resolving `resources/app/dist/installer` on Windows and
  `Contents/Resources/app/dist/installer` on macOS) only pre-fetches
  a local deployment's pinned `localmodels` tool (explicitly with `origin: "bundled"`
  so the incoming Shell's bundled archive stages cleanly without colliding with
  or mutating the running Shell's `<home>/tools/localmodels/active.json`) into
  the enrolled local installation's tool cache, pre-stages the staged bundle's packed source
  checkout, TeamHub binaries, and offline runtime directory or `.tar.zst`
  archive (when present) into the enrolled home's versioned source directory,
  and pre-stages its shared bundled Node.js binary (`runtime/bin/node.exe` to
  `<defaultHome>/desktop/node/v<version>/node.exe` on Windows, or
  `runtime/bin/node` to `.../bin/node` on macOS, logged as
  `local_server.update_node_prepared`) without mutating setup/resume progress or
  getting deleted by background pruning. Preparation failures normally warn
  as `update.prepare_failed`. If an on-device deployment lacks a compatible
  installed Kit, a missing or unverifiable replacement blocks readiness.
  An independent Kit source uses the saved Pi profile without requiring
  local Kit installation or repair. Preserve the
  running installation until the replacement is available.
  A prune never removes a folder a running process
  still starts from (`foldersInUse`; when processes cannot be listed, it
  removes nothing) and logs `local_server.source_in_use` instead. To keep a retired source folder
  during cleanup, create an empty `.linger-keep` in `<home>/desktop/source/<archive-hash-prefix>/`
  before upgrading. Cleanup skips the marked folder and logs `local_server.source_retained`.
  Removing the marker makes the folder eligible for the next cleanup. Staging the same archive
  again can still rebuild a damaged folder or replace its runtime. Keep a separate copy of edits
  you need to preserve through a repair.
  An app older than the recorded version
  (a downgrade) leaves the services on their newer source and logs
  `local_server.source_newer_than_app`. When local models fail to come back on a
  resume, the installer still brings up the services and reports
  `details.localModelsDegraded`, which the desktop logs as
  `local_server.local_models_unavailable` and exposes on
  `LocalServerStatus.localModelsDegraded` so the person can still reach the
  workspace and the Models page. If an older installer still fails a resume for
  the local model, the start failure names the stack's first known binding reason code
  (`details.reasons`, such as `pi-extensions-unavailable`) in its own words
  and, by `details.code` and `details.causeCode`, the action that works:
  Set Up Again for `LOCAL_MODELS_APPROVAL_REQUIRED` and for
  `LOCAL_MODELS_RECOVERY_REQUIRED` when `details.causeCode` indicates the saved
  plan cannot be re-applied without replanning (`STACK_REPLAN_FAILED`,
  `STACK_PLAN_CHANGED`, `STACK_APPROVAL_MISMATCH`, `STACK_PLAN_INVALID`), and
  Try Again or Set Up Again for transient `LOCAL_MODELS_RECOVERY_REQUIRED`
  failures (the resume applies the approved plan again). During an install,
  `LOCAL_MODELS_RECOVERY_REQUIRED` with `binding-unavailable` in
  `errorReasons` skips blind replanning and surfaces the structured reason copy;
  transient apply failures (`STACK_COMPONENT_FAILED`, `STACK_APPLY_INTERRUPTED`)
  after a plan was approved in the same run retry that approved plan once to
  resume downloads instead of forcing a replan, while other
  `LOCAL_MODELS_RECOVERY_REQUIRED` causes (including ones without a prior
  approval in the same run) still replan once, and `LOCAL_MODELS_UNAVAILABLE`
  selects user guidance by `errorCauseCode` (`HUB_UNREACHABLE`,
  `DISK_INSUFFICIENT`, retryable `PORT_PROBE_FAILED` and `PORTS_IN_USE`,
  `GPU_CONFLICT`,
  `STACK_PLAN_FAILED`, or memory when `MEMORY_INSUFFICIENT`/absent). Any other
  `LOCAL_MODELS_RECOVERY_REQUIRED` failure says the local model service didn't
  start or couldn't be verified and ends with
  `Details (<errorCauseCode>): <job message>`, which carries the localmodels
  tool's own reason; only `INSUFFICIENT_VRAM`, `VRAM_INSUFFICIENT`,
  `STACK_VRAM_INSUFFICIENT`, or a job with `errorGpuMemory` (a `library`
  refusal such as `LOAD_NO_ROOM` on a `gpu:<index>` pool) blames GPU memory.
  That failure is not retried on the same plan, since the GPU is still busy a moment later; the install replans once
  (a replan that only offers the plan that just failed keeps that failure as
  the reason), and if it still fails the error carries `local_model_gpu_memory` so the
  setup page says it in the person's language, with the free and needed GPU
  memory in GiB when the installer job has `errorGpuMemory`. While installing or resuming, `LocalServer`
  emits `local-server.busy` so `PowerGuard` keeps the system from suspending
  mid-download without toggling the saved `preventSleep` preference. An install that stopped
  before the computer enrolled is not resumed: setup shows again and Install
  finishes it, reusing a finished job only while its origin answers (a stopped
  server gets a new job, which starts the services again). It follows a
  running or finished job only when that job's `setupChoice` is what the
  person chose now (`local-models` for the local model; any but
  `local-models` for the installer's pick); otherwise it asks for a new job.
  The installer answers at once with that job `queued` and runs it once it
  has stopped the earlier one, such as a local model download that kept
  running after a quit or services still starting; setup polls the queued
  job like any other, so a subscription chosen since never shows the earlier
  download. The start failure
  page's Set Up Again forgets the record (`local-server.json`), clears the
  active enrollment while keeping per-origin `savedEnrollments` in
  `config.json` (`legacy_data_set_aside` clears `savedEnrollments` as well),
  clears the server address, and shows setup; the instance and its data stay.
  `Enrollment` (`src/main/enrollment.ts`) sends the local `daemon_id` derived
  from `<userData>/computer/state/daemon-identity.json`'s public key along
  with any remembered `computerId` for that origin and owner so re-enrolling or
  recovering an interrupted exchange renews the existing Computer ID and
  surfaces `DAEMON_IDENTITY_IN_USE` / `DAEMON_IDENTITY_MISMATCH` conflicts.
  It sends `daemon_id` only when the server's `/v0/me` lists the
  `local_computer_enrollment_daemon_id` server capability; a TeamHub older
  than the desktop omits it and would reject the field. `config.json` keeps
  the `daemonId` the active enrollment named, and at start an enrollment that
  named none or another one is renewed once the server lists the capability,
  so a computer an earlier Set Up Again paired anew gets back the Computer
  that holds its Daemon Identity, with its Agents. TeamHub removes the Computer
  the renewal named when it never bound a Daemon Identity and has no Agents
  (the orphan that earlier Set Up Again left), in the same transaction.
  Before installing or resuming it moves the
  `COMPOSIO_API_KEY`, `SONIOX_API_KEY`, `XAI_API_KEY`, `OPENAI_LIVE_API_KEY` and `TZ` of an unpacked
  source package's `.env` into `<home>/instances/desktop/user.env` once and
  deletes that `.env` (never a `LINGER_CHECKOUT`'s), logging only the names
  of other values it drops; the installer reads only `user.env` for the
  desktop. Setup fails immediately on `identity_conflict`, `auth_failed`, or
  `upgrade_required` daemon connection states (`computer-daemon.ts` maps
  `identity-conflict` to `identity_conflict`, and `status.ts` summarizes it as
  an error asking to reconnect), then waits up to five minutes for the
  server to create the Another Me and for the enrolled Computer to report
  `online` when `local-computers` is served; on timeout it reads
  `local-computers` and says what is missing (offline computer, no writable
  folder, or no signed-in runtime with each runtime's reported state) and logs
  `local_server.another_me_missing` or
  `local_server.computer_offline_after_agents`. The setup page sends no
  keys; the Composio key is set in Linger's Settings › Security › API keys.
  `local.start` still accepts it (`provider-keys.ts`); voice keys are saved in the app,
  and a `SONIOX_API_KEY`, `XAI_API_KEY` or `OPENAI_LIVE_API_KEY` written into `user.env` by hand
  still reaches the services and overrides the app's. Keys sent with `local.start` are saved
  before the installer starts (`installer.js --instance desktop --user-keys`,
  the keys on stdin) into the owner-only `instances/desktop/user.env` of the
  install location, and the page only learns which keys are saved. Both
  engines pass them to the services whenever they are configured (an edit
  runs a new job even after a finished one); Native also starts its bundled
  LiveKit whenever this computer has voice tools, with or without a voice
  key (see Source Package and Release). Keys sent this way change
  only on the next `local.start`.
  When the setup window opens and runs `inspect()`, in addition to prewarming
  Node, `LocalServer` silently pre-stages a bundled local source archive (source
  skeleton, TeamHub binaries, and offline native runtime) into the default home
  (`#startPrestage`, skipped for remote URLs, developer checkouts, unsupported
  macOS, or custom locations; on Windows it checks `windowsPrivateLocation`
  first and never mutates setup UI progress or phase). BYOK and local models
  connect directly to Linger's bundled Pi with no separate Bifrost gateway:
  inspection, BYOK model listing and endpoint tests download nothing. Closing
  the setup window (`cancelPrestage()`) or switching the install location
  (`chooseLocation()`) cancels the idle pre-stage, while `runChild` awaits child
  exit on abort and `#prestageSettling` drains prior cleanup so `.partial`
  cleanup and TeamHub unquarantine abort cleanup never race a subsequent
  install. Starting Install joins or reuses an in-flight or completed same-home
  pre-stage, so `hosts.file_lock` is free and `library download` can resume
  partial downloads with live progress instead of blocking on the lock. A byte
  counter's `subject` (installer `ProgressCounter.subject`, `source` for the
  desktop's own source download) carries into `transfer.subject`/`name`, and
  the page's line words only fetched bytes as downloads (`bundled` keeps the
  step's words); the "Use Subscription or a model API key meanwhile" button stays for
  the whole local-model install, and `leaveLocalModel()` seeds the background
  model download from the last `model` transfer. During
  installation, `InstallerApi.run` and `#awaitAgents` use fast initial polling
  (`200 ms` for the first 10 s via `pollDelayMs`, then falling back to
  `basePollMs`); once `services` succeeds or `account` begins running,
  `LocalServer` triggers one deduplicated cookieless
  `WindowManager.prewarmAssets(origin)`; once `installer_job` completes without
  sign-in required, `loadRuntime`, `handleLegacyBackup`, and `signInOwner` run
  in parallel (with a scoped `AbortController` so any failure cancels a pending
  runtime lookup) before recording state, calling `enroll()`, awaiting agents
  and pruning old sources, and only then preloading the hidden window
  (`preloadAuthenticated`, while `setServer(..., { reason: "local_ready" })`
  defers navigating an already-hidden window so re-setup follows the same
  post-agent preload timing).
