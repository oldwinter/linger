// Cross-platform unit tests for unified Watch PiP policy sync and throttled
// CUA PiP feed (3 fps cap, 1200ms input yield, 4s watchdog, privacy masking,
// Take Over, and emergency Stop).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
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

func TestCuaPipWindowSwitchDropsCachedAndLateFrames(t *testing.T) {
	m, clockMu, now := newCrossPlatformTestManager(t)
	op := &operation{manager: m, label: "synthetic-switch"}
	c := m.cuaPip
	c.RecordWindow(op, 101, "example.first", "First", 1)
	if !c.PublishOpportunisticFrame(op, testCuaPipFrame, 800, 600) {
		t.Fatal("expected initial frame")
	}
	clockMu.Lock()
	*now = now.Add(time.Second)
	clockMu.Unlock()
	id := cuaPipSessionIDForOp(op)
	// Simulate one in-flight capture without scheduling a real capture loop.
	c.mu.Lock()
	c.sessions[id].watching = true
	c.mu.Unlock()
	c.captureAndPublish(t.Context(), id, op, 101, 1, func(context.Context, *operation, int, uint32) (*openKitchenCapturedFrame, error) {
		c.RecordWindow(op, 202, "example.second", "Second", 2)
		if view := c.SessionViews(true, 0)[0]; view.FrameDataURL != "" || view.FrameWidth != 0 || view.FrameSeq <= 1 {
			t.Error("the prior window frame survived a target switch")
		}
		return &openKitchenCapturedFrame{DataURL: testCuaPipFrame, Width: 800, Height: 600}, nil
	})
	view := c.SessionViews(true, 0)[0]
	if view.FrameDataURL != "" || view.AppName != "Second" || view.StepSummary != describeCuaStep("cua_control", "Second") {
		t.Fatal("late capture or stale status replaced the new target")
	}
}

