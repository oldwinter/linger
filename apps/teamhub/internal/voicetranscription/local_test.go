package voicetranscription

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func testHandlerClient(handler http.HandlerFunc) *http.Client {
	return &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			handler(rec, r)
			return rec.Result(), nil
		}),
	}
}

func TestLocalTranscriberRelayAndSegments(t *testing.T) {
	var gotAuth, gotPhase string
	var gotBody map[string]any
	client := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/v1/voice/local-asr/transcribe" {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		gotPhase = r.Header.Get("X-Linger-ASR-Final")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"text": "Hello world. Second sentence.",
			"model": "whisper-large-v3-turbo",
			"requested_device": "gpu",
			"segments": [
				{"start": 0.2, "end": 1.1, "text": "Hello world."},
				{"start": 1.0, "end": 1.9, "text": "Second sentence."}
			]
		}`))
	})

	useGPU := true
	keepLoaded := 900
	cfg := LocalConfig{
		RelayURL:   "http://node-services.local",
		RelayToken: "internal-secret",
		HTTPClient: client,
	}
	target := LocalTarget{
		TenantID:          "tenant_1",
		OwnerActorID:      "actor_1",
		ComputerID:        "computer_1",
		ModelID:           "whisper-large-v3-turbo",
		Language:          "auto",
		UseGPU:            &useGPU,
		KeepLoadedSeconds: &keepLoaded,
	}
	transcriber, err := NewLocalTranscriber(cfg, target)
	if err != nil {
		t.Fatalf("NewLocalTranscriber: %v", err)
	}
	pcm := make([]byte, 2*16000*2) // 2 seconds of 16 kHz mono PCM
	segments, err := transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil {
		t.Fatalf("TranscribeArchivePCM: %v", err)
	}
	if gotPhase != "" {
		t.Fatalf("unexpected Whisper phase %q", gotPhase)
	}
	if gotAuth != "Bearer internal-secret" {
		t.Fatalf("Authorization = %q, want Bearer internal-secret", gotAuth)
	}
	if gotBody["computer_id"] != "computer_1" || gotBody["model_id"] != "whisper-large-v3-turbo" {
		t.Fatalf("unexpected relay body: %+v", gotBody)
	}
	rawWav, err := base64.StdEncoding.DecodeString(gotBody["audio_wav_base64"].(string))
	if err != nil || len(rawWav) != 44+len(pcm) || string(rawWav[:4]) != "RIFF" {
		t.Fatalf("unexpected WAV payload len=%d err=%v", len(rawWav), err)
	}
	if len(segments) != 2 {
		t.Fatalf("len(segments) = %d, want 2: %+v", len(segments), segments)
	}
	if segments[0].StartMS != 200 || segments[0].EndMS != 1100 || segments[0].Text != "Hello world." {
		t.Fatalf("segment[0] = %+v", segments[0])
	}
	// Overlapping segment start is clamped monotonically to previous EndMS.
	if segments[1].StartMS != 1100 || segments[1].EndMS != 1900 || segments[1].Text != "Second sentence." {
		t.Fatalf("segment[1] = %+v", segments[1])
	}
	target.ModelID = "qwen3-asr-0.6b"
	transcriber, err = NewLocalTranscriber(cfg, target)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := transcriber.TranscribeArchivePCM(context.Background(), pcm); err != nil || gotPhase != "1" {
		t.Fatalf("expected Qwen archive final via relay, phase=%q err=%v", gotPhase, err)
	}
}

func TestLocalTranscriberPropagatesVocabularyAndSpokenLanguages(t *testing.T) {
	// 1. Relay mode forwards spoken_languages and custom_vocabulary.
	var relayBody map[string]any
	relayClient := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&relayBody); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"oMLX ready","model":"whisper-large-v3-turbo","requested_device":"gpu"}`))
	})
	relayTranscriber, err := NewLocalTranscriber(LocalConfig{
		RelayURL:   "http://node-services.local",
		RelayToken: "secret",
		HTTPClient: relayClient,
	}, LocalTarget{
		TenantID:         "ten_1",
		OwnerActorID:     "act_1",
		ComputerID:       "comp_1",
		ModelID:          "whisper-large-v3-turbo",
		SpokenLanguages:  []string{"zh", "en"},
		CustomVocabulary: []string{"oMLX", "LingerX"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := relayTranscriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200)); err != nil {
		t.Fatal(err)
	}
	langs, _ := relayBody["spoken_languages"].([]any)
	vocab, _ := relayBody["custom_vocabulary"].([]any)
	if len(langs) != 2 || langs[0] != "zh" || len(vocab) != 2 || vocab[0] != "oMLX" {
		t.Fatalf("unexpected relay spoken_languages/custom_vocabulary: %#v", relayBody)
	}

	// 2. Direct Whisper passes prompt + language_hints; SenseVoice gracefully omits prompt.
	var gotPrompt, gotHints string
	directClient := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(1 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotPrompt = r.FormValue("prompt")
		gotHints = r.FormValue("language_hints")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"text":"ok"}`))
	})
	whisperDirect, err := NewLocalTranscriber(LocalConfig{DirectURL: "http://127.0.0.1:8080", HTTPClient: directClient}, LocalTarget{
		ModelID:          "whisper-large-v3-turbo",
		SpokenLanguages:  []string{"zh", "en"},
		CustomVocabulary: []string{"oMLX", "Noise_XK"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := whisperDirect.TranscribeArchivePCM(context.Background(), make([]byte, 3200)); err != nil {
		t.Fatal(err)
	}
	if gotPrompt != "oMLX, Noise_XK" || gotHints != "zh,en" {
		t.Fatalf("whisper direct got prompt=%q hints=%q", gotPrompt, gotHints)
	}

	gotPrompt, gotHints = "", ""
	senseDirect, err := NewLocalTranscriber(LocalConfig{DirectURL: "http://127.0.0.1:8080", HTTPClient: directClient}, LocalTarget{
		ModelID:          "sensevoice-small",
		SpokenLanguages:  []string{"ja"},
		CustomVocabulary: []string{"oMLX"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := senseDirect.TranscribeArchivePCM(context.Background(), make([]byte, 3200)); err != nil {
		t.Fatal(err)
	}
	if gotPrompt != "" {
		t.Fatalf("sensevoice should omit prompt gracefully, got %q", gotPrompt)
	}
}

func TestLocalTranscriberDirectFallbackTextAndSilence(t *testing.T) {
	var responseBody string
	var gotModel, gotLang, gotFilename, gotPhase string
	client := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		gotPhase = r.Header.Get("X-Linger-ASR-Final")
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotModel = r.FormValue("model")
		gotLang = r.FormValue("language")
		file, header, err := r.FormFile("file")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotFilename = header.Filename
		_, _ = io.Copy(io.Discard, file)
		_ = file.Close()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(responseBody))
	})

	transcriber, err := NewLocalTranscriber(LocalConfig{
		DirectURL:  "http://127.0.0.1:18220",
		HTTPClient: client,
	}, LocalTarget{
		ModelID:  "qwen3-asr-0.6b",
		Language: "auto",
	})
	if err != nil {
		t.Fatalf("NewLocalTranscriber: %v", err)
	}
	pcm := make([]byte, 16000*2) // 1s

	responseBody = `{"text":"  plain transcript without segments  "}`
	segments, err := transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil {
		t.Fatalf("TranscribeArchivePCM text fallback: %v", err)
	}
	if gotPhase != "1" {
		t.Fatalf("expected direct archive final, got %q", gotPhase)
	}
	if gotModel != "qwen3-asr-0.6b" || gotLang != "" || gotFilename != "archive.wav" {
		t.Fatalf("unexpected direct form fields: model=%q lang=%q file=%q", gotModel, gotLang, gotFilename)
	}
	if len(segments) != 1 || segments[0].StartMS != 0 || segments[0].EndMS != 1000 || segments[0].Text != "plain transcript without segments" {
		t.Fatalf("unexpected text fallback segments: %+v", segments)
	}

	responseBody = `{"text":"   ","segments":[]}`
	segments, err = transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil || len(segments) != 0 {
		t.Fatalf("silence = (%+v, %v), want empty nil", segments, err)
	}
}

func TestLocalTranscriberMapsHTTPStatuses(t *testing.T) {
	cases := []struct {
		status int
		want   error
	}{
		{http.StatusServiceUnavailable, ErrProviderFailure},
		{http.StatusBadGateway, ErrProviderFailure},
		{http.StatusNotFound, ErrProviderFailure},
		{http.StatusRequestTimeout, ErrProviderTimeout},
		{http.StatusGatewayTimeout, ErrProviderTimeout},
		{http.StatusTooManyRequests, ErrProviderRateLimited},
		{http.StatusBadRequest, ErrProviderRejected},
		{http.StatusConflict, ErrProviderRejected},
	}
	for _, tc := range cases {
		client := testHandlerClient(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(`{"error":{"code":"ERR","message":"boom"}}`))
		})
		transcriber, err := NewLocalTranscriber(LocalConfig{
			RelayURL:   "http://node-services.local",
			RelayToken: "secret",
			HTTPClient: client,
		}, LocalTarget{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_1",
			ComputerID:   "computer_1",
		})
		if err != nil {
			t.Fatalf("NewLocalTranscriber: %v", err)
		}
		_, err = transcriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200))
		if !errors.Is(err, tc.want) {
			t.Fatalf("status %d -> err = %v, want %v", tc.status, err, tc.want)
		}
	}
}

func TestLocalTranscriberRejectsUnconfiguredTarget(t *testing.T) {
	_, err := NewLocalTranscriber(LocalConfig{}, LocalTarget{ComputerID: "computer_1"})
	if !errors.Is(err, ErrProviderNotConfigured) {
		t.Fatalf("NewLocalTranscriber unconfigured = %v, want ErrProviderNotConfigured", err)
	}
	if !strings.Contains(ErrProviderNotConfigured.Error(), "voice transcription") {
		t.Fatalf("unexpected error text: %v", ErrProviderNotConfigured)
	}
}

type blockingReadCloser struct {
	ctx context.Context
}

func (b blockingReadCloser) Read(_ []byte) (int, error) {
	<-b.ctx.Done()
	return 0, b.ctx.Err()
}

func (blockingReadCloser) Close() error { return nil }

func TestLocalTranscriberDirectBodyTimeoutMapsToProviderTimeout(t *testing.T) {
	client := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       blockingReadCloser{ctx: r.Context()},
			}, nil
		}),
	}
	transcriber, err := NewLocalTranscriber(LocalConfig{
		DirectURL:  "http://127.0.0.1:18220",
		HTTPClient: client,
	}, LocalTarget{ModelID: "whisper-large-v3-turbo"})
	if err != nil {
		t.Fatalf("NewLocalTranscriber: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = transcriber.TranscribeArchivePCM(ctx, make([]byte, 3200))
	if !errors.Is(err, ErrProviderTimeout) {
		t.Fatalf("slow body after 200 header -> err = %v, want ErrProviderTimeout", err)
	}
	if errors.Is(err, ErrInvalidProviderResponse) {
		t.Fatalf("slow body must not be classified as ErrInvalidProviderResponse")
	}
}

func TestLocalTranscriberRejectsMalformedPayloadsAndAcceptsExplicitSilence(t *testing.T) {
	for _, tc := range []struct {
		name    string
		body    string
		wantErr error
	}{
		{name: "null payload", body: "null", wantErr: ErrInvalidProviderPayload},
		{name: "empty object missing text", body: "{}", wantErr: ErrInvalidProviderPayload},
		{name: "null text field", body: `{"text":null}`, wantErr: ErrInvalidProviderPayload},
		{name: "non-string text field", body: `{"text":123}`, wantErr: ErrInvalidProviderPayload},
		{name: "truncated json", body: `{"text":"hi`, wantErr: ErrInvalidProviderPayload},
		{name: "explicit empty silence", body: `{"text":""}`, wantErr: nil},
	} {
		t.Run("direct/"+tc.name, func(t *testing.T) {
			client := &http.Client{
				Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(bytes.NewBufferString(tc.body)),
					}, nil
				}),
			}
			transcriber, err := NewLocalTranscriber(LocalConfig{
				DirectURL:  "http://127.0.0.1:18220",
				HTTPClient: client,
			}, LocalTarget{ModelID: "whisper-large-v3-turbo"})
			if err != nil {
				t.Fatalf("NewLocalTranscriber: %v", err)
			}
			segments, err := transcriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200))
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("body %q -> err = %v, want %v", tc.body, err, tc.wantErr)
				}
				if errors.Is(err, ErrInvalidProviderResponse) {
					t.Fatalf("body %q must not map to ErrInvalidProviderResponse", tc.body)
				}
				return
			}
			if err != nil || len(segments) != 0 {
				t.Fatalf("silence body %q -> (%+v, %v), want empty nil", tc.body, segments, err)
			}
		})
	}

	// Relay 200 with missing text must also fail rather than committing silence.
	relayClient := testHandlerClient(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	})
	relayTranscriber, err := NewLocalTranscriber(LocalConfig{
		RelayURL:   "http://node-services.local",
		RelayToken: "secret",
		HTTPClient: relayClient,
	}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
	if err != nil {
		t.Fatalf("NewLocalTranscriber relay: %v", err)
	}
	if _, err := relayTranscriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200)); !errors.Is(err, ErrInvalidProviderPayload) {
		t.Fatalf("relay empty object -> err = %v, want ErrInvalidProviderPayload", err)
	}
}

