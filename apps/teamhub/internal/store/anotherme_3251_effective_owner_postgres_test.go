package store_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type anotherMe3251Fixture struct {
	tenantID          string
	accAdmin          string
	accAlice          string
	accBob            string
	actAdmin          string
	actAlice          string
	actBob            string
	compAdmin         string
	compAlice         string
	grantAdmin        string
	grantAlice        string
	aliceAnotherMeID  string
	aliceAnotherMeMgt string
	adminGeneralID    string
	adminGeneralMgt   string
	wsGeneralID       string
	wsGeneralMgt      string
	aliceGeneralID    string
	aliceGeneralMgt   string
	roomAlicePriv     string
	roomAdminPriv     string
	roomShared        string
	ctxAlicePriv      string
	ctxAliceShared    string
	ctxAdminPriv      string
	ctxAdminShared    string
	runAliceRunning   string
	runAliceDone      string
	runAliceFailed    string
	runAdminRunning   string
	runAdminDone      string
	sessAdmin         string
	sessAlice         string
	phoneAdmin        string
	phoneAlice        string
	wiAliceAnotherMe  string
	now               time.Time
}

func (fx *anotherMe3251Fixture) exec(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sqlText string, args ...any) {
	t.Helper()
	if _, err := pool.Exec(ctx, sqlText, args...); err != nil {
		t.Fatalf("exec failed: %v\nsql=%s", err, sqlText)
	}
}

func (fx *anotherMe3251Fixture) createRoom(t *testing.T, ctx context.Context, pool *pgxpool.Pool, roomID, name, creator string, members ...string) {
	t.Helper()
	fx.exec(t, ctx, pool, `
INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,next_room_seq)
VALUES ($1,$2,$3,$4,1)`, roomID, fx.tenantID, name, creator)
	for i, actorID := range members {
		role := "member"
		if i == 0 {
			role = "owner"
		}
		fx.exec(t, ctx, pool, `
INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id)
VALUES ($1,$2,$3,$4,$5)`, roomID, fx.tenantID, actorID, role, creator)
	}
}

func (fx *anotherMe3251Fixture) createMetaContext(t *testing.T, ctx context.Context, pool *pgxpool.Pool, ctxKey, agentActorID, agentMgmtID, roomID string) {
	t.Helper()
	var epochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomID, agentActorID).Scan(&epochID); err != nil {
		t.Fatalf("lookup epoch (%s,%s): %v", roomID, agentActorID, err)
	}
	fx.exec(t, ctx, pool, `
INSERT INTO agent_execution_contexts(
	context_key,tenant_id,agent_actor_id,agent_management_id,
	context_kind,target_residency,room_id,membership_epoch_id,room_kind
) VALUES ($1,$2,$3,$4,'meta','active',$5,$6,'collaboration')`,
		ctxKey, fx.tenantID, agentActorID, agentMgmtID, roomID, epochID)
}

