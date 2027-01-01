//go:build linux

package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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

func writeLinuxLiveReapWrapper(t *testing.T, dir, name string) string {
	t.Helper()
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	p := filepath.Join(dir, name)
	body := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestLinuxLiveReapHelperProcess$ -- \"$@\"\n", selfExe)
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write wrapper %s: %v", p, err)
	}
	return p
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

func parseLinuxLiveHelperOutputArg(args []string) string {
	var cliArgs []string
	for i, a := range args {
		if a == "--" {
			cliArgs = args[i+1:]
			break
		}
	}
	for i := 0; i < len(cliArgs); i++ {
		if (cliArgs[i] == "--output" || cliArgs[i] == "--output-path") && i+1 < len(cliArgs) {
			return cliArgs[i+1]
		}
	}
	return ""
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
	if outputPath := parseLinuxLiveHelperOutputArg(os.Args); outputPath != "" {
		if writeErr := os.WriteFile(outputPath, tinyPNG, 0o600); writeErr != nil {
			os.Exit(16)
		}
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

func loadLinuxReapReceipt(path string) (linuxReapChildReceipt, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return linuxReapChildReceipt{}, fmt.Errorf("read child readiness receipt %s: %w", path, err)
	}
	var out linuxReapChildReceipt
	if err := json.Unmarshal(raw, &out); err != nil {
		return linuxReapChildReceipt{}, fmt.Errorf("unmarshal child readiness receipt %q: %w", string(raw), err)
	}
	return out, nil
}

func readLinuxReapReceipt(t *testing.T, path string) linuxReapChildReceipt {
	t.Helper()
	out, err := loadLinuxReapReceipt(path)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// TestLinuxLiveWaitidPGIDAndDetachedSetsidEnvStrippedFastExitReap verifies the
// two orthogonal Linux fast-exit reap mechanisms independently with an explicit
// post-detach / post-env-clear readiness handshake and zero external setsid binary:
//  1. GroupOnly: same-PGID env-stripped grandchild that closes all inherited
//     pipes; verifies waitid(WNOWAIT) + pre-reap -pgid SIGKILL causal ordering
//     and child ESRCH BEFORE secondary reapManagedCommandTree runs.
//  2. LeaseOnly: detached setsid() env-stripped grandchild with stdio on /dev/null
//     retaining only FD 3 lease pipe, verified end-to-end through the real
//     MFluxAdapter.Generate and MemoryArbiter lease/supervisor boundary.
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

		var evMu sync.Mutex
		var events []string
		var signaledPGID int
		var deliveryErr error
		var allowLiveKill atomic.Bool
		allowLiveKill.Store(true)

		var capturedTracker *managedCommandTracker
		startAt := time.Now()
		if startErr := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
			capturedTracker = tr
			tr.waitRootBeforeReapFn = func(pid int) bool {
				ok := waitPlatformRootExitedBeforeReap(pid)
				evMu.Lock()
				if ok {
					events = append(events, "waitid_ok")
				} else {
					events = append(events, "waitid_fail")
				}
				evMu.Unlock()
				return ok
			}
			tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
				if !allowLiveKill.Load() || pgid <= 1 {
					evMu.Lock()
					events = append(events, "pgid_suppressed")
					evMu.Unlock()
					return nil
				}
				rawKillErr := syscall.Kill(-pgid, sig)
				evMu.Lock()
				signaledPGID = pgid
				deliveryErr = rawKillErr
				events = append(events, fmt.Sprintf("pgid_sig_%d", sig))
				evMu.Unlock()
				if errors.Is(rawKillErr, syscall.ESRCH) {
					return nil
				}
				return rawKillErr
			}
			tr.processWaitFn = func(c *exec.Cmd) error {
				evMu.Lock()
				events = append(events, "process_wait_enter")
				evMu.Unlock()
				return process.Wait(c)
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		t.Cleanup(func() {
			allowLiveKill.Store(false)
			_ = reapManagedCommandTree(cmd)
		})
		rootPID := cmd.Process.Pid

		waitErr := waitManagedCommand(cmd)
		allowLiveKill.Store(false)
		waitElapsed := time.Since(startAt)
		if capturedTracker != nil {
			capturedTracker.mu.Lock()
			capturedTracker.rawGroupSignalFn = func(_ int, _ syscall.Signal) error {
				evMu.Lock()
				events = append(events, "post_wait_unexpected")
				evMu.Unlock()
				return nil
			}
			capturedTracker.mu.Unlock()
		}
		if waitErr != nil {
			t.Fatalf("waitManagedCommand: %v (output=%s)", waitErr, outputBuf.String())
		}
		if waitElapsed > 4*time.Second {
			t.Fatalf("expected fast root exit well below 10s worker sleep, took %v", waitElapsed)
		}

		wantEvents := []string{"waitid_ok", fmt.Sprintf("pgid_sig_%d", syscall.SIGKILL), "process_wait_enter"}
		evMu.Lock()
		gotEvents := slices.Clone(events)
		gotPGID := signaledPGID
		gotDeliveryErr := deliveryErr
		evMu.Unlock()
		if !slices.Equal(gotEvents, wantEvents) || gotPGID != rootPID || gotDeliveryErr != nil {
			t.Fatalf("pre-wait group kill causal order mismatch: events=%v (want %v) pgid=%d (want %d) err=%v",
				gotEvents, wantEvents, gotPGID, rootPID, gotDeliveryErr)
		}

		receipt := readLinuxReapReceipt(t, receiptPath)
		if receipt.PID <= 1 || receipt.PGID != rootPID || receipt.SID == receipt.PID || receipt.HasLeaseFD {
			t.Fatalf("unexpected group-only child state (rootPID=%d): %+v", rootPID, receipt)
		}

		// Verify the grandchild is ALREADY reaped (ESRCH) BEFORE running secondary
		// reapManagedCommandTree so lineage cleanup cannot mask a broken pre-wait kill.
		assertGrandchildReaped(t, receipt.PID, 2*time.Second)

		reapRes := reapManagedCommandTree(cmd)
		if !reapRes.clean() {
			t.Fatalf("expected clean reapManagedCommandTree result, got %+v", reapRes)
		}
		if len(reapRes.signaledPIDs) != 0 {
			t.Fatalf("expected pre-reap PGID kill (not /proc pipe sweep) to reap group-only child, but pipe sweep signaled %v", reapRes.signaledPIDs)
		}
	})

	t.Run("GroupOnly_DisabledPreWaitMechanismControlFailsCausalAssertionAndCleansUp", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		lifetimeDir := filepath.Join(dir, "lifetime")
		if err := os.MkdirAll(lifetimeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		receiptPath := filepath.Join(dir, "group_disabled_receipt.json")
		outputBuf := newBoundedOutputBuffer(maxCapturedCLIOutputBytes)

		cmd := exec.Command(exe, "-test.run=^TestLinuxLiveReapHelperProcess$")
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_LINUX_REAP_ROLE=root_group_only",
			"LINGER_LINUX_REAP_LIFETIME_DIR=" + lifetimeDir,
			"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptPath,
		}), exe, nil)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outputBuf
		cmd.Stderr = outputBuf
		process.Prepare(cmd)

		var evMu sync.Mutex
		var events []string
		if startErr := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
			// Deliberately disable pre-wait waitid so pre-reap -pgid SIGKILL is skipped.
			tr.waitRootBeforeReapFn = func(_ int) bool {
				evMu.Lock()
				events = append(events, "waitid_disabled")
				evMu.Unlock()
				return false
			}
			tr.rawGroupSignalFn = func(_ int, sig syscall.Signal) error {
				evMu.Lock()
				events = append(events, fmt.Sprintf("pgid_sig_%d", sig))
				evMu.Unlock()
				return nil
			}
			tr.processWaitFn = func(c *exec.Cmd) error {
				evMu.Lock()
				events = append(events, "process_wait_enter")
				evMu.Unlock()
				return process.Wait(c)
			}
		}, process.Start); startErr != nil {
			t.Fatalf("startManagedCommand: %v", startErr)
		}
		t.Cleanup(func() {
			_ = os.RemoveAll(lifetimeDir)
			_ = reapManagedCommandTree(cmd)
		})

		if waitErr := waitManagedCommand(cmd); waitErr != nil {
			t.Fatalf("waitManagedCommand: %v", waitErr)
		}
		receipt := readLinuxReapReceipt(t, receiptPath)

		wantEnabledEvents := []string{"waitid_ok", fmt.Sprintf("pgid_sig_%d", syscall.SIGKILL), "process_wait_enter"}
		evMu.Lock()
		gotDisabledEvents := slices.Clone(events)
		evMu.Unlock()
		if slices.Equal(gotDisabledEvents, wantEnabledEvents) {
			t.Fatalf("disabled pre-wait mechanism unexpectedly matched enabled event trace: %v", gotDisabledEvents)
		}
		if !processAlive(receipt.PID) {
			t.Fatalf("expected group-only child %d to still be alive immediately after waitManagedCommand when pre-wait kill is disabled", receipt.PID)
		}

		// Clean up safely via lifetimeDir removal + secondary tree reap.
		_ = os.RemoveAll(lifetimeDir)
		_ = reapManagedCommandTree(cmd)
		assertGrandchildReaped(t, receipt.PID, 2*time.Second)
	})

	t.Run("LeaseOnly_DetachedSetsid_EnvStripped_StdioDevNull_WithArbiter", func(t *testing.T) {
		t.Parallel()
		dir := t.TempDir()
		lifetimeDir := filepath.Join(dir, "lifetime")
		if err := os.MkdirAll(lifetimeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		receiptPath := filepath.Join(dir, "lease_only_receipt.json")
		wrapper := writeLinuxLiveReapWrapper(t, dir, "mock-mflux-linux-lease")

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: wrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_LINUX_REAP_ROLE=root_setsid_lease_only",
				"LINGER_LINUX_REAP_LIFETIME_DIR=" + lifetimeDir,
				"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptPath,
			}),
			RequestTimeout: 5 * time.Second,
			Arbiter:        arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		var obsMu sync.Mutex
		var rootPID int
		var wantLeasePipe pipeInodeID
		var wantRootStart uint64
		var leasesBeforeReap int
		var leasesAtPipeReap int
		var pipeReapObserved bool
		var pipeReapStatus managedReapStatus
		var pipeSignaledPIDs []int
		var childReapedBeforeLineage bool
		var leasesAtRelease int
		var childReapedBeforeRelease bool
		obsErrCh := make(chan error, 2)

		// Leave tr.signalKillFn == nil so the 100% unmodified production
		// signalPlatformVerifiedPID + post-pidfd inspectCandidate path executes!
		adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.processWaitFn = func(c *exec.Cmd) error {
				wErr := process.Wait(c)
				obsMu.Lock()
				if c.Process != nil {
					rootPID = c.Process.Pid
				}
				tr.mu.Lock()
				wantLeasePipe = tr.leasePipeID
				wantRootStart = tr.rootStartTime
				tr.mu.Unlock()
				leasesBeforeReap = arbiter.Status().ActiveLeases
				obsMu.Unlock()
				return wErr
			}
			tr.onPipeReapFn = func(rep procPipeReapReport) {
				rec, recErr := loadLinuxReapReceipt(receiptPath)
				if recErr != nil {
					select {
					case obsErrCh <- fmt.Errorf("onPipeReap load receipt: %w", recErr):
					default:
					}
					return
				}
				reapedNow := !processAlive(rec.PID)
				obsMu.Lock()
				pipeReapObserved = true
				pipeReapStatus = rep.status
				pipeSignaledPIDs = slices.Clone(rep.signaledPIDs)
				leasesAtPipeReap = arbiter.Status().ActiveLeases
				childReapedBeforeLineage = reapedNow
				obsMu.Unlock()
			}
			tr.releaseCmdFn = func(c *exec.Cmd) {
				defer process.Release(c)
				rec, recErr := loadLinuxReapReceipt(receiptPath)
				if recErr != nil {
					select {
					case obsErrCh <- fmt.Errorf("releaseCmd load receipt: %w", recErr):
					default:
					}
					return
				}
				reapedNow := !processAlive(rec.PID)
				obsMu.Lock()
				leasesAtRelease = arbiter.Status().ActiveLeases
				childReapedBeforeRelease = reapedNow
				obsMu.Unlock()
			}
		}

		res, genErr := adapter.Generate(context.Background(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "linux live setsid fd3 lease reap via real adapter boundary",
		})
		if genErr != nil {
			t.Fatalf("MFluxAdapter.Generate: %v", genErr)
		}
		select {
		case obsErr := <-obsErrCh:
			t.Fatal(obsErr)
		default:
		}
		if len(res.ImageBytes) != len(tinyPNG) {
			t.Fatalf("unexpected generated image size %d, want %d", len(res.ImageBytes), len(tinyPNG))
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ActiveMultimodalBytes != 0 {
			t.Fatalf("expected 0 active arbiter leases after Generate returned, got %+v", st)
		}

		obsMu.Lock()
		gotRootPID := rootPID
		gotLeasePipe := wantLeasePipe
		gotRootStart := wantRootStart
		gotLeasesBefore := leasesBeforeReap
		gotLeasesAtPipe := leasesAtPipeReap
		gotPipeObserved := pipeReapObserved
		gotPipeStatus := pipeReapStatus
		gotPipeSignaled := slices.Clone(pipeSignaledPIDs)
		gotReapedBeforeLin := childReapedBeforeLineage
		gotLeasesAtRel := leasesAtRelease
		gotReapedBeforeRel := childReapedBeforeRelease
		obsMu.Unlock()

		if !gotLeasePipe.valid || gotRootStart == 0 {
			t.Fatalf("expected valid leasePipeID and positive rootStartTime on Linux, got pipe=%+v rootStart=%d", gotLeasePipe, gotRootStart)
		}
		if gotLeasesBefore != 1 || gotLeasesAtPipe != 1 || gotLeasesAtRel != 1 {
			t.Fatalf("expected MemoryArbiter lease (1) to stay held across /proc FD 3 pidfd reap and releaseCmd, got before=%d atPipe=%d atRelease=%d",
				gotLeasesBefore, gotLeasesAtPipe, gotLeasesAtRel)
		}
		if !gotReapedBeforeRel {
			t.Fatal("expected detached setsid FD 3 child to be reaped BEFORE MemoryArbiter lease release")
		}

		receipt := readLinuxReapReceipt(t, receiptPath)
		if !gotPipeObserved || gotPipeStatus != managedReapClean || !slices.Contains(gotPipeSignaled, receipt.PID) || !gotReapedBeforeLin {
			t.Fatalf("expected production pidfd /proc sweep to signal and collect child %d BEFORE ReapLaunchLineage: observed=%v status=%v signaled=%v reapedBeforeLineage=%v",
				receipt.PID, gotPipeObserved, gotPipeStatus, gotPipeSignaled, gotReapedBeforeLin)
		}
		if receipt.PID <= 1 || receipt.SID != receipt.PID || receipt.PGID != receipt.PID || receipt.PGID == gotRootPID {
			t.Fatalf("expected detached setsid leader distinct from rootPID=%d, got %+v", gotRootPID, receipt)
		}
		if !receipt.HasLeaseFD || receipt.LeaseDev != gotLeasePipe.dev || receipt.LeaseIno != gotLeasePipe.ino {
			t.Fatalf("expected child FD 3 to match tracker lease pipe (%+v), got %+v", gotLeasePipe, receipt)
		}
		flagsVal, parseErr := strconv.ParseUint(receipt.FDInfoFlags, 8, 64)
		if parseErr != nil || (flagsVal&platformProcFDCloexecFlag()) != 0 || (flagsVal&0o3) == 0 {
			t.Fatalf("expected real /proc/self/fdinfo/3 flags %q to be writable with O_CLOEXEC==0 (err=%v)", receipt.FDInfoFlags, parseErr)
		}
		assertGrandchildReaped(t, receipt.PID, 2*time.Second)
	})
}

