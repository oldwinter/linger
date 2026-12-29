package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestPersonalPulseClientRoundTrip(t *testing.T) {
	t.Parallel()

	var (
		gotQuery     string
		gotFeedback  PersonalMomentFeedbackRequest
		gotCuration  UpdatePersonalPulseCurationRequest
		gotIdea      CreatePersonalIdeaRequest
		seenCalled   atomic.Int32
		curationGets atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/moments":
			gotQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(PersonalMomentsEditionResponse{
				EditionSlot:      "morning",
				ReferenceDay:     "2026-12-29",
				GeneratedAt:      "2026-12-29T07:05:00Z",
				Headline:         "Three release checkpoints are ready for your nod.",
				SummaryNarration: "Your mobile pipeline finished overnight.",
				Highlights:       []string{"CoreBridge drift check is green"},
				Moments: []PersonalMomentItem{
					{
						Key:            "mom_1",
						Category:       "goal_proof",
						Kind:           "checkpoint_ready",
						Title:          "Release gate passed",
						Summary:        "All fast checks passed.",
						Timestamp:      "2026-12-29T06:45:00Z",
						SourceLabel:    "Goal progress",
						IsNew:          true,
						TopicSignature: "release-gate",
					},
				},
				CuratedCount: 1,
				NewCount:     1,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/moments/seen":
			seenCalled.Add(1)
			_ = json.NewEncoder(w).Encode(MarkPersonalMomentsSeenResponse{
				LastSeenAt: "2026-12-29T07:10:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/moments/feedback":
			if err := json.NewDecoder(r.Body).Decode(&gotFeedback); err != nil {
				t.Errorf("decode feedback: %v", err)
			}
			_ = json.NewEncoder(w).Encode(PersonalMomentFeedbackResponse{
				MomentKey:         gotFeedback.MomentKey,
				Action:            gotFeedback.Action,
				RecordedClue:      true,
				Muted:             gotFeedback.Action == PersonalMomentFeedbackStaySilent,
				SavedToPocketNote: gotFeedback.Action == PersonalMomentFeedbackKeepNote,
				UpdatedAt:         "2026-12-29T07:11:00Z",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/curation":
			curationGets.Add(1)
			_ = json.NewEncoder(w).Encode(PersonalPulseCuration{
				FocusPrompt:        "Watch mobile shipping blockers",
				MutedTopics:        []string{"Dependency bumps"},
				AutoNightlyEnabled: true,
				LocalMorningHour:   8,
				Timezone:           "Asia/Shanghai",
				UpdatedAt:          "2026-12-29T06:00:00Z",
			})
		case r.Method == http.MethodPut && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/curation":
			if err := json.NewDecoder(r.Body).Decode(&gotCuration); err != nil {
				t.Errorf("decode curation: %v", err)
			}
			_ = json.NewEncoder(w).Encode(PersonalPulseCuration{
				FocusPrompt:        *gotCuration.FocusPrompt,
				MutedTopics:        *gotCuration.MutedTopics,
				AutoNightlyEnabled: *gotCuration.AutoNightlyEnabled,
				LocalMorningHour:   *gotCuration.LocalMorningHour,
				Timezone:           *gotCuration.Timezone,
				UpdatedAt:          "2026-12-29T07:12:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/v0/tenants/ten_1/personal-pulse/ideas":
			if err := json.NewDecoder(r.Body).Decode(&gotIdea); err != nil {
				t.Errorf("decode idea: %v", err)
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(PersonalIdea{
				ID:                 "idea_42",
				TenantID:           "ten_1",
				OwnerActorID:       "act_1",
				OriginKind:         gotIdea.OriginKind,
				Status:             "fresh",
				Title:              gotIdea.Title,
				Summary:            gotIdea.Summary,
				Tags:               gotIdea.Tags,
				SuggestionCategory: gotIdea.SuggestionCategory,
				Confidence:         80,
				CreatedAt:          "2026-12-29T07:15:00Z",
				UpdatedAt:          "2026-12-29T07:15:00Z",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeDirect,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	ctx := context.Background()
	tzOff := 480
	ed, err := client.GetPersonalMomentsEdition(ctx, "ten_1", PersonalMomentsEditionOptions{
		Category:        PersonalMomentCategoryGoalProof,
		Day:             "2026-12-29",
		IncludeHidden:   true,
		Locale:          "en",
		Refresh:         true,
		TZOffsetMinutes: &tzOff,
	})
	if err != nil {
		t.Fatalf("GetPersonalMomentsEdition: %v", err)
	}
	if ed.EditionSlot != "morning" || len(ed.Moments) != 1 || ed.Moments[0].Key != "mom_1" {
		t.Fatalf("unexpected edition: %+v", ed)
	}
	for _, want := range []string{"category=goal_proof", "day=2026-12-29", "include_hidden=true", "locale=en", "refresh=true", "tz_offset_minutes=480"} {
		if !strings.Contains(gotQuery, want) {
			t.Fatalf("expected query %q to contain %q", gotQuery, want)
		}
	}

	seen, err := client.MarkPersonalMomentsSeen(ctx, "ten_1")
	if err != nil || seen.LastSeenAt != "2026-12-29T07:10:00Z" || seenCalled.Load() != 1 {
		t.Fatalf("MarkPersonalMomentsSeen: seen=%+v err=%v", seen, err)
	}

	fb, err := client.RecordPersonalMomentFeedback(ctx, "ten_1", PersonalMomentFeedbackRequest{
		MomentKey:      "mom_1",
		Action:         PersonalMomentFeedbackStaySilent,
		SubjectTitle:   "Release gate passed",
		TopicSignature: "release-gate",
		EntityAnchors:  []string{"mobile"},
	})
	if err != nil || !fb.Muted || gotFeedback.MomentKey != "mom_1" || gotFeedback.Action != PersonalMomentFeedbackStaySilent {
		t.Fatalf("RecordPersonalMomentFeedback: fb=%+v req=%+v err=%v", fb, gotFeedback, err)
	}

	cur, err := client.GetPersonalPulseCuration(ctx, "ten_1")
	if err != nil || curationGets.Load() != 1 || cur.LocalMorningHour != 8 || len(cur.MutedTopics) != 1 {
		t.Fatalf("GetPersonalPulseCuration: cur=%+v err=%v", cur, err)
	}

	fp := "Focus on iOS build verification"
	muted := []string{"Release newsletters", "release newsletters"}
	auto := false
	hour := 9
	tz := "America/Los_Angeles"
	updatedCur, err := client.UpdatePersonalPulseCuration(ctx, "ten_1", UpdatePersonalPulseCurationRequest{
		FocusPrompt:        &fp,
		MutedTopics:        &muted,
		AutoNightlyEnabled: &auto,
		LocalMorningHour:   &hour,
		Timezone:           &tz,
	})
	if err != nil || updatedCur.FocusPrompt != fp || len(updatedCur.MutedTopics) != 1 || updatedCur.LocalMorningHour != 9 {
		t.Fatalf("UpdatePersonalPulseCuration: cur=%+v err=%v", updatedCur, err)
	}

	idea, err := client.CreatePersonalIdea(ctx, "ten_1", CreatePersonalIdeaRequest{
		Title:   "Add offline morning brief cache",
		Summary: "Keep the last edition readable on flights.",
		Tags:    []string{"mobile", "Mobile", "pulse"},
	})
	if err != nil || idea.ID != "idea_42" || idea.OriginKind != "manual" || len(idea.Tags) != 2 {
		t.Fatalf("CreatePersonalIdea: idea=%+v err=%v", idea, err)
	}
}

func TestPersonalPulseClientRejectsInvalidInputsAndTraversal(t *testing.T) {
	t.Parallel()

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeDirect,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	for _, badTenant := range []string{"", " ", "..", ".", "ten/evil", "ten\\evil", "ten%2fadmin", "ten\x001", "ten?x=1"} {
		if _, err := client.GetPersonalMomentsEdition(ctx, badTenant, PersonalMomentsEditionOptions{}); err == nil {
			t.Fatalf("GetPersonalMomentsEdition accepted bad tenant %q", badTenant)
		}
		if _, err := client.MarkPersonalMomentsSeen(ctx, badTenant); err == nil {
			t.Fatalf("MarkPersonalMomentsSeen accepted bad tenant %q", badTenant)
		}
		if _, err := client.RecordPersonalMomentFeedback(ctx, badTenant, PersonalMomentFeedbackRequest{MomentKey: "m1", Action: PersonalMomentFeedbackAcknowledge}); err == nil {
			t.Fatalf("RecordPersonalMomentFeedback accepted bad tenant %q", badTenant)
		}
		if _, err := client.GetPersonalPulseCuration(ctx, badTenant); err == nil {
			t.Fatalf("GetPersonalPulseCuration accepted bad tenant %q", badTenant)
		}
		if _, err := client.UpdatePersonalPulseCuration(ctx, badTenant, UpdatePersonalPulseCurationRequest{}); err == nil {
			t.Fatalf("UpdatePersonalPulseCuration accepted bad tenant %q", badTenant)
		}
		if _, err := client.CreatePersonalIdea(ctx, badTenant, CreatePersonalIdeaRequest{Title: "Valid"}); err == nil {
			t.Fatalf("CreatePersonalIdea accepted bad tenant %q", badTenant)
		}
	}

	if _, err := client.GetPersonalMomentsEdition(ctx, "ten_1", PersonalMomentsEditionOptions{Category: "bogus"}); err == nil {
		t.Fatal("expected invalid category error")
	}
	if _, err := client.GetPersonalMomentsEdition(ctx, "ten_1", PersonalMomentsEditionOptions{Day: "2026/12/29"}); err == nil {
		t.Fatal("expected invalid day error")
	}
	badTZ := 999
	if _, err := client.GetPersonalMomentsEdition(ctx, "ten_1", PersonalMomentsEditionOptions{TZOffsetMinutes: &badTZ}); err == nil {
		t.Fatal("expected out-of-range tz_offset_minutes error")
	}
	if _, err := client.RecordPersonalMomentFeedback(ctx, "ten_1", PersonalMomentFeedbackRequest{MomentKey: "", Action: PersonalMomentFeedbackAcknowledge}); err == nil {
		t.Fatal("expected empty moment_key error")
	}
	if _, err := client.RecordPersonalMomentFeedback(ctx, "ten_1", PersonalMomentFeedbackRequest{MomentKey: "m1", Action: "delete_all"}); err == nil {
		t.Fatal("expected invalid action error")
	}
	if _, err := client.RecordPersonalMomentFeedback(ctx, "ten_1", PersonalMomentFeedbackRequest{MomentKey: "m1", Action: PersonalMomentFeedbackFollowUpLater, SnoozeHours: 999}); err == nil {
		t.Fatal("expected out-of-range snooze_hours error")
	}
	tooLongFocus := strings.Repeat("a", PersonalPulseFocusPromptMaxRunes+1)
	if _, err := client.UpdatePersonalPulseCuration(ctx, "ten_1", UpdatePersonalPulseCurationRequest{FocusPrompt: &tooLongFocus}); err == nil {
		t.Fatal("expected focus_prompt max length error")
	}
	badHour := 24
	if _, err := client.UpdatePersonalPulseCuration(ctx, "ten_1", UpdatePersonalPulseCurationRequest{LocalMorningHour: &badHour}); err == nil {
		t.Fatal("expected local_morning_hour range error")
	}
	if _, err := client.CreatePersonalIdea(ctx, "ten_1", CreatePersonalIdeaRequest{Title: "   "}); err == nil {
		t.Fatal("expected empty idea title error")
	}
	if _, err := client.CreatePersonalIdea(ctx, "ten_1", CreatePersonalIdeaRequest{Title: strings.Repeat("x", PersonalPulseIdeaTitleMaxRunes+1)}); err == nil {
		t.Fatal("expected long idea title error")
	}

	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP hits for rejected inputs, got %d", hits.Load())
	}
}
