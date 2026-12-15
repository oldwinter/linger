# Terminal Experience Benchmark: Alma & Herdr vs. LingerX

Date: 2026-12-15  
Scope: Primary-source architecture study of **Alma** (`alma.now`), **Herdr App** (`herdrdev/herdr-app`), and **Herdr Core** (`herdrdev/herdr-core` v0.1.21), paired with live quantitative measurements of **LingerX** Web & Desktop Terminal Workspace (`apps/web/src/features/herdr-core/`, `apps/desktop/src/main/herdr-core/`, `apps/computer/local-daemon/internal/linger/herdrcore/`).

---

## 1. How Alma and Herdr Integrate `herdr-core`

### 1.1 Herdr (`herdr-core` + `herdr-app`)

Inspection of `herdrdev/herdr-app` (`src/terminal.rs`, `src/hc.rs`, `src/window/pane_size.rs`, `src/window/pane_drag.rs`) and `herdrdev/herdr-core` confirms the exact mechanics behind Herdr's responsiveness:

- **Headless Persistent Core (`hc` / `herdr-core`, Apache-2.0)**:
  - Runs as a background server owning real PTY holders (`hc run/ls/attach/wait/read/send/keep`). Closing any GUI window leaves shells and coding agents alive; `--keep` restarts a recovery shell (with optional `restore_screen = true` divider) after host crashes, and OSC 7577 lets supported agents (`pi`, `claude --resume`, `codex resume`, etc.) natively resume conversations.
  - Exposes OpenRPC / JSON-RPC 2.0 on channel `0` plus multiplexed 9-byte little-endian binary stream frames (`DATA=0`, `CREDIT=1`, `CLOSE=2`, `RESIZE=3`, `FOCUS=4`, `FACTS=5`, `AUTOMATIC_INPUT=6`, `SIZE_CONTROL=7`) over a local Unix socket / Windows named pipe (`hc connect`).
  - Parses **OSC 7501 Program Status Protocol** (`idle`, `working`, `done`, `blocked` with `kind=permission|question|auth`, `error`, plus `turn` and `status_ms`) and pushes ordered incremental events via `events.subscribe` with lag-recovery `missed` snapshots.
  - Multi-machine SSH / `--via` mesh merges local and remote terminals (`vps/t7`) into one address space and syncs workspace structure via optimistic-concurrency JSON documents (`doc.get` / `doc.set`).
- **Native GPU Frontend (`herdr-app`)**:
  - **Renderer & Font Metrics**: Native Rust + GPUI GPU-accelerated rendering backed by `libghostty-vt` (`ghostty-sys`). Bundles variable fonts (`Geist.ttf`, `JetBrainsMono-Variable.ttf`, `SymbolsNerdFont-Regular.ttf`), computes CoreText/FreeType subpixel cell centering, and caches unchanged `PaintedRow` entries by `Rc` identity.
  - **Time-Budgeted Ingestion & Shared Output Clock**: Initial attach replay drains up to `250 ms` so history paints in one frame; live output drains in `6 ms` turns (`OUTPUT_TIME_PER_TURN`) and yields back to input/paint between turns. Hidden panes (`!on_screen_this_frame()`) skip repaints entirely. Visible panes coalesce repaints onto a shared `33 ms` (~30 Hz) `OUTPUT_CLOCK` **except** within `200 ms` of user input (`typed_at`), which triggers immediate notification for zero-delay typing echo.
  - **True End-to-End Credit Backpressure**: `herdr-app` sends `CREDIT` frames (`core.credit(ch, bytes.len())`) strictly **after** `libghostty-vt` finishes parsing each chunk, bounding memory even under unbounded `cat`/`yes` floods.
  - **Layout-Before-Attach & `size_control`**: New views wait up to `100 ms` (`attach_deadline`) for initial pane bounds before issuing `terminal.attach`, avoiding double-reflow on open. Sends `FACTS` (`fg`/`bg`/`cursor`/`cell` pixel size + preferred grid size) and uses `SIZE_CONTROL` so multiple viewers never fight over PTY dimensions. Hidden tabs remain mounted and attached (`fit_hidden_tabs`), making tab switching instant.
  - **Mouse-First & Pure-File Customization**: Click panes, drag split borders, drag pane grips to rearrange splits, right-click menus, Cmd/Ctrl-click file paths and terminal addresses (`t7`, `vps/t7`) to peek, per-pane find (`Cmd/Ctrl+F`), native OS IME composition (`replace_and_mark_text_in_range` + cursor `bounds_for_range`), copy-on-select, OSC 52 clipboard, and live-reloaded `~/.config/herdr-app` layouts/keys/mods/themes editable by agents.

