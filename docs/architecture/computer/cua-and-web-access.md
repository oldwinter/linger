# Computer Use (CUA) & Local Web Access

> Extracted verbatim from `apps/computer/AGENTS.md`.

## macOS Computer Use, Window Share, PiP & UI Features

- On macOS, Computer Use enforces window-only per-app approval (`once`, `task`,
  or `always` scopes resolved by TeamHub; protected system privacy apps in
  `permission.ProtectedMacAppBundleIDs` are always denied). `localtools`
  resolves every app-targeted tool call, batch (`run_actions`), and script
  (`run_script`) to its macOS bundle ID (`internal/linger/localtools/cua_app_target.go`),
  fails closed on mixed-app or unresolved targets, and enforces an in-script
  allowlist in `cua_script.go`. Humanlike browsing (`agent_browser: true`)
  routes through the user's everyday browser (Chrome, Edge, Firefox, or Safari)
  under that browser's real bundle ID rather than launching an isolated
  anti-bot browser instance; TeamHub's `apps/teamhub/internal/permissionreview/card.go`
  retains rendering for the legacy virtual bundle ID
  `com.heylinger.isolated-antibot-browser` only for older Daemons.
- Active macOS Computer Use windows are registered with one Manager-shared
  bundled `LingerWindowShare.app` helper
  (`apps/desktop/packaging/mac/linger-window-share.swift`), supervised by
  `internal/linger/localtools/window_share_darwin.go` to hold native
  ScreenCaptureKit per-window capture streams (displaying macOS's system menu
  bar screen-sharing indicator with no custom border overlay), optionally render
  a same-process non-activating floating PiP card stack (`--pip`, implemented in
  `apps/desktop/packaging/mac/FloatingPIP.swift` and controlled by the `pip`
  feature flag: 1 buttonless preview card per CUA task following that task's
  active window, concurrent tasks stacked into a compact clickable card deck
  with hover peek, click-to-promote back card, click-to-focus front card,
  click ripples, frontmost-app auto-hide, auto-dodge away from target clicks,
  and adaptive 30/5 FPS per stream; `pauseGate` remains wired in
  `window_share_darwin.go` for mixed-version compatibility),
  and report active apps and stop commands to the Desktop purple tray indicator
  (`apps/desktop/src/main/tray.ts`, `tray-icon.ts`, `tray-menu.ts`). To avoid
  leaving the macOS screen-sharing indicator and PiP card pinned during idle
  waits, an Operation releases its tray badge and `stop_task` stream without
  cancelling the Operation or closing the shared helper both immediately upon
  entering `waiting_background` (`OperationSpec.OnBackgroundWaiting` ->
  `Manager.ReleaseOperationComputerUse`) and after 90 seconds of CUA inactivity
  (`defaultCuaOverlayIdleTimeout`, suppressed while any CUA call is in flight
  or user-paused, and cleaned up under `cuaOverlayMu` on `op.close()`); later
  CUA calls on the same Operation re-watch cleanly. For Antigravity/ACP
  `waiting_background`, `Stop(fullyIdle: true)` skips `waitForTools()` for
  dropped ACP tool updates, `IsDaemon: true` commands do not hold background
  wait (still running normal Stop hooks and skipping `park()` while children
  remain), and shell-only open commands on clean stops probe TeamHub read-only
  (`background_wait: true`, `stop_hook_active: true`) to settle immediately
  when a visible final Room reply is confirmed while keeping unreplied,
  `--continuing`, steered, AlterEgo Task, and orchestration-tool waits intact.
  The same helper binary also exposes a ScreenCaptureKit-free `--query-daemon`
  JSON-line mode used by `internal/linger/localtools/cua_mac_query_darwin.go`
  (mirrored in embedded `mac_cg_query_darwin.swift` for unbundled developer
  runs, with automatic fallback to `/usr/bin/osascript`).
- `LINGER_COMPUTER_UI_FEATURES` (parsed exclusively in
  `internal/computerconfig/ui_features.go` and forwarded as canonical JSON
  booleans to `extensions/pi-mcp.mjs` and its sibling modules
  `pi-ui-obs-meta.mjs` / `pi-ui-compaction.mjs` / `pi-ui-masking.mjs` /
  `pi-think-gears.mjs`, default `"all"`) provides a
  unified runtime rollback switch across the CUA/Browser-Use optimization
  flags (`guide_v2`, `settle_v2`, `save_v2`, `ax_boost`, `browser_fast`, `mask`,
  `think_gears`, `micro_prefix`, `app_hints`, `pip`, `human_page_bg`,
  `window_binding`, `ui_advisor`, `no_op_heal`, `site_hints`, `list_fold`).
  With `guide_v2`, `window_binding` directs Windows desktop tasks to use the
  exact PID and window ID of a title match from `list_windows`. `ui_advisor`
  gates KV-cache-safe `< 2K`-token out-of-band Advisor escalations (optional
  explicit model via `LINGER_COMPUTER_UI_ADVISOR_MODEL`, defaulting to
  high-effort on the active model when Kit capabilities declare `room_warmup`
  or `concurrency >= 2`, and falling back to a deterministic recovery checklist
  on single-slot local engines). `no_op_heal` tracks consecutive silent no-op UI writes and
  wakes `think_gears`. `site_hints` adds domain hints and enum-only learned
  quirk persistence (`learned-ui-hints*.json`), and `list_fold` enables browser
  repeating-sibling folding (`>= 8` siblings), `v.search(query)`, and
  synchronous `Bind -> BindUI` driver catalog seeding. Prefix any flag with `-` to disable
  it individually (for example `"-pip,-think_gears"`), or set `"off"` to
  restore legacy pre-overhaul behavior across Daemon, QuickJS runtime, and Pi
  extension. During Pi warm-up, the Daemon can pin the skill index for contexts
  up to 32K (64K for managed Pi models, including local and BYOK models).
  Disabling `micro_prefix` lowers both limits to 16K. The Agent Service keeps
  its 64K minimal instruction threshold for all models.
