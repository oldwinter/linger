package multimodal

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

func writeHardeningHelperWrapper(t *testing.T, dir, name string) string {
	t.Helper()
	selfExe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	if runtime.GOOS == "windows" {
		p := filepath.Join(dir, name+".cmd")
		body := fmt.Sprintf("@echo off\r\n\"%s\" -test.run=^TestMFluxWanHardeningHelperProcess$ -- %%*\r\n", selfExe)
		if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
			t.Fatalf("write wrapper %s: %v", p, err)
		}
		return p
	}
	p := filepath.Join(dir, name)
	body := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestMFluxWanHardeningHelperProcess$ -- \"$@\"\n", selfExe)
	if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
		t.Fatalf("write wrapper %s: %v", p, err)
	}
	return p
}

// TestMFluxWanHardeningHelperProcess acts as a deterministic multi-mode child
// executable when LINGER_TEST_HARDENING_HELPER=1, without calling t.Skip on
// normal test runs.
func TestMFluxWanHardeningHelperProcess(_ *testing.T) {
	if os.Getenv("LINGER_TEST_HARDENING_HELPER") != "1" {
		return
	}
	mode := os.Getenv("LINGER_TEST_HARDENING_MODE")
	if mode == "grandchild_sleep" {
		holdFile := os.Getenv("LINGER_TEST_HOLD_FILE")
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if holdFile != "" {
				if _, err := os.Stat(holdFile); os.IsNotExist(err) {
					break
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		os.Exit(0)
	}

	var cliArgs []string
	for i, a := range os.Args {
		if a == "--" {
			cliArgs = os.Args[i+1:]
			break
		}
	}
	if argsProbe := os.Getenv("LINGER_TEST_HARDENING_ARGS_FILE"); argsProbe != "" {
		_ = os.WriteFile(argsProbe, []byte(strings.Join(cliArgs, "\n")), 0o600)
	}
	if envDump := os.Getenv("LINGER_TEST_LINEAGE_ENV_DUMP_FILE"); envDump != "" {
		snapshot := strings.Join([]string{
			"LINGERX_MANAGED=" + os.Getenv("LINGERX_MANAGED"),
			"LINGERX_DAEMON_INSTANCE=" + os.Getenv("LINGERX_DAEMON_INSTANCE"),
			"LINGERX_DAEMON_PID=" + os.Getenv("LINGERX_DAEMON_PID"),
			"LINGERX_OP_ID=" + os.Getenv("LINGERX_OP_ID"),
			"LINGERX_LAUNCH_ID=" + os.Getenv("LINGERX_LAUNCH_ID"),
		}, "\n")
		_ = os.WriteFile(envDump, []byte(snapshot), 0o600)
	}

	outputPath := ""
	for i := 0; i < len(cliArgs); i++ {
		switch cliArgs[i] {
		case "--output", "--output-path":
			if i+1 < len(cliArgs) {
				outputPath = cliArgs[i+1]
				i++
			}
		}
	}

	if pidFile := os.Getenv("LINGER_TEST_SETSID_PIPE_HOLDER_PID"); pidFile != "" {
		selfExe, err := os.Executable()
		if err != nil {
			os.Exit(4)
		}
		child := exec.Command(selfExe, "-test.run=^TestMFluxWanHardeningHelperProcess$")
		child.Env = withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_HARDENING_MODE=grandchild_sleep",
			"LINGER_TEST_HOLD_FILE=" + os.Getenv("LINGER_TEST_HOLD_FILE"),
			"PATH=" + os.Getenv("PATH"),
		})
		// Inherit parent's stdout/stderr pipes AND detach into a new session (setsid).
		child.Stdout = os.Stdout
		child.Stderr = os.Stderr
		configureDetachedSessionAttr(child)
		if err := child.Start(); err != nil {
			_, _ = fmt.Fprintf(os.Stderr, "spawn setsid child: %v\n", err)
			os.Exit(5)
		}
		tmp := pidFile + ".tmp"
		_ = os.WriteFile(tmp, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
		_ = os.Rename(tmp, pidFile)
	}

	switch mode {
	case "hang_after_setsid":
		if ignoreSig := os.Getenv("LINGER_TEST_IGNORE_SIGINT"); ignoreSig == "1" {
			signal.Ignore(os.Interrupt)
		}
		if ignoreTerm := os.Getenv("LINGER_TEST_IGNORE_SIGTERM"); ignoreTerm == "1" {
			signal.Ignore(syscall.SIGTERM)
		}
		if readyFile := os.Getenv("LINGER_TEST_READY_FILE"); readyFile != "" {
			_ = os.WriteFile(readyFile, []byte(strconv.Itoa(os.Getpid())), 0o600)
		}
		holdFile := os.Getenv("LINGER_TEST_HOLD_FILE")
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if holdFile != "" {
				if _, err := os.Stat(holdFile); os.IsNotExist(err) {
					break
				}
			}
			time.Sleep(25 * time.Millisecond)
		}
		os.Exit(0)

	case "early_exit_with_pipe_holder":
		payload := tinyPNG
		if os.Getenv("LINGER_TEST_HARDENING_KIND") == "wan" {
			payload = tinyMP4
		}
		if outputPath != "" {
			if err := os.WriteFile(outputPath, payload, 0o600); err != nil {
				os.Exit(3)
			}
		}
		os.Exit(0)

	case "hardlink_output":
		target := os.Getenv("LINGER_TEST_HARDLINK_TARGET")
		if target == "" || outputPath == "" {
			os.Exit(2)
		}
		_ = os.Remove(outputPath)
		if err := os.Link(target, outputPath); err != nil {
			_, _ = fmt.Fprintf(os.Stderr, "hardlink failed: %v\n", err)
			os.Exit(3)
		}
		os.Exit(0)

	default:
		payload := tinyPNG
		if os.Getenv("LINGER_TEST_HARDENING_KIND") == "wan" {
			payload = tinyMP4
		}
		if outputPath != "" {
			if err := os.WriteFile(outputPath, payload, 0o600); err != nil {
				os.Exit(3)
			}
		}
		os.Exit(0)
	}
}

