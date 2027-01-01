package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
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
	pngBytes := minimalValidTestPNG(t)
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

func TestCatalogAdapterRejectsInvalidModelIDs(t *testing.T) {
	adapter := &localModelsCatalogAdapter{}
	badIDs := []string{"", "--help", "-v", "../etc/passwd", "org/model", "bad model"}
	for _, bad := range badIDs {
		for _, tc := range []struct {
			name string
			fn   func(string) error
		}{
			{"DownloadModel", func(id string) error { return adapter.DownloadModel(context.Background(), id) }},
			{"CancelModelDownload", func(id string) error { return adapter.CancelModelDownload(context.Background(), id) }},
			{"RemoveModel", func(id string) error { return adapter.RemoveModel(context.Background(), id) }},
		} {
			err := tc.fn(bad)
			var gErr *unifiedgateway.GatewayError
			if !errors.As(err, &gErr) || gErr.Status != http.StatusBadRequest || gErr.Code != "INVALID_MODEL_ID" {
				t.Fatalf("%s(%q): want 400 INVALID_MODEL_ID, got %v", tc.name, bad, err)
			}
		}
	}
}

type countingRoundTripper struct {
	base  http.RoundTripper
	calls atomic.Int32
}

func (c *countingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	c.calls.Add(1)
	if c.base == nil {
		return nil, errors.New("unexpected outbound HTTP call")
	}
	return c.base.RoundTrip(req)
}

