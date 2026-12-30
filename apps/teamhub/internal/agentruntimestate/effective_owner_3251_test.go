package agentruntimestate

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

var agentRuntimeState3251Suite testdb.Suite

func TestMain(m *testing.M) { os.Exit(agentRuntimeState3251Suite.Run(m)) }

type memAuthFakeDB struct {
	humanByAccount map[string]store.Actor
	regByActor     map[string]store.GetAgentRegistrationRow
}

func (db *memAuthFakeDB) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, errors.New("unexpected Exec")
}

func (db *memAuthFakeDB) Query(context.Context, string, ...any) (pgx.Rows, error) {
	return nil, errors.New("unexpected Query")
}

func (db *memAuthFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: GetHumanActor "):
		acc := args[1].(pgtype.Text).String
		actor, ok := db.humanByAccount[acc]
		if !ok {
			return memAuthFakeRow{err: pgx.ErrNoRows}
		}
		return memAuthFakeRow{vals: []any{
			actor.ID, actor.TenantID, actor.Kind, actor.DisplayName,
			actor.AccountID, actor.Handle, actor.CreatedAt,
		}}
	case strings.Contains(sql, "-- name: GetAgentRegistration "):
		actorID := args[0].(string)
		reg, ok := db.regByActor[actorID]
		if !ok {
			return memAuthFakeRow{err: pgx.ErrNoRows}
		}
		return memAuthFakeRow{vals: []any{
			reg.ActorID, reg.TenantID, reg.AgentManagementID, reg.Status, reg.Instructions,
			reg.RuntimeModel, reg.CreatedByActorID, reg.CreatedAt, reg.UpdatedAt, reg.ComputerID,
			reg.LocalRuntimeType, reg.WorkspaceGrantID, reg.VisibilityScope, reg.Description,
			reg.ConfigurationRevision, reg.AgentType, reg.RepresentedHumanActorID,
			reg.UserArtifactOwnerActorID, reg.RuntimeReasoningEffort, reg.AvatarKey,
			reg.RuntimeConfigurationRevision, reg.AssignmentRevision, reg.FollowsAnotherMeRuntime,
			reg.ArchivedAt, reg.ArchivedByActorID, reg.HelperPurpose, reg.HelperRule,
		}}
	default:
		return memAuthFakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

type memAuthFakeRow struct {
	vals []any
	err  error
}

func (r memAuthFakeRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	if len(dest) != len(r.vals) {
		return fmt.Errorf("scan dest len=%d want %d", len(dest), len(r.vals))
	}
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = r.vals[i].(string)
		case *int64:
			*d = r.vals[i].(int64)
		case *bool:
			*d = r.vals[i].(bool)
		case *pgtype.Text:
			*d = r.vals[i].(pgtype.Text)
		case *pgtype.Timestamptz:
			*d = r.vals[i].(pgtype.Timestamptz)
		default:
			return fmt.Errorf("unsupported scan dest %T", dest[i])
		}
	}
	return nil
}

