package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type r8DelegatedSkillFixture struct {
	pool             *pgxpool.Pool
	artifacts        *artifactstore.LocalStore
	app              *App
	tenantID         string
	sponsorAccountID string
	sponsorActorID   string
	agentActorID     string
	agentMgmtID      string
	roomID           string
	taskID           string
}

func newR8DelegatedSkillFixture(t *testing.T, pool *pgxpool.Pool, extraAccounts int) *r8DelegatedSkillFixture {
	t.Helper()
	ctx := t.Context()
	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	agentsSvc := agentregistry.New(pool, artifacts, nil, nil, logger)
	typedCardsSvc := typedcard.New(pool)
	taskDelSvc := taskdelegation.New(pool, nil)
	application := &App{
		logger:         logger,
		agents:         agentsSvc,
		typedCards:     typedCardsSvc,
		taskDelegation: taskDelSvc,
	}
	application.registerDecisionExecutors()

	f := &r8DelegatedSkillFixture{
		pool:             pool,
		artifacts:        artifacts,
		app:              application,
		tenantID:         "ten_r8_w",
		sponsorAccountID: "acc_r8_w_sp",
		sponsorActorID:   "act_r8_w_sp",
		agentActorID:     "act_r8_w_ag",
		agentMgmtID:      "am_r8_w_ag",
		roomID:           "room_r8_w",
	}
	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'r8-w-sp@example.test', 'hash')`, f.sponsorAccountID)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Sponsor', $3, NULL),
		($4, $2, 'agent', 'Nova', NULL, 'nova_r8_w')`,
		f.sponsorActorID, f.tenantID, f.sponsorAccountID, f.agentActorID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, 'comp_1', 'codex', 'grant_1')`,
		f.agentActorID, f.tenantID, f.agentMgmtID, f.sponsorActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Origin Room', $3)`, f.roomID, f.tenantID, f.sponsorActorID)
	for _, actor := range []string{f.sponsorActorID, f.agentActorID} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			f.roomID, f.tenantID, actor, f.sponsorActorID, "epoch_r8_"+actor)
	}
	for i := range extraAccounts {
		mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
			fmt.Sprintf("acc_r8_extra_%03d", i), fmt.Sprintf("r8-extra-%03d@example.test", i))
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	queries := store.New(tx)
	sponsorActor, err := queries.GetActor(ctx, store.GetActorParams{ID: f.sponsorActorID, TenantID: f.tenantID})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	agentActor, err := queries.GetActor(ctx, store.GetActorParams{ID: f.agentActorID, TenantID: f.tenantID})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	createdTask, err := typedcard.CreateDelegatedTaskInTx(ctx, tx, queries, typedcard.DelegatedTaskInput{
		TenantID:                f.tenantID,
		OriginRoomID:            f.roomID,
		Agent:                   agentActor,
		AgentManagementID:       f.agentMgmtID,
		Coordinator:             agentActor,
		CoordinatorManagementID: f.agentMgmtID,
		Sponsor:                 sponsorActor,
		Name:                    "Install Skill R8",
		Requirement:             "Publish and verify skill package",
		SourceKey:               "task_delegation:op_r8_task_1",
	})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("CreateDelegatedTaskInTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	f.taskID = createdTask.TaskID
	return f
}