func waitForHardeningPIDFile(t *testing.T, pidFile string, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 0 {
				return pid
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for pid file %s", pidFile)
	return 0
}

// P0-1 RED: Detached setsid() grandchild holding stdout/stderr pipes must not
// deadlock cancellation or stall early parent exit, and must be reaped BEFORE
// MemoryArbiter releases its lease.
func TestMFluxHardening_DetachedSetsidGrandchildPipeHoldReapedBeforeLeaseRelease(t *testing.T) {
	t.Run("CancelReapsSetsidPipeHolderAndReleasesLeasePromptly", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux")
		pidFile := filepath.Join(dir, "setsid_holder.pid")
		holdFile := filepath.Join(dir, "hold.lock")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: wrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_SETSID_PIPE_HOLDER_PID=" + pidFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      10 * time.Second,
			GracefulStopTimeout: 200 * time.Millisecond,
			Arbiter:             arbiter,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		errCh := make(chan error, 1)
		go func() {
			_, genErr := adapter.Generate(ctx, ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "cancel setsid pipe holder",
			})
			errCh <- genErr
		}()

		grandchildPID := waitForHardeningPIDFile(t, pidFile, 4*time.Second)
		cancelAt := time.Now()
		cancel()

		select {
		case genErr := <-errCh:
			if !errors.Is(genErr, context.Canceled) {
				t.Fatalf("Generate error = %v, want context.Canceled", genErr)
			}
		case <-time.After(1800 * time.Millisecond):
			_ = os.Remove(holdFile)
			drainErr := <-errCh
			t.Fatalf("Generate deadlocked >1.8s after cancel because setsid grandchild held stdout/stderr open (err=%v)", drainErr)
		}
		if elapsed := time.Since(cancelAt); elapsed > 1800*time.Millisecond {
			t.Fatalf("cancel took %v, want <= 1.8s", elapsed)
		}
		if status := arbiter.Status(); status.ActiveLeases != 0 {
			t.Fatalf("expected arbiter lease released after cancel, got %+v", status)
		}
		if supportsProcessAliveProbe && processAlive(grandchildPID) {
			_ = os.Remove(holdFile)
			t.Fatalf("detached setsid grandchild pid %d survived MFluxAdapter cancel and lease release (12-16 GiB Metal leak)", grandchildPID)
		}
	})

	t.Run("EarlyExitWithInheritedPipeGrandchildCompletesWithinWaitDelay", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-early")
		pidFile := filepath.Join(dir, "early_holder.pid")
		holdFile := filepath.Join(dir, "early_hold.lock")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: wrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=early_exit_with_pipe_holder",
				"LINGER_TEST_SETSID_PIPE_HOLDER_PID=" + pidFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      4000 * time.Millisecond,
			GracefulStopTimeout: 200 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		start := time.Now()
		res, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "early exit with background pipe child",
		})
		elapsed := time.Since(start)
		if genErr != nil && errors.Is(genErr, context.DeadlineExceeded) {
			t.Fatalf("Generate stalled to RequestTimeout (%v) instead of draining within WaitDelay: %v", elapsed, genErr)
		}
		if genErr != nil {
			t.Fatalf("Generate error = %v, want nil (output was written before exit 0)", genErr)
		}
		if res.SizeBytes != len(tinyPNG) {
			t.Fatalf("unexpected image size %d", res.SizeBytes)
		}
		if elapsed > 3500*time.Millisecond {
			t.Fatalf("Generate took %v, want <= 3.5s via WaitDelay + lineage reap (far below 10s grandchild sleep)", elapsed)
		}
		grandchildPID := waitForHardeningPIDFile(t, pidFile, time.Second)
		if supportsProcessAliveProbe && processAlive(grandchildPID) {
			_ = os.Remove(holdFile)
			t.Fatalf("detached setsid grandchild pid %d survived MFluxAdapter completion", grandchildPID)
		}
	})
}

