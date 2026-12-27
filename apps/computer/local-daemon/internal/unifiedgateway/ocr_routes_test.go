package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeOCRProvider struct {
	mu          sync.Mutex
	models      []ModelInfo
	listFn      func(ctx context.Context) ([]ModelInfo, error)
	recognizeFn func(ctx context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error)
}

func (f *fakeOCRProvider) ListOCRModels(ctx context.Context) ([]ModelInfo, error) {
	if f.listFn != nil {
		return f.listFn(ctx)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ModelInfo, len(f.models))
	copy(out, f.models)
	return out, nil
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
	img := image.NewRGBA(image.Rect(0, 0, 1, 1))
	img.Set(0, 0, color.RGBA{R: 255, G: 255, B: 255, A: 255})
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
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
	jpegBytes := buildValid1x1JPEG(t)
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
	webpBytes := buildValidWebPVP8L1x1()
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
	enteredCh := make(chan int32, 2)
	releaseFirst := make(chan struct{})
	var inFlight atomic.Int32
	var peak atomic.Int32
	var enterCount atomic.Int32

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
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				prev := peak.Load()
				if cur <= prev || peak.CompareAndSwap(prev, cur) {
					break
				}
			}
			callNum := enterCount.Add(1)
			enteredCh <- callNum
			if callNum == 1 {
				select {
				case <-releaseFirst:
				case <-ctx.Done():
					return OCRRecognizeOutput{}, ctx.Err()
				}
			}
			return OCRRecognizeOutput{Text: "ok", Model: req.ModelID}, nil
		},
	}

	svc, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)
	client := &http.Client{Timeout: 5 * time.Second}

	// Start one in-flight OCR request and observe the second request demonstrably
	// queued in the per-model limiter while the first holds the provider.
	var wg sync.WaitGroup
	statuses := make(chan int, 2)
	doOCR := func() {
		defer wg.Done()
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(minimalValidPNGBytes()))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "image/png")
		res, err := client.Do(req)
		if err != nil {
			statuses <- 0
			return
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		statuses <- res.StatusCode
	}

	wg.Add(1)
	go doOCR()
	select {
	case firstCall := <-enteredCh:
		if firstCall != 1 {
			close(releaseFirst)
			wg.Wait()
			t.Fatalf("unexpected first call number %d", firstCall)
		}
	case <-time.After(5 * time.Second):
		close(releaseFirst)
		wg.Wait()
		t.Fatal("timed out waiting for first OCR request to enter provider")
	}

	wg.Add(1)
	go doOCR()

	// Wait boundedly until request 2 is actively queued in svc.limiter while
	// request 1 still holds the single slot. Fail immediately if request 2 enters early.
	queueDeadline := time.NewTimer(5 * time.Second)
	defer queueDeadline.Stop()
	pollTick := time.NewTicker(time.Millisecond)
	defer pollTick.Stop()
	queued := false
	for !queued {
		select {
		case secondEarly := <-enteredCh:
			close(releaseFirst)
			wg.Wait()
			t.Fatalf("second OCR request entered provider concurrently (call %d) while first still held slot", secondEarly)
		case <-queueDeadline.C:
			close(releaseFirst)
			wg.Wait()
			t.Fatal("timed out waiting for second OCR request to queue behind limiter")
		case <-pollTick.C:
			svc.limiter.mu.Lock()
			g := svc.limiter.gates["pp-ocrv6-medium"]
			if g != nil && g.active == 1 && len(g.waiters) == 1 {
				queued = true
			}
			svc.limiter.mu.Unlock()
		}
	}
	if cur := inFlight.Load(); cur != 1 {
		close(releaseFirst)
		wg.Wait()
		t.Fatalf("inFlight while second queued = %d, want 1", cur)
	}
	if calls := enterCount.Load(); calls != 1 {
		close(releaseFirst)
		wg.Wait()
		t.Fatalf("enterCount while second queued = %d, want 1", calls)
	}

	close(releaseFirst)

	select {
	case secondCall := <-enteredCh:
		if secondCall != 2 {
			wg.Wait()
			t.Fatalf("unexpected second call number %d", secondCall)
		}
	case <-time.After(5 * time.Second):
		wg.Wait()
		t.Fatal("timed out waiting for queued second OCR request to enter provider")
	}

	wg.Wait()
	close(statuses)
	for code := range statuses {
		if code != http.StatusOK {
			t.Fatalf("concurrent OCR status=%d, want 200", code)
		}
	}
	if gotPeak := peak.Load(); gotPeak != 1 {
		t.Fatalf("peak OCR concurrency = %d, want 1", gotPeak)
	}
	if calls := enterCount.Load(); calls != 2 {
		t.Fatalf("total OCR provider calls = %d, want 2", calls)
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
	res, err := client.Do(req)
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

func (p *countingOCRProvider) ListOCRModels(ctx context.Context) ([]ModelInfo, error) {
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

type fakeLifecycleOCRProvider struct {
	fakeOCRProvider
	loadCalls   atomic.Int32
	unloadCalls atomic.Int32
}

func (f *fakeLifecycleOCRProvider) LoadModel(_ context.Context, modelID string) error {
	f.loadCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "loaded"
		}
	}
	return nil
}

