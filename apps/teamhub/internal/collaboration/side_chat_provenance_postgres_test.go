package collaboration

import (
	"fmt"
	"log/slog"
	"testing"
	"time"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestSideChatAndTaskSubsessionProvenancePostgreSQL(t *testing.T) {
	ctx := t.Context()
	pool := setupIsolatedReplyTelemetryPool(t)

	objects, err := artifactstore.NewLocalStore(t.TempDir(), 4<<20)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}
	docs := document.NewWithObjectStore(pool, objects)
	cards := typedcard.New(pool)
	svc := New(pool, objects, docs, cards, make([]byte, 32), slog.Default())
	queries := store.New(pool)

	suffix := fmt.Sprintf("scp_%d", time.Now().UnixNano())
	tenantID := "ten_" + suffix
	accountID := "acc_" + suffix
	humanActorID := "act_h_" + suffix
	agentActorID := "act_a_" + suffix
	agentOtherActorID := "act_b_" + suffix
	agentMgmtID := "agm_" + suffix
	agentOtherMgmtID := "agm_b_" + suffix
	directRoomID := "room_direct_" + suffix

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, execErr := pool.Exec(ctx, sql, args...); execErr != nil {
			t.Fatalf("exec %q: %v", sql, execErr)
		}
	}

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES($1,$2,'x')`, accountID, accountID+"@example.com")
	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Owner',$5,NULL),
		($2,$4,'agent','AnotherMe',NULL,'@anotherme-'||$2),
		($3,$4,'agent','HelperB',NULL,'@helperb-'||$3)`,
		humanActorID, agentActorID, agentOtherActorID, tenantID, accountID)
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
		created_by_actor_id,agent_type,represented_human_actor_id,computer_id,local_runtime_type,workspace_grant_id
	) VALUES
		($1,$3,$4,'active','AnotherMe instructions.','localmodels-lib-qwen/Qwen3-14B',$6,'anotherme',$6,'comp_1','pi','grant_1'),
		($2,$3,$5,'active','HelperB instructions.','localmodels-lib-qwen/Qwen3-14B',$6,'general',NULL,'comp_1','pi','grant_1')`,
		agentActorID, agentOtherActorID, tenantID, agentMgmtID, agentOtherMgmtID, humanActorID)
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES($1,$2,'Direct AnotherMe',$3,$3,$4)`,
		directRoomID, tenantID, humanActorID, agentActorID)
	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),
		($1,$2,$4,'member',$3)`,
		directRoomID, tenantID, humanActorID, agentActorID)

	seedAgentMessageEvent := func(roomID, msgID, eventID string, seq int64, body string) {
		t.Helper()
		mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind)
			VALUES($1,$2,$3,$4,$5,$6::jsonb,'conversation')`,
			msgID, tenantID, roomID, agentActorID, body, `[{"type":"text","content":"`+body+`"}]`)
		mustExec(`INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload)
			VALUES($1,$2,$3,$4,'message.created',$5,$6,'{}'::jsonb)`,
			eventID, tenantID, roomID, seq, agentActorID, msgID)
		mustExec(`UPDATE messages SET room_seq=$1, mentioned_actor_ids=ARRAY[$2]::text[] WHERE id=$3`, seq, humanActorID, msgID)
	}

	phone := store.ListPushTargetsForRoomRow{
		ID:                 "phone_1",
		AccountID:          accountID,
		HumanActorID:       humanActorID,
		PushReplies:        true,
		PushDecisions:      true,
		ReadThroughRoomSeq: 1,
	}

	// 1. Agent-created Side Chat (via CreateSideChatByAgentWithOperationID):
	//    - rooms.created_by_actor_id == agentActorID (kind = 'agent')
	//    - SideChatSummary.SubsessionOrigin == agent_spawned
	//    - GetMobilePushMessage returns subsession_origin = 'agent_spawned'
	//    - Ordinary reply silenced when default OFF, notifies when ON
	//    - Approval decision in the SAME Side Chat penetrates even when OFF!
	agentTitle := "Agent Background Research"
	agentSideChat, err := svc.CreateSideChatByAgentWithOperationID(ctx, accountID, agentActorID, directRoomID, httpapi.SideChatCreateRequest{
		Title: &agentTitle,
	}, "op_agent_sc_"+suffix)
	if err != nil {
		t.Fatalf("CreateSideChatByAgentWithOperationID: %v", err)
	}
	if agentSideChat.SubsessionOrigin == nil || *agentSideChat.SubsessionOrigin != httpapi.SubsessionOriginAgentSpawned {
		t.Fatalf("agent SideChatSummary.SubsessionOrigin = %v, want %q", agentSideChat.SubsessionOrigin, httpapi.SubsessionOriginAgentSpawned)
	}
	var agentSideChatCreator string
	if err := pool.QueryRow(ctx, `SELECT created_by_actor_id FROM rooms WHERE id=$1`, agentSideChat.Id).Scan(&agentSideChatCreator); err != nil {
		t.Fatalf("read agent side chat creator: %v", err)
	}
	if agentSideChatCreator != agentActorID {
		t.Fatalf("agent side chat created_by_actor_id = %q, want %q", agentSideChatCreator, agentActorID)
	}

	agentReplyMsgID := "msg_agent_sc_reply_" + suffix
	agentReplyEvtID := "evt_agent_sc_reply_" + suffix
	seedAgentMessageEvent(agentSideChat.Id, agentReplyMsgID, agentReplyEvtID, 10, "Background research finished")
	agentFacts, err := queries.GetMobilePushMessage(ctx, agentReplyEvtID)
	if err != nil {
		t.Fatalf("GetMobilePushMessage(agent side chat): %v", err)
	}
	if agentFacts.SubsessionOrigin != "agent_spawned" {
		t.Fatalf("agent side chat SQL subsession_origin = %q, want %q", agentFacts.SubsessionOrigin, "agent_spawned")
	}
	if got := mobilepush.ClassifyWithPolicy(agentFacts, phone, false); got != "" {
		t.Fatalf("agent side chat ordinary reply default off: got %q, want empty (quiet)", got)
	}
	if got := mobilepush.ClassifyWithPolicy(agentFacts, phone, true); got != mobilepush.KindMessage {
		t.Fatalf("agent side chat ordinary reply opted-in on: got %q, want %q", got, mobilepush.KindMessage)
	}

	// Approval decision inside the SAME agent-created Side Chat penetrates unconditionally.
	agentApprovalMsgID := "msg_agent_sc_dec_" + suffix
	agentApprovalEvtID := "evt_agent_sc_dec_" + suffix
	seedAgentMessageEvent(agentSideChat.Id, agentApprovalMsgID, agentApprovalEvtID, 11, "Approve external write")
	mustExec(`INSERT INTO message_cards(message_id,tenant_id,room_id,decision_owner_actor_id,card_type,intent)
		VALUES($1,$2,$3,$4,'personal_notice','decision_requested')`,
		agentApprovalMsgID, tenantID, agentSideChat.Id, humanActorID)
	mustExec(`INSERT INTO decisions(id,tenant_id,room_id,message_id,kind,requested_by_actor_id,decider_actor_id,status,request,view)
		VALUES($1,$2,$3,$4,'connector_write',$5,$6,'pending','{}'::jsonb,'{}'::jsonb)`,
		"dec_sc_"+suffix, tenantID, agentSideChat.Id, agentApprovalMsgID, agentActorID, humanActorID)
	approvalFacts, err := queries.GetMobilePushMessage(ctx, agentApprovalEvtID)
	if err != nil {
		t.Fatalf("GetMobilePushMessage(agent side chat approval): %v", err)
	}
	if approvalFacts.SubsessionOrigin != "agent_spawned" {
		t.Fatalf("approval SQL subsession_origin = %q, want agent_spawned", approvalFacts.SubsessionOrigin)
	}
	if got := mobilepush.ClassifyWithPolicy(approvalFacts, phone, false); got != mobilepush.KindDecision {
		t.Fatalf("agent side chat approval default off: got %q, want %q", got, mobilepush.KindDecision)
	}

	// 2. Human-created Side Chat bound to an Agent-created NON-task Work Item (kind='issue'):
	//    - Must remain 'user_initiated' (NEVER misclassified as 'agent_spawned' via the bound issue!)
	//    - Ordinary reply MUST notify even when sub-session completions are OFF.
	issueWorkItemID := "wi_issue_" + suffix
	mustExec(`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id)
		VALUES($1,$2,1,'issue','Agent-filed issue',$3,$3)`,
		issueWorkItemID, tenantID, agentActorID)
	humanTitle := "Human Discussing Agent Issue"
	humanSideChat, err := svc.CreateSideChat(ctx, accountID, directRoomID, httpapi.SideChatCreateRequest{
		Title:      &humanTitle,
		WorkItemId: &issueWorkItemID,
	})
	if err != nil {
		t.Fatalf("CreateSideChat(human + agent non-task work item): %v", err)
	}
	if humanSideChat.SubsessionOrigin == nil || *humanSideChat.SubsessionOrigin != httpapi.SubsessionOriginUserInitiated {
		t.Fatalf("human SideChatSummary.SubsessionOrigin = %v, want %q", humanSideChat.SubsessionOrigin, httpapi.SubsessionOriginUserInitiated)
	}
	humanReplyMsgID := "msg_human_sc_reply_" + suffix
	humanReplyEvtID := "evt_human_sc_reply_" + suffix
	seedAgentMessageEvent(humanSideChat.Id, humanReplyMsgID, humanReplyEvtID, 10, "Here is my reply in your side chat")
	humanFacts, err := queries.GetMobilePushMessage(ctx, humanReplyEvtID)
	if err != nil {
		t.Fatalf("GetMobilePushMessage(human side chat bound to agent issue): %v", err)
	}
	if humanFacts.SubsessionOrigin != "user_initiated" {
		t.Fatalf("human side chat bound to agent non-task work item SQL subsession_origin = %q, want %q", humanFacts.SubsessionOrigin, "user_initiated")
	}
	if got := mobilepush.ClassifyWithPolicy(humanFacts, phone, false); got != mobilepush.KindMessage {
		t.Fatalf("human side chat reply default off: got %q, want %q (must never be silenced)", got, mobilepush.KindMessage)
	}

	// 3. Delegated background Task Work Room (non-side-chat room + work_item kind='task' + task_source_key='task_delegation:...'):
	//    - GetMobilePushMessage returns 'agent_spawned'
	//    - Ordinary reply silenced when OFF; notifies when ON.
	taskWorkItemID := "wi_task_" + suffix
	taskWorkRoomID := "room_task_" + suffix
	taskTx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin delegated task tx: %v", err)
	}
	if _, err := taskTx.Exec(ctx, `INSERT INTO work_items(
		id,tenant_id,number,kind,state,title,created_by_actor_id,updated_by_actor_id,
		task_source_key,task_execution_generation,task_execution_status,task_execution_revision,
		task_desired_control,task_control_revision,task_control_settled_revision,
		task_execution_updated_at,task_next_reconcile_at,task_lease_generation
	) VALUES($1,$2,2,'task','in_progress','Delegated background task',$3,$3,'task_delegation:op_1',1,'running',1,'run',0,0,now(),now(),0)`,
		taskWorkItemID, tenantID, humanActorID); err != nil {
		_ = taskTx.Rollback(ctx)
		t.Fatalf("insert delegated task work item: %v", err)
	}
	if _, err := taskTx.Exec(ctx, `INSERT INTO task_execution_generations(
		task_id,tenant_id,generation,result_agent_actor_id,spec,spec_hash
	) VALUES($1,$2,1,$3,'{}',decode(repeat('00',32),'hex'))`,
		taskWorkItemID, tenantID, agentActorID); err != nil {
		_ = taskTx.Rollback(ctx)
		t.Fatalf("insert task_execution_generations: %v", err)
	}
	if _, err := taskTx.Exec(ctx, `INSERT INTO task_execution_participants(
		task_id,tenant_id,generation,actor_id,agent_management_id,execution_context_ref
	) VALUES($1,$2,1,$3,$4,jsonb_build_object('kind','alter_ego','agentId',$4::text,'taskId',$1::text))`,
		taskWorkItemID, tenantID, agentActorID, agentMgmtID); err != nil {
		_ = taskTx.Rollback(ctx)
		t.Fatalf("insert task_execution_participants: %v", err)
	}
	if err := taskTx.Commit(ctx); err != nil {
		t.Fatalf("commit delegated task tx: %v", err)
	}
	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Task Work Room',$3)`,
		taskWorkRoomID, tenantID, humanActorID)
	mustExec(`INSERT INTO work_item_room_links(work_item_id,tenant_id,link_type,room_id,linked_by_actor_id)
		VALUES($1,$2,'work',$3,$4)`,
		taskWorkItemID, tenantID, taskWorkRoomID, humanActorID)
	taskReplyMsgID := "msg_task_reply_" + suffix
	taskReplyEvtID := "evt_task_reply_" + suffix
	seedAgentMessageEvent(taskWorkRoomID, taskReplyMsgID, taskReplyEvtID, 10, "Delegated task finished")
	taskFacts, err := queries.GetMobilePushMessage(ctx, taskReplyEvtID)
	if err != nil {
		t.Fatalf("GetMobilePushMessage(delegated task work room): %v", err)
	}
	if taskFacts.SubsessionOrigin != "agent_spawned" {
		t.Fatalf("delegated task work room SQL subsession_origin = %q, want agent_spawned", taskFacts.SubsessionOrigin)
	}
	if got := mobilepush.ClassifyWithPolicy(taskFacts, phone, false); got != "" {
		t.Fatalf("delegated task work room default off: got %q, want empty", got)
	}

	// 4. Agent spawning a Side Chat on another Agent's 1:1 Direct Room:
	//    - Stamps created_by_actor_id = agentOtherActorID (subsession_origin = agent_spawned)
	//    - ExcludeCreatorFromMembers prevents spuriously admitting agentOtherActorID into the 1:1 room.
	crossTitle := "Cross-Agent Spawned Side Chat"
	crossSideChat, err := svc.CreateSideChatByAgentWithOperationID(ctx, accountID, agentOtherActorID, directRoomID, httpapi.SideChatCreateRequest{
		Title: &crossTitle,
	}, "op_cross_sc_"+suffix)
	if err != nil {
		t.Fatalf("CreateSideChatByAgentWithOperationID(cross-agent): %v", err)
	}
	if crossSideChat.SubsessionOrigin == nil || *crossSideChat.SubsessionOrigin != httpapi.SubsessionOriginAgentSpawned {
		t.Fatalf("cross-agent SideChatSummary.SubsessionOrigin = %v, want agent_spawned", crossSideChat.SubsessionOrigin)
	}
	var memberCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM active_room_members WHERE room_id=$1`, crossSideChat.Id).Scan(&memberCount); err != nil {
		t.Fatalf("count cross-agent side chat members: %v", err)
	}
	if memberCount != 2 {
		t.Fatalf("cross-agent 1:1 side chat active_room_members count = %d, want 2 (human + direct peer only)", memberCount)
	}
}
