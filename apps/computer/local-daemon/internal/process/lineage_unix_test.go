//go:build darwin || linux

package process

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestLineageHelperProcess is re-executed by lineage tests to spawn real
// processes that escape into a new session/PGID via Setsid and fork
// grandchildren, without depending on external shell/setsid binaries.
func TestLineageHelperProcess(t *testing.T) {
	mode := os.Getenv("LINGERX_TEST_LINEAGE_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "sleep":
		time.Sleep(60 * time.Second)
		os.Exit(0)
	case "spawn-escaped":
		exe, err := os.Executable()
		if err != nil {
			fmt.Fprintf(os.Stderr, "executable: %v\n", err)
			os.Exit(2)
		}
		escaped := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
		escaped.Env = append(os.Environ(), "LINGERX_TEST_LINEAGE_HELPER=escaped-parent")
		escaped.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		stdout, err := escaped.StdoutPipe()
		if err != nil {
			fmt.Fprintf(os.Stderr, "pipe: %v\n", err)
			os.Exit(2)
		}
		if err := escaped.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "start escaped: %v\n", err)
			os.Exit(2)
		}
		line, err := bufio.NewReader(stdout).ReadString('\n')
		if err != nil {
			fmt.Fprintf(os.Stderr, "read grandchild: %v\n", err)
			os.Exit(2)
		}
		// Report birth tokens before the launcher exits and reparents the tree.
		fmt.Printf("%d %s %s\n", escaped.Process.Pid, lookupProcessStartTokenPlatform(escaped.Process.Pid), strings.TrimSpace(line))
		// Exit immediately so the escaped process and grandchild outlive their
		// original parent in an independent PGID/session.
		os.Exit(0)
	case "escaped-parent":
		exe, err := os.Executable()
		if err != nil {
			fmt.Fprintf(os.Stderr, "executable: %v\n", err)
			os.Exit(2)
		}
		grandchild := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
		grandchild.Env = append(os.Environ(), "LINGERX_TEST_LINEAGE_HELPER=sleep")
		if err := grandchild.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "start grandchild: %v\n", err)
			os.Exit(2)
		}
		fmt.Printf("%d %s\n", grandchild.Process.Pid, lookupProcessStartTokenPlatform(grandchild.Process.Pid))
		time.Sleep(60 * time.Second)
		os.Exit(0)
	default:
		os.Exit(2)
	}
}

// Capture each direct child before Wait. Do not signal its former process
// group during cleanup: the child may already have exited and been reaped.
func fixtureChild(t *testing.T, cmd *exec.Cmd) lineageTargetKey {
	t.Helper()
	p, ok := inspectLiveLineageProcess(cmd.Process.Pid)
	if !ok || p.PPID != os.Getpid() || p.StartToken == "" || cmd.ProcessState != nil {
		t.Fatal("cannot confirm child identity")
	}
	return lineageTargetKey{pid: p.PID, startToken: p.StartToken}
}

func cleanupLineageChild(t *testing.T, cmd *exec.Cmd) {
	t.Helper()
	key := fixtureChild(t, cmd)
	t.Cleanup(func() {
		if cmd.ProcessState == nil {
			_, _ = signalVerifiedLineageProcessAtomic(key.pid, key.startToken, syscall.SIGKILL, nil)
			_ = cmd.Wait()
		}
	})
}

func launchDetachedPair(t *testing.T, launcher *exec.Cmd) (lineageTargetKey, lineageTargetKey) {
	t.Helper()
	out, err := launcher.CombinedOutput()
	if err != nil {
		t.Fatalf("launcher failed: %v", err)
	}
	var parent, child lineageTargetKey
	if n, err := fmt.Sscan(string(out), &parent.pid, &parent.startToken, &child.pid, &child.startToken); err != nil || n != 4 {
		t.Fatal("missing detached process identities")
	}
	for _, key := range []lineageTargetKey{parent, child} {
		if !verifyProcessIdentity(key.pid, key.startToken) {
			t.Fatal("detached process identity changed")
		}
		t.Cleanup(func() {
			_, _ = signalVerifiedLineageProcessAtomic(key.pid, key.startToken, syscall.SIGKILL, nil)
		})
	}
	return parent, child
}

func childScope(t *testing.T, cmds ...*exec.Cmd) LineageScope {
	t.Helper()
	keys := make([]lineageTargetKey, 0, len(cmds))
	for _, cmd := range cmds {
		keys = append(keys, fixtureChild(t, cmd))
	}
	return fixtureScope(keys...)
}

func fixtureScope(keys ...lineageTargetKey) LineageScope {
	return func(pid int, birth string) bool {
		for _, key := range keys {
			if key.pid == pid && birth != "" && key.startToken == birth {
				return true
			}
		}
		return false
	}
}

