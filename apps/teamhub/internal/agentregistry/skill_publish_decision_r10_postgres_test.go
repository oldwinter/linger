package agentregistry

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func baseDecisionHandoffMessageID(decisionID string) string {
	digest := sha256.Sum256([]byte("decision-handoff:" + decisionID))
	return "message_" + hex.EncodeToString(digest[:16])
}

// simulateUnmodifiedBaseRoomHandOff executes the exact unmodified BASE
// typedcard/decisions.go:1322-1344 Room handoff logic (checking and publishing
// strictly under BASE decisionHandoffMessageID(decisionID)).
func simulateUnmodifiedBaseRoomHandOff(ctx context.Context, pool *pgxpool.Pool, decisionID, text string) (bool, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		tenantID, roomID, messageID, requestedBy, deciderID string
		roomLive                                            bool
	)
	if err := tx.QueryRow(ctx, `SELECT d.tenant_id, d.room_id, d.message_id, d.requested_by_actor_id, d.decider_actor_id,
       (r.deletion_started_at IS NULL AND r.deleted_at IS NULL)::boolean
FROM decisions d
JOIN message_cards c ON c.message_id = d.message_id
JOIN rooms r ON r.id = d.room_id
WHERE d.id = $1
FOR UPDATE OF d, c`, decisionID).Scan(&tenantID, &roomID, &messageID, &requestedBy, &deciderID, &roomLive); err != nil {
		return false, err
	}

	origID := baseDecisionHandoffMessageID(decisionID)
	var alreadyHandedOff bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM messages WHERE id = $1)`, origID).Scan(&alreadyHandedOff); err != nil {
		return false, err
	}
	if alreadyHandedOff {
		return false, tx.Commit(ctx)
	}
	queries := store.New(tx)
	if err := messagecreation.AdvanceCards(ctx, queries, tenantID, deciderID, []string{messageID}); err != nil {
		return false, err
	}
	if roomLive {
		human, err := queries.GetActor(ctx, store.GetActorParams{ID: deciderID, TenantID: tenantID})
		if err != nil {
			return false, err
		}
		agent, err := queries.GetActor(ctx, store.GetActorParams{ID: requestedBy, TenantID: tenantID})
		if err != nil {
			return false, err
		}
		handoff, err := messagecreation.CardHandoff(ctx, queries, messagecreation.Draft{
			ID: origID, TenantID: tenantID, RoomID: roomID, Author: human,
			CardContextMessageID: messageID, HumanWaiting: true,
		}, agent, " "+text)
		if err != nil {
			return false, err
		}
		if _, err := messagecreation.Publish(ctx, queries, handoff); err != nil {
			return false, err
		}
	}
	return true, tx.Commit(ctx)
}

func TestSkillPublishDecisionPostgresR10DeletedRoomNoBumpAndNoStarvation(t *testing.T) {
	ctx := t.Context()

	t.Run("R9-P2-2a deleted target Room never bumps card version across 3 sweeps and direct HandOffDecision", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_delroom_single")
		decID, _, _ := f.createApprovedSkillDecision(t, "op_r10_delroom_single")

		// Mark decision confirmed failed (already cleaned) and start deleting its Room.
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '10 minutes',
    result = '{"outcome":"policy conflict","fence_status":"confirmed","staged_cleanup_completed_at":"2026-12-28T00:00:00Z"}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE rooms SET deletion_started_at = clock_timestamp(), deletion_started_by_actor_id = $2 WHERE id = $1`, f.roomID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		var cardMsgID string
		var initialVersion int64
		if err := pool.QueryRow(ctx, `SELECT mc.message_id, mc.version
FROM decisions d
JOIN message_cards mc ON mc.message_id = d.message_id
WHERE d.id = $1`, decID).Scan(&cardMsgID, &initialVersion); err != nil {
			t.Fatal(err)
		}

		// Run 3 consecutive fresh sweeps + direct HandOffDecision -> 0 card version bumps!
		for round := 1; round <= 3; round++ {
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("sweep %d err = %v", round, err)
			}
			var gotVersion int64
			if err := pool.QueryRow(ctx, `SELECT version FROM message_cards WHERE message_id = $1`, cardMsgID).Scan(&gotVersion); err != nil {
				t.Fatal(err)
			}
			if gotVersion != initialVersion {
				t.Fatalf("sweep %d bumped deleted-room card version: got %d, want %d", round, gotVersion, initialVersion)
			}
		}
		if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
			t.Fatalf("direct HandOffDecision on deleted room err = %v", err)
		}
		var finalVersion int64
		var resJSON json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT mc.version, d.result
