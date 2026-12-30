//go:build linux

package multimodal

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"golang.org/x/sys/unix"
)

type linuxReapChildReceipt struct {
	PID         int    `json:"pid"`
	PPID        int    `json:"ppid"`
	PGID        int    `json:"pgid"`
	SID         int    `json:"sid"`
	HasLeaseFD  bool   `json:"has_lease_fd"`
	LeaseDev    uint64 `json:"lease_dev"`
	LeaseIno    uint64 `json:"lease_ino"`
	FDInfoFlags string `json:"fdinfo_flags"`
}

func TestLinuxLiveReapHelperProcess(_ *testing.T) {
	role := os.Getenv("LINGER_LINUX_REAP_ROLE")
	if role == "" {
		return
	}
	switch role {
	case "root_group_only", "root_setsid_lease_only":
		runLinuxLiveReapRootHelper(role == "root_setsid_lease_only")
	case "child_worker":
		runLinuxLiveReapChildWorker()
	default:
		os.Exit(2)
	}
}

func runLinuxLiveReapRootHelper(detachedLeaseOnly bool) {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(3)
	}
	lifetimeDir := os.Getenv("LINGER_LINUX_REAP_LIFETIME_DIR")
	receiptFile := os.Getenv("LINGER_LINUX_REAP_RECEIPT_FILE")
	if lifetimeDir == "" || receiptFile == "" {
		os.Exit(4)
	}

	devNull, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		os.Exit(5)
	}
	defer func() { _ = devNull.Close() }()

	readyR, readyW, err := os.Pipe()
	if err != nil {
		os.Exit(6)
	}

	child := exec.Command(exe, "-test.run=^TestLinuxLiveReapHelperProcess$")
	// Strip all LINGERX_* lineage tags from the grandchild environment.
	child.Env = withFakeGoRaceSlice([]string{
		"LINGER_LINUX_REAP_ROLE=child_worker",
		"LINGER_LINUX_REAP_LIFETIME_DIR=" + lifetimeDir,
		"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptFile,
		"LINGER_LINUX_REAP_EXPECT_LEASE=" + strconv.FormatBool(detachedLeaseOnly),
	})
	child.Stdin = devNull
	child.Stdout = devNull
	child.Stderr = devNull

	if detachedLeaseOnly {
		// Pass FD 3 (inherited lease pipe write end) as child FD 3 and readyW as FD 4,
		// while detaching into a brand-new session (setsid) via Go stdlib SysProcAttr.
		leaseFD := os.NewFile(3, "inherited-lease-pipe")
		if leaseFD == nil {
			os.Exit(7)
		}
		child.ExtraFiles = []*os.File{leaseFD, readyW}
		child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	} else {
		// Group-only case: same PGID, NO stdout/stderr pipes, NO FD 3 lease pipe.
		// Ready handshake pipe is FD 3 and closed immediately before readiness completes.
		child.ExtraFiles = []*os.File{readyW}
	}

	if err := child.Start(); err != nil {
		_ = readyR.Close()
		_ = readyW.Close()
		os.Exit(8)
	}
	_ = readyW.Close()

	// Wait for explicit readiness receipt + readyW close from grandchild BEFORE root exits.
	ack, readErr := io.ReadAll(readyR)
	_ = readyR.Close()
	if readErr != nil || strings.TrimSpace(string(ack)) != "READY" {
		os.Exit(9)
	}
	os.Exit(0)
}

