package agentregistry

import (
	"context"
	"crypto/sha256"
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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestSkillPublishDecisionPostgresR13LockedCardNeverBlocksPolicyExclusiveLock(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}
		t.Run("R12-P2-1_"+keyLabel+"_blocked_message_cards_never_holds_policy_shared_lock", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r13_p21_"+keyLabel)
			for i := range defaultMaxSkillCleanupFenceAccounts {
				if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
					fmt.Sprintf("acc_r13p21_%03d", i), fmt.Sprintf("r13p21-%03d@example.test", i)); err != nil {
					t.Fatal(err)
				}
			}

			// Create a second unrelated Agent + Sponsor for an unrelated UploadSkillPackage.
			otherAccountID := "acc_r13_other"
			otherSponsorID := "act_r13_other_sp"
			otherAgentID := "act_r13_other_ag"
			otherAgentMgmtID := "am_r13_other_ag"
			if _, err := pool.Exec(ctx, `INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'other-r13@example.test', 'hash')`, otherAccountID); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
($1, $2, 'human', 'Other Sponsor', $3, NULL),
($4, $2, 'agent', 'Other Agent', NULL, 'other_r13')`,
				otherSponsorID, f.tenantID, otherAccountID, otherAgentID); err != nil {
				t.Fatal(err)
			}
			if _, err := pool.Exec(ctx, `INSERT INTO agent_registrations(
	actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
	created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
	computer_id, local_runtime_type, workspace_grant_id
) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'general', NULL, $4, 'comp_1', 'codex', 'grant_1')`,
				otherAgentID, f.tenantID, otherAgentMgmtID, otherSponsorID); err != nil {
				t.Fatal(err)
			}

			decID, _, _ := f.createApprovedSkillDecisionWithKeyMode(t, "op_r13_p21_"+keyLabel, legacyKey)
			// Unbind f's Sponsor so executor returns failed and finishDecision enters reconciler path.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			// Tx A: lock message_cards FOR UPDATE and record its backend PID.
			cardLockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = cardLockTx.Rollback(ctx) }()
			var holderPID int32
			if err := cardLockTx.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&holderPID); err != nil {
				t.Fatal(err)
			}
			var lockedCard int
			if err := cardLockTx.QueryRow(ctx, `SELECT 1 FROM message_cards WHERE message_id = (SELECT message_id FROM decisions WHERE id = $1) FOR UPDATE`, decID).Scan(&lockedCard); err != nil {
				t.Fatal(err)
			}

			// Tx B: start finishDecision (via RunDecision) on a pool without short lock_timeout so it
			// blocks waiting on Tx A's message_cards lock.
			runDone := make(chan error, 1)
			go func() {
				_, runErr := f.cards.RunDecision(ctx, decID)
				runDone <- runErr
			}()

			// Wait until pg_stat_activity confirms Tx B is actively blocked by Tx A on message_cards.
			var blockedPID int32
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				err := pool.QueryRow(ctx, `SELECT pid
FROM pg_stat_activity
WHERE datname = current_database()
  AND pid <> pg_backend_pid()
  AND $1 = ANY(pg_blocking_pids(pid))
  AND query LIKE '%FROM message_cards WHERE message_id=$1 FOR UPDATE%'
