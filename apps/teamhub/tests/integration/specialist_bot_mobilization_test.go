package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

type registeredSpecialistFixture struct {
	actorID           string
	agentManagementID string
	token             string
}

func registerGeneralSpecialist(
	t *testing.T,
	env *testEnv,
	sponsor *http.Client,
	tenantID, name, instructions, idemKey string,
) registeredSpecialistFixture {
	t.Helper()
	status, _, body := env.request(sponsor, http.MethodPost, "/v0/tenants/"+tenantID+"/agents", map[string]any{
		"name":         name,
		"instructions": instructions,
		"runtime":      fixtureRuntime("gpt-5"),
	}, idemKey)
	if status != http.StatusCreated {
		t.Fatalf("register specialist %s=%d %s", name, status, body)
	}
	var created tenantAgentUpdateView
	decode(t, body, &created)
	issued, err := agentcredential.New(env.pool).IssueManaged(t.Context(), created.AgentManagementID, name+" CLI")
	if err != nil {
		t.Fatalf("issue credential for %s: %v", name, err)
	}
	return registeredSpecialistFixture{
		actorID:           created.Actor.ID,
		agentManagementID: created.AgentManagementID,
		token:             issued.AccessToken,
	}
}

func doAgentAPIJSON(
	t *testing.T,
	env *testEnv,
	method, path, token string,
	payload any,
	headers ...http.Header,
) (int, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal agent API body: %v", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, env.server.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("new agent API request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for _, h := range headers {
		for k, values := range h {
			for _, v := range values {
				req.Header.Add(k, v)
			}
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do agent API request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read agent API response: %v", err)
	}
	return resp.StatusCode, raw
}

func seedCrossSponsorGeneralAgent(t *testing.T, env *testEnv, actorID, sponsorActorID string) string {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES($1, $2, 'agent', $1, '@'||replace($1, '_', '-'))
		ON CONFLICT (id) DO NOTHING`, actorID, acmeTenant); err != nil {
		t.Fatalf("seed cross-sponsor actor %s: %v", actorID, err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, agent_management_id, status,
			instructions, runtime_model, created_by_actor_id,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope
		) VALUES($1, $2, 'general', 'management-'||$1, 'active',
			'Work for another sponsor.', 'gpt-5', $3,
			'computer_fixture', 'codex', 'grant_files', 'workspace')
		ON CONFLICT (actor_id) DO NOTHING`, actorID, acmeTenant, sponsorActorID); err != nil {
		t.Fatalf("seed cross-sponsor registration %s: %v", actorID, err)
	}
	return actorID
}

func seedOtherTenantAgent(t *testing.T, env *testEnv) string {
	t.Helper()
	const (
		otherTenantID = "tenant_other_mobilization"
		otherActorID  = "actor_other_tenant_specialist"
		otherHumanID  = "actor_other_tenant_human"
		otherMgmtID   = "agent_mgmt_other_tenant_spec"
	)
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO actors(id, tenant_id, kind, display_name, handle)
		VALUES($1, $3, 'human', 'Other Human', NULL),
		      ($2, $3, 'agent', 'Other Specialist', '@other-specialist')
		ON CONFLICT (id) DO NOTHING`,
		otherHumanID, otherActorID, otherTenantID); err != nil {
		t.Fatalf("seed other tenant actors: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, agent_management_id, status,
			instructions, runtime_model, created_by_actor_id,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope
		) VALUES($1, $2, 'general', $3, 'active', 'Other tenant.', 'gpt-5', $4,
			'computer_other', 'codex', 'grant_other', 'workspace')
		ON CONFLICT (actor_id) DO NOTHING`,
		otherActorID, otherTenantID, otherMgmtID, otherHumanID); err != nil {
		t.Fatalf("seed other tenant registration: %v", err)
	}
	return otherActorID
}

