package app

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	"pgregory.net/rapid"
)

// Regression commits: f23c1e169
func TestPropertyAppWorkerSpawnShutdownAndVoiceReconcileCoalescing(t *testing.T) {
	t.Parallel()
	t.Run("spawnWorker_never_races_with_drain_cancel_or_CloseContext", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			workerCtx, stopWorkers := context.WithCancel(context.Background())
			application := &App{
				logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
				workerContext: workerCtx,
				stopWorkers:   stopWorkers,
				stopStreams:   func() {},
			}

			spawners := rapid.IntRange(2, 8).Draw(t, "spawners")
			callsPerSpawner := rapid.IntRange(1, 6).Draw(t, "callsPerSpawner")
			transitionKind := rapid.IntRange(0, 2).Draw(t, "transitionKind")

			var accepted atomic.Int64
			var finished atomic.Int64
			var ranAfterClose atomic.Int64
			var closed atomic.Bool

			start := make(chan struct{})
			var spawnerWG sync.WaitGroup
			spawnerWG.Add(spawners)
			for range spawners {
				go func() {
					defer spawnerWG.Done()
					<-start
					for range callsPerSpawner {
						ok := application.spawnWorker(func(ctx context.Context) {
							if closed.Load() {
								ranAfterClose.Add(1)
							}
							select {
							case <-ctx.Done():
							default:
							}
							finished.Add(1)
						})
						if ok {
							accepted.Add(1)
						}
					}
				}()
			}

			close(start)
			switch transitionKind {
			case 0:
				// Direct CloseContext racing with concurrent spawnWorker calls.
			case 1:
				application.BeginDrain()
			case 2:
				stopWorkers()
			}

			closeCtx, cancelClose := context.WithTimeout(context.Background(), 2*time.Second)
			err := application.CloseContext(closeCtx)
			cancelClose()
			if err != nil {
				t.Fatalf("CloseContext failed: %v", err)
			}
			closed.Store(true)
			spawnerWG.Wait()

			if gotAccepted, gotFinished := accepted.Load(), finished.Load(); gotAccepted != gotFinished {
				t.Fatalf("worker mismatch after CloseContext: accepted=%d finished=%d", gotAccepted, gotFinished)
			}
			if got := ranAfterClose.Load(); got != 0 {
				t.Fatalf("%d workers executed after CloseContext returned", got)
			}

			// Once closed, spawnWorker must always return false and never execute fn.
			var postCalled atomic.Bool
			if application.spawnWorker(func(context.Context) { postCalled.Store(true) }) {
				t.Fatal("spawnWorker returned true after CloseContext")
			}
			if postCalled.Load() {
				t.Fatal("post-close worker executed")
			}
		})
	})

	t.Run("wakeVoiceWorkersAsync_coalesces_concurrent_bursts_and_respects_shutdown", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			workerCtx, stopWorkers := context.WithCancel(context.Background())
			burstSize := rapid.IntRange(2, 12).Draw(t, "burstSize")
			closeWhileRunning := rapid.Bool().Draw(t, "closeWhileRunning")

			started := make(chan struct{}, burstSize)
			release := make(chan struct{})
			var active atomic.Int32
			var maxActive atomic.Int32
			var calls atomic.Int32

			application := &App{
				logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
				workerContext: workerCtx,
				stopWorkers:   stopWorkers,
				stopStreams:   func() {},
				reconcileVoiceWorkers: func(ctx context.Context) (bool, error) {
					calls.Add(1)
					cur := active.Add(1)
					for {
						prev := maxActive.Load()
						if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
							break
						}
					}
					defer active.Add(-1)
					started <- struct{}{}
					select {
					case <-release:
						return true, nil
					case <-ctx.Done():
						return false, ctx.Err()
					}
				},
			}

			var burstWG sync.WaitGroup
			burstWG.Add(burstSize)
			goSignal := make(chan struct{})
			for range burstSize {
				go func() {
					defer burstWG.Done()
					<-goSignal
					application.wakeVoiceWorkersAsync()
				}()
			}
			close(goSignal)
			burstWG.Wait()

			select {
			case <-started:
			case <-time.After(time.Second):
				t.Fatal("timed out waiting for coalesced voice worker reconcile")
			}

			if got := maxActive.Load(); got > 1 {
				t.Fatalf("concurrent voice reconciles=%d want <= 1", got)
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("reconcile calls during active burst=%d want 1", got)
			}

			if !closeWhileRunning {
				close(release)
				// Wait for the in-flight worker to finish before closing.
				closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
				err := application.CloseContext(closeCtx)
				cancel()
				if err != nil {
					t.Fatalf("CloseContext after release: %v", err)
				}
			} else {
				closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
				err := application.CloseContext(closeCtx)
				cancel()
				if err != nil {
					t.Fatalf("CloseContext while running: %v", err)
				}
			}

			// Subsequent wakes after shutdown must be ignored.
			application.wakeVoiceWorkersAsync()
			if got := calls.Load(); got != 1 {
				t.Fatalf("reconcile calls after CloseContext=%d want 1", got)
			}
			if got := maxActive.Load(); got > 1 {
				t.Fatalf("max concurrent voice reconciles=%d want <= 1", got)
			}
		})
	})
}

type propSSEResponseWriter struct {
	mu          sync.Mutex
	header      http.Header
	status      int
	buf         bytes.Buffer
	writeErr    error
	flushErr    error
	deadlineErr error
	deadlines   []time.Time
	writeCalls  int
	flushCalls  int
}

func newPropSSEResponseWriter() *propSSEResponseWriter {
	return &propSSEResponseWriter{header: make(http.Header)}
}

func (w *propSSEResponseWriter) Header() http.Header { return w.header }

func (w *propSSEResponseWriter) WriteHeader(statusCode int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.status = statusCode
}

func (w *propSSEResponseWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.writeCalls++
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	return w.buf.Write(p)
}

func (w *propSSEResponseWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.flushCalls++
}

func (w *propSSEResponseWriter) FlushError() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.flushCalls++
	return w.flushErr
}

func (w *propSSEResponseWriter) SetWriteDeadline(deadline time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.deadlines = append(w.deadlines, deadline)
	return w.deadlineErr
}

type propUnwrapFlusher struct {
	http.ResponseWriter
	flushed int
}

