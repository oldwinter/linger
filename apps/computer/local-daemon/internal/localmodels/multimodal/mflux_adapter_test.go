package multimodal

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

// tinyPNG is a valid 1x1 PNG image used across mock sidecar tests.
var tinyPNG = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
	0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
	0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
	0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
	0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
	0x42, 0x60, 0x82,
}

func TestMain(m *testing.M) {
	if os.Getenv("LINGER_TEST_MFLUX_HELPER") == "1" {
		runMockMFluxHelperProcess(os.Args[1:])
		return
	}
	if os.Getenv("LINGER_TEST_WAN_HELPER") == "1" {
		runMockWanHelperProcess(os.Args[1:])
		return
	}
	os.Exit(m.Run())
}

func runMockMFluxHelperProcess(args []string) {
	host := DefaultMFluxHost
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
	ln, err := net.Listen("tcp", net.JoinHostPort(host, port))
	if err != nil {
		os.Exit(2)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","model":"` + model + `"}`))
	})
	mux.HandleFunc("/v1/images/generations", func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)},
			},
		})
	})
	mux.HandleFunc("/v1/images/edits", func(w http.ResponseWriter, r *http.Request) {
		defer func() { _ = r.Body.Close() }()
		if err := r.ParseMultipartForm(MaxReferenceImageBytes); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		file, _, err := r.FormFile("image")
		if err != nil {
			http.Error(w, "missing image", http.StatusBadRequest)
			return
		}
		_, _ = io.ReadAll(file)
		_ = file.Close()
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(tinyPNG)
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

func TestMFluxConfigRejectsNonLoopbackAndInjection(t *testing.T) {
	badConfigs := []struct {
		name string
		cfg  MFluxConfig
	}{
		{name: "remote base_url", cfg: MFluxConfig{BaseURL: "http://192.168.1.10:9000"}},
		{name: "https base_url", cfg: MFluxConfig{BaseURL: "https://127.0.0.1:9000"}},
		{name: "base_url missing port", cfg: MFluxConfig{BaseURL: "http://127.0.0.1"}},
		{name: "binary path traversal", cfg: MFluxConfig{BinaryPath: "../evil/mflux"}},
		{name: "binary shell injection", cfg: MFluxConfig{BinaryPath: "mflux;rm -rf /"}},
		{name: "extra arg host override", cfg: MFluxConfig{ExtraArgs: []string{"--host=0.0.0.0"}}},
		{name: "extra arg shell meta", cfg: MFluxConfig{ExtraArgs: []string{"--foo|cat"}}},
		{name: "port out of range", cfg: MFluxConfig{Port: 70000}},
	}
	for _, tc := range badConfigs {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewMFluxAdapter(tc.cfg); !errors.Is(err, ErrInvalidMFluxConfig) {
				t.Fatalf("NewMFluxAdapter(%s) error = %v, want ErrInvalidMFluxConfig", tc.name, err)
			}
		})
	}
}

func TestMFluxMissingBinaryReturnsActionableHintWithoutUnloadingLLM(t *testing.T) {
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
	adapter, err := NewMFluxAdapter(MFluxConfig{
		Arbiter: arbiter,
		LookPath: func(string) (string, error) {
			return "", errors.New("executable file not found in $PATH")
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}

	status := adapter.Status()
	if status.Installed || status.InstallHint == "" || len(status.Presets) != 2 {
		t.Fatalf("unexpected missing-mflux status: %+v", status)
	}

	_, err = adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "a red fox in snow",
	})
	if !errors.Is(err, ErrMFluxNotInstalled) {
		t.Fatalf("expected ErrMFluxNotInstalled, got %v", err)
	}
	if !strings.Contains(err.Error(), "uv tool install mflux") {
		t.Fatalf("missing actionable install hint in error: %v", err)
	}
	if len(llm.unloadedIDs()) != 0 {
		t.Fatalf("missing mflux must not unload loaded LLM, got unloaded=%v", llm.unloadedIDs())
	}
}

