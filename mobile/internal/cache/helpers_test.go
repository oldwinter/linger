package cache

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/helpers"
)

func TestHelpersCacheReplaceOverwritesStaleArchiveStateAndIsolatesTenants(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st, err := Open(ctx, ":memory:")
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()

	now := time.Now().UTC()
	active := helpers.Helper{
		ID:          "h_1",
		TenantID:    "ten_a",
		RoomID:      "room_1",
		Name:        "Moving Checklist",
		Kind:        helpers.KindGoal,
		Description: "Pack apartment rooms and inspect keys",
		UpdatedAt:   now,
	}
	otherTenant := helpers.Helper{
		ID:          "h_other",
		TenantID:    "ten_b",
		RoomID:      "room_b",
		Name:        "Other Tenant Helper",
		Kind:        helpers.KindReference,
		Description: "Private tenant notes",
		UpdatedAt:   now,
	}
	if err := st.ReplaceHelpers(ctx, "ten_a", []helpers.Helper{active}); err != nil {
		t.Fatalf("ReplaceHelpers ten_a: %v", err)
	}
	if err := st.ReplaceHelpers(ctx, "ten_b", []helpers.Helper{otherTenant}); err != nil {
		t.Fatalf("ReplaceHelpers ten_b: %v", err)
	}

	// Simulate remote archive: fresh server list replaces stale active cache.
	archTime := now.Add(time.Minute)
	archived := active
	archived.ArchivedAt = &archTime
	archived.ReadOnly = true
	if err := st.ReplaceHelpers(ctx, "ten_a", []helpers.Helper{archived}); err != nil {
		t.Fatalf("ReplaceHelpers archived: %v", err)
	}

	gotA, err := st.ListHelpers(ctx, "ten_a")
	if err != nil {
		t.Fatalf("ListHelpers ten_a: %v", err)
	}
	if len(gotA) != 1 || !gotA[0].IsArchived() {
		t.Fatalf("stale active helper was not overwritten by archived state: %+v", gotA)
	}

	// Archived helper remains searchable via offline FTS5.
	hits, err := st.Search(ctx, "apartment", 10)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(hits) != 1 || hits[0].EntityType != "helper" || hits[0].EntityID != "h_1" {
		t.Fatalf("expected archived helper FTS hit, got %+v", hits)
	}

	// Tenant B stays completely untouched.
	gotB, err := st.ListHelpers(ctx, "ten_b")
	if err != nil {
		t.Fatalf("ListHelpers ten_b: %v", err)
	}
	if len(gotB) != 1 || gotB[0].ID != "h_other" || gotB[0].IsArchived() {
		t.Fatalf("tenant B was mutated: %+v", gotB)
	}

	// Recovered drafts survive Clear() and deduplicate by idempotency_key.
	draft := helpers.RecoveredDraft{
		ID:             "dr_1",
		TenantID:       "ten_a",
		HelperID:       "h_1",
		RoomID:         "room_1",
		IdempotencyKey: "ikey_1",
		Text:           "Remember to photograph meter readings",
		ReasonCode:     "helper_archived",
		CreatedAt:      now,
	}
	if err := st.SaveRecoveredDraft(ctx, draft); err != nil {
		t.Fatalf("SaveRecoveredDraft: %v", err)
	}
	if err := st.SaveRecoveredDraft(ctx, draft); err != nil {
		t.Fatalf("SaveRecoveredDraft duplicate: %v", err)
	}
	if err := st.Clear(ctx); err != nil {
		t.Fatalf("Clear: %v", err)
	}
	afterClearHelpers, err := st.ListHelpers(ctx, "ten_a")
	if err != nil || len(afterClearHelpers) != 0 {
		t.Fatalf("expected helpers_cache cleared, got %+v err=%v", afterClearHelpers, err)
	}
	drafts, err := st.ListRecoveredDrafts(ctx, "ten_a")
	if err != nil || len(drafts) != 1 || drafts[0].Text != draft.Text {
		t.Fatalf("recovered draft must survive Clear(): %+v err=%v", drafts, err)
	}
	if err := st.DismissRecoveredDraft(ctx, "ten_a", "dr_1"); err != nil {
		t.Fatalf("DismissRecoveredDraft: %v", err)
	}
	drafts, err = st.ListRecoveredDrafts(ctx, "ten_a")
	if err != nil || len(drafts) != 0 {
		t.Fatalf("expected dismissed draft removed, got %+v err=%v", drafts, err)
	}
}
