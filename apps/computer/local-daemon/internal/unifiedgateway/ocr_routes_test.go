package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeOCRProvider struct {
	mu          sync.Mutex
	models      []ModelInfo
	recognizeFn func(ctx context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error)
}

func (f *fakeOCRProvider) ListOCRModels(context.Context) []ModelInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ModelInfo, len(f.models))
	copy(out, f.models)
	return out
}

func (f *fakeOCRProvider) Recognize(ctx context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
	if f.recognizeFn != nil {
		return f.recognizeFn(ctx, req)
	}
	return OCRRecognizeOutput{
		Text: "Invoice Total: $42.00",
		Lines: []OCRLine{{
			Text:       "Invoice Total: $42.00",
			Confidence: 0.98,
			Box:        [][]int{{10, 10}, {210, 10}, {210, 38}, {10, 38}},
		}},
		LatencyMs: 24,
		Provider:  "CoreMLExecutionProvider",
		Model:     req.ModelID,
	}, nil
}

func minimalValidPNGBytes() []byte {
	return []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d}
}

func newOCRTestService(
	t *testing.T,
	ocr OCRProvider,
	airgapFn func() bool,
) (*Service, string, string, *[]recordedActivity, *sync.Mutex) {
	t.Helper()
	var actMu sync.Mutex
	var activities []recordedActivity
	if airgapFn == nil {
		airgapFn = func() bool { return false }
	}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        &fakeCatalog{},
		OCR:            ocr,
		AirgapEnabled:  airgapFn,
		DiscoverLANIPs: func() []string { return nil },
		RecordActivity: func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64) {
			actMu.Lock()
			activities = append(activities, recordedActivity{
				kind:          kind,
				modelTarget:   modelTarget,
				boundary:      boundary,
				state:         state,
				sentBytes:     sentBytes,
				receivedBytes: receivedBytes,
			})
			actMu.Unlock()
		},
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen free port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig port: %v", err)
	}
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	return svc, snap.BaseURL, apiKey, &activities, &actMu
}

