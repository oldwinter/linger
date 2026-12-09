package integration_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const modelSourceTestAPIKey = "sk-model-source-never-stored"

type modelSourceComputers struct {
	recordingLocalComputers
	mu      sync.Mutex
	applied []nodeservicesinternal.ModelSourceApplyCommand
	tested  []nodeservicesinternal.ByokTestRequest
	status  nodeservicesinternal.ModelSourceStatus
	// duringApply runs while the Computer switches, before TeamHub moves
	// the Agents.
	duringApply    func()
	duringApplyCtx func(context.Context)
}

func (c *modelSourceComputers) LocalComputerModelSource(_ context.Context, _ roomagent.ModelSourceTarget) (nodeservicesinternal.ModelSourceStatus, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status, nil
}

func (c *modelSourceComputers) ApplyLocalComputerModelSource(ctx context.Context, _ roomagent.ModelSourceTarget, command nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.applied = append(c.applied, command)
	if c.duringApply != nil {
		c.duringApply()
	}
	if c.duringApplyCtx != nil {
		c.duringApplyCtx(ctx)
	}
	return c.status, nil
}

func (c *modelSourceComputers) TestLocalComputerByok(_ context.Context, _ roomagent.ModelSourceTarget, request nodeservicesinternal.ByokTestRequest) (nodeservicesinternal.ByokTestResult, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tested = append(c.tested, request)
	input := request.Byok
	if input.ApiKey == nil || *input.ApiKey != modelSourceTestAPIKey {
		return nodeservicesinternal.ByokTestResult{}, &roomagent.ModelSourceError{Code: "BYOK_AUTH_FAILED",
			Message: input.BaseUrl + input.Path + input.Endpoint + " rejected the API key (HTTP 401)."}
	}
	return nodeservicesinternal.ByokTestResult{Ok: true, Protocol: input.Protocol, Url: input.BaseUrl + input.Path + input.Endpoint, ModelId: input.ModelId, ContextWindow: 200000}, nil
}

func (c *modelSourceComputers) ListLocalComputerByokModels(_ context.Context, _ roomagent.ModelSourceTarget, endpoint nodeservicesinternal.ByokEndpointInput) (nodeservicesinternal.ByokModelList, error) {
	if endpoint.ApiKey == nil || *endpoint.ApiKey != modelSourceTestAPIKey {
		return nodeservicesinternal.ByokModelList{}, &roomagent.ModelSourceError{Code: "BYOK_AUTH_FAILED"}
	}
	window := 131072
	return nodeservicesinternal.ByokModelList{Url: endpoint.BaseUrl + endpoint.Path + "/models", Models: []nodeservicesinternal.ByokModel{{Id: "vendor/model", ContextWindow: &window}}}, nil
}

func (c *modelSourceComputers) appliedSnapshot() []nodeservicesinternal.ModelSourceApplyCommand {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]nodeservicesinternal.ModelSourceApplyCommand(nil), c.applied...)
}

type runStoppingAgentManagement struct {
	*recordingAgentManagement
	mu      sync.Mutex
	stopped []roomagent.RunCancelCommand
}

func (m *runStoppingAgentManagement) CancelRun(_ context.Context, command roomagent.RunCancelCommand) (roomagent.RunCancelResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.stopped = append(m.stopped, command)
	return roomagent.RunCancelResult{RunID: command.RunID, Status: "already_terminal"}, nil
}

