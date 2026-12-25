// Cross-platform unit tests for unified Watch PiP policy sync and throttled
// CUA PiP feed (3 fps cap, 1200ms input yield, 4s watchdog, privacy masking,
// Take Over, and emergency Stop).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testCuaPipFrame = "data:image/jpeg;base64,AAAAAAAAAAAAAAAAAAAAAA=="

func newCrossPlatformTestManager(t *testing.T) (*Manager, *sync.Mutex, *time.Time) {
	t.Helper()
	m, err := New(Options{StateDirectory: t.TempDir()})
	if err != nil {
		t.Fatalf("new manager: %v", err)
	}
	t.Cleanup(func() { _ = m.Close() })

	var clockMu sync.Mutex
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	m.cuaPip.nowFn = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	notNative := false
	m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{NativePipCapable: &notNative})
	return m, &clockMu, &now
}

func TestCuaPipCrossPlatform3FPSCapAndZeroIdleLease(t *testing.T) {
	m, clockMu, now := newCrossPlatformTestManager(t)

	var captures atomic.Int32
	m.cuaPip.captureFrameFn = func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
		captures.Add(1)
		return &openKitchenCapturedFrame{
			DataURL: testCuaPipFrame,
			Width:   1280,
			Height:  800,
		}, nil
	}

	op := &operation{
		manager:   m,
		label:     "cua-task-1",
		pauseGate: newPauseGate(5 * time.Second),
	}
	m.recordComputerUseWindow(op, 501, "com.example.Notes", "Notes", 9001)

	// Zero-idle guarantee: no captures run before SetWatching(true).
	time.Sleep(50 * time.Millisecond)
	if got := captures.Load(); got != 0 {
		t.Fatalf("expected 0 captures while unwatched, got %d", got)
	}

	snap := m.openKitchen.Snapshot(true, 0)
	if len(snap.Sessions) != 1 {
		t.Fatalf("expected 1 CUA watch session, got %d", len(snap.Sessions))
	}
	if snap.Sessions[0].SourceKind != "cua" || snap.Sessions[0].AppName != "Notes" {
		t.Fatalf("unexpected CUA session metadata: %+v", snap.Sessions[0])
	}
	sessionID := snap.Sessions[0].SessionID

	// Publish opportunistic frames faster than 3 fps (334ms): second must be throttled.
	if ok := m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 1280, 800); !ok {
		t.Fatal("first opportunistic frame should be accepted")
	}
	clockMu.Lock()
	*now = now.Add(150 * time.Millisecond)
	clockMu.Unlock()
	if ok := m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 1280, 800); ok {
		t.Fatal("frame within 334ms 3fps floor must be throttled")
	}
	clockMu.Lock()
	*now = now.Add(250 * time.Millisecond) // total 400ms >= 334ms
	clockMu.Unlock()
	if ok := m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 1280, 800); !ok {
		t.Fatal("frame after >= 334ms should be accepted")
	}

	// Acquire watch lease and release it cleanly.
	if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
		t.Fatalf("SetWatching(true): %v", err)
	}
	clockMu.Lock()
	*now = now.Add(400 * time.Millisecond)
	clockMu.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	for captures.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if captures.Load() == 0 {
		t.Fatal("expected at least 1 throttled capture while watching")
	}
	if _, err := m.openKitchen.SetWatching(sessionID, false); err != nil {
		t.Fatalf("SetWatching(false): %v", err)
	}
}

func TestCuaPipInputYield1200msAndWatchdog4s(t *testing.T) {
	m, clockMu, now := newCrossPlatformTestManager(t)

	var captures atomic.Int32
	m.cuaPip.captureFrameFn = func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
		captures.Add(1)
		return nil, context.DeadlineExceeded
	}

	op := &operation{manager: m, label: "cua-task-yield"}
	m.recordComputerUseWindow(op, 602, "com.example.Editor", "Editor", 9002)
	sessionID := cuaPipSessionIDForOp(op)

	if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
		t.Fatalf("SetWatching: %v", err)
	}
	defer func() { _, _ = m.openKitchen.SetWatching(sessionID, false) }()

	// Record keyboard/mouse input activity -> engages 1200ms yield pause.
	m.cuaPip.NoteInputActivity(op, "type_text")
	snap := m.openKitchen.Snapshot(true, 0)
	if len(snap.Sessions) != 1 || snap.Sessions[0].FeedStatus != "input_yield" || snap.Sessions[0].InputYieldUntil == "" {
		t.Fatalf("expected input_yield status with InputYieldUntil, got %+v", snap.Sessions)
	}
	if snap.Sessions[0].FeedDegraded {
		t.Fatal("feed must not be degraded during 1200ms input yield")
	}

	// Still yielding at +1000ms.
	clockMu.Lock()
	*now = now.Add(1000 * time.Millisecond)
	clockMu.Unlock()
	snapMid := m.openKitchen.Snapshot(true, 0)
	if snapMid.Sessions[0].FeedStatus != "input_yield" {
		t.Fatalf("expected input_yield at +1000ms, got %q", snapMid.Sessions[0].FeedStatus)
	}

	// Advance past 1200ms yield and past 4s watchdog with no frame delivered.
	clockMu.Lock()
	*now = now.Add(4200 * time.Millisecond)
	clockMu.Unlock()
	snapDegraded := m.openKitchen.Snapshot(true, 0)
	if !snapDegraded.Sessions[0].FeedDegraded || snapDegraded.Sessions[0].FeedStatus != "watchdog_timeout" {
		t.Fatalf("expected watchdog_timeout degradation after 4s, got degraded=%v status=%q",
			snapDegraded.Sessions[0].FeedDegraded, snapDegraded.Sessions[0].FeedStatus)
	}

	// Fresh frame immediately clears watchdog degradation.
	if ok := m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 1280, 800); !ok {
		t.Fatal("expected recovery frame to be accepted")
	}
	snapRecovered := m.openKitchen.Snapshot(true, 0)
	if snapRecovered.Sessions[0].FeedDegraded || snapRecovered.Sessions[0].FeedStatus != "live" {
		t.Fatalf("expected live status after recovery frame, got degraded=%v status=%q",
			snapRecovered.Sessions[0].FeedDegraded, snapRecovered.Sessions[0].FeedStatus)
	}
}