func startHelperSleeper(t *testing.T, extraEnv ...string) *exec.Cmd {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cmd := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
	cmd.Env = append(os.Environ(), "LINGERX_TEST_LINEAGE_HELPER=sleep")
	cmd.Env = append(cmd.Env, extraEnv...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper sleeper: %v", err)
	}
	cleanupLineageChild(t, cmd)
	return cmd
}

func pidIsAlive(pid int) bool {
	if pid <= 1 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

func waitForPIDDead(t *testing.T, pid int, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if !pidIsAlive(pid) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("expected pid %d to be terminated, still alive", pid)
}

func TestReapOperationLineageCrossPGIDAndSafety(t *testing.T) {
	opID := fmt.Sprintf("op-cross-pgid-%d", time.Now().UnixNano())
	ownInstance := CurrentDaemonInstanceID()
	ownPID := os.Getpid()

	// 1. Spawn a parent that creates a Setsid-escaped child + grandchild and then exits.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	launcher := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
	launcher.Env = append(os.Environ(),
		"LINGERX_TEST_LINEAGE_HELPER=spawn-escaped",
		EnvManaged+"=1",
		EnvDaemonInstance+"="+ownInstance,
		EnvDaemonPID+"="+strconv.Itoa(ownPID),
		EnvOperationID+"="+opID,
		EnvAgentID+"=agent-test",
	)
	escaped, grandchild := launchDetachedPair(t, launcher)
	escapedPID, grandchildPID := escaped.pid, grandchild.pid

	if !pidIsAlive(escapedPID) || !pidIsAlive(grandchildPID) {
		t.Fatalf("expected escaped=%d and grandchild=%d to be alive before reap", escapedPID, grandchildPID)
	}

	// Verify PID+StartToken check rejects mismatched start token (PID reuse protection).
	if verifyProcessIdentity(escapedPID, "0.000001") {
		t.Fatal("expected verifyProcessIdentity to reject mismatched start token")
	}

	// 2. Spawn an untagged bystander and a live foreign-daemon-owned process.
	untagged := startHelperSleeper(t)
	foreignDaemon := startHelperSleeper(t)
	foreignChild := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"=foreign-live-instance",
		EnvDaemonPID+"="+strconv.Itoa(foreignDaemon.Process.Pid),
		EnvOperationID+"="+opID,
	)

	// Allow kernel/procargs visibility to settle.
	time.Sleep(50 * time.Millisecond)

	report := ReapOperationLineage(opID, "")
	if report.Matched < 2 {
		t.Fatalf("expected at least 2 matched processes (escaped + grandchild), got %+v", report)
	}
	if report.Remaining != 0 {
		t.Fatalf("expected 0 remaining processes, got %+v", report)
	}

	waitForPIDDead(t, escapedPID, 2*time.Second)
	waitForPIDDead(t, grandchildPID, 2*time.Second)

	if !pidIsAlive(untagged.Process.Pid) {
		t.Fatal("ReapOperationLineage killed an untagged process")
	}
	if !pidIsAlive(foreignChild.Process.Pid) {
		t.Fatal("ReapOperationLineage killed a process owned by a still-alive foreign daemon")
	}
	if !pidIsAlive(foreignDaemon.Process.Pid) {
		t.Fatal("ReapOperationLineage killed a foreign daemon process")
	}
}

func TestReapStaleOrphansPreservesLiveDaemonAndReapsDeadDaemon(t *testing.T) {
	// Live foreign daemon (simulates L1 keep-alive hot update old daemon).
	liveForeignDaemon := startHelperSleeper(t)
	liveForeignChild := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"=daemon-hot-update-old",
		EnvDaemonPID+"="+strconv.Itoa(liveForeignDaemon.Process.Pid),
		EnvOperationID+"=op-live-foreign",
	)

	// Dead daemon PID: start a trivial command and wait for it to exit so its PID is dead.
	deadCmd := exec.Command("/bin/sh", "-c", "exit 0")
	if err := deadCmd.Run(); err != nil {
		t.Fatalf("dead dummy cmd: %v", err)
	}
	deadPID := deadCmd.Process.Pid

	staleOrphan := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"=daemon-crashed-old",
		EnvDaemonPID+"="+strconv.Itoa(deadPID),
		EnvOperationID+"=op-stale-orphan",
	)

	// Child owned by the current daemon instance must also be preserved during startup reap.
	ownChild := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"=op-own-active",
	)

	time.Sleep(50 * time.Millisecond)

	report := ReapStaleOrphans(CurrentDaemonInstanceID(), os.Getpid(), "", childScope(t, staleOrphan, liveForeignDaemon, liveForeignChild, ownChild))
	if report.Matched < 1 || report.Remaining != 0 {
		t.Fatalf("unexpected stale orphan reap report: %+v", report)
	}

	// Because staleOrphan is a direct child of our test process, reap its zombie via Wait.
	_ = staleOrphan.Wait()
	if pidIsAlive(staleOrphan.Process.Pid) {
		t.Fatal("expected stale orphan from dead daemon to be reaped")
	}
	if !pidIsAlive(liveForeignChild.Process.Pid) {
		t.Fatal("ReapStaleOrphans killed active child of a still-alive old daemon (hot-update violation)")
	}
	if !pidIsAlive(liveForeignDaemon.Process.Pid) {
		t.Fatal("ReapStaleOrphans killed live foreign daemon")
	}
	if !pidIsAlive(ownChild.Process.Pid) {
		t.Fatal("ReapStaleOrphans killed current daemon's own child")
	}
}