func (f *fakeLifecycleOCRProvider) UnloadModel(_ context.Context, modelID string) error {
	f.unloadCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "idle"
		}
	}
	return nil
}

func TestOCRManualLifecycleActions(t *testing.T) {
	// 1. Provider without ocrLifecycleController MUST return explicit 501 unsupported
	//    on both direct calls and ControlHTTPHandler (never silent no-op success).
	plainOCR := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:           "pp-ocrv6-medium",
			Name:         "PP-OCRv6 Medium",
			Kind:         ModelKindOCR,
			Capabilities: []string{CapabilityOCR},
			State:        "idle",
			Engine:       "onnx-runtime",
			Installed:    true,
		}},
	}
	svc, _, _, _, _ := newOCRTestService(t, plainOCR, nil)
	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()

	for _, tc := range []struct {
		endpoint string
		wantCode string
	}{
		{endpoint: "/v1/unified-gateway/models/load", wantCode: "LOAD_UNSUPPORTED"},
		{endpoint: "/v1/unified-gateway/models/unload", wantCode: "UNLOAD_UNSUPPORTED"},
	} {
		res, err := http.Post(ctrl.URL+tc.endpoint, "application/json", strings.NewReader(`{"model_id":"pp-ocrv6-medium"}`))
		if err != nil {
			t.Fatalf("POST %s: %v", tc.endpoint, err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if res.StatusCode != http.StatusNotImplemented || !strings.Contains(string(raw), tc.wantCode) {
			t.Fatalf("POST %s: status=%d body=%s, want 501 %s", tc.endpoint, res.StatusCode, raw, tc.wantCode)
		}
	}

	// 2. Provider implementing ocrLifecycleController changes state faithfully.
	lcOCR := &fakeLifecycleOCRProvider{
		fakeOCRProvider: fakeOCRProvider{
			models: []ModelInfo{{
				ID:           "pp-ocrv6-medium",
				Name:         "PP-OCRv6 Medium",
				Kind:         ModelKindOCR,
				Capabilities: []string{CapabilityOCR},
				State:        "idle",
				Engine:       "onnx-runtime",
				Installed:    true,
			}},
		},
	}
	lcSvc, _, _, _, _ := newOCRTestService(t, lcOCR, nil)
	if st := lcSvc.Status(context.Background()); st.LoadedModelCount != 0 {
		t.Fatalf("initial LoadedModelCount=%d, want 0", st.LoadedModelCount)
	}
	if err := lcSvc.LoadModel(context.Background(), "pp-ocrv6-medium"); err != nil {
		t.Fatalf("LoadModel: %v", err)
	}
	if lcOCR.loadCalls.Load() != 1 || lcSvc.Status(context.Background()).LoadedModelCount != 1 {
		t.Fatalf("expected loadCalls=1 and LoadedModelCount=1, got calls=%d loaded=%d", lcOCR.loadCalls.Load(), lcSvc.Status(context.Background()).LoadedModelCount)
	}
	if err := lcSvc.UnloadModel(context.Background(), "pp-ocrv6-medium"); err != nil {
		t.Fatalf("UnloadModel: %v", err)
	}
	if lcOCR.unloadCalls.Load() != 1 || lcSvc.Status(context.Background()).LoadedModelCount != 0 {
		t.Fatalf("expected unloadCalls=1 and LoadedModelCount=0, got calls=%d loaded=%d", lcOCR.unloadCalls.Load(), lcSvc.Status(context.Background()).LoadedModelCount)
	}
}

func TestOCRProbeErrorsPreserveStatusAndCancellation(t *testing.T) {
	var probeErr atomic.Value
	type errBox struct{ err error }
	probeErr.Store(errBox{})

	var probeSeq atomic.Int32
	var failSecondProbe atomic.Bool
	probeBlocked := make(chan struct{}, 2)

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
	ocr.listFn = func(ctx context.Context) ([]ModelInfo, error) {
		seq := probeSeq.Add(1)
		if failSecondProbe.Load() && seq == 2 {
			return nil, &GatewayError{Code: "ocr_probe_timeout", Message: "Timed out probing local OCR status.", Status: http.StatusGatewayTimeout}
		}
		if b := probeErr.Load().(errBox); b.err != nil {
			if errors.Is(b.err, context.Canceled) {
				select {
				case probeBlocked <- struct{}{}:
				default:
				}
				<-ctx.Done()
				return nil, ctx.Err()
			}
			return nil, b.err
		}
		return ocr.models, nil
	}

	svc, baseURL, apiKey, activities, actMu := newOCRTestService(t, ocr, func() bool { return true })
	svc.SetAirgapEnabled(true)

	// 1. Probe 503 and 504 errors MUST NOT collapse into 404 or Air-Gap 409.
	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{
			name:       "probe_timeout_gateway_err",
			err:        &GatewayError{Code: "ocr_probe_timeout", Message: "Timed out probing local OCR status.", Status: http.StatusGatewayTimeout},
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   "ocr_probe_timeout",
		},
		{
			name:       "probe_deadline_exceeded",
			err:        context.DeadlineExceeded,
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   "ocr_probe_timeout",
		},
		{
			name:       "probe_5xx_unavailable",
			err:        &GatewayError{Code: "ocr_unavailable", Message: "Local OCR runtime status probe failed.", Status: http.StatusServiceUnavailable},
			wantStatus: http.StatusServiceUnavailable,
			wantCode:   "ocr_unavailable",
		},
	} {
		probeErr.Store(errBox{err: tc.err})
		for _, targetURL := range []string{baseURL + "/ocr", baseURL + "/ocr?model=pp-ocrv6-medium"} {
			req, _ := http.NewRequest(http.MethodPost, targetURL, bytes.NewReader(minimalValidPNGBytes()))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "image/png")
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("%s (%s): %v", tc.name, targetURL, err)
			}
			body, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != tc.wantStatus || !strings.Contains(string(body), tc.wantCode) {
				t.Fatalf("%s (%s): status=%d body=%s, want %d %s", tc.name, targetURL, res.StatusCode, body, tc.wantStatus, tc.wantCode)
			}
		}
	}

	// 2. Post-acquire refresh probe timeout MUST return 504 (not 404/409) and release slot.
	probeErr.Store(errBox{})
	probeSeq.Store(0)
	failSecondProbe.Store(true)
	req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr?model=pp-ocrv6-medium", bytes.NewReader(minimalValidPNGBytes()))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "image/png")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post-acquire probe timeout: %v", err)
	}
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	failSecondProbe.Store(false)
	if res.StatusCode != http.StatusGatewayTimeout {
		t.Fatalf("post-acquire probe timeout: status=%d body=%s, want 504", res.StatusCode, body)
	}
	if active := svc.limiter.ActiveFor("pp-ocrv6-medium"); active != 0 {
		t.Fatalf("post-acquire probe timeout leaked concurrency slot: active=%d", active)
	}

	// 3. Context cancellation during probe MUST be recorded as cancelled (never 404/409).
	probeErr.Store(errBox{err: context.Canceled})
	actMu.Lock()
	beforeCount := len(*activities)
	actMu.Unlock()

	reqCtx, cancelReq := context.WithCancel(context.Background())
	cancelDone := make(chan error, 1)
	go func() {
		cReq, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, baseURL+"/ocr?model=pp-ocrv6-medium", bytes.NewReader(minimalValidPNGBytes()))
		cReq.Header.Set("Authorization", "Bearer "+apiKey)
		cReq.Header.Set("Content-Type", "image/png")
		cRes, cErr := http.DefaultClient.Do(cReq)
		if cRes != nil {
			_ = cRes.Body.Close()
		}
		cancelDone <- cErr
	}()
	select {
	case <-probeBlocked:
	case <-time.After(2 * time.Second):
		cancelReq()
		t.Fatal("timed out waiting for probe to block before cancel")
	}
	cancelReq()
	select {
	case cErr := <-cancelDone:
		if cErr == nil {
			t.Fatal("expected canceled OCR HTTP request to fail")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled OCR HTTP request")
	}

	deadline := time.Now().Add(2 * time.Second)
	sawCancelled := false
	for time.Now().Before(deadline) && !sawCancelled {
		actMu.Lock()
		for _, ev := range (*activities)[beforeCount:] {
			if ev.kind == "ocr" && ev.state == "cancelled" {
				sawCancelled = true
				break
			}
		}
		actMu.Unlock()
		if !sawCancelled {
			time.Sleep(5 * time.Millisecond)
		}
	}
	if !sawCancelled {
		actMu.Lock()
		defer actMu.Unlock()
		t.Fatalf("expected cancelled activity for canceled OCR probe, got %+v", (*activities)[beforeCount:])
	}
}

