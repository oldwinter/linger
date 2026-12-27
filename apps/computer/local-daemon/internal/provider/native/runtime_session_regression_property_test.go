package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"pgregory.net/rapid"
)

func propNativeRandomCase(rt *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if rapid.Bool().Draw(rt, "upper") {
			b.WriteString(strings.ToUpper(string(r)))
		} else {
			b.WriteString(strings.ToLower(string(r)))
		}
	}
	return b.String()
}

// Regression property test for commit 499eec1fe (pi-dynamic-external-mcp-deferral-go).
func TestPropertyPiDynamicExternalMCPDeferral_499eec1fe(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		ctxWindow := rapid.OneOf(
			rapid.SampledFrom([]int{-100000, -1, 0, 1, 16384, 32768, 65535, 65536, 65537, 131072, 1000000}),
			rapid.IntRange(-50000, 0),
			rapid.IntRange(1, 65536),
			rapid.IntRange(65537, 2000000),
		).Draw(rt, "context_window")

		// Universal external MCP deferral is enabled across all windows by default,
		// while DisableMicroPrefix rolls back to the legacy <= 16K cutoff.
		if got := shouldDeferExternalMCP(ctxWindow); !got {
			rt.Fatalf("shouldDeferExternalMCP(%d) = %v, want true", ctxWindow, got)
		}
		wantRollback := ctxWindow >= 1 && ctxWindow <= piLegacyMinimalSkillsMaxContextWindow
		if got := shouldDeferExternalMCPForSpec(RunSpec{DisableMicroPrefix: true}, ctxWindow); got != wantRollback {
			rt.Fatalf("shouldDeferExternalMCPForSpec(rollback, %d) = %v, want %v", ctxWindow, got, wantRollback)
		}

		// Target map check: true iff at least one key != "computer" exists.
		var targets map[string]string
		if rapid.Bool().Draw(rt, "non_nil_targets") {
			entryCount := rapid.IntRange(0, 8).Draw(rt, "target_count")
			targets = make(map[string]string, entryCount)
			for i := range entryCount {
				key := rapid.OneOf(
					rapid.SampledFrom([]string{"computer", "Computer", "computer2", "github", "linear", "notion", ""}),
					rapid.StringMatching(`[a-z0-9_-]{1,12}`),
				).Draw(rt, fmt.Sprintf("target_key_%d", i))
				targets[key] = fmt.Sprintf("http://127.0.0.1:%d/mcp", 9000+i)
			}
		}

		wantExternal := false
		for k := range targets {
			if k != "computer" {
				wantExternal = true
				break
			}
		}
		if got := hasExternalMCPTarget(targets); got != wantExternal {
			rt.Fatalf("hasExternalMCPTarget(%v) = %v, want %v", targets, got, wantExternal)
		}
	})
}

// Regression property test for commit c6e754f81 (codex-model-session-thread-lru-and-ttl-eviction).
func TestPropertyCodexModelSessionThreadLRUAndTTLEviction_c6e754f81(t *testing.T) {
	t.Parallel()
	t.Run("eviction_state_machine", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			idleSecs := rapid.SampledFrom([]int{0, 1, 5, 10, 30}).Draw(rt, "idle_secs")
			sessions := &CodexModelSessions{
				Idle:    time.Duration(idleSecs) * time.Second,
				threads: map[string]*codexModelThread{},
			}
			clock := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
			keys := []string{"k0", "k1", "k2", "k3", "k4", "k5", "k6", "k7"}

			steps := rapid.IntRange(15, 50).Draw(rt, "steps")
			for step := range steps {
				op := rapid.IntRange(0, 5).Draw(rt, fmt.Sprintf("op_%d", step))
				switch op {
				case 0:
					// Insert thread (either untouched with zero lastUsed or touched at clock).
					key := rapid.SampledFrom(keys).Draw(rt, "ins_key")
					if _, exists := sessions.threads[key]; !exists {
						th := &codexModelThread{
							key:  key,
							id:   "tid-" + key,
							busy: rapid.Bool().Draw(rt, "ins_busy"),
						}
						sessions.threads[key] = th
						if rapid.Bool().Draw(rt, "ins_touch") {
							prevSeq := sessions.threadSeq
							sessions.touchThreadLocked(th, clock)
							if th.lastUseSeq != prevSeq+1 || !th.lastUsed.Equal(clock) {
								rt.Fatalf("touchThreadLocked failed: seq=%d prev=%d lastUsed=%v clock=%v", th.lastUseSeq, prevSeq, th.lastUsed, clock)
							}
						}
					}
				case 1:
					// Touch an existing thread.
					if len(sessions.threads) > 0 {
						present := make([]string, 0, len(sessions.threads))
						for k := range sessions.threads {
							present = append(present, k)
						}
						slices.Sort(present)
						key := rapid.SampledFrom(present).Draw(rt, "touch_key")
						th := sessions.threads[key]
						prevSeq := sessions.threadSeq
						sessions.touchThreadLocked(th, clock)
						if th.lastUseSeq <= prevSeq || !th.lastUsed.Equal(clock) {
							rt.Fatalf("touchThreadLocked did not advance sequence or timestamp")
						}
					}
				case 2:
					// Toggle busy state on an existing thread.
					if len(sessions.threads) > 0 {
						present := make([]string, 0, len(sessions.threads))
						for k := range sessions.threads {
							present = append(present, k)
						}
						slices.Sort(present)
						key := rapid.SampledFrom(present).Draw(rt, "busy_key")
						sessions.threads[key].busy = !sessions.threads[key].busy
					}
				case 3:
					// Advance clock.
					delta := rapid.SampledFrom([]int{0, 1, 5, 10, 30, 600, 601}).Draw(rt, "delta_secs")
					clock = clock.Add(time.Duration(delta) * time.Second)
				case 4:
					// Evict expired threads and verify exact oracle.
					idleDur := sessions.idleDuration()
					wantEvicted := map[string]*codexModelThread{}
					wantSurviving := map[string]*codexModelThread{}
					for k, th := range sessions.threads {
						if !th.busy && !th.lastUsed.IsZero() && clock.Sub(th.lastUsed) >= idleDur {
							wantEvicted[k] = th
						} else {
							wantSurviving[k] = th
						}
					}
					got := sessions.evictExpiredThreadsLocked(clock)
					if len(got) != len(wantEvicted) {
						rt.Fatalf("evictExpiredThreadsLocked returned %d threads, want %d", len(got), len(wantEvicted))
					}
					seen := map[string]bool{}
					for _, th := range got {
						if th.busy {
							rt.Fatalf("evictExpiredThreadsLocked evicted busy thread %q", th.key)
						}
						if wantEvicted[th.key] != th {
							rt.Fatalf("evictExpiredThreadsLocked evicted unexpected thread %q", th.key)
						}
						if seen[th.key] {
							rt.Fatalf("evictExpiredThreadsLocked returned duplicate thread %q", th.key)
						}
						seen[th.key] = true
						if _, stillPresent := sessions.threads[th.key]; stillPresent {
							rt.Fatalf("evicted thread %q still present in sessions.threads", th.key)
						}
					}
					if len(sessions.threads) != len(wantSurviving) {
						rt.Fatalf("remaining threads = %d, want %d", len(sessions.threads), len(wantSurviving))
					}
					for k, th := range wantSurviving {
						if sessions.threads[k] != th {
							rt.Fatalf("surviving thread %q missing after evictExpiredThreadsLocked", k)
						}
					}
				case 5:
					// Evict LRU threads and verify exact invariants.
					maxKeep := rapid.IntRange(-2, len(sessions.threads)+2).Draw(rt, "max_keep")
					before := make(map[string]*codexModelThread, len(sessions.threads))
					busyCount := 0
					for k, th := range sessions.threads {
						before[k] = th
						if th.busy {
							busyCount++
						}
					}
					got := sessions.evictLRUThreadsLocked(maxKeep)

					effectiveKeep := max(maxKeep, 0)
					wantRemaining := min(len(before), max(effectiveKeep, busyCount))
					if len(sessions.threads) != wantRemaining {
						rt.Fatalf("evictLRUThreadsLocked(%d): remaining=%d, want %d (before=%d busy=%d)", maxKeep, len(sessions.threads), wantRemaining, len(before), busyCount)
					}
					if len(got) != len(before)-len(sessions.threads) {
						rt.Fatalf("evictLRUThreadsLocked(%d): evicted slice len=%d, want %d", maxKeep, len(got), len(before)-len(sessions.threads))
					}

					// Evicted threads must be non-busy, unique, removed from map, and in ascending lastUseSeq order.
					evictedSet := map[string]*codexModelThread{}
					for i, th := range got {
						if th.busy {
							rt.Fatalf("evictLRUThreadsLocked evicted busy thread %q", th.key)
						}
						if _, stillThere := sessions.threads[th.key]; stillThere {
							rt.Fatalf("LRU-evicted thread %q still in map", th.key)
						}
						if evictedSet[th.key] != nil {
							rt.Fatalf("LRU-evicted duplicate thread %q", th.key)
						}
						evictedSet[th.key] = th
						if i > 0 {
							prev := got[i-1]
							if th.lastUseSeq < prev.lastUseSeq || (prev.lastUseSeq > 0 && th.lastUseSeq == prev.lastUseSeq) {
								rt.Fatalf("LRU eviction order violated: seq[%d]=%d before seq[%d]=%d", i-1, prev.lastUseSeq, i, th.lastUseSeq)
							}
						}
					}
					// Every evicted thread must have lastUseSeq <= every surviving non-busy thread.
					for _, ev := range got {
						for _, rem := range sessions.threads {
							if !rem.busy && ev.lastUseSeq > rem.lastUseSeq {
								rt.Fatalf("evicted newer thread %q (seq=%d) while older non-busy thread %q (seq=%d) survived", ev.key, ev.lastUseSeq, rem.key, rem.lastUseSeq)
							}
						}
					}
					// Exact partition check: evictedSet U sessions.threads == before.
					for k, th := range before {
						_, inEvicted := evictedSet[k]
						_, inRemaining := sessions.threads[k]
						if inEvicted == inRemaining {
							rt.Fatalf("thread %q partition error: inEvicted=%v inRemaining=%v", k, inEvicted, inRemaining)
						}
						if th.busy && !inRemaining {
							rt.Fatalf("busy thread %q missing after LRU eviction", k)
						}
					}
				}
			}
		})
	})

	t.Run("run_enforces_max_threads_and_ttl", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			maxThreads := rapid.IntRange(1, 3).Draw(rt, "max_threads")
			numCalls := rapid.IntRange(maxThreads+1, maxThreads+4).Draw(rt, "num_calls")

			fake := newModelSessionFake()
			now := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
			var clockMu sync.Mutex
			sessions := &CodexModelSessions{
				Idle:       5 * time.Minute,
				MaxThreads: maxThreads,
				start:      fake.start,
				now: func() time.Time {
					clockMu.Lock()
					defer clockMu.Unlock()
					return now
				},
			}
			defer sessions.Close()

			runtimeSpec := CodexModelRuntime{Executable: "codex", Version: "0.165.0", Dir: "/work"}
			for i := range numCalls {
				if rapid.Bool().Draw(rt, fmt.Sprintf("advance_past_ttl_%d", i)) {
					clockMu.Lock()
					now = now.Add(6 * time.Minute)
					clockMu.Unlock()
				}
				sessName := fmt.Sprintf("sess-%d", i)
				if _, err := sessions.Run(context.Background(), runtimeSpec, modelSessionCall(sessName)); err != nil {
					rt.Fatalf("Run(%s) failed: %v", sessName, err)
				}
				sessions.mu.Lock()
				threadCount := len(sessions.threads)
				sessions.mu.Unlock()
				if threadCount > maxThreads {
					rt.Fatalf("resident threads=%d exceeded MaxThreads=%d", threadCount, maxThreads)
				}
			}
		})
	})
}

