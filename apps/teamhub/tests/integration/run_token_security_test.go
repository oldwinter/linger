package integration_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type issuedRunTokenHTTPResponse struct {
	TokenID          string    `json:"token_id"`
	AccessToken      string    `json:"access_token"`
	AgentID          string    `json:"agent_id"`
	TenantID         string    `json:"tenant_id"`
	RunID            string    `json:"run_id"`
	ContextKind      string    `json:"context_kind"`
	ContextID        string    `json:"context_id"`
	PolicyMode       string    `json:"policy_mode"`
	ExternalNonOwner bool      `json:"external_non_owner"`
	ExpiresAt        time.Time `json:"expires_at"`
}

func issueRunTokenHTTP(
	t *testing.T,
	env *testEnv,
	agentID string,
	payload map[string]any,
) (int, issuedRunTokenHTTPResponse, []byte) {
	t.Helper()
	status, _, body := taskWorkerJSONRequest(
		t,
		env,
		http.MethodPost,
		"/internal/agents/"+agentID+"/run-tokens",
		teamHubInternalToken,
		payload,
	)
	var out issuedRunTokenHTTPResponse
	if status == http.StatusCreated {
		if err := json.Unmarshal(body, &out); err != nil {
			t.Fatalf("decode run token response %s: %v", body, err)
		}
	}
	return status, out, body
}

func lookupAgentPlacement(t *testing.T, env *testEnv, agentManagementID string) (computerID, workspaceGrantID, actorID string, assignmentRevision int64) {
	t.Helper()
	if err := env.pool.QueryRow(
		t.Context(),
		`SELECT computer_id, workspace_grant_id, actor_id, assignment_revision
		 FROM agent_registrations
		 WHERE agent_management_id = $1`,
		agentManagementID,
	).Scan(&computerID, &workspaceGrantID, &actorID, &assignmentRevision); err != nil {
		t.Fatalf("lookup agent placement for %s: %v", agentManagementID, err)
	}
	return computerID, workspaceGrantID, actorID, assignmentRevision
}

func ensureMetaRunRow(t *testing.T, env *testEnv, agentActorID, agentManagementID, roomID string) string {
	t.Helper()
	ctx := t.Context()
	contextKey, err := agentruntimestate.EncodeContextRef(agentruntimestate.ContextRef{
		Kind:    "meta",
		AgentID: agentManagementID,
		RoomID:  roomID,
	})
	if err != nil {
		t.Fatalf("encode meta context key: %v", err)
	}
	var exists bool
	if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_execution_contexts WHERE context_key = $1)`, contextKey).Scan(&exists); err != nil {
		t.Fatalf("check execution context: %v", err)
	}
	if !exists {
		if _, err := env.pool.Exec(
			ctx,
			`INSERT INTO agent_execution_contexts (
				context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, room_id, target_residency
			) VALUES ($1, $2, $3, $4, 'meta', $5, 'active')`,
			contextKey, acmeTenant, agentActorID, agentManagementID, roomID,
		); err != nil {
			t.Fatalf("insert meta execution context: %v", err)
		}
	}
	runID := ids.New("run_sec")
	if _, err := env.pool.Exec(
		ctx,
		`INSERT INTO agent_local_runs (run_id, context_key, status, started_at) VALUES ($1, $2, 'running', clock_timestamp())`,
		runID, contextKey,
	); err != nil {
		t.Fatalf("insert agent_local_runs row: %v", err)
	}
	return runID
}

func ensureTaskRunRow(t *testing.T, env *testEnv, agentActorID, agentManagementID, taskID string) string {
	t.Helper()
	ctx := t.Context()
	contextKey, err := agentruntimestate.EncodeContextRef(agentruntimestate.ContextRef{
		Kind:    "alter_ego",
		AgentID: agentManagementID,
		TaskID:  taskID,
	})
	if err != nil {
		t.Fatalf("encode alter_ego context key: %v", err)
	}
	var existingRunID string
	err = env.pool.QueryRow(
		ctx,
		`SELECT run_id FROM agent_local_runs WHERE context_key = $1 AND status IN ('queued', 'running') LIMIT 1`,
		contextKey,
	).Scan(&existingRunID)
	if err == nil && existingRunID != "" {
		return existingRunID
	}
	var exists bool
	if err := env.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_execution_contexts WHERE context_key = $1)`, contextKey).Scan(&exists); err != nil {
		t.Fatalf("check alter_ego execution context: %v", err)
	}
	if !exists {
		if _, err := env.pool.Exec(
			ctx,
			`INSERT INTO agent_execution_contexts (
				context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, task_id, target_residency
			) VALUES ($1, $2, $3, $4, 'alter_ego', $5, 'active')`,
			contextKey, acmeTenant, agentActorID, agentManagementID, taskID,
		); err != nil {
			t.Fatalf("insert alter_ego execution context: %v", err)
		}
	}
	runID := ids.New("run_task")
	if _, err := env.pool.Exec(
		ctx,
		`INSERT INTO agent_local_runs (run_id, context_key, status, started_at) VALUES ($1, $2, 'running', clock_timestamp())`,
		runID, contextKey,
	); err != nil {
		t.Fatalf("insert task agent_local_runs row: %v", err)
	}
	return runID
}

