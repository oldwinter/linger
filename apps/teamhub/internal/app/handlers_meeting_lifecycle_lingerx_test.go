package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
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

func TestResolveOptionalIdempotencyKeyHeaderAndBodyMatrix(t *testing.T) {
	t.Parallel()
	gin.SetMode(gin.TestMode)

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
