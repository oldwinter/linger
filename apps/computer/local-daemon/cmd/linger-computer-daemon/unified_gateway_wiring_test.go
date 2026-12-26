package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type fakePiSpecLookup struct {
	specs map[string]localmodels.DirectPiModelSpec
}

func (f fakePiSpecLookup) PiSpecForModel(piModel string) (localmodels.DirectPiModelSpec, bool) {
	spec, ok := f.specs[strings.ToLower(localmodels.NormalizeLocalPiModel(piModel))]
	return spec, ok
}

func TestBuildGatewayModelInfoSharedOMLXBaseURLIsolation(t *testing.T) {
	const sharedURL = "http://127.0.0.1:8000/v1"
	lookup := fakePiSpecLookup{
		specs: map[string]localmodels.DirectPiModelSpec{
			"localmodels-omlx/alpha-hidden": {
				PiModel: "localmodels-omlx/alpha-hidden",
				Model:   "alpha-served",
				BaseURL: sharedURL,
			},
			"localmodels-omlx/beta-exposed": {
				PiModel: "localmodels-omlx/beta-exposed",
				Model:   "beta-served",
				BaseURL: sharedURL,
			},
		},
	}

	alpha := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-alpha",
		Name:     "Alpha",
		PiModel:  "localmodels-omlx/alpha-hidden",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)
	beta := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-beta",
		Name:     "Beta",
		PiModel:  "localmodels-omlx/beta-exposed",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)

	if alpha.ServedModel != "alpha-served" || beta.ServedModel != "beta-served" {
		t.Fatalf("expected distinct ServedModels on shared BaseURL, got alpha=%q beta=%q", alpha.ServedModel, beta.ServedModel)
	}

	// A third row sharing the exact same BaseURL without a matching PiSpec MUST
	// fail closed (empty BaseURL & ServedModel) rather than borrowing alpha's spec!
	orphan := buildGatewayModelInfo(wire.LocalModel{
		ID:       "omlx-orphan",
		Name:     "Orphan",
		PiModel:  "localmodels-omlx/gamma-missing",
		State:    "loaded",
		Engine:   "omlx",
		Endpoint: &wire.LocalModelEndpoint{BaseURL: sharedURL},
	}, lookup)
	if orphan.BaseURL != "" || orphan.ServedModel != "" {
		t.Fatalf("expected fail-closed empty BaseURL/ServedModel when PiSpec missing, got BaseURL=%q ServedModel=%q", orphan.BaseURL, orphan.ServedModel)
	}
}

