package uiruntime

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeMonoTimer struct {
	clock    *fakeMonoClock
	mu       sync.Mutex
	deadline time.Duration
	ch       chan time.Time
	stopped  bool
	fired    bool
}

func (t *fakeMonoTimer) C() <-chan time.Time { return t.ch }

func (t *fakeMonoTimer) Stop() bool {
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	t.mu.Lock()
	defer t.mu.Unlock()
	wasActive := !t.stopped && !t.fired
	t.stopped = true
	return wasActive
}

func (t *fakeMonoTimer) Reset(d time.Duration) bool {
	if d < 0 {
		d = 0
	}
	t.clock.mu.Lock()
	defer t.clock.mu.Unlock()
	t.mu.Lock()
	defer t.mu.Unlock()
	wasActive := !t.stopped && !t.fired
	t.stopped = false
	t.fired = false
	t.deadline = t.clock.mono + d
	if t.deadline <= t.clock.mono {
		t.fired = true
		select {
		case t.ch <- t.clock.wall:
		default:
		}
	}
	return wasActive
}

type fakeMonoClock struct {
	mu           sync.Mutex
	mono         time.Duration
	wall         time.Time
	timers       []*fakeMonoTimer
	onTimerArmed chan time.Duration
}

func newFakeMonoClock() *fakeMonoClock {
	return &fakeMonoClock{
		wall:         time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC),
		onTimerArmed: make(chan time.Duration, 64),
	}
}

func (c *fakeMonoClock) NowMono() time.Duration {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.mono
}

func (c *fakeMonoClock) NowWall() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.wall
}

func (c *fakeMonoClock) JumpWall(delta time.Duration) {
	c.mu.Lock()
	c.wall = c.wall.Add(delta)
	c.mu.Unlock()
}

func (c *fakeMonoClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.mono += d
	c.wall = c.wall.Add(d)
	nowMono := c.mono
	nowWall := c.wall
	var toFire []*fakeMonoTimer
	for _, tm := range c.timers {
		tm.mu.Lock()
		if !tm.stopped && !tm.fired && nowMono >= tm.deadline {
			tm.fired = true
			toFire = append(toFire, tm)
		}
		tm.mu.Unlock()
	}
	c.mu.Unlock()

	for _, tm := range toFire {
		select {
		case tm.ch <- nowWall:
		default:
		}
	}
}

func (c *fakeMonoClock) NewTimer(d time.Duration) MonotonicTimer {
	if d < 0 {
		d = 0
	}
	c.mu.Lock()
	tm := &fakeMonoTimer{
		clock:    c,
		deadline: c.mono + d,
		ch:       make(chan time.Time, 1),
	}
	if d == 0 {
		tm.fired = true
		tm.ch <- c.wall
	}
	c.timers = append(c.timers, tm)
	c.mu.Unlock()

	select {
	case c.onTimerArmed <- d:
	default:
	}
	return tm
}

func (c *fakeMonoClock) WaitForActiveTimerAt(t *testing.T, deadline time.Duration) {
	t.Helper()
	waitUntil := time.Now().Add(2 * time.Second)
	for {
		c.mu.Lock()
		armed := false
		for _, tm := range c.timers {
			tm.mu.Lock()
			if !tm.stopped && !tm.fired && tm.deadline == deadline {
				armed = true
			}
			tm.mu.Unlock()
			if armed {
				break
			}
		}
		c.mu.Unlock()
		if armed {
			return
		}
		if time.Now().After(waitUntil) {
			t.Fatalf("timed out waiting for active timer at deadline %v", deadline)
		}
		select {
		case <-c.onTimerArmed:
		case <-time.After(time.Millisecond):
		}
	}
}

func (c *fakeMonoClock) WaitForNoActiveTimers(t *testing.T) {
	t.Helper()
	waitUntil := time.Now().Add(2 * time.Second)
	for {
		c.mu.Lock()
		active := 0
		for _, tm := range c.timers {
			tm.mu.Lock()
			if !tm.stopped && !tm.fired {
				active++
			}
			tm.mu.Unlock()
		}
		c.mu.Unlock()
		if active == 0 {
			return
		}
		if time.Now().After(waitUntil) {
			t.Fatalf("timed out waiting for active timers to stop (remaining=%d)", active)
		}
		time.Sleep(time.Millisecond)
	}
}

type fakeInputMonitor struct {
	mu       sync.Mutex
	degraded bool
	starts   int
	stops    int
	running  bool
	cb       func(InputSignal)
}

func (m *fakeInputMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.starts++
	if m.degraded {
		return true, nil
	}
	m.running = true
	m.cb = onSignal
	return false, nil
}

func (m *fakeInputMonitor) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stops++
	m.running = false
	m.cb = nil
}

func (m *fakeInputMonitor) Emit(sig InputSignal) {
	m.mu.Lock()
	cb := m.cb
	m.mu.Unlock()
	if cb != nil {
		cb(sig)
	}
}

func (m *fakeInputMonitor) Counts() (starts, stops int, running bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.starts, m.stops, m.running
}

func TestHumanTakeoverZeroKeyloggingStructInvariant(t *testing.T) {
	t.Parallel()
	// Structural privacy invariant: InputSignal must NEVER grow keycode, text,
	// character, shortcut, or window-title fields.
	allowed := map[string]bool{
		"Kind":            true,
		"X":               true,
		"Y":               true,
		"HasCoords":       true,
		"Click":           true,
		"IsAnchor":        true,
		"SelfInjected":    true,
		"AmbiguousSource": true,
		"SourceUserData":  true,
		"SourcePID":       true,
	}
	typ := reflect.TypeOf(InputSignal{})
	for i := 0; i < typ.NumField(); i++ {
		name := typ.Field(i).Name
		if !allowed[name] {
			t.Fatalf("InputSignal has unexpected field %q; forbidden by zero-keylogging policy", name)
		}
	}
}

func TestHumanTakeoverPlatformClassifiersSelfInjection(t *testing.T) {
	t.Parallel()

	// macOS: SelfInjectMagic and registered driver PID are marked self-injected.
	isSelfPID := func(pid int) bool { return pid == 4242 }
	sig, ok := ClassifyDarwinEvent(InputKindPointer, 100, 200, true, false, SelfInjectMagic, 0, isSelfPID)
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected SelfInjectMagic event to be marked self-injected: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyDarwinEvent(InputKindKeyboard, 0, 0, false, false, 0, 4242, isSelfPID)
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected driver PID event to be marked self-injected: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyDarwinEvent(InputKindKeyboard, 0, 0, false, false, 0, 0, isSelfPID)
	if !ok || sig.SelfInjected || sig.Kind != InputKindKeyboard {
		t.Fatalf("expected hardware keyboard event to pass cleanly: ok=%v sig=%+v", ok, sig)
	}

	// Windows mouse: LLMHF_INJECTED, LLMHF_LOWER_IL_INJECTED, and dwExtraInfo magic.
	sig, ok = ClassifyWindowsMouseEvent(winWMMouseMove, 10, 20, winLLMHFInjected, 0)
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected LLMHF_INJECTED mouse move to be self-injected: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyWindowsMouseEvent(winWMLButtonDown, 10, 20, 0, selfInjectMagicUintptr())
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected dwExtraInfo magic click to be self-injected: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyWindowsMouseEvent(winWMLButtonDown, 50, 80, 0, 0)
	if !ok || sig.SelfInjected || !sig.Click || sig.Kind != InputKindPointer {
		t.Fatalf("expected physical mouse click to pass: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyWindowsMouseEvent(winWMMouseWheel, 0, 0, 0, 0)
	if !ok || sig.SelfInjected || sig.Kind != InputKindScroll {
		t.Fatalf("expected physical scroll to pass: ok=%v sig=%+v", ok, sig)
	}

	// Windows keyboard: LLKHF_INJECTED & dwExtraInfo magic filtered; key-up ignored.
	sig, ok = ClassifyWindowsKeyboardEvent(winWMKeyDown, winLLKHFInjected, 0)
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected LLKHF_INJECTED keydown to be self-injected: ok=%v sig=%+v", ok, sig)
	}
	sig, ok = ClassifyWindowsKeyboardEvent(winWMSysKeyDown, 0, selfInjectMagicUintptr())
	if !ok || !sig.SelfInjected {
		t.Fatalf("expected dwExtraInfo magic keydown to be self-injected: ok=%v sig=%+v", ok, sig)
	}
	if _, ok = ClassifyWindowsKeyboardEvent(0x0101 /* WM_KEYUP */, 0, 0); ok {
		t.Fatal("expected WM_KEYUP to be ignored")
	}
	sig, ok = ClassifyWindowsKeyboardEvent(winWMKeyDown, 0, 0)
	if !ok || sig.SelfInjected || sig.Kind != InputKindKeyboard {
		t.Fatalf("expected physical keydown to pass: ok=%v sig=%+v", ok, sig)
	}
}

func TestHumanTakeoverJitterAndSelfInjectionSuppression(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		PointerJitterPx:       12,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	release := ctrl.AcquireOperation()
	defer release()

	// Self-injected signals must never pause.
	mon.Emit(InputSignal{Kind: InputKindKeyboard, SelfInjected: true})
	mon.Emit(InputSignal{Kind: InputKindPointer, Click: true, SourceUserData: SelfInjectMagic})
	ctrl.RegisterSelfPID(9001)
	mon.Emit(InputSignal{Kind: InputKindKeyboard, SourcePID: 9001})
	ctrl.UnregisterSelfPID(9001)
	if ctrl.IsPaused() {
		t.Fatal("self-injected events must not pause")
	}

	// Active self-injection window + short tail suppresses ONLY ambiguous-source
	// fallback polls (e.g. IOHIDSystem idle polling) that lack provenance.
	endInject := ctrl.BeginSelfInjection(180 * time.Millisecond)
	mon.Emit(InputSignal{Kind: InputKindPointer, AmbiguousSource: true})
	endInject()
	clk.Advance(100 * time.Millisecond)
	mon.Emit(InputSignal{Kind: InputKindPointer, AmbiguousSource: true})
	if ctrl.IsPaused() {
		t.Fatal("ambiguous-source fallback events during self-injection window/tail must not pause")
	}

	// Real physical input (AmbiguousSource == false, SelfInjected == false) must
	// NEVER be swallowed during BeginSelfInjection or its tail!
	endInject2 := ctrl.BeginSelfInjection(180 * time.Millisecond)
	physSig, ok := ClassifyWindowsKeyboardEvent(winWMKeyDown, 0, 0)
	if !ok || physSig.SelfInjected {
		t.Fatalf("unexpected physical keyboard signal: %+v", physSig)
	}
	mon.Emit(physSig)
	endInject2()
	if !ctrl.IsPaused() {
		t.Fatal("real physical keyboard input must pause immediately even during BeginSelfInjection")
	}
	ctrl.ResumeNow()

	// After resume, micro-jitter (< 12px) still must not pause.
	clk.Advance(200 * time.Millisecond)
	mon.Emit(InputSignal{Kind: InputKindPointer, X: 100, Y: 100, HasCoords: true}) // anchor
	mon.Emit(InputSignal{Kind: InputKindPointer, X: 108, Y: 106, HasCoords: true}) // 10px < 12px
	if ctrl.IsPaused() {
		t.Fatal("sub-12px pointer micro-jitter must not pause")
	}

	// Movement >= 12px immediately pauses!
	mon.Emit(InputSignal{Kind: InputKindPointer, X: 115, Y: 100, HasCoords: true}) // 15px >= 12px
	if !ctrl.IsPaused() {
		t.Fatal("pointer move >= 12px must pause")
	}
	snap := ctrl.Snapshot()
	if snap.Status != HumanTakeoverStatusPausedCountdown || snap.RemainingMs != 3000 || snap.LastInputKind != InputKindPointer {
		t.Fatalf("unexpected pause snapshot: %+v", snap)
	}
}

func TestHumanTakeoverCountdownResetMonotonicAndAutoResume(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	release := ctrl.AcquireOperation()
	defer release()

	// Trigger pause via keyboard activity.
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	<-clk.onTimerArmed

	waitDone := make(chan struct{})
	var resumed bool
	var waitErr error
	go func() {
		defer close(waitDone)
		resumed, waitErr = ctrl.WaitIfPaused(context.Background())
	}()
	deadline := time.Now().Add(2 * time.Second)
	for ctrl.waiters.Load() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for goroutine to enter WaitIfPaused")
		}
		time.Sleep(time.Millisecond)
	}

	// Advance 2s and jump wall clock forward +2 hours (NTP jump must NOT expire countdown).
	clk.Advance(2 * time.Second)
	clk.JumpWall(2 * time.Hour)
	if !ctrl.IsPaused() {
		t.Fatal("wall-clock jump must not expire monotonic 3s countdown")
	}
	if rem := ctrl.Snapshot().RemainingMs; rem != 1000 {
		t.Fatalf("remaining after 2s = %dms, want 1000ms", rem)
	}

	// Another human scroll resets countdown back to full 3s!
	mon.Emit(InputSignal{Kind: InputKindScroll})
	<-clk.onTimerArmed
	if rem := ctrl.Snapshot().RemainingMs; rem != 3000 {
		t.Fatalf("remaining after input reset = %dms, want 3000ms", rem)
	}

	// Advance 2.5s (past old deadline, before reset deadline) -> still paused.
	clk.Advance(2500 * time.Millisecond)
	if !ctrl.IsPaused() {
		t.Fatal("must remain paused until full 3s after latest human input")
	}

	// Advance final 500ms -> auto-resumes & sets fresh observation flag!
	clk.Advance(500 * time.Millisecond)
	select {
	case <-waitDone:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitIfPaused did not unblock after 3s countdown expired")
	}
	if waitErr != nil || !resumed {
		t.Fatalf("WaitIfPaused = (resumed=%v, err=%v), want (true, nil)", resumed, waitErr)
	}
	if ctrl.Revision() != 1 {
		t.Fatalf("revision = %d, want 1", ctrl.Revision())
	}
	if !ctrl.ConsumeFreshObservationRequired() {
		t.Fatal("expected ConsumeFreshObservationRequired()=true after auto-resume")
	}
	if ctrl.ConsumeFreshObservationRequired() {
		t.Fatal("expected ConsumeFreshObservationRequired() to clear after first consume")
	}
}

