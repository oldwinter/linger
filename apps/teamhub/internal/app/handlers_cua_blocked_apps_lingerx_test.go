package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestCuaBlockedAppsProxyAuthorizationAndProjection(t *testing.T) {
	now := time.Now().UTC()
	computers := map[string]agentruntimestate.LocalComputer{
		"comp_mine": {
			ComputerID: "comp_mine",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_other_owner": {
			ComputerID: "comp_other_owner",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_bob"},
		},
		"comp_other_tenant": {
			ComputerID: "comp_other_tenant",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_foreign", OwnerActorID: "actor_alice"},
		},
	}
	stubLocalAiLabAccess(t, computers, "account_alice")

	var lastAction string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("decode body: %v", err)
			return
		}
		lastAction = body.Action
		switch body.Action {
		case cuaBlockedAppsGetAction:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"version":     1,
					"updated_at":  "2026-12-27T01:50:00Z",
					"fail_closed": false,
					"system_entries": []map[string]any{
						{"id": "sys-keychain", "label": "Keychain Access", "match_kind": "bundle_id", "pattern": "com.apple.keychainaccess", "source": "system"},
					},
					"entries": []map[string]any{
						{"id": "preset-1pw", "label": "1Password", "match_kind": "bundle_id", "pattern": "com.1password.1password", "source": "preset"},
					},
				},
			})
		case cuaBlockedAppsSetAction:
			entries, _ := body.Payload["entries"].([]any)
			if len(entries) == 1 {
				if first, ok := entries[0].(map[string]any); ok && first["pattern"] == "*" {
					w.WriteHeader(http.StatusBadRequest)
					_ = json.NewEncoder(w).Encode(map[string]any{"code": "INVALID_REQUEST", "message": "wildcards rejected"})
					return
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"version":        1,
					"updated_at":     "2026-12-27T01:55:00Z",
					"fail_closed":    false,
					"system_entries": []map[string]any{},
					"entries":        entries,
				},
			})
		case cuaBlockedAppsListRunningAction:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"platform": "darwin",
					"apps": []map[string]any{
						{
							"label":      "1Password",
							"match_kind": "bundle_id",
							"pattern":    "com.1password.1password",
							"title":      "TOP SECRET VAULT TITLE MUST NOT LEAK",
						},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "test-token")

	// 1. Cross-owner, cross-tenant, and unknown computerId -> 403 / 404.
	for _, tc := range []struct {
		name       string
		tenantID   string
		computerID string
		wantStatus int
	}{
		{"non-owner computer", "tenant_space", "comp_other_owner", http.StatusForbidden},
		{"cross-tenant computer", "tenant_space", "comp_other_tenant", http.StatusNotFound},
		{"unknown computer", "tenant_space", "comp_missing", http.StatusNotFound},
		{"foreign tenant access", "tenant_foreign", "comp_mine", http.StatusNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			params := gin.Params{
				{Key: "tenantId", Value: tc.tenantID},
				{Key: "computerId", Value: tc.computerID},
			}
			c, rec := localAiTestContext(http.MethodGet, "/cua-blocked-apps", nil, params)
			application.getLocalComputerCuaBlockedApps(c)
			if rec.Code != tc.wantStatus {
				t.Fatalf("GET %s: status=%d want %d body=%s", tc.name, rec.Code, tc.wantStatus, rec.Body.String())
			}

			cPut, recPut := localAiTestContext(http.MethodPut, "/cua-blocked-apps", json.RawMessage(`{"entries":[]}`), params)
			application.setLocalComputerCuaBlockedApps(cPut)
			if recPut.Code != tc.wantStatus {
				t.Fatalf("PUT %s: status=%d want %d body=%s", tc.name, recPut.Code, tc.wantStatus, recPut.Body.String())
			}

			cRun, recRun := localAiTestContext(http.MethodGet, "/cua-blocked-apps/running", nil, params)
			application.listLocalComputerCuaRunningApps(cRun)
			if recRun.Code != tc.wantStatus {
				t.Fatalf("GET running %s: status=%d want %d body=%s", tc.name, recRun.Code, tc.wantStatus, recRun.Body.String())
			}
		})
	}

	// 2. Offline computer: GET returns honest online=false view; PUT and running return 503 COMPUTER_OFFLINE.
	offlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	cOff, recOff := localAiTestContext(http.MethodGet, "/cua-blocked-apps", nil, offlineParams)
	application.getLocalComputerCuaBlockedApps(cOff)
	if recOff.Code != http.StatusOK || !strings.Contains(recOff.Body.String(), `"online":false`) {
		t.Fatalf("offline GET: status=%d body=%s", recOff.Code, recOff.Body.String())
	}
	cOffPut, recOffPut := localAiTestContext(http.MethodPut, "/cua-blocked-apps", json.RawMessage(`{"entries":[]}`), offlineParams)
	application.setLocalComputerCuaBlockedApps(cOffPut)
	if recOffPut.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline PUT: status=%d want 503 body=%s", recOffPut.Code, recOffPut.Body.String())
	}
	cOffRun, recOffRun := localAiTestContext(http.MethodGet, "/cua-blocked-apps/running", nil, offlineParams)
	application.listLocalComputerCuaRunningApps(cOffRun)
	if recOffRun.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline running: status=%d want 503 body=%s", recOffRun.Code, recOffRun.Body.String())
	}

	// 3. Online owner GET succeeds and returns system_entries + entries.
	mineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_mine"}}
	cGet, recGet := localAiTestContext(http.MethodGet, "/cua-blocked-apps", nil, mineParams)
	application.getLocalComputerCuaBlockedApps(cGet)
	if recGet.Code != http.StatusOK || lastAction != cuaBlockedAppsGetAction || !strings.Contains(recGet.Body.String(), "com.1password.1password") {
		t.Fatalf("owner GET: status=%d action=%q body=%s", recGet.Code, lastAction, recGet.Body.String())
	}

	// 4. Online owner PUT validates input and forwards daemon 400 cleanly.
	cBadKind, recBadKind := localAiTestContext(http.MethodPut, "/cua-blocked-apps", json.RawMessage(`{"entries":[{"match_kind":"regex","pattern":"foo"}]}`), mineParams)
	application.setLocalComputerCuaBlockedApps(cBadKind)
	if recBadKind.Code != http.StatusBadRequest {
		t.Fatalf("invalid match_kind: status=%d want 400", recBadKind.Code)
	}
	cWildcard, recWildcard := localAiTestContext(http.MethodPut, "/cua-blocked-apps", json.RawMessage(`{"entries":[{"match_kind":"process_name","pattern":"*"}]}`), mineParams)
	application.setLocalComputerCuaBlockedApps(cWildcard)
	if recWildcard.Code != http.StatusBadRequest {
		t.Fatalf("daemon 400 wildcard: status=%d want 400 body=%s", recWildcard.Code, recWildcard.Body.String())
	}
	cValidPut, recValidPut := localAiTestContext(http.MethodPut, "/cua-blocked-apps", json.RawMessage(`{"entries":[{"id":"preset-1pw","label":"1Password","match_kind":"bundle_id","pattern":"com.1password.1password","source":"preset"}]}`), mineParams)
	application.setLocalComputerCuaBlockedApps(cValidPut)
	if recValidPut.Code != http.StatusOK || lastAction != cuaBlockedAppsSetAction {
		t.Fatalf("valid PUT: status=%d action=%q body=%s", recValidPut.Code, lastAction, recValidPut.Body.String())
	}

	// 5. Running apps strips any extra title field before returning to Web.
	cRun, recRun := localAiTestContext(http.MethodGet, "/cua-blocked-apps/running", nil, mineParams)
	application.listLocalComputerCuaRunningApps(cRun)
	if recRun.Code != http.StatusOK || lastAction != cuaBlockedAppsListRunningAction {
		t.Fatalf("running GET: status=%d action=%q body=%s", recRun.Code, lastAction, recRun.Body.String())
	}
	if strings.Contains(recRun.Body.String(), "TOP SECRET") || strings.Contains(recRun.Body.String(), `"title"`) {
		t.Fatalf("running apps response leaked window title: %s", recRun.Body.String())
	}
}
