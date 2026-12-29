package native

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func waitForFixtureReadyFile(t *testing.T, path string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for fixture ready file %s", path)
}

func startEOFGracePiProcess(t *testing.T) *piProcess {
	t.Helper()
	readyFile := filepath.Join(t.TempDir(), "pi.ready")
	inv := fixtureInvocation(t, "eof-grace", map[string]string{
		"FIXTURE_READY_FILE":   readyFile,
		"FIXTURE_EOF_DELAY_MS": "350",
	})
	procCtx, cancel := context.WithCancel(context.Background())
	cmd := ownedCommand(procCtx, inv)
	cmd.Dir = t.TempDir()
	proc, err := piLaunch(Profile{}, cmd)
	if err != nil {
		cancel()
		t.Fatalf("piLaunch: %v", err)
	}
	proc.cancel = cancel
	proc.run()
	t.Cleanup(func() {
		proc.stop()
	})
	waitForFixtureReadyFile(t, readyFile)
	return proc
}

func startEOFGraceACPProcess(t *testing.T) *acpProcess {
	t.Helper()
	readyFile := filepath.Join(t.TempDir(), "acp.ready")
	inv := fixtureInvocation(t, "eof-grace", map[string]string{
		"FIXTURE_READY_FILE":   readyFile,
		"FIXTURE_EOF_DELAY_MS": "350",
	})
	proc, err := startACP(inv, t.TempDir(), nil, nil)
	if err != nil {
		t.Fatalf("startACP: %v", err)
	}
	t.Cleanup(func() {
		proc.stop()
	})
	waitForFixtureReadyFile(t, readyFile)
	return proc
}

func assertChildExitCode(t *testing.T, label string, waitErr error, wantFast bool) {
	t.Helper()
	if !wantFast {
		if waitErr != nil {
			t.Fatalf("%s normal EOF grace waitErr = %v, want nil (exit 0)", label, waitErr)
		}
		return
	}
	if waitErr == nil {
		t.Fatalf("%s fast-shutdown waitErr = nil, want non-zero termination", label)
	}
	if runtime.GOOS == "windows" {
		return
	}
	var exitErr *exec.ExitError
	if !errors.As(waitErr, &exitErr) || exitErr.ExitCode() != 42 {
		t.Fatalf("%s fast-shutdown waitErr = %v (exit code %d), want SIGTERM handler exit 42", label, waitErr, exitErr.ExitCode())
	}
}

func TestFastShutdownAcquireReleaseRefCountingAndIdempotency(t *testing.T) {
	SetFastShutdown(false)
	t.Cleanup(func() { SetFastShutdown(false) })

	if FastShutdownActive() {
		t.Fatal("FastShutdownActive() = true initially, want false")
	}

	releaseUpdate := AcquireFastShutdown()
	if !FastShutdownActive() {
		t.Fatal("FastShutdownActive() = false after update lease acquired, want true")
	}

	releaseTerminal := AcquireFastShutdown()
	if !FastShutdownActive() {
		t.Fatal("FastShutdownActive() = false with overlapping leases, want true")
	}

	// Releasing the update-interrupt lease must not clear an active terminal lease.
	releaseUpdate()
	releaseUpdate() // idempotent second call must not underflow
	if !FastShutdownActive() {
		t.Fatal("FastShutdownActive() = false while terminal lease is still held, want true")
	}

	releaseTerminal()
	releaseTerminal() // idempotent second call must not underflow
	if FastShutdownActive() {
		t.Fatal("FastShutdownActive() = true after all leases released, want false")
	}

	// Subsequent acquire still works cleanly (proves refcount did not go negative).
	releaseAgain := AcquireFastShutdown()
	if !FastShutdownActive() {
		t.Fatal("FastShutdownActive() = false after re-acquiring lease, want true")
	}
	releaseAgain()
	if FastShutdownActive() {
		t.Fatal("FastShutdownActive() = true after final release, want false")
	}
}

func TestFastShutdownPiAndACPEOFGraceAfterUpdateDrainRollback(t *testing.T) {
	SetFastShutdown(false)
	t.Cleanup(func() { SetFastShutdown(false) })

	// Step 1: simulate an update interrupt acquiring fast-shutdown, then rolling back.
	releaseUpdate := AcquireFastShutdown()
	if !FastShutdownActive() {
		t.Fatal("expected FastShutdownActive=true during update interrupt")
	}
	releaseUpdate()
	if FastShutdownActive() {
		t.Fatal("expected FastShutdownActive=false after update rollback")
	}

	// Step 2: after rollback, Pi and ACP children wait for stdin-EOF grace (350ms) and exit 0.
	piNormal := startEOFGracePiProcess(t)
	if !piNormal.stop() {
		t.Fatal("piNormal.stop() did not confirm exit")
	}
	if piNormal.terminated.Load() {
		t.Fatal("piNormal received SIGTERM after update-drain rollback; expected graceful stdin-EOF exit 0")
	}
	assertChildExitCode(t, "piNormal", piNormal.waitErr, false)

	acpNormal := startEOFGraceACPProcess(t)
	if !acpNormal.stop() {
		t.Fatal("acpNormal.stop() did not confirm exit")
	}
	if acpNormal.signaled.Load() {
		t.Fatal("acpNormal received SIGTERM after update-drain rollback; expected graceful stdin-EOF exit 0")
	}
	assertChildExitCode(t, "acpNormal", acpNormal.waitErr, false)

	// Step 3: while a real fast-shutdown lease is held, Pi and ACP escalate immediately via SIGTERM (exit 42).
	releaseTerminal := AcquireFastShutdown()
	defer releaseTerminal()

	piFast := startEOFGracePiProcess(t)
	if !piFast.stop() {
		t.Fatal("piFast.stop() did not confirm exit")
	}
	if !piFast.terminated.Load() {
		t.Fatal("piFast did not escalate to SIGTERM under active fast-shutdown")
	}
	assertChildExitCode(t, "piFast", piFast.waitErr, true)

	acpFast := startEOFGraceACPProcess(t)
	if !acpFast.stop() {
		t.Fatal("acpFast.stop() did not confirm exit")
	}
	if !acpFast.signaled.Load() {
		t.Fatal("acpFast did not escalate to SIGTERM under active fast-shutdown")
	}
	assertChildExitCode(t, "acpFast", acpFast.waitErr, true)
}
