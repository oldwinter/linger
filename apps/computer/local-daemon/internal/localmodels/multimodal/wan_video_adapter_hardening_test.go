package multimodal

import (
	"bytes"
	"context"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// P0-1 RED: WanVideoAdapter must reap detached setsid() grandchildren holding
// stdout/stderr pipes BEFORE releasing ExclusiveLease, without deadlocking on
// cancel or stalling to 10-minute RequestTimeout on early exit.
func TestWanHardening_DetachedSetsidGrandchildPipeHoldReapedBeforeExclusiveLeaseRelease(t *testing.T) {
	t.Run("CancelReapsSetsidPipeHolderBeforeExclusiveLeaseRelease", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mock-wan")
		pidFile := filepath.Join(dir, "wan_setsid_holder.pid")
		holdFile := filepath.Join(dir, "wan_hold.lock")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		arbiter := NewMemoryArbiter(ArbiterConfig{
			HostTotalMemoryBytes: 24 * giB,
			PinnedBytes:          giBFloat(1.3),
		})
		t.Cleanup(arbiter.Close)

		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_HARDENING_MODE=hang_after_setsid",
				"LINGER_TEST_SETSID_PIPE_HOLDER_PID=" + pidFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      10 * time.Second,
			GracefulStopTimeout: 200 * time.Millisecond,
			Arbiter:             arbiter,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		errCh := make(chan error, 1)
		go func() {
			_, genErr := adapter.Generate(ctx, VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "cancel wan setsid pipe holder",
			})
			errCh <- genErr
		}()

		grandchildPID := waitForHardeningPIDFile(t, pidFile, 4*time.Second)
		cancel()

		select {
		case genErr := <-errCh:
			if !errors.Is(genErr, context.Canceled) {
				t.Fatalf("Generate error = %v, want context.Canceled", genErr)
			}
		case <-time.After(1800 * time.Millisecond):
			_ = os.Remove(holdFile)
			drainErr := <-errCh
			t.Fatalf("WanVideoAdapter.Generate deadlocked >1.8s holding ExclusiveLease after cancel with setsid pipe holder (err=%v)", drainErr)
		}

		if status := arbiter.Status(); status.ActiveLeases != 0 || status.ExclusiveActive {
			t.Fatalf("ExclusiveLease leaked after cancel: %+v", status)
		}
		if supportsProcessAliveProbe && processAlive(grandchildPID) {
			_ = os.Remove(holdFile)
			t.Fatalf("detached setsid grandchild pid %d survived WanVideoAdapter cancel & ExclusiveLease release", grandchildPID)
		}
	})

	t.Run("EarlyExitWithInheritedPipeGrandchildCompletesWithinWaitDelay", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "mock-wan-early")
		pidFile := filepath.Join(dir, "wan_early_holder.pid")
		holdFile := filepath.Join(dir, "wan_early_hold.lock")
		if err := os.WriteFile(holdFile, []byte("1"), 0o600); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Remove(holdFile) })

		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wrapper,
			ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
				"LINGER_TEST_HARDENING_MODE=early_exit_with_pipe_holder",
				"LINGER_TEST_SETSID_PIPE_HOLDER_PID=" + pidFile,
				"LINGER_TEST_HOLD_FILE=" + holdFile,
			}),
			RequestTimeout:      4000 * time.Millisecond,
			GracefulStopTimeout: 200 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		t.Cleanup(func() { _ = adapter.Close(context.Background()) })

		start := time.Now()
		res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "wan early exit with background pipe child",
		})
		elapsed := time.Since(start)
		if genErr != nil {
			t.Fatalf("Generate error = %v (elapsed=%v), want nil", genErr, elapsed)
		}
		if res.SizeBytes != len(tinyMP4) || elapsed > 3500*time.Millisecond {
			t.Fatalf("unexpected result size=%d elapsed=%v (want <= 3.5s, far below 10s grandchild sleep)", res.SizeBytes, elapsed)
		}
		grandchildPID := waitForHardeningPIDFile(t, pidFile, time.Second)
		if supportsProcessAliveProbe && processAlive(grandchildPID) {
			_ = os.Remove(holdFile)
			t.Fatalf("detached setsid grandchild pid %d survived WanVideoAdapter completion", grandchildPID)
		}
	})
}

// P0-2 RED: 1280x720 @ 121 frames (5.7x baseline 832x480@49f spatio-temporal
// volume) must scale ExclusiveLease peak memory reservation above 10.5 GiB
// without integer overflow on extreme inputs.
func TestWanHardening_720p121FramePeakMemoryScalingAndOverflowSafety(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(tinyMP4)
	}))
	defer srv.Close()

	// SafeBudget 15.5 GiB with 5.0 GiB non-evictable pinned -> 10.5 GiB headroom.
	// Default 832x480@49f (6.5 GiB) fits; 1280x720@121f (5.7x volume -> ~12+ GiB) must refuse with ErrExceedsMemoryBudget!
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		SafeBudgetBytes:      Default24GBSafeBudgetBytes,
		PinnedBytes:          5 * giB,
	})
	t.Cleanup(arbiter.Close)

	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}

	// Default 832x480 @ 3s/16fps (49 frames, 6.5 GiB) fits within 10.5 GiB headroom.
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "default 480p clip",
	}); err != nil {
		t.Fatalf("default 832x480@49f Generate: %v", err)
	}

	// Maximum 1280x720 @ 5s/24fps (121 frames = 5.7x pixel-frame volume) exceeds 10.5 GiB headroom.
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:           PresetWan21T2V13BID,
		Prompt:          "max 720p 121-frame clip",
		Width:           1280,
		Height:          720,
		FPS:             24,
		DurationSeconds: 5,
		NumFrames:       121,
	}); !errors.Is(err, ErrExceedsMemoryBudget) {
		t.Fatalf("1280x720@121f Generate error = %v, want ErrExceedsMemoryBudget (flat 6.5 GiB underestimated 5.7x 3D DiT/VAE volume)", err)
	}

	// Extreme negative/overflow dimensions, frames, fps, duration, steps fail closed with ErrInvalidVideoRequest.
	for _, badReq := range []VideoGenerateRequest{
		{Prompt: "x", Width: -832},
		{Prompt: "x", Height: math.MinInt},
		{Prompt: "x", Width: math.MaxInt, Height: math.MaxInt},
		{Prompt: "x", FPS: -16},
		{Prompt: "x", DurationSeconds: math.MaxInt},
		{Prompt: "x", NumFrames: math.MinInt},
		{Prompt: "x", NumFrames: math.MaxInt},
		{Prompt: "x", Steps: -1},
	} {
		if _, badErr := adapter.Generate(t.Context(), badReq); !errors.Is(badErr, ErrInvalidVideoRequest) {
			t.Fatalf("Generate(%+v) error = %v, want ErrInvalidVideoRequest", badReq, badErr)
		}
	}
}