LIMIT 1`, holderPID).Scan(&blockedPID)
				if err == nil && blockedPID > 0 {
					break
				}
				select {
				case earlyErr := <-runDone:
					t.Fatalf("RunDecision exited before blocking on message_cards: %v", earlyErr)
				case <-time.After(20 * time.Millisecond):
				}
			}
			if blockedPID == 0 {
				t.Fatalf("did not observe finishDecision blocked by holderPID=%d on message_cards within 5s", holderPID)
			}

			// Verify via pg_locks that blockedPID holds ZERO lock on unified-agent-skill-policy!
			var policyLocksHeld int
			if err := pool.QueryRow(ctx, `WITH key_parts AS (
	SELECT ((hashtextextended('unified-agent-skill-policy', 0) >> 32) & 4294967295)::oid AS classid,
	       (hashtextextended('unified-agent-skill-policy', 0) & 4294967295)::oid AS objid
)
SELECT count(*)
FROM pg_locks l, key_parts k
WHERE l.pid = $1
  AND l.locktype = 'advisory'
  AND l.classid = k.classid
  AND l.objid = k.objid`, blockedPID).Scan(&policyLocksHeld); err != nil {
				t.Fatal(err)
			}
			if policyLocksHeld != 0 {
				t.Fatalf("blocked finishDecision PID %d holds %d unified-agent-skill-policy lock(s) while waiting on message_cards, want 0", blockedPID, policyLocksHeld)
			}

			// Execute a REAL unrelated uploadAgentSkillPackageTx (AcquireUnifiedSkillPolicyExclusiveLock)
			// with lock_timeout = 120ms while Tx B is STILL blocked on message_cards -> MUST succeed immediately!
			cfg := pool.Config().Copy()
			cfg.AfterConnect = func(cctx context.Context, conn *pgx.Conn) error {
				_, execErr := conn.Exec(cctx, `SET lock_timeout = '120ms'`)
				return execErr
			}
			uploadPool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer uploadPool.Close()
			uploadAgents := New(uploadPool, artifacts, nil, nil, nil)

			otherSkillMD := []byte("---\nname: unrelated-r13-skill\ndescription: Unrelated skill\n---\n# Unrelated\n")
			matter, err := skill.ParsePackageFrontmatter(otherSkillMD)
			if err != nil {
				t.Fatal(err)
			}
			pkgFiles := []skill.PackageFile{
				{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: int64(len(otherSkillMD)), SHA256: sha256.Sum256(otherSkillMD), Content: otherSkillMD},
			}
			otherPkg := skill.Package{
				Frontmatter: matter,
				Name:        matter.Name,
				Description: matter.Description,
				Files:       pkgFiles,
				SizeBytes:   int64(len(otherSkillMD)),
				SHA256:      skill.CanonicalPackageDigest(pkgFiles),
			}
			stored, err := uploadAgents.storeStagedSkillPackageFiles(ctx, f.tenantID, "dec_unrelated_r13", otherPkg)
			if err != nil {
				t.Fatal(err)
			}
			res, _, uploadErr := uploadAgents.uploadAgentSkillPackageTx(
				ctx,
				SponsorSkillUploadCaller(otherAccountID),
				f.tenantID,
				otherAgentID,
				"unrelated-r13-"+keyLabel,
				otherPkg,
				stored,
				SkillPackageUploadOptions{},
			)
			if uploadErr != nil || res.Status == 0 {
				t.Fatalf("unrelated uploadAgentSkillPackageTx blocked while finishDecision waited on message_cards: res=%+v err=%v", res, uploadErr)
			}

			// Release Tx A's message_cards lock -> Tx B unblocks and commits failed/pending + originalID cleanly.
			if err := cardLockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if runErr := <-runDone; !errors.Is(runErr, typedcard.ErrDecisionCleanupDeferred) {
				t.Fatalf("unblocked RunDecision err = %v, want ErrDecisionCleanupDeferred", runErr)
			}
		})
	}
}

func TestSkillPublishDecisionPostgresR13StructuredRoomHandoffCausalityNoProse(t *testing.T) {
	ctx := t.Context()

	for _, legacyKey := range []bool{false, true} {
		keyLabel := "sks1_39char"
		if legacyKey {
			keyLabel = "legacy_base_key"
		}

		for _, tc := range []struct {
			name     string
			baseBody string
		}{
			{
				name:     "trailing_bang_instead_of_period",
				baseBody: "Skill confirmation %s (Install Skill): the sponsor approved it and TeamHub installed the Skill (skill_id sk_1, version 1.0.0, binding_version 1). It becomes available on the next Run!",
			},
			{
				name:     "completely_arbitrary_untagged_copy",
				baseBody: "Unrelated legacy BASE custom handoff wording without any matching prose!",
			},
		} {
			t.Run("R12-P2-2a_"+keyLabel+"_"+tc.name, func(t *testing.T) {
				pool := setupIsolatedSkillPublishPool(t)
				artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
				if err != nil {
					t.Fatal(err)
				}
				f := newPGSkillPublishFixture(t, pool, artifacts, "r13_p22a_"+tc.name)
				decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r13_p22a_"+keyLabel+"_"+tc.name, legacyKey)
				pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
				if err != nil {
					t.Fatal(err)
				}

				// BASE commits upload; decisions is failed with EMPTY originalID in DB.
				if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
					t.Fatal(err)
				}
				if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"stale base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
					t.Fatal(err)
				}

				// Lock rooms FOR UPDATE so Sweep 1 promotes failed -> succeeded (recording
				// room_original_handoff_absent_at_succeeded = true) while HandOffDecision times out (55P03)!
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

				// Legacy BASE now inserts an UN-TAGGED originalID row with altered punctuation / arbitrary copy!
				bodyText := tc.baseBody
				if strings.Contains(bodyText, "%s") {
					bodyText = fmt.Sprintf(bodyText, decID)
				}
				published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, bodyText)
				if err != nil || !published {
					t.Fatalf("BASE post-promotion handoff = (published=%v, err=%v), want (true, nil)", published, err)
				}

				// R13 HandOffDecision + fresh Sweep MUST structurally recognize originalID was absent at
				// succeeded promotion -> strict NO-OP (1 Room message total, 0 duplicates, ZERO prose match)!
				if _, err := f.cards.HandOffDecision(ctx, decID); err != nil {
					t.Fatalf("R13 HandOffDecision: %v", err)
				}
				fresh := typedcard.New(pool)
				fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
				if _, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil {
					t.Fatalf("R13 sweep: %v", err)
				}

				ids, _ := listR12RoomMessages(t, pool, f.roomID)
				if len(ids) != 1 || ids[0] != baseDecisionHandoffMessageID(decID) {
					t.Fatalf("Room messages = %v, want strictly 1 at originalID %q (0 duplicates regardless of prose/punctuation)", ids, baseDecisionHandoffMessageID(decID))
				}
				var resJSON json.RawMessage
				if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&resJSON); err != nil {
					t.Fatal(err)
				}
				var resObj map[string]any
				if err := json.Unmarshal(resJSON, &resObj); err != nil {
					t.Fatal(err)
				}
				if resObj["room_notified_status"] != "succeeded" || resObj["room_original_handoff_absent_at_succeeded"] != true {
					t.Fatalf("expected structured provenance in result=%s", string(resJSON))
				}
				if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
					t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
				}
			})
		}

		t.Run("R12-P2-2b_"+keyLabel+"_legacy_BASE_failed_arbitrary_copy_before_promotion_receives_1_reconciled_succeeded", func(t *testing.T) {
			pool := setupIsolatedSkillPublishPool(t)
			artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
			if err != nil {
				t.Fatal(err)
			}
			f := newPGSkillPublishFixture(t, pool, artifacts, "r13_p22b")
			decID, refs, publishReq := f.createApprovedSkillDecisionWithKeyMode(t, "op_r13_p22b_"+keyLabel, legacyKey)
			pkg, storedFiles, err := f.agents.loadVerifiedStagedSkillPackage(ctx, f.tenantID, decID, publishReq)
			if err != nil {
				t.Fatal(err)
			}

			// Legacy BASE marks failed AND writes un-tagged originalID with arbitrary non-matching text BEFORE promotion!
			if _, err := pool.Exec(ctx, `UPDATE decisions