func TestSpecialistTaskDelegationLifecycleAndSecurityBoundaries(t *testing.T) {
	allowParallelIntegrationTest(t)

	management := &recordingAgentManagement{}
	env, alice := newAgentProfileMcpEnv(t, management)
	seedPeerHumanActor(t, env.pool)

	coordinator := registerGeneralSpecialist(t, env, alice, acmeTenant, "Coordinator Bot", "Coordinate work.", "reg-coord-p1")
	specialist := registerGeneralSpecialist(t, env, alice, acmeTenant, "Security Auditor", "Audit security.", "reg-spec-p1")
	inactiveSpec := registerGeneralSpecialist(t, env, alice, acmeTenant, "Archived Auditor", "Retired.", "reg-inactive-p1")
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations SET status='revoked' WHERE actor_id=$1`, inactiveSpec.actorID); err != nil {
		t.Fatal(err)
	}
	bobAgentActorID := seedCrossSponsorGeneralAgent(t, env, "actor_bob_specialist_p1", "actor_acme_bob")
	otherTenantAgent := seedOtherTenantAgent(t, env)

	// Coordinator's Direct Room with Sponsor Alice.
	coordDirect := requestDirectRoom(alice, env.server.URL, coordinator.actorID)
	if coordDirect.err != nil || coordDirect.roomID == "" {
		t.Fatalf("coordinator direct room=%+v", coordDirect)
	}
	roomHeaders := taskDelegationRoomContext(coordDirect.roomID)

	// 1. Happy path: Coordinator delegates Task to Sponsor-owned specialist Agent.
	status, body := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("spec-task-1"),
		"name":          "Audit auth boundaries",
		"requirement":   "Review cross-agent permissions and report findings.",
		"agent_id":      specialist.actorID,
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("delegate to specialist=%d %s", status, body)
	}
	var created struct {
		Accepted         bool   `json:"accepted"`
		TaskID           string `json:"task_id"`
		AssigneeAgentID  string `json:"assignee_agent_id"`
		Status           string `json:"status"`
		DuplicateRequest bool   `json:"duplicate_request"`
	}
	decode(t, body, &created)
	if !created.Accepted || created.TaskID == "" || created.AssigneeAgentID != specialist.actorID || created.Status != "running" || created.DuplicateRequest {
		t.Fatalf("unexpected specialist task create response: %+v", created)
	}

	// Idempotent replay returns duplicate_request=true and exact same assignee_agent_id.
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("spec-task-1"),
		"name":          "Audit auth boundaries",
		"requirement":   "Review cross-agent permissions and report findings.",
		"agent_id":      specialist.actorID,
	}, roomHeaders)
	var replayed struct {
		TaskID           string `json:"task_id"`
		AssigneeAgentID  string `json:"assignee_agent_id"`
		DuplicateRequest bool   `json:"duplicate_request"`
	}
	if status != http.StatusOK || json.Unmarshal(body, &replayed) != nil || !replayed.DuplicateRequest ||
		replayed.TaskID != created.TaskID || replayed.AssigneeAgentID != specialist.actorID {
		t.Fatalf("replay=%d %s", status, body)
	}

	// Mutated replay with different agent_id returns 409 conflict.
	status, _ = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("spec-task-1"),
		"name":          "Audit auth boundaries",
		"requirement":   "Review cross-agent permissions and report findings.",
		"agent_id":      coordinator.actorID,
	}, roomHeaders)
	if status != http.StatusConflict {
		t.Fatalf("mutated replay status=%d want 409", status)
	}

	// Verify DB execution identity (specialist) vs coordinator ownership (coordinator).
	if got := countRows(t, env, `SELECT count(*) FROM task_execution_participants
		WHERE task_id=$1 AND generation=1 AND actor_id=$2 AND agent_management_id=$3
		  AND execution_context_ref->>'kind'='alter_ego' AND execution_context_ref->>'agentId'=$3`,
		created.TaskID, specialist.actorID, specialist.agentManagementID); got != 1 {
		t.Fatalf("specialist AlterEgo participant rows=%d want 1", got)
	}
	if got := countRows(t, env, `SELECT count(*) FROM work_item_assignments
		WHERE work_item_id=$1 AND actor_id=$2`, created.TaskID, specialist.actorID); got != 1 {
		t.Fatalf("specialist assignment rows=%d want 1", got)
	}
	expectedCoordinatorKey := fmt.Sprintf(`["meta",%q,"room",%q]`, coordinator.agentManagementID, coordDirect.roomID)
	if got := countRows(t, env, `SELECT count(*) FROM task_execution_generations generation
		JOIN task_meta_callbacks cb ON cb.task_id=generation.task_id AND cb.generation=generation.generation
		WHERE generation.task_id=$1 AND generation.result_agent_actor_id=$2
		  AND generation.coordinator_actor_id=$3 AND generation.coordinator_context_key=$4
		  AND cb.coordinator_actor_id=$3 AND cb.coordinator_context_key=$4`,
		created.TaskID, specialist.actorID, coordinator.actorID, expectedCoordinatorKey); got != 1 {
		t.Fatalf("coordinator/result split rows=%d want 1", got)
	}

	// 2. Drive real Task Worker turn under specialist identity -> callback reaches Coordinator Meta!
	worker := claimDelegatedTask(t, env, created.TaskID, "worker-specialist")
	effect := taskEffectByOperation(t, worker.bundle, "submit_agent_turn", "pending")
	worker.transition("begin_effect_dispatch", map[string]any{"effect_id": effect.ID})
	worker.transition("record_agent_turn", map[string]any{
		"effect_id": effect.ID,
		"participant_runs": []map[string]any{{
			"actor_id":            specialist.actorID,
			"agent_management_id": specialist.agentManagementID,
			"agent_run_ref":       "run_spec_1",
		}},
	})
	specContextKey, _ := json.Marshal([]string{"alter_ego", specialist.agentManagementID, created.TaskID})
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_execution_contexts(context_key,context_kind,agent_management_id,agent_actor_id,tenant_id,task_id,target_residency)
		VALUES($1,'alter_ego',$2,$3,$4,$5,'active') ON CONFLICT (context_key) DO NOTHING`,
		string(specContextKey), specialist.agentManagementID, specialist.actorID, acmeTenant, created.TaskID); err != nil {
		t.Fatal(err)
	}
	terminalJSON, _ := json.Marshal(map[string]any{"type": "succeeded", "finalResponse": "All Sponsor boundaries verified cleanly."})
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO agent_local_runs(run_id,context_key,status,terminal,started_at,finished_at)
		VALUES('run_spec_1',$1,'succeeded',$2,clock_timestamp(),clock_timestamp())`,
		string(specContextKey), terminalJSON); err != nil {
		t.Fatal(err)
	}
	worker.endTurn(effect.ID, "run_spec_1", "succeeded", "")
	worker.advance()

	// Callback message is authored by specialist and readable by Coordinator via task check.
	if got := countRows(t, env, `SELECT count(*) FROM task_meta_callback_messages
		WHERE task_id=$1 AND author_actor_id=$2 AND body LIKE '%All Sponsor boundaries verified cleanly.%'`,
		created.TaskID, specialist.actorID); got != 1 {
		t.Fatalf("specialist callback rows=%d want 1", got)
	}
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks/check", coordinator.token, map[string]any{
		"task_id": created.TaskID,
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("coordinator task check=%d %s", status, body)
	}
	var checked struct {
		Task struct {
			TaskID          string `json:"task_id"`
			AssigneeAgentID string `json:"assignee_agent_id"`
			Status          string `json:"status"`
			LastReport      *struct {
				Body string `json:"body"`
			} `json:"last_report"`
		} `json:"task"`
	}
	decode(t, body, &checked)
	if checked.Task.AssigneeAgentID != specialist.actorID || checked.Task.Status != "idle" ||
		checked.Task.LastReport == nil || checked.Task.LastReport.Body == "" {
		t.Fatalf("unexpected task check: %+v", checked)
	}

	// Coordinator can send follow-up to specialist Task and stop it.
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks/send", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("spec-task-send"),
		"task_id":       created.TaskID,
		"message":       "Double-check the Look Around endpoint too.",
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("coordinator task send=%d %s", status, body)
	}
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks/stop", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("spec-task-stop"),
		"task_id":       created.TaskID,
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("coordinator task stop=%d %s", status, body)
	}

	// 3. Security boundary checks: all cross-boundary attempts must return 403.
	t.Run("rejects cross-Sponsor, cross-Tenant, inactive, non-Sponsor room, and Task Context", func(t *testing.T) {
		// Cross-Sponsor target (Bob's specialist) -> 403.
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("forbid-cross-sponsor"),
			"name":          "Cross sponsor",
			"requirement":   "Forbidden",
			"agent_id":      bobAgentActorID,
		}, roomHeaders); code != http.StatusForbidden {
			t.Fatalf("cross-Sponsor status=%d %s want 403", code, resp)
		}

		// Cross-Tenant target -> 403.
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("forbid-cross-tenant"),
			"name":          "Cross tenant",
			"requirement":   "Forbidden",
			"agent_id":      otherTenantAgent,
		}, roomHeaders); code != http.StatusForbidden {
			t.Fatalf("cross-Tenant status=%d %s want 403", code, resp)
		}

		// Inactive specialist -> 403.
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("forbid-inactive"),
			"name":          "Inactive",
			"requirement":   "Forbidden",
			"agent_id":      inactiveSpec.actorID,
		}, roomHeaders); code != http.StatusForbidden {
			t.Fatalf("inactive target status=%d %s want 403", code, resp)
		}

		// Room where Sponsor Alice is NOT an active member -> 403.
		noSponsorRoom := createPrivateRoom(t, env, alice, "No sponsor room", "p1-no-sponsor-room")
		if code, resp := putRoomMember(t, env, alice, noSponsorRoom, coordinator.actorID, "member"); code != http.StatusOK {
			t.Fatalf("add coordinator to room=%d %s", code, resp)
		}
		if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE actor_id='actor_acme_alice' AND room_id=$1`, noSponsorRoom); err != nil {
			t.Fatal(err)
		}
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("forbid-no-sponsor-room"),
			"name":          "No sponsor",
			"requirement":   "Forbidden",
			"agent_id":      specialist.actorID,
		}, taskDelegationRoomContext(noSponsorRoom)); code != http.StatusForbidden {
			t.Fatalf("no-Sponsor room status=%d %s want 403", code, resp)
		}

		// Task Context (specialist's AlterEgo trying to delegate) -> 403.
		taskCtxHeaders := http.Header{"X-TeamHub-Context-Kind": {"task"}, "X-TeamHub-Context-Id": {created.TaskID}}
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", specialist.token, map[string]any{
			"invocation_id": agentInvocation("forbid-task-ctx"),
			"name":          "From task",
			"requirement":   "Forbidden",
			"agent_id":      coordinator.actorID,
		}, taskCtxHeaders); code != http.StatusForbidden {
			t.Fatalf("Task Context status=%d %s want 403", code, resp)
		}
	})

	// 4. Running Task cap is enforced per target specialist Agent, without blocking Coordinator's self-tasks.
	t.Run("enforces MaxRunningTasks against target specialist Agent", func(t *testing.T) {
		for i := range taskdelegation.MaxRunningTasks {
			code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
				"invocation_id": agentInvocation(fmt.Sprintf("spec-cap-%d", i)),
				"name":          fmt.Sprintf("Cap task %d", i),
				"requirement":   "Keep busy.",
				"agent_id":      specialist.actorID,
			}, roomHeaders)
			if code != http.StatusOK {
				t.Fatalf("cap task %d=%d %s", i, code, resp)
			}
		}
		// Next task beyond MaxRunningTasks for specialist must fail with 409 task_limit_reached.
		code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("spec-cap-overflow"),
			"name":          "Overflow",
			"requirement":   "Should hit cap.",
			"agent_id":      specialist.actorID,
		}, roomHeaders)
		wantMessage := fmt.Sprintf("This Agent already has %d running Tasks", taskdelegation.MaxRunningTasks)
		if code != http.StatusConflict || !strings.Contains(string(resp), `"task_limit_reached"`) || !strings.Contains(string(resp), wantMessage) {
			t.Fatalf("specialist cap overflow status=%d %s want 409 with %q", code, resp, wantMessage)
		}
		// Coordinator's own self-task still succeeds because cap is counted on executing Agent.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("coord-self-after-spec-cap"),
			"name":          "Coordinator own task",
			"requirement":   "Independent of specialist cap.",
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("coordinator self-task after specialist cap=%d %s", code, resp)
		}
	})
}

