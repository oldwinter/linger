package actionhome

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestBuildFeedAggregatesAllFourSourcesAndAppliesMutes(t *testing.T) {
	fixedNow := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(Config{
		StorageRoot: filepath.Join(t.TempDir(), "mutes"),
		Now:         func() time.Time { return fixedNow },
	})
	owner := Owner{TenantID: "ten_1", ActorID: "act_human_1"}

	emailCardJSON, err := json.Marshal(httpapi.DecisionRequestedMessageCard{
		CardType:   "personal_notice",
		Intent:     "decision_requested",
		Version:    2,
		DecisionId: "dec_email_1",
		Kind:       httpapi.DecisionKindConnectorWrite,
		Title:      "Send Q4 recap email to Sarah",
		Status:     httpapi.DecisionStatusPending,
		Requester:  httpapi.MessageCardActorRef{Id: "act_agent", DisplayName: "Another Me"},
		ConnectorWrite: &httpapi.ConnectorWriteDecisionView{
			App:     "gmail",
			Account: "alex@example.com",
			Kind:    httpapi.ConnectorConfirmationKindMessage,
			Title:   "Send Q4 recap email to Sarah",
			Message: &httpapi.ConnectorConfirmationMessage{
				Subject: optionalString("Q4 recap"),
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal email card: %v", err)
	}
	cliCardJSON, err := json.Marshal(httpapi.DecisionRequestedMessageCard{
		CardType:   "personal_notice",
		Intent:     "decision_requested",
		Version:    1,
		DecisionId: "dec_cli_1",
		Kind:       httpapi.DecisionKindCliActionConfirmation,
		Title:      "Confirm high-risk settings change",
		Status:     httpapi.DecisionStatusPending,
		Requester:  httpapi.MessageCardActorRef{Id: "act_agent", DisplayName: "Helper"},
	})
	if err != nil {
		t.Fatalf("marshal cli card: %v", err)
	}

	originRoom := "Personal Desk"
	dueSoon := fixedNow.Add(2 * time.Hour)
	overdueAt := fixedNow.Add(-1 * time.Hour)

	sources := SourcesInput{
		NeedsYou: needsyouinbox.Inbox{
			Decisions: []needsyouinbox.DecisionItem{
				{
					DecisionID: "dec_email_1",
					MessageID:  "msg_1",
					RoomID:     "room_1",
					RoomName:   "Another Me",
					CreatedAt:  fixedNow.Add(-10 * time.Minute),
					CardJSON:   emailCardJSON,
				},
				{
					DecisionID: "dec_cli_1",
					MessageID:  "msg_2",
					RoomID:     "room_1",
					RoomName:   "Another Me",
					CreatedAt:  fixedNow.Add(-5 * time.Minute),
					CardJSON:   cliCardJSON,
				},
			},
			DueTrackingItems: []needsyouinbox.TrackingItemEntry{
				{
					ID:        "trk_meeting_1",
					Kind:      "meeting",
					Content:   "Prepare slide deck for customer sync",
					DueAt:     overdueAt,
					Overdue:   true,
					SourceRef: "meeting:1",
					CreatedAt: fixedNow.Add(-24 * time.Hour),
					UpdatedAt: fixedNow.Add(-2 * time.Hour),
				},
			},
		},
		LookAroundItems: []lookaround.HumanOpenSuggestion{
			{
				AgentDisplayName: "Another Me",
				Suggestion: httpapi.AgentLookAroundSuggestion{
					Id:           "sug_1",
					AgentActorId: "act_agent",
					Title:        "Organize scattered notes in /Users/alex/Documents/notes.md",
					Category:     httpapi.LookAroundSuggestionCategoryCodeHealth,
					Priority:     httpapi.LookAroundSuggestionPriorityMedium,
					UpdatedAt:    fixedNow.Add(-30 * time.Minute),
				},
			},
			{
				AgentDisplayName: "Helper",
				Suggestion: httpapi.AgentLookAroundSuggestion{
					Id:           "sug_2",
					AgentActorId: "act_helper",
					Title:        "Automate weekly inbox summary",
					Category:     httpapi.LookAroundSuggestionCategoryGeneral,
					Priority:     httpapi.LookAroundSuggestionPriorityLow,
					UpdatedAt:    fixedNow.Add(-40 * time.Minute),
				},
			},
		},
		ExternalApps: []externalsource.ExternalApp{
			{Key: "gmail", DisplayName: "Gmail", SupportsReauthorization: true},
		},
		ExternalConnections: []externalsource.Connection{
			{
				ID:            "conn_1",
				Provider:      "gmail",
				Status:        "expired",
				IdentityLabel: "alex@example.com",
				Revision:      3,
				UpdatedAt:     fixedNow.Add(-15 * time.Minute),
			},
			{
				ID:              "conn_dup",
				Provider:        "slack",
				Status:          "failed",
				StatusErrorCode: "duplicate_remote_principal",
				Revision:        1,
				UpdatedAt:       fixedNow,
			},
		},
		TrackingItems: []reminder.TrackingItem{
			{
				ID:        "trk_meeting_1",
				Status:    "open",
				Revision:  4,
				UpdatedAt: fixedNow.Add(-2 * time.Hour),
				TrackingFields: reminder.TrackingFields{
					Kind:      "meeting",
					Content:   "Prepare slide deck for customer sync",
					DueAt:     &overdueAt,
					SourceRef: "meeting:1",
				},
			},
			{
				ID:        "trk_todo_2",
				Status:    "open",
				Revision:  2,
				UpdatedAt: fixedNow.Add(-1 * time.Hour),
				TrackingFields: reminder.TrackingFields{
					Kind:      "todo",
					Content:   "Confirm travel receipt",
					DueAt:     &dueSoon,
					SourceRef: "chat:2",
				},
			},
		},
		WorkItems: []workitem.Item{
			{
				ID:             "wi_1",
				Number:         12,
				Version:        3,
				Title:          "Wrap up weekly review notes",
				State:          "in_progress",
				Priority:       "medium",
				OriginRoomName: &originRoom,
				Assignees:      []workitem.Assignment{{Actor: workitem.Actor{ID: owner.ActorID}}},
				UpdatedAt:      fixedNow.Add(-20 * time.Minute),
			},
		},
	}

	feed, err := svc.BuildFeed(owner, sources, 20)
	if err != nil {
		t.Fatalf("BuildFeed: %v", err)
	}
	if feed.Counts.Total != 8 {
		t.Fatalf("total=%d want 8 (counts=%+v)", feed.Counts.Total, feed.Counts)
	}
	if feed.Counts.NeedsYou != 2 || feed.Counts.LookAround != 2 || feed.Counts.ConnectorAlert != 1 || feed.Counts.DueFollowup != 3 {
		t.Fatalf("unexpected source counts: %+v", feed.Counts)
	}

	byID := map[string]httpapi.ActionHomeItem{}
	for _, item := range feed.Items {
		byID[item.Id] = item
	}

	// Email connector_write maps to send_draft and can_quick_approve=true.
	emailItem := byID["decision:dec_email_1"]
	if emailItem.VerbKind != httpapi.ActionHomeVerbKindSendDraft || emailItem.Decision == nil || !emailItem.Decision.CanQuickApprove || emailItem.CanMute {
		t.Fatalf("unexpected email decision item: %+v", emailItem)
	}

	// High-risk CLI confirmation never enables 1-click quick approve.
	cliItem := byID["decision:dec_cli_1"]
	if cliItem.VerbKind != httpapi.ActionHomeVerbKindReview || cliItem.Decision == nil || cliItem.Decision.CanQuickApprove {
		t.Fatalf("cli confirmation must require review, got: %+v", cliItem)
	}

	// Look Around local path sanitized, category mapped to organize/new_automation.
	laOrganize := byID["look_around:sug_1"]
	if laOrganize.VerbKind != httpapi.ActionHomeVerbKindOrganize {
		t.Fatalf("code_health verb=%s want organize", laOrganize.VerbKind)
	}
	if laOrganize.Fact != "Organize scattered notes in local file" {
		t.Fatalf("expected local path redaction, got %q", laOrganize.Fact)
	}
	laAuto := byID["look_around:sug_2"]
	if laAuto.VerbKind != httpapi.ActionHomeVerbKindNewAutomation {
		t.Fatalf("general verb=%s want new_automation", laAuto.VerbKind)
	}

	// Connector alert excludes duplicate_remote_principal and carries reauth support.
	connItem := byID["connector:conn_1"]
	if connItem.VerbKind != httpapi.ActionHomeVerbKindReconnect || connItem.Connector == nil || !connItem.Connector.SupportsReauthorization {
		t.Fatalf("unexpected connector item: %+v", connItem)
	}
	if _, exists := byID["connector:conn_dup"]; exists {
		t.Fatalf("duplicate_remote_principal connection must be excluded")
	}

	// Meeting tracking item enriches revision from full list and picks update_schedule.
	meetingItem := byID["tracking:trk_meeting_1"]
	if meetingItem.VerbKind != httpapi.ActionHomeVerbKindUpdateSchedule || meetingItem.TrackingItem == nil || meetingItem.TrackingItem.Revision != 4 {
		t.Fatalf("unexpected meeting tracking item: %+v", meetingItem)
	}

	// Todo tracking item picks archive_done.
	todoItem := byID["tracking:trk_todo_2"]
	if todoItem.VerbKind != httpapi.ActionHomeVerbKindArchiveDone {
		t.Fatalf("unexpected todo tracking item: %+v", todoItem)
	}

	// Persist a mute rule for look_around.code_health and verify persistence across service reload.
	_, rules, err := svc.UpsertMute(owner, httpapi.ActionHomeMuteCreateRequest{
		RuleKey:  "look_around.code_health",
		Source:   httpapi.ActionHomeSourceLookAround,
		Category: "code_health",
	})
	if err != nil {
		t.Fatalf("UpsertMute: %v", err)
	}
	if len(rules) != 1 {
		t.Fatalf("expected 1 mute rule, got %d", len(rules))
	}

	reloaded := New(Config{
		StorageRoot: svc.storageRoot,
		Now:         func() time.Time { return fixedNow },
	})
	feedAfterMute, err := reloaded.BuildFeed(owner, sources, 20)
	if err != nil {
		t.Fatalf("BuildFeed after mute: %v", err)
	}
	if feedAfterMute.Counts.LookAround != 1 || feedAfterMute.Counts.Muted != 1 {
		t.Fatalf("expected muted look_around.code_health to filter out sug_1, counts=%+v", feedAfterMute.Counts)
	}
	for _, item := range feedAfterMute.Items {
		if item.Id == "look_around:sug_1" {
			t.Fatalf("muted item look_around:sug_1 should be filtered out")
		}
	}

	// Unmute and confirm sug_1 returns.
	afterDelete, err := reloaded.DeleteMute(owner, "look_around.code_health")
	if err != nil {
		t.Fatalf("DeleteMute: %v", err)
	}
	if len(afterDelete) != 0 {
		t.Fatalf("expected 0 mute rules after delete, got %d", len(afterDelete))
	}
	feedAfterUnmute, err := reloaded.BuildFeed(owner, sources, 20)
	if err != nil {
		t.Fatalf("BuildFeed after unmute: %v", err)
	}
	if feedAfterUnmute.Counts.LookAround != 2 || feedAfterUnmute.Counts.Muted != 0 {
		t.Fatalf("expected unmuted item to return, counts=%+v", feedAfterUnmute.Counts)
	}
}

type fakeTrackingBackend struct {
	items map[string]reminder.TrackingItem
}

func (f *fakeTrackingBackend) List(_ context.Context, _ reminder.TrackingOwner, _ string, _ int, _ bool) (reminder.TrackingPage, error) {
	out := make([]reminder.TrackingItem, 0, len(f.items))
	for _, item := range f.items {
		out = append(out, item)
	}
	return reminder.TrackingPage{Items: out}, nil
}

func (f *fakeTrackingBackend) Done(_ context.Context, _ reminder.TrackingOwner, version reminder.TrackingVersion) (reminder.TrackingItem, error) {
	item, ok := f.items[version.ID]
	if !ok || item.Revision != version.ExpectedRevision {
		return reminder.TrackingItem{}, reminder.ErrTrackingNotFound
	}
	item.Status = "done"
	item.Revision++
	f.items[version.ID] = item
	return item, nil
}

func (f *fakeTrackingBackend) Apply(_ context.Context, _ reminder.TrackingOwner, changes reminder.TrackingChanges) (reminder.TrackingResult, error) {
	updated := make([]reminder.TrackingItem, 0, len(changes.Update))
	for _, u := range changes.Update {
		item, ok := f.items[u.ID]
		if !ok || item.Revision != u.ExpectedRevision {
			return reminder.TrackingResult{}, reminder.ErrTrackingConflict
		}
		item.TrackingFields = u.TrackingFields
		item.Status = u.Status
		item.Revision++
		f.items[u.ID] = item
		updated = append(updated, item)
	}
	return reminder.TrackingResult{Items: updated, Deleted: []string{}}, nil
}

func TestActOnTrackingItemCompleteRescheduleReopenAndConflict(t *testing.T) {
	svc := New(Config{})
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	initialDue := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	backend := &fakeTrackingBackend{
		items: map[string]reminder.TrackingItem{
			"trk_1": {
				ID:       "trk_1",
				Status:   "open",
				Revision: 1,
				TrackingFields: reminder.TrackingFields{
					Kind:      "todo",
					Content:   "Reply to vendor quote",
					DueAt:     &initialDue,
					SourceRef: "chat:1",
				},
			},
		},
	}

	// Complete.
	doneResp, err := svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_1", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindComplete,
		ExpectedRevision: 1,
	})
	if err != nil {
		t.Fatalf("complete failed: %v", err)
	}
	if doneResp.Status != "done" || doneResp.Revision != 2 {
		t.Fatalf("unexpected complete resp: %+v", doneResp)
	}

	// Stale revision reports ErrConflict.
	_, err = svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_1", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindComplete,
		ExpectedRevision: 1,
	})
	if !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for stale revision, got %v", err)
	}

	// Reopen (undo complete).
	reopenResp, err := svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_1", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindReopen,
		ExpectedRevision: 2,
	})
	if err != nil {
		t.Fatalf("reopen failed: %v", err)
	}
	if reopenResp.Status != "open" || reopenResp.Revision != 3 {
		t.Fatalf("unexpected reopen resp: %+v", reopenResp)
	}

	// Reschedule.
	tomorrow := initialDue.Add(24 * time.Hour)
	reschedResp, err := svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_1", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindReschedule,
		ExpectedRevision: 3,
		DueAt:            &tomorrow,
	})
	if err != nil {
		t.Fatalf("reschedule failed: %v", err)
	}
	if reschedResp.Revision != 4 || reschedResp.DueAt == nil || !reschedResp.DueAt.Equal(tomorrow) {
		t.Fatalf("unexpected reschedule resp: %+v", reschedResp)
	}
}