func TestReapDaemonLineageOnlyTargetsSpecifiedInstance(t *testing.T) {
	instA := fmt.Sprintf("daemon-exit-A-%d", time.Now().UnixNano())
	instB := fmt.Sprintf("daemon-exit-B-%d", time.Now().UnixNano())

	targetA := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"="+instA,
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"=op-a",
	)
	otherB := startHelperSleeper(t,
		EnvManaged+"=1",
		EnvDaemonInstance+"="+instB,
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"=op-b",
	)

	time.Sleep(50 * time.Millisecond)

	// Same ownership tags as targetA, but never registered to this fixture.
	outside := startHelperSleeper(t, EnvManaged+"=1", EnvDaemonInstance+"="+instA, EnvDaemonPID+"="+strconv.Itoa(os.Getpid()), EnvOperationID+"=op-a")
	outsideKey := fixtureChild(t, outside)
	report := ReapDaemonLineage(instA, os.Getpid(), childScope(t, targetA, otherB))
	if !verifyProcessIdentity(outsideKey.pid, outsideKey.startToken) {
		t.Fatal("daemon shutdown crossed the fixture boundary")
	}
	if report.Matched != 1 || report.Remaining != 0 {
		t.Fatalf("unexpected daemon lineage reap report: %+v", report)
	}
	_ = targetA.Wait()
	if pidIsAlive(targetA.Process.Pid) {
		t.Fatal("expected instance A child to be reaped")
	}
	if !pidIsAlive(otherB.Process.Pid) {
		t.Fatal("ReapDaemonLineage killed instance B child")
	}
}

func TestSnapshotLineageProcessesPopulatesCWDForSystemBinary(t *testing.T) {
	workDir := filepath.Join(t.TempDir(), "cwd-probe-target")
	if err := os.MkdirAll(workDir, 0o750); err != nil {
		t.Fatalf("mkdir workDir: %v", err)
	}
	wantCWD, err := filepath.EvalSymlinks(workDir)
	if err != nil {
		wantCWD = filepath.Clean(workDir)
	}

	cmd := exec.Command("/bin/sleep", "30")
	cmd.Dir = workDir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start /bin/sleep: %v", err)
	}
	cleanupLineageChild(t, cmd)

	var found *lineageProcessInfo
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		snapshot, err := snapshotLineageProcesses()
		if err != nil {
			t.Fatalf("snapshotLineageProcesses: %v", err)
		}
		for i := range snapshot {
			if snapshot[i].PID == cmd.Process.Pid {
				found = &snapshot[i]
				break
			}
		}
		if found != nil && found.CWD != "" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if found == nil {
		t.Fatalf("did not observe /bin/sleep pid=%d in snapshot", cmd.Process.Pid)
	}
	gotCWD := filepath.Clean(found.CWD)
	if resolved, err := filepath.EvalSymlinks(gotCWD); err == nil && resolved != "" {
		gotCWD = filepath.Clean(resolved)
	}
	if gotCWD != filepath.Clean(wantCWD) {
		t.Fatalf("snapshot info.CWD = %q (resolved %q), want %q", found.CWD, gotCWD, wantCWD)
	}
}

