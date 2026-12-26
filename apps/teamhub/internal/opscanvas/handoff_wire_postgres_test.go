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

// TestHandoffWirePrivateThreadAndDirectSideChatCrossTrustPostgres verifies P2-2
// against real migrated PostgreSQL: BOTH a Thread inside a private DM room
// (parent_room_id set, direct_human_actor_id NULL) AND a standard Side Chat of
// a Direct room (side_chat_of_room_id set, side_chat_kind='standard',
// direct_human_actor_id NULL) targeting a multi-human shared room MUST suspend
// as awaiting_approval with reasonCode="cross_trust_domain" even when
// requireOwnerApproval=false.
func TestHandoffWirePrivateThreadAndDirectSideChatCrossTrustPostgres(t *testing.T) {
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
	tenant := "ten_hwct_" + suffix
	owner := "human_o_" + suffix
	colleague := "human_c_" + suffix
	agentA := "agent_a_" + suffix
	dmRoom := "room_dm_" + suffix
	rootMsg := "msg_root_" + suffix
	threadRoom := "room_thr_" + suffix
	sideChatRoom := "room_sc_" + suffix
	sharedRoom := "room_shr_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		for _, table := range []string{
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
		_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id IN ($1,$2)", owner, colleague)
	}()

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x')`, owner, colleague)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Owner',$1,NULL),
		($2,$4,'human','Colleague',$2,NULL),
		($3,$4,'agent','Agent A',NULL,'agent-'||$3)`, owner, colleague, agentA, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES ($1,$2,$1,'active','Test A','test-model',$3,'comp_1','codex','grant_1')`, agentA, tenant, owner)

	// 1. Direct DM room (private: direct_human_actor_id = owner, direct_agent_actor_id = agentA).
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES ($1,$2,'DM with Agent A',$3,$3,$4)`, dmRoom, tenant, owner, agentA)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, dmRoom, tenant, owner, agentA)

	// 2. Thread inside the private DM room (parent_room_id = dmRoom, direct_human_actor_id IS NULL, side_chat_kind = 'standard').
	exec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind)
		VALUES ($1,$2,$3,$4,'Private thread root','[{"type":"text","content":"Private thread root"}]'::jsonb,'conversation')`,
		rootMsg, tenant, dmRoom, owner)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,parent_room_id,root_message_id)
		VALUES ($1,$2,'Private DM Thread',$3,$4,$5)`, threadRoom, tenant, owner, dmRoom, rootMsg)

	// 3. Standard Side Chat of the Direct DM room (side_chat_of_room_id = dmRoom, side_chat_kind = 'standard', direct_human_actor_id IS NULL).
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,side_chat_of_room_id,side_chat_kind,owner_human_actor_id)
		VALUES ($1,$2,'DM Side Chat',$3,$4,'standard',$3)`, sideChatRoom, tenant, owner, dmRoom)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, sideChatRoom, tenant, owner, agentA)

	// 4. Multi-human shared room (owner + colleague + agentA).
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id)
		VALUES ($1,$2,'Team Shared Room',$3)`, sharedRoom, tenant, owner)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3),($1,$2,$5,'member',$3)`,
		sharedRoom, tenant, owner, colleague, agentA)

	now := time.Now().UTC()
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})
	svc := New(Config{
		Pool:                    pool,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		Now:                     func() time.Time { return now },
	})
	scope := Scope{AccountID: owner, TenantID: tenant, HumanActorID: owner}

	for _, tc := range []struct {
		name     string
		sourceID string
		eventID  string
	}{
		{name: "thread_in_private_dm", sourceID: threadRoom, eventID: "evt-thr-ct"},
		{name: "standard_side_chat_of_dm", sourceID: sideChatRoom, eventID: "evt-sc-ct"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: tc.sourceID},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: sharedRoom},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Forward private notes into team room",
				RequireOwnerApproval:  boolPtr(false),
			}); err != nil {
				t.Fatalf("CreateHandoffWire %s: %v", tc.name, err)
			}
			receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      tenant,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: tc.sourceID},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: tc.eventID,
			})
			if err != nil {
				t.Fatalf("TriggerHandoff %s: %v", tc.name, err)
			}
			if len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingApproval || receipts[0].ReasonCode != "cross_trust_domain" {
				t.Fatalf("%s MUST suspend as awaiting_approval(cross_trust_domain), got %+v", tc.name, receipts)
			}
		})
	}

	var sharedMsgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE room_id=$1`, sharedRoom).Scan(&sharedMsgCount); err != nil {
		t.Fatal(err)
	}
	if sharedMsgCount != 0 {
		t.Fatalf("private-to-shared cross-trust wires MUST NOT dispatch without approval; got %d messages", sharedMsgCount)
	}
}

// TestHandoffWireCrossKindRoomAgentLoopRegressionPostgres verifies P1-1 against
// real migrated PostgreSQL: BOTH room:R -> agent:A AND agent:A -> room:R in a
// shared room propagate durable lineage via agent_runtime wake messages and
// LatestSettledAgentRun readback across distinct fresh RunIDs (run1, run2),
// stopping cleanly at blocked_cycle with zero unbounded self-triggering.
func TestHandoffWireCrossKindRoomAgentLoopRegressionPostgres(t *testing.T) {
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

	for _, tc := range []struct {
		name      string
		wireKind  string
		buildWire func(roomID, agentID string) (HandoffEndpoint, HandoffEndpoint)
	}{
		{
			name:     "room_to_agent",
			wireKind: "r2a",
			buildWire: func(roomID, agentID string) (HandoffEndpoint, HandoffEndpoint) {
				return HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomID},
					HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: agentID}
			},
		},
		{
			name:     "agent_to_room",
			wireKind: "a2r",
			buildWire: func(roomID, agentID string) (HandoffEndpoint, HandoffEndpoint) {
				return HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: agentID},
					HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: roomID}
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			suffix := fmt.Sprintf("%s_%016x", tc.wireKind, time.Now().UnixNano())
			tenant := "ten_hwlp_" + suffix
			owner := "human_o_" + suffix
			agentA := "agent_a_" + suffix
			roomR := "room_r_" + suffix
			ctxKey := "ctx_" + suffix

			exec := func(sql string, args ...any) {
				t.Helper()
				if _, err := pool.Exec(ctx, sql, args...); err != nil {
					t.Fatalf("exec %q: %v", sql, err)
				}
			}
			defer func() {
				_, _ = pool.Exec(ctx, "DELETE FROM agent_local_run_inputs WHERE context_key=$1", ctxKey)
				_, _ = pool.Exec(ctx, "DELETE FROM agent_runtime_inputs WHERE context_key=$1", ctxKey)
				_, _ = pool.Exec(ctx, "DELETE FROM agent_local_runs WHERE context_key=$1", ctxKey)
				_, _ = pool.Exec(ctx, "DELETE FROM agent_execution_contexts WHERE context_key=$1", ctxKey)
				for _, table := range []string{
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
				($1,$3,'human','Owner',$1,NULL),
				($2,$3,'agent','Agent A',NULL,'agent-'||$2)`, owner, agentA, tenant)
			exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
				VALUES ($1,$2,$1,'active','Test A','test-model',$3,'comp_1','codex','grant_1')`, agentA, tenant, owner)
			exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Shared Room R',$3)`, roomR, tenant, owner)
			exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
				($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomR, tenant, owner, agentA)
			exec(`INSERT INTO agent_execution_contexts(
				context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,room_kind,membership_epoch_id
			) VALUES ($1,$2,$3,$3,'meta','active',$4,'collaboration',$5)`, ctxKey, tenant, agentA, roomR, "epoch_"+suffix)

			now := time.Now().UTC()
			dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})
			svc := New(Config{
				Pool:                    pool,
				DataRoot:                t.TempDir(),
				HandoffDispatchCallback: dispatcher.DispatchHandoff,
				Now:                     func() time.Time { return now },
			})
			scope := Scope{AccountID: owner, TenantID: tenant, HumanActorID: owner}

			src, dst := tc.buildWire(roomR, agentA)
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                src,
				Target:                dst,
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Continue after settlement",
				RequireOwnerApproval:  boolPtr(false),
			}); err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}

			// Step 1: Real run1 completes in roomR -> OnAgentWorkSettled fires hop 1 ONCE.
			run1Time := now.Add(-10 * time.Second)
			exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id)
				VALUES ($1,$2,'succeeded','{}'::jsonb,$3,$3,$3,$3,$4)`,
				"run1_"+suffix, ctxKey, run1Time, roomR)

			if err := svc.OnAgentWorkSettled(ctx, tenant, agentA); err != nil {
				t.Fatalf("OnAgentWorkSettled run1: %v", err)
			}

			var wakeMsgID, wakeBody string
			if err := pool.QueryRow(ctx, `