// P0-3 RED: Closed adapter, airgapped missing local weights, non-executable
// BinaryPath, and nil contexts must fail in Preflight/Generate BEFORE
// AcquireExclusive unloads resident LLMs, and Close(nil) must not panic.
func TestWanHardening_PreLeasePreflightAndNilContextSafety(t *testing.T) {
	new9BArbiter := func() (*MemoryArbiter, *fakeLLMController) {
		llm := &fakeLLMController{
			models: []LoadedModelInfo{
				{ID: "Qwen3.5-9B-oQ4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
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

	// 1. Closed adapter rejects Preflight and Generate without unloading 9B LLM.
	{
		arb, llm := new9BArbiter()
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "wan-closed-check")
		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wrapper,
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		var nilCtx context.Context
		if err := adapter.Close(nilCtx); err != nil {
			t.Fatalf("Close(nil): %v", err)
		}
		if _, _, err := adapter.Preflight(VideoGenerateRequest{Prompt: "closed preflight"}); err == nil {
			t.Fatal("expected Preflight error on closed WanVideoAdapter")
		}
		if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{Prompt: "closed generate"}); err == nil {
			t.Fatal("expected Generate error on closed WanVideoAdapter")
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("closed WanVideoAdapter unloaded 9B LLM %v", unloaded)
		}
	}

	// 2. Non-executable regular file as BinaryPath reports Installed()==false and does not unload 9B LLM.
	if runtime.GOOS != "windows" {
		arb, llm := new9BArbiter()
		nonExec := filepath.Join(t.TempDir(), "not-executable-wan")
		if err := os.WriteFile(nonExec, []byte("plain text"), 0o600); err != nil {
			t.Fatal(err)
		}
		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: nonExec,
			Arbiter:    arb,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		if adapter.Installed() {
			t.Fatal("Installed() returned true for 0600 non-executable Wan BinaryPath")
		}
		if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "non-exec binary",
		}); !errors.Is(err, ErrWanVideoNotInstalled) {
			t.Fatalf("Generate error = %v, want ErrWanVideoNotInstalled", err)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("non-executable BinaryPath unloaded 9B LLM %v", unloaded)
		}
	}

	// 3. Airgap enabled without local weights fails Preflight & Generate BEFORE unloading 9B LLM.
	{
		airgap.SetStateFilePath("")
		_, _ = airgap.SetEnabled(true, "test", false)
		t.Cleanup(func() {
			_, _ = airgap.SetEnabled(false, "test", false)
		})

		arb, llm := new9BArbiter()
		dir := t.TempDir()
		wrapper := writeHardeningHelperWrapper(t, dir, "wan-airgap-check")
		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath:   wrapper,
			ModelDir:     filepath.Join(dir, "nonexistent-wan-weights"),
			ModelBaseDir: filepath.Join(dir, "empty-base"),
			Arbiter:      arb,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		_, err = adapter.Generate(t.Context(), VideoGenerateRequest{
			Model:  PresetWan21T2V13BID,
			Prompt: "airgapped without local wan weights",
		})
		if err == nil || !strings.Contains(err.Error(), airgap.ErrorCodeBlocked) {
			t.Fatalf("expected %s error, got %v", airgap.ErrorCodeBlocked, err)
		}
		if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
			t.Fatalf("airgap missing-weights failure unloaded 9B LLM %v before checking weights", unloaded)
		}
	}
}

// P0-4 RED: Attached HTTP Close() must abort in-flight video render (releasing
// ExclusiveLease immediately instead of stalling 10 minutes), mark
// Status().Running == false, and reference-count concurrent inFlight ActiveModel.
func TestWanHardening_CloseAttachedAbortInFlightActiveModelAndStatus(t *testing.T) {
	t.Run("AttachedHTTPCloseAbortsInFlightAndReleasesExclusiveLease", func(t *testing.T) {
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

		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BaseURL:        srv.URL,
			HTTPClient:     srv.Client(),
			RequestTimeout: 10 * time.Minute,
			Arbiter:        arb,
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}

		errCh := make(chan error, 1)
		go func() {
			_, genErr := adapter.Generate(context.Background(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "blocking attached video worker",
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
		if st := arb.Status(); st.ActiveLeases != 0 || st.ExclusiveActive {
			t.Fatalf("ExclusiveLease leaked after Close: %+v", st)
		}
		if adapter.Status().Running {
			t.Fatal("attached WanVideoAdapter.Status().Running remained true after Close()")
		}
	})

	t.Run("ConcurrentAttachedRequestsReferenceCountActiveModel", func(t *testing.T) {
		var mu sync.Mutex
		reqCount := 0
		bothEntered := make(chan struct{})
		releaseFirst := make(chan struct{})
		releaseSecond := make(chan struct{})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			mu.Lock()
			reqCount++
			idx := reqCount
			if reqCount == 2 {
				close(bothEntered)
			}
			mu.Unlock()
			if idx == 1 {
				<-releaseFirst
			} else {
				<-releaseSecond
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(tinyMP4)
		}))
		defer srv.Close()

		adapter, err := NewWanVideoAdapter(WanVideoConfig{
			BaseURL:    srv.URL,
			HTTPClient: srv.Client(),
		})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}

		done := make(chan error, 2)
		go func() {
			_, e := adapter.Generate(t.Context(), VideoGenerateRequest{Prompt: "req 1"})
			done <- e
		}()
		go func() {
			_, e := adapter.Generate(t.Context(), VideoGenerateRequest{Prompt: "req 2"})
			done <- e
		}()

		<-bothEntered
		close(releaseFirst)
		if err := <-done; err != nil {
			close(releaseSecond)
			t.Fatalf("first completed req: %v", err)
		}
		// While second request is still in-flight, ActiveModel must NOT have been wiped!
		if got := adapter.Status().ActiveModel; got != PresetWan21T2V13BID {
			close(releaseSecond)
			drainErr := <-done
			t.Fatalf("Status().ActiveModel = %q while second request still active (req2 err=%v), want %q", got, drainErr, PresetWan21T2V13BID)
		}
		close(releaseSecond)
		if err := <-done; err != nil {
			t.Fatalf("second completed req: %v", err)
		}
		if got := adapter.Status().ActiveModel; got != "" {
			t.Fatalf("Status().ActiveModel = %q after all requests completed, want empty", got)
		}
	})
}

// P1-1 RED: Truncated / unfinalized MP4 (box size > len, ftyp+mdat missing moov,
// empty 8-byte mdat) and 4-byte magic-only / non-WebM EBML stubs must fail closed.
func TestWanHardening_RejectsPartialTruncatedMP4AndWebMOutputs(t *testing.T) {
	t.Parallel()
	ftypOnly24 := []byte{
		0x00, 0x00, 0x00, 0x18,
		'f', 't', 'y', 'p',
		'i', 's', 'o', 'm',
		0x00, 0x00, 0x02, 0x00,
		'i', 's', 'o', 'm', 'm', 'p', '4', '1',
	}
	// Crashed ffmpeg MP4: valid ftyp followed by mdat with 4 bytes payload and NO moov box.
	unfinalizedMP4 := append([]byte(nil), ftypOnly24...)
	unfinalizedMP4 = append(unfinalizedMP4,
		0x00, 0x00, 0x00, 0x0C, 'm', 'd', 'a', 't', 0x01, 0x02, 0x03, 0x04,
	)
	// Truncated MP4: ftyp declares 64 bytes, only 24 bytes present.
	truncatedFtyp := append([]byte(nil), ftypOnly24...)
	truncatedFtyp[3] = 0x40
	// Empty 8-byte size-0 mdat after ftyp + moov.
	emptyMdatMP4 := append([]byte(nil), ftypOnly24...)
	emptyMdatMP4 = append(emptyMdatMP4,
		0x00, 0x00, 0x00, 0x0C, 'm', 'o', 'o', 'v', 0x00, 0x00, 0x00, 0x01,
		0x00, 0x00, 0x00, 0x00, 'm', 'd', 'a', 't',
	)
	// Matroska (not WebM) EBML header: 1A 45 DF A3 + size 0x8B (11) + DocType(42 82) len 8 "matroska" + Segment.
	matroskaStub := []byte{
		0x1A, 0x45, 0xDF, 0xA3, 0x8B,
		0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a',
		0x18, 0x53, 0x80, 0x67, 0x84, 0xEC, 0x82, 0x00, 0x00,
	}

	corruptVideos := []struct {
		name string
		raw  []byte
	}{
		{name: "mp4_12byte_zero_size_ftyp", raw: []byte{0, 0, 0, 0, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}},
		{name: "mp4_truncated_ftyp_box", raw: truncatedFtyp},
		{name: "mp4_unfinalized_mdat_missing_moov", raw: unfinalizedMP4},
		{name: "mp4_empty_size0_mdat", raw: emptyMdatMP4},
		{name: "webm_4byte_ebml_magic_only", raw: []byte{0x1A, 0x45, 0xDF, 0xA3}},
		{name: "webm_truncated_ebml_header", raw: []byte{0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82}},
		{name: "ebml_matroska_not_webm", raw: matroskaStub},
	}

	for _, tc := range corruptVideos {
		t.Run(tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); ok {
				t.Fatalf("DetectVideoMimeType(%s) falsely accepted corrupt video as %q", tc.name, mime)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "video/mp4")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			if _, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "corrupt video test",
			}); !errors.Is(genErr, ErrWanWorkerFailed) {
				t.Fatalf("Generate(%s) error = %v, want ErrWanWorkerFailed", tc.name, genErr)
			}
		})
	}
}