// P0-2 RED: 2048x2048 (4 MP = 4x baseline pixels) and reference-image edit must
// scale MemoryArbiter peak bytes so z-image-turbo 2048x2048 soft-yields a 9B
// LLM on 24 GiB UMA instead of OOM-coexisting at a flat 5.5 GiB estimate.
func TestMFluxHardening_HighResAndEditScaleArbiterPeakBytes(t *testing.T) {
	t.Parallel()
	var observedActivePeak uint64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(tinyPNG)
	}))
	defer srv.Close()

	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	var arbiter *MemoryArbiter
	captureSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		observedActivePeak = arbiter.Status().ActiveMultimodalBytes
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(tinyPNG)
	}))
	defer captureSrv.Close()

	arbiter = NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	t.Cleanup(arbiter.Close)

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    captureSrv.URL,
		HTTPClient: captureSrv.Client(),
		Arbiter:    arbiter,
		RuntimeProbe: func(context.Context, string) (MFluxRuntimeProbe, error) {
			return MFluxRuntimeProbe{
				Source:                       "attached",
				ConfirmedQuantTier:           MFluxQuantTierQ4,
				SupportsPrequantizedFastPath: true,
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	// 2048x2048 z-image-turbo (4x pixel count) cannot safely coexist with 7.5 GiB 9B + 1.3 GiB pinned under 15.5 GiB budget.
	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "4MP poster render",
		Width:  2048,
		Height: 2048,
	})
	if err != nil {
		t.Fatalf("Generate 2048x2048 z-image-turbo: %v", err)
	}
	if res.ArbiterStrategy != StrategySoftYield {
		t.Fatalf("2048x2048 z-image-turbo strategy = %s, want %s (flat 5.5 GiB falsely admitted Coexist)", res.ArbiterStrategy, StrategySoftYield)
	}
	if observedActivePeak <= (5<<30)+(512<<20) {
		t.Fatalf("2048x2048 z-image-turbo reserved peak = %d, want scaled > 5.5 GiB", observedActivePeak)
	}

	// Extreme negative/overflow dimensions and steps fail closed with ErrInvalidImageRequest.
	for _, badReq := range []ImageGenerateRequest{
		{Prompt: "x", Width: -1024, Height: 1024},
		{Prompt: "x", Width: 1024, Height: math.MinInt},
		{Prompt: "x", Width: math.MaxInt, Height: math.MaxInt},
		{Prompt: "x", Steps: -5},
		{Prompt: "x", Steps: math.MaxInt},
	} {
		if _, badErr := adapter.Generate(t.Context(), badReq); !errors.Is(badErr, ErrInvalidImageRequest) {
			t.Fatalf("Generate(%+v) error = %v, want ErrInvalidImageRequest", badReq, badErr)
		}
	}
}

// P0-3 RED: Closed adapter, airgapped missing local weights, non-executable
// BinaryPath, and nil/canceled contexts must NEVER unload resident LLMs or panic.
func TestMFluxHardening_PreLeasePreflightAndNilContextSafety(t *testing.T) {
	new20BArbiter := func() (*MemoryArbiter, *fakeLLMController) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
			},
		}
		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
			LLM:                  llm,
		})
		t.Cleanup(arb.Close)
		return arb, llm
	}

	// 1. Closed adapter must not unload 20B LLM.
	{
		arb, llm := new20BArbiter()
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mflux-closed-check")
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: wrapper,
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		// Close(nilCtx) must not panic!
		var nilCtx context.Context
		if err := adapter.Close(nilCtx); err != nil {
			t.Fatalf("Close(nil): %v", err)
		}
		if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "must not evict LLM when closed",
		}); err == nil {
			t.Fatal("expected error from closed MFluxAdapter")
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("closed MFluxAdapter unloaded 20B LLM %v before checking closed state", unloaded)
		}
	}

	// 2. Non-executable regular file as BinaryPath must report Installed()==false and not unload 20B LLM.
	if runtime.GOOS != "windows" {
		arb, llm := new20BArbiter()
		nonExec := filepath.Join(t.TempDir(), "not-executable-mflux")
		if err := os.WriteFile(nonExec, []byte("plain text"), 0o600); err != nil {
			t.Fatal(err)
		}
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: nonExec,
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		if adapter.Installed() {
			t.Fatal("Installed() returned true for 0600 non-executable file")
		}
		if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "non-exec binary",
		}); !errors.Is(err, ErrMFluxNotInstalled) {
			t.Fatalf("Generate error = %v, want ErrMFluxNotInstalled", err)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("non-executable BinaryPath unloaded 20B LLM %v", unloaded)
		}
	}

	// 3. Airgap enabled without local weights must fail BEFORE unloading 20B LLM.
	{
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(true, "test", false)
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test", false)
		})

		arb, llm := new20BArbiter()
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mflux-airgap-check")
		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath:   wrapper,
			ModelBaseDir: filepath.Join(dir, "empty-models"),
			Arbiter:      arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}
		_, err = adapter.Generate(t.Context(), ImageGenerateRequest{
			Model:  PresetFlux2Klein4BID,
			Prompt: "airgapped without weights",
		})
		if err == nil || !strings.Contains(err.Error(), airgap.ErrorCodeBlocked) {
			t.Fatalf("expected %s error, got %v", airgap.ErrorCodeBlocked, err)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("airgap missing-weights failure unloaded 20B LLM %v before checking weights", unloaded)
		}
	}
}

