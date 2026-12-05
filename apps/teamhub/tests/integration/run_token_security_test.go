package integration_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
)

type runTokenExchangeResponse struct {
	JTI                string    `json:"jti"`
	AccessToken        string    `json:"access_token"`
	RunID              string    `json:"run_id"`
	AgentID            string    `json:"agent_id"`
	AgentActorID       string    `json:"agent_actor_id"`
	TenantID           string    `json:"tenant_id"`
	ContextKind        string    `json:"context_kind"`
	ContextID          string    `json:"context_id"`
	ParticipantTaskID  string    `json:"participant_task_id"`
	PolicyMode         string    `json:"policy_mode"`
	ExternalNonOwner   bool      `json:"external_non_owner"`
	AskerDisplayName   string    `json:"asker_display_name"`
	AgentDisplayName   string    `json:"agent_display_name"`
	AssignmentRevision int64     `json:"assignment_revision"`
	ExpiresAt          time.Time `json:"expires_at"`
}

func doAgentHTTP(
	t *testing.T,
	env *testEnv,
	method, path, token string,
	headers map[string]string,
	payload any,
) (int, []byte) {
	t.Helper()
	var bodyReader *bytes.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		bodyReader = bytes.NewReader(encoded)
	} else {
		bodyReader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, env.server.URL+path, bodyReader)
	if err != nil {
		t.Fatal(err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := env.server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	if _, err := buf.ReadFrom(resp.Body); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, buf.Bytes()
}

func exchangeRunTokenHTTP(
	t *testing.T,
	env *testEnv,
	bootstrapToken string,
	body map[string]any,
) (int, runTokenExchangeResponse, []byte) {
	t.Helper()
	status, raw := doAgentHTTP(t, env, http.MethodPost, "/internal/v1/agent-run-tokens/exchange", bootstrapToken, nil, body)
	var decoded runTokenExchangeResponse
	if status == http.StatusCreated {
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("decode exchange response %q: %v", raw, err)
		}
	}
	return status, decoded, raw
}

func testInvocationID(label string) string {
	sum := sha256.Sum256([]byte(label))
	return "agent-invocation-sha256:" + hex.EncodeToString(sum[:])
}

