//go:build !windows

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
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

type issue3536ChildReceipt struct {
	PID         int  `json:"pid"`
	PGID        int  `json:"pgid"`
	ClosedLease bool `json:"closed_lease"`
}

func writeIssue3536HelperWrapper(t *testing.T, dir, name string) string {
	t.Helper()
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	p := filepath.Join(dir, name)
	body := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestIssue3536LiveReapHelperProcess$ -- \"$@\"\n", selfExe)
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write wrapper %s: %v", p, err)
	}
	return p
}

func parseIssue3536OutputArg(args []string) string {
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

func TestIssue3536LiveReapHelperProcess(_ *testing.T) {
	role := os.Getenv("LINGER_ISSUE3536_REAP_ROLE")
	if role == "" {
		return
	}
	switch role {
	case "root_clean_output":
		if out := parseIssue3536OutputArg(os.Args); out != "" {
			if err := os.WriteFile(out, tinyPNG, 0o600); err != nil {
				os.Exit(3)
			}
		}
		os.Exit(0)
	case "root_setsid_open_lease", "root_setsid_closed_lease":
		runIssue3536SetsidRoot(role == "root_setsid_closed_lease")
	case "child_setsid_worker":
		runIssue3536SetsidChild()
	default:
		os.Exit(2)
	}
}

func runIssue3536SetsidRoot(closeLease bool) {
	exe, err := os.Executable()
	if err != nil {
		os.Exit(4)
	}
	lifetimeDir := os.Getenv("LINGER_ISSUE3536_LIFETIME_DIR")
	receiptFile := os.Getenv("LINGER_ISSUE3536_RECEIPT_FILE")
	if receiptFile == "" {
		if dir := os.Getenv("LINGER_ISSUE3536_RECEIPT_DIR"); dir != "" {
			if out := parseIssue3536OutputArg(os.Args); out != "" {
				sum := filepath.Base(filepath.Dir(out)) + "-" + filepath.Base(out)
				receiptFile = filepath.Join(dir, sum+".json")
			}
		}
	}
	if lifetimeDir == "" || receiptFile == "" {
		os.Exit(5)
	}
	devNull, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		os.Exit(6)
	}
	defer func() { _ = devNull.Close() }()

	readyR, readyW, err := os.Pipe()
	if err != nil {
		os.Exit(7)
	}

	child := exec.Command(exe, "-test.run=^TestIssue3536LiveReapHelperProcess$")
	child.Stdin = devNull
	child.Stdout = devNull
	child.Stderr = devNull
	child.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	if closeLease {
		// Preserve inherited LINGERX_* lineage environment so ReapLaunchLineage
		// catches this setsid grandchild even after it closes all inherited pipes!
		childEnv := make([]string, 0, len(os.Environ())+4)
		for _, kv := range os.Environ() {
			if strings.HasPrefix(kv, "LINGER_ISSUE3536_") {
				continue
			}
			childEnv = append(childEnv, kv)
		}
		childEnv = append(childEnv,
			"LINGER_ISSUE3536_REAP_ROLE=child_setsid_worker",
			"LINGER_ISSUE3536_CLOSE_LEASE=1",
			"LINGER_ISSUE3536_LIFETIME_DIR="+lifetimeDir,
			"LINGER_ISSUE3536_RECEIPT_FILE="+receiptFile,
		)
		child.Env = withFakeGoRaceSlice(childEnv)
		// Pass ONLY readyW (as FD 3, closed before READY ack) and NO lease pipe FD!
		child.ExtraFiles = []*os.File{readyW}
	} else {
		// Strip environment completely and retain ONLY FD 3 lease pipe so the
		// /proc FD 3 write-holder sweep must reap this setsid grandchild.
		child.Env = withFakeGoRaceSlice([]string{
			"LINGER_ISSUE3536_REAP_ROLE=child_setsid_worker",
			"LINGER_ISSUE3536_CLOSE_LEASE=0",
			"LINGER_ISSUE3536_LIFETIME_DIR=" + lifetimeDir,
			"LINGER_ISSUE3536_RECEIPT_FILE=" + receiptFile,
		})
		leaseFD := os.NewFile(3, "inherited-lease-pipe")
		if leaseFD == nil {
			os.Exit(8)
		}
		child.ExtraFiles = []*os.File{leaseFD, readyW}
	}

	if startErr := child.Start(); startErr != nil {
		_ = readyR.Close()
		_ = readyW.Close()
		os.Exit(9)
	}
	_ = readyW.Close()

	ack, readErr := io.ReadAll(readyR)
	_ = readyR.Close()
	if readErr != nil || strings.TrimSpace(string(ack)) != "READY" {
		os.Exit(10)
	}
	if out := parseIssue3536OutputArg(os.Args); out != "" {
		if wErr := os.WriteFile(out, tinyPNG, 0o600); wErr != nil {
			os.Exit(11)
		}
	}
	os.Exit(0)
}

