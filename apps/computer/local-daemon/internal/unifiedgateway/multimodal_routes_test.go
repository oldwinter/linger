package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type recordedActivity struct {
	kind          string
	modelTarget   string
	boundary      string
	state         string
	sentBytes     int64
	receivedBytes int64
}

type fakeSpeechProvider struct {
	mu           sync.Mutex
	models       []ModelInfo
	transcribeFn func(ctx context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error)
	loadedIDs    []string
	unloadedIDs  []string
}

func (f *fakeSpeechProvider) ListSpeechModels(context.Context) []ModelInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ModelInfo, len(f.models))
	copy(out, f.models)
	return out
}

func (f *fakeSpeechProvider) Transcribe(ctx context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
	if f.transcribeFn != nil {
		return f.transcribeFn(ctx, req)
	}
	return SpeechTranscribeOutput{Text: "hello local world", Language: "en", Model: req.ModelID}, nil
}

func (f *fakeSpeechProvider) LoadModel(_ context.Context, modelID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadedIDs = append(f.loadedIDs, modelID)
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "loaded"
		}
	}
	return nil
}

func (f *fakeSpeechProvider) UnloadModel(_ context.Context, modelID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.unloadedIDs = append(f.unloadedIDs, modelID)
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "idle"
		}
	}
	return nil
}

type fakeTTSProvider struct {
	mu          sync.Mutex
	models      []ModelInfo
	synthFn     func(ctx context.Context, req TTSSynthesizeInput) (TTSSynthesizeOutput, error)
	streamFn    func(ctx context.Context, req TTSSynthesizeInput, onChunk func(TTSStreamChunkMeta, []byte) error) (uint64, error)
	loadedIDs   []string
	unloadedIDs []string
}

func (f *fakeTTSProvider) ListTTSModels(context.Context) []ModelInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]ModelInfo, len(f.models))
	copy(out, f.models)
	return out
}

func (f *fakeTTSProvider) Synthesize(ctx context.Context, req TTSSynthesizeInput) (TTSSynthesizeOutput, error) {
	if f.synthFn != nil {
		return f.synthFn(ctx, req)
	}
	return TTSSynthesizeOutput{
		Audio:       []byte("RIFF\x24\x00\x00\x00WAVEfmt "),
		ContentType: "audio/wav",
		SampleRate:  24000,
		Model:       req.ModelID,
		Voice:       req.Voice,
	}, nil
}

func (f *fakeTTSProvider) SynthesizeStream(ctx context.Context, req TTSSynthesizeInput, onChunk func(TTSStreamChunkMeta, []byte) error) (uint64, error) {
	if f.streamFn != nil {
		return f.streamFn(ctx, req, onChunk)
	}
	meta := TTSStreamChunkMeta{SampleRate: 24000, Model: req.ModelID, Voice: req.Voice}
	chunks := [][]byte{[]byte("pcm-chunk-1-"), []byte("pcm-chunk-2")}
	var total uint64
	for _, ch := range chunks {
		if err := onChunk(meta, ch); err != nil {
			return total, err
		}
		total += uint64(len(ch))
	}
	return total, nil
}

func (f *fakeTTSProvider) LoadModel(_ context.Context, modelID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.loadedIDs = append(f.loadedIDs, modelID)
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "loaded"
		}
	}
	return nil
}

func (f *fakeTTSProvider) UnloadModel(_ context.Context, modelID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.unloadedIDs = append(f.unloadedIDs, modelID)
	for i := range f.models {
		if f.models[i].ID == modelID {
			f.models[i].State = "idle"
		}
	}
	return nil
}

func newMultimodalTestService(t *testing.T, catalog ModelCatalog, speech SpeechProvider, tts TTSProvider) (*Service, string, string, *[]recordedActivity, *sync.Mutex) {
	t.Helper()
	var actMu sync.Mutex
	var activities []recordedActivity
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        catalog,
		Speech:         speech,
		TTS:            tts,
		AirgapEnabled:  func() bool { return false },
		DiscoverLANIPs: func() []string { return nil },
		RecordActivity: func(kind, modelTarget, boundary, state string, sentBytes, receivedBytes int64) {
			actMu.Lock()
			activities = append(activities, recordedActivity{
				kind: kind, modelTarget: modelTarget, boundary: boundary,
				state: state, sentBytes: sentBytes, receivedBytes: receivedBytes,
			})
			actMu.Unlock()
		},
		LANRefreshInterval: -1,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		svc.Close(ctx)
	})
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

