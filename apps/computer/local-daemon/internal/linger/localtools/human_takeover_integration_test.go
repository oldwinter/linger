package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type noopTestMonitor struct{}

func (noopTestMonitor) Start(_ func(uiruntime.InputSignal)) (bool, error) { return false, nil }
func (noopTestMonitor) Stop()                                             {}

func init() {
	// Isolate non-takeover localtools unit tests from real host mouse/keyboard
	// events while running `go test ./internal/linger/localtools/...`.
	defaultHumanTakeoverMonitorFn = func() uiruntime.InputMonitor {
		return noopTestMonitor{}
	}
}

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
	m2.humanTakeover = h
	m2.operations = map[*operation]bool{oldOp: true}
	oldOp.ensureHumanTakeoverActive()
	defer oldOp.releaseHumanTakeover()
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
	newOp.ensureHumanTakeoverActive()
	defer newOp.releaseHumanTakeover()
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
	// grant wildcard freshness for desktop:42:7! Include include_screenshot:false
	// so the window-view fixture responds identically on both macOS and Linux.
	if _, err := s.call(ctx, "get_window_state", json.RawMessage(`{"pid":42,"include_screenshot":false}`)); err != nil {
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
	t.Parallel()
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

type r3InterceptWriter struct {
	io.WriteCloser
	h    *uiruntime.HumanTakeoverController
	sent chan string
}

func (w r3InterceptWriter) Write(data []byte) (int, error) {
	var req struct {
		Params struct {
			Name string `json:"name"`
		} `json:"params"`
	}
	if json.Unmarshal(data, &req) == nil && req.Params.Name != "" {
		w.sent <- fmt.Sprintf("%s paused=%v rev=%d", req.Params.Name, w.h.IsPaused(), w.h.Revision())
	}
	return w.WriteCloser.Write(data)
}

func newR3BrowserOp(t *testing.T, h *uiruntime.HumanTakeoverController) *operation {
	t.Helper()
	m := laneManager(t, t.TempDir())
	m.options = Options{NodePath: "/bin/sh", PlaywrightEntry: "/bin/sh", StateDirectory: t.TempDir()}
	m.humanTakeover = h
	op := agentBrowserOp(t, m, "r3")
	op.openKitchenGate = newPauseGate(5 * time.Second)
	t.Cleanup(op.releaseHumanTakeover)
	return op
}

func TestRoundThreeBrowserWriteSlotLeafGuardBlocksPauseAndStaleResume(t *testing.T) {
	t.Parallel()
	for _, resume := range []bool{false, true} {
		t.Run(fmt.Sprintf("resume=%v", resume), func(t *testing.T) {
			h := newTestHumanTakeoverManager(t).humanTakeover
			op := newR3BrowserOp(t, h)
			client := op.browser
			sent := make(chan string, 2)
			client.stdin = r3InterceptWriter{client.stdin, h, sent}
			client.writeSlot <- struct{}{}

			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			ch := make(chan error, 1)
			go func() {
				_, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`))
				ch <- err
			}()
			for {
				client.mu.Lock()
				n := len(client.pending)
				client.mu.Unlock()
				if n > 0 {
					break
				}
				if ctx.Err() != nil {
					t.Fatal("timed out waiting for browser_click to queue on writeSlot")
				}
				time.Sleep(time.Millisecond)
			}
			h.KeepControl()
			if resume {
				h.ResumeNow()
			}
			<-client.writeSlot
			err := <-ch
			select {
			case leaked := <-sent:
				t.Fatalf("resume=%v: queued browser_click reached stdin despite writeSlot leaf guard: %s (err=%v)", resume, leaked, err)
			default:
			}
			if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
				t.Fatalf("resume=%v: expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", resume, err)
			}
		})
	}
}

func TestRoundThreeBackgroundAXTypeAndFocusRestoreLeafGuards(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS-specific AX boost and focus restore leaf guard test")
	}
	origProc, origFront, origIdent, origAXType, origActivate := processCommand, frontmostPID, electronAXAppIdentity, backgroundAXTypeFunc, activateAppPID
	t.Cleanup(func() {
		processCommand, frontmostPID, electronAXAppIdentity, backgroundAXTypeFunc, activateAppPID = origProc, origFront, origIdent, origAXType, origActivate
	})
	processCommand = func(context.Context, int) (string, error) {
		return "/System/Applications/TextEdit.app/Contents/MacOS/TextEdit", nil
	}
	s := cuaFixtureSession(t, "window-view", t.TempDir()+"/calls.jsonl")
	m := s.op.manager
	m.uiFeatures.AXBoost = true
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
	defer s.op.releaseHumanTakeover()
	defer func() { _ = s.drain() }()

	frontmostPID = func(context.Context) (int, error) { return 999, nil }
	electronAXAppIdentity = func(context.Context, int) (string, string, bool) {
		h.KeepControl()
		return "com.apple.TextEdit", "TextEdit", true
	}
	axCalled := false
	backgroundAXTypeFunc = func(context.Context, int, int64, string, bool) (macBackgroundAXTypeResult, error) {
		axCalled = true
		return macBackgroundAXTypeResult{Status: "verified", Role: "AXTextField"}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := s.call(ctx, "type_text", json.RawMessage(`{"pid":42,"window_id":7,"text":"demo"}`))
	if axCalled {
		t.Fatal("backgroundAXTypeFunc MUST NOT run after KeepControl paused during electronAXAppIdentity")
	}
	if !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected COMPUTER_STALE_SNAPSHOT wrapping errNotSent, got %v", err)
	}

	h.ResumeNow()
	focusRestored := false
	frontmostPID = func(context.Context) (int, error) {
		h.KeepControl()
		return 42, nil
	}
	activateAppPID = func(context.Context, int) {
		focusRestored = true
	}
	s.restoreFocusIfStolenForOS(ctx, "darwin", 999, 42)
	if focusRestored {
		t.Fatal("activateAppPID MUST NOT run after KeepControl paused during frontmostPID query")
	}
}

type r3BlockingStopMonitor struct {
	started, finish chan struct{}
	once            sync.Once
}

func (b *r3BlockingStopMonitor) Start(func(uiruntime.InputSignal)) (bool, error) { return false, nil }
func (b *r3BlockingStopMonitor) Stop() {
	b.once.Do(func() {
		close(b.started)
		<-b.finish
	})
}

func TestRoundThreeBrowserWaitsDuringMonitorStopStartGap(t *testing.T) {
	t.Parallel()
	mon := &r3BlockingStopMonitor{started: make(chan struct{}), finish: make(chan struct{})}
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: -1,
	})
	t.Cleanup(h.Close)

	rel := h.AcquireOperation()
	stopDone := make(chan struct{})
	go func() {
		rel()
		close(stopDone)
	}()
	<-mon.started

	op := newR3BrowserOp(t, h)
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	_, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`))
	close(mon.finish)
	<-stopDone

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected browser_click to block on WaitIfPausedForLease while old monitor Stop() was draining, got err=%v", err)
	}
}

func TestRoundThreeHTTPStopControlRequiresPauseIDAndEmptyFrozenSetIsNoOp(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	h := m.humanTakeover

	for _, path := range []string{"/open-kitchen/human-takeover/control", "/open-kitchen/sessions/cua:human-takeover/stop"} {
		_, rel := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "a", RoomID: "A"})
		h.KeepControl()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"scope":"room","room_id":"A","action":"stop_control"}`))
		m.OpenKitchenHTTPHandler().ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			rel()
			t.Fatalf("%s missing pause_id while paused expected 400, got %d (%s)", path, w.Code, w.Body.String())
		}
		if h.IsStoppedFor("a") {
			rel()
			t.Fatalf("%s missing pause_id must NOT stop paused operation", path)
		}
		rel()
	}

	// Calling StopControl when zero operations are leased freezes an empty set
	// and MUST be a no-op (never cancels unleased operations).
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	unleased := &operation{manager: m, label: "unleased", ctx: ctx, cancel: cancel}
	m.operations = map[*operation]bool{unleased: true}
	h.StopControl()
	if ctx.Err() != nil {
		t.Fatalf("empty frozen stop set must NOT cancel unleased operation: %v", ctx.Err())
	}
}

func TestRoundThreeLeaseTokenIsolatesReusedOperationIDFromDelayedStopAndOldRelease(t *testing.T) {
	t.Parallel()
	m := newTestHumanTakeoverManager(t)
	var frozen uiruntime.HumanTakeoverStopEvent
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:               noopTestMonitor{},
		CountdownTickInterval: -1,
		OnStopControlTarget:   func(ev uiruntime.HumanTakeoverStopEvent) { frozen = ev },
	})
	defer h.Close()

	_, relOld := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "same", RoomID: "A"})
	p := h.KeepControl()
	if _, err := h.StopControlWithTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	op2 := &operation{manager: m, label: "new", ctx: ctx, cancel: cancel}
	op2.identity.OperationID = "same"
	op2.identity.ExecutionLeaseID = "generation2"
	op2.spec.ScopeID = "A"
	m.humanTakeover = h
	m.operations = map[*operation]bool{op2: true}
	op2.ensureHumanTakeoverActive()
	defer op2.releaseHumanTakeover()

	// Delayed stop callback from generation 1 MUST NOT cancel generation 2!
	m.handleHumanTakeoverStopTarget(frozen)
	if ctx.Err() != nil {
		t.Fatalf("delayed stop callback for generation 1 cancelled generation 2: %v", ctx.Err())
	}
	// Delayed release() from generation 1 MUST NOT drop generation 2's active lease!
	relOld()
	snap := h.Snapshot()
	if snap.ActiveOperations != 1 || len(snap.ActiveOperationIDs) != 1 || snap.ActiveOperationIDs[0] != "same" {
		t.Fatalf("old generation release dropped new generation lease: active=%d ids=%v", snap.ActiveOperations, snap.ActiveOperationIDs)
	}
}

type r3PageNavWriter struct {
	io.WriteCloser
	c      *mcpClient
	clicks int
}

func (w *r3PageNavWriter) Write(data []byte) (int, error) {
	var req struct {
		ID     uint64 `json:"id"`
		Params struct {
			Name string `json:"name"`
		} `json:"params"`
	}
	if err := json.Unmarshal(data, &req); err != nil {
		return 0, err
	}
	if req.Params.Name == "browser_click" {
		w.clicks++
	}
	pageURL := "https://example.invalid/one"
	if w.clicks >= 1 {
		pageURL = "https://example.invalid/two"
	}
	raw, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{
			"type": "text",
			"text": "### Page\n- Page URL: " + pageURL + "\n- Page Title: Test\n",
		}},
	})
	w.c.mu.Lock()
	r := w.c.pending[req.ID]
	delete(w.c.pending, req.ID)
	w.c.mu.Unlock()
	r <- rpcReply{ID: req.ID, Result: raw}
	return len(data), nil
}

func TestRoundThreeBrowserClickNavigationInvalidatesFreshObservation(t *testing.T) {
	t.Parallel()
	h := newTestHumanTakeoverManager(t).humanTakeover
	op := newR3BrowserOp(t, h)
	id := op.ensureHumanTakeoverActive()
	h.KeepControl()
	h.ResumeNow()
	op.browser.stdin = &r3PageNavWriter{WriteCloser: op.browser.stdin, c: op.browser}

	if _, err := op.runOpenKitchenBrowserCall(t.Context(), "browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("initial browser_snapshot failed: %v", err)
	}
	if _, err := op.runOpenKitchenBrowserCall(t.Context(), "browser_click", json.RawMessage(`{"ref":"e1"}`)); err != nil {
		t.Fatalf("first browser_click on /one failed: %v", err)
	}
	if op.browserPageGen.Load() < 1 {
		t.Fatalf("expected browser_click URL navigation /one -> /two to bump browserPageGen, got %d", op.browserPageGen.Load())
	}
	if needsFresh, _ := h.RequiresFreshObservation(id, op.browserObservationTargetKey()); !needsFresh {
		t.Fatal("expected post-navigation page to require a fresh observation")
	}
	// Second blind click on /two MUST be blocked until re-observed!
	if _, err := op.runOpenKitchenBrowserCall(t.Context(), "browser_click", json.RawMessage(`{"ref":"e1"}`)); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("second click after click-triggered navigation must be blocked with COMPUTER_STALE_SNAPSHOT, got %v", err)
	}
}

func TestRoundThreePerLeaseBatchAndBudgetIndependentOfOtherPausedRoom(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin fixture session test")
	}
	s := cuaFixtureSession(t, "window-view", t.TempDir()+"/calls.jsonl")
	m := s.op.manager
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	s.snapshots = newSnapshotRows(&m.cuaInputGeneration)
	defer s.op.releaseHumanTakeover()
	defer func() { _ = s.drain() }()

	s.op.spec.ScopeID = "A"
	a := s.op.ensureHumanTakeoverActive()
	aTok := s.op.humanTakeoverLeaseToken()
	refB, rb := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{OperationID: "other", RoomID: "B"})
	defer rb()

	p := h.KeepControl()
	if _, err := h.ResumeNowWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}
	h.RecordFreshObservationForLease(aTok, a, "desktop:42:7", h.Revision())
	s.lastHumanTakeoverRev.Store(h.Revision())

	// Room A's batch MUST succeed even while Room B remains paused!
	if _, err := s.call(t.Context(), "run_actions", json.RawMessage(`{"actions":[{"tool":"scroll","pid":42,"window_id":7,"direction":"down"}]}`)); err != nil {
		t.Fatalf("room A batch was wrongly blocked while only room B was paused: %v", err)
	}
	if !h.IsPausedForLease(refB.LeaseToken, refB.OperationID) {
		t.Fatal("expected room B to remain paused")
	}

	// Room A's active budget (30ms) MUST expire normally while Room B's budget stays frozen!
	ctxA, cancelA := pauseAwareBudgetContextWithTakeoverForLease(t.Context(), 30*time.Millisecond, 2*time.Second, nil, h, aTok, a)
	defer cancelA()
	ctxB, cancelB := pauseAwareBudgetContextWithTakeoverForLease(t.Context(), 30*time.Millisecond, 2*time.Second, nil, h, refB.LeaseToken, refB.OperationID)
	defer cancelB()
	time.Sleep(110 * time.Millisecond)
	if !errors.Is(context.Cause(ctxA), context.DeadlineExceeded) {
		t.Fatalf("expected resumed room A budget to expire after 30ms, got cause=%v", context.Cause(ctxA))
	}
	if context.Cause(ctxB) != nil {
		t.Fatalf("expected paused room B budget to stay frozen, got cause=%v", context.Cause(ctxB))
	}
}

type r3SecureFormClient struct {
	fakeSecureFormBrowser
	h               *uiruntime.HumanTakeoverController
	sentWhilePaused string
}

func (f *r3SecureFormClient) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	name, _ := params.(map[string]any)["name"].(string)
	if name == "browser_evaluate" {
		f.h.KeepControl()
	}
	if f.h.IsPaused() && (name == "browser_type" || name == "browser_fill_form") {
		f.sentWhilePaused = name
	}
	return f.fakeSecureFormBrowser.request(ctx, method, params)
}

func TestRoundThreeSecureFormFillAbortsWhenPausedDuringEvaluate(t *testing.T) {
	t.Parallel()
	for _, fieldCount := range []int{1, 2} {
		t.Run(fmt.Sprintf("fields=%d", fieldCount), func(t *testing.T) {
			m := newTestHumanTakeoverManager(t)
			h := m.humanTakeover
			_, rel := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "mock", AgentID: "mock-agent", RoomID: "A"})
			defer rel()

			f := &r3SecureFormClient{
				fakeSecureFormBrowser: fakeSecureFormBrowser{
					liveURL:         "https://example.invalid/form",
					targetInputType: "text",
				},
				h: h,
			}
			m.secureFormClientFn = func(context.Context, string, string) (secureFormBrowserClient, func(), error) {
				return f, func() {}, nil
			}
			fields := []credentialvault.SecureFormFieldInput{
				{ID: "color", Label: "Color", FieldType: "text", BrowserRef: "e1", Value: "blue"},
				{ID: "shape", Label: "Shape", FieldType: "text", BrowserRef: "e2", Value: "square"},
			}
			res, err := m.ExecuteSecureFormFill(credentialvault.SecureFormFillRequest{
				AgentID:      "mock-agent",
				OperationID:  "mock",
				Fields:       fields[:fieldCount],
				TargetDomain: "example.invalid",
			})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if f.sentWhilePaused != "" {
				t.Fatalf("secure form dispatched %s while paused for human input", f.sentWhilePaused)
			}
			if res.Status != "page_changed_retry" || res.Reason != "paused_for_human_input" {
				t.Fatalf("expected page_changed_retry / paused_for_human_input, got %+v", res)
			}
		})
	}
}

func TestRoundFourLaunchAppDualExitsAndFastResumeFocusRestore(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin launch_app / focus-restore test")
	}
	origOpen, origLook, origFront, origPath, origActivate := runMacOpen, lookupRunningAppPID, frontmostPID, appPathByName, activateAppPID
	t.Cleanup(func() {
		runMacOpen, lookupRunningAppPID, frontmostPID, appPathByName, activateAppPID = origOpen, origLook, origFront, origPath, origActivate
	})

	s := cuaFixtureSession(t, "window-view", t.TempDir()+"/calls.jsonl")
	defer func() { _ = s.drain() }()
	h := newTestHumanTakeoverManager(t).humanTakeover
	s.op.manager.humanTakeover = h
	s.op.spec.ScopeID = "A"
	defer s.op.releaseHumanTakeover()

	// 1) Primary runMacOpen exit MUST NOT run if KeepControl arrives inside lookupRunningAppPID.
	frontmostPID = func(context.Context) (int, error) { return 42, nil }
	lookupRunningAppPID = func(_ context.Context, name string) (int, error) {
		if name == "GhostApp" {
			h.KeepControl()
		}
		return 0, fmt.Errorf("not running")
	}
	openCalls := 0
	runMacOpen = func(context.Context, ...string) ([]byte, error) {
		openCalls++
		return nil, fmt.Errorf("should not be called while paused")
	}
	_, err := s.call(t.Context(), "launch_app", json.RawMessage(`{"bundle_id":"GhostApp"}`))
	if err == nil || !errors.Is(err, errNotSent) || openCalls != 0 {
		t.Fatalf("primary launch_app bypassed pause: openCalls=%d err=%v", openCalls, err)
	}

	// 2) Fallback path-based runMacOpen exit MUST NOT run if KeepControl arrives during appPathByName.
	// Release and re-acquire a fresh lease so launch_app enters runMacOpen #1 cleanly
	// and specifically exercises the fallback path after appPathByName.
	s.op.releaseHumanTakeover()
	h2 := newTestHumanTakeoverManager(t).humanTakeover
	s.op.manager.humanTakeover = h2
	s.op.ensureHumanTakeoverActive()
	lookupRunningAppPID = func(context.Context, string) (int, error) { return 0, fmt.Errorf("not running") }
	appPathByName = func(context.Context, string) string {
		h2.KeepControl()
		return "/Applications/GhostApp.app"
	}
	openCalls = 0
	runMacOpen = func(_ context.Context, args ...string) ([]byte, error) {
		openCalls++
		if openCalls == 1 {
			return []byte("not found by name"), fmt.Errorf("exit 1")
		}
		return nil, fmt.Errorf("fallback runMacOpen should not execute while paused")
	}
	_, err = s.call(t.Context(), "launch_app", json.RawMessage(`{"name":"GhostApp"}`))
	if err == nil || !errors.Is(err, errNotSent) || openCalls != 1 {
		t.Fatalf("fallback launch_app bypassed pause: openCalls=%d err=%v", openCalls, err)
	}

	// 3) Fast KeepControl + ResumeNow during frontmostPID MUST abort focus restoration.
	h2.ResumeNow()
	focusCalls := 0
	activateAppPID = func(context.Context, int) { focusCalls++ }
	frontmostPID = func(context.Context) (int, error) {
		h2.KeepControl()
		h2.ResumeNow()
		return 42, nil
	}
	s.restoreFocusIfStolenForOS(t.Context(), "darwin", 999, 42)
	if focusCalls != 0 {
		t.Fatalf("fast KeepControl+ResumeNow during frontmostPID must skip activateAppPID, got focusCalls=%d", focusCalls)
	}
}

type r4FastResumeFormClient struct {
	fakeSecureFormBrowser
	h         *uiruntime.HumanTakeoverController
	triggered bool
	sentTool  string
}

func (f *r4FastResumeFormClient) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	name, _ := params.(map[string]any)["name"].(string)
	if name == "browser_evaluate" && !f.triggered {
		f.triggered = true
		f.h.KeepControl()
		f.h.ResumeNow()
	}
	if name == "browser_type" || name == "browser_fill_form" {
		if check := mcpPreWriteCheckFromContext(ctx); check != nil {
			if err := check(method, params); err != nil {
				return nil, err
			}
		} else {
			return nil, fmt.Errorf("missing pre-write leaf check")
		}
		f.sentTool = name
	}
	return f.fakeSecureFormBrowser.request(ctx, method, params)
}

func TestRoundFourSecureFormFillRejectsInitialZeroToOneResume(t *testing.T) {
	t.Parallel()
	for _, fieldCount := range []int{1, 2} {
		t.Run(fmt.Sprintf("fields=%d", fieldCount), func(t *testing.T) {
			m := newTestHumanTakeoverManager(t)
			h := m.humanTakeover
			_, rel := h.AcquireOperationWithMeta(uiruntime.HumanTakeoverOperation{OperationID: "mock", AgentID: "mock-agent", RoomID: "A"})
			defer rel()

			if got := h.Revision(); got != 0 {
				t.Fatalf("expected initial revision 0, got %d", got)
			}
			f := &r4FastResumeFormClient{
				fakeSecureFormBrowser: fakeSecureFormBrowser{
					liveURL:         "https://example.invalid/form",
					targetInputType: "text",
				},
				h: h,
			}
			m.secureFormClientFn = func(context.Context, string, string) (secureFormBrowserClient, func(), error) {
				return f, func() {}, nil
			}
			fields := []credentialvault.SecureFormFieldInput{
				{ID: "color", Label: "Color", FieldType: "text", BrowserRef: "e1", Value: "blue"},
				{ID: "shape", Label: "Shape", FieldType: "text", BrowserRef: "e2", Value: "square"},
			}
			res, err := m.ExecuteSecureFormFill(credentialvault.SecureFormFillRequest{
				AgentID:      "mock-agent",
				OperationID:  "mock",
				Fields:       fields[:fieldCount],
				TargetDomain: "example.invalid",
			})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if f.sentTool != "" {
				t.Fatalf("stale secure form dispatched %s after initial 0->1 pause+resume", f.sentTool)
			}
			if res.Status != "page_changed_retry" || res.Reason != "paused_for_human_input" {
				t.Fatalf("expected page_changed_retry / paused_for_human_input, got %+v", res)
			}
		})
	}
}

func TestRoundFourOpenKitchenDelayedStopPreservesReplacementLease(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	m.openKitchen = newOpenKitchenHub(m)
	defer m.openKitchen.Close()

	var frozen uiruntime.HumanTakeoverStopEvent
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:             noopTestMonitor{},
		OnStopControlTarget: func(ev uiruntime.HumanTakeoverStopEvent) { frozen = ev },
	})
	defer h.Close()
	m.humanTakeover = h
	m.operations = map[*operation]bool{}
	hub := m.openKitchen

	firstPaused := make(chan string, 1)
	releaseTeardown := make(chan struct{})
	var pauseOnce sync.Once
	makeOp := func(id string) *operation {
		op := &operation{manager: m, label: id}
		op.identity.OperationID = id
		op.spec.ScopeID = "A"
		op.ensureHumanTakeoverActive()
		t.Cleanup(op.releaseHumanTakeover)
		m.mu.Lock()
		m.operations[op] = true
		m.mu.Unlock()
		hub.RecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))
		return op
	}
	for _, id := range []string{"x", "y"} {
		op := makeOp(id)
		opID := id
		op.cancel = func() {
			if op.openKitchenStopped.Load() {
				pauseOnce.Do(func() {
					firstPaused <- opID
					<-releaseTeardown
				})
			}
		}
	}

	p := h.KeepControl()
	if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		m.handleHumanTakeoverStopTarget(frozen)
		close(done)
	}()

	var replaceID string
	select {
	case stoppedFirst := <-firstPaused:
		if stoppedFirst == "x" {
			replaceID = "y"
		} else {
			replaceID = "x"
		}
	case <-time.After(2 * time.Second):
		close(releaseTeardown)
		t.Fatal("first teardown cancel was not reached")
	}

	// Register a replacement operation reusing the SECOND frozen session ID
	// while the delayed stop callback is paused inside the first teardown!
	replacementOp := makeOp(replaceID)
	replacementCtx, replacementCancel := context.WithCancel(t.Context())
	defer replacementCancel()
	replacementOp.cancel = replacementCancel

	close(releaseTeardown)
	<-done

	if replacementOp.openKitchenStopped.Load() {
		t.Fatalf("delayed stop callback marked replacement lease (%s/%d) openKitchenStopped=true", replaceID, replacementOp.humanTakeoverLeaseToken())
	}
	if replacementCtx.Err() != nil {
		t.Fatalf("delayed stop callback cancelled replacement lease (%s/%d): %v", replaceID, replacementOp.humanTakeoverLeaseToken(), replacementCtx.Err())
	}
	if h.IsStoppedForLease(replacementOp.humanTakeoverLeaseToken(), replaceID) {
		t.Fatalf("controller wrongly marked replacement lease (%s/%d) stopped", replaceID, replacementOp.humanTakeoverLeaseToken())
	}
}

func TestRoundFourCrossRoomQueuedClickUnaffectedByOtherRoomResume(t *testing.T) {
	t.Parallel()
	m := laneManager(t, t.TempDir())
	m.options = Options{NodePath: "/bin/sh", PlaywrightEntry: "/bin/sh", StateDirectory: t.TempDir()}
	h := newTestHumanTakeoverManager(t).humanTakeover
	m.humanTakeover = h
	op := agentBrowserOp(t, m, "room-a")
	op.spec.ScopeID = "A"
	op.openKitchenGate = newPauseGate(5 * time.Second)
	defer op.releaseHumanTakeover()

	a := op.ensureHumanTakeoverActive()
	aTok := op.humanTakeoverLeaseToken()
	_, relB := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "B", OperationID: "room-b"})
	defer relB()

	p := h.KeepControl()
	if _, err := h.ResumeNowWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}
	h.RecordFreshObservationForLease(aTok, a, op.browserObservationTargetKey(), h.LeaseRevision(aTok, a))

	// Hold writeSlot so Room A's browser_click queues pending right before stdin.Write.
	cl := op.browser
	cl.writeSlot <- struct{}{}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	errCh := make(chan error, 1)
	go func() {
		_, err := op.runOpenKitchenBrowserCall(ctx, "browser_click", json.RawMessage(`{"ref":"e1"}`))
		errCh <- err
	}()
	for {
		cl.mu.Lock()
		n := len(cl.pending)
		cl.mu.Unlock()
		if n > 0 {
			break
		}
		if ctx.Err() != nil {
			<-cl.writeSlot
			t.Fatalf("timed out waiting for room A click pending: %v", <-errCh)
		}
		time.Sleep(time.Millisecond)
	}

	// Resuming ONLY Room B advances global revision (1->2) but MUST NOT
	// advance Room A's lease revision or abort Room A's queued click!
	if _, err := h.ResumeNowWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "B", PauseID: p.PauseID}); err != nil {
		<-cl.writeSlot
		t.Fatal(err)
	}
	<-cl.writeSlot
	if err := <-errCh; err != nil {
		t.Fatalf("resuming unrelated Room B wrongly aborted Room A queued click: %v", err)
	}
}

type r4UnavailableMonitor struct{}

func (r4UnavailableMonitor) Start(func(uiruntime.InputSignal)) (bool, error) { return true, nil }
func (r4UnavailableMonitor) Stop()                                           {}

func TestRoundFourDelayedFaultStopHTTPBothRoutesRejectOldOrMissingToken(t *testing.T) {
	t.Parallel()
	for _, path := range []string{"/open-kitchen/human-takeover/control", "/open-kitchen/sessions/cua:human-takeover/stop"} {
		t.Run(path, func(t *testing.T) {
			m := &Manager{}
			m.openKitchen = newOpenKitchenHub(m)
			defer m.openKitchen.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               r4UnavailableMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			m.humanTakeover = h
			defer h.Close()

			_, relB := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "B", OperationID: "b"})
			defer relB()
			_, relOld := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "A", OperationID: "old"})
			oldSnap := h.Snapshot()
			oldToken := oldSnap.RoomStates["A"].FaultStopToken
			if oldToken == "" {
				t.Fatalf("expected non-empty room A fault_stop_token, got %+v", oldSnap.RoomStates["A"])
			}
			relOld()

			_, relNew := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "A", OperationID: "new"})
			defer relNew()
			curSnap := h.Snapshot()
			curToken := curSnap.RoomStates["A"].FaultStopToken

			// 1) Missing fault_stop_token -> 400.
			w := httptest.NewRecorder()
			missingBody := fmt.Sprintf(`{"scope":"room","room_id":"A","action":"stop_control","reason":"listener_unavailable","monitor_generation":%d}`, oldSnap.MonitorGeneration)
			m.OpenKitchenHTTPHandler().ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(missingBody)))
			if w.Code != http.StatusBadRequest || h.IsStoppedFor("new") || h.IsStoppedFor("b") {
				t.Fatalf("%s missing token: code=%d newStopped=%v bStopped=%v", path, w.Code, h.IsStoppedFor("new"), h.IsStoppedFor("b"))
			}

			// 2) Old lease's fault_stop_token after replacement -> 409.
			w = httptest.NewRecorder()
			staleBody := fmt.Sprintf(`{"scope":"room","room_id":"A","action":"stop_control","reason":"listener_unavailable","fault_stop_token":%q,"monitor_generation":%d}`, oldToken, oldSnap.MonitorGeneration)
			m.OpenKitchenHTTPHandler().ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(staleBody)))
			if w.Code != http.StatusConflict || h.IsStoppedFor("new") || h.IsStoppedFor("b") {
				t.Fatalf("%s stale token: code=%d newStopped=%v bStopped=%v", path, w.Code, h.IsStoppedFor("new"), h.IsStoppedFor("b"))
			}

			// 3) Current lease's fault_stop_token -> 200 and stops ONLY new (never B).
			w = httptest.NewRecorder()
			curBody := fmt.Sprintf(`{"scope":"room","room_id":"A","action":"stop_control","reason":"listener_unavailable","fault_stop_token":%q,"monitor_generation":%d}`, curToken, curSnap.MonitorGeneration)
			m.OpenKitchenHTTPHandler().ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(curBody)))
			if w.Code != http.StatusOK || !h.IsStoppedFor("new") || h.IsStoppedFor("b") {
				t.Fatalf("%s current token: code=%d newStopped=%v bStopped=%v", path, w.Code, h.IsStoppedFor("new"), h.IsStoppedFor("b"))
			}
		})
	}
}

type r5PostWriteTrigger struct {
	io.WriteCloser
	after func()
}

func (w r5PostWriteTrigger) Write(data []byte) (int, error) {
	n, err := w.WriteCloser.Write(data)
	if err == nil && strings.Contains(string(data), `"name":"scroll"`) {
		w.after()
	}
	return n, err
}

func TestRoundFiveFocusRestoreAfterSendRespectsPreActionLeaseRevision(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("darwin focus restoration test")
	}
	for _, batch := range []bool{false, true} {
		for _, mode := range []string{"baseline", "hold", "quick"} {
			t.Run(fmt.Sprintf("batch=%v/%s", batch, mode), func(t *testing.T) {
				s := cuaFixtureSession(t, "window-view", t.TempDir()+"/calls.jsonl")
				defer func() { _ = s.drain() }()
				h := newTestHumanTakeoverManager(t).humanTakeover
				s.op.manager.humanTakeover = h
				s.op.spec.ScopeID = "A"
				s.op.ensureHumanTakeoverActive()
				defer s.op.releaseHumanTakeover()

				origFront, origActivate := frontmostPID, activateAppPID
				t.Cleanup(func() { frontmostPID, activateAppPID = origFront, origActivate })

				var wrote, restored atomic.Int32
				frontmostPID = func(context.Context) (int, error) {
					if wrote.Load() > 0 && restored.Load() == 0 {
						return 42, nil
					}
					return 999, nil
				}
				activateAppPID = func(_ context.Context, pid int) {
					if pid == 999 {
						restored.Add(1)
					}
				}
				s.client.stdin = r5PostWriteTrigger{
					WriteCloser: s.client.stdin,
					after: func() {
						if wrote.Add(1) == 1 && mode != "baseline" {
							h.KeepControl()
							if mode == "quick" {
								h.ResumeNow()
							}
						}
					},
				}

				ctx, cancel := context.WithTimeout(t.Context(), 800*time.Millisecond)
				defer cancel()
				if batch {
					_, _ = s.call(ctx, "run_actions", json.RawMessage(`{"actions":[{"tool":"scroll","pid":42,"window_id":7,"direction":"down"}]}`))
				} else {
					_, _ = s.call(ctx, "scroll", json.RawMessage(`{"pid":42,"window_id":7,"direction":"down"}`))
				}

				if wrote.Load() != 1 {
					t.Fatalf("expected 1 scroll write, got %d", wrote.Load())
				}
				wantFocus := int32(0)
				if mode == "baseline" {
					wantFocus = 1
				}
				if got := restored.Load(); got != wantFocus {
					t.Fatalf("batch=%v mode=%s: focusCalls=%d, want %d", batch, mode, got, wantFocus)
				}
			})
		}
	}
}

func TestRoundFiveOpenKitchenReplacementSessionClearsStoppedByUserAndSupportsTakeoverResume(t *testing.T) {
	t.Parallel()
	m := &Manager{}
	m.openKitchen = newOpenKitchenHub(m)
	defer m.openKitchen.Close()

	var frozen uiruntime.HumanTakeoverStopEvent
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:             noopTestMonitor{},
		OnStopControlTarget: func(ev uiruntime.HumanTakeoverStopEvent) { frozen = ev },
	})
	defer h.Close()
	m.humanTakeover = h
	m.operations = map[*operation]bool{}
	hub := m.openKitchen

	firstPaused := make(chan string, 1)
	releaseTeardown := make(chan struct{})
	var pauseOnce sync.Once
	makeOp := func(id string) *operation {
		op := &operation{manager: m, label: id, openKitchenGate: newPauseGate(10 * time.Second)}
		t.Cleanup(op.openKitchenGate.Close)
		op.identity.OperationID = id
		op.spec.ScopeID = "A"
		op.ensureHumanTakeoverActive()
		t.Cleanup(op.releaseHumanTakeover)
		m.mu.Lock()
		m.operations[op] = true
		m.mu.Unlock()
		hub.RecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))
		return op
	}
	for _, id := range []string{"x", "y"} {
		op := makeOp(id)
		opID := id
		op.cancel = func() {
			if op.openKitchenStopped.Load() {
				pauseOnce.Do(func() {
					firstPaused <- opID
					<-releaseTeardown
				})
			}
		}
	}

	p := h.KeepControl()
	if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		m.handleHumanTakeoverStopTarget(frozen)
		close(done)
	}()

	var replaceID string
	select {
	case stoppedFirst := <-firstPaused:
		if stoppedFirst == "x" {
			replaceID = "y"
		} else {
			replaceID = "x"
		}
	case <-time.After(2 * time.Second):
		close(releaseTeardown)
		t.Fatal("first teardown cancel not reached")
	}

	replacementOp := makeOp(replaceID)
	replacementCtx, replacementCancel := context.WithCancel(t.Context())
	defer replacementCancel()
	replacementOp.cancel = replacementCancel

	close(releaseTeardown)
	<-done

	if replacementCtx.Err() != nil {
		t.Fatalf("replacement context cancelled: %v", replacementCtx.Err())
	}
	hub.mu.Lock()
	rec := hub.sessions[replaceID]
	staleStopped := rec == nil || rec.stoppedByUser
	hub.mu.Unlock()
	if staleStopped {
		t.Fatalf("replacement session %q inherited stoppedByUser=true from retired session record", replaceID)
	}

	if _, err := hub.StartTakeover(t.Context(), replaceID); err != nil {
		t.Fatalf("StartTakeover on replacement session failed: %v", err)
	}
	if !replacementOp.openKitchenGate.IsPaused() {
		t.Fatal("expected replacement gate paused during StartTakeover")
	}
	if _, err := hub.ResumeTakeover(t.Context(), replaceID); err != nil {
		t.Fatalf("ResumeTakeover on replacement session failed: %v", err)
	}
	if replacementOp.openKitchenGate.IsPaused() {
		t.Fatal("expected replacement gate unpaused after ResumeTakeover")
	}
}

func TestRoundFiveRoomControlWithAdjacentBrowserSessionCardHTTP(t *testing.T) {
	t.Parallel()
	// 1) Stacked desktop manual (p1) + browser countdown (p2) with active browser
	//    Open Kitchen card: resuming and stopping p1 MUST return 200 and affect
	//    ONLY desktop, even if an older caller sends session_id="browser".
	t.Run("stackedResumeAndStop", func(t *testing.T) {
		for _, action := range []string{"resume_now", "stop_control"} {
			m := &Manager{}
			m.openKitchen = newOpenKitchenHub(m)
			defer m.openKitchen.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			m.humanTakeover = h
			defer h.Close()

			_, relDesk := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"})
			defer relDesk()
			p1 := h.KeepControl()

			brOp := &operation{manager: m, label: "browser"}
			brOp.spec.ScopeID = "A"
			brOp.identity.OperationID = "browser"
			brOp.ensureHumanTakeoverActive()
			defer brOp.releaseHumanTakeover()
			m.openKitchen.RecordStepStart(brOp, "browser_snapshot", json.RawMessage(`{}`))
			h.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})

			w := httptest.NewRecorder()
			body := fmt.Sprintf(`{"scope":"room","room_id":"A","session_id":"browser","action":%q,"pause_id":%q}`, action, p1.PauseID)
			m.OpenKitchenHTTPHandler().ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", strings.NewReader(body)))
			if w.Code != http.StatusOK {
				t.Fatalf("%s with adjacent browser card expected 200, got %d body=%s", action, w.Code, w.Body.String())
			}
			if !h.IsPausedFor("browser") || h.IsStoppedFor("browser") {
				t.Fatalf("%s must leave browser p2 paused and unstopped: paused=%v stopped=%v", action, h.IsPausedFor("browser"), h.IsStoppedFor("browser"))
			}
			if action == "resume_now" && h.IsPausedFor("desktop") {
				t.Fatal("expected desktop p1 resumed")
			}
			if action == "stop_control" && !h.IsStoppedFor("desktop") {
				t.Fatal("expected desktop p1 stopped")
			}
		}
	})

	// 2) Fault grow ([browser] -> [browser, desktop]): old token with session_id="browser"
	//    MUST return 409; current token MUST return 200 and stop BOTH.
	t.Run("faultGrowAndCurrentToken", func(t *testing.T) {
		m := &Manager{}
		m.openKitchen = newOpenKitchenHub(m)
		defer m.openKitchen.Close()
		h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
			Monitor:               r4UnavailableMonitor{},
			CountdownTickInterval: -1,
			OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
		})
		m.humanTakeover = h
		defer h.Close()

		brOp := &operation{manager: m, label: "browser"}
		brOp.spec.ScopeID = "A"
		brOp.identity.OperationID = "browser"
		brOp.ensureHumanTakeoverActive()
		defer brOp.releaseHumanTakeover()
		m.openKitchen.RecordStepStart(brOp, "browser_snapshot", json.RawMessage(`{}`))
		oldSnap := h.Snapshot()

		_, relDesk := h.AcquireOperationLease(uiruntime.HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"})
		defer relDesk()
		curSnap := h.Snapshot()

		wStale := httptest.NewRecorder()
		staleBody := fmt.Sprintf(`{"scope":"room","room_id":"A","session_id":"browser","action":"stop_control","reason":"listener_unavailable","fault_stop_token":%q,"monitor_generation":%d}`, oldSnap.RoomStates["A"].FaultStopToken, oldSnap.MonitorGeneration)
		m.OpenKitchenHTTPHandler().ServeHTTP(wStale, httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", strings.NewReader(staleBody)))
		if wStale.Code != http.StatusConflict || h.IsStoppedFor("browser") || h.IsStoppedFor("desktop") {
			t.Fatalf("stale grow token expected 409 & zero stops, got code=%d browser=%v desktop=%v", wStale.Code, h.IsStoppedFor("browser"), h.IsStoppedFor("desktop"))
		}

		wCur := httptest.NewRecorder()
		curBody := fmt.Sprintf(`{"scope":"room","room_id":"A","action":"stop_control","reason":"listener_unavailable","fault_stop_token":%q,"monitor_generation":%d}`, curSnap.RoomStates["A"].FaultStopToken, curSnap.MonitorGeneration)
		m.OpenKitchenHTTPHandler().ServeHTTP(wCur, httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/control", strings.NewReader(curBody)))
		if wCur.Code != http.StatusOK || !h.IsStoppedFor("browser") || !h.IsStoppedFor("desktop") {
			t.Fatalf("current full-room token expected 200 & both stopped, got code=%d browser=%v desktop=%v", wCur.Code, h.IsStoppedFor("browser"), h.IsStoppedFor("desktop"))
		}
	})
}

func TestRoundSixOldResultDoesNotResurrectOrStealReplacementSession(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"control", "replace", "finish", "closingReplace"} {
		t.Run(mode, func(t *testing.T) {
			fakePW := filepath.Join(t.TempDir(), "cli.js")
			if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
				t.Fatal(err)
			}
			m := laneManager(t, t.TempDir())
			m.options = Options{NodePath: executable, PlaywrightEntry: fakePW, StateDirectory: t.TempDir()}
			hub := newOpenKitchenHub(m)
			m.openKitchen = hub
			defer hub.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			defer h.Close()
			m.humanTakeover = h

			old := agentBrowserOp(t, m, "demo")
			nb := old.nativeBrowser
			nb.stop = func() { close(nb.done) }
			old.spec.ScopeID = "A"
			old.identity.OperationID = "same"
			old.openKitchenGate = newPauseGate(10 * time.Second)
			defer old.openKitchenGate.Close()
			defer old.releaseHumanTakeover()
			m.operations[old] = true

			m.openKitchenSitesMu.Lock()
			held := true
			defer func() {
				if held {
					m.openKitchenSitesMu.Unlock()
				}
			}()

			ch := make(chan error, 1)
			old.active.Add(1)
			go func() {
				defer old.active.Done()
				_, callErr := old.runOpenKitchenBrowserCall(old.ctx, "browser_navigate", json.RawMessage(`{"url":"https://demo.invalid/one"}`))
				ch <- callErr
			}()

			buf := make([]byte, 1<<20)
			deadline := time.Now().Add(4 * time.Second)
			for {
				select {
				case callErr := <-ch:
					t.Fatalf("old call exited too soon: %v", callErr)
				default:
				}
				if strings.Contains(string(buf[:runtime.Stack(buf, true)]), "(*Manager).recordOpenKitchenVisitedSite(") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("fixture did not reach recordOpenKitchenVisitedSite")
				}
				time.Sleep(3 * time.Millisecond)
			}

			release := func() {
				held = false
				m.openKitchenSitesMu.Unlock()
				if callErr := <-ch; callErr != nil {
					t.Fatalf("old result returned error: %v", callErr)
				}
			}
			if mode == "control" {
				release()
			}

			p := h.KeepControl()
			if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{
				RoomID:  "A",
				Scope:   "room",
				PauseID: p.PauseID,
			}); err != nil {
				t.Fatal(err)
			}
			if !old.openKitchenStopped.Load() || old.ctx.Err() == nil {
				t.Fatal("stop did not reach old operation")
			}

			var closed chan error
			if mode == "finish" || mode == "closingReplace" {
				closed = make(chan error, 1)
				go func() { closed <- old.close() }()
				limit := time.Now().Add(3 * time.Second)
				for {
					hub.mu.Lock()
					detached := hub.sessions["same"] != nil && hub.sessions["same"].op == nil
					hub.mu.Unlock()
					if detached {
						break
					}
					if time.Now().After(limit) {
						t.Fatal("FinishOperation did not detach old op")
					}
					time.Sleep(time.Millisecond)
				}
			}

			if mode == "finish" {
				release()
				if err := <-closed; err != nil {
					t.Fatalf("old.close failed: %v", err)
				}
				hub.mu.Lock()
				rec := hub.sessions["same"]
				state, owner, stoppedByUser := rec.state, rec.op, rec.stoppedByUser
				hub.mu.Unlock()
				if state != OpenKitchenStateStopped || owner != nil || !stoppedByUser {
					t.Fatalf("retired operation resurrected after close: state=%s owner=%v stoppedByUser=%v", state, owner != nil, stoppedByUser)
				}
				if got := h.Snapshot().ActiveOperations; got != 0 {
					t.Fatalf("expected 0 active leases after finish, got %d", got)
				}
				return
			}

			newer := &operation{manager: m, label: "new", openKitchenGate: newPauseGate(10 * time.Second)}
			newer.ctx, newer.cancel = context.WithCancel(t.Context())
			defer newer.cancel()
			newer.identity.OperationID = "same"
			newer.spec.ScopeID = "A"
			newer.spec.AgentID = "demo"
			newer.ensureHumanTakeoverActive()
			defer newer.releaseHumanTakeover()
			defer newer.openKitchenGate.Close()
			m.mu.Lock()
			m.operations[newer] = true
			m.mu.Unlock()

			hub.RecordStepStart(newer, "browser_snapshot", json.RawMessage(`{}`))
			if _, err := hub.StartTakeover(t.Context(), "same"); err != nil || !newer.openKitchenGate.IsPaused() {
				t.Fatalf("failed to take over replacement session: err=%v paused=%v", err, newer.openKitchenGate.IsPaused())
			}

			if mode == "replace" || mode == "closingReplace" {
				release()
				if closed != nil {
					if err := <-closed; err != nil {
						t.Fatalf("old.close failed: %v", err)
					}
				}
			}

			hub.mu.Lock()
			after := hub.sessions["same"]
			ownerIsNewer := after != nil && after.op == newer
			state := OpenKitchenState("")
			if after != nil {
				state = after.state
			}
			hub.mu.Unlock()

			if !ownerIsNewer || state != OpenKitchenStateUserTakingOver {
				t.Fatalf("late old result corrupted replacement session: ownerIsNewer=%v state=%s", ownerIsNewer, state)
			}
			if _, err := hub.ResumeTakeover(t.Context(), "same"); err != nil {
				t.Fatalf("ResumeTakeover failed on replacement session: %v", err)
			}
			if newer.openKitchenGate.IsPaused() {
				t.Fatal("replacement openKitchenGate remained paused after ResumeTakeover")
			}
		})
	}
}

func TestRoundSixLateFrameDroppedAfterReplacement(t *testing.T) {
	t.Parallel()
	t.Run("replacedBySameID", func(t *testing.T) {
		m := newTestHumanTakeoverManager(t)
		hub := m.openKitchen
		h := m.humanTakeover

		old := &operation{manager: m, label: "old"}
		old.identity.OperationID = "same"
		old.spec.ScopeID = "A"
		old.spec.ExecutionRunRef = "old"
		old.ensureHumanTakeoverActive()
		defer old.releaseHumanTakeover()
		done := make(chan struct{})
		old.nativeBrowser = &nativeBrowser{endpoint: "mock-old", done: done, stop: func() { close(done) }}

		entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
		hub.captureFrameFn = func(_ context.Context, endpoint string) (*openKitchenCapturedFrame, error) {
			if endpoint != "mock-old" {
				return nil, nil
			}
			close(entered)
			<-release
			return &openKitchenCapturedFrame{
				DataURL: "data:image/png;base64,b2xk",
				Title:   "old synthetic frame",
				Width:   300,
				Height:  160,
			}, nil
		}

		hub.RecordStepStart(old, "browser_snapshot", json.RawMessage(`{}`))
		go func() {
			defer close(finished)
			hub.RecordStepResult(t.Context(), old, "browser_snapshot", "", "", true)
		}()
		<-entered

		snap := h.KeepControl()
		if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{
			Scope:   "room",
			RoomID:  "A",
			PauseID: snap.PauseID,
		}); err != nil {
			close(release)
			t.Fatal(err)
		}

		fresh := &operation{manager: m, label: "new"}
		fresh.identity.OperationID = "same"
		fresh.spec.ExecutionRunRef = "new"
		fresh.spec.ScopeID = "A"
		fresh.ensureHumanTakeoverActive()
		defer fresh.releaseHumanTakeover()
		hub.RecordStepStart(fresh, "browser_snapshot", json.RawMessage(`{}`))

		close(release)
		<-finished

		after := hub.Snapshot(true, 0).Sessions[0]
		if after.RunRef != "new" || after.FrameSeq != 0 || after.FrameDataURL != "" || after.PageTitle != "" {
			t.Fatalf("late frame from retired op leaked onto replacement session: %+v", after)
		}
	})

	t.Run("stoppedWithoutReplacement", func(t *testing.T) {
		m := newTestHumanTakeoverManager(t)
		hub := m.openKitchen
		h := m.humanTakeover

		old := &operation{manager: m, label: "old"}
		old.identity.OperationID = "solo"
		old.spec.ScopeID = "A"
		old.ensureHumanTakeoverActive()
		defer old.releaseHumanTakeover()
		done := make(chan struct{})
		old.nativeBrowser = &nativeBrowser{endpoint: "mock-solo", done: done, stop: func() { close(done) }}

		entered, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
		hub.captureFrameFn = func(_ context.Context, _ string) (*openKitchenCapturedFrame, error) {
			close(entered)
			<-release
			return &openKitchenCapturedFrame{
				DataURL: "data:image/png;base64,b2xk",
				Title:   "stale solo frame",
				Width:   300,
				Height:  160,
			}, nil
		}

		hub.RecordStepStart(old, "browser_snapshot", json.RawMessage(`{}`))
		go func() {
			defer close(finished)
			hub.RecordStepResult(t.Context(), old, "browser_snapshot", "", "", true)
		}()
		<-entered

		snap := h.KeepControl()
		if _, err := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{
			Scope:   "room",
			RoomID:  "A",
			PauseID: snap.PauseID,
		}); err != nil {
			close(release)
			t.Fatal(err)
		}

		close(release)
		<-finished

		after := hub.Snapshot(true, 0).Sessions[0]
		if after.State != OpenKitchenStateStopped || after.FrameSeq != 0 || after.FrameDataURL != "" || after.PageTitle != "" {
			t.Fatalf("late frame leaked onto stopped session: %+v", after)
		}
	})
}

func TestRoundSevenWrappedCallsSameOpRecreationDoesNotCorruptTakeover(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"wrappedPlain", "wrappedBlocker"} {
		t.Run(mode, func(t *testing.T) {
			entry := filepath.Join(t.TempDir(), "mock.js")
			install := func() {
				if writeErr := os.WriteFile(entry, []byte("// mock"), 0o600); writeErr != nil {
					t.Fatal(writeErr)
				}
			}
			install()
			target := "https://old.invalid/one"
			if strings.HasSuffix(mode, "Blocker") {
				target = "https://old.invalid/2fa"
			}
			m := laneManager(t, t.TempDir())
			m.options = Options{NodePath: executable, PlaywrightEntry: entry, StateDirectory: t.TempDir()}
			hub := newOpenKitchenHub(m)
			m.openKitchen = hub
			defer hub.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			defer h.Close()
			m.humanTakeover = h

			old := agentBrowserOp(t, m, "demo")
			nb := old.nativeBrowser
			nb.stop = func() { close(nb.done) }
			old.spec.ScopeID = "A"
			old.identity.OperationID = "same"
			old.openKitchenGate = newPauseGate(10 * time.Second)
			defer old.openKitchenGate.Close()
			defer old.releaseHumanTakeover()
			m.operations[old] = true

			m.openKitchenSitesMu.Lock()
			held := true
			defer func() {
				if held {
					m.openKitchenSitesMu.Unlock()
				}
			}()

			ch := make(chan error, 1)
			call := old.wrap(old.browserCall)
			go func() {
				_, callErr := call(old.ctx, "browser_navigate", json.RawMessage(fmt.Sprintf(`{"url":"%s"}`, target)))
				ch <- callErr
			}()

			buf := make([]byte, 1<<20)
			deadline := time.Now().Add(4 * time.Second)
			for {
				select {
				case callErr := <-ch:
					t.Fatalf("old call exited too soon: %v", callErr)
				default:
				}
				if strings.Contains(string(buf[:runtime.Stack(buf, true)]), "(*Manager).recordOpenKitchenVisitedSite(") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("fixture did not reach recordOpenKitchenVisitedSite")
				}
				time.Sleep(3 * time.Millisecond)
			}

			release := func() {
				held = false
				m.openKitchenSitesMu.Unlock()
				if callErr := <-ch; callErr != nil {
					t.Fatalf("old result returned error: %v", callErr)
				}
			}

			getRec := func() *openKitchenSessionRecord {
				hub.mu.Lock()
				defer hub.mu.Unlock()
				return hub.sessions["same"]
			}

			initial := getRec()
			if rmErr := os.Remove(entry); rmErr != nil {
				t.Fatal(rmErr)
			}
			if _, preErr := call(old.ctx, "browser_snapshot", json.RawMessage(`{}`)); !errors.Is(preErr, ErrManagedBrowserToolsNotInstalled) {
				t.Fatalf("pack preflight not triggered: %v", preErr)
			}
			if getRec().state != OpenKitchenStatePackRequired {
				t.Fatal("wrong pack precondition")
			}
			for i := 0; i < openKitchenMaxSessions; i++ {
				other := &operation{manager: m, label: fmt.Sprintf("other-%d", i)}
				other.ensureHumanTakeoverActive()
				defer other.releaseHumanTakeover()
				hub.RecordStepStart(other, "browser_snapshot", json.RawMessage(`{}`))
			}
			if getRec() != nil {
				t.Fatal("initial record was not evicted")
			}

			install()
			_, unlock, laneErr := m.holdLane(t.Context(), browserLane(old.spec.AgentID))
			if laneErr != nil {
				t.Fatal(laneErr)
			}
			nextCtx, cancel := context.WithCancel(old.ctx)
			nextDone := make(chan error, 1)
			go func() {
				_, navErr := call(nextCtx, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`))
				nextDone <- navErr
			}()
			defer func() {
				cancel()
				unlock()
				<-nextDone
			}()

			deadline = time.Now().Add(3 * time.Second)
			for getRec() == nil {
				if time.Now().After(deadline) {
					t.Fatal("new navigation did not register")
				}
				time.Sleep(time.Millisecond)
			}
			before := getRec()
			if before == initial || before.domain != "fresh.invalid" || before.op != old || before.leaseToken != initial.leaseToken {
				t.Fatal("unexpected recreation precondition")
			}
			if _, takeErr := hub.StartTakeover(t.Context(), "same"); takeErr != nil || !old.openKitchenGate.IsPaused() {
				t.Fatalf("StartTakeover failed: %v", takeErr)
			}
			hub.mu.Lock()
			beforeState, beforeDomain := before.state, before.domain
			hub.mu.Unlock()

			release()

			hub.mu.Lock()
			after := hub.sessions["same"]
			var afterState OpenKitchenState
			var afterDomain string
			if after != nil {
				afterState, afterDomain = after.state, after.domain
			}
			hub.mu.Unlock()
			if after == nil {
				t.Fatal("record lost after late release")
			}
			if after != before || afterState != beforeState || afterDomain != beforeDomain {
				t.Fatalf("late navigation corrupted user-owned record: before=%s/%s after=%s/%s sameRec=%v", beforeState, beforeDomain, afterState, afterDomain, after == before)
			}
			if _, resumeErr := hub.ResumeTakeover(t.Context(), "same"); resumeErr != nil || old.openKitchenGate.IsPaused() {
				t.Fatalf("ResumeTakeover failed: err=%v paused=%v", resumeErr, old.openKitchenGate.IsPaused())
			}
		})
	}
}