func TestOCRErrorRedactionOnProviderFailure(t *testing.T) {
	var retErr error
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:           "pp-ocrv6-medium",
			Name:         "PP-OCRv6 Medium",
			Kind:         ModelKindOCR,
			Capabilities: []string{CapabilityOCR},
			State:        "loaded",
			Engine:       "onnx-runtime",
			Installed:    true,
		}},
		recognizeFn: func(context.Context, OCRRecognizeInput) (OCRRecognizeOutput, error) {
			return OCRRecognizeOutput{}, retErr
		},
	}
	_, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)

	for _, tc := range []struct {
		name       string
		err        error
		wantStatus int
		wantCode   string
	}{
		{
			name:       "raw_error_redacted",
			err:        errors.New("python crash at /Users/bob/.linger/onnx_server.py Bearer sk-live-secret-999"),
			wantStatus: http.StatusBadGateway,
			wantCode:   "ocr_failed",
		},
		{
			name:       "known_gateway_error_redacted",
			err:        &GatewayError{Code: "ocr_timeout", Message: "worker /Users/bob/secret.onnx Bearer sk-live-secret-999", Status: http.StatusGatewayTimeout},
			wantStatus: http.StatusGatewayTimeout,
			wantCode:   "ocr_timeout",
		},
		{
			name:       "unknown_gateway_error_redacted",
			err:        &GatewayError{Code: "INTERNAL_PANIC_CODE", Message: "panic /Users/bob/key.pem sk-live-secret-999", Status: http.StatusInternalServerError},
			wantStatus: http.StatusBadGateway,
			wantCode:   "ocr_failed",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			retErr = tc.err
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(minimalValidPNGBytes()))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "image/png")
			res, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST /v1/ocr: %v", err)
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != tc.wantStatus {
				t.Fatalf("status=%d want %d body=%s", res.StatusCode, tc.wantStatus, raw)
			}
			body := string(raw)
			if !strings.Contains(body, `"`+tc.wantCode+`"`) {
				t.Fatalf("expected code %q in body=%s", tc.wantCode, body)
			}
			for _, forbidden := range []string{"/Users/bob", "sk-live-secret-999", "INTERNAL_PANIC_CODE"} {
				if strings.Contains(body, forbidden) {
					t.Fatalf("error response leaked %q: %s", forbidden, body)
				}
			}
		})
	}
}