func runIssue3536SetsidChild() {
	lifetimeDir := os.Getenv("LINGER_ISSUE3536_LIFETIME_DIR")
	receiptFile := os.Getenv("LINGER_ISSUE3536_RECEIPT_FILE")
	closeLease := os.Getenv("LINGER_ISSUE3536_CLOSE_LEASE") == "1"

	readyFD := uintptr(4)
	if closeLease {
		readyFD = 3
	} else {
		os.Clearenv()
	}
	readyW := os.NewFile(readyFD, "ready-w")
	if readyW == nil {
		os.Exit(12)
	}

	rec := issue3536ChildReceipt{
		PID:         os.Getpid(),
		PGID:        syscall.Getpgrp(),
		ClosedLease: closeLease,
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		os.Exit(13)
	}
	tmp := receiptFile + ".tmp"
	if err := os.WriteFile(tmp, encoded, 0o600); err != nil {
		os.Exit(14)
	}
	if err := os.Rename(tmp, receiptFile); err != nil {
		os.Exit(15)
	}
	_, _ = fmt.Fprint(readyW, "READY")
	_ = readyW.Close()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, stErr := os.Stat(lifetimeDir); os.IsNotExist(stErr) {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	os.Exit(0)
}

func readIssue3536Receipt(t *testing.T, path string) issue3536ChildReceipt {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read receipt %s: %v", path, err)
	}
	var rec issue3536ChildReceipt
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatalf("unmarshal receipt %s: %v", path, err)
	}
	return rec
}

