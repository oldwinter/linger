//go:build darwin || linux

package resourcemanager

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	localproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func TestResourceManagerHelperSleeper(t *testing.T) {
	t.Parallel()
	if os.Getenv("LINGERX_RM_TEST_SLEEPER") != "1" {
		return
	}
	time.Sleep(30 * time.Second)
	os.Exit(0)
}

func TestLiveUnixScanAndSafeBirthTimeTermination(t *testing.T) {
	t.Parallel()
	// Spawn a benign child process tagged as an ended operation of the current
	// test process (using a live owner PID so concurrent ReapStaleOrphans tests
	// in sibling packages never reap this fixture mid-test, and using the test
	// binary itself so macOS SIP preserves kern.procargs2 envp).
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable() = %v", err)
	}
	daemonInst := "daemon-current-" + strconv.Itoa(os.Getpid())
	cmd := exec.Command(exe, "-test.run=^TestResourceManagerHelperSleeper$")
	cmd.Env = append(os.Environ(),
		"LINGERX_RM_TEST_SLEEPER=1",
		localproc.EnvManaged+"=1",
		localproc.EnvDaemonInstance+"="+daemonInst,
		localproc.EnvDaemonPID+"="+strconv.Itoa(os.Getpid()),
		localproc.EnvOperationID+"=op-live-test",
		localproc.EnvAgentID+"=agent-test",
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	childPID := cmd.Process.Pid
	doneCh := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(doneCh)
	}()
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		select {
		case <-doneCh:
		case <-time.After(2 * time.Second):
		}
	})

	svc := NewService(Dependencies{
		StateDirectory:   t.TempDir(),
		DaemonPID:        os.Getpid(),
		DaemonInstanceID: daemonInst,
	})

	var childNode *ProcessNode
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		snap, err := svc.Snapshot()
		if err != nil {
			t.Fatalf("Snapshot() error = %v", err)
		}
		flat := flattenNodes(snap.Processes)
		if node, ok := flat[childPID]; ok {
			childNode = node
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if childNode == nil {
		t.Fatalf("live OS scan failed to attribute child PID %d", childPID)
	}
	if !childNode.IsOrphan || !childNode.CanKill || childNode.StartTimeNS <= 0 {
		t.Fatalf("unexpected child node attributes: %+v", childNode)
	}

	// Self PID and parent PID must be strictly rejected with ErrForbiddenTarget.
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionKillTree,
		PID:         os.Getpid(),
		StartTimeNS: childNode.StartTimeNS,
	}); !errors.Is(err, ErrForbiddenTarget) {
		t.Fatalf("kill self pid err = %v, want ErrForbiddenTarget", err)
	}
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionKillTree,
		PID:         os.Getppid(),
		StartTimeNS: childNode.StartTimeNS,
	}); !errors.Is(err, ErrForbiddenTarget) {
		t.Fatalf("kill parent pid err = %v, want ErrForbiddenTarget", err)
	}

	// Wrong start_time_ns must return ErrIdentityMismatch and leave child alive.
	if _, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionTerminateTree,
		PID:         childPID,
		StartTimeNS: childNode.StartTimeNS + 12345,
	}); !errors.Is(err, ErrIdentityMismatch) {
		t.Fatalf("mismatched start_time_ns err = %v, want ErrIdentityMismatch", err)
	}

	// Exact start_time_ns cleanly terminates the child process.
	res, err := svc.ExecuteAction(context.Background(), ActionRequest{
		Action:      ActionTerminateTree,
		PID:         childPID,
		StartTimeNS: childNode.StartTimeNS,
	})
	if err != nil {
		t.Fatalf("terminate_tree err = %v", err)
	}
	if !res.OK || res.AffectedCount < 1 {
		t.Fatalf("unexpected terminate_tree result: %+v", res)
	}

	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("child PID %d did not exit after terminate_tree", childPID)
	}
}
