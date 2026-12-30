package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// tinyMP4 is a minimal valid ISO BMFF MP4 container (ftyp + moov + non-empty mdat)
// used across mock CLI & worker tests.
var tinyMP4 = []byte{
	0x00, 0x00, 0x00, 0x18, // ftyp box size 24
	'f', 't', 'y', 'p', // ISO BMFF ftyp box
	'i', 's', 'o', 'm', // major brand
	0x00, 0x00, 0x02, 0x00, // minor version
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
	0x00, 0x00, 0x00, 0x0C, // moov box size 12
	'm', 'o', 'o', 'v',
	0x00, 0x00, 0x00, 0x01,
	0x00, 0x00, 0x00, 0x0C, // mdat box size 12 (4 payload bytes)
	'm', 'd', 'a', 't',
	0x01, 0x02, 0x03, 0x04,
}

func (a *WanVideoAdapter) runOneShotWorker(
	ctx context.Context,
	preset VideoPreset,
	req VideoGenerateRequest,
) ([]byte, string, error) {
	raw, ct, sup, err := a.runOneShotWorkerSupervised(ctx, preset, req)
	return raw, ct, finalizeDirectOneShotCleanup(ErrWanWorkerFailed, sup, err)
}

func runMockWanHelperProcess(args []string) {
	if argsFile := os.Getenv("LINGER_TEST_ARGS_PROBE_FILE"); argsFile != "" {
		if encoded, err := json.Marshal(args); err == nil {
			_ = os.WriteFile(argsFile, encoded, 0o600)
		}
	}
	if probeFile := os.Getenv("LINGER_TEST_SECRET_PROBE_FILE"); probeFile != "" {
		leaked := os.Getenv("LINGER_AUDIT_HOST_SECRET") != "" ||
			os.Getenv("AWS_SECRET_ACCESS_KEY") != "" ||
			os.Getenv("HTTP_PROXY") != "" ||
			os.Getenv("PYTHONSTARTUP") != ""
		verdict := "CLEAN"
		if leaked {
			verdict = "LEAKED"
		}
		_ = os.WriteFile(probeFile, []byte(verdict), 0o600)
	}
	spawnMockGrandchild()
	if sleepMs := os.Getenv("LINGER_TEST_SLEEP_MS"); sleepMs != "" {
		if ms, err := strconv.Atoi(sleepMs); err == nil && ms > 0 {
			time.Sleep(time.Duration(ms) * time.Millisecond)
		}
	}

	modelDir := ""
	prompt := ""
	outputPath := ""
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--fps" || strings.HasPrefix(arg, "--fps=") {
			_, _ = fmt.Fprintln(os.Stderr, "unrecognized arguments: --fps")
			os.Exit(2)
		}
		if arg == "--guidance" || strings.HasPrefix(arg, "--guidance=") {
			_, _ = fmt.Fprintln(os.Stderr, "unrecognized arguments: --guidance (use --guide-scale)")
			os.Exit(2)
		}
		if arg == "--output" || strings.HasPrefix(arg, "--output=") {
			_, _ = fmt.Fprintln(os.Stderr, "unrecognized arguments: --output (use --output-path)")
			os.Exit(2)
		}
		if val, ok := strings.CutPrefix(arg, "--prompt="); ok {
			prompt = val
			continue
		}
		if _, ok := strings.CutPrefix(arg, "--negative-prompt="); ok {
			continue
		}
		switch arg {
		case "--model-dir":
			if i+1 < len(args) {
				modelDir = args[i+1]
				i++
			}
		case "--prompt":
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
				_, _ = fmt.Fprintln(os.Stderr, "argument --prompt: expected one argument")
				os.Exit(2)
			}
			prompt = args[i+1]
			i++
		case "--negative-prompt":
			if i+1 >= len(args) || strings.HasPrefix(args[i+1], "-") {
				_, _ = fmt.Fprintln(os.Stderr, "argument --negative-prompt: expected one argument")
				os.Exit(2)
			}
			i++
		case "--output-path":
			if i+1 < len(args) {
				outputPath = args[i+1]
				i++
			}
		}
	}
	if modelDir == "" || prompt == "" || outputPath == "" {
		_, _ = fmt.Fprintln(os.Stderr, "missing required --model-dir, --prompt, or --output-path")
		os.Exit(2)
	}
	if outProbe := os.Getenv("LINGER_TEST_OUTPUT_PATH_FILE"); outProbe != "" {
		_ = os.WriteFile(outProbe, []byte(outputPath), 0o600)
	}

	payload := tinyMP4
	if os.Getenv("LINGER_TEST_BAD_OUTPUT") == "1" {
		payload = []byte("not-a-valid-mp4-container")
	}
	if err := os.WriteFile(outputPath, payload, 0o600); err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "write video output failed: %v\n", err)
		os.Exit(3)
	}
	os.Exit(0)
}