func (u *propUnwrapFlusher) Flush() {
	u.flushed++
	if f, ok := u.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (u *propUnwrapFlusher) Unwrap() http.ResponseWriter { return u.ResponseWriter }

// Regression commits: 30e2192bd
func TestPropertySSEWriterPerWriteDeadlineAndFailedLatch(t *testing.T) {
	t.Parallel()

	t.Run("state_machine_failed_latch_deadlines_and_close", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			overrideMs := rapid.IntRange(0, 2000).Draw(t, "overrideMs")
			withStreamsDone := rapid.Bool().Draw(t, "withStreamsDone")

			var streamsDone context.Context
			var stopStreams context.CancelFunc
			if withStreamsDone {
				streamsDone, stopStreams = context.WithCancel(context.Background())
				defer stopStreams()
			}

			application := &App{
				streamsDone:             streamsDone,
				sseWriteTimeoutOverride: time.Duration(overrideMs) * time.Millisecond,
			}

			rw := newPropSSEResponseWriter()
			c, _ := gin.CreateTestContext(rw)
			reqCtx, cancelReq := context.WithCancel(context.Background())
			defer cancelReq()
			c.Request = httptest.NewRequest(http.MethodGet, "/v0/events", nil).WithContext(reqCtx)

			w, ok := application.newSSEWriter(c)
			if !ok || w == nil {
				t.Fatal("newSSEWriter failed on Flusher writer")
			}

			wantTimeout := defaultSSEWriteTimeout
			if overrideMs > 0 {
				wantTimeout = time.Duration(overrideMs) * time.Millisecond
			}
			wantShutdownFlush := min(wantTimeout, sseShutdownFlushTimeout)
			if got := w.shutdownFlushTimeout(); got != wantShutdownFlush || got > sseShutdownFlushTimeout || got > w.writeTimeout {
				t.Fatalf("shutdownFlushTimeout=%s want %s (writeTimeout=%s)", got, wantShutdownFlush, w.writeTimeout)
			}

			steps := rapid.IntRange(1, 20).Draw(t, "steps")
			latchedFailed := false

			for i := range steps {
				op := rapid.IntRange(0, 9).Draw(t, fmt.Sprintf("op_%d", i))
				rw.mu.Lock()
				writesBefore := rw.writeCalls
				rw.mu.Unlock()

				switch op {
				case 0: // writeRaw
					ok := w.writeRaw(": ping\n\n")
					if latchedFailed {
						if ok {
							t.Fatalf("step %d: writeRaw succeeded after failed latch", i)
						}
						rw.mu.Lock()
						writesAfter := rw.writeCalls
						rw.mu.Unlock()
						if writesAfter != writesBefore {
							t.Fatalf("step %d: writeRaw wrote to underlying writer after failure", i)
						}
					} else if !ok {
						latchedFailed = true
					}
				case 1: // writeEvent valid
					id := rapid.SampledFrom([]string{"", "evt_1"}).Draw(t, fmt.Sprintf("evtID_%d", i))
					ok := w.writeEvent("notice", id, map[string]any{"n": i})
					if latchedFailed {
						if ok {
							t.Fatalf("step %d: writeEvent succeeded after failed latch", i)
						}
					} else if !ok {
						latchedFailed = true
					}
				case 2: // writeEvent unmarshalable -> must fail and latch
					ok := w.writeEvent("bad", "", make(chan int))
					if ok {
						t.Fatalf("step %d: unmarshalable writeEvent succeeded", i)
					}
					latchedFailed = true
				case 3: // writeEventBuffered
					ok := w.writeEventBuffered("room.event", []byte(`{"ok":true}`))
					if latchedFailed {
						if ok {
							t.Fatalf("step %d: writeEventBuffered succeeded after failed latch", i)
						}
					} else if !ok {
						latchedFailed = true
					}
				case 4: // flush
					ok := w.flush()
					if latchedFailed {
						if ok {
							t.Fatalf("step %d: flush succeeded after failed latch", i)
						}
					} else if !ok {
						latchedFailed = true
					}
				case 5: // toggle writeErr
					rw.mu.Lock()
					if rapid.Bool().Draw(t, fmt.Sprintf("setWriteErr_%d", i)) {
						rw.writeErr = errors.New("broken pipe")
					} else {
						rw.writeErr = nil
					}
					rw.mu.Unlock()
				case 6: // toggle flushErr
					rw.mu.Lock()
					if rapid.Bool().Draw(t, fmt.Sprintf("setFlushErr_%d", i)) {
						rw.flushErr = errors.New("flush deadline exceeded")
					} else {
						rw.flushErr = nil
					}
					rw.mu.Unlock()
				case 7: // set deadlineErr: ErrNotSupported must NOT latch failure; other err MUST
					errMode := rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("deadlineErr_%d", i))
					rw.mu.Lock()
					switch errMode {
					case 0:
						rw.deadlineErr = nil
					case 1:
						rw.deadlineErr = http.ErrNotSupported
					case 2:
						rw.deadlineErr = errors.New("socket closed")
					}
					rw.mu.Unlock()
					if !latchedFailed && errMode == 1 {
						// Clear write/flush errors temporarily to verify ErrNotSupported is tolerated.
						rw.mu.Lock()
						prevW, prevF := rw.writeErr, rw.flushErr
						rw.writeErr, rw.flushErr = nil, nil
						rw.mu.Unlock()
						if reqCtx.Err() == nil && (streamsDone == nil || streamsDone.Err() == nil) {
							if !w.writeRaw(": ok\n\n") {
								t.Fatalf("step %d: http.ErrNotSupported on SetWriteDeadline unexpectedly failed sseWriter", i)
							}
						}
						rw.mu.Lock()
						rw.writeErr, rw.flushErr = prevW, prevF
						rw.mu.Unlock()
					}
				case 8: // cancel request context
					cancelReq()
				case 9: // cancel streamsDone
					if stopStreams != nil {
						stopStreams()
					}
				}

				if latchedFailed && !w.failed {
					t.Fatalf("step %d: expected w.failed == true once failed", i)
				}
			}

			// Close must always detach watchers without blocking.
			closedDone := make(chan struct{})
			go func() {
				defer close(closedDone)
				w.Close()
			}()
			select {
			case <-closedDone:
			case <-time.After(time.Second):
				t.Fatal("sseWriter.Close blocked")
			}

			// Nil Close must be safe.
			var nilWriter *sseWriter
			nilWriter.Close()
		})
	})

	t.Run("flushResponseWriter_unwraps_arbitrary_layers_and_surfaces_FlushError", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			depth := rapid.IntRange(0, 5).Draw(t, "depth")
			shouldFail := rapid.Bool().Draw(t, "shouldFail")
			wantErr := errors.New("underlying flush timeout")

			base := newPropSSEResponseWriter()
			if shouldFail {
				base.flushErr = wantErr
			}

			var w http.ResponseWriter = base
			var wrappers []*propUnwrapFlusher
			for range depth {
				u := &propUnwrapFlusher{ResponseWriter: w}
				wrappers = append(wrappers, u)
				w = u
			}

			err := flushResponseWriter(w)
			if shouldFail {
				if !errors.Is(err, wantErr) {
					t.Fatalf("depth=%d err=%v want %v", depth, err, wantErr)
				}
			} else if err != nil {
				t.Fatalf("depth=%d unexpected err=%v", depth, err)
			}
			if len(wrappers) > 0 && wrappers[len(wrappers)-1].flushed == 0 {
				t.Fatalf("outer Flusher was not flushed before unwrapping")
			}
		})
	})
}

