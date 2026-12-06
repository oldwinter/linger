package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
)

func doAgentLookAroundReq(t *testing.T, env *testEnv, token, method, path string, payload any) (int, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal agent look-around payload: %v", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, env.server.URL+"/api/agent/v1/"+path, bodyReader)
	if err != nil {
		t.Fatalf("new agent look-around request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do agent look-around request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read agent look-around response: %v", err)
	}
	return resp.StatusCode, raw
}

func TestAgentLookAroundConfigQueuePromotionAndAutoDisable(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, alice, business, _ := newAgentCLIIdentity(t)
	bob := seedPeerHuman(t, env)

	var agentActorID string
	if err := env.pool.QueryRow(t.Context(), `SELECT actor_id FROM agent_registrations WHERE agent_management_id = $1`, business.AgentID).Scan(&agentActorID); err != nil {
		t.Fatalf("resolve agent actor_id: %v", err)
	}

	basePath := "/v0/tenants/" + acmeTenant + "/agents/" + agentActorID + "/look-around"

	// 1. Default Look Around config returned before any update.
	status, _, body := env.request(alice, http.MethodGet, basePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get default look-around config = %d %s", status, body)
	}
	var cfg struct {
		AgentActorID             string   `json:"agent_actor_id"`
		Enabled                  bool     `json:"enabled"`
		CadencePreset            string   `json:"cadence_preset"`
		IntervalHours            int      `json:"interval_hours"`
		MaxDurationSec           int      `json:"max_duration_sec"`
		MaxActiveSuggestions     int      `json:"max_active_suggestions"`
		FeaturedSuggestionsLimit int      `json:"featured_suggestions_limit"`
		ConsecutiveFailures      int      `json:"consecutive_failures"`
		PolicyMode               string   `json:"policy_mode"`
		LastStatus               string   `json:"last_status"`
		ScopeRepos               []string `json:"scope_repos"`
		ScopeChannels            []string `json:"scope_channels"`
	}
	decode(t, body, &cfg)
	if cfg.Enabled || cfg.IntervalHours != 4 || cfg.MaxDurationSec != 600 || cfg.PolicyMode != lookaround.PolicyModeReadOnlySweep {
		t.Fatalf("unexpected default config: %+v", cfg)
	}

	// Non-sponsor peer cannot modify config.
	status, _, _ = env.request(bob, http.MethodPatch, basePath, map[string]any{"enabled": true}, "")
	if status != http.StatusForbidden {
		t.Fatalf("non-sponsor update look-around = %d, want 403", status)
	}

	// Sponsor enables Look Around with custom scope and max_active_suggestions=2.
	status, _, body = env.request(alice, http.MethodPatch, basePath, map[string]any{
		"enabled":                    true,
		"cadence_preset":             "weekdays_4h",
		"timezone":                   "UTC",
		"max_active_suggestions":     2,
		"featured_suggestions_limit": 2,
		"scope_repos":                []string{"oldwinter/linger"},
		"scope_channels":             []string{"#eng-alerts"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("update look-around config = %d %s", status, body)
	}
	decode(t, body, &cfg)
	if !cfg.Enabled || cfg.MaxActiveSuggestions != 2 || len(cfg.ScopeRepos) != 1 || cfg.ScopeRepos[0] != "oldwinter/linger" {
		t.Fatalf("unexpected updated config: %+v", cfg)
	}

	// 2. Manual sweep trigger returns 202 with hard policy_mode=read_only_sweep.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger look-around run = %d %s", status, body)
	}
	var runResp struct {
		RunID      string `json:"run_id"`
		Status     string `json:"status"`
		PolicyMode string `json:"policy_mode"`
	}
	decode(t, body, &runResp)
	if runResp.RunID == "" || runResp.PolicyMode != lookaround.PolicyModeReadOnlySweep {
		t.Fatalf("unexpected run receipt: %+v", runResp)
	}

	// 3. Agent CLI reads config and writes suggestions with URL credential rejection, dedupe, and active cap.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodGet, "look-around/config", nil)
	if status != http.StatusOK {
		t.Fatalf("agent get look-around config = %d %s", status, body)
	}

	// Credential-bearing source_url must be rejected (400).
	badToken := "gh" + "p_1234567890abcdef1234567890abcdef1234"
	status, _ = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Leaked URL",
		"summary":    "Should be rejected",
		"source_url": "https://" + badToken + "@github.com/oldwinter/linger/pull/1",
	})
	if status != http.StatusBadRequest {
		t.Fatalf("credential source_url status = %d, want 400", status)
	}

	// Create suggestion #1 and #2 (filling max_active_suggestions=2).
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Fix flaky CI workflow",
		"summary":    "The integration suite failed twice on main",
		"rationale":  "Timeout observed in job run #99",
		"category":   "ci_failure",
		"priority":   "high",
		"dedupe_key": "ci:main:flaky",
		"source_url": "https://github.com/oldwinter/linger/actions/runs/99",
	})
	if status != http.StatusOK {
		t.Fatalf("create suggestion 1 = %d %s", status, body)
	}
	var createResp struct {
		Outcome    string `json:"outcome"`
		Suggestion *struct {
			ID string `json:"id"`
		} `json:"suggestion"`
		ActiveCount int `json:"active_count"`
	}
	decode(t, body, &createResp)
	if createResp.Outcome != "created" || createResp.Suggestion == nil || createResp.ActiveCount != 1 {
		t.Fatalf("unexpected createResp 1: %+v", createResp)
	}
	suggestion1ID := createResp.Suggestion.ID

	// Duplicate dedupe_key refreshes existing suggestion in place.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Fix flaky CI workflow (updated)",
		"summary":    "Now failed three times on main",
		"category":   "ci_failure",
		"priority":   "urgent",
		"dedupe_key": "ci:main:flaky",
	})
	if status != http.StatusOK {
		t.Fatalf("refresh suggestion 1 = %d %s", status, body)
	}
	decode(t, body, &createResp)
	if createResp.Outcome != "updated" || createResp.ActiveCount != 1 {
		t.Fatalf("expected updated outcome, got %+v", createResp)
	}

	// Create suggestion #2.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Review PR #253",
		"summary":    "Waiting for review over 48 hours",
		"category":   "pr_review",
		"priority":   "medium",
		"dedupe_key": "pr:253",
		"source_url": "https://github.com/oldwinter/linger/pull/253",
	})
	if status != http.StatusOK {
		t.Fatalf("create suggestion 2 = %d %s", status, body)
	}
	decode(t, body, &createResp)
	if createResp.Outcome != "created" || createResp.Suggestion == nil || createResp.ActiveCount != 2 {
		t.Fatalf("unexpected createResp 2: %+v", createResp)
	}
	suggestion2ID := createResp.Suggestion.ID

	// Suggestion #3 hits max_active_suggestions=2 cap cleanly.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Clean stale branch",
		"summary":    "Branch old/test is 60 days behind main",
		"dedupe_key": "branch:old/test",
	})
	if status != http.StatusOK {
		t.Fatalf("create suggestion 3 = %d %s", status, body)
	}
	decode(t, body, &createResp)
	if createResp.Outcome != "capped" || createResp.ActiveCount != 2 {
		t.Fatalf("expected capped outcome, got %+v", createResp)
	}

	// 4. Snooze suggestion #2, then dismiss it and verify future sweeps skip its dedupe_key.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/suggestions/"+suggestion2ID+"/snooze", map[string]any{
		"duration_hours": 12,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("snooze suggestion 2 = %d %s", status, body)
	}
	var suggestionResp struct {
		ID                 string  `json:"id"`
		Status             string  `json:"status"`
		PromotedWorkItemID *string `json:"promoted_work_item_id"`
	}
	decode(t, body, &suggestionResp)
	if suggestionResp.Status != "snoozed" {
		t.Fatalf("expected snoozed status, got %+v", suggestionResp)
	}

	status, _, body = env.request(alice, http.MethodPost, basePath+"/suggestions/"+suggestion2ID+"/dismiss", nil, "")
	if status != http.StatusOK {
		t.Fatalf("dismiss suggestion 2 = %d %s", status, body)
	}
	decode(t, body, &suggestionResp)
	if suggestionResp.Status != "dismissed" {
		t.Fatalf("expected dismissed status, got %+v", suggestionResp)
	}

	// Re-submitting dismissed dedupe_key is skipped cleanly.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Review PR #253 again",
		"summary":    "Still open",
		"dedupe_key": "pr:253",
	})
	if status != http.StatusOK {
		t.Fatalf("resubmit dismissed suggestion = %d %s", status, body)
	}
	decode(t, body, &createResp)
	if createResp.Outcome != "skipped_dismissed" {
		t.Fatalf("expected skipped_dismissed, got %+v", createResp)
	}

	// 5. Promote suggestion #1 -> atomically creates WorkItem and marks suggestion promoted.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/suggestions/"+suggestion1ID+"/promote", nil, "")
	if status != http.StatusOK {
		t.Fatalf("promote suggestion 1 = %d %s", status, body)
	}
	var promoteResp struct {
		WorkItemID     string `json:"work_item_id"`
		WorkItemNumber int    `json:"work_item_number"`
		Suggestion     struct {
			Status             string  `json:"status"`
			PromotedWorkItemID *string `json:"promoted_work_item_id"`
		} `json:"suggestion"`
	}
	decode(t, body, &promoteResp)
	if promoteResp.WorkItemID == "" || promoteResp.WorkItemNumber < 1 ||
		promoteResp.Suggestion.Status != "promoted" ||
		promoteResp.Suggestion.PromotedWorkItemID == nil ||
		*promoteResp.Suggestion.PromotedWorkItemID != promoteResp.WorkItemID {
		t.Fatalf("unexpected promoteResp: %+v", promoteResp)
	}

	// Verify the promoted WorkItem actually exists in TeamHub.
	status, _, body = env.request(alice, http.MethodGet, "/v0/work-items/"+promoteResp.WorkItemID, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get promoted work item = %d %s", status, body)
	}

	// 6. Scheduler consecutive failure auto-disable after 10 failures.
	svc := lookaround.New(env.pool, nil, func(_ context.Context, req lookaround.SweepDispatchRequest) error {
		if req.PolicyMode != lookaround.PolicyModeReadOnlySweep {
			t.Fatalf("scheduler dispatched policy_mode=%q, want %q", req.PolicyMode, lookaround.PolicyModeReadOnlySweep)
		}
		return errors.New("synthetic sweep timeout")
	}, nil)
	now := time.Now().UTC()
	svc.SetClock(func() time.Time { return now })

	for i := 1; i <= lookaround.MaxConsecutiveFailures; i++ {
		if _, err := env.pool.Exec(t.Context(), `UPDATE agent_look_around_configs SET next_run_at = $1, last_status = 'idle' WHERE agent_actor_id = $2`, now.Add(-time.Minute), agentActorID); err != nil {
			t.Fatalf("mark due iteration %d: %v", i, err)
		}
		dispatched, err := svc.ProcessDueSweeps(t.Context())
		if err != nil {
			t.Fatalf("ProcessDueSweeps iteration %d: %v", i, err)
		}
		if dispatched != 1 {
			t.Fatalf("iteration %d dispatched=%d, want 1", i, dispatched)
		}
	}

	status, _, body = env.request(alice, http.MethodGet, basePath, nil, "")
	if status != http.StatusOK {
		t.Fatalf("get config after 10 failures = %d %s", status, body)
	}
	decode(t, body, &cfg)
	if cfg.Enabled || cfg.ConsecutiveFailures != 10 || cfg.LastStatus != "auto_disabled" {
		t.Fatalf("expected auto_disabled after 10 failures, got %+v", cfg)
	}
}