func newModelSourceEnv(t *testing.T, management roomagent.AgentManagement, computers *modelSourceComputers) (*testEnv, *http.Client) {
	t.Helper()
	databaseURL := newIntegrationDatabase(t)
	pool, err := pgxpool.New(context.Background(), databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	seedReadyFixtureComputers(t, pool)
	if _, err := pool.Exec(t.Context(), `
UPDATE local_computers
SET runtime_inventory = '["codex","pi"]'::jsonb,
    runtime_diagnostics = jsonb_build_array(
        jsonb_build_object('type','codex','status','ready','protocol','app-server','checked_at',to_jsonb(now())),
        jsonb_build_object('type','pi','status','ready','protocol','rpc','checked_at',to_jsonb(now())),
        jsonb_build_object('type','claude','status','not_installed','protocol','stream-json','checked_at',to_jsonb(now())))
WHERE computer_id = $1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}
	artifactRoot := integrationArtifactRoot(t)
	application, err := newIntegrationApp(context.Background(), config.ForTest(func(c *config.Config) {
		c.DatabaseURL = databaseURL
		c.SessionTTL = time.Hour
		c.CookieName = "teamhub_session"
		c.TeamHubInternalToken = teamHubInternalToken
		c.NodeServicesInternalToken = nodeServicesInternalToken
		c.AgentRunTokenSecret = agentRunTokenSecret
		c.RoomDocument.RuntimeURL = "http://document-runtime.test"
		c.ArtifactStorageRoot = artifactRoot
	}), withAgentManagement(management), withLocalComputers(computers))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(application.Close)
	server := httptest.NewServer(application.Handler())
	registerIntegrationServerCleanup(t, server)
	env := &testEnv{t: t, databaseURL: databaseURL, pool: pool, server: server, artifactRoot: artifactRoot}
	return env, env.login("alice", alicePassword)
}

func fixturePiRuntime(model string) map[string]any {
	return map[string]any{"model": model, "placement": map[string]any{
		"type": "local", "computer_id": fixtureComputerID, "runtime_type": "pi", "workspace_grant_id": "grant_files",
	}}
}

// TestLocalComputerModelSourceSwitchMovesAgentsAndEndsChosenWork covers what
// needs PostgreSQL: the owner-only view, Pi-only scoping for BYOK (leaving
// Codex subscription Agents untouched even while busy), the refusal while a Pi
// Agent works, and the forced switch that ends Pi work and moves Pi Agents in
// one transaction, without TeamHub keeping the API key.
func TestLocalComputerModelSourceSwitchMovesAgentsAndEndsChosenWork(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	effort := "high"
	directPi := true
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels-byok/vendor/model", ReasoningEffort: &effort,
		DirectPi: &directPi,
		Byok:     nodeservicesinternal.ByokSummary{Configured: true, KeySaved: true},
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	bob := seedPeerHuman(t, env)
	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"

	agents := map[string]tenantAgentUpdateView{}
	for _, name := range []string{"Worker", "Idler"} {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{"name": name, "instructions": "Keep work", "runtime": fixturePiRuntime("localmodels-lib-qwen/Qwen")}, "model-source-create-"+name)
		if status != http.StatusCreated {
			t.Fatalf("create %s: %d %s", name, status, body)
		}
		var created tenantAgentUpdateView
		decode(t, body, &created)
		agents[name] = created
	}
	// A Codex subscription Agent on the same Computer (even with active work)
	// must be completely unaffected by BYOK switches.
	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{"name": "CodexSub", "instructions": "Keep subscription", "runtime": fixtureRuntime("codex-default")}, "model-source-create-CodexSub")
	if status != http.StatusCreated {
		t.Fatalf("create CodexSub: %d %s", status, body)
	}
	var codexSub tenantAgentUpdateView
	decode(t, body, &codexSub)
	insertRuntimeRoomMembershipForAgent(t, env.pool, "room_model_source_codex", codexSub.Actor.ID)
	codexCtx, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: codexSub.AgentManagementID, RoomID: "room_model_source_codex"}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES('codex-sub-run',$1,'running',clock_timestamp())`, codexCtx.Context.ContextKey); err != nil {
		t.Fatal(err)
	}

	status, _, body = env.request(alice, http.MethodGet, base, nil, "")
	if status != http.StatusOK || !containsJSONText(body, `"viewer_is_owner":true`) || !containsJSONText(body, `"mode":"byok"`) {
		t.Fatalf("owner view: %d %s", status, body)
	}
	status, _, body = env.request(bob, http.MethodGet, base, nil, "")
	if status != http.StatusOK || !containsJSONText(body, `"viewer_is_owner":false`) || containsJSONText(body, `"status"`) {
		t.Fatalf("member view: %d %s", status, body)
	}
	byokSwitch := map[string]any{"mode": "byok", "runtime": "pi", "byok": map[string]any{
		"base_url": "https://api.example.com", "path": "/api/v3", "endpoint": "/messages", "protocol": "anthropic",
		"api_key": modelSourceTestAPIKey, "model_id": "vendor/model",
	}}
	status, _, body = env.request(bob, http.MethodPost, base, byokSwitch, "")
	if status != http.StatusForbidden || !containsJSONText(body, "MODEL_SOURCE_FORBIDDEN") {
		t.Fatalf("member switch: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{"mode": "subscription", "runtime": "pi"}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("subscription on pi: %d %s", status, body)
	}

	status, _, body = env.request(alice, http.MethodPost, base+"/test", map[string]any{"byok": byokSwitch["byok"]}, "")
	if status != http.StatusOK || !containsJSONText(body, `"context_window":200000`) ||
		!containsJSONText(body, `"url":"https://api.example.com/api/v3/messages"`) || containsJSONText(body, modelSourceTestAPIKey) {
		t.Fatalf("BYOK test: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, base+"/test", byokSwitch["byok"], "")
	if status != http.StatusBadRequest {
		t.Fatalf("BYOK test without its envelope: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, base+"/test", map[string]any{"byok": map[string]any{"base_url": "https://api.example.com", "path": "v1", "endpoint": "/messages", "protocol": "anthropic", "model_id": "vendor/model"}}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("BYOK test with a path that is not a path: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, base+"/test", map[string]any{"byok": map[string]any{"base_url": "https://api.example.com", "path": "/v1", "endpoint": "/messages", "protocol": "anthropic", "api_key": "wrong", "model_id": "vendor/model"}}, "")
	if status != http.StatusConflict || !containsJSONText(body, "BYOK_AUTH_FAILED") ||
		!containsJSONText(body, "https://api.example.com/v1/messages rejected the API key (HTTP 401).") {
		t.Fatalf("BYOK test with a wrong key: %d %s", status, body)
	}
	status, _, body = env.request(alice, http.MethodPost, base+"/models", map[string]any{"base_url": "https://api.example.com", "path": "/v1", "endpoint": "/chat/completions", "protocol": "openai-chat", "api_key": modelSourceTestAPIKey}, "")
	if status != http.StatusOK || !containsJSONText(body, `"context_window":131072`) || containsJSONText(body, modelSourceTestAPIKey) {
		t.Fatalf("BYOK models: %d %s", status, body)
	}
	status, _, body = env.request(bob, http.MethodPost, base+"/models", map[string]any{"base_url": "https://api.example.com", "path": "/v1", "endpoint": "/chat/completions", "protocol": "openai-chat", "api_key": modelSourceTestAPIKey}, "")
	if status != http.StatusForbidden {
		t.Fatalf("member BYOK models: %d %s", status, body)
	}

	const roomID = "room_model_source_worker"
	worker := agents["Worker"]
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomID, worker.Actor.ID)
	ensured, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: worker.AgentManagementID, RoomID: roomID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES('model-source-run',$1,'running',clock_timestamp())`, ensured.Context.ContextKey); err != nil {
		t.Fatal(err)
	}

	// Running work on Pi refuses the switch before the Computer changes, and
	// never lists the busy Codex subscription Agent.
	status, _, body = env.request(alice, http.MethodPost, base, byokSwitch, "")
	if status != http.StatusConflict || !containsJSONText(body, "AGENT_HAS_ACTIVE_RUNS") || !containsJSONText(body, `"reason":"Worker"`) ||
		containsJSONText(body, "Idler") || containsJSONText(body, "CodexSub") || len(computers.appliedSnapshot()) != 0 {
		t.Fatalf("busy switch: %d %s applied=%d", status, body, len(computers.appliedSnapshot()))
	}

	forced := map[string]any{"mode": "byok", "runtime": "pi", "byok": byokSwitch["byok"], "force_terminate": true}
	status, _, body = env.request(alice, http.MethodPost, base, forced, "")
	if status != http.StatusOK || !containsJSONText(body, `"terminated_run_count":1`) || !containsJSONText(body, `"updated_agent_count":2`) || containsJSONText(body, modelSourceTestAPIKey) {
		t.Fatalf("forced switch: %d %s", status, body)
	}
	applied := computers.appliedSnapshot()
	if len(applied) != 1 || applied[0].Byok == nil || applied[0].Byok.ApiKey == nil || *applied[0].Byok.ApiKey != modelSourceTestAPIKey {
		t.Fatalf("command sent to the Computer: %+v", applied)
	}
	var runStatus, runReason string
	if err := env.pool.QueryRow(t.Context(), `SELECT status,terminal->>'reason' FROM agent_local_runs WHERE run_id='model-source-run'`).Scan(&runStatus, &runReason); err != nil {
		t.Fatal(err)
	}
	if runStatus != "canceled" || runReason != "model_source_switched" {
		t.Fatalf("ended run: %s/%s", runStatus, runReason)
	}
	for name, agent := range agents {
		if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND computer_id=$2 AND local_runtime_type='pi'
			AND runtime_model='localmodels-byok/vendor/model' AND runtime_reasoning_effort='high' AND configuration_revision=2`, agent.Actor.ID, fixtureComputerID) != 1 {
			t.Fatalf("%s was not moved to Pi's new BYOK model", name)
		}
	}
	// CodexSub and its running work stay completely untouched.
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND configuration_revision=1`, codexSub.Actor.ID) != 1 {
		t.Fatal("Codex subscription Agent was unexpectedly modified by BYOK switch")
	}
	var codexRunStatus string
	if err := env.pool.QueryRow(t.Context(), `SELECT status FROM agent_local_runs WHERE run_id='codex-sub-run'`).Scan(&codexRunStatus); err != nil || codexRunStatus != "running" {
		t.Fatalf("Codex subscription run = %q (%v), want running", codexRunStatus, err)
	}
	notified := strings.Join(management.notifiedSnapshot(), ",")
	if !strings.Contains(notified, worker.AgentManagementID) || !strings.Contains(notified, agents["Idler"].AgentManagementID) || strings.Contains(notified, codexSub.AgentManagementID) {
		t.Fatalf("Agent Service notifications: %s", notified)
	}
	management.mu.Lock()
	stopped := append([]roomagent.RunCancelCommand(nil), management.stopped...)
	management.mu.Unlock()
	if len(stopped) != 1 || stopped[0].RunID != "model-source-run" || stopped[0].AgentID != worker.AgentManagementID || stopped[0].RoomID != roomID {
		t.Fatalf("live process stops: %+v", stopped)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE description LIKE '%'||$1||'%' OR instructions LIKE '%'||$1||'%'`, modelSourceTestAPIKey) != 0 {
		t.Fatal("TeamHub stored the API key")
	}

	// A repeated switch to the same target leaves the Agents alone (and succeeds even while CodexSub is still running).
	status, _, body = env.request(alice, http.MethodPost, base, byokSwitch, "")
	if status != http.StatusOK || !containsJSONText(body, `"updated_agent_count":0`) {
		t.Fatalf("repeated switch: %d %s", status, body)
	}
}

// TestLocalComputerModelSourceWorkStartedDuringSwitchKeepsOnlyItsAgent covers
// work that starts after the busy check while the Computer switches: the
// Computer has changed, so the idle Agent moves and only the working one waits
// for the owner, whose forced retry moves it too.
func TestLocalComputerModelSourceWorkStartedDuringSwitchKeepsOnlyItsAgent(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "subscription", Runtime: "claude", RuntimeModel: "claude-default",
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"

	agents := map[string]tenantAgentUpdateView{}
	for _, name := range []string{"Worker", "Idler"} {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{"name": name, "instructions": "Keep work", "runtime": fixtureRuntime("codex-default")}, "late-work-create-"+name)
		if status != http.StatusCreated {
			t.Fatalf("create %s: %d %s", name, status, body)
		}
		var created tenantAgentUpdateView
		decode(t, body, &created)
		agents[name] = created
	}
	const roomID = "room_model_source_late_worker"
	worker := agents["Worker"]
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomID, worker.Actor.ID)
	ensured, err := agentruntimestate.New(env.pool).EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: worker.AgentManagementID, RoomID: roomID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	computers.duringApply = func() {
		computers.duringApply = nil
		if _, err := env.pool.Exec(context.Background(), `INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES('model-source-late-run',$1,'running',clock_timestamp())`, ensured.Context.ContextKey); err != nil {
			t.Error(err)
		}
	}
	moved := func(agent tenantAgentUpdateView) bool {
		return countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='claude' AND runtime_model='claude-default'`, agent.Actor.ID) == 1
	}

	subscription := map[string]any{"mode": "subscription", "runtime": "claude"}
	status, _, body := env.request(alice, http.MethodPost, base, subscription, "")
	if status != http.StatusConflict || !containsJSONText(body, "AGENT_HAS_ACTIVE_RUNS") || !containsJSONText(body, `"reason":"Worker"`) || containsJSONText(body, "Idler") {
		t.Fatalf("switch with late work: %d %s", status, body)
	}
	if !moved(agents["Idler"]) || moved(worker) {
		t.Fatalf("after late work: Idler moved=%v, Worker moved=%v", moved(agents["Idler"]), moved(worker))
	}

	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{"mode": "subscription", "runtime": "claude", "force_terminate": true}, "")
	if status != http.StatusOK || !containsJSONText(body, `"terminated_run_count":1`) || !containsJSONText(body, `"updated_agent_count":1`) {
		t.Fatalf("forced retry: %d %s", status, body)
	}
	if !moved(worker) {
		t.Fatal("the forced retry did not move Worker")
	}
}

// TestLocalComputerModelSourceDetachesFromClientCancelAndRejectsInvalidStatus
// verifies that a client disconnecting mid-apply does not cancel the in-flight
// switch or its Agent reconciliation, and that an invalid returned mode or
// empty runtime_model is rejected before Agents move.
func TestLocalComputerModelSourceDetachesFromClientCancelAndRejectsInvalidStatus(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	localModel := "localmodels-library/localmodels-lib-qwen3-8-27b/Qwen3.8-27B-UD-Q4_K_M"
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels/localmodels-byok",
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"

	status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{"name": "SwitchAgent", "instructions": "Keep work", "runtime": fixturePiRuntime("localmodels-byok/demo")}, "detach-create-agent")
	if status != http.StatusCreated {
		t.Fatalf("create agent: %d %s", status, body)
	}
	var agent tenantAgentUpdateView
	decode(t, body, &agent)

	// 1. Mismatched mode or empty runtime_model returns MODEL_SOURCE_FAILED (502)
	// and leaves the Agent untouched.
	for _, invalidStatus := range []nodeservicesinternal.ModelSourceStatus{
		{Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels/localmodels-byok"},
		{Mode: "local", Runtime: "pi", RuntimeModel: ""},
	} {
		computers.status = invalidStatus
		status, _, body = env.request(alice, http.MethodPost, base, map[string]any{"mode": "local", "runtime": "pi"}, "")
		if status != http.StatusBadGateway || !containsJSONText(body, "MODEL_SOURCE_FAILED") {
			t.Fatalf("invalid status %+v -> %d %s", invalidStatus, status, body)
		}
		if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='pi' AND runtime_model='localmodels-byok/demo'`, agent.Actor.ID) != 1 {
			t.Fatalf("agent moved despite invalid status %+v", invalidStatus)
		}
	}

	// 2. Client canceling mid-apply still finishes Apply and moves the Agent.
	computers.status = nodeservicesinternal.ModelSourceStatus{
		Mode: "local", Runtime: "pi", RuntimeModel: localModel,
	}
	reqCtx, cancelReq := context.WithCancel(t.Context())
	defer cancelReq()
	applyCtxErrCh := make(chan error, 1)
	computers.duringApplyCtx = func(ctx context.Context) {
		cancelReq()
		time.Sleep(50 * time.Millisecond)
		applyCtxErrCh <- ctx.Err()
	}
	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, env.server.URL+base, strings.NewReader(`{"mode":"local","runtime":"pi"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	if resp, err := alice.Do(req); err == nil {
		_ = resp.Body.Close()
	}
	if applyCtxErr := <-applyCtxErrCh; applyCtxErr != nil {
		t.Fatalf("apply context was canceled with client disconnect: %v", applyCtxErr)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='pi' AND runtime_model=$2`, agent.Actor.ID, localModel) == 1 {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='pi' AND runtime_model=$2`, agent.Actor.ID, localModel) != 1 {
		t.Fatal("agent was not reconciled after client disconnected mid-switch")
	}
}

// TestLocalComputerModelSourceByokReapplyClearsAnotherMeBackgroundFailures
// proves that re-applying the same BYOK (runtime, model, effort) still clears
// another_me_background_failures and emits the another-me invalidation hint
// without bumping ConfigurationRevision.
func TestLocalComputerModelSourceByokReapplyClearsAnotherMeBackgroundFailures(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	effort := "high"
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "byok", Runtime: "claude", RuntimeModel: "localmodels-byok", ReasoningEffort: &effort,
		Byok: nodeservicesinternal.ByokSummary{Configured: true, KeySaved: true},
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"

	const anotherMeID = "actor_byok_reapply_anotherme"
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent','Alice Another Me','@byok-reapply-anotherme')`, anotherMeID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,description,instructions,runtime_model,runtime_reasoning_effort,
		created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,computer_id,local_runtime_type,workspace_grant_id,configuration_revision
	) VALUES($1,$2,'management-byok-reapply-anotherme','active','Background','Work safely','localmodels-byok','high','actor_acme_alice','sponsor','anotherme','actor_acme_alice',$3,'claude','grant_files',1)`,
		anotherMeID, acmeTenant, fixtureComputerID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO another_me_background_failures(agent_actor_id,tenant_id,consecutive_failures,reason,last_failed_at) VALUES($1,$2,3,'runtime_unavailable',now())`, anotherMeID, acmeTenant); err != nil {
		t.Fatal(err)
	}

	hints := listenTenantHints(t, env.pool)
	const anotherMeHint = realtime.InvalidationKindPrefix + realtime.InvalidateAnotherMe

	byokReapply := map[string]any{
		"mode":    "byok",
		"runtime": "claude",
		"byok": map[string]any{
			"base_url": "https://api.example.com",
			"path":     "/api/v3",
			"endpoint": "/messages",
			"protocol": "anthropic",
			"api_key":  modelSourceTestAPIKey,
			"model_id": "vendor/model",
		},
	}
	status, _, body := env.request(alice, http.MethodPost, base, byokReapply, "")
	if status != http.StatusOK || !containsJSONText(body, `"updated_agent_count":0`) {
		t.Fatalf("BYOK reapply: %d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND configuration_revision=1`, anotherMeID) != 1 {
		t.Fatal("BYOK reapply unexpectedly bumped configuration_revision")
	}
	if got := countRows(t, env, `SELECT count(*) FROM another_me_background_failures WHERE agent_actor_id=$1`, anotherMeID); got != 0 {
		t.Fatalf("another_me_background_failures count = %d, want 0", got)
	}
	if got := hints()[anotherMeHint]; got != 1 {
		t.Fatalf("another-me invalidation hints = %d, want 1", got)
	}
	status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/another-me", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET another-me: %d %s", status, body)
	}
	var anotherMe httpapi.AnotherMe
	decode(t, body, &anotherMe)
	if anotherMe.BackgroundFailure != nil {
		t.Fatalf("Another Me still shows background failure after BYOK reapply: %+v", anotherMe.BackgroundFailure)
	}
}

