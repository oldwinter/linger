//go:build !windows

package native

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func codexAwaitFile(t *testing.T, path string) {
	t.Helper()
	awaitTrue(t, filepath.Base(path), 10*time.Second, func() bool {
		_, err := os.Stat(path)
		return err == nil
	})
}

// A release that finds nothing parked still keeps the settling turn from
// parking; a turn of another Context parks.
func TestCodexReleaseBeforeParkRefusesPark(t *testing.T) {
	gate := filepath.Join(t.TempDir(), "gate")
	fake := newCodexFake(t, []codexFakeTurn{{Status: "completed", Gate: true}}, map[string]string{"FAKE_GATE": gate})
	run, err := fake.scopedRuntime(nil, "ctx-released", "agent-r").Start(context.Background(), "go", fake.spec())
	if err != nil {
		t.Fatal(err)
	}
	codexAwaitFile(t, gate+".started")
	if count, err := StopParkedResidentsForContext("ctx-released"); count != 0 || err != nil {
		t.Fatalf("release = %d %v", count, err)
	}
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	out, _ := codexCollect(t, run)
	if out.Status != statusCompleted || !out.ExitConfirmed {
		t.Fatalf("outcome = %+v", out)
	}
	if _, _, ok := residentEntryOf(codexResidents, fake.home); ok {
		t.Fatal("a released Context's turn parked")
	}

	other := newCodexFake(t, nil, nil)
	if out, _ := codexDrain(t, other.scopedRuntime(nil, "ctx-other", "agent-r"), "go", other.spec()); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("other Context = %+v", out)
	}
	if _, _, ok := residentEntryOf(codexResidents, other.home); !ok {
		t.Fatal("another Context's turn did not park")
	}
}

func TestCodexStopByContextAgentAndAll(t *testing.T) {
	type parked struct {
		fake *codexFake
		proc *codexProcess
	}
	var homes []parked
	for _, scope := range [][2]string{{"stop-ctx-a", "stop-agent-a"}, {"stop-ctx-b", "stop-agent-a"}, {"stop-ctx-c", "stop-agent-c"}} {
		fake := newCodexFake(t, nil, nil)
		if out, _ := codexDrain(t, fake.scopedRuntime(nil, scope[0], scope[1]), "go", fake.spec()); out.Status != statusCompleted {
			t.Fatalf("turn = %+v", out)
		}
		homes = append(homes, parked{fake, codexParkedProcess(t, fake)})
	}
	stillParked := func(i int) bool {
		_, _, ok := residentEntryOf(codexResidents, homes[i].fake.home)
		return ok && !homes[i].proc.isReaped()
	}
	if count, err := StopParkedResidentsForContext("stop-ctx-a"); count != 1 || err != nil {
		t.Fatalf("context stop = %d %v", count, err)
	}
	if stillParked(0) || !stillParked(1) || !stillParked(2) {
		t.Fatal("context stop hit the wrong process")
	}
	if count, err := StopParkedResidentsForAgent("stop-agent-a"); count != 1 || err != nil {
		t.Fatalf("agent stop = %d %v", count, err)
	}
	if stillParked(1) || !stillParked(2) {
		t.Fatal("agent stop hit the wrong process")
	}
	if count, err := StopParkedResidentsForContext(""); count != 0 || err != nil {
		t.Fatalf("empty context stop = %d %v", count, err)
	}
	if count, err := StopAllParkedResidents(); count != 1 || err != nil {
		t.Fatalf("stop all = %d %v", count, err)
	}
	if stillParked(2) {
		t.Fatal("stop all left a process")
	}
}

func TestCodexExplicitStopReleasesTempLease(t *testing.T) {
	fake := newCodexFake(t, nil, nil)
	temp := filepath.Join(t.TempDir(), "process-temp")
	if err := os.Mkdir(temp, 0o700); err != nil {
		t.Fatal(err)
	}
	rt, _ := Open("codex", Profile{Program: fake.program, Env: fake.env, RetainProcessTemp: func() (func() error, error) {
		return func() error { return os.RemoveAll(temp) }, nil
	}})
	if out, _ := codexDrain(t, rt, "go", fake.spec()); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("turn = %+v", out)
	}
	if _, err := os.Stat(temp); err != nil {
		t.Fatal("parked process lost its temp directory")
	}
	if _, err := StopAllParkedResidents(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(temp); !os.IsNotExist(err) {
		t.Fatalf("temp directory after stop: %v", err)
	}
}