func TestOCRGatewayAdapterLoopbackDescriptorSecurityAndEndToEnd(t *testing.T) {
	const token = "local-media-test-token-0123456789abcdef"
	var ocrCalls atomic.Int32
	var airgapErr atomic.Bool
	var ocrLoaded atomic.Bool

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
					"loaded":          ocrLoaded.Load(),
					"model":           "pp-ocrv6-medium",
					"active_provider": "CoreMLExecutionProvider",
				},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/local-media/ocr":
			ocrCalls.Add(1)
			if airgapErr.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(`{"error":{"code":"AIRGAP_BLOCKED","message":"raw /Users/secret/path Air-Gapped Mode blocked OCR fetch"}}`))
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

	baseClient := newLoopbackOnlyGatewayClient(5 * time.Second)
	countingTransport := &countingRoundTripper{base: baseClient.Transport}
	adapter := &ocrGatewayAdapter{
		stateDir: stateDir,
		client: &http.Client{
			Transport:     countingTransport,
			Timeout:       5 * time.Second,
			CheckRedirect: baseClient.CheckRedirect,
		},
	}

	// Shared ONNX worker running without OCR loaded (loaded=false) MUST stay idle
	// and MUST NOT inflate Unified Gateway LoadedModelCount.
	models, err := adapter.ListOCRModels(context.Background())
	if err != nil {
		t.Fatalf("ListOCRModels idle: %v", err)
	}
	if len(models) != 1 || models[0].ID != "pp-ocrv6-medium" || models[0].Kind != unifiedgateway.ModelKindOCR || models[0].State != "idle" {
		t.Fatalf("expected idle OCR model when loaded=false, got %+v", models)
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

	if st := svc.Status(context.Background()); st.LoadedModelCount != 0 {
		t.Fatalf("expected LoadedModelCount=0 when OCR loaded=false, got %d", st.LoadedModelCount)
	}
	ocrLoaded.Store(true)
	if st := svc.Status(context.Background()); st.LoadedModelCount != 1 {
		t.Fatalf("expected LoadedModelCount=1 when OCR loaded=true, got %d", st.LoadedModelCount)
	}

	// Manual load/unload on production OCR adapter must return explicit 501 unsupported, never no-op success.
	for _, tc := range []struct {
		name     string
		fn       func() error
		wantCode string
	}{
		{name: "load", fn: func() error { return svc.LoadModel(context.Background(), "pp-ocrv6-medium") }, wantCode: "LOAD_UNSUPPORTED"},
		{name: "unload", fn: func() error { return svc.UnloadModel(context.Background(), "pp-ocrv6-medium") }, wantCode: "UNLOAD_UNSUPPORTED"},
	} {
		err := tc.fn()
		var gErr *unifiedgateway.GatewayError
		if !errors.As(err, &gErr) || gErr.Status != http.StatusNotImplemented || gErr.Code != tc.wantCode {
			t.Fatalf("%s on production OCR adapter: got %v, want 501 %s", tc.name, err, tc.wantCode)
		}
	}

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
	png := minimalValidTestPNG(t)
	req, _ := http.NewRequest(http.MethodPost, status.BaseURL+"/ocr", bytes.NewReader(png))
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

	// Airgap error from local-media maps to HTTP 409 airgap_blocked and redacts raw backend message.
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
	if strings.Contains(string(raw), "/Users/secret/path") {
		t.Fatalf("airgap error leaked raw backend diagnostic: %s", raw)
	}

	// Non-loopback URL in descriptor must fail closed with zero outbound HTTP attempts.
	badDesc, _ := json.Marshal(map[string]any{
		"url":   "http://example.com:8080",
		"token": token,
	})
	if err := os.WriteFile(descPath, badDesc, 0o600); err != nil {
		t.Fatalf("write bad descriptor: %v", err)
	}
	countingTransport.calls.Store(0)
	if got, listErr := adapter.ListOCRModels(context.Background()); len(got) != 0 || listErr == nil {
		t.Fatalf("expected non-loopback descriptor ListOCRModels to fail closed, got models=%+v err=%v", got, listErr)
	}
	if _, recErr := adapter.Recognize(context.Background(), unifiedgateway.OCRRecognizeInput{ModelID: "pp-ocrv6-medium", Image: png, MimeType: "image/png"}); recErr == nil {
		t.Fatal("expected non-loopback descriptor Recognize to fail closed")
	}
	if calls := countingTransport.calls.Load(); calls != 0 {
		t.Fatalf("non-loopback descriptor attempted %d outbound HTTP calls, want 0", calls)
	}

	// Symlinked gateway.json must fail closed with zero outbound HTTP attempts.
	targetFile := filepath.Join(stateDir, "real-gateway.json")
	_ = os.WriteFile(targetFile, descBytes, 0o600)
	_ = os.Remove(descPath)
	if err := os.Symlink(targetFile, descPath); err == nil {
		countingTransport.calls.Store(0)
		if got, listErr := adapter.ListOCRModels(context.Background()); len(got) != 0 || listErr == nil {
			t.Fatalf("expected symlinked gateway.json ListOCRModels to fail closed, got models=%+v err=%v", got, listErr)
		}
		if _, recErr := adapter.Recognize(context.Background(), unifiedgateway.OCRRecognizeInput{ModelID: "pp-ocrv6-medium", Image: png, MimeType: "image/png"}); recErr == nil {
			t.Fatal("expected symlinked gateway.json Recognize to fail closed")
		}
		if calls := countingTransport.calls.Load(); calls != 0 {
			t.Fatalf("symlinked gateway.json attempted %d outbound HTTP calls, want 0", calls)
		}
	}
}

