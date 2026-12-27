package lifecycle

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSleepSettingsDefaultsAndAtomicPersistence(t *testing.T) {
	dir := t.TempDir()
	mgr := NewSleepManager(SleepManagerOptions{StateDir: dir})
	got := mgr.Settings()
	if got.AutoSleepEnabled || got.PTYEmergencyArchiveEnabled {
		t.Fatalf("expected sleep and PTY emergency archive OFF by default, got %+v", got)
	}

	updated, err := mgr.UpdateSettings(SleepSettings{
		AutoSleepEnabled:           true,
		PTYEmergencyArchiveEnabled: true,
		IdleTimeoutSeconds:         900,
		RestShellTimeoutSeconds:    2400,
	})
	if err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}
	if !updated.AutoSleepEnabled || !updated.PTYEmergencyArchiveEnabled || updated.IdleTimeoutSeconds != 900 {
		t.Fatalf("unexpected updated settings: %+v", updated)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(dir, "sleep-settings.json"))
		if err != nil {
			t.Fatalf("stat sleep-settings.json: %v", err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("expected 0600 permissions, got %o", info.Mode().Perm())
		}
	}

	reloaded := NewSleepManager(SleepManagerOptions{StateDir: dir})
	if reloaded.Settings() != updated {
		t.Fatalf("reloaded settings=%+v want %+v", reloaded.Settings(), updated)
	}
}

// TestInvariantI6FortyDaysFourteenTabsZeroAutoClose proves Invariant I6:
// 14 untouched read-only tabs across 40 days, 3 daemon restarts, and a 25h
// clock jump must produce strictly tab.close == 0.
func TestInvariantI6FortyDaysFourteenTabsZeroAutoClose(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 1, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	tabs := make([]SleepCandidate, 14)
	for i := range tabs {
		tabs[i] = SleepCandidate{
			Address:        fmt.Sprintf("t%d", i+1),
			Workspace:      fmt.Sprintf("ws-%d", i%3),
			Cwd:            "/workspace/project",
			Agent:          "claude",
			LastActivityAt: now,
			ReadOnly:       true,
		}
	}

	mgr := NewSleepManager(SleepManagerOptions{StateDir: dir, Now: clock})
	totalClosed := 0
	totalDefaultSlept := 0

	// Simulate 40 days with 3 restarts and a 25-hour clock jump.
	for day := 1; day <= 40; day++ {
		now = now.Add(24 * time.Hour)
		if day == 10 || day == 22 || day == 35 {
			// Restart SleepManager from persisted state.
			mgr = NewSleepManager(SleepManagerOptions{StateDir: dir, Now: clock})
		}
		if day == 17 {
			now = now.Add(25 * time.Hour)
		}
		summary := mgr.EvaluateIdleTick(context.Background(), tabs)
		totalClosed += summary.ClosedTabs
		totalDefaultSlept += len(summary.SleptAddresses)
	}

	if totalClosed != 0 {
		t.Fatalf("Invariant I6 violated: ClosedTabs=%d, want 0", totalClosed)
	}
	if totalDefaultSlept != 0 {
		t.Fatalf("Owner Decision #2 violated: default opt-out slept %d tabs, want 0", totalDefaultSlept)
	}

	// Even when the owner explicitly enables auto_sleep_enabled, tabs may sleep
	// gracefully but active tabs are NEVER timed-closed (ClosedTabs == 0).
	if _, err := mgr.UpdateSettings(SleepSettings{
		AutoSleepEnabled:           true,
		PTYEmergencyArchiveEnabled: false,
		IdleTimeoutSeconds:         600,
		RestShellTimeoutSeconds:    1200,
	}); err != nil {
		t.Fatalf("enable auto sleep: %v", err)
	}
	summary := mgr.EvaluateIdleTick(context.Background(), tabs)
	if summary.ClosedTabs != 0 {
		t.Fatalf("Invariant I6 violated even with auto_sleep_enabled=true: ClosedTabs=%d, want 0", summary.ClosedTabs)
	}
	if len(summary.SleptAddresses) != 14 {
		t.Fatalf("expected 14 idle tabs to enter Tier 1 sleep when opted in, got %d", len(summary.SleptAddresses))
	}
}

