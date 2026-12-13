package helpers

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestRecommendKindsAndManualOverride(t *testing.T) {
	// English + Chinese (Unicode-escaped) intent heuristics.
	cases := []struct {
		name   string
		intent string
		want   Kind
	}{
		{"empty_defaults_goal", "", KindGoal},
		{"en_goal", "Help me organize my apartment move by the end of the month", KindGoal},
		{"en_ongoing", "Remind me every Sunday evening to review next week meals", KindOngoing},
		{"en_reference", "Look up my plant care notes when I ask about watering", KindReference},
		{"zh_goal", "\u5e2e\u6211\u5b89\u6392\u6708\u5e95\u642c\u5bb6\u6e05\u5355", KindGoal},
		{"zh_ongoing", "\u6bcf\u5468\u65e5\u63d0\u9192\u6211\u6574\u7406\u4e0b\u5468\u83dc\u5355", KindOngoing},
		{"zh_reference", "\u6211\u95ee\u5230\u517b\u82b1\u65f6\u5e2e\u6211\u67e5\u9605\u517b\u62a4\u7b14\u8bb0", KindReference},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := Recommend(tc.intent, nil, nil)
			if rec.RecommendedKind != tc.want {
				t.Fatalf("Recommend(%q) = %q, want %q", tc.intent, rec.RecommendedKind, tc.want)
			}
			if rec.ManualOverride {
				t.Fatalf("expected ManualOverride=false")
			}
			if rec.FollowUpKey != FollowUpPromptKey(tc.want) {
				t.Fatalf("unexpected follow-up key %q", rec.FollowUpKey)
			}
		})
	}

	override := KindReference
	rec := Recommend("Remind me every morning to stretch", nil, &override)
	if rec.RecommendedKind != KindReference || !rec.ManualOverride {
		t.Fatalf("manual override was ignored: %+v", rec)
	}
	if rec.FollowUpKey != "helpers.followup.reference" {
		t.Fatalf("follow-up key should match overridden kind, got %q", rec.FollowUpKey)
	}
}

func TestRecommendMatchesOnlyActiveHelpersNeverArchived(t *testing.T) {
	now := time.Now().UTC()
	active := Helper{
		ID:          "h_active",
		Name:        "Weekly Dinner",
		Kind:        KindOngoing,
		Description: "Plan weekday family dinner menus",
	}
	archived := Helper{
		ID:          "h_arch",
		Name:        "Tax Filing",
		Kind:        KindGoal,
		Description: "Prepare tax documents and receipts",
		ArchivedAt:  &now,
	}

	rec := Recommend("Plan our family dinner menu for next week", []Helper{active, archived}, nil)
	if rec.Match == nil || rec.Match.HelperID != "h_active" {
		t.Fatalf("expected active helper match h_active, got %+v", rec.Match)
	}

	recArch := Recommend("Help with Tax Filing receipts", []Helper{active, archived}, nil)
	if recArch.Match != nil {
		t.Fatalf("archived helper must never be suggested for reuse, got %+v", recArch.Match)
	}
}

func TestSuggestNameStripsLeadInsAndBoundsLength(t *testing.T) {
	if got := SuggestName("Please help me plan the home renovation, budget first"); got != "plan the home reno" {
		t.Fatalf("unexpected en suggested name: %q", got)
	}
	if got := SuggestName("\u5e2e\u6211\u5b89\u6392\u6708\u5e95\u642c\u5bb6\uff0c\u522b\u6f0f\u6389\u4ea4\u623f"); got != "\u6708\u5e95\u642c\u5bb6" {
		t.Fatalf("unexpected zh suggested name: %q", got)
	}
}

