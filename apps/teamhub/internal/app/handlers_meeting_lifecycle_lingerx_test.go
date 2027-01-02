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
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMeetingPreBriefSkippedAndNoHistoryMarshalEmptyArraysNeverNull(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 8, 0, 0, 0, time.UTC)

	cases := []struct {
		name  string
		brief meetingworkspace.PreMeetingBriefResult
	}{
		{
			name: "scheduled_skipped_auto_prepare_disabled",
			brief: meetingworkspace.PreMeetingBriefResult{
				ID:               "mpb_skip_1",
				CalendarSeriesID: "series_weekly",
				ScheduledFor:     &now,
				GenerationMode:   "deterministic",
				TriggerKind:      "scheduled",
				OfflineEnforced:  true,
				Skipped:          true,
				SkipReason:       "auto_prepare_disabled",
				CreatedAt:        now,
				// Deliberately leave slices nil to prove serializer normalizes to [].
			},
		},
		{
			name: "no_prior_series_history",
			brief: meetingworkspace.PreMeetingBriefResult{
				ID:               "mpb_nohist_1",
				CalendarSeriesID: "series_new",
				GenerationMode:   "deterministic",
				TriggerKind:      "on_demand",
				OfflineEnforced:  false,
				Skipped:          false,
				CreatedAt:        now,
			},
		},
		{
			name: "section_with_nil_bullets",
			brief: meetingworkspace.PreMeetingBriefResult{
				ID:               "mpb_sec_1",
				CalendarSeriesID: "series_weekly",
				Headline:         "Weekly Brief",
				BriefMarkdown:    "# Weekly Brief",
				Sections:         []meetingworkspace.PreBriefSection{{Heading: "Carryover", Bullets: nil}},
				GenerationMode:   "deterministic",
				TriggerKind:      "on_demand",
				CreatedAt:        now,
			},
		},
		{
			name: "non_nil_empty_slices_serialize_as_empty_arrays_never_null",
			brief: meetingworkspace.PreMeetingBriefResult{
				ID:               "mpb_empty_nonnil_1",
				CalendarSeriesID: "series_empty_nonnil",
				Headline:         "Empty Non-Nil Brief",
				BriefMarkdown:    "# Empty Non-Nil Brief",
				Sections:         []meetingworkspace.PreBriefSection{{Heading: "Empty", Bullets: []string{}}},
				SuggestedAgenda:  []string{},
				OpenActionItems:  []meetingworkspace.PreBriefActionItem{},
				AttendeeContext:  []meetingworkspace.PreBriefAttendeeContext{},
				SourceMeetingIDs: []string{},
				GenerationMode:   "deterministic",
				TriggerKind:      "on_demand",
				CreatedAt:        now,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			model := meetingPreBriefResultModel(tc.brief)
			raw, err := json.Marshal(model)
			if err != nil {
				t.Fatalf("marshal pre-brief model: %v", err)
			}
			jsonText := string(raw)
			if strings.Contains(jsonText, ":null") {
				t.Fatalf("pre-brief JSON must never serialize array fields as null:\n%s", jsonText)
			}
			for _, snippet := range []string{`"suggested_agenda":[]`, `"source_meeting_ids":[]`, `"open_action_items":[]`, `"attendee_context":[]`} {
				if !strings.Contains(jsonText, snippet) {
					t.Fatalf("expected raw JSON snippet %s in:\n%s", snippet, jsonText)
				}
			}

			var decoded map[string]any
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("unmarshal pre-brief json: %v", err)
			}
			for _, field := range []string{"sections", "suggested_agenda", "open_action_items", "attendee_context", "source_meeting_ids"} {
				val, ok := decoded[field]
				if !ok {
					t.Fatalf("missing required array field %q in %s", field, jsonText)
				}
				if _, isArr := val.([]any); !isArr {
					t.Fatalf("field %q expected JSON array, got %T (%v) in %s", field, val, val, jsonText)
				}
			}
			if sections, ok := decoded["sections"].([]any); ok {
				for _, entry := range sections {
					secMap := entry.(map[string]any)
					if _, isArr := secMap["bullets"].([]any); !isArr {
						t.Fatalf("section bullets expected JSON array, got %T in %s", secMap["bullets"], jsonText)
					}
				}
			}
		})
	}
}

