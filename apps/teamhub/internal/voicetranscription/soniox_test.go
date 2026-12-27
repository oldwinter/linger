package voicetranscription

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestSonioxTranscriberSendsLanguageHintsWhenConfigured(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/files" {
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "file-1"})
			return
		}
		if r.Method == http.MethodPost && r.URL.Path == "/v1/transcriptions" {
			var request map[string]any
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Fatal(err)
			}
			hints, _ := request["language_hints"].([]any)
			if len(hints) != 2 || hints[0] != "zh" || hints[1] != "en" {
				t.Fatalf("unexpected language hints %#v", request["language_hints"])
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "completed"})
			return
		}
		if r.URL.Path == "/v1/transcriptions/tx-1/transcript" {
			_ = json.NewEncoder(w).Encode(map[string]any{"text": "hello", "tokens": []any{}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "completed"})
	}))
	defer server.Close()
	adapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey: "voice-secret", BaseURL: server.URL, HTTPClient: server.Client(),
		LanguageHints: []string{"zh", "en", ""},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := adapter.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2)); err != nil {
		t.Fatal(err)
	}
}

func TestSonioxTranscriberSendsCustomVocabularyContextTerms(t *testing.T) {
	var submitted map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/v1/files":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "file-vocab"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/transcriptions":
			if err := json.NewDecoder(r.Body).Decode(&submitted); err != nil {
				t.Fatal(err)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-vocab", "status": "completed"})
		case r.URL.Path == "/v1/transcriptions/tx-vocab/transcript":
			_ = json.NewEncoder(w).Encode(map[string]any{"text": "oMLX and LingerX", "tokens": []any{}})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-vocab", "status": "completed"})
		}
	}))
	defer server.Close()

	base := NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
		return "voice-secret", nil
	}, SonioxConfig{BaseURL: server.URL, HTTPClient: server.Client()})
	derived := base.WithSpeechOptions([]string{"zh", "en"}, []string{"oMLX", "LingerX", "Noise_XK"})
	if _, err := derived.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2)); err != nil {
		t.Fatal(err)
	}
	ctxObj, ok := submitted["context"].(map[string]any)
	if !ok {
		t.Fatalf("expected context object in Soniox submit, got %#v", submitted)
	}
	terms, _ := ctxObj["terms"].([]any)
	if len(terms) != 3 || terms[0] != "oMLX" || terms[1] != "LingerX" || terms[2] != "Noise_XK" {
		t.Fatalf("unexpected Soniox context.terms: %#v", ctxObj["terms"])
	}
	hints, _ := submitted["language_hints"].([]any)
	if len(hints) != 2 || hints[0] != "zh" || hints[1] != "en" {
		t.Fatalf("unexpected Soniox language_hints: %#v", submitted["language_hints"])
	}

	// Empty vocabulary and hints explicitly clear base LanguageHints so Soniox
	// omits language_hints for genuine auto-detect (P2-5).
	baseWithDefaults := NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
		return "voice-secret", nil
	}, SonioxConfig{BaseURL: server.URL, HTTPClient: server.Client(), LanguageHints: []string{"zh", "en"}})
	submitted = nil
	autoCleared := baseWithDefaults.WithSpeechOptions(nil, []string{"oMLX"})
	if _, err := autoCleared.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2)); err != nil {
		t.Fatal(err)
	}
	if _, hasHints := submitted["language_hints"]; hasHints {
		t.Fatalf("empty per-session hints must override base defaults and omit language_hints, got %#v", submitted["language_hints"])
	}
	if _, hasContext := submitted["context"]; !hasContext {
		t.Fatalf("expected custom vocabulary context even when language_hints omitted")
	}

	// Empty vocabulary and hints on clean base omit both fields cleanly.
	submitted = nil
	if _, err := base.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2)); err != nil {
		t.Fatal(err)
	}
	if _, hasContext := submitted["context"]; hasContext {
		t.Fatalf("empty vocabulary should omit context, got %#v", submitted["context"])
	}
	if _, hasHints := submitted["language_hints"]; hasHints {
		t.Fatalf("empty language hints should omit language_hints, got %#v", submitted["language_hints"])
	}
}

func TestSonioxTranscriberMapsArchiveTokens(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/files":
			if err := r.ParseMultipartForm(1 << 20); err != nil {
				t.Fatal(err)
			}
			file, _, err := r.FormFile("file")
			if err != nil {
				t.Fatal(err)
			}
			payload, err := io.ReadAll(file)
			if err != nil {
				t.Fatal(err)
			}
			if len(payload) != 44+16000*2 {
				t.Fatalf("archive PCM must be wrapped as wav: %d", len(payload))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "file-1"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/transcriptions":
			var request map[string]any
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
				t.Fatal(err)
			}
			if request["enable_speaker_diarization"] != true {
				t.Fatalf("recordings must request diarization: %#v", request)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "queued"})
		case r.URL.Path == "/v1/transcriptions/tx-1":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "completed"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text": "Hello world",
				"tokens": []any{
					map[string]any{"text": "Hello", "start_ms": 80, "end_ms": 320},
					map[string]any{"text": " ", "start_ms": 320, "end_ms": 360},
					map[string]any{"text": "world", "start_ms": 360, "end_ms": 720},
				},
			})
		}
	}))
	defer server.Close()
	adapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey: "voice-secret", BaseURL: server.URL, HTTPClient: server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	segments, err := adapter.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2))
	if err != nil {
		t.Fatal(err)
	}
	if len(segments) != 1 || segments[0].Text != "Hello world" || segments[0].StartMS != 80 || segments[0].EndMS != 720 {
		t.Fatalf("unexpected segments %+v", segments)
	}
	if len(segments[0].Words) != 2 || segments[0].Words[0].TextStart != 0 || segments[0].Words[1].TextStart != 6 {
		t.Fatalf("unexpected words %+v", segments[0].Words)
	}
}