func TestLocalModelsCatalogAdapterOMLXIdleEmbeddingColdLoadAndNoDuplicates(t *testing.T) {
	var loaded atomic.Bool
	var loadCalls atomic.Int32
	var unloadCalls atomic.Int32
	var embedCalls atomic.Int32

	omlxServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && (r.URL.Path == "/health" || r.URL.Path == "/v1/health"):
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/v1/models/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []map[string]any{
					{
						"id":          "team/sample-embedding",
						"model_type":  "embedding",
						"loaded":      loaded.Load(),
						"memory_size": 256 << 20,
					},
				},
			})
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/load"):
			loadCalls.Add(1)
			loaded.Store(true)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"loaded"}`))
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/unload"):
			unloadCalls.Add(1)
			loaded.Store(false)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"unloaded"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/v1/embeddings":
			embedCalls.Add(1)
			if !loaded.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"message":"model not loaded"}}`))
				return
			}
			var body struct {
				Model string   `json:"model"`
				Input []string `json:"input"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Model != "team/sample-embedding" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":{"message":"wrong served model"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"object": "list",
				"model":  body.Model,
				"data": []map[string]any{
					{"object": "embedding", "index": 0, "embedding": []float64{0.25, 0.75}},
				},
				"usage": map[string]any{"prompt_tokens": 4, "total_tokens": 4},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer omlxServer.Close()

	modelsDir := t.TempDir()
	descriptorPath := filepath.Join(modelsDir, "omlx-runtime.json")
	backend, err := localmodels.NewOMLXBackend(localmodels.OMLXConfig{
		BaseURL:               omlxServer.URL,
		APIKey:                "test-omlx-key",
		RuntimeDescriptorPath: descriptorPath,
	})
	if err != nil {
		t.Fatalf("NewOMLXBackend: %v", err)
	}
	if _, _, err := backend.Snapshot(context.Background(), time.Now()); err != nil {
		t.Fatalf("initial backend.Snapshot: %v", err)
	}

	adapter := &localModelsCatalogAdapter{
		omlxBackend:    func() *localmodels.OMLXBackend { return backend },
		localModelsDir: modelsDir,
	}

	// 1. Live catalog MUST contain exactly ONE canonical row ("team--sample-embedding",
	//    state="idle"), with ZERO duplicate raw-name ("team/sample-embedding") rows
	//    even though RuntimeDescriptor and omlx-runtime.json are populated.
	models := adapter.ListModels(context.Background())
	if len(models) != 1 {
		t.Fatalf("expected exactly 1 embedding model row (no duplicates), got %d: %+v", len(models), models)
	}
	if models[0].ID != "team--sample-embedding" || models[0].ServedModel != "team/sample-embedding" || models[0].State != "idle" {
		t.Fatalf("unexpected initial embedding row: %+v", models[0])
	}

	// 2. First cold POST /v1/embeddings MUST auto-load idle embedding model,
	//    immediately refresh catalog state, and return HTTP 200 on the first try.
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory:     t.TempDir(),
		Catalog:            adapter,
		Lifecycle:          adapter,
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	if _, err := svc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig port: %v", err)
	}
	status, err := svc.Start()
	if err != nil {
		t.Fatalf("svc.Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	req, _ := http.NewRequest(
		http.MethodPost,
		status.BaseURL+"/embeddings",
		strings.NewReader(`{"model":"team--sample-embedding","input":"cold load test"}`),
	)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	rawResp, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("expected HTTP 200 on first cold /v1/embeddings call, got %d: %s", res.StatusCode, rawResp)
	}
	if loadCalls.Load() != 1 || embedCalls.Load() != 1 {
		t.Fatalf("expected 1 load and 1 embed call, got load=%d embed=%d", loadCalls.Load(), embedCalls.Load())
	}

	// Catalog must now show the single canonical row as loaded.
	afterLoad := adapter.ListModels(context.Background())
	if len(afterLoad) != 1 || afterLoad[0].State != "loaded" {
		t.Fatalf("expected 1 loaded embedding row after cold load, got %+v", afterLoad)
	}

	// 3. UnloadModel must immediately refresh catalog back to idle.
	if err := adapter.UnloadModel(context.Background(), "team--sample-embedding"); err != nil {
		t.Fatalf("UnloadModel: %v", err)
	}
	afterUnload := adapter.ListModels(context.Background())
	if unloadCalls.Load() != 1 || len(afterUnload) != 1 || afterUnload[0].State != "idle" {
		t.Fatalf("expected 1 idle embedding row after unload, got unloadCalls=%d models=%+v", unloadCalls.Load(), afterUnload)
	}

	// 4. Fallback to disk omlx-runtime.json only when live backend is absent,
	//    emitting the same canonical normalized ID.
	if _, err := os.Stat(descriptorPath); err != nil {
		t.Fatalf("expected omlx-runtime.json descriptor to exist: %v", err)
	}
	fallbackAdapter := &localModelsCatalogAdapter{localModelsDir: modelsDir}
	fallbackModels := fallbackAdapter.ListModels(context.Background())
	if len(fallbackModels) != 1 || fallbackModels[0].ID != "team--sample-embedding" || fallbackModels[0].ServedModel != "team/sample-embedding" {
		t.Fatalf("unexpected disk fallback embedding models: %+v", fallbackModels)
	}
}

func TestSpeechGatewayAdapterRejectsUnsupportedPrompt(t *testing.T) {
	adapter := &speechGatewayAdapter{speech: &localmodels.SpeechLibrary{}}
	_, err := adapter.Transcribe(context.Background(), unifiedgateway.SpeechTranscribeInput{
		ModelID: "sensevoice-small",
		Prompt:  "domain terminology hint",
		Audio:   []byte("RIFFfake"),
	})
	var gErr *unifiedgateway.GatewayError
	if !errors.As(err, &gErr) || gErr.Status != http.StatusBadRequest {
		t.Fatalf("expected 400 GatewayError for unsupported prompt, got %v", err)
	}
}

func TestParseDaemonArgsStandaloneGateway(t *testing.T) {
	parsed, err := parseDaemonArgs([]string{"--config", "/tmp/standalone.json", "--standalone-gateway"})
	if err != nil {
		t.Fatalf("parseDaemonArgs: %v", err)
	}
	if !parsed.standaloneGateway || !parsed.gatewayOnly || parsed.configPath != "/tmp/standalone.json" {
		t.Fatalf("unexpected parsed args: %+v", parsed)
	}
}

func TestImageGatewayAdapterGeneratesFromLocalMedia(t *testing.T) {
	pngBytes := []byte("\x89PNG\r\n\x1a\nmock-image")
	fakeMFlux := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(pngBytes)
	}))
	defer fakeMFlux.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BaseURL: fakeMFlux.URL,
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer mediaSvc.Close(context.Background())

	adapter := &imageGatewayAdapter{media: mediaSvc}
	models := adapter.ListImageModels(context.Background())
	if len(models) == 0 {
		t.Fatal("expected attached mflux adapter to advertise built-in image presets")
	}
	out, err := adapter.GenerateImages(context.Background(), unifiedgateway.ImageGenerateInput{
		ModelID:        multimodal.PresetFlux2Klein4BID,
		Prompt:         "minimalist ceramic mug",
		Width:          512,
		Height:         512,
		N:              1,
		ResponseFormat: "b64_json",
	})
	if err != nil {
		t.Fatalf("GenerateImages: %v", err)
	}
	if len(out.Data) != 1 || out.Data[0].B64JSON == "" {
		t.Fatalf("unexpected GenerateImages output: %+v", out)
	}
}

func TestCatalogAdapterDownloadHonorsAirgap(t *testing.T) {
	_, _ = airgap.SetEnabled(true, "test", false)
	airgap.ResetBlockedCount()
	networkactivity.Device.Clear("")
	defer func() {
		_, _ = airgap.SetEnabled(false, "test", false)
		airgap.ResetBlockedCount()
		networkactivity.Device.Clear("")
	}()

	adapter := &localModelsCatalogAdapter{}
	err := adapter.DownloadModel(context.Background(), "qwen3.5-9b")
	var gErr *unifiedgateway.GatewayError
	if !errors.As(err, &gErr) || gErr.Code != "AIRGAP_BLOCKED" || gErr.Status != http.StatusForbidden {
		t.Fatalf("expected 403 AIRGAP_BLOCKED, got %v", err)
	}
	events := networkactivity.Device.Snapshot("")
	foundBlocked := false
	for _, ev := range events {
		if ev.Source == networkactivity.SourceModel && ev.Kind == "download" && ev.State == "blocked" && ev.Reason == networkactivity.ReasonBlockedByAirgap {
			foundBlocked = true
		}
	}
	if !foundBlocked {
		t.Fatalf("expected blocked_by_airgap networkactivity event, got %+v", events)
	}
}
