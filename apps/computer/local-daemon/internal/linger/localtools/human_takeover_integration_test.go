package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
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
	pauseID := m.humanTakeover.Snapshot().PauseID
	req = httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"keep_control","scope":"device","pause_id":"`+pauseID+`"}`))
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("keep_control status=%d body=%s", rec.Code, rec.Body.String())
	}
	if snap := m.humanTakeover.Snapshot(); snap.Status != uiruntime.HumanTakeoverStatusPausedManual || !snap.ManualHold {
		t.Fatalf("expected paused_manual after keep_control, got %+v", snap)
	}

	// 5. POST /open-kitchen/human-takeover/control resume_now -> monitoring + fresh obs required.
	req = httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", bytes.NewBufferString(`{"action":"resume_now","scope":"device","pause_id":"`+pauseID+`"}`))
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

	var gen atomic.Uint64
	reads := newSnapshotRows(&gen)
	reads.record(windowRead{Snapshot: "snap-1", PID: 100, Window: 200, Tree: "[1] AXButton \"OK\"\n"})
	op := &operation{manager: m, label: "batch-op"}
	op.ensureHumanTakeoverActive()
	defer op.releaseHumanTakeover()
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

type slowStartTestMonitor struct {
	started chan struct{}
	finish  chan struct{}
}

func (m *slowStartTestMonitor) Start(_ func(uiruntime.InputSignal)) (bool, error) {
	close(m.started)
	<-m.finish
	return false, nil
}

func (m *slowStartTestMonitor) Stop() {}

func TestRoundTwoConcurrentFirstAcquireSingleFlightPreservesSoleLease(t *testing.T) {
	t.Parallel()
	mon := &slowStartTestMonitor{started: make(chan struct{}), finish: make(chan struct{})}
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: -1,
	})
	defer h.Close()

	op := &operation{manager: &Manager{humanTakeover: h}, label: "single"}
	defer op.releaseHumanTakeover()

	done1 := make(chan string, 1)
	go func() { done1 <- op.ensureHumanTakeoverActive() }()
	<-mon.started

	done2 := make(chan string, 1)
	go func() { done2 <- op.ensureHumanTakeoverActive() }()
	time.Sleep(15 * time.Millisecond)

	close(mon.finish)
	id1, id2 := <-done1, <-done2
	if id1 != "single" || id2 != "single" {
		t.Fatalf("expected both concurrent callers to receive single id, got %q and %q", id1, id2)
	}
	if leases := h.Snapshot().ActiveOperations; leases != 1 {
		t.Fatalf("expected 1 active lease after concurrent first acquire, got %d", leases)
	}
	h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	if !h.IsPaused() {
		t.Fatal("expected physical keyboard input to pause preserved single lease")
	}
}

func TestRoundTwoOperationCloseAndAcquireHasZeroDataRace(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	m.operations = map[*operation]bool{}
	ctx, cancel := context.WithCancel(context.Background())
	op := &operation{manager: m, label: "close-race", ctx: ctx, cancel: cancel, directory: t.TempDir()}

	m.mu.Lock()
	ch := make(chan struct{})
	go func() {
		_ = op.close()
		close(ch)
	}()
	time.Sleep(20 * time.Millisecond)
	op.ensureHumanTakeoverActive()
	m.mu.Unlock()
	<-ch
	if leases := m.humanTakeover.Snapshot().ActiveOperations; leases != 0 {
		t.Fatalf("closed operation leaked %d active takeover leases", leases)
	}
}

func TestRoundTwoRoomScopedResumeIsolatesOtherRoomsAndRejectsMissingFields(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	h := m.humanTakeover
	a, ra := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "a", RoomID: "A"})
	defer ra()
	b, rb := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "b", RoomID: "B"})
	defer rb()

	send := func(path, body string) int {
		w := httptest.NewRecorder()
		var r *http.Request
		if body == "" {
			r = httptest.NewRequest(http.MethodPost, path, nil)
		} else {
			r = httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		}
		m.OpenKitchenHTTPHandler().ServeHTTP(w, r)
		return w.Code
	}

	h.KeepControl()
	id := h.Snapshot().PauseID

	// Unrelated room C -> 409 SCOPE_MISMATCH.
	if code := send("/open-kitchen/human-takeover/control", `{"action":"resume_now","room_id":"C","pause_id":"`+id+`","scope":"room"}`); code != http.StatusConflict {
		t.Fatalf("unrelated room C expected 409, got %d", code)
	}
	// Room A resumes ONLY Room A; Room B MUST remain paused!
	if code := send("/open-kitchen/human-takeover/control", `{"action":"resume_now","room_id":"A","pause_id":"`+id+`","scope":"room"}`); code != http.StatusOK {
		t.Fatalf("room A resume expected 200, got %d", code)
	}
	if h.IsPausedFor(a) {
		t.Fatal("expected room A to be unpaused")
	}
	ctxB, cancelB := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancelB()
	if _, err := h.WaitIfPausedFor(ctxB, b); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("room B must remain paused after room A resumed; wait err=%v", err)
	}
	if !h.IsPaused() {
		t.Fatal("controller must stay paused while room B is still paused")
	}

	// Re-pause both with fresh pauseId -> old pauseId gets 409, missing pause_id
	// or missing room_id gets 400, and compat session route without body gets 400.
	h.KeepControl()
	if code := send("/open-kitchen/human-takeover/control", `{"action":"resume_now","room_id":"A","pause_id":"`+id+`","scope":"room"}`); code != http.StatusConflict {
		t.Fatalf("stale pause_id expected 409, got %d", code)
	}
	if code := send("/open-kitchen/human-takeover/control", `{"action":"resume_now","room_id":"A","scope":"room"}`); code != http.StatusBadRequest {
		t.Fatalf("room resume without pause_id expected 400, got %d", code)
	}
	if code := send("/open-kitchen/human-takeover/control", `{"action":"resume_now","scope":"room"}`); code != http.StatusBadRequest {
		t.Fatalf("room resume without room_id expected 400, got %d", code)
	}
	if code := send("/open-kitchen/sessions/cua:human-takeover/takeover/resume", ""); code != http.StatusBadRequest {
		t.Fatalf("compat session resume without body expected 400, got %d", code)
	}
	if !h.IsPaused() {
		t.Fatal("rejected control requests must not clear pause state")
	}
}

func TestRoundTwoStopControlFreezesExactOpIDsWithoutCancellingUnleasedOrNewGen(t *testing.T) {
	t.Parallel()
	// 1. Unleased op in same room must NOT be cancelled when leased op stops.
	m1 := newTestHumanTakeoverManager(t)
	ctxLeased, cancelLeased := context.WithCancel(context.Background())
	defer cancelLeased()
	ctxUnleased, cancelUnleased := context.WithCancel(context.Background())
	defer cancelUnleased()
	opLeased := &operation{manager: m1, label: "leased", ctx: ctxLeased, cancel: cancelLeased}
	opUnleased := &operation{manager: m1, label: "unleased", ctx: ctxUnleased, cancel: cancelUnleased}
	opLeased.spec.ScopeID = "A"
	opUnleased.spec.ScopeID = "A"
	m1.operations = map[*operation]bool{opLeased: true, opUnleased: true}
	opLeased.ensureHumanTakeoverActive()
	defer opLeased.releaseHumanTakeover()
	m1.humanTakeover.KeepControl()
	if _, err := m1.humanTakeover.StopControlWithTarget(uiruntime.HumanTakeoverControlTarget{
		Scope: "room", RoomID: "A", PauseID: m1.humanTakeover.Snapshot().PauseID,
	}); err != nil {
		t.Fatal(err)
	}
	if ctxLeased.Err() == nil {
		t.Fatal("expected leased op to be cancelled")
	}
	if ctxUnleased.Err() != nil {
		t.Fatal("unleased op in same room must NOT be cancelled by room stop")
	}

	// 2. Delayed stop callback must NOT cancel a newly started generation in same room!
	m2 := newTestHumanTakeoverManager(t)
	captured := make(chan uiruntime.HumanTakeoverStopEvent, 1)
	releaseCB := make(chan struct{})
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:               noopTestMonitor{},
		CountdownTickInterval: -1,
		OnStopControlTarget: func(ev uiruntime.HumanTakeoverStopEvent) {
			captured <- ev
			<-releaseCB
			m2.handleHumanTakeoverStopTarget(ev)
		},
	})
	defer h.Close()
	oldCtx, oldCancel := context.WithCancel(context.Background())
	defer oldCancel()
	newCtx, newCancel := context.WithCancel(context.Background())
	defer newCancel()
	oldOp := &operation{manager: m2, label: "old", ctx: oldCtx, cancel: oldCancel}
	oldOp.spec.ScopeID = "A"
	newOp := &operation{manager: m2, label: "new", ctx: newCtx, cancel: newCancel}
	newOp.spec.ScopeID = "A"
	m2.operations = map[*operation]bool{oldOp: true}
	_, relOld := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "old", RoomID: "A"})
	defer relOld()
	p := h.KeepControl()

	stopDone := make(chan struct{})
	go func() {
		_, _ = h.StopControlWithTarget(uiruntime.HumanTakeoverControlTarget{
			Scope: "room", RoomID: "A", PauseID: p.PauseID,
		})
		close(stopDone)
	}()
	ev := <-captured
	m2.mu.Lock()
	m2.operations[newOp] = true
	m2.mu.Unlock()
	_, relNew := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "new", RoomID: "A"})
	defer relNew()
	close(releaseCB)
	<-stopDone

	if len(ev.OperationIDs) != 1 || ev.OperationIDs[0] != "old" {
		t.Fatalf("unexpected frozen stopped IDs: %+v", ev.OperationIDs)
	}
	if oldCtx.Err() == nil {
		t.Fatal("expected old generation context to be cancelled")
	}
	if newCtx.Err() != nil {
		t.Fatalf("delayed stop callback cancelled new generation op: %v", newCtx.Err())
	}
}

func TestRoundTwoManagerNewFailureLeaksZeroNotifyLoopGoroutines(t *testing.T) {
	d := t.TempDir()
	if err := os.MkdirAll(filepath.Join(d, "computer-tools"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "computer-tools", "action.json"), []byte("invalid"), 0o600); err != nil {
		t.Fatal(err)
	}
	count := func() int {
		b := make([]byte, 4<<20)
		n := runtime.Stack(b, true)
		return strings.Count(string(b[:n]), "(*HumanTakeoverController).notifyLoop(")
	}
	before := count()
	for i := 0; i < 4; i++ {
		if _, err := New(Options{StateDirectory: d}); err == nil {
			t.Fatal("expected New() to fail on invalid action.json")
		}
	}
	time.Sleep(40 * time.Millisecond)
	runtime.GC()
	if after := count(); after > before {
		t.Fatalf("Manager.New failure leaked notifyLoop goroutines: before=%d after=%d", before, after)
	}
}

func TestRoundTwoAXBackgroundTypeBlockedBehindJournalLock(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin AXBoost only")
	}
	prevCmd, prevFront, prevID, prevAX := processCommand, frontmostPID, electronAXAppIdentity, backgroundAXTypeFunc
	t.Cleanup(func() {
		processCommand, frontmostPID, electronAXAppIdentity, backgroundAXTypeFunc = prevCmd, prevFront, prevID, prevAX
	})
	processCommand = func(context.Context, int) (string, error) {
		return "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit", nil
	}
	marker := t.TempDir() + "/calls.jsonl"
	s := cuaFixtureSession(t, "window-view", marker)
	m := s.op.manager
	m.uiFeatures.AXBoost = true
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
	defer s.op.releaseHumanTakeover()
	defer func() { _ = s.drain() }()

	frontmostPID = func(context.Context) (int, error) { return 999, nil }
	electronAXAppIdentity = func(context.Context, int) (string, string, bool) { return "com.apple.TextEdit", "TextEdit", true }
	var axCalled atomic.Bool
	backgroundAXTypeFunc = func(context.Context, int, int64, string, bool) (macBackgroundAXTypeResult, error) {
		axCalled.Store(true)
		return macBackgroundAXTypeResult{Status: "verified", Role: "AXTextField"}, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	j := m.journal
	j.mu.Lock()
	errCh := make(chan error, 1)
	go func() {
		_, err := s.call(ctx, "type_text", json.RawMessage(`{"pid":42,"window_id":7,"text":"demo"}`))
		errCh <- err
	}()
	for len(j.slot) == 0 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	if len(j.slot) == 0 {
		j.mu.Unlock()
		t.Fatal("journal slot not reached")
	}
	h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	h.KeepControl()
	j.mu.Unlock()

	err := <-errCh
	if axCalled.Load() {
		t.Fatal("background AX type_text executed while manual human hold was active (P1-01)")
	}
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", err)
	}
}

func TestRoundTwoDesktopPIDOnlyObserveDoesNotAuthorizeWindowClick(t *testing.T) {
	prevCmd := processCommand
	t.Cleanup(func() { processCommand = prevCmd })
	processCommand = func(context.Context, int) (string, error) {
		return "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit", nil
	}
	marker := t.TempDir() + "/calls.jsonl"
	s := cuaFixtureSession(t, "window-view", marker)
	m := s.op.manager
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
	defer s.op.releaseHumanTakeover()
	defer func() { _ = s.drain() }()

	id := s.op.ensureHumanTakeoverActive()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	h.KeepControl()
	h.ResumeNow()

	// get_window_state with only pid=42 (fixture returns no window_id) MUST NOT
	// grant wildcard freshness for desktop:42:7!
	if _, err := s.call(ctx, "get_window_state", json.RawMessage(`{"pid":42}`)); err != nil {
		t.Fatal(err)
	}
	if need, _ := h.RequiresFreshObservation(id, "desktop:42:7"); !need {
		t.Fatal("pid-only get_window_state without concrete window_id cleared desktop:42:7 freshness (P1-02)")
	}
	_, err := s.call(ctx, "click", json.RawMessage(`{"pid":42,"window_id":7,"x":5,"y":5}`))
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected click blocked after pid-only observe, got %v", err)
	}
	for _, c := range fixtureCalls(t, marker) {
		if c.Name == "click" {
			t.Fatalf("stale click reached desktop driver: %+v", fixtureCalls(t, marker))
		}
	}
}

func TestRoundTwoBrowserPostJournalSendBlockedAndTabSwitchInvalidates(t *testing.T) {
	m := laneManager(t, t.TempDir())
	m.options = Options{NodePath: "/bin/sh", PlaywrightEntry: "/bin/sh", StateDirectory: t.TempDir()}
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	op := agentBrowserOp(t, m, "review")
	defer op.releaseHumanTakeover()
	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	op.openKitchenGate = newPauseGate(5 * time.Second)

	// 1. Hold browserLane journal.mu while browser_click waits -> human pauses
	//    and engages KeepControl -> releasing journal.mu MUST block before stdio!
	ch := make(chan error, 1)
	j := laneJournal(t, m, browserLane("review"))
	j.mu.Lock()
	go func() {
		_, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`))
		ch <- err
	}()
	for len(j.slot) == 0 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	if len(j.slot) == 0 {
		j.mu.Unlock()
		t.Fatal("browser journal slot not reached")
	}
	h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	h.KeepControl()
	j.mu.Unlock()

	if err := <-ch; !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("browser_click bypassed post-journal takeover check: err=%v", err)
	}

	// 2. After ResumeNow: empty browser_snapshot ({"content":[]}) MUST NOT
	//    grant observation, so both tabs select and click stay blocked!
	h.ResumeNow()
	if _, err := op.runOpenKitchenBrowserCall(ctx, "browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := op.runOpenKitchenBrowserCall(ctx, "browser_tabs", json.RawMessage(`{"action":"select","index":1}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("empty browser_snapshot authorized browser_tabs select: err=%v", err)
	}
	if _, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("empty browser_snapshot authorized browser_click: err=%v", err)
	}

	// 3. Even after a valid fresh observation is recorded, browser_tabs select
	//    MUST invalidate browser observation so subsequent click is blocked!
	htOpID := op.humanTakeoverOpID()
	h.RecordFreshObservation(htOpID, op.browserObservationTargetKey(), h.Revision())
	if _, err := op.runOpenKitchenBrowserCall(ctx, "browser_tabs", json.RawMessage(`{"action":"select","index":1}`)); err != nil {
		t.Fatalf("valid browser_tabs select after fresh observe failed: %v", err)
	}
	if _, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("click after browser_tabs select without re-observe must be blocked, got %v", err)
	}
}