func TestAgentLookAroundLiveRunnerDispatchOfflineAndAutoDisable(t *testing.T) {
	allowParallelIntegrationTest(t)

	const internalToken = "test-node-services-lookaround-token"

	type capturedSweep struct {
		Auth               string
		Path               string
		RunID              string `json:"run_id"`
		AgentID            string `json:"agent_id"`
		RuntimeType        string `json:"runtime_type"`
		ModelID            string `json:"model_id"`
		WorkspaceGrantID   string `json:"workspace_grant_id"`
		AssignmentRevision int64  `json:"assignment_revision"`
		PolicyMode         string `json:"policy_mode"`
		Prompt             string `json:"prompt"`
		MaxDurationSec     int    `json:"max_duration_sec"`
	}

	var mu sync.Mutex
	var sweeps []capturedSweep
	responseMode := "ok"

	mockNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req capturedSweep
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode look-around dispatch request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		req.Auth = r.Header.Get("Authorization")
		req.Path = r.URL.Path

		mu.Lock()
		sweeps = append(sweeps, req)
		mode := responseMode
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "ok":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"run_id":"` + req.RunID + `","operation_id":"op_1","final_response":"ok"}`))
		case "offline":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"Local Computer is offline"}}`))
		case "fail":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":{"code":"LOOK_AROUND_EXECUTION_FAILED","message":"runtime crashed"}}`))
		}
	}))
	t.Cleanup(mockNode.Close)

	env, alice, business, _ := newAgentCLIIdentity(t, withConfig(func(cfg *config.Config) {
		cfg.NodeServicesURL = mockNode.URL
		cfg.NodeServicesInternalToken = internalToken
		cfg.TeamHubInternalToken = "test-teamhub-internal-token"
		cfg.AgentRunTokenSecret = "test-agent-run-token-secret-123456"
	}))

	var agentActorID, computerID string
	if err := env.pool.QueryRow(t.Context(), `SELECT actor_id, coalesce(computer_id, '') FROM agent_registrations WHERE agent_management_id = $1`, business.AgentID).Scan(&agentActorID, &computerID); err != nil {
		t.Fatalf("resolve agent actor_id: %v", err)
	}
	if computerID == "" {
		t.Fatalf("expected seeded agent to have a local computer_id")
	}

	basePath := "/v0/tenants/" + acmeTenant + "/agents/" + agentActorID + "/look-around"

	// Configure scope repos/channels and enable Look Around.
	status, _, body := env.request(alice, http.MethodPatch, basePath, map[string]any{
		"enabled":                true,
		"cadence_preset":         "weekdays_4h",
		"timezone":               "UTC",
		"max_duration_sec":       180,
		"max_active_suggestions": 4,
		"scope_repos":            []string{"oldwinter/linger"},
		"scope_channels":         []string{"#eng-alerts"},
	}, "")
	if status != http.StatusOK {
		t.Fatalf("enable look-around = %d %s", status, body)
	}

	// Create and dismiss one suggestion so its dedupe_key is injected into live sweep prompts.
	status, body = doAgentLookAroundReq(t, env, business.AccessToken, http.MethodPost, "look-around/suggestions", map[string]any{
		"title":      "Old dismissed alert",
		"summary":    "Already reviewed",
		"dedupe_key": "pr:dismissed-42",
	})
	if status != http.StatusOK {
		t.Fatalf("create suggestion = %d %s", status, body)
	}
	var created struct {
		Suggestion struct {
			ID string `json:"id"`
		} `json:"suggestion"`
	}
	decode(t, body, &created)
	status, _, body = env.request(alice, http.MethodPost, basePath+"/suggestions/"+created.Suggestion.ID+"/dismiss", nil, "")
	if status != http.StatusOK {
		t.Fatalf("dismiss suggestion = %d %s", status, body)
	}

	// 1. Live dispatch succeeds and strictly propagates policy_mode=read_only_sweep + prompt context.
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger live look-around run = %d %s", status, body)
	}
	var runResp struct {
		RunID      string `json:"run_id"`
		Status     string `json:"status"`
		PolicyMode string `json:"policy_mode"`
		Config     struct {
			Enabled             bool   `json:"enabled"`
			ConsecutiveFailures int    `json:"consecutive_failures"`
			LastStatus          string `json:"last_status"`
			LastError           string `json:"last_error"`
		} `json:"config"`
	}
	decode(t, body, &runResp)
	if runResp.Status != "succeeded" || runResp.PolicyMode != lookaround.PolicyModeReadOnlySweep || runResp.Config.ConsecutiveFailures != 0 || runResp.Config.LastError != "" {
		t.Fatalf("unexpected live run success response: %+v", runResp)
	}

	mu.Lock()
	if len(sweeps) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 dispatched sweep, got %d", len(sweeps))
	}
	first := sweeps[0]
	mu.Unlock()

	if first.Auth != "Bearer "+internalToken {
		t.Fatalf("dispatch auth = %q", first.Auth)
	}
	if first.PolicyMode != lookaround.PolicyModeReadOnlySweep {
		t.Fatalf("dispatched policy_mode = %q, want %q", first.PolicyMode, lookaround.PolicyModeReadOnlySweep)
	}
	if first.AgentID != business.AgentID {
		t.Fatalf("dispatched agent_id = %q, want %q", first.AgentID, business.AgentID)
	}
	for _, want := range []string{"oldwinter/linger", "#eng-alerts", "pr:dismissed-42", "teamhub agent suggest"} {
		if !strings.Contains(first.Prompt, want) {
			t.Fatalf("dispatched prompt missing %q:\n%s", want, first.Prompt)
		}
	}

	// 2. Transient offline state (Node Services 503 LOCAL_COMPUTER_OFFLINE) records last_error
	// without incrementing consecutive_failures or auto-disabling.
	mu.Lock()
	responseMode = "offline"
	mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger offline run (503) = %d %s", status, body)
	}
	decode(t, body, &runResp)
	if runResp.Status != "failed" || !runResp.Config.Enabled || runResp.Config.ConsecutiveFailures != 0 || !strings.Contains(runResp.Config.LastError, "offline") {
		t.Fatalf("expected graceful offline degradation preserving consecutive_failures=0, got %+v", runResp)
	}

	// Also verify offline Computer status directly in PostgreSQL skips Node Services and preserves consecutive_failures.
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status = 'offline' WHERE computer_id = $1`, computerID); err != nil {
		t.Fatalf("mark computer offline: %v", err)
	}
	mu.Lock()
	beforeOfflineDBCalls := len(sweeps)
	mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger offline run (db) = %d %s", status, body)
	}
	decode(t, body, &runResp)
	mu.Lock()
	afterOfflineDBCalls := len(sweeps)
	mu.Unlock()
	if afterOfflineDBCalls != beforeOfflineDBCalls {
		t.Fatalf("expected no Node Services HTTP call when Computer is already offline in DB")
	}
	if runResp.Status != "failed" || !runResp.Config.Enabled || runResp.Config.ConsecutiveFailures != 0 {
		t.Fatalf("expected DB offline check to preserve consecutive_failures=0, got %+v", runResp)
	}

	// Bring Computer back online and verify hard failures increment consecutive_failures,
	// reset on success, and auto-disable at 10 consecutive failures.
	if _, err := env.pool.Exec(t.Context(), `UPDATE local_computers SET status = 'online' WHERE computer_id = $1`, computerID); err != nil {
		t.Fatalf("mark computer online: %v", err)
	}
	mu.Lock()
	responseMode = "fail"
	mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger failing run 1 = %d %s", status, body)
	}
	decode(t, body, &runResp)
	if runResp.Config.ConsecutiveFailures != 1 || runResp.Status != "failed" {
		t.Fatalf("expected consecutive_failures=1 after hard failure, got %+v", runResp)
	}

	// Recovery resets consecutive_failures back to 0.
	mu.Lock()
	responseMode = "ok"
	mu.Unlock()
	status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
	if status != http.StatusAccepted {
		t.Fatalf("trigger recovery run = %d %s", status, body)
	}
	decode(t, body, &runResp)
	if runResp.Config.ConsecutiveFailures != 0 || runResp.Status != "succeeded" {
		t.Fatalf("expected recovery to reset consecutive_failures=0, got %+v", runResp)
	}

	// 10 consecutive live failures trigger auto-disable.
	mu.Lock()
	responseMode = "fail"
	mu.Unlock()
	for i := 1; i <= lookaround.MaxConsecutiveFailures; i++ {
		status, _, body = env.request(alice, http.MethodPost, basePath+"/run", nil, "")
		if status != http.StatusAccepted {
			t.Fatalf("trigger failing run %d = %d %s", i, status, body)
		}
		decode(t, body, &runResp)
	}
	if runResp.Config.Enabled || runResp.Config.ConsecutiveFailures != 10 || runResp.Status != "auto_disabled" {
		t.Fatalf("expected auto_disabled after 10 live runner failures, got %+v", runResp)
	}
}

func TestAgentLookAroundProcessDueSweepsCancellationAndConcurrentRace(t *testing.T) {
	allowParallelIntegrationTest(t)

	env, _, business, _ := newAgentCLIIdentity(t)
	ctx := t.Context()

	var agent1, sponsorActorID, computerID, workspaceGrantID string
	if err := env.pool.QueryRow(ctx, `
