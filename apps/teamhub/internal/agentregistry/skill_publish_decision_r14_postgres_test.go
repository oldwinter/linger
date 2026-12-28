package agentregistry

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestSkillPublishDecisionPostgresR14UntaggedFailedOriginalIDNoDuplicate(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}

		t.Run("R13-P2-1_"+keyLabel+"_untagged_BASE_originalID_before_129_to_128_confirmation", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p21_before_"+keyLabel)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r14b_%03d", i), fmt.Sprintf("r14b-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			decID, refs, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p21_before_"+keyLabel, legacyKey)
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"sponsor unbound","fence_status":"pending","had_pending_confirmation":true}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}

			// Unmodified BASE inserts an untagged originalID failure BEFORE 129 -> 128 confirmation.
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Legacy BASE arbitrary pre-confirmation failure copy!")
			if err != nil || !published {
				t.Fatalf("BASE handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// Drop accounts 129 -> 128; R14 sweep confirms fence, cleans staged blobs, and catches up notices.
			if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r14b_127'`); err != nil {
				t.Fatal(err)
			}
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
				t.Fatalf("confirmation sweep = (%+v, %v), want ({Cleaned:1}, nil)", stats, err)
			}
			if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
				t.Fatalf("retry HandOffDecision: %v", err)
			}
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("retry sweep: %v", err)
			}

			ids, _ := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
				t.Fatalf("Room messages = %v, want strictly 1 at originalID %q (0 duplicate confirmed_failed)", ids, baseDecisionHandoffMessageID(decID))
			}
			var resJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&resJSON); err != nil {
				t.Fatal(err)
			}
			var resObj map[string]any
			if err := json.Unmarshal(resJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if resObj["fence_status"] != "confirmed" || resObj["room_original_handoff_status"] != "failed" || resObj["room_notified_status"] != "failed" {
				t.Fatalf("unexpected structured provenance result=%s", string(resJSON))
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
				t.Fatalf("staged blobs = %d / 2, want 0 / 2 cleaned", rem)
			}
		})

		t.Run("R13-P2-1_"+keyLabel+"_untagged_BASE_originalID_after_129_to_128_confirmation", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p21_after_"+keyLabel)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r14a_%03d", i), fmt.Sprintf("r14a-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			decID, refs, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p21_after_"+keyLabel, legacyKey)
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"sponsor unbound","fence_status":"pending","had_pending_confirmation":true}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}

			// Drop accounts 129 -> 128, but lock rooms during Sweep 1 so fence confirms and cleans blobs
			// while Room handoff hits 55P03 (leaving originalID empty).
			if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r14a_127'`); err != nil {
				t.Fatal(err)
			}
			roomLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = roomLockTx.Rollback(ctx) }()
			var locked int
			if err := roomLockTx.QueryRow(ctx, `SELECT 1 FROM rooms WHERE id = $1 FOR UPDATE`, f.roomID).Scan(&locked); err != nil {
				t.Fatal(err)
			}

			cfg := pool.Config().Copy()
			cfg.AfterConnect = func(cctx context.Context, conn *pgx.Conn) error {
				_, execErr := conn.Exec(cctx, `SET lock_timeout = '80ms'`)
				return execErr
			}
			timeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer timeoutPool.Close()
			timeoutAgents := New(timeoutPool, artifacts, nil, nil, nil)
			timeoutCards := typedcard.New(timeoutPool)
			timeoutCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, timeoutAgents.CleanupSkillPublishDecision)

			stats1, err1 := timeoutCards.SweepPendingSkillPublishCleanups(ctx)
			var pgErr *pgconn.PgError
			if !errors.As(err1, &pgErr) || pgErr.Code != "55P03" || stats1.Cleaned != 1 {
				t.Fatalf("sweep 1 under room lock = (%+v, %v), want (Cleaned=1, 55P03)", stats1, err1)
			}
			if err := roomLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}

			// Unmodified BASE now writes an untagged originalID failure AFTER 129 -> 128 confirmation.
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Legacy BASE arbitrary post-confirmation failure copy!")
			if err != nil || !published {
				t.Fatalf("BASE post-confirmation handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// R14 HandOffDecision + sweep MUST treat untagged originalID as definitive failed (0 duplicates).
			if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
				t.Fatalf("R14 HandOffDecision: %v", err)
			}
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("R14 sweep: %v", err)
			}

			ids, _ := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
				t.Fatalf("Room messages = %v, want strictly 1 at originalID %q (0 duplicate confirmed_failed)", ids, baseDecisionHandoffMessageID(decID))
			}
			var resJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&resJSON); err != nil {
				t.Fatal(err)
			}
			var resObj map[string]any
			if err := json.Unmarshal(resJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if resObj["room_original_handoff_status"] != "failed" || resObj["room_notified_status"] != "failed" {
				t.Fatalf("unexpected structured provenance result=%s", string(resJSON))
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
				t.Fatalf("staged blobs = %d / 2, want 0 / 2 cleaned", rem)
			}
		})

		t.Run("R13-P2-1_"+keyLabel+"_legacy_R11_pending_originalID_still_emits_confirmed_failed", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p21_r11_"+keyLabel)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r14r_%03d", i), fmt.Sprintf("r14r-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			decID, refs, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p21_r11_"+keyLabel, legacyKey)
			// Simulate legacy R11: originalID holds pending confirmation and result has room_notified_status=failed_pending_confirmation (no room_original_handoff_status).
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"sponsor unbound","fence_status":"pending","had_pending_confirmation":true,"room_notified_status":"failed_pending_confirmation"}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Legacy R11 pending confirmation notice at originalID")
			if err != nil || !published {
				t.Fatalf("insert R11 pending originalID = (published=%v, err=%v), want (true, nil)", published, err)
			}

			if _, err := pool.Exec(ctx, `DELETE FROM accounts WHERE id = 'acc_r14r_127'`); err != nil {
				t.Fatal(err)
			}
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
				t.Fatalf("confirmation sweep = (%+v, %v), want ({Cleaned:1}, nil)", stats, err)
			}
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("repeat sweep: %v", err)
			}

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 2 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[1], "but it was not applied:") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want [originalID R11 pending, 1 confirmed_failed]", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
				t.Fatalf("staged blobs = %d / 2, want 0 / 2 cleaned", rem)
			}
		})
	}
}