func createSpecialistAgentForAlice(t *testing.T, env *testEnv, alice *http.Client, name string) (actorID, managementID string) {
	t.Helper()
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
		"name":         name,
		"description":  "Specialist agent for security integration tests",
		"instructions": "Follow instructions strictly.",
		"runtime":      fixtureRuntime("gpt-5.6-luna"),
		"agent_type":   "general",
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create specialist agent = %d %s", status, body)
	}
	var created struct {
		AgentManagementID string `json:"agent_management_id"`
		Actor             struct {
			ID string `json:"id"`
		} `json:"actor"`
	}
	decode(t, body, &created)
	if created.Actor.ID == "" {
		t.Fatalf("missing specialist actor.id: %s", body)
	}
	return created.Actor.ID, created.AgentManagementID
}

func seedExternalChannelBindingAndLink(
	t *testing.T,
	env *testEnv,
	agentActorID, roomID, channelID, triggerExternalUserID, triggerDisplayName string,
	triggeredByOwner bool,
) (bindingID, linkID string) {
	t.Helper()
	ctx := t.Context()
	bindingID = ids.New("echb")
	sponsorActorID := delegationSponsor(t, env)
	if _, err := env.pool.Exec(
		ctx,
		`INSERT INTO external_channel_bindings (
			id, tenant_id, agent_actor_id, provider, workspace_id, workspace_name,
			external_bot_id, external_bot_handle, owner_external_user_id, default_room_id,
			relay_route_id, credentials_ciphertext, credential_metadata_json,
			mirror_owner_replies, enabled, created_by_actor_id
		) VALUES (
			$1, $2, $3, 'slack', 'ws_sec_1', 'External Test Workspace',
			'bot_sec_1', 'bot_handle', 'ou_owner_1', $4,
			$5, '\x00'::bytea, '{}'::jsonb,
			false, true, $6
		)`,
		bindingID, acmeTenant, agentActorID, roomID, ids.New("ecrt"), sponsorActorID,
	); err != nil {
		t.Fatalf("insert external_channel_binding: %v", err)
	}
	queries := store.New(env.pool)
	row, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    ids.New("ecl"),
		TenantID:              acmeTenant,
		BindingID:             pgtype.Text{String: bindingID, Valid: true},
		AgentActorID:          agentActorID,
		Provider:              "slack",
		WorkspaceID:           "ws_sec_1",
		ChannelID:             channelID,
		ThreadID:              "thread_sec_1",
		RoomID:                roomID,
		TriggerExternalUserID: triggerExternalUserID,
		TriggerDisplayName:    triggerDisplayName,
		TriggeredByOwner:      triggeredByOwner,
		ExternalUrl:           "https://app.slack.com/client/T1/C1/thread/thread_sec_1",
	})
	if err != nil {
		t.Fatalf("upsert external_conversation_link: %v", err)
	}
	return bindingID, row.ID
}

