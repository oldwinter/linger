package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

type noopTestMonitor struct{}

func (noopTestMonitor) Start(_ func(uiruntime.InputSignal)) (bool, error) { return false, nil }
func (noopTestMonitor) Stop()                                             {}

func newTestHumanTakeoverManager(t *testing.T) *Manager {
	t.Helper()
	dir := t.TempDir()
	m := &Manager{
		options: Options{StateDirectory: dir},
	}
	m.openKitchen = newOpenKitchenHub(m)
	m.humanTakeover = uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		DaemonInstanceID:      m.openKitchen.DaemonInstanceID(),
		Store:                 uiruntime.NewHumanTakeoverPrefsStore(dir + "/cua-human-takeover-prefs.json"),
		Monitor:               noopTestMonitor{},
		CountdownTickInterval: -1,
		OnStopControl:         m.handleHumanTakeoverStop,
		OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
	})
	m.humanTakeoverUnsub = m.humanTakeover.Subscribe(func(_ uiruntime.HumanTakeoverSnapshot) {
		m.openKitchen.NotifyHumanTakeoverChanged()
	})
	t.Cleanup(func() {
		if m.humanTakeoverUnsub != nil {
			m.humanTakeoverUnsub()
		}
		m.humanTakeover.Close()
		m.openKitchen.Close()
	})
	return m
}

func TestOpenKitchenHumanTakeoverHTTPRoutesAndSSEBroadcast(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	handler := m.OpenKitchenHTTPHandler()

	// 1. GET /open-kitchen/human-takeover/state returns defaults.
	req := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/state", nil)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET state status=%d body=%s", rec.Code, rec.Body.String())
	}
	var stateResp struct {
		OK   bool `json:"ok"`
		Data struct {
			State uiruntime.HumanTakeoverSnapshot `json:"state"`
			Prefs uiruntime.HumanTakeoverPrefs    `json:"prefs"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stateResp); err != nil || !stateResp.OK {
		t.Fatalf("decode state: err=%v body=%s", err, rec.Body.String())
	}
	if !stateResp.Data.Prefs.Enabled || stateResp.Data.Prefs.ResumeDelaySeconds != 3 {
		t.Fatalf("unexpected default prefs: %+v", stateResp.Data.Prefs)
	}

	// 2. PUT /open-kitchen/human-takeover/prefs validates and persists.
	req = httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/prefs", bytes.NewBufferString(`{"enabled":true,"resume_delay_seconds":5}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT prefs status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got := m.humanTakeover.Prefs(); !got.Enabled || got.ResumeDelaySeconds != 5 {
		t.Fatalf("prefs after PUT = %+v, want enabled=true delay=5", got)
	}

	// Reject unsupported delay preset.
	req = httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/prefs", bytes.NewBufferString(`{"resume_delay_seconds":99}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid delay, got %d", rec.Code)
	}

	// 3. Subscribe to Open Kitchen updates and verify live human input broadcasts!
	subCh, unsub := m.openKitchen.Subscribe()
	defer unsub()
	<-subCh // initial snapshot

	releaseOp := m.humanTakeover.AcquireOperation()
	defer releaseOp()

	// Drain acquisition broadcast.
	select {
	case <-subCh:
	case <-time.After(time.Second):
		t.Fatal("missing snapshot on operation acquire")
	}

	// Simulate physical keyboard event -> broadcasts paused_countdown snapshot!
	m.humanTakeover.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	deadline := time.After(time.Second)
	for {
		select {
		case snap := <-subCh:
			if snap.HumanTakeover != nil && snap.HumanTakeover.Paused && snap.HumanTakeover.Status == uiruntime.HumanTakeoverStatusPausedCountdown {
				if snap.HumanTakeover.ResumeDelayMs != 5000 {
					t.Fatalf("expected resume_delay_ms=5000, got %d", snap.HumanTakeover.ResumeDelayMs)
				}
				goto pausedObserved
			}
		case <-deadline:
			t.Fatal("timed out waiting for paused_countdown SSE broadcast")
		}
	}
