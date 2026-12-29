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

func TestSkillPublishDecisionPostgresR8CrossSweepRoundRobinAndPartialProgress(t *testing.T) {
	ctx := t.Context()

	t.Run("R7-P2-3 10000 old empty-answer skipped rows do NOT starve row 10001 across consecutive sweeps", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		f := newPGSkillPublishFixture(t, pool, local, "r8_rr10k")

		// Seed 10,000 old failed Skill publish decisions with empty {} answers
		// (matching the exact 200*50=10,000 single-sweep cap) using set-based inserts.
		const skippedRows = 10000
		if _, err := pool.Exec(ctx, `INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments)
SELECT 'msg_rr10k_' || g::text, $1, $2, $3, 'skill confirm', '[{"type":"text","text":"skill confirm"}]'::jsonb
FROM generate_series(1, $4) AS g`, f.tenantID, f.roomID, f.agentActorID, skippedRows); err != nil {
			t.Fatalf("bulk insert messages: %v", err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO message_cards(message_id, tenant_id, room_id, decision_owner_actor_id, card_type, intent, version)
SELECT 'msg_rr10k_' || g::text, $1, $2, $3, 'personal_notice', 'decision_requested', 1
FROM generate_series(1, $4) AS g`, f.tenantID, f.roomID, f.sponsorActorID, skippedRows); err != nil {
			t.Fatalf("bulk insert message_cards: %v", err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO decisions(
	id, tenant_id, room_id, message_id, kind, requested_by_actor_id, decider_actor_id,
	status, request, view, answer, result, decided_at, decided_by_actor_id, finished_at
)
SELECT
	'decision_rr10k_' || lpad(g::text, 5, '0'),
	$1, $2, 'msg_rr10k_' || g::text, 'agent_change', $3, $4,
	'failed',
	'{"skill_publish":{"staged_files":[{"object_key":"object_0123456789abcdef0123456789abcdef"}]}}'::jsonb,
	'{"action":"skill_install","agent_name":"Nova","changes":[]}'::jsonb,
	'{}'::jsonb,
	'{"outcome":"empty answer"}'::jsonb,
	clock_timestamp() - interval '48 hours' + (g * interval '1 second'),
	$4,
	clock_timestamp() - interval '48 hours' + (g * interval '1 second')
FROM generate_series(1, $5) AS g`, f.tenantID, f.roomID, f.agentActorID, f.sponsorActorID, skippedRows); err != nil {
			t.Fatalf("bulk insert 10000 skipped decisions: %v", err)
		}

		// Row #10,001: newer valid cleanable failed decision with 2 real staged blobs!
		dec10001, refs10001, _ := f.createApprovedSkillDecision(t, "op_r8_row10001")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '5 minutes',
    result = '{"outcome":"policy conflict"}'::jsonb
WHERE id = $1`, dec10001); err != nil {
			t.Fatal(err)
		}

		// Sweep 1 (fresh service): scans rows 1..10,000, skips them, and stamps staged_cleanup_last_tried_at.
		sweep1 := typedcard.New(pool)
		sweep1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err1 := sweep1.SweepPendingSkillPublishCleanups(ctx)
		if err1 != nil || stats1.Skipped != skippedRows || stats1.Cleaned != 0 {
			t.Fatalf("sweep 1 = (%+v, %v), want ({Skipped:%d Cleaned:0}, nil)", stats1, err1, skippedRows)
		}
		var stampedCount, completedCount int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM decisions WHERE id LIKE 'decision_rr10k_%' AND coalesce(result->>'staged_cleanup_last_tried_at', '') <> ''`).Scan(&stampedCount); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM decisions WHERE id LIKE 'decision_rr10k_%' AND coalesce(result->>'staged_cleanup_completed_at', '') <> ''`).Scan(&completedCount); err != nil {
			t.Fatal(err)
		}
		if stampedCount != skippedRows || completedCount != 0 {
			t.Fatalf("after sweep 1: stamped=%d completed=%d, want (%d, 0)", stampedCount, completedCount, skippedRows)
		}
		if rem := countReadableStagedObjects(t, local, refs10001[0].ObjectKey, refs10001[1].ObjectKey); rem != 2 {
			t.Fatalf("before sweep 2 row 10001 blobs = %d / 2, want 2 / 2", rem)
		}

		// Sweep 2 on a BRAND-NEW service (simulating restart!): untouched row #10,001 sorts FIRST
		// (last_tried_at = '') and MUST be cleaned immediately (2/2 -> 0/2)!
		sweep2 := typedcard.New(pool)
		sweep2.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats2, err2 := sweep2.SweepPendingSkillPublishCleanups(ctx)
		if err2 != nil || stats2.Cleaned != 1 {
			t.Fatalf("sweep 2 = (%+v, %v), want (Cleaned=1, nil)", stats2, err2)
		}
		if rem := countReadableStagedObjects(t, local, refs10001[0].ObjectKey, refs10001[1].ObjectKey); rem != 0 {
			t.Fatalf("STARVED ROW #10001: %d / 2 blobs still remain after sweep 2", rem)
		}
		var res10001 json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, dec10001).Scan(&res10001); err != nil {
			t.Fatal(err)
		}
		if !hasStagedCleanupCompletedMarker(res10001) {
			t.Fatalf("row 10001 missing staged_cleanup_completed_at after sweep 2: %s", string(res10001))
		}
	})

	t.Run("R7-P2-4 partially referenced 1/2 decision records per-key progress so sweeps 2-5 issue 0 deletes and finish cleanly once unreferenced", func(t *testing.T) {
		pool := setupIsolatedSkillPublishPool(t)
		local, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
		if err != nil {
			t.Fatal(err)
		}
		hooked := &hookObjectStore{ObjectStore: local}
		f := newPGSkillPublishFixture(t, pool, local, "r8_partial")
		f.agents.artifacts = hooked

		decID, refs, _ := f.createApprovedSkillDecision(t, "op_r8_partial")
		if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed',
    finished_at = clock_timestamp() - interval '1 hour',
    result = '{"outcome":"policy conflict"}'::jsonb
WHERE id = $1`, decID); err != nil {
			t.Fatal(err)
		}

		// Reference ONLY key #2 (refs[1]) in document_versions so key #1 is deletable and key #2 is live.
		docID := "doc_r8_partial"
		docVerID := "docv_r8_partial_1"
		if _, err := pool.Exec(ctx, `INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
VALUES ($1, $2, 'Partial Ref Doc', 'markdown', $3, 'human', $3, 'human', 'active')`, docID, f.tenantID, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
VALUES ($1, $2, $3, 1, $4, 'markdown', 'text/markdown', $5, $6, $7, 'ordinary_upload', $8)`,
			docVerID, f.tenantID, docID, refs[1].Path, refs[1].SizeBytes, refs[1].SHA256Hex, refs[1].ObjectKey, f.sponsorActorID); err != nil {
			t.Fatal(err)
		}

		// Sweep 1: deletes ONLY refs[0] (Delete=1, Cleaned=1, Skipped=0), records staged_cleanup_deleted_keys=[refs[0]].
		sweep1 := typedcard.New(pool)
		sweep1.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats1, err1 := sweep1.SweepPendingSkillPublishCleanups(ctx)
		if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("sweep 1 = (%+v, %v), want ({Cleaned:1}, nil)", stats1, err1)
		}
		if gotDeletes := len(hooked.calls()); gotDeletes != 1 || hooked.calls()[0] != refs[0].ObjectKey {
			t.Fatalf("sweep 1 Delete calls = %v, want [%q]", hooked.calls(), refs[0].ObjectKey)
		}
		if countReadableStagedObjects(t, local, refs[0].ObjectKey) != 0 || countReadableStagedObjects(t, local, refs[1].ObjectKey) != 1 {
			t.Fatal("expected refs[0] deleted and live refs[1] intact after sweep 1")
		}
		var result1 json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&result1); err != nil {
			t.Fatal(err)
		}
		if hasStagedCleanupCompletedMarker(result1) {
			t.Fatalf("partially referenced row must NOT set staged_cleanup_completed_at: %s", string(result1))
		}
		deletedSet1 := parseStagedCleanupDeletedKeys(result1)
		if len(deletedSet1) != 1 {
			t.Fatalf("staged_cleanup_deleted_keys after sweep 1 = %v, want 1 key", deletedSet1)
		}

		// Sweeps 2..5 (each fresh service!): MUST issue 0 Delete calls and report Cleaned=0, Skipped=1!
		for round := 2; round <= 5; round++ {
			beforeDeletes := len(hooked.calls())
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			stats, err := fresh.SweepPendingSkillPublishCleanups(ctx)
			afterDeletes := len(hooked.calls())
			if err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Skipped: 1}) || afterDeletes != beforeDeletes {
				t.Fatalf("sweep %d = (stats=%+v, err=%v, newDeletes=%d), want ({Skipped:1}, nil, 0)",
					round, stats, err, afterDeletes-beforeDeletes)
			}
			if countReadableStagedObjects(t, local, refs[1].ObjectKey) != 1 {
				t.Fatalf("live refs[1] disappeared during sweep %d", round)
			}
		}

		// Release document_versions reference to refs[1] (via retention setting) -> Sweep 6 MUST
		// delete refs[1] (Delete=1, Cleaned=1) and stamp staged_cleanup_completed_at!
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
		beforeSweep6 := len(hooked.calls())
		sweep6 := typedcard.New(pool)
		sweep6.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats6, err6 := sweep6.SweepPendingSkillPublishCleanups(ctx)
		if err6 != nil || stats6 != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
			t.Fatalf("sweep 6 = (%+v, %v), want ({Cleaned:1}, nil)", stats6, err6)
		}
		newDeletes6 := hooked.calls()[beforeSweep6:]
		if len(newDeletes6) != 1 || newDeletes6[0] != refs[1].ObjectKey {
			t.Fatalf("sweep 6 new Delete calls = %v, want [%q]", newDeletes6, refs[1].ObjectKey)
		}
		if rem := countReadableStagedObjects(t, local, refs[0].ObjectKey, refs[1].ObjectKey); rem != 0 {
			t.Fatalf("after sweep 6 blobs = %d / 2, want 0 / 2", rem)
		}
		var result6 json.RawMessage
		if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&result6); err != nil {
			t.Fatal(err)
		}
		if !hasStagedCleanupCompletedMarker(result6) {
			t.Fatalf("missing staged_cleanup_completed_at after final key deleted: %s", string(result6))
		}

		// Sweep 7: completely done -> 0/0/0/0 and 0 new Delete calls!
		beforeSweep7 := len(hooked.calls())
		sweep7 := typedcard.New(pool)
		sweep7.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
		stats7, err7 := sweep7.SweepPendingSkillPublishCleanups(ctx)
		if err7 != nil || stats7 != (typedcard.SkillPublishCleanupSweepStats{}) || len(hooked.calls()) != beforeSweep7 {
			t.Fatalf("sweep 7 = (stats=%+v, err=%v, newDeletes=%d), want (zero, nil, 0)",
				stats7, err7, len(hooked.calls())-beforeSweep7)
		}
	})
}

func TestSkillPublishDecisionPostgresR8RoomAgentPendingAndCorrectionNotification(t *testing.T) {
	ctx := t.Context()

	for _, mode := range []string{"run_decision_rerun", "cleanup_sweep"} {
		t.Run("R7-P1-1 Room Agent unfenced failure sends pending-confirmation message and late BASE promotion sends 1 correction via "+mode, func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r8_room_"+mode)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r8rm_%03d", i), fmt.Sprintf("r8rm-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			decisionID, refs, publishReq := f.createApprovedSkillDecision(t, "op_r8_room_"+mode)
			capturedAccountA := f.accountID
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decisionID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Step 1: Unbind Sponsor; >128 accounts forces unfenced failed with fence_status=pending.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}
			notice1, deferErr := f.cards.RunDecision(ctx, decisionID)
			if !errors.Is(deferErr, errSkillPublishFenceIncomplete) || !errors.Is(deferErr, typedcard.ErrDecisionCleanupDeferred) {
				t.Fatalf("initial RunDecision err = %v, want ErrDecisionCleanupDeferred wrapping errSkillPublishFenceIncomplete", deferErr)
			}
			if notice1.Status != "failed_pending_confirmation" {
				t.Fatalf("notice1.Status = %q, want failed_pending_confirmation", notice1.Status)
			}
			if !strings.Contains(notice1.Text, "final confirmation is pending") || strings.Contains(notice1.Text, "but it was not applied:") {
				t.Fatalf("unfenced failure notice = %q, want pending-confirmation text", notice1.Text)
			}

			listRoomHandoffBodies := func() []string {
				t.Helper()
				rows, err := pool.Query(ctx, `SELECT body FROM messages WHERE room_id = $1 AND card_context_message_id IS NOT NULL ORDER BY created_at ASC, id ASC`, f.roomID)
				if err != nil {
					t.Fatal(err)
				}
				defer rows.Close()
				var bodies []string
				for rows.Next() {
					var b string
					if err := rows.Scan(&b); err != nil {
						t.Fatal(err)
					}
					bodies = append(bodies, b)
				}
				if err := rows.Err(); err != nil {
					t.Fatal(err)
				}
				return bodies
			}
			bodies1 := listRoomHandoffBodies()
			if len(bodies1) != 1 || !strings.Contains(bodies1[0], "final confirmation is pending") {
				t.Fatalf("Room handoff messages after unfenced failure = %v, want 1 pending-confirmation message", bodies1)
			}

			// Step 2: Sponsor rebounds and late unmodified BASE commits 1 completed replay + 1 manifest!
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = $2 WHERE id = $1`, f.sponsorActorID, capturedAccountA); err != nil {
				t.Fatal(err)
			}
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, capturedAccountA, f.tenantID, f.agentActorID, decisionID, pkg, storedFiles, nil); err != nil {
				t.Fatalf("late BASE commit err = %v", err)
			}

			// Step 3: Trigger promotion via RunDecision re-run OR SweepPendingSkillPublishCleanups!
			switch mode {
			case "run_decision_rerun":
				notice2, err := f.cards.RunDecision(ctx, decisionID)
				if err != nil {
					t.Fatalf("RunDecision re-run err = %v", err)
				}
				if notice2.Status != "succeeded" || !strings.Contains(notice2.Text, "installed the Skill") {
					t.Fatalf("reconciled notice = (%q, %q), want succeeded installed notice", notice2.Status, notice2.Text)
				}
				// Repeat RunDecision + sweep must emit 0 additional Room messages!
				if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
					t.Fatalf("repeat RunDecision err = %v", err)
				}
				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("post-rerun sweep = (%+v, %v), want (zero, nil)", stats, err)
				}
			case "cleanup_sweep":
				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				stats1, err1 := fresh.SweepPendingSkillPublishCleanups(ctx)
				if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
					t.Fatalf("sweep 1 = (%+v, %v), want ({Reconciled:1}, nil)", stats1, err1)
				}
				// Repeat sweep + RunDecision must emit 0 additional Room messages!
				stats2, err2 := fresh.SweepPendingSkillPublishCleanups(ctx)
				if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("sweep 2 = (%+v, %v), want (zero, nil)", stats2, err2)
				}
				if _, err := f.cards.RunDecision(ctx, decisionID); err != nil {
					t.Fatalf("post-sweep RunDecision err = %v", err)
				}
			}

			bodies2 := listRoomHandoffBodies()
			if len(bodies2) != 2 {
				t.Fatalf("Room handoff messages after promotion = %d (%v), want 2 (1 pending + 1 succeeded correction)", len(bodies2), bodies2)
			}
			if !strings.Contains(bodies2[1], "installed the Skill") {
				t.Fatalf("correction Room message = %q, want installed the Skill", bodies2[1])
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})
	}
}