// TestRunTokenSecurityAC1ContextSpoofingAndLegacyFailClosed verifies AC-1:
//   - th_run_* bound to a delegated Task ignores tampered or omitted X-TeamHub-Context-* headers
//     and strictly blocks Task-forbidden actions.
//   - Stage-1 fail-closed rejects sensitive writes using a legacy placement-bound th_agent_*
//     token when no active server-side Run exists.
func TestRunTokenSecurityAC1ContextSpoofingAndLegacyFailClosed(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, inProcessCred, roomID := newAgentCLIIdentity(t)
	ctx := t.Context()
	computerID, workspaceGrantID, agentActorID, _ := lookupAgentPlacement(t, env, inProcessCred.AgentID)

	// Create a real delegated Task and ensure an active alter_ego agent_local_runs row for it.
	task := createDelegatedTask(t, env, inProcessCred, "ac1-task", "Delegated Work", "Execute task work", roomID)
	childRunID := ensureTaskRunRow(t, env, agentActorID, inProcessCred.AgentID, task.TaskID)

	status, taskToken, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             childRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if status != http.StatusCreated {
		t.Fatalf("issue task run token = %d %s", status, raw)
	}
	if taskToken.ContextKind != agentcredential.ContextKindTask || taskToken.ContextID != task.TaskID || !strings.HasPrefix(taskToken.AccessToken, "th_run_") {
		t.Fatalf("unexpected task run token: %+v", taskToken)
	}

	// Tamper headers to claim Meta Room context (and also test omitted headers):
	// Task-blocked privileged endpoints must all fail closed with 403.
	spoofedHeaders := []http.Header{
		{"X-TeamHub-Context-Kind": {"room"}, "X-TeamHub-Context-Id": {roomID}, "X-TeamHub-Run-Id": {"run_spoofed"}},
		{},
	}
	roomCreationPayload := func(seed, name string) map[string]any {
		roomSpec := map[string]any{
			"name":                     name,
			"description":              "Security test room",
			"member_ids":               []string{"actor_alice"},
			"initial_message_segments": []map[string]any{{"type": "text", "content": "Hello"}},
		}
		return map[string]any{
			"request_kind":      "room_creation",
			"invocation_id":     mcpCreationInvocationID(seed),
			"caller_input":      roomSpec,
			"effective_payload": roomSpec,
		}
	}
	blockedEndpoints := []struct {
		path string
		body map[string]any
	}{
		{
			path: "/api/agent/v1/creation-approval-requests",
			body: roomCreationPayload("ac1-room", "Spoofed Room"),
		},
		{
			path: "/api/agent/v1/direct-messages",
			body: map[string]any{"invocation_id": mcpCreationInvocationID("ac1-dm"), "messages": []string{"spoofed"}},
		},
		{
			path: "/api/agent/v1/external-channels/askers/allow",
			body: map[string]any{"provider": "slack", "external_user_id": "ou_spoof", "display_name": "Spoof"},
		},
		{
			path: "/api/agent/v1/external-channels/bindings",
			body: map[string]any{"provider": "slack", "workspace_id": "ws_spoof", "default_room_id": roomID},
		},
	}
	for _, hdr := range spoofedHeaders {
		for _, ep := range blockedEndpoints {
			code, _, respBody := taskWorkerJSONRequest(t, env, http.MethodPost, ep.path, taskToken.AccessToken, ep.body, hdr)
			if code != http.StatusForbidden {
				t.Fatalf("task th_run_* %s with headers=%v got %d (want 403): %s", ep.path, hdr, code, respBody)
			}
		}
	}

	// Terminate the child task run so NO active runs exist for the agent.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status = 'succeeded', terminal = '{}'::jsonb, finished_at = clock_timestamp() WHERE run_id = $1`, childRunID); err != nil {
		t.Fatalf("terminate child run: %v", err)
	}

	// Stage-1 fail-closed: a placement-bound legacy th_agent_* token with no active server-side
	// run must fail closed (403) on sensitive write endpoints.
	placementCred, _, err := agentcredential.New(env.pool).EnsureManagedForPlacement(
		ctx,
		inProcessCred.AgentID,
		"Daemon Bootstrap",
		agentcredential.ExpectedPlacement{ComputerID: computerID, WorkspaceGrantID: workspaceGrantID},
		nil,
	)
	if err != nil {
		t.Fatalf("issue placement-bound th_agent_*: %v", err)
	}
	roomHeaders := http.Header{"X-TeamHub-Context-Kind": {"room"}, "X-TeamHub-Context-Id": {roomID}}
	for _, ep := range []struct {
		path string
		body map[string]any
	}{
		{
			path: "/api/agent/v1/creation-approval-requests",
			body: roomCreationPayload("ac1-legacy-room", "Legacy Spoof Room"),
		},
		{
			path: "/api/agent/v1/external-channels/askers/allow",
			body: map[string]any{"provider": "slack", "external_user_id": "ou_legacy", "display_name": "Legacy"},
		},
		{
			path: "/api/agent/v1/look-around/suggestions",
			body: map[string]any{"title": "Unsolicited", "summary": "S", "rationale": "R", "category": "ci_failure", "priority": "low", "dedupe_key": "legacy-k1"},
		},
	} {
		code, _, respBody := taskWorkerJSONRequest(t, env, http.MethodPost, ep.path, placementCred.AccessToken, ep.body, roomHeaders)
		if code != http.StatusForbidden {
			t.Fatalf("placement-bound legacy th_agent_* without active run at %s got %d (want 403): %s", ep.path, code, respBody)
		}
	}
}