func TestWanVideoConfigRejectsNonLoopbackAndTraversal(t *testing.T) {
	t.Parallel()
	badConfigs := []struct {
		name string
		cfg  WanVideoConfig
	}{
		{name: "remote base_url", cfg: WanVideoConfig{BaseURL: "http://192.168.1.50:9100"}},
		{name: "https base_url", cfg: WanVideoConfig{BaseURL: "https://127.0.0.1:9100"}},
		{name: "missing port", cfg: WanVideoConfig{BaseURL: "http://127.0.0.1"}},
		{name: "binary path traversal", cfg: WanVideoConfig{BinaryPath: "../../bin/evil"}},
		{name: "binary shell injection", cfg: WanVideoConfig{BinaryPath: "mlx-video;rm -rf /"}},
		{name: "model_dir traversal", cfg: WanVideoConfig{ModelDir: "../../etc/passwd"}},
		{name: "model_dir shell injection", cfg: WanVideoConfig{ModelDir: "/tmp/wan;id"}},
		{name: "model_dir leading dash", cfg: WanVideoConfig{ModelDir: "-rf"}},
		{name: "extra arg host override", cfg: WanVideoConfig{ExtraArgs: []string{"--host=0.0.0.0"}}},
		{name: "extra arg port override", cfg: WanVideoConfig{ExtraArgs: []string{"--port=9999"}}},
		{name: "extra arg output-path override", cfg: WanVideoConfig{ExtraArgs: []string{"--output-path=/tmp/pwn.mp4"}}},
		{name: "extra arg shell meta", cfg: WanVideoConfig{ExtraArgs: []string{"--steps|cat"}}},
		{name: "port out of range", cfg: WanVideoConfig{Port: 70000}},
	}
	for _, tc := range badConfigs {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewWanVideoAdapter(tc.cfg); !errors.Is(err, ErrInvalidWanConfig) {
				t.Fatalf("NewWanVideoAdapter(%s) error = %v, want ErrInvalidWanConfig", tc.name, err)
			}
		})
	}
}

func TestWanVideoRejects14BModelsAndMissingBinaryWithoutUnloadingLLM(t *testing.T) {
	t.Parallel()
	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "gpt-oss-20b-MXFP4-Q8", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(13.7), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		Arbiter: arbiter,
		LookPath: func(string) (string, error) {
			return "", errors.New("executable file not found in $PATH")
		},
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}

	// 14B-class / OOM models must be explicitly rejected without unloading any LLM.
	for _, heavy := range []string{"wan2.1-t2v-14b", "wan2.2-14b", "hunyuanvideo", "skyreels-14b"} {
		_, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
			Model:  heavy,
			Prompt: "ocean waves at sunrise",
		})
		if !errors.Is(genErr, ErrUnsupportedHeavyVideoModel) {
			t.Fatalf("Generate(%s) error = %v, want ErrUnsupportedHeavyVideoModel", heavy, genErr)
		}
	}

	// Missing binary must return actionable GitHub git+https install hint without unloading any LLM.
	status := adapter.Status()
	if status.Installed || status.InstallHint == "" || len(status.Presets) != 1 {
		t.Fatalf("unexpected uninstalled status: %+v", status)
	}
	if !strings.Contains(status.InstallHint, "git+https://github.com/Blaizzy/mlx-video.git") {
		t.Fatalf("expected GitHub git+https install hint, got %q", status.InstallHint)
	}
	_, err = adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "a red fox running through snow",
	})
	if !errors.Is(err, ErrWanVideoNotInstalled) {
		t.Fatalf("Generate error = %v, want ErrWanVideoNotInstalled", err)
	}
	if !strings.Contains(err.Error(), "LINGER_LOCAL_MEDIA_WAN_BIN") || !strings.Contains(err.Error(), "git+https://github.com/Blaizzy/mlx-video.git") {
		t.Fatalf("expected actionable install hint, got %q", err.Error())
	}
	if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
		t.Fatalf("expected zero LLM unloads on missing binary / rejected model, got %v", unloaded)
	}
}