SELECT id, body FROM messages
WHERE tenant_id=$1 AND room_id=$2 AND message_kind='agent_runtime'
ORDER BY created_at DESC LIMIT 1`, tenant, roomR).Scan(&wakeMsgID, &wakeBody); err != nil {
				t.Fatalf("expected 1 agent_runtime wake message after run1: %v", err)
			}
			parsed, ok := parseHandoffLineageFromMessage(wakeBody)
			if !ok || parsed == nil || parsed.HopCount != 1 {
				t.Fatalf("wake message missing durable lineage: ok=%t parsed=%+v body=%q", ok, parsed, wakeBody)
			}

			// Step 2: Agent executes wakeMsgID as fresh run2 in roomR and settles!
			// Link wakeMsgID via real agent_runtime_inputs + agent_local_run_inputs rows.
			run2ID := "run2_" + suffix
			run2Time := now
			exec(`INSERT INTO agent_local_runs(run_id,context_key,status,terminal,created_at,updated_at,started_at,finished_at,status_room_id)
				VALUES ($1,$2,'succeeded','{}'::jsonb,$3,$3,$3,$3,$4)`,
				run2ID, ctxKey, run2Time, roomR)
			exec(`INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,source_kind,source_message_id,status,local_run_id)
				VALUES ($1,$2,'{}'::jsonb,decode(repeat('ab',32),'hex'),'inbox',$3,'handled',$4)`,
				ctxKey, "inp_"+suffix, wakeMsgID, run2ID)
			exec(`INSERT INTO agent_local_run_inputs(run_id,context_key,input_id,relation,ordinal)
				VALUES ($1,$2,$3,'initial',0)`, run2ID, ctxKey, "inp_"+suffix)

			if err := svc.OnAgentWorkSettled(ctx, tenant, agentA); err != nil {
				t.Fatalf("OnAgentWorkSettled run2: %v", err)
			}

			var msgCount int
			if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2 AND message_kind='agent_runtime'`, tenant, roomR).Scan(&msgCount); err != nil {
				t.Fatal(err)
			}
			if msgCount != 1 {
				t.Fatalf("RUNTIME LOOP VIOLATION (%s): expected strictly 1 wake message across run1+run2, got %d", tc.name, msgCount)
			}

			wires, err := svc.ListHandoffWires(ctx, scope)
			if err != nil || len(wires) != 1 || wires[0].LastRunReceipt == nil {
				t.Fatalf("ListHandoffWires after run2: (%+v, %v)", wires, err)
			}
			if wires[0].LastRunReceipt.Status != HandoffRunStatusBlockedCycle ||
				wires[0].LastRunReceipt.ReasonCode != "runtime_cycle_detected" ||
				wires[0].LastRunReceipt.HopCount != 2 {
				t.Fatalf("expected run2 receipt blocked_cycle hop 2, got %+v", wires[0].LastRunReceipt)
			}
		})
	}
}