func TestMuteValidationRejectsInvalidKeysAndTraversal(t *testing.T) {
	storageRoot := filepath.Join(t.TempDir(), "mutes")
	svc := New(Config{StorageRoot: storageRoot})
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}

	for _, badKey := range []string{".", "..", "../escape", "a..b", ".hidden"} {
		if _, _, err := svc.UpsertMute(owner, httpapi.ActionHomeMuteCreateRequest{
			RuleKey:  badKey,
			Source:   httpapi.ActionHomeSourceLookAround,
			Category: "general",
		}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("expected ErrInvalid for rule key %q, got %v", badKey, err)
		}
	}
	if _, err := svc.DeleteMute(owner, "bad/key"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for slash rule key, got %v", err)
	}
	if _, err := svc.DeleteMute(owner, ".."); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for '..' delete key, got %v", err)
	}

	// Cross-tenant collision & case-insensitive collision isolation (#1524).
	ownerDot := Owner{TenantID: "ten.1", ActorID: "act.1"}
	ownerPlain := Owner{TenantID: "ten1", ActorID: "act1"}
	ownerUpper := Owner{TenantID: "TEN1", ActorID: "ACT1"}
	if _, _, err := svc.UpsertMute(ownerDot, httpapi.ActionHomeMuteCreateRequest{
		RuleKey:  "look_around.general",
		Source:   httpapi.ActionHomeSourceLookAround,
		Category: "general",
	}); err != nil {
		t.Fatalf("UpsertMute ownerDot: %v", err)
	}
	for _, other := range []Owner{ownerPlain, ownerUpper} {
		list, err := svc.ListMutes(other)
		if err != nil {
			t.Fatalf("ListMutes(%+v): %v", other, err)
		}
		if len(list) != 0 {
			t.Fatalf("cross-owner collision for %+v: got %+v", other, list)
		}
	}

	// Symlink escape refusal in storageRoot (#1524).
	planted := filepath.Join(t.TempDir(), "planted.json")
	if err := os.WriteFile(planted, []byte(`{"version":1,"items":[{"rule_key":"planted.rule","source":"look_around","category":"general","label":"x"}]}`), 0o600); err != nil {
		t.Fatalf("write planted: %v", err)
	}
	victim := Owner{TenantID: "ten_sym", ActorID: "act_sym"}
	tenantDir, relPath, err := svc.ownerMuteRelativePath(victim)
	if err != nil {
		t.Fatalf("ownerMuteRelativePath: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(storageRoot, tenantDir), 0o700); err != nil {
		t.Fatalf("mkdir tenantDir: %v", err)
	}
	if err := os.Symlink(planted, filepath.Join(storageRoot, relPath)); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := svc.ListMutes(victim); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid on symlinked mute file, got %v", err)
	}
}

