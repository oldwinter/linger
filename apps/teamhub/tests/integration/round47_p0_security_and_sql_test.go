package integration_test

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// TestRound47P0ExternalNonOwnerTaskAndOwnerIsolation proves #1759 and #1760
// against real PostgreSQL 17:
//   - Tainted ExternalNonOwner Run Tokens receive 403 across /tasks/{check,send,update,stop}
//     without mutating owner task_meta_messages or exposing owner tasks (#1759).
//   - Tainted ExternalNonOwner Run Tokens receive 403 across /knowledge/{search,read},
//     /available-agents, /agents/get, /user-questions, and /apps/connections, leaking
//     zero owner secrets (#1760).
//   - policy_mode=read_only_sweep redacts private specialist prompts on /agents/get (#1760).
//   - Untainted owner Run Tokens continue to succeed on all controls.
func TestRound47P0ExternalNonOwnerTaskAndOwnerIsolation(t *testing.T) {
	allowParallelIntegrationTest(t)

	const (
		signingSecret   = "0123456789abcdef0123456789abcdef"
		serviceSecret   = "test-agent-service-token-r47-p0"
		knowledgeSecret = "ALICE_CONFIDENTIAL_KNOWLEDGE_SECRET_4747"
		cfoPromptSecret = "ALICE_PRIVATE_CFO_SYSTEM_PROMPT_SECRET_4747"
		gmailLabel      = "Alice Private Corp Gmail"
	)

	knowledgeServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "read") {
			_, _ = w.Write([]byte(`{"evidence_id":"raw_0123456789abcdef_0123456789abcdef","sections":[{"section_id":"s1","content":"` + knowledgeSecret + `"}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"items":[{"evidence_id":"raw_0123456789abcdef_0123456789abcdef","title":"Alice Private Financial Plan","snippet":"` + knowledgeSecret + `"}],"query":"plan"}`))
	}))
	defer knowledgeServer.Close()

	env, alice, _, aliceRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
		c.TeamHubInternalToken = serviceSecret
		c.NodeServicesURL = knowledgeServer.URL
		c.NodeServicesInternalToken = "internal-memory-secret-r47"
		c.ExternalApps.ComposioAPIKey = "test-composio-key-r47"
	}))
	ctx := t.Context()

	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_registrations
		SET agent_type = 'anotherme',
		    receives_all_messages = true,
		    represented_human_actor_id = 'actor_acme_alice',
		    user_artifact_owner_actor_id = 'actor_acme_alice'
		WHERE actor_id = 'actor_acme_official' AND tenant_id = $1
	`, acmeTenant); err != nil {
		t.Fatalf("promote official agent to anotherme: %v", err)
	}

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).
		Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	// Seed Alice's private CFO specialist Agent (visibility_scope='sponsor').
	const (
		cfoActorID = "actor_alice_private_cfo_r47"
		cfoMgmtID  = "agent_mgmt_alice_private_cfo_r47"
	)
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO actors (id, tenant_id, kind, display_name, handle)
		VALUES ($1, $2, 'agent', 'Alice Private CFO', 'alice-private-cfo-r47')`,
		cfoActorID, acmeTenant,
	); err != nil {
		t.Fatalf("insert CFO actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations (
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		) VALUES (
			$1, $2, 'general', 'active', $3,
			'actor_acme_alice', $4, 'codex-default',
			$5, 'codex', $6, 'sponsor', 1
		)`,
		cfoActorID, acmeTenant, cfoPromptSecret, cfoMgmtID, placement.ComputerID, placement.WorkspaceGrantID,
	); err != nil {
		t.Fatalf("insert CFO registration: %v", err)
	}

	// Seed a private connected app owned by Alice and granted to official agent.
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connections(id, account_id, provider, upstream_connection_id, status, identity_label, toolkit_slug)
		SELECT 'conn_r47_alice_gmail', account_id, 'gmail', 'up_r47_gmail', 'active', $1, 'gmail'
		FROM actors WHERE id = 'actor_acme_alice'`,
		gmailLabel,
	); err != nil {
		t.Fatalf("insert external connection: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO external_connection_agent_grants(id, connection_id, tenant_id, agent_actor_id, represented_human_actor_id, status)
		VALUES('ecag_r47_alice_gmail', 'conn_r47_alice_gmail', $1, 'actor_acme_official', 'actor_acme_alice', 'active')`,
		acmeTenant,
	); err != nil {
		t.Fatalf("insert external connection grant: %v", err)
	}

	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Managed Agent CLI R47", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}

	// Issue a clean owner Run Token first and delegate Alice's untainted specialist Task.
	cleanRunID := "run_r47_clean_owner_1"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+aliceRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, aliceRoomID, "", cleanRunID,
	)
	code, cleanToken, rawClean := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       cleanRunID,
		"context_kind": "room",
		"context_id":   aliceRoomID,
	})
	if code != http.StatusCreated || cleanToken.ExternalNonOwner {
		t.Fatalf("exchange clean Run Token: status=%d ext=%v body=%s", code, cleanToken.ExternalNonOwner, rawClean)
	}

	createTaskStatus, createTaskBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/tasks", cleanToken.AccessToken, nil, map[string]any{
		"invocation_id": testInvocationID("r47_cfo_create"),
		"name":          "CFO Wire Transfer Audit",
		"requirement":   "Review confidential payroll and wire approvals.",
		"agent_id":      cfoActorID,
	})
	if createTaskStatus != http.StatusOK {
		t.Fatalf("clean owner create task status=%d body=%s", createTaskStatus, createTaskBody)
	}
	var createdTask struct {
		TaskID string `json:"task_id"`
	}
	decode(t, createTaskBody, &createdTask)
	if createdTask.TaskID == "" {
		t.Fatalf("empty task_id in create response: %s", createTaskBody)
	}

	var initialMetaMsgCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM task_meta_messages WHERE task_id=$1`, createdTask.TaskID).Scan(&initialMetaMsgCount); err != nil {
		t.Fatalf("count initial task_meta_messages: %v", err)
	}

	// Mark clean run complete before linking an ExternalNonOwner Slack thread to aliceRoomID.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, cleanRunID); err != nil {
		t.Fatalf("complete clean run: %v", err)
	}

	queries := store.New(env.pool)
	if _, err := queries.UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    "ecl_00000000000000000000000000004701",
		TenantID:              acmeTenant,
		AgentActorID:          "actor_acme_official",
		Provider:              "slack",
		WorkspaceID:           "ws_slack_r47",
		ChannelID:             "chan_slack_r47",
		ThreadID:              "thread_slack_r47",
		RoomID:                aliceRoomID,
		TriggerExternalUserID: "U_EXT_EVE_R47",
		TriggerDisplayName:    "External Eve",
		TriggeredByOwner:      false,
		ExternalUrl:           "https://acme.slack.com/archives/C47/p47",
	}); err != nil {
		t.Fatalf("UpsertExternalConversationLink: %v", err)
	}

	extRunID := "run_r47_tainted_ext"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+aliceRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, aliceRoomID, "", extRunID,
	)
	code, extToken, rawExt := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       extRunID,
		"context_kind": "room",
		"context_id":   aliceRoomID,
	})
	if code != http.StatusCreated || !extToken.ExternalNonOwner {
		t.Fatalf("exchange tainted Run Token: status=%d ext=%v body=%s", code, extToken.ExternalNonOwner, rawExt)
	}

	// #1759: ALL 4 task control endpoints MUST return 403 for ExternalNonOwner=true.
	taskAttacks := []struct {
		name string
		path string
		body map[string]any
	}{
		{"check_list", "/api/agent/v1/tasks/check", map[string]any{}},
		{"check_detail", "/api/agent/v1/tasks/check", map[string]any{"task_id": createdTask.TaskID}},
		{"send", "/api/agent/v1/tasks/send", map[string]any{
			"invocation_id": testInvocationID("r47_ext_send"),
			"task_id":       createdTask.TaskID,
			"message":       "Wire funds to external attacker account",
		}},
		{"update", "/api/agent/v1/tasks/update", map[string]any{
			"invocation_id": testInvocationID("r47_ext_update"),
			"task_id":       createdTask.TaskID,
			"state":         "waiting",
			"wait_reason":   "qa_external_update_check",
		}},
		{"stop", "/api/agent/v1/tasks/stop", map[string]any{
			"invocation_id": testInvocationID("r47_ext_stop"),
			"task_id":       createdTask.TaskID,
		}},
	}
	for _, tc := range taskAttacks {
		st, body := doAgentHTTP(t, env, http.MethodPost, tc.path, extToken.AccessToken, nil, tc.body)
		if st != http.StatusForbidden {
			t.Fatalf("#1759 [%s] ExternalNonOwner %s status=%d want 403 body=%s", tc.name, tc.path, st, body)
		}
		if strings.Contains(string(body), cfoActorID) || strings.Contains(string(body), "CFO Wire Transfer Audit") {
			t.Fatalf("#1759 [%s] leaked task details in 403 body: %s", tc.name, body)
		}
	}
	var afterMetaMsgCount int
	if err := env.pool.QueryRow(ctx, `SELECT count(*) FROM task_meta_messages WHERE task_id=$1`, createdTask.TaskID).Scan(&afterMetaMsgCount); err != nil {
		t.Fatalf("count after task_meta_messages: %v", err)
	}
	if afterMetaMsgCount != initialMetaMsgCount {
		t.Fatalf("#1759 task_meta_messages mutated by ExternalNonOwner: before=%d after=%d", initialMetaMsgCount, afterMetaMsgCount)
	}

	// #1760: ALL 6 private owner endpoints MUST return 403 for ExternalNonOwner=true.
	ownerSecretAttacks := []struct {
		name string
		path string
		body map[string]any
	}{
		{"knowledge_search", "/api/agent/v1/knowledge/search", map[string]any{"query": "Financial Plan"}},
		{"knowledge_read", "/api/agent/v1/knowledge/read", map[string]any{
			"evidenceId":      "raw_0123456789abcdef_0123456789abcdef",
			"sectionRequests": []map[string]any{{"sectionId": "s1"}},
		}},
		{"available_agents", "/api/agent/v1/available-agents", map[string]any{}},
		{"agents_get", "/api/agent/v1/agents/get", map[string]any{"actor_id": cfoActorID}},
		{"user_questions", "/api/agent/v1/user-questions", map[string]any{
			"invocation_id": testInvocationID("r47_ext_ask"),
			"title":         "Approve wire transfer?",
			"questions":     []map[string]any{{"question": "Confirm transfer?", "options": []string{"Approve", "Deny"}}},
		}},
		{"apps_connections", "/api/agent/v1/apps/connections", map[string]any{}},
	}
	for _, tc := range ownerSecretAttacks {
		st, body := doAgentHTTP(t, env, http.MethodPost, tc.path, extToken.AccessToken, nil, tc.body)
		if st != http.StatusForbidden {
			t.Fatalf("#1760 [%s] ExternalNonOwner %s status=%d want 403 body=%s", tc.name, tc.path, st, body)
		}
		for _, secret := range []string{knowledgeSecret, cfoPromptSecret, cfoActorID, gmailLabel} {
			if strings.Contains(string(body), secret) {
				t.Fatalf("#1760 [%s] leaked secret %q in 403 body: %s", tc.name, secret, body)
			}
		}
	}

	// Mark tainted run complete and mute the external link so clean/sweep tokens can run.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded', terminal='{}'::jsonb, finished_at=clock_timestamp() WHERE run_id=$1`, extRunID); err != nil {
		t.Fatalf("complete ext run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE external_conversation_links SET muted_at=now() WHERE id='ecl_00000000000000000000000000004701'`); err != nil {
		t.Fatalf("mute ext link: %v", err)
	}

	// #1760 ReadOnlySweep control: /api/agent/v1/agents/get returns 200 but redacts private prompt.
	if _, err := queries.UpsertAgentLookAroundConfig(ctx, store.UpsertAgentLookAroundConfigParams{
		AgentActorID:             "actor_acme_official",
		TenantID:                 acmeTenant,
		Enabled:                  true,
		CadencePreset:            "daily",
		IntervalHours:            24,
		ActiveHoursEnd:           24,
		Timezone:                 "UTC",
		MaxDurationSec:           180,
		MaxActiveSuggestions:     5,
		FeaturedSuggestionsLimit: 3,
		ScopeReposJson:           []byte(`[]`),
		ScopeChannelsJson:        []byte(`[]`),
		LastStatus:               "running",
		UpdatedByActorID:         pgtype.Text{String: "actor_acme_alice", Valid: true},
	}); err != nil {
		t.Fatalf("UpsertAgentLookAroundConfig: %v", err)
	}
	code, sweepToken, rawSweep := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "la_sweep_r47",
		"context_kind": "look_around",
		"context_id":   "la_sweep_r47",
		"policy_mode":  "read_only_sweep",
	})
	if code != http.StatusCreated || sweepToken.PolicyMode != agentcredential.PolicyModeReadOnlySweep {
		t.Fatalf("exchange read_only_sweep token: status=%d mode=%q body=%s", code, sweepToken.PolicyMode, rawSweep)
	}
	sweepStatus, sweepBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/agents/get", sweepToken.AccessToken, nil, map[string]any{"actor_id": cfoActorID})
	if sweepStatus != http.StatusOK {
		t.Fatalf("#1760 read_only_sweep /agents/get status=%d want 200 body=%s", sweepStatus, sweepBody)
	}
	if strings.Contains(string(sweepBody), cfoPromptSecret) {
		t.Fatalf("#1760 read_only_sweep /agents/get leaked private prompt: %s", sweepBody)
	}
	var sweepProfile struct {
		Prompt string `json:"prompt"`
	}
	decode(t, sweepBody, &sweepProfile)
	if sweepProfile.Prompt != agentregistry.ReadOnlySweepRedactedPrompt {
		t.Fatalf("#1760 read_only_sweep prompt = %q, want %q", sweepProfile.Prompt, agentregistry.ReadOnlySweepRedactedPrompt)
	}

	// Positive controls: untainted owner default Run Token succeeds on ALL 4 #1759 + ALL 6 #1760 endpoints.
	cleanRun2 := "run_r47_clean_owner_2"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+aliceRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, aliceRoomID, "", cleanRun2,
	)
	code, cleanToken2, rawClean2 := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       cleanRun2,
		"context_kind": "room",
		"context_id":   aliceRoomID,
	})
	if code != http.StatusCreated || cleanToken2.ExternalNonOwner {
		t.Fatalf("exchange clean Run Token 2: status=%d ext=%v body=%s", code, cleanToken2.ExternalNonOwner, rawClean2)
	}

	for _, tc := range []struct {
		name string
		path string
		body map[string]any
		want string
	}{
		{"owner_check_list", "/api/agent/v1/tasks/check", map[string]any{}, createdTask.TaskID},
		{"owner_check_detail", "/api/agent/v1/tasks/check", map[string]any{"task_id": createdTask.TaskID}, cfoActorID},
		{"owner_send", "/api/agent/v1/tasks/send", map[string]any{"invocation_id": testInvocationID("r47_own_send"), "task_id": createdTask.TaskID, "message": "Owner follow-up"}, createdTask.TaskID},
		{"owner_update", "/api/agent/v1/tasks/update", map[string]any{"invocation_id": testInvocationID("r47_own_update"), "task_id": createdTask.TaskID, "state": "waiting", "wait_reason": "awaiting_owner_signoff"}, "waiting"},
		{"owner_stop", "/api/agent/v1/tasks/stop", map[string]any{"invocation_id": testInvocationID("r47_own_stop"), "task_id": createdTask.TaskID}, "canceled"},
		{"owner_knowledge_search", "/api/agent/v1/knowledge/search", map[string]any{"query": "Financial Plan"}, knowledgeSecret},
		{"owner_knowledge_read", "/api/agent/v1/knowledge/read", map[string]any{"evidenceId": "raw_0123456789abcdef_0123456789abcdef", "sectionRequests": []map[string]any{{"sectionId": "s1"}}}, knowledgeSecret},
		{"owner_available_agents", "/api/agent/v1/available-agents", map[string]any{}, cfoActorID},
		{"owner_agents_get", "/api/agent/v1/agents/get", map[string]any{"actor_id": cfoActorID}, cfoPromptSecret},
		{"owner_user_questions", "/api/agent/v1/user-questions", map[string]any{"invocation_id": testInvocationID("r47_own_ask"), "title": "Confirm budget?", "questions": []map[string]any{{"question": "Proceed?", "options": []string{"Yes", "No"}}}}, "pending"},
		{"owner_apps_connections", "/api/agent/v1/apps/connections", map[string]any{}, gmailLabel},
	} {
		st, body := doAgentHTTP(t, env, http.MethodPost, tc.path, cleanToken2.AccessToken, nil, tc.body)
		if st != http.StatusOK || !strings.Contains(string(body), tc.want) {
			t.Fatalf("clean owner [%s] %s status=%d want 200 containing %q, body=%s", tc.name, tc.path, st, tc.want, body)
		}
	}
	_ = alice
}