func TestReapOperationAndStaleOrphansHandleSIPStrippedSystemBinaries(t *testing.T) {
	regDir := t.TempDir()
	SetLineageRegistryDir(regDir)
	t.Cleanup(func() {
		SetLineageRegistryDir("")
	})

	opID := fmt.Sprintf("op-sip-reap-%d", time.Now().UnixNano())

	// 1. Tracked /bin/sh + /bin/sleep started via process.Start (and Setsid-escaped /bin/sleep).
	shCmd := exec.Command("/bin/sh", "-c", "sleep 30")
	shCmd.Env = append(os.Environ(),
		EnvManaged+"=1",
		EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"="+opID,
	)
	if err := Start(shCmd); err != nil {
		t.Fatalf("Start(/bin/sh): %v", err)
	}
	t.Cleanup(func() {
		if shCmd.ProcessState == nil {
			_ = Signal(shCmd, syscall.SIGKILL)
			_ = shCmd.Wait()
			Release(shCmd)
		}
	})

	// Also start a standalone Setsid /bin/sleep (and /bin/zsh when present)
	// registered directly via TrackOperationProcess (mirrors SIP envp-stripped
	// Apple system binaries on macOS).
	setsidSleep := exec.Command("/bin/sleep", "30")
	setsidSleep.Env = append(os.Environ(),
		EnvManaged+"=1",
		EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
		EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		EnvOperationID+"="+opID,
	)
	setsidSleep.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := setsidSleep.Start(); err != nil {
		t.Fatalf("start setsid /bin/sleep: %v", err)
	}
	cleanupLineageChild(t, setsidSleep)
	TrackOperationProcess(opID, setsidSleep.Process.Pid)

	var zshCmd *exec.Cmd
	if _, err := os.Stat("/bin/zsh"); err == nil {
		zshCmd = exec.Command("/bin/zsh", "-c", "sleep 30")
		zshCmd.Env = append(os.Environ(),
			EnvManaged+"=1",
			EnvDaemonInstance+"="+CurrentDaemonInstanceID(),
			EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
			EnvOperationID+"="+opID,
		)
		zshCmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := zshCmd.Start(); err != nil {
			t.Fatalf("start setsid /bin/zsh: %v", err)
		}
		cleanupLineageChild(t, zshCmd)
		TrackOperationProcess(opID, zshCmd.Process.Pid)
	}

	// 2. Untagged Setsid /bin/sleep anchored in an isolated workitem_*/wt directory
	// (simulates a user editor or terminal opened inside the worktree without
	// LINGERX_MANAGED=1 or registry tracking): MUST NEVER be killed.
	worktreeDir := filepath.Join(t.TempDir(), "task-workspaces", "tenant1", "agent1", "workitem_1302", "wt")
	if err := os.MkdirAll(worktreeDir, 0o750); err != nil {
		t.Fatalf("mkdir worktreeDir: %v", err)
	}
	wtSleep := exec.Command("/bin/sleep", "30")
	wtSleep.Dir = worktreeDir
	wtSleep.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := wtSleep.Start(); err != nil {
		t.Fatalf("start worktree /bin/sleep: %v", err)
	}
	cleanupLineageChild(t, wtSleep)

	time.Sleep(60 * time.Millisecond)

	// ReapOperationLineage must reap ONLY explicitly owned processes
	// (shCmd, setsidSleep, and zshCmd when /bin/zsh exists) and MUST leave the
	// untagged worktree process (wtSleep) completely untouched.
	wantMinMatched := 1
	if zshCmd != nil {
		wantMinMatched++
	}
	_ = Signal(shCmd, syscall.SIGTERM)
	report := ReapOperationLineage(opID, worktreeDir)
	if report.Matched < wantMinMatched || report.Remaining != 0 {
		t.Fatalf("ReapOperationLineage(%q, worktree) = %+v, want Matched>=%d and Remaining==0", opID, report, wantMinMatched)
	}
	_ = shCmd.Wait()
	_ = setsidSleep.Wait()
	if zshCmd != nil {
		_ = zshCmd.Wait()
		if pidIsAlive(zshCmd.Process.Pid) {
			t.Fatalf("expected zshCmd (pid=%d) to be reaped", zshCmd.Process.Pid)
		}
	}
	Release(shCmd)

	for name, pid := range map[string]int{
		"shCmd":       shCmd.Process.Pid,
		"setsidSleep": setsidSleep.Process.Pid,
	} {
		if pidIsAlive(pid) {
			t.Fatalf("expected %s (pid=%d) to be reaped", name, pid)
		}
	}
	if !pidIsAlive(wtSleep.Process.Pid) {
		t.Fatalf("ReapOperationLineage killed untagged worktree user process wtSleep (pid=%d)", wtSleep.Process.Pid)
	}

	// 3. Simulate daemon crash & restart: persisted registry reaps dead-daemon /bin/sleep
	// while preserving live foreign daemon's tracked /bin/sleep.
	deadCmd := exec.Command("/bin/sh", "-c", "exit 0")
	if err := deadCmd.Run(); err != nil {
		t.Fatalf("dead dummy cmd: %v", err)
	}
	deadPID := deadCmd.Process.Pid

	liveForeignDaemon := startHelperSleeper(t)

	staleSleep := exec.Command("/bin/sleep", "30")
	staleSleep.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := staleSleep.Start(); err != nil {
		t.Fatalf("start stale /bin/sleep: %v", err)
	}
	cleanupLineageChild(t, staleSleep)

	liveForeignSleep := exec.Command("/bin/sleep", "30")
	liveForeignSleep.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := liveForeignSleep.Start(); err != nil {
		t.Fatalf("start live foreign /bin/sleep: %v", err)
	}
	cleanupLineageChild(t, liveForeignSleep)

	trackLineageProcessPlatform(staleSleep.Process.Pid, "", LineageTags{
		DaemonInstance: "daemon-crashed-1302",
		DaemonPID:      deadPID,
		OperationID:    "op-crashed-1302",
	})
	trackLineageProcessPlatform(liveForeignSleep.Process.Pid, "", LineageTags{
		DaemonInstance: "daemon-live-foreign-1302",
		DaemonPID:      liveForeignDaemon.Process.Pid,
		OperationID:    "op-live-foreign-1302",
	})

	// Clear in-memory registry cache to force reload from persisted JSON on disk.
	lineageRegistry.mu.Lock()
	lineageRegistry.entries = make(map[string]lineageRegistryEntry)
	lineageRegistry.loadedDir = ""
	lineageRegistry.mu.Unlock()

	staleReport := ReapStaleOrphans(CurrentDaemonInstanceID(), os.Getpid(), "", childScope(t, staleSleep, liveForeignSleep, liveForeignDaemon, wtSleep))
	if staleReport.Matched < 1 || staleReport.Remaining != 0 {
		t.Fatalf("ReapStaleOrphans with persisted registry = %+v, want Matched>=1 Remaining==0", staleReport)
	}
	_ = staleSleep.Wait()
	if pidIsAlive(staleSleep.Process.Pid) {
		t.Fatal("expected persisted dead-daemon /bin/sleep to be reaped after reload")
	}
	if !pidIsAlive(liveForeignSleep.Process.Pid) {
		t.Fatal("ReapStaleOrphans killed live foreign daemon's tracked /bin/sleep")
	}
}