func TestWanVideoBinaryResolutionAndHomeLocalBinFallback(t *testing.T) {
	fakeHome := t.TempDir()
	localBin := filepath.Join(fakeHome, ".local", "bin")
	if err := os.MkdirAll(localBin, 0o755); err != nil {
		t.Fatalf("mkdir .local/bin: %v", err)
	}
	suffix := ""
	if runtime.GOOS == "windows" {
		suffix = ".exe"
	}
	wanBin := filepath.Join(localBin, WanVideoGenerateCLI+suffix)
	if err := os.WriteFile(wanBin, []byte("#!/bin/sh\nexit 0\n"), 0o755); err != nil {
		t.Fatalf("write stub %s: %v", wanBin, err)
	}
	t.Setenv("HOME", fakeHome)
	t.Setenv("USERPROFILE", fakeHome)
	t.Setenv("PATH", t.TempDir())

	adapter, err := NewWanVideoAdapter(WanVideoConfig{})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	if !adapter.Installed() {
		t.Fatal("expected adapter.Installed() == true via ~/.local/bin fallback")
	}
	resolved, err := adapter.ResolveBinary()
	if err != nil || filepath.Dir(resolved) != localBin || !strings.HasPrefix(filepath.Base(resolved), WanVideoGenerateCLI) {
		t.Fatalf("ResolveBinary() = %q, %v", resolved, err)
	}
}

func TestWanVideoOneShotSubprocessAcquiresExclusiveLeaseAndExitsImmediately(t *testing.T) {
	t.Setenv("LINGER_TEST_WAN_HELPER", "1")
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

	probeDir := t.TempDir()
	argsFile := filepath.Join(probeDir, "wan_args.json")
	outPathFile := filepath.Join(probeDir, "wan_out_path.txt")
	modelDir := filepath.Join(probeDir, "Wan2.1-T2V-1.3B-MLX")

	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "Qwen3.5-9B-oQ4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: testBin,
		ModelDir:   modelDir,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
			"LINGER_TEST_OUTPUT_PATH_FILE=" + outPathFile,
		}),
		Arbiter:             arbiter,
		RequestTimeout:      10 * time.Second,
		GracefulStopTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	guidance := 5.0
	seed := int64(7)
	res, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:           PresetWan21T2V13BID,
		Prompt:          "snow falling softly over cedar trees",
		NegativePrompt:  "blurry",
		DurationSeconds: 3,
		Guidance:        &guidance,
		Seed:            &seed,
	})
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if res.Model != PresetWan21T2V13BID || res.ContentType != "video/mp4" {
		t.Fatalf("unexpected result metadata: %+v", res)
	}
	if res.ArbiterStrategy != StrategyExclusiveLease || res.YieldReason != "yielded_to_modality:video" {
		t.Fatalf("expected ExclusiveLease + yielded_to_modality:video, got strategy=%q reason=%q", res.ArbiterStrategy, res.YieldReason)
	}
	if len(res.YieldedModels) != 1 || res.YieldedModels[0] != "Qwen3.5-9B-oQ4e" {
		t.Fatalf("expected active 9B LLM unloaded under ExclusiveLease, got %v", res.YieldedModels)
	}
	if res.Width != 832 || res.Height != 480 || res.FPS != 16 || res.NumFrames != 49 {
		t.Fatalf("unexpected default video geometry: %dx%d @%dfps frames=%d", res.Width, res.Height, res.FPS, res.NumFrames)
	}
	if res.SizeBytes != len(tinyMP4) || len(res.SHA256) != 64 {
		t.Fatalf("unexpected video payload size/hash: size=%d sha=%q", res.SizeBytes, res.SHA256)
	}

	// Verify exact upstream mlx_video.wan_2.generate CLI flags.
	rawArgs, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatalf("read wan args probe: %v", err)
	}
	var wanArgs []string
	if err := json.Unmarshal(rawArgs, &wanArgs); err != nil {
		t.Fatalf("decode wan args: %v", err)
	}
	if !slices.Contains(wanArgs, "--model-dir") || !slices.Contains(wanArgs, modelDir) {
		t.Fatalf("expected --model-dir %q in args, got %v", modelDir, wanArgs)
	}
	if !slices.Contains(wanArgs, "--prompt=snow falling softly over cedar trees") || slices.Contains(wanArgs, "--prompt") {
		t.Fatalf("expected single-token --prompt=<value> in args, got %v", wanArgs)
	}
	if !slices.Contains(wanArgs, "--negative-prompt=blurry") || slices.Contains(wanArgs, "--negative-prompt") {
		t.Fatalf("expected single-token --negative-prompt=<value> in args, got %v", wanArgs)
	}
	if !slices.Contains(wanArgs, "--output-path") || !slices.Contains(wanArgs, "--num-frames") || !slices.Contains(wanArgs, "49") {
		t.Fatalf("expected --output-path and --num-frames 49 in args, got %v", wanArgs)
	}
	if !slices.Contains(wanArgs, "--guide-scale") || !slices.Contains(wanArgs, "5") {
		t.Fatalf("expected --guide-scale 5 in args, got %v", wanArgs)
	}
	if slices.Contains(wanArgs, "--fps") || slices.Contains(wanArgs, "--guidance") || slices.Contains(wanArgs, "--output") {
		t.Fatalf("unsupported flags leaked into mlx_video.wan_2.generate args: %v", wanArgs)
	}

	// Verify temporary directory was deleted after completion.
	outPathRaw, _ := os.ReadFile(outPathFile)
	if outDir := filepath.Dir(strings.TrimSpace(string(outPathRaw))); outDir != "" {
		if _, statErr := os.Stat(outDir); !os.IsNotExist(statErr) {
			t.Fatalf("expected temp working dir %q to be deleted after Generate, stat err=%v", outDir, statErr)
		}
	}

	// Process MUST have exited immediately to return 100% of Metal unified RAM.
	if adapter.Running() {
		t.Fatal("expected one-shot Wan2.1 worker process to exit immediately after generation")
	}
	if status := arbiter.Status(); status.ActiveLeases != 0 || status.ExclusiveActive {
		t.Fatalf("expected ExclusiveLease released after worker exit, got %+v", status)
	}
}

