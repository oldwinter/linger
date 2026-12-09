//go:build darwin

package control

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestDarwinCurrentProcessIdentityWorksWithoutPATH(t *testing.T) {
	t.Setenv("PATH", "")

	first, err := currentProcessIdentity(context.Background())
	if err != nil {
		t.Fatalf("first currentProcessIdentity failed: %v", err)
	}
	second, err := currentProcessIdentity(context.Background())
	if err != nil {
		t.Fatalf("second currentProcessIdentity failed: %v", err)
	}
	if first != second {
		t.Fatalf("process identity is not deterministic: first=%+v second=%+v", first, second)
	}
	if first.PID != os.Getpid() {
		t.Fatalf("PID=%d, want %d", first.PID, os.Getpid())
	}
	if wantPGID := syscall.Getpgrp(); first.ProcessGroupID != wantPGID {
		t.Fatalf("ProcessGroupID=%d, want %d", first.ProcessGroupID, wantPGID)
	}
	if _, err := time.Parse(time.ANSIC, first.StartTime); err != nil {
		t.Fatalf("StartTime=%q is not valid ANSIC format: %v", first.StartTime, err)
	}

	table, err := readProcessTable(context.Background())
	if err != nil {
		t.Fatalf("readProcessTable failed with empty PATH: %v", err)
	}
	record, ok := find(table, first.PID)
	if !ok {
		t.Fatalf("current process %d missing from process table", first.PID)
	}
	if record.ProcessGroupID != first.ProcessGroupID || record.StartTime != first.StartTime {
		t.Fatalf("process table record=%+v does not match currentProcessIdentity=%+v", record, first)
	}
}

func TestDarwinProcessIdentityHandlesMissingAndInvalidPIDs(t *testing.T) {
	for _, invalidPID := range []int{0, -1, -42} {
		if _, err := darwinProcessIdentity(invalidPID); err == nil {
			t.Fatalf("darwinProcessIdentity(%d) unexpectedly succeeded", invalidPID)
		}
	}

	// Spawn and reap a short-lived process, then confirm its PID is reported missing.
	cmd := exec.Command("/bin/sh", "-c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Fatalf("start helper child: %v", err)
	}
	exitedPID := cmd.Process.Pid
	if err := cmd.Wait(); err != nil {
		t.Fatalf("wait helper child: %v", err)
	}
	if _, err := darwinProcessIdentity(exitedPID); !errors.Is(err, syscall.ESRCH) {
		t.Fatalf("darwinProcessIdentity(exitedPID=%d) error=%v, want syscall.ESRCH", exitedPID, err)
	}

	// Verify a high unused PID also reports ESRCH cleanly.
	const unusedPID = 9999999
	if errors.Is(syscall.Kill(unusedPID, 0), syscall.ESRCH) {
		if _, err := darwinProcessIdentity(unusedPID); !errors.Is(err, syscall.ESRCH) {
			t.Fatalf("darwinProcessIdentity(%d) error=%v, want syscall.ESRCH", unusedPID, err)
		}
	}
}

func TestDarwinAcquireLeaseWorksWithoutPATH(t *testing.T) {
	stateDir := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestDarwinAcquireLeaseHelperProcess$")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	cmd.Env = append(
		os.Environ(),
		"PATH=",
		"LINGER_TEST_LEASE_HELPER=1",
		"LINGER_TEST_LEASE_STATE_DIR="+stateDir,
	)
	output, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("lease helper failed: %v\n%s", err, string(output))
	}
	stopped, err := OwnerStopped(context.Background(), stateDir)
	if err != nil || !stopped {
		t.Fatalf("OwnerStopped after helper release: stopped=%v err=%v", stopped, err)
	}
}

func TestDarwinAcquireLeaseHelperProcess(t *testing.T) {
	if os.Getenv("LINGER_TEST_LEASE_HELPER") != "1" {
		return
	}
	stateDir := os.Getenv("LINGER_TEST_LEASE_STATE_DIR")
	if stateDir == "" {
		t.Fatal("missing LINGER_TEST_LEASE_STATE_DIR")
	}
	lease, err := AcquireLease(context.Background(), stateDir)
	if err != nil {
		t.Fatalf("AcquireLease failed: %v", err)
	}
	owner, err := readOwner(filepath.Join(stateDir, lockDirectoryName))
	if err != nil {
		_ = lease.Release(context.Background())
		t.Fatalf("readOwner failed: %v", err)
	}
	if owner.PID != os.Getpid() || owner.ProcessGroupID != os.Getpid() || owner.StartTime == "" {
		_ = lease.Release(context.Background())
		t.Fatalf("unexpected owner=%+v", owner)
	}
	if stopped, err := OwnerStopped(context.Background(), stateDir); err != nil || stopped {
		_ = lease.Release(context.Background())
		t.Fatalf("OwnerStopped while lease held: stopped=%v err=%v", stopped, err)
	}
	if err := lease.Release(context.Background()); err != nil {
		t.Fatalf("Release failed: %v", err)
	}
}
