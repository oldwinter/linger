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

func listR12RoomMessages(t *testing.T, pool *pgxpool.Pool, roomID string) ([]string, []string) {
	t.Helper()
	rows, err := pool.Query(t.Context(), `SELECT id, body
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

func TestSkillPublishDecisionPostgresR12AtomicPendingAndOriginalIDRollback(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}

		t.Run("R11-P1-1a_"+keyLabel+"_locked_message_cards_rolls_back_failed_pending_keeping_executing", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p11a")
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r12p11a_%03d", i), fmt.Sprintf("r12p11a-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r12_p11a_"+keyLabel, legacyKey)

			// Unmodified BASE reads staged files and pauses.
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Unbind Sponsor so executor returns failed and reconciler returns fence_status=pending.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			// Lock message_cards FOR UPDATE to force 55P03 inside finishDecision's atomic pending handoff!
			cardLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cardLockTx.Rollback(ctx) }()
			var locked int
			if err := cardLockTx.QueryRow(ctx, `SELECT 1 FROM message_cards WHERE message_id = (SELECT message_id FROM decisions WHERE id = $1) FOR UPDATE`, decID).Scan(&locked); err != nil {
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
			timeoutCards.RegisterDecisionExecutor(typedcard.DecisionKindAgentChange, typedcard.DecisionExecutor{
				Rerun: true, Run: timeoutAgents.RunAgentChangeDecision,
			})
			timeoutCards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, timeoutAgents.CleanupSkillPublishDecision)
			timeoutCards.RegisterDecisionFailureReconciler(typedcard.DecisionKindAgentChange, timeoutAgents.ReconcileCommittedSkillPublishInTx)

			_, runErr := timeoutCards.RunDecision(ctx, decID)
			var pgErr *pgconn.PgError
			if !errors.As(runErr, &pgErr) || pgErr.Code != "55P03" {
				t.Fatalf("RunDecision under locked message_cards err = %v, want SQLSTATE 55P03", runErr)
			}

			// Verify ENTIRE finishDecision rolled back: decisions MUST remain executing, NOT failed/pending!
			var dbStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id = $1`, decID).Scan(&dbStatus); err != nil {
				t.Fatal(err)
			}
			if dbStatus != "executing" {
				t.Fatalf("decision status after 55P03 rollback = %q, want executing (must NOT commit failed/pending with unoccupied originalID)", dbStatus)
			}
			if ids, _ := listR12RoomMessages(t, pool, f.roomID); len(ids) != 0 {
				t.Fatalf("Room messages after rollback = %v, want 0", ids)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("blobs after rollback = %d / 2, want 2 / 2 INTACT", rem)
			}

			// Restore Sponsor and unlock message_cards -> paused BASE uploads, commits succeeded, and hands off originalID!
			if err := cardLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, f.accountID); err != nil {
				t.Fatal(err)
			}
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatalf("BASE upload commit: %v", err)
			}
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded', finished_at = clock_timestamp(),
    result = '{"outcome":"","data":{"skill_id":"sk_base_ok","name":"demo-skill","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Skill confirmation "+decID+" (Install Skill): the sponsor approved it and TeamHub installed the Skill (skill_id sk_base_ok, version 1.0.0, binding_version 1). It becomes available on the next Run.")
			if err != nil || !published {
				t.Fatalf("BASE succeeded handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// R12 retry / sweep must produce 0 duplicates and 0 false "not applied" notices!
			if _, err := f.cards.RunDecision(ctx, decID); err != nil {
				t.Fatalf("R12 retry RunDecision: %v", err)
			}
			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[0], "installed the Skill") || strings.Contains(bodies[0], "not applied") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want strictly 1 succeeded at originalID with 0 false not-applied", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})

		t.Run("R11-P1-1b_"+keyLabel+"_atomic_failed_pending_commits_originalID_before_finishDecision_returns", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p11b")
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r12p11b_%03d", i), fmt.Sprintf("r12p11b-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r12_p11b_"+keyLabel, legacyKey)
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			// Verify inside the post-commit cleanup hook (BEFORE RunDecision returns and with ZERO
			// separate HandOffDecision tx!) that originalID is ALREADY durably committed with pending text!
			var observedOriginalInCleanup bool
			f.cards.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, func(cctx context.Context, tenantID, decisionID, status string, raw json.RawMessage) (typedcard.DecisionCleanupOutcome, error) {
				var body string
				if qErr := pool.QueryRow(cctx, `SELECT body FROM messages WHERE id = $1`, baseDecisionHandoffMessageID(decisionID)).Scan(&body); qErr != nil {
					t.Errorf("expected originalID to be committed atomically with failed/pending before cleanup hook ran: %v", qErr)
				} else if strings.Contains(body, "final confirmation is pending") {
					observedOriginalInCleanup = true
				}
				return f.agents.CleanupSkillPublishDecision(cctx, tenantID, decisionID, status, raw)
			})

			if _, err := f.cards.RunDecision(ctx, decID); !errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
				t.Fatalf("RunDecision err = %v, want ErrDecisionCleanupDeferred", err)
			}
			if !observedOriginalInCleanup {
				t.Fatal("originalID with pending text was NOT committed atomically inside finishDecision tx")
			}

			// Immediately restore Sponsor and resume paused BASE -> BASE upload commits, BASE handoff blocked by originalID!
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, f.accountID); err != nil {
				t.Fatal(err)
			}
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatalf("BASE upload commit: %v", err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE wrong not applied")
			if err != nil || published {
				t.Fatalf("BASE handoff after atomic pending = (published=%v, err=%v), want (false, nil)", published, err)
			}

			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
				t.Fatalf("reconcile sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
			}

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 2 ||
				ids[0] != baseDecisionHandoffMessageID(decID) ||
				!strings.Contains(bodies[0], "final confirmation is pending") ||
				!strings.Contains(bodies[1], "installed the Skill") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want [pending at originalID, reconciled succeeded]", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})
	}

	t.Run("R11-P1-1c_deleted_target_Room_records_room_deleted_atomically_with_zero_card_bumps", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p11c")
		for i := range defaultMaxSkillCleanupFenceAccounts {
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
				fmt.Sprintf("acc_r12p11c_%03d", i), fmt.Sprintf("r12p11c-%03d@example.test", i)); err != nil {
				t.Fatal(err)
			}
		}
		decID, _, _ := f.createApprovedSkillDecision(t, "op_r12_p11c")
		if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `UPDATE rooms SET deletion_started_at = clock_timestamp(), deletion_started_by_actor_id = $2 WHERE id = $1`, f.roomID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		var initVer int64
		if err := pool.QueryRow(ctx, `SELECT mc.version FROM decisions d JOIN message_cards mc ON mc.message_id = d.message_id WHERE d.id = $1`, decID).Scan(&initVer); err != nil {
			t.Fatal(err)
		}

		if _, err := f.cards.RunDecision(ctx, decID); !errors.Is(err, typedcard.ErrDecisionCleanupDeferred) {
			t.Fatalf("RunDecision err = %v, want ErrDecisionCleanupDeferred", err)
		}
		var afterVer int64
		var resJSON json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT mc.version, d.result FROM decisions d JOIN message_cards mc ON mc.message_id = d.message_id WHERE d.id = $1`, decID).Scan(&afterVer, &resJSON); err != nil {
			t.Fatal(err)
		}
		var resObj map[string]any
		if err := json.Unmarshal(resJSON, &resObj); err != nil {
			t.Fatal(err)
		}
		if afterVer != initVer || resObj["fence_status"] != "pending" || resObj["room_notification_skipped_reason"] != "room_deleted" {
			t.Fatalf("deleted-Room atomic pending state = (ver=%d want %d, result=%s)", afterVer, initVer, string(resJSON))
		}
	})
}

func TestSkillPublishDecisionPostgresR12DBGroundedOriginalVsFollowUpRoomHandoff(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}

		t.Run("R11-P2-1_case1_"+keyLabel+"_lost_ownership_empty_originalID_reconciled_succeeded_occupies_originalID", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p21_c1")
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r12_p21_c1_"+keyLabel, legacyKey)
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// BASE uploaded, wrote unverified failed, and exited BEFORE writing originalID (originalID empty in DB).
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '1 minute',
    result = '{"outcome":"stale base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}

			// R12 sweep reconciles failed -> succeeded AND writes directly into originalID!
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
				t.Fatalf("reconcile sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
			}

			// Paused BASE retries Room handoff (originalID) -> MUST see originalID occupied and skip!
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE duplicate succeeded")
			if err != nil || published {
				t.Fatalf("BASE retry handoff = (published=%v, err=%v), want (false, nil)", published, err)
			}

			// Even if all room notification markers are wiped, R12 retries see originalID ALREADY has
			// the exact succeeded notice -> strict NO-OP!
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'room_original_handoff_status' - 'reconciled_notice_delivered_at'
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
				t.Fatalf("retry HandOffDecision: %v", err)
			}
			if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
				t.Fatalf("retry sweep: %v", err)
			}

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[0], "installed the Skill") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want strictly 1 succeeded at originalID", ids, bodies)
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})

		t.Run("R11-P2-1_case2_"+keyLabel+"_initial_handoff_timeout_empty_originalID_confirmed_failed_and_succeeded_occupy_originalID", func(t *testing.T) {
			for _, deliverSucceeded := range []bool{false, true} {
				variant := "confirmed_failed"
				if deliverSucceeded {
					variant = "succeeded"
				}
				t.Run(variant, func(t *testing.T) {
					pool := setupIsolatedSkillPublishPool(t)
					artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
					if err != nil {
						t.Fatal(err)
					}
					f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p21_c2_"+variant)
					decID, _, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r12_p21_c2_"+keyLabel+"_"+variant, legacyKey)

					if deliverSucceeded {
						if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'succeeded', finished_at = clock_timestamp() - interval '1 minute',
    result = '{"outcome":"","reconciled_from_failed":true,"had_pending_confirmation":true,"data":{"skill_id":"sk_c2","name":"demo-skill","manifest_version":"1.0.0","binding_version":1}}'::jsonb
WHERE id = $1`, decID); err != nil {
							t.Fatal(err)
						}
					} else {
						if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '1 minute',
    result = '{"outcome":"policy conflict","fence_status":"confirmed","had_pending_confirmation":true,"staged_cleanup_completed_at":"2026-12-28T00:00:00Z"}'::jsonb
WHERE id = $1`, decID); err != nil {
							t.Fatal(err)
						}
					}

					// originalID is EMPTY in DB -> sweep MUST occupy originalID (NOT a follow-up ID)!
					fresh := typedcard.New(pool)
					fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
					if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
						t.Fatalf("sweep err = %v", err)
					}

					// BASE retries Room handoff (originalID) -> MUST be blocked by occupied originalID!
					published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "BASE duplicate "+variant)
					if err != nil || published {
						t.Fatalf("BASE retry handoff = (published=%v, err=%v), want (false, nil)", published, err)
					}

					// Clear room_notified_status (leaving atomic room_original_handoff_status provenance intact)
					// and retry -> structured provenance keeps strictly 1 message at originalID!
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

					ids, bodies := listR12RoomMessages(t, pool, f.roomID)
					wantSubstr := "but it was not applied:"
					if deliverSucceeded {
						wantSubstr = "installed the Skill"
					}
					if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[0], wantSubstr) {
						t.Fatalf("Room messages = (ids=%v bodies=%v), want strictly 1 %q at originalID", ids, bodies, wantSubstr)
					}
				})
			}
		})

		t.Run("R11-P2-1_case5_"+keyLabel+"_direct_succeeded_retry_after_wiped_markers_is_noop", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r12_p21_c5")
			decID, _, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r12_p21_c5_"+keyLabel, legacyKey)

			if _, err := f.cards.RunDecision(ctx, decID); err != nil {
				t.Fatalf("direct succeeded RunDecision: %v", err)
			}
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET result = result - 'room_notified_status' - 'room_notified_at' - 'room_original_handoff_status' - 'reconciled_notice_delivered_at'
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

			ids, bodies := listR12RoomMessages(t, pool, f.roomID)
			if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) || !strings.Contains(bodies[0], "installed the Skill") {
				t.Fatalf("Room messages = (ids=%v bodies=%v), want strictly 1 succeeded at originalID", ids, bodies)
			}
		})
	}
}