// Regression commits: 30e2192bd
func TestPropertyRoomTenantCacheBoundedCoalescing(t *testing.T) {
	t.Parallel()
	t.Run("put_lookup_and_bounded_resolve_keep_size_within_cap_and_ignore_empty", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			var cache roomTenantCache

			// Drive Put with empty keys/values and normal keys, checking immediate lookup and bounds.
			putCount := rapid.IntRange(1, 128).Draw(t, "putCount")
			for i := range putCount {
				roomID := rapid.SampledFrom([]string{"", "room_" + strconv.Itoa(i), "room_hot"}).Draw(t, fmt.Sprintf("room_%d", i))
				tenantID := rapid.SampledFrom([]string{"", "tenant_a", "tenant_b"}).Draw(t, fmt.Sprintf("tenant_%d", i))
				cache.Put(roomID, tenantID)
				if roomID == "" || tenantID == "" {
					if _, found := cache.Lookup(""); found {
						t.Fatal("empty roomID must never be cached")
					}
				} else {
					got, found := cache.Lookup(roomID)
					if !found || got != tenantID {
						t.Fatalf("Lookup(%q) = (%q, %v), want (%q, true)", roomID, got, found, tenantID)
					}
				}
				cache.mu.RLock()
				size := len(cache.tenants)
				cache.mu.RUnlock()
				if size > maxCachedRoomTenants {
					t.Fatalf("cache size %d exceeded maxCachedRoomTenants %d", size, maxCachedRoomTenants)
				}
			}
		})

		// Multi-batch Resolve crossing maxCachedRoomTenants via batches <= maxCachedRoomTenants.
		for _, batchSize := range []int{1, 4, 5, 16, 64, 256} {
			var cache roomTenantCache
			for i := range maxCachedRoomTenants - 4 {
				cache.Put("seed_"+strconv.Itoa(i), "tenant_seed")
			}
			reqIDs := make([]string, batchSize)
			for i := range batchSize {
				if i == 0 {
					reqIDs[i] = ""
				} else {
					reqIDs[i] = "batch_room_" + strconv.Itoa(i)
				}
			}
			resolved, err := cache.Resolve(context.Background(), reqIDs, func(_ context.Context, missing []string) (map[string]string, error) {
				out := make(map[string]string, len(missing))
				for _, id := range missing {
					if id == "" {
						out[id] = "tenant_ignored"
					} else {
						out[id] = "tenant_resolved"
					}
				}
				return out, nil
			})
			if err != nil {
				t.Fatalf("Resolve(batch=%d) failed: %v", batchSize, err)
			}
			for _, id := range reqIDs {
				if id != "" && resolved[id] != "tenant_resolved" {
					t.Fatalf("batch=%d resolved[%q]=%q want tenant_resolved", batchSize, id, resolved[id])
				}
			}
			cache.mu.RLock()
			size := len(cache.tenants)
			_, hasEmpty := cache.tenants[""]
			cache.mu.RUnlock()
			if hasEmpty {
				t.Fatal("Resolve cached empty roomID")
			}
			if size > maxCachedRoomTenants {
				t.Fatalf("batch=%d cache size after Resolve=%d exceeded maxCachedRoomTenants %d", batchSize, size, maxCachedRoomTenants)
			}
		}
	})

	t.Run("concurrent_misses_for_identical_rooms_coalesce_single_fetch", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			var cache roomTenantCache
			callers := rapid.IntRange(2, 12).Draw(t, "callers")
			roomCount := rapid.IntRange(1, 8).Draw(t, "roomCount")
			rooms := make([]string, roomCount)
			for i := range roomCount {
				rooms[i] = "room_coal_" + strconv.Itoa(i)
			}

			var fetchCalls atomic.Int32
			fetchEntered := make(chan struct{}, callers)
			releaseFetch := make(chan struct{})

			fetch := func(_ context.Context, missing []string) (map[string]string, error) {
				fetchCalls.Add(1)
				fetchEntered <- struct{}{}
				<-releaseFetch
				out := make(map[string]string, len(missing))
				for _, id := range missing {
					out[id] = "tenant_for_" + id
				}
				return out, nil
			}

			var wg sync.WaitGroup
			wg.Add(callers)
			results := make([]map[string]string, callers)
			errs := make([]error, callers)
			start := make(chan struct{})
			for i := range callers {
				go func(idx int) {
					defer wg.Done()
					<-start
					results[idx], errs[idx] = cache.Resolve(context.Background(), rooms, fetch)
				}(i)
			}
			close(start)

			select {
			case <-fetchEntered:
			case <-time.After(time.Second):
				t.Fatal("timed out waiting for coalesced fetch")
			}
			// Brief pause lets sibling goroutines join the in-flight entry before completion.
			time.Sleep(200 * time.Microsecond)
			close(releaseFetch)
			wg.Wait()

			if got := fetchCalls.Load(); got != 1 {
				t.Fatalf("concurrent misses invoked fetch %d times, want 1", got)
			}
			for i := range callers {
				if errs[i] != nil {
					t.Fatalf("caller %d err=%v", i, errs[i])
				}
				for _, r := range rooms {
					if results[i][r] != "tenant_for_"+r {
						t.Fatalf("caller %d room %q = %q", i, r, results[i][r])
					}
				}
			}
		})
	})

	t.Run("single_batch_exceeding_maxCachedRoomTenants", func(t *testing.T) {
		t.Parallel()
		for _, extra := range []int{1, 16, 128, 256} {
			total := maxCachedRoomTenants + extra
			rooms := make([]string, total)
			for i := range total {
				rooms[i] = fmt.Sprintf("room_overflow_%d", i)
			}
			cache := &roomTenantCache{}
			got, err := cache.Resolve(context.Background(), rooms, func(_ context.Context, missing []string) (map[string]string, error) {
				out := make(map[string]string, len(missing))
				for _, id := range missing {
					out[id] = "tenant_" + id
				}
				return out, nil
			})
			if err != nil {
				t.Fatalf("extra=%d Resolve failed: %v", extra, err)
			}
			if len(got) != total {
				t.Fatalf("extra=%d Resolve returned %d mappings, want %d", extra, len(got), total)
			}
			cache.mu.RLock()
			cached := len(cache.tenants)
			cache.mu.RUnlock()
			if cached > maxCachedRoomTenants {
				t.Fatalf("extra=%d cache size %d exceeded maxCachedRoomTenants %d", extra, cached, maxCachedRoomTenants)
			}
		}
	})
}

// Regression commits: 2babefed1
func TestPropertyClassifyHumanWakesTenantIsolation(t *testing.T) {
	t.Parallel()
	validResources := []string{
		realtime.InvalidateRoom,
		realtime.InvalidateRoomRunStatus,
		realtime.InvalidateDirectory,
		realtime.InvalidateAgents,
		realtime.InvalidateAnotherMe,
		realtime.InvalidateComputers,
		realtime.InvalidateConnections,
		realtime.InvalidateWorkItems,
		realtime.InvalidateDocument,
		realtime.InvalidateDocumentAccess,
		realtime.InvalidateLocalModels,
		realtime.InvalidateHerdrCore,
		realtime.InvalidateLocalSpeech,
		realtime.InvalidateLocalTts,
	}

	rapid.Check(t, func(t *rapid.T) {
		tenants := []string{"tenant_a", "tenant_b", "tenant_c"}
		sharedIDs := []string{"res_1", "res_2", "res_3"}
		cursors := map[string]int64{
			"room_tracked_1": rapid.Int64Range(0, 10).Draw(t, "cursor1"),
			"room_tracked_2": rapid.Int64Range(0, 10).Draw(t, "cursor2"),
		}

		eventCount := rapid.IntRange(0, 40).Draw(t, "eventCount")
		wakes := make([]realtime.Event, 0, eventCount)
		type triple struct{ tenant, resource, id string }
		wantSeq := make(map[triple]int64)
		wantOrder := make([]triple, 0)
		wantReconcile := false
		wantCursorRooms := make(map[string]bool)
		wantOtherRooms := make(map[string]int64)

		for i := range eventCount {
			evKind := rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("evKind_%d", i))
			switch evKind {
			case 0: // Tenant invalidation event (deliberately reusing (resource, id) across tenants)
				tenant := rapid.SampledFrom(tenants).Draw(t, fmt.Sprintf("t_%d", i))
				res := rapid.SampledFrom(validResources).Draw(t, fmt.Sprintf("res_%d", i))
				id := rapid.SampledFrom(sharedIDs).Draw(t, fmt.Sprintf("id_%d", i))
				var seq int64
				if res == realtime.InvalidateRoom {
					seq = rapid.Int64Range(0, 100).Draw(t, fmt.Sprintf("seq_%d", i))
				}
				wakes = append(wakes, realtime.Event{
					Topic:      realtime.TenantTopic(tenant),
					Kind:       realtime.InvalidationKindPrefix + res,
					ResourceID: id,
					Sequence:   seq,
				})
				k := triple{tenant, res, id}
				if prev, seen := wantSeq[k]; !seen {
					wantOrder = append(wantOrder, k)
					wantSeq[k] = seq
				} else if seq > prev {
					wantSeq[k] = seq
				}
			case 1: // Room event wake
				roomID := rapid.SampledFrom([]string{"room_tracked_1", "room_tracked_2", "room_other_1", "room_other_2"}).Draw(t, fmt.Sprintf("room_%d", i))
				seq := rapid.Int64Range(0, 20).Draw(t, fmt.Sprintf("rseq_%d", i))
				wakes = append(wakes, realtime.Event{
					Topic:      "room:" + roomID,
					Kind:       "room.event",
					ResourceID: "ev_" + strconv.Itoa(i),
					Sequence:   seq,
				})
				if cur, tracked := cursors[roomID]; tracked {
					if seq > cur {
						wantCursorRooms[roomID] = true
					}
				} else if seq > wantOtherRooms[roomID] {
					wantOtherRooms[roomID] = seq
				}
			case 2: // Reconcile event
				wakes = append(wakes, realtime.Event{
					Topic: realtime.HumanEventsTopic,
					Kind:  realtime.ReconcileKind,
				})
				wantReconcile = true
			case 3: // Non-invalidation noise event
				wakes = append(wakes, realtime.Event{
					Topic:      "other:topic",
					Kind:       "unknown.kind",
					ResourceID: "ignored",
				})
			}
		}

		burst := classifyHumanWakes(wakes, cursors)

		if burst.reconcile != wantReconcile {
			t.Fatalf("reconcile=%v want %v", burst.reconcile, wantReconcile)
		}
		if len(burst.hints) != len(wantOrder) {
			t.Fatalf("hints len=%d want %d (got=%+v)", len(burst.hints), len(wantOrder), burst.hints)
		}
		seenHints := make(map[triple]bool, len(burst.hints))
		for idx, got := range burst.hints {
			wantK := wantOrder[idx]
			gotK := triple{got.TenantID, got.Resource, got.ID}
			if gotK != wantK {
				t.Fatalf("hint[%d]=%+v want triple %+v", idx, got, wantK)
			}
			if seenHints[gotK] {
				t.Fatalf("duplicate hint triple %+v", gotK)
			}
			seenHints[gotK] = true
			if got.RoomSeq != wantSeq[wantK] {
				t.Fatalf("hint[%d] RoomSeq=%d want %d", idx, got.RoomSeq, wantSeq[wantK])
			}
		}
		if len(burst.cursorRooms) != len(wantCursorRooms) {
			t.Fatalf("cursorRooms=%v want keys of %v", burst.cursorRooms, wantCursorRooms)
		}
		for _, roomID := range burst.cursorRooms {
			if !wantCursorRooms[roomID] {
				t.Fatalf("unexpected cursorRoom %q", roomID)
			}
		}
		if len(burst.otherRooms) != len(wantOtherRooms) {
			t.Fatalf("otherRooms=%v want %v", burst.otherRooms, wantOtherRooms)
		}
		for roomID, seq := range wantOtherRooms {
			if burst.otherRooms[roomID] != seq {
				t.Fatalf("otherRooms[%q]=%d want %d", roomID, burst.otherRooms[roomID], seq)
			}
		}
	})
}

