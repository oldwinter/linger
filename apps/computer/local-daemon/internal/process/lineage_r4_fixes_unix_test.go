//go:build darwin || linux

package process

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

const r4SpawnSetsidSleepSnippet = `
spawn_detached_sleep() {
  pid_file="$1"
  if command -v setsid >/dev/null 2>&1; then
    setsid /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  elif command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  else
    python3 -c 'import os; os.setsid(); os.execv("/bin/sleep", ["/bin/sleep", "30"])' >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  fi
}
`

func r4EnvSlice(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

func r4TrackCleanupPID(t *testing.T, pid int) (birthToken string) {
	t.Helper()
	tok, _ := lookupProcessStartToken(pid)
	t.Cleanup(func() {
		if pid <= 1 {
			return
		}
		if tok != "" {
			if verifyProcessIdentity(pid, tok) {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
			return
		}
		// If already gone when registered, do not send blind numeric SIGKILL.
	})
	return tok
}

// TestR4P1A_DetachedSeparateSessionChildReapedPostIdleAndFastWrapper verifies
// P1-A live on Unix: both a post-idle (415ms -> fork setsid /bin/sleep -> 170ms
// -> exit) wrapper AND a 4ms fast wrapper leave zero surviving sleep processes.
func TestR4P1A_DetachedSeparateSessionChildReapedPostIdleAndFastWrapper(t *testing.T) {
	for _, tc := range []struct {
		name      string
		preSleep  string
		postSleep string
	}{
		{name: "post_idle_415ms_then_170ms_exit", preSleep: "/bin/sleep 0.415\n", postSleep: "/bin/sleep 0.170\n"},
		{name: "fast_4ms_wrapper", preSleep: "", postSleep: "/bin/sleep 0.004\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			pidFile := filepath.Join(dir, "detached.pid")
			scriptPath := filepath.Join(dir, "wrapper.sh")
			script := "#!/bin/sh\n" + r4SpawnSetsidSleepSnippet +
				tc.preSleep +
				"spawn_detached_sleep \"$PID_FILE\"\n" +
				tc.postSleep +
				"echo ok\n"
			if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			env := InjectLineageEnv(map[string]string{
				"PATH":     os.Getenv("PATH"),
				"PID_FILE": pidFile,
			}, LineageTags{OperationID: "op-r4-p1a-" + tc.name})
			cmd := exec.CommandContext(ctx, scriptPath)
			cmd.Env = r4EnvSlice(env)
			if err := Run(ctx, cmd, 250*time.Millisecond); err != nil {
				t.Fatalf("Run(%s) returned error: %v", tc.name, err)
			}

			raw, err := os.ReadFile(pidFile)
			if err != nil {
				t.Fatalf("pid file missing: %v", err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil || pid <= 1 {
				t.Fatalf("invalid pid %q: %v", string(raw), err)
			}
			tok := r4TrackCleanupPID(t, pid)
			for deadline := time.Now().Add(2 * time.Second); syscall.Kill(pid, 0) == nil; {
				if tok != "" && probeProcessIdentity(pid, tok) == ProbeExited {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("%s left separate-session /bin/sleep (pid=%d) alive", tc.name, pid)
				}
				time.Sleep(10 * time.Millisecond)
			}
			time.Sleep(300 * time.Millisecond)
			if tok != "" && probeProcessIdentity(pid, tok) == ProbeAlive {
				t.Fatalf("%s left separate-session /bin/sleep (pid=%d) alive at +300ms", tc.name, pid)
			}
		})
	}
}

// TestR4P1A_ObservationGapReturnsErrCleanupUnconfirmed verifies that whenever
// process observation for a launch records a gap, HasObservationGap reports
// true and Run returns ErrCleanupUnconfirmed rather than nil.
func TestR4P1A_ObservationGapReturnsErrCleanupUnconfirmed(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: "op-r4-gap"})
	cmd := exec.CommandContext(ctx, "/bin/sleep", "0.2")
	cmd.Env = r4EnvSlice(env)

	if err := Start(cmd); err != nil {
		t.Fatalf("Start: %v", err)
	}
	v, ok := launches.Load(cmd)
	if !ok {
		t.Fatal("missing ownership lease")
	}
	lease := v.(*ownership)
	lease.lineageGuard.markObservationGap("simulated NOTE_TRACKERR gap")

	if !HasObservationGap(cmd) {
		t.Fatal("HasObservationGap = false, want true")
	}
	_ = Signal(cmd, syscall.SIGKILL)
	_ = Wait(cmd)
	_ = WaitEmpty(cmd, time.Second)
	Release(cmd)

	// Also verify end-to-end Run returns ErrCleanupUnconfirmed when an
	// observation gap occurs before teardown.
	cmd2 := exec.CommandContext(ctx, "/bin/sh", "-c", "/bin/sleep 0.15")
	cmd2.Env = r4EnvSlice(env)
	done := make(chan error, 1)
	go func() {
		done <- Run(ctx, cmd2, 200*time.Millisecond)
	}()
	for deadline := time.Now().Add(2 * time.Second); ; {
		if v2, found := launches.Load(cmd2); found {
			l2 := v2.(*ownership)
			l2.mu.Lock()
			guard := l2.lineageGuard
			l2.mu.Unlock()
			if guard != nil {
				guard.markObservationGap("simulated observation gap during Run")
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("cmd2 lease never appeared")
		}
		time.Sleep(5 * time.Millisecond)
	}
	err := <-done
	if !errors.Is(err, ErrCleanupUnconfirmed) {
		t.Fatalf("Run with observation gap returned %v, want ErrCleanupUnconfirmed", err)
	}
}

// TestR4P1B_AtomicInvalidationAndOrphanInsertionPreventsUnrelatedOrphan700
// deterministically reproduces R4's exact interleaved scan race:
//   - Delayed scan #1 observes reused leader 601 (invalidating PGID 601).
//   - Concurrent scan #2 observes root-gone + unrelated orphan 700 in PGID 601.
//
// Even when scan #1 resumes invalidation right before scan #2 acquires
// store.mu, orphan 700 MUST NEVER be inserted into store or signaled.
func TestR4P1B_AtomicInvalidationAndOrphanInsertionPreventsUnrelatedOrphan700(t *testing.T) {
	const (
		selfPID   = 500
		rootPID   = 601
		orphanPID = 700
		instID    = "daemon-500-r4-p1b"
		opA       = "op-r4-p1b"
		launchA   = "launch-r4-p1b-1"
		rootTok   = "1700400001.100000"
		reusedTok = "1700499999.000000"
		orphanTok = "1700500000.000000"
	)
	procDaemon := lineageProcessInfo{
		PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000",
		Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon",
	}
	procReusedLeader := lineageProcessInfo{
		PID: rootPID, PPID: 1, PGID: rootPID, StartToken: reusedTok, Name: "unrelated",
		EnvReadFailed: true,
	}
	procUnrelatedOrphan := lineageProcessInfo{
		PID: orphanPID, PPID: 1, PGID: rootPID, StartToken: orphanTok, Name: "sleep",
		EnvReadFailed: true,
	}
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA, LaunchID: launchA}

	t.Run("interleaved_invalidation_before_commit_lock_rejects_orphan_700", func(t *testing.T) {
		guard := newLaunchGuardState()
		var invalidateInjected atomic.Bool
		var store *lineageRegistryStore
		store = &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			beforeLockHook: func() {
				// Pause scan #2 right before commitLaunchSnapshot acquires store.mu,
				// and resume scan #1's invalidation on the same launch guard!
				if invalidateInjected.CompareAndSwap(false, true) {
					store.invalidateLaunchGuard(guard)
				}
			},
		}

		// Scan #2 sees root-gone + unrelated orphan 700, computes orphanDerived=[700],
		// then beforeLockHook fires scan #1's invalidation right before store.mu.Lock().
		snapshotLaunchDescendantsFromSnapshotWithGuard(
			rootPID, rootPID, rootTok, true, tagsA, selfPID,
			[]lineageProcessInfo{procDaemon, procUnrelatedOrphan},
			store, func(int, string, []int) bool { return false }, guard, false,
		)

		if entries := store.snapshotEntries(); len(entries) != 0 {
			t.Fatalf("unrelated orphan 700 was inserted despite concurrent taint: %+v", entries)
		}

		// Verify signalOwnedGroupWith receives [] for killPID (never 700).
		byPID := map[int]lineageProcessInfo{selfPID: procDaemon, orphanPID: procUnrelatedOrphan}
		var killed []int
		ops := groupSignalOps{
			selfPID: selfPID,
			snapshotStatus: func() (lineageSnapshotResult, error) {
				return lineageSnapshotResult{processes: []lineageProcessInfo{procDaemon, procUnrelatedOrphan}}, nil
			},
			inspectPID:           func(pid int) (lineageProcessInfo, bool) { p, ok := byPID[pid]; return p, ok },
			probe:                func(int, string) ProcessProbeStatus { return ProbeAlive },
			snapshotRegistryWith: store.snapshotWith,
			activeOps:            func() map[string]bool { return nil },
			isProtectedResident:  func(int, string, []int) bool { return false },
			liveResidentPIDs:     func() []int { return nil },
			killGroup:            func(int, syscall.Signal) error { t.Fatal("unexpected killGroup after root exited"); return nil },
			killPID:              func(pid int, _ syscall.Signal) error { killed = append(killed, pid); return nil },
			guard:                guard,
		}
		if err := signalOwnedGroupWith(rootPID, syscall.SIGKILL, rootPID, "", true, tagsA, ops); err != nil {
			t.Fatalf("signalOwnedGroupWith: %v", err)
		}
		if len(killed) != 0 {
			t.Fatalf("synthetic killPID received %v, want []", killed)
		}
	})

	t.Run("serialized_concurrent_scan1_reused_leader_and_scan2_root_gone", func(t *testing.T) {
		guard := newLaunchGuardState()
		scan1Started := make(chan struct{})
		releaseScan1 := make(chan struct{})
		var hooked atomic.Bool
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
			beforeLockHook: func() {
				if hooked.CompareAndSwap(false, true) {
					close(scan1Started)
					<-releaseScan1
				}
			},
		}

		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Scan #1 sees reused leader 601 and pauses right before commit.
			snapshotLaunchDescendantsFromSnapshotWithGuard(
				rootPID, rootPID, rootTok, true, tagsA, selfPID,
				[]lineageProcessInfo{procDaemon, procReusedLeader, procUnrelatedOrphan},
				store, func(int, string, []int) bool { return false }, guard, true,
			)
		}()
		<-scan1Started

		wg.Add(1)
		go func() {
			defer wg.Done()
			// Scan #2 sees root-gone + orphan 700 concurrently; must serialize behind scan #1.
			snapshotLaunchDescendantsFromSnapshotWithGuard(
				rootPID, rootPID, rootTok, true, tagsA, selfPID,
				[]lineageProcessInfo{procDaemon, procUnrelatedOrphan},
				store, func(int, string, []int) bool { return false }, guard, true,
			)
		}()
		time.Sleep(25 * time.Millisecond)
		close(releaseScan1)
		wg.Wait()

		if entries := store.snapshotEntries(); len(entries) != 0 {
			t.Fatalf("serialized concurrent scan inserted orphan 700: %+v", entries)
		}
	})

	t.Run("stale_generation_rejected_at_commit", func(t *testing.T) {
		guard := newLaunchGuardState()
		store := &lineageRegistryStore{
			dir:     t.TempDir(),
			entries: make(map[string]lineageRegistryEntry),
			probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
		}
		gen1 := guard.nextGen.Add(1)
		gen2 := guard.nextGen.Add(1)

		// Newer gen2 commits first (e.g. clean scan closing orphan sweep).
		store.commitLaunchSnapshot(guard, gen2, false, true, nil, nil, nil)
		// Stale gen1 arrives later trying to insert orphan 700 and a PGID-independent entry.
		staleEntry := lineageRegistryEntry{
			PID: orphanPID, StartToken: orphanTok, OperationID: opA, LaunchID: launchA,
			DaemonInstance: instID, DaemonPID: selfPID,
		}
		store.commitLaunchSnapshot(guard, gen1, false, true, []lineageRegistryEntry{staleEntry}, nil, []lineageRegistryEntry{staleEntry})

		if entries := store.snapshotEntries(); len(entries) != 0 {
			t.Fatalf("stale generation gen1 committed entries after gen2: %+v", entries)
		}
	})
}