func TestRoundTwoDesktopQueuesAndBatchRunActionsTakeover(t *testing.T) {
	for _, tc := range []struct{ gate, name string }{
		{"focus", "hotkey"},
		{"pip", "move_cursor"},
		{"lane", "run_script"},
		{"lane", "move_cursor"},
		{"lane", "run_actions"},
	} {
		t.Run(tc.gate+"-"+tc.name, func(t *testing.T) {
			s := cuaFixtureSession(t, "window-view", t.TempDir()+"/events.jsonl")
			m := s.op.manager
			h := newTestHumanTakeoverManager(t).humanTakeover
			m.humanTakeover = h
			s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
			defer s.op.releaseHumanTakeover()
			defer func() { _ = s.drain() }()

			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			var release func()
			switch tc.gate {
			case "focus":
				_, release, _ = m.holdFocusedInput(ctx)
			case "pip":
				s.op.pauseGate = newPauseGate(2 * time.Second)
				s.op.pauseGate.SetPaused(true)
				release = func() { s.op.pauseGate.SetPaused(false) }
			case "lane":
				_, release, _ = m.holdLane(ctx, desktopLane)
			}

			ch := make(chan error, 1)
			go func() {
				_, err := s.call(ctx, tc.name, json.RawMessage(`{"pid":42,"window_id":7,"x":10,"y":5,"keys":["cmd","c"],"script":"return 1"}`))
				ch <- err
			}()
			for h.Snapshot().ActiveOperations < 1 && ctx.Err() == nil {
				time.Sleep(time.Millisecond)
			}
			time.Sleep(25 * time.Millisecond)
			select {
			case e := <-ch:
				release()
				t.Fatalf("returned before queue: %v", e)
			default:
			}
			h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
			if !h.IsPaused() {
				release()
				t.Fatal("expected keyboard input to pause while queued")
			}
			time.Sleep(40 * time.Millisecond)
			before := h.Snapshot().RemainingMs
			h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer, Click: true})
			after := h.Snapshot().RemainingMs
			if after <= before {
				release()
				t.Fatalf("expected click to reset countdown: before=%d after=%d", before, after)
			}
			release()
			err := <-ch
			if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
				t.Fatalf("expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", err)
			}
		})
	}
}