func wrapBase64CRLF(encoded string, width int) string {
	if width <= 0 || len(encoded) <= width {
		return encoded
	}
	var b strings.Builder
	b.Grow(len(encoded) + (len(encoded)/width+1)*2)
	for i := 0; i < len(encoded); i += width {
		end := i + width
		if end > len(encoded) {
			end = len(encoded)
		}
		if i > 0 {
			b.WriteString("\r\n")
		}
		b.WriteString(encoded[i:end])
	}
	return b.String()
}

func TestOCRPayload12MiBBoundariesAllModes(t *testing.T) {
	var lastImageLen atomic.Int64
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
		recognizeFn: func(_ context.Context, req OCRRecognizeInput) (OCRRecognizeOutput, error) {
			lastImageLen.Store(int64(len(req.Image)))
			return OCRRecognizeOutput{Text: "ok", Model: req.ModelID}, nil
		},
	}
	_, baseURL, apiKey, _, _ := newOCRTestService(t, ocr, nil)
	client := &http.Client{Timeout: 60 * time.Second}

	exact12MiB := make([]byte, maxOCRImageBytes)
	copy(exact12MiB, minimalValidPNGBytes())
	over12MiB := make([]byte, maxOCRImageBytes+1)
	copy(over12MiB, minimalValidPNGBytes())

	sendMultipart := func(img []byte) int {
		t.Helper()
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormFile("file", "boundary.png")
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		if _, err := fw.Write(img); err != nil {
			t.Fatalf("write multipart img: %v", err)
		}
		if err := mw.Close(); err != nil {
			t.Fatalf("close multipart: %v", err)
		}
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", &buf)
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST multipart: %v", err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		return res.StatusCode
	}

	sendJSON := func(b64 string) int {
		t.Helper()
		payload, err := json.Marshal(map[string]any{"image_base64": b64})
		if err != nil {
			t.Fatalf("marshal JSON: %v", err)
		}
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(payload))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST json: %v", err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		return res.StatusCode
	}

	sendRaw := func(img []byte) int {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(img))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "image/png")
		res, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST raw: %v", err)
		}
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		return res.StatusCode
	}

	// 1. Raw binary mode: exact 12 MiB accepted, 12 MiB + 1 byte -> 413.
	if st := sendRaw(exact12MiB); st != http.StatusOK || lastImageLen.Load() != maxOCRImageBytes {
		t.Fatalf("raw 12 MiB: status=%d decodedLen=%d, want 200/%d", st, lastImageLen.Load(), maxOCRImageBytes)
	}
	if st := sendRaw(over12MiB); st != http.StatusRequestEntityTooLarge {
		t.Fatalf("raw 12 MiB+1: status=%d, want 413", st)
	}

	// 2. Multipart mode: exact 12 MiB accepted, 12 MiB + 1 byte -> 413.
	lastImageLen.Store(0)
	if st := sendMultipart(exact12MiB); st != http.StatusOK || lastImageLen.Load() != maxOCRImageBytes {
		t.Fatalf("multipart 12 MiB: status=%d decodedLen=%d, want 200/%d", st, lastImageLen.Load(), maxOCRImageBytes)
	}
	if st := sendMultipart(over12MiB); st != http.StatusRequestEntityTooLarge {
		t.Fatalf("multipart 12 MiB+1: status=%d, want 413", st)
	}

	// 3. JSON compact mode: exact 12 MiB accepted, 12 MiB + 1 byte -> 413.
	exactB64 := base64.StdEncoding.EncodeToString(exact12MiB)
	overB64 := base64.StdEncoding.EncodeToString(over12MiB)
	lastImageLen.Store(0)
	if st := sendJSON(exactB64); st != http.StatusOK || lastImageLen.Load() != maxOCRImageBytes {
		t.Fatalf("JSON compact 12 MiB: status=%d decodedLen=%d, want 200/%d", st, lastImageLen.Load(), maxOCRImageBytes)
	}
	if st := sendJSON(overB64); st != http.StatusRequestEntityTooLarge {
		t.Fatalf("JSON compact 12 MiB+1: status=%d, want 413", st)
	}

	// 4. JSON line-wrapped (76-col and 64-col CRLF) mode: exact 12 MiB accepted, 12 MiB + 1 byte -> 413.
	for _, width := range []int{76, 64} {
		lastImageLen.Store(0)
		if st := sendJSON(wrapBase64CRLF(exactB64, width)); st != http.StatusOK || lastImageLen.Load() != maxOCRImageBytes {
			t.Fatalf("JSON %d-col CRLF 12 MiB: status=%d decodedLen=%d, want 200/%d", width, st, lastImageLen.Load(), maxOCRImageBytes)
		}
		if st := sendJSON(wrapBase64CRLF(overB64, width)); st != http.StatusRequestEntityTooLarge {
			t.Fatalf("JSON %d-col CRLF 12 MiB+1: status=%d, want 413", width, st)
		}
	}
}