func TestIssue3536_ConcurrentReapNoReleaseBudgetStarvation(t *testing.T) {
	const overlayConcurrency = 8

	t.Run("EightWayConcurrentManagedReap_PositiveReleaseBudgetAndZeroTimeouts", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}

		cmds := make([]*exec.Cmd, overlayConcurrency)
		for i := range overlayConcurrency {
			outBuf := newBoundedOutputBuffer(1024)
			cmd := exec.Command(exe, "-test.run=^TestIssue3536LiveReapHelperProcess$")
			cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
				"LINGER_ISSUE3536_REAP_ROLE=root_clean_output",
			}), exe, nil)
			cmd.WaitDelay = defaultMultimodalPipeWaitDelay
			cmd.Stdout = outBuf
			cmd.Stderr = outBuf
			process.Prepare(cmd)
			if startErr := startManagedCommand(cmd, outBuf, nil, process.Start); startErr != nil {
				t.Fatalf("startManagedCommand[%d]: %v", i, startErr)
			}
			cmds[i] = cmd
			t.Cleanup(func() {
				_ = reapManagedCommandTree(cmd)
			})
		}
		for i, cmd := range cmds {
			if waitErr := waitManagedCommand(cmd); waitErr != nil {
				t.Fatalf("waitManagedCommand[%d]: %v", i, waitErr)
			}
		}

		startGate := make(chan struct{})
		var wg sync.WaitGroup
		results := make([]managedReapResult, overlayConcurrency)
		hadSup := make([]bool, overlayConcurrency)
		relBudgets := make([]time.Duration, overlayConcurrency)

		for i, cmd := range cmds {
			wg.Add(1)
			go func(idx int, c *exec.Cmd) {
				defer wg.Done()
				<-startGate
				reapStart := time.Now()
				deadline := reapStart.Add(defaultMultimodalLineageReapBudget)
				res, sup := reapManagedCommandTreeSupervisedWith(c, managedReapHooks{
					budget:    defaultMultimodalLineageReapBudget,
					hasBudget: true,
					releaseCmd: func(target *exec.Cmd) {
						relBudgets[idx] = time.Until(deadline)
						process.Release(target)
					},
				})
				if sup != nil {
					hadSup[idx] = true
					sup.finalize()
				}
				results[idx] = res
			}(i, cmd)
		}

		close(startGate)
		wg.Wait()

		for i := range overlayConcurrency {
			if !results[i].clean() || hadSup[i] {
				t.Fatalf("worker[%d] reap failed under 8-way concurrent overlay: res=%+v hadSup=%v relBudget=%v",
					i, results[i], hadSup[i], relBudgets[i])
			}
			if relBudgets[i] < minCleanProcessReleaseWait {
				t.Fatalf("worker[%d] release budget starved: relBudget=%v, want >= %v",
					i, relBudgets[i], minCleanProcessReleaseWait)
			}
		}
	})

	t.Run("EightWayConcurrentMFluxGenerateWithDetachedSetsidOverlay_ZeroStarvation", func(t *testing.T) {
		dir := t.TempDir()
		lifetimeDir := filepath.Join(dir, "lifetime")
		receiptDir := filepath.Join(dir, "receipts")
		if err := os.MkdirAll(lifetimeDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(receiptDir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(lifetimeDir) })

		wrapper := writeIssue3536HelperWrapper(t, dir, "mock-mflux-3536-overlay")
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 128 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		adapters := make([]*MFluxAdapter, overlayConcurrency)
		for i := range overlayConcurrency {
			role := "root_clean_output"
			switch {
			case i%4 == 1 && runtime.GOOS == "linux":
				role = "root_setsid_open_lease"
			case i%4 == 2:
				role = "root_setsid_closed_lease"
			}
			ad, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:     wrapper,
				RequestTimeout: 10 * time.Second,
				Arbiter:        arbiter,
				Env: withFakeGoRaceSlice([]string{
					"LINGER_ISSUE3536_REAP_ROLE=" + role,
					"LINGER_ISSUE3536_LIFETIME_DIR=" + lifetimeDir,
					"LINGER_ISSUE3536_RECEIPT_DIR=" + receiptDir,
				}),
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter[%d]: %v", i, err)
			}
			adapters[i] = ad
			t.Cleanup(func() { _ = ad.Close(context.Background()) })
		}

		startGate := make(chan struct{})
		var wg sync.WaitGroup
		genErrs := make([]error, overlayConcurrency)
		genSizes := make([]int, overlayConcurrency)

		for i, ad := range adapters {
			wg.Add(1)
			go func(idx int, a *MFluxAdapter) {
				defer wg.Done()
				<-startGate
				res, gErr := a.Generate(context.Background(), ImageGenerateRequest{
					Model:  PresetFlux2Klein4BID,
					Prompt: fmt.Sprintf("issue 3536 concurrent worker %d", idx),
				})
				genErrs[idx] = gErr
				genSizes[idx] = len(res.ImageBytes)
			}(i, ad)
		}

		close(startGate)
		wg.Wait()

		for i := range overlayConcurrency {
			if genErrs[i] != nil {
				t.Fatalf("concurrent MFluxAdapter[%d].Generate failed: %v", i, genErrs[i])
			}
			if genSizes[i] != len(tinyPNG) {
				t.Fatalf("concurrent MFluxAdapter[%d] image bytes = %d, want %d", i, genSizes[i], len(tinyPNG))
			}
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ActiveMultimodalBytes != 0 {
			t.Fatalf("expected 0 active arbiter leases after 8-way concurrent Generate, got %+v", st)
		}

		entries, err := os.ReadDir(receiptDir)
		if err != nil {
			t.Fatalf("ReadDir(receiptDir): %v", err)
		}
		if len(entries) == 0 {
			t.Fatal("expected detached setsid child receipts to be written")
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			rec := readIssue3536Receipt(t, filepath.Join(receiptDir, entry.Name()))
			assertGrandchildReaped(t, rec.PID, 2*time.Second)
		}
	})
}

