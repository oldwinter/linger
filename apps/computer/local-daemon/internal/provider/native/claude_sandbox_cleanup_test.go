package native

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
)

func TestClaudeResidentSandboxCleanupLeaseRetentionAcrossParkedTurns(t *testing.T) {
	origApply := applySandboxFn
	t.Cleanup(func() {
		_, _ = StopAllParkedResidents()
		applySandboxFn = origApply
	})

	newFakeSandboxProfile := func(t *testing.T, rootDir string, onApply func() func()) (Profile, *[]func(), *sync.Mutex) {
		t.Helper()
		sessionRoot := filepath.Join(rootDir, "sessions")
		env := map[string]string{
			"CLAUDE_FAKE_DIR":     rootDir,
			"CLAUDE_FAKE_SESSION": claudeTestSession,
			claudeSessionRoot:     sessionRoot,
		}
		profile := claudeFakeProfile(t, "resident", env)
		profile.SandboxPolicy = &sandbox.Policy{
			ReadOnlyPaths: []string{filepath.Join(rootDir, ".claude", "settings.json")},
			WritablePaths: []string{rootDir},
		}
		var opMu sync.Mutex
		var opCleanups []func()
		profile.OnSandboxCleanup = func(fn func()) {
			if fn == nil {
				return
			}
			opMu.Lock()
			opCleanups = append(opCleanups, fn)
			opMu.Unlock()
		}
		applySandboxFn = func(_ *exec.Cmd, _ sandbox.Policy, _ sandbox.ApplyOptions) (sandbox.Applied, error) {
			return sandbox.Applied{
				Enforced: true,
				Backend:  sandbox.BackendWindowsACLJob,
				Cleanup:  onApply(),
			}, nil
		}
		return profile, &opCleanups, &opMu
	}

	drainSimulatedExecutorFinish := func(opCleanups *[]func(), opMu *sync.Mutex) {
		opMu.Lock()
		pending := *opCleanups
		*opCleanups = nil
		opMu.Unlock()
		for i := len(pending) - 1; i >= 0; i-- {
			pending[i]()
		}
	}

	awaitProcessDrained := func(t *testing.T, proc *claudeProcess) {
		t.Helper()
		if proc == nil {
			return
		}
		proc.mu.Lock()
		ownerDone := proc.ownerDone
		readerActive := proc.readerActive
		proc.mu.Unlock()
		waitCh := func(label string, ch <-chan struct{}) {
			if ch == nil {
				return
			}
			select {
			case <-ch:
			case <-time.After(5 * time.Second):
				t.Fatalf("timed out waiting for Claude process %s to drain", label)
			}
		}
		waitCh("releaseDone", proc.releaseDone)
		if readerActive {
			waitCh("readerDone", proc.readerDone)
			waitCh("watcherDone", proc.watcherDone)
		}
		waitCh("leaderDone", proc.leaderDone)
		waitCh("stderrDone", proc.stderrDone)
		waitCh("ownerDone", ownerDone)
	}

	t.Run("parked_turn_retains_lease_across_adoption_and_releases_once_on_retire", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)
		t.Cleanup(func() { _, _ = StopAllParkedResidents() })

		var applyCalls atomic.Int32
		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, opCleanups, opMu := newFakeSandboxProfile(t, rootDir, func() func() {
			applyCalls.Add(1)
			return func() { cleanupCalls.Add(1) }
		})

		// Turn 1 spawns resident and parks it.
		_, out1 := claudeFinish(t, claudeStart(t, profile, "turn 1", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out1.Status != statusCompleted || out1.ExitConfirmed || out1.ExitUnconfirmed {
			t.Fatalf("Turn 1 outcome = %+v, want completed+parked (ExitConfirmed=false)", out1)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("Turn 1 did not leave Claude resident parked")
		}
		// Simulate Executor.Start's finish() draining per-Operation cleanups.
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if got := applyCalls.Load(); got != 1 {
			t.Fatalf("Turn 1 applyCalls = %d, want 1", got)
		}
		if got := cleanupCalls.Load(); got != 0 {
			t.Fatalf("sandbox cleanup ran during Turn 1 finish() while resident is parked: count=%d", got)
		}

		// Turn 2 adopts the parked resident (no new sandbox.Apply) and re-parks.
		_, out2 := claudeFinish(t, claudeStart(t, profile, "turn 2", RunSpec{
			ResumeID:          claudeTestSession,
			ResumeRequired:    true,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out2.Status != statusCompleted || out2.ExitConfirmed || out2.ExitUnconfirmed || out2.Output != "done 2" {
			t.Fatalf("Turn 2 outcome = %+v, want completed+parked with reused output 'done 2'", out2)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("Turn 2 did not keep Claude resident parked")
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if got := applyCalls.Load(); got != 1 {
			t.Fatalf("Turn 2 unexpectedly re-spawned instead of adopting resident: applyCalls=%d", got)
		}
		if got := cleanupCalls.Load(); got != 0 {
			t.Fatalf("sandbox cleanup ran during Turn 2 finish() while resident is still parked: count=%d", got)
		}

		// Retire parked resident -> cleanup must execute exactly once.
		parkedProc, _, ok := residentEntryOf(claudeResidents, filepath.Join(rootDir, "sessions"))
		if !ok || parkedProc == nil {
			t.Fatal("expected parked Claude resident entry before retire")
		}
		if err := StopParkedClaudeResidentForCredentials(filepath.Join(rootDir, "sessions")); err != nil {
			t.Fatalf("StopParkedClaudeResidentForCredentials: %v", err)
		}
		awaitProcessDrained(t, parkedProc)
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after resident retire = %d, want 1", got)
		}
		// Repeated stops must be idempotent.
		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after repeated stop = %d, want 1", got)
		}
	})

	t.Run("prestart_retains_lease_until_adoption_and_retire", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)
		t.Cleanup(func() { _, _ = StopAllParkedResidents() })

		var applyCalls atomic.Int32
		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, opCleanups, opMu := newFakeSandboxProfile(t, rootDir, func() func() {
			applyCalls.Add(1)
			return func() { cleanupCalls.Add(1) }
		})

		_, preOut := claudeFinish(t, claudeStart(t, profile, "", RunSpec{
			PrepareOnly:     true,
			AssignSessionID: claudeTestSession,
		}), 15*time.Second)
		if preOut.Status != statusCompleted || !preOut.Parked {
			t.Fatalf("prestart outcome = %+v, want completed+Parked", preOut)
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if applyCalls.Load() != 1 || cleanupCalls.Load() != 0 {
			t.Fatalf("after prestart: apply=%d cleanup=%d, want 1/0", applyCalls.Load(), cleanupCalls.Load())
		}

		// Adopt prestarted resident on Turn 1.
		_, out1 := claudeFinish(t, claudeStart(t, profile, "adopt prestart", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out1.Status != statusCompleted || out1.ExitConfirmed || out1.ExitUnconfirmed {
			t.Fatalf("adopted Turn 1 outcome = %+v, want completed+parked (ExitConfirmed=false)", out1)
		}
		if live, _ := claudeResidents.peek(filepath.Join(rootDir, "sessions"), func(*claudeProcess) []string { return nil }); !live {
			t.Fatal("adopted Turn 1 did not keep prestarted Claude resident parked")
		}
		drainSimulatedExecutorFinish(opCleanups, opMu)
		if applyCalls.Load() != 1 || cleanupCalls.Load() != 0 {
			t.Fatalf("after adopted Turn 1: apply=%d cleanup=%d, want 1/0", applyCalls.Load(), cleanupCalls.Load())
		}

		parkedProc, _, ok := residentEntryOf(claudeResidents, filepath.Join(rootDir, "sessions"))
		if !ok || parkedProc == nil {
			t.Fatal("expected parked prestarted Claude resident entry before retire")
		}
		if _, err := StopAllParkedResidents(); err != nil {
			t.Fatalf("StopAllParkedResidents: %v", err)
		}
		awaitProcessDrained(t, parkedProc)
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after prestarted resident retire = %d, want 1", got)
		}
	})

	t.Run("non_parked_turn_releases_lease_on_exit", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 0)

		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, _, _ := newFakeSandboxProfile(t, rootDir, func() func() {
			return func() { cleanupCalls.Add(1) }
		})

		_, out := claudeFinish(t, claudeStart(t, profile, "one-shot", RunSpec{
			AssignSessionID:   claudeTestSession,
			ExposeTurnStarted: true,
		}), 15*time.Second)
		if out.Status != statusCompleted || !out.ExitConfirmed {
			t.Fatalf("non-parked outcome = %+v, want completed+ExitConfirmed", out)
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after non-parked exit = %d, want 1", got)
		}
	})

	t.Run("launch_failure_releases_lease_immediately", func(t *testing.T) {
		withResidentCap(t, claudeResidents, 2)

		var cleanupCalls atomic.Int32
		rootDir := t.TempDir()
		profile, _, _ := newFakeSandboxProfile(t, rootDir, func() func() {
			return func() { cleanupCalls.Add(1) }
		})
		profile.RetainProcessTemp = func() (func() error, error) {
			return nil, errors.New("simulated retain temp failure")
		}

		rt := newClaudeRuntime(profile)
		_, err := rt.Start(context.Background(), "hello", RunSpec{
			AssignSessionID: claudeTestSession,
			ClaudePolicy:    &ClaudeToolPolicy{},
		})
		if err == nil {
			t.Fatal("expected Start to fail when RetainProcessTemp fails")
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls after launch failure = %d, want 1 (zero lease leak)", got)
		}
	})
}