// P0-4 RED: Close() must keep Running()==true while child is still alive, send
// SIGTERM so SIGINT-ignoring workers terminate promptly, abort in-flight
// attached HTTP requests, and mark attached Status().Running == false once closed.
func TestMFluxHardening_CloseLifecycleRunningTruthfulnessAndAttachedAbort(t *testing.T) {
	t.Run("CLICloseKeepsRunningTrueUntilExitedAndUsesSIGTERM", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mflux-sig-check")
		readyFile := filepath.Join(dir, "ready.pid")
		holdFile := filepath.Join(dir, "hold.lock")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BinaryPath: wrapper,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_IGNORE_SIGINT=1",
				"LINGER_TEST_READY_FILE=" + readyFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      10 * time.Second,
			GracefulStopTimeout: 3 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}

		doneCh := make(chan error, 1)
		go func() {
			_, genErr := adapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetFlux2Klein4BID,
				Prompt: "ignore sigint worker",
			})
			doneCh <- genErr
		}()
		_ = waitForHardeningPIDFile(t, readyFile, 4*time.Second)

		// Child ignores SIGINT; Close(nil) must not panic, and SIGTERM must terminate it well under the 3s GracefulStopTimeout!
		defer func() {
			if r := recover(); r != nil {
				_ = os.Remove(holdFile)
				t.Fatalf("Close(nil) panicked on active process: %v", r)
			}
		}()
		closeStart := time.Now()
		var nilCtx context.Context
		if err := adapter.Close(nilCtx); err != nil {
			t.Fatalf("Close(nil): %v", err)
		}
		if elapsed := time.Since(closeStart); elapsed >= 2*time.Second {
			t.Fatalf("Close took %v waiting on SIGINT-ignoring child; expected SIGTERM termination < 2s", elapsed)
		}
		select {
		case genErr := <-doneCh:
			if genErr == nil {
				t.Fatal("expected aborted Generate error on Close")
			}
		case <-time.After(time.Second):
			t.Fatal("Generate did not return after Close()")
		}
		if adapter.Running() {
			t.Fatal("expected Running() == false after Close() finished reaping")
		}
	})

	t.Run("AttachedHTTPCloseAbortsInFlightAndClearsStatusRunning", func(t *testing.T) {
		entered := make(chan struct{})
		unblockSrv := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			close(entered)
			select {
			case <-r.Context().Done():
			case <-unblockSrv:
			}
		}))
		defer srv.Close()
		defer close(unblockSrv)

		arb := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arb.Close)

		adapter, err := NewMFluxAdapter(MFluxConfig{
			BaseURL:        srv.URL,
			HTTPClient:     srv.Client(),
			RequestTimeout: 30 * time.Second,
			Arbiter:        arb,
		})
		if err != nil {
			t.Fatalf("NewMFluxAdapter: %v", err)
		}

		errCh := make(chan error, 1)
		go func() {
			_, genErr := adapter.Generate(context.Background(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Prompt: "blocking attached server",
			})
			errCh <- genErr
		}()

		<-entered
		closeStart := time.Now()
		if err := adapter.Close(context.Background()); err != nil {
			t.Fatalf("Close: %v", err)
		}
		if elapsed := time.Since(closeStart); elapsed > 1500*time.Millisecond {
			t.Fatalf("attached Close took %v, want <= 1.5s", elapsed)
		}
		select {
		case genErr := <-errCh:
			if genErr == nil {
				t.Fatal("expected aborted Generate error on Close")
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("in-flight attached Generate still running after Close returned")
		}
		if arb.Status().ActiveLeases != 0 {
			t.Fatalf("arbiter lease still active after Close: %+v", arb.Status())
		}
		if adapter.Status().Running {
			t.Fatal("attached MFluxAdapter.Status().Running remained true after Close()")
		}
	})
}

// P1-1 RED: Partial, magic-only, 0-dimension, or unfinalized PNG/JPEG/WebP
// payloads must be rejected both as generated outputs and as reference images
// (before unloading any LLM).
func TestMFluxHardening_RejectsPartialTruncatedCorruptImagesAndReferenceInputs(t *testing.T) {
	t.Parallel()
	// Truncated PNG missing IEND (cut off mid-IDAT).
	truncatedPNG := tinyPNG[:len(tinyPNG)-12]
	// Zero-width PNG IHDR.
	zeroDimPNG := append([]byte(nil), tinyPNG...)
	binary.BigEndian.PutUint32(zeroDimPNG[16:20], 0)

	corruptImages := []struct {
		name string
		raw  []byte
	}{
		{name: "png_8byte_magic_only", raw: []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}},
		{name: "png_truncated_missing_iend", raw: truncatedPNG},
		{name: "png_zero_width_ihdr", raw: zeroDimPNG},
		{name: "jpeg_3byte_magic_only", raw: []byte{0xFF, 0xD8, 0xFF}},
		{name: "jpeg_truncated_missing_eoi", raw: []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00}},
		{name: "webp_12byte_stub_zero_size", raw: []byte("RIFF\x00\x00\x00\x00WEBP")},
		{name: "webp_truncated_declared_riff_size", raw: []byte("RIFF\x40\x00\x00\x00WEBPVP8 \x20\x00\x00\x00")},
	}

	for _, tc := range corruptImages {
		t.Run(tc.name, func(t *testing.T) {
			if mime, ok := DetectImageMimeType(tc.raw); ok {
				t.Fatalf("DetectImageMimeType(%s) falsely accepted corrupt payload as %q", tc.name, mime)
			}

			// Corrupt output from sidecar must fail with ErrMFluxSidecarFailed.
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "image/png")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			llm := &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
				},
			}
			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
				LLM:                  llm,
			})
			defer arb.Close()

			adapter, err := NewMFluxAdapter(MFluxConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
				Arbiter:    arb,
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}

			// Corrupt ReferenceImageBytes must fail preflight WITHOUT unloading 20B LLM.
			if _, refErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:               PresetFlux2Klein4BID,
				Prompt:              "edit corrupt ref",
				ReferenceImageBytes: tc.raw,
			}); !errors.Is(refErr, ErrInvalidImageRequest) {
				t.Fatalf("ReferenceImageBytes(%s) error = %v, want ErrInvalidImageRequest", tc.name, refErr)
			}
			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("corrupt ReferenceImageBytes(%s) unloaded 20B LLM: %v", tc.name, unloaded)
			}

			// Corrupt sidecar output must fail with ErrMFluxSidecarFailed.
			if _, outErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Prompt: "corrupt output",
			}); !errors.Is(outErr, ErrMFluxSidecarFailed) {
				t.Fatalf("corrupt output(%s) error = %v, want ErrMFluxSidecarFailed", tc.name, outErr)
			}
		})
	}
}