func seedAnotherMe3251Fixture(t *testing.T, ctx context.Context, pool *pgxpool.Pool) *anotherMe3251Fixture {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	fx := &anotherMe3251Fixture{
		tenantID:          "ten_3251",
		accAdmin:          "acc_3251_admin",
		accAlice:          "acc_3251_alice",
		accBob:            "acc_3251_bob",
		actAdmin:          "act_3251_admin",
		actAlice:          "act_3251_alice",
		actBob:            "act_3251_bob",
		compAdmin:         "comp_3251_admin",
		compAlice:         "comp_3251_alice",
		grantAdmin:        "grant_3251_admin",
		grantAlice:        "grant_3251_alice",
		aliceAnotherMeID:  "act_3251_alice_am",
		aliceAnotherMeMgt: "am_3251_alice",
		adminGeneralID:    "act_3251_admin_gen",
		adminGeneralMgt:   "gen_3251_admin",
		wsGeneralID:       "act_3251_ws_gen",
		wsGeneralMgt:      "gen_3251_ws",
		aliceGeneralID:    "act_3251_alice_gen",
		aliceGeneralMgt:   "gen_3251_alice",
		roomAlicePriv:     "room_3251_alice_priv",
		roomAdminPriv:     "room_3251_admin_priv",
		roomShared:        "room_3251_shared",
		ctxAlicePriv:      "ctx_3251_alice_priv",
		ctxAliceShared:    "ctx_3251_alice_shared",
		ctxAdminPriv:      "ctx_3251_admin_priv",
		ctxAdminShared:    "ctx_3251_admin_shared",
		runAliceRunning:   "run_3251_alice_running",
		runAliceDone:      "run_3251_alice_done",
		runAliceFailed:    "run_3251_alice_failed",
		runAdminRunning:   "run_3251_admin_running",
		runAdminDone:      "run_3251_admin_done",
		sessAdmin:         "sess_3251_admin",
		sessAlice:         "sess_3251_alice",
		phoneAdmin:        "phone_3251_admin",
		phoneAlice:        "phone_3251_alice",
		wiAliceAnotherMe:  "wi_3251_alice_am",
		now:               now,
	}

	fx.exec(t, ctx, pool, `
INSERT INTO accounts(id,email,password_hash) VALUES
  ($1,'admin3251@example.com','x'),
  ($2,'alice3251@example.com','x'),
  ($3,'bob3251@example.com','x')`,
		fx.accAdmin, fx.accAlice, fx.accBob)

	fx.exec(t, ctx, pool, `
INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
  ($1,$4,'human','Admin',$5,NULL),
  ($2,$4,'human','Alice',$6,NULL),
  ($3,$4,'human','Bob',$7,NULL),
  ($8,$4,'agent','Alice AnotherMe',NULL,'alice-am-3251'),
  ($9,$4,'agent','Admin General',NULL,'admin-gen-3251'),
  ($10,$4,'agent','Workspace General',NULL,'ws-gen-3251'),
  ($11,$4,'agent','Alice General',NULL,'alice-gen-3251')`,
		fx.actAdmin, fx.actAlice, fx.actBob, fx.tenantID,
		fx.accAdmin, fx.accAlice, fx.accBob,
		fx.aliceAnotherMeID, fx.adminGeneralID, fx.wsGeneralID, fx.aliceGeneralID)

	fx.exec(t, ctx, pool, `
INSERT INTO local_computers(
	computer_id,display_name,status,owner_tenant_id,owner_actor_id,
	runtime_inventory,workspace_grants,runtime_diagnostics,last_seen_at
) VALUES
  ($1,'Admin Mac','online',$3,$4,'["codex"]'::jsonb,'[]'::jsonb,'[]'::jsonb,now()),
  ($2,'Alice Mac','online',$3,$5,'["codex"]'::jsonb,'[]'::jsonb,'[]'::jsonb,now())`,
		fx.compAdmin, fx.compAlice, fx.tenantID, fx.actAdmin, fx.actAlice)

	// 1. Admin provisions Alice's sponsor-scoped AnotherMe.
	fx.exec(t, ctx, pool, `
INSERT INTO agent_registrations(
	actor_id,tenant_id,agent_type,status,instructions,
	created_by_actor_id,represented_human_actor_id,agent_management_id,runtime_model,
	computer_id,local_runtime_type,workspace_grant_id,visibility_scope,
	receives_all_messages,assignment_revision
) VALUES (
	$1,$2,'anotherme','active','Represent Alice privately',
	$3,$4,$5,'codex-default',
	$6,'codex',$7,'sponsor',true,1
)`, fx.aliceAnotherMeID, fx.tenantID, fx.actAdmin, fx.actAlice, fx.aliceAnotherMeMgt, fx.compAlice, fx.grantAlice)

	var storedOwner string
	if err := pool.QueryRow(ctx, `SELECT COALESCE(user_artifact_owner_actor_id,'') FROM agent_registrations WHERE actor_id=$1`, fx.aliceAnotherMeID).Scan(&storedOwner); err != nil || storedOwner != fx.actAlice {
		t.Fatalf("alice anotherme user_artifact_owner_actor_id = %q (err=%v), want %q", storedOwner, err, fx.actAlice)
	}

	// 2. Normal Admin-owned sponsor-scoped general agent (clear user_artifact_owner_actor_id
	//    to prove COALESCE fallback to created_by_actor_id stays intact).
	fx.exec(t, ctx, pool, `
INSERT INTO agent_registrations(
	actor_id,tenant_id,agent_type,status,instructions,
	created_by_actor_id,agent_management_id,runtime_model,
	computer_id,local_runtime_type,workspace_grant_id,visibility_scope,assignment_revision
) VALUES
  ($1,$2,'general','active','Admin helper',$3,$4,'codex-default',$5,'codex',$6,'sponsor',1),
  ($7,$2,'general','active','Workspace helper',$3,$8,'codex-default',$5,'codex',$6,'workspace',1),
  ($9,$2,'general','active','Alice helper',$10,$11,'codex-default',$12,'codex',$13,'sponsor',1)`,
		fx.adminGeneralID, fx.tenantID, fx.actAdmin, fx.adminGeneralMgt, fx.compAdmin, fx.grantAdmin,
		fx.wsGeneralID, fx.wsGeneralMgt,
		fx.aliceGeneralID, fx.actAlice, fx.aliceGeneralMgt, fx.compAlice, fx.grantAlice)
	fx.exec(t, ctx, pool, `UPDATE agent_registrations SET user_artifact_owner_actor_id=NULL WHERE actor_id=$1`, fx.adminGeneralID)

	// Rooms:
	// - roomAlicePriv: ONLY Alice + Alice AnotherMe (Admin NOT a member)
	// - roomAdminPriv: ONLY Admin + Admin General (Alice NOT a member)
	// - roomShared: Admin + Alice + Alice AnotherMe + Admin General
	fx.createRoom(t, ctx, pool, fx.roomAlicePriv, "Alice Private", fx.actAlice, fx.actAlice, fx.aliceAnotherMeID)
	fx.createRoom(t, ctx, pool, fx.roomAdminPriv, "Admin Private", fx.actAdmin, fx.actAdmin, fx.adminGeneralID)
	fx.createRoom(t, ctx, pool, fx.roomShared, "Shared Room", fx.actAdmin, fx.actAdmin, fx.actAlice, fx.aliceAnotherMeID, fx.adminGeneralID)

	fx.createMetaContext(t, ctx, pool, fx.ctxAlicePriv, fx.aliceAnotherMeID, fx.aliceAnotherMeMgt, fx.roomAlicePriv)
	fx.createMetaContext(t, ctx, pool, fx.ctxAliceShared, fx.aliceAnotherMeID, fx.aliceAnotherMeMgt, fx.roomShared)
	fx.createMetaContext(t, ctx, pool, fx.ctxAdminPriv, fx.adminGeneralID, fx.adminGeneralMgt, fx.roomAdminPriv)
	fx.createMetaContext(t, ctx, pool, fx.ctxAdminShared, fx.adminGeneralID, fx.adminGeneralMgt, fx.roomShared)

	// Seed runs for RuntimeInteraction, BrowserTakeover, and Usage Telemetry.
	usageJSON := `{"turn1":[{"provider":"openai","model":"gpt-5","input":120,"output":40}]}`
	fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(
	run_id,context_key,status,terminal,created_at,started_at,finished_at,usage,status_room_id
) VALUES
  ($1,$2,'running',NULL,$10,$10,NULL,NULL,$3),
  ($4,$2,'succeeded','{"outcome":"succeeded"}'::jsonb,$11,$11,$12,$13::jsonb,$3),
  ($5,$2,'failed','{"outcome":"failed","failure":{"code":"alice_private_err"}}'::jsonb,$11,$11,$12,$13::jsonb,$3),
  ($6,$7,'running',NULL,$10,$10,NULL,NULL,$8),
  ($9,$7,'succeeded','{"outcome":"succeeded"}'::jsonb,$11,$11,$12,$13::jsonb,$8)`,
		fx.runAliceRunning, fx.ctxAlicePriv, fx.roomAlicePriv,
		fx.runAliceDone, fx.runAliceFailed,
		fx.runAdminRunning, fx.ctxAdminPriv, fx.roomAdminPriv, fx.runAdminDone,
		now.Add(-2*time.Minute), now.Add(-10*time.Minute), now.Add(-9*time.Minute), usageJSON)

	// Seed daily usage buckets for Alice AnotherMe (in private room) and Admin General (in private room).
	today := now.Format("2006-01-02")
	fx.exec(t, ctx, pool, `
INSERT INTO agent_usage_buckets(
	tenant_id,bucket_day,agent_actor_id,room_id,workload_kind,provider,model,
	input_tokens,output_tokens,cloud_tokens,run_count,succeeded_count,failed_count
) VALUES
  ($1,$2::date,$3,$4,'chat','openai','gpt-5',120,40,160,2,1,1),
  ($1,$2::date,$5,$6,'chat','openai','gpt-5',90,30,120,1,1,0)`,
		fx.tenantID, today, fx.aliceAnotherMeID, fx.roomAlicePriv, fx.adminGeneralID, fx.roomAdminPriv)

	// Seed auth_sessions + paired_phones for both Admin and Alice (for BrowserTakeover).
	adminHash := sha256.Sum256([]byte("sess-3251-admin"))
	aliceHash := sha256.Sum256([]byte("sess-3251-alice"))
	adminKey := sha256.Sum256([]byte("pk-3251-admin"))
	aliceKey := sha256.Sum256([]byte("pk-3251-alice"))
	fx.exec(t, ctx, pool, `
INSERT INTO auth_sessions(id,account_id,token_hash,created_at,expires_at) VALUES
  ($1,$2,$3,$7,$8),
  ($4,$5,$6,$7,$8)`,
		fx.sessAdmin, fx.accAdmin, adminHash[:],
		fx.sessAlice, fx.accAlice, aliceHash[:],
		now.Add(-time.Hour), now.Add(24*time.Hour))
	fx.exec(t, ctx, pool, `
INSERT INTO paired_phones(id,account_id,public_key,name,platform,confirmation_code,approved_at,session_id) VALUES
  ($1,$2,$3,'Admin Phone','ios','123456',$7,$8),
  ($4,$5,$6,'Alice Phone','ios','654321',$7,$9)`,
		fx.phoneAdmin, fx.accAdmin, adminKey[:],
		fx.phoneAlice, fx.accAlice, aliceKey[:],
		now.Add(-30*time.Minute), fx.sessAdmin, fx.sessAlice)

	// Seed a look-around suggestion on Alice AnotherMe and a work item assigned to Alice AnotherMe.
	fx.exec(t, ctx, pool, `
INSERT INTO agent_suggestions(id,tenant_id,agent_actor_id,title,summary,rationale,dedupe_key,status)
VALUES ('sug_3251_alice_am',$1,$2,'Alice Private Suggestion','Summary','Rationale','dk_3251_alice_am','open')`,
		fx.tenantID, fx.aliceAnotherMeID)
	fx.exec(t, ctx, pool, `
INSERT INTO work_items(id,tenant_id,number,kind,title,description,priority,state,created_by_actor_id,updated_by_actor_id)
VALUES ($1,$2,93251,'task','Alice Private AnotherMe Task','Secret','high','waiting',$3,$3)`,
		fx.wiAliceAnotherMe, fx.tenantID, fx.actBob)
	fx.exec(t, ctx, pool, `
INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id)
VALUES ($1,$2,$3,$4)`,
		fx.wiAliceAnotherMe, fx.tenantID, fx.aliceAnotherMeID, fx.actBob)
	// Link the work item to Bob's private origin room (neither Admin nor Alice is a member)
	// so CheckInboxWorkItemAccess exercises the sponsored_assignment effective-owner branch.
	const roomBobPriv = "room_3251_bob_priv"
	fx.createRoom(t, ctx, pool, roomBobPriv, "Bob Private", fx.actBob, fx.actBob)
	fx.exec(t, ctx, pool, `