func TestHumanTakeoverManualControlsAndPresets(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	stopCalled := atomic.Int32{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
		OnStopControl:         func() { stopCalled.Add(1) },
	})
	defer ctrl.Close()

	release := ctrl.AcquireOperation()
	defer release()

	// 1. ResumeNow skips remaining countdown immediately.
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	<-clk.onTimerArmed
	clk.Advance(500 * time.Millisecond)
	snap := ctrl.ResumeNow()
	if snap.Paused || snap.Status != HumanTakeoverStatusMonitoring {
		t.Fatalf("ResumeNow snapshot = %+v, want monitoring/unpaused", snap)
	}
	if !ctrl.ConsumeFreshObservationRequired() {
		t.Fatal("ResumeNow must require fresh observation")
	}

	// 2. KeepControl cancels auto-resume countdown and holds paused_manual indefinitely.
	mon.Emit(InputSignal{Kind: InputKindScroll})
	<-clk.onTimerArmed
	snap = ctrl.KeepControl()
	if !snap.Paused || !snap.ManualHold || snap.Status != HumanTakeoverStatusPausedManual || snap.RemainingMs != 0 {
		t.Fatalf("KeepControl snapshot = %+v, want paused_manual", snap)
	}
	clk.Advance(60 * time.Second)
	if !ctrl.IsPaused() {
		t.Fatal("KeepControl must never auto-resume")
	}

	// 3. StopControl wakes waiters with ErrHumanKeptControl and invokes OnStopControl.
	errCh := make(chan error, 1)
	go func() {
		_, err := ctrl.WaitIfPaused(context.Background())
		errCh <- err
	}()
	waitDeadline := time.Now().Add(2 * time.Second)
	for ctrl.waiters.Load() == 0 {
		if time.Now().After(waitDeadline) {
			t.Fatal("timed out waiting for goroutine to enter WaitIfPaused")
		}
		time.Sleep(time.Millisecond)
	}
	ctrl.StopControl()
	select {
	case err := <-errCh:
		if !errors.Is(err, ErrHumanKeptControl) || ErrorCode(err) != "COMPUTER_USER_TOOK_OVER" {
			t.Fatalf("StopControl waiter err = %v, want ErrHumanKeptControl", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StopControl did not wake waiter")
	}
	if stopCalled.Load() != 1 {
		t.Fatalf("OnStopControl calls = %d, want 1", stopCalled.Load())
	}

	// 4. After terminal StopControl, subsequent input does NOT re-arm the stopped
	// operation; a brand-new operation starts clean under the manual-only preset.
	manual := 0
	if _, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{ResumeDelaySeconds: &manual}); err != nil {
		t.Fatalf("UpdatePrefs manual: %v", err)
	}
	release()
	release2 := ctrl.AcquireOperation()
	defer release2()
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	if snap := ctrl.Snapshot(); snap.Status != HumanTakeoverStatusPausedManual || !snap.ManualHold {
		t.Fatalf("manual-only preset snapshot = %+v, want paused_manual", snap)
	}

	// 5. Invalid delay rejected.
	invalid := 7
	if _, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{ResumeDelaySeconds: &invalid}); err == nil {
		t.Fatal("expected error for unsupported resume_delay_seconds=7")
	}
}

func TestHumanTakeoverPrefsStorePersistenceAndCorruptRecovery(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	path := filepath.Join(dir, "cua-human-takeover-prefs.json")
	store := NewHumanTakeoverPrefsStore(path)

	// Missing file -> defaults (enabled=true, delay=3s).
	if got := store.Load(); !got.Enabled || got.ResumeDelaySeconds != 3 {
		t.Fatalf("default Load = %+v, want enabled=true delay=3", got)
	}

	// Save & reload every allowed preset.
	for _, sec := range AllowedResumeDelaySeconds {
		want := HumanTakeoverPrefs{Enabled: sec != 10, ResumeDelaySeconds: sec}
		if err := store.Save(want); err != nil {
			t.Fatalf("Save(%+v): %v", want, err)
		}
		if got := store.Load(); got != want {
			t.Fatalf("Load after Save(%+v) = %+v", want, got)
		}
	}

	// Corrupt JSON falls back cleanly to defaults.
	if err := os.WriteFile(path, []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := store.Load(); !got.Enabled || got.ResumeDelaySeconds != 3 {
		t.Fatalf("corrupt Load = %+v, want defaults", got)
	}
}

func TestHumanTakeoverDegradedMonitorAndLifecycleZeroLeak(t *testing.T) {
	t.Parallel()
	mon := &fakeInputMonitor{degraded: true}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	rel1 := ctrl.AcquireOperation()
	if !ctrl.Snapshot().ListenerDegraded {
		t.Fatal("expected ListenerDegraded=true when OS monitor cannot attach")
	}
	rel1()

	// Healthy monitor starts on 0->1 and stops symmetrically on 1->0.
	healthyMon := &fakeInputMonitor{}
	ctrl2 := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               healthyMon,
		CountdownTickInterval: -1,
	})
	r1 := ctrl2.AcquireOperation()
	r2 := ctrl2.AcquireOperation()
	starts, stops, running := healthyMon.Counts()
	if starts != 1 || stops != 0 || !running {
		t.Fatalf("after 2 acquires: starts=%d stops=%d running=%v", starts, stops, running)
	}
	r1()
	_, stops, running = healthyMon.Counts()
	if stops != 0 || !running {
		t.Fatalf("monitor stopped prematurely while 1 op still active")
	}
	r2()
	starts, stops, running = healthyMon.Counts()
	if starts != 1 || stops != 1 || running {
		t.Fatalf("after all ops released: starts=%d stops=%d running=%v", starts, stops, running)
	}
	ctrl2.Close()
}