func TestResidentSandboxFingerprintIncludesSealedFilesInWritableDirs(t *testing.T) {
	root := t.TempDir()
	base := Profile{
		SandboxPolicy: &sandbox.Policy{
			WritablePaths: []string{root},
		},
	}
	sealed := Profile{
		SandboxPolicy: &sandbox.Policy{
			WritablePaths:             []string{root},
			SealedFilesInWritableDirs: []string{filepath.Join(root, ".claude", "settings.json")},
		},
	}
	if residentSandboxFingerprint(base) == residentSandboxFingerprint(sealed) {
		t.Fatal("residentSandboxFingerprint must distinguish policies with different SealedFilesInWritableDirs")
	}
}

type controllableClaudeGroup struct {
	allowEmpty atomic.Bool
	waitChecks atomic.Int32
	killCount  atomic.Int32
	released   atomic.Int32
}

func (g *controllableClaudeGroup) signal(sig syscall.Signal) error {
	if sig == syscall.SIGKILL {
		g.killCount.Add(1)
	}
	return nil
}

func (g *controllableClaudeGroup) waitEmpty(time.Duration) bool {
	g.waitChecks.Add(1)
	return g.allowEmpty.Load()
}

func (g *controllableClaudeGroup) release() {
	g.released.Add(1)
}