type propFastCloseWriter struct {
	once    sync.Once
	onClose func()
}

func (w *propFastCloseWriter) Write(p []byte) (int, error) { return len(p), nil }

func (w *propFastCloseWriter) Close() error {
	w.once.Do(func() {
		if w.onClose != nil {
			w.onClose()
		}
	})
	return nil
}

func propAssertSessionMutexUnlocked(sessions *CodexModelSessions, lockHeldErr *atomic.Bool) {
	lockCheck := make(chan struct{})
	go func() {
		sessions.mu.Lock()
		_ = sessions.server
		sessions.mu.Unlock()
		close(lockCheck)
	}()
	select {
	case <-lockCheck:
	case <-time.After(2 * time.Second):
		lockHeldErr.Store(true)
	}
}

// Regression property test for commit c6e754f81 (codex-model-session-startup-coalescing-and-orphan-reap).
func TestPropertyCodexModelSessionStartupCoalescingAndOrphanReap_c6e754f81(t *testing.T) {
	t.Parallel()
	t.Run("arm_idle_locked_guards_and_identity", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			hasServer := rapid.Bool().Draw(rt, "has_server")
			activeCalls := rapid.IntRange(0, 3).Draw(rt, "active_calls")
			hasStarting := rapid.Bool().Draw(rt, "has_starting")

			s := &CodexModelSessions{Idle: time.Hour, activeCalls: activeCalls}
			if hasServer {
				s.server = &codexModelServer{exited: make(chan struct{})}
			}
			if hasStarting {
				s.starting = &codexModelServerStart{done: make(chan struct{})}
			}
			s.mu.Lock()
			s.armIdleLocked()
			armed := s.idle != nil
			s.stopIdleLocked()
			s.mu.Unlock()

			wantArmed := hasServer && activeCalls == 0 && !hasStarting
			if armed != wantArmed {
				rt.Fatalf("armIdleLocked armed=%v, want %v (server=%v activeCalls=%d starting=%v)", armed, wantArmed, hasServer, activeCalls, hasStarting)
			}

			// codexModelServerIdentity must distinguish Executable, Version, CODEX_HOME, and Model.
			baseRT := CodexModelRuntime{
				Executable:  rapid.StringMatching(`[a-z0-9/_-]{1,10}`).Draw(rt, "exec"),
				Version:     rapid.StringMatching(`[0-9.]{1,8}`).Draw(rt, "ver"),
				Model:       rapid.StringMatching(`[a-z0-9.-]{1,10}`).Draw(rt, "model"),
				Environment: map[string]string{"CODEX_HOME": rapid.StringMatching(`/[a-z0-9/_-]{1,10}`).Draw(rt, "home")},
			}
			baseID := codexModelServerIdentity(baseRT)
			modRT := baseRT
			modRT.Environment = map[string]string{"CODEX_HOME": baseRT.Environment["CODEX_HOME"]}
			switch rapid.IntRange(0, 3).Draw(rt, "mutate_field") {
			case 0:
				modRT.Executable += "-alt"
			case 1:
				modRT.Version += ".1"
			case 2:
				modRT.Model += "-alt"
			case 3:
				modRT.Environment["CODEX_HOME"] += "-alt"
			}
			if codexModelServerIdentity(modRT) == baseID {
				rt.Fatalf("codexModelServerIdentity collided for %+v and %+v", baseRT, modRT)
			}
		})
	})

	t.Run("orphan_reap_when_all_waiters_cancel_mid_startup", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			waiterCount := rapid.IntRange(1, 4).Draw(rt, "waiter_count")
			lateReturnServer := rapid.Bool().Draw(rt, "late_return_server")

			var (
				mu             sync.Mutex
				startedServers []*atomic.Bool
				startObserved  atomic.Int32
				startCtxDone   atomic.Bool
				lockHeldErr    atomic.Bool
			)
			startEntered := make(chan struct{}, 8)
			releaseStart := make(chan struct{})

			var sessions *CodexModelSessions
			sessions = &CodexModelSessions{
				Idle: time.Hour,
				start: func(startCtx context.Context, _ CodexModelRuntime) (*codexModelServer, error) {
					startObserved.Add(1)
					// Prove s.mu is NOT held while start runs.
					propAssertSessionMutexUnlocked(sessions, &lockHeldErr)

					select {
					case startEntered <- struct{}{}:
					default:
					}

					// Wait for all waiters to cancel startCtx, then proceed.
					// Check startCtx.Err() even if releaseStart wins a simultaneous select.
					select {
					case <-startCtx.Done():
						startCtxDone.Store(true)
					case <-releaseStart:
						if startCtx.Err() != nil {
							startCtxDone.Store(true)
						}
					}

					if !lateReturnServer {
						return nil, startCtx.Err()
					}
					// Simulate a start function returning a late server after startCtx cancelled.
					stopped := &atomic.Bool{}
					var srv *codexModelServer
					w := &propFastCloseWriter{onClose: func() {
						// Prove s.mu is NOT held while server.stop runs.
						propAssertSessionMutexUnlocked(sessions, &lockHeldErr)
						stopped.Store(true)
						srv.transport.fail(errCodexChildGone)
						close(srv.exited)
					}}
					srv = newCodexModelServer(newCodexTransport(w), func() {}, newErrorTail(nil, defaultStderrTail))
					mu.Lock()
					startedServers = append(startedServers, stopped)
					mu.Unlock()
					return srv, nil
				},
			}

			rtSpec := CodexModelRuntime{Executable: "codex", Version: "1.0", Model: "m1"}
			identity := codexModelServerIdentity(rtSpec)

			cancels := make([]context.CancelFunc, waiterCount)
			var wg sync.WaitGroup
			for i := range waiterCount {
				ctx, cancel := context.WithCancel(context.Background())
				cancels[i] = cancel
				wg.Add(1)
				go func() {
					defer wg.Done()
					_, _ = sessions.acquireServer(ctx, rtSpec, identity)
				}()
			}

			// Wait until the single coalesced start is in-flight, then cancel all waiters.
			<-startEntered
			for _, c := range cancels {
				c()
			}
			wg.Wait()
			close(releaseStart)
			sessions.Close()

			if lockHeldErr.Load() {
				rt.Fatalf("s.mu was held across start or server.stop")
			}
			if !startCtxDone.Load() {
				rt.Fatalf("startCtx was not cancelled after all %d waiters cancelled", waiterCount)
			}
			sessions.mu.Lock()
			srvNil := sessions.server == nil
			startNil := sessions.starting == nil
			stopCount := len(sessions.stopping)
			sessions.mu.Unlock()
			if !srvNil || !startNil || stopCount != 0 {
				rt.Fatalf("post-Close state not clean: serverNil=%v startingNil=%v stopping=%d", srvNil, startNil, stopCount)
			}
			mu.Lock()
			for idx, stopped := range startedServers {
				if !stopped.Load() {
					rt.Fatalf("orphan server #%d was not stopped", idx)
				}
			}
			mu.Unlock()
		})
	})

	t.Run("concurrent_acquire_coalescing_and_close", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			callerCount := rapid.IntRange(2, 5).Draw(rt, "caller_count")
			interleaveClose := rapid.Bool().Draw(rt, "interleave_close")
			models := make([]string, callerCount)
			cancelCaller := make([]bool, callerCount)
			for i := range callerCount {
				models[i] = rapid.SampledFrom([]string{"model-a", "model-b"}).Draw(rt, fmt.Sprintf("model_%d", i))
				cancelCaller[i] = rapid.Bool().Draw(rt, fmt.Sprintf("cancel_%d", i))
			}

			var (
				mu             sync.Mutex
				startedServers []*atomic.Bool
				lockHeldErr    atomic.Bool
			)
			var sessions *CodexModelSessions
			sessions = &CodexModelSessions{
				Idle: time.Hour,
				start: func(startCtx context.Context, _ CodexModelRuntime) (*codexModelServer, error) {
					propAssertSessionMutexUnlocked(sessions, &lockHeldErr)
					if err := startCtx.Err(); err != nil {
						return nil, err
					}
					stopped := &atomic.Bool{}
					var srv *codexModelServer
					w := &propFastCloseWriter{onClose: func() {
						propAssertSessionMutexUnlocked(sessions, &lockHeldErr)
						stopped.Store(true)
						srv.transport.fail(errCodexChildGone)
						close(srv.exited)
					}}
					srv = newCodexModelServer(newCodexTransport(w), func() {}, newErrorTail(nil, defaultStderrTail))
					mu.Lock()
					startedServers = append(startedServers, stopped)
					mu.Unlock()
					return srv, nil
				},
			}

			var wg sync.WaitGroup
			for i := range callerCount {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					ctx, cancel := context.WithCancel(context.Background())
					defer cancel()
					if cancelCaller[idx] {
						cancel()
					}
					spec := CodexModelRuntime{Executable: "codex", Version: "1.0", Model: models[idx]}
					_, _ = sessions.acquireServer(ctx, spec, codexModelServerIdentity(spec))
				}(i)
			}
			if interleaveClose {
				wg.Add(1)
				go func() {
					defer wg.Done()
					sessions.Close()
				}()
			}
			wg.Wait()
			sessions.Close()

			if lockHeldErr.Load() {
				rt.Fatalf("s.mu was held across start or server.stop")
			}
			sessions.mu.Lock()
			srvNil := sessions.server == nil
			startNil := sessions.starting == nil
			stopCount := len(sessions.stopping)
			sessions.mu.Unlock()
			if !srvNil || !startNil || stopCount != 0 {
				rt.Fatalf("post-Close state not clean: serverNil=%v startingNil=%v stopping=%d", srvNil, startNil, stopCount)
			}
			mu.Lock()
			for idx, stopped := range startedServers {
				if !stopped.Load() {
					rt.Fatalf("started server #%d was not stopped after Close()", idx)
				}
			}
			mu.Unlock()
		})
	})
}

