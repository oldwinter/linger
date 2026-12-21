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
		Store:                 uiruntime.NewHumanTakeoverPrefsStore(dir + "/cua-human-takeover-prefs.json"),
		Monitor:               noopTestMonitor{},
		CountdownTickInterval: -1,
		OnStopControl:         m.handleHumanTakeoverStop,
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
	select {
	case snap := <-subCh:
		if snap.HumanTakeover == nil || !snap.HumanTakeover.Paused || snap.HumanTakeover.Status != uiruntime.HumanTakeoverStatusPausedCountdown {
			t.Fatalf("expected paused_countdown SSE snapshot, got %+v", snap.HumanTakeover)
		}
		if snap.HumanTakeover.ResumeDelayMs != 5000 {
			t.Fatalf("expected resume_delay_ms=5000, got %d", snap.HumanTakeover.ResumeDelayMs)
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for paused SSE broadcast")
	}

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