// Regression commits: 30e2192bd
func TestPropertyHerdrCoreWSProxyOptionsAndRevocationLifecycle(t *testing.T) {
	t.Parallel()
	t.Run("wsProxyOptions_withDefaults_strictly_positive_and_idempotent", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			durGen := rapid.Int64Range(-10000, 10000)
			opts := wsProxyOptions{
				pingInterval:         time.Duration(durGen.Draw(t, "ping")) * time.Millisecond,
				readTimeout:          time.Duration(durGen.Draw(t, "read")) * time.Millisecond,
				writeTimeout:         time.Duration(durGen.Draw(t, "write")) * time.Millisecond,
				closeGraceTimeout:    time.Duration(durGen.Draw(t, "closeGrace")) * time.Millisecond,
				sessionCheckInterval: time.Duration(durGen.Draw(t, "sessionCheck")) * time.Millisecond,
			}

			got := opts.withDefaults()
			if got.pingInterval <= 0 || got.readTimeout <= 0 || got.writeTimeout <= 0 || got.closeGraceTimeout <= 0 || got.sessionCheckInterval <= 0 {
				t.Fatalf("withDefaults produced non-positive timeout: %+v", got)
			}

			check := func(name string, in, out, def time.Duration) {
				if in <= 0 && out != def {
					t.Fatalf("%s: in=%s out=%s want default %s", name, in, out, def)
				}
				if in > 0 && out != in {
					t.Fatalf("%s: in=%s out=%s want preserved %s", name, in, out, in)
				}
			}
			check("pingInterval", opts.pingInterval, got.pingInterval, herdrCoreWSPingInterval)
			check("readTimeout", opts.readTimeout, got.readTimeout, herdrCoreWSReadTimeout)
			check("writeTimeout", opts.writeTimeout, got.writeTimeout, herdrCoreWSWriteTimeout)
			check("closeGraceTimeout", opts.closeGraceTimeout, got.closeGraceTimeout, herdrCoreWSCloseGraceTimeout)
			check("sessionCheckInterval", opts.sessionCheckInterval, got.sessionCheckInterval, herdrCoreWSSessionCheckInterval)

			again := got.withDefaults()
			if again.pingInterval != got.pingInterval ||
				again.readTimeout != got.readTimeout ||
				again.writeTimeout != got.writeTimeout ||
				again.closeGraceTimeout != got.closeGraceTimeout ||
				again.sessionCheckInterval != got.sessionCheckInterval {
				t.Fatalf("withDefaults is not idempotent: %+v vs %+v", got, again)
			}
		})
	})

	t.Run("proxyWebSocketsWithOptions_tears_down_both_peers_on_cancel_expiry_or_revocation", func(t *testing.T) {
		t.Parallel()
		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

		var upstreamMu sync.Mutex
		var currentUpstreamClosed chan struct{}
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			upstreamMu.Lock()
			closedCh := currentUpstreamClosed
			upstreamMu.Unlock()
			defer func() {
				_ = conn.Close()
				if closedCh != nil {
					close(closedCh)
				}
			}()
			for {
				msgType, payload, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(msgType, payload); err != nil {
					return
				}
			}
		}))
		defer upstream.Close()

		type proxyCase struct {
			ctx     context.Context
			opts    wsProxyOptions
			done    chan struct{}
			ready   chan struct{}
			errChan chan error
		}
		var proxyMu sync.Mutex
		var activeCase *proxyCase

		proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			proxyMu.Lock()
			pc := activeCase
			proxyMu.Unlock()
			defer close(pc.done)

			upConn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(upstream.URL, "http"), nil)
			if err != nil {
				pc.errChan <- err
				return
			}
			defer func() { _ = upConn.Close() }()

			clientConn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				pc.errChan <- err
				return
			}
			defer func() { _ = clientConn.Close() }()

			close(pc.ready)
			proxyWebSocketsWithOptions(pc.ctx, clientConn, upConn, pc.opts)
		}))
		defer proxy.Close()

		// Run 24 stratified trials (4 teardown triggers x 2 frame types x 3
		// randomized payloads) so every trigger/frame pair is exercised while
		// keeping real WebSocket dials well under 1s. rapid.Check always executes
		// rapid.checks (100) trials with no per-call override.
		const (
			trialCount      = 24
			payloadAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"
		)
		rng := rand.New(rand.NewPCG(0x5753_7072_6f78_7901, 0x2815_0024))
		msgTypes := []int{websocket.BinaryMessage, websocket.TextMessage}

		runTrial := func(trial, trigger, msgType int, payload string) {
			broker := realtime.NewBroker(8)
			application := &App{broker: broker}
			p := testPrincipal("acct_ws_prop", "tenant_ws", "actor_ws", "tok_ws_prop", time.Now().Add(time.Hour))
			watch := application.watchSessionRevocation(p.Token, p.Session.AccountID)
			defer watch.Close()

			proxyCtx, cancelProxy := context.WithCancel(context.Background())
			defer cancelProxy()

			var revoked atomic.Bool
			opts := wsProxyOptions{
				pingInterval:         time.Hour,
				readTimeout:          2 * time.Second,
				writeTimeout:         500 * time.Millisecond,
				closeGraceTimeout:    250 * time.Millisecond,
				sessionCheckInterval: time.Hour,
				sessionRevoked:       watch,
				checkSession: func(context.Context) (time.Time, bool, error) {
					if revoked.Load() {
						return time.Time{}, false, nil
					}
					return time.Now().Add(time.Hour), true, nil
				},
			}
			if trigger == 1 {
				revoked.Store(true)
				opts.sessionExpiresAt = time.Now().Add(20 * time.Millisecond)
			}

			upstreamClosed := make(chan struct{})
			upstreamMu.Lock()
			currentUpstreamClosed = upstreamClosed
			upstreamMu.Unlock()

			pc := &proxyCase{
				ctx:     proxyCtx,
				opts:    opts,
				done:    make(chan struct{}),
				ready:   make(chan struct{}),
				errChan: make(chan error, 1),
			}
			proxyMu.Lock()
			activeCase = pc
			proxyMu.Unlock()

			client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(proxy.URL, "http"), nil)
			if err != nil {
				t.Fatalf("trial=%d dial proxy: %v", trial, err)
			}
			defer func() { _ = client.Close() }()

			select {
			case <-pc.ready:
			case dialErr := <-pc.errChan:
				t.Fatalf("trial=%d proxy setup error: %v", trial, dialErr)
			case <-time.After(time.Second):
				t.Fatalf("trial=%d proxy did not become ready", trial)
			}

			// Verify bidirectional forwarding before teardown for non-immediate-expiry triggers.
			if trigger != 1 {
				if err := client.WriteMessage(msgType, []byte(payload)); err != nil {
					t.Fatalf("trial=%d write pre-teardown frame: %v", trial, err)
				}
				gotType, gotData, err := client.ReadMessage()
				if err != nil || gotType != msgType || string(gotData) != payload {
					t.Fatalf("trial=%d echo mismatch: type=%d data=%q err=%v", trial, gotType, gotData, err)
				}
			}

			switch trigger {
			case 0:
				cancelProxy()
			case 1:
				// sessionExpiresAt fires within ~20ms.
			case 2:
				revoked.Store(true)
				application.notifySessionTokenRevoked(p.Token)
			case 3:
				revoked.Store(true)
				application.notifyAccountSessionsRevoked(p.Session.AccountID)
			}

			_ = client.SetReadDeadline(time.Now().Add(time.Second))
			_, _, readErr := client.ReadMessage()
			if readErr == nil {
				t.Fatalf("trial=%d trigger=%d: expected client read error after teardown", trial, trigger)
			}
			if trigger >= 1 {
				var closeErr *websocket.CloseError
				if !errors.As(readErr, &closeErr) || closeErr.Code != websocket.ClosePolicyViolation {
					t.Fatalf("trial=%d trigger=%d: readErr=%v want ClosePolicyViolation (1008)", trial, trigger, readErr)
				}
			}

			select {
			case <-pc.done:
			case <-time.After(time.Second):
				t.Fatalf("trial=%d trigger=%d: proxyWebSocketsWithOptions did not exit", trial, trigger)
			}
			select {
			case <-upstreamClosed:
			case <-time.After(time.Second):
				t.Fatalf("trial=%d trigger=%d: upstream WS was not closed", trial, trigger)
			}
		}

		for trial := range trialCount {
			trigger := trial % 4 // 0: ctx cancel, 1: expiry, 2: token revoke, 3: account revoke
			msgType := msgTypes[(trial/4)%len(msgTypes)]
			payloadLen := 1 + rng.IntN(24)
			payloadBuf := make([]byte, payloadLen)
			for i := range payloadBuf {
				payloadBuf[i] = payloadAlphabet[rng.IntN(len(payloadAlphabet))]
			}
			runTrial(trial, trigger, msgType, string(payloadBuf))
		}
	})
}

