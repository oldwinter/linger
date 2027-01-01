package process

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestStartRetriesRealKernelETXTBSYAndCapturesOutput(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("open-writer kernel ETXTBSY is Linux-specific")
	}
	script := writeReadyScript(t, "ready\n")
	writer := openExecutableWriter(t, script)
	t.Cleanup(func() { _ = writer.Close() })
	var attempts atomic.Int32
	var stdout bytes.Buffer
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		if attempts.Add(1) == 2 {
			_ = writer.Close()
		}
		cmd := exec.Command(script)
		cmd.Stdout = &stdout
		cmd.Stdin = strings.NewReader("")
		return cmd, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() < 2 {
		t.Fatalf("attempts = %d, want a retry after kernel ETXTBSY", attempts.Load())
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	if stdout.String() != "ready\n" {
		t.Fatalf("stdout = %q, want ready", stdout.String())
	}
}

func TestStartRetriesRealKernelETXTBSYThenHonorsCommandContext(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("open-writer kernel ETXTBSY is Linux-specific")
	}
	script := writeSleepyScript(t)
	writer := openExecutableWriter(t, script)
	t.Cleanup(func() { _ = writer.Close() })
	var attempts atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		if attempts.Add(1) == 2 {
			_ = writer.Close()
		}
		return exec.CommandContext(ctx, script), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() < 2 {
		t.Fatalf("attempts = %d, want a retry after kernel ETXTBSY", attempts.Load())
	}
	cancel()
	waitDone := make(chan error, 1)
	go func() { waitDone <- Wait(cmd) }()
	select {
	case err := <-waitDone:
		if err == nil {
			t.Fatal("canceled command exited without an error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("CommandContext cancellation did not reap the retried child")
	}
	Release(cmd)
}

func TestStartRetriesRealKernelETXTBSYForTrackedLineage(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("open-writer kernel ETXTBSY is Linux-specific")
	}
	script := writeReadyScript(t, "tracked\n")
	writer := openExecutableWriter(t, script)
	t.Cleanup(func() { _ = writer.Close() })
	var attempts atomic.Int32
	var stdout bytes.Buffer
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		if attempts.Add(1) == 2 {
			_ = writer.Close()
		}
		cmd := exec.Command(script)
		cmd.Env = trackedEnv()
		cmd.Stdout = &stdout
		return cmd, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() < 2 {
		t.Fatalf("attempts = %d, want a retry after kernel ETXTBSY", attempts.Load())
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	if stdout.String() != "tracked\n" {
		t.Fatalf("stdout = %q, want tracked", stdout.String())
	}
}

func TestStartRetriesInjectedETXTBSYAndCapturesOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeReadyScript(t, "injected\n")
	var attempts atomic.Int32
	var stdout bytes.Buffer
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		cmd := exec.Command(script)
		if attempts.Add(1) == 1 {
			cmd.Err = syscall.ETXTBSY
			return cmd, nil
		}
		cmd.Stdout = &stdout
		return cmd, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", attempts.Load())
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	if stdout.String() != "injected\n" {
		t.Fatalf("stdout = %q, want injected", stdout.String())
	}
}

func TestStartRetriesInjectedETXTBSYThenHonorsCommandContext(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeSleepyScript(t)
	var attempts atomic.Int32
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		cmd := exec.CommandContext(ctx, script)
		if attempts.Add(1) == 1 {
			cmd.Err = syscall.ETXTBSY
		}
		return cmd, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cancel()
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", attempts.Load())
	}
	cancel()
	if err := Wait(cmd); err == nil {
		t.Fatal("canceled command exited without an error")
	}
	Release(cmd)
}

func TestStartRetriesInjectedETXTBSYForTrackedLineage(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeReadyScript(t, "tracked-injected\n")
	var attempts atomic.Int32
	var stdout bytes.Buffer
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		cmd := exec.Command(script)
		cmd.Env = trackedEnv()
		if attempts.Add(1) == 1 {
			cmd.Err = syscall.ETXTBSY
			return cmd, nil
		}
		cmd.Stdout = &stdout
		return cmd, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = Wait(cmd)
		Release(cmd)
	})
	if attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", attempts.Load())
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	if stdout.String() != "tracked-injected\n" {
		t.Fatalf("stdout = %q, want tracked-injected", stdout.String())
	}
}

func TestStartDoesNotRetryMissingExecutable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	started := time.Now()
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		return exec.Command(filepath.Join(t.TempDir(), "missing-binary")), nil
	})
	if cmd != nil {
		t.Fatal("failed start returned a command")
	}
	if err == nil || isETXTBSY(err) || (!errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err)) {
		t.Fatalf("missing binary error = %v, want a non-ETXTBSY start error", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("non-ETXTBSY start waited for a retry")
	}
}

func TestStartStopsETXTBSYRetryWhenContextIsAlreadyCanceled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeReadyScript(t, "")
	ctx, cancel := context.WithCancel(context.Background())
	var attempts atomic.Int32
	started := time.Now()
	cmd, err := StartWithETXTBSYRetry(ctx, func() (*exec.Cmd, error) {
		attempts.Add(1)
		cancel()
		built := exec.Command(script)
		built.Err = syscall.ETXTBSY
		return built, nil
	})
	if cmd != nil || attempts.Load() != 1 {
		t.Fatalf("cmd=%v attempts=%d, want nil and 1", cmd, attempts.Load())
	}
	if !errors.Is(err, context.Canceled) || !isETXTBSY(err) {
		t.Fatalf("canceled retry error = %v, want context.Canceled and ETXTBSY", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("canceled retry waited for a backoff")
	}
}

func TestStartStopsETXTBSYRetryWhenContextIsCanceledDuringBackoff(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeReadyScript(t, "")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var attempts atomic.Int32
	started := time.Now()
	cmd, err := StartWithETXTBSYRetry(ctx, func() (*exec.Cmd, error) {
		attempts.Add(1)
		cancel()
		built := exec.Command(script)
		built.Err = syscall.ETXTBSY
		return built, nil
	})
	if cmd != nil || attempts.Load() != 1 {
		t.Fatalf("cmd=%v attempts=%d, want nil and 1", cmd, attempts.Load())
	}
	if !errors.Is(err, context.Canceled) || !isETXTBSY(err) {
		t.Fatalf("backoff cancel error = %v, want context.Canceled and ETXTBSY", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("backoff cancel waited for a timer")
	}
}

func TestStartRejectsNilCommandFromBuilder(t *testing.T) {
	cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		return nil, nil
	})
	if cmd != nil || err == nil || !strings.Contains(err.Error(), "nil command") {
		t.Fatalf("nil builder result = %v, %v", cmd, err)
	}
}

func trackedEnv() []string {
	return append(os.Environ(),
		EnvManaged+"=1",
		EnvDaemonInstance+"=daemon-etxtbsy",
		EnvDaemonPID+"=1",
		EnvOperationID+"=op-etxtbsy",
		EnvAgentID+"=agent-etxtbsy",
		EnvWorkitemID+"=work-etxtbsy",
	)
}

func openExecutableWriter(t *testing.T, path string) *os.File {
	t.Helper()
	file, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	return file
}

func writeReadyScript(t *testing.T, body string) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "ready-exit")
	text := "#!/bin/sh\nprintf '%s' '" + body + "'\nexit 0\n"
	if err := os.WriteFile(script, []byte(text), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}

func writeSleepyScript(t *testing.T) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "sleepy")
	if err := os.WriteFile(script, []byte("#!/bin/sh\nexec /bin/sleep 30\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}