func TestRuntimeHumanTakeoverForcesFreshObservationAndInterruptsSleep(t *testing.T) {
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	var methods []string
	var clickDispatched atomic.Int32
	obsCount := 0
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		methods = append(methods, c.Method)
		switch c.Method {
		case "get_window_state":
			obsCount++
			if obsCount == 1 {
				// Simulate human moving the mouse right after the initial observation!
				mon.Emit(InputSignal{Kind: InputKindKeyboard})
				go func() {
					<-clk.onTimerArmed
					clk.Advance(3 * time.Second)
				}()
			}
			return json.Marshal(map[string]any{
				"content": []map[string]string{
					{"type": "text", "text": "window_id=77 pid=500 snapshot_id=s" + string(rune('0'+obsCount)) + "\n[1] AXButton \"Save\""},
				},
			})
		case "click":
			clickDispatched.Add(1)
			return json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), nil
		default:
			return json.RawMessage(`{"content":[]}`), nil
		}
	}, Limits{})
	r.opts.HumanTakeover = ctrl

	// Script observes once (triggering human pause + 3s auto-resume), attempts a
	// blind click on pre-pause state (MUST be rejected with COMPUTER_STALE_SNAPSHOT),
	// then re-observes fresh state and clicks cleanly!
	res := execute(t, r, `
		const w = ui.window(500, 77);
		await w.observe();
		let blockedCode = "";
		try {
			await ui.computer.click({ pid: 500, window_id: 77, x: 10, y: 10 });
		} catch (e) {
			blockedCode = String(e && e.message || e);
		}
		await w.observe();
		await ui.computer.click({ pid: 500, window_id: 77, x: 10, y: 10 });
		return { blockedCode };
	`)
	if !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected stale pre-pause click to fail with COMPUTER_STALE_SNAPSHOT, got: %s", res.Value)
	}
	if clickDispatched.Load() != 1 {
		t.Fatalf("expected only post-refresh click to dispatch, got %d clicks (methods=%v)", clickDispatched.Load(), methods)
	}
	if len(methods) < 3 || methods[0] != "get_window_state" || methods[1] != "get_window_state" || methods[2] != "click" {
		t.Fatalf("expected [get_window_state, get_window_state, click], got %v", methods)
	}

	// Verify active v.waitFor(1800) delay is interrupted immediately when human input arrives.
	start := time.Now()
	go func() {
		time.Sleep(120 * time.Millisecond)
		mon.Emit(InputSignal{Kind: InputKindKeyboard})
		<-clk.onTimerArmed
		ctrl.ResumeNow()
	}()
	execute(t, r, `const v = await ui.window(500, 77).observe(); await v.waitFor(1800); return "woke";`)
	if elapsed := time.Since(start); elapsed > 1200*time.Millisecond {
		t.Fatalf("expected v.waitFor(1800) to be interrupted by human input, took %v", elapsed)
	}
}

func TestHumanTakeoverConcurrentRaceStress(t *testing.T) {
	t.Parallel()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: 10 * time.Millisecond,
	})
	defer ctrl.Close()

	unsub := ctrl.Subscribe(func(HumanTakeoverSnapshot) {})
	defer unsub()

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			rel := ctrl.AcquireOperation()
			defer rel()
			for j := 0; j < 25; j++ {
				end := ctrl.BeginSelfInjection(time.Millisecond)
				mon.Emit(InputSignal{Kind: InputKindPointer, X: float64(j * 20), Y: float64(id * 20), HasCoords: true})
				end()
				mon.Emit(InputSignal{Kind: InputKindKeyboard})
				_ = ctrl.Snapshot()
				if j%5 == 0 {
					ctrl.KeepControl()
				}
				if j%7 == 0 {
					ctrl.ResumeNow()
				}
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Millisecond)
				_, _ = ctrl.WaitIfPaused(ctx)
				cancel()
			}
		}(i)
	}
	wg.Wait()
}

func TestWindowsKeyboardMetaOffsetExcludesKeycodes(t *testing.T) {
	t.Parallel()
	if winKBDLLFlagsOffset < winKBDLLKeycodeRangeEnd {
		t.Fatalf("flags offset %d overlaps keycode/scancode bytes 0..%d", winKBDLLFlagsOffset, winKBDLLKeycodeRangeEnd-1)
	}
	if winKBDLLExtraInfoOffset < winKBDLLFlagsOffset+winKBDLLFlagsSize {
		t.Fatalf("extraInfo offset %d overlaps flags", winKBDLLExtraInfoOffset)
	}
	// Canary bytes in offsets 0..7 (vkCode/scanCode) must have zero effect.
	bufA := make([]byte, 24)
	bufB := make([]byte, 24)
	for i := 0; i < 8; i++ {
		bufA[i] = 0xAA
		bufB[i] = 0x55
	}
	// Write identical flags (0) and dwExtraInfo (0) at offsets 8 and 16.
	flagsA, extraA, okA := extractWindowsKeyboardMetaFromBytes(bufA)
	flagsB, extraB, okB := extractWindowsKeyboardMetaFromBytes(bufB)
	if !okA || !okB || flagsA != flagsB || extraA != extraB {
		t.Fatalf("unexpected meta extraction: A=(%d,%d,%v) B=(%d,%d,%v)", flagsA, extraA, okA, flagsB, extraB, okB)
	}
}

func TestHumanTakeoverCompletedTaskDoesNotLeakPauseOrFreshnessToNewTask(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	// Task A pauses in manual hold, then completes and releases its lease.
	_, doneA := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "prev", RoomID: "A"})
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	ctrl.KeepControl()
	idA := ctrl.Snapshot().PauseID
	if idA == "" || !ctrl.IsPaused() {
		t.Fatalf("expected task A paused with pauseID, got %+v", ctrl.Snapshot())
	}
	doneA()

	// Brand-new unrelated Room B must NOT inherit task A's manual hold or pauseId (P1-04).
	opB, doneB := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "next", RoomID: "B"})
	if ctrl.IsPaused() || ctrl.IsPausedFor(opB) || ctrl.Snapshot().PauseID == idA {
		t.Fatalf("new task B leaked pause state from completed task A: %+v", ctrl.Snapshot())
	}
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	ctrl.ResumeNow()
	doneB()

	// Brand-new unrelated Room C must NOT inherit Room B's historical resume freshness gate.
	opC, doneC := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "later", RoomID: "C"})
	defer doneC()
	if stale, rev := ctrl.RequiresFreshObservation(opC, BrowserTargetKey(opC, 0)); stale || rev != 0 {
		t.Fatalf("brand-new task C inherited stale freshness requirement: stale=%t rev=%d", stale, rev)
	}
}

func TestHumanTakeoverCloseDrainsAllMonitorWaitersWithoutDeadlock(t *testing.T) {
	t.Parallel()
	m := &blockingStopMonitor{stopping: make(chan struct{}), finish: make(chan struct{})}
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: m, CountdownTickInterval: -1})

	rel := h.AcquireOperation()
	h.StopControl()
	<-m.stopping

	done := make(chan struct{})
	go func() {
		rel()
		close(done)
	}()
	deadline := time.Now().Add(time.Second)
	for {
		h.mu.Lock()
		n := len(h.monitorWaiters)
		h.mu.Unlock()
		if n != 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for release waiter to enqueue")
		}
		time.Sleep(time.Millisecond)
	}

	closed := make(chan struct{})
	go func() {
		h.Close()
		close(closed)
	}()
	<-h.closeCh
	close(m.finish)

	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("Close timed out")
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("releaseOperation hung after Close() (P1-06 waiter leak)")
	}
	h.mu.Lock()
	leftover := len(h.monitorWaiters)
	h.mu.Unlock()
	if leftover != 0 {
		t.Fatalf("expected 0 remaining monitorWaiters after Close, got %d", leftover)
	}
}

func TestHumanTakeoverGapBlocksNewOpWhilePreviousStopIsDraining(t *testing.T) {
	t.Parallel()
	m := &blockingStopMonitor{stopping: make(chan struct{}), finish: make(chan struct{})}
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: m, CountdownTickInterval: -1})
	defer h.Close()

	release := h.AcquireOperation()
	out := make(chan struct{})
	go func() {
		release()
		close(out)
	}()
	<-m.stopping

	// Acquire a new operation while old Stop() is still blocked.
	id, rel := h.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "next", RoomID: "B"})
	defer rel()

	if snap := h.Snapshot(); snap.ListenerHealth == MonitorHealthActive {
		t.Fatalf("controller falsely advertised active monitor while old Stop() was blocking: %+v", snap)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if _, err := h.WaitIfPausedFor(ctx, id); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("WaitIfPausedFor allowed unprotected execution before new monitor started: err=%v", err)
	}

	// Unblock old Stop() -> new Start() completes -> now healthy and unblocked!
	close(m.finish)
	<-out
	waitCtx, waitCancel := context.WithTimeout(context.Background(), time.Second)
	defer waitCancel()
	if _, err := h.WaitIfPausedFor(waitCtx, id); err != nil {
		t.Fatalf("expected WaitIfPausedFor to succeed after monitor restarted, got %v", err)
	}
	if snap := h.Snapshot(); snap.ListenerHealth != MonitorHealthActive {
		t.Fatalf("expected ListenerHealth active after restart completed, got %+v", snap)
	}
}

func TestHumanTakeoverFirstLargePointerMoveAfterResumePausesAndJitterIgnored(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		PointerJitterPx:       12,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	rel := ctrl.AcquireOperation()
	defer rel()

	// Anchor at (0,0) -> large move to (80,0) pauses.
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, IsAnchor: true, X: 0, Y: 0})
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 80, Y: 0})
	if !ctrl.IsPaused() {
		t.Fatal("expected initial large move to pause")
	}
	clk.WaitForActiveTimerAt(t, clk.NowMono()+3*time.Second)

	// Manual resume retains last trusted anchor (80,0): micro-jitter ignored,
	// first large move pauses immediately (P2-05).
	ctrl.ResumeNow()
	clk.WaitForNoActiveTimers(t)
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 85, Y: 2})
	if ctrl.IsPaused() {
		t.Fatal("sub-12px micro-jitter after manual resume must not pause")
	}
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 500, Y: 0})
	if !ctrl.IsPaused() {
		t.Fatal("first large pointer move after manual resume must pause immediately")
	}

	// Countdown auto-resume also retains last trusted anchor (500,0).
	clk.WaitForActiveTimerAt(t, clk.NowMono()+3*time.Second)
	clk.Advance(3 * time.Second)
	deadline := time.Now().Add(time.Second)
	for ctrl.IsPaused() {
		if time.Now().After(deadline) {
			t.Fatal("countdown did not auto-resume")
		}
		time.Sleep(time.Millisecond)
	}
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 504, Y: 3})
	if ctrl.IsPaused() {
		t.Fatal("sub-12px micro-jitter after countdown resume must not pause")
	}
	mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 700, Y: 0})
	if !ctrl.IsPaused() {
		t.Fatal("first large pointer move after countdown resume must pause immediately")
	}
}

type rapidCrashMonitor struct {
	mu       sync.Mutex
	starts   int
	onHealth func(MonitorStatusEvent)
}

func (m *rapidCrashMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	ev, err := m.StartWithHealth(onSignal, nil)
	return ev.Health != MonitorHealthActive, err
}