func TestLocalTranscriberDistinguishesPermanentRelay502FromProxy502(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   error
	}{
		{
			name:   "permanent daemon tool missing 502",
			status: http.StatusBadGateway,
			body:   `{"error":{"code":"TOOL_NOT_INSTALLED","message":"localmodels tool is not installed","request_id":"req_1"}}`,
			want:   ErrProviderRejected,
		},
		{
			name:   "permanent sidecar 4xx 502",
			status: http.StatusBadGateway,
			body:   `{"error":{"code":"SIDECAR_HTTP_400","message":"unsupported audio","request_id":"req_2"}}`,
			want:   ErrProviderRejected,
		},
		{
			name:   "permanent speech unsupported 502",
			status: http.StatusBadGateway,
			body:   `{"error":{"code":"SPEECH_UNSUPPORTED","message":"speech unsupported","request_id":"req_3"}}`,
			want:   ErrProviderRejected,
		},
		{
			name:   "generic html proxy 502 stays retryable",
			status: http.StatusBadGateway,
			body:   `<html><body>502 Bad Gateway</body></html>`,
			want:   ErrProviderFailure,
		},
		{
			name:   "retryable sidecar 5xx 503 stays retryable",
			status: http.StatusServiceUnavailable,
			body:   `{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"offline","request_id":"req_4"}}`,
			want:   ErrProviderFailure,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			client := testHandlerClient(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			})
			transcriber, err := NewLocalTranscriber(LocalConfig{
				RelayURL:   "http://node-services.local",
				RelayToken: "secret",
				HTTPClient: client,
			}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
			if err != nil {
				t.Fatalf("NewLocalTranscriber: %v", err)
			}
			_, err = transcriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200))
			if !errors.Is(err, tc.want) {
				t.Fatalf("status=%d body=%s -> err = %v, want %v", tc.status, tc.body, err, tc.want)
			}
		})
	}
}

