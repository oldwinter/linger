# Web, Desktop & Mobile Performance Playbook

Use this reference when auditing `apps/web`, `apps/desktop`, and `mobile/` (Go corebridge, Android Kotlin/Compose, iOS Swift).

## 1. Web Bundles & Vite/Rolldown Chunk Hygiene (`apps/web`)

### Automated Ceilings (`apps/web/build-assets.mjs` & `room-chat-closure.build.test.ts`)

| Budget                    | Ceiling                                               | Gate                                         |
| ------------------------- | ----------------------------------------------------- | -------------------------------------------- |
| Initial JS entry closure  | `<= 180 kB` Br (`<= 210 kB` gz, `<= 1000 kB` min)     | `pnpm --filter @linger/web run build:assets` |
| Initial CSS entry closure | `<= 60 kB` Br                                         | `pnpm --filter @linger/web run build:assets` |
| Room Chat static closure  | `<= 20` chunks, `<= 420 kB` Br (`214 -> 12` baseline) | `pnpm --filter @linger/web test:build`       |
| Static chunk graph        | Strictly acyclic (zero static chunk cycles)           | `vite-build.build.test.ts`                   |

### Common Bundle Regression Traps

- **Chunk gravity in `vite.config.ts` `manualChunks`**: Broad regexes (such as `/[\\/]packages[\\/]/` or coarse shared feature buckets like `workspace-shared`) drag `@blocknote/core`, `@mantine/core`, or `markdown-vendor` into unrelated routes (`room-shell`, `room-surface`, `room-task-sidebar`, `local-models-page`). Keep vendor/feature chunks narrow and verify static closure edges after any chunk change.
- **Forbidden static imports in chat and shell (`apps/web/src/features/rooms/chat/**`, `apps/web/src/app/**`)**: Never statically import `mermaid`, `xlsx`, `@e965/xlsx`, `pdfjs-dist`, `@xterm/xterm`, `@blocknote/core`, `@mantine/core`, `motion`, or `@open-file-viewer/core`. Always place them behind dynamic `import()` boundaries.
- **Defeated `React.lazy`**: A lazy component rendered unconditionally on shell boot fetches on every initial navigation and adds a network waterfall. Gate lazy components inside `room-shell.tsx` and `room-surface.tsx` behind the state or feature condition that actually displays them.
- **CSS side-effect bloat**: Never import route-level stylesheets inside leaf icon components (`*-icon.tsx`) or shared `components/ui/**` primitives. Split locale-heavy assets (such as non-active emoji catalogs) behind dynamic imports.

## 2. React Rendering, Streaming & Polling Discipline (`#421`, `#432`–`#434`)

### Preserving `React.memo` on Streaming Surfaces

- **Anti-pattern**: Passing fresh inline arrow functions or object literals to memoized timeline rows (`MessageRow`), creating defensive `[...items]` copies in render helpers, calling `useQueries()` without a stable `combine` selector, or rendering `<SomeContext value={{ a, b }}>` without `useMemo`.
- **Target invariant (`L0`)**: During SSE token streaming, historical `MessageRow` instances must experience **0 re-renders** across sibling delta updates. Protect with a Vitest render-count regression test.
- **Input & layout hygiene**: Never run synchronous `localStorage.setItem` on every keystroke; debounce persistence. Avoid 25–60 Hz polling timers, layout-thrashing forced reflows inside animation frames, or keeping idle `AudioContext` instances open permanently. Always tear down timers, `ResizeObserver`, and `MutationObserver` instances on unmount (`LazyXtermView`, Wiki/Doc editors).

### React Query & DOM Observers

