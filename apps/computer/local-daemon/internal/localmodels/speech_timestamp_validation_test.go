package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestSpeechPostTranscriptionRejectsInvalidTimestampsWithoutClamping(t *testing.T) {
	lib := NewSpeech(SpeechOptions{})
	defer lib.Close()

	keyFile := filepath.Join(t.TempDir(), "api-key")
	if err := os.WriteFile(keyFile, []byte("secret-speech-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var responseBody []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(responseBody)
	}))
	defer srv.Close()

	badCases := []struct {
		name    string
		payload map[string]any
	}{
		{
			name: "negative_and_inverted_segment",
			payload: map[string]any{
				"text":     "hello",
				"language": "en",
				"model":    "funasr-nano",
				"segments": []map[string]any{
					{"start": -5.0, "end": -10.0, "text": "hello"},
				},
			},
		},
		{
			name: "negative_segment_start",
			payload: map[string]any{
				"text":     "hello",
				"language": "en",
				"model":    "funasr-nano",
				"segments": []map[string]any{
					{"start": -0.5, "end": 1.0, "text": "hello"},
				},
			},
		},
		{
			name: "inverted_segment_end_before_start",
			payload: map[string]any{
				"text":     "hello",
				"language": "en",
				"model":    "funasr-nano",
				"segments": []map[string]any{
					{"start": 3.0, "end": 1.0, "text": "hello"},
				},
			},
		},
		{
			name: "regressive_segment_end",
			payload: map[string]any{
				"text":     "hello world",
				"language": "en",
				"model":    "funasr-nano",
				"segments": []map[string]any{
					{"start": 0.0, "end": 10.0, "text": "hello"},
					{"start": 1.0, "end": 5.0, "text": "world"},
				},
			},
		},
		{
			name: "regressive_segment_start",
			payload: map[string]any{
				"text":     "hello world",
				"language": "en",
				"model":    "funasr-nano",
				"segments": []map[string]any{
					{"start": 2.0, "end": 4.0, "text": "hello"},
					{"start": 1.0, "end": 5.0, "text": "world"},
				},
			},
		},
		{
			name: "negative_duration",
			payload: map[string]any{
				"text":     "hello",
				"language": "en",
				"duration": -1.5,
				"model":    "funasr-nano",
			},
		},
	}

	for _, tc := range badCases {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			raw, err := json.Marshal(tc.payload)
			if err != nil {
				t.Fatalf("marshal payload: %v", err)
			}
			responseBody = raw
			res, err := lib.postTranscription(context.Background(), srv.URL, keyFile, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "funasr-nano"})
			if err == nil {
				t.Fatalf("postTranscription(%s) unexpectedly succeeded with %+v", tc.name, res)
			}
			var spErr *SpeechTranscribeError
			if !errors.As(err, &spErr) {
				t.Fatalf("expected *SpeechTranscribeError, got %T: %v", err, err)
			}
			if spErr.Code != "INVALID_TRANSCRIPTION_RESPONSE" || spErr.Retryable {
				t.Fatalf("unexpected SpeechTranscribeError: code=%q retryable=%v msg=%q", spErr.Code, spErr.Retryable, spErr.Message)
			}
		})
	}

	t.Run("accept_valid_monotonic_and_slightly_overlapping_segments", func(t *testing.T) {
		raw, err := json.Marshal(map[string]any{
			"text":     "hello world",
			"language": "en",
			"duration": 4.0,
			"model":    "funasr-nano",
			"segments": []map[string]any{
				{"start": 0.0, "end": 2.5, "text": "hello"},
				{"start": 2.4, "end": 4.0, "text": "world"},
			},
		})
		if err != nil {
			t.Fatalf("marshal valid payload: %v", err)
		}
		responseBody = raw
		res, err := lib.postTranscription(context.Background(), srv.URL, keyFile, []byte("RIFF"), SpeechTranscribeRequest{ModelID: "funasr-nano"})
		if err != nil {
			t.Fatalf("valid transcription failed: %v", err)
		}
		if len(res.Segments) != 2 || res.Segments[0].Start != 0.0 || res.Segments[0].End != 2.5 || res.Segments[1].Start != 2.4 || res.Segments[1].End != 4.0 {
			t.Fatalf("unexpected segments: %+v", res.Segments)
		}
	})
}
