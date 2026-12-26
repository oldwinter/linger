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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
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

func TestOCRGatewayAdapterLoopbackDescriptorSecurityAndEndToEnd(t *testing.T) {
	const token = "local-media-test-token-0123456789abcdef"
	var ocrCalls atomic.Int32
	var airgapErr atomic.Bool

	localMediaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/local-media/status":
			if r.URL.Query().Get("scope") != "ocr" {
				t.Error("expected OCR-only status, full status may start the multimodal manager")
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"ocr": map[string]any{
					"installed":       true,
					"running":         true,
					"model":           "pp-ocrv6-medium",
					"active_provider": "CoreMLExecutionProvider",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/ocr":
			ocrCalls.Add(1)
			if airgapErr.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":{"code":"AIRGAP_BLOCKED","message":"Air-Gapped Mode blocked OCR fetch"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text":       "Build passed 100%",
				"lines":      []map[string]any{{"text": "Build passed 100%", "confidence": 0.99, "box": [][]int{{0, 0}, {100, 0}, {100, 20}, {0, 20}}}},
				"latency_ms": 18,
				"provider":   "CoreMLExecutionProvider",
				"model":      "pp-ocrv6-medium",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer localMediaSrv.Close()

	stateDir := t.TempDir()
	mediaDir := filepath.Join(stateDir, "local-media")
	if err := os.MkdirAll(mediaDir, 0o700); err != nil {
		t.Fatalf("mkdir local-media: %v", err)
	}
	descBytes, _ := json.Marshal(map[string]any{
		"url":   localMediaSrv.URL,
		"token": token,
	})
	descPath := filepath.Join(mediaDir, "gateway.json")
	if err := os.WriteFile(descPath, descBytes, 0o600); err != nil {
		t.Fatalf("write gateway.json: %v", err)
	}

	adapter := &ocrGatewayAdapter{
		stateDir: stateDir,
		client:   newLoopbackOnlyGatewayClient(5 * time.Second),
	}
	models := adapter.ListOCRModels(context.Background())
	if len(models) != 1 || models[0].ID != "pp-ocrv6-medium" || models[0].Kind != unifiedgateway.ModelKindOCR {
		t.Fatalf("unexpected ListOCRModels: %+v", models)
	}

	// End-to-end via unifiedgateway.Service -> POST /v1/ocr.
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory:     t.TempDir(),
		OCR:                adapter,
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
	png := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
	req, _ := http.NewRequest(http.MethodPost, status.BaseURL+"/ocr", strings.NewReader(string(png)))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Build passed 100%") || ocrCalls.Load() != 1 {
		t.Fatalf("unexpected /v1/ocr response: status=%d calls=%d body=%s", res.StatusCode, ocrCalls.Load(), raw)
	}

	// Airgap error from local-media maps to HTTP 409 airgap_blocked.
	airgapErr.Store(true)
	req, _ = http.NewRequest(http.MethodPost, status.BaseURL+"/ocr", strings.NewReader(string(png)))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr airgap: %v", err)
	}
	raw, _ = io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "airgap_blocked") {
		t.Fatalf("expected 409 airgap_blocked, got status=%d body=%s", res.StatusCode, raw)
	}

	// Non-loopback URL in descriptor must fail closed with zero network dial.
	badDesc, _ := json.Marshal(map[string]any{
		"url":   "http://example.com:8080",
		"token": token,
	})
	if err := os.WriteFile(descPath, badDesc, 0o600); err != nil {
		t.Fatalf("write bad descriptor: %v", err)
	}
	if got := adapter.ListOCRModels(context.Background()); len(got) != 0 {
		t.Fatalf("expected non-loopback descriptor to fail closed, got %+v", got)
	}

	// Symlinked gateway.json must fail closed.
	targetFile := filepath.Join(stateDir, "real-gateway.json")
	_ = os.WriteFile(targetFile, descBytes, 0o600)
	_ = os.Remove(descPath)
	if err := os.Symlink(targetFile, descPath); err == nil {
		if got := adapter.ListOCRModels(context.Background()); len(got) != 0 {
			t.Fatalf("expected symlinked gateway.json to fail closed, got %+v", got)
		}
	}
}