- Pi UI masking preserves cached prefixes until 85% of the context window
  after the compaction reserve. Use Pi's current usage for this decision and
  check the estimated post-edit history against the compaction threshold.
- The bundled sculpted purple `cua-driver` cursor theme lives at
  `apps/computer/assets/cursor-themes/com.heylinger.cursor.purple.cua-theme`
  and is deterministically regenerated via
  `python3 apps/computer/scripts/build-linger-cursor-theme.py --cua-driver <path-to-cua-driver>`.

## Local Web Access Engine (CH2, CH3 & CH4)

- `internal/linger/webaccess` owns the local anonymous web-access engine and
  authenticated loopback bridge (`127.0.0.1:0`, bearer token persisted in
  `0600` `<StateDirectory>/runtime/web-access.json` and forwarded to Agent
  Runtime environments as `LINGER_WEB_ACCESS_CONFIG`, with
  `LINGER_WEB_ACCESS_CONFIG/p` in `WSLENV` on Windows):
  - **CH2 (`anonymous_headless` + `multi_engine_search`)**: lazily starts one
    system Chrome/Edge/Chromium in `--headless=new --incognito` on a throwaway
    Snap-safe profile deleted on idle exit or shutdown, serves per-request
    isolated CDP BrowserContexts with separate open (`openSem`) and search
    (`searchSem`, `maxConcurrentSearchPages = 3`) semaphore lanes so
    multi-engine searches never starve page-open requests, routes all browser
    traffic through a shared loopback HTTP/CONNECT proxy (`publicProxy`) backed
    by `publicOnlyDialContext` (`--proxy-bypass-list=<-loopback>`,
    `--disable-quic`, non-proxied WebRTC UDP disabled), and runs a 2-phase
    HTTP-first `searchFunnel` (L1 SWR cache 3m/15m + singleflight coalescing +
    per-engine CAPTCHA/error circuit breakers with single half-open probes and
    paced DuckDuckGo concurrency): Phase 1 executes local HTTP keyless free
    sources (`duckduckgo`, `you`) from the user's own IP and returns immediately
    when the quality gate passes (zero browser slots); Phase 2 escalates to
    parallel multi-engine headless search (`google`, `bing`, `baidu`,
    `brave_web`, `sogou`, `yahoo`, `yandex`) only when HTTP-first fails or
    returns insufficient results, merging with consensus + RRF ranking,
    opaque-redirect-safe deduplication, and per-host diversity capping (bypassed
    on `--site`).
  - **CH3 (`anonymous_window`)**: opens a single throwaway zero-CDP real
    desktop browser window (never passing `--remote-debugging-port` or
    `--remote-debugging-pipe`), routes all traffic through the same loopback
    public-only proxy, reads rendered page/SERP signals through the OS
    accessibility tree, deletes its temporary profile on exit, and fails closed
    with `desktop_unavailable` when no unlocked desktop session exists.
  - **CH4 logged-in zero-CDP window (`POST /v1/web/login-open`,
    `logged_in_window`)**: re-verifies the active `(Human, Agent, eTLD+1)`
    grant directly with TeamHub via the Daemon's trusted `clicredential.Store`
    (never trusting caller-supplied TeamHub URLs and verifying the caller's
    Agent token in constant time), enforces centralized per-site limits
    (`SiteBudgetConfig`: 50 pages/task, 300 pages/day persisted in `0600`
    `<StateDirectory>/runtime/web-site-budgets.json`), serializes reads in a
    dedicated zero-CDP `--new-window` of the user's everyday local browser
    (strictly without `--user-data-dir=`, matching `ui.humanPage`) with calm
    human pacing and fail-closed window isolation (closing only the window it
    opened), records Room audit receipts directly from the Daemon enforcement
    boundary, NEVER passes CDP flags
    (`--remote-debugging-port`/`--remote-debugging-pipe`), and NEVER falls back
    to CDP when the page requires sign-in, captcha, or is unreadable.