// P1-2 RED: ModelBaseDir traversal/dash injection, symlinked ModelDir, and
// hard-linked output.mp4 exfiltration inside tmpDir must be rejected fail-closed.
func TestWanHardening_HardlinkOutputSymlinkModelDirAndModelBaseDirValidation(t *testing.T) {
	for _, badDir := range []string{"../escape", "models/../../etc", "-leading-dash", "/tmp/bad\x00dir", "/tmp/bad;dir"} {
		if _, err := NewWanVideoAdapter(WanVideoConfig{ModelBaseDir: badDir}); !errors.Is(err, ErrInvalidWanConfig) {
			t.Fatalf("NewWanVideoAdapter(ModelBaseDir=%q) err = %v, want ErrInvalidWanConfig", badDir, err)
		}
	}

	dir := t.TempDir()
	wrapper := writeHardeningHelperWrapper(t, dir, "wan-hardlink")
	victimMP4 := filepath.Join(dir, "private_host_video.mp4")
	if err := os.WriteFile(victimMP4, tinyMP4, 0o600); err != nil {
		t.Fatal(err)
	}

	// Hardlink output exfiltration rejected.
	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: wrapper,
		ModelDir:   filepath.Join(dir, "Wan2.1-T2V-1.3B-MLX"),
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_HARDENING_HELPER=1",
			"LINGER_TEST_HARDENING_KIND=wan",
			"LINGER_TEST_HARDENING_MODE=hardlink_output",
			"LINGER_TEST_HARDLINK_TARGET=" + victimMP4,
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	t.Cleanup(func() { _ = adapter.Close(context.Background()) })

	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "attempt hardlink mp4 exfiltration",
	}); !errors.Is(err, ErrWanWorkerFailed) {
		t.Fatalf("hard-linked output.mp4 error = %v, want ErrWanWorkerFailed", err)
	}

	// Symlinked ModelDir rejected instead of passing symlink target to Python worker.
	outsideTarget := t.TempDir()
	symModelDir := filepath.Join(dir, "symlink-wan-model")
	if symErr := os.Symlink(outsideTarget, symModelDir); symErr == nil {
		symAdapter, err := NewWanVideoAdapter(WanVideoConfig{
			BinaryPath: wrapper,
			ModelDir:   symModelDir,
			Env: withFakeGoRaceSlice([]string{
				"LINGER_TEST_HARDENING_HELPER=1",
				"LINGER_TEST_HARDENING_KIND=wan",
			}),
			RequestTimeout: 5 * time.Second,
		})
		if err == nil {
			t.Cleanup(func() { _ = symAdapter.Close(context.Background()) })
			if _, genErr := symAdapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "symlink model dir",
			}); genErr == nil {
				t.Fatal("expected symlinked ModelDir to be rejected")
			}
		}
	}
}

// P1-3 RED: Attached HTTP WanVideoAdapter must record DeviceTransport activity,
// canonicalize -0.0 guidance (never emitting "--guide-scale -0"), and sanitize
// non-2xx HTTP error bodies.
func TestWanHardening_DeviceTransportNegativeZeroGuidanceAndDiagnostics(t *testing.T) {
	// 1. -0.0 guidance canonicalized to "0", never "-0".
	negZero := math.Copysign(0, -1)
	norm, preset, err := normalizeVideoRequest(VideoGenerateRequest{
		Model:    PresetWan21T2V13BID,
		Prompt:   "calm lake",
		Guidance: &negZero,
	})
	if err != nil {
		t.Fatalf("normalizeVideoRequest(-0.0): %v", err)
	}
	cliArgs := buildWanCLIArgs(preset, norm, "/tmp/wan", "/tmp/out.mp4", nil)
	for i := 0; i+1 < len(cliArgs); i++ {
		if cliArgs[i] == "--guide-scale" && cliArgs[i+1] == "-0" {
			t.Fatalf("buildWanCLIArgs emitted negative-zero flag value '-0': %v", cliArgs)
		}
	}

	// 2. Attached HTTP WanVideoAdapter wraps requests in networkactivity.DeviceTransport.
	networkactivity.Device.Clear("")
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(tinyMP4)
	}))
	defer okSrv.Close()

	okAdapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    okSrv.URL,
		HTTPClient: okSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	if _, err := okAdapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "record networkactivity ledger",
	}); err != nil {
		t.Fatalf("Generate: %v", err)
	}
	events := networkactivity.Device.Snapshot("")
	foundMediaEvent := false
	for _, ev := range events {
		if ev.Source == "media" {
			foundMediaEvent = true
			break
		}
	}
	if !foundMediaEvent {
		t.Fatalf("WanVideoAdapter attached HTTP bypassed networkactivity.DeviceTransport (events=%+v)", events)
	}

	// 3. HTTP 500 error body with invalid UTF-8, NUL, and ANSI escape sequences is sanitized.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write(append([]byte{0xff, 0xfe, 0x00}, []byte("\x1b[31mwan worker crashed\x1b[0m")...))
	}))
	defer errSrv.Close()

	errAdapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    errSrv.URL,
		HTTPClient: errSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	_, genErr := errAdapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "sanitize 500 body",
	})
	if !errors.Is(genErr, ErrWanWorkerFailed) {
		t.Fatalf("expected ErrWanWorkerFailed, got %v", genErr)
	}
	msg := genErr.Error()
	if !utf8.ValidString(msg) || strings.ContainsRune(msg, '\x00') || bytes.Contains([]byte(msg), []byte{0x1b}) {
		t.Fatalf("Wan HTTP error string leaked invalid UTF-8, NUL, or ANSI escape: %q", msg)
	}
}

