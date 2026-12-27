package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func TestIssue2616OCRCacheEvictsUninstalledModelsAndAlignsAliases(t *testing.T) {
	var mu sync.Mutex
	var currentModels []ModelInfo
	var failProbe atomic.Bool

	ocr := &fakeOCRProvider{
		listFn: func(context.Context) ([]ModelInfo, error) {
			if failProbe.Load() {
				return nil, &GatewayError{
					Code:    "ocr_unavailable",
					Message: "Local OCR runtime is unavailable on this computer.",
					Status:  http.StatusServiceUnavailable,
				}
			}
			mu.Lock()
			defer mu.Unlock()
			out := make([]ModelInfo, len(currentModels))
			copy(out, currentModels)
			return out, nil
		},
	}

	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                ocr,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	// 1. Live snapshot discovers custom-ocr-v1; outage classifies it as 503.
	mu.Lock()
	currentModels = []ModelInfo{{
		ID:           "custom-ocr-v1",
		Name:         "Custom OCR v1",
		Kind:         ModelKindOCR,
		Capabilities: []string{CapabilityOCR},
		State:        "idle",
		Installed:    true,
	}}
	mu.Unlock()
	_ = svc.Models(context.Background())

	// Absent legacy aliases MUST return 404 consistently in healthy AND unavailable states.
	for _, alias := range []string{"pp-ocrv6", "pp-ocrv6-medium-onnx", "pp-ocrv6-medium"} {
		for _, op := range []struct {
			name string
			fn   func(string) error
		}{
			{name: "LoadModel", fn: func(id string) error { return svc.LoadModel(context.Background(), id) }},
			{name: "UnloadModel", fn: func(id string) error { return svc.UnloadModel(context.Background(), id) }},
		} {
			failProbe.Store(false)
			var gErr *GatewayError
			if err := op.fn(alias); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
				t.Fatalf("healthy %s(%q) = %v, want 404 MODEL_NOT_FOUND", op.name, alias, err)
			}
			failProbe.Store(true)
			gErr = nil
			if err := op.fn(alias); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
				t.Fatalf("unavailable %s(%q) = %v, want 404 MODEL_NOT_FOUND", op.name, alias, err)
			}
		}
	}

	// Currently discovered model returns 503 during outage.
	failProbe.Store(true)
	var gErr *GatewayError
	if err := svc.LoadModel(context.Background(), "custom-ocr-v1"); !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "ocr_unavailable" {
		t.Fatalf("LoadModel(custom-ocr-v1) during outage = %v, want 503 ocr_unavailable", err)
	}

	// 2. Model replaced by custom-ocr-v2 on next live snapshot: custom-ocr-v1 MUST be evicted.
	failProbe.Store(false)
	mu.Lock()
	currentModels = []ModelInfo{{
		ID:           "custom-ocr-v2",
		Name:         "Custom OCR v2",
		Kind:         ModelKindOCR,
		Capabilities: []string{CapabilityOCR},
		State:        "idle",
		Installed:    true,
	}}
	mu.Unlock()
	_ = svc.Models(context.Background())

	failProbe.Store(true)
	gErr = nil
	if err := svc.LoadModel(context.Background(), "custom-ocr-v1"); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
		t.Fatalf("evicted LoadModel(custom-ocr-v1) during outage = %v, want 404 MODEL_NOT_FOUND", err)
	}
	gErr = nil
	if err := svc.LoadModel(context.Background(), "custom-ocr-v2"); !errors.As(err, &gErr) || gErr.Status != http.StatusServiceUnavailable || gErr.Code != "ocr_unavailable" {
		t.Fatalf("active LoadModel(custom-ocr-v2) during outage = %v, want 503 ocr_unavailable", err)
	}

	// 3. All OCR models uninstalled (empty snapshot): previously cached models MUST be evicted.
	failProbe.Store(false)
	mu.Lock()
	currentModels = nil
	mu.Unlock()
	_ = svc.Models(context.Background())

	failProbe.Store(true)
	for _, id := range []string{"custom-ocr-v2", "pp-ocrv6-medium"} {
		gErr = nil
		if err := svc.LoadModel(context.Background(), id); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
			t.Fatalf("after empty snapshot LoadModel(%q) during outage = %v, want 404 MODEL_NOT_FOUND", id, err)
		}
		gErr = nil
		if err := svc.UnloadModel(context.Background(), id); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
			t.Fatalf("after empty snapshot UnloadModel(%q) during outage = %v, want 404 MODEL_NOT_FOUND", id, err)
		}
	}

	// 4. Cold-start (before any live snapshot): absent aliases still return 404, only defaultOCRModelID returns 503.
	coldSvc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                nil,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService cold: %v", err)
	}
	defer coldSvc.Close(context.Background())

	for _, alias := range []string{"pp-ocrv6", "pp-ocrv6-medium-onnx"} {
		gErr = nil
		if err := coldSvc.LoadModel(context.Background(), alias); !errors.As(err, &gErr) || gErr.Status != http.StatusNotFound || gErr.Code != "MODEL_NOT_FOUND" {
			t.Fatalf("cold nil-OCR LoadModel(%q) = %v, want 404 MODEL_NOT_FOUND", alias, err)
		}
	}
}