func TestSonioxTranscriberAcceptsSilentArchiveBlock(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/files":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "file-1"})
		case r.Method == http.MethodPost && r.URL.Path == "/v1/transcriptions":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "queued"})
		case r.URL.Path == "/v1/transcriptions/tx-1":
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "tx-1", "status": "completed"})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"text": "", "tokens": []any{}})
		}
	}))
	defer server.Close()
	adapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey: "voice-secret", BaseURL: server.URL, HTTPClient: server.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	segments, err := adapter.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2))
	if err != nil || len(segments) != 0 {
		t.Fatalf("silent archive must return empty segments: %v %+v", err, segments)
	}
}

func TestSonioxTranscriberMapsProviderFailures(t *testing.T) {
	tests := []struct {
		name   string
		status int
		want   error
	}{
		{name: "rate limited", status: http.StatusTooManyRequests, want: ErrProviderRateLimited},
		{name: "rejected", status: http.StatusBadRequest, want: ErrProviderRejected},
		{name: "unauthorized", status: http.StatusUnauthorized, want: ErrProviderRejected},
		{name: "upstream", status: http.StatusInternalServerError, want: ErrProviderFailure},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(test.status)
			}))
			defer server.Close()
			adapter, err := NewSonioxTranscriber(SonioxConfig{
				APIKey: "voice-secret", BaseURL: server.URL, HTTPClient: server.Client(),
			})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := adapter.TranscribeArchivePCM(context.Background(), make([]byte, 16000*2)); !errors.Is(err, test.want) {
				t.Fatalf("expected %v, got %v", test.want, err)
			}
		})
	}
}

func TestNewSonioxTranscriberValidatesConfig(t *testing.T) {
	if _, err := NewSonioxTranscriber(SonioxConfig{}); err == nil {
		t.Fatal("accepted empty config")
	}
}

func TestGroupSonioxTokensSplitsOnSpeaker(t *testing.T) {
	t.Parallel()
	groups := groupSonioxTokens([]sonioxToken{
		{Text: "hello", StartMS: 0, EndMS: 400, Speaker: 1},
		{Text: "there", StartMS: 400, EndMS: 800, Speaker: "2"},
	})
	if len(groups) != 2 || sonioxGroupSpeakerID(groups[0]) != "spk_1" || sonioxGroupSpeakerID(groups[1]) != "spk_2" {
		t.Fatalf("groups=%#v", groups)
	}
}

func TestSonioxTranscriberDefaultClientSetsTimeoutAndBlocksRedirects(t *testing.T) {
	redirectHit := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		redirectHit = true
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/files", http.StatusFound)
	}))
	defer source.Close()

	adapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey:  "soniox-secret-token",
		BaseURL: source.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	if adapter.httpClient == nil || adapter.httpClient.Timeout <= 0 {
		t.Fatalf("default httpClient must have a timeout: %+v", adapter.httpClient)
	}
	_, err = adapter.TranscribeArchivePCM(t.Context(), make([]byte, 3200))
	if !errors.Is(err, ErrProviderFailure) {
		t.Fatalf("redirect error = %v, want ErrProviderFailure", err)
	}
	if redirectHit {
		t.Fatal("Soniox transcriber followed redirect")
	}
	if strings.Contains(err.Error(), "soniox-secret-token") {
		t.Fatalf("error leaked API key: %v", err)
	}
}

func TestSonioxTranscriberSlowBodyMapsToTimeoutAndBoundsOversizedResponses(t *testing.T) {
	slowClient := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       blockingReadCloser{ctx: r.Context()},
			}, nil
		}),
	}
	adapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey:     "soniox-secret-token",
		BaseURL:    "http://soniox.local",
		HTTPClient: slowClient,
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	_, err = adapter.TranscribeArchivePCM(ctx, make([]byte, 3200))
	if !errors.Is(err, ErrProviderTimeout) {
		t.Fatalf("slow 200 body error = %v, want ErrProviderTimeout", err)
	}
	if errors.Is(err, ErrInvalidProviderResponse) {
		t.Fatalf("slow 200 body must not be treated as permanent ErrInvalidProviderResponse")
	}
	if strings.Contains(err.Error(), "soniox-secret-token") {
		t.Fatalf("error leaked API key: %v", err)
	}

	oversizedClient := &http.Client{
		Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"id":"` + strings.Repeat("a", maxSonioxResponseBytes+64) + `"}`)),
			}, nil
		}),
	}
	oversizedAdapter, err := NewSonioxTranscriber(SonioxConfig{
		APIKey:     "soniox-secret-token",
		BaseURL:    "http://soniox.local",
		HTTPClient: oversizedClient,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = oversizedAdapter.TranscribeArchivePCM(t.Context(), make([]byte, 3200))
	if !errors.Is(err, ErrInvalidProviderResponse) {
		t.Fatalf("oversized 200 body error = %v, want ErrInvalidProviderResponse", err)
	}
}