func TestResolveOptionalIdempotencyKeyHeaderAndBodyMatrix(t *testing.T) {
	t.Parallel()

	strPtr := func(s string) *string { return &s }

	cases := []struct {
		name       string
		rawHeaders []string
		headerKey  *string
		bodyKey    *string
		required   bool
		wantOK     bool
		wantKey    string
		wantStatus int
	}{
		{name: "optional_omitted", wantOK: true, wantKey: ""},
		{name: "required_omitted", required: true, wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "header_only", rawHeaders: []string{"idem-hdr-001"}, headerKey: strPtr("idem-hdr-001"), wantOK: true, wantKey: "idem-hdr-001"},
		{name: "body_only", bodyKey: strPtr("idem-body-001"), wantOK: true, wantKey: "idem-body-001"},
		{name: "matching_header_and_body_trimmed", rawHeaders: []string{"  idem-same-001 "}, headerKey: strPtr("  idem-same-001 "), bodyKey: strPtr("idem-same-001"), wantOK: true, wantKey: "idem-same-001"},
		{name: "blank_raw_header", rawHeaders: []string{""}, wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "whitespace_raw_header", rawHeaders: []string{"   "}, wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "multiple_headers", rawHeaders: []string{"idem-a-001", "idem-b-002"}, headerKey: strPtr("idem-a-001"), wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "blank_body", bodyKey: strPtr(""), wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "whitespace_body", bodyKey: strPtr(" \t "), wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "valid_header_and_blank_body", rawHeaders: []string{"idem-hdr-002"}, headerKey: strPtr("idem-hdr-002"), bodyKey: strPtr(""), wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "blank_header_and_valid_body", rawHeaders: []string{""}, bodyKey: strPtr("idem-body-002"), wantOK: false, wantStatus: http.StatusBadRequest},
		{name: "mismatched_header_and_body", rawHeaders: []string{"idem-hdr-003"}, headerKey: strPtr("idem-hdr-003"), bodyKey: strPtr("idem-body-003"), wantOK: false, wantStatus: http.StatusBadRequest},
	}

	app := &App{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodPost, "/v0/tenants/ten_1/meetings/pre-brief", nil)
			for _, h := range tc.rawHeaders {
				req.Header.Add("Idempotency-Key", h)
			}
			c.Request = req

			gotKey, gotOK := app.resolveOptionalIdempotencyKey(c, tc.headerKey, tc.bodyKey, tc.required)
			if gotOK != tc.wantOK || gotKey != tc.wantKey {
				t.Fatalf("resolveOptionalIdempotencyKey() = (%q, %v), want (%q, %v); status=%d body=%s",
					gotKey, gotOK, tc.wantKey, tc.wantOK, rec.Code, rec.Body.String())
			}
			if !tc.wantOK {
				if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), `"INVALID_IDEMPOTENCY_KEY"`) {
					t.Fatalf("expected status %d INVALID_IDEMPOTENCY_KEY, got status=%d body=%s", tc.wantStatus, rec.Code, rec.Body.String())
				}
			}
		})
	}
}

func TestMeetingSeriesTemplateDefaultModelOptionalFolder(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
	withFolder := meetingSeriesTemplateDefaultModel(meetingworkspace.SeriesTemplateDefault{
		CalendarSeriesID: "series_1",
		TemplateID:       "decisions_actions",
		LengthMode:       meetingworkspace.LengthModeDetailed,
		DefaultFolderID:  "folder_1",
		UpdatedAt:        now,
	})
	if withFolder.DefaultFolderId == nil || *withFolder.DefaultFolderId != "folder_1" {
		t.Fatalf("expected default_folder_id=folder_1, got %+v", withFolder)
	}

	withoutFolder := meetingSeriesTemplateDefaultModel(meetingworkspace.SeriesTemplateDefault{
		CalendarSeriesID: "series_2",
		TemplateID:       "auto",
		LengthMode:       meetingworkspace.LengthModeStandard,
		UpdatedAt:        now,
	})
	if withoutFolder.DefaultFolderId != nil {
		t.Fatalf("expected nil default_folder_id when empty, got %+v", withoutFolder)
	}
}