SELECT actor_id, created_by_actor_id, coalesce(computer_id, ''), coalesce(workspace_grant_id, '')
FROM agent_registrations
WHERE agent_management_id = $1`, business.AgentID).Scan(&agent1, &sponsorActorID, &computerID, &workspaceGrantID); err != nil {
		t.Fatalf("load primary agent: %v", err)
	}

	// Seed two additional active agents in the same tenant so one ProcessDueSweeps
	// batch claims multiple agents at once.
	extraAgents := []string{"act_la_cancel_2", "act_la_cancel_3"}
	for idx, actorID := range extraAgents {
		handle := fmt.Sprintf("la_cancel_agent_%d", idx+2)
		mgmtID := fmt.Sprintf("agt_la_cancel_%d", idx+2)
		if _, err := env.pool.Exec(ctx, `
INSERT INTO actors (id, tenant_id, kind, display_name, handle)
VALUES ($1, $2, 'agent', $3, $4)`, actorID, acmeTenant, "LookAround Agent "+handle, handle); err != nil {
			t.Fatalf("seed actor %s: %v", actorID, err)
		}
		if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_registrations (
    actor_id, tenant_id, status, agent_type, instructions, runtime_model,
    created_by_actor_id, agent_management_id, computer_id, local_runtime_type, workspace_grant_id
) VALUES ($1, $2, 'active', 'general', 'Sweep instructions', 'gpt-5', $3, $4, $5, 'codex', $6)`,
			actorID, acmeTenant, sponsorActorID, mgmtID, computerID, workspaceGrantID); err != nil {
			t.Fatalf("seed registration %s: %v", actorID, err)
		}
	}

	allAgents := []string{agent1, extraAgents[0], extraAgents[1]}
	baseNow := time.Now().UTC().Truncate(time.Second)
	for i, actorID := range allAgents {
		if _, err := env.pool.Exec(ctx, `
INSERT INTO agent_look_around_configs (
    agent_actor_id, tenant_id, enabled, next_run_at, last_status, consecutive_failures
) VALUES ($1, $2, true, $3, 'idle', 0)
ON CONFLICT (agent_actor_id) DO UPDATE SET
    enabled = true, next_run_at = EXCLUDED.next_run_at, last_status = 'idle', consecutive_failures = 0`,
			actorID, acmeTenant, baseNow.Add(-time.Duration(3-i)*time.Minute)); err != nil {
			t.Fatalf("seed look-around config %s: %v", actorID, err)
		}
	}

	// 1. Mid-batch context.Canceled must release both the interrupted sweep and
	// every claimed-but-unstarted sweep so NO agent is left permanently stuck in
	// last_status='running' or penalized with consecutive_failures.
	cancelCtx, cancel := context.WithCancel(ctx)
	var seenOrder []string
	var mu sync.Mutex
	svc := lookaround.New(env.pool, nil, func(runCtx context.Context, req lookaround.SweepDispatchRequest) error {
		mu.Lock()
		seenOrder = append(seenOrder, req.AgentActorID)
		step := len(seenOrder)
		mu.Unlock()
		if step == 1 {
			return nil
		}
		cancel()
		return runCtx.Err()
	}, nil)
	svc.SetClock(func() time.Time { return baseNow })

	dispatched, err := svc.ProcessDueSweeps(cancelCtx)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ProcessDueSweeps on cancel err = %v, want context.Canceled", err)
	}
	if dispatched != 2 {
		t.Fatalf("dispatched before cancel = %d, want 2", dispatched)
	}

	checkConfig := func(actorID string) (status string, failures int) {
		t.Helper()
		if scanErr := env.pool.QueryRow(ctx, `
SELECT last_status, consecutive_failures
FROM agent_look_around_configs
WHERE tenant_id = $1 AND agent_actor_id = $2`, acmeTenant, actorID).Scan(&status, &failures); scanErr != nil {
			t.Fatalf("query config %s: %v", actorID, scanErr)
		}
		return status, failures
	}

	if st, f := checkConfig(allAgents[0]); st != "succeeded" || f != 0 {
		t.Fatalf("agent 1 after cancel = (%q, %d), want (succeeded, 0)", st, f)
	}
	for _, actorID := range allAgents[1:] {
		if st, f := checkConfig(actorID); st == "running" || f != 0 {
			t.Fatalf("interrupted agent %s stuck or penalized: status=%q failures=%d", actorID, st, f)
		}
	}

	// 2. Subsequent sweep immediately picks up the two released due agents and
	// concurrent ProcessDueSweeps + SetClock calls stay race-free with SKIP LOCKED.
	var runsByAgent sync.Map
	var totalDispatched atomic.Int32
	svc.SetRunner(func(_ context.Context, req lookaround.SweepDispatchRequest) error {
		v, _ := runsByAgent.LoadOrStore(req.AgentActorID, new(atomic.Int32))
		v.(*atomic.Int32).Add(1)
		totalDispatched.Add(1)
		time.Sleep(15 * time.Millisecond)
		return nil
	})

	var wg sync.WaitGroup
	errCh := make(chan error, 4)
	for i := range 4 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx == 0 {
				svc.SetClock(func() time.Time { return baseNow.Add(time.Second) })
			}
			if _, runErr := svc.ProcessDueSweeps(ctx); runErr != nil {
				errCh <- runErr
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for runErr := range errCh {
		t.Fatalf("concurrent ProcessDueSweeps error: %v", runErr)
	}
	if got := totalDispatched.Load(); got != 2 {
		t.Fatalf("concurrent recovery dispatched = %d, want 2", got)
	}
	for _, actorID := range allAgents[1:] {
		if st, f := checkConfig(actorID); st != "succeeded" || f != 0 {
			t.Fatalf("recovered agent %s = (%q, %d), want (succeeded, 0)", actorID, st, f)
		}
	}

	// 3. Caller DeadlineExceeded releases both the interrupted sweep and
	// remaining unstarted agents without penalizing consecutive_failures,
	// whereas a runner-internal timeout while caller ctx stays alive records a failure.
	for i, actorID := range allAgents[:2] {
		if _, err := env.pool.Exec(ctx, `
UPDATE agent_look_around_configs
SET next_run_at = $1, last_status = 'idle', consecutive_failures = 0
WHERE tenant_id = $2 AND agent_actor_id = $3`, baseNow.Add(-time.Duration(2-i)*time.Minute), acmeTenant, actorID); err != nil {
			t.Fatalf("reset agent %s for deadline test: %v", actorID, err)
		}
	}
	deadlineCtx, deadlineCancel := context.WithDeadline(ctx, time.Now().Add(40*time.Millisecond))
	defer deadlineCancel()
	svc.SetRunner(func(runCtx context.Context, _ lookaround.SweepDispatchRequest) error {
		<-runCtx.Done()
		return runCtx.Err()
	})
	dispatched, err = svc.ProcessDueSweeps(deadlineCtx)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("ProcessDueSweeps on deadline err = %v, want context.DeadlineExceeded", err)
	}
	if dispatched != 1 {
		t.Fatalf("dispatched on deadline = %d, want 1", dispatched)
	}
	if st, f := checkConfig(allAgents[0]); st != "idle" || f != 0 {
		t.Fatalf("interrupted agent 1 on caller deadline = (%q, %d), want (idle, 0)", st, f)
	}
	if st, f := checkConfig(allAgents[1]); st != "idle" || f != 0 {
		t.Fatalf("unstarted agent 2 = (%q, %d), want (idle, 0)", st, f)
	}

	// Runner-internal timeout (caller ctx alive) still increments consecutive_failures.
	svc.SetRunner(func(_ context.Context, req lookaround.SweepDispatchRequest) error {
		if req.AgentActorID == allAgents[0] {
			return fmt.Errorf("sweep timed out: %w", context.DeadlineExceeded)
		}
		return nil
	})
	dispatched, err = svc.ProcessDueSweeps(ctx)
	if err != nil {
		t.Fatalf("ProcessDueSweeps on runner-internal timeout err = %v", err)
	}
	if dispatched != 2 {
		t.Fatalf("dispatched on runner-internal timeout = %d, want 2", dispatched)
	}
	if st, f := checkConfig(allAgents[0]); st != "failed" || f != 1 {
		t.Fatalf("runner-timeout agent 1 = (%q, %d), want (failed, 1)", st, f)
	}
	if st, f := checkConfig(allAgents[1]); st != "succeeded" || f != 0 {
		t.Fatalf("healthy agent 2 = (%q, %d), want (succeeded, 0)", st, f)
	}

	// 4. Stale last_status='running' rows past max_duration_sec + RunningLeaseGrace
	// are automatically reclaimed without incrementing consecutive_failures, and
	// EnqueueDueSweeps + RunScheduledSweep + ResumeInterruptedRuns execute cleanly.
	staleRunAt := baseNow.Add(-(time.Duration(lookaround.DefaultMaxDurationSec)*time.Second + lookaround.RunningLeaseGrace + time.Minute))
	if _, err := env.pool.Exec(ctx, `
UPDATE agent_look_around_configs
SET next_run_at = $1, last_run_at = $2, last_status = 'running', consecutive_failures = 0
WHERE tenant_id = $3 AND agent_actor_id = $4`, baseNow.Add(-time.Minute), staleRunAt, acmeTenant, allAgents[0]); err != nil {
		t.Fatalf("seed stale running config: %v", err)
	}
	var executedByWorker atomic.Int32
	svc.SetRunner(func(_ context.Context, _ lookaround.SweepDispatchRequest) error {
		executedByWorker.Add(1)
		return nil
	})
	svc.SetClock(func() time.Time { return baseNow })
	enqueued, err := svc.EnqueueDueSweeps(ctx)
	if err != nil {
		t.Fatalf("EnqueueDueSweeps: %v", err)
	}
	if enqueued != 1 {
		t.Fatalf("EnqueueDueSweeps enqueued = %d, want 1", enqueued)
	}
	if executedByWorker.Load() != 0 {
		t.Fatalf("EnqueueDueSweeps must not execute runner synchronously, got %d", executedByWorker.Load())
	}
	if st, f := checkConfig(allAgents[0]); st != "queued" || f != 0 {
		t.Fatalf("enqueued stale agent = (%q, %d), want (queued, 0)", st, f)
	}
	if err := svc.RunScheduledSweep(ctx, acmeTenant, allAgents[0]); err != nil {
		t.Fatalf("RunScheduledSweep: %v", err)
	}
	if executedByWorker.Load() != 1 {
		t.Fatalf("RunScheduledSweep executed = %d, want 1", executedByWorker.Load())
	}
	if st, f := checkConfig(allAgents[0]); st != "succeeded" || f != 0 {
		t.Fatalf("completed scheduled agent = (%q, %d), want (succeeded, 0)", st, f)
	}

	if _, err := env.pool.Exec(ctx, `
UPDATE agent_look_around_configs
SET last_status = 'running', last_run_at = $1
WHERE tenant_id = $2 AND agent_actor_id = $3`, baseNow, acmeTenant, allAgents[0]); err != nil {
		t.Fatalf("seed interrupted running config: %v", err)
	}
	if err := svc.ResumeInterruptedRuns(ctx); err != nil {
		t.Fatalf("ResumeInterruptedRuns: %v", err)
	}
	if st, f := checkConfig(allAgents[0]); st != "idle" || f != 0 {
		t.Fatalf("resumed agent = (%q, %d), want (idle, 0)", st, f)
	}
}