// Regression commits: 2a2764530
func TestPropertyHerdrCoreWSOriginAndProxyCanonicalization(t *testing.T) {
	t.Parallel()
	t.Run("canonicalOriginHost_idempotent_case_insensitive_default_ports_and_rejections", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			scheme := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS"}).Draw(t, "scheme")
			schemeLower := strings.ToLower(scheme)

			mode := rapid.IntRange(0, 3).Draw(t, "mode")
			switch mode {
			case 0: // Hostname with optional port
				baseHost := rapid.SampledFrom([]string{"Api.Example.COM", "localhost", "127.0.0.1", "sub-1.test.local"}).Draw(t, "host")
				port := rapid.SampledFrom([]string{"", "80", "443", "8080", "3000"}).Draw(t, "port")
				rawHost := baseHost
				if port != "" {
					rawHost = baseHost + ":" + port
				}
				got, ok := canonicalOriginHost(scheme, rawHost)
				if !ok {
					t.Fatalf("canonicalOriginHost(%q, %q) failed", scheme, rawHost)
				}
				// Idempotence and case-insensitivity.
				again, ok2 := canonicalOriginHost(scheme, got)
				if !ok2 || again != got {
					t.Fatalf("not idempotent: %q -> %q (ok=%v)", got, again, ok2)
				}
				upperGot, ok3 := canonicalOriginHost(strings.ToUpper(scheme), strings.ToUpper(rawHost))
				if !ok3 || upperGot != got {
					t.Fatalf("not case-insensitive: %q vs %q", upperGot, got)
				}
				// Default port stripping vs non-default port retention.
				wantHost := strings.ToLower(baseHost)
				if port != "" && !((schemeLower == "http" && port == "80") || (schemeLower == "https" && port == "443")) {
					wantHost = net.JoinHostPort(wantHost, port)
				}
				if got != wantHost {
					t.Fatalf("canonicalOriginHost(%q, %q) = %q, want %q", scheme, rawHost, got, wantHost)
				}
			case 1: // IPv6 literal with optional port
				ip6 := rapid.SampledFrom([]string{"::1", "2001:db8::1", "fe80::1"}).Draw(t, "ip6")
				port := rapid.SampledFrom([]string{"", "80", "443", "8443"}).Draw(t, "port")
				rawHost := "[" + ip6 + "]"
				if port != "" {
					rawHost += ":" + port
				}
				got, ok := canonicalOriginHost(scheme, rawHost)
				if !ok {
					t.Fatalf("canonicalOriginHost(%q, %q) failed", scheme, rawHost)
				}
				if !strings.HasPrefix(got, "[") {
					t.Fatalf("IPv6 output %q not bracketed", got)
				}
				if again, ok2 := canonicalOriginHost(scheme, got); !ok2 || again != got {
					t.Fatalf("IPv6 not idempotent: %q -> %q", got, again)
				}
				want := "[" + ip6 + "]"
				if port != "" && !((schemeLower == "http" && port == "80") || (schemeLower == "https" && port == "443")) {
					want = "[" + ip6 + "]:" + port
				}
				if got != want {
					t.Fatalf("canonicalOriginHost(%q, %q) = %q, want %q", scheme, rawHost, got, want)
				}
			case 2: // Rejected forms: empty, userinfo, path, query, fragment
				badHost := rapid.SampledFrom([]string{
					"",
					"   ",
					"user@example.com",
					"user:pass@example.com",
					"example.com/path",
					"example.com/",
					"example.com?q=1",
					"example.com#frag",
				}).Draw(t, "badHost")
				if got, ok := canonicalOriginHost(scheme, badHost); ok {
					t.Fatalf("canonicalOriginHost(%q, %q) unexpectedly accepted -> %q", scheme, badHost, got)
				}
			case 3: // Non-default cross-scheme ports are preserved (https:80 and http:443)
				if schemeLower == "https" {
					got, ok := canonicalOriginHost("https", "example.com:80")
					if !ok || got != "example.com:80" {
						t.Fatalf("https:80 got (%q, %v), want (example.com:80, true)", got, ok)
					}
				} else {
					got, ok := canonicalOriginHost("http", "example.com:443")
					if !ok || got != "example.com:443" {
						t.Fatalf("http:443 got (%q, %v), want (example.com:443, true)", got, ok)
					}
				}
			}
		})
	})

	t.Run("isTrustedProxyRequest_ipv4_ipv6_and_ipv4_mapped_ipv6", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			withPort := rapid.Bool().Draw(t, "withPort")
			port := strconv.Itoa(rapid.IntRange(1024, 65000).Draw(t, "port"))
			emptyTrusted := rapid.Bool().Draw(t, "emptyTrusted")

			trusted := []string{"10.0.0.0/8", "192.168.10.0/24", "::1/128", "fd00::/8"}
			if emptyTrusted {
				trusted = nil
			}

			var addrStr string
			var ip netip.Addr
			kind := rapid.IntRange(0, 3).Draw(t, "addrKind")
			switch kind {
			case 0: // IPv4
				b0 := rapid.SampledFrom([]byte{10, 192, 203, 127}).Draw(t, "b0")
				b1 := rapid.SampledFrom([]byte{0, 168, 1}).Draw(t, "b1")
				b2 := rapid.SampledFrom([]byte{0, 10, 113}).Draw(t, "b2")
				b3 := byte(rapid.IntRange(1, 254).Draw(t, "b3"))
				ip = netip.AddrFrom4([4]byte{b0, b1, b2, b3})
				addrStr = ip.String()
				if withPort {
					addrStr = net.JoinHostPort(addrStr, port)
				}
			case 1: // IPv4-mapped IPv6
				b0 := rapid.SampledFrom([]byte{10, 203}).Draw(t, "mb0")
				b3 := byte(rapid.IntRange(1, 254).Draw(t, "mb3"))
				ip = netip.MustParseAddr(fmt.Sprintf("::ffff:%d.0.0.%d", b0, b3))
				addrStr = ip.String()
				if withPort {
					addrStr = "[" + addrStr + "]:" + port
				}
			case 2: // IPv6
				rawIP := rapid.SampledFrom([]string{"::1", "fd00::42", "2001:db8::9"}).Draw(t, "v6")
				ip = netip.MustParseAddr(rawIP)
				addrStr = rawIP
				if withPort {
					addrStr = "[" + rawIP + "]:" + port
				}
			case 3: // Malformed RemoteAddr
				addrStr = rapid.SampledFrom([]string{"", "not-an-ip", "not-an-ip:8080"}).Draw(t, "badAddr")
			}

			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = addrStr
			got := isTrustedProxyRequest(req, trusted)

			if emptyTrusted || kind == 3 {
				if got {
					t.Fatalf("isTrustedProxyRequest(%q, %v) = true, want false", addrStr, trusted)
				}
				return
			}
			want := false
			unmapped := ip.Unmap()
			for _, cidr := range trusted {
				p := netip.MustParsePrefix(cidr)
				if p.Contains(ip) || p.Contains(unmapped) {
					want = true
					break
				}
			}
			if got != want {
				t.Fatalf("isTrustedProxyRequest(%q, %v) = %v, want %v", addrStr, trusted, got, want)
			}
		})
	})

	t.Run("forwardedProtoFirstHop_extracts_first_non_empty_hop", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			headerCount := rapid.IntRange(0, 4).Draw(t, "headerCount")
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			want := ""
			for i := range headerCount {
				partsCount := rapid.IntRange(1, 4).Draw(t, fmt.Sprintf("parts_%d", i))
				parts := make([]string, partsCount)
				for j := range partsCount {
					token := rapid.SampledFrom([]string{"", "  ", "https", "http", "HTTPS", "ws"}).Draw(t, fmt.Sprintf("hop_%d_%d", i, j))
					parts[j] = token
					if want == "" && strings.TrimSpace(token) != "" {
						want = strings.TrimSpace(token)
					}
				}
				req.Header.Add("X-Forwarded-Proto", strings.Join(parts, ","))
			}
			if got := forwardedProtoFirstHop(req); got != want {
				t.Fatalf("forwardedProtoFirstHop(%v) = %q, want %q", req.Header.Values("X-Forwarded-Proto"), got, want)
			}
		})
	})

	t.Run("allowHerdrCoreWSOrigin_blocks_spoofed_proxy_downgrade_and_non_empty_components", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			application := &App{
				cfg: config.Config{
					PublicWebURL:       "https://web.example.com",
					CORSAllowedOrigins: []string{"https://console.example.org:8443"},
					TrustedProxies:     []string{"10.0.0.0/8"},
				},
			}

			reqHost := "api.example.com"
			withTLS := rapid.Bool().Draw(t, "withTLS")
			fromTrustedProxy := rapid.Bool().Draw(t, "fromTrustedProxy")
			xff := rapid.SampledFrom([]string{"", "https", "http", "https, http", "http, https"}).Draw(t, "xff")

			req := httptest.NewRequest(http.MethodGet, "http://"+reqHost+"/ws", nil)
			req.Host = reqHost
			if withTLS {
				req.TLS = &tls.ConnectionState{}
			}
			if fromTrustedProxy {
				req.RemoteAddr = "10.0.0.7:443"
			} else {
				req.RemoteAddr = "198.51.100.9:443"
			}
			if xff != "" {
				req.Header.Set("X-Forwarded-Proto", xff)
			}

			expectedReqScheme := "http"
			if withTLS || (fromTrustedProxy && strings.EqualFold(forwardedProtoFirstHop(req), "https")) {
				expectedReqScheme = "https"
			}

			originKind := rapid.IntRange(0, 5).Draw(t, "originKind")
			var origin string
			var want bool
			switch originKind {
			case 0: // Empty origin -> allowed
				origin = ""
				want = true
			case 1: // Same host, matching or mismatched scheme, optional default port
				oScheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "oScheme")
				defaultPort := ""
				if rapid.Bool().Draw(t, "explicitDefaultPort") {
					if oScheme == "http" {
						defaultPort = ":80"
					} else {
						defaultPort = ":443"
					}
				}
				origin = oScheme + "://" + reqHost + defaultPort
				want = (oScheme == expectedReqScheme)
			case 2: // PublicWebURL with http vs https (downgrade must fail)
				oScheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "pubScheme")
				origin = oScheme + "://web.example.com"
				want = (oScheme == "https")
			case 3: // Malformed / non-empty path, query, fragment, userinfo, non-http scheme -> always false
				origin = rapid.SampledFrom([]string{
					"https://web.example.com/",
					"https://web.example.com/ws",
					"https://web.example.com?a=1",
					"https://web.example.com#frag",
					"https://evil@web.example.com",
					"wss://web.example.com",
					"chrome-extension://web.example.com",
					"file:///etc/passwd",
				}).Draw(t, "badOrigin")
				want = false
			case 4: // Untrusted peer attempting X-Forwarded-Proto https elevation with TLS==nil
				req.TLS = nil
				req.RemoteAddr = "203.0.113.55:12345"
				req.Header.Set("X-Forwarded-Proto", "https")
				origin = "https://" + reqHost
				want = false
			case 5: // Foreign host -> always false
				origin = "https://attacker-" + rapid.StringMatching(`[a-z]{3,8}`).Draw(t, "evil") + ".example.net"
				want = false
			}

			if origin != "" {
				req.Header.Set("Origin", origin)
			}
			if got := application.allowHerdrCoreWSOrigin(req); got != want {
				t.Fatalf("allowHerdrCoreWSOrigin(origin=%q tls=%v trusted=%v xff=%q) = %v, want %v",
					origin, req.TLS != nil, fromTrustedProxy, xff, got, want)
			}
		})
	})
}

