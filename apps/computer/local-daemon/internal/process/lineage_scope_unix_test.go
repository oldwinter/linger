//go:build darwin || linux

package process

import (
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"
)

func TestReapStaleOrphansConcurrentScopesNeverCrossFixtures(t *testing.T) {
	dead := exec.Command("/bin/sh", "-c", "exit 0")
	if err := dead.Run(); err != nil {
		t.Fatal(err)
	}
	start := func() *exec.Cmd {
		return startHelperSleeper(t, EnvManaged+"=1", EnvDaemonInstance+"=fixture-stale",
			EnvDaemonPID+"="+strconv.Itoa(dead.Process.Pid), EnvOperationID+"=fixture-shared")
	}
	// All three orphans have identical tags. Only the birth identities
	// distinguish them. The untagged child is in-scope but never authorized.
	first, second, bystander := start(), start(), start()
	untagged := startHelperSleeper(t)
	other := fixtureChild(t, bystander)
	unknown := fixtureChild(t, untagged)
	var results [2]chan ReapReport
	for i, target := range []*exec.Cmd{first, second} {
		key := fixtureChild(t, target)
		scope := fixtureScope(key, unknown, lineageTargetKey{pid: other.pid, startToken: other.startToken + "-wrong"})
		results[i] = make(chan ReapReport, 1)
		go func(ch chan ReapReport) {
			ch <- ReapStaleOrphans(CurrentDaemonInstanceID(), os.Getpid(), "", scope)
		}(results[i])
	}
	for _, result := range results {
		if report := <-result; report.Matched != 1 || report.Signaled != 1 || report.Remaining != 0 {
			t.Errorf("expected exactly one confirmed cleanup, got %+v", report)
		}
	}
	for _, target := range []*exec.Cmd{first, second} {
		if _, ok := inspectLiveLineageProcess(target.Process.Pid); ok {
			t.Fatal("in-scope orphan survived")
		}
		_ = target.Wait()
		if !target.ProcessState.Sys().(syscall.WaitStatus).Signaled() {
			t.Fatal("expected real signal termination")
		}
	}
	for _, key := range []lineageTargetKey{other, unknown} {
		if !verifyProcessIdentity(key.pid, key.startToken) {
			t.Fatal("other fixture or unowned process did not survive")
		}
	}
}

func TestReapScopeRecheckedBeforeEscalation(t *testing.T) {
	if ready := os.Getenv("LINGERX_TEST_REAP_READY"); ready != "" {
		signal.Ignore(syscall.SIGTERM)
		if err := os.WriteFile(ready, nil, 0600); err != nil {
			t.Fatal(err)
		}
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ready := filepath.Join(t.TempDir(), "ready")
	child := exec.Command(exe, "-test.run=^TestReapScopeRecheckedBeforeEscalation$")
	child.Env = []string{"LINGERX_TEST_REAP_READY=" + ready, EnvManaged + "=1",
		EnvDaemonInstance + "=" + CurrentDaemonInstanceID(), EnvDaemonPID + "=" + strconv.Itoa(os.Getpid()), EnvOperationID + "=rescan"}
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	cleanupLineageChild(t, child)
	key := fixtureChild(t, child)
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("child did not signal readiness")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Only the initial scan may select this child. Its birth and owner stay
	// unchanged, so an escalation that forgets the scope really would kill it.
	scans := 0
	report := ReapDaemonLineage(CurrentDaemonInstanceID(), os.Getpid(), func(pid int, birth string) bool {
		if pid != key.pid || birth != key.startToken {
			return false
		}
		scans++
		return scans == 1
	})
	if scans < 2 || report.Signaled != 1 || report.Killed != 0 || report.Remaining != 1 || !verifyProcessIdentity(key.pid, key.startToken) {
		t.Fatalf("scope not honored during escalation: scans=%d report=%+v", scans, report)
	}
}