- **Background polling discipline (`L1`)**: Every active TanStack Query poller with `refetchInterval < 10_000` ms must set `refetchIntervalInBackground: false` (or explicitly pause when `document.visibilityState !== "visible"` / `document.hidden`). Raw `setInterval` loops must skip ticks while `document.hidden` is true.
- **No `Date.now()` inside `queryFn` (`L0`)**: Returning a fresh `Date.now()` timestamp inside `queryFn` data defeats TanStack Query's structural sharing and forces full subscriber re-renders on every refetch. Use `query.dataUpdatedAt` instead.
- **No `MutationObserver(document.body, { subtree: true })` (`L1`)**: Observing the entire document body with `subtree: true` fires on every streaming DOM mutation in chat and editors. Attach observers to the narrowest container ref, scope `attributeFilter`, or disconnect immediately once target elements mount.

## 3. Electron Main Process Lifecycle & Cold Start (`apps/desktop/src/main`)

- **Destroyed-object & crash guards (`L0`/`L1`)**:
  - Never read `win.webContents` inside a `"closed"` event listener (the `WebContents` is already destroyed; capture its ID beforehand or clean up on `"close"` / `"destroyed"`).
  - Attach `.on("error", ...)` to every `fs.watch(...)` watcher to prevent unhandled main-process crashes.
  - Register `event.sender.once("destroyed", cleanup)` for every IPC subscription handler so closed/reloaded renderers never leak listeners or timers.
- **Unified `QuitGuard` & secondary windows (`L0`)**: Every secondary `BrowserWindow` (HUD, tear-off, setup, tray popovers) must be tracked and closed deterministically inside `prepareQuit()` / `stop()`. Ensure `ComputerDaemon` shutdown enforces a bounded exit timeout with `SIGKILL` and pipe-drain fallback.
- **Cold-start & main-thread I/O (`L0`)**:
  - Never compute synchronous SHA-256 hashes over 100+ MB staged runtimes or run multi-MiB `readSync` during app startup when manifest mtime/size metadata or async worker verification suffices.
  - Forbid `readFileSync`, `writeFileSync`, `statSync`, `readdirSync`, and `execFileSync` inside `async` functions, `ipcMain.handle`, and local HTTP handlers; reserve `*Sync` strictly for one-shot boot or crash-reporting paths.
- **Event & tray throttling (`L1`)**: Throttle streaming `onProgress` IPC broadcasts and updater status emits (`>= 100 ms`) to prevent native macOS/Windows tray and menu rebuild storms. Debounce `"moved"` / `"resize"` window-bounds writes.

## 4. Mobile Native & Go Corebridge (`mobile/`)

- **Go Corebridge (`mobile/internal/**`)\*\*:
  - Protect flags shared with `time.AfterFunc` using `atomic.Bool` (never plain `bool`).
  - Never have `Close()` acquire the same mutex held by a blocking deadline-less `Write`; close the underlying `net.Conn` first so blocked writers unblock immediately.
  - Give helper goroutines inside `Run(ctx)` a derived `runCtx, cancelRun := context.WithCancel(ctx)` with `defer cancelRun()` and a `sync.WaitGroup` so early error returns never leak goroutines.
  - Never hold global `AppStore.mu` across disk or JNI I/O.
- **Android (`mobile/android/**`)\*\*:
  - Never call `Thread.join()`, `.awaitTermination()`, blocking locks, or inference-contended JNI `stop()` on Main-thread `DefaultLifecycleObserver` or `ComponentCallbacks2.onTrimMemory` callbacks (causes ANRs).
  - Release `WebView` via `AndroidView(onRelease = { it.destroy() })`, not inside a Compose `DisposableEffect`.
  - Avoid collecting high-frequency (e.g., 10 Hz) `StateFlow` updates at the root Composable; isolate collection inside leaf components.
- **iOS (`mobile/native/**`)\*\*:
  - Inside Swift `stop()`, resume any stored `CheckedContinuation` before setting `NWListener.stateUpdateHandler = nil` and calling `cancel()`, preventing permanent continuation leaks.

## 5. Verification Commands

```bash
# Web bundle budgets, chunk closure, and build tests
make check-web-build

# Targeted Web and Desktop unit tests
pnpm --filter @linger/web test src/features/rooms/chat/
pnpm --filter @linger/desktop test

# Mobile Go race tests
cd mobile && CGO_ENABLED=1 go test -race -count=10 ./...
```