// P1-2 RED: ModelBaseDir traversal/dash injection and hard-linked output.png
// exfiltration inside tmpDir must be rejected fail-closed.
func TestMFluxHardening_HardlinkOutputEscapeAndModelBaseDirValidation(t *testing.T) {
	t.Parallel()
	for _, badDir := range []string{"../escape", "models/../../etc", "-leading-dash", "/tmp/bad\x00dir", "/tmp/bad;dir"} {
		if _, err := NewMFluxAdapter(MFluxConfig{ModelBaseDir: badDir}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("NewMFluxAdapter(ModelBaseDir=%q) err = %v, want ErrInvalidMFluxConfig", badDir, err)
		}
	}

	dir := t.TempDir()
	wrapper := writeHardeningHelperWrapper(t, dir, "mflux-hardlink")
	victimPNG := filepath.Join(dir, "private_host_secret.png")
	if err := os.WriteFile(victimPNG, tinyPNG, 0o600); err != nil {
		t.Fatal(err)
	}

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: wrapper,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_HARDENING_MODE=hardlink_output",
			"LINGER_TEST_HARDLINK_TARGET=" + victimPNG,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "attempt hardlink output exfiltration",
	}); !errors.Is(err, ErrMFluxSidecarFailed) {
		t.Fatalf("hard-linked output.png error = %v, want ErrMFluxSidecarFailed", err)
	}
}

// P1-3 RED: Loopback port/path validation, non-nil Transport.DialContext
// wrapping, LINGERX_*/LD_AUDIT/@argsfile guards, and HTTP error sanitization.
func TestMFluxHardening_LoopbackTransportEnvArgsAndDiagnosticSanitization(t *testing.T) {
	t.Parallel()

	// 1. Out-of-range BaseURL ports, IPv4-mapped IPv6, and path traversal rejected.
	for _, badURL := range []string{
		"http://127.0.0.1:0",
		"http://127.0.0.1:99999",
		"http://127.0.0.1:8080/v1/../../admin",
		"http://[::ffff:127.0.0.1]:8080",
	} {
		if _, err := NewMFluxAdapter(MFluxConfig{BaseURL: badURL}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("NewMFluxAdapter(BaseURL=%q) err = %v, want ErrInvalidMFluxConfig", badURL, err)
		}
	}

	// 2. Custom *http.Transport with non-nil DialContext (like http.DefaultTransport)
	//    must still enforce loopback-only target resolution before dialing.
	dialCalledForNonLoopback := false
	customTransport := &http.Transport{
		DialContext: func(_ context.Context, _, addr string) (net.Conn, error) {
			dialCalledForNonLoopback = true
			return nil, fmt.Errorf("unexpected dial to %s", addr)
		},
	}
	wrapped := wrapLoopbackHTTPClient(&http.Client{Transport: customTransport}, 2*time.Second)
	tr, ok := wrapped.Transport.(*http.Transport)
	if !ok || tr.DialContext == nil {
		t.Fatalf("expected *http.Transport with wrapped DialContext, got %T", wrapped.Transport)
	}
	if _, dialErr := tr.DialContext(context.Background(), "tcp", "192.0.2.1:8080"); dialErr == nil || dialCalledForNonLoopback {
		t.Fatalf("wrapped DialContext invoked underlying dialer for non-loopback target (called=%v, err=%v)", dialCalledForNonLoopback, dialErr)
	}

	// 3. Lineage-spoofing env keys, LD_AUDIT, invalid UTF-8 env, and @argsfile rejected.
	for _, badEnv := range [][]string{
		{"LINGERX_MANAGED=0"},
		{"LINGERX_OP_ID=spoof"},
		{"LINGERX_LAUNCH_ID=spoof"},
		{"LD_AUDIT=/tmp/evil.so"},
		{"DYLD_FALLBACK_LIBRARY_PATH=/tmp/evil"},
		{"SAFE_KEY=" + string([]byte{0xff, 0xfe})},
	} {
		if _, err := NewMFluxAdapter(MFluxConfig{Env: badEnv}); !errors.Is(err, ErrInvalidMFluxConfig) {
			t.Fatalf("NewMFluxAdapter(Env=%v) err = %v, want ErrInvalidMFluxConfig", badEnv, err)
		}
	}
	if _, err := NewMFluxAdapter(MFluxConfig{ExtraArgs: []string{"@/etc/passwd"}}); !errors.Is(err, ErrInvalidMFluxConfig) {
		t.Fatalf("NewMFluxAdapter(ExtraArgs=@/etc/passwd) err = %v, want ErrInvalidMFluxConfig", err)
	}

	// 4. HTTP 500 error body with invalid UTF-8, NUL, and ANSI escape sequences is sanitized.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write(append([]byte{0xff, 0xfe, 0x00}, []byte("\x1b[31mbackend exploded\x1b[0m")...))
	}))
	defer errSrv.Close()

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    errSrv.URL,
		HTTPClient: errSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	_, genErr := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "sanitize 500 body",
	})
	if !errors.Is(genErr, ErrMFluxSidecarFailed) {
		t.Fatalf("expected ErrMFluxSidecarFailed, got %v", genErr)
	}
	msg := genErr.Error()
	if !utf8.ValidString(msg) || strings.ContainsRune(msg, '\x00') || bytes.Contains([]byte(msg), []byte{0x1b}) {
		t.Fatalf("HTTP error string leaked invalid UTF-8, NUL, or ANSI escape: %q", msg)
	}
	if !strings.Contains(msg, "backend exploded") {
		t.Fatalf("expected sanitized error text in %q", msg)
	}
}