func TestArchiveImpactBlocksSilentInterruptionOfRunningWork(t *testing.T) {
	running := Helper{
		ID:   "h_run",
		Name: "Trip Prep",
		Kind: KindGoal,
		Goals: []Goal{
			{ID: "g1", Title: "Route draft", Status: "running", ParallelRunning: 2, ParallelTotal: 2},
			{ID: "g2", Title: "Packing list", Status: "active"},
		},
		PendingDecisions: []PendingDecision{{DecisionID: "d1", Title: "Pick area"}},
		Reminders:        []Reminder{{ID: "r1", ScheduleSummary: "Sundays 17:00", Enabled: true}},
		CollaborationRooms: []CollaborationRoom{
			{RoomID: "dm_1", IsPrimaryDM: true},
			{RoomID: "grp_1", RoomName: "Family", IsPrimaryDM: false, CanRemove: true},
		},
	}

	impact := BuildArchiveImpact(running)
	if impact.CanArchiveImmediately {
		t.Fatal("expected running work to block immediate silent archive")
	}
	if impact.RunningCount != 1 || impact.IncompleteGoalCount != 2 || impact.PendingDecisionCount != 1 || impact.ActiveReminderCount != 1 || impact.CollaborationRoomCount != 1 {
		t.Fatalf("unexpected archive impact counts: %+v", impact)
	}
	if err := ValidateArchiveDisposition(impact, "archive"); !errors.Is(err, ErrRunningWorkRequiresChoice) {
		t.Fatalf("expected ErrRunningWorkRequiresChoice, got %v", err)
	}
	if err := ValidateArchiveDisposition(impact, "stop_and_archive"); err != nil {
		t.Fatalf("explicit stop_and_archive should be accepted, got %v", err)
	}

	idle := running
	idle.Goals = []Goal{{ID: "g1", Title: "Route draft", Status: "completed"}}
	idleImpact := BuildArchiveImpact(idle)
	if !idleImpact.CanArchiveImmediately {
		t.Fatalf("idle helper with active reminders should allow pause_reminders_and_archive: %+v", idleImpact)
	}
	if len(idleImpact.Dispositions) == 0 || idleImpact.Dispositions[0].ID != "pause_reminders_and_archive" {
		t.Fatalf("unexpected dispositions for idle ongoing helper: %+v", idleImpact.Dispositions)
	}
}

func TestCompletionHandoffDefaultsUncheckedAndFiltersPermittedActiveTargets(t *testing.T) {
	now := time.Now().UTC()
	source := Helper{ID: "h_src", Name: "Packing Plan", Kind: KindGoal}
	goal := Goal{
		ID:      "g_1",
		Title:   "Apartment Move",
		Status:  "ready",
		Summary: "Label boxes by room and keep essentials bag separate.",
		Lessons: []string{"Photograph utility meters before returning keys."},
	}
	all := []Helper{
		source,
		{ID: "h_ref_ok", Name: "Home Notes", Kind: KindReference, Description: "Warranties and receipts", UpdatedAt: now},
		{ID: "h_ref_denied", Name: "Private Vault", Kind: KindReference},
		{ID: "h_ref_arch", Name: "Old Notes", Kind: KindReference, ArchivedAt: &now},
	}
	permitted := map[string]bool{"h_ref_ok": true, "h_ref_arch": true}

	preview := BuildCompletionHandoff(source, goal, all, permitted)
	if !preview.CanComplete || !preview.StaysActiveNote {
		t.Fatalf("unexpected completion preview flags: %+v", preview)
	}
	if len(preview.Items) == 0 {
		t.Fatal("expected candidate handoff items")
	}
	for _, it := range preview.Items {
		if it.Selected {
			t.Fatalf("handoff candidate %q must default unchecked", it.ID)
		}
	}
	if len(preview.Targets) != 1 || preview.Targets[0].HelperID != "h_ref_ok" || preview.Targets[0].Description != "Warranties and receipts" || preview.Targets[0].UpdatedAt == "" {
		t.Fatalf("expected only active permitted target h_ref_ok with user-facing metadata, got %+v", preview.Targets)
	}

	// Selecting nothing succeeds without target.
	items, target, err := ValidateHandoffSelection(preview, nil, "")
	if err != nil || len(items) != 0 || target != nil {
		t.Fatalf("empty selection should skip handoff cleanly: items=%v target=%v err=%v", items, target, err)
	}
	// Selecting items without explicitly choosing a target fails closed.
	if _, _, err := ValidateHandoffSelection(preview, []string{preview.Items[0].ID}, ""); !errors.Is(err, ErrHandoffTargetNotPermitted) {
		t.Fatalf("expected ErrHandoffTargetNotPermitted when target is empty, got %v", err)
	}
	// Selecting an unpermitted or archived target fails closed.
	if _, _, err := ValidateHandoffSelection(preview, []string{preview.Items[0].ID}, "h_ref_denied"); !errors.Is(err, ErrHandoffTargetNotPermitted) {
		t.Fatalf("expected ErrHandoffTargetNotPermitted for denied target, got %v", err)
	}
	if _, _, err := ValidateHandoffSelection(preview, []string{preview.Items[0].ID}, "h_ref_arch"); !errors.Is(err, ErrHandoffTargetNotPermitted) {
		t.Fatalf("expected ErrHandoffTargetNotPermitted for archived target, got %v", err)
	}
	// Selecting a permitted target succeeds with only selected items.
	items, target, err = ValidateHandoffSelection(preview, []string{preview.Items[0].ID}, "h_ref_ok")
	if err != nil || len(items) != 1 || !items[0].Selected || target == nil || target.HelperID != "h_ref_ok" {
		t.Fatalf("valid handoff failed: items=%+v target=%+v err=%v", items, target, err)
	}
	// Unknown/expired candidate IDs must fail with ErrHandoffPreviewStale instead of silently handing off 0 items.
	if _, _, err := ValidateHandoffSelection(preview, []string{"note_expired_99"}, "h_ref_ok"); !errors.Is(err, ErrHandoffPreviewStale) {
		t.Fatalf("expected ErrHandoffPreviewStale for expired ID, got %v", err)
	}
	if _, _, err := ValidateHandoffSelection(preview, []string{preview.Items[0].ID, "note_expired_99"}, "h_ref_ok"); !errors.Is(err, ErrHandoffPreviewStale) {
		t.Fatalf("expected ErrHandoffPreviewStale for partially expired selection, got %v", err)
	}
	// Preview token changes deterministically when candidate content changes.
	tok1 := ComputeCompletionPreviewToken(goal.ID, preview.Items)
	mutated := append([]HandoffCandidateItem(nil), preview.Items...)
	mutated[0].Detail += " (updated)"
	tok2 := ComputeCompletionPreviewToken(goal.ID, mutated)
	if tok1 == "" || tok1 == tok2 {
		t.Fatalf("expected distinct preview tokens after candidate change: %q vs %q", tok1, tok2)
	}
}