func (m *rapidCrashMonitor) StartWithHealth(_ func(InputSignal), onHealth func(MonitorStatusEvent)) (MonitorStatusEvent, error) {
	m.mu.Lock()
	m.starts++
	m.onHealth = onHealth
	m.mu.Unlock()
	return MonitorStatusEvent{Health: MonitorHealthActive}, nil
}

func (m *rapidCrashMonitor) Stop() {}

func (m *rapidCrashMonitor) crash() {
	m.mu.Lock()
	fn := m.onHealth
	m.mu.Unlock()
	if fn != nil {
		fn(MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "helper_exited", Fatal: true})
	}
}

func TestHumanTakeoverMonitorCrashLoopRespectsBackoffCap(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &rapidCrashMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
		MonitorRestartBackoff: []time.Duration{50 * time.Millisecond},
		MonitorStableDuration: 5 * time.Second,
	})
	defer ctrl.Close()

	rel := ctrl.AcquireOperation()
	defer rel()

	// Crash #1 within 100ms (< stableDuration) triggers retry #1.
	clk.Advance(100 * time.Millisecond)
	mon.crash()
	<-clk.onTimerArmed
	clk.Advance(50 * time.Millisecond)

	deadline := time.Now().Add(time.Second)
	for {
		mon.mu.Lock()
		n := mon.starts
		mon.mu.Unlock()
		if n == 2 && ctrl.Snapshot().ListenerHealth == MonitorHealthActive {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("expected 1 backoff restart, starts=%d snap=%+v", n, ctrl.Snapshot())
		}
		time.Sleep(time.Millisecond)
	}

	// Crash #2 within 100ms (< stableDuration): backoff cap reached -> stays
	// unavailable permanently without looping forever.
	clk.Advance(100 * time.Millisecond)
	mon.crash()
	time.Sleep(30 * time.Millisecond)
	snap := ctrl.Snapshot()
	if snap.ListenerHealth != MonitorHealthUnavailable || !snap.ListenerDegraded {
		t.Fatalf("expected unavailable after backoff exhaustion, got %+v", snap)
	}
	mon.mu.Lock()
	finalStarts := mon.starts
	mon.mu.Unlock()
	if finalStarts != 2 {
		t.Fatalf("expected restarts capped at 2, got %d", finalStarts)
	}
}

func TestHumanTakeoverStopControlIsTerminalAgainstSubsequentInput(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	opID, rel := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "op-term-1", RoomID: "room-A"})
	defer rel()

	ctrl.KeepControl()
	ctrl.StopControl()

	if _, err := ctrl.WaitIfPausedFor(context.Background(), opID); !errors.Is(err, ErrHumanKeptControl) {
		t.Fatalf("expected ErrHumanKeptControl right after StopControl, got %v", err)
	}
	// Subsequent physical keyboard input MUST NOT clear stopped or revive op-term-1.
	ctrl.HandleSignal(InputSignal{Kind: InputKindKeyboard})
	if ctrl.IsPaused() {
		t.Fatalf("stopped epoch must not re-enter paused_countdown on input: %+v", ctrl.Snapshot())
	}
	if _, err := ctrl.WaitIfPausedFor(context.Background(), opID); !errors.Is(err, ErrHumanKeptControl) {
		t.Fatalf("expected ErrHumanKeptControl to remain terminal after input, got %v", err)
	}

	// Only a brand-new operation starts a fresh epoch cleanly.
	opID2, rel2 := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "op-term-2", RoomID: "room-A"})
	defer rel2()
	if _, err := ctrl.WaitIfPausedFor(context.Background(), opID2); err != nil {
		t.Fatalf("fresh operation after StopControl must proceed cleanly, got %v", err)
	}
}

type blockingStopMonitor struct {
	stopping chan struct{}
	finish   chan struct{}
	running  atomic.Bool
	stops    atomic.Int32
}

func (m *blockingStopMonitor) Start(_ func(InputSignal)) (bool, error) {
	m.running.Store(true)
	return false, nil
}

func (m *blockingStopMonitor) Stop() {
	if m.stops.Add(1) == 1 {
		close(m.stopping)
		<-m.finish
	}
	m.running.Store(false)
}

func TestHumanTakeoverMonitorStopAcquireRaceKeepsMonitorRunning(t *testing.T) {
	t.Parallel()
	m := &blockingStopMonitor{
		stopping: make(chan struct{}),
		finish:   make(chan struct{}),
	}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               m,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	a := ctrl.AcquireOperation()
	done := make(chan struct{})
	go func() {
		a()
		close(done)
	}()

	<-m.stopping
	b := ctrl.AcquireOperation()
	defer b()
	close(m.finish)
	<-done

	snap := ctrl.Snapshot()
	if snap.Status != HumanTakeoverStatusMonitoring || snap.ActiveOperations != 1 {
		t.Fatalf("unexpected snapshot after stop/acquire race: %+v", snap)
	}
	if !m.running.Load() {
		t.Fatal("real monitor was left stopped while active operation is monitoring")
	}
}

func TestHumanTakeoverConcurrentPrefsAndEmptyPatchRejection(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	store := NewHumanTakeoverPrefsStore(filepath.Join(t.TempDir(), "prefs.json"))
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Store:                 store,
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	// Empty patch must be rejected.
	if _, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{}); !errors.Is(err, ErrEmptyPrefsPatch) {
		t.Fatalf("expected ErrEmptyPrefsPatch, got %v", err)
	}

	// Concurrent distinct-field patches must serialize without lost updates.
	disabled := false
	delay := 10
	errs := make(chan error, 2)
	store.mu.Lock()
	go func() {
		_, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{Enabled: &disabled})
		errs <- err
	}()
	go func() {
		_, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{ResumeDelaySeconds: &delay})
		errs <- err
	}()
	time.Sleep(30 * time.Millisecond)
	store.mu.Unlock()
	for i := 0; i < 2; i++ {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent UpdatePrefs error: %v", err)
		}
	}
	want := HumanTakeoverPrefs{Enabled: false, ResumeDelaySeconds: 10}
	if got := ctrl.Prefs(); got != want {
		t.Fatalf("runtime prefs = %+v, want %+v", got, want)
	}
	if got := store.Load(); got != want {
		t.Fatalf("disk prefs = %+v, want %+v", got, want)
	}

	// Re-enable, start countdown, verify unchanged delay does NOT reset deadline.
	enabled := true
	delay3 := 3
	if _, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{Enabled: &enabled, ResumeDelaySeconds: &delay3}); err != nil {
		t.Fatal(err)
	}
	rel := ctrl.AcquireOperation()
	defer rel()
	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	<-clk.onTimerArmed
	clk.Advance(1500 * time.Millisecond)
	if _, err := ctrl.UpdatePrefs(HumanTakeoverPrefsPatch{ResumeDelaySeconds: &delay3}); err != nil {
		t.Fatal(err)
	}
	if rem := ctrl.Snapshot().RemainingMs; rem != 1500 {
		t.Fatalf("unchanged delay reset countdown: remaining=%dms, want 1500ms", rem)
	}
}

func TestHumanTakeoverRoomScopedControlAndStalePauseIDRejection(t *testing.T) {
	t.Parallel()
	mon := &fakeInputMonitor{}
	var stoppedEvents []HumanTakeoverStopEvent
	var evMu sync.Mutex
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: -1,
		OnStopControlTarget: func(ev HumanTakeoverStopEvent) {
			evMu.Lock()
			stoppedEvents = append(stoppedEvents, ev)
			evMu.Unlock()
		},
	})
	defer ctrl.Close()

	opA, relA := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "op-A", RoomID: "room-A"})
	defer relA()
	opB, relB := ctrl.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "op-B", RoomID: "room-B"})
	defer relB()

	mon.Emit(InputSignal{Kind: InputKindKeyboard})
	snap := ctrl.Snapshot()
	if snap.PauseID == "" || len(snap.ActiveRoomIDs) != 2 {
		t.Fatalf("unexpected pause metadata: %+v", snap)
	}

	// Unrelated room or stale pauseId must be rejected!
	if _, err := ctrl.StopControlWithTarget(HumanTakeoverControlTarget{RoomID: "room-C", PauseID: snap.PauseID, Scope: "room"}); !errors.Is(err, ErrControlScopeMismatch) {
		t.Fatalf("expected ErrControlScopeMismatch for room-C, got %v", err)
	}
	if _, err := ctrl.ResumeNowWithTarget(HumanTakeoverControlTarget{RoomID: "room-A", PauseID: "pause-stale", Scope: "room"}); !errors.Is(err, ErrStalePauseID) {
		t.Fatalf("expected ErrStalePauseID, got %v", err)
	}

	// Room-scoped stop on room-A stops ONLY op-A while op-B remains active!
	if _, err := ctrl.StopControlWithTarget(HumanTakeoverControlTarget{RoomID: "room-A", PauseID: snap.PauseID, Scope: "room"}); err != nil {
		t.Fatalf("room-A stop: %v", err)
	}
	if !ctrl.IsStoppedFor(opA) {
		t.Fatal("expected op-A to be stopped")
	}
	if ctrl.IsStoppedFor(opB) {
		t.Fatal("expected op-B in room-B to stay active")
	}
	evMu.Lock()
	if len(stoppedEvents) != 1 || stoppedEvents[0].Scope != "room" || stoppedEvents[0].RoomID != "room-A" {
		t.Fatalf("unexpected stop events: %+v", stoppedEvents)
	}
	evMu.Unlock()
}

func TestHumanTakeoverInitialAnchorAllowsFirstLargeMove(t *testing.T) {
	t.Parallel()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		PointerJitterPx:       12,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	rel := ctrl.AcquireOperation()
	defer rel()

	// Initial anchor establishes cursor position without pausing.
	mon.Emit(InputSignal{Kind: InputKindPointer, X: 100, Y: 100, HasCoords: true, IsAnchor: true})
	if ctrl.IsPaused() {
		t.Fatal("initial cursor anchor must not pause")
	}
	// Very first large move >= 12px immediately pauses!
	mon.Emit(InputSignal{Kind: InputKindPointer, X: 150, Y: 100, HasCoords: true})
	if !ctrl.IsPaused() {
		t.Fatal("first large pointer move after anchor must pause immediately")
	}
}

