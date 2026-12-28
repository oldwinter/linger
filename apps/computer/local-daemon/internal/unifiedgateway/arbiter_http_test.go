package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type stubArbiterError struct {
	code      string
	retryable bool
	msg       string
}

func (e *stubArbiterError) Error() string                { return e.msg }
func (e *stubArbiterError) MemoryArbiterCode() string    { return e.code }
func (e *stubArbiterError) MemoryArbiterRetryable() bool { return e.retryable }

type arbiterDenyingLifecycle struct {
	err error
}

func (l arbiterDenyingLifecycle) LoadModel(context.Context, string) error   { return l.err }
func (l arbiterDenyingLifecycle) UnloadModel(context.Context, string) error { return nil }

func TestUnifiedGatewayArbiterDenialMapsToSafeHTTP503WithoutLeakingInternals(t *testing.T) {
	t.Parallel()

	rawSecretDetail := "secret-internal-model-xyz needs 14500000000 bytes while wan2.1-t2v-1.3b holds 13958643712 bytes"
	arbErr := fmt.Errorf("arbiter denied: %w", &stubArbiterError{
		code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		retryable: true,
		msg:       rawSecretDetail,
	})

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				Engine:       "omlx",
				BaseURL:      "http://127.0.0.1:18100/v1",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
			{
				ID:           "bge-m3-embed",
				Name:         "BGE M3 Embed",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3-embed",
				State:        "idle",
				Engine:       "omlx",
				BaseURL:      "http://127.0.0.1:18100/v1",
				ServedModel:  "bge-m3-embed",
				Installed:    true,
			},
		},
		loadErr: arbErr,
	}

	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		Lifecycle:          arbiterDenyingLifecycle{err: arbErr},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	status, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	// 1. Control HTTP POST /v1/unified-gateway/models/load must return HTTP 503
	// (NEVER HTTP 500 internal_error) and MUST NOT leak rawSecretDetail.
	ctrlHandler := svc.ControlHTTPHandler()
	ctrlReq := httptest.NewRequest(http.MethodPost, "/v1/unified-gateway/models/load", strings.NewReader(`{"model_id":"qwen3-8b"}`))
	ctrlReq.Header.Set("Content-Type", "application/json")
	ctrlRec := httptest.NewRecorder()
	ctrlHandler.ServeHTTP(ctrlRec, ctrlReq)
	ctrlBody := ctrlRec.Body.String()
	if ctrlRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("control models/load status = %d, want 503; body=%s", ctrlRec.Code, ctrlBody)
	}
	if strings.Contains(ctrlBody, "internal_error") || strings.Contains(ctrlBody, "secret-internal-model-xyz") || strings.Contains(ctrlBody, "14500000000") || strings.Contains(ctrlBody, "wan2.1-t2v-1.3b") {
		t.Fatalf("control models/load leaked internal error details: %s", ctrlBody)
	}
	var ctrlJSON struct {
		OK    bool `json:"ok"`
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(ctrlBody), &ctrlJSON); err != nil {
		t.Fatalf("decode control error JSON: %v (body=%s)", err, ctrlBody)
	}
	if ctrlJSON.Error.Code != localmodels.CodeMemoryArbiterExclusiveLeaseActive {
		t.Fatalf("control error code = %q, want %s", ctrlJSON.Error.Code, localmodels.CodeMemoryArbiterExclusiveLeaseActive)
	}

	// 2. Gateway POST /v1/chat/completions must return HTTP 503 with safe message.
	chatReq, _ := http.NewRequest(
		http.MethodPost,
		status.BaseURL+"/chat/completions",
		bytes.NewReader([]byte(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hello"}]}`)),
	)
	chatReq.Header.Set("Authorization", "Bearer "+apiKey)
	chatReq.Header.Set("Content-Type", "application/json")
	chatResp, err := http.DefaultClient.Do(chatReq)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	chatRaw, _ := io.ReadAll(chatResp.Body)
	_ = chatResp.Body.Close()
	if chatResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("chat completions status = %d, want 503; body=%s", chatResp.StatusCode, string(chatRaw))
	}
	if strings.Contains(string(chatRaw), "secret-internal-model-xyz") || strings.Contains(string(chatRaw), "14500000000") || strings.Contains(string(chatRaw), "wan2.1-t2v-1.3b") {
		t.Fatalf("chat completions leaked internal arbiter details: %s", string(chatRaw))
	}

	// 3. Gateway POST /v1/embeddings must return HTTP 503 with safe message.
	embReq, _ := http.NewRequest(
		http.MethodPost,
		status.BaseURL+"/embeddings",
		bytes.NewReader([]byte(`{"model":"bge-m3-embed","input":"hello"}`)),
	)
	embReq.Header.Set("Authorization", "Bearer "+apiKey)
	embReq.Header.Set("Content-Type", "application/json")
	embResp, err := http.DefaultClient.Do(embReq)
	if err != nil {
		t.Fatalf("POST /v1/embeddings: %v", err)
	}
	embRaw, _ := io.ReadAll(embResp.Body)
	_ = embResp.Body.Close()
	if embResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("embeddings status = %d, want 503; body=%s", embResp.StatusCode, string(embRaw))
	}
	if strings.Contains(string(embRaw), "secret-internal-model-xyz") || strings.Contains(string(embRaw), "14500000000") || strings.Contains(string(embRaw), "wan2.1-t2v-1.3b") {
		t.Fatalf("embeddings leaked internal arbiter details: %s", string(embRaw))
	}

	// 4. Control HTTP with a GatewayError carrying an arbiter code and unset Status
	// must still be forced to HTTP 503 and sanitized message.
	svc2, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        cat,
		Lifecycle: arbiterDenyingLifecycle{err: &GatewayError{
			Code:    localmodels.CodeMemoryArbiterInsufficientHeadroom,
			Message: rawSecretDetail,
			Status:  0,
		}},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService2: %v", err)
	}
	t.Cleanup(func() { svc2.Close(context.Background()) })
	ctrlRec2 := httptest.NewRecorder()
	ctrlReq2 := httptest.NewRequest(http.MethodPost, "/v1/unified-gateway/models/load", strings.NewReader(`{"model_id":"qwen3-8b"}`))
	ctrlReq2.Header.Set("Content-Type", "application/json")
	svc2.ControlHTTPHandler().ServeHTTP(ctrlRec2, ctrlReq2)
	if ctrlRec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("control models/load GatewayError status = %d, want 503; body=%s", ctrlRec2.Code, ctrlRec2.Body.String())
	}
	if strings.Contains(ctrlRec2.Body.String(), "secret-internal-model-xyz") || strings.Contains(ctrlRec2.Body.String(), "14500000000") {
		t.Fatalf("control models/load GatewayError leaked internal details: %s", ctrlRec2.Body.String())
	}
}