func TestWanVideoConcurrentCallsSerializeUnderExclusiveLease(t *testing.T) {
	t.Parallel()
	var inFlight atomic.Int32
	var maxInFlight atomic.Int32

	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/videos/generations" {
			http.NotFound(w, r)
			return
		}
		cur := inFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		time.Sleep(40 * time.Millisecond)
		inFlight.Add(-1)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(tinyMP4)
	}))
	defer mockSrv.Close()

	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
	})
	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    mockSrv.URL,
		HTTPClient: mockSrv.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:  PresetWan21T2V13BID,
				Prompt: "calm river at dawn",
			})
			if genErr != nil {
				errs <- genErr
				return
			}
			if res.ArbiterStrategy != StrategyExclusiveLease {
				errs <- errors.New("expected ExclusiveLease")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent video generate failed: %v", err)
	}
	if maxInFlight.Load() != 1 {
		t.Fatalf("max concurrent video workers = %d, want 1", maxInFlight.Load())
	}
}

func TestWanVideoRejectsInvalidPayloadBytesAndNon4NPlus1Frames(t *testing.T) {
	t.Parallel()
	mockSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte("not-a-valid-mp4-container"))
	}))
	defer mockSrv.Close()

	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    mockSrv.URL,
		HTTPClient: mockSrv.Client(),
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:     PresetWan21T2V13BID,
		Prompt:    "sunset",
		NumFrames: 50, // must be 4n+1
	}); !errors.Is(err, ErrInvalidVideoRequest) {
		t.Fatalf("expected ErrInvalidVideoRequest for non-4n+1 NumFrames, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "sunset",
	}); !errors.Is(err, ErrWanWorkerFailed) {
		t.Fatalf("expected ErrWanWorkerFailed for invalid video bytes, got %v", err)
	}

	// CLI mode also rejects corrupt MP4 output.
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cliBad, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: testBin,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_BAD_OUTPUT=1",
		}),
		RequestTimeout: 5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter cliBad: %v", err)
	}
	if _, err := cliBad.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "sunset",
	}); !errors.Is(err, ErrWanWorkerFailed) {
		t.Fatalf("expected ErrWanWorkerFailed for corrupt CLI video output, got %v", err)
	}
}