// Regression property test for commit 0f837f74c (byor-acp-turn-emit-close-race).
func TestPropertyBYORACPTurnEmitCloseRace_0f837f74c(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		emitters := rapid.IntRange(2, 6).Draw(rt, "emitters")
		eventsPerEmitter := rapid.IntRange(2, 12).Draw(rt, "events_per_emitter")
		closers := rapid.IntRange(1, 4).Draw(rt, "closers")
		bufSize := rapid.IntRange(0, 8).Draw(rt, "buf_size")
		drain := rapid.Bool().Draw(rt, "drain")

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		turn := &byorACPTurn{
			runCtx: ctx,
			cancel: cancel,
			events: make(chan Event, bufSize),
			tools:  map[byorToolCallKey]BackgroundTool{},
		}

		var drainWG sync.WaitGroup
		if drain {
			drainWG.Add(1)
			go func() {
				defer drainWG.Done()
				for range turn.events {
				}
			}()
		}

		var wg sync.WaitGroup
		for e := range emitters {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for n := range eventsPerEmitter {
					turn.emit(Event{Kind: EventText, Body: fmt.Sprintf("e%d-%d", id, n)})
				}
			}(e)
		}

		for range closers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				// Mirrors drive(): cancel runCtx before closing events so blocked emits unblock cleanly.
				cancel()
				turn.closeEvents()
			}()
		}

		wg.Wait()
		// Repeated closeEvents must remain idempotent.
		turn.closeEvents()
		if drain {
			drainWG.Wait()
		} else {
			for range turn.events {
			}
		}

		// Emitting after closeEvents must never panic or deliver any event.
		turn.emit(Event{Kind: EventText, Body: "post-close"})
		if ev, ok := <-turn.events; ok {
			rt.Fatalf("received event %+v after closeEvents()", ev)
		}
	})
}

type propLineSignalingWriter struct {
	mu    sync.Mutex
	lines []string
	ch    chan string
}

func newPropLineSignalingWriter(capSize int) *propLineSignalingWriter {
	return &propLineSignalingWriter{ch: make(chan string, capSize)}
}

func (w *propLineSignalingWriter) Write(p []byte) (int, error) {
	text := string(p)
	w.mu.Lock()
	for _, line := range strings.Split(strings.TrimSuffix(text, "\n"), "\n") {
		if line != "" {
			w.lines = append(w.lines, line)
			select {
			case w.ch <- line:
			default:
			}
		}
	}
	w.mu.Unlock()
	return len(p), nil
}