func TestRoundSevenLateRealResultMatrix(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"stopBlocker", "overlapPlain", "overlapBlocker", "packBlocker", "evicted", "evictedBlocker", "recreated", "latePackHandle"} {
		t.Run(mode, func(t *testing.T) {
			entry := filepath.Join(t.TempDir(), "mock.js")
			install := func() {
				if writeErr := os.WriteFile(entry, []byte("// mock"), 0o600); writeErr != nil {
					t.Fatal(writeErr)
				}
			}
			install()
			target := "https://old.invalid/one"
			if strings.HasSuffix(mode, "Blocker") {
				target = "https://old.invalid/2fa"
			}
			m := laneManager(t, t.TempDir())
			m.options = Options{NodePath: executable, PlaywrightEntry: entry, StateDirectory: t.TempDir()}
			hub := newOpenKitchenHub(m)
			m.openKitchen = hub
			defer hub.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			defer h.Close()
			m.humanTakeover = h

			if mode == "latePackHandle" {
				op := &operation{manager: m, label: "demo"}
				op.identity.OperationID = "same"
				op.spec.ScopeID = "A"
				op.ctx, op.cancel = context.WithCancel(t.Context())
				defer op.cancel()
				op.ensureHumanTakeoverActive()
				defer op.releaseHumanTakeover()

				handle1 := hub.RecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://old.invalid/one"}`))
				hub.RecordPackRequired(op)
				for i := 0; i < openKitchenMaxSessions; i++ {
					other := &operation{manager: m, label: fmt.Sprintf("other-%d", i)}
					other.ensureHumanTakeoverActive()
					defer other.releaseHumanTakeover()
					hub.RecordStepStart(other, "browser_snapshot", json.RawMessage(`{}`))
				}
				handle2 := hub.RecordStepStart(op, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`))
				if handle2.rec == nil || handle2.rec == handle1.rec {
					t.Fatal("expected distinct replacement handle")
				}
				// Late post-call pack failure on handle1 MUST NOT touch handle2's active record.
				hub.RecordPackRequiredForHandle(handle1)
				hub.mu.Lock()
				cur := hub.sessions["same"]
				curState, curDomain := cur.state, cur.domain
				hub.mu.Unlock()
				if cur != handle2.rec || curState != OpenKitchenStateBrowsing || curDomain != "fresh.invalid" {
					t.Fatalf("late pack handle corrupted replacement: same=%v state=%s domain=%s", cur == handle2.rec, curState, curDomain)
				}
				return
			}

			old := agentBrowserOp(t, m, "demo")
			nb := old.nativeBrowser
			nb.stop = func() { close(nb.done) }
			old.spec.ScopeID = "A"
			old.identity.OperationID = "same"
			old.openKitchenGate = newPauseGate(10 * time.Second)
			defer old.openKitchenGate.Close()
			defer old.releaseHumanTakeover()
			m.operations[old] = true

			m.openKitchenSitesMu.Lock()
			held := true
			defer func() {
				if held {
					m.openKitchenSitesMu.Unlock()
				}
			}()

			ch := make(chan error, 1)
			old.active.Add(1)
			go func() {
				defer old.active.Done()
				_, callErr := old.runOpenKitchenBrowserCall(old.ctx, "browser_navigate", json.RawMessage(fmt.Sprintf(`{"url":"%s"}`, target)))
				ch <- callErr
			}()

			buf := make([]byte, 1<<20)
			deadline := time.Now().Add(4 * time.Second)
			for {
				select {
				case callErr := <-ch:
					t.Fatalf("old call exited too soon: %v", callErr)
				default:
				}
				if strings.Contains(string(buf[:runtime.Stack(buf, true)]), "(*Manager).recordOpenKitchenVisitedSite(") {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("fixture did not reach recordOpenKitchenVisitedSite")
				}
				time.Sleep(3 * time.Millisecond)
			}

			release := func() {
				held = false
				m.openKitchenSitesMu.Unlock()
				if callErr := <-ch; callErr != nil {
					t.Fatalf("old result returned error: %v", callErr)
				}
			}

			getRec := func() *openKitchenSessionRecord {
				hub.mu.Lock()
				defer hub.mu.Unlock()
				return hub.sessions["same"]
			}
			initial := getRec()
			var fresh *operation
			if mode == "stopBlocker" || strings.HasPrefix(mode, "overlap") {
				if mode == "stopBlocker" {
					p := h.KeepControl()
					if _, stopErr := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{
						RoomID:  "A",
						Scope:   "room",
						PauseID: p.PauseID,
					}); stopErr != nil {
						t.Fatal(stopErr)
					}
				}
				fresh = &operation{manager: m, label: "new", openKitchenGate: newPauseGate(10 * time.Second)}
				fresh.identity.OperationID = "same"
				fresh.spec.ScopeID = "A"
				fresh.spec.ExecutionRunRef = "new"
				fresh.ctx, fresh.cancel = context.WithCancel(t.Context())
				defer fresh.cancel()
				defer fresh.openKitchenGate.Close()
				fresh.ensureHumanTakeoverActive()
				defer fresh.releaseHumanTakeover()
				m.mu.Lock()
				m.operations[fresh] = true
				m.mu.Unlock()
				hub.RecordStepStart(fresh, "browser_snapshot", json.RawMessage(`{}`))
				if _, takeErr := hub.StartTakeover(t.Context(), "same"); takeErr != nil || !fresh.openKitchenGate.IsPaused() {
					t.Fatalf("StartTakeover on fresh failed: %v", takeErr)
				}
			} else {
				if rmErr := os.Remove(entry); rmErr != nil {
					t.Fatal(rmErr)
				}
				if _, preErr := old.runOpenKitchenBrowserCall(old.ctx, "browser_snapshot", json.RawMessage(`{}`)); !errors.Is(preErr, ErrManagedBrowserToolsNotInstalled) {
					t.Fatalf("pack preflight not triggered: %v", preErr)
				}
				if getRec().state != OpenKitchenStatePackRequired {
					t.Fatal("wrong pack precondition")
				}
				if mode != "packBlocker" {
					for i := 0; i < openKitchenMaxSessions; i++ {
						other := &operation{manager: m, label: fmt.Sprintf("other-%d", i)}
						other.ensureHumanTakeoverActive()
						defer other.releaseHumanTakeover()
						hub.RecordStepStart(other, "browser_snapshot", json.RawMessage(`{}`))
					}
					if getRec() != nil {
						t.Fatal("not evicted")
					}
					if mode == "recreated" {
						install()
						hub.RecordStepStart(old, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`))
						if getRec() == initial || getRec().domain != "fresh.invalid" {
							t.Fatal("missing recreated record")
						}
					}
				}
			}

			before := getRec()
			release()
			after := getRec()

			if mode == "evicted" || mode == "evictedBlocker" {
				if after != nil {
					t.Fatalf("resurrection after prune: state=%s domain=%s", after.state, after.domain)
				}
				return
			}
			if fresh != nil {
				hub.mu.Lock()
				owner := after != nil && after.op == fresh
				state := OpenKitchenState("")
				if after != nil {
					state = after.state
				}
				hub.mu.Unlock()
				_, resumeErr := hub.ResumeTakeover(t.Context(), "same")
				if !owner || before != after || state != OpenKitchenStateUserTakingOver || resumeErr != nil || fresh.openKitchenGate.IsPaused() {
					t.Fatalf("%s lost new owner: owner=%v sameRec=%v state=%s resume=%v paused=%v", mode, owner, before == after, state, resumeErr, fresh.openKitchenGate.IsPaused())
				}
				return
			}
			hub.mu.Lock()
			afterState, afterDomain := after.state, after.domain
			hub.mu.Unlock()
			if mode == "packBlocker" && afterState != OpenKitchenStatePackRequired {
				t.Fatalf("late blocker replaced inactive pack_required state with %s", afterState)
			}
			if mode == "recreated" && afterDomain != "fresh.invalid" {
				t.Fatalf("old success overwrote recreated record domain: got %q, want fresh.invalid", afterDomain)
			}
		})
	}
}