### 1.2 Alma (`alma.now/docs/features/herdr`)

- **Zero-Config Discovery**: Reads the user's login shell environment (so a `herdr` started from a terminal is discovered even when launched from Dock / Start menu) and connects automatically to the local socket / named pipe.
- **Dual Representation (Chat Transcript First + Live Terminal Escape Hatch)**: Coding agents (`Claude Code`, `Codex`, `pi`) render by default as structured conversational threads (collapsed tool steps, formatted diffs/code, questions surfaced as clickable controls), with a one-click toggle to the raw live terminal screen.
- **"Needs you, first" Triage**: Sidebar groups agents by `Needs input` / `Working` / `Done` (with unread turn badges, per-workspace/tab mute, desktop + mobile push notifications).
- **Low-Friction Creation & Mobile**: `+` menu launches a new agent or workspace with recent folders listed; mobile app pairs via LAN direct or E2E encrypted relay and reflows terminals to phone width with matching fonts/themes.

---

## 2. LingerX Current-State Audit (12-Dimension Live Benchmark)

Measurements were collected on macOS (Mac mini, Apple Silicon, 24 GB RAM) running an isolated `hc 0.1.21` core (`HC_SESSION=audit`) bridged through LingerX's real Desktop `HerdrCoreLocalBridge` (`apps/desktop/src/main/herdr-core/local-bridge.ts`) into Vite `apps/web` inside Playwright Chromium (`1280x800`), before and after the quick wins shipped in this PR.