func TestReapStaleOrphansNeverKillsUntaggedWorktreeUserProcess(t *testing.T) {
	taskWorkspacesRoot := filepath.Join(t.TempDir(), "task-workspaces")
	wtDir := filepath.Join(taskWorkspacesRoot, "tenant-a", "agent-a", "workitem_888", "wt")
	if err := os.MkdirAll(wtDir, 0o750); err != nil {
		t.Fatalf("mkdir worktree: %v", err)
	}

	// Spawn a detached (PPID=1 via launcher exit) untagged user process anchored
	// inside task-workspaces/.../workitem_888/wt without LINGERX_MANAGED=1 or
	// lineage registry ownership.
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	launcher := exec.Command(exe, "-test.run=^TestLineageHelperProcess$")
	launcher.Dir = wtDir
	launcher.Env = append(os.Environ(), "LINGERX_TEST_LINEAGE_HELPER=spawn-escaped")
	escaped, grandchild := launchDetachedPair(t, launcher)
	escapedPID, grandchildPID := escaped.pid, grandchild.pid

	time.Sleep(50 * time.Millisecond)

	report := ReapStaleOrphans(CurrentDaemonInstanceID(), os.Getpid(), taskWorkspacesRoot, fixtureScope(escaped, grandchild))
	if report.Matched != 0 || report.Signaled != 0 {
		t.Fatalf("expected ReapStaleOrphans to skip untagged path-only process, got %+v", report)
	}
	if !pidIsAlive(escapedPID) || !pidIsAlive(grandchildPID) {
		t.Fatalf("ReapStaleOrphans killed untagged worktree user process (escaped=%d grandchild=%d)", escapedPID, grandchildPID)
	}
}

func TestSelectStaleOrphansConservativelySkipsMissingOwnerPID(t *testing.T) {
	snapshot := []lineageProcessInfo{
		{PID: 500, PPID: 1, PGID: 500, StartToken: "100.000001", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		// Managed process with missing ownerPID and PPID=1: MUST be conservatively skipped.
		{
			PID: 601, PPID: 1, PGID: 601, StartToken: "100.000002", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-unknown",
				EnvOperationID:    "op-no-owner-pid",
			},
		},
		// Managed process with non-numeric/unreadable ownerPID and PPID=1: MUST be skipped.
		{
			PID: 602, PPID: 1, PGID: 602, StartToken: "100.000003", Name: "node",
			Env: map[string]string{
				EnvManaged:   "1",
				EnvDaemonPID: "invalid",
			},
		},
		// Registry-tracked process whose registry record lacks DaemonPID: MUST be skipped.
		{PID: 603, PPID: 1, PGID: 603, StartToken: "100.000004", Name: "sleep"},
		// Verified dead-daemon orphan with valid dead ownerPID: MUST be selected.
		{
			PID: 604, PPID: 1, PGID: 604, StartToken: "100.000005", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-dead-999",
				EnvDaemonPID:      "999",
				EnvOperationID:    "op-dead",
			},
		},
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	selector := selectStaleOrphans(
		"daemon-500-live",
		500,
		500,
		[]TrackedLineageEntry{{PID: 603, StartToken: "100.000004", DaemonInstance: "daemon-old", DaemonPID: 0}},
		func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 },
	)

	matched, skipped := selector(snapshot, byPID, map[int]bool{})
	if len(matched) != 1 || matched[604].info.PID != 604 {
		t.Fatalf("expected only verified dead-daemon PID 604 matched, got %+v", matched)
	}
	if skipped < 3 {
		t.Fatalf("expected missing-ownerPID targets to be skipped, got skipped=%d", skipped)
	}
	for _, protectedPID := range []int{601, 602, 603} {
		if _, found := matched[protectedPID]; found {
			t.Fatalf("missing-ownerPID process %d must never be selected for reaping", protectedPID)
		}
	}
}

