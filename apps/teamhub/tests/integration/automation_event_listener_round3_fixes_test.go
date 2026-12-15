package integration_test

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// TestEventListenerRound3TrackingItemQuietWakeFolding proves P2-R3-1:
//   - A Tracking-Item-linked event_listener Routine delivering through the
//     quiet-wake path persists firedRoutineOrigin(record).Instruction (without
//     the Tracking Item prompt prefix) on proactive_pending_wakes.
//   - Two same-key events arriving at the same revision fold into the existing
//     running Run and pending wake instead of spawning a duplicate quiet wake.
//   - Updating the Routine instruction bumps the revision and causes the next
//     same-key event to start a fresh Run and quiet wake, into which later
//     same-revision events fold cleanly.
func TestEventListenerRound3TrackingItemQuietWakeFolding(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, pool := newConnectedAnotherMeEnv(t, func(cfg *config.Config) {
		cfg.ExternalApps.SecretEncryptionKey = webhookTestKey()
	}, skipping(app.JobQueue), skipping(app.SkillPackageProbe))
	ctx := t.Context()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 36)
	aliceAccountID := lookupActorAccountID(t, env, "actor_acme_alice")
	directRoom := anotherMeRoomID(t, pool, "actor_acme_alice")
	postConversation(t, pool, "actor_acme_alice", directRoom, "keep quiet wakes pending for round-3")

	var anotherMeActorID string
	if err := pool.QueryRow(ctx, `
		SELECT actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'
	`).Scan(&anotherMeActorID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}

	connID := "extconn_r3_" + suffix
	grantID := "grant_r3_" + suffix
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connections (id, account_id, provider, upstream_connection_id, remote_user_id, identity_label, status)
		VALUES ($1, $2, 'github', $3, '9300', 'alice-r3', 'active')
	`, connID, aliceAccountID, "gh_r3_"+suffix); err != nil {
		t.Fatalf("seed github conn: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants (id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES ($1, $2, $3, $4, 'actor_acme_alice', 'active')
	`, grantID, connID, acmeTenant, anotherMeActorID); err != nil {
		t.Fatalf("seed github grant: %v", err)
	}
	grant := &reminder.GrantReference{
		ID:           grantID,
		Revision:     1,
		ConnectionID: connID,
		AgentActorID: anotherMeActorID,
		TenantID:     acmeTenant,
	}

	trackingSvc := reminder.NewTrackingService(pool)
	trackingRes, err := trackingSvc.Apply(ctx, reminder.TrackingOwner{
		TenantID: acmeTenant,
		ActorID:  "actor_acme_alice",
	}, reminder.TrackingChanges{
		Create: []reminder.TrackingCreate{{
			TrackingFields: reminder.TrackingFields{
				Kind:           "todo",
				Content:        "Follow PR #1395 review comments",
				SourceRef:      "message:r3-track-" + suffix,
				SourceDate:     "2026-12-15",
				SourceTimezone: "UTC",
			},
			IdempotencyKey: "r3-track-" + suffix,
		}},
	})
	if err != nil || len(trackingRes.Items) != 1 {
		t.Fatalf("create tracking item: res=%+v err=%v", trackingRes, err)
	}
	trackingItemID := trackingRes.Items[0].ID

	svc := reminder.New(pool)
	anotherMeAuth := reminder.Authority{
		TenantID: acmeTenant,
		RoomID:   directRoom,
		ActorID:  anotherMeActorID,
	}
	created, err := svc.Create(ctx, reminder.AgentCaller(anotherMeAuth), directRoom, "r3-ti-listener-"+suffix, requestHash("r3-ti-listener-"+suffix), reminder.CreateInput{
		Name:            "Tracked Quiet Wake Listener",
		Instruction:     "TRACKED_PROMPT_V1",
		MentionActorID:  &anotherMeActorID,
		TrackingItemID:  trackingItemID,
		TrackingPurpose: "Watch PR review updates",
		Cadence: reminder.Cadence{
			Kind:       "event_listener",
			Timezone:   "UTC",
			EventRules: []reminder.EventRule{{Source: "github", Event: "comment", In: []string{"acme/tracked"}}},
		},
	})
	if err != nil {
		t.Fatalf("create tracking-item event_listener: %v", err)
	}
	if created.Value.TrackingItemID == nil || *created.Value.TrackingItemID != trackingItemID {
		t.Fatalf("expected tracking_item_id=%s, got %+v", trackingItemID, created.Value.TrackingItemID)
	}
	routineID := created.Value.ID

	// Event 1 at revision 1 starts Run 1 with one queued quiet wake.
	ev1, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r3-ev1-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/tracked", Subject: "acme/tracked#1395",
		ActorKind: "human", ActorHandle: "reviewer", Text: "FIRST_COMMENT_V1",
	})
	if err != nil || len(ev1) != 1 || ev1[0].Folded || ev1[0].RunID == "" {
		t.Fatalf("event 1 expected fresh Run, got res=%+v err=%v", ev1, err)
	}
	run1ID := ev1[0].RunID

	// Verify the persisted wake carries origin instruction (without tracking prefix)
	// while the wake body carries the Tracking Item prompt prefix.
	var wake1OriginInstr, wake1Body string
	if err := pool.QueryRow(ctx, `
		SELECT fired_routine_instruction, body
		FROM proactive_pending_wakes
		WHERE routine_run_id = $1
	`, run1ID).Scan(&wake1OriginInstr, &wake1Body); err != nil {
		t.Fatalf("query wake1: %v", err)
	}
	if wake1OriginInstr != "TRACKED_PROMPT_V1" {
		t.Fatalf("wake1 fired_routine_instruction = %q, want %q", wake1OriginInstr, "TRACKED_PROMPT_V1")
	}
	if !strings.Contains(wake1Body, trackingItemID) || !strings.Contains(wake1Body, "FIRST_COMMENT_V1") {
		t.Fatalf("wake1 body missing tracking item prefix or event 1: %q", wake1Body)
	}

	// Event 2 on the same fold key and same revision MUST fold into Run 1 rather
	// than spawning a second quiet wake.
	ev2, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r3-ev2-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/tracked", Subject: "acme/tracked#1395",
		ActorKind: "human", ActorHandle: "reviewer", Text: "SECOND_COMMENT_V1",
	})
	if err != nil || len(ev2) != 1 || !ev2[0].Folded || ev2[0].RunID != run1ID || ev2[0].FoldedEventCount != 1 {
		t.Fatalf("P2-R3-1 VIOLATION: second same-key event at same revision did not fold into Run 1 (%s): res=%+v err=%v", run1ID, ev2, err)
	}
	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, routineID); n != 1 {
		t.Fatalf("P2-R3-1 VIOLATION: routine_runs count = %d, want 1", n)
	}
	if n := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE fired_routine_id=$1 AND delivered_at IS NULL`, routineID); n != 1 {
		t.Fatalf("P2-R3-1 VIOLATION: pending wakes count = %d, want 1", n)
	}
	if err := pool.QueryRow(ctx, `SELECT body FROM proactive_pending_wakes WHERE routine_run_id=$1`, run1ID).Scan(&wake1Body); err != nil {
		t.Fatalf("re-query wake1 body: %v", err)
	}
	if !strings.Contains(wake1Body, "FIRST_COMMENT_V1") || !strings.Contains(wake1Body, "SECOND_COMMENT_V1") {
		t.Fatalf("wake1 body missing folded event 2: %q", wake1Body)
	}

	// Updating the instruction bumps the revision; the next same-key event MUST
	// start a new Run 2 and a new quiet wake rather than folding into Run 1.
	newInstr := "TRACKED_PROMPT_V2"
	updated, err := svc.Update(ctx, reminder.AgentCaller(anotherMeAuth), routineID, "r3-ti-upd-"+suffix, requestHash("r3-ti-upd-"+suffix), reminder.UpdateInput{
		ExpectedRevision: created.Value.Revision,
		Instruction:      &newInstr,
	})
	if err != nil || updated.Value.Revision != created.Value.Revision+1 {
		t.Fatalf("update tracking-item listener instruction: res=%+v err=%v", updated, err)
	}

	ev3, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r3-ev3-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/tracked", Subject: "acme/tracked#1395",
		ActorKind: "human", ActorHandle: "reviewer", Text: "FIRST_COMMENT_V2",
	})
	if err != nil || len(ev3) != 1 || ev3[0].Folded || ev3[0].RunID == "" || ev3[0].RunID == run1ID {
		t.Fatalf("event 3 after instruction update expected fresh Run 2, got res=%+v err=%v", ev3, err)
	}
	run2ID := ev3[0].RunID

	// Event 4 at revision 2 folds cleanly into Run 2.
	ev4, err := svc.TriggerEventListeners(ctx, reminder.EventListenerEvent{
		TenantID: acmeTenant, OwnerActorID: "actor_acme_alice", EventID: "r3-ev4-" + suffix, Grant: grant,
		Source: "github", Event: "comment", Scope: "acme/tracked", Subject: "acme/tracked#1395",
		ActorKind: "human", ActorHandle: "reviewer", Text: "SECOND_COMMENT_V2",
	})
	if err != nil || len(ev4) != 1 || !ev4[0].Folded || ev4[0].RunID != run2ID || ev4[0].FoldedEventCount != 1 {
		t.Fatalf("event 4 at revision 2 expected fold into Run 2 (%s), got res=%+v err=%v", run2ID, ev4, err)
	}

	if n := countRows(t, env, `SELECT count(*) FROM routine_runs WHERE routine_id=$1`, routineID); n != 2 {
		t.Fatalf("routine_runs count after revision 2 = %d, want 2", n)
	}
	if n := countRows(t, env, `SELECT count(*) FROM proactive_pending_wakes WHERE fired_routine_id=$1 AND delivered_at IS NULL`, routineID); n != 2 {
		t.Fatalf("pending wakes count after revision 2 = %d, want 2", n)
	}
	var wake2OriginInstr, wake2Body string
	if err := pool.QueryRow(ctx, `SELECT body FROM proactive_pending_wakes WHERE routine_run_id=$1`, run1ID).Scan(&wake1Body); err != nil {
		t.Fatalf("final query wake1: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT fired_routine_instruction, body FROM proactive_pending_wakes WHERE routine_run_id=$1`, run2ID).Scan(&wake2OriginInstr, &wake2Body); err != nil {
		t.Fatalf("final query wake2: %v", err)
	}
	if strings.Contains(wake1Body, "FIRST_COMMENT_V2") || strings.Contains(wake1Body, "SECOND_COMMENT_V2") {
		t.Fatalf("revision-2 events leaked into wake1: %q", wake1Body)
	}
	if wake2OriginInstr != "TRACKED_PROMPT_V2" || !strings.Contains(wake2Body, trackingItemID) ||
		!strings.Contains(wake2Body, "TRACKED_PROMPT_V2") || !strings.Contains(wake2Body, "FIRST_COMMENT_V2") || !strings.Contains(wake2Body, "SECOND_COMMENT_V2") {
		t.Fatalf("wake2 mismatch: origin=%q body=%q", wake2OriginInstr, wake2Body)
	}
}
