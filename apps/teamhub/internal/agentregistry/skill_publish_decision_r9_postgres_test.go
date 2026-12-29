package agentregistry

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestSkillPublishDecisionPostgresR9RoomHandoffIdempotencyAndPendingConfirmedFinalization(t *testing.T) {
	ctx := t.Context()

	t.Run("R8-P2-2 reconciled succeeded Room handoff uses one deterministic status-scoped message ID across retries", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r9_p22_room")
		decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_r9_p22_room")
		pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
		if err != nil {
			t.Fatal(err)
		}

		// BASE commits publication, while decision row was marked failed with ZERO prior Room handoff.
		if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil); err != nil {
			t.Fatalf("BASE commit: %v", err)
		}
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status='failed', finished_at=clock_timestamp(), result='{"outcome":"stale fail"}'::jsonb WHERE id=$1`, decisionID); err != nil {
			t.Fatal(err)
		}

		// First reconciliation + Room handoff writes under deterministic (decisionID, "succeeded") ID.
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err := fresh.SweepPendingSkillPublishCleanups(ctx)
		if err != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
			t.Fatalf("sweep 1 = (%+v, %v), want ({Reconciled:1}, nil)", stats1, err)
		}

		// Simulate crash/retry clearing room_notified_status and reconciled_notice_delivered_at
		// after the Room message already committed -> retrying HandOffDecision, RunDecision, and
		// SweepPendingSkillPublishCleanups MUST still leave strictly 1 succeeded Room message!
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'reconciled_notice_delivered_at'
WHERE id = $1`, decisionID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.cards.HandOffDecision(ctx, decisionID); err != nil {
			t.Fatalf("retry HandOffDecision: %v", err)
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("retry RunDecision: %v", err)
		}
		if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
			t.Fatalf("retry sweep: %v", err)
		}

		var msgCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id = $1 AND card_context_message_id IS NOT NULL`, f.roomID).Scan(&msgCount); err != nil {
			t.Fatal(err)
		}
		if msgCount != 1 {
			t.Fatalf("Room handoff messages after reconciled retry = %d, want strictly 1 (no duplicate under separate ID)", msgCount)
		}
		if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
			t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
		}
	})

	t.Run("R8-P2-3 Room Agent 129->128 pending-to-confirmed finalization delivers definitive not-applied confirmation once", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r9_p23_room")
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r9p23_%03d", i), fmt.Sprintf("r9p23-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}

		decisionID, refs, _ := f.createApprovedSkillDecision(t, "op_r9_p23_room")
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Step 1: 129 accounts -> unfenced failed with fence_status=pending -> Room receives pending notice.
		_, deferErr := f.cards.RunDecision(ctx, decisionID)
		if !errors.Is(deferErr, errSkillPublishFenceIncomplete) || !errors.Is(deferErr, typedcard.ErrDecisionCleanupDeferred) {
			t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred + errSkillPublishFenceIncomplete", deferErr)
		}

		listRoomHandoffs := func() []string {
			t.Helper()
			rows, err := pool.Query(ctx, `SELECT body FROM messages WHERE room_id = $1 AND card_context_message_id IS NOT NULL ORDER BY created_at ASC, id ASC`, f.roomID)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			var out []string
			for rows.Next() {
				var b string
				if err := rows.Scan(&b); err != nil {
					t.Fatal(err)
				}
				out = append(out, b)
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			return out
		}
		bodies1 := listRoomHandoffs()
		if len(bodies1) != 1 || !strings.Contains(bodies1[0], "final confirmation is pending") {
			t.Fatalf("after 129-account failure Room messages = %v, want 1 pending notice", bodies1)
		}

		// Step 2: Reduce 129 -> 128 accounts with NO late BASE publish -> sweep fences, cleans 2/2->0/2,
		// transitions fence_status pending->confirmed, and posts 1 definitive not-applied Room message!
		if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r9p23_000'`); err != nil {
			t.Fatal(err)
		}
		fresh := typedcard.New(pool)
		fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err1 := fresh.SweepPendingSkillPublishCleanups(ctx)
		if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("sweep after 129->128 = (%+v, %v), want ({Cleaned:1}, nil)", stats1, err1)
		}
		if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
			t.Fatalf("blobs after 129->128 cleanup = %d / 2, want 0 / 2", rem)
		}

		var resJSON json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decisionID).Scan(&resJSON); err != nil {
			t.Fatal(err)
		}
		var resObj map[string]any
		if err := json.Unmarshal(resJSON, &resObj); err != nil {
			t.Fatal(err)
		}
		if resObj["fence_status"] != "confirmed" || resObj["room_notified_status"] != "failed" {
			t.Fatalf("result after 129->128 finalization = %s, want fence_status=confirmed & room_notified_status=failed", string(resJSON))
		}

		bodies2 := listRoomHandoffs()
		if len(bodies2) != 2 || !strings.Contains(bodies2[1], "but it was not applied:") {
			t.Fatalf("Room messages after 129->128 finalization = %v, want [pending, confirmed not-applied]", bodies2)
		}

		// Step 3: Subsequent sweeps and RunDecision emit 0 further Room messages.
		for round := range 2 {
			st, err := fresh.SweepPendingSkillPublishCleanups(ctx)
			if err != nil || st != (typedcard.SkillPublishCleanupSweepStats{}) {
				t.Fatalf("repeat sweep %d = (%+v, %v), want (zero, nil)", round+1, st, err)
			}
		}
		if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("post-finalization RunDecision: %v", err)
		}
		if got := len(listRoomHandoffs()); got != 2 {
			t.Fatalf("Room handoff message count after repeats = %d, want 2", got)
		}
	})
}