// TestR4P1C_SharedOperationIDSiblingLaunchStaysAlive verifies P1-C live under -race:
// starting a sleep in group A under op-1 and then Running /usr/bin/true in group B
// under the SAME op-1 leaves the sibling sleep alive and untouched; explicit
// ReapOperationLineage("op-1", "") still reaps it on operation teardown.
func TestR4P1C_SharedOperationIDSiblingLaunchStaysAlive(t *testing.T) {
	const opID = "op-r4-shared-sibling-p1c"
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()

	sharedEnv := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: opID})

	// Launch A: live sleep in its own process group under op-1.
	sibling := exec.CommandContext(ctx, "/bin/sleep", "30")
	sibling.Env = r4EnvSlice(sharedEnv)
	if err := Start(sibling); err != nil {
		t.Fatalf("Start sibling sleep: %v", err)
	}
	siblingPID := sibling.Process.Pid
	siblingTok := r4TrackCleanupPID(t, siblingPID)
	defer func() {
		_ = Signal(sibling, syscall.SIGKILL)
		_ = Wait(sibling)
		Release(sibling)
	}()

	// Launch B: Run /usr/bin/true in its own process group under the SAME op-1.
	helper := exec.CommandContext(ctx, "/usr/bin/true")
	helper.Env = r4EnvSlice(sharedEnv)
	if err := Run(ctx, helper, 250*time.Millisecond); err != nil {
		t.Fatalf("Run /usr/bin/true under shared op-1 failed: %v", err)
	}

	// Sibling sleep in group A MUST still be alive and untouched!
	time.Sleep(150 * time.Millisecond)
	if probeProcessIdentity(siblingPID, siblingTok) != ProbeAlive {
		t.Fatalf("sibling sleep (pid=%d) under shared %s was killed when /usr/bin/true completed", siblingPID, opID)
	}

	// Explicit operation-wide teardown (ReapOperationLineage) still reaps sibling.
	rep := ReapOperationLineage(opID, "")
	if rep.Remaining != 0 {
		t.Fatalf("ReapOperationLineage(%s) left survivors: %+v", opID, rep)
	}
	_ = Wait(sibling)
	Release(sibling)
	if probeProcessIdentity(siblingPID, siblingTok) != ProbeExited {
		t.Fatalf("sibling sleep (pid=%d) survived explicit ReapOperationLineage(%s)", siblingPID, opID)
	}
}