pausedObserved:

	// 4. POST /open-kitchen/human-takeover/control keep_control -> paused_manual.
	req = httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"keep_control"}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("keep_control status=%d body=%s", rec.Code, rec.Body.String())
	}
	if snap := m.humanTakeover.Snapshot(); snap.Status != uiruntime.HumanTakeoverStatusPausedManual || !snap.ManualHold {
		t.Fatalf("expected paused_manual after keep_control, got %+v", snap)
	}

	// 5. POST /open-kitchen/human-takeover/control resume_now -> monitoring + fresh obs required.
	req = httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"resume_now"}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("resume_now status=%d body=%s", rec.Code, rec.Body.String())
	}
	if m.humanTakeover.IsPaused() {
		t.Fatal("expected unpaused after resume_now")
	}
	if !m.humanTakeover.ConsumeFreshObservationRequired() {
		t.Fatal("expected fresh observation required after resume_now")
	}

	// 6. Empty / null prefs patches are rejected with 400.
	for _, body := range []string{"", "null", "{}"} {
		req = httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/prefs", bytes.NewBufferString(body))
		rec = httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("body=%q expected 400, got %d (%s)", body, rec.Code, rec.Body.String())
		}
	}
}

func TestCuaSessionBatchCallAbortsOnHumanTakeoverPause(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	releaseOp := m.humanTakeover.AcquireOperation()
	defer releaseOp()

	var gen atomic.Uint64
	reads := newSnapshotRows(&gen)
	reads.record(windowRead{Snapshot: "snap-1", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	op := &operation{manager: m}
	sess := &cuaSession{
		op:        op,
		snapshots: reads,
	}
	batchCtx := context.WithValue(context.Background(), cuaInternalInput{}, cuaBatchContext{journaled: true})

	m.humanTakeover.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	_, err := sess.call(batchCtx, "click", json.RawMessage(`{"pid":100,"window_id":200}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", err)
	}
	if reads.hasBaseline(100, 200) {
		t.Fatal("expected snapshots invalidated after human takeover pause abort")
	}
}

func TestOpenKitchenBrowserPostGatePauseAndMutatingAllowlist(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	ht := m.humanTakeover
	op := &operation{manager: m, openKitchenGate: newPauseGate(5 * time.Second)}
	defer op.releaseHumanTakeover()

	op.openKitchenGate.SetPaused(true)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		_, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`))
		errCh <- err
	}()
	for op.openKitchenGate.waiters.Load() == 0 {
		if ctx.Err() != nil {
			t.Fatal(ctx.Err())
		}
		time.Sleep(time.Millisecond)
	}
	// Human pauses & engages KeepControl while openKitchenGate is paused.
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	ht.KeepControl()
	// Release openKitchenGate ONLY: call MUST remain blocked on human takeover!
	op.openKitchenGate.SetPaused(false)
	select {
	case err := <-errCh:
		t.Fatalf("browser_click escaped while manual hold was active: err=%v", err)
	case <-time.After(60 * time.Millisecond):
	}
	// Now ResumeNow -> call wakes and MUST reject with COMPUTER_STALE_SNAPSHOT (no fresh snapshot)!
	ht.ResumeNow()
	err := <-errCh
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected COMPUTER_STALE_SNAPSHOT after resume without observation, got %v", err)
	}

	// Verify fail-closed browser classification (P1-03).
	for _, mut := range []string{"browser_navigate", "browser_evaluate", "browser_run_code", "browser_click", "browser_tabs", vaultFillToolName} {
		if !isOpenKitchenMutatingBrowserTool(mut) {
			t.Fatalf("expected %s to be classified as mutating", mut)
		}
	}
	if !isOpenKitchenReadOnlyBrowserTool("browser_snapshot", nil) || !isOpenKitchenReadOnlyBrowserTool("browser_tabs", json.RawMessage(`{"action":"list"}`)) {
		t.Fatal("expected read-only browser tools to be allowed")
	}
	if isOpenKitchenReadOnlyBrowserTool("browser_tabs", json.RawMessage(`{"action":"new"}`)) {
		t.Fatal("expected mutating browser_tabs action=new not to be read-only")
	}
}

func TestHandleSignalDoesNotBlockOnOpenKitchenHubLock(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	ht := m.humanTakeover
	rel := ht.AcquireOperation()
	defer rel()

	m.openKitchen.mu.Lock()
	done := make(chan struct{})
	go func() {
		ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(100 * time.Millisecond):
		m.openKitchen.mu.Unlock()
		t.Fatal("HandleSignal blocked on Open Kitchen hub lock (violates P2-02)")
	}
	m.openKitchen.mu.Unlock()
	if !ht.IsPaused() {
		t.Fatal("expected controller paused after HandleSignal")
	}
}

func TestEnsureCuaReplacementUnregistersRetiredSelfPID(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	ht := m.humanTakeover
	rel := ht.AcquireOperation()
	defer rel()

	op := &operation{manager: m}
	op.cua = &cuaSession{op: op, lost: true, registeredSelfPID: 45678}
	ht.RegisterSelfPID(45678)
	m.openCuaSession = func(_ context.Context, o *operation) (*cuaSession, []tool, error) {
		return &cuaSession{op: o}, nil, nil
	}
	if _, err := op.ensureCua(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Old retired PID must be unregistered immediately upon replacement!
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard, SourcePID: 45678})
	if !ht.IsPaused() {
		t.Fatal("expected input from retired PID to pause after replacement unregistered it")
	}
}