// Regression property test for commit 0f837f74c (byor-acp-frame-conn-data-race).
func TestPropertyBYORACPFrameConnDataRace_0f837f74c(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		turn := &byorACPTurn{
			spec:   BYORSpecs[0],
			runCtx: ctx,
			cancel: cancel,
			proc:   nil, // Explicitly nil to prove handleFrame/handlePermissionRequest never dereference t.proc.
			events: make(chan Event, 64),
			tools:  map[byorToolCallKey]BackgroundTool{},
		}
		defer turn.closeEvents()

		frameCount := rapid.IntRange(1, 8).Draw(rt, "frame_count")
		writer := newPropLineSignalingWriter(frameCount * 2)
		conn := newACPConn(writer, nil)

		expectedResponses := 0
		for i := range frameCount {
			useNilConn := rapid.Bool().Draw(rt, fmt.Sprintf("nil_conn_%d", i))
			kind := rapid.IntRange(0, 5).Draw(rt, fmt.Sprintf("frame_kind_%d", i))
			id := json.RawMessage(strconv.Itoa(i + 1))

			var targetConn *acpConn
			if !useNilConn {
				targetConn = conn
			}

			switch kind {
			case 0:
				// session/update agent_message_chunk.
				params, _ := json.Marshal(map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": fmt.Sprintf("chunk-%d", i)},
					},
				})
				turn.handleFrame(targetConn, acpFrame{Method: "session/update", Params: params})
			case 1:
				// session/request_permission with valid options.
				params, _ := json.Marshal(map[string]any{
					"toolCall": map[string]any{
						"toolCallId": fmt.Sprintf("tc-%d", i),
						"name":       "run_command",
						"kind":       "execute",
						"rawInput":   map[string]any{"CommandLine": "echo hi"},
					},
					"options": []map[string]any{
						{"optionId": "allow-1", "kind": "allow_once"},
						{"optionId": "reject-1", "kind": "reject_once"},
					},
				})
				if useNilConn {
					// Synchronous call verifies nil conn safety without dangling goroutines.
					turn.handlePermissionRequest(nil, id, params)
				} else {
					expectedResponses++
					turn.handleFrame(targetConn, acpFrame{ID: id, Method: "session/request_permission", Params: params})
				}
			case 2:
				// session/request_permission with malformed JSON or empty options.
				badParams := rapid.SampledFrom([]string{`{invalid`, `{"options":[]}`, `{}`}).Draw(rt, "bad_perm_params")
				if useNilConn {
					turn.handlePermissionRequest(nil, id, json.RawMessage(badParams))
				} else {
					expectedResponses++
					turn.handleFrame(targetConn, acpFrame{ID: id, Method: "session/request_permission", Params: json.RawMessage(badParams)})
				}
			case 3:
				// Unsupported method with ID.
				if !useNilConn {
					expectedResponses++
				}
				turn.handleFrame(targetConn, acpFrame{ID: id, Method: "byor/unsupported_method"})
			case 4:
				// Unsupported notification without ID (must not write any response).
				turn.handleFrame(targetConn, acpFrame{Method: "byor/notification_only"})
			case 5:
				// session/request_permission notification without ID (must not spawn/write).
				turn.handleFrame(targetConn, acpFrame{Method: "session/request_permission", Params: json.RawMessage(`{}`)})
			}
		}

		// Drain all expected JSON-RPC responses and verify each is well-formed JSON.
		for r := range expectedResponses {
			select {
			case line := <-writer.ch:
				var msg map[string]any
				if err := json.Unmarshal([]byte(line), &msg); err != nil {
					rt.Fatalf("response #%d invalid JSON %q: %v", r, line, err)
				}
				if _, hasResult := msg["result"]; !hasResult {
					if _, hasErr := msg["error"]; !hasErr {
						rt.Fatalf("response #%d missing result/error: %q", r, line)
					}
				}
			case <-time.After(2 * time.Second):
				rt.Fatalf("timed out waiting for response %d/%d", r+1, expectedResponses)
			}
		}

		// Concurrently assign turn.proc while invoking handleFrame(conn, ...) to prove zero data race on turn.proc.
		var raceWG sync.WaitGroup
		raceWG.Add(2)
		go func() {
			defer raceWG.Done()
			turn.proc = &byorACPProcess{}
		}()
		go func() {
			defer raceWG.Done()
			turn.handleFrame(conn, acpFrame{ID: json.RawMessage(`999`), Method: "byor/race_probe"})
		}()
		raceWG.Wait()
		select {
		case <-writer.ch:
		case <-time.After(2 * time.Second):
			rt.Fatalf("timed out waiting for race probe error response")
		}
	})
}

// Regression property test for commit 0f837f74c (byor-acp-process-tree-stop-confirmation-and-temp-guard).
func TestPropertyBYORACPProcessTreeStopConfirmationAndTempGuard_0f837f74c(t *testing.T) {
	t.Cleanup(func() { byorTreeCheck.Store(nil) })

	rapid.Check(t, func(rt *rapid.T) {
		firstCheck := rapid.Bool().Draw(rt, "tree_check_first")
		secondCheck := rapid.Bool().Draw(rt, "tree_check_second")
		wantConfirmed := firstCheck || secondCheck
		concurrentStoppers := rapid.IntRange(2, 5).Draw(rt, "concurrent_stoppers")
		completeExchange := rapid.Bool().Draw(rt, "complete_exchange")

		var checkCalls atomic.Int32
		checkFn := func(_ *exec.Cmd, _ time.Duration) bool {
			call := checkCalls.Add(1)
			if call == 1 {
				return firstCheck
			}
			return secondCheck
		}
		byorTreeCheck.Store(&checkFn)
		defer byorTreeCheck.Store(nil)

		// Part A: Concurrent calls to p.stop() execute stopTree() once and return identical booleans.
		stdinR, stdinW, err := os.Pipe()
		if err != nil {
			rt.Fatalf("stdin pipe: %v", err)
		}
		stdoutR, stdoutW, err := os.Pipe()
		if err != nil {
			_ = stdinR.Close()
			_ = stdinW.Close()
			rt.Fatalf("stdout pipe: %v", err)
		}
		stdinEOF := make(chan struct{})
		go func() {
			_, _ = io.Copy(io.Discard, stdinR)
			_ = stdinR.Close()
			close(stdinEOF)
		}()
		_ = stdoutW.Close()

		exited := make(chan struct{})
		close(exited)
		conn := newACPConn(stdinW, nil)
		close(conn.closed)

		proc := &byorACPProcess{
			cmd:    &exec.Cmd{},
			stdin:  stdinW,
			stdout: stdoutR,
			conn:   conn,
			cancel: func() {},
			exited: exited,
		}

		results := make([]bool, concurrentStoppers)
		var wg sync.WaitGroup
		for i := range concurrentStoppers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				results[idx] = proc.stop()
			}(i)
		}
		wg.Wait()
		<-stdinEOF
		proc.closeStdout()

		for i, got := range results {
			if got != wantConfirmed {
				rt.Fatalf("concurrent stop()[%d] = %v, want %v (first=%v second=%v)", i, got, wantConfirmed, firstCheck, secondCheck)
			}
		}
		wantChecks := int32(2)
		if firstCheck {
			wantChecks = 1
		}
		if gotChecks := checkCalls.Load(); gotChecks != wantChecks {
			rt.Fatalf("byorTreeCheck called %d times across %d stop() callers, want %d", gotChecks, concurrentStoppers, wantChecks)
		}

		// Part B: drive() sets ExitConfirmed/ExitUnconfirmed and calls releaseTemp iff confirmed.
		checkCalls.Store(0)
		dStdinR, dStdinW, err := os.Pipe()
		if err != nil {
			rt.Fatalf("drive stdin pipe: %v", err)
		}
		dStdoutR, dStdoutW, err := os.Pipe()
		if err != nil {
			_ = dStdinR.Close()
			_ = dStdinW.Close()
			rt.Fatalf("drive stdout pipe: %v", err)
		}

		dExited := make(chan struct{})
		dConn := newACPConn(dStdinW, nil)
		responderDone := make(chan struct{})
		go func() {
			defer close(responderDone)
			defer close(dExited)
			defer func() { _ = dStdoutW.Close() }()
			defer func() { _ = dStdinR.Close() }()
			if !completeExchange {
				// Close stdout immediately to fail exchange quickly, then wait for stdin close.
				_ = dStdoutW.Close()
				_, _ = io.Copy(io.Discard, dStdinR)
				return
			}
			scanner := bufio.NewScanner(dStdinR)
			enc := json.NewEncoder(dStdoutW)
			for scanner.Scan() {
				var req struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
				}
				if json.Unmarshal(scanner.Bytes(), &req) != nil {
					continue
				}
				switch req.Method {
				case "initialize":
					_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
				case "session/new":
					_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "s-prop"}})
				case "session/prompt":
					_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
				}
			}
		}()

		pipeReader := newACPPipeReader(dStdoutR)
		serveDone := make(chan struct{})
		go func() {
			defer close(serveDone)
			dConn.serve(pipeReader)
			pipeReader.markClosed()
		}()

		driveCtx, driveCancel := context.WithCancel(context.Background())
		dProc := &byorACPProcess{
			cmd:        &exec.Cmd{},
			stdin:      dStdinW,
			stdout:     dStdoutR,
			pipeReader: pipeReader,
			conn:       dConn,
			cancel:     func() {},
			exited:     dExited,
		}
		var releaseCalls atomic.Int32
		turn := &byorACPTurn{
			spec:    BYORSpecs[0],
			runSpec: RunSpec{Dir: "/tmp"},
			runCtx:  driveCtx,
			cancel:  driveCancel,
			proc:    dProc,
			events:  make(chan Event, 16),
			outcome: make(chan Outcome, 1),
			tools:   map[byorToolCallKey]BackgroundTool{},
			releaseTemp: func() error {
				releaseCalls.Add(1)
				return nil
			},
		}

		go turn.drive("hello", nil)
		for range turn.events {
		}
		outcome, ok := <-turn.outcome
		<-responderDone
		<-serveDone
		dProc.closeStdout()

		if !ok {
			rt.Fatalf("outcome channel closed without value")
		}
		if outcome.ExitConfirmed != wantConfirmed {
			rt.Fatalf("Outcome.ExitConfirmed = %v, want %v", outcome.ExitConfirmed, wantConfirmed)
		}
		if outcome.ExitUnconfirmed != !wantConfirmed {
			rt.Fatalf("Outcome.ExitUnconfirmed = %v, want %v", outcome.ExitUnconfirmed, !wantConfirmed)
		}
		wantReleases := int32(0)
		if wantConfirmed {
			wantReleases = 1
		}
		if gotReleases := releaseCalls.Load(); gotReleases != wantReleases {
			rt.Fatalf("releaseTemp called %d times, want %d (confirmed=%v)", gotReleases, wantReleases, wantConfirmed)
		}
	})
}