func TestClaudeAgentReleaseBeforeParkRefusesPark(t *testing.T) {
	claudeEnableResidency(t, DefaultResidentCap)
	gate := filepath.Join(t.TempDir(), "gate")
	t.Cleanup(func() { _ = os.WriteFile(gate, nil, 0o600) })
	home := claudeNewResidentHome(t, map[string]string{"CLAUDE_FAKE_GATE": gate})
	home.profile.AgentID = "agent-released"
	run := claudeStart(t, home.profile, "pause", RunSpec{})
	codexAwaitFile(t, gate+".started")
	if count, err := StopParkedResidentsForAgent("agent-released"); count != 0 || err != nil {
		t.Fatalf("release = %d %v", count, err)
	}
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, outcome := claudeFinish(t, run, 10*time.Second); outcome.Status != statusCompleted {
		t.Fatalf("outcome = %+v", outcome)
	}
	claudeAssertGone(t, home.pids(t))
	claudeAwaitRemoved(t, filepath.Clean(home.root))

	other := claudeNewResidentHome(t, nil)
	other.profile.AgentID = "agent-other"
	other.turn(t, "hello", RunSpec{})
	if pids := other.pids(t); len(pids) != 1 || !claudeAlive(pids[0]) {
		t.Fatal("another Agent's turn did not park")
	}
	if _, _, ok := residentEntryOf(claudeResidents, filepath.Clean(other.root)); !ok {
		t.Fatal("another Agent's process is not in the table")
	}
}

func TestReleaseAggregatesAcrossProvidersWithUnconfirmedStop(t *testing.T) {
	claudeEnableResidency(t, DefaultResidentCap)
	previous := claudeKillWait
	claudeKillWait = 50 * time.Millisecond
	t.Cleanup(func() { claudeKillWait = previous })

	scope := Profile{ContextKey: "ctx-mixed"}
	stuckRoot := filepath.Join(t.TempDir(), "sessions")
	stuck := claudeStuckResidentIn(t, stuckRoot, scope)
	fake := newCodexFake(t, nil, nil)
	if out, _ := codexDrain(t, fake.scopedRuntime(nil, "ctx-mixed", ""), "go", fake.spec()); out.Status != statusCompleted {
		t.Fatalf("codex turn = %+v", out)
	}
	codexProc := codexParkedProcess(t, fake)
	pi := piNewResidentHome(t, nil)
	pi.profile.ContextKey = "ctx-mixed"
	piProc := pi.createParked("mixed-session", RunSpec{})
	agy := newAgyResidentHarness(t, "turn", nil)
	agy.profile.ContextKey = "ctx-mixed"
	agyRun, err := agy.runtime().Start(t.Context(), "go", RunSpec{Dir: agy.dir})
	if err != nil {
		t.Fatal(err)
	}
	if _, out := drainAgy(t, agyRun); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("antigravity turn = %+v", out)
	}
	agyProc, _, ok := residentEntryOf(antigravityResidents, "ctx-mixed")
	if !ok {
		t.Fatal("antigravity process did not park")
	}

	count, err := StopParkedResidentsForContext("ctx-mixed")
	if count != 4 || !errors.Is(err, errResidentRecycleUnconfirmed) {
		t.Fatalf("release = %d %v", count, err)
	}
	awaitTrue(t, "codex exit", 5*time.Second, codexProc.isReaped)
	if _, _, ok := residentEntryOf(codexResidents, fake.home); ok {
		t.Fatal("codex entry stayed")
	}
	if _, _, ok := residentEntryOf(piResidents, pi.sessionDir("mixed-session")); ok || piProc.alive() {
		t.Fatal("the Pi process stayed")
	}
	piAwaitGone(t, piProc)
	if _, _, ok := residentEntryOf(antigravityResidents, "ctx-mixed"); ok || agyProc.alive() {
		t.Fatal("the Antigravity process stayed")
	}
	if owner, retiring, _ := residentEntryOf(claudeResidents, stuckRoot); owner != stuck || !retiring {
		t.Fatal("the unconfirmed Claude entry was not held")
	}
}

