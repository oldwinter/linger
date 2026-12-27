package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

func buildSynthetic16kMonoWAV(durationSec int) []byte {
	pcm := make([]byte, durationSec*meetingworkspace.ExportAudioSampleRate*2)
	for i := 0; i < len(pcm); i += 2 {
		pcm[i] = byte((i / 2) & 0xff)
		pcm[i+1] = 0x01
	}
	return meetingworkspace.EncodePCM16WAV(pcm, meetingworkspace.ExportAudioSampleRate, 1)
}

// TestRetranscribeOver60SecondsRealProvidersAndTruncationFailClosed verifies
// [P1-1] directly against both real voicetranscription.LocalTranscriber and
// voicetranscription.SonioxTranscriber: a 130s audio segment exceeds the 60s
// single-shot limit of both providers, succeeds via bounded recovery chunking
// with absolute timeline offsets + overlap reconciliation, and oversized inputs
// fail closed with errRetainedAudioTruncated instead of silently dropping speech.
func TestRetranscribeOver60SecondsRealProvidersAndTruncationFailClosed(t *testing.T) {
	t.Parallel()

	const (
		audioDurationSec = 130 // > 2x the 60s hard provider ceiling
		timelineOffsetMS = int64(60_000)
	)
	wav130s := buildSynthetic16kMonoWAV(audioDurationSec)

	t.Run("real_local_transcriber_over_60s_bounded_chunks", func(t *testing.T) {
		t.Parallel()

		var calls atomic.Int32
		var maxChunkBytes atomic.Int64
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/audio/transcriptions" {
				http.NotFound(w, r)
				return
			}
			file, _, err := r.FormFile("file")
			if err != nil {
				http.Error(w, "missing file", http.StatusBadRequest)
				return
			}
			defer file.Close()
			raw, err := io.ReadAll(file)
			if err != nil {
				http.Error(w, "read failed", http.StatusInternalServerError)
				return
			}
			pcmBytes := int64(len(raw) - 44)
			if pcmBytes > 60*16000*2 {
				http.Error(w, "chunk exceeds 60s local limit", http.StatusBadRequest)
				return
			}
			for {
				cur := maxChunkBytes.Load()
				if pcmBytes <= cur || maxChunkBytes.CompareAndSwap(cur, pcmBytes) {
					break
				}
			}
			idx := calls.Add(1)
			chunkSec := float64(pcmBytes) / float64(16000*2)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"text": fmt.Sprintf("local chunk %d speech", idx),
				"segments": []map[string]any{
					{
						"start": 0.5,
						"end":   max(1.0, chunkSec-0.5),
						"text":  fmt.Sprintf("local chunk %d speech", idx),
					},
				},
			})
		}))
		defer server.Close()

		transcriber, err := voicetranscription.NewLocalTranscriber(voicetranscription.LocalConfig{
			DirectURL:  server.URL,
			HTTPClient: server.Client(),
		}, voicetranscription.LocalTarget{
			ModelID:  "sensevoice-small",
			Language: "en",
		})
		if err != nil {
			t.Fatalf("NewLocalTranscriber: %v", err)
		}

		// Confirm a raw single-shot 130s call would fail the real LocalTranscriber 60s guard!
		if _, directErr := transcriber.TranscribeArchivePCM(t.Context(), wav130s[44:]); !errors.Is(directErr, voicetranscription.ErrInvalidInput) {
			t.Fatalf("expected direct 130s call to fail LocalTranscriber 60s limit with ErrInvalidInput, got %v", directErr)
		}

		utterances, err := transcribeRetainedAudioSegments(
			t.Context(),
			[]meetingworkspace.RetainedAudioSegmentRef{
				{
					SegmentID:        "mcseg_long_local",
					SegmentIndex:     1,
					TimelineOffsetMS: timelineOffsetMS,
					ObjectKey:        "object_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					Filename:         "long-130s.wav",
					MediaType:        "audio/wav",
				},
			},
			transcriber,
			true,
			func(ctx context.Context, seg meetingworkspace.RetainedAudioSegmentRef) (*decodedPCMFile, error) {
				return decodeAudioReaderToPCMFile(ctx, bytes.NewReader(wav130s), seg.MediaType, seg.Filename, "", meetingRetranscribeMaxRawBytes, meetingRetranscribeMaxPCMBytes)
			},
		)
		if err != nil {
			t.Fatalf("transcribeRetainedAudioSegments(local 130s): %v", err)
		}
		// 130s / 25s local block => 6 bounded calls, each <= 25s.
		if calls.Load() < 5 {
			t.Fatalf("expected >=5 bounded local chunks for 130s audio, got %d", calls.Load())
		}
		if maxChunkBytes.Load() > 25*16000*2 {
			t.Fatalf("local chunk exceeded 25s bound: %d bytes", maxChunkBytes.Load())
		}
		if len(utterances) < 5 {
			t.Fatalf("expected >=5 utterances across 130s audio, got %+v", utterances)
		}
		if utterances[0].StartOffsetMS < timelineOffsetMS || utterances[len(utterances)-1].EndOffsetMS < timelineOffsetMS+120_000 {
			t.Fatalf("expected absolute timeline offsets spanning [%d, >=%d], got first=%+v last=%+v",
				timelineOffsetMS, timelineOffsetMS+120_000, utterances[0], utterances[len(utterances)-1])
		}
		for _, u := range utterances {
			if u.CaptureSegmentID != "mcseg_long_local" || u.CaptureSegmentIndex != 1 {
				t.Fatalf("missing segment identity on retranscribed utterance: %+v", u)
			}
		}
	})

	t.Run("real_soniox_transcriber_over_60s_with_overlap_reconciliation", func(t *testing.T) {
		t.Parallel()

		var (
			mu       sync.Mutex
			fileSeq  int
			sizes    = make(map[string]int64)
			jobToKey = make(map[string]string)
		)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/v1/files":
				file, _, err := r.FormFile("file")
				if err != nil {
					http.Error(w, "missing file", http.StatusBadRequest)
					return
				}
				defer file.Close()
				raw, err := io.ReadAll(file)
				if err != nil {
					http.Error(w, "read failed", http.StatusInternalServerError)
					return
				}
				pcmBytes := int64(len(raw) - 44)
				if pcmBytes > 60*16000*2 {
					http.Error(w, "chunk exceeds 60s soniox limit", http.StatusBadRequest)
					return
				}
				mu.Lock()
				fileSeq++
				id := fmt.Sprintf("file_%d", fileSeq)
				sizes[id] = pcmBytes
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]string{"id": id})
			case r.Method == http.MethodPost && r.URL.Path == "/v1/transcriptions":
				var body struct {
					FileID string `json:"file_id"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)
				mu.Lock()
				jobID := "job_" + body.FileID
				jobToKey[jobID] = body.FileID
				mu.Unlock()
				_ = json.NewEncoder(w).Encode(map[string]string{"id": jobID, "status": "completed"})
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/transcriptions/") && !strings.HasSuffix(r.URL.Path, "/transcript"):
				jobID := strings.TrimPrefix(r.URL.Path, "/v1/transcriptions/")
				_ = json.NewEncoder(w).Encode(map[string]string{"id": jobID, "status": "completed"})
			case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/transcript"):
				jobID := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/v1/transcriptions/"), "/transcript")
				mu.Lock()
				fid := jobToKey[jobID]
				pcmBytes := sizes[fid]
				mu.Unlock()
				durMS := pcmBytes / 32
				// Emit overlapping boundary phrase at the tail of chunk 1 and head of chunk 2
				// to verify overlap reconciliation eliminates duplicates cleanly.
				var tokens []map[string]any
				switch fid {
				case "file_1":
					tokens = []map[string]any{
						{"text": "Alpha opening", "start_ms": 1000, "end_ms": 4000, "speaker": 1},
						{"text": " shared boundary phrase", "start_ms": durMS - 1500, "end_ms": durMS - 200, "speaker": 1},
					}
				case "file_2":
					tokens = []map[string]any{
						{"text": "shared boundary phrase", "start_ms": 500, "end_ms": 1800, "speaker": 1},
						{"text": " middle section", "start_ms": 10000, "end_ms": 15000, "speaker": 2},
					}
				default:
					tokens = []map[string]any{
						{"text": "Closing remarks", "start_ms": 1000, "end_ms": max(int64(2000), durMS-500), "speaker": 1},
					}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"text":   "soniox chunk",
					"tokens": tokens,
				})
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()

		transcriber, err := voicetranscription.NewSonioxTranscriber(voicetranscription.SonioxConfig{
			APIKey:        "soniox-test-key",
			BaseURL:       server.URL,
			HTTPClient:    server.Client(),
			LanguageHints: []string{"en"},
		})
		if err != nil {
			t.Fatalf("NewSonioxTranscriber: %v", err)
		}

		// Confirm a raw single-shot 130s call would fail real SonioxTranscriber's 60s guard!
		if _, directErr := transcriber.TranscribeArchivePCM(t.Context(), wav130s[44:]); !errors.Is(directErr, voicetranscription.ErrInvalidInput) {
			t.Fatalf("expected direct 130s call to fail SonioxTranscriber 60s limit with ErrInvalidInput, got %v", directErr)
		}

		utterances, err := transcribeRetainedAudioSegments(
			t.Context(),
			[]meetingworkspace.RetainedAudioSegmentRef{
				{
					SegmentID:        "cap_1:segment-0",
					SegmentIndex:     0,
					TimelineOffsetMS: 0,
					ObjectKey:        "object_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					Filename:         "long-130s.wav",
					MediaType:        "audio/wav",
				},
			},
			transcriber,
			false,
			func(ctx context.Context, seg meetingworkspace.RetainedAudioSegmentRef) (*decodedPCMFile, error) {
				return decodeAudioReaderToPCMFile(ctx, bytes.NewReader(wav130s), seg.MediaType, seg.Filename, "", meetingRetranscribeMaxRawBytes, meetingRetranscribeMaxPCMBytes)
			},
		)
		if err != nil {
			t.Fatalf("transcribeRetainedAudioSegments(soniox 130s): %v", err)
		}
		mu.Lock()
		uploadedChunks := fileSeq
		mu.Unlock()
		if uploadedChunks != 3 {
			t.Fatalf("expected 3 bounded cloud chunks (55s + 55s + 20s) for 130s audio, got %d", uploadedChunks)
		}
		var combined strings.Builder
		for _, u := range utterances {
			combined.WriteString(" ")
			combined.WriteString(u.Text)
		}
		fullText := combined.String()
		if !strings.Contains(fullText, "Alpha opening") || !strings.Contains(fullText, "middle section") || !strings.Contains(fullText, "Closing remarks") {
			t.Fatalf("missing expected chunk speech in %q (utterances=%+v)", fullText, utterances)
		}
		if strings.Count(fullText, "shared boundary phrase") != 1 {
			t.Fatalf("overlap reconciliation failed to deduplicate boundary phrase (count=%d): %q",
				strings.Count(fullText, "shared boundary phrase"), fullText)
		}
		if utterances[len(utterances)-1].EndOffsetMS < 110_000 {
			t.Fatalf("expected final utterance timeline > 110s, got %+v", utterances[len(utterances)-1])
		}
	})

	t.Run("truncation_detection_fails_closed", func(t *testing.T) {
		t.Parallel()

		// Oversized raw PCM fails closed with errRetainedAudioTruncated instead of silently truncating.
		rawPCM := make([]byte, 2048)
		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(rawPCM), "audio/pcm", "clip.pcm", "", 1024, 1024); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized PCM, got %v", err)
		}

		// Oversized WAV raw container fails closed.
		wav2s := buildSynthetic16kMonoWAV(2)
		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(wav2s), "audio/wav", "clip.wav", "", 1024, 1<<20); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized raw WAV, got %v", err)
		}

		// WAV whose decoded PCM exceeds maxPCMBytes fails closed.
		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(wav2s), "audio/wav", "clip.wav", "", 1<<20, 1024); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized decoded WAV PCM, got %v", err)
		}
	})
}