// Regression property test for commit bdee29b37 (byor-acp-safe-launch-args-and-sweep-rejection).
func TestPropertyBYORACPSafeLaunchArgsAndSweepRejection_bdee29b37(t *testing.T) {
	t.Parallel()
	// Universal BYORSpecs invariant: no BYORSpec includes "agent" in FallbackPrograms.
	for _, spec := range BYORSpecs {
		for _, fb := range spec.FallbackPrograms {
			if strings.EqualFold(strings.TrimSpace(fb), "agent") {
				t.Fatalf("BYORSpec %q includes generic fallback program %q", spec.Kind, fb)
			}
		}
	}

	rapid.Check(t, func(rt *rapid.T) {
		kind := rapid.OneOf(
			rapid.SampledFrom([]string{"gemini", "cursor", "opencode", "hermes", "codex", "claude", "pi", "antigravity", "", "unknown"}),
			rapid.StringMatching(`[a-z0-9_-]{0,12}`),
		).Draw(rt, "kind")
		readOnlySweep := rapid.Bool().Draw(rt, "read_only_sweep")
		computerArgs := rapid.SliceOfN(rapid.StringMatching(`--[a-z-]{1,10}`), 0, 2).Draw(rt, "computer_args")
		agentArgs := rapid.SliceOfN(rapid.StringMatching(`--[a-z-]{1,10}`), 0, 2).Draw(rt, "agent_args")
		dir := rapid.SampledFrom([]string{"", "   ", "/tmp/work", "/Users/dev/repo", "relative/dir"}).Draw(rt, "dir")

		spec := RunSpec{
			Dir:          dir,
			ComputerArgs: computerArgs,
			AgentArgs:    agentArgs,
		}
		if readOnlySweep {
			spec.PermissionReviewer = &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep}
		} else if rapid.Bool().Draw(rt, "default_reviewer") {
			spec.PermissionReviewer = &permission.Reviewer{Mode: permission.PolicyModeDefault}
		}

		args, err := BYORBuildLaunchArgs(kind, spec)
		byor, known := LookupBYORSpec(kind)

		switch {
		case !known:
			if err == nil {
				rt.Fatalf("BYORBuildLaunchArgs(%q) succeeded for unknown kind: %v", kind, args)
			}
		case readOnlySweep:
			if err == nil || !strings.Contains(err.Error(), "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
				rt.Fatalf("BYORBuildLaunchArgs(%q, readOnlySweep) err=%v, want LOOK_AROUND_RUNTIME_UNSUPPORTED", kind, err)
			}
		case len(computerArgs) > 0 || len(agentArgs) > 0:
			if err == nil {
				rt.Fatalf("BYORBuildLaunchArgs(%q) accepted custom args (%v, %v): %v", kind, computerArgs, agentArgs, args)
			}
		default:
			if err != nil {
				rt.Fatalf("BYORBuildLaunchArgs(%q) unexpected error: %v", kind, err)
			}
			want := make([]string, 0, len(byor.SafePrefixArgs)+len(byor.ACPArgs)+len(byor.SafeSuffixArgs)+2)
			want = append(want, byor.SafePrefixArgs...)
			want = append(want, byor.ACPArgs...)
			want = append(want, byor.SafeSuffixArgs...)
			if kind == "opencode" && strings.TrimSpace(dir) != "" {
				want = append(want, "--cwd", dir)
			}
			if !slices.Equal(args, want) {
				rt.Fatalf("BYORBuildLaunchArgs(%q, dir=%q) = %v, want %v", kind, dir, args, want)
			}
		}
	})
}

// Regression property test for commit f2202d0d6 (daemon-codex-read-only-sweep-sandbox-args).
func TestPropertyCodexReadOnlySweepSandboxArgs_f2202d0d6(t *testing.T) {
	t.Parallel()
	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))
	adversarialOverrides := [][]string{
		{"--config", `sandbox_mode="danger-full-access"`},
		{"-c", `sandbox_mode="workspace-write"`},
		{`--config=sandbox_mode="danger-full-access"`},
		{`-csandbox_mode="danger-full-access"`},
		{"--config", `approval_policy="never"`},
		{"--config", `model_reasoning_effort="high"`},
		{"--enable", "web_search_request"},
	}

	rapid.Check(t, func(rt *rapid.T) {
		var profileArgs, compArgs, agentArgs []string
		for range rapid.IntRange(0, 3).Draw(rt, "n_profile_args") {
			profileArgs = append(profileArgs, rapid.SampledFrom(adversarialOverrides).Draw(rt, "p_arg")...)
		}
		for range rapid.IntRange(0, 3).Draw(rt, "n_comp_args") {
			compArgs = append(compArgs, rapid.SampledFrom(adversarialOverrides).Draw(rt, "c_arg")...)
		}
		for range rapid.IntRange(0, 3).Draw(rt, "n_agent_args") {
			agentArgs = append(agentArgs, rapid.SampledFrom(adversarialOverrides).Draw(rt, "a_arg")...)
		}
		home := rapid.SampledFrom([]string{"", "/tmp/codex-home"}).Draw(rt, "home")
		withoutWeb := rapid.Bool().Draw(rt, "without_web")
		readOnlySweep := rapid.Bool().Draw(rt, "read_only_sweep")

		profile := Profile{CodexConfigArgs: profileArgs}
		spec := RunSpec{
			ComputerArgs:          compArgs,
			AgentArgs:             agentArgs,
			WithoutNativeWebTools: withoutWeb,
		}
		if readOnlySweep {
			spec.CodexPermissionHook = &permission.CodexHook{ReadOnlySweep: true}
		} else if rapid.Bool().Draw(rt, "non_nil_hook_false") {
			spec.CodexPermissionHook = &permission.CodexHook{ReadOnlySweep: false}
		}

		args := codexExecutionArgs(profile, spec, home, discardLogger)

		// Find indices of every --config / -c override in args.
		lastReadOnlyPair := -1
		lastSandboxOverride := -1
		lastUserArgIdx := -1
		// Locate the end of CodexSubAgentConfig() sentinel ("agents.enabled=false"),
		// which CodexAppServerArgs always appends strictly after all user args.
		subAgentEnd := -1
		for i := 0; i < len(args); i++ {
			val, consumed, ok := codexConfigOverride(args, i)
			if ok {
				if val == "agents.enabled=false" {
					subAgentEnd = i + consumed - 1
				}
				if args[i] == "--config" && i+1 < len(args) && args[i+1] == `sandbox_mode="read-only"` {
					lastReadOnlyPair = i
				}
				if path, parsed := codexOverridePath(val); parsed && len(path) == 1 && path[0] == "sandbox_mode" {
					lastSandboxOverride = i
				}
				if subAgentEnd == -1 {
					lastUserArgIdx = i + consumed - 1
				}
				i += consumed - 1
			}
		}

		if readOnlySweep {
			if lastReadOnlyPair == -1 {
				rt.Fatalf("ReadOnlySweep=true omitted --config sandbox_mode=\"read-only\" from %v", args)
			}
			if subAgentEnd == -1 || lastReadOnlyPair <= subAgentEnd {
				rt.Fatalf("sandbox_mode=\"read-only\" at %d did not appear after user/app-server args (subAgentEnd=%d): %v", lastReadOnlyPair, subAgentEnd, args)
			}
			if lastUserArgIdx >= 0 && lastReadOnlyPair <= lastUserArgIdx {
				rt.Fatalf("sandbox_mode=\"read-only\" at %d did not follow last user arg at %d: %v", lastReadOnlyPair, lastUserArgIdx, args)
			}
			if lastSandboxOverride != lastReadOnlyPair {
				rt.Fatalf("another sandbox_mode override at %d appeared after read-only override at %d: %v", lastSandboxOverride, lastReadOnlyPair, args)
			}
		} else if lastReadOnlyPair > subAgentEnd && subAgentEnd != -1 {
			rt.Fatalf("ReadOnlySweep=false unexpectedly appended trailing sandbox_mode=\"read-only\": %v", args)
		}
	})
}