type arbiterDenyingSpeechProvider struct {
	err error
}

func (p arbiterDenyingSpeechProvider) ListSpeechModels(context.Context) []ModelInfo {
	return []ModelInfo{{
		ID:           "lx-funasr-nano-int8",
		Name:         "FunASR Nano",
		Kind:         ModelKindAudioTranscription,
		Capabilities: []string{CapabilityAudioTranscription},
		State:        "idle",
		Engine:       "sherpa-onnx",
		Installed:    true,
	}}
}
func (p arbiterDenyingSpeechProvider) Transcribe(context.Context, SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
	return SpeechTranscribeOutput{}, p.err
}
func (p arbiterDenyingSpeechProvider) LoadModel(context.Context, string) error   { return p.err }
func (p arbiterDenyingSpeechProvider) UnloadModel(context.Context, string) error { return nil }

type arbiterDenyingTTSProvider struct {
	err error
}

func (p arbiterDenyingTTSProvider) ListTTSModels(context.Context) []ModelInfo {
	return []ModelInfo{{
		ID:           "lx-kokoro-v1.1-multi",
		Name:         "Kokoro v1.1",
		Kind:         ModelKindAudioSpeech,
		Capabilities: []string{CapabilityAudioSpeech},
		State:        "idle",
		Engine:       "sherpa-onnx",
		Installed:    true,
	}}
}
func (p arbiterDenyingTTSProvider) Synthesize(context.Context, TTSSynthesizeInput) (TTSSynthesizeOutput, error) {
	return TTSSynthesizeOutput{}, p.err
}
func (p arbiterDenyingTTSProvider) SynthesizeStream(context.Context, TTSSynthesizeInput, func(TTSStreamChunkMeta, []byte) error) (uint64, error) {
	return 0, p.err
}
func (p arbiterDenyingTTSProvider) LoadModel(context.Context, string) error   { return p.err }
func (p arbiterDenyingTTSProvider) UnloadModel(context.Context, string) error { return nil }