func TestRuntimeFreshObservationStrictTargetsAndNonEmptyPayloads(t *testing.T) {
	cases := []struct {
		mode      string
		wantAllow bool
	}{
		{mode: "pidonly", wantAllow: false},
		{mode: "empty", wantAllow: false},
		{mode: "same", wantAllow: true},
		{mode: "cross", wantAllow: false},
		{mode: "failed", wantAllow: false},
		{mode: "help", wantAllow: false},
		{mode: "script", wantAllow: false},
		{mode: "hotkey", wantAllow: false},
		{mode: "move", wantAllow: false},
	}
	for _, tc := range cases {
		t.Run(tc.mode, func(t *testing.T) {
			m := &fakeInputMonitor{}
			h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: m, CountdownTickInterval: -1})
			defer h.Close()

			var mutatingDispatched atomic.Int32
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
				if c.Method != "get_window_state" && c.Namespace != "help" {
					mutatingDispatched.Add(1)
				}
				if tc.mode == "empty" && c.Method == "get_window_state" {
					return json.RawMessage(`{"content":[]}`), nil
				}
				if tc.mode == "failed" && c.Method == "get_window_state" {
					return json.RawMessage(`{"isError":true,"content":[]}`), nil
				}
				return json.RawMessage(`{"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s1\n[1] AXButton \"Save\""}]}`), nil
			}, Limits{})
			r.opts.HumanTakeover = h
			r.opts.Operation = HumanTakeoverOperation{OperationID: "r2-" + tc.mode, RoomID: "A"}

			execute(t, r, "return 1")
			m.Emit(InputSignal{Kind: InputKindKeyboard})
			h.KeepControl()
			h.ResumeNow()

			setup := `try{await ui.computer.get_window_state({pid:500,window_id:77})}catch(e){};`
			action := `await ui.computer.click({pid:500,window_id:77,x:10,y:10})`
			switch tc.mode {
			case "pidonly":
				setup = `try{await ui.computer.get_window_state({pid:500})}catch(e){};`
				action = `await ui.computer.click({pid:500,window_id:88,x:10,y:10})`
			case "cross":
				action = `await ui.computer.click({pid:500,window_id:88,x:10,y:10})`
			case "help":
				setup = `await ui.help("browser");`
			case "script":
				action = `await ui.computer.run_script({script:"return 1"})`
			case "hotkey":
				action = `await ui.computer.hotkey({pid:999,keys:["cmd","a"]})`
			case "move":
				action = `await ui.computer.move_cursor({x:50,y:50})`
			}
			res := execute(t, r, setup+`try{`+action+`; return "sent"}catch(e){return String(e && e.message || e)}`)
			if tc.wantAllow {
				if string(res.Value) != `"sent"` || mutatingDispatched.Load() != 1 {
					t.Fatalf("mode=%s expected allowed dispatch, got val=%s count=%d", tc.mode, res.Value, mutatingDispatched.Load())
				}
			} else {
				if !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") || mutatingDispatched.Load() != 0 {
					t.Fatalf("mode=%s expected COMPUTER_STALE_SNAPSHOT with 0 dispatches, got val=%s count=%d", tc.mode, res.Value, mutatingDispatched.Load())
				}
			}
		})
	}
}

func TestRuntimeTimeoutPreservesManualHoldAndRequiresFreshObserve(t *testing.T) {
	m := &fakeInputMonitor{}
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: m, CountdownTickInterval: -1})
	defer h.Close()

	dispatched := 0
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, _ Call) (json.RawMessage, error) {
		dispatched++
		return json.RawMessage(`{"content":[]}`), nil
	}, Limits{})
	r.opts.HumanTakeover = h
	r.opts.Operation = HumanTakeoverOperation{OperationID: "timeout-op", RoomID: "A"}

	execute(t, r, "return 1")
	m.Emit(InputSignal{Kind: InputKindKeyboard})
	h.KeepControl()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancel()
	_, err := r.Exec(ctx, ctx, "return 2")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected deadline exceeded during manual hold, got %v", err)
	}
	if snap := h.Snapshot(); !snap.ManualHold || snap.ActiveOperations != 1 {
		t.Fatalf("manual hold lost after Exec timeout: %+v", snap)
	}

	h.ResumeNow()
	res := execute(t, r, `try {await ui.computer.click({pid:500,window_id:77,x:10,y:10});return "sent"}catch(e){return String(e && e.message || e)}`)
	if !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") || dispatched != 0 {
		t.Fatalf("expected post-resume click blocked without fresh observe, val=%s dispatched=%d", res.Value, dispatched)
	}
}

func TestRuntimeFreshObservationNotBypassedByHelpFailedObserveOrNextExec(t *testing.T) {
	for _, mode := range []string{"direct", "help", "failed_observe", "next_exec", "other_window"} {
		t.Run(mode, func(t *testing.T) {
			mon := &fakeInputMonitor{}
			ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor:               mon,
				CountdownTickInterval: -1,
			})
			defer ctrl.Close()

			var clickCalls atomic.Int32
			callNum := 0
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, x Call) (json.RawMessage, error) {
				callNum++
				if x.Method == "click" {
					clickCalls.Add(1)
				}
				if callNum == 1 {
					mon.Emit(InputSignal{Kind: InputKindKeyboard})
					go func() {
						time.Sleep(10 * time.Millisecond)
						ctrl.ResumeNow()
					}()
				}
				if mode == "failed_observe" && callNum == 2 {
					return nil, errors.New("read failed")
				}
				return json.RawMessage(`{"content":[{"type":"text","text":"window_id=77 pid=500 snapshot_id=s1\n[1] AXButton \"Save\""}]}`), nil
			}, Limits{})
			r.opts.HumanTakeover = ctrl
			r.opts.Operation = HumanTakeoverOperation{OperationID: "op-fresh-" + mode, RoomID: "room-fresh"}

			setup := `await ui.computer.get_window_state({pid:500,window_id:77});`
			click := `try { await ui.computer.click({pid:500,window_id:77,x:10,y:10}); return "sent" } catch(e){ return String(e && e.message || e) }`
			switch mode {
			case "help":
				setup += `await ui.help("browser");`
			case "failed_observe":
				setup += `try{await ui.computer.get_window_state({pid:500,window_id:77})}catch(e){}`
			case "other_window":
				setup += `await ui.computer.get_window_state({pid:500,window_id:88});`
			case "next_exec":
				execute(t, r, setup)
				setup = ""
			}
			res := execute(t, r, setup+click)
			if !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") {
				t.Fatalf("mode=%s expected COMPUTER_STALE_SNAPSHOT, got %s", mode, res.Value)
			}
			if clickCalls.Load() != 0 {
				t.Fatalf("mode=%s dispatched %d stale clicks, want 0", mode, clickCalls.Load())
			}
		})
	}
}

func TestRoundThreeStrictObservationAntiSpoofingAndDesktopWindowSet(t *testing.T) {
	cases := []struct {
		name, setup, action, raw string
	}{
		{
			name:   "mismatch",
			setup:  `await ui.computer.get_window_state({pid:500,window_id:77})`,
			action: `await ui.computer.click({pid:500,window_id:77,x:10,y:10})`,
			raw:    `{"content":[{"type":"text","text":"pid=500 window_id=88 snapshot_id=s9\n[1] AXButton"}],"structuredContent":{"pid":500,"window_id":88,"tree":"[1] AXButton"}}`,
		},
		{
			name:   "emptyTextMeta",
			setup:  `await ui.computer.get_window_state({pid:500,window_id:77})`,
			action: `await ui.computer.click({pid:500,window_id:77,x:10,y:10})`,
			raw:    `{"content":[{"type":"text","text":"No window available"}]}`,
		},
		{
			name:   "pidTextSpoof",
			setup:  `await ui.computer.get_window_state({pid:500})`,
			action: `await ui.computer.click({pid:500,window_id:88,x:10,y:10})`,
			raw:    `{"content":[{"type":"text","text":"[1] AXStaticText \"window_id=88\""}]}`,
		},
		{
			name:   "desktopUnlistedPID",
			setup:  `await ui.computer.get_desktop_state({})`,
			action: `await ui.computer.hotkey({pid:999,keys:["cmd","a"]})`,
			raw:    `{"content":[{"type":"text","text":"single window"}],"structuredContent":{"windows":[{"pid":500,"window_id":77}]}}`,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := NewHumanTakeoverController(HumanTakeoverOptions{
				Monitor:               &fakeInputMonitor{},
				CountdownTickInterval: -1,
			})
			defer h.Close()

			var sent atomic.Int32
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
				if c.Method == "click" || c.Method == "hotkey" {
					sent.Add(1)
				}
				return json.RawMessage(tc.raw), nil
			}, Limits{})
			r.opts.HumanTakeover = h
			r.opts.Operation = HumanTakeoverOperation{OperationID: "r3-obs-" + tc.name, RoomID: "A"}
			execute(t, r, "return 1")
			h.KeepControl()
			h.ResumeNow()

			res := execute(t, r, "try{"+tc.setup+";"+tc.action+";return 'sent'}catch(e){return String(e && e.message || e)}")
			if !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") || sent.Load() != 0 {
				t.Fatalf("%s expected COMPUTER_STALE_SNAPSHOT with 0 mutations, got value=%s mutations=%d", tc.name, res.Value, sent.Load())
			}
		})
	}
}