func TestMeetingLifecycleModelsMarshalEmptySlicesNeverNull(t *testing.T) {
	t.Parallel()

	// Verify transcript workspace segment with nil SourceSegmentIDs emits [].
	wsModel := meetingTranscriptWorkspaceModel(meetingworkspace.TranscriptWorkspace{
		CaptureSessionID: "cap_1",
		Segments: []meetingworkspace.ResolvedSegment{
			{
				StoredSegment: meetingworkspace.StoredSegment{
					ID:               "u1",
					SourceSegmentIDs: nil,
					StartOffsetMS:    0,
					EndOffsetMS:      1000,
					Text:             "Hello",
				},
			},
		},
	})
	rawWS, err := json.Marshal(wsModel)
	if err != nil {
		t.Fatalf("marshal transcript workspace: %v", err)
	}
	if !strings.Contains(string(rawWS), `"source_segment_ids":[]`) {
		t.Fatalf("expected non-null source_segment_ids array, got: %s", string(rawWS))
	}

	// Verify retranscribe result with nil SpokenLanguages emits [].
	retModel := httpapi.RetranscribeMeetingResult{
		MeetingId:       "cap_1",
		SttProvider:     "local",
		SpokenLanguages: nonNilStringSlice(nil),
		MemoPreserved:   true,
	}
	rawRet, err := json.Marshal(retModel)
	if err != nil {
		t.Fatalf("marshal retranscribe result: %v", err)
	}
	if !strings.Contains(string(rawRet), `"spoken_languages":[]`) {
		t.Fatalf("expected non-null spoken_languages array, got: %s", string(rawRet))
	}
}

func buildSynthetic16kMonoWAV(durationSec int) []byte {
	pcm := make([]byte, durationSec*meetingworkspace.ExportAudioSampleRate*2)
	for i := 0; i < len(pcm); i += 2 {
		pcm[i] = byte((i / 2) & 0xff)
		pcm[i+1] = 0x01
	}
	return meetingworkspace.EncodePCM16WAV(pcm, meetingworkspace.ExportAudioSampleRate, 1)
}

// TestRetranscribeOver60SecondsRealProvidersAndTruncationFailClosed verifies
// directly against both real voicetranscription.LocalTranscriber and
// voicetranscription.SonioxTranscriber that a 130s audio segment exceeds the
// 60s single-shot limit of both providers, succeeds via bounded recovery
// chunking with absolute timeline offsets and overlap reconciliation, and
// oversized inputs fail closed with errRetainedAudioTruncated instead of
// silently dropping speech.
func TestRetranscribeOver60SecondsRealProvidersAndTruncationFailClosed(t *testing.T) {
	t.Parallel()

	const (
		audioDurationSec = 130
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

		rawPCM := make([]byte, 2048)
		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(rawPCM), "audio/pcm", "clip.pcm", "", 1024, 1024); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized PCM, got %v", err)
		}

		wav2s := buildSynthetic16kMonoWAV(2)
		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(wav2s), "audio/wav", "clip.wav", "", 1024, 1<<20); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized raw WAV, got %v", err)
		}

		if _, err := decodeAudioReaderToPCMFile(t.Context(), bytes.NewReader(wav2s), "audio/wav", "clip.wav", "", 1<<20, 1024); !errors.Is(err, errRetainedAudioTruncated) {
			t.Fatalf("expected errRetainedAudioTruncated for oversized decoded WAV PCM, got %v", err)
		}
	})
}