// Regression commits: 2a2764530
func TestPropertyHerdrCorePutFilenameAndUpstreamURLSanitization(t *testing.T) {
	t.Parallel()
	t.Run("validHerdrCorePutFilename_exact_predicate", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			var name string
			switch rapid.IntRange(0, 4).Draw(t, "kind") {
			case 0:
				name = rapid.String().Draw(t, "arbitraryUnicode")
			case 1:
				name = rapid.SampledFrom([]string{"", ".", "..", "a/b", `a\b`, "bad\x00", "bad\n", "bad\u0085", strings.Repeat("a", 256)}).Draw(t, "knownBad")
			case 2:
				// Unicode multi-byte filenames crossing 255 byte boundary (e.g., CJK via \u4e2d).
				n := rapid.IntRange(1, 95).Draw(t, "cjkCount")
				name = strings.Repeat("\u4e2d", n)
			case 3:
				name = rapid.StringMatching(`[A-Za-z0-9._-]{1,64}`).Draw(t, "ascii")
			case 4:
				prefix := rapid.StringMatching(`[a-z]{1,8}`).Draw(t, "pre")
				ctrl := rune(rapid.SampledFrom([]int{0x00, 0x07, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x80, 0x9f}).Draw(t, "ctrl"))
				name = prefix + string(ctrl) + "end"
			}

			got := validHerdrCorePutFilename(name)
			want := name != "" && len(name) <= 255 && name != "." && name != ".." &&
				!strings.ContainsAny(name, `/\`) &&
				!strings.ContainsFunc(name, unicode.IsControl)
			if got != want {
				t.Fatalf("validHerdrCorePutFilename(%q) (len=%d) = %v, want %v", name, len(name), got, want)
			}
		})
	})

	t.Run("herdrCoreAttachUpstreamURL_maps_scheme_sets_exact_path_and_strips_query", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			valid := rapid.Bool().Draw(t, "valid")
			if valid {
				scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "scheme")
				host := rapid.SampledFrom([]string{"127.0.0.1:8090", "node-services.internal:8090", "localhost", "[::1]:9000"}).Draw(t, "host")
				pathPart := rapid.SampledFrom([]string{"", "/", "/base", "/a/b/c///"}).Draw(t, "pathPart")
				queryPart := ""
				if rapid.Bool().Draw(t, "withQuery") {
					secret := "tok_" + rapid.StringMatching(`[a-z0-9]{8,16}`).Draw(t, "secret")
					queryPart = "?token=" + secret + "&extra=1"
				}
				raw := scheme + "://" + host + pathPart + queryPart

				got, err := herdrCoreAttachUpstreamURL(raw)
				if err != nil {
					t.Fatalf("herdrCoreAttachUpstreamURL(%q) failed: %v", raw, err)
				}
				parsed, err := url.Parse(got)
				if err != nil {
					t.Fatalf("url.Parse(%q): %v", got, err)
				}
				wantScheme := "ws"
				if scheme == "https" {
					wantScheme = "wss"
				}
				if parsed.Scheme != wantScheme {
					t.Fatalf("scheme=%q want %q (raw=%q)", parsed.Scheme, wantScheme, raw)
				}
				if parsed.Host != host {
					t.Fatalf("host=%q want %q", parsed.Host, host)
				}
				if parsed.Path != herdrCoreAttachWSPath {
					t.Fatalf("path=%q want %q", parsed.Path, herdrCoreAttachWSPath)
				}
				if parsed.RawQuery != "" || strings.Contains(got, "?") || strings.Contains(got, "token=") {
					t.Fatalf("upstream URL leaked query: %q", got)
				}
			} else {
				bad := rapid.SampledFrom([]string{
					"",
					"ws://127.0.0.1:8090",
					"wss://127.0.0.1:8090",
					"ftp://example.com",
					"file:///tmp/sock",
					"http://",
					"https://",
					"/relative/path",
					"://missing-scheme",
				}).Draw(t, "badURL")
				if got, err := herdrCoreAttachUpstreamURL(bad); err == nil {
					t.Fatalf("herdrCoreAttachUpstreamURL(%q) accepted -> %q", bad, got)
				}
			}
		})
	})
}

// Regression commits: 2a2764530
func TestPropertyHerdrCoreOpCacheConcurrencyBoundsAndTenantIsolation(t *testing.T) {
	t.Parallel()
	t.Run("zero_value_stateful_bounds_expiry_conflict_and_tenant_isolation", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Zero-value struct (no newHerdrCoreOpCache) must never panic.
			var cache herdrCoreOpCache
			now := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)

			// Lookup on zero-value cache must miss without panic.
			if _, found, conflict := cache.lookup("tenant_a:agent_1:op_0", [32]byte{}, now); found || conflict {
				t.Fatalf("zero-value lookup returned found=%v conflict=%v", found, conflict)
			}

			// Verify tenant isolation for identical (agentID, opID) across distinct tenants.
			agentID := "agent_" + rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, "agentID")
			opID := "op_" + rapid.StringMatching(`[a-z0-9]{2,8}`).Draw(t, "opID")
			hashA := sha256.Sum256([]byte("payload-tenant-a"))
			hashB := sha256.Sum256([]byte("payload-tenant-b"))
			keyA := "tenant_a:" + agentID + ":" + opID
			keyB := "tenant_b:" + agentID + ":" + opID

			respA := agentapi.AgentHerdrCoreCallResponse{ComputerId: "comp_a", ToolName: agentapi.Status}
			respB := agentapi.AgentHerdrCoreCallResponse{ComputerId: "comp_b", ToolName: agentapi.List}
			cache.store(keyA, hashA, respA, now)
			cache.store(keyB, hashB, respB, now)

			// Matching hash strictly before expiresAt -> hit without conflict.
			deltaBefore := time.Duration(rapid.Int64Range(0, int64(herdrCoreOpCacheTTL-time.Nanosecond)).Draw(t, "deltaBefore"))
			gotA, foundA, conflictA := cache.lookup(keyA, hashA, now.Add(deltaBefore))
			if !foundA || conflictA || gotA.ComputerId != "comp_a" {
				t.Fatalf("tenant_a replay failed: got=%+v found=%v conflict=%v", gotA, foundA, conflictA)
			}
			gotB, foundB, conflictB := cache.lookup(keyB, hashB, now.Add(deltaBefore))
			if !foundB || conflictB || gotB.ComputerId != "comp_b" {
				t.Fatalf("tenant_b replay failed: got=%+v found=%v conflict=%v", gotB, foundB, conflictB)
			}

			// Mismatched hash before expiresAt -> (found=true, conflict=true).
			if _, found, conflict := cache.lookup(keyA, hashB, now.Add(deltaBefore)); !found || !conflict {
				t.Fatalf("mismatched hash expected conflict, got found=%v conflict=%v", found, conflict)
			}

			// Lookup at or after expiresAt -> miss and entry evicted.
			deltaAtOrAfter := herdrCoreOpCacheTTL + time.Duration(rapid.Int64Range(0, int64(time.Hour)).Draw(t, "deltaAfter"))
			if _, found, conflict := cache.lookup(keyA, hashA, now.Add(deltaAtOrAfter)); found || conflict {
				t.Fatalf("expired lookup returned found=%v conflict=%v", found, conflict)
			}
			cache.mu.Lock()
			_, stillPresent := cache.entries[keyA]
			cache.mu.Unlock()
			if stillPresent {
				t.Fatal("expired entry was not evicted on lookup")
			}

			// Capacity bound: inserting > herdrCoreOpCacheMaxEntries keeps len(entries) <= herdrCoreOpCacheMaxEntries.
			extra := rapid.IntRange(1, 64).Draw(t, "overCap")
			total := herdrCoreOpCacheMaxEntries + extra
			for i := range total {
				k := "tenant_cap:agent_1:op_" + strconv.Itoa(i)
				var h [32]byte
				h[0] = byte(i)
				h[1] = byte(i >> 8)
				cache.store(k, h, respA, now.Add(time.Duration(i)*time.Millisecond))
				cache.mu.Lock()
				sz := len(cache.entries)
				cache.mu.Unlock()
				if sz > herdrCoreOpCacheMaxEntries {
					t.Fatalf("step %d: entries=%d exceeded cap %d", i, sz, herdrCoreOpCacheMaxEntries)
				}
			}
		})
	})

	t.Run("concurrent_app_herdrCoreOpCache_race_free_and_bounded", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			application := &App{}
			workers := rapid.IntRange(2, 8).Draw(t, "workers")
			opsPerWorker := rapid.IntRange(4, 24).Draw(t, "opsPerWorker")
			baseNow := time.Now()

			var wg sync.WaitGroup
			wg.Add(workers)
			for w := range workers {
				go func(workerIdx int) {
					defer wg.Done()
					for op := range opsPerWorker {
						key := fmt.Sprintf("tenant_%d:agent_%d:op_%d", workerIdx%3, workerIdx, op%5)
						hash := sha256.Sum256([]byte(fmt.Sprintf("%s:%d", key, op%2)))
						resp := agentapi.AgentHerdrCoreCallResponse{
							ComputerId: fmt.Sprintf("comp_%d", workerIdx),
							ToolName:   agentapi.Status,
						}
						ts := baseNow.Add(time.Duration(op) * time.Minute)
						if op%2 == 0 {
							application.herdrCoreOpCache().store(key, hash, resp, ts)
						} else {
							_, _, _ = application.herdrCoreOpCache().lookup(key, hash, ts)
						}
					}
				}(w)
			}
			wg.Wait()

			application.herdrCoreOps.mu.Lock()
			sz := len(application.herdrCoreOps.entries)
			application.herdrCoreOps.mu.Unlock()
			if sz > herdrCoreOpCacheMaxEntries {
				t.Fatalf("concurrent cache size=%d exceeded max %d", sz, herdrCoreOpCacheMaxEntries)
			}
		})
	})
}

// Regression commits: e64c78e00
func TestPropertyHerdrCoreAttachBoundsAndResumedClaim(t *testing.T) {
	t.Parallel()
	const signingSecret = "prop-herdr-attach-secret"

	var claimsMu sync.Mutex
	var lastClaims HerdrCoreAttachTokenClaims
	var lastTokenErr error
	var upstreamHits atomic.Int32

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		authHeader := r.Header.Get("Authorization")
		token, ok := strings.CutPrefix(authHeader, "Bearer ")
		var decoded HerdrCoreAttachTokenClaims
		var verifyErr error
		if !ok {
			verifyErr = errors.New("missing bearer token")
		} else {
			payload, sig, hasDot := strings.Cut(token, ".")
			if !hasDot {
				verifyErr = errors.New("malformed token")
			} else {
				mac := hmac.New(sha256.New, []byte(signingSecret))
				mac.Write([]byte(herdrCoreAttachDomain + "\n" + payload))
				wantSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
				if !hmac.Equal([]byte(sig), []byte(wantSig)) {
					verifyErr = errors.New("signature mismatch")
				} else if raw, err := base64.RawURLEncoding.DecodeString(payload); err != nil {
					verifyErr = err
				} else {
					verifyErr = json.Unmarshal(raw, &decoded)
				}
			}
		}
		claimsMu.Lock()
		lastClaims = decoded
		lastTokenErr = verifyErr
		claimsMu.Unlock()
		// Return 409 so attachHerdrCoreTerminal finishes cleanly after sending the signed token
		// without needing a hijacked WebSocket connection.
		w.WriteHeader(http.StatusConflict)
	}))
	defer upstream.Close()

	now := time.Now().UTC()
	p := testPrincipal("acct_attach", "tenant_attach", "actor_attach", "tok_attach", time.Now().Add(time.Hour))
	streamsDone, stopStreams := context.WithCancel(context.Background())
	defer stopStreams()

	application := &App{
		logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
		streamsDone: streamsDone,
		stopStreams: stopStreams,
		cfg: config.ForTest(func(c *config.Config) {
			c.NodeServicesURL = upstream.URL
			c.NodeServicesInternalToken = signingSecret
		}),
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return agentruntimestate.LocalComputer{
				ComputerID:  "comp_attach",
				DisplayName: "Attach Mac",
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "tenant_attach", OwnerActorID: "actor_attach"},
			}, nil
		},
	}

	rapid.Check(t, func(t *rapid.T) {
		setCols := rapid.Bool().Draw(t, "setCols")
		setRows := rapid.Bool().Draw(t, "setRows")
		setHistory := rapid.Bool().Draw(t, "setHistory")
		setObserve := rapid.Bool().Draw(t, "setObserve")
		setResumed := rapid.Bool().Draw(t, "setResumed")

		cols := 120
		if setCols {
			if rapid.Bool().Draw(t, "colsInRange") {
				cols = rapid.IntRange(1, 500).Draw(t, "validCols")
			} else if rapid.Bool().Draw(t, "colsLow") {
				cols = rapid.IntRange(-50, 0).Draw(t, "lowCols")
			} else {
				cols = rapid.IntRange(501, 2000).Draw(t, "highCols")
			}
		}
		rows := 36
		if setRows {
			if rapid.Bool().Draw(t, "rowsInRange") {
				rows = rapid.IntRange(1, 200).Draw(t, "validRows")
			} else if rapid.Bool().Draw(t, "rowsLow") {
				rows = rapid.IntRange(-50, 0).Draw(t, "lowRows")
			} else {
				rows = rapid.IntRange(201, 1000).Draw(t, "highRows")
			}
		}
		history := 200
		if setHistory {
			if rapid.Bool().Draw(t, "historyInRange") {
				history = rapid.IntRange(0, 10000).Draw(t, "validHistory")
			} else if rapid.Bool().Draw(t, "historyLow") {
				history = rapid.IntRange(-100, -1).Draw(t, "lowHistory")
			} else {
				history = rapid.IntRange(10001, 50000).Draw(t, "highHistory")
			}
		}
		observe := true
		if setObserve {
			observe = rapid.Bool().Draw(t, "observe")
		}
		resumed := false
		if setResumed {
			resumed = rapid.Bool().Draw(t, "resumed")
		}

		q := url.Values{}
		q.Set("address", "vps/t1")
		if setCols {
			q.Set("cols", strconv.Itoa(cols))
		}
		if setRows {
			q.Set("rows", strconv.Itoa(rows))
		}
		if setHistory {
			q.Set("history", strconv.Itoa(history))
		}
		if setObserve {
			q.Set("observe", strconv.FormatBool(observe))
		}
		if setResumed {
			q.Set("resumed", strconv.FormatBool(resumed))
		}

		hitsBefore := upstreamHits.Load()
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Set("request_id", "prop-attach-bounds")
		c.Set(principalKey, p)
		c.Params = gin.Params{{Key: "computerId", Value: "comp_attach"}}
		req := httptest.NewRequest(http.MethodGet, "/v0/computers/comp_attach/herdr-core/attach?"+q.Encode(), nil)
		req.Header.Set("Connection", "Upgrade")
		req.Header.Set("Upgrade", "websocket")
		c.Request = req

		application.attachHerdrCoreTerminal(c)

		outOfBounds := cols < 1 || cols > 500 || rows < 1 || rows > 200 || history < 0 || history > 10000
		if outOfBounds {
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("out-of-bounds (cols=%d rows=%d history=%d): status=%d want 400; body=%s", cols, rows, history, rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), `"INVALID_REQUEST"`) {
				t.Fatalf("out-of-bounds body=%s missing INVALID_REQUEST", rec.Body.String())
			}
			if upstreamHits.Load() != hitsBefore {
				t.Fatal("out-of-bounds attach request dialed upstream")
			}
			return
		}

		if rec.Code != http.StatusConflict {
			t.Fatalf("valid attach (cols=%d rows=%d history=%d observe=%v resumed=%v): status=%d want 409 from test upstream; body=%s",
				cols, rows, history, observe, resumed, rec.Code, rec.Body.String())
		}
		if upstreamHits.Load() != hitsBefore+1 {
			t.Fatal("valid attach request did not dial upstream")
		}
		claimsMu.Lock()
		gotClaims := lastClaims
		tokenErr := lastTokenErr
		claimsMu.Unlock()
		if tokenErr != nil {
			t.Fatalf("upstream token verification failed: %v", tokenErr)
		}
		if gotClaims.Cols != cols || gotClaims.Rows != rows || gotClaims.History != history ||
			gotClaims.Observe != observe || gotClaims.Resumed != resumed ||
			gotClaims.ComputerID != "comp_attach" || gotClaims.TenantID != "tenant_attach" ||
			gotClaims.OwnerActorID != "actor_attach" || gotClaims.Address != "vps/t1" {
			t.Fatalf("claims mismatch: got=%+v want cols=%d rows=%d history=%d observe=%v resumed=%v",
				gotClaims, cols, rows, history, observe, resumed)
		}
	})
}