func TestIssue2616OCRExplicitUnknownModelClassification(t *testing.T) {
	validPNG := buildValid1x1PNG(t)

	// 1. OCR nil: explicit unknown model -> 404 model_not_found, default/recognized -> 503 ocr_unavailable.
	_, baseNil, apiKeyNil, _, _ := newOCRTestService(t, nil, nil)
	for _, tc := range []struct {
		url        string
		wantStatus int
		wantCode   string
	}{
		{url: baseNil + "/ocr?model=nonexistent-llm", wantStatus: http.StatusNotFound, wantCode: "model_not_found"},
		{url: baseNil + "/ocr?model=pp-ocrv6-medium", wantStatus: http.StatusServiceUnavailable, wantCode: "ocr_unavailable"},
		{url: baseNil + "/ocr", wantStatus: http.StatusServiceUnavailable, wantCode: "ocr_unavailable"},
	} {
		req, _ := http.NewRequest(http.MethodPost, tc.url, bytes.NewReader(validPNG))
		req.Header.Set("Authorization", "Bearer "+apiKeyNil)
		req.Header.Set("Content-Type", "image/png")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", tc.url, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("POST %s invalid JSON: %v (%s)", tc.url, err, raw)
		}
		errObj, _ := doc["error"].(map[string]any)
		if res.StatusCode != tc.wantStatus || errObj["code"] != tc.wantCode {
			t.Fatalf("POST %s: status=%d code=%v, want %d %s (body=%s)", tc.url, res.StatusCode, errObj["code"], tc.wantStatus, tc.wantCode, raw)
		}
	}

	// 2. OCR probe failure under Air-Gap: explicit unknown model -> 404 model_not_found, recognized -> 503 ocr_unavailable.
	failOCR := &fakeOCRProvider{
		listFn: func(context.Context) ([]ModelInfo, error) {
			return nil, &GatewayError{
				Code:    "ocr_unavailable",
				Message: "Local OCR runtime is unavailable on this computer.",
				Status:  http.StatusServiceUnavailable,
			}
		},
	}
	svcFail, baseFail, apiKeyFail, _, _ := newOCRTestService(t, failOCR, func() bool { return true })
	svcFail.SetAirgapEnabled(true)

	for _, tc := range []struct {
		url        string
		wantStatus int
		wantCode   string
	}{
		{url: baseFail + "/ocr?model=nonexistent-llm", wantStatus: http.StatusNotFound, wantCode: "model_not_found"},
		{url: baseFail + "/ocr?model=pp-ocrv6-medium", wantStatus: http.StatusServiceUnavailable, wantCode: "ocr_unavailable"},
		{url: baseFail + "/ocr", wantStatus: http.StatusServiceUnavailable, wantCode: "ocr_unavailable"},
	} {
		req, _ := http.NewRequest(http.MethodPost, tc.url, bytes.NewReader(validPNG))
		req.Header.Set("Authorization", "Bearer "+apiKeyFail)
		req.Header.Set("Content-Type", "image/png")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", tc.url, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("POST %s invalid JSON: %v (%s)", tc.url, err, raw)
		}
		errObj, _ := doc["error"].(map[string]any)
		if res.StatusCode != tc.wantStatus || errObj["code"] != tc.wantCode {
			t.Fatalf("POST %s: status=%d code=%v, want %d %s (body=%s)", tc.url, res.StatusCode, errObj["code"], tc.wantStatus, tc.wantCode, raw)
		}
	}
}

func TestIssue2616ASRTranscriptionFailureSanitizesRawProviderError(t *testing.T) {
	speech := &fakeSpeechProvider{
		models: []ModelInfo{{
			ID:           "funasr-nano",
			Name:         "FunASR Nano",
			Kind:         ModelKindAudioTranscription,
			Capabilities: []string{CapabilityAudioTranscription},
			State:        "loaded",
			Engine:       "funasr-onnx",
			Installed:    true,
		}},
		transcribeFn: func(context.Context, SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
			return SpeechTranscribeOutput{}, errors.New("sidecar crash at /Users/alice/.linger/speech.py Bearer sk-secret-12345")
		},
	}
	_, baseURL, apiKey, _, _ := newMultimodalTestService(t, &fakeCatalog{}, speech, nil)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("model", "funasr-nano")
	fw, _ := mw.CreateFormFile("file", "sample.wav")
	_, _ = fw.Write([]byte("RIFFfakewav"))
	_ = mw.Close()

	req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/transcriptions", &body)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/audio/transcriptions: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("status=%d, want 502 (body=%s)", res.StatusCode, raw)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("invalid JSON: %v (body=%s)", err, raw)
	}
	errObj, ok := doc["error"].(map[string]any)
	if !ok {
		t.Fatalf("expected error object, got %s", raw)
	}
	if gotCode, _ := errObj["code"].(string); gotCode != "transcription_failed" {
		t.Fatalf("error.code=%q, want transcription_failed (body=%s)", gotCode, raw)
	}
	for _, secret := range []string{"/Users/alice", "sk-secret-12345", "speech.py"} {
		if strings.Contains(string(raw), secret) {
			t.Fatalf("transcription_failed response leaked internal detail %q: %s", secret, raw)
		}
	}
}