func TestOCREndpointMultipartJSONAndRawBinary(t *testing.T) {
	var seenInputs []OCRRecognizeInput
	var seenMu sync.Mutex
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:             "pp-ocrv6-medium",
			Name:           "PP-OCRv6 Medium (ONNX)",
			Kind:           ModelKindOCR,
			Capabilities:   []string{CapabilityOCR},
			State:          "loaded",
			Engine:         "onnx-runtime",
			MaxConcurrency: 2,
			Installed:      true,
		}},
		recognizeFn: func(_ context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
			seenMu.Lock()
			seenInputs = append(seenInputs, req)
			seenMu.Unlock()
			return OCRRecognizeOutput{
				Text: "Error: connection refused",
				Lines: []OCRLine{{
					Text:       "Error: connection refused",
					Confidence: 0.97,
					Box:        [][]int{{0, 0}, {120, 0}, {120, 20}, {0, 20}},
				}},
				LatencyMs: 31,
				Provider:  "CoreMLExecutionProvider",
				Model:     req.ModelID,
			}, nil
		},
	}

	svc, baseURL, apiKey, activities, actMu := newOCRTestService(t, ocr, nil)

	// 1. Status exposes /v1/ocr and /v1/models surfaces ocr capability.
	snap := svc.Status(context.Background())
	if !strings.HasSuffix(snap.Endpoints.OCR, "/v1/ocr") {
		t.Fatalf("expected Status.Endpoints.OCR to end with /v1/ocr, got %q", snap.Endpoints.OCR)
	}
	modelsReq, _ := http.NewRequest(http.MethodGet, baseURL+"/models", nil)
	modelsReq.Header.Set("Authorization", "Bearer "+apiKey)
	modelsRes, err := http.DefaultClient.Do(modelsReq)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	var modelsDoc struct {
		Data []struct {
			ID     string `json:"id"`
			Linger struct {
				Kind         string          `json:"kind"`
				Capabilities map[string]bool `json:"capabilities"`
			} `json:"linger"`
		} `json:"data"`
	}
	_ = json.NewDecoder(modelsRes.Body).Decode(&modelsDoc)
	_ = modelsRes.Body.Close()
	if len(modelsDoc.Data) != 1 || modelsDoc.Data[0].ID != "pp-ocrv6-medium" ||
		modelsDoc.Data[0].Linger.Kind != ModelKindOCR || !modelsDoc.Data[0].Linger.Capabilities["ocr"] {
		t.Fatalf("unexpected /v1/models OCR projection: %+v", modelsDoc.Data)
	}

	// 2. Multipart upload with default model omitted & "file" field.
	var mpBody bytes.Buffer
	mw := multipart.NewWriter(&mpBody)
	fw, _ := mw.CreateFormFile("file", "capture.png")
	_, _ = fw.Write(minimalValidPNGBytes())
	_ = mw.Close()
	req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", &mpBody)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr multipart: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("multipart OCR status=%d body=%s", res.StatusCode, raw)
	}
	var parsed struct {
		Object    string    `json:"object"`
		Model     string    `json:"model"`
		Text      string    `json:"text"`
		Lines     []OCRLine `json:"lines"`
		LatencyMs int64     `json:"latency_ms"`
		Provider  string    `json:"provider"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("decode OCR JSON: %v (body=%s)", err, raw)
	}
	if parsed.Object != "ocr" || parsed.Model != "pp-ocrv6-medium" || parsed.Text != "Error: connection refused" || len(parsed.Lines) != 1 {
		t.Fatalf("unexpected OCR response: %+v", parsed)
	}

	// 3. JSON base64 with data URI prefix and response_format=text.
	jpegBytes := []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}
	jsonPayload, _ := json.Marshal(map[string]any{
		"image_base64":    "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpegBytes),
		"model":           "pp-ocrv6-medium",
		"response_format": "text",
	})
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(jsonPayload))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr json text: %v", err)
	}
	raw, _ = io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK || string(raw) != "Error: connection refused" {
		t.Fatalf("JSON text OCR status=%d body=%q", res.StatusCode, raw)
	}

	// 4. Raw image/webp binary upload.
	webpBytes := []byte("RIFF\x12\x00\x00\x00WEBPVP8 ")
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(webpBytes))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/webp")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr raw webp: %v", err)
	}
	raw, _ = io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("raw webp OCR status=%d body=%s", res.StatusCode, raw)
	}

	// Verify normalized detected MIME types passed to OCRProvider.
	seenMu.Lock()
	if len(seenInputs) != 3 || seenInputs[0].MimeType != "image/png" || seenInputs[1].MimeType != "image/jpeg" || seenInputs[2].MimeType != "image/webp" {
		t.Fatalf("unexpected OCR provider inputs: %+v", seenInputs)
	}
	seenMu.Unlock()

	// Verify privacy-safe networkactivity kind="ocr".
	actMu.Lock()
	ocrCompleteCount := 0
	for _, ev := range *activities {
		if ev.kind == "ocr" && ev.modelTarget == "pp-ocrv6-medium" && ev.state == "complete" {
			ocrCompleteCount++
		}
	}
	actMu.Unlock()
	if ocrCompleteCount != 3 {
		t.Fatalf("expected 3 ocr complete networkactivity events, got %d (%+v)", ocrCompleteCount, *activities)
	}
}

func TestOCREndpointSizeLimitMagicBytesAndAirgap(t *testing.T) {
	airgapOn := atomic.Bool{}
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:             "pp-ocrv6-medium",
			Name:           "PP-OCRv6 Medium",
			Kind:           ModelKindOCR,
			Capabilities:   []string{CapabilityOCR},
			State:          "loaded",
			Engine:         "onnx-runtime",
			MaxConcurrency: 2,
			Installed:      true,
		}},
	}
	svc, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, airgapOn.Load)

	// 1. Invalid magic bytes -> 400 invalid_image.
	badJSON := `{"image_base64":"` + base64.StdEncoding.EncodeToString([]byte("not-an-image-at-all")) + `"}`
	req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", strings.NewReader(badJSON))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST invalid magic: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid magic status=%d, want 400", res.StatusCode)
	}

	// 2. Exact 12 MiB PNG passes; 12 MiB + 1 byte is rejected with 413.
	exact12MiB := make([]byte, maxOCRImageBytes)
	copy(exact12MiB, minimalValidPNGBytes())
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(exact12MiB))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST exact 12 MiB: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("exact 12 MiB status=%d, want 200", res.StatusCode)
	}

	over12MiB := make([]byte, maxOCRImageBytes+1)
	copy(over12MiB, minimalValidPNGBytes())
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(over12MiB))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST 12 MiB+1: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("12 MiB+1 raw status=%d, want 413", res.StatusCode)
	}

	// 3. Method not allowed -> 405.
	req, _ = http.NewRequest(http.MethodGet, baseURL+"/ocr", nil)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/ocr: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("GET /v1/ocr status=%d, want 405", res.StatusCode)
	}

	// 4. Air-Gap active: installed local OCR still works on loopback with 0 outbound traffic.
	airgapOn.Store(true)
	svc.SetAirgapEnabled(true)
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(minimalValidPNGBytes()))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr airgap installed: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("airgap installed OCR status=%d, want 200", res.StatusCode)
	}

	// 5. Air-Gap active with OCR model uninstalled -> 409 airgap_blocked (never cloud fallback).
	ocr.mu.Lock()
	ocr.models = nil
	ocr.mu.Unlock()
	req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(minimalValidPNGBytes()))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/ocr airgap absent: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusConflict || !strings.Contains(string(raw), "airgap_blocked") {
		t.Fatalf("airgap absent OCR status=%d body=%s, want 409 airgap_blocked", res.StatusCode, raw)
	}
}

func TestOCREndpointHiddenModelAndConcurrencyGate(t *testing.T) {
	startedCh := make(chan struct{}, 1)
	releaseCh := make(chan struct{})
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:             "pp-ocrv6-medium",
			Name:           "PP-OCRv6 Medium",
			Kind:           ModelKindOCR,
			Capabilities:   []string{CapabilityOCR},
			State:          "loaded",
			Engine:         "onnx-runtime",
			MaxConcurrency: 1,
			Installed:      true,
		}},
		recognizeFn: func(ctx context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
			select {
			case startedCh <- struct{}{}:
			default:
			}
			select {
			case <-releaseCh:
				return OCRRecognizeOutput{Text: "ok", Model: req.ModelID}, nil
			case <-ctx.Done():
				return OCRRecognizeOutput{}, ctx.Err()
			}
		},
	}

	svc, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)

	// Start one in-flight OCR request and verify second concurrent call waits cleanly.
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	doOCR := func() {
		defer wg.Done()
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(minimalValidPNGBytes()))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "image/png")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			statuses <- 0
			return
		}
		_ = res.Body.Close()
		statuses <- res.StatusCode
	}
	wg.Add(2)
	go doOCR()
	<-startedCh
	go doOCR()
	time.Sleep(30 * time.Millisecond)
	close(releaseCh)
	wg.Wait()
	close(statuses)
	for code := range statuses {
		if code != http.StatusOK {
			t.Fatalf("concurrent OCR status=%d, want 200", code)
		}
	}
	if active := svc.ActiveRequestCount(); active != 0 {
		t.Fatalf("expected 0 active requests after drain, got %d", active)
	}

	// Hidden OCR model -> 404 when explicitly named.
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"pp-ocrv6-medium": false},
	}); err != nil {
		t.Fatalf("hide OCR model: %v", err)
	}
	req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr?model=pp-ocrv6-medium", bytes.NewReader(minimalValidPNGBytes()))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST hidden OCR model: %v", err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("hidden OCR model status=%d, want 404", res.StatusCode)
	}
}

func TestAudioTranscriptionsVerboseJSONSegments(t *testing.T) {
	dur := 6.5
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
		transcribeFn: func(_ context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
			return SpeechTranscribeOutput{
				Text:     "connection timeout at step three",
				Language: "en",
				Duration: &dur,
				Model:    req.ModelID,
				Segments: []SpeechTranscribeSegment{
					{Start: 0.4, End: 2.1, Text: "connection timeout"},
					{Start: 2.3, End: 4.8, Text: "at step three"},
				},
			}, nil
		},
	}

	_, baseURL, apiKey, _, _ := newMultimodalTestService(t, &fakeCatalog{}, speech, nil)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	_ = mw.WriteField("model", "funasr-nano")
	_ = mw.WriteField("response_format", "verbose_json")
	fw, _ := mw.CreateFormFile("file", "repro.wav")
	_, _ = fw.Write([]byte("RIFFfakewav"))
	_ = mw.Close()

	req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/transcriptions", &body)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /v1/audio/transcriptions verbose_json: %v", err)
	}
	raw, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("verbose_json status=%d body=%s", res.StatusCode, raw)
	}
	var doc struct {
		Task     string  `json:"task"`
		Language string  `json:"language"`
		Duration float64 `json:"duration"`
		Text     string  `json:"text"`
		Segments []struct {
			ID    int     `json:"id"`
			Start float64 `json:"start"`
			End   float64 `json:"end"`
			Text  string  `json:"text"`
		} `json:"segments"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("decode verbose_json: %v (body=%s)", err, raw)
	}
	if doc.Task != "transcribe" || doc.Language != "en" || doc.Duration != 6.5 || len(doc.Segments) != 2 {
		t.Fatalf("unexpected verbose_json payload: %+v", doc)
	}
	if doc.Segments[0].ID != 0 || doc.Segments[0].Start != 0.4 || doc.Segments[0].Text != "connection timeout" ||
		doc.Segments[1].ID != 1 || doc.Segments[1].End != 4.8 {
		t.Fatalf("unexpected verbose_json segments: %+v", doc.Segments)
	}
}