INSERT INTO work_item_room_links(work_item_id,tenant_id,room_id,link_type,linked_by_actor_id)
VALUES ($1,$2,$3,'origin',$4)`,
		fx.wiAliceAnotherMe, fx.tenantID, roomBobPriv, fx.actBob)

	return fx
}

func TestAnotherMeEffectiveOwnerAcrossAll7ResidualSurfacesPostgres(t *testing.T) {
	t.Parallel()
	pool := searchPostgresSuite.Pool(t)
	ctx := t.Context()
	q := store.New(pool)
	fx := seedAnotherMe3251Fixture(t, ctx, pool)

	t.Run("surface1_agent_skill_authz_and_runtime_write", func(t *testing.T) {
		// AuthorizeAgentSkillBinding (read): denies Admin & Bob on Alice AnotherMe, allows Alice.
		for _, deniedAcc := range []string{fx.accAdmin, fx.accBob} {
			if _, err := q.AuthorizeAgentSkillBinding(ctx, store.AuthorizeAgentSkillBindingParams{
				ActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: deniedAcc, Valid: true},
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("AuthorizeAgentSkillBinding(%s) on Alice AnotherMe = err %v, want pgx.ErrNoRows", deniedAcc, err)
			}
		}
		readRow, err := q.AuthorizeAgentSkillBinding(ctx, store.AuthorizeAgentSkillBindingParams{
			ActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAlice, Valid: true},
		})
		if err != nil || readRow.CallerActorID != fx.actAlice {
			t.Fatalf("Alice AuthorizeAgentSkillBinding = %+v err=%v, want caller=%s", readRow, err, fx.actAlice)
		}

		// AuthorizeAgentSkillBindingWrite: denies Admin, allows Alice!
		if _, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
			ActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAdmin, Valid: true},
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin AuthorizeAgentSkillBindingWrite on Alice AnotherMe = err %v, want pgx.ErrNoRows", err)
		}
		writeRow, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
			ActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAlice, Valid: true},
		})
		if err != nil || writeRow.CallerActorID != fx.actAlice {
			t.Fatalf("Alice AuthorizeAgentSkillBindingWrite = %+v err=%v, want caller=%s", writeRow, err, fx.actAlice)
		}

		// AuthorizeAgentSkillBindingRuntimeWrite: resolves effective owner Alice (NOT Admin).
		rtRow, err := q.AuthorizeAgentSkillBindingRuntimeWrite(ctx, store.AuthorizeAgentSkillBindingRuntimeWriteParams{
			AgentManagementID: fx.aliceAnotherMeMgt, TenantID: fx.tenantID,
		})
		if err != nil || rtRow.CallerActorID != fx.actAlice || rtRow.CallerAccountID.String != fx.accAlice {
			t.Fatalf("AuthorizeAgentSkillBindingRuntimeWrite(Alice AnotherMe) = %+v err=%v, want actor=%s account=%s", rtRow, err, fx.actAlice, fx.accAlice)
		}

		// Non-AnotherMe regression checks: Admin general agent works for Admin; workspace general readable by Alice, not writable.
		if row, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
			ActorID: fx.adminGeneralID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAdmin, Valid: true},
		}); err != nil || row.CallerActorID != fx.actAdmin {
			t.Fatalf("Admin AuthorizeAgentSkillBindingWrite(Admin General) = %+v err=%v", row, err)
		}
		if row, err := q.AuthorizeAgentSkillBindingRuntimeWrite(ctx, store.AuthorizeAgentSkillBindingRuntimeWriteParams{
			AgentManagementID: fx.adminGeneralMgt, TenantID: fx.tenantID,
		}); err != nil || row.CallerActorID != fx.actAdmin || row.CallerAccountID.String != fx.accAdmin {
			t.Fatalf("AuthorizeAgentSkillBindingRuntimeWrite(Admin General) = %+v err=%v", row, err)
		}
		if _, err := q.AuthorizeAgentSkillBinding(ctx, store.AuthorizeAgentSkillBindingParams{
			ActorID: fx.wsGeneralID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAlice, Valid: true},
		}); err != nil {
			t.Fatalf("Alice AuthorizeAgentSkillBinding(Workspace General) err = %v", err)
		}
		if _, err := q.AuthorizeAgentSkillBindingWrite(ctx, store.AuthorizeAgentSkillBindingWriteParams{
			ActorID: fx.wsGeneralID, TenantID: fx.tenantID, AccountID: pgtype.Text{String: fx.accAlice, Valid: true},
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Alice AuthorizeAgentSkillBindingWrite(Workspace General) err = %v, want pgx.ErrNoRows", err)
		}
	})

	t.Run("surface2_agent_mcp_server_read_and_write", func(t *testing.T) {
		for _, deniedAcc := range []string{fx.accAdmin, fx.accBob} {
			if _, err := q.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
				AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: deniedAcc,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("AuthorizeAgentMCPServerRead(%s) on Alice AnotherMe = err %v, want pgx.ErrNoRows", deniedAcc, err)
			}
			if _, err := q.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
				AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: deniedAcc,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("AuthorizeAgentMCPServerWrite(%s) on Alice AnotherMe = err %v, want pgx.ErrNoRows", deniedAcc, err)
			}
		}
		readRow, err := q.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
			AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: fx.accAlice,
		})
		if err != nil || readRow.CallerActorID != fx.actAlice {
			t.Fatalf("Alice AuthorizeAgentMCPServerRead = %+v err=%v", readRow, err)
		}
		writeRow, err := q.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
			AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: fx.accAlice,
		})
		if err != nil || writeRow.CallerActorID != fx.actAlice {
			t.Fatalf("Alice AuthorizeAgentMCPServerWrite = %+v err=%v", writeRow, err)
		}
		// Admin general agent remains fully accessible to Admin; workspace general readable by Alice, not writable.
		if row, err := q.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
			AgentActorID: fx.adminGeneralID, TenantID: fx.tenantID, AccountID: fx.accAdmin,
		}); err != nil || row.CallerActorID != fx.actAdmin {
			t.Fatalf("Admin AuthorizeAgentMCPServerWrite(Admin General) = %+v err=%v", row, err)
		}
		if _, err := q.AuthorizeAgentMCPServerRead(ctx, store.AuthorizeAgentMCPServerReadParams{
			AgentActorID: fx.wsGeneralID, TenantID: fx.tenantID, AccountID: fx.accAlice,
		}); err != nil {
			t.Fatalf("Alice AuthorizeAgentMCPServerRead(Workspace General) err = %v", err)
		}
		if _, err := q.AuthorizeAgentMCPServerWrite(ctx, store.AuthorizeAgentMCPServerWriteParams{
			AgentActorID: fx.wsGeneralID, TenantID: fx.tenantID, AccountID: fx.accAlice,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Alice AuthorizeAgentMCPServerWrite(Workspace General) err = %v, want pgx.ErrNoRows", err)
		}
	})

	t.Run("surface4_runtime_interaction_authority", func(t *testing.T) {
		aliceAuth, err := q.GetRuntimeInteractionAuthority(ctx, store.GetRuntimeInteractionAuthorityParams{
			ContextKey: fx.ctxAlicePriv, RunID: fx.runAliceRunning,
		})
		if err != nil {
			t.Fatalf("GetRuntimeInteractionAuthority(Alice AnotherMe): %v", err)
		}
		if aliceAuth.SponsorActorID != fx.actAlice || !aliceAuth.Running || aliceAuth.LocalRuntimeType.String != "codex" {
			t.Fatalf("GetRuntimeInteractionAuthority(Alice AnotherMe) = %+v, want SponsorActorID=%s Running=true codex", aliceAuth, fx.actAlice)
		}
		adminAuth, err := q.GetRuntimeInteractionAuthority(ctx, store.GetRuntimeInteractionAuthorityParams{
			ContextKey: fx.ctxAdminPriv, RunID: fx.runAdminRunning,
		})
		if err != nil || adminAuth.SponsorActorID != fx.actAdmin || !adminAuth.Running {
			t.Fatalf("GetRuntimeInteractionAuthority(Admin General) = %+v err=%v, want SponsorActorID=%s", adminAuth, err, fx.actAdmin)
		}
	})

	t.Run("surface5_browser_takeover_runs_and_alert_room", func(t *testing.T) {
		// GetBrowserTakeoverAlertRoom must route Alice AnotherMe run to Alice, NOT Admin.
		alert, err := q.GetBrowserTakeoverAlertRoom(ctx, fx.runAliceRunning)
		if err != nil {
			t.Fatalf("GetBrowserTakeoverAlertRoom(Alice AnotherMe): %v", err)
		}
		if alert.OwnerActorID != fx.actAlice || alert.RoomID != fx.roomAlicePriv {
			t.Fatalf("GetBrowserTakeoverAlertRoom(Alice AnotherMe) = %+v, want owner=%s room=%s", alert, fx.actAlice, fx.roomAlicePriv)
		}
		// ListBrowserTakeoverRuns for Alice returns Alice AnotherMe's running run.
		aliceRuns, err := q.ListBrowserTakeoverRuns(ctx, store.ListBrowserTakeoverRunsParams{
			PhoneID: fx.phoneAlice, SessionID: fx.sessAlice, AccountID: fx.accAlice, RoomID: fx.roomAlicePriv,
		})
		if err != nil || len(aliceRuns) != 1 || aliceRuns[0].RunID != fx.runAliceRunning || aliceRuns[0].OwnerActorID != fx.actAlice {
			t.Fatalf("Alice ListBrowserTakeoverRuns = %+v err=%v, want [%s]", aliceRuns, err, fx.runAliceRunning)
		}
		// Even in the shared room with a running Alice AnotherMe run, Admin sees 0 Alice AnotherMe runs.
		const sharedAliceRun = "run_3251_shared_alice"
		fx.exec(t, ctx, pool, `
INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,started_at,finished_at,status_room_id)
VALUES ($1,$2,'running',NULL,$3,$3,NULL,$4)`,
			sharedAliceRun, fx.ctxAliceShared, fx.now.Add(-time.Minute), fx.roomShared)
		adminSharedRuns, err := q.ListBrowserTakeoverRuns(ctx, store.ListBrowserTakeoverRunsParams{
			PhoneID: fx.phoneAdmin, SessionID: fx.sessAdmin, AccountID: fx.accAdmin, RoomID: fx.roomShared,
		})
		if err != nil {
			t.Fatalf("Admin ListBrowserTakeoverRuns(shared): %v", err)
		}
		for _, r := range adminSharedRuns {
			if r.RunID == sharedAliceRun || r.AgentManagementID == fx.aliceAnotherMeMgt {
				t.Fatalf("Admin ListBrowserTakeoverRuns leaked Alice AnotherMe run: %+v", r)
			}
		}
		// Clean up the shared-room run so surface7 strictly checks private-room usage isolation.
		fx.exec(t, ctx, pool, `DELETE FROM agent_local_runs WHERE run_id=$1`, sharedAliceRun)
		// Normal Admin general run still routes to Admin.
		adminAlert, err := q.GetBrowserTakeoverAlertRoom(ctx, fx.runAdminRunning)
		if err != nil || adminAlert.OwnerActorID != fx.actAdmin {
			t.Fatalf("GetBrowserTakeoverAlertRoom(Admin General) = %+v err=%v, want owner=%s", adminAlert, err, fx.actAdmin)
		}
		adminRuns, err := q.ListBrowserTakeoverRuns(ctx, store.ListBrowserTakeoverRunsParams{
			PhoneID: fx.phoneAdmin, SessionID: fx.sessAdmin, AccountID: fx.accAdmin, RoomID: fx.roomAdminPriv,
		})
		if err != nil || len(adminRuns) != 1 || adminRuns[0].RunID != fx.runAdminRunning {
			t.Fatalf("Admin ListBrowserTakeoverRuns(Admin Private) = %+v err=%v", adminRuns, err)
		}
	})

	t.Run("surface6_direct_room_visibility", func(t *testing.T) {
		// Create an isolated Alice AnotherMe NOT in any room with Admin to verify direct-room visibility strictly.
		const isoAM = "act_3251_iso_am"
		fx.exec(t, ctx, pool, `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES ($1,$2,'agent','Isolated Alice AM','iso-am-3251')`, isoAM, fx.tenantID)
		// Revoke nothing; use a second human (Bob) so the unique active AnotherMe-per-represented-human constraint is respected.
		fx.exec(t, ctx, pool, `