func TestMultimodalModelsCatalogAndStatusEndpoints(t *testing.T) {
	embUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer embUpstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID: "qwen3-8b:q4", Name: "Qwen3 8B", Kind: ModelKindLLM,
				Capabilities: []string{CapabilityChat, CapabilityReasoning},
				PiModel:      "local:qwen3-8b:q4", State: "loaded", Engine: "omlx",
				BaseURL: embUpstream.URL, ServedModel: "qwen3-8b", Reasoning: true, Installed: true,
			},
			{
				ID: "qwen3-embedding-0.6b", Name: "Qwen3 Embedding 0.6B", Kind: ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:qwen3-embedding-0.6b", State: "loaded", Engine: "omlx",
				BaseURL: embUpstream.URL, ServedModel: "Qwen3-Embedding-0.6B-8bit", Installed: true,
			},
		},
	}
	speech := &fakeSpeechProvider{
		models: []ModelInfo{{
			ID: "sensevoice-small", Name: "SenseVoice Small", Kind: ModelKindAudioTranscription,
			Capabilities: []string{CapabilityAudioTranscription}, State: "idle", Engine: "sherpa-onnx", Installed: true,
		}},
	}
	tts := &fakeTTSProvider{
		models: []ModelInfo{{
			ID: "kokoro-v1.0-int8", Name: "Kokoro v1.0", Kind: ModelKindAudioSpeech,
			Capabilities: []string{CapabilityAudioSpeech}, State: "loaded", Engine: "kokoro-onnx",
			Voices: []string{"af_heart", "zf_xiaoyi"}, DefaultVoice: "af_heart", Installed: true,
		}},
	}

	svc, baseURL, apiKey, _, _ := newMultimodalTestService(t, cat, speech, tts)

	snap := svc.Status(context.Background())
	if !strings.HasSuffix(snap.Endpoints.OpenAIEmbeddings, "/v1/embeddings") ||
		!strings.HasSuffix(snap.Endpoints.AudioTranscriptions, "/v1/audio/transcriptions") ||
		!strings.HasSuffix(snap.Endpoints.AudioSpeech, "/v1/audio/speech") {
		t.Fatalf("missing multimodal endpoints in StatusSnapshot: %+v", snap.Endpoints)
	}
	if snap.ModelCount != 4 || snap.ExposedModelCount != 4 || snap.LoadedModelCount != 3 {
		t.Fatalf("unexpected model counts: total=%d exposed=%d loaded=%d", snap.ModelCount, snap.ExposedModelCount, snap.LoadedModelCount)
	}

	req, _ := http.NewRequest(http.MethodGet, baseURL+"/models", nil)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	var payload struct {
		Data []struct {
			ID     string `json:"id"`
			Linger struct {
				Kind         string         `json:"kind"`
				Capabilities map[string]any `json:"capabilities"`
				CapList      []string       `json:"capability_list"`
				Voices       []string       `json:"voices"`
			} `json:"linger"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode /v1/models: %v", err)
	}
	if len(payload.Data) != 4 {
		t.Fatalf("expected 4 models in /v1/models, got %d", len(payload.Data))
	}
	byID := map[string]string{}
	for _, item := range payload.Data {
		byID[item.ID] = item.Linger.Kind
	}
	if byID["qwen3-embedding-0.6b"] != ModelKindEmbedding ||
		byID["sensevoice-small"] != ModelKindAudioTranscription ||
		byID["kokoro-v1.0-int8"] != ModelKindAudioSpeech {
		t.Fatalf("unexpected model kinds in /v1/models: %+v", byID)
	}
}

func TestEmbeddingsEndpointSuccessAndValidation(t *testing.T) {
	var upstreamHits int
	var lastModel string
	var lastInput []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			http.Error(w, "wrong path "+r.URL.Path, http.StatusNotFound)
			return
		}
		upstreamHits++
		var body struct {
			Model string   `json:"model"`
			Input []string `json:"input"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		lastModel = body.Model
		lastInput = body.Input
		data := make([]map[string]any, len(body.Input))
		for i := range body.Input {
			data[i] = map[string]any{
				"object":    "embedding",
				"index":     i,
				"embedding": []float64{0.1, 0.2, float64(i)},
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"object": "list",
			"data":   data,
			"model":  body.Model,
			"usage":  map[string]any{"prompt_tokens": 12, "total_tokens": 12},
		})
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID: "qwen3-embedding-0.6b", Name: "Qwen3 Embed", Kind: ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:qwen3-embedding-0.6b", State: "loaded", Engine: "omlx",
				BaseURL: upstream.URL, ServedModel: "Qwen3-Embedding-0.6B-8bit", Installed: true,
			},
			{
				ID: "chat-only:q4", Name: "Chat Only", Kind: ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "local:chat-only:q4", State: "loaded", Engine: "omlx",
				BaseURL: upstream.URL, ServedModel: "chat-only", Installed: true,
			},
		},
	}

	svc, baseURL, apiKey, activities, actMu := newMultimodalTestService(t, cat, nil, nil)

	// 1. Missing auth -> 401
	unauthReq, _ := http.NewRequest(http.MethodPost, baseURL+"/embeddings", strings.NewReader(`{"model":"qwen3-embedding-0.6b","input":"hi"}`))
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth embeddings: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauth status=%d, want 401", unauthResp.StatusCode)
	}

	// 2. Valid array input -> 200 with canonical model ID & usage
	doPost := func(body string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/embeddings", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		res, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			t.Fatalf("POST /v1/embeddings: %v", reqErr)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res, raw
	}

	res, raw := doPost(`{"model":"qwen3-embedding-0.6b","input":["alpha","beta"]}`)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("embeddings status=%d body=%s", res.StatusCode, raw)
	}
	var embResp struct {
		Object string `json:"object"`
		Model  string `json:"model"`
		Data   []struct {
			Object    string    `json:"object"`
			Index     int       `json:"index"`
			Embedding []float64 `json:"embedding"`
		} `json:"data"`
		Usage struct {
			PromptTokens int `json:"prompt_tokens"`
			TotalTokens  int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &embResp); err != nil {
		t.Fatalf("decode embeddings response: %v", err)
	}
	if embResp.Object != "list" || embResp.Model != "qwen3-embedding-0.6b" || len(embResp.Data) != 2 || embResp.Usage.PromptTokens != 12 {
		t.Fatalf("unexpected embeddings response: %+v", embResp)
	}
	if lastModel != "Qwen3-Embedding-0.6B-8bit" || len(lastInput) != 2 {
		t.Fatalf("unexpected upstream request: model=%q input=%v", lastModel, lastInput)
	}

	// 3. Chat-only model rejected on /v1/embeddings (400 capability unsupported, zero upstream hit)
	hitsBefore := upstreamHits
	res, _ = doPost(`{"model":"chat-only:q4","input":"hello"}`)
	if res.StatusCode != http.StatusBadRequest || upstreamHits != hitsBefore {
		t.Fatalf("chat-only on /v1/embeddings: status=%d hits=%d (before=%d)", res.StatusCode, upstreamHits, hitsBefore)
	}

	// 4. Embedding-only model rejected on /v1/chat/completions
	chatReq, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-embedding-0.6b","messages":[{"role":"user","content":"hi"}]}`))
	chatReq.Header.Set("Authorization", "Bearer "+apiKey)
	chatRes, _ := http.DefaultClient.Do(chatReq)
	_ = chatRes.Body.Close()
	if chatRes.StatusCode != http.StatusBadRequest {
		t.Fatalf("embedding-only on /v1/chat/completions status=%d, want 400", chatRes.StatusCode)
	}

	// 5. Invalid input types & duplicate JSON keys -> 400
	for _, bad := range []string{
		`{"model":"qwen3-embedding-0.6b","input":123}`,
		`{"model":"qwen3-embedding-0.6b","input":[]}`,
		`{"model":"qwen3-embedding-0.6b","input":["ok",42]}`,
		`{"model":"qwen3-embedding-0.6b","input":"a","input":"b"}`,
		`{"model":"qwen3-embedding-0.6b","input":"a","encoding_format":"xml"}`,
		`{"model":"qwen3-embedding-0.6b","input":"a","dimensions":0}`,
	} {
		rBad, _ := doPost(bad)
		if rBad.StatusCode != http.StatusBadRequest {
			t.Fatalf("bad embeddings payload %s -> status=%d, want 400", bad, rBad.StatusCode)
		}
	}

	// 6. Unexposed embedding model -> 404
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"qwen3-embedding-0.6b": false},
	}); err != nil {
		t.Fatalf("hide embedding model: %v", err)
	}
	res, _ = doPost(`{"model":"qwen3-embedding-0.6b","input":"secret"}`)
	if res.StatusCode != http.StatusNotFound {
		t.Fatalf("unexposed embedding model status=%d, want 404", res.StatusCode)
	}

	// Verify networkactivity recorded kind="embeddings" with sanitized model target.
	actMu.Lock()
	foundEmbAct := false
	for _, a := range *activities {
		if a.kind == "embeddings" && a.modelTarget == "qwen3-embedding-0.6b" && a.state == "complete" {
			foundEmbAct = true
		}
	}
	actMu.Unlock()
	if !foundEmbAct {
		t.Fatalf("expected networkactivity embeddings event, got %+v", *activities)
	}
}