| #   | Dimension                                  | LingerX Baseline (Before)                                                                                                                     | After This PR (Quick Wins)                                                                                                                                            | Remaining Gap vs. Alma / Herdr                                                                                                                      |
| --- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Open & tab switch latency / flicker**    | Empty open: `829 ms`; first connect: `833 ms`. Switching Tab 1 <-> Tab 2 caused **2 WS reconnects** (`85 ms` / `80 ms` local, blank flash).   | Rail hover/focus prefetches dialog + xterm chunks; visited tabs stay mounted (LRU 8 panes): **0 WS reconnects** (`57 ms` / `43 ms` incl. Playwright overhead).        | First-open waterfall still waits for `computersQuery` -> `getBridge` -> `statusQuery` -> `terminalsQuery` before mounting workspace (~830 ms cold). |
| 2   | **Keystroke echo latency**                 | Median `49 ms`, p95 `55 ms` (includes Playwright `keyboard.type` multi-char string + DOM poll).                                               | Median `48-50 ms`, p95 `54 ms` with leading-edge `0 ms` interactive fast-path (`typedAt < 150 ms`).                                                                   | Comparable on local loopback; remote TeamHub relay adds RTT + double WS hop.                                                                        |
| 3   | **Heavy output & backpressure**            | `seq 1 12000` completed in `78 ms` (`maxFrameGap 16.7 ms`), but every WS frame called `term.write()` unthrottled on DOM renderer.             | Leading-edge + rAF coalescing capped at `128 KiB/frame` (`0` long frames > `50 ms`, `maxFrameGap 33.4 ms`).                                                           | Still DOM renderer (`@xterm/xterm` v6 default); no `@xterm/addon-webgl` and no browser-to-bridge `CREDIT` watermark backpressure.                   |
| 4   | **Split drag & resize reflow jitter**      | 20-step split drag triggered **20 synchronous `localStorage.setItem` writes** (`useLayoutEffect`) + `100 ms` resize debounce.                 | Split drag defers persistence until `pointerup` (**1 `localStorage` write**, 95% reduction), adds `select-none`, tightens debounce to `50 ms` (`0 ms` unhide).        | No `size_control` (`kind=7`) multi-viewer negotiation or layout-before-attach wait on initial mount.                                                |
| 5   | **Scrollback & reopen/restart replay**     | `5,000`-line scrollback persisted per pane; `resumed=true` avoids duplicate replay on WS reconnect. Tab switch wiped scrollback.              | Tab switch preserves full in-memory buffer + selection with zero replay. Dialog keep-alive preserves sockets.                                                         | No `herdr-core` `restore_screen` divider UI or OSC 7577 native agent resume indicator.                                                              |
| 6   | **Chinese IME composition**                | `IME_TEST_<4-char CJK>` committed cleanly without duplicated pinyin, but custom key handlers lacked `isComposing` / `keyCode === 229` guards. | Added `isComposing` and `keyCode === 229` guards on both xterm custom key handler and host keydown handler.                                                           | Native OS candidate window tracks xterm's hidden textarea well; verify Windows Electron IME in desktop smoke pass.                                  |
| 7   | **Copy / paste & selection**               | Native macOS copy/paste worked; `Ctrl+Shift+C` / `Ctrl+Shift+V` unhandled; no Option-click selection override in mouse-reporting TUIs.        | Added `Cmd+C` (when selection active) / `Ctrl+Shift+C` copy, `Ctrl+Shift+V` paste, `macOptionClickForcesSelection: true`, inline Observe "Take Over" action.          | No right-click pane context menu (Copy / Paste / Clear / Split) or copy-on-select toggle yet.                                                       |
| 8   | **Font, ligatures & theme consistency**    | `JetBrains Mono` not bundled (`jetbrainsLoaded: false`, fell back to system mono); `12px` text; visible `bg-card` vs xterm canvas color seam. | Matched wrapper background live to `resolveXtermTheme().background` (`#0d0e11` dark / `#fcfcfa` light — zero seam), `13px` / `1.35` line height, `fonts.ready` refit. | No bundled monospace / Nerd Font glyphs (`JetBrainsMono-Variable`, `SymbolsNerdFont`), no font-size zoom (`Cmd+=/-`), no ligature support.          |
| 9   | **Focus management & shortcuts**           | Reopening dialog with `Ctrl+\`` focused toolbar `<button>` (`isXtermTextarea: false`). Running OSC 7501 in own shell revoked write control!   | Reopening dialog restores focus to `.xterm-helper-textarea` (`isXtermTextarea: true`). Self-launched shells retain explicit write grant when `reported=true`.         | `Ctrl+B` tmux prefix disabled inside xterm; no in-terminal `Cmd/Ctrl+F` search bar (`@xterm/addon-search`).                                         |
| 10  | **Disconnect / reconnect & recovery**      | Exponential backoff (`1s`..`10s`, 5 attempts) with `resumed=true` + manual Reconnect button.                                                  | Preserved; closed keep-alive dialogs also pause background 5s/10s polling and refresh once on reopen.                                                                 | No automatic reconnect after `MAX_RECONNECT_ATTEMPTS` when network returns (`online` event) or Desktop sleep/wake.                                  |
| 11  | **OSC 7501 agent status awareness**        | Full backend support in Daemon + `HerdrCoreStatusPill` + Needs-You sorting, **but** UI relies on **5-second polling** (`refetchInterval`).    | Self-launched shells keep control when agents emit OSC 7501; rail `!` badge now aligns cleanly without clipping or overlapping icon.                                  | Frontend does not subscribe to `/herdr-core/events` SSE stream yet, leaving up to 5s status lag and no live push updates in workspace tabs.         |
| 12  | **Empty state & non-developer onboarding** | Forces raw `"Working directory (Required)"` `/path/to/repo` input; toolbar shows raw paths & `GitBranchIcon` / `Changes` / `Project`.         | Unchanged in this PR to preserve existing contracts (`terminal-navigation.test.tsx`).                                                                                 | Major product gap vs. LingerX's novice-friendly principle ("no git/project jargon" + Raycast-grade minimalism).                                     |