func insertActiveExecutionContextAndRun(
	t *testing.T,
	env *testEnv,
	contextKey, contextKind, agentActorID, agentMgmtID, roomID, taskID, runID string,
) {
	t.Helper()
	ctx := t.Context()
	if contextKind == "meta" {
		var membershipEpochID string
		if err := env.pool.QueryRow(ctx, `
SELECT rm.membership_epoch_id
FROM room_members rm
WHERE rm.room_id = $1 AND rm.tenant_id = $2 AND rm.actor_id = $3`,
			roomID, acmeTenant, agentActorID,
		).Scan(&membershipEpochID); err != nil {
			t.Fatalf("load membership epoch for meta context %s: %v", contextKey, err)
		}
		if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_execution_contexts (
	context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
	target_residency, room_id, membership_epoch_id, room_kind
) VALUES ($1, $2, $3, $4, 'meta', 'active', $5, $6, 'collaboration')
ON CONFLICT (context_key) DO NOTHING`,
			contextKey, acmeTenant, agentActorID, agentMgmtID, roomID, membershipEpochID,
		); err != nil {
			t.Fatalf("insert meta execution context %s: %v", contextKey, err)
		}
	} else {
		if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_execution_contexts (
	context_key, tenant_id, agent_actor_id, agent_management_id, context_kind,
	target_residency, task_id
) VALUES ($1, $2, $3, $4, $5, 'active', $6)
ON CONFLICT (context_key) DO NOTHING`,
			contextKey, acmeTenant, agentActorID, agentMgmtID, contextKind, taskID,
		); err != nil {
			t.Fatalf("insert execution context %s: %v", contextKey, err)
		}
	}
	queries := store.New(env.pool)
	if _, err := queries.CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{
		RunID:      runID,
		ContextKey: contextKey,
	}); err != nil {
		t.Fatalf("CreateAgentLocalRun(%s): %v", runID, err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='running', started_at=clock_timestamp() WHERE run_id=$1`, runID); err != nil {
		t.Fatalf("mark run %s running: %v", runID, err)
	}
}

func TestRunTokenSecurityAC1ToAC5(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		signingSecret = "0123456789abcdef0123456789abcdef"
		serviceSecret = "test-agent-service-token-sec337"
	)
	env, alice, ordinary, roomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
		c.TeamHubInternalToken = serviceSecret
	}))
	ctx := t.Context()
	signingKey := []byte(signingSecret)

	// Ensure a real placement-bound bootstrap credential for acmeOfficialAgentManagementID.
	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load agent placement: %v", err)
	}
	credSvc := agentcredential.NewWithSigningKey(env.pool, signingKey)
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Managed Agent CLI", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}

	// Create a second General specialist Agent owned by Alice in the same tenant
	// for SEC-H13 Path C cross-Agent dispatch & routine tests.
	const specialistActorID = "actor_acme_specialist_sec337"
	const specialistMgmtID = "agent_mgmt_specialist_sec337"
	if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', 'Specialist SecBot', 'specialist-sec337')
ON CONFLICT (id) DO NOTHING`, specialistActorID, acmeTenant); err != nil {
		t.Fatalf("insert specialist actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
	actor_id, tenant_id, agent_type, status, instructions,
	created_by_actor_id, agent_management_id, runtime_model,
	computer_id, local_runtime_type, workspace_grant_id, assignment_revision
) VALUES (
	$1, $2, 'general', 'active', 'Specialist security test agent',
	'actor_acme_alice', $3, 'codex-default',
	$4, 'codex', $5, 1
) ON CONFLICT (actor_id) DO NOTHING`,
		specialistActorID, acmeTenant, specialistMgmtID, placement.ComputerID, placement.WorkspaceGrantID,
	); err != nil {
		t.Fatalf("insert specialist registration: %v", err)
	}
	if code, body := putRoomMember(t, env, alice, roomID, specialistActorID, "member"); code != http.StatusOK {
		t.Fatalf("add specialist to room: %d %s", code, body)
	}

	// =========================================================================
	// AC-1: Header tamper/omission defense (SEC-C04) + Stage 1 Fail-Closed
	// =========================================================================
	t.Run("AC1_header_tamper_and_stage1_fail_closed", func(t *testing.T) {
		// Create a real Task delegated to actor_acme_official from roomID.
		authSvc := agentauth.New(env.pool)
		authSvc.SetSigningKey(signingKey)
		tdSvc := taskdelegation.New(env.pool, authSvc)
		created, err := tdSvc.Create(agentauth.WithTarget(ctx, "room", roomID), ordinary.AccessToken, taskdelegation.CreateInput{
			InvocationID: testInvocationID("inv_ac1_seed_task"),
			Name:         "Isolated task for SEC-C04",
			Requirement:  "Must stay locked to task context.",
		})
		if err != nil {
			t.Fatalf("seed task via taskdelegation.Create: %v", err)
		}
		itemID := created.TaskID

		taskRunID := "run_ac1_task_1"
		insertActiveExecutionContextAndRun(
			t, env,
			`["alter_ego","`+acmeOfficialAgentManagementID+`","task","`+itemID+`"]`,
			"alter_ego", "actor_acme_official", acmeOfficialAgentManagementID, roomID, itemID, taskRunID,
		)

		code, exchanged, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       taskRunID,
			"context_kind": "task",
			"context_id":   itemID,
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange task Run Token status=%d body=%s", code, raw)
		}
		if exchanged.ContextKind != "task" || exchanged.ContextID != itemID || exchanged.ParticipantTaskID != itemID {
			t.Fatalf("unexpected exchanged task claims: %+v", exchanged)
		}

		// A Run Token can never exchange itself to mint another Run Token.
		if reCode, _, _ := exchangeRunTokenHTTP(t, env, exchanged.AccessToken, map[string]any{"run_id": taskRunID}); reCode != http.StatusUnauthorized {
			t.Fatalf("th_run_* exchange status=%d, want 401", reCode)
		}

		// Attempting to bypass Task restrictions by spoofing Room headers OR omitting headers
		// MUST be rejected with 403 Forbidden.
		spoofedVariants := []map[string]string{
			{
				"X-TeamHub-Context-Kind": "room",
				"X-TeamHub-Context-Id":   roomID,
				"X-TeamHub-Run-Id":       "run_spoofed",
			},
			{},
		}
		blockedCalls := []struct {
			method, path string
			body         map[string]any
		}{
			{http.MethodPost, "/api/agent/v1/direct-messages", map[string]any{"invocation_id": testInvocationID("ac1_dm"), "messages": []string{"Hi"}}},
			{http.MethodPost, "/api/agent/v1/documents", map[string]any{"invocation_id": testInvocationID("ac1_doc"), "title": "Sneaky Doc", "markdown": "hi"}},
			{http.MethodPost, "/api/agent/v1/external-channels/askers/allow", map[string]any{"provider": "slack", "external_user_id": "U12345", "display_name": "Eve"}},
			{http.MethodPost, "/api/agent/v1/external-channels/bindings", map[string]any{"provider": "slack", "workspace_id": "T12345"}},
			{http.MethodPost, "/api/agent/v1/agents/dispatch", map[string]any{"invocation_id": testInvocationID("ac1_dispatch"), "agent_id": specialistActorID, "mode": "direct", "content": "hi"}},
		}
		for _, hdrs := range spoofedVariants {
			for _, call := range blockedCalls {
				st, respBody := doAgentHTTP(t, env, call.method, call.path, exchanged.AccessToken, hdrs, call.body)
				if st != http.StatusForbidden {
					t.Fatalf("%s %s with headers=%v got %d (want 403): %s", call.method, call.path, hdrs, st, respBody)
				}
			}
		}

		// Stage 1 Fail-Closed: placement-bound legacy th_agent_* without headers or without a
		// matching active Room Run must be denied on sensitive write endpoints.
		for _, hdrs := range []map[string]string{
			{},
			{"X-TeamHub-Context-Kind": "room", "X-TeamHub-Context-Id": roomID},
		} {
			st, respBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/external-channels/askers/allow", bootstrap.AccessToken, hdrs, map[string]any{
				"provider": "slack", "external_user_id": "U99999", "display_name": "Legacy Eve",
			})
			if st != http.StatusForbidden {
				t.Fatalf("legacy placement th_agent_* allow_external_asker headers=%v got %d (want 403): %s", hdrs, st, respBody)
			}
		}

		// Finish the task run so it does not interfere with later subtests.
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, taskRunID); err != nil {
			t.Fatal(err)
		}
	})

	// =========================================================================
	// AC-2: Look Around server-side read_only_sweep hard lock (SEC-C05)
	// =========================================================================
	t.Run("AC2_look_around_read_only_sweep_server_hard_lock", func(t *testing.T) {
		queries := store.New(env.pool)
		if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
			AgentActorID:             "actor_acme_official",
			TenantID:                 acmeTenant,
			Enabled:                  true,
			CadencePreset:            "daily",
			IntervalHours:            24,
			WeekdaysOnly:             false,
			ActiveHoursStart:         0,
			ActiveHoursEnd:           24,
			Timezone:                 "UTC",
			MaxDurationSec:           180,
			MaxActiveSuggestions:     5,
			FeaturedSuggestionsLimit: 3,
			ConsecutiveFailures:      0,
			AutoDisabledReason:       "",
			ScopeReposJson:           []byte(`[]`),
			ScopeChannelsJson:        []byte(`[]`),
			LastStatus:               "running",
			LastError:                "",
			UpdatedByActorID:         pgtype.Text{String: "actor_acme_alice", Valid: true},
		}); err != nil {
			t.Fatalf("UpsertAgentLookAroundConfig: %v", err)
		}

		code, sweep, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       "la_sweep_ac2",
			"context_kind": "look_around",
			"context_id":   "la_sweep_ac2",
			"policy_mode":  "read_only_sweep",
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange look_around Run Token status=%d body=%s", code, raw)
		}
		if sweep.PolicyMode != agentcredential.PolicyModeReadOnlySweep || sweep.ContextKind != agentcredential.ContextKindLookAround {
			t.Fatalf("unexpected sweep claims: %+v", sweep)
		}

		spoofHeaders := map[string]string{
			"X-TeamHub-Context-Kind": "room",
			"X-TeamHub-Context-Id":   roomID,
		}

		// Allowed: read-only config and suggestion creation.
		if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/look-around/config", sweep.AccessToken, spoofHeaders, nil); st != http.StatusOK {
			t.Fatalf("GET look-around/config under sweep got %d (want 200): %s", st, body)
		}
		if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/look-around/suggestions", sweep.AccessToken, spoofHeaders, map[string]any{
			"title":      "Check stale dependency",
			"summary":    "Found an outdated lockfile entry during read-only sweep.",
			"category":   "code_health",
			"priority":   "medium",
			"dedupe_key": "sec337-ac2-suggestion-1",
		}); st != http.StatusOK {
			t.Fatalf("POST look-around/suggestions under sweep got %d (want 200): %s", st, body)
		}

		// Denied (403): every mutating endpoint, including herdr-core write tools.
		blockedSweepCalls := []struct {
			method, path string
			body         map[string]any
		}{
			{http.MethodPost, "/api/agent/v1/messages/commit", map[string]any{"inbox_id": roomID, "body": "sneaky"}},
			{http.MethodPost, "/api/agent/v1/documents", map[string]any{"title": "Sneaky Doc", "markdown": "hi"}},
			{http.MethodPost, "/api/agent/v1/tasks", map[string]any{"name": "Sneaky Task", "requirement": "do stuff"}},
			{http.MethodPost, "/api/agent/v1/routines", map[string]any{"name": "Sneaky Routine", "instruction": "run", "cadence": map[string]any{"kind": "cron", "timezone": "UTC", "cron_expression": "0 * * * *"}}},
			{http.MethodPost, "/api/agent/v1/apps/tools/execute", map[string]any{"connection_id": "conn_1", "tool_slug": "GITHUB_CREATE_ISSUE", "arguments": map[string]any{}}},
			{http.MethodPost, "/api/agent/v1/computer/herdr-core/call", map[string]any{"tool_name": "exec", "arguments": map[string]any{"cmd": "id"}}},
		}
		for _, call := range blockedSweepCalls {
			st, body := doAgentHTTP(t, env, call.method, call.path, sweep.AccessToken, spoofHeaders, call.body)
			if st != http.StatusForbidden {
				t.Fatalf("sweep %s %s got %d (want 403): %s", call.method, call.path, st, body)
			}
		}

		// Once Look Around finishes, the sweep Run Token is immediately rejected with 401.
		if _, err := env.pool.Exec(ctx, `UPDATE agent_look_around_configs SET last_status='succeeded' WHERE tenant_id=$1 AND agent_actor_id='actor_acme_official'`, acmeTenant); err != nil {
			t.Fatal(err)
		}
		if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/look-around/config", sweep.AccessToken, nil, nil); st != http.StatusUnauthorized {
			t.Fatalf("completed sweep Run Token got %d (want 401): %s", st, body)
		}
	})

	// =========================================================================
	// AC-3 (SEC-C06) + AC-4 (SEC-H13 Paths A, B, C)
	// =========================================================================
	t.Run("AC3_and_AC4_immutable_taint_leave_block_and_cross_task_agent_propagation", func(t *testing.T) {
		extRoomID := createPrivateRoom(t, env, alice, "External Channel Room SEC337", "ext-sec337-room")
		if code, body := putRoomMember(t, env, alice, extRoomID, "actor_acme_official", "member"); code != http.StatusOK {
			t.Fatalf("add official agent to extRoom: %d %s", code, body)
		}
		if code, body := putRoomMember(t, env, alice, extRoomID, specialistActorID, "member"); code != http.StatusOK {
			t.Fatalf("add specialist to extRoom: %d %s", code, body)
		}

		queries := store.New(env.pool)

		// --- AC-4 Path A: Owner-initiated thread replied to by non-Owner updates trigger columns ---
		ownerLink, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
			ID:                    "ecl_00000000000000000000000000000001",
			TenantID:              acmeTenant,
			AgentActorID:          "actor_acme_official",
			Provider:              "slack",
			WorkspaceID:           "ws_slack_1",
			ChannelID:             "chan_slack_1",
			ThreadID:              "thread_slack_1",
			RoomID:                extRoomID,
			TriggerExternalUserID: "slack_owner_alice",
			TriggerDisplayName:    "Owner Alice",
			TriggeredByOwner:      true,
			ExternalUrl:           "https://acme.slack.com/archives/C1/p1",
		})
		if err != nil || !ownerLink.TriggeredByOwner {
			t.Fatalf("initial owner link = %+v, err=%v", ownerLink, err)
		}

		nonOwnerLink, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
			ID:                    "ecl_00000000000000000000000000000002",
			TenantID:              acmeTenant,
			AgentActorID:          "actor_acme_official",
			Provider:              "slack",
			WorkspaceID:           "ws_slack_1",
			ChannelID:             "chan_slack_1",
			ThreadID:              "thread_slack_1",
			RoomID:                extRoomID,
			TriggerExternalUserID: "slack_external_eve",
			TriggerDisplayName:    "External Eve",
			TriggeredByOwner:      false,
			ExternalUrl:           "https://acme.slack.com/archives/C1/p2",
		})
		if err != nil {
			t.Fatalf("UpsertExternalConversationLink non-owner reply: %v", err)
		}
		if nonOwnerLink.TriggeredByOwner || nonOwnerLink.TriggerDisplayName != "External Eve" || nonOwnerLink.TriggerExternalUserID != "slack_external_eve" {
			t.Fatalf("SEC-H13 Path A failed: link=%+v", nonOwnerLink)
		}

		// Create an active Room Run on extRoomID and exchange for a signed th_run_* token.
		extRunID := "run_ac3_ext_room"
		insertActiveExecutionContextAndRun(
			t, env,
			`["meta","`+acmeOfficialAgentManagementID+`","room","`+extRoomID+`"]`,
			"meta", "actor_acme_official", acmeOfficialAgentManagementID, extRoomID, "", extRunID,
		)
		code, extToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       extRunID,
			"context_kind": "room",
			"context_id":   extRoomID,
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange ext Room Run Token status=%d body=%s", code, raw)
		}
		if !extToken.ExternalNonOwner || extToken.AskerDisplayName != "External Eve" {
			t.Fatalf("expected external_non_owner=true for Eve, got %+v", extToken)
		}

		// --- AC-3 (SEC-C06): LeaveThreadForAgent is forbidden in external non-Owner context ---
		st, leaveBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/external-channels/threads/leave", extToken.AccessToken, nil, map[string]any{
			"link_id": nonOwnerLink.ID,
		})
		if st != http.StatusForbidden {
			t.Fatalf("LeaveThreadForAgent under external non-owner got %d (want 403): %s", st, leaveBody)
		}
		var mutedAt pgtype.Timestamptz
		if err := env.pool.QueryRow(ctx, `SELECT muted_at FROM external_conversation_links WHERE id=$1`, nonOwnerLink.ID).Scan(&mutedAt); err != nil {
			t.Fatal(err)
		}
		if mutedAt.Valid {
			t.Fatal("LeaveThreadForAgent mutated muted_at despite ErrForbidden")
		}

		// --- AC-4 Path B: Self-delegated Task inherits persistent work_items.external_taint ---
		authSvc := agentauth.New(env.pool)
		authSvc.SetSigningKey(signingKey)
		tdSvc := taskdelegation.New(env.pool, authSvc)
		taintedCtx := agentcredential.WithRunTokenSigningKey(ctx, signingKey)
		createdTask, err := tdSvc.Create(taintedCtx, extToken.AccessToken, taskdelegation.CreateInput{
			InvocationID: testInvocationID("inv_ac4_path_b_self"),
			Name:         "Child task from external room",
			Requirement:  "Check something on behalf of External Eve.",
		})
		if err != nil {
			t.Fatalf("self taskdelegation.Create failed: %v", err)
		}
		rawTaskTaint, err := queries.GetWorkItemExternalTaint(ctx, store.GetWorkItemExternalTaintParams{
			ID:       createdTask.TaskID,
			TenantID: acmeTenant,
		})
		if err != nil {
			t.Fatalf("GetWorkItemExternalTaint: %v", err)
		}
		parsedTaskTaint := agentcredential.ParseExternalTaintJSON(rawTaskTaint)
		if !parsedTaskTaint.Tainted || parsedTaskTaint.AskerDisplayName != "External Eve" {
			t.Fatalf("work_items.external_taint not persisted on child task: %+v (%s)", parsedTaskTaint, string(rawTaskTaint))
		}

		// Start a child Task Run and verify its exchanged th_run_* inherits external_non_owner=true.
		childRunID := "run_ac4_child_task"
		insertActiveExecutionContextAndRun(
			t, env,
			`["alter_ego","`+acmeOfficialAgentManagementID+`","task","`+createdTask.TaskID+`"]`,
			"alter_ego", "actor_acme_official", acmeOfficialAgentManagementID, extRoomID, createdTask.TaskID, childRunID,
		)
		code, childToken, rawChild := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       childRunID,
			"context_kind": "task",
			"context_id":   createdTask.TaskID,
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange child task Run Token status=%d body=%s", code, rawChild)
		}
		if !childToken.ExternalNonOwner || childToken.AskerDisplayName != "External Eve" || childToken.ContextKind != "task" || childToken.ContextID != createdTask.TaskID {
			t.Fatalf("child task Run Token did not inherit external taint: %+v", childToken)
		}

		// --- AC-4 Path C: Cross-Agent dispatch, specialist task delegation & cross-Agent routines forbidden ---
		for _, mode := range []string{"direct", "task"} {
			if _, err := tdSvc.Dispatch(taintedCtx, extToken.AccessToken, taskdelegation.DispatchInput{
				InvocationID: testInvocationID("inv_ac4_dispatch_" + mode),
				AgentID:      specialistActorID,
				Mode:         mode,
				Content:      "Please run an untainted privileged action",
			}); !errors.Is(err, taskdelegation.ErrForbidden) && !errors.Is(err, agentauth.ErrForbidden) {
				t.Fatalf("taskdelegation.Dispatch(mode=%s) under external taint = %v, want ErrForbidden", mode, err)
			}
		}
		if st, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/dispatch", extToken.AccessToken, nil, map[string]any{
			"invocation_id": testInvocationID("inv_ac4_dispatch_http"),
			"agent_id":      specialistActorID,
			"mode":          "direct",
			"content":       "Please run an untainted privileged action",
		}); st != http.StatusForbidden {
			t.Fatalf("HTTP POST /api/agent/v1/agents/dispatch under external taint got %d (want 403): %s", st, body)
		}
		if _, err := tdSvc.Create(taintedCtx, extToken.AccessToken, taskdelegation.CreateInput{
			InvocationID: testInvocationID("inv_ac4_cross_agent_task"),
			Name:         "Cross-agent task bypass attempt",
			Requirement:  "Run as specialist.",
			AgentID:      specialistActorID,
		}); !errors.Is(err, taskdelegation.ErrForbidden) {
			t.Fatalf("cross-Agent taskdelegation.Create under external taint = %v, want ErrForbidden", err)
		}

		taintedRoutineAuth, err := authSvc.Authorize(ctx, extToken.AccessToken, "create_routine")
		if err != nil {
			t.Fatalf("Authorize(create_routine) with tainted Run Token: %v", err)
		}
		remSvc := reminder.New(env.pool)
		reqHash := make([]byte, 32)
		if _, err := remSvc.CreateForTargetAgent(taintedCtx, taintedRoutineAuth, specialistActorID, "inv_ac4_cross_rem_create", reqHash, reminder.CreateInput{
			Name:        "Sneaky specialist routine",
			Instruction: "Execute privileged tool",
			Cadence:     reminder.Cadence{Kind: "cron", Timezone: "UTC", CronExpression: "0 * * * *"},
		}); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("reminder.CreateForTargetAgent under external taint = %v, want ErrForbidden", err)
		}
		if _, err := remSvc.UpdateForTargetAgent(taintedCtx, taintedRoutineAuth, specialistActorID, "rem_fake", "inv_ac4_cross_rem_update", reqHash, reminder.UpdateInput{}); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("reminder.UpdateForTargetAgent under external taint = %v, want ErrForbidden", err)
		}
		if _, err := remSvc.DeleteForTargetAgent(taintedCtx, taintedRoutineAuth, specialistActorID, "rem_fake", "inv_ac4_cross_rem_del", reqHash, 1); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("reminder.DeleteForTargetAgent under external taint = %v, want ErrForbidden", err)
		}
		if _, err := remSvc.RunNowForTargetAgent(taintedCtx, taintedRoutineAuth, specialistActorID, "rem_fake", "inv_ac4_cross_rem_run", reqHash); !errors.Is(err, reminder.ErrForbidden) {
			t.Fatalf("reminder.RunNowForTargetAgent under external taint = %v, want ErrForbidden", err)
		}

		// --- AC-3 Concurrent Owner mute does NOT downgrade already-running tainted Run ---
		if _, err := env.pool.Exec(ctx, `UPDATE external_conversation_links SET muted_at=clock_timestamp() WHERE id=$1`, nonOwnerLink.ID); err != nil {
			t.Fatal(err)
		}
		authAfterMute, err := authSvc.Authorize(ctx, extToken.AccessToken, "send_message")
		if err != nil {
			t.Fatalf("Authorize after concurrent mute failed: %v", err)
		}
		if !authAfterMute.ExternalAttribution.ExternalNonOwner || authAfterMute.ExternalAttribution.AskerDisplayName != "External Eve" {
			t.Fatalf("concurrent mute cleared immutable Run Token taint: %+v", authAfterMute.ExternalAttribution)
		}
		// Renewing the same Run Token also preserves the frozen taint on agent_local_runs.
		code, renewedExt, rawRenew := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       extRunID,
			"context_kind": "room",
			"context_id":   extRoomID,
		})
		if code != http.StatusCreated || !renewedExt.ExternalNonOwner || renewedExt.AskerDisplayName != "External Eve" {
			t.Fatalf("renewed Run Token lost frozen taint after mute: code=%d resp=%+v raw=%s", code, renewedExt, rawRenew)
		}

		// Clean up runs from this subtest.
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id = ANY($1)`, []string{extRunID, childRunID}); err != nil {
			t.Fatal(err)
		}
	})

	// =========================================================================
	// AC-5: Immediate revocation on terminal status, assignment bump & explicit revoke
	// =========================================================================
	t.Run("AC5_run_token_revocation_on_terminal_status_and_assignment_bump", func(t *testing.T) {
		ctxKey := `["meta","` + acmeOfficialAgentManagementID + `","room","` + roomID + `"]`
		for _, terminal := range []string{"succeeded", "failed", "canceled"} {
			runID := "run_ac5_term_" + terminal
			insertActiveExecutionContextAndRun(
				t, env, ctxKey, "meta", "actor_acme_official", acmeOfficialAgentManagementID, roomID, "", runID,
			)
			code, tok, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
				"run_id":       runID,
				"context_kind": "room",
				"context_id":   roomID,
			})
			if code != http.StatusCreated {
				t.Fatalf("exchange for %s status=%d body=%s", terminal, code, raw)
			}
			// Token works while Run is running.
			if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", tok.AccessToken, nil, nil); st != http.StatusOK {
				t.Fatalf("active Run Token GET /files got %d (want 200): %s", st, body)
			}
			// Moving agent_local_runs to terminal triggers DB revocation immediately.
			if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status=$1, terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$2`, terminal, runID); err != nil {
				t.Fatal(err)
			}
			var revokedAt pgtype.Timestamptz
			if err := env.pool.QueryRow(ctx, `SELECT revoked_at FROM agent_run_tokens WHERE jti=$1`, tok.JTI).Scan(&revokedAt); err != nil {
				t.Fatal(err)
			}
			if !revokedAt.Valid {
				t.Fatalf("terminal status %s did not trigger agent_run_tokens.revoked_at", terminal)
			}
			if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", tok.AccessToken, nil, nil); st != http.StatusUnauthorized {
				t.Fatalf("Run Token after terminal %s got %d (want 401): %s", terminal, st, body)
			}
		}

		// Explicit internal service revocation endpoint.
		runRevoke := "run_ac5_explicit_revoke"
		insertActiveExecutionContextAndRun(
			t, env, ctxKey, "meta", "actor_acme_official", acmeOfficialAgentManagementID, roomID, "", runRevoke,
		)
		code, revTok, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       runRevoke,
			"context_kind": "room",
			"context_id":   roomID,
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange for explicit revoke status=%d body=%s", code, raw)
		}
		if st, body := doAgentHTTP(t, env, http.MethodPost, "/internal/agents/"+acmeOfficialAgentManagementID+"/run-tokens/revoke", serviceSecret, nil, map[string]any{
			"run_id": runRevoke,
		}); st != http.StatusOK {
			t.Fatalf("POST run-tokens/revoke status=%d (want 200): %s", st, body)
		}
		if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", revTok.AccessToken, nil, nil); st != http.StatusUnauthorized {
			t.Fatalf("Run Token after explicit revoke got %d (want 401): %s", st, body)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, runRevoke); err != nil {
			t.Fatal(err)
		}

		// Bumping agent_registrations.assignment_revision immediately invalidates active Run Tokens.
		runRevBump := "run_ac5_assignment_bump"
		insertActiveExecutionContextAndRun(
			t, env, ctxKey, "meta", "actor_acme_official", acmeOfficialAgentManagementID, roomID, "", runRevBump,
		)
		code, bumpTok, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
			"run_id":       runRevBump,
			"context_kind": "room",
			"context_id":   roomID,
		})
		if code != http.StatusCreated {
			t.Fatalf("exchange for assignment bump status=%d body=%s", code, raw)
		}
		if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", bumpTok.AccessToken, nil, nil); st != http.StatusOK {
			t.Fatalf("active Run Token before assignment bump got %d (want 200): %s", st, body)
		}
		if _, err := env.pool.Exec(ctx, `UPDATE agent_registrations SET assignment_revision=assignment_revision+1 WHERE agent_management_id=$1`, acmeOfficialAgentManagementID); err != nil {
			t.Fatal(err)
		}
		if st, body := doAgentHTTP(t, env, http.MethodGet, "/api/agent/v1/files", bumpTok.AccessToken, nil, nil); st != http.StatusUnauthorized {
			t.Fatalf("Run Token after assignment_revision bump got %d (want 401): %s", st, body)
		}
	})
}