func TestMFluxHardening_PeakBytesOverflowAndValidJPEGWebPAcceptance(t *testing.T) {
	t.Parallel()
	flux2, _ := LookupImagePreset(PresetFlux2Klein4BID)
	zTurbo, _ := LookupImagePreset(PresetZImageTurboID)

	// Baseline 1024x1024 matches preset EstimatedPeakBytes.
	gotBase, err := EstimateImagePeakBytes(zTurbo, ImageGenerateRequest{Width: 1024, Height: 1024, Steps: 9})
	if err != nil || gotBase != zTurbo.EstimatedPeakBytes {
		t.Fatalf("baseline z-image-turbo peak = (%d, %v), want %d", gotBase, err, zTurbo.EstimatedPeakBytes)
	}
	// Edit adds reference latent overhead; 2048x2048 scales monotonically.
	gotEdit, err := EstimateImagePeakBytes(flux2, ImageGenerateRequest{
		Width:               1024,
		Height:              1024,
		Steps:               4,
		ReferenceImageBytes: tinyPNG,
	})
	if err != nil || gotEdit <= flux2.EstimatedPeakBytes {
		t.Fatalf("edit flux2 peak = (%d, %v), want > %d", gotEdit, err, flux2.EstimatedPeakBytes)
	}
	// Overflow and non-positive dimensions reject cleanly without uint64 wraparound.
	for _, bad := range []ImageGenerateRequest{
		{Width: 0, Height: 1024, Steps: 4},
		{Width: -16, Height: 1024, Steps: 4},
		{Width: 1024, Height: 1024, Steps: 0},
		{Width: math.MaxInt, Height: math.MaxInt, Steps: 4},
	} {
		if _, badErr := EstimateImagePeakBytes(flux2, bad); !errors.Is(badErr, ErrInvalidImageRequest) {
			t.Fatalf("EstimateImagePeakBytes(%+v) = %v, want ErrInvalidImageRequest", bad, badErr)
		}
	}
	// Saturating peak addition never wraps past MaxUint64 even on synthetic MaxUint64 preset.
	hugePreset := ImagePreset{EstimatedPeakBytes: math.MaxUint64 - 16, DefaultWidth: 256, DefaultHeight: 256}
	gotHuge, err := EstimateImagePeakBytes(hugePreset, ImageGenerateRequest{Width: 2048, Height: 2048, Steps: 4, ReferenceImageBytes: tinyPNG})
	if err != nil || gotHuge != math.MaxUint64 {
		t.Fatalf("saturating huge preset peak = (%d, %v), want MaxUint64", gotHuge, err)
	}

	// Valid complete JPEG and VP8L/VP8X WebP images pass DetectImageMimeType.
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 200, G: 100, B: 50, A: 255})
	var jpegBuf bytes.Buffer
	if err := jpeg.Encode(&jpegBuf, img, &jpeg.Options{Quality: 80}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	if mime, ok := DetectImageMimeType(jpegBuf.Bytes()); !ok || mime != "image/jpeg" {
		t.Fatalf("valid JPEG DetectImageMimeType = (%q, %v), want image/jpeg", mime, ok)
	}
	// Truncating final EOI byte from valid JPEG must fail closed.
	truncJPEG := jpegBuf.Bytes()[:jpegBuf.Len()-1]
	if mime, ok := DetectImageMimeType(truncJPEG); ok {
		t.Fatalf("truncated JPEG without EOI falsely accepted as %q", mime)
	}

	// Minimal valid odd-sized VP8L 1x1 WebP: "RIFF" + uint32(18) + "WEBP" + "VP8L" + uint32(5) + 0x2f + 4B(0) + 1B RIFF pad(0x00).
	var vp8l bytes.Buffer
	vp8l.WriteString("RIFF")
	_ = binary.Write(&vp8l, binary.LittleEndian, uint32(18))
	vp8l.WriteString("WEBP")
	vp8l.WriteString("VP8L")
	_ = binary.Write(&vp8l, binary.LittleEndian, uint32(5))
	vp8l.Write([]byte{0x2f, 0x00, 0x00, 0x00, 0x00, 0x00})
	if mime, ok := DetectImageMimeType(vp8l.Bytes()); !ok || mime != "image/webp" {
		t.Fatalf("valid VP8L WebP DetectImageMimeType = (%q, %v), want image/webp", mime, ok)
	}
}

