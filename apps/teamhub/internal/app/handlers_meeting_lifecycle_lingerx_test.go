package app

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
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