type arbiterDenyingImageProvider struct {
	err error
}

func (p arbiterDenyingImageProvider) ListImageModels(context.Context) []ModelInfo {
	return []ModelInfo{{
		ID:           "flux2-klein-4b",
		Name:         "Flux 2 Klein 4B",
		Kind:         ModelKindImageGeneration,
		Capabilities: []string{CapabilityImageGeneration},
		State:        "idle",
		Engine:       "mflux",
		Installed:    true,
	}}
}
func (p arbiterDenyingImageProvider) GenerateImages(context.Context, ImageGenerateInput) (ImageGenerateOutput, error) {
	return ImageGenerateOutput{}, p.err
}

type arbiterDenyingOCRProvider struct {
	err error
}

func (p arbiterDenyingOCRProvider) ListOCRModels(context.Context) ([]ModelInfo, error) {
	return []ModelInfo{{
		ID:           "pp-ocrv6-medium",
		Name:         "PP-OCRv6 Medium",
		Kind:         ModelKindOCR,
		Capabilities: []string{CapabilityOCR},
		State:        "idle",
		Engine:       "onnx-runtime",
		Installed:    true,
	}}, nil
}
func (p arbiterDenyingOCRProvider) Recognize(context.Context, OCRRecognizeInput) (OCRRecognizeOutput, error) {
	return OCRRecognizeOutput{}, p.err
}