func TestClaudeDetachedReaperReleasesSandboxCleanupsOnLateExitKeyedAndKeyless(t *testing.T) {
	t.Cleanup(func() {
		_, _ = StopAllParkedResidents()
	})

	cases := []struct {
		name      string
		keyed     bool
		viaReader bool
	}{
		{name: "keyed_unconfirmed_reader_exit", keyed: true, viaReader: true},
		{name: "keyless_unconfirmed_reader_exit", keyed: false, viaReader: true},
		{name: "keyed_unconfirmed_direct_stop", keyed: true, viaReader: false},
		{name: "keyless_unconfirmed_direct_stop", keyed: false, viaReader: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			withResidentCap(t, claudeResidents, 4)

			group := &controllableClaudeGroup{}
			t.Cleanup(func() { group.allowEmpty.Store(true) })

			proc := claudeNewProcess(group, claudeQuietLogger())
			proc.killWait = 20 * time.Millisecond
			proc.grace = 20 * time.Millisecond
			proc.pipeWait = 20 * time.Millisecond
			proc.shape = &claudeShape{}
			sessionRoot := ""
			if tc.keyed {
				sessionRoot = filepath.Join(t.TempDir(), "sessions")
				proc.res.bind(sessionRoot, Profile{})
				t.Cleanup(func() { claudeResidents.forget(proc) })
			}

			var cleanupCalls atomic.Int32
			cleanupDone := make(chan struct{})
			proc.sandboxCleanups = []func(){
				func() {
					if cleanupCalls.Add(1) == 1 {
						close(cleanupDone)
					}
				},
			}

			if tc.viaReader {
				outR, outW := io.Pipe()
				inR, inW := io.Pipe()
				t.Cleanup(func() {
					_ = outR.Close()
					_ = outW.Close()
					_ = inR.Close()
					_ = inW.Close()
				})
				proc.stdout = outR
				proc.stdin = inW
				close(proc.leaderDone)
				close(proc.stderrDone)
				proc.startReader()
				_ = outW.Close()
				select {
				case <-proc.readerDone:
				case <-time.After(3 * time.Second):
					t.Fatal("timed out waiting for closeEventStream to finish")
				}
			} else {
				if proc.stop() {
					t.Fatal("expected initial stop() to return false while descendants remain alive")
				}
				if tc.keyed {
					claudeResidents.hold(proc)
				}
			}

			// Wait until the detached reaper has polled multiple times while
			// descendants are still alive, proving leases are NOT released early.
			pollDeadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(pollDeadline) && group.waitChecks.Load() < 3 {
				time.Sleep(10 * time.Millisecond)
			}
			if group.waitChecks.Load() < 3 {
				t.Fatalf("expected detached reaper to poll while tree is alive, got waitChecks=%d", group.waitChecks.Load())
			}
			if got := cleanupCalls.Load(); got != 0 {
				t.Fatalf("sandboxCleanups released early while descendants still alive: calls=%d", got)
			}
			if tc.keyed {
				if owner, retiring, ok := residentEntryOf(claudeResidents, sessionRoot); !ok || !retiring || owner != proc {
					t.Fatalf("keyed unconfirmed resident not held as retiring: owner=%v retiring=%v ok=%v", owner, retiring, ok)
				}
			}

			// Now let descendants exit WITHOUT issuing any second stop() or take().
			group.allowEmpty.Store(true)
			select {
			case <-cleanupDone:
			case <-time.After(3 * time.Second):
				t.Fatalf("detached reaper did not release sandboxCleanups after late exit (waitChecks=%d kills=%d)", group.waitChecks.Load(), group.killCount.Load())
			}

			// Wait briefly for finalizeConfirmed + forget to finish after releaseResources.
			confirmDeadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(confirmDeadline) {
				tableCleared := !tc.keyed
				if tc.keyed {
					_, _, present := residentEntryOf(claudeResidents, sessionRoot)
					tableCleared = !present
				}
				if proc.res.isConfirmedStopped() && tableCleared {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if !proc.res.isConfirmedStopped() {
				t.Fatal("detached reaper did not mark residency confirmed stopped")
			}
			if tc.keyed {
				if _, _, present := residentEntryOf(claudeResidents, sessionRoot); present {
					t.Fatal("detached reaper did not forget confirmed retiring resident")
				}
			}
			if got := cleanupCalls.Load(); got != 1 {
				t.Fatalf("sandboxCleanups call count = %d, want 1", got)
			}
			// Subsequent stop must return true immediately without double-releasing.
			if !proc.stop() {
				t.Fatal("subsequent stop() after detached reap returned false")
			}
			if got := cleanupCalls.Load(); got != 1 {
				t.Fatalf("sandboxCleanups double-released after subsequent stop(): calls=%d", got)
			}
		})
	}
}

func TestClaudeConcurrentStopWaitsForInFlightSandboxCleanup(t *testing.T) {
	t.Run("two_concurrent_stops_wait_for_blocking_cleanup", func(t *testing.T) {
		group := &controllableClaudeGroup{}
		group.allowEmpty.Store(true)
		proc := claudeNewProcess(group, claudeQuietLogger())
		proc.killWait = 50 * time.Millisecond
		proc.grace = 50 * time.Millisecond
		proc.pipeWait = 50 * time.Millisecond

		cleanupEntered := make(chan struct{})
		releaseCleanup := make(chan struct{})
		var cleanupFinished atomic.Bool
		var cleanupCalls atomic.Int32
		proc.sandboxCleanups = []func(){
			func() {
				if cleanupCalls.Add(1) == 1 {
					close(cleanupEntered)
				}
				<-releaseCleanup
				cleanupFinished.Store(true)
			},
		}

		type stopResult struct {
			confirmed    bool
			sawCompleted bool
		}
		res1 := make(chan stopResult, 1)
		res2 := make(chan stopResult, 1)

		go func() {
			ok := proc.stop()
			res1 <- stopResult{confirmed: ok, sawCompleted: cleanupFinished.Load()}
		}()
		select {
		case <-cleanupEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("first stop() did not enter blocking sandbox cleanup")
		}
		go func() {
			ok := proc.stop()
			res2 <- stopResult{confirmed: ok, sawCompleted: cleanupFinished.Load()}
		}()

		select {
		case r := <-res1:
			t.Fatalf("first stop() returned before cleanup finished: %+v", r)
		case r := <-res2:
			t.Fatalf("second stop() returned before cleanup finished: %+v", r)
		case <-time.After(100 * time.Millisecond):
		}

		close(releaseCleanup)

		for idx, ch := range []chan stopResult{res1, res2} {
			select {
			case r := <-ch:
				if !r.confirmed || !r.sawCompleted {
					t.Fatalf("stop caller %d = %+v, want confirmed=true sawCompleted=true", idx+1, r)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("stop caller %d deadlocked after cleanup released", idx+1)
			}
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls = %d, want 1", got)
		}
	})

	t.Run("concurrent_stops_wait_for_in_flight_closeEventStream_cleanup", func(t *testing.T) {
		group := &controllableClaudeGroup{}
		group.allowEmpty.Store(true)
		proc := claudeNewProcess(group, claudeQuietLogger())
		proc.killWait = 50 * time.Millisecond
		proc.grace = 50 * time.Millisecond
		proc.pipeWait = 50 * time.Millisecond

		outR, outW := io.Pipe()
		inR, inW := io.Pipe()
		t.Cleanup(func() {
			_ = outR.Close()
			_ = outW.Close()
			_ = inR.Close()
			_ = inW.Close()
		})
		proc.stdout = outR
		proc.stdin = inW
		close(proc.leaderDone)
		close(proc.stderrDone)

		cleanupEntered := make(chan struct{})
		releaseCleanup := make(chan struct{})
		var cleanupFinished atomic.Bool
		var cleanupCalls atomic.Int32
		proc.sandboxCleanups = []func(){
			func() {
				if cleanupCalls.Add(1) == 1 {
					close(cleanupEntered)
				}
				<-releaseCleanup
				cleanupFinished.Store(true)
			},
		}

		proc.startReader()
		_ = outW.Close()
		select {
		case <-cleanupEntered:
		case <-time.After(3 * time.Second):
			t.Fatal("closeEventStream did not enter blocking sandbox cleanup")
		}

		type stopResult struct {
			confirmed    bool
			sawCompleted bool
		}
		res1 := make(chan stopResult, 1)
		res2 := make(chan stopResult, 1)
		go func() {
			ok := proc.stop()
			res1 <- stopResult{confirmed: ok, sawCompleted: cleanupFinished.Load()}
		}()
		go func() {
			ok := proc.stop()
			res2 <- stopResult{confirmed: ok, sawCompleted: cleanupFinished.Load()}
		}()

		select {
		case r := <-res1:
			t.Fatalf("concurrent stop() #1 returned early while closeEventStream cleanup in flight: %+v", r)
		case r := <-res2:
			t.Fatalf("concurrent stop() #2 returned early while closeEventStream cleanup in flight: %+v", r)
		case <-time.After(100 * time.Millisecond):
		}

		close(releaseCleanup)

		for idx, ch := range []chan stopResult{res1, res2} {
			select {
			case r := <-ch:
				if !r.confirmed || !r.sawCompleted {
					t.Fatalf("concurrent stop caller %d = %+v, want confirmed=true sawCompleted=true", idx+1, r)
				}
			case <-time.After(3 * time.Second):
				t.Fatalf("concurrent stop caller %d deadlocked after closeEventStream cleanup released", idx+1)
			}
		}
		select {
		case <-proc.readerDone:
		case <-time.After(3 * time.Second):
			t.Fatal("readerDone did not close after cleanup released")
		}
		if got := cleanupCalls.Load(); got != 1 {
			t.Fatalf("cleanupCalls = %d, want 1", got)
		}
	})
}
