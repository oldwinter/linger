package app

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/activitysummary"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

type blockingActivitySummaryStub struct {
	started     chan struct{}
	release     chan struct{}
	startedOnce sync.Once
	record      func(string)
}

func (*blockingActivitySummaryStub) Batch(context.Context, activitysummary.BatchInput) (activitysummary.BatchOutput, error) {
	return activitysummary.BatchOutput{}, nil
}

func (s *blockingActivitySummaryStub) Close() {
	s.record("activity.close.start")
	s.startedOnce.Do(func() { close(s.started) })
	<-s.release
	s.record("activity.close.done")
}

type blockingVaultMirrorStub struct {
	stubVaultMirrorService
	beginCalls   atomic.Int32
	closeCalls   atomic.Int32
	begun        chan struct{}
	closeStarted chan struct{}
	release      chan struct{}
	beginOnce    sync.Once
	closeOnce    sync.Once
	record       func(string)
}

func (s *blockingVaultMirrorStub) BeginClose() {
	s.beginCalls.Add(1)
	s.record("vaultmirror.begin_close")
	s.beginOnce.Do(func() { close(s.begun) })
}

func (s *blockingVaultMirrorStub) Close() {
	s.closeCalls.Add(1)
	s.record("vaultmirror.close.start")
	s.closeOnce.Do(func() { close(s.closeStarted) })
	<-s.release
	s.record("vaultmirror.close.done")
}

func TestCloseContextCancelsAndDrainsVaultMirrorBeforePoolClose(t *testing.T) {
	workerCtx, stopWorkers := context.WithCancel(context.Background())

	var eventsMu sync.Mutex
	var events []string
	record := func(event string) {
		eventsMu.Lock()
		events = append(events, event)
		eventsMu.Unlock()
	}
	snapshotEvents := func() []string {
		eventsMu.Lock()
		defer eventsMu.Unlock()
		return slices.Clone(events)
	}

	activityStub := &blockingActivitySummaryStub{
		started: make(chan struct{}),
		release: make(chan struct{}),
		record:  record,
	}
	vmStub := &blockingVaultMirrorStub{
		begun:        make(chan struct{}),
		closeStarted: make(chan struct{}),
		release:      make(chan struct{}),
		record:       record,
	}
	application := &App{
		workerContext:     workerCtx,
		stopWorkers:       stopWorkers,
		stopStreams:       func() {},
		activitySummaries: activityStub,
		vaultMirror:       vmStub,
		enterpriseActivityUnreg: func() {
			record("before_pool_close")
		},
	}

	// Phase 1: While an earlier closer (activitySummaries.Close) is blocked,
	// CloseContext must STILL have called vaultMirror.BeginClose immediately,
	// without calling vaultMirror.Close yet or reaching pool close.
	shortCtx, shortCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer shortCancel()
	if err := application.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-vmStub.begun:
	default:
		t.Fatal("expected App.CloseContext to invoke vaultMirror.BeginClose immediately even while earlier closer blocks")
	}
	select {
	case <-activityStub.started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for activitySummaries.Close to start")
	}
	if vmStub.beginCalls.Load() != 1 || vmStub.closeCalls.Load() != 0 {
		t.Fatalf("while earlier closer blocks: beginCalls=%d closeCalls=%d, want 1 and 0", vmStub.beginCalls.Load(), vmStub.closeCalls.Load())
	}

	// Phase 2: Release activitySummaries.Close; vaultMirror.Close must now start
	// and hold closeDone / pre-pool-close until vaultMirror finishes draining.
	close(activityStub.release)
	select {
	case <-vmStub.closeStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for vaultMirror.Close to start after activitySummaries.Close")
	}
	select {
	case <-application.closeDone:
		t.Fatal("App.CloseContext closed closeDone (and would close pool) before vaultMirror.Close finished draining")
	default:
	}
	if slices.Contains(snapshotEvents(), "before_pool_close") {
		t.Fatalf("reached pre-pool-close hook before vaultMirror.Close finished: events=%v", snapshotEvents())
	}

	// Phase 3: Release vaultMirror.Close; pre-pool-close and CloseContext complete in strict order.
	close(vmStub.release)
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := application.CloseContext(drainCtx); err != nil {
		t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
	}
	if vmStub.beginCalls.Load() != 1 || vmStub.closeCalls.Load() != 1 {
		t.Fatalf("final counts: beginCalls=%d closeCalls=%d, want 1 and 1", vmStub.beginCalls.Load(), vmStub.closeCalls.Load())
	}
	wantOrder := []string{
		"vaultmirror.begin_close",
		"activity.close.start",
		"activity.close.done",
		"vaultmirror.close.start",
		"vaultmirror.close.done",
		"before_pool_close",
	}
	if got := snapshotEvents(); !slices.Equal(got, wantOrder) {
		t.Fatalf("shutdown event order = %v, want %v", got, wantOrder)
	}
}