func TestSkillPublishDecisionPostgresR9SetMembershipDeletedKeys(t *testing.T) {
	ctx := t.Context()

	t.Run("R8-P2-4 injected unrelated key in staged_cleanup_deleted_keys does not prematurely complete partial cleanup", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{ObjectStore: local}
		f := newPGSkillPublishFixture(t, pool, local, "r9_p24_set")
		f.agents.artifacts = hooked

		decID, refs, _ := f.createApprovedSkillDecision(t, "op_r9_p24_set")
		// Pre-inject an unrelated key into staged_cleanup_deleted_keys while refs[1] is live-referenced.
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '1 hour',
    result = '{"outcome":"policy conflict","staged_cleanup_deleted_keys":["object_unrelated_injected_key"]}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}

		docID := "doc_r9_p24_set"
		docVerID := "docv_r9_p24_set_1"
		if _, err := pool.Exec(ctx, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
VALUES ($1, $2, 'Set Check Doc', 'markdown', $3, 'human', $3, 'human', 'active')`, docID, f.tenantID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
VALUES ($1, $2, $3, 1, $4, 'markdown', 'text/markdown', $5, $6, $7, 'ordinary_upload', $8)`,
			docVerID, f.tenantID, docID, refs[1].Path, refs[1].SizeBytes, refs[1].SHA256Hex, refs[1].ObjectKey, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Sweep 1: deletes ONLY refs[0]. Must NOT mark staged_cleanup_completed_at despite unrelated key!
		sweep1 := typedcard.New(pool)
		sweep1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err1 := sweep1.SweepPendingSkillPublishCleanups(ctx)
		if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("sweep 1 = (%+v, %v), want ({Cleaned:1}, nil)", stats1, err1)
		}
		var res1 json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&res1); err != nil {
			t.Fatal(err)
		}
		if hasStagedCleanupCompletedMarker(res1) {
			t.Fatalf("unrelated key caused false staged_cleanup_completed_at: %s", string(res1))
		}
		if strings.Contains(string(res1), "object_unrelated_injected_key") {
			t.Fatalf("unrelated key was not sanitized from staged_cleanup_deleted_keys: %s", string(res1))
		}

		// Sweep 2 while refs[1] still referenced: 0 deletes, Skipped=1.
		before2 := len(hooked.calls())
		sweep2 := typedcard.New(pool)
		sweep2.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats2, err2 := sweep2.SweepPendingSkillPublishCleanups(ctx)
		if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{Skipped: 1}) || len(hooked.calls()) != before2 {
			t.Fatalf("sweep 2 = (%+v, %v, newDeletes=%d), want ({Skipped:1}, nil, 0)", stats2, err2, len(hooked.calls())-before2)
		}

		// Release document_versions reference -> Sweep 3 MUST delete remaining refs[1] (0/2) and mark completed!
		retTx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := retTx.Exec(ctx, `SET LOCAL teamhub.document_retention = 'on'`); err != nil {
			_ = retTx.Rollback(ctx)
			t.Fatal(err)
		}
		if _, err := retTx.Exec(ctx, `DELETE FROM document_versions WHERE id = $1`, docVerID); err != nil {
			_ = retTx.Rollback(ctx)
			t.Fatal(err)
		}
		if err := retTx.Commit(ctx); err != nil {
			t.Fatal(err)
		}

		before3 := len(hooked.calls())
		sweep3 := typedcard.New(pool)
		sweep3.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats3, err3 := sweep3.SweepPendingSkillPublishCleanups(ctx)
		if err3 != nil || stats3 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("sweep 3 = (%+v, %v), want ({Cleaned:1}, nil)", stats3, err3)
		}
		if newDeletes := hooked.calls()[before3:]; len(newDeletes) != 1 || newDeletes[0] != refs[1].ObjectKey {
			t.Fatalf("sweep 3 new deletes = %v, want [%q]", newDeletes, refs[1].ObjectKey)
		}
		if rem := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
			t.Fatalf("blobs after sweep 3 = %d / 2, want 0 / 2", rem)
		}
		var res3 json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&res3); err != nil {
			t.Fatal(err)
		}
		if !hasStagedCleanupCompletedMarker(res3) {
			t.Fatalf("expected staged_cleanup_completed_at after all staged keys deleted: %s", string(res3))
		}

		// Sweep 4: strictly 0/0/0/0 and 0 deletes.
		before4 := len(hooked.calls())
		sweep4 := typedcard.New(pool)
		sweep4.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats4, err4 := sweep4.SweepPendingSkillPublishCleanups(ctx)
		if err4 != nil || stats4 != (typedcard.SkillPublishCleanupSweepStats{}) || len(hooked.calls()) != before4 {
			t.Fatalf("sweep 4 = (%+v, %v, newDeletes=%d), want (zero, nil, 0)", stats4, err4, len(hooked.calls())-before4)
		}
	})
}