func TestWanHardening_PeakBytesOverflowValidContainersAndHomeSymlinkGuard(t *testing.T) {
	preset := BuiltinVideoPresets()[0]

	// Baseline 832x480@49f matches preset EstimatedPeakBytes.
	gotBase, err := EstimateVideoPeakBytes(preset, VideoGenerateRequest{
		Width: 832, Height: 480, FPS: 16, DurationSeconds: 3, NumFrames: 49, Steps: 30,
	})
	if err != nil || gotBase != preset.EstimatedPeakBytes {
		t.Fatalf("baseline wan peak = (%d, %v), want %d", gotBase, err, preset.EstimatedPeakBytes)
	}
	// Overflow and non-positive fields fail closed with ErrInvalidVideoRequest.
	for _, bad := range []VideoGenerateRequest{
		{Width: 0, Height: 480, FPS: 16, DurationSeconds: 3, NumFrames: 49, Steps: 30},
		{Width: 832, Height: -16, FPS: 16, DurationSeconds: 3, NumFrames: 49, Steps: 30},
		{Width: math.MaxInt, Height: math.MaxInt, FPS: 16, DurationSeconds: 3, NumFrames: 49, Steps: 30},
		{Width: 1<<31 - 1, Height: 1<<31 - 1, FPS: 24, DurationSeconds: 5, NumFrames: 1<<31 - 1, Steps: 30},
	} {
		if _, badErr := EstimateVideoPeakBytes(preset, bad); !errors.Is(badErr, ErrInvalidVideoRequest) {
			t.Fatalf("EstimateVideoPeakBytes(%+v) = %v, want ErrInvalidVideoRequest", bad, badErr)
		}
	}

	// Valid multi-box MP4 (ftyp + moov + non-empty mdat) and valid WebM (EBML DocType="webm" + Segment) pass.
	validMP4 := append([]byte(nil), tinyMP4...)
	validMP4 = append(validMP4,
		0x00, 0x00, 0x00, 0x0C, 'm', 'o', 'o', 'v', 0x00, 0x00, 0x00, 0x01,
		0x00, 0x00, 0x00, 0x0C, 'm', 'd', 'a', 't', 0xAA, 0xBB, 0xCC, 0xDD,
	)
	if mime, ok := DetectVideoMimeType(validMP4); !ok || mime != "video/mp4" {
		t.Fatalf("valid multi-box MP4 DetectVideoMimeType = (%q, %v), want video/mp4", mime, ok)
	}

	validWebM := []byte{
		0x1A, 0x45, 0xDF, 0xA3, 0x87, // EBML Header (size 7)
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm', // DocType = "webm"
		0x18, 0x53, 0x80, 0x67, 0x8B, // Segment (size 11)
		0x15, 0x49, 0xA9, 0x66, 0x86, // Info (size 6)
		0x2A, 0xD7, 0xB1, 0x82, 0x03, 0xE8, // TimestampScale
	}
	if mime, ok := DetectVideoMimeType(validWebM); !ok || mime != "video/webm" {
		t.Fatalf("valid WebM DetectVideoMimeType = (%q, %v), want video/webm", mime, ok)
	}

	// $HOME/.cache/linger/models symlink escaping $HOME must not be trusted by resolveVerifiedModelDir.
	fakeHome := t.TempDir()
	outsideWeights := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideWeights, "model.safetensors"), []byte("weights"), 0o600); err != nil {
		t.Fatal(err)
	}
	cacheParent := filepath.Join(fakeHome, ".cache", "linger")
	if err := os.MkdirAll(cacheParent, 0o700); err != nil {
		t.Fatal(err)
	}
	if symErr := os.Symlink(outsideWeights, filepath.Join(cacheParent, "models")); symErr == nil {
		t.Setenv("HOME", fakeHome)
		t.Setenv("USERPROFILE", fakeHome)
		adapter, err := NewWanVideoAdapter(WanVideoConfig{})
		if err != nil {
			t.Fatalf("NewWanVideoAdapter: %v", err)
		}
		gotDir, err := adapter.resolveVerifiedModelDir(preset)
		if err != nil || gotDir != preset.UpstreamModel {
			t.Fatalf("resolveVerifiedModelDir trusted symlinked $HOME/.cache path: got (%q, %v), want %q", gotDir, err, preset.UpstreamModel)
		}
	}
}

