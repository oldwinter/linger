package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"
)

func TestDrainingReadinessAndBoundedWorkerCleanup(t *testing.T) {
	stopped := make(chan struct{})
	application := &App{stopStreams: func() {}, stopWorkers: func() { close(stopped) }}
	application.workerWG.Add(1)
	application.BeginDrain()
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Set("request_id", "shutdown-test")
	c.Request = httptest.NewRequest(http.MethodGet, "/readyz", nil)
	application.readyz(c)
	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("ready=%d", recorder.Code)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := application.CloseContext(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("close error=%v", err)
	}
	select {
	case <-stopped:
	default:
		t.Fatal("worker not canceled")
	}
	select {
	case <-application.closeDone:
		t.Fatal("cleanup completed with active worker")
	default:
	}
	application.workerWG.Done()
	ctx2, cancel2 := context.WithTimeout(context.Background(), time.Second)
	defer cancel2()
	if err := application.CloseContext(ctx2); err != nil {
		t.Fatal(err)
	}
}

type shutdownBrowserStub struct {
	fakeLocalComputerManagement
	closed      atomic.Bool
	afterClose  atomic.Int32
	pollStarted chan struct{}
	onceStarted sync.Once
}

func (s *shutdownBrowserStub) ConnectLocalBrowser(ctx context.Context, _ roomagent.LocalBrowserConnectionCommand) (roomagent.LocalBrowserConnectionStatus, error) {
	if s.closed.Load() {
		s.afterClose.Add(1)
	}
	s.onceStarted.Do(func() {
		if s.pollStarted != nil {
			close(s.pollStarted)
		}
	})
	return roomagent.LocalBrowserConnectionStatus{
		Mode:  "isolated",
		State: "disconnected",
		Pairing: &roomagent.LocalBrowserPairingState{
			State:     "pending",
			RequestID: "pair-shutdown",
		},
	}, ctx.Err()
}

func TestWatchPendingBrowserPairingConcurrentWithCloseContext(t *testing.T) {
	previousInterval := browserPairingWatchInterval
	browserPairingWatchInterval = time.Millisecond
	t.Cleanup(func() { browserPairingWatchInterval = previousInterval })

	for iter := range 10 {
		workerCtx, stopWorkers := context.WithCancel(context.Background())
		stub := &shutdownBrowserStub{pollStarted: make(chan struct{})}
		application := &App{
			logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			localComputers: stub,
			workerContext:  workerCtx,
			stopWorkers:    stopWorkers,
			stopStreams:    func() {},
			settleBrowserConnections: func(context.Context, string, string, string) error {
				return nil
			},
		}

		expires := time.Now().Add(time.Minute)
		pairing := &roomagent.LocalBrowserPairingState{
			State:     "pending",
			RequestID: "pair-shutdown",
			ExpiresAt: &expires,
		}

		const spawners = 8
		var wg sync.WaitGroup
		wg.Add(spawners)
		start := make(chan struct{})
		for i := range spawners {
			go func(idx int) {
				defer wg.Done()
				<-start
				for j := range 10 {
					application.watchPendingBrowserPairing(roomagent.LocalBrowserConnectionCommand{
						Action:       roomagent.LocalBrowserConnectionStartPairing,
						TenantID:     "tenant-1",
						OwnerActorID: "owner-1",
						ComputerID:   fmt.Sprintf("comp-%d-%d", idx, j%3),
					}, pairing)
				}
			}(i)
		}

		close(start)
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
		if err := application.CloseContext(closeCtx); err != nil {
			closeCancel()
			t.Fatalf("iter %d CloseContext: %v", iter, err)
		}
		closeCancel()
		stub.closed.Store(true)
		wg.Wait()

		// Any subsequent call after CloseContext must not panic or spawn.
		application.watchPendingBrowserPairing(roomagent.LocalBrowserConnectionCommand{
			Action:       roomagent.LocalBrowserConnectionStartPairing,
			TenantID:     "tenant-1",
			OwnerActorID: "owner-1",
			ComputerID:   "comp-after-close",
		}, pairing)

		time.Sleep(5 * time.Millisecond)
		if got := stub.afterClose.Load(); got != 0 {
			t.Fatalf("iter %d: %d ConnectLocalBrowser calls occurred after CloseContext returned", iter, got)
		}
		application.browserPairingWatchMu.Lock()
		remaining := len(application.browserPairingWatchCancel)
		application.browserPairingWatchMu.Unlock()
		if remaining != 0 {
			t.Fatalf("iter %d: %d watch entries leaked after CloseContext", iter, remaining)
		}
	}
}

