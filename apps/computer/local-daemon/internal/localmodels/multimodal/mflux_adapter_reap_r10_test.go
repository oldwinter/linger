//go:build !windows

package multimodal

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func writeHoldThenOutputHelperWrapper(t *testing.T, dir, name, holdGateFile, readyFile string) string {
	t.Helper()
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	p := filepath.Join(dir, name)
	body := fmt.Sprintf(
		"#!/bin/sh\nif [ -f %q ]; then\n  printf '%%s' \"$$\" > %q\n  while [ -f %q ]; do\n    sleep 0.02\n  done\nfi\nexec %q -test.run=^TestMFluxWanHardeningHelperProcess$ -- \"$@\"\n",
		holdGateFile,
		readyFile,
		holdGateFile,
		selfExe,
	)
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write wrapper %s: %v", p, err)
	}
	return p
}

type r10EventRecorder struct {
	mu     sync.Mutex
	events []ArbiterEvent
}

func (r *r10EventRecorder) record(ev ArbiterEvent) {
	r.mu.Lock()
	r.events = append(r.events, ev)
	r.mu.Unlock()
}

func (r *r10EventRecorder) snapshot() []ArbiterEvent {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.events)
}

func newR10ArbiterWith7p5GiBLLM(t *testing.T) (*MemoryArbiter, *fakeLLMController, *r10EventRecorder) {
	t.Helper()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{{ID: "qwen3-9b-mlx-4bit", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"}},
	}
	rec := &r10EventRecorder{}
	arb := NewMemoryArbiter(ArbiterConfig{HostTotalMemoryBytes: 24 * giB, PinnedBytes: giBFloat(1.3), LLM: llm, OnEvent: rec.record})
	t.Cleanup(arb.Close)
	return arb, llm, rec
}

func newR10HoldFiles(t *testing.T, dir, prefix string) (hangGate, holdFile, readyFile string) {
	t.Helper()
	hangGate = filepath.Join(dir, prefix+"-hang")
	holdFile = filepath.Join(dir, prefix+"-hold")
	readyFile = filepath.Join(dir, prefix+"-ready.pid")
	if err := os.WriteFile(hangGate, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = os.Remove(hangGate)
		_ = os.Remove(holdFile)
	})
	return hangGate, holdFile, readyFile
}

func configureEPERMFirstLaunchHook(
	launchSeq *atomic.Int32,
	denySignals *atomic.Bool,
	reapBudget time.Duration,
	holdBudget time.Duration,
	onFirstStop func(),
) func(*exec.Cmd, *managedCommandTracker) {
	var stopOnce sync.Once
	return func(_ *exec.Cmd, tr *managedCommandTracker) {
		if launchSeq.Add(1) != 1 {
			return
		}
		tr.reapBudget = reapBudget
		tr.hasReapBudget = true
		tr.unconfirmedHold = holdBudget
		tr.rawGroupSignalFn = func(pgid int, sig syscall.Signal) error {
			if denySignals.Load() {
				return syscall.EPERM
			}
			if pgid > 1 {
				_ = syscall.Kill(-pgid, sig)
			}
			return nil
		}
		tr.signalCmdFn = func(c *exec.Cmd, sig syscall.Signal) error {
			if onFirstStop != nil {
				stopOnce.Do(onFirstStop)
			}
			if denySignals.Load() {
				return syscall.EPERM
			}
			return process.Signal(c, sig)
		}
	}
}

