package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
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
				GenerationMode:   "skipped",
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
				GenerationMode:   "skipped",
				TriggerKind:      "manual",
				OfflineEnforced:  false,
				Skipped:          true,
				SkipReason:       "no_prior_series_history",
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
				TriggerKind:      "manual",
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