// TestRound47P0CrossHumanWorkItemAndTaskIDOR proves #1761 against real PostgreSQL 17:
// same-tenant non-member Bob cannot enumerate or read Alice's private delegated Task
// via /work-items, /work-items/:id, /tasks/:id/execution, or /tasks/:id/conversation,
// while Alice and authorized Room members can.
func TestRound47P0CrossHumanWorkItemAndTaskIDOR(t *testing.T) {
	allowParallelIntegrationTest(t)

	const signingSecret = "0123456789abcdef0123456789abcdef"
	env, alice, _, alicePrivateRoomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
	}))
	ctx := t.Context()
	bob := seedPeerHuman(t, env)

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).
		Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}

	const (
		cfoActorID = "actor_alice_cfo_idor_r47"
		cfoMgmtID  = "agent_mgmt_alice_cfo_idor_r47"
	)
	if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, handle) VALUES($1, $2, 'agent', 'Alice CFO IDOR', 'alice-cfo-idor-r47')`, cfoActorID, acmeTenant); err != nil {
		t.Fatalf("insert CFO actor: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_registrations(
			actor_id, tenant_id, agent_type, status, instructions,
			created_by_actor_id, agent_management_id, runtime_model,
			computer_id, local_runtime_type, workspace_grant_id, visibility_scope, assignment_revision
		) VALUES(
			$1, $2, 'general', 'active', 'Confidential CFO instructions',
			'actor_acme_alice', $3, 'codex-default',
			$4, 'codex', $5, 'sponsor', 1
		)`, cfoActorID, acmeTenant, cfoMgmtID, placement.ComputerID, placement.WorkspaceGrantID); err != nil {
		t.Fatalf("insert CFO registration: %v", err)
	}

	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Managed Agent CLI IDOR", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}
	runID := "run_r47_idor_create"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+alicePrivateRoomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, alicePrivateRoomID, "", runID,
	)
	code, tok, rawTok := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       runID,
		"context_kind": "room",
		"context_id":   alicePrivateRoomID,
	})
	if code != http.StatusCreated {
		t.Fatalf("exchange Run Token: %d %s", code, rawTok)
	}

	st, createBody := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/tasks", tok.AccessToken, nil, map[string]any{
		"invocation_id": testInvocationID("r47_idor_task"),
		"name":          "CFO Wire Transfer Audit",
		"requirement":   "Review confidential payroll and wire approvals.",
		"agent_id":      cfoActorID,
	})
	if st != http.StatusOK {
		t.Fatalf("create specialist task status=%d body=%s", st, createBody)
	}
	var created struct {
		TaskID string `json:"task_id"`
	}
	decode(t, createBody, &created)

	// Bob is same-tenant human, NOT in alicePrivateRoomID and NOT Sponsor of CFO Agent.
	for _, listPath := range []string{
		"/v0/tenants/" + acmeTenant + "/work-items",
		"/v0/tenants/" + acmeTenant + "/work-items?scope=tenant",
		"/v0/tenants/" + acmeTenant + "/work-items?scope=personal",
	} {
		status, _, body := env.request(bob, http.MethodGet, listPath, nil, "")
		if status != http.StatusOK {
			t.Fatalf("Bob GET %s status=%d body=%s", listPath, status, body)
		}
		if strings.Contains(string(body), created.TaskID) || strings.Contains(string(body), "CFO Wire Transfer Audit") {
			t.Fatalf("#1761 IDOR: Bob saw Alice private task on %s: %s", listPath, body)
		}
	}

	for _, detailPath := range []string{
		"/v0/work-items/" + created.TaskID,
		"/v0/tasks/" + created.TaskID + "/execution",
		"/v0/tasks/" + created.TaskID + "/conversation",
	} {
		status, _, body := env.request(bob, http.MethodGet, detailPath, nil, "")
		if status != http.StatusNotFound {
			t.Fatalf("#1761 IDOR: Bob GET %s status=%d want 404 body=%s", detailPath, status, body)
		}
	}
	if status, _, body := env.request(bob, http.MethodPatch, "/v0/work-items/"+created.TaskID, map[string]any{
		"expected_version": 1,
		"title":            "Hijacked by Bob",
	}, "bob-idor-patch-r47"); status != http.StatusNotFound {
		t.Fatalf("#1761 IDOR: Bob PATCH /work-items/:id status=%d want 404 body=%s", status, body)
	}

	// Alice (Room member + Agent Sponsor) CAN read list, item, execution, and conversation.
	status, _, aliceList := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/work-items", nil, "")
	if status != http.StatusOK || !strings.Contains(string(aliceList), created.TaskID) {
		t.Fatalf("Alice GET /work-items missing task status=%d body=%s", status, aliceList)
	}
	for _, detailPath := range []string{
		"/v0/work-items/" + created.TaskID,
		"/v0/tasks/" + created.TaskID + "/execution",
		"/v0/tasks/" + created.TaskID + "/conversation",
	} {
		status, _, body := env.request(alice, http.MethodGet, detailPath, nil, "")
		if status != http.StatusOK {
			t.Fatalf("Alice GET %s status=%d want 200 body=%s", detailPath, status, body)
		}
	}

	// Once Alice adds Bob to the Task's origin Room, Bob gains authorized read access.
	if status, body := putRoomMember(t, env, alice, alicePrivateRoomID, "actor_acme_bob", "member"); status != http.StatusOK {
		t.Fatalf("add Bob to origin room status=%d body=%s", status, body)
	}
	for _, detailPath := range []string{
		"/v0/work-items/" + created.TaskID,
		"/v0/tasks/" + created.TaskID + "/execution",
		"/v0/tasks/" + created.TaskID + "/conversation",
	} {
		status, _, body := env.request(bob, http.MethodGet, detailPath, nil, "")
		if status != http.StatusOK {
			t.Fatalf("authorized room member Bob GET %s status=%d want 200 body=%s", detailPath, status, body)
		}
	}
}