func TestWanVideoSecurityHardening(t *testing.T) {
	// 1. Rejects blocked short/override ExtraArgs and leading-dash executable names.
	for _, args := range [][]string{
		{"-H", "0.0.0.0"},
		{"-p", "9999"},
		{"--model=evil"},
		{"--model-dir=/etc"},
		{"--output=/tmp/pwn"},
		{"--output-path=/tmp/pwn"},
		{"--api-key=secret"},
		{"--config=/tmp/cfg"},
	} {
		if _, err := NewWanVideoAdapter(WanVideoConfig{ExtraArgs: args}); !errors.Is(err, ErrInvalidWanConfig) {
			t.Fatalf("NewWanVideoAdapter(ExtraArgs=%v) err=%v, want ErrInvalidWanConfig", args, err)
		}
	}
	if _, err := NewWanVideoAdapter(WanVideoConfig{BinaryPath: "-mlx-video"}); !errors.Is(err, ErrInvalidWanConfig) {
		t.Fatalf("leading-dash BinaryPath err=%v, want ErrInvalidWanConfig", err)
	}

	// 2. Rejects NaN/Inf guidance, invalid UTF-8 prompt, out-of-range num_frames, and HTTP 307 redirect.
	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data", http.StatusTemporaryRedirect)
	}))
	defer redirectSrv.Close()

	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BaseURL:    redirectSrv.URL,
		HTTPClient: &http.Client{Timeout: 2 * time.Second},
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	nan := math.NaN()
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:    PresetWan21T2V13BID,
		Prompt:   "forest",
		Guidance: &nan,
	}); !errors.Is(err, ErrInvalidVideoRequest) {
		t.Fatalf("NaN guidance err=%v, want ErrInvalidVideoRequest", err)
	}
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: string([]byte{0xff, 0xfe}),
	}); !errors.Is(err, ErrInvalidVideoRequest) {
		t.Fatalf("invalid UTF-8 prompt err=%v, want ErrInvalidVideoRequest", err)
	}
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:     PresetWan21T2V13BID,
		Prompt:    "forest",
		NumFrames: 500,
	}); !errors.Is(err, ErrInvalidVideoRequest) {
		t.Fatalf("oversized NumFrames err=%v, want ErrInvalidVideoRequest", err)
	}
	if _, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "forest",
	}); !errors.Is(err, ErrWanWorkerFailed) {
		t.Fatalf("307 redirect err=%v, want ErrWanWorkerFailed", err)
	}

	// 3. One-shot managed CLI strips host secrets AND reaps its grandchild process group on exit.
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	t.Setenv("LINGER_AUDIT_HOST_SECRET", "synthetic-audit-secret-value")
	t.Setenv("AWS_SECRET_ACCESS_KEY", "synthetic-aws-placeholder")
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("PYTHONSTARTUP", "/tmp/evil.py")

	tmpDir := t.TempDir()
	probeFile := filepath.Join(tmpDir, "wan_env_probe.txt")
	grandchildFile := filepath.Join(tmpDir, "wan_grandchild.pid")

	managed, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: testBin,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_SECRET_PROBE_FILE=" + probeFile,
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
		}),
		RequestTimeout:      10 * time.Second,
		GracefulStopTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter managed: %v", err)
	}
	defer func() { _ = managed.Close(context.Background()) }()

	if _, err := managed.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "quiet winter cabin",
	}); err != nil {
		t.Fatalf("managed video Generate: %v", err)
	}

	verdict, err := os.ReadFile(probeFile)
	if err != nil {
		t.Fatalf("read wan env probe: %v", err)
	}
	if string(verdict) != "CLEAN" {
		t.Fatalf("wan worker env probe = %q, want CLEAN", string(verdict))
	}

	pidRaw, err := os.ReadFile(grandchildFile)
	if err != nil {
		t.Fatalf("read wan grandchild pid: %v", err)
	}
	grandchildPID, err := strconv.Atoi(strings.TrimSpace(string(pidRaw)))
	if err != nil || grandchildPID <= 0 {
		t.Fatalf("invalid wan grandchild pid %q: %v", string(pidRaw), err)
	}
	assertGrandchildReaped(t, grandchildPID, 2*time.Second)

	// 4. Timeout kills in-flight CLI and reaps grandchild process group.
	timeoutGrandchildFile := filepath.Join(tmpDir, "wan_timeout_grandchild.pid")
	slowWan, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: testBin,
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_SLEEP_MS=10000",
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + timeoutGrandchildFile,
		}),
		RequestTimeout:      250 * time.Millisecond,
		GracefulStopTimeout: 200 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter slowWan: %v", err)
	}
	defer func() { _ = slowWan.Close(context.Background()) }()
	if _, err := slowWan.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "slow render",
	}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded on wan timeout, got %v", err)
	}
	if pidRaw, readErr := os.ReadFile(timeoutGrandchildFile); readErr == nil {
		if pid, convErr := strconv.Atoi(strings.TrimSpace(string(pidRaw))); convErr == nil && pid > 0 {
			assertGrandchildReaped(t, pid, 2*time.Second)
		}
	}
}