func runLinuxLiveReapChildWorker() {
	lifetimeDir := os.Getenv("LINGER_LINUX_REAP_LIFETIME_DIR")
	receiptFile := os.Getenv("LINGER_LINUX_REAP_RECEIPT_FILE")
	expectLease := os.Getenv("LINGER_LINUX_REAP_EXPECT_LEASE") == "true"

	// Clear process environment so /proc/<pid>/environ holds zero tags or vars.
	os.Clearenv()

	readyFDNum := 3
	if expectLease {
		readyFDNum = 4
	}
	readyW := os.NewFile(uintptr(readyFDNum), "ready-ack")
	if readyW == nil {
		os.Exit(10)
	}

	sid, sidErr := unix.Getsid(0)
	if sidErr != nil {
		os.Exit(11)
	}
	receipt := linuxReapChildReceipt{
		PID:  os.Getpid(),
		PPID: os.Getppid(),
		PGID: syscall.Getpgrp(),
		SID:  sid,
	}

	if expectLease {
		var st syscall.Stat_t
		if err := syscall.Fstat(3, &st); err != nil {
			os.Exit(12)
		}
		dev, ino := statDevIno(&st)
		receipt.HasLeaseFD = true
		receipt.LeaseDev = dev
		receipt.LeaseIno = ino
		if rawInfo, err := os.ReadFile("/proc/self/fdinfo/3"); err == nil {
			for _, line := range strings.Split(string(rawInfo), "\n") {
				if k, v, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(k) == "flags" {
					receipt.FDInfoFlags = strings.TrimSpace(v)
					break
				}
			}
		}
	}

	encoded, err := json.Marshal(receipt)
	if err != nil {
		os.Exit(13)
	}
	tmpPath := receiptFile + ".tmp"
	if err := os.WriteFile(tmpPath, encoded, 0o600); err != nil {
		os.Exit(14)
	}
	if err := os.Rename(tmpPath, receiptFile); err != nil {
		os.Exit(15)
	}
	_, _ = fmt.Fprint(readyW, "READY")
	_ = readyW.Close()

	// Self-terminate bounded by test TempDir lifetime (zero numeric-PID kill needed on cleanup).
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, statErr := os.Stat(lifetimeDir); os.IsNotExist(statErr) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	os.Exit(0)
}

func readLinuxReapReceipt(t *testing.T, path string) linuxReapChildReceipt {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read child readiness receipt %s: %v", path, err)
	}
	var out linuxReapChildReceipt
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal child readiness receipt %q: %v", string(raw), err)
	}
	return out
}

