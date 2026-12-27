package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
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

// TestMultimodalFiveEndpointMixedSoakAndRecovery exercises all 5 local Unified
// Gateway endpoints concurrently under -race:
//   - /v1/chat/completions (streaming SSE + intentional mid-stream client cancel)
//   - /v1/embeddings
//   - /v1/audio/transcriptions (json + verbose_json segments)
//   - /v1/audio/speech (wav + streaming pcm)
//   - /v1/ocr (multipart + json + raw binary)
//
// Mid-soak it injects 3 transient backend crash/restart cycles and toggles
// Air-Gap mode on/off, asserting zero slot leaks, zero races, and zero secret
// leakage into telemetry or network activity ledgers.
func TestMultimodalFiveEndpointMixedSoakAndRecovery(t *testing.T) {
	var crashRemaining atomic.Int32
	var chatCompleted atomic.Int64
	var chatCancelled atomic.Int64
	var embedCompleted atomic.Int64
	var asrCompleted atomic.Int64
	var ttsCompleted atomic.Int64
	var ocrCompleted atomic.Int64

	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			var req struct {
				Stream   bool `json:"stream"`
				Messages []struct {
					Content string `json:"content"`
				} `json:"messages"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if crashRemaining.Add(-1) >= 0 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"message":"simulated sidecar crash restarting"}}`))
				return
			}
			isSlowCancel := len(req.Messages) > 0 && strings.Contains(req.Messages[0].Content, "CANCEL_MID_STREAM")
			if req.Stream {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				flusher, _ := w.(http.Flusher)
				chunks := []string{"Hello", " from", " local", " 24GB", " Mac"}
				for idx, tok := range chunks {
					if r.Context().Err() != nil {
						return
					}
					line := fmt.Sprintf("data: {\"id\":\"chatcmpl-soak\",\"object\":\"chat.completion.chunk\",\"model\":\"qwen3.5-9b-oq4e\",\"choices\":[{\"index\":0,\"delta\":{\"content\":%q},\"finish_reason\":null}]}\n\n", tok)
					_, _ = w.Write([]byte(line))
					if flusher != nil {
						flusher.Flush()
					}
					if isSlowCancel && idx == 0 {
						select {
						case <-r.Context().Done():
							return
						case <-time.After(150 * time.Millisecond):
						}
					}
				}
				_, _ = w.Write([]byte("data: {\"id\":\"chatcmpl-soak\",\"object\":\"chat.completion.chunk\",\"model\":\"qwen3.5-9b-oq4e\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":16,\"completion_tokens\":5,\"total_tokens\":21}}\n\n"))
				_, _ = w.Write([]byte("data: [DONE]\n\n"))
				if flusher != nil {
					flusher.Flush()
				}
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-soak","object":"chat.completion","model":"qwen3.5-9b-oq4e","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}`))
		case "/v1/embeddings":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"object":"list","model":"qwen3-embedding-0.6b","data":[{"object":"embedding","index":0,"embedding":[0.12,0.34,0.56,0.78]}],"usage":{"prompt_tokens":6,"total_tokens":6}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstreamSrv.Close()

	catalog := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:             "qwen3.5-9b-oq4e",
				Name:           "Qwen3.5 9B oQ4e",
				Kind:           ModelKindLLM,
				Capabilities:   []string{CapabilityChat},
				PiModel:        "localmodels-omlx/qwen3.5-9b-oq4e",
				State:          "loaded",
				Engine:         "omlx",
				BaseURL:        upstreamSrv.URL + "/v1",
				ServedModel:    "qwen3.5-9b-oq4e",
				MaxConcurrency: 2,
				Installed:      true,
			},
			{
				ID:             "qwen3-embedding-0.6b",
				Name:           "Qwen3 Embedding 0.6B",
				Kind:           ModelKindEmbedding,
				Capabilities:   []string{CapabilityEmbedding},
				PiModel:        "omlx-embed:qwen3-embedding-0.6b",
				State:          "loaded",
				Engine:         "omlx",
				BaseURL:        upstreamSrv.URL + "/v1",
				ServedModel:    "qwen3-embedding-0.6b",
				MaxConcurrency: 4,
				Installed:      true,
			},
		},
	}

	dur := 3.2
	speech := &fakeSpeechProvider{
		models: []ModelInfo{{
			ID:             "funasr-nano",
			Name:           "FunASR Nano",
			Kind:           ModelKindAudioTranscription,
			Capabilities:   []string{CapabilityAudioTranscription},
			State:          "loaded",
			Engine:         "funasr-onnx",
			MaxConcurrency: 2,
			Installed:      true,
		}},
		transcribeFn: func(_ context.Context, req SpeechTranscribeInput) (SpeechTranscribeOutput, error) {
			return SpeechTranscribeOutput{
				Text:     "local audio transcription verified",
				Language: "en",
				Duration: &dur,
				Model:    req.ModelID,
				Segments: []SpeechTranscribeSegment{
					{Start: 0.0, End: 1.5, Text: "local audio"},
					{Start: 1.5, End: 3.2, Text: "transcription verified"},
				},
			}, nil
		},
	}

	tts := &fakeTTSProvider{
		models: []ModelInfo{{
			ID:             "kokoro-v1.0-int8",
			Name:           "Kokoro v1.0",
			Kind:           ModelKindAudioSpeech,
			Capabilities:   []string{CapabilityAudioSpeech},
			State:          "loaded",
			Engine:         "kokoro-onnx",
			Voices:         []string{"af_heart"},
			DefaultVoice:   "af_heart",
			MaxConcurrency: 2,
			Installed:      true,
		}},
	}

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

	var airgapOn atomic.Bool
	var actMu sync.Mutex
	var activities []recordedActivity

	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		Catalog:        catalog,
		Speech:         speech,
		TTS:            tts,
		OCR:            ocr,
		AirgapEnabled:  airgapOn.Load,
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
	snap, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	baseURL := snap.BaseURL

	httpClient := &http.Client{Timeout: 5 * time.Second}
	errCh := make(chan error, 128)
	var wg sync.WaitGroup

	// 1. Chat worker (streaming + mid-stream cancel + 3 transient crash recoveries).
	wg.Add(1)
	go func() {
		defer wg.Done()
		for round := 0; round < 9; round++ {
			if round == 2 || round == 5 || round == 7 {
				// Inject 3 transient sidecar failures; verify subsequent retry recovers.
				crashRemaining.Store(1)
				req, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions",
					strings.NewReader(`{"model":"qwen3.5-9b-oq4e","messages":[{"role":"user","content":"probe crash"}],"stream":false}`))
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")
				res, doErr := httpClient.Do(req)
				if doErr != nil {
					errCh <- fmt.Errorf("chat crash round %d: %w", round, doErr)
					return
				}
				_ = res.Body.Close()
				if res.StatusCode != http.StatusServiceUnavailable {
					errCh <- fmt.Errorf("chat crash round %d status=%d want 503", round, res.StatusCode)
					return
				}
			}

			if round%3 == 1 {
				// Mid-stream cancellation test.
				cancelCtx, cancel := context.WithCancel(context.Background())
				req, _ := http.NewRequestWithContext(cancelCtx, http.MethodPost, baseURL+"/chat/completions",
					strings.NewReader(`{"model":"qwen3.5-9b-oq4e","messages":[{"role":"user","content":"CANCEL_MID_STREAM"}],"stream":true}`))
				req.Header.Set("Authorization", "Bearer "+apiKey)
				req.Header.Set("Content-Type", "application/json")
				res, doErr := httpClient.Do(req)
				if doErr != nil {
					cancel()
					if errors.Is(doErr, context.Canceled) {
						chatCancelled.Add(1)
						continue
					}
					errCh <- fmt.Errorf("chat cancel round %d: %w", round, doErr)
					return
				}
				buf := make([]byte, 64)
				_, _ = res.Body.Read(buf)
				cancel()
				_ = res.Body.Close()
				chatCancelled.Add(1)
				continue
			}

			req, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions",
				strings.NewReader(`{"model":"qwen3.5-9b-oq4e","messages":[{"role":"user","content":"hello"}],"stream":true}`))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")
			res, doErr := httpClient.Do(req)
			if doErr != nil {
				errCh <- fmt.Errorf("chat stream round %d: %w", round, doErr)
				return
			}
			body, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK || !strings.Contains(string(body), "[DONE]") {
				errCh <- fmt.Errorf("chat stream round %d status=%d body=%q", round, res.StatusCode, string(body))
				return
			}
			chatCompleted.Add(1)
		}
	}()

	// 2. Embeddings worker.
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 10; i++ {
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/embeddings",
				strings.NewReader(`{"model":"qwen3-embedding-0.6b","input":"local multimodal soak"}`))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")
			res, doErr := httpClient.Do(req)
			if doErr != nil {
				errCh <- fmt.Errorf("embeddings iter %d: %w", i, doErr)
				return
			}
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK {
				errCh <- fmt.Errorf("embeddings iter %d status=%d", i, res.StatusCode)
				return
			}
			embedCompleted.Add(1)
		}
	}()

	// 3. ASR worker (alternating json and verbose_json).
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			var mp bytes.Buffer
			mw := multipart.NewWriter(&mp)
			_ = mw.WriteField("model", "funasr-nano")
			if i%2 == 0 {
				_ = mw.WriteField("response_format", "verbose_json")
			} else {
				_ = mw.WriteField("response_format", "json")
			}
			fw, _ := mw.CreateFormFile("file", "clip.wav")
			_, _ = fw.Write([]byte("RIFFfakewav"))
			_ = mw.Close()

			req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/transcriptions", &mp)
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", mw.FormDataContentType())
			res, doErr := httpClient.Do(req)
			if doErr != nil {
				errCh <- fmt.Errorf("asr iter %d: %w", i, doErr)
				return
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK || !strings.Contains(string(raw), "local audio transcription verified") {
				errCh <- fmt.Errorf("asr iter %d status=%d body=%s", i, res.StatusCode, raw)
				return
			}
			asrCompleted.Add(1)
		}
	}()

	// 4. TTS worker (alternating WAV and streaming PCM).
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 8; i++ {
			payload := `{"model":"kokoro-v1.0-int8","input":"local voice check","response_format":"wav"}`
			if i%2 == 1 {
				payload = `{"model":"kokoro-v1.0-int8","input":"local voice stream","response_format":"pcm","stream":true}`
			}
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/audio/speech", strings.NewReader(payload))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")
			res, doErr := httpClient.Do(req)
			if doErr != nil {
				errCh <- fmt.Errorf("tts iter %d: %w", i, doErr)
				return
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK || len(raw) == 0 {
				errCh <- fmt.Errorf("tts iter %d status=%d len=%d", i, res.StatusCode, len(raw))
				return
			}
			ttsCompleted.Add(1)
		}
	}()

	// 5. OCR worker (cycling raw PNG, multipart, and JSON base64 while Air-Gap toggles).
	wg.Add(1)
	go func() {
		defer wg.Done()
		pngBytes := minimalValidPNGBytes()
		for i := 0; i < 9; i++ {
			if i == 3 {
				airgapOn.Store(true)
				svc.SetAirgapEnabled(true)
			} else if i == 6 {
				airgapOn.Store(false)
				svc.SetAirgapEnabled(false)
			}
			var req *http.Request
			switch i % 3 {
			case 0:
				req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", bytes.NewReader(pngBytes))
				req.Header.Set("Content-Type", "image/png")
			case 1:
				var mp bytes.Buffer
				mw := multipart.NewWriter(&mp)
				fw, _ := mw.CreateFormFile("file", "snap.png")
				_, _ = fw.Write(pngBytes)
				_ = mw.Close()
				req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", &mp)
				req.Header.Set("Content-Type", mw.FormDataContentType())
			default:
				body := fmt.Sprintf(`{"image_base64":%q}`, base64.StdEncoding.EncodeToString(pngBytes))
				req, _ = http.NewRequest(http.MethodPost, baseURL+"/ocr", strings.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
			}
			req.Header.Set("Authorization", "Bearer "+apiKey)
			res, doErr := httpClient.Do(req)
			if doErr != nil {
				errCh <- fmt.Errorf("ocr iter %d: %w", i, doErr)
				return
			}
			raw, _ := io.ReadAll(res.Body)
			_ = res.Body.Close()
			if res.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Invoice Total") {
				errCh <- fmt.Errorf("ocr iter %d status=%d body=%s", i, res.StatusCode, raw)
				return
			}
			ocrCompleted.Add(1)
		}
	}()

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("multimodal soak failure: %v", err)
	}

	if chatCompleted.Load() < 6 || chatCancelled.Load() < 3 || embedCompleted.Load() != 10 ||
		asrCompleted.Load() != 8 || ttsCompleted.Load() != 8 || ocrCompleted.Load() != 9 {
		t.Fatalf("unexpected soak counts: chat=%d cancel=%d embed=%d asr=%d tts=%d ocr=%d",
			chatCompleted.Load(), chatCancelled.Load(), embedCompleted.Load(),
			asrCompleted.Load(), ttsCompleted.Load(), ocrCompleted.Load())
	}

	// Poll briefly for any cancelled goroutine's defer cleanup to finish.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if svc.ActiveRequestCount() == 0 && len(svc.ActiveModelIDs()) == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if svc.ActiveRequestCount() != 0 || len(svc.ActiveModelIDs()) != 0 {
		t.Fatalf("leaked active slots after soak drain: activeRequests=%d activeModels=%v",
			svc.ActiveRequestCount(), svc.ActiveModelIDs())
	}

	// Verify all 5 modalities appear in sanitized networkactivity without secret leakage.
	seenKinds := make(map[string]int)
	actMu.Lock()
	for _, ev := range activities {
		seenKinds[ev.kind]++
		if strings.Contains(ev.modelTarget, apiKey) || strings.Contains(ev.modelTarget, "sk-lx-") {
			t.Fatalf("secret leaked into networkactivity target: %+v", ev)
		}
	}
	actMu.Unlock()
	for _, wantKind := range []string{"chat", "embeddings", "audio_transcription", "audio_speech", "ocr"} {
		if seenKinds[wantKind] == 0 {
			t.Fatalf("expected networkactivity kind %q during soak, got %+v", wantKind, seenKinds)
		}
	}
}