// Regression property test for commit f2202d0d6 (daemon-codex-read-only-sweep-binding-fingerprint).
func TestPropertyCodexReadOnlySweepBindingFingerprint_f2202d0d6(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		home := rapid.StringMatching(`/[a-z0-9/_-]{1,20}`).Draw(rt, "home")
		configDigest := rapid.StringMatching(`[a-f0-9]{0,32}`).Draw(rt, "config_digest")
		reviewHook := rapid.Bool().Draw(rt, "review_hook")
		stopHook := rapid.Bool().Draw(rt, "stop_hook")

		baseSpec := RunSpec{
			Dir:           rapid.StringMatching(`/[a-z0-9/_-]{1,16}`).Draw(rt, "dir"),
			Model:         rapid.StringMatching(`[a-z0-9.-]{0,12}`).Draw(rt, "model"),
			Effort:        rapid.SampledFrom([]string{"", "low", "medium", "high"}).Draw(rt, "effort"),
			ContextWindow: rapid.IntRange(0, 200000).Draw(rt, "ctx_window"),
			Title:         rapid.StringMatching(`[a-zA-Z0-9 _-]{0,16}`).Draw(rt, "title"),
			SystemPrompt:  rapid.StringMatching(`[a-zA-Z0-9 _-]{0,24}`).Draw(rt, "sys_prompt"),
			ShellTextHook: rapid.StringMatching(`/[a-z0-9/_-]{0,16}`).Draw(rt, "shell_hook"),
		}
		if rapid.Bool().Draw(rt, "has_base_instr") {
			s := rapid.StringMatching(`[a-zA-Z0-9 _-]{0,16}`).Draw(rt, "base_instr")
			baseSpec.BaseInstructions = &s
		}
		if rapid.Bool().Draw(rt, "has_dev_instr") {
			s := rapid.StringMatching(`[a-zA-Z0-9 _-]{0,16}`).Draw(rt, "dev_instr")
			baseSpec.DeveloperInstructions = &s
		}

		specWritable := baseSpec
		if !reviewHook && !stopHook && rapid.Bool().Draw(rt, "nil_hook") {
			specWritable.CodexPermissionHook = nil
		} else {
			specWritable.CodexPermissionHook = &permission.CodexHook{
				ReviewPermissions: reviewHook,
				StopHook:          stopHook,
				ReadOnlySweep:     false,
			}
		}
		specSweep := baseSpec
		specSweep.CodexPermissionHook = &permission.CodexHook{
			ReviewPermissions: reviewHook,
			StopHook:          stopHook,
			ReadOnlySweep:     true,
		}

		modelProvider := rapid.SampledFrom([]string{"", "openai", "openrouter", "custom"}).Draw(rt, "model_provider")
		launchArgs := rapid.SliceOfN(rapid.StringMatching(`[a-zA-Z0-9=_"-]{1,12}`), 0, 4).Draw(rt, "launch_args")

		fpWritable := codexBindingFingerprint(home, configDigest, modelProvider, launchArgs, specWritable)
		fpSweep := codexBindingFingerprint(home, configDigest, modelProvider, launchArgs, specSweep)

		if fpWritable == "" || fpSweep == "" {
			rt.Fatalf("non-empty home %q returned empty fingerprint: writable=%q sweep=%q", home, fpWritable, fpSweep)
		}
		if fpWritable == fpSweep {
			rt.Fatalf("codexBindingFingerprint collided when ReadOnlySweep toggled: %q", fpWritable)
		}
		if codexBindingFingerprint(home, configDigest, modelProvider, launchArgs, specSweep) != fpSweep {
			rt.Fatalf("codexBindingFingerprint is non-deterministic")
		}
		if blank := codexBindingFingerprint("   ", configDigest, modelProvider, launchArgs, specSweep); blank != "" {
			rt.Fatalf("blank home returned non-empty fingerprint %q", blank)
		}
	})
}

// Regression property test for commit f2202d0d6 (daemon-codex-resident-read-only-sweep-mismatch).
func TestPropertyCodexResidentReadOnlySweepMismatch_f2202d0d6(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		procSweep := rapid.Bool().Draw(rt, "proc_sweep")
		hookNil := rapid.Bool().Draw(rt, "hook_nil")
		specSweep := false
		if !hookNil {
			specSweep = rapid.Bool().Draw(rt, "spec_sweep")
		}
		matchOther := rapid.Bool().Draw(rt, "match_other_fields")

		profile := Profile{
			Env:                 map[string]string{"PATH": "/usr/bin"},
			CodexConfigArgs:     []string{"-c", `sandbox_mode="workspace-write"`},
			ResidentSkillDigest: "skills-digest-1",
		}
		spec := RunSpec{
			Dir:                   "/workspace/project",
			Model:                 "gpt-5",
			Effort:                "medium",
			WithoutNativeWebTools: rapid.Bool().Draw(rt, "without_web"),
		}
		if !hookNil {
			spec.CodexPermissionHook = &permission.CodexHook{ReadOnlySweep: specSweep}
		}
		executable := "/usr/local/bin/codex"

		proc := &codexProcess{
			configArgs:      slices.Clone(profile.CodexConfigArgs),
			dir:             spec.Dir,
			model:           spec.Model,
			effort:          spec.Effort,
			executable:      executable,
			pathEnv:         profile.Env["PATH"],
			envDigest:       codexEnvDigest(profile.Env),
			authPrint:       codexAuthFingerprint(""),
			skillPrint:      profile.ResidentSkillDigest,
			withoutWebTools: spec.WithoutNativeWebTools,
			readOnlySweep:   procSweep,
		}
		if !matchOther {
			proc.model = "other-model"
			proc.dir = "/other/dir"
		}

		mismatches := codexMismatch(profile, spec, executable)(proc)
		wantMismatch := procSweep != (spec.CodexPermissionHook != nil && spec.CodexPermissionHook.ReadOnlySweep)
		hasMismatch := slices.Contains(mismatches, "read_only_sweep")

		if hasMismatch != wantMismatch {
			rt.Fatalf("codexMismatch contains read_only_sweep = %v, want %v (proc=%v spec=%v mismatches=%v)", hasMismatch, wantMismatch, procSweep, specSweep, mismatches)
		}
		if matchOther && !wantMismatch && len(mismatches) != 0 {
			rt.Fatalf("expected zero mismatches when all fields match, got %v", mismatches)
		}
	})
}

