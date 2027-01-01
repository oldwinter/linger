package process

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestFreshCommandStartsAfterETXTBSYConsumesTheFirst(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeReadyScript(t)
	failed := exec.Command(script)
	failed.Err = syscall.ETXTBSY
	if err := failed.Start(); err == nil || !isETXTBSY(err) {
		t.Fatalf("forced start error = %v, want ETXTBSY", err)
	}
	if err := failed.Start(); err == nil || !strings.Contains(err.Error(), "already started") {
		t.Fatalf("second Start error = %v, want os/exec already started", err)
	}
	fresh := cloneExecCmd(exec.Command(script))
	if fresh == failed {
		t.Fatal("clone reused the failed command")
	}
	started := time.Now()
	if err := fresh.Start(); err != nil {
		t.Fatal(err)
	}
	if fresh.Process == nil {
		t.Fatal("fresh command did not start")
	}
	if err := fresh.Wait(); err != nil {
		t.Fatal(err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("fresh start after ETXTBSY was not immediate")
	}
}

func TestStartDoesNotRetryMissingExecutable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	cmd := exec.Command(filepath.Join(t.TempDir(), "missing-binary"))
	started := time.Now()
	err := Start(cmd)
	if err == nil || isETXTBSY(err) || (!errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err)) {
		t.Fatalf("missing binary error = %v, want a non-ETXTBSY start error", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("non-ETXTBSY start waited for a retry")
	}
}

func writeReadyScript(t *testing.T) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "ready")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}
