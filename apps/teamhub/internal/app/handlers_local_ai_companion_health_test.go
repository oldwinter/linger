package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestLocalAiCompanionHealthHandler(t *testing.T) {
	var upstreamHits atomic.Int32
	var lastURI string
	var lastAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastURI = r.URL.RequestURI()
		lastAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{
			"observed_at": "2026-12-12T12:00:00Z",
			"retrieval": {"available": true, "enabled": true, "embedding_enabled": true, "rerank_enabled": true, "circuit_open": false, "consecutive_failures": 0, "in_flight": 1},
			"decision": {"available": true, "enabled": true, "model": "clef-flash-4bit", "circuit_open": false, "consecutive_failures": 0, "in_flight": 0},
			"model_queue": {"available": true, "total_active_leases": 2, "total_waiting": 0, "lanes": []}
		}`))
	}))
	defer upstream.Close()

	aliceComp := agentruntimestate.LocalComputer{
		ComputerID:  "comp_alice",
		DisplayName: "Alice Mac",
		Status:      "online",
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_space",
			OwnerActorID: "actor_alice",
		},
	}
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_alice": aliceComp,
	}, "account_alice")

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")

	// 1. Route is mounted on full engine.
	fullEngine := application.routes()
	var mounted bool
	for _, info := range fullEngine.Routes() {
		if info.Method == http.MethodGet && info.Path == "/v0/tenants/:tenantId/local-ai/companion-health" {
			mounted = true
			break
		}
	}
	if !mounted {
		t.Fatal("GET /v0/tenants/:tenantId/local-ai/companion-health is not mounted")
	}

	// 2. Host owner succeeds with computer_id query parameter forwarded cleanly.
	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}}
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-ai/companion-health?computer_id=comp_alice", nil, params)
	application.getLocalAiCompanionHealth(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("owner companion-health status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if lastURI != "/internal/v1/hybrid-router/companion-health?computer_id=comp_alice" {
		t.Fatalf("upstream URI=%q want ?computer_id=comp_alice", lastURI)
	}
	if lastAuth != "Bearer secret-token" {
		t.Fatalf("upstream auth=%q want Bearer secret-token", lastAuth)
	}
	if !strings.Contains(rec.Body.String(), `"clef-flash-4bit"`) {
		t.Fatalf("unexpected companion-health body: %s", rec.Body.String())
	}

	// 3. Non-owner requesting Alice's computer_id is rejected with 403 and does not hit upstream.
	hitsBefore := upstreamHits.Load()
	bobSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_space/local-ai/companion-health?computer_id=comp_alice", nil, params, bobSession)
	application.getLocalAiCompanionHealth(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-owner computer_id status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if upstreamHits.Load() != hitsBefore {
		t.Fatalf("non-owner request reached upstream")
	}

	// 4. Non-host-owner without computer_id is rejected with 403.
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_space/local-ai/companion-health", nil, params, bobSession)
	application.getLocalAiCompanionHealth(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-host-owner status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}

	// 5. When Node Services is unconfigured, returns graceful 200 with available:false.
	offlineApp := newLocalAiLabTestApp("", "")
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-ai/companion-health", nil, params)
	offlineApp.getLocalAiCompanionHealth(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("unconfigured node-services status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"available":false`) {
		t.Fatalf("expected graceful available:false fallback, got %s", rec.Body.String())
	}
}