func TestResolveSponsorAgentForMemoryEffectiveOwner3251(t *testing.T) {
	t.Parallel()

	now := pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
	db := &memAuthFakeDB{
		humanByAccount: map[string]store.Actor{
			"acc_admin": {ID: "actor_admin", TenantID: "ten_1", Kind: "human", DisplayName: "Admin", AccountID: pgtype.Text{String: "acc_admin", Valid: true}, CreatedAt: now},
			"acc_alice": {ID: "actor_alice", TenantID: "ten_1", Kind: "human", DisplayName: "Alice", AccountID: pgtype.Text{String: "acc_alice", Valid: true}, CreatedAt: now},
			"acc_bob":   {ID: "actor_bob", TenantID: "ten_1", Kind: "human", DisplayName: "Bob", AccountID: pgtype.Text{String: "acc_bob", Valid: true}, CreatedAt: now},
		},
		regByActor: map[string]store.GetAgentRegistrationRow{
			// Admin-provisioned AnotherMe belonging to Alice.
			"agent_alice_am": {
				ActorID:                  "agent_alice_am",
				TenantID:                 "ten_1",
				AgentManagementID:        pgtype.Text{String: "am_alice_3251", Valid: true},
				Status:                   "active",
				AgentType:                "anotherme",
				VisibilityScope:          "sponsor",
				CreatedByActorID:         "actor_admin",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_alice", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "actor_alice", Valid: true},
			},
			// Legacy AnotherMe with NULL user_artifact_owner_actor_id falling back to represented_human_actor_id.
			"agent_alice_am_legacy": {
				ActorID:                 "agent_alice_am_legacy",
				TenantID:                "ten_1",
				AgentManagementID:       pgtype.Text{String: "am_alice_legacy_3251", Valid: true},
				Status:                  "active",
				AgentType:               "anotherme",
				VisibilityScope:         "sponsor",
				CreatedByActorID:        "actor_admin",
				RepresentedHumanActorID: pgtype.Text{String: "actor_alice", Valid: true},
			},
			// Normal self-created general agent owned by Admin.
			"agent_admin_gen": {
				ActorID:           "agent_admin_gen",
				TenantID:          "ten_1",
				AgentManagementID: pgtype.Text{String: "gen_admin_3251", Valid: true},
				Status:            "active",
				AgentType:         "general",
				VisibilityScope:   "sponsor",
				CreatedByActorID:  "actor_admin",
			},
			// Malformed valid-empty user_artifact_owner_actor_id must fail closed
			// matching SQL COALESCE rather than falling through to created_by_actor_id.
			"agent_valid_empty_owner": {
				ActorID:                  "agent_valid_empty_owner",
				TenantID:                 "ten_1",
				AgentManagementID:        pgtype.Text{String: "am_valid_empty_3251", Valid: true},
				Status:                   "active",
				AgentType:                "anotherme",
				VisibilityScope:          "sponsor",
				CreatedByActorID:         "actor_admin",
				RepresentedHumanActorID:  pgtype.Text{String: "actor_alice", Valid: true},
				UserArtifactOwnerActorID: pgtype.Text{String: "", Valid: true},
			},
		},
	}
	q := store.New(db)
	ctx := t.Context()

	// Admin MUST be denied memory access to Alice's Admin-provisioned AnotherMe.
	for _, agentID := range []string{"agent_alice_am", "agent_alice_am_legacy"} {
		for _, deniedAcc := range []string{"acc_admin", "acc_bob"} {
			if _, err := resolveSponsorAgentForMemory(ctx, q, deniedAcc, "ten_1", agentID, false); !errors.Is(err, ErrMemoryForbidden) {
				t.Fatalf("resolveSponsorAgentForMemory(%s, %s) err = %v, want ErrMemoryForbidden", deniedAcc, agentID, err)
			}
		}
		target, err := resolveSponsorAgentForMemory(ctx, q, "acc_alice", "ten_1", agentID, false)
		if err != nil || target.callerActorID != "actor_alice" || target.agentActorID != agentID {
			t.Fatalf("Alice resolveSponsorAgentForMemory(%s) = %+v err=%v", agentID, target, err)
		}
	}

	// Normal Admin-owned general agent still authorizes Admin and denies Alice.
	target, err := resolveSponsorAgentForMemory(ctx, q, "acc_admin", "ten_1", "agent_admin_gen", false)
	if err != nil || target.callerActorID != "actor_admin" || target.agentManagementID != "gen_admin_3251" {
		t.Fatalf("Admin resolveSponsorAgentForMemory(agent_admin_gen) = %+v err=%v", target, err)
	}
	if _, err := resolveSponsorAgentForMemory(ctx, q, "acc_alice", "ten_1", "agent_admin_gen", false); !errors.Is(err, ErrMemoryForbidden) {
		t.Fatalf("Alice resolveSponsorAgentForMemory(agent_admin_gen) err = %v, want ErrMemoryForbidden", err)
	}
	// Valid-empty owner matches SQL COALESCE("") and denies both Admin and Alice (fail closed).
	for _, acc := range []string{"acc_admin", "acc_alice"} {
		if _, err := resolveSponsorAgentForMemory(ctx, q, acc, "ten_1", "agent_valid_empty_owner", false); !errors.Is(err, ErrMemoryForbidden) {
			t.Fatalf("%s resolveSponsorAgentForMemory(agent_valid_empty_owner) err = %v, want ErrMemoryForbidden", acc, err)
		}
	}
}