func TestRoundThreeMixedRoomStatesAndDevicePauseScopedStop(t *testing.T) {
	t.Parallel()
	var stopEvents []HumanTakeoverStopEvent
	h := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               &fakeInputMonitor{},
		CountdownTickInterval: -1,
		OnStopControlTarget: func(ev HumanTakeoverStopEvent) {
			stopEvents = append(stopEvents, ev)
		},
	})
	defer h.Close()

	refA, ra := h.AcquireOperationLease(HumanTakeoverOperation{OperationID: "a", RoomID: "A"})
	defer ra()
	refB, rb := h.AcquireOperationLease(HumanTakeoverOperation{OperationID: "b", RoomID: "B"})
	defer rb()

	h.HandleSignal(InputSignal{Kind: InputKindKeyboard})
	p := h.Snapshot().PauseID
	if _, err := h.KeepControlWithStrictTarget(HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p}); err != nil {
		t.Fatal(err)
	}
	snap := h.Snapshot()
	stateA, okA := snap.RoomStates["A"]
	stateB, okB := snap.RoomStates["B"]
	if !okA || !okB {
		t.Fatalf("expected RoomStates for A and B, got %+v", snap.RoomStates)
	}
	if stateA.Status != HumanTakeoverStatusPausedManual || !stateA.ManualHold || stateA.RemainingMs != 0 {
		t.Fatalf("expected room A paused_manual with 0 remainingMs, got %+v", stateA)
	}
	if stateB.Status != HumanTakeoverStatusPausedCountdown || stateB.ManualHold || stateB.RemainingMs <= 0 {
		t.Fatalf("expected room B paused_countdown with >0 remainingMs, got %+v", stateB)
	}

	// Resume room A only; then stop device with room B's pauseId -> ONLY B stops,
	// A remains active and NOT stopped!
	if _, err := h.ResumeNowWithStrictTarget(HumanTakeoverControlTarget{Scope: "room", RoomID: "A", PauseID: p}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{Scope: "device", PauseID: p}); err != nil {
		t.Fatal(err)
	}
	if h.IsStoppedForLease(refA.LeaseToken, refA.OperationID) || h.IsStoppedFor(refA.OperationID) {
		t.Fatal("device stop with room B's pauseId must NOT mark running room A as stopped (R3-P1-01)")
	}
	if !h.IsStoppedForLease(refB.LeaseToken, refB.OperationID) {
		t.Fatal("expected room B to be stopped")
	}
	after := h.Snapshot()
	if after.ActiveOperations != 1 || len(after.ActiveOperationIDs) != 1 || after.ActiveOperationIDs[0] != "a" {
		t.Fatalf("expected only active op [a], got active=%d ids=%v", after.ActiveOperations, after.ActiveOperationIDs)
	}
	if len(stopEvents) != 1 || len(stopEvents[0].Leases) != 1 || stopEvents[0].Leases[0] != refB {
		t.Fatalf("expected stop event containing ONLY lease B (%+v), got %+v", refB, stopEvents)
	}
}

type r3RapidFatalMonitor struct{ starts atomic.Int32 }

func (m *r3RapidFatalMonitor) Start(func(InputSignal)) (bool, error) { return false, nil }
func (m *r3RapidFatalMonitor) Stop()                                 {}
func (m *r3RapidFatalMonitor) StartWithHealth(_ func(InputSignal), fatal func(MonitorStatusEvent)) (MonitorStatusEvent, error) {
	n := m.starts.Add(1)
	emitFatal := func() {
		fatal(MonitorStatusEvent{Health: MonitorHealthUnavailable, Fatal: true, Reason: "helper_exited"})
	}
	if n == 1 {
		time.AfterFunc(5*time.Millisecond, emitFatal)
	} else if n < 7 {
		// Synchronous fatal BEFORE StartWithHealth returns!
		emitFatal()
	}
	return MonitorStatusEvent{Health: MonitorHealthActive}, nil
}

func TestRoundThreeSynchronousFatalDoesNotResetBackoffCounter(t *testing.T) {
	m := &r3RapidFatalMonitor{}
	h := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               m,
		CountdownTickInterval: -1,
		MonitorRestartBackoff: []time.Duration{45 * time.Millisecond},
		MonitorStableDuration: 25 * time.Millisecond,
	})
	defer h.Close()

	rel := h.AcquireOperation()
	defer rel()

	time.Sleep(210 * time.Millisecond)
	if got := m.starts.Load(); got != 2 {
		t.Fatalf("expected exactly 2 starts (initial + 1 configured retry), got %d", got)
	}
	if snap := h.Snapshot(); snap.ListenerHealth != MonitorHealthUnavailable || !snap.ListenerDegraded {
		t.Fatalf("expected unavailable health after retry cap exhausted, got %+v", snap)
	}
}

func TestRoundThreeStrictStopControlRequiresPauseIDAndSeparatesFaultStop(t *testing.T) {
	t.Parallel()
	mon := &fakeInputMonitor{degraded: true}
	h := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		CountdownTickInterval: -1,
	})
	defer h.Close()

	refA, relA := h.AcquireOperationLease(HumanTakeoverOperation{OperationID: "a", RoomID: "A"})
	defer relA()
	snap := h.Snapshot()

	// Unpaused room A with unavailable listener: missing reason/token -> 400.
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{Scope: "room", RoomID: "A"}); !errors.Is(err, ErrInvalidControlTarget) {
		t.Fatalf("expected ErrInvalidControlTarget without pauseId or fault reason, got %v", err)
	}
	// Missing faultStopToken -> 400.
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		Scope:             "room",
		RoomID:            "A",
		FaultStopReason:   "listener_unavailable",
		MonitorGeneration: snap.MonitorGeneration,
	}); !errors.Is(err, ErrInvalidControlTarget) {
		t.Fatalf("expected ErrInvalidControlTarget without faultStopToken, got %v", err)
	}
	tokenA := snap.RoomStates["A"].FaultStopToken
	if tokenA == "" {
		t.Fatalf("expected non-empty room faultStopToken for unavailable listener, got %+v", snap.RoomStates["A"])
	}
	// Wrong monitor generation -> 409.
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		Scope:             "room",
		RoomID:            "A",
		FaultStopReason:   "listener_unavailable",
		FaultStopToken:    tokenA,
		MonitorGeneration: snap.MonitorGeneration + 99,
	}); !errors.Is(err, ErrStalePauseID) {
		t.Fatalf("expected ErrStalePauseID on mismatched monitor generation, got %v", err)
	}
	// Valid unpaused listener_unavailable fault stop -> succeeds!
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		Scope:             "room",
		RoomID:            "A",
		FaultStopReason:   "listener_unavailable",
		FaultStopToken:    tokenA,
		MonitorGeneration: snap.MonitorGeneration,
	}); err != nil {
		t.Fatalf("expected valid listener_unavailable fault stop to succeed, got %v", err)
	}
	if !h.IsStoppedForLease(refA.LeaseToken, refA.OperationID) {
		t.Fatal("expected lease A to be stopped")
	}

	// Healthy monitor + unpaused -> listener_unavailable fault stop MUST fail with 409!
	h2 := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               &fakeInputMonitor{},
		CountdownTickInterval: -1,
	})
	defer h2.Close()
	_, relB := h2.AcquireOperationLease(HumanTakeoverOperation{OperationID: "b", RoomID: "B"})
	defer relB()
	if _, err := h2.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		Scope:           "room",
		RoomID:          "B",
		FaultStopReason: "listener_unavailable",
		FaultStopToken:  "ft-arbitrary",
	}); !errors.Is(err, ErrStalePauseID) {
		t.Fatalf("expected ErrStalePauseID for fault stop when listener is active, got %v", err)
	}
}

func TestRoundFourExtraObserveStrictIdentityValidation(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		raw       string
		wantMut   int32
		wantValue string
	}{
		{
			name:      "quotedHeaderMismatch",
			raw:       `{"content":[{"type":"text","text":"window_id=88 pid=500 title=\"Editor\" snapshot_id=s9\n- [1] AXButton"}]}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
		{
			name:      "quotedHeaderMatch",
			raw:       `{"content":[{"type":"text","text":"window_id=77 pid=500 title=\"Editor\" snapshot_id=s9\n- [1] AXButton"}]}`,
			wantMut:   1,
			wantValue: "sent",
		},
		{
			name:      "quotedTitleSpoofIgnored",
			raw:       `{"content":[{"type":"text","text":"title=\"window_id=77 pid=500\" snapshot_id=s9\n- [1] AXButton"}]}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
		{
			name:      "structuredAndHeaderConflict",
			raw:       `{"content":[{"type":"text","text":"window_id=88 pid=500 snapshot_id=s9\n- [1] AXButton"}],"structuredContent":{"pid":500,"window_id":77}}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
		{
			name:      "noTrustedWindowMetadataInResult",
			raw:       `{"content":[{"type":"text","text":"[1] AXStaticText \"window_id=88\""}]}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
			defer h.Close()
			var sent atomic.Int32
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
				if c.Method == "click" {
					sent.Add(1)
				}
				return json.RawMessage(tc.raw), nil
			}, Limits{})
			r.opts.HumanTakeover = h
			r.opts.Operation = HumanTakeoverOperation{OperationID: "obs-" + tc.name, RoomID: "A"}
			execute(t, r, "return 1")
			h.KeepControl()
			h.ResumeNow()

			res := execute(t, r, `try{await ui.computer.get_window_state({pid:500,window_id:77});await ui.computer.click({pid:500,window_id:77,x:10,y:10});return "sent"}catch(e){return String(e&&e.message||e)}`)
			if sent.Load() != tc.wantMut {
				t.Fatalf("%s: mutations=%d, want %d (value=%s)", tc.name, sent.Load(), tc.wantMut, res.Value)
			}
			if !strings.Contains(string(res.Value), tc.wantValue) {
				t.Fatalf("%s: value=%s, want substring %q", tc.name, res.Value, tc.wantValue)
			}
		})
	}
}