func TestInvariantI11TypedIntoAndChildProcessGuardAndWakeCarry(t *testing.T) {
	now := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	exitSent := 0
	childBusy := true
	woke := 0

	mgr := NewSleepManager(SleepManagerOptions{
		StateDir: t.TempDir(),
		Now:      clock,
		Ops: SleepOps{
			HasActiveChildProcess: func(_ context.Context, _ string) (bool, error) {
				return childBusy, nil
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitSent++
				return nil
			},
			WakeTerminal: func(_ context.Context, _ SleepPaneState, _ string) error {
				woke++
				return nil
			},
		},
	})
	_, _ = mgr.UpdateSettings(SleepSettings{AutoSleepEnabled: true, IdleTimeoutSeconds: 300})

	cand := SleepCandidate{
		Address:        "t1",
		Agent:          "claude",
		LastActivityAt: now.Add(-1 * time.Hour),
		ResumeCmd:      "claude --resume abc",
	}

	// 1. Active child process blocks Tier 1 sleep.
	if _, slept, err := mgr.SleepPane(context.Background(), cand, false); err != nil || slept {
		t.Fatalf("expected active child process to prevent sleep, slept=%v err=%v", slept, err)
	}
	childBusy = false

	// 2. TypedInto within 60s classifies exit as user_initiated and blocks sleep (I11).
	mgr.RecordTypedInto("t1")
	now = now.Add(30 * time.Second)
	if got := mgr.ClassifyExit("t1"); got != ExitKindUserInitiated {
		t.Fatalf("expected user_initiated within 60s, got %s", got)
	}
	if _, slept, err := mgr.SleepPane(context.Background(), cand, false); err != nil || slept {
		t.Fatalf("expected recent TypedInto to block sleep, slept=%v err=%v", slept, err)
	}

	// 3. After 61s, exit is recoverable and SleepPane succeeds.
	now = now.Add(31 * time.Second)
	if got := mgr.ClassifyExit("t1"); got != ExitKindRecoverable {
		t.Fatalf("expected recoverable after 60s, got %s", got)
	}
	st, slept, err := mgr.SleepPane(context.Background(), cand, false)
	if err != nil || !slept || !st.Sleeping || exitSent != 1 {
		t.Fatalf("expected Tier 1 sleep to succeed, st=%+v slept=%v exitSent=%d err=%v", st, slept, exitSent, err)
	}

	// 4. WakePane wakes on first message and establishes 60s anti-flicker carry window.
	wokeState, didWake, err := mgr.WakePane(context.Background(), "t1", "continue")
	if err != nil || !didWake || wokeState.Sleeping || woke != 1 {
		t.Fatalf("expected wake to succeed, state=%+v didWake=%v woke=%d err=%v", wokeState, didWake, woke, err)
	}
	// Attempting immediate re-sleep within 60s carry window must be suppressed.
	now = now.Add(20 * time.Second)
	if _, reslept, err := mgr.SleepPane(context.Background(), cand, false); err != nil || reslept {
		t.Fatalf("expected 60s carry window to suppress immediate re-sleep, reslept=%v err=%v", reslept, err)
	}
}

func TestHMACOSC7577RejectsSpoofCrossPaneAndReplay(t *testing.T) {
	now := time.Date(2026, 12, 25, 11, 0, 0, 0, time.UTC)
	mgr := NewSleepManager(SleepManagerOptions{
		StateDir: t.TempDir(),
		Now:      func() time.Time { return now },
	})

	beacon, err := mgr.SignRestBeacon("t7", "resting", "nonce-abc12345")
	if err != nil {
		t.Fatalf("SignRestBeacon: %v", err)
	}

	// Forged MAC from untrusted terminal stdout MUST fail.
	forged := "\x1b]7577;state=resting;pane=t7;nonce=nonce-forged11;mac=" + strings.Repeat("a", 64) + "\x07"
	if _, ok := mgr.VerifyRestBeacon("t7", forged); ok {
		t.Fatal("expected forged OSC 7577 beacon to be rejected")
	}

	// Cross-pane replay MUST fail.
	if _, ok := mgr.VerifyRestBeacon("t8", beacon); ok {
		t.Fatal("expected cross-pane OSC 7577 beacon to be rejected")
	}

	// Valid beacon succeeds and marks pane resting.
	state, ok := mgr.VerifyRestBeacon("t7", beacon)
	if !ok || state != "resting" || !mgr.IsSleeping("t7") {
		t.Fatalf("expected valid OSC 7577 beacon to succeed, state=%q ok=%v sleeping=%v", state, ok, mgr.IsSleeping("t7"))
	}

	// Replaying the exact same nonce MUST fail to prevent restart storms.
	if _, ok := mgr.VerifyRestBeacon("t7", beacon); ok {
		t.Fatal("expected replayed OSC 7577 nonce to be rejected")
	}

	// Valid wake beacon clears resting state.
	wakeBeacon, err := mgr.SignRestBeacon("t7", "waking", "nonce-wake9999")
	if err != nil {
		t.Fatalf("SignRestBeacon wake: %v", err)
	}
	state, ok = mgr.VerifyRestBeacon("t7", wakeBeacon)
	if !ok || state != "waking" || mgr.IsSleeping("t7") {
		t.Fatalf("expected valid wake beacon to clear sleep, state=%q ok=%v sleeping=%v", state, ok, mgr.IsSleeping("t7"))
	}

	if runtime.GOOS != "windows" {
		cmd, err := mgr.PrepareRestShellCommand("t7")
		if err != nil {
			t.Fatalf("PrepareRestShellCommand: %v", err)
		}
		if len(cmd.Argv) < 2 || cmd.Argv[0] != "/bin/sh" {
			t.Fatalf("unexpected rest shell argv: %+v", cmd.Argv)
		}
		if _, err := os.Stat(cmd.ScriptPath); err != nil {
			t.Fatalf("expected linger-rest.sh to exist: %v", err)
		}
	}
}