func TestLocalSegmentsPreservesTrailingAndNonFiniteTimestamps(t *testing.T) {
	// Whisper-style segments whose timestamps overshoot the 25s block boundary
	// must never drop trailing text.
	segments := localSegments("first sentence trailing words final bit", []localSegment{
		{Start: 0.0, End: 25.04, Text: "first sentence"},
		{Start: 24.6, End: 25.2, Text: "trailing words"},
		{Start: 25.0, End: 25.4, Text: "final bit"},
	}, 25_000)
	if len(segments) != 1 {
		t.Fatalf("len(segments) = %d, want 1: %+v", len(segments), segments)
	}
	if segments[0].StartMS != 0 || segments[0].EndMS != 25_000 {
		t.Fatalf("bounds = [%d..%d], want [0..25000]", segments[0].StartMS, segments[0].EndMS)
	}
	if segments[0].Text != "first sentence trailing words final bit" {
		t.Fatalf("text = %q, want all trailing text preserved", segments[0].Text)
	}

	// Non-finite floats must not panic or drop text.
	nanSegs := localSegments("", []localSegment{
		{Start: math.NaN(), End: math.Inf(1), Text: "nan segment"},
		{Start: math.Inf(-1), End: math.NaN(), Text: "inf segment"},
	}, 5_000)
	if len(nanSegs) == 0 || !strings.Contains(nanSegs[0].Text, "nan segment") || !strings.Contains(nanSegs[0].Text, "inf segment") {
		t.Fatalf("non-finite segments = %+v, want both texts preserved", nanSegs)
	}

	// All segments starting at or past totalMS with empty top-level text still preserve text.
	lateOnly := localSegments("", []localSegment{
		{Start: 25.1, End: 25.5, Text: "after block end"},
	}, 25_000)
	if len(lateOnly) != 1 || lateOnly[0].Text != "after block end" || lateOnly[0].StartMS != 0 || lateOnly[0].EndMS != 25_000 {
		t.Fatalf("late-only segments = %+v", lateOnly)
	}
}