// TestLocalComputerModelSourceBulkSwitchDeferSkipTerminateAndRestartDurability
// verifies end-to-end against PostgreSQL:
//  1. Explicit runtime + model + thinking effort switching (Antigravity + Gemini 4 Neon + XHigh),
//  2. Catalog validation rejecting unknown models or unsupported efforts,
//  3. on_busy=defer switching idle Agents immediately while persisting pending_runtime_* on
//     busy Agents across multiple concurrent runs and auto-applying atomically once the last run finishes,
//  4. on_busy=skip switching idle Agents only and leaving busy Agents untouched,
//  5. Restart durability via StartEpoch reconciling persisted pending_runtime_* switches,
//  6. on_busy=terminate + agent_scope=selected canceling and switching only targeted Agents,
//  7. Concurrent FinishLocalRun vs ClaimLocalRun race applying pending switch before claiming queued work.
func TestLocalComputerModelSourceBulkSwitchDeferSkipTerminateAndRestartDurability(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "subscription", Runtime: "antigravity", RuntimeModel: "antigravity-default",
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	if _, err := env.pool.Exec(t.Context(), `
UPDATE local_computers
SET runtime_inventory = '["codex","antigravity","pi"]'::jsonb,
    runtime_diagnostics = jsonb_build_array(
        jsonb_build_object(
            'type','codex','status','ready','protocol','app-server','checked_at',to_jsonb(now()),
            'models',jsonb_build_array(
                jsonb_build_object('id','codex-default','label','Codex default','allowed_reasoning_effort',jsonb_build_array('low','medium','high'),'default_reasoning_effort','medium','is_default',true)
            )
        ),
        jsonb_build_object(
            'type','antigravity','status','ready','protocol','acp','checked_at',to_jsonb(now()),
            'models',jsonb_build_array(
                jsonb_build_object('id','gemini-4-neon','label','Gemini 4 Neon','allowed_reasoning_effort',jsonb_build_array('low','medium','high','xhigh'),'default_reasoning_effort','medium','is_default',true),
                jsonb_build_object('id','gemini-flash-plain','label','Gemini Flash Plain','allowed_reasoning_effort',jsonb_build_array())
            )
        ),
        jsonb_build_object('type','pi','status','ready','protocol','rpc','checked_at',to_jsonb(now()))
    )
WHERE computer_id = $1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}

	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"
	handler := env.server.Config.Handler

	// Start an active Agent Service epoch so FinishLocalRun and ClaimLocalRun run through the real HTTP runtime API.
	const epoch1 = "epoch-bulk-switch-1"
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, map[string]any{
		"epoch": epoch1,
	}); code != http.StatusOK {
		t.Fatalf("start epoch1: %d %s", code, raw)
	}
	// Mark computer online again after StartEpoch resets local computers offline.
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online', last_seen_at=now() WHERE computer_id=$1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}

	agents := map[string]tenantAgentUpdateView{}
	for _, name := range []string{"Worker", "Idler", "Custom"} {
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
			"name": name, "instructions": "Bulk switch work", "runtime": fixtureRuntime("codex-default"),
		}, "bulk-switch-create-"+name)
		if status != http.StatusCreated {
			t.Fatalf("create %s: %d %s", name, status, body)
		}
		var created tenantAgentUpdateView
		decode(t, body, &created)
		agents[name] = created
	}
	worker := agents["Worker"]
	idler := agents["Idler"]
	custom := agents["Custom"]

	// Give Worker TWO concurrent running runs across two different rooms.
	const room1 = "room_bulk_defer_1"
	const room2 = "room_bulk_defer_2"
	insertRuntimeRoomMembershipForAgent(t, env.pool, room1, worker.Actor.ID)
	insertRuntimeRoomMembershipForAgent(t, env.pool, room2, worker.Actor.ID)
	rs := agentruntimestate.New(env.pool)
	ctx1, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: worker.AgentManagementID, RoomID: room1}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx2, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: worker.AgentManagementID, RoomID: room2}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('bulk-run-1',$1,'running',$3,'claim-1',1,clock_timestamp()),
      ('bulk-run-2',$2,'running',$3,'claim-2',1,clock_timestamp())`,
		ctx1.Context.ContextKey, ctx2.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}

	// 1. Catalog validation rejects unknown models and unsupported efforts before mutating the Computer.
	if status, _, body := env.request(alice, http.MethodPost, base, map[string]any{
		"mode": "subscription", "runtime": "antigravity", "model": "nonexistent-model", "on_busy": "defer",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("unknown model -> %d %s, want 400", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, base, map[string]any{
		"mode": "subscription", "runtime": "antigravity", "model": "gemini-4-neon", "reasoning_effort": "ultra", "on_busy": "defer",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("unsupported effort -> %d %s, want 400", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPost, base, map[string]any{
		"mode": "subscription", "runtime": "antigravity", "model": "gemini-flash-plain", "reasoning_effort": "low", "on_busy": "defer",
	}, ""); status != http.StatusBadRequest {
		t.Fatalf("effort on no-effort model -> %d %s, want 400", status, body)
	}

	// 2. on_busy=defer switches idle Agents immediately and queues pending_runtime_* on Worker without killing its runs.
	status, _, body := env.request(alice, http.MethodPost, base, map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "xhigh",
		"on_busy":          "defer",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("defer switch failed: %d %s", status, body)
	}
	var view httpapi.ModelSourceView
	decode(t, body, &view)
	if view.UpdatedAgentCount == nil || *view.UpdatedAgentCount != 2 {
		t.Fatalf("updated_agent_count = %v, want 2 (body=%s)", view.UpdatedAgentCount, body)
	}
	if view.DeferredAgentCount == nil || *view.DeferredAgentCount != 1 || view.DeferredAgents == nil || len(*view.DeferredAgents) != 1 {
		t.Fatalf("deferred_agents = %+v (count=%v), want 1 Worker", view.DeferredAgents, view.DeferredAgentCount)
	}
	if (*view.DeferredAgents)[0].ActorId != worker.Actor.ID || (*view.DeferredAgents)[0].PendingSwitch == nil ||
		(*view.DeferredAgents)[0].PendingSwitch.Runtime != httpapi.ModelSourceRuntimeAntigravity ||
		(*view.DeferredAgents)[0].PendingSwitch.Model != "gemini-4-neon" ||
		(*view.DeferredAgents)[0].PendingSwitch.ReasoningEffort == nil ||
		*(*view.DeferredAgents)[0].PendingSwitch.ReasoningEffort != "xhigh" {
		t.Fatalf("unexpected deferred agent payload: %+v", (*view.DeferredAgents)[0])
	}
	if view.TerminatedRunCount == nil || *view.TerminatedRunCount != 0 {
		t.Fatalf("defer must never terminate runs, got terminated=%v", view.TerminatedRunCount)
	}
	// Verify Worker stays on codex with pending_runtime_* persisted while Idler & Custom switched immediately.
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND pending_runtime_type='antigravity' AND pending_runtime_model='gemini-4-neon' AND pending_runtime_reasoning_effort='xhigh'`, worker.Actor.ID) != 1 {
		t.Fatal("Worker did not persist pending_runtime_* while keeping active codex config")
	}
	for _, idle := range []tenantAgentUpdateView{idler, custom} {
		if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND runtime_model='gemini-4-neon' AND runtime_reasoning_effort='xhigh' AND pending_runtime_type IS NULL`, idle.Actor.ID) != 1 {
			t.Fatalf("idle agent %s did not switch immediately to antigravity/gemini-4-neon/xhigh", idle.Actor.ID)
		}
	}
	if countRows(t, env, `SELECT count(*) FROM agent_local_runs WHERE run_id IN ('bulk-run-1','bulk-run-2') AND status='running'`) != 2 {
		t.Fatal("defer switch unexpectedly altered running runs")
	}

	// GET /model-source exposes live busy and pending_switch status for owners.
	status, _, body = env.request(alice, http.MethodGet, base, nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET model-source: %d %s", status, body)
	}
	var liveView httpapi.ModelSourceView
	decode(t, body, &liveView)
	if liveView.Agents == nil || len(*liveView.Agents) < 3 {
		t.Fatalf("expected live agents list on GET model-source, got %+v", liveView.Agents)
	}
	foundWorkerPending := false
	for _, a := range *liveView.Agents {
		if a.ActorId == worker.Actor.ID && a.Busy && a.PendingSwitch != nil && a.PendingSwitch.Model == "gemini-4-neon" {
			foundWorkerPending = true
		}
	}
	if !foundWorkerPending {
		t.Fatalf("GET model-source did not show Worker busy + pending_switch: %+v", *liveView.Agents)
	}

	// 3. Finishing Run 1 while Run 2 is still running must NOT apply pending switch yet.
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/finish", teamHubInternalToken, map[string]any{
		"context_key": ctx1.Context.ContextKey, "epoch": epoch1, "run_id": "bulk-run-1",
		"terminal": map[string]any{"type": "succeeded"},
	}); code != http.StatusOK {
		t.Fatalf("finish bulk-run-1: %d %s", code, raw)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND pending_runtime_type='antigravity'`, worker.Actor.ID) != 1 {
		t.Fatal("pending switch applied prematurely while bulk-run-2 was still running")
	}

	// Finishing Run 2 drains Worker's active work -> terminal hook auto-applies pending switch atomically!
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/finish", teamHubInternalToken, map[string]any{
		"context_key": ctx2.Context.ContextKey, "epoch": epoch1, "run_id": "bulk-run-2",
		"terminal": map[string]any{"type": "succeeded"},
	}); code != http.StatusOK {
		t.Fatalf("finish bulk-run-2: %d %s", code, raw)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND runtime_model='gemini-4-neon' AND runtime_reasoning_effort='xhigh' AND pending_runtime_type IS NULL AND configuration_revision=2 AND assignment_revision=2`, worker.Actor.ID) != 1 {
		t.Fatal("terminal hook did not auto-apply Worker's deferred switch after last active run finished")
	}

	// 4. on_busy=skip switches idle Agents only and leaves busy Worker untouched without pending switch.
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('bulk-run-skip',$1,'running',$2,'claim-skip',2,clock_timestamp())`,
		ctx1.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}
	computers.status = nodeservicesinternal.ModelSourceStatus{
		Mode: "subscription", Runtime: "codex", RuntimeModel: "codex-default",
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode": "subscription", "runtime": "codex", "model": "codex-default", "reasoning_effort": "medium", "on_busy": "skip",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("skip switch failed: %d %s", status, body)
	}
	var skipView httpapi.ModelSourceView
	decode(t, body, &skipView)
	if skipView.UpdatedAgentCount == nil || *skipView.UpdatedAgentCount != 2 ||
		skipView.SkippedAgentCount == nil || *skipView.SkippedAgentCount != 1 ||
		skipView.SkippedAgents == nil || len(*skipView.SkippedAgents) != 1 ||
		(*skipView.SkippedAgents)[0].ActorId != worker.Actor.ID {
		t.Fatalf("unexpected skip response: %s", body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND runtime_model='gemini-4-neon' AND pending_runtime_type IS NULL`, worker.Actor.ID) != 1 {
		t.Fatal("on_busy=skip must leave busy Worker untouched with no pending switch")
	}

	// 5. Restart durability: defer switch while Worker runs, then StartEpoch (simulated restart) reconciles it.
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode": "subscription", "runtime": "codex", "model": "codex-default", "reasoning_effort": "high", "on_busy": "defer",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("defer before restart failed: %d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND pending_runtime_type='codex' AND pending_runtime_model='codex-default' AND pending_runtime_reasoning_effort='high'`, worker.Actor.ID) != 1 {
		t.Fatal("pending switch was not persisted before restart")
	}
	// Simulate restart with fresh services wired just like App.
	restartedRS := agentruntimestate.New(env.pool)
	restartedRegistry := agentregistry.New(env.pool, nil, nil, management, nil)
	restartedRS.OnAgentLocalWorkSettled(restartedRegistry.ApplyPendingRuntimeSwitchIfIdle)
	restartedRS.OnAgentWorkReconcile(restartedRegistry.ReconcilePendingRuntimeSwitches)
	const epoch2 = "epoch-bulk-switch-2"
	if _, err := restartedRS.StartEpoch(t.Context(), epoch2); err != nil {
		t.Fatalf("restarted StartEpoch: %v", err)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='high' AND pending_runtime_type IS NULL`, worker.Actor.ID) != 1 {
		t.Fatal("pending switch did not survive restart and reconcile on StartEpoch")
	}

	// Restore online status for remaining HTTP tests.
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online', last_seen_at=now() WHERE computer_id=$1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}

	// 6. agent_scope=selected + on_busy=terminate cancels and switches ONLY Worker while leaving busy Idler untouched.
	const roomIdler = "room_bulk_idler"
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomIdler, idler.Actor.ID)
	idlerCtx, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: idler.AgentManagementID, RoomID: roomIdler}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('bulk-term-worker',$1,'running',$3,'claim-tw',3,clock_timestamp()),
      ('bulk-keep-idler',$2,'running',$3,'claim-ki',3,clock_timestamp())`,
		ctx1.Context.ContextKey, idlerCtx.Context.ContextKey, epoch2); err != nil {
		t.Fatal(err)
	}
	computers.status = nodeservicesinternal.ModelSourceStatus{
		Mode: "subscription", Runtime: "antigravity", RuntimeModel: "antigravity-default",
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "high",
		"agent_scope":      "selected",
		"agent_ids":        []string{worker.Actor.ID},
		"on_busy":          "terminate",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("selected terminate switch failed: %d %s", status, body)
	}
	var termView httpapi.ModelSourceView
	decode(t, body, &termView)
	if termView.UpdatedAgentCount == nil || *termView.UpdatedAgentCount != 1 || termView.TerminatedRunCount == nil || *termView.TerminatedRunCount != 1 {
		t.Fatalf("selected terminate response = %s", body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_local_runs WHERE run_id='bulk-term-worker' AND status='canceled'`) != 1 {
		t.Fatal("Worker run was not terminated")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_local_runs WHERE run_id='bulk-keep-idler' AND status='running'`) != 1 {
		t.Fatal("Unselected Idler run was unexpectedly terminated")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex'`, idler.Actor.ID) != 1 {
		t.Fatal("Unselected Idler was unexpectedly switched")
	}

	// 7. ClaimLocalRun pre-claim safety net: queued run claims at NEW configuration_revision.
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations
SET pending_runtime_type='codex', pending_runtime_model='codex-default', pending_runtime_reasoning_effort='low'
WHERE actor_id=$1`, worker.Actor.ID); err != nil {
		t.Fatal(err)
	}
	var revBeforeClaim int64
	if err := env.pool.QueryRow(t.Context(), `SELECT configuration_revision FROM agent_registrations WHERE actor_id=$1`, worker.Actor.ID).Scan(&revBeforeClaim); err != nil {
		t.Fatal(err)
	}
	submitted, err := rs.SubmitTrustedTurn(t.Context(), agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: ctx1.Context.ContextKey,
		Epoch:      epoch2,
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("inp-bulk-next", "trusted_turn", "room:"+room1, "next turn")},
	})
	if err != nil {
		t.Fatalf("submit queued turn: %v", err)
	}
	// Claim through the real HTTP endpoint (wired to ApplyPendingRuntimeSwitchIfIdle).
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/claim", teamHubInternalToken, map[string]any{
		"context_key": ctx1.Context.ContextKey, "epoch": epoch2, "claim_id": "claim-next-turn",
	}); code != http.StatusOK {
		t.Fatalf("claim queued run with pending switch: %d %s", code, raw)
	}
	var claimedRev int64
	if err := env.pool.QueryRow(t.Context(), `SELECT claim_configuration_revision FROM agent_local_runs WHERE run_id=$1`, submitted.RunID).Scan(&claimedRev); err != nil {
		t.Fatal(err)
	}
	if claimedRev != revBeforeClaim+1 {
		t.Fatalf("queued run claimed at revision %d, want %d (after applying pending switch)", claimedRev, revBeforeClaim+1)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='low' AND pending_runtime_type IS NULL`, worker.Actor.ID) != 1 {
		t.Fatal("ClaimLocalRun did not apply pending switch atomically before claiming queued run")
	}
}