---

## 3. Prioritized Improvement Roadmap (ROI vs. Cost)

### Tier 1 — Shipped in This PR (Low Risk, Immediate High ROI, Fork-Only)

1. **Primary Rail Terminal Icon Alignment (`P0`)**: Unwrapped `<RoomRailGlyph />` to be a direct child (`> svg`) of `.room-rail-link` and aligned the `pending` `!` badge to `.room-rail-badge` + expanded trailing slot (`0.0 px` offset across Desktop Light/Dark, Web Collapsed/Expanded/Narrow, Simple/Expert, and Mobile `375x812`).
2. **Keep-Alive Tabs (LRU 8 panes)**: Eliminates tab-switch WebSocket teardown/reconnect (`2 -> 0` reconnects), scrollback wipe, and blank flicker while keeping stable DOM order.
3. **Deferred Split-Drag Persistence**: Reduces synchronous `localStorage.setItem` writes during a 20-step split drag from `20 -> 1` and prevents accidental text selection.
4. **Dialog Reopen Focus & Polling Pause**: Restores keyboard focus directly to `.xterm-helper-textarea` on `Ctrl+\`` reopen (`false -> true`) and pauses 5s/10s background polling while closed.
5. **Own-Shell OSC 7501 Write Retention**: Self-launched shells keep interactive write access when a user starts Claude Code / Codex / pi (`reported: true`) inside them, preventing surprise lockouts and resize clipping.
6. **Xterm Smoothness & Polish**: Leading-edge + `128 KiB/frame` rAF output coalescing, matched theme canvas background (zero dark/light border seam), `13px` / `1.35` typography, `document.fonts.ready` refit, `50 ms` resize debounce (`0 ms` unhide), CJK IME composition guards, `Cmd+C` / `Ctrl+Shift+C` / `Ctrl+Shift+V` clipboard shortcuts, `macOptionClickForcesSelection`, inline Observe "Take Over" button, and rail hover/focus chunk prefetch.

### Tier 2 — Fast Follow-Ups (Low-Medium Cost, High ROI)

| Priority | Item                                                                                                                                                  | Impact                                                                                                                    | Est. Effort | Upstream Conflict Risk            |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------------------- |
| **P1-A** | **Subscribe to `/herdr-core/events` SSE in Web/Desktop Workbench** (replace 5s `terminalsQuery` polling with incremental event patches)               | Drops OSC 7501 `working -> blocked -> done` UI lag from `<=5s` to `<100 ms`; eliminates idle poll traffic.                | 1–2 days    | Low (`features/herdr-core/` only) |
| **P1-B** | **Mouse-First Pane Context Menu + Find Bar (`@xterm/addon-search`) + Font Zoom (`Cmd+=/-/0`)**                                                        | Matches Herdr's mouse-first ergonomics (right-click Copy/Paste/Clear/Split) and adds essential `Cmd+F` scrollback search. | 1–2 days    | Low (1 small npm dep)             |
| **P1-C** | **Bundle Monospace + Nerd Font Subset (`JetBrainsMono` + `SymbolsNerdFont`) & `Unicode11Addon`**                                                      | Fixes wide CJK/emoji/powerline glyph alignment and makes terminals look identical across macOS/Windows/Linux.             | 1 day       | Low (asset + xterm addon)         |
| **P1-D** | **Auto-Reconnect on `window.online` & Wake + Clean Pane Toolbar Density** (collapse `Changes`/`Transcript`/Actions into Raycast-style minimal header) | Eliminates manual Reconnect clicks after laptop sleep and removes visual clutter in narrow split panes.                   | 1 day       | Low                               |