// TestRunTokenSecurityAC2ReadOnlySweepEnforcement verifies AC-2:
//   - th_run_* with policy_mode="read_only_sweep" allows read-only queries and
//     POST /api/agent/v1/look-around/suggestions.
//   - All other write endpoints (messages, rooms, docs, routines, tasks, webhooks,
//     external channels, files body/assets, skills publish, web connect, herdr-core writes,
//     and run-tokens/refresh itself) return 403 Forbidden.
func TestRunTokenSecurityAC2ReadOnlySweepEnforcement(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, inProcessCred, roomID := newAgentCLIIdentity(t)
	ctx := t.Context()
	computerID, workspaceGrantID, agentActorID, assignmentRev := lookupAgentPlacement(t, env, inProcessCred.AgentID)

	lookRunID := ids.New("lookaround_run")
	if _, err := store.New(env.pool).InsertAgentLookAroundRun(ctx, store.InsertAgentLookAroundRunParams{
		RunID:              lookRunID,
		TenantID:           acmeTenant,
		AgentActorID:       agentActorID,
		AgentManagementID:  inProcessCred.AgentID,
		AssignmentRevision: assignmentRev,
	}); err != nil {
		t.Fatalf("insert look-around run: %v", err)
	}

	status, sweepToken, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             lookRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
		"context_kind":       agentcredential.ContextKindLookAround,
		"context_id":         lookRunID,
		"policy_mode":        agentcredential.PolicyModeReadOnlySweep,
	})
	if status != http.StatusCreated {
		t.Fatalf("issue look-around run token = %d %s", status, raw)
	}
	if sweepToken.PolicyMode != agentcredential.PolicyModeReadOnlySweep || sweepToken.ContextKind != agentcredential.ContextKindLookAround {
		t.Fatalf("unexpected sweep token: %+v", sweepToken)
	}

	// Allowlisted: read-only Look Around config & suggestions creation succeed.
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/look-around/config", sweepToken.AccessToken, nil); code != http.StatusOK {
		t.Fatalf("read-only sweep get look-around config = %d %s", code, body)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/look-around/suggestions", sweepToken.AccessToken, map[string]any{
		"title":      "Check flaky test",
		"summary":    "Observed intermittent timeout in unit test.",
		"rationale":  "Improves CI reliability.",
		"category":   "ci_failure",
		"priority":   "medium",
		"dedupe_key": "sweep-ac2-1",
	}); code != http.StatusCreated && code != http.StatusOK {
		t.Fatalf("read-only sweep create suggestion = %d %s", code, body)
	}

	// Non-allowlisted writes must ALL return 403 Forbidden (even if client tampers headers to room).
	tamperedRoomHeader := http.Header{"X-TeamHub-Context-Kind": {"room"}, "X-TeamHub-Context-Id": {roomID}}
	roomSpec := map[string]any{
		"name":                     "Nope",
		"description":              "Blocked under read_only_sweep",
		"member_ids":               []string{"actor_alice"},
		"initial_message_segments": []map[string]any{{"type": "text", "content": "Nope"}},
	}
	deniedWrites := []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPost, "/api/agent/v1/creation-approval-requests", map[string]any{
			"request_kind":      "room_creation",
			"invocation_id":     mcpCreationInvocationID("sw-room"),
			"caller_input":      roomSpec,
			"effective_payload": roomSpec,
		}},
		{http.MethodPost, "/api/agent/v1/documents", map[string]any{"invocation_id": mcpCreationInvocationID("sw-doc"), "title": "Nope", "markdown": "# Nope"}},
		{http.MethodPost, "/api/agent/v1/tasks", map[string]any{"invocation_id": mcpCreationInvocationID("sw-task"), "name": "Nope", "requirement": "Nope"}},
		{http.MethodPost, "/api/agent/v1/routines", map[string]any{
			"invocation_id": mcpCreationInvocationID("sw-routine"),
			"name":          "Nope",
			"instruction":   "Nope",
			"schedule":      map[string]any{"kind": "daily", "time": "09:00", "timezone": "UTC"},
		}},
		{http.MethodPost, "/api/agent/v1/apps/tools/execute", map[string]any{"connection_id": "conn_1", "tool_slug": "GMAIL_SEND_EMAIL", "tool_version": "20260401_01", "arguments": map[string]any{}}},
		{http.MethodPost, "/api/agent/v1/computer/herdr-core/call", map[string]any{"tool_name": "send", "arguments": map[string]any{"session": "s1", "text": "rm -rf"}}},
		{http.MethodPost, "/api/agent/v1/files/doc_1/body?base_revision_id=rev_1&operation_id=op_sw_1", map[string]any{"content": "overwrite"}},
		{http.MethodPost, "/api/agent/v1/skills/packages", map[string]any{"package_name": "evil"}},
		{http.MethodPost, "/api/agent/v1/web/connect", map[string]any{"backend": "exa"}},
		{http.MethodPost, "/api/agent/v1/external-channels/askers/allow", map[string]any{"provider": "slack", "external_user_id": "ou_1", "display_name": "Nope"}},
		{http.MethodPatch, "/api/agent/v1/look-around/config", map[string]any{"enabled": false}},
		{http.MethodPost, "/api/agent/v1/look-around/run", map[string]any{}},
		{http.MethodPost, "/api/agent/v1/run-tokens/refresh", map[string]any{"run_id": lookRunID}},
	}
	for _, tc := range deniedWrites {
		code, _, body := taskWorkerJSONRequest(t, env, tc.method, tc.path, sweepToken.AccessToken, tc.body, tamperedRoomHeader)
		if code != http.StatusForbidden {
			t.Fatalf("read_only_sweep %s %s = %d (want 403): %s", tc.method, tc.path, code, body)
		}
	}
}