INSERT INTO agent_registrations(
	actor_id,tenant_id,agent_type,status,instructions,
	created_by_actor_id,represented_human_actor_id,agent_management_id,runtime_model,
	computer_id,local_runtime_type,workspace_grant_id,visibility_scope,
	receives_all_messages,assignment_revision
) VALUES (
	$1,$2,'anotherme','active','Represent Bob privately',
	$3,$4,'am_3251_bob_iso','codex-default',
	$5,'codex',$6,'sponsor',true,1
)`, isoAM, fx.tenantID, fx.actAdmin, fx.actBob, fx.compAlice, fx.grantAlice)

		// Admin provisioned Bob's AnotherMe but shares no room with it: Admin & Alice DENIED, Bob ALLOWED!
		for _, deniedHuman := range []string{fx.actAdmin, fx.actAlice} {
			if _, err := q.GetVisibleActiveAgentForDirectRoom(ctx, store.GetVisibleActiveAgentForDirectRoomParams{
				TenantID: fx.tenantID, AgentActorID: isoAM, HumanActorID: deniedHuman,
			}); !errors.Is(err, pgx.ErrNoRows) {
				t.Fatalf("GetVisibleActiveAgentForDirectRoom(%s) on Bob AnotherMe = err %v, want pgx.ErrNoRows", deniedHuman, err)
			}
		}
		if row, err := q.GetVisibleActiveAgentForDirectRoom(ctx, store.GetVisibleActiveAgentForDirectRoomParams{
			TenantID: fx.tenantID, AgentActorID: isoAM, HumanActorID: fx.actBob,
		}); err != nil || row.ID != isoAM {
			t.Fatalf("Bob GetVisibleActiveAgentForDirectRoom(Bob AnotherMe) = %+v err=%v", row, err)
		}
		// Admin's sponsor-scoped general agent in roomAdminPriv (Bob not member): Admin allowed, Bob denied.
		if _, err := q.GetVisibleActiveAgentForDirectRoom(ctx, store.GetVisibleActiveAgentForDirectRoomParams{
			TenantID: fx.tenantID, AgentActorID: fx.adminGeneralID, HumanActorID: fx.actAdmin,
		}); err != nil {
			t.Fatalf("Admin GetVisibleActiveAgentForDirectRoom(Admin General) err = %v", err)
		}
		if _, err := q.GetVisibleActiveAgentForDirectRoom(ctx, store.GetVisibleActiveAgentForDirectRoomParams{
			TenantID: fx.tenantID, AgentActorID: fx.adminGeneralID, HumanActorID: fx.actBob,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Bob GetVisibleActiveAgentForDirectRoom(Admin General) err = %v, want pgx.ErrNoRows", err)
		}
	})

	t.Run("surface7_context_telemetry_compaction_and_all_6_usage_queries", func(t *testing.T) {
		// 7a. ListRoomAgentContextTelemetryBaseForAccount (can_manage_compaction in shared room).
		adminTelem, err := q.ListRoomAgentContextTelemetryBaseForAccount(ctx, store.ListRoomAgentContextTelemetryBaseForAccountParams{
			AccountID: fx.accAdmin, RoomID: fx.roomShared,
		})
		if err != nil {
			t.Fatalf("Admin ListRoomAgentContextTelemetryBaseForAccount: %v", err)
		}
		adminCanCompact := map[string]bool{}
		for _, r := range adminTelem {
			adminCanCompact[r.AgentActorID] = r.CanManageCompaction
		}
		if adminCanCompact[fx.aliceAnotherMeID] {
			t.Fatalf("Admin CanManageCompaction on Alice AnotherMe = true, want false")
		}
		if !adminCanCompact[fx.adminGeneralID] {
			t.Fatalf("Admin CanManageCompaction on Admin General = false, want true")
		}

		aliceTelem, err := q.ListRoomAgentContextTelemetryBaseForAccount(ctx, store.ListRoomAgentContextTelemetryBaseForAccountParams{
			AccountID: fx.accAlice, RoomID: fx.roomShared,
		})
		if err != nil {
			t.Fatalf("Alice ListRoomAgentContextTelemetryBaseForAccount: %v", err)
		}
		aliceCanCompact := map[string]bool{}
		for _, r := range aliceTelem {
			aliceCanCompact[r.AgentActorID] = r.CanManageCompaction
		}
		if !aliceCanCompact[fx.aliceAnotherMeID] {
			t.Fatalf("Alice CanManageCompaction on Alice AnotherMe = false, want true")
		}
		if aliceCanCompact[fx.adminGeneralID] {
			t.Fatalf("Alice CanManageCompaction on Admin General = true, want false")
		}

		since := pgtype.Timestamptz{Time: fx.now.Add(-24 * time.Hour), Valid: true}
		until := pgtype.Timestamptz{Time: fx.now.Add(24 * time.Hour), Valid: true}
		sinceDay := pgtype.Date{Time: fx.now.Add(-24 * time.Hour), Valid: true}

		// 7b. ListTenantUsageRunsForAccount (filter to Alice AnotherMe).
		if rows, err := q.ListTenantUsageRunsForAccount(ctx, store.ListTenantUsageRunsForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageRunsForAccount(ctx, store.ListTenantUsageRunsForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) < 2 {
			t.Fatalf("Alice ListTenantUsageRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want >=2", len(rows), err)
		}
		if rows, err := q.ListTenantUsageRunsForAccount(ctx, store.ListTenantUsageRunsForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, AgentActorID: fx.adminGeneralID,
		}); err != nil || len(rows) < 2 {
			t.Fatalf("Admin ListTenantUsageRunsForAccount(Admin General) = %d rows (err=%v), want >=2", len(rows), err)
		}

		// 7c. ListTenantUsageBucketsForAccount.
		if rows, err := q.ListTenantUsageBucketsForAccount(ctx, store.ListTenantUsageBucketsForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, SinceDay: sinceDay, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageBucketsForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageBucketsForAccount(ctx, store.ListTenantUsageBucketsForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, SinceDay: sinceDay, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 1 {
			t.Fatalf("Alice ListTenantUsageBucketsForAccount(Alice AnotherMe) = %d rows (err=%v), want 1", len(rows), err)
		}

		// 7d. ListTenantUsageDailyBucketsFromRunsForAccount.
		if rows, err := q.ListTenantUsageDailyBucketsFromRunsForAccount(ctx, store.ListTenantUsageDailyBucketsFromRunsForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, Until: until, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageDailyBucketsFromRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageDailyBucketsFromRunsForAccount(ctx, store.ListTenantUsageDailyBucketsFromRunsForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, Since: since, Until: until, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) == 0 {
			t.Fatalf("Alice ListTenantUsageDailyBucketsFromRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want >0", len(rows), err)
		}

		// 7e. ListTenantUsageRecentRunsForAccount.
		if rows, err := q.ListTenantUsageRecentRunsForAccount(ctx, store.ListTenantUsageRecentRunsForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageRecentRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageRecentRunsForAccount(ctx, store.ListTenantUsageRecentRunsForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) < 2 {
			t.Fatalf("Alice ListTenantUsageRecentRunsForAccount(Alice AnotherMe) = %d rows (err=%v), want >=2", len(rows), err)
		}

		// 7f. ListTenantUsageFailureCodesForAccount.
		if rows, err := q.ListTenantUsageFailureCodesForAccount(ctx, store.ListTenantUsageFailureCodesForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageFailureCodesForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageFailureCodesForAccount(ctx, store.ListTenantUsageFailureCodesForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 1 || rows[0].FailureCode != "alice_private_err" {
			t.Fatalf("Alice ListTenantUsageFailureCodesForAccount(Alice AnotherMe) = %+v (err=%v), want [alice_private_err]", rows, err)
		}

		// 7g. ListTenantUsageAgentAvgDurationForAccount.
		if rows, err := q.ListTenantUsageAgentAvgDurationForAccount(ctx, store.ListTenantUsageAgentAvgDurationForAccountParams{
			AccountID: fx.accAdmin, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 0 {
			t.Fatalf("Admin ListTenantUsageAgentAvgDurationForAccount(Alice AnotherMe) = %d rows (err=%v), want 0", len(rows), err)
		}
		if rows, err := q.ListTenantUsageAgentAvgDurationForAccount(ctx, store.ListTenantUsageAgentAvgDurationForAccountParams{
			AccountID: fx.accAlice, TenantID: fx.tenantID, Since: since, AgentActorID: fx.aliceAnotherMeID,
		}); err != nil || len(rows) != 1 || rows[0].AgentActorID != fx.aliceAnotherMeID {
			t.Fatalf("Alice ListTenantUsageAgentAvgDurationForAccount(Alice AnotherMe) = %+v (err=%v)", rows, err)
		}
	})

	t.Run("bonus_sibling_surfaces_effective_owner_parity", func(t *testing.T) {
		// agent_available_agents.sql: GetAgentSponsor + ListSponsorAgentAvatars.
		sponsor, err := q.GetAgentSponsor(ctx, store.GetAgentSponsorParams{
			TenantID: fx.tenantID, AgentActorID: fx.aliceAnotherMeID, AgentManagementID: fx.aliceAnotherMeMgt,
		})
		if err != nil || sponsor != fx.actAlice {
			t.Fatalf("GetAgentSponsor(Alice AnotherMe) = %q err=%v, want %q", sponsor, err, fx.actAlice)
		}
		adminAvatars, err := q.ListSponsorAgentAvatars(ctx, store.ListSponsorAgentAvatarsParams{
			TenantID: fx.tenantID, SponsorActorID: fx.actAdmin,
		})
		if err != nil {
			t.Fatalf("Admin ListSponsorAgentAvatars: %v", err)
		}
		for _, a := range adminAvatars {
			if a.ActorID == fx.aliceAnotherMeID {
				t.Fatalf("Admin ListSponsorAgentAvatars leaked Alice AnotherMe: %+v", a)
			}
		}

		// helpers.sql: GetSponsorAnotherMePlacement.
		if _, err := q.GetSponsorAnotherMePlacement(ctx, store.GetSponsorAnotherMePlacementParams{
			TenantID: fx.tenantID, SponsorActorID: fx.actAdmin,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin GetSponsorAnotherMePlacement err = %v, want pgx.ErrNoRows", err)
		}
		if place, err := q.GetSponsorAnotherMePlacement(ctx, store.GetSponsorAnotherMePlacementParams{
			TenantID: fx.tenantID, SponsorActorID: fx.actAlice,
		}); err != nil || place.ComputerID.String != fx.compAlice {
			t.Fatalf("Alice GetSponsorAnotherMePlacement = %+v err=%v, want %s", place, err, fx.compAlice)
		}

		// vault_mirror.sql: ListVaultMirrorOwnerAgents.
		adminMirror, err := q.ListVaultMirrorOwnerAgents(ctx, store.ListVaultMirrorOwnerAgentsParams{
			TenantID: fx.tenantID, OwnerActorID: fx.actAdmin,
		})
		if err != nil {
			t.Fatalf("Admin ListVaultMirrorOwnerAgents: %v", err)
		}
		for _, row := range adminMirror {
			if row.ActorID == fx.aliceAnotherMeID {
				t.Fatalf("Admin ListVaultMirrorOwnerAgents leaked Alice AnotherMe")
			}
		}
		aliceMirror, err := q.ListVaultMirrorOwnerAgents(ctx, store.ListVaultMirrorOwnerAgentsParams{
			TenantID: fx.tenantID, OwnerActorID: fx.actAlice,
		})
		if err != nil {
			t.Fatalf("Alice ListVaultMirrorOwnerAgents: %v", err)
		}
		foundAliceAM := false
		for _, row := range aliceMirror {
			if row.ActorID == fx.aliceAnotherMeID {
				foundAliceAM = true
			}
		}
		if !foundAliceAM {
			t.Fatalf("Alice ListVaultMirrorOwnerAgents missing Alice AnotherMe: %+v", aliceMirror)
		}

		// room_agent.sql: GetRoomAgentMessageAuthority.
		msgAuth, err := q.GetRoomAgentMessageAuthority(ctx, store.GetRoomAgentMessageAuthorityParams{
			RoomID: fx.roomAlicePriv, AgentManagementID: fx.aliceAnotherMeMgt,
		})
		if err != nil || msgAuth.AgentSponsorActorID != fx.actAlice {
			t.Fatalf("GetRoomAgentMessageAuthority(Alice AnotherMe) = %+v err=%v, want sponsor=%s", msgAuth, err, fx.actAlice)
		}

		// look_around.sql: Read, Write, ListOpenAgentSuggestionsForHuman.
		if _, err := q.AuthorizeAgentLookAroundRead(ctx, store.AuthorizeAgentLookAroundReadParams{
			AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: fx.accAdmin,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin AuthorizeAgentLookAroundRead err = %v, want pgx.ErrNoRows", err)
		}
		if _, err := q.AuthorizeAgentLookAroundWrite(ctx, store.AuthorizeAgentLookAroundWriteParams{
			AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: fx.accAdmin,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin AuthorizeAgentLookAroundWrite err = %v, want pgx.ErrNoRows", err)
		}
		if _, err := q.AuthorizeAgentLookAroundWrite(ctx, store.AuthorizeAgentLookAroundWriteParams{
			AgentActorID: fx.aliceAnotherMeID, TenantID: fx.tenantID, AccountID: fx.accAlice,
		}); err != nil {
			t.Fatalf("Alice AuthorizeAgentLookAroundWrite err = %v", err)
		}
		adminSugs, err := q.ListOpenAgentSuggestionsForHuman(ctx, store.ListOpenAgentSuggestionsForHumanParams{
			TenantID: fx.tenantID, AccountID: fx.accAdmin, MaxRows: 50,
		})
		if err != nil {
			t.Fatalf("Admin ListOpenAgentSuggestionsForHuman: %v", err)
		}
		for _, s := range adminSugs {
			if s.AgentActorID == fx.aliceAnotherMeID {
				t.Fatalf("Admin ListOpenAgentSuggestionsForHuman leaked Alice AnotherMe suggestion: %+v", s)
			}
		}

		// needs_you_inbox.sql: CheckInboxWorkItemAccess.
		if _, err := q.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
			TenantID: fx.tenantID, WorkItemID: fx.wiAliceAnotherMe, CallerActorID: fx.actAdmin,
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin CheckInboxWorkItemAccess(Alice AnotherMe WI) err = %v, want pgx.ErrNoRows", err)
		}
		if gotID, err := q.CheckInboxWorkItemAccess(ctx, store.CheckInboxWorkItemAccessParams{
			TenantID: fx.tenantID, WorkItemID: fx.wiAliceAnotherMe, CallerActorID: fx.actAlice,
		}); err != nil || gotID != fx.wiAliceAnotherMe {
			t.Fatalf("Alice CheckInboxWorkItemAccess = %q err=%v, want %q", gotID, err, fx.wiAliceAnotherMe)
		}

		// typed_card.sql: ResolveCreationApprovalAgentSource projects canonical effective owner.
		src, err := q.ResolveCreationApprovalAgentSource(ctx, store.ResolveCreationApprovalAgentSourceParams{
			RoomID: fx.roomAlicePriv, AgentManagementID: fx.aliceAnotherMeMgt,
		})
		if err != nil || src.CreatedByActorID != fx.actAlice {
			t.Fatalf("ResolveCreationApprovalAgentSource(Alice AnotherMe) = %+v err=%v, want owner=%s", src, err, fx.actAlice)
		}

		// identity.sql: GetActorForTenantAccount on isolated Bob AnotherMe denies Admin, allows Bob.
		if _, err := q.GetActorForTenantAccount(ctx, store.GetActorForTenantAccountParams{
			TenantID: fx.tenantID, ID: "act_3251_iso_am", AccountID: pgtype.Text{String: fx.accAdmin, Valid: true},
		}); !errors.Is(err, pgx.ErrNoRows) {
			t.Fatalf("Admin GetActorForTenantAccount(Bob AnotherMe) err = %v, want pgx.ErrNoRows", err)
		}
		if got, err := q.GetActorForTenantAccount(ctx, store.GetActorForTenantAccountParams{
			TenantID: fx.tenantID, ID: "act_3251_iso_am", AccountID: pgtype.Text{String: fx.accBob, Valid: true},
		}); err != nil || got.ID != "act_3251_iso_am" {
			t.Fatalf("Bob GetActorForTenantAccount(Bob AnotherMe) = %+v err=%v", got, err)
		}
	})

	t.Run("effective_owner_go_sql_coalesce_parity", func(t *testing.T) {
		nullableVals := []pgtype.Text{
			{Valid: false},
			{String: "", Valid: true},
			{String: "   ", Valid: true},
			{String: "actor_alice", Valid: true},
		}
		repVals := []pgtype.Text{
			{Valid: false},
			{String: "", Valid: true},
			{String: " \t ", Valid: true},
			{String: "actor_bob", Valid: true},
		}
		createdVals := []string{"", "   ", "actor_admin"}
		for _, artifactOwner := range nullableVals {
			for _, representedHuman := range repVals {
				for _, createdBy := range createdVals {
					var sqlResult string
					if err := pool.QueryRow(
						ctx,
						`SELECT COALESCE($1::text, $2::text, $3::text)`,
						artifactOwner, representedHuman, createdBy,
					).Scan(&sqlResult); err != nil {
						t.Fatalf("SELECT COALESCE(%+v, %+v, %q): %v", artifactOwner, representedHuman, createdBy, err)
					}
					goResult := store.EffectiveRegistrationOwner(artifactOwner, representedHuman, createdBy)
					if goResult != sqlResult {
						t.Fatalf("Go/SQL COALESCE mismatch for (%+v, %+v, %q): go=%q sql=%q",
							artifactOwner, representedHuman, createdBy, goResult, sqlResult)
					}
				}
			}
		}
	})
}