func TestInvariantI1PTYEmergencyArchiveGuards(t *testing.T) {
	base := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	usageLow := &PTYUsage{Used: 460, Max: 512, Reserve: ComputePTYReserve(512)} // free=52 < reserve=102

	candidates := []EmergencyArchiveCandidate{
		{Address: "t-active", Workspace: "ws-1", Sleeping: false, Viewed: false, CreatedAt: base.Add(-5 * time.Hour)},
		{Address: "t-solo", Workspace: "ws-solo", Sleeping: true, Viewed: false, SleptAt: base.Add(-4 * time.Hour)},
		{Address: "t-viewed", Workspace: "ws-1", Sleeping: true, Viewed: true, SleptAt: base.Add(-3 * time.Hour)},
		{Address: "t-sleep-old", Workspace: "ws-1", Sleeping: true, Viewed: false, SleptAt: base.Add(-2 * time.Hour)},
		{Address: "t-sleep-new", Workspace: "ws-1", Sleeping: true, Viewed: false, SleptAt: base.Add(-1 * time.Hour)},
	}

	// Default disabled MUST NOT archive.
	decDefault := EvaluatePTYEmergencyArchive(DefaultSleepSettings(), usageLow, candidates)
	if decDefault.ShouldArchive {
		t.Fatalf("expected disabled default to never emergency-archive, got %+v", decDefault)
	}

	// Enabled with sufficient headroom MUST NOT archive.
	enabled := SleepSettings{PTYEmergencyArchiveEnabled: true}
	usageOK := &PTYUsage{Used: 200, Max: 512, Reserve: ComputePTYReserve(512)}
	decOK := EvaluatePTYEmergencyArchive(enabled, usageOK, candidates)
	if decOK.ShouldArchive {
		t.Fatalf("expected sufficient PTY headroom not to archive, got %+v", decOK)
	}

	// Enabled + low PTYs selects ONLY t-sleep-old (skips active, solo workspace, viewed, newer sleep).
	dec := EvaluatePTYEmergencyArchive(enabled, usageLow, candidates)
	if !dec.ShouldArchive || dec.Candidate.Address != "t-sleep-old" {
		t.Fatalf("expected t-sleep-old to be selected, got %+v", dec)
	}

	// If only active/solo/viewed tabs exist, MUST NOT archive anything.
	noEligible := candidates[:3]
	decNone := EvaluatePTYEmergencyArchive(enabled, usageLow, noEligible)
	if decNone.ShouldArchive {
		t.Fatalf("expected no eligible candidate when only active/solo/viewed exist, got %+v", decNone)
	}
}

func TestParkedHoldsLRU32AndMobile15sGrace(t *testing.T) {
	now := time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)
	holds := NewParkedHolds(MaxParkedHolds, func() time.Time { return now })

	holds.Park("m1", 80, 24, true)
	now = now.Add(14 * time.Second)
	if h, ok := holds.Active("m1"); !ok || h.Cols != 80 {
		t.Fatalf("expected mobile hold active at 14s, got ok=%v h=%+v", ok, h)
	}
	now = now.Add(2 * time.Second)
	if _, ok := holds.Active("m1"); ok {
		t.Fatal("expected mobile hold expired after 15s grace")
	}

	// Fill 40 desktop holds; LRU cap 32 must evict oldest 8.
	for i := 0; i < 40; i++ {
		holds.Park(fmt.Sprintf("d%d", i), 120, 40, false)
	}
	if holds.Len() != 32 {
		t.Fatalf("expected LRU len=32, got %d", holds.Len())
	}
	if _, ok := holds.Active("d0"); ok {
		t.Fatal("expected oldest entry d0 to be evicted from LRU 32")
	}
	if _, ok := holds.Active("d39"); !ok {
		t.Fatal("expected newest entry d39 to remain in LRU 32")
	}
}