func TestStopControlCancelsWindowlessActiveOperationAndScopeIsolation(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	ht := m.humanTakeover

	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()
	opA := &operation{ctx: ctxA, cancel: cancelA, manager: m}
	opA.spec.ScopeID = "room-A"
	opA.identity.OperationID = "op-A"

	ctxB, cancelB := context.WithCancel(context.Background())
	defer cancelB()
	opB := &operation{ctx: ctxB, cancel: cancelB, manager: m}
	opB.spec.ScopeID = "room-B"
	opB.identity.OperationID = "op-B"

	m.mu.Lock()
	m.operations = map[*operation]bool{opA: true, opB: true}
	m.mu.Unlock()

	opA.ensureHumanTakeoverActive()
	opB.ensureHumanTakeoverActive()
	defer opA.releaseHumanTakeover()
	defer opB.releaseHumanTakeover()

	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	pauseID := ht.Snapshot().PauseID

	// HTTP control for unrelated room-C must return 409 SCOPE_MISMATCH.
	handler := m.OpenKitchenHTTPHandler()
	req := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"stop_control","room_id":"room-C","pause_id":"`+pauseID+`","scope":"room"}`))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("unrelated room stop expected 409, got %d (%s)", rec.Code, rec.Body.String())
	}

	// Room-scoped stop for room-A cancels windowless opA while preserving opB!
	req = httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"stop_control","room_id":"room-A","pause_id":"`+pauseID+`","scope":"room"}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("room-A stop expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if ctxA.Err() == nil {
		t.Fatal("expected windowless opA context to be cancelled by room-A StopControl")
	}
	if ctxB.Err() != nil {
		t.Fatal("expected unrelated opB context in room-B to stay active")
	}

	// Device-wide stop cancels remaining windowless opB and cannot be undone by keyboard input.
	ht.StopControl()
	if ctxB.Err() == nil {
		t.Fatal("expected windowless opB context to be cancelled by device StopControl")
	}
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	if ht.IsPaused() {
		t.Fatal("subsequent keyboard input must not re-arm stopped controller")
	}
}

func TestDesktopDispatchPostLanePauseAndCoordinateFreshness(t *testing.T) {
	previous := processCommand
	t.Cleanup(func() { processCommand = previous })
	processCommand = func(context.Context, int) (string, error) {
		return "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit", nil
	}
	marker := t.TempDir() + "/calls.jsonl"
	s := cuaFixtureSession(t, "window-view", marker)
	m := s.op.manager
	ht := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = ht
	s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
	defer s.op.releaseHumanTakeover()

	rel := ht.AcquireOperation()
	defer rel()

	_, unlock, err := m.holdLane(context.Background(), desktopLane)
	if err != nil {
		t.Fatal(err)
	}
	errCh := make(chan error, 1)
	runClick := func() {
		_, e := s.call(context.Background(), "click", json.RawMessage(`{"pid":42,"window_id":7,"x":5,"y":5}`))
		errCh <- e
	}
	go runClick()
	deadline := time.Now().Add(2 * time.Second)
	for ht.Snapshot().ActiveOperations < 2 {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for click call to register operation")
		}
		time.Sleep(time.Millisecond)
	}
	time.Sleep(30 * time.Millisecond)

	// Physical keyboard input while click is queued on desktopLane MUST pause immediately!
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	if !ht.IsPaused() {
		t.Fatal("expected physical keyboard signal to pause while click waits on desktopLane")
	}
	unlock()
	if clickErr := <-errCh; !errors.Is(clickErr, errNotSent) || !strings.Contains(clickErr.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("queued click after pause expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", clickErr)
	}

	// KeepControl + ResumeNow -> pure coordinate click without fresh get_window_state MUST be rejected!
	ht.KeepControl()
	ht.ResumeNow()
	go runClick()
	if clickErr := <-errCh; !errors.Is(clickErr, errNotSent) || !strings.Contains(clickErr.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("post-resume coordinate click without fresh observation expected COMPUTER_STALE_SNAPSHOT, got %v", clickErr)
	}

	for _, call := range fixtureCalls(t, marker) {
		if call.Name == "click" {
			t.Fatalf("stale click must never reach driver fixture, saw calls: %+v", fixtureCalls(t, marker))
		}
	}
	if err := s.drain(); err != nil {
		t.Fatal(err)
	}
}