func TestAudioTranscriptionsEndpoint(t *testing.T) {
	var seenInput SpeechTranscribeInput
	speech := &fakeSpeechProvider{
		models: []ModelInfo{{
			ID: "sensevoice-small", Name: "SenseVoice Small", Kind: ModelKindAudioTranscription,
			Capabilities: []string{CapabilityAudioTranscription}, State: "loaded", Engine: "sherpa-onnx", Installed: true,
		}},
		transcribeFn: func(_ context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
			seenInput = req
			return SpeechTranscribeOutput{Text: "testing local speech", Language: "en", Model: req.ModelID}, nil
		},
	}

	svc, baseURL, apiKey, activities, actMu := newMultimodalTestService(t, &fakeCatalog{}, speech, nil)

	postMultipart := func(model, format, lang string, fileData []byte, includeFile bool) (*http.Response, []byte) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		if model != "" {
			_ = mw.WriteField("model", model)
		}
		if format != "" {
			_ = mw.WriteField("response_format", format)
		}
		if lang != "" {
			_ = mw.WriteField("language", lang)
		}
		if includeFile {
			fw, _ := mw.CreateFormFile("file", "clip.wav")
			_, _ = fw.Write(fileData)
		}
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
		return res, raw
	}

	// 1. JSON format success
	res, raw := postMultipart("sensevoice-small", "json", "en", []byte("RIFFfakewavdata"), true)
	if res.StatusCode != http.StatusOK {
		t.Fatalf("ASR json status=%d body=%s", res.StatusCode, raw)
	}
	var out struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Text != "testing local speech" {
		t.Fatalf("unexpected ASR json response: %s (err=%v)", raw, err)
	}
	if seenInput.ModelID != "sensevoice-small" || seenInput.Language != "en" || string(seenInput.Audio) != "RIFFfakewavdata" {
		t.Fatalf("unexpected transcribe input: %+v", seenInput)
	}

	// 2. Plain text format success
	res, raw = postMultipart("sensevoice-small", "text", "zh-CN", []byte("RIFFfakewavdata"), true)
	if res.StatusCode != http.StatusOK || string(raw) != "testing local speech" {
		t.Fatalf("ASR text status=%d body=%q", res.StatusCode, raw)
	}

	// 3. Invalid format / missing file / invalid language -> 400
	if r, _ := postMultipart("sensevoice-small", "srt", "en", []byte("abc"), true); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("unsupported response_format status=%d, want 400", r.StatusCode)
	}
	if r, _ := postMultipart("sensevoice-small", "json", "en", nil, false); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing file status=%d, want 400", r.StatusCode)
	}
	if r, _ := postMultipart("sensevoice-small", "json", "bad language!", []byte("abc"), true); r.StatusCode != http.StatusBadRequest {
		t.Fatalf("invalid language status=%d, want 400", r.StatusCode)
	}

	// 4. Hidden ASR model -> 404
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"sensevoice-small": false},
	}); err != nil {
		t.Fatalf("hide ASR model: %v", err)
	}
	if r, _ := postMultipart("sensevoice-small", "json", "en", []byte("abc"), true); r.StatusCode != http.StatusNotFound {
		t.Fatalf("hidden ASR model status=%d, want 404", r.StatusCode)
	}

	// Verify networkactivity kind="audio_transcription"
	actMu.Lock()
	foundASR := false
	for _, a := range *activities {
		if a.kind == "audio_transcription" && a.modelTarget == "sensevoice-small" && a.state == "complete" {
			foundASR = true
		}
	}
	actMu.Unlock()
	if !foundASR {
		t.Fatalf("expected networkactivity audio_transcription event, got %+v", *activities)
	}
}