func TestRoundSevenAllWritersPreserveActiveReplacement(t *testing.T) {
	t.Parallel()
	for _, mode := range []string{"stop", "finish", "canceled", "close", "reentrant"} {
		for _, writer := range []string{"result", "resume", "pack", "airgap", "blocker", "finish", "register"} {
			t.Run(mode+"/"+writer, func(t *testing.T) {
				m := newTestHumanTakeoverManager(t)
				m.operations = map[*operation]bool{}
				hub, h := m.openKitchen, m.humanTakeover
				reg := func(run string) *operation {
					op := &operation{manager: m, label: run, openKitchenGate: newPauseGate(10 * time.Second)}
					op.ctx, op.cancel = context.WithCancel(t.Context())
					t.Cleanup(op.cancel)
					t.Cleanup(op.openKitchenGate.Close)
					op.spec.ScopeID = "A"
					op.spec.ExecutionRunRef = run
					op.spec.AgentID = "demo"
					op.identity.OperationID = "same"
					op.ensureHumanTakeoverActive()
					t.Cleanup(op.releaseHumanTakeover)
					m.mu.Lock()
					m.operations[op] = true
					m.mu.Unlock()
					hub.RecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))
					return op
				}

				old := reg("old")
				if mode == "stop" || mode == "finish" {
					p := h.KeepControl()
					if _, stopErr := h.StopControlWithStrictTarget(uiruntime.HumanTakeoverControlTarget{
						Scope:   "room",
						RoomID:  "A",
						PauseID: p.PauseID,
					}); stopErr != nil {
						t.Fatal(stopErr)
					}
				}
				if mode == "close" || mode == "finish" {
					if closeErr := old.close(); closeErr != nil {
						t.Fatal(closeErr)
					}
				}
				if mode == "canceled" {
					old.cancel()
				}

				cur := reg("new")
				if _, takeErr := hub.StartTakeover(t.Context(), "same"); takeErr != nil || !cur.openKitchenGate.IsPaused() {
					t.Fatalf("cannot take over replacement: %v", takeErr)
				}
				hub.mu.Lock()
				before := hub.sessions["same"]
				hub.mu.Unlock()

				switch writer {
				case "result":
					hub.RecordStepResult(t.Context(), old, "browser_snapshot", "https://old.invalid", "old", false)
				case "resume":
					hub.markBrowsingAfterResume(old)
				case "pack":
					hub.RecordPackRequired(old)
				case "airgap":
					hub.RecordAirgapBlocked(old, "https://old.invalid")
				case "blocker":
					hub.EnterNeedsTakeover(t.Context(), old, &OpenKitchenBlocker{Kind: OpenKitchenBlockerTwoFactor})
				case "finish":
					hub.FinishOperation(old)
				case "register":
					hub.RecordStepStart(old, "browser_snapshot", json.RawMessage(`{}`))
				}

				hub.mu.Lock()
				after := hub.sessions["same"]
				same := before == after
				owner := after != nil && after.op == cur
				state := OpenKitchenState("")
				if after != nil {
					state = after.state
				}
				hub.mu.Unlock()
				_, resumeErr := hub.ResumeTakeover(t.Context(), "same")
				if !same || !owner || state != OpenKitchenStateUserTakingOver || resumeErr != nil || cur.openKitchenGate.IsPaused() {
					t.Fatalf("%s/%s corrupted replacement: same=%v owner=%v state=%s resume=%v paused=%v", mode, writer, same, owner, state, resumeErr, cur.openKitchenGate.IsPaused())
				}
			})
		}
	}
}