func (f *r8DelegatedSkillFixture) createApprovedDelegatedDecision(t *testing.T, opID string) (string, []typedcard.StagedSkillFileRef, string) {
	t.Helper()
	ctx := t.Context()
	skillMD := []byte("---\nname: demo-r8-skill\ndescription: R8 test skill\n---\n# Demo\n")
	helper := []byte("#!/bin/sh\necho ok\n")
	matter, err := skill.ParsePackageFrontmatter(skillMD)
	if err != nil {
		t.Fatal(err)
	}
	pkgFiles := []skill.PackageFile{
		{Path: "SKILL.md", MediaType: "text/markdown", SizeBytes: int64(len(skillMD)), SHA256: sha256.Sum256(skillMD), Content: skillMD},
		{Path: "helper.sh", MediaType: "text/plain", SizeBytes: int64(len(helper)), SHA256: sha256.Sum256(helper), Content: helper},
	}
	pkg := skill.Package{
		Frontmatter: matter,
		Name:        matter.Name,
		Description: matter.Description,
		Files:       pkgFiles,
		SizeBytes:   int64(len(skillMD) + len(helper)),
		SHA256:      skill.CanonicalPackageDigest(pkgFiles),
	}
	pkgSHA := hex.EncodeToString(pkg.SHA256[:])
	decisionID := typedcard.NewDecisionID()
	refs, err := f.app.agents.StageSkillPackageFiles(ctx, f.tenantID, decisionID, pkg)
	if err != nil {
		t.Fatalf("StageSkillPackageFiles: %v", err)
	}
	reqHash := sha256.Sum256([]byte(opID))
	createdDec, err := f.app.typedCards.CreateDecision(ctx, f.roomID, f.agentMgmtID, opID, reqHash[:], typedcard.DecisionCommand{
		DecisionID:     decisionID,
		DeciderActorID: f.sponsorActorID,
		AlterEgoTaskID: f.taskID,
		AgentChange: &typedcard.AgentChangeDecision{
			View: typedcard.AgentChangeView{
				Action:    typedcard.AgentChangeActionSkillInstall,
				AgentName: "Nova",
				Changes:   []typedcard.AgentChange{},
				SkillReview: &typedcard.AgentSkillReviewView{
					Action:             "install",
					SkillName:          pkg.Name,
					Description:        pkg.Description,
					ManifestVersion:    "1.0.0",
					Source:             "https://github.com/acme/skills/demo",
					AllowedTools:       []string{},
					AllowedToolsStatus: "none",
					PackageSHA256:      pkgSHA,
					FileCount:          len(refs),
				},
			},
			Request: typedcard.AgentChangeRequest{
				SkillPublish: &typedcard.AgentSkillPublishRequest{
					AgentManagementID: f.agentMgmtID,
					OperationID:       opID,
					Action:            "install",
					Source:            "https://github.com/acme/skills/demo",
					PackageSHA256:     pkgSHA,
					StagedFiles:       refs,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateDecision: %v", err)
	}
	if _, err := f.app.typedCards.DecideDecision(ctx, f.sponsorAccountID, createdDec.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}
	return decisionID, refs, pkgSHA
}

func (f *r8DelegatedSkillFixture) listSystemInputs(t *testing.T) []string {
	t.Helper()
	rows, err := f.pool.Query(t.Context(), `SELECT input_manifest->'public_context_message'->>'raw_message'
FROM task_input_revisions
WHERE task_id = $1 AND cause = 'system'
ORDER BY input_revision ASC`, f.taskID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var msgs []string
	for rows.Next() {
		var m string
		if err := rows.Scan(&m); err != nil {
			t.Fatal(err)
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return msgs
}

func (f *r8DelegatedSkillFixture) countSubmitEffects(t *testing.T) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(t.Context(), `SELECT count(*) FROM task_effects WHERE task_id = $1 AND operation = 'submit_agent_turn'`, f.taskID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f *r8DelegatedSkillFixture) seedCompletedBaseReplay(t *testing.T, decisionID, pkgSHA string) {
	t.Helper()
	op := "uploadAgentSkillPackage:" + f.tenantID + ":" + f.agentActorID
	key := "skill-confirm:" + decisionID
	scope := idempotency.AccountScope(f.sponsorAccountID)
	reqHash := idempotency.HashRequest(map[string]any{"package_sha256": pkgSHA})
	body := []byte(`{"binding_version":1,"skill":{"skill_id":"skill_late_base_1","manifest_version":"1.0.0"}}`)
	if _, err := f.pool.Exec(t.Context(), `INSERT INTO command_replays(scope, operation, key, request_hash, state, resource_id, response_status, response_body)
VALUES ($1, $2, $3, $4, 'completed', 'skill_late_base_1', 201, $5)`,
		scope, op, key, reqHash, body); err != nil {
		t.Fatalf("seed completed BASE replay: %v", err)
	}
}

func (f *r8DelegatedSkillFixture) countReadableBlobs(t *testing.T, refs []typedcard.StagedSkillFileRef) int {
	t.Helper()
	n := 0
	for _, ref := range refs {
		rc, err := f.artifacts.Open(t.Context(), ref.ObjectKey)
		if err == nil {
			_ = rc.Close()
			n++
		}
	}
	return n
}

func TestDecisionRunWorkerPostgresR8PendingAndCorrectionDelegatedNotice(t *testing.T) {
	ctx := t.Context()

	for _, mode := range []string{"worker_rerun", "cleanup_sweep"} {
		t.Run("R7-P1-1 delegated task gets pending notice on unfenced failure and 1 succeeded correction on promotion via "+mode, func(t *testing.T) {
			pool := setupRestartResumeHandlerPool(t)
			f := newR8DelegatedSkillFixture(t, pool, 128) // 129 accounts > 128 cap
			decisionID, refs, pkgSHA := f.createApprovedDelegatedDecision(t, "op_r8_p11_"+mode)
			baseEffects := f.countSubmitEffects(t)

			// Unbind Sponsor so execution fails terminally while >128 accounts causes unfenced deferral.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			worker := &decisionRunWorker{app: f.app}
			job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
			for attempt := 1; attempt <= 3; attempt++ {
				if err := worker.Work(ctx, job); err != nil {
					t.Fatalf("worker.Work attempt %d err = %v, want nil", attempt, err)
				}
			}

			inputs1 := f.listSystemInputs(t)
			if len(inputs1) != 1 || f.countSubmitEffects(t) != baseEffects+1 {
				t.Fatalf("after 3 unfenced worker runs: inputs=%d effectsDelta=%d, want (1, 1)", len(inputs1), f.countSubmitEffects(t)-baseEffects)
			}
			if !strings.Contains(inputs1[0], "final confirmation is pending") || strings.Contains(inputs1[0], "but it was not applied:") {
				t.Fatalf("initial unfenced delegated notice = %q, want pending-confirmation text", inputs1[0])
			}

			// Late BASE commit succeeds while decision was failed!
			f.seedCompletedBaseReplay(t, decisionID, pkgSHA)

			switch mode {
			case "worker_rerun":
				for attempt := 4; attempt <= 6; attempt++ {
					if err := worker.Work(ctx, job); err != nil {
						t.Fatalf("worker.Work reconciliation attempt %d err = %v", attempt, err)
					}
				}
				if stats, err := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx); err != nil || stats != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("post-rerun sweep = (%+v, %v), want (zero, nil)", stats, err)
				}
			case "cleanup_sweep":
				stats1, err1 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
				if err1 != nil || stats1 != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
					t.Fatalf("sweep 1 = (%+v, %v), want ({Reconciled:1}, nil)", stats1, err1)
				}
				stats2, err2 := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx)
				if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{}) {
					t.Fatalf("sweep 2 = (%+v, %v), want (zero, nil)", stats2, err2)
				}
				if err := worker.Work(ctx, job); err != nil {
					t.Fatalf("post-sweep worker.Work err = %v", err)
				}
			}

			var status string
			var resultJSON json.RawMessage
			if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id = $1`, decisionID).Scan(&status, &resultJSON); err != nil {
				t.Fatal(err)
			}
			if status != "succeeded" {
				t.Fatalf("status after reconciliation = %q, want succeeded", status)
			}
			var resObj map[string]any
			if err := json.Unmarshal(resultJSON, &resObj); err != nil {
				t.Fatal(err)
			}
			if gotNotifiedStatus, _ := resObj["delegated_notified_status"].(string); gotNotifiedStatus != "succeeded" {
				t.Fatalf("delegated_notified_status = %q, want succeeded (%s)", gotNotifiedStatus, string(resultJSON))
			}

			inputs2 := f.listSystemInputs(t)
			if len(inputs2) != 2 || f.countSubmitEffects(t) != baseEffects+2 {
				t.Fatalf("after promotion + repeats: inputs=%d effectsDelta=%d, want (2, 2)", len(inputs2), f.countSubmitEffects(t)-baseEffects)
			}
			if !strings.Contains(inputs2[1], "installed the Skill") {
				t.Fatalf("correction delegated notice = %q, want installed the Skill", inputs2[1])
			}
			if rem := f.countReadableBlobs(t, refs); rem != 2 {
				t.Fatalf("live blobs = %d / 2, want 2 / 2 INTACT", rem)
			}
		})
	}
}

func TestDecisionRunWorkerPostgresR8LegacyBaseNoticeDedup(t *testing.T) {
	ctx := t.Context()

	t.Run("R7-P2-1 legacy BASE SendSystemInput succeeded suppresses duplicate R8 SendDecisionSystemInput", func(t *testing.T) {
		pool := setupRestartResumeHandlerPool(t)
		f := newR8DelegatedSkillFixture(t, pool, 0)
		decisionID, _, _ := f.createApprovedDelegatedDecision(t, "op_r8_base_succ")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status = 'succeeded', finished_at = clock_timestamp(), result = '{"outcome":""}'::jsonb WHERE id = $1`, decisionID); err != nil {
			t.Fatal(err)
		}
		baseEffects := f.countSubmitEffects(t)

		succeededText := fmt.Sprintf("Skill confirmation %s (Install Skill): the sponsor approved it and TeamHub installed the Skill (skill_id skill_1, version 1.0.0, binding_version 1).", decisionID)

		// Unmodified BASE replica writes via legacy SendSystemInput (no command_replays row).
		if _, err := f.app.taskDelegation.SendSystemInput(ctx, f.agentMgmtID, f.taskID, succeededText); err != nil {
			t.Fatalf("legacy BASE SendSystemInput: %v", err)
		}

		// R8 retries SendDecisionSystemInput 3 times -> MUST detect legacy input, backfill command_replays, and write 0 duplicates!
		for i := range 3 {
			res, err := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, "succeeded", f.agentMgmtID, f.taskID, succeededText)
			if err != nil || !res.Replay {
				t.Fatalf("R8 SendDecisionSystemInput attempt %d = (%+v, %v), want (Replay=true, nil)", i+1, res, err)
			}
		}
		if inputs := f.listSystemInputs(t); len(inputs) != 1 {
			t.Fatalf("task_input_revisions(cause='system') = %d, want 1", len(inputs))
		}
		if got := f.countSubmitEffects(t); got != baseEffects+1 {
			t.Fatalf("submit_agent_turn effects = %d, want %d (+1)", got, baseEffects+1)
		}
	})

	t.Run("R7-P2-1 legacy BASE SendSystemInput failed suppresses duplicate R8 failed while still allowing R8 succeeded correction", func(t *testing.T) {
		pool := setupRestartResumeHandlerPool(t)
		f := newR8DelegatedSkillFixture(t, pool, 0)
		decisionID, _, _ := f.createApprovedDelegatedDecision(t, "op_r8_base_fail")
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status = 'failed', finished_at = clock_timestamp(), result = '{"outcome":"policy conflict","fence_status":"confirmed"}'::jsonb WHERE id = $1`, decisionID); err != nil {
			t.Fatal(err)
		}
		baseEffects := f.countSubmitEffects(t)

		failedText := fmt.Sprintf("Skill confirmation %s (Install Skill): the sponsor approved it, but it was not applied: policy conflict", decisionID)
		succeededText := fmt.Sprintf("Skill confirmation %s (Install Skill): the sponsor approved it and TeamHub installed the Skill (skill_id skill_1, version 1.0.0, binding_version 1).", decisionID)

		// Unmodified BASE replica writes legacy failed notice.
		if _, err := f.app.taskDelegation.SendSystemInput(ctx, f.agentMgmtID, f.taskID, failedText); err != nil {
			t.Fatalf("legacy BASE SendSystemInput(failed): %v", err)
		}

		// R8 retries failed -> suppressed (0 duplicates)!
		resFail, err := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, "failed", f.agentMgmtID, f.taskID, failedText)
		if err != nil || !resFail.Replay {
			t.Fatalf("R8 retry failed = (%+v, %v), want (Replay=true, nil)", resFail, err)
		}
		if len(f.listSystemInputs(t)) != 1 || f.countSubmitEffects(t) != baseEffects+1 {
			t.Fatalf("failed retry created duplicate: inputs=%d effectsDelta=%d", len(f.listSystemInputs(t)), f.countSubmitEffects(t)-baseEffects)
		}

		// Promote decisions.status to succeeded (as reconciliation does), then deliver succeeded correction -> MUST succeed once!
		if _, err := pool.Exec(ctx, `UPDATE decisions SET status = 'succeeded' WHERE id = $1`, decisionID); err != nil {
			t.Fatal(err)
		}

		// R8 delivers succeeded correction -> MUST succeed once (2 inputs total), then repeat is suppressed!
		resSucc1, err := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, "succeeded", f.agentMgmtID, f.taskID, succeededText)
		if err != nil || resSucc1.Replay {
			t.Fatalf("R8 succeeded correction = (%+v, %v), want (Replay=false, nil)", resSucc1, err)
		}
		resSucc2, err := f.app.taskDelegation.SendDecisionSystemInput(ctx, decisionID, "succeeded", f.agentMgmtID, f.taskID, succeededText)
		if err != nil || !resSucc2.Replay {
			t.Fatalf("R8 repeat succeeded correction = (%+v, %v), want (Replay=true, nil)", resSucc2, err)
		}
		if len(f.listSystemInputs(t)) != 2 || f.countSubmitEffects(t) != baseEffects+2 {
			t.Fatalf("after succeeded correction: inputs=%d effectsDelta=%d, want (2, 2)", len(f.listSystemInputs(t)), f.countSubmitEffects(t)-baseEffects)
		}
	})
}

func TestDecisionRunWorkerPostgresR8RiverExhaustionAutoRecovery(t *testing.T) {
	ctx := t.Context()

	for _, tc := range []struct {
		name              string
		baseCommitPublish bool
	}{
		{name: "5/5 55P03 discarded -> auto recover to failed + 0/2 blobs + 1 notice", baseCommitPublish: false},
		{name: "5/5 55P03 discarded + late BASE commit -> auto recover to succeeded + 2/2 blobs + 1 applied notice", baseCommitPublish: true},
	} {
		t.Run("R7-P2-2 "+tc.name, func(t *testing.T) {
			pool := setupRestartResumeHandlerPool(t)
			f := newR8DelegatedSkillFixture(t, pool, 0)
			decisionID, refs, pkgSHA := f.createApprovedDelegatedDecision(t, "op_r8_river")
			baseEffects := f.countSubmitEffects(t)

			// Build lock_timeout='80ms' pool matching production worker hitting real PG17 SQLSTATE 55P03.
			cfg := pool.Config().Copy()
			cfg.AfterConnect = func(ctx context.Context, conn *pgx.Conn) error {
				_, err := conn.Exec(ctx, `SET lock_timeout = '80ms'`)
				return err
			}
			lockTimeoutPool, err := pgxpool.NewWithConfig(ctx, cfg)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(lockTimeoutPool.Close)

			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			timeoutApp := &App{
				logger:         logger,
				agents:         agentregistry.New(lockTimeoutPool, f.artifacts, nil, nil, logger),
				typedCards:     typedcard.New(lockTimeoutPool),
				taskDelegation: taskdelegation.New(lockTimeoutPool, nil),
			}
			timeoutApp.registerDecisionExecutors()

			// Unbind Sponsor so executor returns failed and finishDecision tries AcquireUnifiedSkillPolicySharedLock.
			if _, err := pool.Exec(ctx, `UPDATE actors SET account_id = NULL WHERE id = $1`, f.sponsorActorID); err != nil {
				t.Fatal(err)
			}

			// Transition the real DecideDecision-enqueued river_job row to running state (finalized_at IS NULL).
			tag, err := pool.Exec(ctx, `UPDATE river_job
SET state = 'running', attempt = 1
WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID)
			if err != nil || tag.RowsAffected() != 1 {
				t.Fatalf("transition real decision.run river_job to running = (%d, %v), want (1, nil)", tag.RowsAffected(), err)
			}

			// Hold exclusive policy lock while all 5 River attempts execute and fail with SQLSTATE 55P03.
			lockTx, err := pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = lockTx.Rollback(ctx) }()
			if err := store.New(lockTx).AcquireUnifiedSkillPolicyExclusiveLock(ctx); err != nil {
				t.Fatal(err)
			}

			worker := &decisionRunWorker{app: timeoutApp}
			job := &river.Job[jobs.DecisionRunArgs]{Args: jobs.DecisionRunArgs{DecisionID: decisionID}}
			for attempt := 1; attempt <= 5; attempt++ {
				workErr := worker.Work(ctx, job)
				var pgErr *pgconn.PgError
				if !errors.As(workErr, &pgErr) || pgErr.Code != "55P03" {
					t.Fatalf("attempt %d workErr = %v, want PG SQLSTATE 55P03", attempt, workErr)
				}
			}

			// Release lock while river_job is STILL running (finalized_at IS NULL):
			// sweep MUST NOT interfere with a live in-flight River job!
			if err := lockTx.Rollback(ctx); err != nil {
				t.Fatal(err)
			}
			if statsLive, errLive := f.app.typedCards.SweepPendingSkillPublishCleanups(ctx); errLive != nil || statsLive != (typedcard.SkillPublishCleanupSweepStats{}) {
				t.Fatalf("sweep while river_job running = (%+v, %v), want (zero, nil)", statsLive, errLive)
			}
			var midStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id = $1`, decisionID).Scan(&midStatus); err != nil {
				t.Fatal(err)
			}
			if midStatus != "executing" || f.countReadableBlobs(t, refs) != 2 || len(f.listSystemInputs(t)) != 0 {
				t.Fatalf("live river_job was disturbed: status=%q blobs=%d inputs=%d", midStatus, f.countReadableBlobs(t, refs), len(f.listSystemInputs(t)))
			}

			// Optionally simulate BASE publishing while locked before River finalized as discarded.
			if tc.baseCommitPublish {
				f.seedCompletedBaseReplay(t, decisionID, pkgSHA)
			}

			// River exhausts all 5 attempts -> state='discarded', finalized_at=now().
			if _, err := pool.Exec(ctx, `UPDATE river_job
SET state = 'discarded', attempt = 5, finalized_at = now()
WHERE kind = 'decision.run' AND args->>'decision_id' = $1`, decisionID); err != nil {
				t.Fatal(err)
			}

			// Brand-new restarted App runs SweepPendingSkillPublishCleanups (ZERO manual RunDecision!):
			restartedApp := &App{
				logger:         logger,
				agents:         agentregistry.New(pool, f.artifacts, nil, nil, logger),
				typedCards:     typedcard.New(pool),
				taskDelegation: taskdelegation.New(pool, nil),
			}
			restartedApp.registerDecisionExecutors()

			stats, sweepErr := restartedApp.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if sweepErr != nil {
				t.Fatalf("SweepPendingSkillPublishCleanups err = %v", sweepErr)
			}

			var finalStatus string
			if err := pool.QueryRow(ctx, `SELECT status FROM decisions WHERE id = $1`, decisionID).Scan(&finalStatus); err != nil {
				t.Fatal(err)
			}
			inputs := f.listSystemInputs(t)
			if tc.baseCommitPublish {
				if stats != (typedcard.SkillPublishCleanupSweepStats{Reconciled: 1}) {
					t.Fatalf("sweep stats = %+v, want {Reconciled:1}", stats)
				}
				if finalStatus != "succeeded" || f.countReadableBlobs(t, refs) != 2 {
					t.Fatalf("got status=%q blobs=%d, want (succeeded, 2)", finalStatus, f.countReadableBlobs(t, refs))
				}
				if len(inputs) != 1 || !strings.Contains(inputs[0], "installed the Skill") || f.countSubmitEffects(t) != baseEffects+1 {
					t.Fatalf("applied recovery notice = (%v, effectsDelta=%d), want 1 installed notice", inputs, f.countSubmitEffects(t)-baseEffects)
				}
			} else {
				if stats != (typedcard.SkillPublishCleanupSweepStats{Cleaned: 1}) {
					t.Fatalf("sweep stats = %+v, want {Cleaned:1}", stats)
				}
				if finalStatus != "failed" || f.countReadableBlobs(t, refs) != 0 {
					t.Fatalf("got status=%q blobs=%d, want (failed, 0)", finalStatus, f.countReadableBlobs(t, refs))
				}
				if len(inputs) != 1 || f.countSubmitEffects(t) != baseEffects+1 {
					t.Fatalf("failed recovery notice = (%v, effectsDelta=%d), want 1 notice", inputs, f.countSubmitEffects(t)-baseEffects)
				}
			}

			// Consecutive sweep must be a strict 0/0/0/0 no-op with 0 extra notices!
			stats2, err2 := restartedApp.typedCards.SweepPendingSkillPublishCleanups(ctx)
			if err2 != nil || stats2 != (typedcard.SkillPublishCleanupSweepStats{}) || len(f.listSystemInputs(t)) != 1 {
				t.Fatalf("sweep 2 = (stats=%+v, err=%v, inputs=%d), want (zero, nil, 1)", stats2, err2, len(f.listSystemInputs(t)))
			}
		})
	}
}