func TestAudioSpeechEndpointWavAndStreamingPCM(t *testing.T) {
	tts := &fakeTTSProvider{
		models: []ModelInfo{{
			ID: "kokoro-v1.0-int8", Name: "Kokoro v1.0", Kind: ModelKindAudioSpeech,
			Capabilities: []string{CapabilityAudioSpeech}, State: "loaded", Engine: "kokoro-onnx",
			Voices: []string{"af_heart"}, DefaultVoice: "af_heart", Installed: true,
		}},
	}
	svc, baseURL, apiKey, activities, actMu := newMultimodalTestService(t, &fakeCatalog{}, nil, tts)

	doSpeech := func(body string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/speech", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /v1/audio/speech: %v", err)
		}
		raw, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		return res, raw
	}

	// 1. Default WAV synthesis
	res, raw := doSpeech(`{"model":"kokoro-v1.0-int8","input":"Hello LingerX","voice":"af_heart","response_format":"wav","speed":1.1}`)
	if res.StatusCode != http.StatusOK || !strings.HasPrefix(res.Header.Get("Content-Type"), "audio/wav") || !bytes.HasPrefix(raw, []byte("RIFF")) {
		t.Fatalf("WAV speech status=%d ct=%q body=%q", res.StatusCode, res.Header.Get("Content-Type"), raw)
	}

	// 2. Streaming PCM synthesis
	res, raw = doSpeech(`{"model":"kokoro-v1.0-int8","input":"Streaming audio","voice":"af_heart","response_format":"pcm","stream":true}`)
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Type") != "audio/pcm" || res.Header.Get("X-Audio-Sample-Rate") != "24000" || string(raw) != "pcm-chunk-1-pcm-chunk-2" {
		t.Fatalf("stream PCM status=%d ct=%q sr=%q body=%q", res.StatusCode, res.Header.Get("Content-Type"), res.Header.Get("X-Audio-Sample-Rate"), raw)
	}

	// 3. Validation guards: >8192 chars, invalid speed, bad format, bad voice, duplicate keys
	tooLong := strings.Repeat("a", maxAudioSpeechInputRunes+1)
	for _, bad := range []string{
		`{"model":"kokoro-v1.0-int8","input":""}`,
		`{"model":"kokoro-v1.0-int8","input":"` + tooLong + `"}`,
		`{"model":"kokoro-v1.0-int8","input":"hi","speed":9.5}`,
		`{"model":"kokoro-v1.0-int8","input":"hi","response_format":"mp3"}`,
		`{"model":"kokoro-v1.0-int8","input":"hi","voice":"../bad"}`,
		`{"model":"kokoro-v1.0-int8","input":"a","input":"b"}`,
	} {
		rBad, _ := doSpeech(bad)
		if rBad.StatusCode != http.StatusBadRequest {
			t.Fatalf("bad speech payload -> status=%d, want 400", rBad.StatusCode)
		}
	}

	// 4. Hidden TTS model -> 404
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"kokoro-v1.0-int8": false},
	}); err != nil {
		t.Fatalf("hide TTS model: %v", err)
	}
	if r, _ := doSpeech(`{"model":"kokoro-v1.0-int8","input":"hidden"}`); r.StatusCode != http.StatusNotFound {
		t.Fatalf("hidden TTS model status=%d, want 404", r.StatusCode)
	}

	// 5. Control socket model load/unload & network-activity endpoints
	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()

	loadRes, err := http.Post(ctrl.URL+"/v1/unified-gateway/models/load", "application/json", strings.NewReader(`{"model_id":"kokoro-v1.0-int8"}`))
	if err != nil || loadRes.StatusCode != http.StatusOK {
		t.Fatalf("control load failed: err=%v status=%v", err, loadRes)
	}
	_ = loadRes.Body.Close()

	unloadRes, err := http.Post(ctrl.URL+"/v1/unified-gateway/models/unload", "application/json", strings.NewReader(`{"model_id":"kokoro-v1.0-int8"}`))
	if err != nil || unloadRes.StatusCode != http.StatusOK {
		t.Fatalf("control unload failed: err=%v status=%v", err, unloadRes)
	}
	_ = unloadRes.Body.Close()

	netRes, err := http.Get(ctrl.URL + "/v1/unified-gateway/network-activity")
	if err != nil || netRes.StatusCode != http.StatusOK {
		t.Fatalf("control network-activity failed: err=%v status=%v", err, netRes)
	}
	_ = netRes.Body.Close()

	// Verify networkactivity kind="audio_speech"
	actMu.Lock()
	foundTTS := false
	for _, a := range *activities {
		if a.kind == "audio_speech" && a.modelTarget == "kokoro-v1.0-int8" && a.state == "complete" {
			foundTTS = true
		}
	}
	actMu.Unlock()
	if !foundTTS {
		t.Fatalf("expected networkactivity audio_speech event, got %+v", *activities)
	}
}