func TestActionHomeRescheduleDoneReopensAndIrreversibleDisablesQuickApprove(t *testing.T) {
	fixedNow := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(Config{Now: func() time.Time { return fixedNow }})
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}

	// Rescheduling a done tracking item must transition status back to "open".
	due := fixedNow.Add(4 * time.Hour)
	backend := &fakeTrackingBackend{
		items: map[string]reminder.TrackingItem{
			"trk_done": {
				ID:       "trk_done",
				Status:   "done",
				Revision: 2,
				TrackingFields: reminder.TrackingFields{
					Kind:      "todo",
					Content:   "Follow up with partner",
					DueAt:     &due,
					SourceRef: "chat:1",
				},
			},
		},
	}
	nextDue := fixedNow.Add(24 * time.Hour)
	resp, err := svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_done", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindReschedule,
		ExpectedRevision: 2,
		DueAt:            &nextDue,
	})
	if err != nil {
		t.Fatalf("reschedule done item: %v", err)
	}
	if resp.Status != "open" || resp.Revision != 3 {
		t.Fatalf("expected rescheduled done item to reopen to status=open rev=3, got %+v", resp)
	}

	// Irreversible boundary decision cards must disable CanQuickApprove and require review.
	irrevCardJSON, _ := json.Marshal(map[string]any{
		"card_type":   "personal_notice",
		"intent":      "decision_requested",
		"version":     1,
		"decision_id": "dec_irrev",
		"kind":        "connector_write",
		"title":       "Wire transfer $5000",
		"status":      "pending",
		"requester":   map[string]any{"id": "act_agent", "display_name": "Helper"},
		"connector_write": map[string]any{
			"app":     "stripe",
			"account": "acct",
			"kind":    "action",
			"title":   "Wire transfer $5000",
			"autonomy": map[string]any{
				"risk_tier":             "irreversible",
				"irreversible_boundary": "payment_spend",
			},
		},
	})
	feed, err := svc.BuildFeed(owner, SourcesInput{
		NeedsYou: needsyouinbox.Inbox{
			Decisions: []needsyouinbox.DecisionItem{{
				DecisionID: "dec_irrev",
				MessageID:  "msg_1",
				RoomID:     "room_1",
				RoomName:   "Desk",
				CreatedAt:  fixedNow,
				CardJSON:   irrevCardJSON,
			}},
		},
	}, 20)
	if err != nil {
		t.Fatalf("BuildFeed: %v", err)
	}
	if len(feed.Items) != 1 || feed.Items[0].Decision == nil || feed.Items[0].Decision.CanQuickApprove || feed.Items[0].VerbKind != httpapi.ActionHomeVerbKindReview {
		t.Fatalf("expected irreversible decision to disable quick approve, got %+v", feed.Items)
	}
}

