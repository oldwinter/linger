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
	cmd := exec.Command(script)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stdin = strings.NewReader("")
	done := make(chan error, 1)
	go func() { done <- Start(cmd) }()
	waitForKernelETXTBSY(t, script, file)
	err := <-done
	if err != nil {
		t.Fatal(err)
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
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeSleepyScript(t, "")
	file := openExecutableWriter(t, script)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cmd := exec.CommandContext(ctx, script)
	done := make(chan error, 1)
	go func() { done <- Start(cmd) }()
	waitForKernelETXTBSY(t, script, file)
	if err := <-done; err != nil {
		t.Fatal(err)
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
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeReadyScript(t, "tracked\n")
	file := openExecutableWriter(t, script)
	cmd := exec.Command(script)
	cmd.Env = append(os.Environ(),
		EnvManaged+"=1",
		EnvDaemonInstance+"=daemon-etxtbsy",
		EnvDaemonPID+"=1",
		EnvOperationID+"=op-etxtbsy",
		EnvAgentID+"=agent-etxtbsy",
		EnvWorkitemID+"=work-etxtbsy",
	)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	done := make(chan error, 1)
	go func() { done <- Start(cmd) }()
	waitForKernelETXTBSY(t, script, file)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := Wait(cmd); err != nil {
		t.Fatal(err)
	}
	Release(cmd)
	if stdout.String() != "tracked\n" {
		t.Fatalf("stdout = %q, want tracked", stdout.String())
	}
}

func TestStartDoesNotRetryClosedPipeAfterETXTBSY(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("ETXTBSY is a Unix exec race")
	}
	script := writeSleepyScript(t, "")
	cmd := exec.Command(script)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer stdout.Close()
	cmd.Err = syscall.ETXTBSY
	started := time.Now()
	err = Start(cmd)
	if err == nil || !isETXTBSY(err) {
		t.Fatalf("piped start error = %v, want the original ETXTBSY", err)
	}
	if time.Since(started) > 200*time.Millisecond {
		t.Fatal("closed pipe launch waited for an ETXTBSY retry")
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

func writeSleepyScript(t *testing.T, body string) string {
	t.Helper()
	script := filepath.Join(t.TempDir(), "ready")
	text := "#!/bin/sh\nprintf '%s' '" + body + "'\nexec /bin/sleep 30\n"
	if body == "" {
		text = "#!/bin/sh\nexec /bin/sleep 30\n"
	}
	if err := os.WriteFile(script, []byte(text), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}
