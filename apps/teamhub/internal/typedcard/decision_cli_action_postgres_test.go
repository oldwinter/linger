package typedcard

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func setupIsolatedCliActionPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatalf("connect control db: %v", err)
	}
	t.Cleanup(controlPool.Close)

	var randBuf [6]byte
	if _, err := rand.Read(randBuf[:]); err != nil {
		t.Fatalf("rand db suffix: %v", err)
	}
	dbName := "cli_action_it_" + hex.EncodeToString(randBuf[:])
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
		t.Fatalf("migrate isolated cli_action db: %v", err)
	}
	pool, err := pgxpool.New(ctx, testDBURL)
	if err != nil {
		t.Fatalf("connect isolated cli_action db: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestCliActionConfirmationReplayStatusExpiryAndSecondKeyPostgres(t *testing.T) {
	pool := setupIsolatedCliActionPool(t)
	ctx := t.Context()

	tenantID := "ten_cli_act_1"
	accountID := "acc_cli_act_1"
	sponsorActorID := "act_sponsor_1"
	agentActorID := "act_agent_1"
	agentMgmtID := "agm_cli_act_1"
	roomID := "room_cli_act_1"

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	mustExec(`INSERT INTO accounts(id, email, password_hash) VALUES ($1, 'sponsor@example.test', 'hash')`, accountID)
	mustExec(`INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle) VALUES
		($1, $2, 'human', 'Alice', $3, NULL),
		($4, $2, 'agent', 'AnotherMe', NULL, 'anotherme_cli')`,
		sponsorActorID, tenantID, accountID, agentActorID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id, tenant_id, agent_management_id, status, instructions, runtime_model,
		created_by_actor_id, agent_type, represented_human_actor_id, user_artifact_owner_actor_id,
		computer_id, local_runtime_type, workspace_grant_id
	) VALUES ($1, $2, $3, 'active', 'Assist', 'test-model', $4, 'anotherme', $4, $4, 'comp_1', 'codex', 'grant_1')`,
		agentActorID, tenantID, agentMgmtID, sponsorActorID)
	mustExec(`INSERT INTO rooms(id, tenant_id, name, created_by_actor_id) VALUES ($1, $2, 'Direct Chat', $3)`,
		roomID, tenantID, sponsorActorID)
	for _, actor := range []string{sponsorActorID, agentActorID} {
		mustExec(`INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
			VALUES ($1, $2, $3, 'member', $4, $5)`,
			roomID, tenantID, actor, sponsorActorID, "epoch_"+actor)
	}

	svc := New(pool)

	makeCmd := func(origin, version string) (DecisionCommand, []byte) {
		req := CliActionConfirmationRequest{
			ActionCode:           "gallery.clear",
			Domain:               "gallery",
			ExpectedStateVersion: version,
			SponsorActorID:       sponsorActorID,
			SponsorAccountID:     accountID,
			Params:               json.RawMessage(`{"tenant_id":"` + tenantID + `","origin":"` + origin + `"}`),
		}
		digest, err := ComputeCliActionDigest(req)
		if err != nil {
			t.Fatalf("ComputeCliActionDigest: %v", err)
		}
		req.ActionDigest = digest
		hash := sha256.Sum256([]byte(roomID + "\x00" + digest))
		return DecisionCommand{
			DeciderActorID: sponsorActorID,
			CliActionConfirmation: &CliActionConfirmationDecision{
				Request: req,
				View: CliActionConfirmationView{
					ActionCode:     req.ActionCode,
					Domain:         req.Domain,
					RiskLevel:      "high",
					ActionDigest:   digest,
					TargetSummary:  "Clear " + origin,
					CommandPreview: "teamhub gallery clear --origin " + origin,
					CanRemember:    false,
				},
			},
		}, hash[:]
	}

	cmdGen, hashGen := makeCmd("generated", "galv1:11111111111111111111111111111111")
	cmdAll, hashAll := makeCmd("all", "galv1:22222222222222222222222222222222")

	// 1. First create opens pending card dec_1.
	c1, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_1", hashGen, cmdGen)
	if err != nil || c1.DecisionID == "" {
		t.Fatalf("first CreateDecision: res=%+v err=%v", c1, err)
	}

	// 2. Same key + same scope while pending replays dec_1.
	c1Replay, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_1", hashGen, cmdGen)
	if err != nil || !c1Replay.Replay || c1Replay.DecisionID != c1.DecisionID {
		t.Fatalf("same-key pending replay: res=%+v err=%v", c1Replay, err)
	}

	// 3. Same key + changed scope fails with ErrIdempotencyConflict.
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_1", hashAll, cmdAll); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("changed scope same key err=%v want ErrIdempotencyConflict", err)
	}

	// 4. Second operation_id reusing already-pending card MUST reuse dec_1 AND persist op_tierc_2!
	c2Reuse, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_2", hashGen, cmdGen)
	if err != nil || !c2Reuse.Replay || c2Reuse.DecisionID != c1.DecisionID {
		t.Fatalf("second-key pending reuse: res=%+v err=%v", c2Reuse, err)
	}
	// Reusing op_tierc_2 with a different scope MUST fail with ErrIdempotencyConflict (not create a duplicate card!).
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_2", hashAll, cmdAll); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("second-key changed scope err=%v want ErrIdempotencyConflict", err)
	}

	// 5. Sponsor denies dec_1; replaying EITHER op_tierc_1 OR op_tierc_2 MUST fail with ErrConflict (never pending_confirmation).
	if _, err := svc.DecideDecision(ctx, accountID, c1.DecisionID, DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "deny",
		Comment:         "Not now",
	}); err != nil {
		t.Fatalf("DecideDecision(deny): %v", err)
	}
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_1", hashGen, cmdGen); !errors.Is(err, ErrConflict) {
		t.Fatalf("denied same-key replay op_tierc_1 err=%v want ErrConflict", err)
	}
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_2", hashGen, cmdGen); !errors.Is(err, ErrConflict) {
		t.Fatalf("denied second-key replay op_tierc_2 err=%v want ErrConflict", err)
	}

	// 6. Fresh key op_tierc_3 creates a new pending card dec_2; once expires_at elapses (even before expiry job flips status),
	// replaying op_tierc_3 MUST fail with ErrConflict (never falsely report pending_confirmation).
	c3, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_3", hashGen, cmdGen)
	if err != nil || c3.DecisionID == "" || c3.DecisionID == c1.DecisionID {
		t.Fatalf("fresh card after denial: res=%+v err=%v", c3, err)
	}
	mustExec(`UPDATE decisions SET expires_at = clock_timestamp() - interval '1 minute' WHERE id = $1`, c3.DecisionID)
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_tierc_3", hashGen, cmdGen); !errors.Is(err, ErrConflict) {
		t.Fatalf("expired card replay op_tierc_3 err=%v want ErrConflict", err)
	}

	// Verify only 2 decisions were ever created (zero duplicates).
	var totalDecisions int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM decisions WHERE tenant_id = $1`, tenantID).Scan(&totalDecisions); err != nil || totalDecisions != 2 {
		t.Fatalf("total decisions=%d err=%v want 2", totalDecisions, err)
	}

	// 7. Cross-tier operation_id conflict between Tier B *document.Service writes and Tier C gallery.clear (P2-1):
	docSvc := document.New(pool)

	// (a) Tier B restore-all commits op_cross_pg_1 -> Tier C gallery.clear with op_cross_pg_1 MUST fail ErrIdempotencyConflict.
	if _, err := docSvc.RestoreAllAgentGallery(ctx, document.RestoreAllAgentGalleryInput{
		AccountID:   accountID,
		TenantID:    tenantID,
		OperationID: "op_cross_pg_1",
	}); err != nil {
		t.Fatalf("Tier B RestoreAllAgentGallery(op_cross_pg_1): %v", err)
	}
	cmdCross1, hashCross1 := makeCmd("generated", "galv1:33333333333333333333333333333333")
	sharedKey1 := idempotency.AccountKey(accountID, document.GalleryAgentIdempotencyOperation(tenantID), "op_cross_pg_1")
	cmdCross1.SharedIdempotencyKey = &sharedKey1
	if _, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_cross_pg_1", hashCross1, cmdCross1); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("Tier C after Tier B same operation_id err=%v want ErrIdempotencyConflict", err)
	}

	// (b) Tier C gallery.clear commits op_cross_pg_2 -> Tier B restore-all with op_cross_pg_2 MUST fail document.ErrIdempotencyConflict.
	cmdCross2, hashCross2 := makeCmd("generated", "galv1:44444444444444444444444444444444")
	sharedKey2 := idempotency.AccountKey(accountID, document.GalleryAgentIdempotencyOperation(tenantID), "op_cross_pg_2")
	cmdCross2.SharedIdempotencyKey = &sharedKey2
	cCross2, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_cross_pg_2", hashCross2, cmdCross2)
	if err != nil || cCross2.DecisionID == "" {
		t.Fatalf("Tier C CreateDecision(op_cross_pg_2): res=%+v err=%v", cCross2, err)
	}
	if _, err := docSvc.RestoreAllAgentGallery(ctx, document.RestoreAllAgentGalleryInput{
		AccountID:   accountID,
		TenantID:    tenantID,
		OperationID: "op_cross_pg_2",
	}); !errors.Is(err, document.ErrIdempotencyConflict) {
		t.Fatalf("Tier B restore-all after Tier C same operation_id err=%v want document.ErrIdempotencyConflict", err)
	}

	// (c) Second operation_id op_cross_pg_3 reusing pending card cCross2 ALSO binds the shared key,
	// so Tier B restore-all with op_cross_pg_3 fails with document.ErrIdempotencyConflict.
	cmdCross3 := cmdCross2
	sharedKey3 := idempotency.AccountKey(accountID, document.GalleryAgentIdempotencyOperation(tenantID), "op_cross_pg_3")
	cmdCross3.SharedIdempotencyKey = &sharedKey3
	cCross3, err := svc.CreateDecision(ctx, roomID, agentMgmtID, "op_cross_pg_3", hashCross2, cmdCross3)
	if err != nil || !cCross3.Replay || cCross3.DecisionID != cCross2.DecisionID {
		t.Fatalf("Tier C second-key reuse(op_cross_pg_3): res=%+v err=%v", cCross3, err)
	}
	if _, err := docSvc.RestoreAllAgentGallery(ctx, document.RestoreAllAgentGalleryInput{
		AccountID:   accountID,
		TenantID:    tenantID,
		OperationID: "op_cross_pg_3",
	}); !errors.Is(err, document.ErrIdempotencyConflict) {
		t.Fatalf("Tier B restore-all after Tier C second-key reuse err=%v want document.ErrIdempotencyConflict", err)
	}
}