func TestSpecialistAgentDispatchDirectAndTaskModes(t *testing.T) {
	allowParallelIntegrationTest(t)

	management := &recordingAgentManagement{}
	env, alice := newAgentProfileMcpEnv(t, management)
	seedPeerHumanActor(t, env.pool)

	coordinator := registerGeneralSpecialist(t, env, alice, acmeTenant, "Command Center", "Orchestrate specialists.", "reg-coord-p2")
	specialist := registerGeneralSpecialist(t, env, alice, acmeTenant, "Release Bot", "Ship releases.", "reg-spec-p2")
	bobAgentActorID := seedCrossSponsorGeneralAgent(t, env, "actor_bob_specialist_p2", "actor_acme_bob")
	otherTenantAgent := seedOtherTenantAgent(t, env)

	coordDirect := requestDirectRoom(alice, env.server.URL, coordinator.actorID)
	if coordDirect.err != nil || coordDirect.roomID == "" {
		t.Fatalf("coordinator direct room=%+v", coordDirect)
	}
	roomHeaders := taskDelegationRoomContext(coordDirect.roomID)

	// 1. Direct mode (default): ensures specialist's Direct Room and posts Coordinator-attributed wake message.
	status, body := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-direct-1"),
		"agent_id":      specialist.actorID,
		"content":       "Prepare the v2.1 release checklist right away.",
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("dispatch direct=%d %s", status, body)
	}
	var directResp struct {
		Accepted         bool   `json:"accepted"`
		Mode             string `json:"mode"`
		AgentID          string `json:"agent_id"`
		RoomID           string `json:"room_id"`
		MessageID        string `json:"message_id"`
		DuplicateRequest bool   `json:"duplicate_request"`
	}
	decode(t, body, &directResp)
	if !directResp.Accepted || directResp.Mode != "direct" || directResp.AgentID != specialist.actorID ||
		directResp.RoomID == "" || directResp.MessageID == "" || directResp.DuplicateRequest {
		t.Fatalf("unexpected direct dispatch response: %+v", directResp)
	}

	// Verify message attribution (Coordinator, NEVER Sponsor Alice!) and wake disposition ('notify').
	specMetaContextKey := fmt.Sprintf(`["meta",%q,"room",%q]`, specialist.agentManagementID, directResp.RoomID)
	var authorID, disposition string
	var mentioned bool
	if err := env.pool.QueryRow(t.Context(), `
		SELECT m.author_actor_id, d.disposition, d.mentioned
		FROM messages m
		CROSS JOIN LATERAL agent_inbox_message_disposition($1::text, $2::text, $3::text, 'room:'||m.room_id, m.id) d
		WHERE m.id=$4 AND m.room_id=$5`,
		acmeTenant, specialist.actorID, specMetaContextKey, directResp.MessageID, directResp.RoomID).Scan(&authorID, &disposition, &mentioned); err != nil {
		t.Fatalf("inspect dispatched message: %v", err)
	}
	if authorID != coordinator.actorID {
		t.Fatalf("dispatched message author=%q want coordinator %q (must never spoof Sponsor)", authorID, coordinator.actorID)
	}
	if disposition != "notify" || !mentioned {
		t.Fatalf("specialist inbox disposition=%q mentioned=%v want notify/true", disposition, mentioned)
	}
	// Specialist and Sponsor Alice are members of the specialist's Direct Room.
	if got := countRows(t, env, `SELECT count(*) FROM active_room_members WHERE room_id=$1 AND actor_id IN ('actor_acme_alice', $2)`,
		directResp.RoomID, specialist.actorID); got != 2 {
		t.Fatalf("specialist direct room members=%d want 2", got)
	}

	// Idempotent replay returns duplicate_request=true and same IDs; mutated replay returns 409.
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-direct-1"),
		"agent_id":      specialist.actorID,
		"content":       "Prepare the v2.1 release checklist right away.",
	}, roomHeaders)
	var directReplay struct {
		RoomID           string `json:"room_id"`
		MessageID        string `json:"message_id"`
		DuplicateRequest bool   `json:"duplicate_request"`
	}
	if status != http.StatusOK || json.Unmarshal(body, &directReplay) != nil || !directReplay.DuplicateRequest ||
		directReplay.RoomID != directResp.RoomID || directReplay.MessageID != directResp.MessageID {
		t.Fatalf("direct replay=%d %s", status, body)
	}
	status, _ = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-direct-1"),
		"agent_id":      specialist.actorID,
		"content":       "Different content",
	}, roomHeaders)
	if status != http.StatusConflict {
		t.Fatalf("mutated dispatch replay=%d want 409", status)
	}

	// 2. Task mode: delegates specialist Task with auto-derived title when name is omitted.
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-task-1"),
		"agent_id":      specialist.actorID,
		"mode":          "task",
		"content":       "# Release readiness audit\nVerify changelog and build tags.",
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("dispatch task=%d %s", status, body)
	}
	var taskResp struct {
		Accepted bool   `json:"accepted"`
		Mode     string `json:"mode"`
		AgentID  string `json:"agent_id"`
		TaskID   string `json:"task_id"`
		Status   string `json:"status"`
	}
	decode(t, body, &taskResp)
	if !taskResp.Accepted || taskResp.Mode != "task" || taskResp.AgentID != specialist.actorID || taskResp.TaskID == "" || taskResp.Status != "running" {
		t.Fatalf("unexpected task dispatch response: %+v", taskResp)
	}
	if got := countRows(t, env, `SELECT count(*) FROM work_items WHERE id=$1 AND title='Release readiness audit'`, taskResp.TaskID); got != 1 {
		t.Fatalf("auto-derived title rows=%d want 1", got)
	}

	// 3. Security boundary checks.
	if code, _ := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-self-direct"),
		"agent_id":      coordinator.actorID,
		"mode":          "direct",
		"content":       "Self direct is invalid",
	}, roomHeaders); code != http.StatusBadRequest {
		t.Fatalf("self direct dispatch status=%d want 400", code)
	}
	for name, target := range map[string]string{
		"cross-sponsor": bobAgentActorID,
		"cross-tenant":  otherTenantAgent,
	} {
		if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("dispatch-forbid-" + name),
			"agent_id":      target,
			"content":       "Should be forbidden",
		}, roomHeaders); code != http.StatusForbidden {
			t.Fatalf("%s dispatch status=%d %s want 403", name, code, resp)
		}
	}

	// Non-Sponsor room -> 403.
	noSponsorRoom := createPrivateRoom(t, env, alice, "Dispatch no sponsor", "p2-no-sponsor")
	if code, resp := putRoomMember(t, env, alice, noSponsorRoom, coordinator.actorID, "member"); code != http.StatusOK {
		t.Fatalf("add coordinator=%d %s", code, resp)
	}
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE actor_id='actor_acme_alice' AND room_id=$1`, noSponsorRoom); err != nil {
		t.Fatal(err)
	}
	if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-no-sponsor-room"),
		"agent_id":      specialist.actorID,
		"content":       "Forbidden without Sponsor",
	}, taskDelegationRoomContext(noSponsorRoom)); code != http.StatusForbidden {
		t.Fatalf("no-Sponsor room dispatch status=%d %s want 403", code, resp)
	}

	// Task Context -> 403.
	taskCtxHeaders := http.Header{"X-TeamHub-Context-Kind": {"task"}, "X-TeamHub-Context-Id": {taskResp.TaskID}}
	if code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", specialist.token, map[string]any{
		"invocation_id": agentInvocation("dispatch-from-task"),
		"agent_id":      coordinator.actorID,
		"content":       "Forbidden in Task Context",
	}, taskCtxHeaders); code != http.StatusForbidden {
		t.Fatalf("Task Context dispatch status=%d %s want 403", code, resp)
	}
}

func TestCrossAgentRoutineAndLookAroundProvisioning(t *testing.T) {
	allowParallelIntegrationTest(t)

	var (
		mu         sync.Mutex
		dispatched []lookaround.SweepDispatchRequest
	)
	management := &recordingAgentManagement{}
	env, alice := newAgentProfileMcpEnv(t, management, withDeps(func(deps *app.Deps) {
		deps.LookAroundRunner = func(_ context.Context, req lookaround.SweepDispatchRequest) error {
			mu.Lock()
			dispatched = append(dispatched, req)
			mu.Unlock()
			return nil
		}
	}))
	seedPeerHumanActor(t, env.pool)

	coordinator := registerGeneralSpecialist(t, env, alice, acmeTenant, "Ops Coordinator", "Manage ops.", "reg-coord-p3")
	specialist := registerGeneralSpecialist(t, env, alice, acmeTenant, "CI Watcher", "Watch CI.", "reg-spec-p3")
	bobAgentActorID := seedCrossSponsorGeneralAgent(t, env, "actor_bob_specialist_p3", "actor_acme_bob")
	otherTenantAgent := seedOtherTenantAgent(t, env)

	coordDirect := requestDirectRoom(alice, env.server.URL, coordinator.actorID)
	if coordDirect.err != nil || coordDirect.roomID == "" {
		t.Fatalf("coordinator direct room=%+v", coordDirect)
	}
	roomHeaders := taskDelegationRoomContext(coordDirect.roomID)

	// Room without Sponsor Alice for security checks.
	noSponsorRoom := createPrivateRoom(t, env, alice, "P3 no sponsor", "p3-no-sponsor")
	if code, resp := putRoomMember(t, env, alice, noSponsorRoom, coordinator.actorID, "member"); code != http.StatusOK {
		t.Fatalf("add coordinator=%d %s", code, resp)
	}
	if _, err := env.pool.Exec(t.Context(), `DELETE FROM room_members WHERE actor_id='actor_acme_alice' AND room_id=$1`, noSponsorRoom); err != nil {
		t.Fatal(err)
	}
	noSponsorHeaders := taskDelegationRoomContext(noSponsorRoom)

	// Delegated task so we have a real Task Context for Task Context boundary checks.
	status, body := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("p3-task-ctx"),
		"name":          "Context probe",
		"requirement":   "Hold task context.",
		"agent_id":      specialist.actorID,
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("seed task ctx=%d %s", status, body)
	}
	var seededTask struct {
		TaskID string `json:"task_id"`
	}
	decode(t, body, &seededTask)
	taskCtxHeaders := http.Header{"X-TeamHub-Context-Kind": {"task"}, "X-TeamHub-Context-Id": {seededTask.TaskID}}

	// 1. Pillar 3.1: Cross-Agent Routine Provisioning & Lifecycle (--target-agent-id).
	t.Run("routine list, create, pause, enable, update, run, and delete with target_agent_id", func(t *testing.T) {
		// Before any Direct Room exists for specialist, list returns an empty list
		// and does NOT create a Direct Room.
		code, resp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/query", coordinator.token, map[string]any{
			"target_agent_id": specialist.actorID,
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine list before direct room=%d %s", code, resp)
		}
		var initialList struct {
			Routines []struct {
				ID string `json:"id"`
			} `json:"routines"`
		}
		decode(t, resp, &initialList)
		if len(initialList.Routines) != 0 {
			t.Fatalf("expected 0 specialist routines before create, got %+v", initialList.Routines)
		}
		if got := countRows(t, env, `SELECT count(*) FROM rooms WHERE tenant_id=$1 AND direct_human_actor_id='actor_acme_alice' AND direct_agent_actor_id=$2`, acmeTenant, specialist.actorID); got != 0 {
			t.Fatalf("read-only list must not create direct room, got %d", got)
		}

		// Seed a routine in Coordinator's own room to verify strict room isolation.
		code, coordRoutineResp := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines", coordinator.token, map[string]any{
			"invocation_id": agentInvocation("coord-own-routine-1"),
			"name":          "Coordinator own check",
			"instruction":   "Local room check.",
			"schedule":      map[string]any{"kind": "daily", "time": "08:00", "timezone": "UTC"},
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("coordinator own routine create=%d %s", code, coordRoutineResp)
		}
		var coordRoutine struct {
			Routine struct {
				ID string `json:"id"`
			} `json:"routine"`
		}
		decode(t, coordRoutineResp, &coordRoutine)

		routinePayload := map[string]any{
			"invocation_id":   agentInvocation("cross-routine-1"),
			"name":            "Morning CI patrol",
			"instruction":     "Check overnight CI runs and summarize failures.",
			"target_agent_id": specialist.actorID,
			"schedule": map[string]any{
				"kind":     "daily",
				"time":     "09:00",
				"timezone": "UTC",
			},
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines", coordinator.token, routinePayload, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine create=%d %s", code, resp)
		}
		var out struct {
			Routine struct {
				ID             string  `json:"id"`
				RoomID         string  `json:"room_id"`
				Name           string  `json:"name"`
				Enabled        bool    `json:"enabled"`
				Revision       int64   `json:"revision"`
				MentionActorID *string `json:"mention_actor_id"`
			} `json:"routine"`
		}
		decode(t, resp, &out)
		if out.Routine.ID == "" || out.Routine.RoomID == "" || out.Routine.RoomID == coordDirect.roomID {
			t.Fatalf("expected routine provisioned in specialist Direct Room, got %+v", out.Routine)
		}
		if out.Routine.MentionActorID == nil || *out.Routine.MentionActorID != specialist.actorID {
			t.Fatalf("expected mention_actor_id=%q, got %v", specialist.actorID, out.Routine.MentionActorID)
		}
		if got := countRows(t, env, `SELECT count(*) FROM room_reminders
			WHERE id=$1 AND room_id=$2 AND created_by_actor_id=$3 AND mention_actor_id=$4`,
			out.Routine.ID, out.Routine.RoomID, coordinator.actorID, specialist.actorID); got != 1 {
			t.Fatalf("room_reminders attribution rows=%d want 1", got)
		}

		// Replay returns identical routine without duplicating.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines", coordinator.token, routinePayload, roomHeaders)
		var replayOut struct {
			Routine struct {
				ID string `json:"id"`
			} `json:"routine"`
		}
		if code != http.StatusOK || json.Unmarshal(resp, &replayOut) != nil || replayOut.Routine.ID != out.Routine.ID {
			t.Fatalf("routine replay=%d %s", code, resp)
		}

		// List with target_agent_id returns ONLY specialist's Direct Room routines.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/query", coordinator.token, map[string]any{
			"target_agent_id": specialist.actorID,
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine list=%d %s", code, resp)
		}
		var listed struct {
			Routines []struct {
				ID     string `json:"id"`
				RoomID string `json:"room_id"`
			} `json:"routines"`
		}
		decode(t, resp, &listed)
		if len(listed.Routines) != 1 || listed.Routines[0].ID != out.Routine.ID || listed.Routines[0].RoomID != out.Routine.RoomID {
			t.Fatalf("unexpected specialist routine list: %+v", listed.Routines)
		}

		// Room isolation: cannot pause Coordinator's own routine when targeting specialist.
		if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/pause", coordinator.token, map[string]any{
			"invocation_id":   agentInvocation("cross-routine-wrong-room"),
			"routine_id":      coordRoutine.Routine.ID,
			"target_agent_id": specialist.actorID,
		}, roomHeaders); c != http.StatusNotFound {
			t.Fatalf("cross-room routine pause status=%d %s want 404", c, r)
		}

		// Pause specialist routine + replay idempotency.
		pausePayload := map[string]any{
			"invocation_id":   agentInvocation("cross-routine-pause-1"),
			"routine_id":      out.Routine.ID,
			"target_agent_id": specialist.actorID,
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/pause", coordinator.token, pausePayload, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine pause=%d %s", code, resp)
		}
		decode(t, resp, &out)
		if out.Routine.Enabled || out.Routine.Revision != 2 {
			t.Fatalf("expected paused routine at rev 2, got %+v", out.Routine)
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/pause", coordinator.token, pausePayload, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine pause replay=%d %s", code, resp)
		}

		// Enable specialist routine.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/enable", coordinator.token, map[string]any{
			"invocation_id":   agentInvocation("cross-routine-enable-1"),
			"routine_id":      out.Routine.ID,
			"target_agent_id": specialist.actorID,
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine enable=%d %s", code, resp)
		}
		decode(t, resp, &out)
		if !out.Routine.Enabled || out.Routine.Revision != 3 {
			t.Fatalf("expected enabled routine at rev 3, got %+v", out.Routine)
		}

		// Update specialist routine (stale revision -> 409, valid revision + mention "self" -> specialist actor).
		if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/updates", coordinator.token, map[string]any{
			"invocation_id":     agentInvocation("cross-routine-update-stale"),
			"routine_id":        out.Routine.ID,
			"expected_revision": 1,
			"target_agent_id":   specialist.actorID,
			"name":              "Stale update",
		}, roomHeaders); c != http.StatusConflict {
			t.Fatalf("stale cross-agent routine update status=%d %s want 409", c, r)
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/updates", coordinator.token, map[string]any{
			"invocation_id":     agentInvocation("cross-routine-update-1"),
			"routine_id":        out.Routine.ID,
			"expected_revision": out.Routine.Revision,
			"target_agent_id":   specialist.actorID,
			"name":              "Evening CI patrol",
			"mention_actor_id":  "self",
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine update=%d %s", code, resp)
		}
		decode(t, resp, &out)
		if out.Routine.Name != "Evening CI patrol" || out.Routine.Revision != 4 || out.Routine.MentionActorID == nil || *out.Routine.MentionActorID != specialist.actorID {
			t.Fatalf("unexpected updated specialist routine: %+v", out.Routine)
		}

		// Run specialist routine on demand.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/run", coordinator.token, map[string]any{
			"invocation_id":   agentInvocation("cross-routine-run-1"),
			"routine_id":      out.Routine.ID,
			"target_agent_id": specialist.actorID,
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine run=%d %s", code, resp)
		}

		// Security boundaries -> 403 across create, list, pause, enable, update, run, delete.
		for name, tc := range map[string]struct {
			token   string
			target  string
			headers http.Header
		}{
			"cross-sponsor":   {coordinator.token, bobAgentActorID, roomHeaders},
			"cross-tenant":    {coordinator.token, otherTenantAgent, roomHeaders},
			"no-sponsor-room": {coordinator.token, specialist.actorID, noSponsorHeaders},
			"task-context":    {specialist.token, coordinator.actorID, taskCtxHeaders},
		} {
			badCreate := map[string]any{
				"invocation_id":   agentInvocation("cross-routine-forbid-create-" + name),
				"name":            "Forbidden",
				"instruction":     "Should fail.",
				"target_agent_id": tc.target,
				"schedule":        map[string]any{"kind": "daily", "time": "09:00", "timezone": "UTC"},
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines", tc.token, badCreate, tc.headers); c != http.StatusForbidden {
				t.Fatalf("routine create %s status=%d %s want 403", name, c, r)
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/query", tc.token, map[string]any{
				"target_agent_id": tc.target,
			}, tc.headers); c != http.StatusForbidden {
				t.Fatalf("routine list %s status=%d %s want 403", name, c, r)
			}
			for _, ep := range []string{"pause", "enable", "run", "deletion"} {
				if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/"+ep, tc.token, map[string]any{
					"invocation_id":   agentInvocation("cross-routine-forbid-" + ep + "-" + name),
					"routine_id":      out.Routine.ID,
					"target_agent_id": tc.target,
				}, tc.headers); c != http.StatusForbidden {
					t.Fatalf("routine %s %s status=%d %s want 403", ep, name, c, r)
				}
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/updates", tc.token, map[string]any{
				"invocation_id":     agentInvocation("cross-routine-forbid-update-" + name),
				"routine_id":        out.Routine.ID,
				"expected_revision": out.Routine.Revision,
				"target_agent_id":   tc.target,
				"name":              "Forbidden update",
			}, tc.headers); c != http.StatusForbidden {
				t.Fatalf("routine update %s status=%d %s want 403", name, c, r)
			}
		}

		// Delete specialist routine + replay idempotency, then verify list is empty.
		deletePayload := map[string]any{
			"invocation_id":   agentInvocation("cross-routine-delete-1"),
			"routine_id":      out.Routine.ID,
			"target_agent_id": specialist.actorID,
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/deletion", coordinator.token, deletePayload, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine delete=%d %s", code, resp)
		}
		var delOut struct {
			Deleted   bool   `json:"deleted"`
			RoutineID string `json:"routine_id"`
		}
		decode(t, resp, &delOut)
		if !delOut.Deleted || delOut.RoutineID != out.Routine.ID {
			t.Fatalf("unexpected delete response: %+v", delOut)
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/deletion", coordinator.token, deletePayload, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine delete replay=%d %s", code, resp)
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/routines/query", coordinator.token, map[string]any{
			"target_agent_id": specialist.actorID,
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("cross-agent routine list after delete=%d %s", code, resp)
		}
		decode(t, resp, &listed)
		if len(listed.Routines) != 0 {
			t.Fatalf("expected 0 specialist routines after delete, got %+v", listed.Routines)
		}
	})

	// 2. Pillar 3.2: Cross-Agent Look Around Provisioning (get, set, list, run --agent-id).
	t.Run("look-around get, set, list, and run with agent_id", func(t *testing.T) {
		query := "?agent_id=" + specialist.actorID

		// Get default config for specialist.
		code, resp := doAgentAPIJSON(t, env, http.MethodGet, "/api/agent/v1/look-around/config"+query, coordinator.token, nil, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("look-around get=%d %s", code, resp)
		}
		var cfg struct {
			AgentActorID string   `json:"agent_actor_id"`
			Enabled      bool     `json:"enabled"`
			ScopeRepos   []string `json:"scope_repos"`
		}
		decode(t, resp, &cfg)
		if cfg.AgentActorID != specialist.actorID || cfg.Enabled {
			t.Fatalf("unexpected default specialist look-around config: %+v", cfg)
		}

		// Set config for specialist.
		code, resp = doAgentAPIJSON(t, env, http.MethodPatch, "/api/agent/v1/look-around/config"+query, coordinator.token, map[string]any{
			"enabled":        true,
			"cadence_preset": "daily",
			"scope_repos":    []string{"oldwinter/linger"},
		}, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("look-around set=%d %s", code, resp)
		}
		decode(t, resp, &cfg)
		if cfg.AgentActorID != specialist.actorID || !cfg.Enabled || len(cfg.ScopeRepos) != 1 || cfg.ScopeRepos[0] != "oldwinter/linger" {
			t.Fatalf("unexpected updated specialist look-around config: %+v", cfg)
		}

		// Trigger on-demand read-only sweep for specialist.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/look-around/run"+query, coordinator.token, nil, roomHeaders)
		if code != http.StatusAccepted {
			t.Fatalf("look-around run=%d %s", code, resp)
		}
		var runOut struct {
			RunID      string `json:"run_id"`
			PolicyMode string `json:"policy_mode"`
			Config     struct {
				AgentActorID string `json:"agent_actor_id"`
				LastStatus   string `json:"last_status"`
			} `json:"config"`
		}
		decode(t, resp, &runOut)
		if runOut.RunID == "" || runOut.PolicyMode != lookaround.PolicyModeReadOnlySweep || runOut.Config.AgentActorID != specialist.actorID {
			t.Fatalf("unexpected look-around run response: %+v", runOut)
		}
		mu.Lock()
		if len(dispatched) != 1 || dispatched[0].AgentActorID != specialist.actorID ||
			dispatched[0].TriggeredByActorID != coordinator.actorID || dispatched[0].PolicyMode != lookaround.PolicyModeReadOnlySweep {
			mu.Unlock()
			t.Fatalf("unexpected dispatched sweeps: %+v", dispatched)
		}
		mu.Unlock()

		// Specialist creates a suggestion; Coordinator lists it via ?agent_id=<specialist>.
		code, resp = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/look-around/suggestions", specialist.token, map[string]any{
			"title":      "Check flaky migration test",
			"summary":    "Observed intermittent timeout.",
			"category":   "ci_failure",
			"priority":   "high",
			"dedupe_key": "ci:migration-timeout",
		})
		if code != http.StatusOK {
			t.Fatalf("specialist create suggestion=%d %s", code, resp)
		}
		code, resp = doAgentAPIJSON(t, env, http.MethodGet, "/api/agent/v1/look-around/suggestions"+query+"&status=open", coordinator.token, nil, roomHeaders)
		if code != http.StatusOK {
			t.Fatalf("coordinator list specialist suggestions=%d %s", code, resp)
		}
		var listOut struct {
			Items []struct {
				AgentActorID string `json:"agent_actor_id"`
				Title        string `json:"title"`
			} `json:"items"`
			ActiveCount int `json:"active_count"`
		}
		decode(t, resp, &listOut)
		if listOut.ActiveCount != 1 || len(listOut.Items) != 1 || listOut.Items[0].AgentActorID != specialist.actorID {
			t.Fatalf("unexpected specialist suggestions list: %+v", listOut)
		}

		// Security boundaries -> 403 for all four cross-agent Look Around endpoints.
		for name, tc := range map[string]struct {
			token   string
			target  string
			headers http.Header
		}{
			"cross-sponsor":   {coordinator.token, bobAgentActorID, roomHeaders},
			"cross-tenant":    {coordinator.token, otherTenantAgent, roomHeaders},
			"no-sponsor-room": {coordinator.token, specialist.actorID, noSponsorHeaders},
			"task-context":    {specialist.token, coordinator.actorID, taskCtxHeaders},
		} {
			q := "?agent_id=" + tc.target
			if c, r := doAgentAPIJSON(t, env, http.MethodGet, "/api/agent/v1/look-around/config"+q, tc.token, nil, tc.headers); c != http.StatusForbidden {
				t.Fatalf("look-around get %s=%d %s want 403", name, c, r)
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodPatch, "/api/agent/v1/look-around/config"+q, tc.token, map[string]any{"enabled": true}, tc.headers); c != http.StatusForbidden {
				t.Fatalf("look-around set %s=%d %s want 403", name, c, r)
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodGet, "/api/agent/v1/look-around/suggestions"+q, tc.token, nil, tc.headers); c != http.StatusForbidden {
				t.Fatalf("look-around list %s=%d %s want 403", name, c, r)
			}
			if c, r := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/look-around/run"+q, tc.token, nil, tc.headers); c != http.StatusForbidden {
				t.Fatalf("look-around run %s=%d %s want 403", name, c, r)
			}
		}
	})
}

func TestSpecialistDelegationSharedTaskScopeBoundaries(t *testing.T) {
	allowParallelIntegrationTest(t)

	management := &recordingAgentManagement{}
	env, alice := newAgentProfileMcpEnv(t, management)
	seedPeerHumanActor(t, env.pool)

	coordinator := registerGeneralSpecialist(t, env, alice, acmeTenant, "Coordinator Scope Bot", "Coordinate work.", "reg-coord-scope")
	specialist := registerGeneralSpecialist(t, env, alice, acmeTenant, "Specialist Scope Bot", "Run specialist tasks.", "reg-spec-scope")
	bobAgentActorID := seedCrossSponsorGeneralAgent(t, env, "actor_bob_scope_specialist", "actor_acme_bob")
	bobAgentMgmtID := "management-" + bobAgentActorID

	coordDirect := requestDirectRoom(alice, env.server.URL, coordinator.actorID)
	if coordDirect.err != nil || coordDirect.roomID == "" {
		t.Fatalf("coordinator direct room=%+v", coordDirect)
	}
	roomHeaders := taskDelegationRoomContext(coordDirect.roomID)

	type sharedScope struct {
		Version      int    `json:"version"`
		TenantID     string `json:"tenant_id"`
		AgentID      string `json:"agent_id"`
		OriginRoomID string `json:"origin_room_id"`
		Role         string `json:"role"`
		TaskID       string `json:"task_id"`
	}
	type ensuredResponse struct {
		Context struct {
			ContextKey      string       `json:"context_key"`
			SharedTaskScope *sharedScope `json:"shared_task_scope"`
		} `json:"context"`
	}

	// 1. Same-Agent delegation binds alter_ego scope to coordinator's Room and Agent ID.
	status, body := doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("scope-self-task"),
		"name":          "Self task",
		"requirement":   "Produce self output.",
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("create self task=%d %s", status, body)
	}
	var selfTask struct {
		TaskID string `json:"task_id"`
	}
	decode(t, body, &selfTask)

	status, body = agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "alter_ego", "agent_id": coordinator.agentManagementID, "task_id": selfTask.TaskID},
	})
	var selfEnsured ensuredResponse
	if status != http.StatusOK || json.Unmarshal(body, &selfEnsured) != nil || selfEnsured.Context.SharedTaskScope == nil {
		t.Fatalf("ensure self alter_ego=%d %s", status, body)
	}
	if got := *selfEnsured.Context.SharedTaskScope; got != (sharedScope{
		Version: 1, TenantID: acmeTenant, AgentID: coordinator.agentManagementID,
		OriginRoomID: coordDirect.roomID, Role: "alter_ego", TaskID: selfTask.TaskID,
	}) {
		t.Fatalf("self alter_ego scope=%+v", got)
	}

	// 2. Cross-specialist delegation (same Sponsor) binds specialist's alter_ego
	// scope to the coordinating Meta's Agent ID and origin Room so the
	// coordinator mounts ./playground/<task-id> automatically.
	status, body = doAgentAPIJSON(t, env, http.MethodPost, "/api/agent/v1/tasks", coordinator.token, map[string]any{
		"invocation_id": agentInvocation("scope-specialist-task"),
		"name":          "Specialist audit",
		"requirement":   "Write report to ./playground/<task-id>/report.md.",
		"agent_id":      specialist.actorID,
	}, roomHeaders)
	if status != http.StatusOK {
		t.Fatalf("create specialist task=%d %s", status, body)
	}
	var specTask struct {
		TaskID string `json:"task_id"`
	}
	decode(t, body, &specTask)

	status, body = agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "alter_ego", "agent_id": specialist.agentManagementID, "task_id": specTask.TaskID},
	})
	var specEnsured ensuredResponse
	if status != http.StatusOK || json.Unmarshal(body, &specEnsured) != nil || specEnsured.Context.SharedTaskScope == nil {
		t.Fatalf("ensure specialist alter_ego=%d %s", status, body)
	}
	wantSpecScope := sharedScope{
		Version: 1, TenantID: acmeTenant, AgentID: coordinator.agentManagementID,
		OriginRoomID: coordDirect.roomID, Role: "alter_ego", TaskID: specTask.TaskID,
	}
	if got := *specEnsured.Context.SharedTaskScope; got != wantSpecScope {
		t.Fatalf("specialist alter_ego scope=%+v want %+v", got, wantSpecScope)
	}

	// ListContexts for the specialist must return the identical coordinator-bound scope.
	status, body = agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodGet,
		"/v0/agent-runtime/contexts?agent_id="+specialist.agentManagementID, teamHubInternalToken, nil)
	var listed struct {
		Contexts []struct {
			ContextKey      string       `json:"context_key"`
			SharedTaskScope *sharedScope `json:"shared_task_scope"`
		} `json:"contexts"`
	}
	if status != http.StatusOK || json.Unmarshal(body, &listed) != nil {
		t.Fatalf("list specialist contexts=%d %s", status, body)
	}
	foundSpec := false
	for _, ctx := range listed.Contexts {
		if ctx.ContextKey == specEnsured.Context.ContextKey {
			foundSpec = true
			if ctx.SharedTaskScope == nil || *ctx.SharedTaskScope != wantSpecScope {
				t.Fatalf("listed specialist scope=%+v want %+v", ctx.SharedTaskScope, wantSpecScope)
			}
		}
	}
	if !foundSpec {
		t.Fatalf("specialist alter_ego context %s missing from ListContexts", specEnsured.Context.ContextKey)
	}

	// 3. Defense-in-depth: a task generation whose participant belongs to a
	// different Sponsor in the same Tenant must NEVER receive the coordinator's
	// SharedTaskScope.
	const crossSponsorTaskID = "workitem_cross_sponsor_scope_denied"
	coordMetaKey := fmt.Sprintf(`["meta",%q,"room",%q]`, coordinator.agentManagementID, coordDirect.roomID)
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO work_items(
			id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id,state,
			task_execution_generation,task_execution_status,
			task_execution_revision,task_desired_control,task_control_revision,
			task_control_settled_revision,task_execution_updated_at,
			task_next_reconcile_at,task_lease_generation
		) VALUES(
			$1,$2,98765,'task','Cross sponsor probe',$3,$3,'in_progress',
			1,'running',1,'run',0,0,clock_timestamp(),clock_timestamp(),0
		)`, crossSponsorTaskID, acmeTenant, coordinator.actorID); err != nil {
		t.Fatalf("insert cross-sponsor task: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO task_execution_generations(
			task_id,tenant_id,generation,result_agent_actor_id,spec,spec_hash,
			coordinator_actor_id,coordinator_context_key
		) VALUES($1,$2,1,$3,'{}'::jsonb,decode(repeat('00',32),'hex'),$4,$5)`,
		crossSponsorTaskID, acmeTenant, bobAgentActorID, coordinator.actorID, coordMetaKey); err != nil {
		t.Fatalf("insert cross-sponsor generation: %v", err)
	}
	if _, err := env.pool.Exec(t.Context(), `
		INSERT INTO task_execution_participants(
			task_id,tenant_id,generation,actor_id,agent_management_id,execution_context_ref
		) VALUES($1,$2,1,$3,$4,jsonb_build_object('kind','alter_ego','agentId',$4::text,'taskId',$1::text))`,
		crossSponsorTaskID, acmeTenant, bobAgentActorID, bobAgentMgmtID); err != nil {
		t.Fatalf("insert cross-sponsor participant: %v", err)
	}
	status, body = agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/contexts", teamHubInternalToken, map[string]any{
		"target_residency": "active",
		"ref":              map[string]any{"kind": "alter_ego", "agent_id": bobAgentMgmtID, "task_id": crossSponsorTaskID},
	})
	var bobEnsured ensuredResponse
	if status != http.StatusOK || json.Unmarshal(body, &bobEnsured) != nil {
		t.Fatalf("ensure cross-sponsor alter_ego=%d %s", status, body)
	}
	if bobEnsured.Context.SharedTaskScope != nil {
		t.Fatalf("cross-sponsor alter_ego leaked shared_task_scope=%+v, want nil", bobEnsured.Context.SharedTaskScope)
	}
}