func TestWanLeadingHyphenPromptArgsSingleTokenAndOneShot(t *testing.T) {
	t.Parallel()
	preset := BuiltinVideoPresets()[0]
	cases := []struct {
		name           string
		prompt         string
		negativePrompt string
	}{
		{name: "dash_word", prompt: "-minimalist"},
		{name: "double_dash_help", prompt: "--help"},
		{name: "triple_dash_divider", prompt: "---"},
		{name: "single_char_flag", prompt: "-q"},
		{name: "unicode_dash_prompt", prompt: "-\u8d5b\u535a\u670b\u514b"},
		{name: "negative_dash_blurry", prompt: "ocean waves at sunrise", negativePrompt: "-blurry"},
		{name: "both_leading_hyphen", prompt: "-minimalist", negativePrompt: "-blurry"},
		{name: "leading_hyphen_with_equals", prompt: "-style=cinematic", negativePrompt: "--no-artifacts=1"},
		{name: "normal_prompt_and_negative", prompt: "snow falling softly over cedar trees", negativePrompt: "blurry, lowres"},
	}

	for _, tc := range cases {
		t.Run("builder/"+tc.name, func(t *testing.T) {
			args := buildWanCLIArgs(preset, VideoGenerateRequest{
				Model:          preset.ID,
				Prompt:         tc.prompt,
				NegativePrompt: tc.negativePrompt,
				Width:          preset.DefaultWidth,
				Height:         preset.DefaultHeight,
				FPS:            preset.DefaultFPS,
				NumFrames:      49,
				Steps:          preset.DefaultSteps,
			}, "/tmp/wan-model", "/tmp/out.mp4", nil)

			wantPrompt := "--prompt=" + tc.prompt
			if !slices.Contains(args, wantPrompt) {
				t.Fatalf("expected single token %q in args %v", wantPrompt, args)
			}
			if slices.Contains(args, "--prompt") {
				t.Fatalf("must not emit bare separate --prompt token in args %v", args)
			}
			if tc.negativePrompt != "" {
				wantNeg := "--negative-prompt=" + tc.negativePrompt
				if !slices.Contains(args, wantNeg) {
					t.Fatalf("expected single token %q in args %v", wantNeg, args)
				}
				if slices.Contains(args, "--negative-prompt") {
					t.Fatalf("must not emit bare separate --negative-prompt token in args %v", args)
				}
			} else if propMMHasFlag(args, "--negative-prompt") {
				t.Fatalf("unexpected --negative-prompt flag when NegativePrompt is empty: %v", args)
			}
		})
	}

	// End-to-end one-shot CLI execution through the argparse-like mock helper.
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	probeDir := t.TempDir()
	argsFile := filepath.Join(probeDir, "wan_hyphen_args.json")
	adapter, err := NewWanVideoAdapter(WanVideoConfig{
		BinaryPath: testBin,
		ModelDir:   filepath.Join(probeDir, "Wan2.1-T2V-1.3B-MLX"),
		Env: withFakeGoRaceSlice([]string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_ARGS_PROBE_FILE=" + argsFile,
		}),
		RequestTimeout:      10 * time.Second,
		GracefulStopTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	for _, tc := range cases {
		t.Run("oneshot/"+tc.name, func(t *testing.T) {
			res, genErr := adapter.Generate(t.Context(), VideoGenerateRequest{
				Model:          PresetWan21T2V13BID,
				Prompt:         tc.prompt,
				NegativePrompt: tc.negativePrompt,
			})
			if genErr != nil {
				t.Fatalf("Generate(prompt=%q, neg=%q) failed: %v", tc.prompt, tc.negativePrompt, genErr)
			}
			if res.ContentType != "video/mp4" || res.SizeBytes != len(tinyMP4) {
				t.Fatalf("unexpected video result: %+v", res)
			}
			rawArgs, readErr := os.ReadFile(argsFile)
			if readErr != nil {
				t.Fatalf("read wan args probe: %v", readErr)
			}
			var gotArgs []string
			if err := json.Unmarshal(rawArgs, &gotArgs); err != nil {
				t.Fatalf("decode wan args probe: %v", err)
			}
			wantPrompt := "--prompt=" + tc.prompt
			if !slices.Contains(gotArgs, wantPrompt) || slices.Contains(gotArgs, "--prompt") {
				t.Fatalf("expected exact single token %q without bare --prompt, got %v", wantPrompt, gotArgs)
			}
			if tc.negativePrompt != "" {
				wantNeg := "--negative-prompt=" + tc.negativePrompt
				if !slices.Contains(gotArgs, wantNeg) || slices.Contains(gotArgs, "--negative-prompt") {
					t.Fatalf("expected exact single token %q without bare --negative-prompt, got %v", wantNeg, gotArgs)
				}
			} else if propMMHasFlag(gotArgs, "--negative-prompt") {
				t.Fatalf("unexpected --negative-prompt flag when NegativePrompt is empty: %v", gotArgs)
			}
		})
	}
}

func TestOneShotAdmissionGateZeroValueAndCloseCancel(t *testing.T) {
	t.Parallel()

	// 1. Zero-value MFluxAdapter and WanVideoAdapter safely initialize closeCtx in beginInFlight
	// and unblock queued callers cleanly on Close().
	var zeroMFlux MFluxAdapter
	doneMFlux, mfluxCloseCtx, err := zeroMFlux.beginInFlight(PresetZImageTurboID, false)
	if err != nil || mfluxCloseCtx == nil {
		t.Fatalf("zero MFluxAdapter.beginInFlight = (%v, %v), want non-nil closeCtx", mfluxCloseCtx, err)
	}
	rel1, err := zeroMFlux.oneShotGate.acquire(
		context.Background(), mfluxCloseCtx, &zeroMFlux.mu, &zeroMFlux.closed, &zeroMFlux.cmd,
		"mflux adapter is closed", ErrMFluxSidecarFailed,
	)
	if err != nil {
		t.Fatalf("first zero MFlux oneShotGate.acquire: %v", err)
	}

	queuedCloseErr := make(chan error, 1)
	doneQueued, queuedCloseCtx, err := zeroMFlux.beginInFlight(PresetZImageTurboID, false)
	if err != nil {
		t.Fatalf("second zero MFluxAdapter.beginInFlight: %v", err)
	}
	go func() {
		defer doneQueued()
		_, qErr := zeroMFlux.oneShotGate.acquire(
			context.Background(), queuedCloseCtx, &zeroMFlux.mu, &zeroMFlux.closed, &zeroMFlux.cmd,
			"mflux adapter is closed", ErrMFluxSidecarFailed,
		)
		queuedCloseErr <- qErr
	}()
	deadline := time.Now().Add(time.Second)
	for zeroMFlux.oneShotGate.waiting() != 1 {
		if !time.Now().Before(deadline) {
			t.Fatal("timed out waiting for zero MFlux second caller to park on oneShotGate")
		}
		time.Sleep(2 * time.Millisecond)
	}

	closeDone := make(chan error, 1)
	go func() {
		closeDone <- zeroMFlux.Close(context.Background())
	}()

	select {
	case qErr := <-queuedCloseErr:
		if qErr == nil || !strings.Contains(qErr.Error(), "mflux adapter is closed") {
			t.Fatalf("queued zero MFlux acquire on Close = %v, want closed error", qErr)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("queued zero MFlux acquire did not wake on Close")
	}
	rel1()
	doneMFlux()
	if cErr := <-closeDone; cErr != nil {
		t.Fatalf("zero MFlux Close: %v", cErr)
	}

	// 2. Zero-value WanVideoAdapter rejects beginInFlight after Close().
	var zeroWan WanVideoAdapter
	if err := zeroWan.Close(context.Background()); err != nil {
		t.Fatalf("zero Wan Close: %v", err)
	}
	if _, _, err := zeroWan.beginInFlight(PresetWan21T2V13BID, false); err == nil || !strings.Contains(err.Error(), "wan video adapter is closed") {
		t.Fatalf("closed zero Wan beginInFlight = %v, want closed error", err)
	}
}