func TestP2_3_P2_4_UnifiedGatewayAllEndpointsReturn503RetryableSafeOnArbiterDenial(t *testing.T) {
	t.Parallel()

	rawSecret := "secret-internal-model-70b requested=14500000000 wan2.1-t2v-1.3b /Users/alice/private/weights"
	arbErr := &stubArbiterError{
		code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		retryable: true,
		msg:       rawSecret,
	}
	lowerGatewayErr := &GatewayError{
		Code:    "memory_arbiter_insufficient_headroom",
		Message: rawSecret,
		Status:  http.StatusBadGateway,
	}

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				Engine:       "omlx",
				BaseURL:      "http://127.0.0.1:18100/v1",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
		},
		loadErr: arbErr,
	}

	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		Speech:             arbiterDenyingSpeechProvider{err: arbErr},
		TTS:                arbiterDenyingTTSProvider{err: lowerGatewayErr},
		Images:             arbiterDenyingImageProvider{err: arbErr},
		OCR:                arbiterDenyingOCRProvider{err: lowerGatewayErr},
		Lifecycle:          arbiterDenyingLifecycle{err: lowerGatewayErr},
		AirgapEnabled:      func() bool { return false },
		DiscoverLANIPs:     func() []string { return nil },
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	status, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()

	assertNoLeaks := func(label, body string) {
		t.Helper()
		for _, secret := range []string{"secret-internal-model-70b", "14500000000", "wan2.1-t2v-1.3b", "/Users/alice"} {
			if strings.Contains(body, secret) {
				t.Fatalf("%s leaked internal detail %q in body: %s", label, secret, body)
			}
		}
	}

	// 1. Control HTTP with lowercase arbiter code & wrong 502 status MUST force 503 + retryable=true + safe message.
	ctrlReq := httptest.NewRequest(http.MethodPost, "/v1/unified-gateway/models/load", strings.NewReader(`{"model_id":"qwen3-8b"}`))
	ctrlReq.Header.Set("Content-Type", "application/json")
	ctrlRec := httptest.NewRecorder()
	svc.ControlHTTPHandler().ServeHTTP(ctrlRec, ctrlReq)
	if ctrlRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("control load status = %d, want 503; body=%s", ctrlRec.Code, ctrlRec.Body.String())
	}
	if ctrlRec.Header().Get("Retry-After") == "" {
		t.Fatal("control load missing Retry-After header on 503")
	}
	assertNoLeaks("control models/load", ctrlRec.Body.String())
	var ctrlDoc struct {
		Error struct {
			Code      string `json:"code"`
			Message   string `json:"message"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	if err := json.Unmarshal(ctrlRec.Body.Bytes(), &ctrlDoc); err != nil {
		t.Fatalf("decode control error: %v", err)
	}
	if !ctrlDoc.Error.Retryable || ctrlDoc.Error.Code != localmodels.CodeMemoryArbiterInsufficientHeadroom {
		t.Fatalf("control error = %+v, want retryable=true code=%s", ctrlDoc.Error, localmodels.CodeMemoryArbiterInsufficientHeadroom)
	}

	// 2. Anthropic /v1/messages & OpenAI /v1/responses -> 503 + Retry-After + zero leaks.
	for _, ep := range []struct {
		name string
		path string
		body string
	}{
		{
			name: "anthropic messages",
			path: "/messages",
			body: `{"model":"qwen3-8b","max_tokens":16,"messages":[{"role":"user","content":"hi"}]}`,
		},
		{
			name: "openai responses",
			path: "/responses",
			body: `{"model":"qwen3-8b","input":"hi"}`,
		},
		{
			name: "tts wav",
			path: "/audio/speech",
			body: `{"model":"lx-kokoro-v1.1-multi","input":"hello","response_format":"wav"}`,
		},
		{
			name: "tts pcm stream",
			path: "/audio/speech",
			body: `{"model":"lx-kokoro-v1.1-multi","input":"hello","response_format":"pcm","stream":true}`,
		},
		{
			name: "images generations",
			path: "/images/generations",
			body: `{"model":"flux2-klein-4b","prompt":"a mountain"}`,
		},
	} {
		req, _ := http.NewRequest(http.MethodPost, status.BaseURL+ep.path, strings.NewReader(ep.body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s request: %v", ep.name, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503; body=%s", ep.name, resp.StatusCode, string(raw))
		}
		if resp.Header.Get("Retry-After") == "" {
			t.Fatalf("%s missing Retry-After header", ep.name)
		}
		assertNoLeaks(ep.name, string(raw))
	}

	// 3. POST /v1/audio/transcriptions (multipart) -> 503 + Retry-After + zero leaks.
	var mpBuf bytes.Buffer
	mw := multipart.NewWriter(&mpBuf)
	_ = mw.WriteField("model", "lx-funasr-nano-int8")
	fw, _ := mw.CreateFormFile("file", "clip.wav")
	_, _ = fw.Write([]byte("RIFF\x24\x00\x00\x00WAVEfmt "))
	_ = mw.Close()
	asrReq, _ := http.NewRequest(http.MethodPost, status.BaseURL+"/audio/transcriptions", &mpBuf)
	asrReq.Header.Set("Authorization", "Bearer "+apiKey)
	asrReq.Header.Set("Content-Type", mw.FormDataContentType())
	asrResp, err := http.DefaultClient.Do(asrReq)
	if err != nil {
		t.Fatalf("audio/transcriptions: %v", err)
	}
	asrRaw, _ := io.ReadAll(asrResp.Body)
	_ = asrResp.Body.Close()
	if asrResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("audio/transcriptions status = %d, want 503; body=%s", asrResp.StatusCode, string(asrRaw))
	}
	if asrResp.Header.Get("Retry-After") == "" {
		t.Fatal("audio/transcriptions missing Retry-After header")
	}
	assertNoLeaks("audio/transcriptions", string(asrRaw))

	// 4. POST /v1/ocr (JSON with minimal 1x1 PNG) -> 503 + Retry-After + zero leaks.
	png1x1 := []byte{
		0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
		0x00, 0x00, 0x00, 0x0c, 'I', 'D', 'A', 'T',
		0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00,
		0x18, 0xdd, 0x8d, 0xb0,
		0x00, 0x00, 0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
	}
	ocrBody := fmt.Sprintf(`{"model":"pp-ocrv6-medium","image_base64":%q}`, base64.StdEncoding.EncodeToString(png1x1))
	ocrReq, _ := http.NewRequest(http.MethodPost, status.BaseURL+"/ocr", strings.NewReader(ocrBody))
	ocrReq.Header.Set("Authorization", "Bearer "+apiKey)
	ocrReq.Header.Set("Content-Type", "application/json")
	ocrResp, err := http.DefaultClient.Do(ocrReq)
	if err != nil {
		t.Fatalf("POST /v1/ocr: %v", err)
	}
	ocrRaw, _ := io.ReadAll(ocrResp.Body)
	_ = ocrResp.Body.Close()
	if ocrResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("POST /v1/ocr status = %d, want 503; body=%s", ocrResp.StatusCode, string(ocrRaw))
	}
	if ocrResp.Header.Get("Retry-After") == "" {
		t.Fatal("POST /v1/ocr missing Retry-After header")
	}
	assertNoLeaks("POST /v1/ocr", string(ocrRaw))
}
