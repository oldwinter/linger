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
	"syscall"
	"testing"
	"time"
)

func TestStartRetriesRealKernelETXTBSYAndCapturesOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeReadyScript(t, "ready\n")
	file := openExecutableWriter(t, script)
	var stdout bytes.Buffer
	done := make(chan error, 1)
	var started *exec.Cmd
	go func() {
		cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
			cmd := exec.Command(script)
			cmd.Stdout = &stdout
			cmd.Stdin = strings.NewReader("")
			return cmd, nil
		})
		started = cmd
		done <- err
	}()
	waitForKernelETXTBSY(t, script, file)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := Wait(started); err != nil {
		t.Fatal(err)
	}
	Release(started)
	if stdout.String() != "ready\n" {
		t.Fatalf("stdout = %q, want ready", stdout.String())
	}
}

func TestStartRetriesRealKernelETXTBSYThenHonorsCommandContext(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeSleepyScript(t)
	file := openExecutableWriter(t, script)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	var started *exec.Cmd
	go func() {
		cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
			return exec.CommandContext(ctx, script), nil
		})
		started = cmd
		done <- err
	}()
	waitForKernelETXTBSY(t, script, file)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	cancel()
	waitDone := make(chan error, 1)
	go func() { waitDone <- Wait(started) }()
	select {
	case err := <-waitDone:
		if err == nil {
			t.Fatal("canceled command exited without an error")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("CommandContext cancellation did not reap the retried child")
	}
	Release(started)
}

func TestStartRetriesRealKernelETXTBSYForTrackedLineage(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeReadyScript(t, "tracked\n")
	file := openExecutableWriter(t, script)
	var stdout bytes.Buffer
	done := make(chan error, 1)
	var started *exec.Cmd
	go func() {
		cmd, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
			cmd := exec.Command(script)
			cmd.Env = append(os.Environ(),
				EnvManaged+"=1",
				EnvDaemonInstance+"=daemon-etxtbsy",
				EnvDaemonPID+"=1",
				EnvOperationID+"=op-etxtbsy",
				EnvAgentID+"=agent-etxtbsy",
				EnvWorkitemID+"=work-etxtbsy",
			)
			cmd.Stdout = &stdout
			return cmd, nil
		})
		started = cmd
		done <- err
	}()
	waitForKernelETXTBSY(t, script, file)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := Wait(started); err != nil {
		t.Fatal(err)
	}
	Release(started)
	if stdout.String() != "tracked\n" {
		t.Fatalf("stdout = %q, want tracked", stdout.String())
	}
}

func TestStartDoesNotRetryMissingExecutable(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	started := time.Now()
	_, err := StartWithETXTBSYRetry(context.Background(), func() (*exec.Cmd, error) {
		return exec.Command(filepath.Join(t.TempDir(), "missing-binary")), nil
	})
	if err == nil || isETXTBSY(err) || (!errors.Is(err, os.ErrNotExist) && !os.IsNotExist(err)) {
		t.Fatalf("missing binary error = %v, want a non-ETXTBSY start error", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("non-ETXTBSY start waited for a retry")
	}
}

func TestStartStopsETXTBSYRetryWhenContextIsCanceled(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY retry is Unix-only")
	}
	script := writeReadyScript(t, "")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	started := time.Now()
	_, err := StartWithETXTBSYRetry(ctx, func() (*exec.Cmd, error) {
		cmd := exec.Command(script)
		cmd.Err = syscall.ETXTBSY
		return cmd, nil
	})
	if !isETXTBSY(err) && !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled retry error = %v, want ETXTBSY or context.Canceled", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("canceled retry waited for a backoff")
	}
}

func waitForKernelETXTBSY(t *testing.T, path string, writer *os.File) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		probe := exec.Command(path)
		err := probe.Start()
		if err != nil && isETXTBSY(err) {
			_ = writer.Close()
			return
		}
		if err == nil {
			_ = probe.Process.Kill()
			_ = probe.Wait()
		}
		if time.Now().After(deadline) {
			_ = writer.Close()
			t.Fatal("open write descriptor did not produce kernel ETXTBSY")
		}
		time.Sleep(5 * time.Millisecond)
	}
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