// TestLocalComputerModelSourceConsistencyAndPendingStateMachine717 verifies the
// PostgreSQL-backed consistency & state-machine fixes from #717:
//  1. Partial/scoped subscription switches ("selected"/"follow_default") do not
//     clobber an active host BYOK/local model-source.json.
//  2. All-busy on_busy=skip switches never invoke ApplyLocalComputerModelSource.
//  3. Pre- vs post-apply ResolveSubscriptionModelTarget mismatch preserves the
//     pre-validated catalog model instead of failing 400 after host mutation.
//  4. on_busy=skip clears stale pending_runtime_* when the busy Agent already
//     matches the new switch target.
//  5. Another Me's deferred switch syncs idle follows_another_me_runtime=true
//     General followers immediately and queues pending_runtime_* on busy ones.
//  6. Abnormal local run termination (room_membership_revoked, task_archived,
//     task_terminal, context_deleted) triggers post-commit settle and applies
//     pending_runtime_* automatically.
func TestLocalComputerModelSourceConsistencyAndPendingStateMachine717(t *testing.T) {
	allowParallelIntegrationTest(t)
	management := &runStoppingAgentManagement{recordingAgentManagement: &recordingAgentManagement{}}
	directPi := true
	computers := &modelSourceComputers{status: nodeservicesinternal.ModelSourceStatus{
		Mode: "byok", Runtime: "pi", RuntimeModel: "localmodels-byok/vendor/model",
		DirectPi: &directPi,
		Byok:     nodeservicesinternal.ByokSummary{Configured: true, KeySaved: true},
	}}
	env, alice := newModelSourceEnv(t, management, computers)
	if _, err := env.pool.Exec(t.Context(), `
UPDATE local_computers
SET runtime_inventory = '["codex","antigravity","pi"]'::jsonb,
    runtime_diagnostics = jsonb_build_array(
        jsonb_build_object(
            'type','codex','status','ready','protocol','app-server','checked_at',to_jsonb(now()),
            'models',jsonb_build_array(
                jsonb_build_object('id','codex-default','label','Codex default','allowed_reasoning_effort',jsonb_build_array('low','medium','high'),'default_reasoning_effort','medium','is_default',true)
            )
        ),
        jsonb_build_object(
            'type','antigravity','status','ready','protocol','acp','checked_at',to_jsonb(now()),
            'models',jsonb_build_array(
                jsonb_build_object('id','gemini-4-neon','label','Gemini 4 Neon','allowed_reasoning_effort',jsonb_build_array('low','medium','high','xhigh'),'default_reasoning_effort','medium','is_default',true),
                jsonb_build_object('id','gemini-flash-plain','label','Gemini Flash Plain','allowed_reasoning_effort',jsonb_build_array())
            )
        ),
        jsonb_build_object('type','pi','status','ready','protocol','rpc','checked_at',to_jsonb(now()))
    )
WHERE computer_id = $1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}

	base := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/model-source"
	handler := env.server.Config.Handler
	const epoch1 = "epoch-717-1"
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/epochs", teamHubInternalToken, map[string]any{
		"epoch": epoch1,
	}); code != http.StatusOK {
		t.Fatalf("start epoch1: %d %s", code, raw)
	}
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status='online', last_seen_at=now() WHERE computer_id=$1`, fixtureComputerID); err != nil {
		t.Fatal(err)
	}

	// Create Pi BYOK agent + Worker + CustomGeneral.
	createAgent := func(name string, runtime map[string]any) tenantAgentUpdateView {
		t.Helper()
		status, _, body := env.request(alice, http.MethodPost, "/v0/tenants/"+acmeTenant+"/agents", map[string]any{
			"name": name, "instructions": "Work safely", "runtime": runtime,
		}, "717-create-"+name)
		if status != http.StatusCreated {
			t.Fatalf("create %s: %d %s", name, status, body)
		}
		var out tenantAgentUpdateView
		decode(t, body, &out)
		return out
	}
	piAgent := createAgent("PiByok", fixturePiRuntime("localmodels-byok/vendor/model"))
	worker := createAgent("Worker", fixtureRuntime("codex-default"))

	// 1. Scoped selected subscription switch must NOT invoke ApplyLocalComputerModelSource
	// and must leave PiByok and host BYOK intact.
	status, _, body := env.request(alice, http.MethodPost, base, map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "high",
		"agent_scope":      "selected",
		"agent_ids":        []string{worker.Actor.ID},
		"on_busy":          "defer",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("scoped selected switch: %d %s", status, body)
	}
	if got := len(computers.appliedSnapshot()); got != 0 {
		t.Fatalf("scoped selected switch must not call ApplyLocalComputerModelSource, got %d calls", got)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND runtime_model='gemini-4-neon' AND runtime_reasoning_effort='high'`, worker.Actor.ID) != 1 {
		t.Fatal("Worker was not switched by scoped selected switch")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='pi' AND runtime_model='localmodels-byok/vendor/model'`, piAgent.Actor.ID) != 1 {
		t.Fatal("PiByok was unexpectedly modified by scoped selected switch")
	}

	// 2. All-busy on_busy=skip must NOT invoke ApplyLocalComputerModelSource.
	const roomWorker = "room_717_worker"
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomWorker, worker.Actor.ID)
	rs := agentruntimestate.New(env.pool)
	workerCtx, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: worker.AgentManagementID, RoomID: roomWorker}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('run-717-skip-all',$1,'running',$2,'claim-skip-all',2,clock_timestamp())`,
		workerCtx.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}
	// Make PiAgent busy too so ALL agents on computer are busy.
	const roomPi = "room_717_pi"
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomPi, piAgent.Actor.ID)
	piCtx, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: piAgent.AgentManagementID, RoomID: roomPi}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('run-717-pi-busy',$1,'running',$2,'claim-pi-busy',1,clock_timestamp())`,
		piCtx.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode":    "subscription",
		"runtime": "codex",
		"on_busy": "skip",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("all-busy skip switch: %d %s", status, body)
	}
	if got := len(computers.appliedSnapshot()); got != 0 {
		t.Fatalf("all-busy skip switch must not call ApplyLocalComputerModelSource, got %d calls", got)
	}

	// 3. Bug #5a: on_busy=skip clears stale pending_runtime_* when busy Worker already matches target.
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations
SET pending_runtime_type='codex', pending_runtime_model='codex-default', pending_runtime_reasoning_effort='low'
WHERE actor_id=$1`, worker.Actor.ID); err != nil {
		t.Fatal(err)
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "high",
		"agent_scope":      "selected",
		"agent_ids":        []string{worker.Actor.ID},
		"on_busy":          "skip",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("skip matching target: %d %s", status, body)
	}
	var skipMatchView httpapi.ModelSourceView
	decode(t, body, &skipMatchView)
	if skipMatchView.SkippedAgentCount == nil || *skipMatchView.SkippedAgentCount != 0 {
		t.Fatalf("already-matching busy agent should not be reported skipped: %s", body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND pending_runtime_type IS NULL`, worker.Actor.ID) != 1 {
		t.Fatal("on_busy=skip did not clear stale pending_runtime_* on already-matching busy agent")
	}

	// Finish the two running runs so Worker and PiAgent are idle for the next checks.
	for _, finishReq := range []map[string]any{
		{"context_key": workerCtx.Context.ContextKey, "epoch": epoch1, "run_id": "run-717-skip-all", "terminal": map[string]any{"type": "succeeded"}},
		{"context_key": piCtx.Context.ContextKey, "epoch": epoch1, "run_id": "run-717-pi-busy", "terminal": map[string]any{"type": "succeeded"}},
	} {
		if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/finish", teamHubInternalToken, finishReq); code != http.StatusOK {
			t.Fatalf("finish run: %d %s", code, raw)
		}
	}

	// 4. Bug #3: Pre-apply vs post-apply mismatch (model omitted, reasoning_effort=xhigh,
	// host Apply returns fallback gemini-flash-plain which does not support xhigh).
	computers.status = nodeservicesinternal.ModelSourceStatus{
		Mode: "subscription", Runtime: "antigravity", RuntimeModel: "gemini-flash-plain",
	}
	status, _, body = env.request(alice, http.MethodPost, base, map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"reasoning_effort": "xhigh",
		"on_busy":          "defer",
	}, "")
	if status != http.StatusOK {
		t.Fatalf("pre/post mismatch switch failed (expected preserved preModel): %d %s", status, body)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND runtime_model='gemini-4-neon' AND runtime_reasoning_effort='xhigh'`, worker.Actor.ID) != 1 {
		t.Fatal("Worker did not receive pre-validated gemini-4-neon/xhigh after fallback status mismatch")
	}

	// 5. Bug #5b: Another Me's deferred switch syncs idle followers immediately and queues busy followers.
	const anotherMeID = "actor_717_anotherme"
	const anotherMeMgmtID = "management-717-anotherme"
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO actors(id,tenant_id,kind,display_name,handle) VALUES($1,$2,'agent','Alice Another Me','@717-anotherme')`, anotherMeID, acmeTenant); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,description,instructions,runtime_model,runtime_reasoning_effort,
		created_by_actor_id,visibility_scope,agent_type,represented_human_actor_id,computer_id,local_runtime_type,workspace_grant_id,configuration_revision
	) VALUES($1,$2,$3,'active','Another Me','Sync followers','gemini-4-neon','high','actor_acme_alice','sponsor','anotherme','actor_acme_alice',$4,'antigravity','grant_files',1)`,
		anotherMeID, acmeTenant, anotherMeMgmtID, fixtureComputerID); err != nil {
		t.Fatal(err)
	}
	idleFollower := createAgent("IdleFollower", fixtureRuntime("gemini-4-neon"))
	busyFollower := createAgent("BusyFollower", fixtureRuntime("gemini-4-neon"))
	customNonFollower := createAgent("CustomNonFollower", fixtureRuntime("gemini-4-neon"))
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations SET follows_another_me_runtime=true, local_runtime_type='antigravity', runtime_model='gemini-4-neon' WHERE actor_id IN ($1,$2)`,
		idleFollower.Actor.ID, busyFollower.Actor.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations SET follows_another_me_runtime=false, local_runtime_type='antigravity', runtime_model='gemini-4-neon' WHERE actor_id=$1`,
		customNonFollower.Actor.ID); err != nil {
		t.Fatal(err)
	}
	const roomAM = "room_717_anotherme"
	const roomBusyFol = "room_717_busyfol"
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomAM, anotherMeID)
	insertRuntimeRoomMembershipForAgent(t, env.pool, roomBusyFol, busyFollower.Actor.ID)
	amCtx, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: anotherMeMgmtID, RoomID: roomAM}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	bfCtx, err := rs.EnsureContext(t.Context(), agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: busyFollower.AgentManagementID, RoomID: roomBusyFol}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('run-717-am',$1,'running',$3,'claim-am',1,clock_timestamp()),
      ('run-717-bf',$2,'running',$3,'claim-bf',1,clock_timestamp())`,
		amCtx.Context.ContextKey, bfCtx.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}
	// Queue a deferred switch on Another Me alone (e.g. via selected/individual update).
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations
SET pending_runtime_type='codex', pending_runtime_model='codex-default', pending_runtime_reasoning_effort='high'
WHERE actor_id=$1`, anotherMeID); err != nil {
		t.Fatal(err)
	}
	// Finishing Another Me's run triggers ApplyPendingRuntimeSwitchIfIdle -> syncs followers!
	if code, raw := agentRuntimeStateRequest(t, handler, http.MethodPost, "/v0/agent-runtime/runs/finish", teamHubInternalToken, map[string]any{
		"context_key": amCtx.Context.ContextKey, "epoch": epoch1, "run_id": "run-717-am",
		"terminal": map[string]any{"type": "succeeded"},
	}); code != http.StatusOK {
		t.Fatalf("finish Another Me run: %d %s", code, raw)
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='high' AND pending_runtime_type IS NULL`, anotherMeID) != 1 {
		t.Fatal("Another Me did not apply its deferred switch")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='high' AND pending_runtime_type IS NULL`, idleFollower.Actor.ID) != 1 {
		t.Fatal("Idle follower did not sync immediately when Another Me's deferred switch took effect")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND pending_runtime_type='codex' AND pending_runtime_model='codex-default' AND pending_runtime_reasoning_effort='high'`, busyFollower.Actor.ID) != 1 {
		t.Fatal("Busy follower did not receive pending_runtime_* when Another Me's deferred switch took effect")
	}
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='antigravity' AND pending_runtime_type IS NULL`, customNonFollower.Actor.ID) != 1 {
		t.Fatal("Custom non-follower was unexpectedly modified by Another Me deferred follower sync")
	}

	// 6. Bug #5c: Abnormal run termination via room_membership_revoked triggers post-commit
	// work-settled callback and applies BusyFollower's pending switch automatically!
	{
		tx, err := env.pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		queries := store.New(tx)
		member, err := queries.GetRoomMemberForUpdate(t.Context(), store.GetRoomMemberForUpdateParams{
			RoomID: roomBusyFol, ActorID: busyFollower.Actor.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := queries.DeleteRoomMemberForMembershipEpoch(t.Context(), member.MembershipEpochID); err != nil {
			t.Fatal(err)
		}
		if err := agentruntimestate.SuspendRoomContextsForMembershipRevocation(t.Context(), queries, busyFollower.Actor.ID, roomBusyFol, member.MembershipEpochID); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	agentruntimestate.WaitForAsyncWorkSettledNotifications()
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='high' AND pending_runtime_type IS NULL`, busyFollower.Actor.ID) != 1 {
		t.Fatal("room_membership_revoked abnormal termination did not trigger post-commit deferred switch settle")
	}

	// Also verify context_deleted (TerminateContextsForAgentRevocation) triggers post-commit settle.
	if _, err := env.pool.Exec(t.Context(), `
INSERT INTO agent_local_runs(run_id,context_key,status,epoch,claim_id,claim_configuration_revision,started_at)
VALUES('run-717-ctx-del',$1,'running',$2,'claim-ctx-del',3,clock_timestamp())`,
		workerCtx.Context.ContextKey, epoch1); err != nil {
		t.Fatal(err)
	}
	if _, err := env.pool.Exec(t.Context(), `
UPDATE agent_registrations
SET pending_runtime_type='codex', pending_runtime_model='codex-default', pending_runtime_reasoning_effort='low'
WHERE actor_id=$1`, worker.Actor.ID); err != nil {
		t.Fatal(err)
	}
	{
		tx, err := env.pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if err := agentruntimestate.TerminateContextsForAgentRevocation(t.Context(), store.New(tx), acmeTenant, worker.Actor.ID); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	agentruntimestate.WaitForAsyncWorkSettledNotifications()
	if countRows(t, env, `SELECT count(*) FROM agent_registrations WHERE actor_id=$1 AND local_runtime_type='codex' AND runtime_model='codex-default' AND runtime_reasoning_effort='low' AND pending_runtime_type IS NULL`, worker.Actor.ID) != 1 {
		t.Fatal("context_deleted abnormal termination did not trigger post-commit deferred switch settle")
	}
}