func TestAudioSpeechStreamErrorBeforeAndAfterHeader(t *testing.T) {
	failEarly := true
	tts := &fakeTTSProvider{
		models: []ModelInfo{{
			ID: "kokoro-v1.0-int8", Name: "Kokoro v1.0", Kind: ModelKindAudioSpeech,
			Capabilities: []string{CapabilityAudioSpeech}, State: "loaded", Engine: "kokoro-onnx", Installed: true,
		}},
		streamFn: func(_ context.Context, _ TTSSynthesizeInput, onChunk func(TTSStreamChunkMeta, []byte) error) (uint64, error) {
			if failEarly {
				return 0, errors.New("engine crashed before audio")
			}
			_ = onChunk(TTSStreamChunkMeta{SampleRate: 24000}, []byte("partial"))
			return 7, errors.New("mid-stream disconnect")
		},
	}
	_, baseURL, apiKey, _, _ := newMultimodalTestService(t, &fakeCatalog{}, nil, tts)

	req1, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/speech", strings.NewReader(`{"model":"kokoro-v1.0-int8","input":"hi","response_format":"pcm","stream":true}`))
	req1.Header.Set("Authorization", "Bearer "+apiKey)
	res1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("early error request: %v", err)
	}
	_ = res1.Body.Close()
	if res1.StatusCode != http.StatusBadGateway {
		t.Fatalf("early stream error status=%d, want 502", res1.StatusCode)
	}

	failEarly = false
	req2, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/speech", strings.NewReader(`{"model":"kokoro-v1.0-int8","input":"hi","response_format":"pcm","stream":true}`))
	req2.Header.Set("Authorization", "Bearer "+apiKey)
	res2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("mid-stream request: %v", err)
	}
	raw2, _ := io.ReadAll(res2.Body)
	_ = res2.Body.Close()
	if res2.StatusCode != http.StatusOK || string(raw2) != "partial" {
		t.Fatalf("mid-stream status=%d body=%q", res2.StatusCode, raw2)
	}
}