func TestLinuxLive3415_DetachedSetsidWriterNaturalEOFSkipsPass2ConfirmationWalk(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	dir := t.TempDir()
	lifetimeDir := filepath.Join(dir, "lifetime")
	if err := os.MkdirAll(lifetimeDir, 0o700); err != nil {
		t.Fatal(err)
	}
	receiptPath := filepath.Join(dir, "fastpath_b_receipt.json")
	outputBuf := newBoundedOutputBuffer(1024)

	cmd := exec.Command(exe, "-test.run=^TestLinuxLiveReapHelperProcess$")
	cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
		"LINGER_LINUX_REAP_ROLE=root_setsid_lease_only",
		"LINGER_LINUX_REAP_LIFETIME_DIR=" + lifetimeDir,
		"LINGER_LINUX_REAP_RECEIPT_FILE=" + receiptPath,
	}), exe, nil)
	cmd.WaitDelay = defaultMultimodalPipeWaitDelay
	cmd.Stdout = outputBuf
	cmd.Stderr = outputBuf
	process.Prepare(cmd)

	var procScans atomic.Int32
	var capturedTracker *managedCommandTracker
	if err := startManagedCommand(cmd, outputBuf, func(_ *exec.Cmd, tr *managedCommandTracker) {
		capturedTracker = tr
		tr.readProcDirFn = func(d string) ([]os.DirEntry, error) {
			procScans.Add(1)
			return os.ReadDir(d)
		}
	}, process.Start); err != nil {
		t.Fatalf("startManagedCommand: %v", err)
	}
	t.Cleanup(func() {
		_ = os.RemoveAll(lifetimeDir)
		_ = reapManagedCommandTree(cmd)
	})

	if err := waitManagedCommand(cmd); err != nil {
		t.Fatalf("waitManagedCommand: %v", err)
	}
	receipt := readLinuxReapReceipt(t, receiptPath)
	if capturedTracker.leaseNaturalEOF.Load() {
		t.Fatalf("expected leaseNaturalEOF == false while detached writer %d holds FD 3", receipt.PID)
	}

	res := reapManagedCommandTree(cmd)
	if !res.clean() {
		t.Fatalf("expected clean reapManagedCommandTree, got %+v", res)
	}
	if !slices.Contains(res.signaledPIDs, receipt.PID) {
		t.Fatalf("expected Pass 1 to signal detached writer %d, got %v", receipt.PID, res.signaledPIDs)
	}
	if got := procScans.Load(); got != 1 {
		t.Fatalf("expected Fast-Path B to skip Pass 2 after detached writer exit closed lease pipe (1 /proc scan), got %d", got)
	}
	if !capturedTracker.outNaturalEOF.Load() || !capturedTracker.leaseNaturalEOF.Load() {
		t.Fatalf("expected both pipes to reach natural EOF after writer kill, got out=%v lease=%v",
			capturedTracker.outNaturalEOF.Load(), capturedTracker.leaseNaturalEOF.Load())
	}
	assertGrandchildReaped(t, receipt.PID, 2*time.Second)
}
