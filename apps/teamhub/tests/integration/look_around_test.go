package integration_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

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