func TestCuaPipPIDSwitchInvalidatesPendingCapture(t *testing.T) {
	m, _, _ := newCrossPlatformTestManager(t)
	c := m.cuaPip
	op := &operation{manager: m, label: "synthetic-process-switch"}
	c.RecordWindow(op, 101, "example.first", "First", 1)
	pending, ok := c.BeginOpportunisticCapture(op)
	if !ok {
		t.Fatal("expected first target to be available")
	}
	c.RecordWindow(op, 202, "example.second", "Second", 1)
	if c.PublishOpportunisticFrameWithToken(pending, testCuaPipFrame, 800, 600) {
		t.Fatal("old process published a frame after its window ID was reused")
	}
	if !c.PublishOpportunisticFrame(op, testCuaPipFrame, 640, 480) {
		t.Fatal("expected fresh frame from the replacement process")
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

func TestCuaPipFrameSizeHardCapBoundaryAndDownscale(t *testing.T) {
	m, clockMu, now := newCrossPlatformTestManager(t)
	op := &operation{manager: m, label: "cua-task-cap"}
	m.recordComputerUseWindow(op, 804, "com.example.Viewer", "Viewer", 9004)
	sessionID := cuaPipSessionIDForOp(op)

	// Exact 192 KiB decoded boundary must be accepted across PublishOpportunisticFrame
	// and extractCapturedFrameFromToolResult.
	exactBytes := bytes.Repeat([]byte{0x41}, cuaPipMaxFrameBytes)
	exactB64 := base64.StdEncoding.EncodeToString(exactBytes)
	exactURL := "data:image/jpeg;base64," + exactB64
	if got, ok := sanitizeCuaPipFrameDataURL(exactURL); !ok || got != exactURL {
		t.Fatalf("expected exact 192 KiB data URL to be accepted (len=%d)", len(exactURL))
	}
	if !m.cuaPip.PublishOpportunisticFrame(op, exactURL, 1280, 800) {
		t.Fatal("PublishOpportunisticFrame must accept exact 192 KiB frame")
	}

	// 1 byte over 192 KiB must be rejected without advancing frameSeq or storing pixels.
	clockMu.Lock()
	*now = now.Add(400 * time.Millisecond)
	clockMu.Unlock()
	overBytes := bytes.Repeat([]byte{0x42}, cuaPipMaxFrameBytes+1)
	overB64 := base64.StdEncoding.EncodeToString(overBytes)
	overURL := "data:image/jpeg;base64," + overB64
	if _, ok := sanitizeCuaPipFrameDataURL(overURL); ok {
		t.Fatal("sanitizeCuaPipFrameDataURL must reject 192 KiB + 1 byte frame")
	}
	if m.cuaPip.PublishOpportunisticFrame(op, overURL, 1280, 800) {
		t.Fatal("PublishOpportunisticFrame must reject oversized frame")
	}
	snap := m.openKitchen.Snapshot(true, 0)
	if len(snap.Sessions) != 1 || snap.Sessions[0].FrameSeq != 1 || snap.Sessions[0].FrameDataURL != exactURL {
		t.Fatalf("oversized opportunistic frame must not mutate stored frame: seq=%d len=%d",
			snap.Sessions[0].FrameSeq, len(snap.Sessions[0].FrameDataURL))
	}

	// PNG prefix is shorter than JPEG prefix; payload exceeding base64 cap must still be rejected.
	pngOverByOne := "data:image/png;base64," + strings.Repeat("A", cuaPipMaxFrameBase64Len+1)
	if _, ok := sanitizeCuaPipFrameDataURL(pngOverByOne); ok {
		t.Fatal("sanitizeCuaPipFrameDataURL must reject PNG exceeding base64 cap")
	}

	// captureAndPublish must drop an oversized frame returned by captureFn.
	clockMu.Lock()
	*now = now.Add(400 * time.Millisecond)
	clockMu.Unlock()
	if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
		t.Fatalf("SetWatching(true): %v", err)
	}
	defer func() { _, _ = m.openKitchen.SetWatching(sessionID, false) }()
	m.cuaPip.captureAndPublish(context.Background(), sessionID, op, 804, 9004, func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
		return &openKitchenCapturedFrame{
			DataURL: overURL,
			Width:   3840,
			Height:  2160,
		}, nil
	})
	snapAfterCapture := m.openKitchen.Snapshot(true, 0)
	if snapAfterCapture.Sessions[0].FrameSeq != 1 || snapAfterCapture.Sessions[0].FrameDataURL != exactURL {
		t.Fatalf("captureAndPublish must drop oversized frame, got seq=%d", snapAfterCapture.Sessions[0].FrameSeq)
	}

	// extractCapturedFrameFromToolResult rejects undecodable oversized payloads.
	rawOversized, err := json.Marshal(map[string]any{
		"content": []map[string]any{
			{"type": "image", "mimeType": "image/jpeg", "data": overB64},
		},
		"structuredContent": map[string]any{
			"screenshot_width":  1920,
			"screenshot_height": 1080,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := extractCapturedFrameFromToolResult(rawOversized); err == nil {
		t.Fatal("extractCapturedFrameFromToolResult must reject undecodable oversized payload")
	}

	// extractCapturedFrameFromToolResult accepts exact-limit raw payloads.
	rawExact, err := json.Marshal(map[string]any{
		"content": []map[string]any{
			{"type": "image", "mimeType": "image/jpeg", "data": exactB64},
		},
		"structuredContent": map[string]any{
			"screenshot_width":  1280,
			"screenshot_height": 800,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	gotExact, err := extractCapturedFrameFromToolResult(rawExact)
	if err != nil || gotExact == nil || gotExact.DataURL != exactURL {
		t.Fatalf("extractCapturedFrameFromToolResult exact boundary failed: got=%+v err=%v", gotExact, err)
	}

	// extractCapturedFrameFromToolResult downscales/re-encodes a real oversized
	// noisy PNG (> 192 KiB even after quality-72 JPEG) into <= 192 KiB JPEG.
	noisy := image.NewRGBA(image.Rect(0, 0, 1400, 900))
	var state uint32 = 0x12345678
	for y := 0; y < 900; y++ {
		for x := 0; x < 1400; x++ {
			state = state*1664525 + 1013904223
			noisy.SetRGBA(x, y, color.RGBA{
				R: uint8(state >> 24),
				G: uint8(state >> 16),
				B: uint8(state >> 8),
				A: 255,
			})
		}
	}
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, noisy); err != nil {
		t.Fatal(err)
	}
	if pngBuf.Len() <= cuaPipMaxFrameBytes {
		t.Fatalf("test fixture PNG must exceed %d bytes, got %d", cuaPipMaxFrameBytes, pngBuf.Len())
	}
	rawNoisy, err := json.Marshal(map[string]any{
		"content": []map[string]any{
			{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString(pngBuf.Bytes())},
		},
		"structuredContent": map[string]any{
			"screenshot_width":  1400,
			"screenshot_height": 900,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	gotBounded, err := extractCapturedFrameFromToolResult(rawNoisy)
	if err != nil || gotBounded == nil {
		t.Fatalf("expected oversized real PNG to be downscaled within 192 KiB, err=%v", err)
	}
	if _, ok := sanitizeCuaPipFrameDataURL(gotBounded.DataURL); !ok {
		t.Fatalf("re-encoded frame must satisfy sanitizeCuaPipFrameDataURL, len=%d", len(gotBounded.DataURL))
	}
}

func TestCuaPipInFlightCaptureDroppedAcrossQuickSuppressionCycles(t *testing.T) {
	const (
		preToggleFrame  = "data:image/jpeg;base64,PRELOCKAAAAAAAAAAAAAAAAA=="
		postToggleFrame = "data:image/jpeg;base64,POSTUNLOCKBBBBBBBBBBBBBB=="
	)

	t.Run("lock_then_quick_unlock_drops_in_flight_capture_and_keeps_seq", func(t *testing.T) {
		m, clockMu, now := newCrossPlatformTestManager(t)
		// Keep background watchLoop inert while we drive deterministic in-flight captures.
		m.cuaPip.captureFrameFn = func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
			return nil, context.DeadlineExceeded
		}

		op := &operation{manager: m, label: "cua-race-lock"}
		m.recordComputerUseWindow(op, 811, "com.example.App", "App", 9101)
		sessionID := cuaPipSessionIDForOp(op)
		if !m.cuaPip.PublishOpportunisticFrame(op, testCuaPipFrame, 1280, 800) {
			t.Fatal("initial opportunistic frame should succeed")
		}
		if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
			t.Fatalf("SetWatching(true): %v", err)
		}
		defer func() { _, _ = m.openKitchen.SetWatching(sessionID, false) }()

		clockMu.Lock()
		*now = now.Add(400 * time.Millisecond)
		clockMu.Unlock()

		captureStarted := make(chan struct{})
		releaseCapture := make(chan struct{})
		captureDone := make(chan struct{})
		go func() {
			defer close(captureDone)
			m.cuaPip.captureAndPublish(context.Background(), sessionID, op, 811, 9101, func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
				close(captureStarted)
				<-releaseCapture
				return &openKitchenCapturedFrame{
					DataURL: preToggleFrame,
					Width:   1280,
					Height:  800,
				}, nil
			})
		}()

		<-captureStarted
		locked := true
		unlocked := false
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &locked})
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &unlocked})
		close(releaseCapture)
		<-captureDone

		snap := m.openKitchen.Snapshot(true, 0)
		if len(snap.Sessions) != 1 {
			t.Fatalf("expected 1 session, got %d", len(snap.Sessions))
		}
		if snap.Sessions[0].FrameDataURL != "" || snap.Sessions[0].FrameSeq != 1 {
			t.Fatalf("in-flight pre-lock frame must be dropped without advancing frameSeq, got seq=%d url=%q",
				snap.Sessions[0].FrameSeq, snap.Sessions[0].FrameDataURL)
		}

		// A fresh capture started AFTER unlock must be accepted normally.
		clockMu.Lock()
		*now = now.Add(400 * time.Millisecond)
		clockMu.Unlock()
		m.cuaPip.captureAndPublish(context.Background(), sessionID, op, 811, 9101, func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
			return &openKitchenCapturedFrame{
				DataURL: postToggleFrame,
				Width:   1280,
				Height:  800,
			}, nil
		})
		snapAfter := m.openKitchen.Snapshot(true, 0)
		if snapAfter.Sessions[0].FrameSeq != 2 || snapAfter.Sessions[0].FrameDataURL != postToggleFrame {
			t.Fatalf("expected fresh post-unlock frame to succeed, got seq=%d url=%q",
				snapAfter.Sessions[0].FrameSeq, snapAfter.Sessions[0].FrameDataURL)
		}
	})

	t.Run("watch_loop_in_flight_capture_dropped_on_quick_lock_unlock", func(t *testing.T) {
		m, clockMu, now := newCrossPlatformTestManager(t)

		captureStarted := make(chan struct{})
		releaseCapture := make(chan struct{})
		allowNextCapture := make(chan struct{})
		var calls atomic.Int32
		m.cuaPip.captureFrameFn = func(ctx context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
			if calls.Add(1) == 1 {
				close(captureStarted)
				<-releaseCapture
				return &openKitchenCapturedFrame{
					DataURL: preToggleFrame,
					Width:   1280,
					Height:  800,
				}, nil
			}
			select {
			case <-allowNextCapture:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			return &openKitchenCapturedFrame{
				DataURL: postToggleFrame,
				Width:   1280,
				Height:  800,
			}, nil
		}

		op := &operation{manager: m, label: "cua-race-watchloop"}
		m.recordComputerUseWindow(op, 812, "com.example.App", "App", 9102)
		sessionID := cuaPipSessionIDForOp(op)
		if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
			t.Fatalf("SetWatching(true): %v", err)
		}
		defer func() {
			close(allowNextCapture)
			_, _ = m.openKitchen.SetWatching(sessionID, false)
		}()

		select {
		case <-captureStarted:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for watchLoop capture to start")
		}

		locked := true
		unlocked := false
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &locked})
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &unlocked})
		close(releaseCapture)

		// Wait until watchLoop advances to the next tick and enters call 2,
		// proving call 1 has completely finished its commit attempt.
		clockMu.Lock()
		*now = now.Add(400 * time.Millisecond)
		clockMu.Unlock()
		deadline := time.Now().Add(2 * time.Second)
		for calls.Load() < 2 && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if calls.Load() < 2 {
			t.Fatal("timed out waiting for watchLoop to move past discarded capture")
		}

		snap := m.openKitchen.Snapshot(true, 0)
		if snap.Sessions[0].FrameDataURL != "" || snap.Sessions[0].FrameSeq != 0 {
			t.Fatalf("watchLoop pre-lock capture must be discarded, got seq=%d url=%q",
				snap.Sessions[0].FrameSeq, snap.Sessions[0].FrameDataURL)
		}
	})

	t.Run("airgap_vault_and_opportunistic_quick_toggle_drop_stale_captures", func(t *testing.T) {
		m, clockMu, now := newCrossPlatformTestManager(t)
		m.cuaPip.captureFrameFn = func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
			return nil, context.DeadlineExceeded
		}

		op := &operation{manager: m, label: "cua-race-airgap"}
		m.recordComputerUseWindow(op, 813, "com.example.App", "App", 9103)
		sessionID := cuaPipSessionIDForOp(op)
		if _, err := m.openKitchen.SetWatching(sessionID, true); err != nil {
			t.Fatalf("SetWatching(true): %v", err)
		}
		defer func() { _, _ = m.openKitchen.SetWatching(sessionID, false) }()

		// 1. Airgap on -> off while captureAndPublish is in flight.
		airgapStarted := make(chan struct{})
		airgapRelease := make(chan struct{})
		airgapDone := make(chan struct{})
		go func() {
			defer close(airgapDone)
			m.cuaPip.captureAndPublish(context.Background(), sessionID, op, 813, 9103, func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
				close(airgapStarted)
				<-airgapRelease
				return &openKitchenCapturedFrame{DataURL: preToggleFrame, Width: 1280, Height: 800}, nil
			})
		}()
		<-airgapStarted
		m.cuaPip.SetDaemonAirgapPaused(true)
		m.cuaPip.SetDaemonAirgapPaused(false)
		close(airgapRelease)
		<-airgapDone

		snapAirgap := m.openKitchen.Snapshot(true, 0)
		if snapAirgap.Sessions[0].FrameDataURL != "" || snapAirgap.Sessions[0].FrameSeq != 0 {
			t.Fatalf("in-flight pre-airgap capture must be dropped, got seq=%d url=%q",
				snapAirgap.Sessions[0].FrameSeq, snapAirgap.Sessions[0].FrameDataURL)
		}

		// 2. Vault fill on -> off while captureAndPublish is in flight.
		vaultStarted := make(chan struct{})
		vaultRelease := make(chan struct{})
		vaultDone := make(chan struct{})
		go func() {
			defer close(vaultDone)
			m.cuaPip.captureAndPublish(context.Background(), sessionID, op, 813, 9103, func(_ context.Context, _ *operation, _ int, _ uint32) (*openKitchenCapturedFrame, error) {
				close(vaultStarted)
				<-vaultRelease
				return &openKitchenCapturedFrame{DataURL: preToggleFrame, Width: 1280, Height: 800}, nil
			})
		}()
		<-vaultStarted
		m.cuaPip.SetDaemonVaultFillActive(true)
		m.cuaPip.SetDaemonVaultFillActive(false)
		close(vaultRelease)
		<-vaultDone

		snapVault := m.openKitchen.Snapshot(true, 0)
		if snapVault.Sessions[0].FrameDataURL != "" || snapVault.Sessions[0].FrameSeq != 0 {
			t.Fatalf("in-flight pre-vault capture must be dropped, got seq=%d url=%q",
				snapVault.Sessions[0].FrameSeq, snapVault.Sessions[0].FrameDataURL)
		}

		// 3. Opportunistic capture token invalidated by quick lock -> unlock and airgap on -> off.
		tokLock, ok := m.cuaPip.BeginOpportunisticCapture(op)
		if !ok {
			t.Fatal("BeginOpportunisticCapture should succeed while unsuppressed")
		}
		locked := true
		unlocked := false
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &locked})
		m.cuaPip.ApplyPolicyPatch(WatchPipPolicyPatch{Locked: &unlocked})
		if m.cuaPip.PublishOpportunisticFrameWithToken(tokLock, preToggleFrame, 1280, 800) {
			t.Fatal("stale opportunistic token must be rejected after lock/unlock cycle")
		}

		tokAirgap, ok := m.cuaPip.BeginOpportunisticCapture(op)
		if !ok {
			t.Fatal("BeginOpportunisticCapture should succeed after unlock")
		}
		m.cuaPip.SetDaemonAirgapPaused(true)
		m.cuaPip.SetDaemonAirgapPaused(false)
		if m.cuaPip.PublishOpportunisticFrameWithToken(tokAirgap, preToggleFrame, 1280, 800) {
			t.Fatal("stale opportunistic token must be rejected after airgap cycle")
		}
		snapStale := m.openKitchen.Snapshot(true, 0)
		if snapStale.Sessions[0].FrameDataURL != "" || snapStale.Sessions[0].FrameSeq != 0 {
			t.Fatalf("stale opportunistic publishes must not mutate session, got seq=%d url=%q",
				snapStale.Sessions[0].FrameSeq, snapStale.Sessions[0].FrameDataURL)
		}

		// Fresh post-toggle opportunistic token commits cleanly.
		clockMu.Lock()
		*now = now.Add(400 * time.Millisecond)
		clockMu.Unlock()
		tokFresh, ok := m.cuaPip.BeginOpportunisticCapture(op)
		if !ok || !m.cuaPip.PublishOpportunisticFrameWithToken(tokFresh, postToggleFrame, 1280, 800) {
			t.Fatal("fresh opportunistic capture token after suppression clears must succeed")
		}
		snapFresh := m.openKitchen.Snapshot(true, 0)
		if snapFresh.Sessions[0].FrameSeq != 1 || snapFresh.Sessions[0].FrameDataURL != postToggleFrame {
			t.Fatalf("expected fresh opportunistic frame seq=1, got seq=%d url=%q",
				snapFresh.Sessions[0].FrameSeq, snapFresh.Sessions[0].FrameDataURL)
		}
	})
}