func TestRoundFourRuntimeBatchStepwiseResolution(t *testing.T) {
	t.Parallel()
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
	defer h.Close()
	var sent atomic.Int32
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		if c.Method == "run_actions" {
			sent.Add(1)
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"pid=42 window_id=7 snapshot_id=s2\n[1] AXButton"}],"structuredContent":{"pid":42,"window_id":7,"tree":"[1] AXButton"}}`), nil
	}, Limits{})
	r.opts.HumanTakeover = h
	r.opts.Operation = HumanTakeoverOperation{OperationID: "a", RoomID: "A"}
	_, relB := h.AcquireOperationWithMeta(HumanTakeoverOperation{OperationID: "b", RoomID: "B"})
	defer relB()

	execute(t, r, "return 1")
	p := h.KeepControl()
	if _, err := h.ResumeNowWithStrictTarget(HumanTakeoverControlTarget{RoomID: "A", Scope: "room", PauseID: p.PauseID}); err != nil {
		t.Fatal(err)
	}

	// Observed 42:7 MUST allow run_actions targeting 42:7 through Runtime!
	res := execute(t, r, `try{await ui.computer.get_window_state({pid:42,window_id:7});await ui.computer.run_actions({actions:[{tool:"scroll",pid:42,window_id:7,direction:"down"}]});return "sent"}catch(e){return String(e.message)}`)
	if sent.Load() != 1 || !strings.Contains(string(res.Value), "sent") {
		t.Fatalf("expected observed run_actions batch to succeed via Runtime, dispatched=%d value=%s", sent.Load(), res.Value)
	}

	// Batch mixing observed 42:7 AND unobserved 42:8 MUST be rejected by Runtime!
	sent.Store(0)
	mixed := execute(t, r, `try{await ui.computer.run_actions({actions:[{tool:"scroll",pid:42,window_id:7,direction:"down"},{tool:"click",pid:42,window_id:8,x:5,y:5}]});return "sent"}catch(e){return String(e.message)}`)
	if sent.Load() != 0 || !strings.Contains(string(mixed.Value), "COMPUTER_STALE_SNAPSHOT") {
		t.Fatalf("expected mixed batch with unobserved window 42:8 to fail, dispatched=%d value=%s", sent.Load(), mixed.Value)
	}
}

func TestRoundFourFaultStopTokenRejectsReplacedRoomLease(t *testing.T) {
	t.Parallel()
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{degraded: true}, CountdownTickInterval: -1})
	defer h.Close()

	_, relB := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "B", OperationID: "b"})
	defer relB()
	_, relOld := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "old"})
	oldSnap := h.Snapshot()
	oldToken := oldSnap.RoomStates["A"].FaultStopToken
	if oldToken == "" {
		t.Fatalf("expected faultStopToken for room A, got %+v", oldSnap.RoomStates["A"])
	}
	relOld()

	_, relNew := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "new"})
	defer relNew()
	curSnap := h.Snapshot()
	curToken := curSnap.RoomStates["A"].FaultStopToken
	if curToken == "" || curToken == oldToken {
		t.Fatalf("expected faultStopToken to rotate when room A lease changed: old=%q cur=%q", oldToken, curToken)
	}

	// Stale token captured from old lease MUST be rejected with 409 even though
	// room B kept monitorGeneration unchanged!
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		RoomID:            "A",
		Scope:             "room",
		FaultStopReason:   "listener_unavailable",
		FaultStopToken:    oldToken,
		MonitorGeneration: oldSnap.MonitorGeneration,
	}); !errors.Is(err, ErrStalePauseID) {
		t.Fatalf("expected ErrStalePauseID for replaced lease fault stop, got %v", err)
	}
	if h.IsStoppedFor("new") || h.IsStoppedFor("b") {
		t.Fatalf("stale fault stop must not stop new or B: new=%v b=%v", h.IsStoppedFor("new"), h.IsStoppedFor("b"))
	}

	// Current token stops ONLY room A's new lease, leaving room B untouched.
	if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
		RoomID:            "A",
		Scope:             "room",
		FaultStopReason:   "listener_unavailable",
		FaultStopToken:    curToken,
		MonitorGeneration: curSnap.MonitorGeneration,
	}); err != nil {
		t.Fatalf("expected current faultStopToken to stop room A, got %v", err)
	}
	if !h.IsStoppedFor("new") || h.IsStoppedFor("b") {
		t.Fatalf("expected only new stopped, got new=%v b=%v", h.IsStoppedFor("new"), h.IsStoppedFor("b"))
	}
}

func TestRoundFourSingleRoomMultiplePausedLeasesAlignedModeAndPauseID(t *testing.T) {
	t.Parallel()
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
	defer h.Close()

	a, relA := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "1"})
	defer relA()
	pManual := h.KeepControl()

	b, relB := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "2"})
	defer relB()
	h.HandleSignal(InputSignal{Kind: InputKindKeyboard})

	snap := h.Snapshot()
	rs := snap.RoomStates["A"]
	if rs.Status != HumanTakeoverStatusPausedManual || !rs.ManualHold || rs.RemainingMs != 0 {
		t.Fatalf("expected room A to display primary manual hold, got %+v", rs)
	}
	if rs.PauseID != pManual.PauseID {
		t.Fatalf("room A displayed manual hold must carry manual pauseID %q, got %q", pManual.PauseID, rs.PauseID)
	}

	// Resuming the displayed PauseID MUST resume the displayed manual hold (lease 1),
	// leaving lease 2 in countdown and surfacing lease 2's countdown next!
	if _, err := h.ResumeNowWithStrictTarget(HumanTakeoverControlTarget{
		RoomID:  "A",
		Scope:   "room",
		PauseID: rs.PauseID,
	}); err != nil {
		t.Fatalf("resume displayed pauseID failed: %v", err)
	}
	if h.IsPausedForLease(a.LeaseToken, a.OperationID) {
		t.Fatal("expected manual lease 1 to be resumed by its displayed pauseID")
	}
	if !h.IsPausedForLease(b.LeaseToken, b.OperationID) {
		t.Fatal("expected countdown lease 2 to remain paused")
	}
	nextRS := h.Snapshot().RoomStates["A"]
	if nextRS.Status != HumanTakeoverStatusPausedCountdown || nextRS.ManualHold || nextRS.PauseID == "" || nextRS.PauseID == pManual.PauseID {
		t.Fatalf("expected next snapshot to surface lease 2 countdown with its own pauseID, got %+v", nextRS)
	}
}

func TestRoundFiveStructuredAliasConflictAndAgreement(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		raw       string
		wantMut   int32
		wantValue string
	}{
		{
			name:      "sameWindowAliasesAllowed",
			raw:       `{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{"pid":500,"window_id":77,"windowId":77}}`,
			wantMut:   1,
			wantValue: "sent",
		},
		{
			name:      "snakeCaseWindowAliasOnlyAllowed",
			raw:       `{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{"pid":500,"window_id":77}}`,
			wantMut:   1,
			wantValue: "sent",
		},
		{
			name:      "camelCaseWindowAliasOnlyAllowed",
			raw:       `{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{"pid":500,"windowId":77}}`,
			wantMut:   1,
			wantValue: "sent",
		},
		{
			name:      "conflictingWindowAliasesRejected",
			raw:       `{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{"pid":500,"window_id":77,"windowId":88}}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
		{
			name:      "conflictingPidAliasesRejected",
			raw:       `{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{"pid":500,"app_pid":501,"window_id":77}}`,
			wantMut:   0,
			wantValue: "COMPUTER_STALE_SNAPSHOT",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
			defer h.Close()
			var sent atomic.Int32
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
				if c.Method == "click" {
					sent.Add(1)
				}
				return json.RawMessage(tc.raw), nil
			}, Limits{})
			r.opts.HumanTakeover = h
			r.opts.Operation = HumanTakeoverOperation{OperationID: "alias-" + tc.name, RoomID: "A"}
			execute(t, r, "return 1")
			h.KeepControl()
			h.ResumeNow()

			res := execute(t, r, `try{await ui.computer.get_window_state({pid:500,window_id:77});await ui.computer.click({pid:500,window_id:77,x:10,y:10});return "sent"}catch(e){return String(e&&e.message||e)}`)
			if sent.Load() != tc.wantMut {
				t.Fatalf("%s: mutations=%d, want %d (value=%s)", tc.name, sent.Load(), tc.wantMut, res.Value)
			}
			if !strings.Contains(string(res.Value), tc.wantValue) {
				t.Fatalf("%s: value=%s, want substring %q", tc.name, res.Value, tc.wantValue)
			}
		})
	}
}

func TestRoundFiveRoomControlFullLeaseSetNotShrunkBySessionID(t *testing.T) {
	t.Parallel()

	// 1) Room grows from [browser] -> [browser, desktop]: old token MUST be
	//    rejected (409) BOTH with and without session_id="browser", stopping NOTHING.
	t.Run("grow", func(t *testing.T) {
		t.Parallel()
		h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{degraded: true}, CountdownTickInterval: -1})
		defer h.Close()
		_, relBrowser := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "browser"})
		defer relBrowser()
		snap1 := h.Snapshot()
		tok1 := snap1.RoomStates["A"].FaultStopToken

		_, relDesktop := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"})
		defer relDesktop()
		snap2 := h.Snapshot()
		tok2 := snap2.RoomStates["A"].FaultStopToken
		if tok1 == "" || tok2 == "" || tok1 == tok2 {
			t.Fatalf("expected room fault token to change on grow: tok1=%q tok2=%q", tok1, tok2)
		}

		for _, sid := range []string{"browser", ""} {
			if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
				Scope:             "room",
				RoomID:            "A",
				SessionID:         sid,
				FaultStopReason:   "listener_unavailable",
				FaultStopToken:    tok1,
				MonitorGeneration: snap1.MonitorGeneration,
			}); !errors.Is(err, ErrStalePauseID) {
				t.Fatalf("grow stale token (session=%q): expected ErrStalePauseID, got %v", sid, err)
			}
		}
		if h.IsStoppedFor("browser") || h.IsStoppedFor("desktop") {
			t.Fatalf("stale grow stop must not stop any lease: browser=%v desktop=%v", h.IsStoppedFor("browser"), h.IsStoppedFor("desktop"))
		}

		// Current token stops BOTH active room A leases atomically even if session_id="browser" is passed.
		if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
			Scope:             "room",
			RoomID:            "A",
			SessionID:         "browser",
			FaultStopReason:   "listener_unavailable",
			FaultStopToken:    tok2,
			MonitorGeneration: snap2.MonitorGeneration,
		}); err != nil {
			t.Fatalf("expected valid full-room fault token to succeed, got %v", err)
		}
		if !h.IsStoppedFor("browser") || !h.IsStoppedFor("desktop") {
			t.Fatalf("expected both browser and desktop stopped, got browser=%v desktop=%v", h.IsStoppedFor("browser"), h.IsStoppedFor("desktop"))
		}
	})

	// 2) Room shrinks from [browser, desktop] -> [browser]: old two-lease token
	//    MUST be rejected (409), while current token stops remaining [browser].
	t.Run("shrink", func(t *testing.T) {
		t.Parallel()
		h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{degraded: true}, CountdownTickInterval: -1})
		defer h.Close()
		_, relBrowser := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "browser"})
		defer relBrowser()
		_, relDesktop := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"})
		snapTwo := h.Snapshot()
		tokTwo := snapTwo.RoomStates["A"].FaultStopToken

		relDesktop()
		snapOne := h.Snapshot()
		tokOne := snapOne.RoomStates["A"].FaultStopToken
		if tokTwo == tokOne {
			t.Fatalf("expected room fault token to rotate on shrink: %q", tokOne)
		}
		if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
			Scope:             "room",
			RoomID:            "A",
			SessionID:         "browser",
			FaultStopReason:   "listener_unavailable",
			FaultStopToken:    tokTwo,
			MonitorGeneration: snapTwo.MonitorGeneration,
		}); !errors.Is(err, ErrStalePauseID) {
			t.Fatalf("shrink stale token expected ErrStalePauseID, got %v", err)
		}
		if h.IsStoppedFor("browser") {
			t.Fatal("stale shrink token must not stop browser")
		}
		if _, err := h.StopControlWithStrictTarget(HumanTakeoverControlTarget{
			Scope:             "room",
			RoomID:            "A",
			FaultStopReason:   "listener_unavailable",
			FaultStopToken:    tokOne,
			MonitorGeneration: snapOne.MonitorGeneration,
		}); err != nil {
			t.Fatalf("expected current single-lease token to succeed, got %v", err)
		}
		if !h.IsStoppedFor("browser") {
			t.Fatal("expected browser stopped by current token")
		}
	})

	// 3) Stacked pause: desktop manual p1 + browser countdown p2. Even when
	//    SessionID="browser" is passed, controlling p1 targets desktop cleanly!
	t.Run("stackedPauseWithAdjacentSessionID", func(t *testing.T) {
		t.Parallel()
		h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
		defer h.Close()
		desk, relDesk := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"})
		defer relDesk()
		p1 := h.KeepControl()
		br, relBr := h.AcquireOperationLease(HumanTakeoverOperation{RoomID: "A", OperationID: "browser"})
		defer relBr()
		h.HandleSignal(InputSignal{Kind: InputKindKeyboard})

		if _, err := h.ResumeNowWithStrictTarget(HumanTakeoverControlTarget{
			Scope:     "room",
			RoomID:    "A",
			SessionID: "browser",
			PauseID:   p1.PauseID,
		}); err != nil {
			t.Fatalf("expected resume p1 to succeed even with adjacent session_id, got %v", err)
		}
		if h.IsPausedForLease(desk.LeaseToken, desk.OperationID) {
			t.Fatal("expected desktop lease p1 to be resumed")
		}
		if !h.IsPausedForLease(br.LeaseToken, br.OperationID) {
			t.Fatal("expected browser lease p2 to remain paused")
		}
	})
}