SET status = 'failed', finished_at = clock_timestamp() - interval '2 minutes',
    result = '{"outcome":"legacy base fail"}'::jsonb
WHERE id = $1`, decID); err != nil {
				t.Fatal(err)
			}
			published, err := simulateUnmodifiedBaseRoomHandOff(ctx, pool, decID, "Legacy BASE custom arbitrary failure copy without standard prose!!!")
			if err != nil || !published {
				t.Fatalf("BASE pre-promotion failed handoff = (published=%v, err=%v), want (true, nil)", published, err)
			}

			// Late BASE upload commits -> R13 sweep promotes failed -> succeeded (stamping
			// room_original_handoff_status = "failed" structurally) and emits 1 reconciled_succeeded correction!
			if err := runUnmodifiedBaseUploadTx(ctx, f.agents, f.accountID, f.tenantID, f.agentActorID, decID, pkg, storedFiles, nil); err != nil {
				t.Fatal(err)
			}
			fresh := typedcard.New(pool)
			fresh.RegisterDecisionCleanup(typedcard.DecisionKindAgentChange, f.agents.CleanupSkillPublishDecision)
			if stats, err := fresh.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
				t.Fatalf("promotion sweep = (%+v, %v), want ({Reconciled:1}, nil)", stats, err)
			}

			// Retries emit 0 further messages!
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
			var resJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT result FROM decisions WHERE id = $1`, decID).Scan(&resJSON); err != nil {
				t.Fatal(err)
			}
			var resObj map[string]any
			if err := json.Unmarshal(resJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if resObj["room_original_handoff_status"] != "failed" || resObj["room_notified_status"] != "succeeded" {
				t.Fatalf("expected structured provenance room_original_handoff_status=failed & room_notified_status=succeeded, got %s", string(resJSON))
			}
			if rem := countReadableStagedObjects(t, artifacts, refs[0].ObjectKey, refs[1].ObjectKey); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})
	}
}
