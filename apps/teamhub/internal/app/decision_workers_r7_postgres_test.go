package app

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestDecisionRunWorkerPostgresR7NoDuplicateDelegatedNoticeOnDeferredCleanup(t *testing.T) {
	pool := setupRestartResumeHandlerPool(t)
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

	// Seed tenant, sponsor, agent, room, and 128 additional accounts (> 128 fencing cap
	// so post-commit staged Skill cleanup defers fail-closed).
	tenantID := "ten_r7_worker"
	sponsorAccountID := "acc_r7_worker_sp"
	sponsorActorID := "act_r7_worker_sp"
	agentActorID := "act_r7_worker_ag"
	agentMgmtID := "am_r7_worker_ag"
	roomID := "room_r7_worker"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'r7-worker-sp@example.test', 'hash')`, sponsorAccountID)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Sponsor', $3, NULL),
		($4, $2, 'agent', 'Nova', NULL, 'nova_r7_worker')`,
		sponsorActorID, tenantID, sponsorAccountID, agentActorID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, 'comp_1', 'codex', 'grant_1')`,
		agentActorID, tenantID, agentMgmtID, sponsorActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Origin Room', $3)`, roomID, tenantID, sponsorActorID)
	for _, actor := range []string{sponsorActorID, agentActorID} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			roomID, tenantID, actor, sponsorActorID, "epoch_r7_"+actor)
	}
	for i := range 128 {
		mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, $2, 'hash')`,
			fmt.Sprintf("acc_r7w_extra_%03d", i), fmt.Sprintf("r7w-extra-%03d@example.test", i))
	}

	// Create a real delegated Task via typedcard.CreateDelegatedTaskInTx.
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	queries := store.New(tx)
	sponsorActor, err := queries.GetActor(ctx, store.GetActorParams{ID: sponsorActorID, TenantID: tenantID})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	agentActor, err := queries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatal(err)
	}
	createdTask, err := typedcard.CreateDelegatedTaskInTx(ctx, tx, queries, typedcard.DelegatedTaskInput{
		TenantID:                tenantID,
		OriginRoomID:            roomID,
		Agent:                   agentActor,
		AgentManagementID:       agentMgmtID,
		Coordinator:             agentActor,
		CoordinatorManagementID: agentMgmtID,
		Sponsor:                 sponsorActor,
		Name:                    "Install Skill",
		Requirement:             "Publish and verify skill package",
		SourceKey:               "task_delegation:op_r7_worker_1",
	})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("CreateDelegatedTaskInTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	taskID := createdTask.TaskID

	// Stage a real 2-file Skill package and create an approved decision linked to alter_ego_task_id = taskID.
	skillMD := []byte("---\nname: demo-worker-skill\ndescription: test\n---\n# Demo\n")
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
	decisionID := typedcard.NewDecisionID()
	refs, err := agentsSvc.StageSkillPackageFiles(ctx, tenantID, decisionID, pkg)
	if err != nil {
		t.Fatalf("StageSkillPackageFiles: %v", err)
	}
	reqHash := sha256.Sum256([]byte("op_r7_worker_dec"))
	createdDec, err := typedCardsSvc.CreateDecision(ctx, roomID, agentMgmtID, "op_r7_worker_dec", reqHash[:], typedcard.DecisionCommand{
		DecisionID:     decisionID,
		DeciderActorID: sponsorActorID,
		AlterEgoTaskID: taskID,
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
					PackageSHA256:      hex.EncodeToString(pkg.SHA256[:]),
					FileCount:          len(refs),
				},
			},
			Request: typedcard.AgentChangeRequest{
				SkillPublish: &typedcard.AgentSkillPublishRequest{
					AgentManagementID: agentMgmtID,
					OperationID:       "op_r7_worker_dec",
					Action:            "install",
					Source:            "https://github.com/acme/skills/demo",
					PackageSHA256:     hex.EncodeToString(pkg.SHA256[:]),
					StagedFiles:       refs,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateDecision: %v", err)
	}
	if _, err := typedCardsSvc.DecideDecision(ctx, sponsorAccountID, createdDec.DecisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}

	countSystemInputsAndEffects := func() (int, int) {
		t.Helper()
		var sysInputs, submitEffects int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM task_input_revisions WHERE task_id = $1 AND cause = 'system'`, taskID).Scan(&sysInputs); err != nil {
			t.Fatal(err)
		}
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM task_effects WHERE task_id = $1 AND operation = 'submit_agent_turn'`, taskID).Scan(&submitEffects); err != nil {
			t.Fatal(err)
		}
		return sysInputs, submitEffects
	}
	baseSysInputs, baseSubmitEffects := countSystemInputsAndEffects()
	if baseSysInputs != 0 {
		t.Fatalf("initial system inputs = %d, want 0", baseSysInputs)
	}

	// Unbind Sponsor so execution fails terminally while >128 accounts cause deferred cleanup.
	mustExec(`UPDATE actors SET account_id = NULL WHERE id = $1`, sponsorActorID)

	worker := &decisionRunWorker{app: application}
	job := &river.Job[jobs.DecisionRunArgs]{
		Args: jobs.DecisionRunArgs{DecisionID: decisionID},
	}

	// Attempt 1 (and repeated invocations 2..5) MUST return nil (NOT trigger River 5x retries)
	// and MUST persist strictly ONE system input + ONE submit_agent_turn effect!
	for attempt := 1; attempt <= 5; attempt++ {
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("decisionRunWorker.Work attempt %d err = %v, want nil on deferred post-commit cleanup", attempt, err)
		}
	}

	sysInputs, submitEffects := countSystemInputsAndEffects()
	if sysInputs != 1 || submitEffects != baseSubmitEffects+1 {
		t.Fatalf("after 5 worker runs: sysInputs=%d (want 1) submitEffects=%d (want %d)", sysInputs, submitEffects, baseSubmitEffects+1)
	}

	// Verify durable delegated_notified_at marker was recorded in decisions.result.
	var status string
	var resultJSON json.RawMessage
	if err := pool.QueryRow(ctx, `SELECT status, result FROM decisions WHERE id = $1`, decisionID).Scan(&status, &resultJSON); err != nil {
		t.Fatal(err)
	}
	if status != "failed" {
		t.Fatalf("decision status = %q, want failed", status)
	}
	var resultObj map[string]any
	if err := json.Unmarshal(resultJSON, &resultObj); err != nil {
		t.Fatal(err)
	}
	notifiedAt, _ := resultObj["delegated_notified_at"].(string)
	if strings.TrimSpace(notifiedAt) == "" {
		t.Fatalf("expected non-empty delegated_notified_at marker in decisions.result, got %s", string(resultJSON))
	}

	// Crash-recovery test: remove delegated_notified_at (simulating crash AFTER SendDecisionSystemInput
	// committed and BEFORE MarkDelegatedNoticeDelivered ran) and re-run worker.Work 3 more times.
	// Atomic command_replays idempotency inside SendDecisionSystemInput MUST still block any duplicate!
	mustExec(`UPDATE decisions SET result = result - 'delegated_notified_at' WHERE id = $1`, decisionID)
	for attempt := 6; attempt <= 8; attempt++ {
		if err := worker.Work(ctx, job); err != nil {
			t.Fatalf("decisionRunWorker.Work post-crash attempt %d err = %v, want nil", attempt, err)
		}
	}
	sysInputsAfterCrash, submitEffectsAfterCrash := countSystemInputsAndEffects()
	if sysInputsAfterCrash != 1 || submitEffectsAfterCrash != submitEffects {
		t.Fatalf("post-crash retries created duplicates: sysInputs=%d (want 1) submitEffects=%d (want %d)",
			sysInputsAfterCrash, submitEffectsAfterCrash, submitEffects)
	}

	// Verify 2/2 staged blobs stayed preserved fail-closed while >128 accounts exist.
	for i, ref := range refs {
		rc, openErr := artifacts.Open(ctx, ref.ObjectKey)
		if openErr != nil {
			t.Fatalf("staged blob %d (%q) unexpectedly missing during deferred cleanup: %v", i, ref.ObjectKey, openErr)
		}
		_ = rc.Close()
	}

	// Suppress unused pgtype import guard if compiler changes; verify AlterEgoTaskID column is stored.
	var storedTask pgtype.Text
	if err := pool.QueryRow(ctx, `SELECT alter_ego_task_id FROM decisions WHERE id = $1`, decisionID).Scan(&storedTask); err != nil {
		t.Fatal(err)
	}
	if storedTask.String != taskID {
		t.Fatalf("alter_ego_task_id = %q, want %q", storedTask.String, taskID)
	}
}