func TestRoundFiveLaunchAppPostResumeReobservationPath(t *testing.T) {
	t.Parallel()
	h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
	defer h.Close()

	var launchSent atomic.Int32
	var scriptSent atomic.Int32
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		switch c.Method {
		case "launch_app":
			launchSent.Add(1)
		case "run_script":
			scriptSent.Add(1)
		}
		return json.RawMessage(`{"content":[{"type":"text","text":"pid=42 window_id=7 snapshot_id=s2\n[1] AXButton"},{"type":"image","data":"aGk=","mimeType":"image/png"}],"structuredContent":{"pid":42,"window_id":7,"tree":"[1] AXButton","windows":[{"pid":42,"window_id":7}]}}`), nil
	}, Limits{})
	r.opts.HumanTakeover = h
	r.opts.Operation = HumanTakeoverOperation{RoomID: "A", OperationID: "desktop"}

	launch := `try{await ui.computer.launch_app({bundle_id:"com.example.Demo"});return "sent"}catch(e){return String(e.message)}`
	// 1) Before pause -> succeeds.
	if res := execute(t, r, launch); !strings.Contains(string(res.Value), "sent") || launchSent.Load() != 1 {
		t.Fatalf("initial launch_app failed: value=%s sent=%d", res.Value, launchSent.Load())
	}

	// 2) After pause+resume WITHOUT re-observation -> MUST still be blocked!
	launchSent.Store(0)
	h.KeepControl()
	h.ResumeNow()
	if res := execute(t, r, launch); !strings.Contains(string(res.Value), "COMPUTER_STALE_SNAPSHOT") || launchSent.Load() != 0 {
		t.Fatalf("unobserved post-resume launch_app must be blocked: value=%s sent=%d", res.Value, launchSent.Load())
	}

	// 3) After valid get_window_state -> launch_app succeeds, while untargeted
	//    run_script remains strictly blocked!
	resWin := execute(t, r, `await ui.computer.get_window_state({pid:42,window_id:7});`+launch)
	if !strings.Contains(string(resWin.Value), "sent") || launchSent.Load() != 1 {
		t.Fatalf("launch_app after get_window_state should succeed: value=%s sent=%d", resWin.Value, launchSent.Load())
	}
	resScript := execute(t, r, `await ui.computer.get_window_state({pid:42,window_id:7});try{await ui.computer.run_script({script:"return 1"});return "sent"}catch(e){return String(e.message)}`)
	if !strings.Contains(string(resScript.Value), "COMPUTER_STALE_SNAPSHOT") || scriptSent.Load() != 0 {
		t.Fatalf("untargeted run_script must stay blocked after single-window observe: value=%s sent=%d", resScript.Value, scriptSent.Load())
	}

	// 4) After another pause+resume and valid get_desktop_state -> launch_app succeeds!
	launchSent.Store(0)
	h.KeepControl()
	h.ResumeNow()
	resDesk := execute(t, r, `await ui.computer.get_desktop_state({});`+launch)
	if !strings.Contains(string(resDesk.Value), "sent") || launchSent.Load() != 1 {
		t.Fatalf("launch_app after get_desktop_state should succeed: value=%s sent=%d", resDesk.Value, launchSent.Load())
	}
}

func TestRoundSixSymmetricMalformedIdentityAliasRejection(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name      string
		fields    string
		wantMut   int32
		wantValue string
	}{
		// Valid aliases (single, mirrored, equal, and explicit null unset alias).
		{"snake", `"pid":500,"window_id":77`, 1, "sent"},
		{"camel", `"pid":500,"windowId":77`, 1, "sent"},
		{"equal", `"pid":500,"app_pid":500,"appPid":500,"window_id":77,"windowId":77`, 1, "sent"},
		{"pidSnake", `"app_pid":500,"windowId":77`, 1, "sent"},
		{"pidCamel", `"appPid":500,"window_id":77`, 1, "sent"},
		{"windowNullFirst", `"pid":500,"window_id":null,"windowId":77`, 1, "sent"},
		{"windowNullLast", `"pid":500,"window_id":77,"windowId":null`, 1, "sent"},
		{"pidNullFirst", `"pid":null,"app_pid":500,"window_id":77`, 1, "sent"},
		{"pidNullLast", `"pid":500,"app_pid":null,"window_id":77`, 1, "sent"},

		// Conflicting positive aliases.
		{"conflictWindow", `"pid":500,"window_id":77,"windowId":88`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"conflictPID", `"pid":500,"appPid":501,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"conflictPID2", `"app_pid":501,"appPid":500,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},

		// Malformed non-null window aliases MUST be rejected symmetrically in BOTH orders.
		{"windowInvalidFirst", `"pid":500,"window_id":"bad","windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowInvalidLast", `"pid":500,"window_id":77,"windowId":"bad"`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowZeroFirst", `"pid":500,"window_id":0,"windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowZeroLast", `"pid":500,"window_id":77,"windowId":0`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowNegFirst", `"pid":500,"window_id":-7,"windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowNegLast", `"pid":500,"window_id":77,"windowId":-7`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowFloatFirst", `"pid":500,"window_id":77.5,"windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowFloatLast", `"pid":500,"window_id":77,"windowId":77.5`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowEmptyFirst", `"pid":500,"window_id":"","windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowEmptyLast", `"pid":500,"window_id":77,"windowId":""`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowObjectFirst", `"pid":500,"window_id":{"id":77},"windowId":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"windowObjectLast", `"pid":500,"window_id":77,"windowId":{"id":77}`, 0, "COMPUTER_STALE_SNAPSHOT"},

		// Malformed non-null PID aliases MUST be rejected symmetrically in BOTH orders.
		{"pidInvalidFirst", `"pid":"bad","app_pid":500,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"pidInvalidLast", `"pid":500,"app_pid":"bad","window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"pidCamelInvalidFirst", `"app_pid":"bad","appPid":500,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"pidCamelInvalidLast", `"app_pid":500,"appPid":"bad","window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"pidZeroFirst", `"pid":0,"appPid":500,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
		{"pidZeroLast", `"pid":500,"appPid":0,"window_id":77`, 0, "COMPUTER_STALE_SNAPSHOT"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			h := NewHumanTakeoverController(HumanTakeoverOptions{Monitor: &fakeInputMonitor{}, CountdownTickInterval: -1})
			defer h.Close()
			var sent atomic.Int32
			r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
				if c.Method == "click" {
					sent.Add(1)
				}
				return json.RawMessage(`{"content":[{"type":"text","text":"[1] AXButton"}],"structuredContent":{` + tc.fields + `}}`), nil
			}, Limits{})
			r.opts.HumanTakeover = h
			r.opts.Operation = HumanTakeoverOperation{OperationID: "r6-id-" + tc.name, RoomID: "A"}
			execute(t, r, "return 1")
			h.KeepControl()
			h.ResumeNow()

			res := execute(t, r, `try{await ui.computer.get_window_state({pid:500,window_id:77});await ui.computer.click({pid:500,window_id:77,x:10,y:10});return "sent"}catch(e){return String(e&&e.message||e)}`)
			if sent.Load() != tc.wantMut {
				t.Fatalf("%s: mutations=%d, want %d (value=%s)", tc.name, sent.Load(), tc.wantMut, res.Value)
			}
			if !strings.Contains(string(res.Value), tc.wantValue) {
				t.Fatalf("%s: value=%s, want substring %q", tc.name, res.Value, tc.wantValue)
			}
		})
	}
}

func TestRoundSevenCountdownTimerDoesNotOvershootMidArmAdvance(t *testing.T) {
	t.Parallel()
	// Stress the exact interleaved sequence where manual ResumeNow() and a
	// second pause happen back-to-back and the clock advances by 3s while the
	// countdown loop is re-arming its timer (R7-P2-01).
	for i := 0; i < 25; i++ {
		clk := newFakeMonoClock()
		mon := &fakeInputMonitor{}
		ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
			Monitor:               mon,
			Clock:                 clk,
			PointerJitterPx:       12,
			CountdownTickInterval: -1,
		})
		rel := ctrl.AcquireOperation()

		mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, IsAnchor: true, X: 0, Y: 0})
		mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 80, Y: 0})
		ctrl.ResumeNow()
		mon.Emit(InputSignal{Kind: InputKindPointer, HasCoords: true, X: 500, Y: 0})
		<-clk.onTimerArmed
		clk.Advance(3 * time.Second)

		deadline := time.Now().Add(time.Second)
		for ctrl.IsPaused() {
			if time.Now().After(deadline) {
				rel()
				ctrl.Close()
				t.Fatalf("iteration %d: countdown overshot deadline and did not auto-resume", i)
			}
			time.Sleep(time.Millisecond)
		}
		rel()
		ctrl.Close()
	}
}