func TestSkillPublishDecisionPostgresR14LegacyReconciledTimestampProvenance(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}

		for _, withSweepMarker := range []bool{true, false} {
			markerLabel := "without_sweep_marker"
			if withSweepMarker {
				markerLabel = "with_sweep_55p03_marker"
			}
			t.Run("R13-P2-2a_"+keyLabel+"_"+markerLabel+"_legacy_R12_promotion_then_BASE_succeeded_noop", func(t *testing.T) {
				pool := setupIsolatedSkillPublishPool(t)
				artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
				if err != nil {
					t.Fatal(err)
				}
				f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p22a_"+markerLabel)
				decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p22a_"+keyLabel+"_"+markerLabel, legacyKey)
				pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
				if err != nil {
					t.Fatal(err)
				}

				if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
					t.Fatal(err)
				}
				if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"stale base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
					t.Fatal(err)
				}

				// Promote under room lock (55P03) so status becomes succeeded with originalID still empty.
				roomLockTx, err := pool.Begin(ctx)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = roomLockTx.Rollback(ctx) }()
				var locked int
				if err := roomLockTx.QueryRow(ctx, `SELECT 1 FROM rooms WHERE id = $1 FOR UPDATE`, f.roomID).Scan(&locked); err != nil {
					t.Fatal(err)
				}

				cfg := pool.Config().Copy()
				cfg.AfterConnect = func(cctx context.Context, conn *pgx.Conn) error {
					_, execErr := conn.Exec(cctx, `SET lock_timeout = '80ms'`)
					return execErr
				}
				timeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
				if err != nil {
					t.Fatal(err)
				}
				defer timeoutPool.Close()
				timeoutAgents := New(timeoutPool, artifacts, nil, nil, nil)
				timeoutCards := typedcard.New(timeoutPool)
				timeoutCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, timeoutAgents.CleanupSkillPublishDecision)

				stats1, err1 := timeoutCards.SweepPendingSkillPublishCleanups(ctx)
				var pgErr *pgconn.PgError
				if !errors.As(err1, &pgErr) || pgErr.Code != "55P03" || stats1.Reconciled != 1 {
					t.Fatalf("sweep 1 under room lock = (%+v, %v), want (Reconciled=1, 55P03)", stats1, err1)
				}
				if err := roomLockTx.Rollback(ctx); err != nil {
					t.Fatal(err)
				}

				// Downgrade result JSON to exact legacy R12 shape (strip R13/R14 provenance keys).
				stripSQL := `UPDATE decisions
SET result = result - 'room_original_handoff_absent_at_succeeded' - 'reconciled_at' - 'notice_catchup_first_tried_at' - 'room_original_handoff_status'
WHERE id = $1`
				if !withSweepMarker {
					stripSQL = `UPDATE decisions
SET result = result - 'room_original_handoff_absent_at_succeeded' - 'reconciled_at' - 'notice_catchup_first_tried_at' - 'notice_catchup_last_tried_at' - 'room_original_handoff_status'
WHERE id = $1`
				}
				if _, err := pool.Exec(ctx, stripSQL, decID); err != nil {
					t.Fatal(err)
				}

				// Unmodified BASE writes untagged originalID AFTER promotion with arbitrary non-matching prose!
				published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Arbitrary BASE post-promotion copy without standard wording!")
				if err != nil || !published {
					t.Fatalf("BASE post-promotion handoff = (published=%v, err=%v), want (true, nil)", published, err)
				}

				if withSweepMarker {
					// Simulate an additional transient 55P03 catchup retry AFTER BASE wrote originalID
					// (lock message_cards so HandOffDecision fails 55P03 while markNoticeCatchupLastTriedBatch
					// succeeds on decisions) to prove notice_catchup_first_tried_at preserves the original
					// R12 sweep timestamp even when notice_catchup_last_tried_at advances past messages.created_at.
					lock2, err := pool.Begin(ctx)
					if err != nil {
						t.Fatal(err)
					}
					var locked2 int
					if err := lock2.QueryRow(ctx, `SELECT 1 FROM message_cards WHERE message_id = (SELECT message_id FROM decisions WHERE id = $1) FOR UPDATE`, decID).Scan(&locked2); err != nil {
						_ = lock2.Rollback(ctx)
						t.Fatal(err)
					}
					_, retryErr := timeoutCards.SweepPendingSkillPublishCleanups(ctx)
					if err := lock2.Rollback(ctx); err != nil {
						t.Fatal(err)
					}
					if !errors.As(retryErr, &pgErr) || pgErr.Code != "55P03" {
						t.Fatalf("transient catchup retry under card lock err = %v, want 55P03", retryErr)
					}
					var firstTried, lastTried string
					if err := pool.QueryRow(ctx, `SELECT coalesce(result->>'notice_catchup_first_tried_at', ''), coalesce(result->>'notice_catchup_last_tried_at', '') FROM decisions WHERE id = $1`, decID).Scan(&firstTried, &lastTried); err != nil {
						t.Fatal(err)
					}
					if firstTried == "" || lastTried == "" || !(lastTried > firstTried) {
						t.Fatalf("expected notice_catchup_first_tried_at (%q) < notice_catchup_last_tried_at (%q) after 2nd 55P03", firstTried, lastTried)
					}
				}

				// R14 HandOffDecision + fresh sweep MUST structurally deduce originalID is post-promotion succeeded -> NO-OP!
				if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
					t.Fatalf("R14 HandOffDecision: %v", err)
				}
				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
					t.Fatalf("R14 sweep: %v", err)
				}

				ids, _ := listR12RoomMessages(t, pool, f.roomID)
				if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
					t.Fatalf("Room messages = %v, want strictly 1 at originalID %q (0 duplicate reconciled_succeeded)", ids, baseDecisionHandoffMessageID(decID))
				}
				var resJSON json.RawMessage
				if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&resJSON); err != nil {
					t.Fatal(err)
				}
				var resObj map[string]any
				if err := json.Unmarshal(resJSON, &resObj); err != nil {
					t.Fatal(err)
				}
				if resObj["room_notified_status"] != "succeeded" || resObj["room_original_handoff_status"] != "succeeded" {
					t.Fatalf("unexpected structured provenance result=%s", string(resJSON))
				}
				if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
					t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
				}
			})
		}

		t.Run("R13-P2-2b_"+keyLabel+"_legacy_BASE_failed_before_upload_without_orig_status_emits_1_reconciled_succeeded", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p22b")
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p22b_"+keyLabel, legacyKey)
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Step 1: Legacy BASE marks failed AND writes untagged originalID with arbitrary copy BEFORE upload.
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"legacy base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Arbitrary BASE pre-promotion failure copy!")
			if err != nil || !published {
				t.Fatalf("BASE pre-promotion failed handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// Step 2: Late BASE upload commits AFTER failed originalID was written.
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatal(err)
			}

			// Step 3: Simulate legacy R12 promotion directly (no room_original_handoff_status, no reconciled_at, no room_original_handoff_absent_at_succeeded).
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded',
    result = '{"outcome":"","reconciled_from_failed":true,"data":{"skill_id":"sk_r14","name":"demo-skill","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}

			// R14 sweep sees messages[originalID].created_at < command_replays.created_at -> emits strictly 1 reconciled_succeeded!
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("R14 sweep: %v", err)
			}
			if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
				t.Fatalf("retry HandOffDecision: %v", err)
			}
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("retry sweep: %v", err)
			}

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 2 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[1], "installed the Skill") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want [originalID legacy failed, 1 reconciled_succeeded]", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})

		t.Run("R13-P2-2c_"+keyLabel+"_upload_then_BASE_failed_then_R12_sweep_55p03_emits_1_reconciled_succeeded", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r14_p22c")
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r14_p22c_"+keyLabel, legacyKey)
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Step 1: Upload commits FIRST (T_replay).
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatal(err)
			}
			// Step 2: Another BASE worker marks failed and writes untagged originalID (T_fail_msg > T_replay).
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp(),
    result = '{"outcome":"late race base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Arbitrary BASE race failure copy after upload!")
			if err != nil || !published {
				t.Fatalf("BASE race failed handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// Step 3: Sweep promotes under room lock (T_sweep1 > T_fail_msg), then downgrade row to legacy R12 shape.
			roomLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = roomLockTx.Rollback(ctx) }()
			var locked int
			if err := roomLockTx.QueryRow(ctx, `SELECT 1 FROM rooms WHERE id = $1 FOR UPDATE`, f.roomID).Scan(&locked); err != nil {
				t.Fatal(err)
			}

			cfg := pool.Config().Copy()
			cfg.AfterConnect = func(cctx context.Context, conn *pgx.Conn) error {
				_, execErr := conn.Exec(cctx, `SET lock_timeout = '80ms'`)
				return execErr
			}
			timeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer timeoutPool.Close()
			timeoutAgents := New(timeoutPool, artifacts, nil, nil, nil)
			timeoutCards := typedcard.New(timeoutPool)
			timeoutCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, timeoutAgents.CleanupSkillPublishDecision)

			stats1, err1 := timeoutCards.SweepPendingSkillPublishCleanups(ctx)
			var pgErr *pgconn.PgError
			if !errors.As(err1, &pgErr) || pgErr.Code != "55P03" || stats1.Reconciled != 1 {
				t.Fatalf("sweep 1 under room lock = (%+v, %v), want (Reconciled=1, 55P03)", stats1, err1)
			}
			if err := roomLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_original_handoff_absent_at_succeeded' - 'reconciled_at' - 'notice_catchup_first_tried_at' - 'room_original_handoff_status'
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}

			// R14 sweep sees T_fail_msg < notice_catchup_last_tried_at (T_sweep1) -> emits strictly 1 reconciled_succeeded!
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("R14 sweep: %v", err)
			}
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("repeat sweep: %v", err)
			}

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 2 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[1], "installed the Skill") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want [originalID race failed, 1 reconciled_succeeded]", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})
	}
}