func TestOCRJSONStalledTimeoutAndFailureByteAccounting(t *testing.T) {
	ocr := &fakeOCRProvider{
		models: []ModelInfo{{
			ID:           "pp-ocrv6-medium",
			Name:         "PP-OCRv6 Medium",
			Kind:         ModelKindOCR,
			Capabilities: []string{CapabilityOCR},
			State:        "loaded",
			Engine:       "onnx-runtime",
			Installed:    true,
		}},
	}
	var actMu sync.Mutex
	var activities []recordedActivity
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            &fakeCatalog{},
		OCR:                ocr,
		ClientReadTimeout:  120 * time.Millisecond,
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
		RecordActivity: func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64) {
			actMu.Lock()
			activities = append(activities, recordedActivity{
				kind: kind, modelTarget: modelTarget, boundary: boundary,
				state: state, sentBytes: sentBytes, receivedBytes: receivedBytes,
			})
			actMu.Unlock()
		},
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
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig port: %v", err)
	}
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	// 1. Stalled JSON upload hits read timeout (408) AND preserves received bytes.
	partial := []byte(`{"image_base64":"iVBORw0KGgoAAAANSUhEUgAA`)
	pr, pw := io.Pipe()
	doneWriting := make(chan struct{})
	go func() {
		defer close(doneWriting)
		_, _ = pw.Write(partial)
		time.Sleep(400 * time.Millisecond)
		_ = pw.Close()
	}()
	slowReq, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/ocr", pr)
	slowReq.Header.Set("Authorization", "Bearer "+apiKey)
	slowReq.Header.Set("Content-Type", "application/json")
	slowRes, err := http.DefaultClient.Do(slowReq)
	if err != nil {
		t.Fatalf("stalled JSON OCR request: %v", err)
	}
	slowBody, _ := io.ReadAll(slowRes.Body)
	_ = slowRes.Body.Close()
	<-doneWriting
	if slowRes.StatusCode != http.StatusRequestTimeout || !strings.Contains(string(slowBody), "request_timeout") {
		t.Fatalf("stalled JSON OCR status=%d body=%s, want 408 request_timeout", slowRes.StatusCode, slowBody)
	}
	actMu.Lock()
	if len(activities) == 0 || activities[len(activities)-1].receivedBytes < int64(len(partial)) {
		t.Fatalf("expected stalled JSON receivedBytes >= %d, got %+v", len(partial), activities)
	}
	actMu.Unlock()

	// 2. Non-object invalid JSON failure preserves exact received bytes.
	badPayload := []byte(`[1,2,3,4,5]`)
	badReq, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/ocr", bytes.NewReader(badPayload))
	badReq.Header.Set("Authorization", "Bearer "+apiKey)
	badReq.Header.Set("Content-Type", "application/json")
	badRes, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatalf("bad JSON OCR request: %v", err)
	}
	_, _ = io.Copy(io.Discard, badRes.Body)
	_ = badRes.Body.Close()
	if badRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad JSON status=%d, want 400", badRes.StatusCode)
	}
	actMu.Lock()
	if len(activities) == 0 || activities[len(activities)-1].receivedBytes != int64(len(badPayload)) {
		t.Fatalf("expected bad JSON receivedBytes=%d, got %+v", len(badPayload), activities)
	}
	actMu.Unlock()

	// 3. Oversized JSON envelope (> maxOCRJSONBodyBytes) returns 413 AND preserves received bytes.
	oversized := bytes.Repeat([]byte("a"), maxOCRJSONBodyBytes+64)
	overReq, _ := http.NewRequest(http.MethodPost, st.BaseURL+"/ocr", bytes.NewReader(oversized))
	overReq.Header.Set("Authorization", "Bearer "+apiKey)
	overReq.Header.Set("Content-Type", "application/json")
	overRes, err := http.DefaultClient.Do(overReq)
	if err != nil {
		t.Fatalf("oversized JSON OCR request: %v", err)
	}
	_, _ = io.Copy(io.Discard, overRes.Body)
	_ = overRes.Body.Close()
	if overRes.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized JSON status=%d, want 413", overRes.StatusCode)
	}
	actMu.Lock()
	if len(activities) == 0 || activities[len(activities)-1].receivedBytes <= maxOCRJSONBodyBytes {
		t.Fatalf("expected oversized JSON receivedBytes > %d, got %+v", maxOCRJSONBodyBytes, activities)
	}
	actMu.Unlock()
}
