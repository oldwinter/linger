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

func TestHumanTakeoverManualHoldSurvivesShortReleaseAndReacquire(t *testing.T) {
	t.Parallel()
	clk := newFakeMonoClock()
	mon := &fakeInputMonitor{}
	ctrl := NewHumanTakeoverController(HumanTakeoverOptions{
		Monitor:               mon,
		Clock:                 clk,
		CountdownTickInterval: -1,
	})
	defer ctrl.Close()

	rel := ctrl.AcquireOperation()
	ctrl.KeepControl()
	rel()

	// Re-acquiring after short release preserves manual hold until ResumeNow/StopControl.
	rel2 := ctrl.AcquireOperation()
	defer rel2()
	if !ctrl.IsPaused() || ctrl.Snapshot().Status != HumanTakeoverStatusPausedManual {
		t.Fatalf("expected manual hold preserved across release/reacquire, got %+v", ctrl.Snapshot())
	}
	ctrl.ResumeNow()
	if ctrl.IsPaused() {
		t.Fatal("expected ResumeNow to release preserved manual hold")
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
