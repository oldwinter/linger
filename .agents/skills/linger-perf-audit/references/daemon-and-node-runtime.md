# Local Daemon, Node Services, Voice & CLI Playbook

Use this reference when auditing `apps/computer/local-daemon`, `apps/node-services`, `apps/voice-runtime`, `apps/teamhub-cli`, `apps/chrome-extension`, `packages/document-model`, `packages/document-files`, `packages/service-kit`, and `packages/local-installation`.

## 1. Local Computer Daemon (`apps/computer/local-daemon`)

- **Bounded stream & transcript tailers (`L1`)**: Never call `bufio.Reader.ReadBytes('\n')` or `ReadString('\n')` on subprocess stdout/stderr, logs, or transcripts with only a post-read length check — a single newline-free chunk can allocate unbounded memory. Use a `ReadSlice('\n')` loop handling `bufio.ErrBufferFull` with a `maxLineBytes` cap and `discardLine` state, or wrap the reader in `io.LimitReader`.
- **Context-guarded channel sends (`L0`)**: Background worker goroutines must never execute bare `events <- ev` sends without either proven pre-buffered capacity >= max producer count or `select { case events <- ev: case <-ctx.Done(): return }`.
- **Lock-free I/O, `fsync` & Gateway writes (`L0`)**: Never hold `sync.Mutex` across `stream.Send`, `fs.WalkDir`, per-file `fsync`/`Sync`, `exec.Command`, `http.Client.Do`, or blocking channel sends (`#419`, `#428`). Copy state under lock, execute I/O outside, then commit state under lock.
- **Ephemeral `http.Transport.Clone()` cleanup (`L0`)**: Any helper calling `http.DefaultTransport.(*http.Transport).Clone()` per request or probe must call `defer client.CloseIdleConnections()` or reuse a long-lived struct-owned client with an explicit `Close()` method.
- **Reconnect & process-tree lifecycle (`L0`)**: Maintain `<1s` disconnect reconnect recovery, reap full process groups and grandchildren on UNIX (`-pgid`) and Windows (`taskkill /T /F`), and keep test hooks free of `sync.WaitGroup` self-deadlocks (e.g., never wait inside a callback awaited by the same `WaitGroup`).
- **Build flag parity (`L0`)**: Keep non-race commands aligned on `CGO_ENABLED=0 -trimpath` (`CGO_ENABLED=1 -race -trimpath` for race runs) so worktrees share one `GOCACHE`.

## 2. Node Services & Voice Runtime (`apps/node-services`, `apps/voice-runtime`)

- **No event-loop sync I/O on hot paths (`L0`)**: Forbid `readFileSync`, `writeFileSync`, `readdirSync`, `statSync`, `lstatSync`, `mkdirSync`, `rmSync`, `copyFileSync`, `gunzipSync`, `execSync`, `execFileSync`, and `spawnSync` inside `async` functions, HTTP/WebSocket handlers, or polling loops. Reserve `*Sync` strictly for one-shot process bootstrap or dedicated `worker_threads` workers.
- **`fs.watch` error handler & `spawn` `stderr` drain (`L1`)**:
  - Every `fs.watch(...)` instance must attach `.on("error", ...)` immediately; an unhandled watcher error crashes the Node process when watched directories are deleted or rotated.
  - Every `child_process.spawn(..., { stdio: [..., "pipe"] })` stream set to `"pipe"` must either attach `'data'`/`pipe()`/`resume()` or switch to `"ignore"`; an unread `stderr` pipe fills the OS pipe buffer (~64 KiB) and deadlocks the child process.
- **Undici `fetch()` non-2xx body cleanup (`L0`)**: Whenever `if (!response.ok)` returns or throws early, cancel the response stream (`await response.body?.cancel().catch(() => undefined)`) so Undici releases the keep-alive socket instead of leaking connections.
- **`Promise.race` loop leak & O(1) deques (`L0`)**:
  - Never pass a long-lived abort/shutdown promise into `Promise.race([chunkPromise, abortPromise])` inside a `for`/`while` streaming loop — V8 retains a reaction record per iteration until the long-lived promise settles. Attach/detach an `AbortSignal` listener or settle once per stream.
  - Replace `queue.shift()` inside drain/streaming loops with an O(1) head-index deque (compacting only when `head > 64 && head * 2 >= items.length`).
