package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

// TestHandoffWireEndToEndPostgres verifies Track B2 against a real migrated
// TeamHub PostgreSQL database when TEST_DATABASE_URL is set:
//  1. pgHandoffRiskAssessor detects real external_channel_bindings &
//     im_channel_bindings and forces awaiting_approval even when
//     requireOwnerApproval=false.
//  2. WakeDispatcher.DispatchHandoff writes an authorized agent_runtime handoff
//     message after owner approval AND fails closed (0 messages) after member
//     removal.
//  3. typedcard.Service.DecideDecision -> OnDecisionSettled triggers an
//     on_approval handoff wire end-to-end post-commit.
func TestHandoffWireEndToEndPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenant := "ten_hwpg_" + suffix
	owner := "human_o_" + suffix
	agentA := "agent_a_" + suffix
	agentB := "agent_b_" + suffix
	roomSrc := "room_src_" + suffix
	roomExt := "room_ext_" + suffix
	roomSafe := "room_safe_" + suffix
	bindingID := "echb_" + suffix + suffix
	routeID := "ecrt_" + suffix + suffix
	decisionID := "dec_hw_" + suffix
	msgID := "msg_hw_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		for _, table := range []string{
			"external_channel_bindings",
			"decisions",
			"message_cards",
			"messages",
			"room_events",
			"room_member_states",
			"room_members",
			"rooms",
			"agent_registrations",
			"actors",
		} {
			_, _ = pool.Exec(ctx, "DELETE FROM "+table+" WHERE tenant_id=$1", tenant)
		}
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id=$1", owner)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, owner)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Owner O',$1,NULL),
		($2,$4,'agent','Agent A',NULL,'agent-'||$2),
		($3,$4,'agent','Agent B',NULL,'agent-'||$3)`, owner, agentA, agentB, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES
		($1,$3,$1,'active','Test A','test-model',$4,'comp_1','codex','grant_1'),
		($2,$3,$2,'active','Test B','test-model',$4,'comp_1','codex','grant_1')`, agentA, agentB, tenant, owner)

	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
		($1,$4,'Source Room',$5),
		($2,$4,'External Bridged Room',$5),
		($3,$4,'Internal Safe Room',$5)`, roomSrc, roomExt, roomSafe, tenant, owner)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$4,$5,'owner',$5),($1,$4,$6,'member',$5),
		($2,$4,$5,'owner',$5),($2,$4,$7,'member',$5),
		($3,$4,$5,'owner',$5),($3,$4,$7,'member',$5)`, roomSrc, roomExt, roomSafe, tenant, owner, agentA, agentB)

	// Attach a REAL enabled external_channel_bindings row targeting roomExt!
	exec(`INSERT INTO external_channel_bindings(
		id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
		default_room_id, relay_route_id, enabled, created_by_actor_id
	) VALUES ($1,$2,$3,'slack','ws_ext_1','External Slack',$4,$5,true,$6)`,
		bindingID, tenant, agentB, roomExt, routeID, owner)

	now := time.Now().UTC()
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})
	svc := New(Config{
		Pool:                    pool,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		Now:                     func() time.Time { return now },
	})
	scope := Scope{AccountID: owner, TenantID: tenant, HumanActorID: owner}

	// 1. Wire roomSrc -> roomExt with requireOwnerApproval=false.
	// Real Postgres external_channel_bindings MUST override and suspend in awaiting_approval!
	extWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-pg-ext-1",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomExt},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Publish summary to external room",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire ext: %v", err)
	}
	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      tenant,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "pg-complete-1",
	})
	if err != nil {
		t.Fatalf("TriggerHandoff ext: %v", err)
	}
	if len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingApproval || receipts[0].ReasonCode != "external_channel_target" {
		t.Fatalf("expected Postgres external_channel_bindings to force awaiting_approval, got %+v", receipts)
	}
	var extMsgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomExt).Scan(&extMsgCount); err != nil {
		t.Fatal(err)
	}
	if extMsgCount != 0 {
		t.Fatalf("expected 0 messages before approval, got %d", extMsgCount)
	}

	// Approve extWire -> dispatches authorized agent_runtime message to roomExt!
	approved, err := svc.ApproveHandoffWireRun(ctx, scope, extWire.Wire.WireID, receipts[0].OperationID)
	if err != nil {
		t.Fatalf("ApproveHandoffWireRun ext: %v", err)
	}
	if approved.Receipt.Status != HandoffRunStatusDispatched {
		t.Fatalf("approved receipt = %+v, want dispatched", approved.Receipt)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomExt).Scan(&extMsgCount); err != nil {
		t.Fatal(err)
	}
	if extMsgCount != 1 {
		t.Fatalf("expected 1 authorized handoff message in roomExt after approval, got %d", extMsgCount)
	}

	// 2. Wire roomSrc (on_approval) -> roomSafe (requireOwnerApproval=false, no external bridge),
	// connect typedcard.Service.OnDecisionSettled -> svc.OnDecisionSettled, and decide a real card!
	tcSvc := typedcard.New(pool)
	tcSvc.OnDecisionSettled(func(cbCtx context.Context, ev typedcard.DecisionSettledEvent) error {
		return svc.OnDecisionSettled(cbCtx, ev.TenantID, ev.DecisionID, ev.RoomID, ev.RequestedByActorID, ev.AlterEgoTaskID, ev.Decision, ev.Status)
	})
	safeWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-pg-safe-approval",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSafe},
		Trigger:               HandoffTriggerOnApproval,
		HandoffPromptTemplate: "Continue verified rollout in internal room",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire safe on_approval: %v", err)
	}

	// Seed a real pending runtime_permission decision card in roomSrc with its T01 payload digest.
	viewJSON := []byte(`{"title":"Approve step","summary":"Test"}`)
	reqJSON := []byte(`{}`)
	digest, err := typedcard.ComputeDecisionPayloadDigest(typedcard.DecisionKindRuntimePermission, viewJSON, reqJSON)
	if err != nil {
		t.Fatalf("ComputeDecisionPayloadDigest: %v", err)
	}
	sealedReq := fmt.Sprintf(`{"payload_digest":%q}`, digest)
	exec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind)
		VALUES ($1,$2,$3,$4,'Permission needed','[{"type":"text","content":"Permission needed"}]'::jsonb,'conversation')`, msgID, tenant, roomSrc, agentA)
	exec(`INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
		VALUES ($1,$2,$3,$4,'personal_notice','decision_requested')`, msgID, tenant, roomSrc, owner)
	exec(`INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,status,request,view)
		VALUES ($1,$2,$3,$4,'runtime_permission',$5,$6,'pending',$7::jsonb,$8::jsonb)`,
		decisionID, tenant, roomSrc, msgID, agentA, owner, sealedReq, string(viewJSON))

	if _, err := tcSvc.DecideDecision(ctx, owner, decisionID, typedcard.DecisionAnswerCommand{
		ExpectedVersion:       1,
		Decision:              "approve",
		ExpectedPayloadDigest: digest,
	}); err != nil {
		t.Fatalf("DecideDecision: %v", err)
	}

	var safeMsgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomSafe).Scan(&safeMsgCount); err != nil {
		t.Fatal(err)
	}
	if safeMsgCount != 1 {
		t.Fatalf("expected on_approval handoff wire to deliver 1 message to roomSafe post-DecideDecision, got %d", safeMsgCount)
	}

	// 3. Remove owner from roomSafe and trigger another handoff -> MUST fail closed with ErrWakeUnauthorized and 0 new messages!
	exec(`DELETE FROM room_members WHERE room_id=$1 AND actor_id=$2`, roomSafe, owner)
	_, triggerErr := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      tenant,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomSrc},
		Trigger:       HandoffTriggerOnApproval,
		SourceEventID: "pg-revoked-approval",
	})
	if !errors.Is(triggerErr, ErrWakeUnauthorized) {
		t.Fatalf("revoked member handoff err = %v, want ErrWakeUnauthorized", triggerErr)
	}
	var safeMsgAfter int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, roomSafe).Scan(&safeMsgAfter); err != nil {
		t.Fatal(err)
	}
	if safeMsgAfter != safeMsgCount {
		t.Fatalf("revoked member wrote unauthorized message into roomSafe: before=%d after=%d", safeMsgCount, safeMsgAfter)
	}
	_ = safeWire
}