// TestLinuxLiveWaitidPGIDAndDetachedSetsidEnvStrippedFastExitReap verifies the
// two orthogonal Linux fast-exit reap mechanisms independently with an explicit
// post-detach / post-env-clear readiness handshake and zero external setsid binary:
//  1. GroupOnly: same-PGID env-stripped grandchild that closes all inherited
//     pipes (so /proc pipe reaping cannot mask a missing pre-reap waitid PGID kill).
//  2. LeaseOnly: detached setsid() env-stripped grandchild with stdio on /dev/null
//     retaining only FD 3 lease pipe (so PGID kill cannot mask a missing /proc
//     lease-pipe pidfd reap), verified behind a real MemoryArbiter lease boundary.
func TestLinuxLiveWaitidPGIDAndDetachedSetsidEnvStrippedFastExitReap(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	t.Run("GroupOnly_SamePGID_EnvStripped_ZeroInheritedPipes", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		receiptPath := filepath.Join(dir, "group_only_receipt.json")
		outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)

		cmd := exec.Command(exe, "-test.run=^TestLinuxLiveReapHelperProcess$")
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_LINUX_REAP_ROLE=root_group_only",
			"LINGER_LINUX_REAP_LIFETIME_DIR=" + dir,
			"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptPath,
		}), exe, nil)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outputBuf
		cmd.Stderr = outputBuf
		process.Prepare(cmd)

		if startErr := startManagedCommand(cmd, outputBuf, nil, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		rootPID := cmd.Process.Pid

		waitErr := waitManagedCommand(cmd)
		reapRes := reapManagedCommandTree(cmd)
		if waitErr != nil {
			t.Fatalf("waitManagedCommand: %v (output=%s)", waitErr, outputBuf.String())
		}
		if !reapRes.clean() {
			t.Fatalf("expected clean reapManagedCommandTree result, got %+v", reapRes)
		}

		receipt := readLinuxReapReceipt(t, receiptPath)
		if receipt.PID <= 1 || receipt.PGID != rootPID || receipt.SID == receipt.PID || receipt.HasLeaseFD {
			t.Fatalf("unexpected group-only child state (rootPID=%d): %+v", rootPID, receipt)
		}
		if len(reapRes.signaledPIDs) != 0 {
			t.Fatalf("expected pre-reap PGID kill (not /proc pipe sweep) to reap group-only child, but pipe sweep signaled %v", reapRes.signaledPIDs)
		}
		assertGrandchildReaped(t, receipt.PID, 2*time.Second)
	})

	t.Run("LeaseOnly_DetachedSetsid_EnvStripped_StdioDevNull_WithArbiter", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		receiptPath := filepath.Join(dir, "lease_only_receipt.json")
		outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		lease, err := arbiter.Acquire(context.Background(), LeaseRequest{
			Modality:           ModalityImage,
			ModelID:            PresetFlux2Klein4BID,
			EstimatedPeakBytes: 4 * giB,
		})
		if err != nil {
			t.Fatalf("arbiter.Acquire: %v", err)
		}
		defer lease.Release()

		cmd := exec.Command(exe, "-test.run=^TestLinuxLiveReapHelperProcess$")
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_LINUX_REAP_ROLE=root_setsid_lease_only",
			"LINGER_LINUX_REAP_LIFETIME_DIR=" + dir,
			"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptPath,
		}), exe, nil)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outputBuf
		cmd.Stderr = outputBuf
		process.Prepare(cmd)

		if startErr := startManagedCommand(cmd, outputBuf, nil, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		rootPID := cmd.Process.Pid
		v, ok := managedLaunchTrackers.Load(cmd)
		if !ok {
			t.Fatal("missing managedCommandTracker after start")
		}
		tr := v.(*managedCommandTracker)
		tr.mu.Lock()
		wantLeasePipe := tr.leasePipeID
		wantRootStart := tr.rootStartTime
		tr.mu.Unlock()
		if !wantLeasePipe.valid || wantRootStart == 0 {
			t.Fatalf("expected valid leasePipeID and positive rootStartTime on Linux, got pipe=%+v rootStart=%d", wantLeasePipe, wantRootStart)
		}

		waitErr := waitManagedCommand(cmd)
		reapRes, sup := reapManagedCommandTreeSupervised(cmd)
		if sup != nil {
			defer sup.finalize()
		}
		if waitErr != nil {
			t.Fatalf("waitManagedCommand: %v (output=%s)", waitErr, outputBuf.String())
		}
		if !reapRes.clean() || sup != nil {
			t.Fatalf("expected clean detached lease-pipe reap before releasing arbiter lease, got res=%+v sup=%v", reapRes, sup)
		}

		receipt := readLinuxReapReceipt(t, receiptPath)
		if receipt.PID <= 1 || receipt.SID != receipt.PID || receipt.PGID != receipt.PID || receipt.PGID == rootPID {
			t.Fatalf("expected detached setsid leader distinct from rootPID=%d, got %+v", rootPID, receipt)
		}
		if !receipt.HasLeaseFD || receipt.LeaseDev != wantLeasePipe.dev || receipt.LeaseIno != wantLeasePipe.ino {
			t.Fatalf("expected child FD 3 to match tracker lease pipe (%+v), got %+v", wantLeasePipe, receipt)
		}
		flagsVal, parseErr := strconv.ParseUint(receipt.FDInfoFlags, 8, 64)
		if parseErr != nil || (flagsVal&platformProcFDCloexecFlag()) != 0 || (flagsVal&0o3) == 0 {
			t.Fatalf("expected real /proc/self/fdinfo/3 flags %q to be writable with O_CLOEXEC==0 (err=%v)", receipt.FDInfoFlags, parseErr)
		}
		if !slices.Contains(reapRes.signaledPIDs, receipt.PID) {
			t.Fatalf("expected /proc lease-pipe sweep to signal detached child %d, got signaledPIDs=%v", receipt.PID, reapRes.signaledPIDs)
		}
		assertGrandchildReaped(t, receipt.PID, 2*time.Second)

		// Release lease only after detached child is confirmed reaped.
		lease.Release()
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected 0 active arbiter leases after clean release, got %+v", st)
		}
	})
}