func TestIssue3536_Tight30msDeadlineZeroOverrunAndDetachedSetsidReap(t *testing.T) {
	t.Run("Tight30msTeardownBudget_NeverStretchedBy200msProcScan", func(t *testing.T) {
		exe, err := os.Executable()
		if err != nil {
			t.Fatalf("os.Executable: %v", err)
		}
		outBuf := newBoundedOutputBuffer(1024)
		cmd := exec.Command(exe, "-test.run=^TestIssue3536LiveReapHelperProcess$")
		cmd.Env = buildTrackedMultimodalCLIEnv(os.Environ(), withFakeGoRaceSlice([]string{
			"LINGER_ISSUE3536_REAP_ROLE=root_clean_output",
		}), exe, nil)
		cmd.WaitDelay = defaultMultimodalPipeWaitDelay
		cmd.Stdout = outBuf
		cmd.Stderr = outBuf
		process.Prepare(cmd)

		if err := startManagedCommand(cmd, outBuf, nil, process.Start); err != nil {
			t.Fatalf("startManagedCommand: %v", err)
		}
		t.Cleanup(func() { _ = reapManagedCommandTree(cmd) })
		if err := waitManagedCommand(cmd); err != nil {
			t.Fatalf("waitManagedCommand: %v", err)
		}

		start := time.Now()
		_, sup := reapManagedCommandTreeSupervisedWith(cmd, managedReapHooks{
			budget:    30 * time.Millisecond,
			hasBudget: true,
		})
		elapsed := time.Since(start)
		if sup != nil {
			sup.finalize()
		}
		if elapsed >= 90*time.Millisecond {
			t.Fatalf("tight 30ms teardown budget overran to %v (must never stretch to 200-460ms /proc scan)", elapsed)
		}
	})

	t.Run("Tight30msAdapterClose_ReturnsPromptlyWithinStrictTolerance", func(t *testing.T) {
		dir := t.TempDir()
		holdFile := filepath.Join(dir, "hold-3536-close")
		readyFile := filepath.Join(dir, "ready-3536-close.pid")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		wrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-3536-30ms-close")
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:          wrapper,
			GracefulStopTimeout: 250 * time.Millisecond,
			RequestTimeout:      5 * time.Second,
			Arbiter:             arbiter,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_IGNORE_SIGTERM=1",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}

		// Keep the worker alive past 30ms on fast low-PID runners (SIGTERM
		// ignored during the 250ms graceful-stop window) and gate process.Release
		// until Close(30ms) returns so a scheduler pause after SIGKILL cannot
		// let teardown finish before Close observes DeadlineExceeded.
		releaseGate := make(chan struct{})
		var releaseOnce sync.Once
		unblockRelease := func() {
			releaseOnce.Do(func() { close(releaseGate) })
		}
		t.Cleanup(func() {
			unblockRelease()
			_ = os.Remove(holdFile)
			_ = adapter.Close(context.Background())
		})
		adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
			tr.releaseCmdFn = func(c *exec.Cmd) {
				<-releaseGate
				process.Release(c)
			}
		}

		genDone := make(chan error, 1)
		go func() {
			_, gErr := adapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "issue 3536 30ms close",
			})
			genDone <- gErr
		}()
		_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
		waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, adapter.Running)

		shortCtx, shortCancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
		defer shortCancel()
		start := time.Now()
		closeErr := adapter.Close(shortCtx)
		elapsed := time.Since(start)
		if !errors.Is(closeErr, context.DeadlineExceeded) {
			t.Fatalf("Close(30ms) err = %v, want context.DeadlineExceeded", closeErr)
		}
		if elapsed >= 90*time.Millisecond {
			t.Fatalf("Close(30ms) took %v, want strict 30ms bound (<90ms)", elapsed)
		}
		if st := arbiter.Status(); st.ActiveLeases != 1 {
			t.Fatalf("expected active arbiter lease to remain held while Close(30ms) timed out, got %+v", st)
		}

		unblockRelease()
		_ = os.Remove(holdFile)
		if finalErr := adapter.Close(context.Background()); finalErr != nil {
			t.Fatalf("final Close(background) failed: %v", finalErr)
		}
		if gErr := <-genDone; gErr == nil {
			t.Fatal("expected canceled Generate to return error")
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("expected 0 active leases after final Close, got %+v", st)
		}
	})

	t.Run("DetachedSetsidGrandchild_OpenLeaseAndClosedLease_BothReapedCleanly", func(t *testing.T) {
		cases := []struct {
			name        string
			role        string
			linuxOnly   bool
			wantPipeSig bool
		}{
			{
				name:        "OpenLeasePipe_EnvStripped_ReapedByPipeSweep",
				role:        "root_setsid_open_lease",
				linuxOnly:   true,
				wantPipeSig: true,
			},
			{
				name:        "ClosedLeasePipe_NaturalEOF_ReapedByLaunchLineage",
				role:        "root_setsid_closed_lease",
				linuxOnly:   false,
				wantPipeSig: false,
			},
		}

		for _, tc := range cases {
			if tc.linuxOnly && runtime.GOOS != "linux" {
				continue
			}
			t.Run(tc.name, func(t *testing.T) {
				dir := t.TempDir()
				lifetimeDir := filepath.Join(dir, "lifetime")
				if err := os.MkdirAll(lifetimeDir, 0o700); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.RemoveAll(lifetimeDir) })
				receiptPath := filepath.Join(dir, "setsid-receipt.json")
				wrapper := writeIssue3536HelperWrapper(t, dir, "mock-mflux-3536-setsid")

				arbiter := NewMemoryArbiter(ArbiterConfig{
					HostTotalMemoryBytes: 24 * giB,
					PinnedBytes:          giBFloat(1.3),
				})
				t.Cleanup(arbiter.Close)

				adapter, err := NewMFluxAdapter(MFluxConfig{
					BinaryPath:     wrapper,
					RequestTimeout: 8 * time.Second,
					Arbiter:        arbiter,
					Env: withFakeGoRaceSlice([]string{
						"LINGER_ISSUE3536_REAP_ROLE=" + tc.role,
						"LINGER_ISSUE3536_LIFETIME_DIR=" + lifetimeDir,
						"LINGER_ISSUE3536_RECEIPT_FILE=" + receiptPath,
					}),
				})
				if err != nil {
					t.Fatalf("NewMFluxAdapter: %v", err)
				}
				t.Cleanup(func() { _ = adapter.Close(context.Background()) })

				var procPipeScans atomic.Int32
				var pipeSignaled []int
				var pipeMu sync.Mutex
				var childDeadAtRelease atomic.Bool

				adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
					tr.readProcDirFn = func(d string) ([]os.DirEntry, error) {
						procPipeScans.Add(1)
						return os.ReadDir(d)
					}
					tr.onPipeReapFn = func(rep procPipeReapReport) {
						pipeMu.Lock()
						pipeSignaled = slices.Clone(rep.signaledPIDs)
						pipeMu.Unlock()
					}
					tr.releaseCmdFn = func(c *exec.Cmd) {
						rec := readIssue3536Receipt(t, receiptPath)
						childDeadAtRelease.Store(!processAlive(rec.PID))
						process.Release(c)
					}
				}

				res, genErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model:  PresetFlux2Klein4BID,
					Prompt: "issue 3536 detached setsid " + tc.name,
				})
				if genErr != nil {
					t.Fatalf("Generate(%s): %v", tc.name, genErr)
				}
				if len(res.ImageBytes) != len(tinyPNG) {
					t.Fatalf("Generate(%s) bytes = %d, want %d", tc.name, len(res.ImageBytes), len(tinyPNG))
				}

				rec := readIssue3536Receipt(t, receiptPath)
				if rec.PID <= 1 || rec.PGID != rec.PID {
					t.Fatalf("expected detached setsid leader receipt, got %+v", rec)
				}
				assertGrandchildReaped(t, rec.PID, 2*time.Second)
				if !childDeadAtRelease.Load() {
					t.Fatalf("expected detached setsid grandchild pid=%d to be reaped BEFORE process.Release & lease release", rec.PID)
				}

				pipeMu.Lock()
				gotPipeSignaled := slices.Clone(pipeSignaled)
				pipeMu.Unlock()
				if tc.wantPipeSig {
					if !slices.Contains(gotPipeSignaled, rec.PID) {
						t.Fatalf("expected open-lease setsid grandchild pid=%d in pipeSignaled=%v", rec.PID, gotPipeSignaled)
					}
				} else {
					if len(gotPipeSignaled) != 0 {
						t.Fatalf("expected 0 pipe signals for closed-lease setsid grandchild, got %v", gotPipeSignaled)
					}
					if runtime.GOOS == "linux" && procPipeScans.Load() != 0 {
						t.Fatalf("expected natural-EOF fast-path (0 pipe /proc scans) when grandchild closed lease pipe, got %d", procPipeScans.Load())
					}
				}
				if st := arbiter.Status(); st.ActiveLeases != 0 {
					t.Fatalf("expected 0 active leases after Generate(%s), got %+v", tc.name, st)
				}
			})
		}
	})
}