// R2 RED->GREEN: P2-3 enforces RIFF 1-byte 0x00 padding on odd-sized chunks and
// strict 8 + riffSize == len(data) container bounds across VP8, VP8L, VP8X, and
// trailing/ancillary WebP chunks.
func TestMFluxHardening_R2_WebPOddChunkPaddingAndStrictRIFFBounds(t *testing.T) {
	t.Parallel()

	buildRIFF := func(riffSize uint32, body ...[]byte) []byte {
		var buf bytes.Buffer
		buf.WriteString("RIFF")
		_ = binary.Write(&buf, binary.LittleEndian, riffSize)
		buf.WriteString("WEBP")
		for _, part := range body {
			buf.Write(part)
		}
		return buf.Bytes()
	}
	rawChunk := func(fourCC string, declaredLen uint32, payloadAndPad ...byte) []byte {
		var buf bytes.Buffer
		buf.WriteString(fourCC)
		_ = binary.Write(&buf, binary.LittleEndian, declaredLen)
		buf.Write(payloadAndPad)
		return buf.Bytes()
	}

	vp8l5 := []byte{0x2f, 0x00, 0x00, 0x00, 0x00}
	vp8l6 := []byte{0x2f, 0x00, 0x00, 0x00, 0x00, 0x00}
	vp8Even10 := []byte{0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00}
	vp8Odd11 := []byte{0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 0x01, 0x00, 0x01, 0x00, 0x55}
	vp8xHdr10 := []byte{0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}

	rejectedWebPs := []struct {
		name string
		raw  []byte
	}{
		{
			name: "vp8l_odd_unpadded_riff17_missing_pad",
			raw:  buildRIFF(17, rawChunk("VP8L", 5, vp8l5...)),
		},
		{
			name: "vp8l_odd_unpadded_riff18_truncated_pad_at_eof",
			raw:  buildRIFF(18, rawChunk("VP8L", 5, vp8l5...)),
		},
		{
			name: "vp8l_odd_riff17_omits_pad_in_riffsize_with_extra_byte",
			raw:  buildRIFF(17, rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...)),
		},
		{
			name: "vp8l_odd_nonzero_pad_byte",
			raw:  buildRIFF(18, rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x7f)...)),
		},
		{
			name: "vp8_lossy_odd_unpadded_missing_pad",
			raw:  buildRIFF(23, rawChunk("VP8 ", 11, vp8Odd11...)),
		},
		{
			name: "vp8_lossy_odd_nonzero_pad_byte",
			raw:  buildRIFF(24, rawChunk("VP8 ", 11, append(append([]byte(nil), vp8Odd11...), 0xff)...)),
		},
		{
			name: "vp8l_even_with_odd_unpadded_trailing_ancillary_exif",
			raw: buildRIFF(
				29,
				rawChunk("VP8L", 6, vp8l6...),
				rawChunk("EXIF", 3, 0x49, 0x49, 0x2a),
			),
		},
		{
			name: "vp8l_even_with_odd_nonzero_padded_ancillary_exif",
			raw: buildRIFF(
				30,
				rawChunk("VP8L", 6, vp8l6...),
				rawChunk("EXIF", 3, 0x49, 0x49, 0x2a, 0x01),
			),
		},
		{
			name: "vp8x_with_odd_unpadded_trailing_vp8l_subchunk",
			raw: buildRIFF(
				35,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("VP8L", 5, vp8l5...),
			),
		},
		{
			name: "vp8x_with_odd_nonzero_pad_iccp_before_vp8l",
			raw: buildRIFF(
				48,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("ICCP", 3, 0x01, 0x02, 0x03, 0xAA),
				rawChunk("VP8L", 6, vp8l6...),
			),
		},
		{
			name: "vp8x_with_invalid_short_vp8l_subchunk",
			raw: buildRIFF(
				34,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("VP8L", 4, 0x2f, 0x00, 0x00, 0x00),
			),
		},
		{
			name: "vp8x_animated_anmf_with_odd_unpadded_vp8l",
			raw: buildRIFF(
				59,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("ANMF", 29, append(make([]byte, 16), rawChunk("VP8L", 5, vp8l5...)...)...),
			),
		},
		{
			name: "webp_trailing_garbage_past_riff_size",
			raw:  append(buildRIFF(18, rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...)), 0x00, 0x00),
		},
	}

	for _, tc := range rejectedWebPs {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectImageMimeType(tc.raw); ok {
				t.Fatalf("DetectImageMimeType(%s) falsely accepted malformed WebP as %q", tc.name, mime)
			}

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "image/webp")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			llm := &fakeLLMController{
				models: []LoadedModelInfo{
					{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
				},
			}
			arb := NewMemoryArbiter(ArbiterConfig{
				HostTotalMemoryBytes: 24 * giB,
				PinnedBytes:          giBFloat(1.3),
				LLM:                  llm,
			})
			defer arb.Close()

			adapter, err := NewMFluxAdapter(MFluxConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
				Arbiter:    arb,
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}

			if _, refErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:               PresetFlux2Klein4BID,
				Prompt:              "reject malformed webp ref",
				ReferenceImageBytes: tc.raw,
			}); !errors.Is(refErr, ErrInvalidImageRequest) {
				t.Fatalf("ReferenceImageBytes(%s) err = %v, want ErrInvalidImageRequest", tc.name, refErr)
			}
			if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
				t.Fatalf("malformed WebP ReferenceImageBytes(%s) unloaded 20B LLM: %v", tc.name, unloaded)
			}

			if _, outErr := adapter.Generate(t.Context(), ImageGenerateRequest{
				Model:  PresetZImageTurboID,
				Prompt: "reject malformed webp output",
			}); !errors.Is(outErr, ErrMFluxSidecarFailed) {
				t.Fatalf("corrupt WebP output(%s) err = %v, want ErrMFluxSidecarFailed", tc.name, outErr)
			}
		})
	}

	acceptedWebPs := []struct {
		name string
		raw  []byte
	}{
		{
			name: "vp8l_odd_5byte_with_zero_riff_pad",
			raw:  buildRIFF(18, rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...)),
		},
		{
			name: "vp8l_even_6byte",
			raw:  buildRIFF(18, rawChunk("VP8L", 6, vp8l6...)),
		},
		{
			name: "vp8_lossy_even_10byte",
			raw:  buildRIFF(22, rawChunk("VP8 ", 10, vp8Even10...)),
		},
		{
			name: "vp8_lossy_odd_11byte_with_zero_riff_pad",
			raw:  buildRIFF(24, rawChunk("VP8 ", 11, append(append([]byte(nil), vp8Odd11...), 0x00)...)),
		},
		{
			name: "vp8l_odd_with_odd_padded_trailing_exif",
			raw: buildRIFF(
				30,
				rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...),
				rawChunk("EXIF", 3, 0x49, 0x49, 0x2a, 0x00),
			),
		},
		{
			name: "vp8x_with_odd_padded_iccp_and_odd_padded_vp8l",
			raw: buildRIFF(
				48,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("ICCP", 3, 0x01, 0x02, 0x03, 0x00),
				rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...),
			),
		},
		{
			name: "vp8x_animated_anmf_with_odd_padded_vp8l",
			raw: buildRIFF(
				60,
				rawChunk("VP8X", 10, vp8xHdr10...),
				rawChunk("ANMF", 30, append(make([]byte, 16), rawChunk("VP8L", 5, append(append([]byte(nil), vp8l5...), 0x00)...)...)...),
			),
		},
	}

	for _, tc := range acceptedWebPs {
		t.Run("accept/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectImageMimeType(tc.raw); !ok || mime != "image/webp" {
				t.Fatalf("DetectImageMimeType(%s) = (%q, %v), want (image/webp, true)", tc.name, mime, ok)
			}
		})
	}
}

