package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupSentinelAppSkillPublishPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	if strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")) == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlCfg, err := testdb.ControlConfig(ctx)
	if err != nil {
		t.Fatalf("validate test control database sentinel: %v", err)
	}
	controlURL := controlCfg.ConnString()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect sentinel-verified control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "app_skill_pub_" + hex.EncodeToString(randBuf[:])
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
		t.Fatalf("create isolated test db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
	})

	testDBURL, err := testdb.WithDatabase(controlURL, dbName)
	if err != nil {
		t.Fatalf("testdb.WithDatabase(%s): %v", dbName, err)
	}
	if err := migrations.Up(ctx, testDBURL); err != nil {
		t.Fatalf("migrate isolated app skill publish db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated app skill publish db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func makeAppSkillArchive(t *testing.T, name, description, version string) []byte {
	t.Helper()
	var sb strings.Builder
	sb.WriteString("---\nname: ")
	sb.WriteString(name)
	sb.WriteString("\ndescription: ")
	sb.WriteString(description)
	sb.WriteString("\n")
	if version != "" {
		sb.WriteString("version: ")
		sb.WriteString(version)
		sb.WriteString("\n")
	}
	sb.WriteString("---\n\n# ")
	sb.WriteString(name)
	sb.WriteString("\n")
	archive, err := skill.ArchiveSkillMarkdown([]byte(sb.String()))
	if err != nil {
		t.Fatalf("ArchiveSkillMarkdown(%q): %v", name, err)
	}
	return archive
}

func TestPublishAgentSkillPackagePostgresWithExistingBindings(t *testing.T) {
	pool := setupSentinelAppSkillPublishPool(t)
	ctx := t.Context()

	artifacts, err := artifactstore.NewLocalStore(t.TempDir(), 1024*1024)
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	agentsSvc := agentregistry.New(pool, artifacts, nil, nil, logger)
	typedCardsSvc := typedcard.New(pool)
	application := &App{
		cfg:        config.Config{SkillPackageMaxArchiveBytes: 16 << 20},
		logger:     logger,
		agentAuth:  agentauth.New(pool),
		agents:     agentsSvc,
		typedCards: typedCardsSvc,
	}
	application.registerDecisionExecutors()

	tenantID := "ten_sp_http"
	sponsorAccountID := "acc_sp_http"
	sponsorActorID := "act_sp_http_human"
	agentActorID := "act_sp_http_agent"
	agentMgmtID := "agm_sp_http_agent"
	roomID := "room_sp_http_direct"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'sp-http@example.test', 'hash')`, sponsorAccountID)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Sponsor', $3, NULL),
		($4, $2, 'agent', 'Nova', NULL, 'nova_sp_http')`,
		sponsorActorID, tenantID, sponsorAccountID, agentActorID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, 'comp_1', 'codex', 'grant_1')`,
		agentActorID, tenantID, agentMgmtID, sponsorActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, direct_human_actor_id, direct_agent_actor_id)
		VALUES ($1, $2, 'Direct Chat', $3, $3, $4)`,
		roomID, tenantID, sponsorActorID, agentActorID)
	for _, actor := range []string{sponsorActorID, agentActorID} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			roomID, tenantID, actor, sponsorActorID, "epoch_sp_http_"+actor)
	}

	issued, err := agentcredential.New(pool).IssueManaged(ctx, agentMgmtID, "skill publish http regression")
	if err != nil {
		t.Fatalf("IssueManaged: %v", err)
	}

	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/api/agent/v1/skills/packages", application.publishAgentSkillPackage)

	postSkill := func(opID string, archive []byte) (int, agentCLISkillPackageConfirmationResult, string) {
		t.Helper()
		digest := sha256.Sum256(archive)
		req := httptest.NewRequest(http.MethodPost, "/api/agent/v1/skills/packages", bytes.NewReader(archive))
		req.Header.Set("Content-Type", "application/zip")
		req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
		req.Header.Set("X-TeamHub-Operation-Id", opID)
		req.Header.Set("X-Package-SHA256", hex.EncodeToString(digest[:]))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		var out agentCLISkillPackageConfirmationResult
		if rec.Code == http.StatusAccepted {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("decode 202 response for %s: %v body=%s", opID, err, rec.Body.String())
			}
		}
		return rec.Code, out, rec.Body.String()
	}

	// Control: with 0 active bindings, publishing alpha-skill returns 202 confirmation_pending at 1.0.0.
	alphaV1 := makeAppSkillArchive(t, "alpha-skill", "Initial alpha skill.", "")
	status, alphaPending, body := postSkill("op-alpha-v1", alphaV1)
	if status != http.StatusAccepted || alphaPending.Status != "confirmation_pending" || alphaPending.SkillName != "alpha-skill" || alphaPending.ManifestVersion != "1.0.0" {
		t.Fatalf("0-binding publish = (%d, %+v, %s), want 202 confirmation_pending 1.0.0", status, alphaPending, body)
	}

	// Approve and execute alpha-skill so the Agent now has 1 active row in agent_skill_bindings.
	if _, err := typedCardsSvc.DecideDecision(ctx, sponsorAccountID, alphaPending.InteractionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("approve alpha-skill: %v", err)
	}
	if _, err := typedCardsSvc.RunDecision(ctx, alphaPending.InteractionID); err != nil {
		t.Fatalf("run alpha-skill decision: %v", err)
	}
	bindings, err := agentsSvc.ListAgentSkillBindings(ctx, sponsorAccountID, tenantID, agentActorID)
	if err != nil || len(bindings.Items) != 1 || bindings.Items[0].Skill.ManifestVersion != "1.0.0" {
		t.Fatalf("bindings after alpha approval = (%+v, %v), want 1 active binding at 1.0.0", bindings, err)
	}

	// Case A: with >= 1 active binding, publishing a NEW skill (different name) returns 202 confirmation_pending at 1.0.0.
	betaV1 := makeAppSkillArchive(t, "beta-skill", "Second distinct skill.", "")
	status, betaPending, body := postSkill("op-beta-v1", betaV1)
	if status != http.StatusAccepted || betaPending.Status != "confirmation_pending" || betaPending.SkillName != "beta-skill" || betaPending.ManifestVersion != "1.0.0" || betaPending.Replayed {
		t.Fatalf("new skill with active binding = (%d, %+v, %s), want 202 confirmation_pending 1.0.0", status, betaPending, body)
	}

	// Case B: with >= 1 active binding, publishing an UPGRADE with the same name as the
	// bound skill resolves skills.name via skills.skill_id and plans version 1.0.1.
	alphaV2 := makeAppSkillArchive(t, "alpha-skill", "Updated alpha skill.", "")
	status, upgradePending, body := postSkill("op-alpha-v2", alphaV2)
	if status != http.StatusAccepted || upgradePending.Status != "confirmation_pending" || upgradePending.SkillName != "alpha-skill" || upgradePending.ManifestVersion != "1.0.1" || upgradePending.Replayed {
		t.Fatalf("same-name upgrade with active binding = (%d, %+v, %s), want 202 confirmation_pending 1.0.1", status, upgradePending, body)
	}

	if _, err := typedCardsSvc.DecideDecision(ctx, sponsorAccountID, upgradePending.InteractionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("approve alpha-skill upgrade: %v", err)
	}
	if _, err := typedCardsSvc.RunDecision(ctx, upgradePending.InteractionID); err != nil {
		t.Fatalf("run alpha-skill upgrade decision: %v", err)
	}
	upgradedBindings, err := agentsSvc.ListAgentSkillBindings(ctx, sponsorAccountID, tenantID, agentActorID)
	if err != nil || len(upgradedBindings.Items) != 1 || upgradedBindings.Items[0].Skill.ManifestVersion != "1.0.1" {
		t.Fatalf("bindings after upgrade = (%+v, %v), want 1 binding at 1.0.1", upgradedBindings, err)
	}

	// Case C: after soft-deleting the binding, publishing the same skill name starts fresh at 1.0.0.
	if err := agentsSvc.DeleteAgentSkillBinding(ctx, sponsorAccountID, tenantID, agentActorID, upgradedBindings.Items[0].Skill.SkillId, upgradedBindings.BindingVersion); err != nil {
		t.Fatalf("DeleteAgentSkillBinding: %v", err)
	}
	alphaAfterDelete := makeAppSkillArchive(t, "alpha-skill", "Reinstalled after soft delete.", "")
	status, reinstallPending, body := postSkill("op-alpha-after-delete", alphaAfterDelete)
	if status != http.StatusAccepted || reinstallPending.Status != "confirmation_pending" || reinstallPending.SkillName != "alpha-skill" || reinstallPending.ManifestVersion != "1.0.0" {
		t.Fatalf("publish after soft-deleted binding = (%d, %+v, %s), want 202 confirmation_pending 1.0.0", status, reinstallPending, body)
	}
}