- **Zero-copy `Buffer` / `Uint8Array` views & stat-sized reads (`L0`)**:
  - Avoid 1-arg `Buffer.from(uint8)` or `new Uint8Array(buf)` copies on multi-MB payloads. For read-only hashing, parsing, or upload slices, use zero-copy `Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength)`.
  - When `stat.size` is already known, allocate `Buffer.allocUnsafe(Math.min(stat.size, maxBytes))` instead of `Buffer.alloc(maxBytes)`.
- **Async generator early-exit cleanup (`L0`)**: Putting `reader.cancel()` or `abortController.abort()` only inside `catch` misses normal early `break`/`return` by callers. Use:
  ```ts
  let completed = false;
  try {
    // yield chunks ...
    completed = true;
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
  }
  ```
- **Collaboration, Voice & Runner durability (`#420`, `#429`–`#436`)**:
  - Guard Hocuspocus/Yjs document unload locks and keep multiplexed `socketId` identifiers globally unique.
  - Bound in-memory Runner/ASR maps and queues with explicit caps and eviction; explicitly call `reader.cancel()` on locked LiveKit FFI streams; reap LoRA/GPU child processes on shutdown.
  - Attach WebSocket `"error"` handlers before waiting for open/close events.

## 3. TeamHub CLI, Shared Packages & Chrome Extension

- **CLI code-splitting budget (`apps/teamhub-cli`)**: Avoid root barrel imports (e.g., `@linger/document-files` or packages lacking `"sideEffects": false`) that drag heavy lazy-only parsers (`remark-parse`, `rehype-parse`, `ajv`) back into `dist/teamhub.js`. Enforce bundle size and forbidden-marker assertions in `apps/teamhub-cli/scripts/build-cli.mjs`.
- **Honor `withFileTypes: true` & in-flight hashing**: Do not call `lstat()` on every entry inside a `readdir(..., { withFileTypes: true })` loop when `Dirent.isFile()`/`isSymbolicLink()` suffices. Compute SHA-256 in-flight during downloads rather than re-reading multi-GB archives from disk, and memoize immutable `embed.FS` hashes with `sync.Once`.
- **Chrome Extension (`apps/chrome-extension`)**: Early-return in `TabRegistry` focus/tab listeners when `this.#tabs.size === 0` to avoid waking the MV3 service worker with `chrome.windows.getAll()`. Clean up CDP/OOPIF sessions on early close to prevent zombie maps and timers.

## 4. Document Model (`Y.Doc`) & ReDoS Hygiene

- **Single `Y.Doc` decode + mandatory `destroy()` (`L0`)**: Never validate bytes with `inspectRoomDocumentState(bytes)` and then re-decode a second `new Y.Doc()` + `Y.applyUpdate(bytes)`. Use a single validated decode helper (`openValidatedRoomDocument`) wrapped in `try { ... } finally { doc.destroy(); }`. Always destroy transient editors after `replace_body_html`, keep Yjs block reconciliation `O(N log N)`, and avoid duplicate 50 MB base64 string round-trips during validation.
- **ReDoS & V8 stack safety (`#430`, `L1`)**:
  - Ban unbounded base64 data-URI regexes (such as `data:[^;]+;base64,[A-Za-z0-9+/=]+`) without an explicit length cap or linear index scan (4 MiB data URIs overflow V8's regex stack).
  - Ban nested overlapping quantifiers inside lookaheads (e.g., `[A-Za-z0-9._~+/=-]*[A-Z]{2,}[a-z]`).
  - Cache compiled `RegExp` and `Ajv` validator instances outside hot loops, and fast-path valid JSON/YAML parsing before fallback AST parsers.

## 5. Formal TLA+ & Race Verification

When modifying Runner operation state machines, Gateway delivery, or Document durability/Hocuspocus locking, cross-check the formal models in addition to unit tests:

```bash
# Formal TLA+ invariant checks
node .agents/skills/runner-operation-lifecycle/scripts/check.mjs
node .agents/skills/document-durability/scripts/check.mjs

# Local Daemon race + benchmark verification
cd apps/computer/local-daemon && CGO_ENABLED=1 go test -race -trimpath -count=20 ./internal/daemon ./internal/linger/transport ./internal/localmodels
cd apps/computer/local-daemon && CGO_ENABLED=0 go test -trimpath -run='^$' -bench=. -benchmem ./internal/localmodels/...

# Node Services & CLI checks
pnpm --filter @linger/node-services test
pnpm --filter @linger/teamhub-cli build
```