func TestMemoryManageAndInteractionAuthorityEffectiveOwnerPostgres3251(t *testing.T) {
	t.Parallel()
	pool := agentRuntimeState3251Suite.Pool(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)

	exec := func(sqlText string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
			t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
		}
	}

	const (
		tenantID = "ten_ars_3251"
		accAdmin = "acc_ars_3251_admin"
		accAlice = "acc_ars_3251_alice"
		actAdmin = "act_ars_3251_admin"
		actAlice = "act_ars_3251_alice"
		actAM    = "act_ars_3251_alice_am"
		mgmtAM   = "am_ars_3251_alice"
		actGen   = "act_ars_3251_admin_gen"
		mgmtGen  = "gen_ars_3251_admin"
		roomID   = "room_ars_3251"
		ctxAM    = "ctx_ars_3251_am"
		ctxGen   = "ctx_ars_3251_gen"
		runAM    = "run_ars_3251_am"
		runGen   = "run_ars_3251_gen"
	)

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,'ars_admin@example.com','x'),($2,'ars_alice@example.com','x')`, accAdmin, accAlice)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Admin',$4,NULL),
		($2,$3,'human','Alice',$5,NULL),
		($6,$3,'agent','Alice AM',NULL,'ars-alice-am'),
		($7,$3,'agent','Admin Gen',NULL,'ars-admin-gen')`,
		actAdmin, actAlice, tenantID, accAdmin, accAlice, actAM, actGen)
	exec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_type,status,instructions,
		created_by_actor_id,represented_human_actor_id,agent_management_id,runtime_model,
		computer_id,local_runtime_type,workspace_grant_id,visibility_scope,receives_all_messages,assignment_revision
	) VALUES (
		$1,$2,'anotherme','active','Alice AM',$3,$4,$5,'codex-default','comp_ars_alice','codex','grant_ars_alice','sponsor',true,1
	)`, actAM, tenantID, actAdmin, actAlice, mgmtAM)
	exec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_type,status,instructions,
		created_by_actor_id,agent_management_id,runtime_model,
		computer_id,local_runtime_type,workspace_grant_id,visibility_scope,assignment_revision
	) VALUES (
		$1,$2,'general','active','Admin Gen',$3,$4,'codex-default','comp_ars_admin','codex','grant_ars_admin','sponsor',1
	)`, actGen, tenantID, actAdmin, mgmtGen)
	exec(`UPDATE agent_registrations SET user_artifact_owner_actor_id=NULL WHERE actor_id=$1`, actGen)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,next_room_seq) VALUES ($1,$2,'ARS Room',$3,1)`, roomID, tenantID, actAlice)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3),($1,$2,$5,'member',$3),($1,$2,$6,'member',$3)`,
		roomID, tenantID, actAlice, actAdmin, actAM, actGen)

	for _, pair := range [][3]string{{ctxAM, actAM, mgmtAM}, {ctxGen, actGen, mgmtGen}} {
		var epochID string
		if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomID, pair[1]).Scan(&epochID); err != nil {
			t.Fatalf("epoch lookup: %v", err)
		}
		exec(`INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind)
			VALUES ($1,$2,$3,$4,'meta','active',$5,$6,'collaboration')`,
			pair[0], tenantID, pair[1], pair[2], roomID, epochID)
	}
	exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,started_at,finished_at,status_room_id) VALUES
		($1,$2,'running',NULL,$5,$5,NULL,$6),
		($3,$4,'running',NULL,$5,$5,NULL,$6)`,
		runAM, ctxAM, runGen, ctxGen, now, roomID)

	svc := New(pool)
	q := store.New(pool)

	// Surface 3 (live PG): resolveSponsorAgentForMemory denies Admin and authorizes Alice.
	if _, err := resolveSponsorAgentForMemory(ctx, q, accAdmin, tenantID, actAM, false); !errors.Is(err, ErrMemoryForbidden) {
		t.Fatalf("Admin resolveSponsorAgentForMemory(Alice AM) err = %v, want ErrMemoryForbidden", err)
	}
	target, err := resolveSponsorAgentForMemory(ctx, q, accAlice, tenantID, actAM, false)
	if err != nil || target.callerActorID != actAlice || target.agentManagementID != mgmtAM {
		t.Fatalf("Alice resolveSponsorAgentForMemory(Alice AM) = %+v err=%v", target, err)
	}
	if genTarget, err := resolveSponsorAgentForMemory(ctx, q, accAdmin, tenantID, actGen, false); err != nil || genTarget.callerActorID != actAdmin {
		t.Fatalf("Admin resolveSponsorAgentForMemory(Admin Gen) = %+v err=%v", genTarget, err)
	}

	// Surface 4 (live PG): Service.InteractionAuthority returns effective owner Alice (NOT Admin).
	amAuth, err := svc.InteractionAuthority(ctx, ctxAM, runAM)
	if err != nil {
		t.Fatalf("InteractionAuthority(Alice AM): %v", err)
	}
	if amAuth.SponsorActorID != actAlice || amAuth.RuntimeType != "codex" || !amAuth.Running {
		t.Fatalf("InteractionAuthority(Alice AM) = %+v, want SponsorActorID=%s codex running", amAuth, actAlice)
	}
	genAuth, err := svc.InteractionAuthority(ctx, ctxGen, runGen)
	if err != nil || genAuth.SponsorActorID != actAdmin || !genAuth.Running {
		t.Fatalf("InteractionAuthority(Admin Gen) = %+v err=%v, want SponsorActorID=%s", genAuth, err, actAdmin)
	}
}