// R2 RED->GREEN: P2-1 requires MP4 containers to contain BOTH movie/fragment
// metadata (moov or moof) AND a non-empty mdat box; P2-2 requires unknown-size
// (and known-size) WebM Segments to contain well-formed non-empty EBML child
// elements rather than EOF, Void-only padding, or truncated/garbage bytes.
func TestWanHardening_R2_MP4AndWebMContainerCompleteness(t *testing.T) {
	t.Parallel()

	ftyp24 := []byte{
		0x00, 0x00, 0x00, 0x18,
		'f', 't', 'y', 'p',
		'i', 's', 'o', 'm',
		0x00, 0x00, 0x02, 0x00,
		'i', 's', 'o', 'm', 'm', 'p', '4', '1',
	}
	moovBox := []byte{0x00, 0x00, 0x00, 0x0C, 'm', 'o', 'o', 'v', 0x00, 0x00, 0x00, 0x01}
	moofBox := []byte{0x00, 0x00, 0x00, 0x0C, 'm', 'o', 'o', 'f', 0x00, 0x00, 0x00, 0x01}
	freeBox := []byte{0x00, 0x00, 0x00, 0x08, 'f', 'r', 'e', 'e'}
	mdatBox := []byte{0x00, 0x00, 0x00, 0x0C, 'm', 'd', 'a', 't', 0xDE, 0xAD, 0xBE, 0xEF}
	mdat64Box := []byte{
		0x00, 0x00, 0x00, 0x01, 'm', 'd', 'a', 't',
		0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x14,
		0xDE, 0xAD, 0xBE, 0xEF,
	}

	concat := func(parts ...[]byte) []byte {
		var out []byte
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}

	ebmlWebMHeader := []byte{
		0x1A, 0x45, 0xDF, 0xA3, 0x87,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm',
	}
	segUnknownHdr := []byte{
		0x18, 0x53, 0x80, 0x67,
		0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
	}
	infoElem := []byte{
		0x15, 0x49, 0xA9, 0x66, 0x87, // Info (size 7)
		0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40, // TimestampScale = 1,000,000
	}
	tracksElem := []byte{
		0x16, 0x54, 0xAE, 0x6B, 0x85, // Tracks (size 5)
		0xAE, 0x83, 0xD7, 0x81, 0x01, // TrackEntry { TrackNumber = 1 }
	}
	clusterKnownElem := []byte{
		0x1F, 0x43, 0xB6, 0x75, 0x8A, // Cluster (size 10)
		0xE7, 0x81, 0x00, // Timestamp = 0
		0xA3, 0x85, 0x81, 0x00, 0x00, 0x80, 0x01, // SimpleBlock (header + 1 frame byte)
	}
	clusterUnknownElem := []byte{
		0x1F, 0x43, 0xB6, 0x75,
		0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, // Cluster (unknown size)
		0xE7, 0x81, 0x00, // Timestamp = 0
		0xA3, 0x85, 0x81, 0x00, 0x00, 0x80, 0x01, // SimpleBlock (header + 1 frame byte)
	}

	rejectedCases := []struct {
		name string
		raw  []byte
	}{
		// P2-1 negative cases.
		{name: "mp4_ftyp_only", raw: ftyp24},
		{name: "mp4_ftyp_and_free_only", raw: concat(ftyp24, freeBox)},
		{name: "mp4_ftyp_and_moov_without_mdat", raw: concat(ftyp24, moovBox)},
		{name: "mp4_ftyp_and_moof_without_mdat", raw: concat(ftyp24, moofBox)},
		{name: "mp4_ftyp_moov_and_size8_empty_mdat", raw: concat(ftyp24, moovBox, []byte{0x00, 0x00, 0x00, 0x08, 'm', 'd', 'a', 't'})},
		{name: "mp4_ftyp_moov_and_largesize16_empty_mdat", raw: concat(ftyp24, moovBox, []byte{0x00, 0x00, 0x00, 0x01, 'm', 'd', 'a', 't', 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10})},
		// P2-2 negative cases.
		{name: "webm_unknown_segment_0byte_eof", raw: concat(ebmlWebMHeader, segUnknownHdr)},
		{name: "webm_unknown_segment_1byte_vint_0byte_eof", raw: concat(ebmlWebMHeader, []byte{0x18, 0x53, 0x80, 0x67, 0xFF})},
		{name: "webm_unknown_segment_trailing_nul_garbage", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x00, 0x00})},
		{name: "webm_unknown_segment_invalid_reserved_id_0xff", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0xFF, 0x81, 0x00})},
		{name: "webm_unknown_segment_invalid_reserved_id_0x80", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x80, 0x81, 0x00})},
		{name: "webm_unknown_segment_truncated_child_id", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9})},
		{name: "webm_unknown_segment_truncated_child_size", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66})},
		{name: "webm_unknown_segment_truncated_child_payload", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66, 0x90, 0x2A, 0xD7})},
		{name: "webm_unknown_segment_void_only_no_media", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0xEC, 0x82, 0x00, 0x00})},
		{name: "webm_unknown_segment_empty_info_master", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66, 0x80})},
		{name: "webm_unknown_segment_info_with_void_only", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66, 0x84, 0xEC, 0x82, 0x00, 0x00})},
		{name: "webm_unknown_segment_info_with_truncated_lvl2_child", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66, 0x85, 0x2A, 0xD7, 0xB1, 0x82, 0x03})},
		{name: "webm_unknown_segment_corrupt_info_inner_bytes", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x15, 0x49, 0xA9, 0x66, 0x82, 0x00, 0x00})},
		{name: "webm_unknown_segment_empty_unknown_cluster", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF})},
		{name: "webm_known_segment_void_only_no_media", raw: concat(ebmlWebMHeader, []byte{0x18, 0x53, 0x80, 0x67, 0x84, 0xEC, 0x82, 0x00, 0x00})},
		{name: "webm_known_segment_trailing_garbage", raw: concat(ebmlWebMHeader, []byte{0x18, 0x53, 0x80, 0x67, 0x8C}, infoElem, []byte{0x00, 0xFF})},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); ok {
				t.Fatalf("DetectVideoMimeType(%s) falsely accepted malformed container as %q", tc.name, mime)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/octet-stream")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			if _, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r2 reject test",
			}); !errors.Is(genErr, ErrWanWorkerFailed) {
				t.Fatalf("Generate(%s) error = %v, want ErrWanWorkerFailed", tc.name, genErr)
			}
		})
	}

	knownSegPayload := concat(infoElem, tracksElem, clusterKnownElem)
	knownSegWebM := concat(
		ebmlWebMHeader,
		[]byte{0x18, 0x53, 0x80, 0x67, byte(0x80 | len(knownSegPayload))},
		knownSegPayload,
	)

	acceptedCases := []struct {
		name     string
		raw      []byte
		wantMime string
	}{
		{name: "mp4_standard_ftyp_moov_mdat", raw: concat(ftyp24, moovBox, mdatBox), wantMime: "video/mp4"},
		{name: "mp4_non_faststart_ftyp_free_mdat_moov", raw: concat(ftyp24, freeBox, mdatBox, moovBox), wantMime: "video/mp4"},
		{name: "mp4_largesize64_mdat", raw: concat(ftyp24, moovBox, mdat64Box), wantMime: "video/mp4"},
		{name: "fmp4_fragmented_ftyp_moov_moof_mdat", raw: concat(ftyp24, moovBox, moofBox, mdatBox), wantMime: "video/mp4"},
		{name: "fmp4_segment_ftyp_moof_mdat", raw: concat(ftyp24, moofBox, mdatBox), wantMime: "video/mp4"},
		{name: "webm_known_segment_info_tracks_cluster", raw: knownSegWebM, wantMime: "video/webm"},
		{name: "webm_unknown_segment_with_known_children", raw: concat(ebmlWebMHeader, segUnknownHdr, infoElem, tracksElem, clusterKnownElem), wantMime: "video/webm"},
		{name: "webm_unknown_segment_with_unknown_cluster", raw: concat(ebmlWebMHeader, segUnknownHdr, []byte{0xEC, 0x82, 0x00, 0x00}, infoElem, tracksElem, clusterUnknownElem), wantMime: "video/webm"},
	}

	for _, tc := range acceptedCases {
		t.Run("accept/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); !ok || mime != tc.wantMime {
				t.Fatalf("DetectVideoMimeType(%s) = (%q, %v), want (%q, true)", tc.name, mime, ok, tc.wantMime)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.wantMime)
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r2 positive control",
			})
			if genErr != nil || res.ContentType != tc.wantMime || res.SizeBytes != len(tc.raw) {
				t.Fatalf("Generate(%s) = (%+v, %v), want %s len=%d", tc.name, res, genErr, tc.wantMime, len(tc.raw))
			}
		})
	}
}