func TestActionHomeOverdueTrackingItemPreservesRealRevision1524(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC)
	svc := New(Config{Now: func() time.Time { return fixedNow }})
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}
	overdueDue := fixedNow.Add(-2 * time.Hour)

	// Simulate feature_action_home.go calling tracking.List(..., includeClosed=false),
	// which excludes overdue items from SourcesInput.TrackingItems while
	// NeedsYou.DueTrackingItems carries the overdue item with DB revision=2.
	feed, err := svc.BuildFeed(owner, SourcesInput{
		NeedsYou: needsyouinbox.Inbox{
			DueTrackingItems: []needsyouinbox.TrackingItemEntry{{
				ID:        "trk_overdue_rev2",
				Kind:      "todo",
				Content:   "Submit quarterly filing",
				DueAt:     overdueDue,
				SourceRef: "chat:42",
				Revision:  2,
				Overdue:   true,
				CreatedAt: overdueDue.Add(-24 * time.Hour),
				UpdatedAt: overdueDue.Add(-1 * time.Hour),
			}},
		},
		TrackingItems: []reminder.TrackingItem{},
	}, 20)
	if err != nil {
		t.Fatalf("BuildFeed: %v", err)
	}
	if len(feed.Items) != 1 || feed.Items[0].TrackingItem == nil {
		t.Fatalf("expected 1 overdue tracking item in feed, got %+v", feed.Items)
	}
	gotRev := feed.Items[0].TrackingItem.Revision
	if gotRev != 2 {
		t.Fatalf("overdue feed tracking revision = %d, want 2 (regression #1524)", gotRev)
	}

	// Completing the overdue item using the revision surfaced in the feed succeeds (no 409 loop).
	backend := &fakeTrackingBackend{
		items: map[string]reminder.TrackingItem{
			"trk_overdue_rev2": {
				ID:       "trk_overdue_rev2",
				Status:   "open",
				Revision: 2,
				TrackingFields: reminder.TrackingFields{
					Kind:      "todo",
					Content:   "Submit quarterly filing",
					DueAt:     &overdueDue,
					SourceRef: "chat:42",
				},
			},
		},
	}
	res, err := svc.ActOnTrackingItem(t.Context(), backend, owner, "trk_overdue_rev2", httpapi.ActionHomeTrackingActionRequest{
		Action:           httpapi.ActionHomeTrackingActionKindComplete,
		ExpectedRevision: gotRev,
	})
	if err != nil {
		t.Fatalf("ActOnTrackingItem complete with feed revision %d failed: %v", gotRev, err)
	}
	if res.Status != "done" || res.Revision != 3 {
		t.Fatalf("unexpected complete result: %+v", res)
	}
}