func TestMultimodalR10_QueuedRetryDuringStopDoesNotAcquireMemoryOrUnloadLLM(t *testing.T) {
	t.Run("MFlux_QueuedDuringStop_ZeroGrantZeroEventZeroUnload", func(t *testing.T) {
		dir := t.TempDir()
		arbiter, llm, rec := newR10ArbiterWith7p5GiBLLM(t)

		hangGate, holdFile, readyFile := newR10HoldFiles(t, dir, "mflux-r10")

		wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-mflux-r10", hangGate)
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:          wrapper,
			GracefulStopTimeout: 20 * time.Millisecond,
			RequestTimeout:      5 * time.Second,
			Arbiter:             arbiter,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		var launchSeq atomic.Int32
		var denySignals atomic.Bool
		denySignals.Store(true)
		stopStartedCh := make(chan struct{})
		adapter.testPrepareTracker = configureEPERMFirstLaunchHook(
			&launchSeq, &denySignals, 180*time.Millisecond, 90*time.Millisecond,
			func() { close(stopStartedCh) },
		)
		t.Cleanup(func() {
			denySignals.Store(false)
			_ = os.Remove(holdFile)
			_ = adapter.Close(context.Background())
		})

		reqCtx1, reqCancel1 := context.WithCancel(context.Background())
		gen1ErrCh := make(chan error, 1)
		go func() {
			_, gErr := adapter.Generate(reqCtx1, ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Width:  1024,
				Height: 1024,
				Prompt: "r10 mflux worker 1",
			})
			gen1ErrCh <- gErr
		}()

		pid1 := waitForHardeningPIDFile(t, readyFile, 3*time.Second)
		waitForCondition(t, "MFluxAdapter.Running() == true", time.Second, adapter.Running)
		_ = os.Remove(hangGate)

		baseSeq := arbiter.leaseSeq.Load()
		baseEvents := len(rec.snapshot())
		if baseSeq != 1 || len(llm.unloadedIDs()) != 0 {
			t.Fatalf("baseline MFlux (leaseSeq=%d, unloads=%v), want (1, none)", baseSeq, llm.unloadedIDs())
		}

		reqCancel1()
		select {
		case <-stopStartedCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for MFlux worker 1 stop to begin")
		}

		type mfluxOutcome struct {
			res ImageGenerateResult
			err error
		}
		retry2Ch := make(chan mfluxOutcome, 1)
		go func() {
			r, rErr := adapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Width:  2048,
				Height: 2048,
				Prompt: "r10 mflux queued retry 2",
			})
			retry2Ch <- mfluxOutcome{res: r, err: rErr}
		}()

		waitForCondition(t, "MFlux retry 2 parked on oneShotGate during stop", time.Second, func() bool {
			return adapter.oneShotGate.waiting() == 1
		})

		adapter.mu.Lock()
		detachedWhileQueuing := adapter.cmdDetached
		adapter.mu.Unlock()
		if detachedWhileQueuing {
			t.Fatal("MFlux worker 1 detached before retry 2 finished queuing")
		}
		select {
		case early := <-retry2Ch:
			t.Fatalf("MFlux retry 2 returned before worker 1 stop budget expired: (%d bytes, %v)", len(early.res.ImageBytes), early.err)
		default:
		}

		if gErr := <-gen1ErrCh; gErr == nil {
			t.Fatal("expected canceled MFlux worker 1 Generate to return error")
		}
		waitForCondition(t, "MFlux quarantine hold expiry", 2*time.Second, func() bool {
			return arbiter.Status().ActiveLeases == 0
		})
		if !processAlive(pid1) {
			t.Fatalf("expected MFlux worker 1 (pid=%d) to remain alive under EPERM", pid1)
		}

		var out2 mfluxOutcome
		select {
		case out2 = <-retry2Ch:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for queued MFlux retry 2 to return")
		}

		if out2.err == nil || !errors.Is(out2.err, ErrMFluxSidecarFailed) || !strings.Contains(out2.err.Error(), "previous generation worker is still exiting") {
			t.Fatalf("queued MFlux retry 2 = (%d bytes, %v), want ErrMFluxSidecarFailed('previous generation worker is still exiting')",
				len(out2.res.ImageBytes), out2.err)
		}
		if len(out2.res.ImageBytes) != 0 {
			t.Fatalf("queued MFlux retry 2 returned %d bytes, want 0", len(out2.res.ImageBytes))
		}
		if got := launchSeq.Load(); got != 1 {
			t.Fatalf("queued MFlux retry 2 spawned subprocess: launchSeq = %d, want 1", got)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("queued MFlux retry 2 unloaded resident LLM before rejection: %v", unloaded)
		}
		if got := arbiter.leaseSeq.Load(); got != baseSeq {
			t.Fatalf("queued MFlux retry 2 acquired new MemoryArbiter grant: leaseSeq = %d, want %d", got, baseSeq)
		}
		if evs := rec.snapshot(); len(evs) != baseEvents {
			t.Fatalf("queued MFlux retry 2 emitted unexpected ArbiterEvent(s): count = %d (%+v), want %d", len(evs), evs, baseEvents)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 {
			t.Fatalf("active leases after queued MFlux rejection = %+v, want 0", st)
		}

		denySignals.Store(false)
		_ = os.Remove(holdFile)
		waitForCondition(t, "MFlux worker 1 exit", 2*time.Second, func() bool {
			return !adapter.Running() && !processAlive(pid1)
		})
		okRes, okErr := adapter.Generate(context.Background(), ImageGenerateRequest{
			Model:  PresetZImageTurboID,
			Width:  1024,
			Height: 1024,
			Prompt: "r10 mflux recovery after exit",
		})
		if okErr != nil || len(okRes.ImageBytes) != len(tinyPNG) {
			t.Fatalf("recovery MFlux Generate = (%d bytes, %v), want (%d bytes, nil)", len(okRes.ImageBytes), okErr, len(tinyPNG))
		}
	})

	t.Run("Wan_QueuedDuringStop_ZeroGrantZeroEvent", func(t *testing.T) {
		dir := t.TempDir()
		var rec r10EventRecorder
		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
			OnEvent:              rec.record,
		})
		t.Cleanup(arbiter.Close)

		hangGate, holdFile, readyFile := newR10HoldFiles(t, dir, "wan-r10")

		wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-wan-r10", hangGate)
		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath:          wrapper,
			ModelDir:            filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			GracefulStopTimeout: 20 * time.Millisecond,
			RequestTimeout:      5 * time.Second,
			Arbiter:             arbiter,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		var launchSeq atomic.Int32
		var denySignals atomic.Bool
		denySignals.Store(true)
		stopStartedCh := make(chan struct{})
		adapter.testPrepareTracker = configureEPERMFirstLaunchHook(
			&launchSeq, &denySignals, 180*time.Millisecond, 90*time.Millisecond,
			func() { close(stopStartedCh) },
		)
		t.Cleanup(func() {
			denySignals.Store(false)
			_ = os.Remove(holdFile)
			_ = adapter.Close(context.Background())
		})

		reqCtx1, reqCancel1 := context.WithCancel(context.Background())
		gen1ErrCh := make(chan error, 1)
		go func() {
			_, gErr := adapter.Generate(reqCtx1, VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r10 wan worker 1",
			})
			gen1ErrCh <- gErr
		}()

		pid1 := waitForHardeningPIDFile(t, readyFile, 3*time.Second)
		waitForCondition(t, "WanVideoAdapter.Running() == true", time.Second, adapter.Running)
		_ = os.Remove(hangGate)

		baseSeq := arbiter.leaseSeq.Load()
		baseEvents := len(rec.snapshot())
		if baseSeq != 1 || baseEvents != 1 {
			t.Fatalf("baseline Wan (leaseSeq=%d, events=%d), want (1, 1)", baseSeq, baseEvents)
		}

		reqCancel1()
		select {
		case <-stopStartedCh:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for Wan worker 1 stop to begin")
		}

		type wanOutcome struct {
			res VideoGenerateResult
			err error
		}
		retry2Ch := make(chan wanOutcome, 1)
		go func() {
			r, rErr := adapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r10 wan queued retry 2",
			})
			retry2Ch <- wanOutcome{res: r, err: rErr}
		}()

		waitForCondition(t, "Wan retry 2 parked on oneShotGate during stop", time.Second, func() bool {
			return adapter.oneShotGate.waiting() == 1
		})

		adapter.mu.Lock()
		detachedWhileQueuing := adapter.cmdDetached
		adapter.mu.Unlock()
		if detachedWhileQueuing {
			t.Fatal("Wan worker 1 detached before retry 2 finished queuing")
		}
		select {
		case early := <-retry2Ch:
			t.Fatalf("Wan retry 2 returned before worker 1 stop budget expired: (%d bytes, %v)", len(early.res.VideoBytes), early.err)
		default:
		}

		if gErr := <-gen1ErrCh; gErr == nil {
			t.Fatal("expected canceled Wan worker 1 Generate to return error")
		}
		waitForCondition(t, "Wan quarantine hold expiry", 2*time.Second, func() bool {
			st := arbiter.Status()
			return st.ActiveLeases == 0 && !st.ExclusiveActive
		})
		if !processAlive(pid1) {
			t.Fatalf("expected Wan worker 1 (pid=%d) to remain alive under EPERM", pid1)
		}

		var out2 wanOutcome
		select {
		case out2 = <-retry2Ch:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for queued Wan retry 2 to return")
		}

		if out2.err == nil || !errors.Is(out2.err, ErrWanWorkerFailed) || !strings.Contains(out2.err.Error(), "previous generation worker is still exiting") {
			t.Fatalf("queued Wan retry 2 = (%d bytes, %v), want ErrWanWorkerFailed('previous generation worker is still exiting')",
				len(out2.res.VideoBytes), out2.err)
		}
		if len(out2.res.VideoBytes) != 0 {
			t.Fatalf("queued Wan retry 2 returned %d bytes, want 0", len(out2.res.VideoBytes))
		}
		if got := launchSeq.Load(); got != 1 {
			t.Fatalf("queued Wan retry 2 spawned subprocess: launchSeq = %d, want 1", got)
		}
		if got := arbiter.leaseSeq.Load(); got != baseSeq {
			t.Fatalf("queued Wan retry 2 acquired new ExclusiveLease grant: leaseSeq = %d, want %d", got, baseSeq)
		}
		if evs := rec.snapshot(); len(evs) != baseEvents {
			t.Fatalf("queued Wan retry 2 emitted unexpected ArbiterEvent(s): count = %d (%+v), want %d", len(evs), evs, baseEvents)
		}
		if st := arbiter.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("active leases after queued Wan rejection = %+v, want 0", st)
		}

		denySignals.Store(false)
		_ = os.Remove(holdFile)
		waitForCondition(t, "Wan worker 1 exit", 2*time.Second, func() bool {
			return !adapter.Running() && !processAlive(pid1)
		})
		okRes, okErr := adapter.Generate(context.Background(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "r10 wan recovery after exit",
		})
		if okErr != nil || len(okRes.VideoBytes) != len(tinyMP4) {
			t.Fatalf("recovery Wan Generate = (%d bytes, %v), want (%d bytes, nil)", len(okRes.VideoBytes), okErr, len(tinyMP4))
		}
	})
}

