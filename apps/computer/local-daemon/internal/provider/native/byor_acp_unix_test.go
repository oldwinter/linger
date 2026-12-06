//go:build unix

package native

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestBYORACPStopKillsGrandchildProcessTree(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "grandchild.pid")
	tempDir := filepath.Join(t.TempDir(), "byor-temp")
	if err := os.MkdirAll(tempDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var releaseCalled atomic.Bool
	rt := byorFakeRuntime(t, "opencode", "spawn-grandchild", map[string]string{
		"BYOR_FAKE_GRANDCHILD_PID_FILE": pidFile,
	}, func() (func() error, error) {
		return func() error {
			releaseCalled.Store(true)
			return os.RemoveAll(tempDir)
		}, nil
	})
	t.Cleanup(func() {
		raw, err := os.ReadFile(pidFile)
		if err != nil {
			return
		}
		if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	run, err := rt.Start(ctx, "spawn child", RunSpec{Dir: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	for range run.Events {
	}
	outcome, ok := <-run.Outcome
	if !ok {
		t.Fatal("outcome channel closed without value")
	}
	if outcome.Status != statusCompleted || outcome.Output != "spawned" {
		t.Fatalf("outcome = %+v, want completed with output spawned", outcome)
	}
	if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
		t.Fatalf("outcome = %+v, want confirmed process-tree cleanup", outcome)
	}
	if !releaseCalled.Load() {
		t.Fatal("expected RetainProcessTemp release to run after confirmed cleanup")
	}
	if _, err := os.Stat(tempDir); !os.IsNotExist(err) {
		t.Fatalf("expected tempDir removed after confirmed cleanup, got err=%v", err)
	}

	raw, err := os.ReadFile(pidFile)
	if err != nil {
		t.Fatalf("read grandchild pid file: %v", err)
	}
	grandchildPID, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || grandchildPID <= 0 {
		t.Fatalf("invalid grandchild pid %q: %v", string(raw), err)
	}
	if err := syscall.Kill(grandchildPID, 0); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("grandchild pid %d still exists after stop (kill 0 err = %v)", grandchildPID, err)
	}
}