func TestActionHomeWorkItemVerbsMatchTransitionContract(t *testing.T) {
	t.Parallel()

	fixedNow := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	svc := New(Config{Now: func() time.Time { return fixedNow }})
	owner := Owner{TenantID: "ten_1", ActorID: "act_human_1"}
	roomName := "Edge AI Lead"
	interruptReason := "Interrupted by LingerX update, restart, or Computer reconnect (process_interrupted); waiting to resume automatically."

	sources := SourcesInput{
		NeedsYou: needsyouinbox.Inbox{
			WaitingWorkItems: []needsyouinbox.WorkItemEntry{
				{
					// 1. Ordinary waiting Work Item -> resume + archive_done.
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:        "wi_ordinary_waiting",
						Kind:      "issue",
						Number:    101,
						Version:   2,
						Title:     "Confirm rollout checklist",
						State:     "waiting",
						UpdatedAt: fixedNow.Add(-10 * time.Minute),
					},
				},
				{
					// 2. Ordinary waiting Work Item with unresolved child -> resume + review (no archive_done).
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:      "wi_ordinary_with_child",
						Kind:    "issue",
						Number:  102,
						Version: 2,
						Title:   "Coordinate parent release",
						State:   "waiting",
						ChildWorkItems: []workitem.HierarchyRef{
							{ID: "wi_child_open", Number: 103, Title: "Subtask", State: "in_progress"},
						},
						UpdatedAt: fixedNow.Add(-15 * time.Minute),
					},
				},
				{
					// 3. Interrupted idle managed delegated Task -> review + archive_done (NEVER resume).
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:         "wi_managed_interrupted",
						Kind:       "task",
						Number:     532,
						Version:    2,
						Title:      "Fix Compute Mesh localization",
						State:      "waiting",
						WaitReason: &interruptReason,
						TaskExecution: &workitem.TaskExecutionSummary{
							Generation: 1,
							Status:     "idle",
							ReasonCode: "interrupted_for_recovery",
						},
						UpdatedAt: fixedNow.Add(-20 * time.Minute),
					},
				},
				{
					// 4. Budget-paused running managed delegated Task -> review only (no resume, no archive_done).
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:      "wi_managed_budget_paused",
						Kind:    "task",
						Number:  533,
						Version: 3,
						Title:   "Long-running audit paused on budget",
						State:   "waiting",
						TaskExecution: &workitem.TaskExecutionSummary{
							Generation: 1,
							Status:     "running",
							ReasonCode: "budget_exhausted",
						},
						UpdatedAt: fixedNow.Add(-25 * time.Minute),
					},
				},
				{
					// 5. Managed task awaiting approval (state=in_progress, needsApproval=true) -> review only.
					OriginRoomName: &roomName,
					NeedsApproval:  true,
					WorkItem: workitem.Item{
						ID:      "wi_managed_approval",
						Kind:    "task",
						Number:  534,
						Version: 4,
						Title:   "Waiting for approval in room",
						State:   "in_progress",
						TaskExecution: &workitem.TaskExecutionSummary{
							Generation: 1,
							Status:     "waiting_for_approval",
						},
						UpdatedAt: fixedNow.Add(-30 * time.Minute),
					},
				},
				{
					// 6. Idle managed waiting task with unresolved child -> review only (no archive_done).
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:      "wi_managed_with_child",
						Kind:    "task",
						Number:  535,
						Version: 1,
						Title:   "Delegated parent with open child",
						State:   "waiting",
						ChildWorkItems: []workitem.HierarchyRef{
							{ID: "wi_sub_1", Number: 536, Title: "Subtask", State: "open"},
						},
						TaskExecution: &workitem.TaskExecutionSummary{
							Generation: 1,
							Status:     "idle",
						},
						UpdatedAt: fixedNow.Add(-35 * time.Minute),
					},
				},
				{
					// 7. Resolved work item defensively skipped.
					OriginRoomName: &roomName,
					WorkItem: workitem.Item{
						ID:        "wi_already_resolved",
						Kind:      "issue",
						Number:    537,
						Version:   5,
						Title:     "Already closed",
						State:     "resolved",
						UpdatedAt: fixedNow.Add(-40 * time.Minute),
					},
				},
			},
		},
		WorkItems: []workitem.Item{
			{
				// 8. Human-assigned running managed task -> review only (no archive_done).
				ID:        "wi_wrapup_running",
				Kind:      "task",
				Number:    601,
				Version:   2,
				Title:     "Running delegated follow-up",
				State:     "in_progress",
				Assignees: []workitem.Assignment{{Actor: workitem.Actor{ID: owner.ActorID}}},
				TaskExecution: &workitem.TaskExecutionSummary{
					Generation: 1,
					Status:     "running",
				},
				UpdatedAt: fixedNow.Add(-5 * time.Minute),
			},
			{
				// 9. Human-assigned work item with unresolved child -> review only.
				ID:        "wi_wrapup_blocked_child",
				Kind:      "issue",
				Number:    602,
				Version:   1,
				Title:     "Parent follow-up with open child",
				State:     "in_progress",
				Assignees: []workitem.Assignment{{Actor: workitem.Actor{ID: owner.ActorID}}},
				ChildWorkItems: []workitem.HierarchyRef{
					{ID: "wi_wrapup_child", Number: 603, Title: "Open child", State: "open"},
				},
				UpdatedAt: fixedNow.Add(-6 * time.Minute),
			},
			{
				// 10. Human-assigned idle managed task -> archive_done + review.
				ID:        "wi_wrapup_idle_managed",
				Kind:      "task",
				Number:    604,
				Version:   2,
				Title:     "Idle delegated follow-up ready to close",
				State:     "in_progress",
				Assignees: []workitem.Assignment{{Actor: workitem.Actor{ID: owner.ActorID}}},
				TaskExecution: &workitem.TaskExecutionSummary{
					Generation: 1,
					Status:     "idle",
				},
				UpdatedAt: fixedNow.Add(-7 * time.Minute),
			},
		},
	}

	feed, err := svc.BuildFeed(owner, sources, 20)
	if err != nil {
		t.Fatalf("BuildFeed: %v", err)
	}
	byID := make(map[string]httpapi.ActionHomeItem, len(feed.Items))
	for _, it := range feed.Items {
		byID[it.Id] = it
	}

	if _, exists := byID["waiting:wi_already_resolved"]; exists {
		t.Fatalf("resolved work item must not appear in Action Home feed")
	}

	expectVerbs := func(id string, wantPrimary httpapi.ActionHomeVerbKind, wantSecondary *httpapi.ActionHomeVerbKind) {
		t.Helper()
		it, ok := byID[id]
		if !ok {
			t.Fatalf("missing card %q in feed", id)
		}
		if it.VerbKind != wantPrimary {
			t.Fatalf("%s primary verb = %q, want %q", id, it.VerbKind, wantPrimary)
		}
		if wantSecondary == nil {
			if it.SecondaryVerbKind != nil {
				t.Fatalf("%s secondary verb = %q, want nil", id, *it.SecondaryVerbKind)
			}
			return
		}
		if it.SecondaryVerbKind == nil || *it.SecondaryVerbKind != *wantSecondary {
			t.Fatalf("%s secondary verb = %v, want %q", id, it.SecondaryVerbKind, *wantSecondary)
		}
	}

	archiveVerb := httpapi.ActionHomeVerbKindArchiveDone
	reviewVerb := httpapi.ActionHomeVerbKindReview

	expectVerbs("waiting:wi_ordinary_waiting", httpapi.ActionHomeVerbKindResume, &archiveVerb)
	expectVerbs("waiting:wi_ordinary_with_child", httpapi.ActionHomeVerbKindResume, &reviewVerb)
	expectVerbs("waiting:wi_managed_interrupted", httpapi.ActionHomeVerbKindReview, &archiveVerb)
	expectVerbs("waiting:wi_managed_budget_paused", httpapi.ActionHomeVerbKindReview, nil)
	expectVerbs("waiting:wi_managed_approval", httpapi.ActionHomeVerbKindReview, nil)
	expectVerbs("waiting:wi_managed_with_child", httpapi.ActionHomeVerbKindReview, nil)
	expectVerbs("followup_work_item:wi_wrapup_running", httpapi.ActionHomeVerbKindReview, nil)
	expectVerbs("followup_work_item:wi_wrapup_blocked_child", httpapi.ActionHomeVerbKindReview, nil)
	expectVerbs("followup_work_item:wi_wrapup_idle_managed", httpapi.ActionHomeVerbKindArchiveDone, &reviewVerb)
}