// Regression property test for commit bdee29b37 (antigravity-pretooluse-fail-closed-hook-chain).
func TestPropertyAntigravityPreToolUseFailClosedHookChain_bdee29b37(t *testing.T) {
	t.Run("hooks_document_and_fallback", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			goos := rapid.OneOf(
				rapid.SampledFrom([]string{"windows", "darwin", "linux", "freebsd"}),
				rapid.StringMatching(`[a-z]{3,10}`),
			).Draw(rt, "goos")
			matcher := rapid.OneOf(
				rapid.SampledFrom([]string{"", "   ", "\t", "*", "run_command", "write_file"}),
				rapid.StringMatching(`[a-zA-Z0-9_*.-]{0,16}`),
			).Draw(rt, "matcher")
			daemonExe := rapid.SampledFrom([]string{
				"/opt/linger/daemon",
				"/opt/linger/daemon's bin",
				`C:\Program Files\Linger\daemon.exe`,
				`C:\Linger & Co\daemon.exe`,
			}).Draw(rt, "daemon_exe")
			endpointURL := "http://127.0.0.1:45678/antigravity-hook/secret123"

			doc := antigravityHooksDocumentForMatcher(goos, daemonExe, endpointURL, matcher)
			group, ok := doc["linger-steer"].(map[string]any)
			if !ok {
				rt.Fatalf("missing linger-steer group in %v", doc)
			}
			preList, ok := group["PreToolUse"].([]any)
			if strings.TrimSpace(matcher) == "" {
				wantTools := append([]string(nil), antigravityFileTools...)
				if goos != "windows" {
					wantTools = append(wantTools, "run_command")
				}
				if !ok || len(preList) != len(wantTools) {
					rt.Fatalf("PreToolUse missing or wrong len for goos=%q: got %d want %d (%v)", goos, len(preList), len(wantTools), group["PreToolUse"])
				}
				for i, wantTool := range wantTools {
					preEntry, ok := preList[i].(map[string]any)
					if !ok || preEntry["matcher"] != wantTool {
						rt.Fatalf("PreToolUse[%d] = %v, want matcher %q", i, preList[i], wantTool)
					}
					nested, ok := preEntry["hooks"].([]any)
					if !ok || len(nested) != 1 {
						rt.Fatalf("nested PreToolUse hooks invalid: %v", preEntry["hooks"])
					}
					cmdStr, _ := nested[0].(map[string]any)["command"].(string)
					if !strings.Contains(cmdStr, endpointURL+"?tool="+wantTool) {
						rt.Fatalf("PreToolUse command %q missing ?tool=%s for goos=%q", cmdStr, wantTool, goos)
					}
				}
			} else {
				if !ok || len(preList) != 1 {
					rt.Fatalf("PreToolUse missing or wrong len for goos=%q: %v", goos, group["PreToolUse"])
				}
				preEntry, ok := preList[0].(map[string]any)
				if !ok {
					rt.Fatalf("PreToolUse[0] not a map: %v", preList[0])
				}
				if preEntry["matcher"] != strings.TrimSpace(matcher) {
					rt.Fatalf("matcher = %v, want %q", preEntry["matcher"], strings.TrimSpace(matcher))
				}
				nested, ok := preEntry["hooks"].([]any)
				if !ok || len(nested) != 1 {
					rt.Fatalf("nested PreToolUse hooks invalid: %v", preEntry["hooks"])
				}
				cmdStr, _ := nested[0].(map[string]any)["command"].(string)
				if !strings.Contains(cmdStr, endpointURL+"?event=PreToolUse") {
					rt.Fatalf("PreToolUse command %q missing ?event=PreToolUse for goos=%q", cmdStr, goos)
				}
			}

			// writeAntigravityHookFallback invariant.
			eventName := rapid.OneOf(
				rapid.SampledFrom([]string{"PreToolUse", "PreInvocation", "Stop", "", "PostToolUse"}),
				rapid.StringMatching(`[A-Za-z]{0,16}`),
			).Draw(rt, "event_name")
			reason := rapid.OneOf(
				rapid.SampledFrom([]string{"", "   ", "policy error", `bad "quote" \ reason`}),
				rapid.StringMatching(`[a-zA-Z0-9 :._-]{0,24}`),
			).Draw(rt, "reason")

			var buf bytes.Buffer
			writeAntigravityHookFallback(&buf, AntigravityHookRequest{HookEventName: eventName}, reason)
			if eventName == "PreToolUse" {
				var resp AntigravityHookResponse
				if err := json.Unmarshal(buf.Bytes(), &resp); err != nil {
					rt.Fatalf("writeAntigravityHookFallback(PreToolUse) invalid JSON %q: %v", buf.String(), err)
				}
				if resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "" {
					rt.Fatalf("writeAntigravityHookFallback(PreToolUse) = %+v, want deny with non-empty reason", resp)
				}
			} else if strings.TrimSpace(buf.String()) != "{}" {
				rt.Fatalf("writeAntigravityHookFallback(%q) = %q, want \"{}\"", eventName, buf.String())
			}
		})
	})

	t.Run("run_hook_and_endpoint_fail_closed_across_failure_modes", func(t *testing.T) {
		origTimeout := antigravityHookClientTimeout
		antigravityHookClientTimeout = 30 * time.Millisecond
		t.Cleanup(func() { antigravityHookClientTimeout = origTimeout })

		ep, err := newAntigravityHookEndpoint("/bin/daemon", t.TempDir())
		if err != nil {
			t.Fatalf("newAntigravityHookEndpoint: %v", err)
		}
		t.Cleanup(func() { _ = ep.Close() })

		// Reserve and immediately close a loopback port to guarantee unreachable target.
		closedLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen closed port: %v", err)
		}
		closedAddr := closedLn.Addr().String()
		_ = closedLn.Close()

		var (
			srvMu      sync.Mutex
			srvMode    string
			srvStatus  int
			srvPayload string
		)
		stopMock := make(chan struct{})
		mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			srvMu.Lock()
			mode := srvMode
			status := srvStatus
			payload := srvPayload
			srvMu.Unlock()

			switch mode {
			case "timeout":
				select {
				case <-r.Context().Done():
				case <-stopMock:
				case <-time.After(150 * time.Millisecond):
				}
				return
			case "status":
				w.WriteHeader(status)
				_, _ = io.WriteString(w, payload)
			default:
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, payload)
			}
		}))
		t.Cleanup(func() {
			close(stopMock)
			mockSrv.Close()
		})

		oversized := strings.Repeat("x", maxAntigravityHookBytes+16)
		validPreToolUseBody := `{"hookEventName":"PreToolUse","conversationId":"sess-unregistered","toolCall":{"name":"run_command"}}`

		rapid.Check(t, func(rt *rapid.T) {
			mode := rapid.IntRange(0, 8).Draw(rt, "failure_mode")
			var stdout bytes.Buffer
			var exitCode int

			switch mode {
			case 0:
				// Non-loopback URL.
				badURL := rapid.SampledFrom([]string{
					"https://example.com/hook?event=PreToolUse",
					"http://10.0.0.1:8080/hook?event=PreToolUse",
					"http://localhost:9999/hook?event=PreToolUse",
					"file:///tmp/hook?event=PreToolUse",
					"not-a-url",
				}).Draw(rt, "non_loopback_url")
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, badURL, nil)
			case 1:
				// Oversized input.
				exitCode = AntigravityRunHook(strings.NewReader(oversized), &stdout, ep.URL()+"?event=PreToolUse", nil)
			case 2:
				// Unreachable loopback server.
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, "http://"+closedAddr+"/hook?event=PreToolUse", nil)
			case 3:
				// Timeout server.
				srvMu.Lock()
				srvMode = "timeout"
				srvMu.Unlock()
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, mockSrv.URL+"?event=PreToolUse", nil)
			case 4:
				// Non-200 HTTP status even if body claims allow.
				status := rapid.SampledFrom([]int{400, 401, 403, 404, 500, 502, 503}).Draw(rt, "bad_status")
				srvMu.Lock()
				srvMode = "status"
				srvStatus = status
				srvPayload = `{"decision":"allow"}`
				srvMu.Unlock()
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, mockSrv.URL+"?event=PreToolUse", nil)
			case 5:
				// Malformed or empty JSON body on HTTP 200.
				badJSON := rapid.SampledFrom([]string{"", "   ", "{not-json", "null", "[]", "123"}).Draw(rt, "bad_json")
				srvMu.Lock()
				srvMode = "ok"
				srvPayload = badJSON
				srvMu.Unlock()
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, mockSrv.URL+"?event=PreToolUse", nil)
			case 6:
				// HTTP 200 with decision not in {allow, deny}.
				badDecision := rapid.SampledFrom([]string{"", "ask", "approve", "ALLOW", "DENY", "skip"}).Draw(rt, "bad_decision")
				payload, _ := json.Marshal(AntigravityHookResponse{Decision: badDecision})
				srvMu.Lock()
				srvMode = "ok"
				srvPayload = string(payload)
				srvMu.Unlock()
				exitCode = AntigravityRunHook(strings.NewReader(validPreToolUseBody), &stdout, mockSrv.URL+"?event=PreToolUse", nil)
			case 7:
				// Unregistered session or malformed request directly against live AntigravityHookEndpoint.
				body := rapid.SampledFrom([]string{
					validPreToolUseBody,
					`{"hookEventName":"PreToolUse"}`,
					`{malformed`,
				}).Draw(rt, "ep_bad_body")
				exitCode = AntigravityRunHook(strings.NewReader(body), &stdout, ep.URL()+"?event=PreToolUse", nil)
			case 8:
				// Registered session whose handler returns a decision outside {allow, deny}.
				sessID := "sess-bad-handler"
				badDecision := rapid.SampledFrom([]string{"", "ask", "maybe", "ALLOW"}).Draw(rt, "handler_bad_dec")
				unreg := ep.Register(sessID, "", func(_ context.Context, _ AntigravityHookRequest) AntigravityHookResponse {
					return AntigravityHookResponse{Decision: badDecision}
				})
				defer unreg()
				reqBody := fmt.Sprintf(`{"hookEventName":"PreToolUse","conversationId":%q,"toolCall":{"name":"run_command"}}`, sessID)
				exitCode = AntigravityRunHook(strings.NewReader(reqBody), &stdout, ep.URL()+"?event=PreToolUse", nil)
			}

			if exitCode != 0 {
				rt.Fatalf("mode %d: AntigravityRunHook exit code = %d, want 0", mode, exitCode)
			}
			var resp AntigravityHookResponse
			if err := json.Unmarshal(bytes.TrimSpace(stdout.Bytes()), &resp); err != nil {
				rt.Fatalf("mode %d: stdout %q is not valid JSON: %v", mode, stdout.String(), err)
			}
			if resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "" {
				rt.Fatalf("mode %d: got %+v (raw=%q), want decision=\"deny\" with non-empty reason", mode, resp, stdout.String())
			}
		})
	})
}