func TestReuseDraftAndRestoreGuardrails(t *testing.T) {
	src := Helper{ID: "h_old", Name: "Past Trip", Kind: KindGoal}
	if _, err := BuildReuseDraft(src, []string{"  ", ""}); !errors.Is(err, ErrNoConfirmedLessons) {
		t.Fatalf("expected ErrNoConfirmedLessons for empty input, got %v", err)
	}
	draft, err := BuildReuseDraft(src, []string{"Keep one main activity per day", "Keep one main activity per day", "Leave afternoon rest window"})
	if err != nil {
		t.Fatalf("BuildReuseDraft: %v", err)
	}
	if len(draft.ConfirmedLessons) != 2 {
		t.Fatalf("expected 2 deduplicated confirmed lessons, got %v", draft.ConfirmedLessons)
	}
	if draft.IncludeChatHistory || draft.CarryPermissions || draft.AutoEnableReminders {
		t.Fatalf("reuse draft leaked disallowed state: %+v", draft)
	}
	restore := SafeRestoreOptions()
	if restore.BackfillMissedRuns || restore.AutoEnableReminders {
		t.Fatalf("restore options must never backfill or auto-enable reminders: %+v", restore)
	}
}

func TestClassifyArchivedRejection(t *testing.T) {
	if ok, reason := ClassifyArchivedRejection(nil, true); !ok || reason != "helper_archived" {
		t.Fatalf("local archived flag: ok=%v reason=%q", ok, reason)
	}
	if ok, reason := ClassifyArchivedRejection(&api.APIError{StatusCode: http.StatusConflict, Code: "ROOM_ARCHIVED"}, false); !ok || reason != "room_archived" {
		t.Fatalf("ROOM_ARCHIVED: ok=%v reason=%q", ok, reason)
	}
	if ok, reason := ClassifyArchivedRejection(&api.APIError{StatusCode: http.StatusConflict, Code: "HELPER_ARCHIVED"}, false); !ok || reason != "helper_archived" {
		t.Fatalf("HELPER_ARCHIVED: ok=%v reason=%q", ok, reason)
	}
	if ok, _ := ClassifyArchivedRejection(&api.APIError{StatusCode: http.StatusServiceUnavailable, Code: "UNAVAILABLE"}, false); ok {
		t.Fatal("transient 503 must not be classified as archived")
	}
}
