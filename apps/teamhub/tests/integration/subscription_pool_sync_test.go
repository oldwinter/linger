package integration_test

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/subscriptionpool"
)

func doInternalSubscriptionReq(t *testing.T, env *testEnv, token, method, path string, payload any) (int, []byte) {
	t.Helper()
	var bodyReader io.Reader
	if payload != nil {
		encoded, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal internal subscription payload: %v", err)
		}
		bodyReader = bytes.NewReader(encoded)
	}
	req, err := http.NewRequestWithContext(t.Context(), method, env.server.URL+path, bodyReader)
	if err != nil {
		t.Fatalf("new internal subscription request: %v", err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do internal subscription request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read internal subscription response: %v", err)
	}
	return resp.StatusCode, raw
}

func TestSubscriptionPoolBidirectionalLiveSyncAndOwnershipGuards(t *testing.T) {
	allowParallelIntegrationTest(t)

	const nodeServicesToken = "test-node-services-subpool-token"
	const teamHubInternalToken = "test-teamhub-internal-subpool-token"

	type pushedSync struct {
		Auth            string
		Path            string
		Profiles        []subscriptionpool.ProfileConfigSnapshot `json:"profiles"`
		ResetProfileIDs []string                                 `json:"reset_profile_ids"`
	}

	var mu sync.Mutex
	var pushes []pushedSync

	mockNode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body pushedSync
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode subscription push: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		body.Auth = r.Header.Get("Authorization")
		body.Path = r.URL.Path
		mu.Lock()
		pushes = append(pushes, body)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"profiles":[]}`))
	}))
	t.Cleanup(mockNode.Close)

	env, alice := newTaskWorkerEnv(t, withConfig(func(cfg *config.Config) {
		cfg.NodeServicesURL = mockNode.URL
		cfg.NodeServicesInternalToken = nodeServicesToken
		cfg.TeamHubInternalToken = teamHubInternalToken
		cfg.AgentRunTokenSecret = "test-agent-run-token-secret-subpool"
	}))

	publicBase := "/v0/tenants/" + acmeTenant + "/local-computers/" + fixtureComputerID + "/subscription-accounts"
	internalBase := "/internal/v1/local-computers/" + fixtureComputerID + "/subscription-accounts"

	// 1. Create profile via public API -> pushes authoritative snapshot to Node Services.
	status, _, body := env.request(alice, http.MethodPost, publicBase, map[string]any{
		"runtime":    "claude",
		"label":      "Work Max",
		"home_dir":   "~/.claude-work",
		"config_ref": "work-profile",
		"priority":   1,
	}, "")
	if status != http.StatusCreated {
		t.Fatalf("create subscription account = %d %s", status, body)
	}
	var created struct {
		ID string `json:"id"`
	}
	decode(t, body, &created)
	if created.ID == "" {
		t.Fatalf("missing created subscription account ID")
	}

	mu.Lock()
	if len(pushes) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 push after Create, got %d", len(pushes))
	}
	createPush := pushes[0]
	mu.Unlock()
	if createPush.Auth != "Bearer "+nodeServicesToken {
		t.Fatalf("push auth = %q", createPush.Auth)
	}
	if len(createPush.Profiles) != 1 || createPush.Profiles[0].ID != created.ID || createPush.Profiles[0].HomeDir != "~/.claude-work" {
		t.Fatalf("unexpected create push payload: %+v", createPush)
	}

	// 2. Reconnect authoritative snapshot GET endpoint enforces internal bearer auth and returns owner + profiles.
	status, _ = doInternalSubscriptionReq(t, env, "", http.MethodGet, internalBase, nil)
	if status != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET authoritative pool = %d, want 401", status)
	}
	status, raw := doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodGet, internalBase, nil)
	if status != http.StatusOK {
		t.Fatalf("GET authoritative pool = %d %s", status, raw)
	}
	var authSnap subscriptionpool.AuthoritativePoolSnapshot
	decode(t, raw, &authSnap)
	if authSnap.TenantID != acmeTenant || authSnap.OwnerActorID != "actor_acme_alice" || len(authSnap.Profiles) != 1 || authSnap.Profiles[0].ID != created.ID {
		t.Fatalf("unexpected authoritative pool snapshot: %+v", authSnap)
	}

	// 3. Daemon -> TeamHub telemetry enforces strict tenant/owner ownership (no cross-owner spoofing!).
	futureCooldown := time.Now().UTC().Add(2 * time.Hour).Format(time.RFC3339Nano)
	observedNow := time.Now().UTC().Add(time.Second).Format(time.RFC3339Nano)

	status, _ = doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodPost, internalBase+"/telemetry", map[string]any{
		"tenant_id":      acmeTenant,
		"owner_actor_id": "actor_spoofed_intruder",
		"revision":       1,
		"observed_at":    observedNow,
		"profiles":       []any{},
	})
	if status != http.StatusForbidden {
		t.Fatalf("cross-owner telemetry report = %d, want 403", status)
	}
	status, _ = doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodPost, "/internal/v1/local-computers/computer_nonexistent/subscription-accounts/telemetry", map[string]any{
		"tenant_id":      acmeTenant,
		"owner_actor_id": "actor_acme_alice",
		"revision":       1,
		"observed_at":    observedNow,
		"profiles":       []any{},
	})
	if status != http.StatusNotFound {
		t.Fatalf("unknown computer telemetry report = %d, want 404", status)
	}

	// 4. Legitimate Daemon telemetry marks profile rate_limited with usage counters -> visible immediately in public pool view.
	status, raw = doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodPost, internalBase+"/telemetry", map[string]any{
		"tenant_id":      acmeTenant,
		"owner_actor_id": "actor_acme_alice",
		"revision":       1,
		"observed_at":    observedNow,
		"profiles": []any{
			map[string]any{
				"id":             created.ID,
				"runtime":        "claude",
				"status":         "rate_limited",
				"cooldown_until": futureCooldown,
				"last_error":     "5-hour usage limit reached",
				"updated_at":     observedNow,
				"usage": map[string]any{
					"input_tokens":      2400,
					"output_tokens":     800,
					"cache_read_tokens": 500,
					"requests":          5,
					"window_reset_at":   futureCooldown,
					"updated_at":        observedNow,
				},
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("POST rate_limited telemetry = %d %s", status, raw)
	}

	type poolListResp struct {
		Accounts []struct {
			ID            string  `json:"id"`
			Status        string  `json:"status"`
			Enabled       bool    `json:"enabled"`
			Priority      int     `json:"priority"`
			LastError     string  `json:"last_error"`
			CooldownUntil *string `json:"cooldown_until"`
			Usage         struct {
				InputTokens     int64 `json:"input_tokens"`
				OutputTokens    int64 `json:"output_tokens"`
				CacheReadTokens int64 `json:"cache_read_tokens"`
				Requests        int64 `json:"requests"`
			} `json:"usage"`
		} `json:"accounts"`
	}
	status, _, body = env.request(alice, http.MethodGet, publicBase, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list pool after telemetry = %d %s", status, body)
	}
	var list poolListResp
	decode(t, body, &list)
	if len(list.Accounts) != 1 || list.Accounts[0].Status != "rate_limited" ||
		list.Accounts[0].LastError != "5-hour usage limit reached" ||
		list.Accounts[0].Usage.InputTokens != 2400 || list.Accounts[0].Usage.Requests != 5 {
		t.Fatalf("unexpected pool state after rate_limited telemetry: %+v", list)
	}

	// 5. Manual ResetCooldown pushes reset_profile_ids=[created.ID] and stale Daemon rate_limited telemetry cannot undo it.
	status, _, body = env.request(alice, http.MethodPost, publicBase+"/"+created.ID+"/reset-cooldown", nil, "")
	if status != http.StatusOK {
		t.Fatalf("reset cooldown = %d %s", status, body)
	}
	mu.Lock()
	resetPush := pushes[len(pushes)-1]
	mu.Unlock()
	if len(resetPush.ResetProfileIDs) != 1 || resetPush.ResetProfileIDs[0] != created.ID {
		t.Fatalf("expected reset_profile_ids=[%s], got %+v", created.ID, resetPush)
	}

	staleTime := time.Now().UTC().Add(-10 * time.Minute).Format(time.RFC3339Nano)
	status, raw = doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodPost, internalBase+"/telemetry", map[string]any{
		"tenant_id":      acmeTenant,
		"owner_actor_id": "actor_acme_alice",
		"revision":       2,
		"observed_at":    staleTime,
		"profiles": []any{
			map[string]any{
				"id":             created.ID,
				"runtime":        "claude",
				"status":         "rate_limited",
				"cooldown_until": futureCooldown,
				"last_error":     "stale quota error",
				"updated_at":     staleTime,
				"usage": map[string]any{
					"input_tokens":  100, // lower than existing 2400 -> must NOT regress!
					"output_tokens": 50,
					"requests":      1,
				},
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("POST stale telemetry = %d %s", status, raw)
	}
	status, _, body = env.request(alice, http.MethodGet, publicBase, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list pool after stale telemetry = %d %s", status, body)
	}
	decode(t, body, &list)
	if list.Accounts[0].Status != "ready" || list.Accounts[0].Usage.InputTokens != 2400 || list.Accounts[0].Usage.Requests != 5 {
		t.Fatalf("expected manual reset and monotonic usage preserved, got %+v", list.Accounts[0])
	}

	// 6. Disabling profile pushes enabled=false; subsequent Daemon telemetry reporting ready cannot re-enable it.
	status, _, body = env.request(alice, http.MethodPatch, publicBase+"/"+created.ID, map[string]any{
		"enabled":  false,
		"priority": 3,
	}, "")
	if status != http.StatusOK {
		t.Fatalf("disable profile = %d %s", status, body)
	}
	mu.Lock()
	updatePush := pushes[len(pushes)-1]
	mu.Unlock()
	if len(updatePush.Profiles) != 1 || updatePush.Profiles[0].Enabled || updatePush.Profiles[0].Priority != 3 {
		t.Fatalf("unexpected disable push: %+v", updatePush)
	}

	freshTime := time.Now().UTC().Add(5 * time.Second).Format(time.RFC3339Nano)
	status, raw = doInternalSubscriptionReq(t, env, teamHubInternalToken, http.MethodPost, internalBase+"/telemetry", map[string]any{
		"tenant_id":      acmeTenant,
		"owner_actor_id": "actor_acme_alice",
		"revision":       3,
		"observed_at":    freshTime,
		"profiles": []any{
			map[string]any{
				"id":         created.ID,
				"runtime":    "claude",
				"status":     "ready",
				"updated_at": freshTime,
				"usage": map[string]any{
					"input_tokens":  3000,
					"output_tokens": 900,
					"requests":      6,
				},
			},
		},
	})
	if status != http.StatusOK {
		t.Fatalf("POST telemetry for disabled profile = %d %s", status, raw)
	}
	status, _, body = env.request(alice, http.MethodGet, publicBase, nil, "")
	if status != http.StatusOK {
		t.Fatalf("list pool after disabled telemetry = %d %s", status, body)
	}
	decode(t, body, &list)
	if list.Accounts[0].Status != "disabled" || list.Accounts[0].Enabled || list.Accounts[0].Usage.InputTokens != 3000 {
		t.Fatalf("expected disabled status preserved while updating monotonic usage, got %+v", list.Accounts[0])
	}

	// 7. Delete profile pushes empty profile list to Daemon.
	status, _, body = env.request(alice, http.MethodDelete, publicBase+"/"+created.ID, nil, "")
	if status != http.StatusNoContent {
		t.Fatalf("delete profile = %d %s", status, body)
	}
	mu.Lock()
	deletePush := pushes[len(pushes)-1]
	mu.Unlock()
	if len(deletePush.Profiles) != 0 {
		t.Fatalf("expected empty profiles after delete push, got %+v", deletePush)
	}
}
