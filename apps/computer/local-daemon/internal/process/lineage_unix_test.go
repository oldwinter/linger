//go:build darwin || linux

package process

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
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
		grandchildPID := strings.TrimSpace(line)
		fmt.Printf("%d %s\n", escaped.Process.Pid, grandchildPID)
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
		fmt.Printf("%d\n", grandchild.Process.Pid)
		time.Sleep(60 * time.Second)
		os.Exit(0)
	default:
		os.Exit(2)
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
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})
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
	out, err := launcher.CombinedOutput()
	if err != nil {
		t.Fatalf("launcher failed: %v\noutput: %s", err, string(out))
	}
	fields := strings.Fields(strings.TrimSpace(string(out)))
	if len(fields) != 2 {
		t.Fatalf("unexpected launcher output %q", string(out))
	}
	escapedPID, err1 := strconv.Atoi(fields[0])
	grandchildPID, err2 := strconv.Atoi(fields[1])
	if err1 != nil || err2 != nil {
		t.Fatalf("parse pids from %q: %v %v", string(out), err1, err2)
	}
	t.Cleanup(func() {
		_ = syscall.Kill(-escapedPID, syscall.SIGKILL)
		_ = syscall.Kill(escapedPID, syscall.SIGKILL)
		_ = syscall.Kill(grandchildPID, syscall.SIGKILL)
	})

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

	report := ReapStaleOrphans(CurrentDaemonInstanceID(), os.Getpid(), "")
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

	report := ReapDaemonLineage(instA, os.Getpid())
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