// R3 RED->GREEN: WebM Clusters (both known-size and unknown-size) must carry at
// least one valid non-empty media block (SimpleBlock 0xA3 or BlockGroup 0xA0
// containing a valid Block 0xA1 with non-empty frame payload), and known-size
// Segment/Level-2 masters must reject zero-byte-only child elements.
func TestWanHardening_R3_WebMClusterBlockPayloadCompleteness(t *testing.T) {
	t.Parallel()

	concat := func(parts ...[]byte) []byte {
		var out []byte
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}

	ebmlWebMHeader := []byte{
		0x1A, 0x45, 0xDF, 0xA3, 0x87,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm',
	}
	segUnknownHdr := []byte{
		0x18, 0x53, 0x80, 0x67,
		0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
	}
	clusterUnknownHdr := []byte{
		0x1F, 0x43, 0xB6, 0x75,
		0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
	}
	knownSegment := func(children ...[]byte) []byte {
		payload := concat(children...)
		return concat(ebmlWebMHeader, []byte{0x18, 0x53, 0x80, 0x67, byte(0x80 | len(payload))}, payload)
	}
	unknownSegment := func(children ...[]byte) []byte {
		return concat(append([][]byte{ebmlWebMHeader, segUnknownHdr}, children...)...)
	}
	knownCluster := func(children ...[]byte) []byte {
		payload := concat(children...)
		return concat([]byte{0x1F, 0x43, 0xB6, 0x75, byte(0x80 | len(payload))}, payload)
	}
	unknownCluster := func(children ...[]byte) []byte {
		return concat(append([][]byte{clusterUnknownHdr}, children...)...)
	}

	infoElem := []byte{
		0x15, 0x49, 0xA9, 0x66, 0x87,
		0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40,
	}
	tracksElem := []byte{
		0x16, 0x54, 0xAE, 0x6B, 0x85,
		0xAE, 0x83, 0xD7, 0x81, 0x01,
	}
	timestampZero1B := []byte{0xE7, 0x81, 0x00}
	timestampZero0B := []byte{0xE7, 0x80}

	// Exact 31-byte Codex R2 residual PoC: 12B EBML header + 12B unknown Segment +
	// 5B known Cluster (size 2) + 2B empty SimpleBlock (0xA3 0x80).
	poc31EmptySimpleBlock := unknownSegment(knownCluster([]byte{0xA3, 0x80}))
	if len(poc31EmptySimpleBlock) != 31 {
		t.Fatalf("poc31EmptySimpleBlock len = %d, want 31", len(poc31EmptySimpleBlock))
	}

	rejectedCases := []struct {
		name string
		raw  []byte
	}{
		{name: "poc_31byte_unknown_segment_known_cluster_empty_simpleblock", raw: poc31EmptySimpleBlock},
		{name: "known_segment_known_cluster_empty_simpleblock", raw: knownSegment(knownCluster([]byte{0xA3, 0x80}))},
		{name: "unknown_segment_unknown_cluster_empty_simpleblock", raw: unknownSegment(unknownCluster([]byte{0xA3, 0x80}))},
		{name: "unknown_segment_unknown_cluster_timestamp_and_empty_simpleblock", raw: unknownSegment(unknownCluster(timestampZero1B, []byte{0xA3, 0x80}))},
		{name: "unknown_segment_known_cluster_timestamp_and_empty_simpleblock", raw: unknownSegment(knownCluster(timestampZero1B, []byte{0xA3, 0x80}))},
		{name: "unknown_segment_known_cluster_empty_0byte", raw: unknownSegment([]byte{0x1F, 0x43, 0xB6, 0x75, 0x80})},
		{name: "unknown_segment_known_cluster_void_only", raw: unknownSegment(knownCluster([]byte{0xEC, 0x82, 0x00, 0x00}))},
		{name: "unknown_segment_known_cluster_timestamp_only_no_blocks", raw: unknownSegment(knownCluster(timestampZero1B))},
		{name: "unknown_segment_unknown_cluster_timestamp_only_no_blocks", raw: unknownSegment(unknownCluster(timestampZero1B))},
		{name: "known_cluster_truncated_3byte_simpleblock_header", raw: unknownSegment(knownCluster([]byte{0xA3, 0x83, 0x81, 0x00, 0x00}))},
		{name: "unknown_cluster_truncated_3byte_simpleblock_header", raw: unknownSegment(unknownCluster([]byte{0xA3, 0x83, 0x81, 0x00, 0x00}))},
		{name: "known_cluster_header_only_4byte_simpleblock_zero_frame_bytes", raw: unknownSegment(knownCluster(timestampZero1B, []byte{0xA3, 0x84, 0x81, 0x00, 0x00, 0x80}))},
		{name: "unknown_cluster_header_only_4byte_simpleblock_zero_frame_bytes", raw: unknownSegment(unknownCluster(timestampZero1B, []byte{0xA3, 0x84, 0x81, 0x00, 0x00, 0x80}))},
		{name: "known_cluster_simpleblock_track_zero", raw: unknownSegment(knownCluster([]byte{0xA3, 0x85, 0x80, 0x00, 0x00, 0x80, 0x01}))},
		{name: "known_cluster_simpleblock_track_invalid_zero_marker", raw: unknownSegment(knownCluster([]byte{0xA3, 0x85, 0x00, 0x00, 0x00, 0x80, 0x01}))},
		{name: "known_cluster_simpleblock_xiph_lace_zero_frame_bytes", raw: unknownSegment(knownCluster([]byte{0xA3, 0x85, 0x81, 0x00, 0x00, 0x82, 0x00}))},
		{name: "known_cluster_simpleblock_fixed_lace_mismatch", raw: unknownSegment(knownCluster([]byte{0xA3, 0x88, 0x81, 0x00, 0x00, 0x84, 0x01, 0xAA, 0xBB, 0xCC}))},
		{name: "known_cluster_simpleblock_ebml_lace_truncated", raw: unknownSegment(knownCluster([]byte{0xA3, 0x86, 0x81, 0x00, 0x00, 0x86, 0x01, 0x82}))},
		{name: "known_cluster_valid_simpleblock_followed_by_empty_simpleblock", raw: unknownSegment(knownCluster([]byte{0xA3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xAA}, []byte{0xA3, 0x80}))},
		{name: "known_cluster_empty_blockgroup", raw: unknownSegment(knownCluster([]byte{0xA0, 0x80}))},
		{name: "unknown_cluster_empty_blockgroup", raw: unknownSegment(unknownCluster([]byte{0xA0, 0x80}))},
		{name: "known_cluster_blockgroup_duration_only_without_block", raw: unknownSegment(knownCluster([]byte{0xA0, 0x83, 0x9B, 0x81, 0x10}))},
		{name: "unknown_cluster_blockgroup_duration_only_without_block", raw: unknownSegment(unknownCluster([]byte{0xA0, 0x83, 0x9B, 0x81, 0x10}))},
		{name: "known_cluster_blockgroup_with_empty_block", raw: unknownSegment(knownCluster([]byte{0xA0, 0x82, 0xA1, 0x80}))},
		{name: "unknown_cluster_blockgroup_with_empty_block", raw: unknownSegment(unknownCluster([]byte{0xA0, 0x82, 0xA1, 0x80}))},
		{name: "known_cluster_blockgroup_with_header_only_4byte_block", raw: unknownSegment(knownCluster([]byte{0xA0, 0x86, 0xA1, 0x84, 0x81, 0x00, 0x00, 0x00}))},
		{name: "unknown_cluster_blockgroup_with_header_only_4byte_block", raw: unknownSegment(unknownCluster([]byte{0xA0, 0x86, 0xA1, 0x84, 0x81, 0x00, 0x00, 0x00}))},
		{name: "known_cluster_misplaced_direct_block_without_blockgroup", raw: unknownSegment(knownCluster([]byte{0xA1, 0x85, 0x81, 0x00, 0x00, 0x00, 0x01}))},
		{name: "unknown_cluster_misplaced_direct_block_without_blockgroup", raw: unknownSegment(unknownCluster([]byte{0xA1, 0x85, 0x81, 0x00, 0x00, 0x00, 0x01}))},
		{name: "info_tracks_followed_by_empty_simpleblock_known_cluster", raw: unknownSegment(infoElem, tracksElem, knownCluster([]byte{0xA3, 0x80}))},
		{name: "info_with_zero_size_timestampscale_only", raw: unknownSegment([]byte{0x15, 0x49, 0xA9, 0x66, 0x84, 0x2A, 0xD7, 0xB1, 0x80})},
		{name: "tracks_with_empty_trackentry_only", raw: unknownSegment([]byte{0x16, 0x54, 0xAE, 0x6B, 0x82, 0xAE, 0x80})},
		{name: "tracks_with_zero_size_tracknumber_only", raw: unknownSegment([]byte{0x16, 0x54, 0xAE, 0x6B, 0x84, 0xAE, 0x82, 0xD7, 0x80})},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); ok {
				t.Fatalf("DetectVideoMimeType(%s) falsely accepted empty/malformed WebM block container as %q", tc.name, mime)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "video/webm")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			if _, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r3 reject test",
			}); !errors.Is(genErr, ErrWanWorkerFailed) {
				t.Fatalf("Generate(%s) error = %v, want ErrWanWorkerFailed", tc.name, genErr)
			}
		})
	}

	validSimpleBlock := []byte{0xA3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xAA}
	validBlockGroup := []byte{
		0xA0, 0x8A, // BlockGroup (size 10)
		0x9B, 0x81, 0x20, // BlockDuration = 32
		0xA1, 0x85, 0x81, 0x00, 0x00, 0x00, 0xBB, // Block (4-byte header + 1 frame byte)
	}
	validXiphSimpleBlock := []byte{0xA3, 0x88, 0x81, 0x00, 0x00, 0x82, 0x01, 0x01, 0xAA, 0xBB}
	validFixedSimpleBlock := []byte{0xA3, 0x87, 0x81, 0x00, 0x00, 0x84, 0x01, 0xAA, 0xBB}
	validEBMLSimpleBlock := []byte{0xA3, 0x89, 0x81, 0x00, 0x00, 0x86, 0x01, 0x81, 0xAA, 0xBB, 0xCC}
	validEBML3FrameSimpleBlock := []byte{0xA3, 0x8C, 0x81, 0x00, 0x00, 0x86, 0x02, 0x82, 0xBE, 0xAA, 0xBB, 0xCC, 0xDD, 0xEE}

	acceptedCases := []struct {
		name string
		raw  []byte
	}{
		{name: "known_segment_known_cluster_valid_simpleblock", raw: knownSegment(infoElem, tracksElem, knownCluster(timestampZero1B, validSimpleBlock))},
		{name: "unknown_segment_known_cluster_zero_len_timestamp_and_valid_simpleblock", raw: unknownSegment(infoElem, tracksElem, knownCluster(timestampZero0B, validSimpleBlock))},
		{name: "unknown_segment_unknown_cluster_valid_simpleblock", raw: unknownSegment(infoElem, tracksElem, unknownCluster(timestampZero1B, validSimpleBlock))},
		{name: "known_segment_known_cluster_valid_blockgroup", raw: knownSegment(infoElem, tracksElem, knownCluster(timestampZero1B, validBlockGroup))},
		{name: "unknown_segment_unknown_cluster_valid_blockgroup", raw: unknownSegment(infoElem, tracksElem, unknownCluster(timestampZero1B, validBlockGroup))},
		{name: "known_cluster_valid_xiph_laced_simpleblock", raw: unknownSegment(knownCluster(timestampZero1B, validXiphSimpleBlock))},
		{name: "known_cluster_valid_fixed_laced_simpleblock", raw: unknownSegment(knownCluster(timestampZero1B, validFixedSimpleBlock))},
		{name: "known_cluster_valid_ebml_laced_simpleblock", raw: unknownSegment(knownCluster(timestampZero1B, validEBMLSimpleBlock))},
		{name: "known_cluster_valid_ebml_3frame_delta_laced_simpleblock", raw: unknownSegment(knownCluster(timestampZero1B, validEBML3FrameSimpleBlock))},
	}

	for _, tc := range acceptedCases {
		t.Run("accept/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); !ok || mime != "video/webm" {
				t.Fatalf("DetectVideoMimeType(%s) = (%q, %v), want (video/webm, true)", tc.name, mime, ok)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "video/webm")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r3 positive control",
			})
			if genErr != nil || res.ContentType != "video/webm" || res.SizeBytes != len(tc.raw) {
				t.Fatalf("Generate(%s) = (%+v, %v), want video/webm len=%d", tc.name, res, genErr, len(tc.raw))
			}
		})
	}
}