func TestCuaPipTakeoverStopAndPrivacyWipe(t *testing.T) {
	m, _, _ := newCrossPlatformTestManager(t)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	op := &operation{
		manager:   m,
		label:     "cua-task-ctrl",
		ctx:       ctx,
		cancel:    cancel,
		pauseGate: newPauseGate(5 * time.Second),
	}
	m.recordComputerUseWindow(op, 703, "com.example.App", "Calc", 9003)
	sessionID := cuaPipSessionIDForOp(op)
	m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 800, 600)

	// Vault fill / lock immediately wipes frame_data_url from snapshot.
	m.cuaPip.SetDaemonVaultFillActive(true)
	snapVault := m.openKitchen.Snapshot(true, 0)
	if snapVault.Sessions[0].FrameDataURL != "" || !snapVault.Sessions[0].VaultFillActive {
		t.Fatalf("expected vault fill to wipe frame and mark VaultFillActive, got %+v", snapVault.Sessions[0])
	}
	m.cuaPip.SetDaemonVaultFillActive(false)

	// Take Over pauses pauseGate; ResumeTakeover unpauses it.
	if _, err := m.openKitchen.StartTakeover(context.Background(), sessionID); err != nil {
		t.Fatalf("StartTakeover: %v", err)
	}
	if !op.pauseGate.IsPaused() {
		t.Fatal("expected CUA pauseGate to be paused during Take Over")
	}
	if _, err := m.openKitchen.ResumeTakeover(context.Background(), sessionID); err != nil {
		t.Fatalf("ResumeTakeover: %v", err)
	}
	if op.pauseGate.IsPaused() {
		t.Fatal("expected CUA pauseGate to unpause after ResumeTakeover")
	}

	// Emergency Stop immediately cancels the operation and removes the CUA session.
	if _, err := m.openKitchen.StopSession(context.Background(), sessionID); err != nil {
		t.Fatalf("StopSession: %v", err)
	}
	if ctx.Err() == nil {
		t.Fatal("expected StopSession to cancel CUA operation context")
	}
	snapAfterStop := m.openKitchen.Snapshot(true, 0)
	if len(snapAfterStop.Sessions) != 0 {
		t.Fatalf("expected 0 sessions after StopSession, got %d", len(snapAfterStop.Sessions))
	}
}

func TestOpenKitchenWatchPipPolicyHTTPEndpoint(t *testing.T) {
	m, _, _ := newCrossPlatformTestManager(t)
	handler := m.OpenKitchenHTTPHandler()

	body := `{"auto_show":false,"always_on_top":false,"hide_in_fullscreen":true,"content_protection":true,"locked":true,"privacy_veil":true,"privacy_reason":"vault_fill","avoid_rect":{"x":1000,"y":600,"width":380,"height":250}}`
	req := httptest.NewRequest(http.MethodPut, "/open-kitchen/watch-pip/policy", bytes.NewBufferString(body))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT /watch-pip/policy status = %d, body = %s", rec.Code, rec.Body.String())
	}

	var resp struct {
		OK   bool `json:"ok"`
		Data struct {
			Policy WatchPipPolicy `json:"policy"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || !resp.OK {
		t.Fatalf("decode policy response: err=%v body=%s", err, rec.Body.String())
	}
	p := resp.Data.Policy
	if p.AutoShow || p.AlwaysOnTop || !p.HideInFullscreen || !p.ContentProtection || !p.Locked || !p.PrivacyVeil || p.AvoidRect == nil || p.AvoidRect.X != 1000 {
		t.Fatalf("unexpected merged policy: %+v", p)
	}

	// Clear avoid rect via watch_pip_visible=false.
	reqClear := httptest.NewRequest(http.MethodPut, "/open-kitchen/watch-pip/policy", bytes.NewBufferString(`{"locked":false,"privacy_veil":false,"watch_pip_visible":false}`))
	recClear := httptest.NewRecorder()
	handler.ServeHTTP(recClear, reqClear)
	if recClear.Code != http.StatusOK {
		t.Fatalf("clear PUT status = %d", recClear.Code)
	}
	eff := m.cuaPip.EffectivePolicy()
	if eff.Locked || eff.AvoidRect != nil {
		t.Fatalf("expected locked=false and AvoidRect=nil, got %+v", eff)
	}

	// Reject unknown fields cleanly.
	reqBad := httptest.NewRequest(http.MethodPut, "/open-kitchen/watch-pip/policy", bytes.NewBufferString(`{"unknown_field":true}`))
	recBad := httptest.NewRecorder()
	handler.ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on unknown field, got %d", recBad.Code)
	}
}