func TestIssue3536_QuarantineRetryRecoversCleanlyWithoutBarrierStarvation(t *testing.T) {
	dir := t.TempDir()
	wrapper := writeIssue3536HelperWrapper(t, dir, "mock-mflux-3536-quarantine")
	procRoot, leaseID, survDir, _ := setupR7SyntheticPipeSurvivor(t, 953601, 1, 180, "01")
	t.Cleanup(func() { _ = os.RemoveAll(survDir) })

	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
	})
	t.Cleanup(arbiter.Close)

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:     wrapper,
		RequestTimeout: 8 * time.Second,
		Arbiter:        arbiter,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_ISSUE3536_REAP_ROLE=root_clean_output",
		}),
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	// Force initial teardown into quarantine via a synthetic EPERM survivor while
	// keeping real process.ReapLaunchLineage and real process.Release active for
	// the supervised retry loop on the live high-PID host.
	adapter.testPrepareTracker = func(_ *exec.Cmd, tr *managedCommandTracker) {
		tr.procRoot = procRoot
		tr.rootStartTime = 100
		tr.leasePipeID = leaseID
		tr.unconfirmedHold = 3 * time.Second
		tr.signalKillFn = func(_ int, _ uint64, verify func() bool) verifiedSignalOutcome {
			if !verify() {
				return signalOutcomeGone
			}
			return signalOutcomeUnconfirmed
		}
	}

	_, genErr := adapter.Generate(context.Background(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "issue 3536 quarantine retry step budget",
	})
	if genErr == nil || !errors.Is(genErr, ErrMFluxSidecarFailed) {
		t.Fatalf("expected initial Generate to fail closed into quarantine, got %v", genErr)
	}
	if st := arbiter.Status(); st.ActiveLeases != 1 {
		t.Fatalf("expected MemoryArbiter lease to stay held during quarantine, got %+v", st)
	}

	// Survivor exits; quarantine retry step must complete live ReapLaunchLineage
	// + process.Release cleanly well before the 3s hold expires without hitting
	// watcher_barrier_pending / unconfirmed-survivor starvation!
	removeAt := time.Now()
	_ = os.RemoveAll(survDir)
	waitForCondition(t, "quarantine supervisor lease release after survivor exit", 2*time.Second, func() bool {
		return arbiter.Status().ActiveLeases == 0
	})
	recoverElapsed := time.Since(removeAt)
	if recoverElapsed >= 2*time.Second {
		t.Fatalf("quarantine retry took too long (%v) after survivor exit", recoverElapsed)
	}
	if closeErr := adapter.Close(context.Background()); closeErr != nil {
		t.Fatalf("expected nil Close error after clean quarantine recovery, got %v", closeErr)
	}
}