// Regression property test for commit bdee29b37 (antigravity-read-only-sweep-pretooluse-gate).
func TestPropertyAntigravityReadOnlySweepPreToolUseGate_bdee29b37(t *testing.T) {
	t.Parallel()
	wsDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(wsDir, "README.md"), []byte("ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. isAntigravityReadOnlySweep invariant.
		reviewerMode := rapid.SampledFrom([]string{"nil", "default", "read_only_sweep"}).Draw(rt, "reviewer_mode")
		envMode := rapid.SampledFrom([]string{"absent", "default", "read_only_sweep", "other"}).Draw(rt, "env_mode")

		var spec RunSpec
		reviewerIsSweep := false
		switch reviewerMode {
		case "default":
			spec.PermissionReviewer = &permission.Reviewer{Mode: permission.PolicyModeDefault}
		case "read_only_sweep":
			spec.PermissionReviewer = &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep}
			reviewerIsSweep = true
		}

		profile := Profile{Env: map[string]string{}}
		envIsSweep := false
		switch envMode {
		case "default":
			profile.Env[propNativeRandomCase(rt, permission.EnvPolicyMode)] = "default"
		case "read_only_sweep":
			profile.Env[propNativeRandomCase(rt, permission.EnvPolicyMode)] = " " + propNativeRandomCase(rt, string(permission.PolicyModeReadOnlySweep)) + " "
			envIsSweep = true
		case "other":
			profile.Env[permission.EnvPolicyMode] = "custom"
		}
		if got := isAntigravityReadOnlySweep(profile, spec); got != (reviewerIsSweep || envIsSweep) {
			rt.Fatalf("isAntigravityReadOnlySweep = %v, want %v (reviewer=%s env=%s)", got, reviewerIsSweep || envIsSweep, reviewerMode, envMode)
		}

		// 2. evaluateReadOnlySweepPreToolUse invariant across missing, malformed, mutating, and safe payloads.
		turn := &antigravityTurn{
			profile: Profile{},
			spec:    RunSpec{Dir: wsDir},
		}
		caseKind := rapid.IntRange(0, 6).Draw(rt, "req_kind")
		switch caseKind {
		case 0:
			// nil ToolCall -> must deny with ReadOnlySweepBlockedPrefix.
			resp := turn.evaluateReadOnlySweepPreToolUse(AntigravityHookRequest{HookEventName: "PreToolUse", ConversationID: "c1"})
			if resp.Decision != "deny" || !strings.HasPrefix(resp.Reason, permission.ReadOnlySweepBlockedPrefix) {
				rt.Fatalf("nil ToolCall resp = %+v, want deny with prefix %q", resp, permission.ReadOnlySweepBlockedPrefix)
			}
		case 1:
			// Blank ToolCall.Name -> must deny with ReadOnlySweepBlockedPrefix.
			blank := rapid.SampledFrom([]string{"", " ", "\t\n"}).Draw(rt, "blank_name")
			resp := turn.evaluateReadOnlySweepPreToolUse(AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall:      &AntigravityHookToolCall{Name: blank, Args: map[string]any{}},
			})
			if resp.Decision != "deny" || !strings.HasPrefix(resp.Reason, permission.ReadOnlySweepBlockedPrefix) {
				rt.Fatalf("blank Name resp = %+v, want deny with prefix %q", resp, permission.ReadOnlySweepBlockedPrefix)
			}
		case 2:
			// Unmarshalable ToolCall.Args -> must deny with ReadOnlySweepBlockedPrefix.
			badVal := rapid.SampledFrom([]any{math.NaN(), math.Inf(1), func() {}}).Draw(rt, "unmarshalable")
			resp := turn.evaluateReadOnlySweepPreToolUse(AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall:      &AntigravityHookToolCall{Name: "read_file", Args: map[string]any{"bad": badVal}},
			})
			if resp.Decision != "deny" || !strings.HasPrefix(resp.Reason, permission.ReadOnlySweepBlockedPrefix) {
				rt.Fatalf("unmarshalable Args resp = %+v, want deny with prefix %q", resp, permission.ReadOnlySweepBlockedPrefix)
			}
		case 3:
			// Mutating or disallowed tool names -> always denied with non-empty reason.
			toolName := rapid.SampledFrom([]string{
				"Write", "Edit", "write_to_file", "replace_file_content",
				"apply_patch", "WebFetch", "WebSearch", "Agent", "Task",
				"mcp__github__create_issue", "unknown_mutator",
			}).Draw(rt, "mutating_tool")
			resp := turn.evaluateReadOnlySweepPreToolUse(AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall:      &AntigravityHookToolCall{Name: toolName, Args: map[string]any{"path": "README.md"}},
			})
			if resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "" {
				rt.Fatalf("mutating tool %q resp = %+v, want deny with reason", toolName, resp)
			}
		case 4:
			// Mutating shell commands or external/protected Cwd -> always denied.
			cmd := rapid.SampledFrom([]string{
				"rm -rf build",
				"echo pwned > out.txt",
				"git commit -m hack",
				"curl https://example.com",
				"tccutil reset All",
			}).Draw(rt, "bad_cmd")
			cwd := rapid.SampledFrom([]string{wsDir, outsideDir, filepath.Join(wsDir, ".git")}).Draw(rt, "bad_cwd")
			resp := turn.evaluateReadOnlySweepPreToolUse(AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall: &AntigravityHookToolCall{
					Name: "run_command",
					Args: map[string]any{"CommandLine": cmd, "Cwd": cwd},
				},
			})
			if resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "" {
				rt.Fatalf("mutating cmd %q cwd=%q resp = %+v, want deny", cmd, cwd, resp)
			}
		case 5:
			// Read-only shell commands with workspace vs external/protected Cwd: match oracle.
			cmd := rapid.SampledFrom([]string{"git status", "pwd", "ls -la"}).Draw(rt, "safe_cmd")
			cwd := rapid.SampledFrom([]string{wsDir, outsideDir, filepath.Join(wsDir, ".ssh")}).Draw(rt, "cmd_cwd")
			args := map[string]any{"CommandLine": cmd, "Cwd": cwd}
			req := AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall:      &AntigravityHookToolCall{Name: "run_command", Args: args},
			}
			resp := turn.evaluateReadOnlySweepPreToolUse(req)

			rawInput, _ := json.Marshal(args)
			reviewer := &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep, Environment: permission.Environment{Workspace: wsDir, PolicyMode: permission.PolicyModeReadOnlySweep}}
			prepared := antigravityPreparedReview(acpUpdate{Name: "run_command", RawInput: rawInput}, wsDir, reviewer, nil)
			wantAllow := !prepared.localDeny && permission.EvaluateReadOnlySweep(prepared.request, wsDir).Decision == permission.Allow
			if wantAllow && resp.Decision != "allow" {
				rt.Fatalf("allowed cmd %q cwd=%q denied: %+v", cmd, cwd, resp)
			}
			if !wantAllow && (resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "") {
				rt.Fatalf("blocked cmd %q cwd=%q not denied: %+v", cmd, cwd, resp)
			}
		case 6:
			// Read-only file tools targeting safe vs protected paths: match oracle.
			toolName := rapid.SampledFrom([]string{"Read", "read_file", "view_file", "grep_search"}).Draw(rt, "read_tool")
			target := rapid.SampledFrom([]string{
				"README.md",
				filepath.Join(wsDir, "README.md"),
				".git/config",
				".env",
				".ssh/id_rsa",
			}).Draw(rt, "read_target")
			args := map[string]any{"file_path": target}
			req := AntigravityHookRequest{
				HookEventName: "PreToolUse",
				ToolCall:      &AntigravityHookToolCall{Name: toolName, Args: args},
			}
			resp := turn.evaluateReadOnlySweepPreToolUse(req)

			rawInput, _ := json.Marshal(args)
			reviewer := &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep, Environment: permission.Environment{Workspace: wsDir, PolicyMode: permission.PolicyModeReadOnlySweep}}
			prepared := antigravityPreparedReview(acpUpdate{Name: toolName, RawInput: rawInput}, wsDir, reviewer, nil)
			wantAllow := !prepared.localDeny && permission.EvaluateReadOnlySweep(prepared.request, wsDir).Decision == permission.Allow
			if wantAllow && resp.Decision != "allow" {
				rt.Fatalf("allowed read %s(%q) denied: %+v", toolName, target, resp)
			}
			if !wantAllow && (resp.Decision != "deny" || strings.TrimSpace(resp.Reason) == "") {
				rt.Fatalf("blocked read %s(%q) not denied: %+v", toolName, target, resp)
			}
		}
	})
}