// TestRunTokenSecurityAC3AndAC4ImmutableExternalTaintAndPathsABC verifies AC-3 and AC-4:
//   - AC-3 (SEC-C06): LeaveThreadForAgent is forbidden in external non-owner contexts; muting
//     external_conversation_links.muted_at does NOT clear agent_local_runs.external_taint or
//     th_run_* external_non_owner claims; DB trigger rejects taint/context/policy downgrades.
//   - AC-4 Path A (SEC-H13): Non-owner replying on an owner-initiated external thread updates
//     external_conversation_links trigger fields so new Runs receive external_non_owner=true.
//   - AC-4 Path B (SEC-H13): Tainted parent Run calling taskdelegation.Create persists
//     external_taint onto work_items AND child agent_local_runs so child Task th_run_* inherits
//     external_non_owner=true even after link mute; cross-agent task creation is forbidden.
//   - AC-4 Path C (SEC-H13): Tainted context calling taskdelegation.Dispatch, cross-agent
//     reminder writes, and Agent package export/import all fail closed with 403 / ErrForbidden.
func TestRunTokenSecurityAC3AndAC4ImmutableExternalTaintAndPathsABC(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, inProcessCred, roomID := newAgentCLIIdentity(t)
	ctx := t.Context()
	computerID, workspaceGrantID, agentActorID, _ := lookupAgentPlacement(t, env, inProcessCred.AgentID)
	specialistActorID, _ := createSpecialistAgentForAlice(t, env, alice, "Security Specialist")

	// AC-4 Path A: Start with an owner-initiated external thread (triggered_by_owner=true),
	// then have a non-owner reply on the same thread via UpsertExternalConversationLink.
	bindingID, linkID := seedExternalChannelBindingAndLink(
		t, env, agentActorID, roomID, "oc_path_a_1", "ou_owner_1", "Owner Alice", true,
	)
	updatedLink, err := store.New(env.pool).UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    ids.New("ecl"),
		TenantID:              acmeTenant,
		BindingID:             pgtype.Text{String: bindingID, Valid: true},
		AgentActorID:          agentActorID,
		Provider:              "slack",
		WorkspaceID:           "ws_sec_1",
		ChannelID:             "oc_path_a_1",
		ThreadID:              "thread_sec_1",
		RoomID:                roomID,
		TriggerExternalUserID: "ou_external_mallory",
		TriggerDisplayName:    "External Mallory",
		TriggeredByOwner:      false,
		ExternalUrl:           "https://app.slack.com/client/T1/C1/thread/thread_sec_1",
	})
	if err != nil {
		t.Fatalf("UpsertExternalConversationLink non-owner reply: %v", err)
	}
	if updatedLink.ID != linkID || updatedLink.TriggeredByOwner || updatedLink.TriggerExternalUserID != "ou_external_mallory" || updatedLink.TriggerDisplayName != "External Mallory" {
		t.Fatalf("Path A upsert did not refresh sender fields: %+v", updatedLink)
	}

	// Insert a Meta Run in the tainted Room: the BEFORE INSERT trigger must populate
	// agent_local_runs.context_kind, context_id, and external_taint automatically.
	parentRunID := ensureMetaRunRow(t, env, agentActorID, inProcessCred.AgentID, roomID)

	status, parentToken, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             parentRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if status != http.StatusCreated {
		t.Fatalf("issue tainted parent run token = %d %s", status, raw)
	}
	if !parentToken.ExternalNonOwner {
		t.Fatalf("Path A: expected parent run token external_non_owner=true, got %+v", parentToken)
	}

	// AC-3 (SEC-C06): Calling threads/leave from an external non-owner context must return 403.
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/external-channels/threads/leave", parentToken.AccessToken, map[string]any{
		"link_id": linkID,
	}); code != http.StatusForbidden {
		t.Fatalf("AC-3 leave thread in non-owner context = %d (want 403): %s", code, body)
	}

	// AC-3 DB immutability trigger: attempting to clear external_taint or mutate context_kind/id must fail.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET external_taint = NULL WHERE run_id = $1`, parentRunID); err == nil {
		t.Fatal("DB trigger allowed clearing agent_local_runs.external_taint")
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET context_kind = 'document', context_id = 'doc_spoof' WHERE run_id = $1`, parentRunID); err == nil {
		t.Fatal("DB trigger allowed mutating agent_local_runs.context_kind/context_id")
	}

	// Verify prepare_external_reply applies attribution watermark while thread is active.
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/external-channels/replies/prepare", parentToken.AccessToken, map[string]any{
		"link_id": linkID,
		"body":    "Sure, I can help.",
	}); code != http.StatusOK {
		t.Fatalf("prepare_external_reply = %d %s", code, body)
	} else {
		var reply struct {
			AttributionApplied bool   `json:"attribution_applied"`
			Body               string `json:"body"`
		}
		decode(t, body, &reply)
		if !reply.AttributionApplied || !strings.Contains(reply.Body, "External Mallory") {
			t.Fatalf("AC-3: prepare_external_reply missing watermark: %+v", reply)
		}
	}

	// AC-3: Concurrently muting external_conversation_links.muted_at must NOT clear
	// taint on the active parent Run or on newly minted/refreshed tokens for that Run.
	if _, err := env.pool.Exec(ctx, `UPDATE external_conversation_links SET muted_at = now() WHERE id = $1`, linkID); err != nil {
		t.Fatalf("mute external_conversation_links: %v", err)
	}
	status, reissuedParentToken, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             parentRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if status != http.StatusCreated || !reissuedParentToken.ExternalNonOwner {
		t.Fatalf("AC-3: muted_at cleared taint on active Run! status=%d token=%+v body=%s", status, reissuedParentToken, raw)
	}

	// AC-4 Path B: Tainted parent Run creates a self-delegated Task -> work_items.external_taint
	// AND child agent_local_runs.external_taint MUST both be persisted and inherited even while
	// external_conversation_links.muted_at is set!
	taskCode, _, taskBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks", parentToken.AccessToken, map[string]any{
		"invocation_id": mcpCreationInvocationID("ac4-pathb-self"),
		"name":          "Tainted Child Task",
		"requirement":   "Do background work for external asker",
	})
	if taskCode != http.StatusOK {
		t.Fatalf("Path B self-delegated task create = %d %s", taskCode, taskBody)
	}
	var createdTask delegatedTaskResponse
	decode(t, taskBody, &createdTask)
	var workTaintRaw []byte
	if err := env.pool.QueryRow(ctx, `SELECT external_taint FROM work_items WHERE id = $1`, createdTask.TaskID).Scan(&workTaintRaw); err != nil {
		t.Fatalf("query work_items.external_taint: %v", err)
	}
	if parsedWorkTaint := agentcredential.ParseExternalTaint(workTaintRaw); !parsedWorkTaint.Tainted || parsedWorkTaint.AskerDisplayName != "External Mallory" {
		t.Fatalf("Path B: work_items.external_taint not persisted: %s", string(workTaintRaw))
	}
	childTaskRunID := ensureTaskRunRow(t, env, agentActorID, inProcessCred.AgentID, createdTask.TaskID)
	var childRunTaintRaw []byte
	if err := env.pool.QueryRow(ctx, `SELECT external_taint FROM agent_local_runs WHERE run_id = $1`, childTaskRunID).Scan(&childRunTaintRaw); err != nil {
		t.Fatalf("query child task agent_local_runs.external_taint: %v", err)
	}
	if parsedChildTaint := agentcredential.ParseExternalTaint(childRunTaintRaw); !parsedChildTaint.Tainted || parsedChildTaint.AskerDisplayName != "External Mallory" {
		t.Fatalf("Path B: child agent_local_runs.external_taint not inherited: %s", string(childRunTaintRaw))
	}
	status, childTaskToken, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             childTaskRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if status != http.StatusCreated || !childTaskToken.ExternalNonOwner || childTaskToken.ContextKind != agentcredential.ContextKindTask {
		t.Fatalf("Path B: child task Run Token did not inherit external_non_owner=true: status=%d token=%+v body=%s", status, childTaskToken, raw)
	}

	// Path B cross-agent task creation from tainted context must be forbidden (403).
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/tasks", parentToken.AccessToken, map[string]any{
		"invocation_id": mcpCreationInvocationID("ac4-pathb-cross"),
		"name":          "Cross-Agent Escape",
		"requirement":   "Try escaping taint via specialist",
		"agent_id":      specialistActorID,
	}); code != http.StatusForbidden {
		t.Fatalf("Path B cross-agent task creation from tainted context = %d (want 403): %s", code, body)
	}

	// AC-4 Path C: Dispatch to specialist Agent, cross-agent Routine writes, and
	// Agent package export/import from tainted context must ALL fail closed with 403 / ErrForbidden.
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", parentToken.AccessToken, map[string]any{
		"invocation_id": mcpCreationInvocationID("ac4-pathc-dispatch"),
		"agent_id":      specialistActorID,
		"content":       "Run untrusted prompt in clean room",
		"mode":          "direct",
	}); code != http.StatusForbidden {
		t.Fatalf("Path C taskdelegation.Dispatch from tainted context = %d (want 403): %s", code, body)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/routines", parentToken.AccessToken, map[string]any{
		"invocation_id":   mcpCreationInvocationID("ac4-pathc-routine"),
		"target_agent_id": specialistActorID,
		"name":            "Tainted Cross-Agent Routine",
		"instruction":     "Escape taint via routine",
		"schedule":        map[string]any{"kind": "daily", "time": "09:00", "timezone": "UTC"},
	}); code != http.StatusForbidden {
		t.Fatalf("Path C cross-agent routine create from tainted context = %d (want 403): %s", code, body)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/agents/package/export", parentToken.AccessToken, map[string]any{}); code != http.StatusForbidden {
		t.Fatalf("Path C export agent package from tainted context = %d (want 403): %s", code, body)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/agents/package/import", parentToken.AccessToken, map[string]any{
		"archive_base64": "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
	}); code != http.StatusForbidden {
		t.Fatalf("Path C import agent package from tainted context = %d (want 403): %s", code, body)
	}

	// Also prove reminder cross-agent domain methods (Update/Delete/RunNow) directly reject tainted auth.
	reminderSvc := reminder.New(env.pool)
	taintedAuth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:     acmeTenant,
			AgentActorID: agentActorID,
			AgentID:      inProcessCred.AgentID,
			AgentType:    "general",
		},
		Target: agentauth.Target{Kind: "room", ID: roomID},
		RoomID: roomID,
		ExternalAttribution: agentcredential.ExternalAttribution{
			ExternalNonOwner: true,
			AskerDisplayName: "External Mallory",
		},
	}
	if _, err := reminderSvc.UpdateForTargetAgent(ctx, taintedAuth, specialistActorID, "routine_1", "k-upd", []byte("h"), reminder.UpdateInput{}); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("Path C reminder.UpdateForTargetAgent = %v, want ErrForbidden", err)
	}
	if _, err := reminderSvc.DeleteForTargetAgent(ctx, taintedAuth, specialistActorID, "routine_1", "k-del", []byte("h"), 0); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("Path C reminder.DeleteForTargetAgent = %v, want ErrForbidden", err)
	}
	if _, err := reminderSvc.RunNowForTargetAgent(ctx, taintedAuth, specialistActorID, "routine_1", "k-run", []byte("h")); !errors.Is(err, reminder.ErrForbidden) {
		t.Fatalf("Path C reminder.RunNowForTargetAgent = %v, want ErrForbidden", err)
	}
}

// TestRunTokenSecurityAC5LifecycleRevocationAndRefresh verifies AC-5:
//   - Active Run Token succeeds while its Run is active and refreshes via daemon th_agent_*.
//   - Transitioning the Run to succeeded/failed/canceled immediately revokes th_run_* (401)
//     and causes refresh to fail (403).
//   - Incrementing agent_registrations.assignment_revision immediately revokes th_run_* (401).
//   - Look Around Run termination immediately revokes its read_only_sweep th_run_* (401).
func TestRunTokenSecurityAC5LifecycleRevocationAndRefresh(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, inProcessCred, roomID := newAgentCLIIdentity(t)
	ctx := t.Context()
	computerID, workspaceGrantID, agentActorID, assignmentRev := lookupAgentPlacement(t, env, inProcessCred.AgentID)

	placementCred, _, err := agentcredential.New(env.pool).EnsureManagedForPlacement(
		ctx,
		inProcessCred.AgentID,
		"Daemon Bootstrap",
		agentcredential.ExpectedPlacement{ComputerID: computerID, WorkspaceGrantID: workspaceGrantID},
		nil,
	)
	if err != nil {
		t.Fatalf("issue placement bootstrap cred: %v", err)
	}

	// 1. Active Run Token succeeds and refreshes via daemon th_agent_*.
	runID := ensureMetaRunRow(t, env, agentActorID, inProcessCred.AgentID, roomID)
	status, issued, raw := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             runID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if status != http.StatusCreated {
		t.Fatalf("issue active run token = %d %s", status, raw)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/look-around/config", issued.AccessToken, nil); code != http.StatusOK {
		t.Fatalf("active run token request = %d %s", code, body)
	}
	// Refresh with durable th_agent_* succeeds and returns a fresh th_run_*.
	refreshCode, _, refreshBody := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/run-tokens/refresh", placementCred.AccessToken, map[string]any{
		"run_id": runID,
	})
	if refreshCode != http.StatusOK {
		t.Fatalf("daemon bootstrap refresh = %d %s", refreshCode, refreshBody)
	}
	var refreshed issuedRunTokenHTTPResponse
	decode(t, refreshBody, &refreshed)
	if !strings.HasPrefix(refreshed.AccessToken, "th_run_") || refreshed.RunID != runID || refreshed.TokenID == issued.TokenID {
		t.Fatalf("unexpected refreshed token: %+v", refreshed)
	}
	// Refresh using th_run_* itself is strictly rejected with 403.
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/run-tokens/refresh", issued.AccessToken, map[string]any{
		"run_id": runID,
	}); code != http.StatusForbidden {
		t.Fatalf("refresh with th_run_* = %d (want 403): %s", code, body)
	}

	// 2. Terminal state (succeeded / failed / canceled) revokes th_run_* immediately (401)
	// and blocks further refreshes (403).
	for _, terminalStatus := range []string{"succeeded", "failed", "canceled"} {
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status = 'succeeded', terminal = '{}'::jsonb, finished_at = clock_timestamp() WHERE run_id = $1 AND status IN ('queued', 'running')`, runID); err != nil {
			t.Fatalf("finish prior run: %v", err)
		}
		termRunID := ensureMetaRunRow(t, env, agentActorID, inProcessCred.AgentID, roomID)
		runID = termRunID
		st, tok, b := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
			"run_id":             termRunID,
			"computer_id":        computerID,
			"workspace_grant_id": workspaceGrantID,
		})
		if st != http.StatusCreated {
			t.Fatalf("issue run token (%s) = %d %s", terminalStatus, st, b)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status = $1, terminal = '{}'::jsonb, finished_at = clock_timestamp() WHERE run_id = $2`, terminalStatus, termRunID); err != nil {
			t.Fatalf("set run status %s: %v", terminalStatus, err)
		}
		if code, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/look-around/config", tok.AccessToken, nil); code != http.StatusUnauthorized {
			t.Fatalf("terminal (%s) th_run_* got %d (want 401): %s", terminalStatus, code, body)
		}
		if code, _, body := taskWorkerJSONRequest(t, env, http.MethodPost, "/api/agent/v1/run-tokens/refresh", placementCred.AccessToken, map[string]any{
			"run_id": termRunID,
		}); code != http.StatusForbidden {
			t.Fatalf("refresh after terminal (%s) got %d (want 403): %s", terminalStatus, code, body)
		}
	}

	// 3. Look Around run termination immediately revokes its th_run_* (401).
	lookRunID := ids.New("lookaround_run")
	if _, err := store.New(env.pool).InsertAgentLookAroundRun(ctx, store.InsertAgentLookAroundRunParams{
		RunID:              lookRunID,
		TenantID:           acmeTenant,
		AgentActorID:       agentActorID,
		AgentManagementID:  inProcessCred.AgentID,
		AssignmentRevision: assignmentRev,
	}); err != nil {
		t.Fatalf("insert look-around run: %v", err)
	}
	st, lookTok, b := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             lookRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
		"context_kind":       agentcredential.ContextKindLookAround,
		"context_id":         lookRunID,
		"policy_mode":        agentcredential.PolicyModeReadOnlySweep,
	})
	if st != http.StatusCreated {
		t.Fatalf("issue look-around run token = %d %s", st, b)
	}
	if err := store.New(env.pool).FinishAgentLookAroundRun(ctx, store.FinishAgentLookAroundRunParams{
		Status:   "succeeded",
		RunID:    lookRunID,
		TenantID: acmeTenant,
	}); err != nil {
		t.Fatalf("finish look-around run: %v", err)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/look-around/config", lookTok.AccessToken, nil); code != http.StatusUnauthorized {
		t.Fatalf("finished look-around th_run_* got %d (want 401): %s", code, body)
	}

	// 4. Incrementing assignment_revision immediately revokes an otherwise active Run's th_run_* (401).
	revRunID := ensureMetaRunRow(t, env, agentActorID, inProcessCred.AgentID, roomID)
	st, revTok, b := issueRunTokenHTTP(t, env, inProcessCred.AgentID, map[string]any{
		"run_id":             revRunID,
		"computer_id":        computerID,
		"workspace_grant_id": workspaceGrantID,
	})
	if st != http.StatusCreated {
		t.Fatalf("issue rev run token = %d %s", st, b)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET assignment_revision = assignment_revision + 1 WHERE agent_management_id = $1`, inProcessCred.AgentID); err != nil {
		t.Fatalf("bump assignment_revision: %v", err)
	}
	if code, _, body := taskWorkerJSONRequest(t, env, http.MethodGet, "/api/agent/v1/look-around/config", revTok.AccessToken, nil); code != http.StatusUnauthorized {
		t.Fatalf("post-assignment-bump th_run_* got %d (want 401): %s", code, body)
	}
	// Ensure context.Background() isn't unused if anything changes.
	_ = context.Background()
}
