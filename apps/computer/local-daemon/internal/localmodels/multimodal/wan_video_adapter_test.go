package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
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
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// tinyMP4 is a minimal valid ISO BMFF MP4 header used across mock worker tests.
var tinyMP4 = []byte{
	0x00, 0x00, 0x00, 0x18, // box size 24
	'f', 't', 'y', 'p', // ISO BMFF ftyp box
	'i', 's', 'o', 'm', // major brand
	0x00, 0x00, 0x02, 0x00, // minor version
	'i', 's', 'o', 'm', 'm', 'p', '4', '1',
}

func runMockWanHelperProcess(args []string) {
	host := DefaultWanVideoHost
	port := "0"
	model := ""
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--host":
			if i+1 < len(args) {
				host = args[i+1]
				i++
			}
		case "--port":
			if i+1 < len(args) {
				port = args[i+1]
				i++
			}
		case "--model":
			if i+1 < len(args) {
				model = args[i+1]
				i++
			}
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
	if grandchildFile := os.Getenv("LINGER_TEST_SPAWN_GRANDCHILD_FILE"); grandchildFile != "" {
		if selfExe, exeErr := os.Executable(); exeErr == nil {
			child := exec.Command(selfExe)
			child.Env = []string{"LINGER_TEST_SLEEP_GRANDCHILD=1"}
			if startErr := child.Start(); startErr == nil {
				_ = os.WriteFile(grandchildFile, []byte(strconv.Itoa(child.Process.Pid)), 0o600)
			}
		}
	}
	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		os.Exit(2)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","model":"` + model + `"}`))
	})
	mux.HandleFunc("/v1/videos/generations", func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyMP4)},
			},
		})
	})
	srv := &http.Server{Handler: mux}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt)
	go func() {
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()
	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		os.Exit(3)
	}
	os.Exit(0)
}

func TestWanVideoConfigRejectsNonLoopbackAndTraversal(t *testing.T) {
	badConfigs := []struct {
		name string
		cfg  WanVideoConfig
	}{
		{name: "remote base_url", cfg: WanVideoConfig{BaseURL: "http://192.168.1.50:9100"}},
		{name: "https base_url", cfg: WanVideoConfig{BaseURL: "https://127.0.0.1:9100"}},
		{name: "missing port", cfg: WanVideoConfig{BaseURL: "http://127.0.0.1"}},
		{name: "binary path traversal", cfg: WanVideoConfig{BinaryPath: "../../bin/evil"}},
		{name: "binary shell injection", cfg: WanVideoConfig{BinaryPath: "mlx-video;rm -rf /"}},
		{name: "extra arg host override", cfg: WanVideoConfig{ExtraArgs: []string{"--host=0.0.0.0"}}},
		{name: "extra arg port override", cfg: WanVideoConfig{ExtraArgs: []string{"--port=9999"}}},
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

	// Missing binary must return actionable hint without unloading any LLM.
	status := adapter.Status()
	if status.Installed || status.InstallHint == "" || len(status.Presets) != 1 {
		t.Fatalf("unexpected uninstalled status: %+v", status)
	}
	_, err = adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:  PresetWan21T2V13BID,
		Prompt: "a red fox running through snow",
	})
	if !errors.Is(err, ErrWanVideoNotInstalled) {
		t.Fatalf("Generate error = %v, want ErrWanVideoNotInstalled", err)
	}
	if !strings.Contains(err.Error(), "LINGER_LOCAL_MEDIA_WAN_BIN") {
		t.Fatalf("expected actionable install hint, got %q", err.Error())
	}
	if unloaded := llm.unloadedIDs(); len(unloaded) != 0 {
		t.Fatalf("expected zero LLM unloads on missing binary / rejected model, got %v", unloaded)
	}
}

func TestWanVideoOneShotSubprocessAcquiresExclusiveLeaseAndExitsImmediately(t *testing.T) {
	t.Setenv("LINGER_TEST_WAN_HELPER", "1")
	testBin, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}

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
		BinaryPath:          testBin,
		Env:                 []string{"LINGER_TEST_WAN_HELPER=1"},
		Arbiter:             arbiter,
		StartupTimeout:      5 * time.Second,
		RequestTimeout:      10 * time.Second,
		GracefulStopTimeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWanVideoAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	res, err := adapter.Generate(t.Context(), VideoGenerateRequest{
		Model:           PresetWan21T2V13BID,
		Prompt:          "snow falling softly over cedar trees",
		DurationSeconds: 3,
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

	// Process MUST have exited immediately to return 100% of Metal unified RAM.
	if adapter.Running() {
		t.Fatal("expected one-shot Wan2.1 worker process to exit immediately after generation")
	}
	if status := arbiter.Status(); status.ActiveLeases != 0 || status.ExclusiveActive {
		t.Fatalf("expected ExclusiveLease released after worker exit, got %+v", status)
	}
}

func TestWanVideoConcurrentCallsSerializeUnderExclusiveLease(t *testing.T) {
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

func TestWanVideoRejectsInvalidPayloadBytes(t *testing.T) {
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
		Model:  PresetWan21T2V13BID,
		Prompt: "sunset",
	}); !errors.Is(err, ErrWanWorkerFailed) {
		t.Fatalf("expected ErrWanWorkerFailed for invalid video bytes, got %v", err)
	}
}

func TestWanVideoSecurityHardening(t *testing.T) {
	// 1. Rejects blocked short/override ExtraArgs and leading-dash executable names.
	for _, args := range [][]string{
		{"-H", "0.0.0.0"},
		{"-p", "9999"},
		{"--model=evil"},
		{"--output=/tmp/pwn"},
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

	// 3. One-shot managed worker strips host secrets AND reaps its grandchild process group on exit.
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
		Env: []string{
			"LINGER_TEST_WAN_HELPER=1",
			"LINGER_TEST_SECRET_PROBE_FILE=" + probeFile,
			"LINGER_TEST_SPAWN_GRANDCHILD_FILE=" + grandchildFile,
		},
		StartupTimeout:      5 * time.Second,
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
	if runtime.GOOS != "windows" {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if err := syscall.Kill(grandchildPID, 0); errors.Is(err, syscall.ESRCH) {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		_ = syscall.Kill(grandchildPID, syscall.SIGKILL)
		t.Fatalf("grandchild pid %d survived one-shot Wan worker exit (process group not reaped)", grandchildPID)
	}
}