// TestR4P2D_SIGTERMReplacementChildInSeparateSessionIsReaped verifies P2-D live
// under -race: a separate-session helper traps SIGTERM, spawns a replacement
// child, and exits; Run counts the replacement as pending, runs another bounded
// SIGTERM round, and leaves zero survivors under PID 1.
func TestR4P2D_SIGTERMReplacementChildInSeparateSessionIsReaped(t *testing.T) {
	dir := t.TempDir()
	helperPIDFile := filepath.Join(dir, "helper.pid")
	replacementPIDFile := filepath.Join(dir, "replacement.pid")
	readyFIFO := filepath.Join(dir, "ready.fifo")
	holdFIFO := filepath.Join(dir, "hold.fifo")
	helperScript := filepath.Join(dir, "sigterm-helper.sh")
	launcherScript := filepath.Join(dir, "launcher.sh")
	if err := syscall.Mkfifo(readyFIFO, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(holdFIFO, 0o600); err != nil {
		t.Fatal(err)
	}

	// Separate-session helper traps SIGTERM, spawns a replacement /bin/sleep 30,
	// writes its PID to REPLACEMENT_PID, and exits cleanly. Uses POSIX FIFOs
	// instead of 20-50Hz /bin/sleep polling loops so SIGTERM replacement reaping
	// is tested deterministically without hammering Darwin's sub-15us reap->fork
	// kernel observability boundary. Prefer bash when present so read on a FIFO
	// interrupts immediately on trapped SIGTERM across both macOS and Linux.
	helperShebang := "#!/bin/sh"
	if bashPath, err := exec.LookPath("bash"); err == nil && bashPath != "" {
		helperShebang = "#!" + bashPath
	}
	helperBody := helperShebang + `
on_term() {
  /bin/sleep 30 >/dev/null 2>&1 </dev/null &
  echo $! > "$REPLACEMENT_PID"
  exit 0
}
trap on_term TERM
exec 3<>"$HOLD_FIFO"
echo $$ > "$HELPER_PID"
echo ready > "$READY_FIFO"
read -r _ <&3
`
	if err := os.WriteFile(helperScript, []byte(helperBody), 0o700); err != nil {
		t.Fatal(err)
	}

	launcherBody := `#!/bin/sh
if command -v setsid >/dev/null 2>&1; then
  setsid "$HELPER_SCRIPT" >/dev/null 2>&1 </dev/null &
elif command -v perl >/dev/null 2>&1; then
  perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' "$HELPER_SCRIPT" >/dev/null 2>&1 </dev/null &
else
  python3 -c 'import os, sys; os.setsid(); os.execv(sys.argv[1], sys.argv[1:])' "$HELPER_SCRIPT" >/dev/null 2>&1 </dev/null &
fi
read -r _ < "$READY_FIFO"
echo ok
`
	if err := os.WriteFile(launcherScript, []byte(launcherBody), 0o700); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	env := InjectLineageEnv(map[string]string{
		"PATH":            os.Getenv("PATH"),
		"HELPER_SCRIPT":   helperScript,
		"READY_FIFO":      readyFIFO,
		"HOLD_FIFO":       holdFIFO,
		"HELPER_PID":      helperPIDFile,
		"REPLACEMENT_PID": replacementPIDFile,
	}, LineageTags{OperationID: "op-r4-p2d-replacement"})

	cmd := exec.CommandContext(ctx, launcherScript)
	cmd.Env = r4EnvSlice(env)
	if err := Run(ctx, cmd, 250*time.Millisecond); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	readPID := func(path string) int {
		t.Helper()
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("missing pid file %s: %v", path, err)
		}
		pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
		if err != nil || pid <= 1 {
			t.Fatalf("invalid pid in %s (%q): %v", path, string(raw), err)
		}
		return pid
	}

	helperPID := readPID(helperPIDFile)
	replacementPID := readPID(replacementPIDFile)
	r4TrackCleanupPID(t, helperPID)
	repTok := r4TrackCleanupPID(t, replacementPID)

	for deadline := time.Now().Add(2 * time.Second); syscall.Kill(replacementPID, 0) == nil; {
		if repTok != "" && probeProcessIdentity(replacementPID, repTok) == ProbeExited {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("SIGTERM-spawned replacement child (pid=%d) survived Run", replacementPID)
		}
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
	if repTok != "" && probeProcessIdentity(replacementPID, repTok) == ProbeAlive {
		t.Fatalf("SIGTERM-spawned replacement child (pid=%d) still alive at +200ms", replacementPID)
	}
}

// TestR4P2E_WatcherCandidateFilteringPreservesForeignAncestors verifies P2-E:
// in a mixed process group containing own root 601 plus foreign-parented
// 602 -> 603 whose parent 605 lives outside PGID 601, addWithAncestors traverses
// upward using an independent visited set so foreign parent 605 is included in
// both the digest and enrichment set, pinning ONLY 601 (never 602 or 603).
func TestR4P2E_WatcherCandidateFilteringPreservesForeignAncestors(t *testing.T) {
	const (
		selfPID       = 500
		rootPID       = 601
		foreignParent = 605
		foreignChild  = 602
		foreignGrand  = 603
		instID        = "daemon-500-r4-p2e"
		foreignInst   = "daemon-999-foreign"
		opA           = "op-r4-p2e-a"
		launchA       = "launch-r4-p2e-a"
	)
	store := &lineageRegistryStore{
		dir:     t.TempDir(),
		entries: make(map[string]lineageRegistryEntry),
		probeFn: func(int, string) ProcessProbeStatus { return ProbeAlive },
	}
	table := []lineageProcessInfo{
		{PID: selfPID, PPID: 1, PGID: selfPID, StartToken: "1700400000.000000", Name: "linger-computer-daemon", EnvReadFailed: true},
		{PID: rootPID, PPID: selfPID, PGID: rootPID, StartToken: "1700400001.100000", Name: "sh", EnvReadFailed: true},
		// Foreign parent 605 is outside PGID 601; its child 602 and grandchild 603
		// happen to sit in PGID 601 and must NOT be pinned under launchA.
		{PID: foreignParent, PPID: 1, PGID: foreignParent, StartToken: "1700400001.050000", Name: "foreign-root", EnvReadFailed: true},
		{PID: foreignChild, PPID: foreignParent, PGID: rootPID, StartToken: "1700400001.200000", Name: "worker", EnvReadFailed: true},
		{PID: foreignGrand, PPID: foreignChild, PGID: rootPID, StartToken: "1700400001.300000", Name: "sleep", EnvReadFailed: true},
	}

	enrichedPIDs := make(map[int]bool)
	hub := newLaunchWatcherHub()
	hub.selfPID = selfPID
	hub.store = store
	hub.isProtectedResident = func(int, string, []int) bool { return false }
	hub.liveResidentPIDs = func() []int { return nil }
	hub.basicScan = func() ([]lineageProcessInfo, error) { return slices.Clone(table), nil }
	hub.enrich = func(p *lineageProcessInfo) {
		enrichedPIDs[p.PID] = true
		switch p.PID {
		case selfPID:
			p.ExecPath = "/bin/linger-computer-daemon"
			p.EnvReadFailed = false
		case rootPID:
			p.Env = map[string]string{
				EnvManaged: "1", EnvDaemonInstance: instID, EnvDaemonPID: strconv.Itoa(selfPID),
				EnvOperationID: opA, EnvLaunchID: launchA,
			}
			p.EnvReadFailed = false
		case foreignParent:
			p.Env = map[string]string{
				EnvManaged: "1", EnvDaemonInstance: foreignInst, EnvDaemonPID: "999",
				EnvOperationID: "op-foreign",
			}
			p.EnvReadFailed = false
		case foreignChild, foreignGrand:
			p.Env = map[string]string{}
			p.EnvReadFailed = false
		}
	}

	guard := newLaunchGuardState()
	tagsA := LineageTags{DaemonInstance: instID, DaemonPID: selfPID, OperationID: opA, LaunchID: launchA}
	lease := &ownership{
		started: true, lineageTracked: true, launchID: launchA,
		lineageRootPID: rootPID, lineageRootToken: "1700400001.100000",
		lineageTags: tagsA, lineageGuard: guard,
	}
	now := time.Unix(1700500000, 0)
	hub.mu.Lock()
	hub.launches[lease] = &watchedLaunch{
		lease: lease, pgid: rootPID, rootPID: rootPID, rootToken: "1700400001.100000",
		tags: tagsA, guard: guard, nextDue: now,
	}
	hub.mu.Unlock()

	hub.scanDueLockedEntries(now)

	if !enrichedPIDs[foreignParent] {
		t.Fatalf("foreign parent %d was dropped from enrichment set: %v", foreignParent, enrichedPIDs)
	}
	hub.mu.Lock()
	digest := hub.launches[lease].lastDigest
	hub.mu.Unlock()
	if !strings.Contains(digest, "|605:") {
		t.Fatalf("foreign parent 605 missing from launch candidate digest: %q", digest)
	}

	var gotPIDs []int
	for _, entry := range store.snapshotEntries() {
		gotPIDs = append(gotPIDs, entry.PID)
	}
	slices.Sort(gotPIDs)
	if !slices.Equal(gotPIDs, []int{rootPID}) {
		t.Fatalf("mixed group pinned PIDs = %v, want ONLY [%d] (602 and 603 under foreign parent 605 must not be pinned)", gotPIDs, rootPID)
	}
}

// TestR4P2F_CompletedRunsLeaveZeroRetainedState verifies P2-F: 12 completed
// lineage-tracked Run calls leave 0 active watchers, 0 retained registry
// entries for those launches, and 0 retained fallback taint keys.
func TestR4P2F_CompletedRunsLeaveZeroRetainedState(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()

	opPrefix := "op-r4-p2f-zero-growth-"
	for i := range 12 {
		opID := opPrefix + strconv.Itoa(i)
		env := InjectLineageEnv(map[string]string{"PATH": os.Getenv("PATH")}, LineageTags{OperationID: opID})
		cmd := exec.CommandContext(ctx, "/usr/bin/true")
		cmd.Env = r4EnvSlice(env)
		if err := Run(ctx, cmd, 250*time.Millisecond); err != nil {
			t.Fatalf("Run #%d failed: %v", i, err)
		}
	}

	sharedLaunchWatcher.mu.Lock()
	pollLaunches := len(sharedLaunchWatcher.launches)
	sharedLaunchWatcher.mu.Unlock()
	if pollLaunches != 0 {
		t.Fatalf("expected 0 retained polling watchers, got %d", pollLaunches)
	}

	lineageRegistry.mu.Lock()
	fallbackGuards := len(lineageRegistry.testFallbackGuards)
	retainedForTest := 0
	for _, entry := range lineageRegistry.entries {
		if strings.HasPrefix(entry.OperationID, opPrefix) {
			retainedForTest++
		}
	}
	lineageRegistry.mu.Unlock()

	if fallbackGuards != 0 {
		t.Fatalf("expected 0 retained fallback taint guards after 12 Runs, got %d", fallbackGuards)
	}
	if retainedForTest != 0 {
		t.Fatalf("expected 0 retained lineage registry entries for 12 completed Runs, got %d", retainedForTest)
	}
}