### Tier 3 — Larger Architectural Proposals (Require Owner Decision Before Building)

These items deliver Alma/Herdr-level breakthroughs but require new dependencies, protocol/UI redesigns, or product-copy shifts. **Not implemented in this PR — listed for owner sign-off:**

#### Proposal A: GPU-Accelerated WebGL Renderer + End-to-End Browser Flow Control

- **What**: Load `@xterm/addon-webgl` with automatic Canvas/DOM context-loss fallback, plus a lightweight client-to-bridge `credit` ACK control message (mirroring `herdr-app`'s post-parse `CREDIT` frame) so `HerdrCoreLocalBridge` and Runner Gateway apply true backpressure when the browser tab is throttled.
- **Why**: Under heavy agent output (long diffs, test logs, multi-pane splits), xterm's DOM renderer allocates thousands of span mutations per second; WebGL cuts paint cost ~10x and eliminates frame drops on 4K displays.
- **Trade-off**: Adds `@xterm/addon-webgl` dependency, needs WebGL context-loss recovery when many panes are open (browser limit of ~8–16 active WebGL contexts -> pool WebGL strictly to visible panes, fall back to DOM for background panes).

#### Proposal B: Novice-First "Zero-Jargon" Terminal & Agent Launcher (Alma-Style)

- **What**: Replace the raw `"Working directory (Required) /path/to/repo"` empty state with a Raycast/Alma-style quick launcher: one-click **"Open Terminal"** (defaults to user home or last folder, no path typing required), **"Start Coding Agent"** cards (`Claude Code`, `Codex`, `Pi`) with recent folder chips, and hide `Git` / `Worktree` / `Project` terminology behind an opt-in Expert/Developer toggle.
- **Why**: Directly addresses LingerX's product principle ("novice-friendly, no git/project jargon, Raycast polish") and removes the highest-friction step observed in the live empty-state audit.
- **Trade-off**: Changes existing empty-state UX and updates existing tests (`terminal-navigation.test.tsx`) that currently assert directory-required launch gating.

#### Proposal C: Alma-Style Conversational Transcript View for Coding Agents

- **What**: Upgrade the current raw text `Transcript` (`TerminalLightView`) for recognized coding agents (`Claude Code`, `Codex`, `pi`) into a structured chat timeline (collapsible tool calls, formatted code/diff cards, clickable approval/answer buttons for OSC 7501 `blocked` questions) with one-click flip to the live PTY.
- **Why**: Non-technical users and mobile users can steer running agents like a chat thread while developers retain instant raw-terminal access — Alma's signature differentiator.
- **Trade-off**: Requires structured session/transcript readers per agent runtime (via Daemon / `herdr-core` file access or LingerX's existing runtime trajectory adapters) and clear ownership boundaries with Room Chat.

#### Proposal D: `herdr-core` `size_control` & Full Session Restore (`doc` Sync + `keep` + OSC 7577)

- **What**: Upgrade `HerdrCoreLocalBridge` and Daemon to support `herdr-core`'s `size_control` (`kind=7`) and `FACTS` (`fg`/`bg`/`cursor`/`cell`) frames so Desktop, Web, Mobile, and `herdr-app` never fight over terminal dimensions; persist workspace layouts into `herdr-core`'s `doc` store (`linger-workbench`) with CAS sync instead of browser-only `localStorage`; surface `keep` / `restore_screen` / OSC 7577 resume badges.
- **Why**: Moves layout & session durability from per-browser `localStorage` into `herdr-core` itself so Desktop, Web, and Mobile share one seamless persistent workspace across restarts.
- **Trade-off**: Touches Go Daemon, Node Services relay, Desktop bridge, and Web layout store (cross-layer contract + `service_features` negotiation).