func TestRoundSevenLateBlockerFrameAfterHandbackDoesNotRepause(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	fakePW := filepath.Join(t.TempDir(), "cli.js")
	if err := os.WriteFile(fakePW, []byte("// mock"), 0o600); err != nil {
		t.Fatal(err)
	}
	m := laneManager(t, t.TempDir())
	m.options = Options{NodePath: executable, PlaywrightEntry: fakePW, StateDirectory: t.TempDir()}
	hub := newOpenKitchenHub(m)
	m.openKitchen = hub
	defer hub.Close()
	h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor:               noopTestMonitor{},
		CountdownTickInterval: -1,
		OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
	})
	defer h.Close()
	m.humanTakeover = h

	op := agentBrowserOp(t, m, "demo")
	op.identity.OperationID = "same"
	op.spec.ScopeID = "A"
	op.openKitchenGate = newPauseGate(10 * time.Second)
	defer op.openKitchenGate.Close()
	defer op.releaseHumanTakeover()
	op.nativeBrowser.endpoint = "mock-local"
	m.operations[op] = true
	hub.SetAutoPause(true)

	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var calls atomic.Int32
	hub.bringFrontFn = func(context.Context, string, string) error { return nil }
	hub.captureFrameFn = func(ctx context.Context, _ string) (*openKitchenCapturedFrame, error) {
		if calls.Add(1) == 2 {
			close(entered)
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return &openKitchenCapturedFrame{Title: "demo", Width: 200, Height: 100}, nil
	}

	ctx, cancel := context.WithCancel(op.ctx)
	defer cancel()
	go func() {
		_, callErr := op.runOpenKitchenBrowserCall(ctx, "browser_navigate", json.RawMessage(`{"url":"https://demo.invalid/2fa"}`))
		done <- callErr
	}()

	select {
	case <-entered:
	case callErr := <-done:
		t.Fatalf("early return before blocker capture: %v", callErr)
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for blocker capture")
	}

	if got := hub.Snapshot(true, 0).Sessions[0].State; got != OpenKitchenStateNeedsTakeover {
		t.Fatalf("expected needs_takeover, got %v", got)
	}
	if _, takeErr := hub.StartTakeover(t.Context(), "same"); takeErr != nil || !op.openKitchenGate.IsPaused() {
		t.Fatalf("StartTakeover failed: %v", takeErr)
	}
	if _, resumeErr := hub.ResumeTakeover(t.Context(), "same"); resumeErr != nil || op.openKitchenGate.IsPaused() {
		t.Fatalf("ResumeTakeover failed: %v", resumeErr)
	}

	close(release)
	select {
	case callErr := <-done:
		if callErr != nil {
			t.Fatalf("runOpenKitchenBrowserCall returned error after completed handback: %v", callErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("operation remained stalled after completed handback: state=%s paused=%v waiters=%d",
			hub.Snapshot(true, 0).Sessions[0].State, op.openKitchenGate.IsPaused(), op.openKitchenGate.waiters.Load())
	}
	if op.openKitchenGate.IsPaused() {
		t.Fatal("openKitchenGate must not be re-paused after completed handback")
	}
	if got := hub.Snapshot(true, 0).Sessions[0].State; got != OpenKitchenStateBrowsing {
		t.Fatalf("expected browsing state after handback completion, got %s", got)
	}
}

func TestRoundEightSameRecordTakeoverSafety(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                     string
		blockAt                  int32
		navigate, secondTakeover bool
	}{
		{"control", 2, false, false},
		{"resultFrame", 1, false, false},
		{"resultThenNewPage", 1, true, false},
		{"blockerThenNewPage", 2, true, false},
		{"blockerThenNewOwner", 2, true, true},
		{"blockerSameStepSecondTakeover", 2, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakePW := filepath.Join(t.TempDir(), "cli.js")
			if writeErr := os.WriteFile(fakePW, []byte("// mock"), 0o600); writeErr != nil {
				t.Fatal(writeErr)
			}
			m := laneManager(t, t.TempDir())
			m.options = Options{NodePath: executable, PlaywrightEntry: fakePW, StateDirectory: t.TempDir()}
			hub := newOpenKitchenHub(m)
			m.openKitchen = hub
			defer hub.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			defer h.Close()
			m.humanTakeover = h

			op := agentBrowserOp(t, m, "demo")
			op.identity.OperationID = "same"
			op.spec.ScopeID = "A"
			op.openKitchenGate = newPauseGate(10 * time.Second)
			defer op.openKitchenGate.Close()
			defer op.releaseHumanTakeover()
			op.nativeBrowser.endpoint = "mock-local"
			m.operations[op] = true
			hub.SetAutoPause(true)

			entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			var calls atomic.Int32
			hub.bringFrontFn = func(context.Context, string, string) error { return nil }
			hub.captureFrameFn = func(ctx context.Context, _ string) (*openKitchenCapturedFrame, error) {
				if calls.Add(1) == tc.blockAt {
					close(entered)
					select {
					case <-release:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				return &openKitchenCapturedFrame{Title: "synthetic", Width: 200, Height: 100}, nil
			}

			ctx, cancel := context.WithTimeout(op.ctx, 5*time.Second)
			defer cancel()
			call := op.wrap(op.browserCall)
			go func() {
				_, callErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://old.invalid/2fa"}`))
				done <- callErr
			}()

			select {
			case <-entered:
			case callErr := <-done:
				t.Fatalf("early return: %v", callErr)
			case <-ctx.Done():
				t.Fatal("missing capture")
			}

			view := func() OpenKitchenSessionView { return hub.Snapshot(true, 0).Sessions[0] }
			record := func() *openKitchenSessionRecord {
				hub.mu.Lock()
				defer hub.mu.Unlock()
				return hub.sessions["same"]
			}

			orig := record()
			want := OpenKitchenStateBrowsing
			if tc.blockAt == 2 {
				want = OpenKitchenStateNeedsTakeover
			}
			if view().State != want || op.openKitchenGate.IsPaused() != (tc.blockAt == 2) {
				t.Fatalf("unexpected initial state=%s gate=%v", view().State, op.openKitchenGate.IsPaused())
			}
			if _, takeErr := hub.StartTakeover(ctx, "same"); takeErr != nil || !op.openKitchenGate.IsPaused() {
				t.Fatalf("first takeover failed: %v", takeErr)
			}
			if _, resErr := hub.ResumeTakeover(ctx, "same"); resErr != nil || op.openKitchenGate.IsPaused() {
				t.Fatalf("first handback failed: %v", resErr)
			}
			if tc.navigate {
				if _, navErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`)); navErr != nil {
					t.Fatalf("new page navigate failed: %v", navErr)
				}
				if v := view(); v.Domain != "fresh.invalid" || v.State != OpenKitchenStateBrowsing {
					t.Fatalf("unexpected new page state: %s/%s", v.State, v.Domain)
				}
			}
			if tc.secondTakeover {
				if _, takeErr := hub.StartTakeover(ctx, "same"); takeErr != nil || !op.openKitchenGate.IsPaused() {
					t.Fatalf("second takeover failed: %v", takeErr)
				}
			}

			before := view()
			if record() != orig {
				t.Fatal("unexpected record replacement")
			}

			close(release)
			returned := false
			for !returned && op.openKitchenGate.waiters.Load() == 0 {
				select {
				case callErr := <-done:
					if callErr != nil {
						t.Fatal(callErr)
					}
					returned = true
				case <-ctx.Done():
					t.Fatal("unexpected timeout waiting for old call")
				case <-time.After(time.Millisecond):
				}
			}

			after := view()
			paused, waiters := op.openKitchenGate.IsPaused(), op.openKitchenGate.waiters.Load()
			var secondErr error
			if tc.secondTakeover {
				_, secondErr = hub.ResumeTakeover(ctx, "same")
			}
			if !returned {
				select {
				case callErr := <-done:
					if callErr != nil {
						t.Fatalf("waiting old call returned error after second resume: %v", callErr)
					}
					returned = true
				case <-ctx.Done():
					t.Fatal("waiting old call did not finish after second resume")
				}
			}
			if tc.secondTakeover {
				if before.State != OpenKitchenStateUserTakingOver || after.State != before.State || !paused || secondErr != nil || op.openKitchenGate.IsPaused() {
					t.Fatalf("%s: second takeover corrupted before=%s after=%s pausedBeforeResume=%v secondErr=%v pausedAfterResume=%v",
						tc.name, before.State, after.State, paused, secondErr, op.openKitchenGate.IsPaused())
				}
				if !tc.navigate && waiters == 0 {
					t.Fatalf("%s: expected same-step second takeover to hold old call at gate", tc.name)
				}
			} else if paused || waiters != 0 || !returned {
				t.Fatalf("%s: unexpectedly paused after completed handback: paused=%v waiters=%d returned=%v", tc.name, paused, waiters, returned)
			}
			if tc.navigate && after.Domain != before.Domain {
				t.Fatalf("%s: new page domain lost: before=%s after=%s", tc.name, before.Domain, after.Domain)
			}
		})
	}
}

func TestRoundEightHTTPSameRecordTakeoverSafety(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name                     string
		blockAt                  int32
		navigate, secondTakeover bool
	}{
		{"control", 2, false, false},
		{"resultFrame", 1, false, false},
		{"resultThenNewPage", 1, true, false},
		{"blockerThenNewPage", 2, true, false},
		{"blockerThenNewOwner", 2, true, true},
		{"blockerSameStepSecondTakeover", 2, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakePW := filepath.Join(t.TempDir(), "cli.js")
			if writeErr := os.WriteFile(fakePW, []byte("// mock"), 0o600); writeErr != nil {
				t.Fatal(writeErr)
			}
			m := laneManager(t, t.TempDir())
			m.options = Options{NodePath: executable, PlaywrightEntry: fakePW, StateDirectory: t.TempDir()}
			hub := newOpenKitchenHub(m)
			m.openKitchen = hub
			defer hub.Close()
			h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
				Monitor:               noopTestMonitor{},
				CountdownTickInterval: -1,
				OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
			})
			defer h.Close()
			m.humanTakeover = h

			op := agentBrowserOp(t, m, "demo")
			op.identity.OperationID = "same"
			op.spec.ScopeID = "A"
			op.openKitchenGate = newPauseGate(10 * time.Second)
			defer op.openKitchenGate.Close()
			defer op.releaseHumanTakeover()
			op.nativeBrowser.endpoint = "mock-local"
			m.operations[op] = true
			hub.SetAutoPause(true)

			entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
			var calls atomic.Int32
			hub.bringFrontFn = func(context.Context, string, string) error { return nil }
			hub.captureFrameFn = func(ctx context.Context, _ string) (*openKitchenCapturedFrame, error) {
				if calls.Add(1) == tc.blockAt {
					close(entered)
					select {
					case <-release:
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				return &openKitchenCapturedFrame{Title: "synthetic", Width: 200, Height: 100}, nil
			}

			ctx, cancel := context.WithTimeout(op.ctx, 15*time.Second)
			defer cancel()
			srv, srvErr := openToolServerWithOptions(ctx, op.identity, []tool{{Name: "browser_navigate"}}, op.wrap(op.browserCall), mcpproxy.LocalToolTimeout, op.openKitchenGate, nil)
			if srvErr != nil {
				t.Fatal(srvErr)
			}
			defer srv.server.Close()

			var seq atomic.Uint64
			call := func(c context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
				client := &uiExecution{sequence: seq.Add(1)}
				raw, rpcErr := client.rpc(c, mcpproxy.ToolEndpoint{Name: "browser", URL: srv.url}, "tools/call", map[string]any{"name": name, "arguments": args})
				if rpcErr == nil {
					var reply struct {
						IsError bool `json:"isError"`
					}
					if json.Unmarshal(raw, &reply) != nil || reply.IsError {
						return raw, fmt.Errorf("bad driver result: %s", raw)
					}
				}
				return raw, rpcErr
			}
			owner := func(action string) (int, error) {
				w := httptest.NewRecorder()
				m.OpenKitchenHTTPHandler().ServeHTTP(w, httptest.NewRequestWithContext(ctx, http.MethodPost, "/open-kitchen/sessions/same/takeover/"+action, nil))
				if w.Code != http.StatusOK {
					return w.Code, fmt.Errorf("HTTP %d %s", w.Code, w.Body.String())
				}
				return w.Code, nil
			}

			go func() {
				_, callErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://old.invalid/2fa"}`))
				done <- callErr
			}()

			select {
			case <-entered:
			case callErr := <-done:
				t.Fatalf("early return: %v", callErr)
			case <-ctx.Done():
				t.Fatal("missing capture")
			}

			view := func() OpenKitchenSessionView { return hub.Snapshot(true, 0).Sessions[0] }
			record := func() *openKitchenSessionRecord {
				hub.mu.Lock()
				defer hub.mu.Unlock()
				return hub.sessions["same"]
			}

			orig := record()
			want := OpenKitchenStateBrowsing
			if tc.blockAt == 2 {
				want = OpenKitchenStateNeedsTakeover
			}
			if view().State != want || op.openKitchenGate.IsPaused() != (tc.blockAt == 2) {
				t.Fatalf("unexpected initial state=%s gate=%v", view().State, op.openKitchenGate.IsPaused())
			}
			if _, takeErr := owner("start"); takeErr != nil || !op.openKitchenGate.IsPaused() {
				t.Fatalf("first HTTP takeover start failed: %v", takeErr)
			}
			if _, resErr := owner("resume"); resErr != nil || op.openKitchenGate.IsPaused() {
				t.Fatalf("first HTTP takeover resume failed: %v", resErr)
			}
			if tc.navigate {
				if _, navErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`)); navErr != nil {
					t.Fatalf("new page navigate failed: %v", navErr)
				}
				if v := view(); v.Domain != "fresh.invalid" || v.State != OpenKitchenStateBrowsing {
					t.Fatalf("unexpected new page state: %s/%s", v.State, v.Domain)
				}
			}
			if tc.secondTakeover {
				if _, takeErr := owner("start"); takeErr != nil || !op.openKitchenGate.IsPaused() {
					t.Fatalf("second HTTP takeover start failed: %v", takeErr)
				}
			}

			before := view()
			if record() != orig {
				t.Fatal("unexpected record replacement")
			}

			close(release)
			returned := false
			for !returned && op.openKitchenGate.waiters.Load() == 0 {
				select {
				case callErr := <-done:
					if callErr != nil {
						t.Fatal(callErr)
					}
					returned = true
				case <-ctx.Done():
					t.Fatal("unexpected timeout waiting for old HTTP call")
				case <-time.After(time.Millisecond):
				}
			}

			after := view()
			paused, waiters := op.openKitchenGate.IsPaused(), op.openKitchenGate.waiters.Load()
			var secondCode int
			var secondErr error
			if tc.secondTakeover {
				secondCode, secondErr = owner("resume")
			}
			if !returned {
				select {
				case callErr := <-done:
					if callErr != nil {
						t.Fatalf("waiting old HTTP call returned error after second resume: %v", callErr)
					}
					returned = true
				case <-ctx.Done():
					t.Fatal("waiting old HTTP call did not finish after second resume")
				}
			}
			if tc.secondTakeover {
				if before.State != OpenKitchenStateUserTakingOver || after.State != before.State || !paused || secondCode != http.StatusOK || secondErr != nil || op.openKitchenGate.IsPaused() {
					t.Fatalf("%s: second HTTP takeover failed before=%s after=%s pausedBefore=%v code=%d err=%v pausedAfter=%v",
						tc.name, before.State, after.State, paused, secondCode, secondErr, op.openKitchenGate.IsPaused())
				}
			} else if paused || waiters != 0 || !returned {
				t.Fatalf("%s: unexpectedly paused after completed handback: paused=%v waiters=%d returned=%v", tc.name, paused, waiters, returned)
			}
			if tc.navigate && after.Domain != before.Domain {
				t.Fatalf("%s: new page domain lost: before=%s after=%s", tc.name, before.Domain, after.Domain)
			}
		})
	}
}

type roundNineCtxTag struct{}

func TestRoundNineTakeoverOverlapAndStaleFrameOwnership(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"direct", "rpc"} {
		for _, mode := range []string{"control", "admittedStep", "newOwner", "newPage"} {
			t.Run(path+"_"+mode, func(t *testing.T) {
				fakePW := filepath.Join(t.TempDir(), "cli.js")
				if writeErr := os.WriteFile(fakePW, []byte("// mock"), 0o600); writeErr != nil {
					t.Fatal(writeErr)
				}
				m := laneManager(t, t.TempDir())
				m.options = Options{NodePath: executable, PlaywrightEntry: fakePW, StateDirectory: t.TempDir()}
				hub := newOpenKitchenHub(m)
				m.openKitchen = hub
				defer hub.Close()
				h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
					Monitor:               noopTestMonitor{},
					CountdownTickInterval: -1,
					OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
				})
				defer h.Close()
				m.humanTakeover = h

				op := agentBrowserOp(t, m, "demo")
				op.identity.OperationID = "same"
				op.spec.ScopeID = "A"
				op.openKitchenGate = newPauseGate(10 * time.Second)
				defer op.openKitchenGate.Close()
				defer op.releaseHumanTakeover()
				op.nativeBrowser.endpoint = "mock-local"
				m.operations[op] = true
				hub.SetAutoPause(true)

				ctx, cancel := context.WithTimeout(op.ctx, 15*time.Second)
				defer cancel()

				call := op.wrap(op.browserCall)
				if path == "rpc" {
					srv, srvErr := openToolServerWithOptions(
						ctx,
						op.identity,
						[]tool{{Name: "browser_navigate"}, {Name: "browser_take_screenshot"}, {Name: "browser_snapshot"}},
						call,
						mcpproxy.LocalToolTimeout,
						op.openKitchenGate,
						nil,
					)
					if srvErr != nil {
						t.Fatal(srvErr)
					}
					defer srv.server.Close()
					var requests atomic.Uint64
					call = func(c context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
						client := &uiExecution{sequence: requests.Add(1)}
						raw, rpcErr := client.rpc(c, mcpproxy.ToolEndpoint{Name: "browser", URL: srv.url}, "tools/call", map[string]any{"name": name, "arguments": args})
						if rpcErr == nil {
							var msg struct {
								IsError bool `json:"isError"`
							}
							if json.Unmarshal(raw, &msg) != nil || msg.IsError {
								return nil, fmt.Errorf("tool error: %s", raw)
							}
						}
						return raw, rpcErr
					}
				}

				post := func(action, tag string) int {
					w := httptest.NewRecorder()
					req := httptest.NewRequestWithContext(context.WithValue(ctx, roundNineCtxTag{}, tag), http.MethodPost, "/open-kitchen/sessions/same/takeover/"+action, nil)
					m.OpenKitchenHTTPHandler().ServeHTTP(w, req)
					return w.Code
				}
				view := func() OpenKitchenSessionView { return hub.Snapshot(true, 0).Sessions[0] }
				gate := op.openKitchenGate

				entered, release := make(chan struct{}), make(chan struct{})
				front, leave := make(chan struct{}), make(chan struct{})
				hub.bringFrontFn = func(c context.Context, _ string, _ string) error {
					if c.Value(roundNineCtxTag{}) == "slowStart" {
						close(front)
						select {
						case <-leave:
						case <-c.Done():
							return c.Err()
						}
					}
					return nil
				}
				hub.captureFrameFn = func(c context.Context, _ string) (*openKitchenCapturedFrame, error) {
					f := &openKitchenCapturedFrame{Width: 200, Height: 100, Title: "current"}
					switch c.Value(roundNineCtxTag{}) {
					case "slowResume":
						f.URL = "https://old.invalid/page"
						f.Title = "old"
						close(entered)
						select {
						case <-release:
						case <-c.Done():
							return nil, c.Err()
						}
					case "new":
						f.URL = "https://fresh.invalid/page"
					}
					return f, nil
				}

				if _, navErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://old.invalid/page"}`)); navErr != nil {
					t.Fatal(navErr)
				}
				if view().State != OpenKitchenStateBrowsing || gate.IsPaused() {
					t.Fatalf("unexpected initial state=%s paused=%v", view().State, gate.IsPaused())
				}

				startDone, resumeDone, stepDone := make(chan int, 1), make(chan int, 1), make(chan error, 1)
				if mode == "admittedStep" {
					changes, unsub := hub.Subscribe()
					defer unsub()
					op.vaultScreenGuardMu.Lock()
					locked := true
					defer func() {
						if locked {
							op.vaultScreenGuardMu.Unlock()
						}
					}()
					go func() {
						_, stepErr := call(ctx, "browser_take_screenshot", json.RawMessage(`{}`))
						stepDone <- stepErr
					}()
					for {
						b := make([]byte, 512*1024)
						n := runtime.Stack(b, true)
						if strings.Contains(string(b[:n]), "(*operation).isVaultScreenshotSuppressed(") {
							break
						}
						select {
						case <-ctx.Done():
							t.Fatal("timed out waiting for screenshot preflight")
						case <-time.After(time.Millisecond):
						}
					}
					go func() { startDone <- post("start", "slowStart") }()
					select {
					case <-front:
					case <-ctx.Done():
						t.Fatal("timed out waiting for slowStart")
					}
					go func() { resumeDone <- post("resume", "slowResume") }()
					for waiting := true; waiting; {
						select {
						case s := <-changes:
							waiting = len(s.Sessions) == 0 || s.Sessions[0].State != OpenKitchenStateResuming
						case <-ctx.Done():
							t.Fatal("timed out waiting for resuming state")
						}
					}
					if !gate.IsPaused() {
						t.Fatal("gate unexpectedly open before handback finished")
					}
					op.vaultScreenGuardMu.Unlock()
					locked = false
				} else {
					if post("start", "first") != http.StatusOK {
						t.Fatal("first takeover start failed")
					}
					go func() { resumeDone <- post("resume", "slowResume") }()
				}

				select {
				case <-entered:
				case <-ctx.Done():
					t.Fatal("timed out waiting for resume frame capture")
				}

				if mode == "control" {
					if !gate.IsPaused() || view().State != OpenKitchenStateResuming {
						t.Fatalf("expected resuming+paused, got state=%s paused=%v", view().State, gate.IsPaused())
					}
					close(release)
					if code := <-resumeDone; code != http.StatusOK || gate.IsPaused() {
						t.Fatalf("control handback failed: code=%d paused=%v", code, gate.IsPaused())
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing {
						t.Fatalf("control post-handback snapshot failed: err=%v state=%s", snapErr, view().State)
					}
					return
				}

				if mode == "admittedStep" {
					// The in-flight screenshot must safely wait at the paused gate
					// rather than overwriting OpenKitchenStateResuming -> browsing!
					waitDeadline := time.Now().Add(3 * time.Second)
					for gate.waiters.Load() == 0 {
						select {
						case stepErr := <-stepDone:
							t.Fatalf("in-flight screenshot bypassed paused gate during resuming: err=%v state=%s", stepErr, view().State)
						default:
						}
						if time.Now().After(waitDeadline) {
							t.Fatalf("in-flight screenshot did not park on paused gate: state=%s paused=%v", view().State, gate.IsPaused())
						}
						time.Sleep(time.Millisecond)
					}
					if got := view().State; got != OpenKitchenStateResuming || !gate.IsPaused() {
						t.Fatalf("expected resuming+paused while screenshot parked on gate, got state=%s paused=%v", got, gate.IsPaused())
					}

					close(leave)
					if code := <-startDone; code != http.StatusOK {
						t.Fatalf("slowStart returned %d", code)
					}
					close(release)
					if code := <-resumeDone; code != http.StatusOK {
						t.Fatalf("slowResume returned %d", code)
					}
					if gate.IsPaused() {
						t.Fatal("gate remained paused after completed handback")
					}
					select {
					case stepErr := <-stepDone:
						if stepErr != nil {
							t.Fatalf("waiting screenshot failed after handback: %v", stepErr)
						}
					case <-ctx.Done():
						t.Fatal("waiting screenshot did not complete after handback")
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil {
						t.Fatalf("subsequent browser_snapshot failed: %v", snapErr)
					}
					if gate.IsPaused() || gate.waiters.Load() != 0 || view().State != OpenKitchenStateBrowsing {
						t.Fatalf("unexpected final state: state=%s paused=%v waiters=%d", view().State, gate.IsPaused(), gate.waiters.Load())
					}
					return
				}

				// newOwner & newPage: verify late handback frame does not overwrite fresh domain/title/frameSeq!
				if code := post("start", "new"); code != http.StatusOK {
					t.Fatalf("second takeover start returned %d", code)
				}
				if mode == "newPage" {
					if code := post("resume", "new"); code != http.StatusOK || gate.IsPaused() {
						t.Fatalf("second takeover resume failed: code=%d paused=%v", code, gate.IsPaused())
					}
					if _, navErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://fresh.invalid/page"}`)); navErr != nil {
						t.Fatalf("newPage navigate failed: %v", navErr)
					}
				}
				before := view()
				if before.Domain != "fresh.invalid" || before.PageTitle != "current" {
					t.Fatalf("unexpected precondition view: %+v", before)
				}

				close(release)
				if code := <-resumeDone; code != http.StatusOK {
					t.Fatalf("first resume returned %d", code)
				}
				after := view()
				if mode == "newOwner" {
					if !gate.IsPaused() {
						t.Fatal("stale first handback unlocked second takeover gate")
					}
					if code := post("resume", "new"); code != http.StatusOK || gate.IsPaused() {
						t.Fatalf("second handback failed: code=%d paused=%v", code, gate.IsPaused())
					}
				}
				if after.State != before.State || after.Domain != before.Domain || after.PageTitle != before.PageTitle || after.FrameSeq != before.FrameSeq {
					t.Fatalf("stale earlier handback frame overwrote session view: before=%s/%s/%s(seq=%d) after=%s/%s/%s(seq=%d)",
						before.State, before.Domain, before.PageTitle, before.FrameSeq,
						after.State, after.Domain, after.PageTitle, after.FrameSeq)
				}
			})
		}
	}
}