func TestMFluxOnDemandLifecycleAndIdleAutoDestroy(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	t.Setenv("LINGER_TEST_MFLUX_HELPER", "1")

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

	adapter, err := NewMFluxAdapter(MFluxConfig{
		BinaryPath:     exe,
		IdleTTL:        120 * time.Millisecond,
		StartupTimeout: 5 * time.Second,
		RequestTimeout: 5 * time.Second,
		Arbiter:        arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	defer func() { _ = adapter.Close(context.Background()) }()

	if adapter.Running() {
		t.Fatal("sidecar should not run before first request (on-demand)")
	}

	// 1. Text-to-image generation triggers on-demand start + soft-yield of 20B LLM.
	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "minimalist studio photograph of a ceramic teacup",
	})
	if err != nil {
		t.Fatalf("Generate flux2-klein-4b: %v", err)
	}
	if res.ContentType != "image/png" || res.SizeBytes != len(tinyPNG) || res.SHA256 == "" {
		t.Fatalf("unexpected image result: %+v", res)
	}
	if res.ArbiterStrategy != StrategySoftYield || res.YieldReason != "yielded_to_modality:image" {
		t.Fatalf("expected SoftYield for 20B + flux2-klein-4b, got strategy=%s reason=%q", res.ArbiterStrategy, res.YieldReason)
	}
	if !adapter.Running() {
		t.Fatal("sidecar should stay warm immediately after generation until IdleTTL elapses")
	}

	// 2. Instruction edit with reference PNG reuses warm flux2-klein-4b sidecar.
	editRes, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetFlux2Klein4BID,
		Prompt:              "turn the teacup cobalt blue",
		ReferenceImageBytes: tinyPNG,
	})
	if err != nil {
		t.Fatalf("Generate edit: %v", err)
	}
	if editRes.ContentType != "image/png" || editRes.SizeBytes != len(tinyPNG) {
		t.Fatalf("unexpected edit result: %+v", editRes)
	}

	// 3. After IdleTTL elapses with zero active jobs, sidecar auto-destroys to free Metal RAM.
	deadline := time.Now().Add(3 * time.Second)
	for adapter.Running() && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if adapter.Running() {
		t.Fatal("expected mflux sidecar to auto-destroy after IdleTTL")
	}
}

func TestMFluxAttachedMockServerAndValidation(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.Path != "/v1/images/generations" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": []map[string]string{
				{"b64_json": base64.StdEncoding.EncodeToString(tinyPNG)},
			},
		})
	}))
	defer srv.Close()

	llm := &fakeLLMController{
		models: []LoadedModelInfo{
			{ID: "qwen3.5-9b-oq4e", Engine: localmodels.EngineOMLX, MemoryBytes: giBFloat(7.5), State: "loaded"},
		},
	}
	arbiter := NewMemoryArbiter(ArbiterConfig{
		HostTotalMemoryBytes: 24 * giB,
		PinnedBytes:          giBFloat(1.3),
		LLM:                  llm,
	})
	adapter, err := NewMFluxAdapter(MFluxConfig{
		BaseURL:    srv.URL,
		HTTPClient: srv.Client(),
		Arbiter:    arbiter,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter attached: %v", err)
	}

	// z-image-turbo (5.5 GiB) + 9B (7.5 GiB) + pinned (1.3 GiB) = 14.3 GiB <= 15.5 GiB -> Coexist!
	res, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetZImageTurboID,
		Prompt: "a minimalist bookstore poster with bold clean lettering",
		Width:  1024,
		Height: 1024,
		Steps:  9,
	})
	if err != nil {
		t.Fatalf("Generate z-image-turbo: %v", err)
	}
	if res.ArbiterStrategy != StrategyCoexist || len(res.YieldedModels) != 0 {
		t.Fatalf("expected Coexist, got %s yielded=%v", res.ArbiterStrategy, res.YieldedModels)
	}
	if hits.Load() != 1 {
		t.Fatalf("hits = %d, want 1", hits.Load())
	}

	// Validation rejections: unknown model, edit on z-image-turbo, invalid dimensions, bad reference bytes.
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  "../escape",
		Prompt: "fox",
	}); !errors.Is(err, ErrUnknownImagePreset) {
		t.Fatalf("expected ErrUnknownImagePreset, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetZImageTurboID,
		Prompt:              "edit",
		ReferenceImageBytes: tinyPNG,
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for edit on z-image-turbo, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:               PresetFlux2Klein4BID,
		Prompt:              "edit",
		ReferenceImageBytes: []byte("not-an-image"),
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for non-image reference bytes, got %v", err)
	}
	if _, err := adapter.Generate(t.Context(), ImageGenerateRequest{
		Model:  PresetFlux2Klein4BID,
		Prompt: "fox",
		Width:  1000, // not divisible by 16
	}); !errors.Is(err, ErrInvalidImageRequest) {
		t.Fatalf("expected ErrInvalidImageRequest for non-multiple-of-16 width, got %v", err)
	}
}