func TestParkedResidentsAcrossAllProvidersProtectedFromPruneAndStoppableByHome(t *testing.T) {
	claudeEnableResidency(t, DefaultResidentCap)
	t.Cleanup(func() { _, _ = StopAllParkedResidents() })

	root := filepath.Join(t.TempDir(), "runtime-homes")
	oldTime := time.Now().Add(-30 * 24 * time.Hour)

	makeManagedHome := func(provider, hexByte string) string {
		t.Helper()
		dir := filepath.Join(root, provider, strings.Repeat(hexByte, 32))
		if err := os.MkdirAll(filepath.Join(dir, "sessions"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "keep.txt"), []byte(provider), 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}

	// 1. Parked Codex resident on a managed runtime home.
	codexHome := makeManagedHome("codex", "a1")
	codexFake := newCodexFake(t, nil, nil)
	codexFake.home = codexHome
	codexFake.env["CODEX_HOME"] = codexHome
	codexSpec := codexFake.spec()
	codexSpec.RuntimeHome = codexHome
	if out, _ := codexDrain(t, codexFake.scopedRuntime(nil, "ctx-prune-codex", "agent-p"), "go", codexSpec); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("codex turn did not park: %+v", out)
	}

	// 2. Parked Claude resident on a managed runtime home.
	claudeHome := makeManagedHome("claude", "b2")
	claudeH := claudeNewResidentHome(t, nil)
	claudeH.root = filepath.Join(claudeHome, "sessions")
	claudeH.profile.Env[claudeSessionRoot] = claudeH.root
	claudeH.profile.ContextKey = "ctx-prune-claude"
	claudeH.turn(t, "hello", RunSpec{RuntimeHome: claudeHome})

	// 3. Parked Pi resident on a managed runtime home.
	piHome := makeManagedHome("pi", "c3")
	piH := piNewResidentHome(t, nil)
	piH.root = filepath.Join(piHome, "sessions")
	piH.profile.Env["LINGER_PI_SESSION_ROOT"] = piH.root
	piH.profile.ContextKey = "ctx-prune-pi"
	piProc := piH.createParked("prune-pi-session", RunSpec{RuntimeHome: piHome})

	// 4. Parked Antigravity resident on a managed runtime home.
	agyHome := makeManagedHome("antigravity", "d4")
	if err := os.MkdirAll(filepath.Join(agyHome, "gemini", "antigravity-cli"), 0o700); err != nil {
		t.Fatal(err)
	}
	agyH := newAgyResidentHarness(t, "turn", nil)
	agyH.profile.ContextKey = "ctx-prune-agy"
	agyRun, err := agyH.runtime().Start(t.Context(), "go", RunSpec{Dir: agyH.dir, RuntimeHome: agyHome})
	if err != nil {
		t.Fatal(err)
	}
	if _, out := drainAgy(t, agyRun); out.Status != statusCompleted || out.ExitConfirmed {
		t.Fatalf("antigravity turn did not park: %+v", out)
	}

	parkedHomes := map[string]string{
		"codex":       codexHome,
		"claude":      claudeHome,
		"pi":          piHome,
		"antigravity": agyHome,
	}
	for provider, home := range parkedHomes {
		if !HasParkedResidentForHome(provider, home) {
			t.Fatalf("%s resident not tracked for home %s", provider, home)
		}
		_ = os.Chtimes(home, oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(home, ".resident_lock"), oldTime, oldTime)
	}

	// Both stateless CLI prune (BeforeRemove == nil) and periodic prune
	// (BeforeRemove == StopParkedResidentForHome) must preserve all 4 live
	// parked resident directories.
	for name, beforeRemove := range map[string]func(string, string) error{
		"cli":      nil,
		"periodic": StopParkedResidentForHome,
	} {
		report, err := localworkspace.PruneRuntimeHomes(root, localworkspace.RuntimeHomePruneOptions{
			MaxDirsPerProvider:  1,
			MaxBytesPerProvider: 1,
			MaxIdleAge:          time.Hour,
			MinKeepPerProvider:  0,
			BeforeRemove:        beforeRemove,
		}, nil)
		if err != nil {
			t.Fatalf("%s prune failed: %v", name, err)
		}
		if report.TotalActiveDirs != 4 || report.TotalRemovedDirs != 0 {
			t.Fatalf("%s prune evicted parked residents: %+v", name, report)
		}
		for provider, home := range parkedHomes {
			if _, err := os.Stat(filepath.Join(home, "keep.txt")); err != nil {
				t.Fatalf("%s prune destroyed %s resident home %s: %v", name, provider, home, err)
			}
		}
	}

	// StopParkedResidentForHome stops each provider cleanly and releases .resident_lock.
	for provider, home := range parkedHomes {
		if err := StopParkedResidentForHome(provider, home); err != nil {
			t.Fatalf("StopParkedResidentForHome(%s): %v", provider, err)
		}
		if HasParkedResidentForHome(provider, home) {
			t.Fatalf("%s resident still present after StopParkedResidentForHome", provider)
		}
		_ = os.Chtimes(home, oldTime, oldTime)
		_ = os.Chtimes(filepath.Join(home, ".resident_lock"), oldTime, oldTime)
	}
	piAwaitGone(t, piProc)

	afterStop, err := localworkspace.PruneRuntimeHomes(root, localworkspace.RuntimeHomePruneOptions{
		MaxIdleAge:         time.Hour,
		MinKeepPerProvider: 0,
		Now:                func() time.Time { return time.Now().Add(48 * time.Hour) },
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if afterStop.TotalRemovedDirs != 4 || afterStop.TotalAfterDirs != 0 {
		t.Fatalf("expected all 4 stopped resident homes to be pruned: %+v", afterStop)
	}
}