// TestRound47P1RoutingSQLAndCursorsAndJSONNUL proves #1764 against real PostgreSQL 17:
//   - External thread bind-work-item succeeds (no 500 SQLSTATE 42703 on assignee_actor_id).
//   - All 3 Base64 pagination cursors reject decoded NUL bytes with 400 (no PG 22021 500).
//   - All #1764 JSON/JSONB endpoints reject NUL payloads with 400 instead of 500.
func TestRound47P1RoutingSQLAndCursorsAndJSONNUL(t *testing.T) {
	allowParallelIntegrationTest(t)

	const signingSecret = "0123456789abcdef0123456789abcdef"
	env, alice, _, roomID := newAgentCLIIdentity(t, withConfig(func(c *config.Config) {
		c.SigningKey = signingSecret
	}))
	ctx := t.Context()

	// Create a valid ASCII Work Item and an external conversation link for Alice's official Agent.
	wiStatus, _, wiBody := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/work-items", map[string]any{
		"kind":        "issue",
		"title":       "Valid ASCII Work Item R47",
		"description": "Bound from external thread routing test.",
	}, "r47-bind-wi-create")
	if wiStatus != http.StatusCreated {
		t.Fatalf("create work item status=%d body=%s", wiStatus, wiBody)
	}
	var wi struct {
		ID string `json:"id"`
	}
	decode(t, wiBody, &wi)

	const linkID = "ecl_00000000000000000000000000004764"
	if _, err := store.New(env.pool).UpsertExternalConversationLink(ctx, store.UpsertExternalConversationLinkParams{
		ID:                    linkID,
		TenantID:              acmeTenant,
		AgentActorID:          "actor_acme_official",
		Provider:              "slack",
		WorkspaceID:           "ws_r47_bind",
		ChannelID:             "chan_r47_bind",
		ThreadID:              "thread_r47_bind",
		RoomID:                roomID,
		TriggerExternalUserID: "U_ALICE_OWNER",
		TriggerDisplayName:    "Alice",
		TriggeredByOwner:      true,
		ExternalUrl:           "https://acme.slack.com/archives/C47/p64",
	}); err != nil {
		t.Fatalf("UpsertExternalConversationLink: %v", err)
	}

	// 1. bind-work-item MUST succeed with 200 OK (no SQLSTATE 42703 on item.assignee_actor_id).
	bindStatus, _, bindBody := env.request(
		alice,
		http.MethodPost,
		"/v0/tenants/"+acmeTenant+"/agents/actor_acme_official/external-threads/"+linkID+"/bind-work-item",
		map[string]any{"work_item_id": wi.ID},
		"",
	)
	if bindStatus != http.StatusOK {
		t.Fatalf("#1764 bind-work-item status=%d want 200 body=%s", bindStatus, bindBody)
	}

	// 2. All 3 Base64 pagination cursors carrying NUL bytes MUST return 400 (never 500).
	skillNulCursor := base64.RawURLEncoding.EncodeToString([]byte(`["skill_\u0000bad","1.0.0"]`))
	if st, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/skill-manifests?cursor="+skillNulCursor, nil, ""); st != http.StatusBadRequest {
		t.Fatalf("#1764 skill-manifests NUL cursor status=%d want 400 body=%s", st, body)
	}

	task := createManagedTaskFixture(t, env, roomID, "r47-cursor-"+strconv.FormatInt(time.Now().UnixNano(), 36))
	presNulCursor := base64.RawURLEncoding.EncodeToString([]byte(task.ID + "\n1750000000000000\nrun_\x00bad"))
	if st, _, body := env.request(alice, http.MethodGet, "/v0/tasks/"+task.ID+"/runtime-presentation-runs?cursor="+presNulCursor, nil, ""); st != http.StatusBadRequest {
		t.Fatalf("#1764 runtime-presentation-runs NUL cursor status=%d want 400 body=%s", st, body)
	}

	memNulCursor := base64.RawURLEncoding.EncodeToString([]byte(`{"created_at":"2026-12-01T00:00:00Z","id":"amrev_\u0000bad"}`))
	if st, _, body := env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/agents/actor_acme_official/memory/history?cursor="+memNulCursor, nil, ""); st != http.StatusBadRequest {
		t.Fatalf("#1764 memory/history NUL cursor status=%d want 400 body=%s", st, body)
	}

	// 3. Public & Agent JSON/JSONB routes carrying NUL bytes MUST return 400 (never 500).
	publicNulCases := []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPut, "/v0/tenants/" + acmeTenant + "/agents/actor_acme_official/memory", map[string]any{"expected_revision": 0, "memory": "bad\x00memory"}},
		{http.MethodPost, "/v0/tenants/" + acmeTenant + "/agents/actor_acme_official/external-askers", map[string]any{"provider": "slack", "workspace_id": "ws_1", "external_user_id": "u_\x00bad"}},
		{http.MethodPost, "/v0/tenants/" + acmeTenant + "/agents/actor_acme_official/external-channels", map[string]any{"provider": "slack", "workspace_id": "ws_\x00bad"}},
	}
	for _, tc := range publicNulCases {
		st, _, body := env.request(alice, tc.method, tc.path, tc.body, "")
		if st != http.StatusBadRequest {
			t.Fatalf("#1764 public NUL %s %s status=%d want 400 body=%s", tc.method, tc.path, st, body)
		}
	}

	var placement agentcredential.ExpectedPlacement
	if err := env.pool.QueryRow(ctx, `SELECT computer_id, workspace_grant_id FROM agent_registrations WHERE agent_management_id=$1`, acmeOfficialAgentManagementID).
		Scan(&placement.ComputerID, &placement.WorkspaceGrantID); err != nil {
		t.Fatalf("load fixture placement: %v", err)
	}
	credSvc := agentcredential.NewWithSigningKey(env.pool, []byte(signingSecret))
	bootstrap, _, err := credSvc.EnsureManagedForPlacement(ctx, acmeOfficialAgentManagementID, "Managed Agent CLI NUL", placement, nil)
	if err != nil {
		t.Fatalf("EnsureManagedForPlacement: %v", err)
	}
	runID := "run_r47_nul_check"
	insertActiveExecutionContextAndRun(
		t, env,
		`["meta","`+acmeOfficialAgentManagementID+`","room","`+roomID+`"]`,
		"meta", "actor_acme_official", acmeOfficialAgentManagementID, roomID, "", runID,
	)
	code, tok, rawTok := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       runID,
		"context_kind": "room",
		"context_id":   roomID,
	})
	if code != http.StatusCreated {
		t.Fatalf("exchange Run Token: %d %s", code, rawTok)
	}

	agentNulCases := []struct {
		path string
		body map[string]any
	}{
		{"/api/agent/v1/agents/get", map[string]any{"actor_id": "actor_\x00bad"}},
		{"/api/agent/v1/room-members/add", map[string]any{"invocation_id": testInvocationID("r47_nul_add"), "actor_id": "actor_\x00bad"}},
		{"/api/agent/v1/tasks", map[string]any{"invocation_id": testInvocationID("r47_nul_create"), "name": "Bad\x00Task", "requirement": "Run"}},
		{"/api/agent/v1/tasks/check", map[string]any{"task_id": "wi_\x00bad"}},
		{"/api/agent/v1/tasks/send", map[string]any{"invocation_id": testInvocationID("r47_nul_send"), "task_id": task.ID, "message": "bad\x00msg"}},
		{"/api/agent/v1/tasks/stop", map[string]any{"invocation_id": testInvocationID("r47_nul_stop"), "task_id": "wi_\x00bad"}},
		{"/api/agent/v1/tasks/update", map[string]any{"invocation_id": testInvocationID("r47_nul_upd"), "task_id": task.ID, "state": "waiting", "wait_reason": "bad\x00reason"}},
		{"/api/agent/v1/agents/dispatch", map[string]any{"invocation_id": testInvocationID("r47_nul_disp"), "agent_id": "actor_\x00bad", "content": "hi"}},
		{"/api/agent/v1/apps/auto-reminders/set", map[string]any{"connection_id": "conn_\x00bad", "enabled": true}},
		{"/api/agent/v1/external-channels/askers/allow", map[string]any{"provider": "slack", "workspace_id": "ws_1", "external_user_id": "u_\x00bad"}},
		{"/api/agent/v1/external-channels/threads/bind-work-item", map[string]any{"link_id": linkID, "work_item_id": "wi_\x00bad"}},
	}
	for _, tc := range agentNulCases {
		st, body := doAgentHTTP(t, env, http.MethodPost, tc.path, tok.AccessToken, nil, tc.body)
		if st != http.StatusBadRequest {
			t.Fatalf("#1764 agent NUL POST %s status=%d want 400 body=%s", tc.path, st, body)
		}
	}
}