FROM decisions d
JOIN message_cards mc ON mc.message_id = d.message_id
WHERE d.id = $1`, decID).Scan(&finalVersion, &resJSON); err != nil {
			t.Fatal(err)
		}
		if finalVersion != initialVersion {
			t.Fatalf("direct HandOffDecision bumped deleted-room card version: got %d, want %d", finalVersion, initialVersion)
		}
		var resObj map[string]any
		if err := json.Unmarshal(resJSON, &resObj); err != nil {
			t.Fatal(err)
		}
		if resObj["room_notification_skipped_reason"] != "room_deleted" {
			t.Fatalf("expected room_notification_skipped_reason=room_deleted, got result=%s", string(resJSON))
		}
	})

	t.Run("R9-P2-2b 10000 deleted-Room rows never bump versions and never starve active Room row 10001", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_10k_starve")

		deletedRoomID := "room_r10_deleted_bulk"
		if _, err := pool.Exec(ctx, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, deletion_started_at, deletion_started_by_actor_id)
VALUES ($1, $2, 'Deleted Bulk Room', $3, clock_timestamp(), $3)`, deletedRoomID, f.tenantID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Create active Room decision #10,001 with a NEWER finished_at than all 10,000 deleted-Room rows.
		activeDecID, _, _ := f.createApprovedSkillDecision(t, "op_r10_active_10001")
		activeFinished := time.Now().UTC().Add(-time.Minute)
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded',
    finished_at = $2,
    result = '{"outcome":"","data":{"skill_id":"sk_10001","name":"active-skill","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, activeDecID, activeFinished); err != nil {
			t.Fatal(err)
		}

		// Bulk-seed 10,000 deleted-Room confirmed terminal Skill publish rows with OLDER finished_at.
		const deletedCount = 10000
		bulkStart := activeFinished.Add(-4 * time.Hour)
		if _, err := pool.Exec(ctx, `WITH gs AS (
	SELECT i,
	       'msg_r10_bulk_' || lpad(i::text, 5, '0') AS msg_id,
	       'dec_r10_bulk_' || lpad(i::text, 5, '0') AS dec_id,
	       $4::timestamptz + (i * interval '1 second') AS fin_at
	FROM generate_series(1, $5) AS i
), ins_msg AS (
	INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
	SELECT msg_id, $1, $2, $3, 'Skill confirmation', '[{"type":"text","text":"Skill confirmation"}]'::jsonb
	FROM gs
), ins_card AS (
	INSERT INTO message_cards(message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent, version)
	SELECT msg_id, $1, $2, $3, 'personal_notice', 'decision_requested', 4
	FROM gs
)
INSERT INTO decisions(
	id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id,
	status, request, view, answer, result, decided_at, decided_by_actor_id, finished_at
)
SELECT dec_id, $1, $2, msg_id, 'agent_change', $6, $3,
       'succeeded',
       '{"skill_publish":{"staged_files":[{"path":"SKILL.md","object_key":"object_bulk_dummy"}]}}'::jsonb,
       '{"action":"skill_install","name":"bulk-skill"}'::jsonb,
       '{"decision":"approve"}'::jsonb,
       '{"outcome":""}'::jsonb,
       fin_at, $3, fin_at
FROM gs`, f.tenantID, deletedRoomID, f.sponsorActorID, bulkStart, deletedCount, f.agentActorID); err != nil {
			t.Fatalf("bulk insert 10000 deleted-room rows: %v", err)
		}

		// Sweep 1 permanently excludes all 10,000 deleted-Room rows with 0 card version bumps!
		fresh1 := typedcard.New(pool)
		fresh1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if _, err := fresh1.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("sweep 1 err = %v", err)
		}

		var excludedCount int
		var bumpedCards int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM decisions WHERE room_id = $1 AND result->>'room_notification_skipped_reason' = 'room_deleted'`, deletedRoomID).Scan(&excludedCount); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM message_cards WHERE room_id = $1 AND version <> 4`, deletedRoomID).Scan(&bumpedCards); err != nil {
			t.Fatal(err)
		}
		if excludedCount != deletedCount || bumpedCards != 0 {
			t.Fatalf("after sweep 1: excluded=%d (want %d), bumpedCards=%d (want 0)", excludedCount, deletedCount, bumpedCards)
		}

		// Sweep 2 IMMEDIATELY delivers active Room row #10,001 without starvation!
		fresh2 := typedcard.New(pool)
		fresh2.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if _, err := fresh2.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("sweep 2 err = %v", err)
		}

		var activeHandoffs int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id = $1 AND card_context_message_id IS NOT NULL`, f.roomID).Scan(&activeHandoffs); err != nil {
			t.Fatal(err)
		}
		if activeHandoffs != 1 {
			t.Fatalf("active Room row #10001 handoffs after sweep 2 = %d, want 1", activeHandoffs)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM message_cards WHERE room_id = $1 AND version <> 4`, deletedRoomID).Scan(&bumpedCards); err != nil {
			t.Fatal(err)
		}
		if bumpedCards != 0 {
			t.Fatalf("deleted-Room cards bumped after sweep 2 = %d, want 0", bumpedCards)
		}
	})

	t.Run("R9-P2-2c transiently failing live Rooms stamp notice_catchup_last_tried_at and never starve active Room", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_transient_rot")

		lockedRoomID := "room_r10_locked_live"
		if _, err := pool.Exec(ctx, `INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Locked Room', $3)`,
			lockedRoomID, f.tenantID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Seed 3 older locked-Room succeeded rows + 1 newer active-Room succeeded row.
		baseFin := time.Now().UTC().Add(-time.Hour)
		lockedDecIDs := make([]string, 0, 3)
		for i := range 3 {
			msgID := fmt.Sprintf("msg_r10_lck_%d", i)
			decID := fmt.Sprintf("dec_r10_lck_%d", i)
			finAt := baseFin.Add(time.Duration(i) * time.Second)
			if _, err := pool.Exec(ctx, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
VALUES ($1, $2, $3, $4, 'Skill confirmation', '[{"type":"text","text":"Skill confirmation"}]'::jsonb)`,
				msgID, f.tenantID, lockedRoomID, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `INSERT INTO message_cards(message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent, version)
VALUES ($1, $2, $3, $4, 'personal_notice', 'decision_requested', 1)`,
				msgID, f.tenantID, lockedRoomID, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `INSERT INTO decisions(
	id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id,
	status, request, view, answer, result, decided_at, decided_by_actor_id, finished_at
) VALUES (
	$1, $2, $3, $4, 'agent_change', $5, $6, 'succeeded',
	'{"skill_publish":{"staged_files":[{"path":"SKILL.md","object_key":"object_lck_dummy"}]}}'::jsonb,
	'{"action":"skill_install","name":"lck"}'::jsonb,
	'{"decision":"approve"}'::jsonb,
	'{"outcome":"","data":{"skill_id":"sk_lck","name":"lck","manifest_version":"1.0.0","binding_version":1}}'::jsonb,
	$7, $6, $7
)`, decID, f.tenantID, lockedRoomID, msgID, f.agentActorID, f.sponsorActorID, finAt); err != nil {
				t.Fatal(err)
			}
			lockedDecIDs = append(lockedDecIDs, decID)
		}
		activeDecID, _, _ := f.createApprovedSkillDecision(t, "op_r10_act_live")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded', finished_at = $2,
    result = '{"outcome":"","data":{"skill_id":"sk_act","name":"act","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, activeDecID, baseFin.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}

		lockTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = lockTx.Rollback(ctx) }()
		if err := store.New(lockTx).AcquireAdvisoryTransactionLock(ctx, "room-membership|"+lockedRoomID); err != nil {
			t.Fatal(err)
		}

		cfg := pool.Config().Copy()
		cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
			_, err := conn.Exec(ctx, `SET lock_timeout = '40ms'`)
			return err
		}
		timeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer timeoutPool.Close()

		sweepCards := typedcard.New(timeoutPool)
		sweepCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		_, sweepErr := sweepCards.SweepPendingSkillPublishCleanups(ctx)
		var pgErr *pgconn.PgError
		if !errors.As(sweepErr, &pgErr) || pgErr.Code != "55P03" {
			t.Fatalf("sweep err = %v, want 55P03 from locked room", sweepErr)
		}

		// Every transiently deferred row MUST have notice_catchup_last_tried_at stamped,
		// AND the newer active Room MUST still be delivered!
		var stampedCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM decisions WHERE id = ANY($1::text[]) AND coalesce(result->>'notice_catchup_last_tried_at', '') <> ''`, lockedDecIDs).Scan(&stampedCount); err != nil {
			t.Fatal(err)
		}
		if stampedCount != len(lockedDecIDs) {
			t.Fatalf("stamped notice_catchup_last_tried_at count = %d, want %d", stampedCount, len(lockedDecIDs))
		}
		var activeCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id = $1 AND card_context_message_id IS NOT NULL`, f.roomID).Scan(&activeCount); err != nil {
			t.Fatal(err)
		}
		if activeCount != 1 {
			t.Fatalf("active Room handoffs = %d, want 1", activeCount)
		}
	})
}

func TestSkillPublishDecisionPostgresR10BaseRoomHandoffMessageIDCompatibility(t *testing.T) {
	ctx := t.Context()

	listRoomMessages := func(t *testing.T, pool *pgxpool.Pool, roomID string) ([]string, []string) {
		t.Helper()
		rows, err := pool.Query(ctx, `SELECT id, body
FROM messages
WHERE room_id = $1
  AND card_context_message_id IS NOT NULL
ORDER BY created_at ASC, id ASC`, roomID)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		var ids, bodies []string
		for rows.Next() {
			var id, body string
			if err := rows.Scan(&id, &body); err != nil {
				t.Fatal(err)
			}
			ids = append(ids, id)
			bodies = append(bodies, body)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return ids, bodies
	}

	t.Run("R9-P2-3_case1_BASE_pauses_then_R10_direct_succeeded_then_BASE_resumes_emits_1_Room_message", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_p23_c1")
		decID, _, _ := f.createApprovedSkillDecision(t, "op_r10_p23_c1")

		// R10 runs direct succeeded and writes Room handoff using BASE's exact originalID.
		if _, err := f.cards.RunDecision(ctx, decID); err != nil {
			t.Fatalf("R10 RunDecision: %v", err)
		}
		// Paused BASE resumes and executes BASE HandOffDecision -> MUST see originalID and skip!
		published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE duplicate succeeded")
		if err != nil || published {
			t.Fatalf("paused BASE resume = (published=%v, err=%v), want (false, nil)", published, err)
		}
		ids, _ := listRoomMessages(t, pool, f.roomID)
		if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
			t.Fatalf("Room messages = %v, want strictly 1 at BASE originalID %q", ids, baseDecisionHandoffMessageID(decID))
		}
	})

	t.Run("R9-P2-3_case2_BASE_direct_succeeded_then_R10_retry_emits_1_Room_message", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_p23_c2")
		decID, _, publishReq := f.createApprovedSkillDecision(t, "op_r10_p23_c2")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
		if err != nil {
			t.Fatal(err)
		}
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded', finished_at = clock_timestamp(),
    result = '{"outcome":"","data":{"skill_id":"sk_base","name":"c2","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE succeeded handoff")
		if err != nil || !published {
			t.Fatalf("BASE handoff = (published=%v, err=%v), want (true, nil)", published, err)
		}

		// R10 retries HandOffDecision, RunDecision, and Sweep -> strictly 1 Room message!
		if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
			t.Fatalf("R10 HandOffDecision: %v", err)
		}
		if _, err := f.cards.RunDecision(ctx, decID); err != nil {
			t.Fatalf("R10 RunDecision: %v", err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("R10 sweep: %v", err)
		}
		ids, _ := listRoomMessages(t, pool, f.roomID)
		if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
			t.Fatalf("Room messages = %v, want strictly 1 at BASE originalID %q", ids, baseDecisionHandoffMessageID(decID))
		}
	})

	t.Run("R9-P2-3_case3_R10_direct_succeeded_retry_after_cleared_marker_emits_1_Room_message", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_p23_c3")
		decID, _, _ := f.createApprovedSkillDecision(t, "op_r10_p23_c3")

		if _, err := f.cards.RunDecision(ctx, decID); err != nil {
			t.Fatalf("R10 RunDecision: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'reconciled_notice_delivered_at'
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
			t.Fatalf("retry HandOffDecision: %v", err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("retry sweep: %v", err)
		}
		ids, _ := listRoomMessages(t, pool, f.roomID)
		if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
			t.Fatalf("Room messages = %v, want strictly 1 at originalID %q", ids, baseDecisionHandoffMessageID(decID))
		}
	})

	t.Run("R9-P2-3_case4_failed_pending_confirmation_then_late_BASE_commit_then_R10_promotion_and_retry", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_p23_c4")
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r10c4_%03d", i), fmt.Sprintf("r10c4-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}
		decID, refs, publishReq := f.createApprovedSkillDecision(t, "op_r10_p23_c4")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Step 1: 129 accounts -> failed_pending_confirmation Room notice under pending status-scoped ID.
		if _, err := f.cards.RunDecision(ctx, decID); !errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
			t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred", err)
		}

		// Step 2: Sponsor rebounds & late BASE commits -> R10 sweep promotes to succeeded and posts reconciled succeeded notice.
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, f.accountID); err != nil {
			t.Fatal(err)
		}
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
			t.Fatal(err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
			t.Fatalf("promotion sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
		}

		// Step 3: Clear room_notified_status and retry -> strictly 1 pending + 1 reconciled succeeded!
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'reconciled_notice_delivered_at'
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
			t.Fatalf("retry HandOffDecision: %v", err)
		}
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("retry sweep: %v", err)
		}

		_, bodies := listRoomMessages(t, pool, f.roomID)
		if len(bodies) != 2 || !strings.Contains(bodies[0], "final confirmation is pending") || !strings.Contains(bodies[1], "installed the Skill") {
			t.Fatalf("Room messages = %v, want [pending, reconciled succeeded]", bodies)
		}
		if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
			t.Fatalf("blobs = %d / 2, want 2 / 2 INTACT", rem)
		}
	})

	t.Run("R9-P2-3_case5_legacy_BASE_failed_at_originalID_then_late_commit_then_R10_promotes_unblocked", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r10_p23_c5")
		decID, refs, publishReq := f.createApprovedSkillDecision(t, "op_r10_p23_c5")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
		if err != nil {
			t.Fatal(err)
		}

		// Legacy BASE marked failed AND occupied BASE originalID in messages!
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"legacy base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}
		published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "legacy BASE failed: not applied")
		if err != nil || !published {
			t.Fatalf("BASE failed handoff = (published=%v, err=%v), want (true, nil)", published, err)
		}

		// Late BASE commit exists -> R10 sweep promotes to succeeded and delivers reconciled
		// succeeded notice under status-scoped ID (NOT blocked by occupied originalID)!
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
			t.Fatal(err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
			t.Fatalf("promotion sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
		}

		// Retries emit 0 further messages!
		if _, err := f.cards.RunDecision(ctx, decID); err != nil {
			t.Fatalf("retry RunDecision: %v", err)
		}
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("retry sweep: %v", err)
		}

		ids, bodies := listRoomMessages(t, pool, f.roomID)
		if len(ids) != 2 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[1], "installed the Skill") {
			t.Fatalf("Room messages = (ids=%v bodies=%v), want [originalID legacy failed, status-scoped reconciled succeeded]", ids, bodies)
		}
		if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
			t.Fatalf("blobs = %d / 2, want 2 / 2 INTACT", rem)
		}
	})
}