// R4 RED->GREEN:
//   - P2-1: Numeric Matroska VINTs inside SimpleBlock/Block (track number,
//     unsigned first EBML lace size, and signed range-shifted EBML lace deltas)
//     do NOT reserve all-one data bits (0xFF = 127 / +64, 0x7FFF = 16383 / +8192),
//     whereas EBML Element IDs and non-streaming Element Data Sizes keep strict
//     all-one rejection.
//   - P3-1: Matroska forbids single-frame lacing (laceCountByte == 0, i.e.,
//     frameCount == 1) whenever lacing mode (Xiph, fixed-size, or EBML) is
//     non-zero in SimpleBlock or Block.
func TestWanHardening_R4_WebMNumericVintAndSingleFrameLacing(t *testing.T) {
	t.Parallel()

	concat := func(parts ...[]byte) []byte {
		var out []byte
		for _, p := range parts {
			out = append(out, p...)
		}
		return out
	}
	ebmlSize := func(n int) []byte {
		switch {
		case n < 0x7F:
			return []byte{byte(0x80 | n)}
		case n < 0x3FFF:
			return []byte{byte(0x40 | (n >> 8)), byte(n)}
		case n < 0x1FFFFF:
			return []byte{byte(0x20 | (n >> 16)), byte(n >> 8), byte(n)}
		default:
			return []byte{byte(0x10 | (n >> 24)), byte(n >> 16), byte(n >> 8), byte(n)}
		}
	}
	ebmlElem := func(id []byte, parts ...[]byte) []byte {
		body := concat(parts...)
		return concat(id, ebmlSize(len(body)), body)
	}
	vp8Frame := func(size int) []byte {
		hdr := []byte{0x10, 0x00, 0x00, 0x9D, 0x01, 0x2A, 0x10, 0x00, 0x10, 0x00}
		if size <= len(hdr) {
			return append([]byte(nil), hdr[:size]...)
		}
		out := make([]byte, size)
		copy(out, hdr)
		for i := len(hdr); i < size; i++ {
			out[i] = byte(0x41 + (i % 26))
		}
		return out
	}

	ebmlHeader := ebmlElem(
		[]byte{0x1A, 0x45, 0xDF, 0xA3},
		[]byte{0x42, 0x86, 0x81, 0x01},
		[]byte{0x42, 0xF7, 0x81, 0x01},
		[]byte{0x42, 0xF2, 0x81, 0x04},
		[]byte{0x42, 0xF3, 0x81, 0x08},
		[]byte{0x42, 0x82, 0x84, 'w', 'e', 'b', 'm'},
		[]byte{0x42, 0x87, 0x81, 0x02},
		[]byte{0x42, 0x85, 0x81, 0x02},
	)
	vp8Info := ebmlElem(
		[]byte{0x15, 0x49, 0xA9, 0x66},
		[]byte{0x2A, 0xD7, 0xB1, 0x83, 0x0F, 0x42, 0x40},
		[]byte{0x4D, 0x80, 0x84, 'L', 'a', 'v', 'f'},
		[]byte{0x57, 0x41, 0x84, 'L', 'a', 'v', 'f'},
	)
	vp8Tracks := func(trackNum uint16) []byte {
		trackBytes := []byte{byte(trackNum)}
		if trackNum > 0xFF {
			trackBytes = []byte{byte(trackNum >> 8), byte(trackNum)}
		}
		trackEntry := ebmlElem(
			[]byte{0xAE},
			ebmlElem([]byte{0xD7}, trackBytes),
			ebmlElem([]byte{0x73, 0xC5}, trackBytes),
			[]byte{0x83, 0x81, 0x01},
			[]byte{0x86, 0x85, 'V', '_', 'V', 'P', '8'},
			ebmlElem([]byte{0xE0}, []byte{0xB0, 0x81, 0x10}, []byte{0xBA, 0x81, 0x10}),
		)
		return ebmlElem([]byte{0x16, 0x54, 0xAE, 0x6B}, trackEntry)
	}
	simpleBlock := func(trackVint []byte, flags byte, parts ...[]byte) []byte {
		return ebmlElem([]byte{0xA3}, trackVint, []byte{0x00, 0x00, flags}, concat(parts...))
	}
	blockGroup := func(trackVint []byte, flags byte, parts ...[]byte) []byte {
		blk := ebmlElem([]byte{0xA1}, trackVint, []byte{0x00, 0x00, flags}, concat(parts...))
		return ebmlElem([]byte{0xA0}, []byte{0x9B, 0x81, 0x28}, blk)
	}
	vp8WebM := func(trackNum uint16, unknownSeg, unknownCluster bool, mediaElem []byte) []byte {
		ts := []byte{0xE7, 0x81, 0x00}
		var cluster []byte
		if unknownCluster {
			cluster = concat([]byte{0x1F, 0x43, 0xB6, 0x75, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}, ts, mediaElem)
		} else {
			cluster = ebmlElem([]byte{0x1F, 0x43, 0xB6, 0x75}, ts, mediaElem)
		}
		if unknownSeg {
			return concat(ebmlHeader, []byte{0x18, 0x53, 0x80, 0x67, 0x01, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}, vp8Info, vp8Tracks(trackNum), cluster)
		}
		return concat(ebmlHeader, ebmlElem([]byte{0x18, 0x53, 0x80, 0x67}, vp8Info, vp8Tracks(trackNum), cluster))
	}

	acceptedCases := []struct {
		name string
		raw  []byte
	}{
		// P2-1(a): Track number 127 encoded as 1-byte numeric VINT 0xFF (plus 2-byte 0x7FFF = track 16383).
		{
			name: "vp8_simpleblock_track_127_vint_0xff_known_segment",
			raw:  vp8WebM(127, false, false, simpleBlock([]byte{0xFF}, 0x80, vp8Frame(24))),
		},
		{
			name: "vp8_simpleblock_track_127_vint_0xff_unknown_segment_unknown_cluster",
			raw:  vp8WebM(127, true, true, simpleBlock([]byte{0xFF}, 0x80, vp8Frame(24))),
		},
		{
			name: "vp8_blockgroup_block_track_127_vint_0xff",
			raw:  vp8WebM(127, false, false, blockGroup([]byte{0xFF}, 0x00, vp8Frame(24))),
		},
		{
			name: "vp8_simpleblock_track_16383_vint_0x7fff",
			raw:  vp8WebM(16383, false, false, simpleBlock([]byte{0x7F, 0xFF}, 0x80, vp8Frame(24))),
		},
		// P2-1(b): First EBML lace size 127 encoded as 1-byte numeric VINT 0xFF (plus 2-byte 0x7FFF = 16383).
		{
			name: "vp8_simpleblock_ebml_lace_first_size_127_vint_0xff",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x01, 0xFF}, vp8Frame(127), vp8Frame(32))),
		},
		{
			name: "vp8_blockgroup_block_ebml_lace_first_size_127_vint_0xff",
			raw:  vp8WebM(1, false, false, blockGroup([]byte{0x81}, 0x06, []byte{0x01, 0xFF}, vp8Frame(127), vp8Frame(32))),
		},
		{
			name: "vp8_simpleblock_ebml_lace_first_size_16383_vint_0x7fff",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x01, 0x7F, 0xFF}, vp8Frame(16383), vp8Frame(16))),
		},
		// P2-1(c): Signed EBML lace delta +64 encoded as 1-byte numeric VINT 0xFF (127 - 63 = +64), and +8192 as 0x7FFF.
		{
			name: "vp8_simpleblock_ebml_lace_signed_delta_plus64_vint_0xff",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x02, 0xBF, 0xFF}, vp8Frame(63), vp8Frame(127), vp8Frame(48))),
		},
		{
			name: "vp8_blockgroup_block_ebml_lace_signed_delta_plus64_vint_0xff",
			raw:  vp8WebM(1, false, false, blockGroup([]byte{0x81}, 0x06, []byte{0x02, 0xBF, 0xFF}, vp8Frame(63), vp8Frame(127), vp8Frame(48))),
		},
		{
			name: "vp8_simpleblock_ebml_lace_signed_delta_plus8192_vint_0x7fff",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x02, 0xA0, 0x7F, 0xFF}, vp8Frame(32), vp8Frame(8224), vp8Frame(32))),
		},
		// P2-1(d): Combined triple-0xFF block (track 127 = 0xFF, first EBML lace 127 = 0xFF, signed delta +64 = 0xFF -> 191B).
		{
			name: "vp8_simpleblock_combined_track127_first127_delta_plus64_all_0xff",
			raw:  vp8WebM(127, false, false, simpleBlock([]byte{0xFF}, 0x86, []byte{0x02, 0xFF, 0xFF}, vp8Frame(127), vp8Frame(191), vp8Frame(40))),
		},
		// P3-1 paired 2-frame positive lacing controls (laceCountByte == 1 -> frameCount == 2).
		{
			name: "vp8_simpleblock_2frame_xiph_lacing",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x82, []byte{0x01, 0x18}, vp8Frame(24), vp8Frame(20))),
		},
		{
			name: "vp8_simpleblock_2frame_fixed_lacing",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x84, []byte{0x01}, vp8Frame(24), vp8Frame(24))),
		},
	}

	for _, tc := range acceptedCases {
		t.Run("accept/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); !ok || mime != "video/webm" {
				t.Fatalf("DetectVideoMimeType(%s) = (%q, %v), want (video/webm, true)", tc.name, mime, ok)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "video/webm")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r4 positive vp8 webm",
			})
			if genErr != nil || res.ContentType != "video/webm" || res.SizeBytes != len(tc.raw) {
				t.Fatalf("Generate(%s) = (%+v, %v), want video/webm len=%d", tc.name, res, genErr, len(tc.raw))
			}
		})
	}

	rejectedCases := []struct {
		name string
		raw  []byte
	}{
		// P3-1: Forbidden single-frame lacing (laceCountByte == 0, frameCount == 1) across Xiph, fixed-size, and EBML lacing.
		{
			name: "vp8_simpleblock_single_frame_xiph_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x82, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_blockgroup_block_single_frame_xiph_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, blockGroup([]byte{0x81}, 0x02, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_simpleblock_single_frame_fixed_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x84, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_blockgroup_block_single_frame_fixed_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, blockGroup([]byte{0x81}, 0x04, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_simpleblock_single_frame_ebml_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_blockgroup_block_single_frame_ebml_lacing_lace_count_0",
			raw:  vp8WebM(1, false, false, blockGroup([]byte{0x81}, 0x06, []byte{0x00}, vp8Frame(24))),
		},
		{
			name: "vp8_unknown_segment_unknown_cluster_single_frame_ebml_lacing",
			raw:  vp8WebM(1, true, true, simpleBlock([]byte{0x81}, 0x86, []byte{0x00}, vp8Frame(24))),
		},
		// P2-1 paired boundary & Element-ID / Element-Size negative controls.
		{
			name: "vp8_simpleblock_track_zero_2byte_vint_0x4000",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x40, 0x00}, 0x80, vp8Frame(24))),
		},
		{
			name: "vp8_simpleblock_track_127_0xff_without_frame_bytes",
			raw:  vp8WebM(127, false, false, simpleBlock([]byte{0xFF}, 0x80)),
		},
		{
			name: "vp8_simpleblock_ebml_lace_first_size_127_0xff_missing_second_frame",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x01, 0xFF}, vp8Frame(127))),
		},
		{
			name: "vp8_simpleblock_ebml_lace_signed_delta_plus64_0xff_truncated_payload",
			raw:  vp8WebM(1, false, false, simpleBlock([]byte{0x81}, 0x86, []byte{0x02, 0xBF, 0xFF}, vp8Frame(63), vp8Frame(127))),
		},
		{
			name: "vp8_simpleblock_unknown_element_size_0xff_still_rejected",
			raw:  vp8WebM(1, false, false, concat([]byte{0xA3, 0xFF, 0x81, 0x00, 0x00, 0x80}, vp8Frame(16))),
		},
		{
			name: "vp8_cluster_reserved_element_id_0x7fff_still_rejected",
			raw:  vp8WebM(1, false, false, []byte{0x7F, 0xFF, 0x81, 0x00}),
		},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			if mime, ok := DetectVideoMimeType(tc.raw); ok {
				t.Fatalf("DetectVideoMimeType(%s) falsely accepted invalid WebM container as %q", tc.name, mime)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "video/webm")
				_, _ = w.Write(tc.raw)
			}))
			defer srv.Close()

			adapter, err := NewWanVideoAdapter(WanVideoConfig{
				BaseURL:    srv.URL,
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewWanVideoAdapter: %v", err)
			}
			if _, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "r4 reject vp8 webm",
			}); !errors.Is(genErr, ErrWanWorkerFailed) {
				t.Fatalf("Generate(%s) error = %v, want ErrWanWorkerFailed", tc.name, genErr)
			}
		})
	}
}