func TestWakeVoiceWorkersAsyncCoalescesAndStopsOnClose(t *testing.T) {
	workerCtx, stopWorkers := context.WithCancel(context.Background())
	started := make(chan struct{}, 4)
	var calls atomic.Int32
	var canceled atomic.Bool

	application := &App{
		logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		workerContext: workerCtx,
		stopWorkers:   stopWorkers,
		stopStreams:   func() {},
		reconcileVoiceWorkers: func(ctx context.Context) (bool, error) {
			calls.Add(1)
			started <- struct{}{}
			<-ctx.Done()
			canceled.Store(true)
			return false, ctx.Err()
		},
	}

	// Rapid concurrent wake requests while the first reconcile is in flight
	// must coalesce into a single running reconcile.
	for range 6 {
		application.wakeVoiceWorkersAsync()
	}

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for coalesced reconcileVoiceWorkers start")
	}

	// Give any erroneously spawned duplicate goroutines a chance to run.
	time.Sleep(20 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("reconcileVoiceWorkers calls = %d, want 1", got)
	}

	closeCtx, cancelClose := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelClose()
	if err := application.CloseContext(closeCtx); err != nil {
		t.Fatalf("CloseContext: %v", err)
	}
	if !canceled.Load() {
		t.Fatal("expected CloseContext to cancel and wait for in-flight reconcileVoiceWorkers")
	}

	// Wakes requested after CloseContext must be ignored.
	application.wakeVoiceWorkersAsync()
	time.Sleep(10 * time.Millisecond)
	if got := calls.Load(); got != 1 {
		t.Fatalf("reconcileVoiceWorkers calls after CloseContext = %d, want 1", got)
	}
}

func TestCloseContextClosesVoiceAndDocumentServices(t *testing.T) {
	workerCtx, stopWorkers := context.WithCancel(context.Background())
	voiceSvc := voice.New(voice.Deps{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	docSvc := document.New(nil)
	application := &App{
		workerContext: workerCtx,
		stopWorkers:   stopWorkers,
		stopStreams:   func() {},
		voice:         voiceSvc,
		documents:     docSvc,
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := application.CloseContext(closeCtx); err != nil {
		t.Fatalf("CloseContext: %v", err)
	}
	// Closing services again must be idempotent.
	voiceSvc.Close()
	docSvc.Close()
}

type blockingVaultMirrorStub struct {
	stubVaultMirrorService
	beginCalls atomic.Int32
	closeCalls atomic.Int32
	canceled   chan struct{}
	release    chan struct{}
	once       sync.Once
}

func (s *blockingVaultMirrorStub) BeginClose() {
	s.beginCalls.Add(1)
	s.once.Do(func() {
		close(s.canceled)
	})
}

func (s *blockingVaultMirrorStub) Close() {
	s.BeginClose()
	s.closeCalls.Add(1)
	<-s.release
}

func TestCloseContextCancelsAndDrainsVaultMirrorBeforePoolClose(t *testing.T) {
	workerCtx, stopWorkers := context.WithCancel(context.Background())
	vmStub := &blockingVaultMirrorStub{
		canceled: make(chan struct{}),
		release:  make(chan struct{}),
	}
	application := &App{
		workerContext: workerCtx,
		stopWorkers:   stopWorkers,
		stopStreams:   func() {},
		vaultMirror:   vmStub,
	}

	shortCtx, shortCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer shortCancel()
	if err := application.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-vmStub.canceled:
	default:
		t.Fatal("expected App.CloseContext to invoke vaultMirror BeginClose immediately")
	}
	select {
	case <-application.closeDone:
		t.Fatal("App.CloseContext closed closeDone (and would close pool) before vaultMirror finished draining")
	default:
	}

	close(vmStub.release)
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := application.CloseContext(drainCtx); err != nil {
		t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
	}
	if vmStub.closeCalls.Load() != 1 {
		t.Fatalf("vaultMirror Close calls = %d, want 1", vmStub.closeCalls.Load())
	}
}