type shutdownIMStoreStub struct {
	imchannel.Store
}

func (*shutdownIMStoreStub) DeleteIMChannelBindingAndRecordPendingRevoke(context.Context, store.DeleteIMChannelBindingAndRecordPendingRevokeParams) (string, error) {
	return "imc_shutdown_1", nil
}

func (*shutdownIMStoreStub) ListIMChannelPendingRevokesForActor(context.Context, store.ListIMChannelPendingRevokesForActorParams) ([]store.ImChannelPendingRevoke, error) {
	return nil, nil
}

func (*shutdownIMStoreStub) DeleteIMChannelPendingRevoke(context.Context, string) error {
	return nil
}

type shutdownIMNodeStub struct {
	reconcileStarted  chan struct{}
	reconcileCanceled chan struct{}
	reconcileRelease  chan struct{}
	onceStarted       sync.Once
	record            func(string)
}

func (s *shutdownIMNodeStub) Reconcile(ctx context.Context) (int, error) {
	s.record("imchannel.reconcile.start")
	s.onceStarted.Do(func() { close(s.reconcileStarted) })
	<-ctx.Done()
	s.record("imchannel.reconcile.canceled")
	select {
	case s.reconcileCanceled <- struct{}{}:
	default:
	}
	<-s.reconcileRelease
	s.record("imchannel.reconcile.done")
	return 0, ctx.Err()
}

func (*shutdownIMNodeStub) Plugins(context.Context) ([]imchannel.Plugin, error) { return nil, nil }
func (*shutdownIMNodeStub) RevokeBinding(context.Context, string, string) error { return nil }
func (*shutdownIMNodeStub) WakeRoom(context.Context, string) error              { return nil }
func (*shutdownIMNodeStub) StartPairing(context.Context, string, *imchannel.ChannelTarget) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (*shutdownIMNodeStub) PollPairing(context.Context, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (*shutdownIMNodeStub) SubmitPairingVerifyCode(context.Context, string, string) (imchannel.NodePairingResult, error) {
	return imchannel.NodePairingResult{}, nil
}
func (*shutdownIMNodeStub) TestChannel(context.Context, string, map[string]any, map[string]any) (imchannel.NodeTestResult, error) {
	return imchannel.NodeTestResult{}, nil
}

func TestCloseContextDrainsIMChannelAndAgentRuntimeStateBeforePoolClose(t *testing.T) {
	workerCtx, stopWorkers := context.WithCancel(context.Background())

	var eventsMu sync.Mutex
	var events []string
	record := func(event string) {
		eventsMu.Lock()
		events = append(events, event)
		eventsMu.Unlock()
	}
	snapshotEvents := func() []string {
		eventsMu.Lock()
		defer eventsMu.Unlock()
		return slices.Clone(events)
	}

	nodeStub := &shutdownIMNodeStub{
		reconcileStarted:  make(chan struct{}),
		reconcileCanceled: make(chan struct{}, 1),
		reconcileRelease:  make(chan struct{}),
		record:            record,
	}
	imSvc := imchannel.New(&shutdownIMStoreStub{}, nil, nil, nil, nodeStub, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := imSvc.Disconnect(context.Background(), "tenant_1", "actor_1", "telegram"); err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	select {
	case <-nodeStub.reconcileStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for background imchannel Reconcile to start")
	}

	rtSvc := agentruntimestate.New(nil)
	rtSvc.OnAgentLocalWorkSettled(func(context.Context, string, string) error { return nil })

	application := &App{
		workerContext:     workerCtx,
		stopWorkers:       stopWorkers,
		stopStreams:       func() {},
		imChannels:        imSvc,
		agentRuntimeState: rtSvc,
	}

	shortCtx, shortCancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer shortCancel()
	if err := application.CloseContext(shortCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("CloseContext(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	select {
	case <-nodeStub.reconcileCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected App.CloseContext to cancel in-flight imchannel Reconcile immediately")
	}
	select {
	case <-application.closeDone:
		t.Fatal("App.CloseContext reached pool close before imChannels.Close finished draining")
	default:
	}

	close(nodeStub.reconcileRelease)
	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := application.CloseContext(drainCtx); err != nil {
		t.Fatalf("CloseContext(drainCtx) = %v, want nil", err)
	}

	wantOrder := []string{
		"imchannel.reconcile.start",
		"imchannel.reconcile.canceled",
		"imchannel.reconcile.done",
	}
	if got := snapshotEvents(); !slices.Equal(got, wantOrder) {
		t.Fatalf("imchannel shutdown order = %v, want %v", got, wantOrder)
	}
	// Closing services again must be idempotent.
	imSvc.Close()
	rtSvc.Close()
}