func TestRestShellExecLineRejectsCommandSubstitutionAndControlChars(t *testing.T) {
	if _, ok := POSIXShellQuote("/tmp/ok\nwhoami"); ok {
		t.Fatal("expected newline in path to be rejected by POSIXShellQuote")
	}
	if _, ok := POSIXShellQuote("/tmp/ok\rwhoami"); ok {
		t.Fatal("expected CR in path to be rejected by POSIXShellQuote")
	}
	if _, ok := POSIXShellQuote("/tmp/ok\x00whoami"); ok {
		t.Fatal("expected NUL in path to be rejected by POSIXShellQuote")
	}
	quoted, ok := POSIXShellQuote("/tmp/a'b/$(touch pwn)")
	if !ok || quoted != `'/tmp/a'\''b/$(touch pwn)'` {
		t.Fatalf("unexpected POSIXShellQuote output: %q (ok=%v)", quoted, ok)
	}
	if line := RestShellExecLine(RestShellCommand{ScriptPath: "/tmp/bad\nline"}); line != "" {
		t.Fatalf("expected control-char script path to return empty exec line, got %q", line)
	}

	if runtime.GOOS == "windows" {
		return
	}

	workDir := t.TempDir()
	evilStateDir := filepath.Join(workDir, "dir-$(touch pwn1)-`touch pwn2`-o'ne")
	if err := os.MkdirAll(evilStateDir, 0700); err != nil {
		t.Fatalf("mkdir evil state dir: %v", err)
	}
	mgr := NewSleepManager(SleepManagerOptions{StateDir: evilStateDir})
	restCmd, err := mgr.PrepareRestShellCommand("t1")
	if err != nil {
		t.Fatalf("PrepareRestShellCommand: %v", err)
	}
	line := RestShellExecLine(restCmd)
	if !strings.HasPrefix(line, "exec /bin/sh '") {
		t.Fatalf("expected POSIX single-quoted exec line, got %q", line)
	}

	// Execute the generated /bin/sh line verbatim with empty stdin so linger-rest.sh
	// emits its beacon and exits cleanly on EOF without executing substitutions.
	cmd := exec.Command("/bin/sh", "-c", line)
	cmd.Dir = workDir
	cmd.Stdin = strings.NewReader("")
	env := append([]string(nil), os.Environ()...)
	for k, v := range restCmd.Env {
		env = append(env, k+"="+v)
	}
	cmd.Env = env
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("executing RestShellExecLine failed: %v (out=%q)", err, string(out))
	}
	for _, marker := range []string{"pwn1", "pwn2"} {
		if _, err := os.Stat(filepath.Join(workDir, marker)); !os.IsNotExist(err) {
			t.Fatalf("command substitution executed! marker %s exists", marker)
		}
	}
	if !strings.Contains(string(out), "\x1b]7577;state=resting;") {
		t.Fatalf("expected linger-rest.sh OSC 7577 beacon output, got %q", string(out))
	}
}

func TestSleepPaneAbortsWhenViewedDuringGracefulExit(t *testing.T) {
	now := time.Date(2026, 12, 25, 18, 0, 0, 0, time.UTC)
	var viewed atomic.Bool
	exitCalls := 0

	mgr := NewSleepManager(SleepManagerOptions{
		StateDir: t.TempDir(),
		Now:      func() time.Time { return now },
		Ops: SleepOps{
			IsViewed: func(address string) bool {
				return address == "t1" && viewed.Load()
			},
			SendGracefulExit: func(_ context.Context, _, _ string) error {
				exitCalls++
				// Simulate a viewer attaching to t1 while graceful-exit RPC is in flight.
				viewed.Store(true)
				return nil
			},
		},
	})
	if _, err := mgr.UpdateSettings(SleepSettings{
		AutoSleepEnabled:        true,
		IdleTimeoutSeconds:      300,
		RestShellTimeoutSeconds: 600,
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	cand := SleepCandidate{
		Address:        "t1",
		Agent:          "claude",
		LastActivityAt: now.Add(-1 * time.Hour),
		IsViewed:       false,
	}
	st, slept, err := mgr.SleepPane(t.Context(), cand, false)
	if err != nil {
		t.Fatalf("SleepPane returned unexpected error: %v", err)
	}
	if slept || st.Sleeping || mgr.IsSleeping("t1") {
		t.Fatalf("expected sleep aborted when pane became viewed during graceful exit, slept=%v st=%+v isSleeping=%v", slept, st, mgr.IsSleeping("t1"))
	}
	if exitCalls != 1 {
		t.Fatalf("expected 1 graceful exit attempt, got %d", exitCalls)
	}

	// While viewed remains true, subsequent SleepPane and EvaluateIdleTick must not even invoke SendGracefulExit.
	summary := mgr.EvaluateIdleTick(t.Context(), []SleepCandidate{cand})
	if len(summary.SleptAddresses) != 0 || mgr.IsSleeping("t1") {
		t.Fatalf("expected viewed pane skipped during idle tick, summary=%+v", summary)
	}
	if exitCalls != 1 {
		t.Fatalf("expected viewed pane to skip graceful exit RPC, got %d calls", exitCalls)
	}
}