func TestOCRGatewayAdapterProbeFailuresAndErrorRedaction(t *testing.T) {
	const token = "local-media-probe-token-0123456789abcdef"
	var statusMode atomic.Int32 // 0=ok, 1=500, 2=hang
	var ocrErrStatus atomic.Int32
	var ocrErrBody atomic.Value
	ocrErrBody.Store(`{"error":{"code":"LOCAL_MEDIA_FAILED","message":"Traceback: /Users/alice/.linger/onnx_server.py Bearer sk-secret-9999"}}`)

	probeEntered := make(chan struct{}, 4)
	releaseHang := make(chan struct{})
	defer close(releaseHang)

	localMediaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/local-media/status":
			switch statusMode.Load() {
			case 1:
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"error":{"code":"INTERNAL","message":"/Users/alice/private/state.db secret-token-xyz"}}`))
			case 2:
				select {
				case probeEntered <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
				case <-releaseHang:
				}
			default:
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ocr": map[string]any{
						"installed": true,
						"loaded":    true,
						"model":     "pp-ocrv6-medium",
					},
				})
			}
		case "/v1/local-media/ocr":
			w.Header().Set("Content-Type", "application/json")
			code := int(ocrErrStatus.Load())
			if code == 0 {
				code = http.StatusBadGateway
			}
			w.WriteHeader(code)
			_, _ = w.Write([]byte(ocrErrBody.Load().(string)))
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
	descBytes, _ := json.Marshal(map[string]any{"url": localMediaSrv.URL, "token": token})
	if err := os.WriteFile(filepath.Join(mediaDir, "gateway.json"), descBytes, 0o600); err != nil {
		t.Fatalf("write gateway.json: %v", err)
	}

	baseClient := newLoopbackOnlyGatewayClient(5 * time.Second)
	countingTransport := &countingRoundTripper{base: baseClient.Transport}
	adapter := &ocrGatewayAdapter{
		stateDir:     stateDir,
		probeTimeout: 60 * time.Millisecond,
		client: &http.Client{
			Transport:     countingTransport,
			Timeout:       5 * time.Second,
			CheckRedirect: baseClient.CheckRedirect,
		},
	}

	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory:     t.TempDir(),
		OCR:                adapter,
		AirgapEnabled:      func() bool { return true },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())
	svc.SetAirgapEnabled(true)

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	if _, err := svc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig port: %v", err)
	}
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	png := minimalValidTestPNG(t)

	// 1. Probe 5xx under Air-Gap MUST return 503 (never 404/409) for both default and explicit model.
	statusMode.Store(1)
	for _, urlPath := range []string{st.BaseURL + "/ocr", st.BaseURL + "/ocr?model=pp-ocrv6-medium"} {
		req, _ := http.NewRequest(http.MethodPost, urlPath, strings.NewReader(string(png)))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "image/png")
		res, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST %s: %v", urlPath, doErr)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("probe 5xx (%s): status=%d body=%s, want 503", urlPath, res.StatusCode, body)
		}
		if strings.Contains(string(body), "/Users/alice") || strings.Contains(string(body), "secret-token-xyz") {
			t.Fatalf("probe 5xx leaked backend body: %s", body)
		}
	}

	// 2. Probe timeout under Air-Gap MUST return 504 (never 404/409) for both default and explicit model.
	statusMode.Store(2)
	for _, urlPath := range []string{st.BaseURL + "/ocr", st.BaseURL + "/ocr?model=pp-ocrv6-medium"} {
		req, _ := http.NewRequest(http.MethodPost, urlPath, strings.NewReader(string(png)))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "image/png")
		res, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST %s: %v", urlPath, doErr)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusGatewayTimeout {
			t.Fatalf("probe timeout (%s): status=%d body=%s, want 504", urlPath, res.StatusCode, body)
		}
	}

	// 3. Context cancellation during probe MUST return context.Canceled (never missing weights).
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	countingTransport.calls.Store(0)
	if _, listErr := adapter.ListOCRModels(canceledCtx); !errors.Is(listErr, context.Canceled) {
		t.Fatalf("pre-canceled ListOCRModels err=%v, want context.Canceled", listErr)
	}
	if calls := countingTransport.calls.Load(); calls != 0 {
		t.Fatalf("pre-canceled ListOCRModels made %d HTTP calls, want 0", calls)
	}

	inFlightCtx, cancelInFlight := context.WithCancel(context.Background())
	adapterLong := &ocrGatewayAdapter{
		stateDir:     stateDir,
		probeTimeout: 5 * time.Second,
		client:       newLoopbackOnlyGatewayClient(5 * time.Second),
	}
	errCh := make(chan error, 1)
	go func() {
		_, e := adapterLong.ListOCRModels(inFlightCtx)
		errCh <- e
	}()
	select {
	case <-probeEntered:
	case <-time.After(2 * time.Second):
		cancelInFlight()
		t.Fatal("timed out waiting for in-flight probe to reach server")
	}
	cancelInFlight()
	select {
	case listErr := <-errCh:
		if !errors.Is(listErr, context.Canceled) {
			t.Fatalf("in-flight canceled ListOCRModels err=%v, want context.Canceled", listErr)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled ListOCRModels to return")
	}

	// 4. Worker failure error redaction: raw paths, tracebacks, secrets, and unknown codes must never leak.
	statusMode.Store(0)
	for _, tc := range []struct {
		name       string
		httpStatus int
		backendErr string
		wantStatus int
		wantCode   string
	}{
		{
			name:       "unknown_worker_502",
			httpStatus: http.StatusBadGateway,
			backendErr: `{"error":{"code":"INTERNAL_PY_TRACEBACK","message":"Traceback at /Users/alice/.linger/onnx_server.py Bearer sk-secret-9999"}}`,
			wantStatus: http.StatusBadGateway,
			wantCode:   "ocr_failed",
		},
		{
			name:       "known_invalid_input_redacted",
			httpStatus: http.StatusBadRequest,
			backendErr: `{"error":{"code":"INVALID_INPUT","message":"failed reading /Users/alice/secret.png Bearer sk-secret-9999"}}`,
			wantStatus: http.StatusBadRequest,
			wantCode:   "invalid_input",
		},
		{
			name:       "known_timeout_redacted",
			httpStatus: http.StatusGatewayTimeout,
			backendErr: `{"error":{"code":"LOCAL_MEDIA_TIMEOUT","message":"python /Users/alice/worker.py timed out with sk-secret-9999"}}`,
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   "ocr_timeout",
		},
		{
			name:       "known_busy_redacted",
			httpStatus: http.StatusTooManyRequests,
			backendErr: `{"error":{"code":"LOCAL_MEDIA_BUSY","message":"queue full /Users/alice/socket sk-secret-9999"}}`,
			wantStatus: http.StatusTooManyRequests,
			wantCode:   "ocr_busy",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ocrErrStatus.Store(int32(tc.httpStatus))
			ocrErrBody.Store(tc.backendErr)
			req, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/ocr", strings.NewReader(string(png)))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "image/png")
			res, doErr := http.DefaultClient.Do(req)
			if doErr != nil {
				t.Fatalf("POST /v1/ocr: %v", doErr)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", res.StatusCode, tc.wantStatus, raw)
			}
			bodyStr := string(raw)
			if !strings.Contains(bodyStr, `"`+tc.wantCode+`"`) {
				t.Fatalf("expected code %q in body=%s", tc.wantCode, bodyStr)
			}
			for _, forbidden := range []string{"/Users/alice", "Traceback", "sk-secret-9999", "INTERNAL_PY_TRACEBACK"} {
				if strings.Contains(bodyStr, forbidden) {
					t.Fatalf("public error response leaked %q: %s", forbidden, bodyStr)
				}
			}
		})
	}
}

func minimalValidTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode test png: %v", err)
	}
	return buf.Bytes()
}

func TestUnifiedGatewayImageSecurityFloorBlockedReturns503PreservesExposure(t *testing.T) {
	tmp := t.TempDir()
	fixturePNG := filepath.Join(tmp, "fixture.png")
	if err := os.WriteFile(fixturePNG, minimalValidTestPNG(t), 0o600); err != nil {
		t.Fatalf("write fixture png: %v", err)
	}
	stubBin := filepath.Join(tmp, multimodal.MFluxFlux2CLI)
	stubScript := "#!/bin/sh\n" +
		"out=\"\"\n" +
		"while [ \"$#\" -gt 0 ]; do\n" +
		"  if [ \"$1\" = \"--output\" ]; then out=\"$2\"; shift 2; continue; fi\n" +
		"  shift\n" +
		"done\n" +
		"cp \"" + fixturePNG + "\" \"$out\"\n"
	if err := os.WriteFile(stubBin, []byte(stubScript), 0o700); err != nil {
		t.Fatalf("write stub binary: %v", err)
	}

	var probeState atomic.Value
	probeState.Store(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  "0.25.0",
		PythonVersion: "3.12.8",
		PillowVersion: "12.1.1",
		Source:        "injected",
	})

	var unloadCount atomic.Int32
	var llmLoaded atomic.Bool
	llmLoaded.Store(true)
	var llmPinned atomic.Bool
	llmCtrl := multimodal.NewSnapshotLLMController(
		func() *wire.LocalModelsSnapshot {
			if !llmLoaded.Load() {
				return &wire.LocalModelsSnapshot{Available: true}
			}
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{ID: "resident-20b-llm", Engine: localmodels.EngineOMLX, State: "loaded", MemoryBytes: 14 << 30},
				},
			}
		},
		func(context.Context, string) error {
			unloadCount.Add(1)
			llmLoaded.Store(false)
			return nil
		},
	)
	llmCtrl.WithPinnedCheck(func(string) bool {
		return llmPinned.Load()
	})
	arbiter := multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
		HostTotalMemoryBytes: 24 << 30,
		SafeBudgetBytes:      14 << 30,
		PinnedBytes:          1 << 30,
		LLM:                  llmCtrl,
	})
	defer arbiter.Close()

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:                   stubBin,
		Arbiter:                      arbiter,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(context.Context, string) (multimodal.MFluxRuntimeProbe, error) {
			p, _ := probeState.Load().(multimodal.MFluxRuntimeProbe)
			return p, nil
		},
	})
	if err != nil {
		t.Fatalf("NewMFluxAdapter: %v", err)
	}
	mediaSvc, err := daemon.NewLocalMediaService(daemon.LocalMediaOptions{
		Arbiter:        arbiter,
		MFlux:          mfluxAdapter,
		StateDirectory: t.TempDir(),
	})
	if err != nil {
		t.Fatalf("NewLocalMediaService: %v", err)
	}
	defer func() { _ = mediaSvc.Close(context.Background()) }()

	gwStateDir := t.TempDir()
	gwSvc, _ := newDaemonUnifiedGateway(gwStateDir, nil, nil, "", nil, nil, mediaSvc)
	if gwSvc == nil {
		t.Fatal("newDaemonUnifiedGateway returned nil")
	}
	defer gwSvc.Close(context.Background())

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()

	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		Port: &port,
		ModelExposure: map[string]bool{
			multimodal.PresetFlux2Klein4BID: true,
		},
	}); err != nil {
		t.Fatalf("UpdateConfig expose flux2: %v", err)
	}
	snap, err := gwSvc.Start()
	if err != nil {
		t.Fatalf("gwSvc.Start: %v", err)
	}
	apiKey, _ := gwSvc.SecretAPIKey()
	if apiKey == "" {
		t.Fatal("SecretAPIKey returned empty key")
	}

	postImage := func(modelID string) (int, string) {
		body := `{"model":"` + modelID + `","prompt":"gateway security floor check","response_format":"b64_json"}`
		req, _ := http.NewRequestWithContext(t.Context(), http.MethodPost, snap.Endpoints.ImagesGenerations, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("POST /v1/images/generations: %v", doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		var errDoc struct {
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &errDoc)
		return resp.StatusCode, errDoc.Error.Code
	}

	getModelsBody := func() (int, string) {
		modelsReq, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, snap.BaseURL+"/models", nil)
		modelsReq.Header.Set("Authorization", "Bearer "+apiKey)
		modelsResp, modelsErr := http.DefaultClient.Do(modelsReq)
		if modelsErr != nil {
			t.Fatalf("GET /v1/models: %v", modelsErr)
		}
		modelsRaw, _ := io.ReadAll(modelsResp.Body)
		_ = modelsResp.Body.Close()
		return modelsResp.StatusCode, string(modelsRaw)
	}

	// 1. Exposed + Pillow 12.1.1 blocked surfaces state="failed" on GET /v1/models
	//    and returns HTTP 503 image_security_floor_blocked without evicting the LLM.
	modelsStatus, modelsBody := getModelsBody()
	if modelsStatus != http.StatusOK || !strings.Contains(modelsBody, `"id":"flux2-klein-4b"`) || !strings.Contains(modelsBody, `"state":"failed"`) {
		t.Fatalf("GET /v1/models blocked exposed = %d body=%s", modelsStatus, modelsBody)
	}
	statusBlocked, codeBlocked := postImage(multimodal.PresetFlux2Klein4BID)
	if statusBlocked != http.StatusServiceUnavailable || codeBlocked != multimodal.CodeImageSecurityFloorBlocked {
		t.Fatalf("exposed Pillow 12.1.1 blocked = (%d, %q), want (503, %s)", statusBlocked, codeBlocked, multimodal.CodeImageSecurityFloorBlocked)
	}

	// 2. Exposed + Python 3.10.14 blocked returns HTTP 503 image_security_floor_blocked.
	probeState.Store(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  "0.25.0",
		PythonVersion: "3.10.14",
		PillowVersion: "13.0.0",
		Source:        "injected",
	})
	statusOldPy, codeOldPy := postImage(multimodal.PresetFlux2Klein4BID)
	if statusOldPy != http.StatusServiceUnavailable || codeOldPy != multimodal.CodeImageSecurityFloorBlocked {
		t.Fatalf("exposed Python 3.10.14 blocked = (%d, %q), want (503, %s)", statusOldPy, codeOldPy, multimodal.CodeImageSecurityFloorBlocked)
	}

	// 3. Exposed + unverified probe returns HTTP 503 image_security_floor_blocked.
	probeState.Store(multimodal.MFluxRuntimeProbe{Source: "unknown"})
	statusUnver, codeUnver := postImage(multimodal.PresetFlux2Klein4BID)
	if statusUnver != http.StatusServiceUnavailable || codeUnver != multimodal.CodeImageSecurityFloorBlocked {
		t.Fatalf("exposed unverified probe = (%d, %q), want (503, %s)", statusUnver, codeUnver, multimodal.CodeImageSecurityFloorBlocked)
	}
	if unloadCount.Load() != 0 {
		t.Fatalf("security floor refusals evicted resident LLM %d times, want 0", unloadCount.Load())
	}

	// 4. Unexposed + blocked preserves exposure check (404 model_not_exposed).
	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		ModelExposure: map[string]bool{
			multimodal.PresetFlux2Klein4BID: false,
		},
	}); err != nil {
		t.Fatalf("UpdateConfig unexpose flux2: %v", err)
	}
	statusUnexposed, codeUnexposed := postImage(multimodal.PresetFlux2Klein4BID)
	if statusUnexposed != http.StatusNotFound || codeUnexposed != "model_not_exposed" {
		t.Fatalf("unexposed blocked runtime = (%d, %q), want (404, model_not_exposed)", statusUnexposed, codeUnexposed)
	}

	// 5. Re-expose + compliant runtime (Python 3.12.8, Pillow 13.0.0, mflux 0.25.0)
	//    restores state="idle" in /v1/models and passes security floor to execution.
	if _, err := gwSvc.UpdateConfig(context.Background(), unifiedgateway.ConfigPatch{
		ModelExposure: map[string]bool{
			multimodal.PresetFlux2Klein4BID: true,
		},
	}); err != nil {
		t.Fatalf("UpdateConfig re-expose flux2: %v", err)
	}
	probeState.Store(multimodal.MFluxRuntimeProbe{
		MFluxVersion:  "0.25.0",
		PythonVersion: "3.12.8",
		PillowVersion: "13.0.0",
		Source:        "injected",
	})
	healthyStatus, healthyBody := getModelsBody()
	if healthyStatus != http.StatusOK || !strings.Contains(healthyBody, `"id":"flux2-klein-4b"`) || !strings.Contains(healthyBody, `"state":"idle"`) {
		t.Fatalf("GET /v1/models compliant exposed = %d body=%s", healthyStatus, healthyBody)
	}
	statusOK, codeOK := postImage(multimodal.PresetFlux2Klein4BID)
	if statusOK != http.StatusOK || codeOK != "" {
		t.Fatalf("exposed compliant generation = (%d, %q), want (200, \"\")", statusOK, codeOK)
	}
	if unloadCount.Load() != 1 {
		t.Fatalf("compliant generation should soft-yield resident LLM once, got %d", unloadCount.Load())
	}

	// 5b. Existing MemoryArbiter 503 budget refusal is preserved when compliant
	//     runtime cannot fit alongside a pinned resident LLM.
	llmLoaded.Store(true)
	llmPinned.Store(true)
	statusBudget, codeBudget := postImage(multimodal.PresetFlux2Klein4BID)
	if statusBudget != http.StatusServiceUnavailable || codeBudget != strings.ToLower(localmodels.CodeMemoryArbiterInsufficientHeadroom) {
		t.Fatalf("exposed compliant pinned-LLM budget refusal = (%d, %q), want (503, %s)",
			statusBudget, codeBudget, strings.ToLower(localmodels.CodeMemoryArbiterInsufficientHeadroom))
	}

	// 6. Truly absent preset returns 404 model_not_found.
	statusMissing, codeMissing := postImage("nonexistent-image-model")
	if statusMissing != http.StatusNotFound || codeMissing != "model_not_found" {
		t.Fatalf("absent model = (%d, %q), want (404, model_not_found)", statusMissing, codeMissing)
	}
}

func TestUnifiedGatewayListImageModelsRespectsCancellationAndDeduplicatesTimeouts(t *testing.T) {
	stubBin := filepath.Join(t.TempDir(), multimodal.MFluxFlux2CLI)
	if err := os.WriteFile(stubBin, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatalf("write stub binary: %v", err)
	}

	var probeCalls atomic.Int32
	var shouldHang atomic.Bool
	shouldHang.Store(true)

	mfluxAdapter, err := multimodal.NewMFluxAdapter(multimodal.MFluxConfig{
		BinaryPath:                   stubBin,
		ProbeTimeout:                 30 * time.Millisecond,
		RequireVerifiedSecurityFloor: true,
		RuntimeProbe: func(ctx context.Context, _ string) (multimodal.MFluxRuntimeProbe, error) {
			probeCalls.Add(1)
			if shouldHang.Load() {
				<-ctx.Done()
				return multimodal.MFluxRuntimeProbe{Source: "unknown"}, ctx.Err()
			}
			return multimodal.MFluxRuntimeProbe{
				MFluxVersion:  "0.25.0",
				PythonVersion: "3.12.8",
				PillowVersion: "13.0.0",
				Source:        "injected",
			}, nil
		},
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
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = mediaSvc.Close(ctx)
	}()

	adapter := &imageGatewayAdapter{media: mediaSvc}

	// 1. Already-canceled caller context must start 0 probes.
	canceledCtx, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if got := adapter.ListImageModels(canceledCtx); len(got) != 0 {
		t.Fatalf("ListImageModels(canceled) returned %d models, want 0", len(got))
	}
	if calls := probeCalls.Load(); calls != 0 {
		t.Fatalf("ListImageModels(canceled) started %d probes, want 0", calls)
	}

	// 2. Live caller context with a timed-out single binary must run only 1 probe, not 3.
	modelsTimedOut := adapter.ListImageModels(t.Context())
	if len(modelsTimedOut) != 2 {
		t.Fatalf("ListImageModels(timeout) len = %d, want 2", len(modelsTimedOut))
	}
	for _, m := range modelsTimedOut {
		if m.State != "failed" {
			t.Fatalf("timed-out model %s state = %q, want failed", m.ID, m.State)
		}
	}
	if calls := probeCalls.Load(); calls != 1 {
		t.Fatalf("ListImageModels(timeout) started %d probes for single binary, want 1", calls)
	}

	// 3. Subsequent request retries cleanly once the transient hang clears.
	shouldHang.Store(false)
	modelsRecovered := adapter.ListImageModels(t.Context())
	if len(modelsRecovered) != 2 {
		t.Fatalf("ListImageModels(recovered) len = %d, want 2", len(modelsRecovered))
	}
	for _, m := range modelsRecovered {
		if m.State != "idle" {
			t.Fatalf("recovered model %s state = %q, want idle", m.ID, m.State)
		}
	}
	if calls := probeCalls.Load(); calls != 2 {
		t.Fatalf("total probe calls after recovery = %d, want 2", calls)
	}
}