func TestLocalTranscriberDefaultClientBlocksRedirects(t *testing.T) {
	redirectHit := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/steal", http.StatusFound)
	}))
	defer relay.Close()

	transcriber, err := NewLocalTranscriber(LocalConfig{
		RelayURL:   relay.URL,
		RelayToken: "relay-bearer-secret",
	}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = transcriber.TranscribeArchivePCM(t.Context(), make([]byte, 3200))
	if !errors.Is(err, ErrProviderFailure) {
		t.Fatalf("redirect error = %v, want ErrProviderFailure", err)
	}
	if redirectHit {
		t.Fatal("local transcriber followed redirect and could leak relay token")
	}
	if strings.Contains(err.Error(), "relay-bearer-secret") {
		t.Fatalf("error leaked relay token: %v", err)
	}
}

func TestLocalTranscriberRelayBoundsOversizedMalformedAndSlowBodies(t *testing.T) {
	t.Run("oversized 200 body", func(t *testing.T) {
		closed := false
		client := &http.Client{
			Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body: &trackingReadCloser{
						Reader: strings.NewReader(`{"text":"` + strings.Repeat("x", maxLocalResponseBytes+64) + `"}`),
						onClose: func() {
							closed = true
						},
					},
				}, nil
			}),
		}
		transcriber, err := NewLocalTranscriber(LocalConfig{
			RelayURL:   "http://node-services.local",
			RelayToken: "relay-secret",
			HTTPClient: client,
		}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
		if err != nil {
			t.Fatal(err)
		}
		_, err = transcriber.TranscribeArchivePCM(t.Context(), make([]byte, 3200))
		if !errors.Is(err, ErrInvalidProviderPayload) {
			t.Fatalf("oversized relay body = %v, want ErrInvalidProviderPayload", err)
		}
		if !closed {
			t.Fatal("relay response body was not closed")
		}
	})

	t.Run("truncated 200 json body", func(t *testing.T) {
		client := testHandlerClient(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"text":"truncated`))
		})
		transcriber, err := NewLocalTranscriber(LocalConfig{
			RelayURL:   "http://node-services.local",
			RelayToken: "relay-secret",
			HTTPClient: client,
		}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
		if err != nil {
			t.Fatal(err)
		}
		_, err = transcriber.TranscribeArchivePCM(t.Context(), make([]byte, 3200))
		if !errors.Is(err, ErrInvalidProviderPayload) {
			t.Fatalf("truncated relay json = %v, want ErrInvalidProviderPayload", err)
		}
	})

	t.Run("slow 200 body maps to timeout", func(t *testing.T) {
		client := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       blockingReadCloser{ctx: r.Context()},
				}, nil
			}),
		}
		transcriber, err := NewLocalTranscriber(LocalConfig{
			RelayURL:   "http://node-services.local",
			RelayToken: "relay-secret",
			HTTPClient: client,
		}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
		defer cancel()
		_, err = transcriber.TranscribeArchivePCM(ctx, make([]byte, 3200))
		if !errors.Is(err, ErrProviderTimeout) {
			t.Fatalf("slow relay body = %v, want ErrProviderTimeout", err)
		}
	})
}

type trackingReadCloser struct {
	io.Reader
	onClose func()
}

func (r *trackingReadCloser) Close() error {
	if r.onClose != nil {
		r.onClose()
	}
	return nil
}