func TestMultimodalR10_QueuedOneShotAdmission_CancelCloseAndCleanRecovery(t *testing.T) {
	t.Run("MFlux", func(t *testing.T) {
		t.Run("QueuedCancel_ReturnsCanceledPromptlyWithZeroArbiterCalls", func(t *testing.T) {
			dir := t.TempDir()
			arbiter, llm, rec := newR10ArbiterWith7p5GiBLLM(t)
			holdGate := filepath.Join(dir, "mflux-cancel-hold")
			readyFile := filepath.Join(dir, "mflux-cancel-ready.pid")
			if err := os.WriteFile(holdGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(holdGate) })

			wrapper := writeHoldThenOutputHelperWrapper(t, dir, "mock-mflux-cancel", holdGate, readyFile)
			adapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:     wrapper,
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
				Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				_ = os.Remove(holdGate)
				_ = adapter.Close(context.Background())
			})

			var launchSeq atomic.Int32
			adapter.testPrepareTracker = func(_ *exec.Cmd, _ *managedCommandTracker) { launchSeq.Add(1) }

			gen1Done := make(chan error, 1)
			go func() {
				_, gErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 1024, Height: 1024, Prompt: "mflux worker 1",
				})
				gen1Done <- gErr
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "MFlux worker 1 running", time.Second, adapter.Running)
			baseEvents := len(rec.snapshot())

			ctx2, cancel2 := context.WithCancel(context.Background())
			retry2ErrCh := make(chan error, 1)
			go func() {
				_, rErr := adapter.Generate(ctx2, ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 2048, Height: 2048, Prompt: "mflux queued retry canceled",
				})
				retry2ErrCh <- rErr
			}()
			waitForCondition(t, "MFlux retry 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			if q := arbiter.Status().QueuedWaiters; q != 0 {
				t.Fatalf("queued MFlux retry entered arbiter queue while worker 1 active: QueuedWaiters = %d, want 0", q)
			}

			cancel2()
			select {
			case rErr := <-retry2ErrCh:
				if !errors.Is(rErr, context.Canceled) {
					t.Fatalf("canceled queued MFlux retry err = %v, want context.Canceled", rErr)
				}
			case <-time.After(300 * time.Millisecond):
				t.Fatal("canceled queued MFlux retry did not return promptly while worker 1 was active")
			}

			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("queued MFlux retry unloaded LLM: %v", unloaded)
			}
			if got := arbiter.leaseSeq.Load(); got != 1 {
				t.Fatalf("queued MFlux retry called arbiter: leaseSeq = %d, want 1", got)
			}
			if evs := rec.snapshot(); len(evs) != baseEvents {
				t.Fatalf("queued MFlux retry emitted extra ArbiterEvent(s): %+v", evs)
			}
			if got := launchSeq.Load(); got != 1 {
				t.Fatalf("launchSeq = %d, want 1", got)
			}

			_ = os.Remove(holdGate)
			if err1 := <-gen1Done; err1 != nil {
				t.Fatalf("worker 1 Generate err = %v, want nil", err1)
			}
		})

		t.Run("QueuedClose_WakesPromptlyWithClosedErrorAndZeroArbiterCalls", func(t *testing.T) {
			dir := t.TempDir()
			arbiter, llm, rec := newR10ArbiterWith7p5GiBLLM(t)
			hangGate, holdFile, readyFile := newR10HoldFiles(t, dir, "mflux-close")

			wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-mflux-close", hangGate)
			adapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:          wrapper,
				GracefulStopTimeout: 20 * time.Millisecond,
				RequestTimeout:      5 * time.Second,
				Arbiter:             arbiter,
				Env: withFakeGoRaceSlice([]string{
					"LINGER_TEST_HARDENING_HELPER=1",
					"LINGER_TEST_READY_FILE=" + readyFile,
					"LINGER_TEST_HOLD_FILE=" + holdFile,
				}),
			})
			if err != nil {
				t.Fatal(err)
			}
			var launchSeq atomic.Int32
			var denySignals atomic.Bool
			denySignals.Store(true)
			adapter.testPrepareTracker = configureEPERMFirstLaunchHook(
				&launchSeq, &denySignals, 60*time.Millisecond, 80*time.Millisecond, nil,
			)
			t.Cleanup(func() {
				denySignals.Store(false)
				_ = os.Remove(holdFile)
				_ = adapter.Close(context.Background())
			})

			gen1Done := make(chan error, 1)
			go func() {
				_, gErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 1024, Height: 1024, Prompt: "mflux worker 1 close",
				})
				gen1Done <- gErr
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "MFlux worker 1 running", time.Second, adapter.Running)
			baseEvents := len(rec.snapshot())

			retry2ErrCh := make(chan error, 1)
			go func() {
				_, rErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 2048, Height: 2048, Prompt: "mflux queued retry closed",
				})
				retry2ErrCh <- rErr
			}()
			waitForCondition(t, "MFlux retry 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			shortCloseCtx, shortCloseCancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
			defer shortCloseCancel()
			go func() { _ = adapter.Close(shortCloseCtx) }()

			select {
			case rErr := <-retry2ErrCh:
				if rErr == nil || !strings.Contains(rErr.Error(), "mflux adapter is closed") {
					t.Fatalf("queued MFlux retry on Close err = %v, want 'mflux adapter is closed'", rErr)
				}
			case <-time.After(300 * time.Millisecond):
				t.Fatal("queued MFlux retry did not wake promptly on Close")
			}

			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("queued MFlux retry unloaded LLM before Close rejection: %v", unloaded)
			}
			if got := arbiter.leaseSeq.Load(); got != 1 {
				t.Fatalf("queued MFlux retry called arbiter: leaseSeq = %d, want 1", got)
			}
			if evs := rec.snapshot(); len(evs) != baseEvents {
				t.Fatalf("queued MFlux retry emitted extra ArbiterEvent(s): %+v", evs)
			}

			denySignals.Store(false)
			_ = os.Remove(holdFile)
			if err1 := <-gen1Done; err1 == nil {
				t.Fatal("expected closed worker 1 Generate to return error")
			}
			_ = adapter.Close(context.Background())
		})

		t.Run("QueuedNormalRecovery_SucceedsCleanlyWhenWorker1Exits", func(t *testing.T) {
			dir := t.TempDir()
			arbiter, llm, _ := newR10ArbiterWith7p5GiBLLM(t)
			holdGate := filepath.Join(dir, "mflux-normal-hold")
			readyFile := filepath.Join(dir, "mflux-normal-ready.pid")
			if err := os.WriteFile(holdGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(holdGate) })

			wrapper := writeHoldThenOutputHelperWrapper(t, dir, "mock-mflux-normal", holdGate, readyFile)
			adapter, err := NewMFluxAdapter(MFluxConfig{
				BinaryPath:     wrapper,
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
				Env:            withFakeGoRaceSlice([]string{"LINGER_TEST_HARDENING_HELPER=1"}),
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				_ = os.Remove(holdGate)
				_ = adapter.Close(context.Background())
			})

			var launchSeq atomic.Int32
			adapter.testPrepareTracker = func(_ *exec.Cmd, _ *managedCommandTracker) { launchSeq.Add(1) }

			type mfluxRes struct {
				res ImageGenerateResult
				err error
			}
			gen1Ch := make(chan mfluxRes, 1)
			go func() {
				r, gErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 1024, Height: 1024, Prompt: "mflux normal worker 1",
				})
				gen1Ch <- mfluxRes{res: r, err: gErr}
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "MFlux worker 1 running", time.Second, adapter.Running)

			gen2Ch := make(chan mfluxRes, 1)
			go func() {
				r, gErr := adapter.Generate(context.Background(), ImageGenerateRequest{
					Model: PresetZImageTurboID, Width: 1024, Height: 1024, Prompt: "mflux normal queued worker 2",
				})
				gen2Ch <- mfluxRes{res: r, err: gErr}
			}()
			waitForCondition(t, "MFlux worker 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			if got := arbiter.leaseSeq.Load(); got != 1 {
				t.Fatalf("queued MFlux worker 2 acquired arbiter lease while worker 1 active: leaseSeq = %d, want 1", got)
			}
			if q := arbiter.Status().QueuedWaiters; q != 0 {
				t.Fatalf("queued MFlux worker 2 entered arbiter queue while worker 1 active: QueuedWaiters = %d, want 0", q)
			}

			_ = os.Remove(holdGate)
			out1 := <-gen1Ch
			out2 := <-gen2Ch
			if out1.err != nil || len(out1.res.ImageBytes) != len(tinyPNG) {
				t.Fatalf("MFlux worker 1 = (%d bytes, %v), want (%d, nil)", len(out1.res.ImageBytes), out1.err, len(tinyPNG))
			}
			if out2.err != nil || len(out2.res.ImageBytes) != len(tinyPNG) {
				t.Fatalf("MFlux queued worker 2 = (%d bytes, %v), want (%d, nil)", len(out2.res.ImageBytes), out2.err, len(tinyPNG))
			}
			if got := launchSeq.Load(); got != 2 {
				t.Fatalf("MFlux launchSeq = %d, want 2", got)
			}
			if got := arbiter.leaseSeq.Load(); got != 2 {
				t.Fatalf("MFlux leaseSeq = %d, want 2", got)
			}
			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("unexpected LLM unload: %v", unloaded)
			}
		})
	})

	t.Run("Wan", func(t *testing.T) {
		t.Run("QueuedCancel_ReturnsCanceledPromptlyWithZeroArbiterCalls", func(t *testing.T) {
			dir := t.TempDir()
			var rec r10EventRecorder
			arbiter := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
				OnEvent:              rec.record,
			})
			t.Cleanup(arbiter.Close)

			holdGate := filepath.Join(dir, "wan-cancel-hold")
			readyFile := filepath.Join(dir, "wan-cancel-ready.pid")
			if err := os.WriteFile(holdGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(holdGate) })

			wrapper := writeHoldThenOutputHelperWrapper(t, dir, "mock-wan-cancel", holdGate, readyFile)
			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BinaryPath:     wrapper,
				ModelDir:       filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
				Env: withFakeGoRaceSlice([]string{
					"LINGER_TEST_HARDENING_HELPER=1",
					"LINGER_TEST_HARDENING_KIND=wan",
				}),
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				_ = os.Remove(holdGate)
				_ = adapter.Close(context.Background())
			})

			var launchSeq atomic.Int32
			adapter.testPrepareTracker = func(_ *exec.Cmd, _ *managedCommandTracker) { launchSeq.Add(1) }

			gen1Done := make(chan error, 1)
			go func() {
				_, gErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan worker 1 hold",
				})
				gen1Done <- gErr
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "Wan worker 1 running", time.Second, adapter.Running)

			ctx2, cancel2 := context.WithCancel(context.Background())
			retry2ErrCh := make(chan error, 1)
			go func() {
				_, rErr := adapter.Generate(ctx2, VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan queued retry canceled",
				})
				retry2ErrCh <- rErr
			}()
			waitForCondition(t, "Wan retry 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			if q := arbiter.Status().QueuedWaiters; q != 0 {
				t.Fatalf("queued Wan retry entered arbiter queue while worker 1 active: QueuedWaiters = %d, want 0", q)
			}

			cancel2()
			select {
			case rErr := <-retry2ErrCh:
				if !errors.Is(rErr, context.Canceled) {
					t.Fatalf("canceled queued Wan retry err = %v, want context.Canceled", rErr)
				}
			case <-time.After(300 * time.Millisecond):
				t.Fatal("canceled queued Wan retry did not return promptly while worker 1 was active")
			}

			if got := arbiter.leaseSeq.Load(); got != 1 {
				t.Fatalf("queued Wan retry called arbiter: leaseSeq = %d, want 1", got)
			}
			if evs := rec.snapshot(); len(evs) != 1 {
				t.Fatalf("queued Wan retry emitted extra ArbiterEvent(s): %+v", evs)
			}
			if got := launchSeq.Load(); got != 1 {
				t.Fatalf("launchSeq = %d, want 1", got)
			}

			_ = os.Remove(holdGate)
			if err1 := <-gen1Done; err1 != nil {
				t.Fatalf("Wan worker 1 Generate err = %v, want nil", err1)
			}
		})

		t.Run("QueuedClose_WakesPromptlyWithClosedErrorAndZeroArbiterCalls", func(t *testing.T) {
			dir := t.TempDir()
			var rec r10EventRecorder
			arbiter := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
				OnEvent:              rec.record,
			})
			t.Cleanup(arbiter.Close)

			hangGate, holdFile, readyFile := newR10HoldFiles(t, dir, "wan-close")

			wrapper := writeConditionalHangHelperWrapper(t, dir, "mock-wan-close", hangGate)
			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BinaryPath:          wrapper,
				ModelDir:            filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
				GracefulStopTimeout: 20 * time.Millisecond,
				RequestTimeout:      5 * time.Second,
				Arbiter:             arbiter,
				Env: withFakeGoRaceSlice([]string{
					"LINGER_TEST_HARDENING_HELPER=1",
					"LINGER_TEST_HARDENING_KIND=wan",
					"LINGER_TEST_READY_FILE=" + readyFile,
					"LINGER_TEST_HOLD_FILE=" + holdFile,
				}),
			})
			if err != nil {
				t.Fatal(err)
			}
			var launchSeq atomic.Int32
			var denySignals atomic.Bool
			denySignals.Store(true)
			adapter.testPrepareTracker = configureEPERMFirstLaunchHook(
				&launchSeq, &denySignals, 60*time.Millisecond, 80*time.Millisecond, nil,
			)
			t.Cleanup(func() {
				denySignals.Store(false)
				_ = os.Remove(holdFile)
				_ = adapter.Close(context.Background())
			})

			gen1Done := make(chan error, 1)
			go func() {
				_, gErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan worker 1 close",
				})
				gen1Done <- gErr
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "Wan worker 1 running", time.Second, adapter.Running)

			retry2ErrCh := make(chan error, 1)
			go func() {
				_, rErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan queued retry closed",
				})
				retry2ErrCh <- rErr
			}()
			waitForCondition(t, "Wan retry 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			shortCloseCtx, shortCloseCancel := context.WithTimeout(context.Background(), 35*time.Millisecond)
			defer shortCloseCancel()
			go func() { _ = adapter.Close(shortCloseCtx) }()

			select {
			case rErr := <-retry2ErrCh:
				if rErr == nil || !strings.Contains(rErr.Error(), "wan video adapter is closed") {
					t.Fatalf("queued Wan retry on Close err = %v, want 'wan video adapter is closed'", rErr)
				}
			case <-time.After(300 * time.Millisecond):
				t.Fatal("queued Wan retry did not wake promptly on Close")
			}

			if got := arbiter.leaseSeq.Load(); got != 1 {
				t.Fatalf("queued Wan retry called arbiter: leaseSeq = %d, want 1", got)
			}
			if evs := rec.snapshot(); len(evs) != 1 {
				t.Fatalf("queued Wan retry emitted extra ArbiterEvent(s): %+v", evs)
			}

			denySignals.Store(false)
			_ = os.Remove(holdFile)
			if err1 := <-gen1Done; err1 == nil {
				t.Fatal("expected closed worker 1 Generate to return error")
			}
			_ = adapter.Close(context.Background())
		})

		t.Run("QueuedNormalRecovery_SucceedsCleanlyWhenWorker1Exits", func(t *testing.T) {
			dir := t.TempDir()
			arbiter := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
			})
			t.Cleanup(arbiter.Close)

			holdGate := filepath.Join(dir, "wan-normal-hold")
			readyFile := filepath.Join(dir, "wan-normal-ready.pid")
			if err := os.WriteFile(holdGate, []byte("1"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Remove(holdGate) })

			wrapper := writeHoldThenOutputHelperWrapper(t, dir, "mock-wan-normal", holdGate, readyFile)
			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BinaryPath:     wrapper,
				ModelDir:       filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
				RequestTimeout: 5 * time.Second,
				Arbiter:        arbiter,
				Env: withFakeGoRaceSlice([]string{
					"LINGER_TEST_HARDENING_HELPER=1",
					"LINGER_TEST_HARDENING_KIND=wan",
				}),
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				_ = os.Remove(holdGate)
				_ = adapter.Close(context.Background())
			})

			var launchSeq atomic.Int32
			adapter.testPrepareTracker = func(_ *exec.Cmd, _ *managedCommandTracker) { launchSeq.Add(1) }

			type wanRes struct {
				res VideoGenerateResult
				err error
			}
			gen1Ch := make(chan wanRes, 1)
			go func() {
				r, gErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan normal worker 1",
				})
				gen1Ch <- wanRes{res: r, err: gErr}
			}()
			_ = waitForHardeningPIDFile(t, readyFile, 3*time.Second)
			waitForCondition(t, "Wan worker 1 running", time.Second, adapter.Running)

			gen2Ch := make(chan wanRes, 1)
			go func() {
				r, gErr := adapter.Generate(context.Background(), VideoGenerateRequest{
					Model: PresetWan21T2V13BID, Prompt: "wan normal queued worker 2",
				})
				gen2Ch <- wanRes{res: r, err: gErr}
			}()
			waitForCondition(t, "Wan worker 2 parked on oneShotGate", time.Second, func() bool {
				return adapter.oneShotGate.waiting() == 1
			})

			if q := arbiter.Status().QueuedWaiters; q != 0 {
				t.Fatalf("queued Wan worker 2 entered arbiter queue while worker 1 active: QueuedWaiters = %d, want 0", q)
			}

			_ = os.Remove(holdGate)
			out1 := <-gen1Ch
			out2 := <-gen2Ch
			if out1.err != nil || len(out1.res.VideoBytes) != len(tinyMP4) {
				t.Fatalf("Wan worker 1 = (%d bytes, %v), want (%d, nil)", len(out1.res.VideoBytes), out1.err, len(tinyMP4))
			}
			if out2.err != nil || len(out2.res.VideoBytes) != len(tinyMP4) {
				t.Fatalf("Wan queued worker 2 = (%d bytes, %v), want (%d, nil)", len(out2.res.VideoBytes), out2.err, len(tinyMP4))
			}
			if got := launchSeq.Load(); got != 2 {
				t.Fatalf("Wan launchSeq = %d, want 2", got)
			}
			if got := arbiter.leaseSeq.Load(); got != 2 {
				t.Fatalf("Wan leaseSeq = %d, want 2", got)
			}
		})
	})
}