func TestRoundTenPreflightErrorPreservesTakeoverAndHandback(t *testing.T) {
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"direct", "rpc"} {
		for _, mode := range []string{"packDuring", "packAfter", "airgapDuring", "airgapAfter", "packForHandleDuring"} {
			t.Run(path+"_"+mode, func(t *testing.T) {
				if strings.HasPrefix(mode, "airgap") {
					prev := airgap.Enabled()
					_, _ = airgap.SetEnabled(true, "test", false)
					t.Cleanup(func() {
						_, _ = airgap.SetEnabled(prev, "test", false)
						networkactivity.Device.Clear("")
					})
					networkactivity.Device.Clear("")
				}

				entry := filepath.Join(t.TempDir(), "mock-cli.js")
				if writeErr := os.WriteFile(entry, []byte("// mock"), 0o600); writeErr != nil {
					t.Fatal(writeErr)
				}
				m := laneManager(t, t.TempDir())
				m.options = Options{NodePath: executable, PlaywrightEntry: entry, StateDirectory: t.TempDir()}
				hub := newOpenKitchenHub(m)
				m.openKitchen = hub
				defer hub.Close()
				h := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
					Monitor:               noopTestMonitor{},
					CountdownTickInterval: -1,
					OnStopControlTarget:   m.handleHumanTakeoverStopTarget,
				})
				defer h.Close()
				m.humanTakeover = h

				op := agentBrowserOp(t, m, "demo")
				op.identity.OperationID = "same"
				op.spec.ScopeID = "A"
				op.openKitchenGate = newPauseGate(10 * time.Second)
				defer op.openKitchenGate.Close()
				defer op.releaseHumanTakeover()
				op.nativeBrowser.endpoint = "mock-local"
				m.operations[op] = true
				hub.SetAutoPause(true)

				ctx, cancel := context.WithTimeout(op.ctx, 15*time.Second)
				defer cancel()

				call := op.wrap(op.browserCall)
				if path == "rpc" {
					srv, srvErr := openToolServerWithOptions(
						ctx,
						op.identity,
						[]tool{{Name: "browser_navigate"}, {Name: "browser_take_screenshot"}, {Name: "browser_snapshot"}},
						call,
						mcpproxy.LocalToolTimeout,
						op.openKitchenGate,
						nil,
					)
					if srvErr != nil {
						t.Fatal(srvErr)
					}
					defer srv.server.Close()
					var requests atomic.Uint64
					call = func(c context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
						client := &uiExecution{sequence: requests.Add(1)}
						raw, rpcErr := client.rpc(c, mcpproxy.ToolEndpoint{Name: "browser", URL: srv.url}, "tools/call", map[string]any{"name": name, "arguments": args})
						if rpcErr == nil {
							var msg struct {
								IsError bool `json:"isError"`
							}
							if json.Unmarshal(raw, &msg) != nil || msg.IsError {
								return nil, fmt.Errorf("tool error: %s", raw)
							}
						}
						return raw, rpcErr
					}
				}

				post := func(action, tag string) int {
					w := httptest.NewRecorder()
					req := httptest.NewRequestWithContext(context.WithValue(ctx, roundNineCtxTag{}, tag), http.MethodPost, "/open-kitchen/sessions/same/takeover/"+action, nil)
					m.OpenKitchenHTTPHandler().ServeHTTP(w, req)
					return w.Code
				}
				view := func() OpenKitchenSessionView { return hub.Snapshot(true, 0).Sessions[0] }
				gate := op.openKitchenGate

				initialURL := "https://old.invalid/page"
				if strings.HasPrefix(mode, "airgap") {
					initialURL = "http://127.0.0.1:4173/local"
				}
				entered, release := make(chan struct{}), make(chan struct{})
				front, leave := make(chan struct{}), make(chan struct{})
				hub.bringFrontFn = func(c context.Context, _ string, _ string) error {
					if c.Value(roundNineCtxTag{}) == "slowStart" {
						close(front)
						select {
						case <-leave:
						case <-c.Done():
							return c.Err()
						}
					}
					return nil
				}
				hub.captureFrameFn = func(c context.Context, _ string) (*openKitchenCapturedFrame, error) {
					f := &openKitchenCapturedFrame{Width: 200, Height: 100, Title: "current", URL: initialURL}
					switch c.Value(roundNineCtxTag{}) {
					case "slowResume":
						f.Title = "old"
						close(entered)
						select {
						case <-release:
						case <-c.Done():
							return nil, c.Err()
						}
					case "new":
						if !strings.HasPrefix(mode, "airgap") {
							f.URL = "https://fresh.invalid/page"
						}
					}
					return f, nil
				}

				if _, navErr := call(ctx, "browser_navigate", json.RawMessage(fmt.Sprintf(`{"url":%q}`, initialURL))); navErr != nil {
					t.Fatal(navErr)
				}
				if view().State != OpenKitchenStateBrowsing || gate.IsPaused() {
					t.Fatalf("unexpected initial state=%s paused=%v", view().State, gate.IsPaused())
				}

				switch mode {
				case "packAfter":
					if post("start", "first") != http.StatusOK || post("resume", "new") != http.StatusOK || gate.IsPaused() {
						t.Fatal("clean handback failed")
					}
					if renErr := os.Rename(entry, entry+".off"); renErr != nil {
						t.Fatal(renErr)
					}
					if _, stepErr := call(ctx, "browser_take_screenshot", json.RawMessage(`{}`)); stepErr == nil || view().State != OpenKitchenStatePackRequired {
						t.Fatalf("expected pack_required after clean handback, err=%v state=%s", stepErr, view().State)
					}
					if renErr := os.Rename(entry+".off", entry); renErr != nil {
						t.Fatal(renErr)
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing || gate.IsPaused() || gate.waiters.Load() != 0 {
						t.Fatalf("packAfter recovery failed: err=%v state=%s paused=%v waiters=%d", snapErr, view().State, gate.IsPaused(), gate.waiters.Load())
					}

				case "airgapAfter":
					if post("start", "first") != http.StatusOK || post("resume", "new") != http.StatusOK || gate.IsPaused() {
						t.Fatal("clean handback failed")
					}
					if _, blockErr := call(ctx, "browser_navigate", json.RawMessage(`{"url":"https://external.invalid/leak"}`)); blockErr == nil || view().State != OpenKitchenStateAirgapBlocked {
						t.Fatalf("expected airgap_blocked after clean handback, err=%v state=%s", blockErr, view().State)
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing || gate.IsPaused() || gate.waiters.Load() != 0 {
						t.Fatalf("airgapAfter recovery failed: err=%v state=%s paused=%v waiters=%d", snapErr, view().State, gate.IsPaused(), gate.waiters.Load())
					}

				case "packDuring":
					revBefore := gate.Revision()
					startDone, resumeDone, stepDone := make(chan int, 1), make(chan int, 1), make(chan error, 1)
					changes, unsub := hub.Subscribe()
					defer unsub()
					op.vaultScreenGuardMu.Lock()
					locked := true
					defer func() {
						if locked {
							op.vaultScreenGuardMu.Unlock()
						}
					}()
					go func() {
						_, stepErr := call(ctx, "browser_take_screenshot", json.RawMessage(`{}`))
						stepDone <- stepErr
					}()
					for {
						b := make([]byte, 512*1024)
						n := runtime.Stack(b, true)
						if strings.Contains(string(b[:n]), "(*operation).isVaultScreenshotSuppressed(") {
							break
						}
						select {
						case <-ctx.Done():
							t.Fatal("timed out waiting for screenshot preflight")
						case <-time.After(time.Millisecond):
						}
					}
					go func() { startDone <- post("start", "slowStart") }()
					select {
					case <-front:
					case <-ctx.Done():
						t.Fatal("timed out waiting for slowStart")
					}
					go func() { resumeDone <- post("resume", "slowResume") }()
					for waiting := true; waiting; {
						select {
						case s := <-changes:
							waiting = len(s.Sessions) == 0 || s.Sessions[0].State != OpenKitchenStateResuming
						case <-ctx.Done():
							t.Fatal("timed out waiting for resuming state")
						}
					}
					if !gate.IsPaused() {
						t.Fatal("gate unexpectedly open before handback")
					}
					if renErr := os.Rename(entry, entry+".off"); renErr != nil {
						t.Fatal(renErr)
					}
					op.vaultScreenGuardMu.Unlock()
					locked = false

					select {
					case <-entered:
					case <-ctx.Done():
						t.Fatal("timed out waiting for slowResume capture")
					}
					close(leave)
					if code := <-startDone; code != http.StatusOK {
						t.Fatalf("slowStart returned %d", code)
					}

					done := false
					for !done && gate.waiters.Load() == 0 {
						select {
						case stepErr := <-stepDone:
							if stepErr == nil {
								t.Fatal("unexpected screenshot success with pack absent")
							}
							done = true
						case <-ctx.Done():
							t.Fatal("timed out waiting for pack preflight error or gate park")
						case <-time.After(time.Millisecond):
						}
					}
					if renErr := os.Rename(entry+".off", entry); renErr != nil {
						t.Fatal(renErr)
					}
					if !m.HasManagedBrowserTools() {
						t.Fatal("managed browser tools missing after restore")
					}
					if got := view().State; got != OpenKitchenStateResuming || !gate.IsPaused() {
						t.Fatalf("preflight pack failure corrupted in-flight handback: state=%s paused=%v", got, gate.IsPaused())
					}

					close(release)
					if code := <-resumeDone; code != http.StatusOK {
						t.Fatalf("slowResume returned %d", code)
					}
					if !done {
						select {
						case <-stepDone:
						case <-time.After(time.Second):
							t.Fatal("deferred screenshot stuck after handback")
						}
					}
					if gate.IsPaused() || gate.Revision() != revBefore+1 {
						t.Fatalf("handback failed to release gate cleanly: paused=%v rev=%d wantRev=%d", gate.IsPaused(), gate.Revision(), revBefore+1)
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing || gate.IsPaused() || gate.waiters.Load() != 0 {
						t.Fatalf("post-handback browser_snapshot failed: err=%v state=%s paused=%v waiters=%d", snapErr, view().State, gate.IsPaused(), gate.waiters.Load())
					}

				case "airgapDuring":
					revBefore := gate.Revision()
					if post("start", "first") != http.StatusOK || !gate.IsPaused() {
						t.Fatal("takeover start failed")
					}
					resumeDone := make(chan int, 1)
					go func() { resumeDone <- post("resume", "slowResume") }()
					select {
					case <-entered:
					case <-ctx.Done():
						t.Fatal("timed out waiting for slowResume capture")
					}
					if blockErr := op.checkBrowserAirgap("browser_navigate", json.RawMessage(`{"url":"https://external.invalid/leak"}`)); !errors.Is(blockErr, ErrBrowserAirgapBlocked) {
						t.Fatalf("expected ErrBrowserAirgapBlocked, got %v", blockErr)
					}
					if got := view().State; got != OpenKitchenStateResuming || !gate.IsPaused() {
						t.Fatalf("airgap preflight error corrupted in-flight handback: state=%s paused=%v", got, gate.IsPaused())
					}
					close(release)
					if code := <-resumeDone; code != http.StatusOK {
						t.Fatalf("slowResume returned %d", code)
					}
					if gate.IsPaused() || gate.Revision() != revBefore+1 {
						t.Fatalf("handback failed to release gate after airgapDuring: paused=%v rev=%d wantRev=%d", gate.IsPaused(), gate.Revision(), revBefore+1)
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing || gate.IsPaused() || gate.waiters.Load() != 0 {
						t.Fatalf("post-handback loopback snapshot failed: err=%v state=%s paused=%v waiters=%d", snapErr, view().State, gate.IsPaused(), gate.waiters.Load())
					}

				case "packForHandleDuring":
					revBefore := gate.Revision()
					preTakeoverHandle := hub.RecordStepStart(op, "browser_snapshot", json.RawMessage(`{}`))
					if post("start", "first") != http.StatusOK || !gate.IsPaused() {
						t.Fatal("takeover start failed")
					}
					resumeDone := make(chan int, 1)
					go func() { resumeDone <- post("resume", "slowResume") }()
					select {
					case <-entered:
					case <-ctx.Done():
						t.Fatal("timed out waiting for slowResume capture")
					}
					hub.RecordPackRequiredForHandle(preTakeoverHandle)
					if got := view().State; got != OpenKitchenStateResuming || !gate.IsPaused() {
						t.Fatalf("RecordPackRequiredForHandle corrupted in-flight handback: state=%s paused=%v", got, gate.IsPaused())
					}
					close(release)
					if code := <-resumeDone; code != http.StatusOK {
						t.Fatalf("slowResume returned %d", code)
					}
					if gate.IsPaused() || gate.Revision() != revBefore+1 {
						t.Fatalf("handback failed to release gate after packForHandleDuring: paused=%v rev=%d wantRev=%d", gate.IsPaused(), gate.Revision(), revBefore+1)
					}
					// Stale pre-takeover handle must also stay ignored after handback opens the gate.
					hub.RecordPackRequiredForHandle(preTakeoverHandle)
					if got := view().State; got != OpenKitchenStateResuming {
						t.Fatalf("stale pre-takeover handle corrupted post-handback state: got %s, want resuming", got)
					}
					if _, snapErr := call(ctx, "browser_snapshot", json.RawMessage(`{}`)); snapErr != nil || view().State != OpenKitchenStateBrowsing || gate.IsPaused() || gate.waiters.Load() != 0 {
						t.Fatalf("post-handback snapshot failed: err=%v state=%s paused=%v waiters=%d", snapErr, view().State, gate.IsPaused(), gate.waiters.Load())
					}
				}
			})
		}
	}
}
