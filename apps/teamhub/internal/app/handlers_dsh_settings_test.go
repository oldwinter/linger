package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestLocalComputerDshSettingsEndpoints(t *testing.T) {
	var (
		mu             sync.Mutex
		allowPlugins   bool
		failUpstream   bool
		lastAction     string
		lastPayloadMap map[string]any
	)
	updatedAt := time.Date(2026, 12, 22, 2, 0, 0, 0, time.UTC)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		shouldFail := failUpstream
		mu.Unlock()
		if shouldFail {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		lastAction = body.Action
		lastPayloadMap = body.Payload
		if body.Action == "dsh_settings_set" {
			if val, ok := body.Payload["allow_host_plugins"].(bool); ok {
				allowPlugins = val
			}
		}
		current := allowPlugins
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"allow_host_plugins": current,
				"updated_at":         updatedAt.Format(time.RFC3339Nano),
			},
		})
	}))
	defer upstream.Close()

	now := time.Now().UTC()
	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_dsh": {
			ComputerID: "comp_dsh",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_dsh"}}

	// 1. Non-owner is forbidden.
	otherSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	cForbidden, recForbidden := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-settings",
		nil,
		params,
		otherSession,
	)
	application.getLocalComputerDshSettings(cForbidden)
	if recForbidden.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-owner, got %d body=%s", recForbidden.Code, recForbidden.Body.String())
	}

	// 2. Owner GET returns confirmed allow_host_plugins=false from daemon.
	cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-settings", nil, params)
	application.getLocalComputerDshSettings(cGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET dsh-settings status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var gotView httpapi.LocalDshSettingsView
	if err := json.Unmarshal(recGet.Body.Bytes(), &gotView); err != nil {
		t.Fatalf("decode GET view: %v", err)
	}
	if !gotView.Online || gotView.AllowHostPlugins == nil || *gotView.AllowHostPlugins || gotView.ComputerId != "comp_dsh" {
		t.Fatalf("unexpected GET view: %+v", gotView)
	}
	mu.Lock()
	if lastAction != "dsh_settings_get" {
		mu.Unlock()
		t.Fatalf("lastAction=%q want dsh_settings_get", lastAction)
	}
	mu.Unlock()

	// 3. Owner PUT enables host plugin reuse and persists via daemon.
	cPut, recPut := localAiTestContext(
		http.MethodPut,
		"/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-settings",
		map[string]any{"allow_host_plugins": true},
		params,
	)
	application.setLocalComputerDshSettings(cPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT dsh-settings status=%d body=%s", recPut.Code, recPut.Body.String())
	}
	var putView httpapi.LocalDshSettingsView
	if err := json.Unmarshal(recPut.Body.Bytes(), &putView); err != nil {
		t.Fatalf("decode PUT view: %v", err)
	}
	if putView.AllowHostPlugins == nil || !*putView.AllowHostPlugins || putView.UpdatedAt == nil {
		t.Fatalf("unexpected PUT view: %+v", putView)
	}
	mu.Lock()
	if lastAction != "dsh_settings_set" || lastPayloadMap["allow_host_plugins"] != true {
		mu.Unlock()
		t.Fatalf("unexpected daemon payload: action=%q payload=%+v", lastAction, lastPayloadMap)
	}
	mu.Unlock()

	// 4. Online GET daemon failure must return 502 DAEMON_REQUEST_FAILED instead of silently returning false.
	mu.Lock()
	failUpstream = true
	mu.Unlock()
	cErrGet, recErrGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-settings", nil, params)
	application.getLocalComputerDshSettings(cErrGet)
	if recErrGet.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 when daemon read fails, got %d body=%s", recErrGet.Code, recErrGet.Body.String())
	}
	mu.Lock()
	failUpstream = false
	mu.Unlock()

	// 5. PUT missing boolean field returns 400.
	cBad, recBad := localAiTestContext(
		http.MethodPut,
		"/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-settings",
		map[string]any{},
		params,
	)
	application.setLocalComputerDshSettings(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing allow_host_plugins, got %d body=%s", recBad.Code, recBad.Body.String())
	}

	// 6. Offline GET omits allow_host_plugins (unknown); offline PUT returns 409 COMPUTER_OFFLINE.
	offParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	cOffGet, recOffGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_offline/dsh-settings", nil, offParams)
	application.getLocalComputerDshSettings(cOffGet)
	if recOffGet.Code != http.StatusOK {
		t.Fatalf("offline GET status=%d body=%s", recOffGet.Code, recOffGet.Body.String())
	}
	var offView httpapi.LocalDshSettingsView
	if err := json.Unmarshal(recOffGet.Body.Bytes(), &offView); err != nil {
		t.Fatalf("decode offline GET: %v", err)
	}
	if offView.Online || offView.AllowHostPlugins != nil {
		t.Fatalf("unexpected offline GET view (expected allow_host_plugins=nil): %+v", offView)
	}

	cOffPut, recOffPut := localAiTestContext(
		http.MethodPut,
		"/v0/tenants/tenant_space/local-computers/comp_offline/dsh-settings",
		map[string]any{"allow_host_plugins": true},
		offParams,
	)
	application.setLocalComputerDshSettings(cOffPut)
	if recOffPut.Code != http.StatusConflict {
		t.Fatalf("expected 409 for offline PUT, got %d body=%s", recOffPut.Code, recOffPut.Body.String())
	}
}