func TestRunLineageReapRescanDropsTargetWhoseOwnershipChangedBeforeSIGKILL(t *testing.T) {
	// Pass 1 sees PID 701 & 702 as dead-daemon orphans (SIGTERM sent).
	// Pass 2 sees PID 701 now owned by current live daemon 500:
	// runLineageReap MUST drop PID 701 from SIGKILL escalation AND STILL report
	// Remaining == 1 (PID 701 remained alive) instead of falsely reporting 0.
	ownershipChanged := false
	var sigtermPIDs []int
	var sigkillPIDs []int
	sawNilRevalidate := false

	ops := lineageReapOps{
		selfPID:   500,
		termGrace: 5 * time.Millisecond,
		killGrace: 5 * time.Millisecond,
		snapshot: func() ([]lineageProcessInfo, error) {
			if !ownershipChanged {
				return []lineageProcessInfo{
					{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
					{
						PID: 701, PPID: 1, PGID: 701, StartToken: "2.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					},
					{
						PID: 702, PPID: 1, PGID: 702, StartToken: "3.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					},
				}, nil
			}
			// On rescan, PID 701 is now protected (owned by current daemon 500),
			// while PID 702 remains a dead-daemon orphan.
			return []lineageProcessInfo{
				{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
				{
					PID: 701, PPID: 500, PGID: 701, StartToken: "2.0", Name: "worker",
					Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-500-live", EnvDaemonPID: "500"},
				},
				{
					PID: 702, PPID: 1, PGID: 702, StartToken: "3.0", Name: "worker",
					Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
				},
			}, nil
		},
		probe: func(pid int, token string) ProcessProbeStatus {
			if pid == 702 && len(sigkillPIDs) > 0 {
				return ProbeExited
			}
			if (pid == 701 && token == "2.0") || (pid == 702 && token == "3.0") {
				return ProbeAlive
			}
			return ProbeExited
		},
		signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
			if revalidate == nil {
				sawNilRevalidate = true
				return false
			}
			if !revalidate() {
				return false
			}
			if sig == syscall.SIGTERM {
				sigtermPIDs = append(sigtermPIDs, pid)
				if len(sigtermPIDs) == 2 {
					ownershipChanged = true
				}
			} else if sig == syscall.SIGKILL {
				sigkillPIDs = append(sigkillPIDs, pid)
			}
			return true
		},
	}

	selector := selectStaleOrphans(
		"daemon-500-live",
		500,
		500,
		nil,
		func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 },
	)

	report := runLineageReapWith(selector, ops)
	if sawNilRevalidate {
		t.Fatal("signalProc received nil revalidate callback; real-time revalidation is mandatory")
	}
	if len(sigtermPIDs) != 2 {
		t.Fatalf("expected SIGTERM on both initial orphans, got %v", sigtermPIDs)
	}
	if len(sigkillPIDs) != 1 || sigkillPIDs[0] != 702 {
		t.Fatalf("expected SIGKILL ONLY on still-eligible PID 702 (dropping PID 701 after ownership change), got %v", sigkillPIDs)
	}
	if report.Matched != 2 || report.Remaining != 1 || len(report.Survivors) != 1 || report.Survivors[0].PID != 701 {
		t.Fatalf("expected Remaining=1 for live disqualified PID 701, got %+v", report)
	}
}

func TestOperationLineageRejectsMissingOwnerPIDWithPPID1(t *testing.T) {
	snapshot := []lineageProcessInfo{
		{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		// Same daemon instance + PPID=1 + missing ownerPID: MUST be rejected.
		{
			PID: 611, PPID: 1, PGID: 611, StartToken: "2.0", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-500-live",
				EnvOperationID:    "op-target",
			},
		},
		// No daemon instance + PPID=1 + missing ownerPID: MUST be rejected.
		{
			PID: 612, PPID: 1, PGID: 612, StartToken: "3.0", Name: "node",
			Env: map[string]string{
				EnvManaged:     "1",
				EnvOperationID: "op-target",
			},
		},
		// Registry entry with same instance + missing DaemonPID (0) + PPID=1: MUST be rejected.
		{PID: 613, PPID: 1, PGID: 613, StartToken: "4.0", Name: "sleep"},
		// Valid local process with matching ownerPID=500: MUST be selected.
		{
			PID: 614, PPID: 1, PGID: 614, StartToken: "5.0", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-500-live",
				EnvDaemonPID:      "500",
				EnvOperationID:    "op-target",
			},
		},
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	sel := selectOperationLineageTargets(
		"op-target",
		"daemon-500-live",
		500,
		[]TrackedLineageEntry{{PID: 613, StartToken: "4.0", OperationID: "op-target", DaemonInstance: "daemon-500-live", DaemonPID: 0}},
		func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 },
	)

	matched, skipped := sel(snapshot, byPID, map[int]bool{})
	if len(matched) != 1 || matched[614].info.PID != 614 {
		t.Fatalf("expected ONLY valid ownerPID process 614 matched, got %+v", matched)
	}
	if skipped < 3 {
		t.Fatalf("expected missing-ownerPID processes to be skipped, got skipped=%d", skipped)
	}
	for _, blocked := range []int{611, 612, 613} {
		if _, found := matched[blocked]; found {
			t.Fatalf("missing-ownerPID PPID=1 process %d must never be reaped", blocked)
		}
	}
}

func TestLineageRegistryNeverOverwritesForeignDaemonProcessForSameOp(t *testing.T) {
	store := &lineageRegistryStore{
		entries: make(map[string]lineageRegistryEntry),
	}
	// Seed existing foreign daemon ownership record for PID 801 on op-shared.
	store.recordBatch([]lineageRegistryEntry{{
		PID:            801,
		StartToken:     "10.0",
		OperationID:    "op-shared",
		DaemonInstance: "daemon-700-foreign",
		DaemonPID:      700,
		RecordedAt:     time.Now().UTC(),
	}})

	snapshot := []lineageProcessInfo{
		{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		{PID: 700, PPID: 1, PGID: 700, StartToken: "2.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
		// Registry-tracked SIP-stripped process owned by foreign daemon 700.
		{PID: 801, PPID: 700, PGID: 801, StartToken: "10.0", Name: "sleep"},
		// Env-tagged foreign daemon process carrying the same op-shared.
		{
			PID: 802, PPID: 700, PGID: 802, StartToken: "11.0", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-700-foreign",
				EnvDaemonPID:      "700",
				EnvOperationID:    "op-shared",
			},
		},
		// Genuine local process carrying op-shared.
		{
			PID: 803, PPID: 500, PGID: 803, StartToken: "12.0", Name: "node",
			Env: map[string]string{
				EnvManaged:        "1",
				EnvDaemonInstance: "daemon-500-local",
				EnvDaemonPID:      "500",
				EnvOperationID:    "op-shared",
			},
		},
	}

	snapshotLineageDescendantsFromSnapshot(0, "", LineageTags{
		DaemonInstance: "daemon-500-local",
		DaemonPID:      500,
		OperationID:    "op-shared",
	}, 500, snapshot, store)

	// Direct conflicting recordBatch call MUST also refuse to overwrite foreign ownership.
	store.recordBatch([]lineageRegistryEntry{{
		PID:            801,
		StartToken:     "10.0",
		OperationID:    "op-shared",
		DaemonInstance: "daemon-500-local",
		DaemonPID:      500,
		RecordedAt:     time.Now().UTC(),
	}})

	byKey := make(map[string]lineageRegistryEntry)
	for _, e := range store.snapshotEntries() {
		byKey[lineageEntryKey(e.PID, e.StartToken)] = e
	}
	e801, ok := byKey[lineageEntryKey(801, "10.0")]
	if !ok || e801.DaemonInstance != "daemon-700-foreign" || e801.DaemonPID != 700 {
		t.Fatalf("foreign registry entry 801 was overwritten as local: %+v", e801)
	}
	if e802, exists := byKey[lineageEntryKey(802, "11.0")]; exists {
		t.Fatalf("foreign env process 802 must never be registered under local daemon: %+v", e802)
	}
	e803, ok := byKey[lineageEntryKey(803, "12.0")]
	if !ok || e803.DaemonInstance != "daemon-500-local" || e803.DaemonPID != 500 {
		t.Fatalf("expected local process 803 recorded under local daemon, got %+v", e803)
	}
}

func TestRunLineageReapNeverSIGKILLsNewRound2TargetAndHandlesRescanOrProbeErrors(t *testing.T) {
	t.Run("round2_newly_discovered_target_never_gets_sigkill_without_sigterm", func(t *testing.T) {
		termFinished := false
		var sigtermPIDs, sigkillPIDs []int
		ops := lineageReapOps{
			selfPID:   500,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				procs := []lineageProcessInfo{
					{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
					{
						PID: 711, PPID: 1, PGID: 711, StartToken: "2.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					},
				}
				if termFinished {
					// Brand new target appears only in Round-2 rescan.
					procs = append(procs, lineageProcessInfo{
						PID: 712, PPID: 1, PGID: 712, StartToken: "3.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					})
				}
				return procs, nil
			},
			probe: func(pid int, token string) ProcessProbeStatus {
				if pid == 711 && len(sigkillPIDs) > 0 {
					return ProbeExited
				}
				if (pid == 711 && token == "2.0") || (pid == 712 && token == "3.0") {
					return ProbeAlive
				}
				return ProbeExited
			},
			signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				if sig == syscall.SIGTERM {
					sigtermPIDs = append(sigtermPIDs, pid)
					termFinished = true
				} else if sig == syscall.SIGKILL {
					sigkillPIDs = append(sigkillPIDs, pid)
				}
				return true
			},
		}
		selector := selectStaleOrphans("daemon-500", 500, 500, nil, func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 })
		report := runLineageReapWith(selector, ops)
		if len(sigtermPIDs) != 1 || sigtermPIDs[0] != 711 {
			t.Fatalf("sigtermPIDs = %v, want [711]", sigtermPIDs)
		}
		if len(sigkillPIDs) != 1 || sigkillPIDs[0] != 711 {
			t.Fatalf("sigkillPIDs = %v, want ONLY [711] (newly appeared PID 712 must not receive SIGKILL without SIGTERM)", sigkillPIDs)
		}
		if report.Remaining != 1 || len(report.Survivors) != 1 || report.Survivors[0].PID != 712 || report.Survivors[0].Code != "new_target_pending" {
			t.Fatalf("expected PID 711 exited and newly discovered PID 712 reported as new_target_pending, got %+v", report)
		}
	})

	t.Run("rescan_error_never_reports_remaining_zero_for_live_target", func(t *testing.T) {
		termSent := false
		var sigkillPIDs []int
		ops := lineageReapOps{
			selfPID:   500,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				if termSent {
					return nil, errors.New("simulated procfs scan failure")
				}
				return []lineageProcessInfo{
					{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
					{
						PID: 721, PPID: 1, PGID: 721, StartToken: "2.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					},
				}, nil
			},
			probe: func(pid int, token string) ProcessProbeStatus {
				if pid == 721 && token == "2.0" {
					return ProbeAlive
				}
				return ProbeExited
			},
			signalProc: func(pid int, _ string, sig syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				if sig == syscall.SIGTERM {
					termSent = true
				} else if sig == syscall.SIGKILL {
					sigkillPIDs = append(sigkillPIDs, pid)
				}
				return true
			},
		}
		selector := selectStaleOrphans("daemon-500", 500, 500, nil, func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 })
		report := runLineageReapWith(selector, ops)
		if len(sigkillPIDs) != 0 {
			t.Fatalf("must not send SIGKILL when rescan fails, got %v", sigkillPIDs)
		}
		if report.Matched != 1 || report.Remaining != 1 || len(report.Survivors) != 1 || report.Survivors[0].Code != "rescan_failed" {
			t.Fatalf("rescan failure must still report live survivor Remaining=1, got %+v", report)
		}
	})

	t.Run("probe_unknown_never_treated_as_exited", func(t *testing.T) {
		afterTerm := false
		ops := lineageReapOps{
			selfPID:   500,
			termGrace: 5 * time.Millisecond,
			killGrace: 5 * time.Millisecond,
			snapshot: func() ([]lineageProcessInfo, error) {
				return []lineageProcessInfo{
					{PID: 500, PPID: 1, PGID: 500, StartToken: "1.0", Name: "linger-computer-daemon", ExecPath: "/bin/linger-computer-daemon"},
					{
						PID: 731, PPID: 1, PGID: 731, StartToken: "2.0", Name: "worker",
						Env: map[string]string{EnvManaged: "1", EnvDaemonInstance: "daemon-dead", EnvDaemonPID: "999"},
					},
				}, nil
			},
			probe: func(pid int, token string) ProcessProbeStatus {
				if pid == 731 && token == "2.0" {
					if !afterTerm {
						return ProbeAlive
					}
					return ProbeUnknown
				}
				return ProbeExited
			},
			signalProc: func(_ int, _ string, sig syscall.Signal, revalidate func() bool) bool {
				if revalidate == nil || !revalidate() {
					return false
				}
				if sig == syscall.SIGTERM {
					afterTerm = true
				}
				return true
			},
		}
		selector := selectStaleOrphans("daemon-500", 500, 500, nil, func(pid int, _ map[int]lineageProcessInfo) bool { return pid == 500 })
		report := runLineageReapWith(selector, ops)
		if report.Matched != 1 || report.Remaining != 1 || len(report.Survivors) != 1 || report.Survivors[0].Status != ProbeUnknown || report.Survivors[0].Code != "probe_error" {
			t.Fatalf("ProbeUnknown must count as Remaining=1 with probe_error, got %+v", report)
		}
	})
}