type countingOCRProvider struct {
	fakeOCRProvider
	probes atomic.Int32
}

func (p *countingOCRProvider) ListOCRModels(ctx context.Context) []ModelInfo {
	p.probes.Add(1)
	return p.fakeOCRProvider.ListOCRModels(ctx)
}

func TestCanonicalInferenceSkipsUnrelatedOCRProbes(t *testing.T) {
	ocr := &countingOCRProvider{}
	ocr.models = []ModelInfo{{ID: "ocr", Kind: ModelKindOCR, Installed: true, ServedModel: "shared"}}
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog: &fakeCatalog{models: []ModelInfo{{
			ID: "chat", State: "loaded", Installed: true, BaseURL: "http://127.0.0.1:8000/v1", ServedModel: "shared",
		}}},
		Speech: &fakeSpeechProvider{models: []ModelInfo{{
			ID: "asr", Kind: ModelKindAudioTranscription, Installed: true,
		}}},
		OCR:                ocr,
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close(context.Background())
	ocr.probes.Store(0)
	chat, err := svc.prepareModel(t.Context(), "chat", nil)
	if err != nil {
		t.Fatal(err)
	}
	chat.Release()
	asr, err := svc.prepareAuxiliaryModel(t.Context(), "asr", CapabilityAudioTranscription)
	if err != nil {
		t.Fatal(err)
	}
	asr.Release()
	if calls := ocr.probes.Load(); calls != 0 {
		t.Fatalf("chat and ASR triggered %d unrelated local media status probes", calls)
	}
	// Alias resolution must still account for collisions across providers.
	_, err = svc.prepareModel(t.Context(), "shared", nil)
	var resolution *resolutionError
	if !errors.As(err, &resolution) || resolution.Code != "ambiguous_model" {
		t.Fatalf("expected ambiguous model, got %v", err)
	}
}