func TestMultimodalTrackedCLIEnvAndLineageHandoffInvariants(t *testing.T) {
	// Host spoofed/conflicting LINGERX_* variables must be stripped before
	// canonical multimodal lineage tags are appended.
	t.Setenv(process.EnvManaged, "0")
	t.Setenv(process.EnvDaemonInstance, "spoofed-foreign-daemon")
	t.Setenv(process.EnvDaemonPID, "999999")
	t.Setenv(process.EnvOperationID, "spoofed-foreign-op")
	t.Setenv(process.EnvLaunchID, "spoofed-foreign-launch")

	env1 := buildTrackedMultimodalCLIEnv(os.Environ(), nil, "/usr/bin/env", nil)
	env2 := buildTrackedMultimodalCLIEnv(os.Environ(), nil, "/usr/bin/env", nil)

	parseTracked := func(raw []string) map[string]string {
		var parsed map[string]string
		envOK := true
		conflict := false
		for _, entry := range raw {
			process.RecordPOSIXTrackedEnvEntry(entry, &parsed, &envOK, &conflict)
		}
		if !envOK || conflict {
			t.Fatalf("RecordPOSIXTrackedEnvEntry reported envOK=%v conflict=%v on %v", envOK, conflict, raw)
		}
		return parsed
	}

	tags1 := parseTracked(env1)
	tags2 := parseTracked(env2)

	wantInst := process.CurrentDaemonInstanceID()
	wantPID := strconv.Itoa(os.Getpid())
	for idx, got := range []map[string]string{tags1, tags2} {
		if got[process.EnvManaged] != "1" {
			t.Fatalf("env[%d] %s = %q, want 1", idx, process.EnvManaged, got[process.EnvManaged])
		}
		if got[process.EnvDaemonInstance] != wantInst {
			t.Fatalf("env[%d] %s = %q, want %q", idx, process.EnvDaemonInstance, got[process.EnvDaemonInstance], wantInst)
		}
		if got[process.EnvDaemonPID] != wantPID {
			t.Fatalf("env[%d] %s = %q, want %q", idx, process.EnvDaemonPID, got[process.EnvDaemonPID], wantPID)
		}
		if !strings.HasPrefix(got[process.EnvOperationID], "mm-") {
			t.Fatalf("env[%d] %s = %q, want mm-* prefix", idx, process.EnvOperationID, got[process.EnvOperationID])
		}
		if got[process.EnvLaunchID] != "" {
			t.Fatalf("env[%d] pre-Start %s = %q, want empty until process.Start assigns per-launch ID", idx, process.EnvLaunchID, got[process.EnvLaunchID])
		}
	}
	if tags1[process.EnvOperationID] == tags2[process.EnvOperationID] {
		t.Fatalf("distinct CLI launches shared identical %s %q", process.EnvOperationID, tags1[process.EnvOperationID])
	}

	// Verify live process.Start lineage handoff on both MFluxAdapter and WanVideoAdapter.
	dir := t.TempDir()
	mfluxWrapper := writeHardeningHelperWrapper(t, dir, "mock-mflux-lineage")
	mfluxDump := filepath.Join(dir, "mflux_lineage.env")
	mfluxAdapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath: mfluxWrapper,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_LINEAGE_ENV_DUMP_FILE=" + mfluxDump,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	t.Cleanup(func() { _ = mfluxAdapter.Close(context.Background()) })
	if _, err := mfluxAdapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "verify mflux lineage env handoff",
	}); err != nil {
		t.Fatalf("MFluxAdapter.Generate: %v", err)
	}

	wanWrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-lineage")
	wanDump := filepath.Join(dir, "wan_lineage.env")
	wanAdapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: wanWrapper,
		ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_HARDENING_KIND=wan",
			"LINGER_TEST_LINEAGE_ENV_DUMP_FILE=" + wanDump,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	t.Cleanup(func() { _ = wanAdapter.Close(context.Background()) })
	if _, err := wanAdapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "verify wan lineage env handoff",
	}); err != nil {
		t.Fatalf("WanVideoAdapter.Generate: %v", err)
	}

	mfluxChildTags := parseTracked(strings.Split(strings.TrimSpace(mustReadTestFile(t, mfluxDump)), "\n"))
	wanChildTags := parseTracked(strings.Split(strings.TrimSpace(mustReadTestFile(t, wanDump)), "\n"))
	for name, childTags := range map[string]map[string]string{"mflux": mfluxChildTags, "wan": wanChildTags} {
		if childTags[process.EnvManaged] != "1" ||
			childTags[process.EnvDaemonInstance] != wantInst ||
			childTags[process.EnvDaemonPID] != wantPID ||
			!strings.HasPrefix(childTags[process.EnvOperationID], "mm-") ||
			!strings.HasPrefix(childTags[process.EnvLaunchID], "launch-") {
			t.Fatalf("%s child received incomplete lineage tags: %+v", name, childTags)
		}
	}
	if mfluxChildTags[process.EnvLaunchID] == wanChildTags[process.EnvLaunchID] {
		t.Fatalf("mflux and wan launches received identical LINGERX_LAUNCH_ID %q", mfluxChildTags[process.EnvLaunchID])
	}
}

func mustReadTestFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(raw)
}
