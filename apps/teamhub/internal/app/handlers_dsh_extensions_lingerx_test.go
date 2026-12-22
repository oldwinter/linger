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

func TestLocalComputerDshExtensionsEndpoints(t *testing.T) {
	var (
		mu              sync.Mutex
		nextStatus      int
		nextErrorCode   string
		nextErrorMsg    string
		corruptResponse bool
		customResult    map[string]any
		lastAction      string
		lastPayload     map[string]any
	)

	sampleSnapshot := func() map[string]any {
		return map[string]any{
			"dsh_installed":             true,
			"dsh_version":               "0.3.0-rc.4",
			"managed_profile_ready":     true,
			"allow_host_plugins":        false,
			"bridge_ready":              true,
			"read_only_sweep_enforced":  true,
			"package_manager_available": true,
			"builtin_extensions": []map[string]any{
				{
					"package_name": "@deepseek-ai/dsh-timeline",
					"category":     "builtin",
					"title":        "Timeline",
					"installed":    true,
					"enabled":      true,
					"status":       "enabled",
					"probe_status": "passed",
				},
			},
			"connector_extensions": []map[string]any{
				{
					"package_name": "@deepseek-ai/dsh-feishu",
					"category":     "connector",
					"title":        "Feishu",
					"installed":    false,
					"enabled":      false,
					"status":       "not_installed",
					"overlap_hint": "feishu",
				},
			},
			"installed_extensions": []map[string]any{},
			"mcp_servers": []map[string]any{
				{
					"name":             "timeline-mcp",
					"transport":        "streamable_http",
					"endpoint":         "https://mcp.example.test/timeline",
					"source_extension": "@deepseek-ai/dsh-timeline",
					"enabled":          true,
				},
			},
			"skills": []map[string]any{
				{
					"name":             "timeline-audit",
					"description":      "Audit timeline progress",
					"source_extension": "@deepseek-ai/dsh-timeline",
				},
			},
			"updated_at": time.Date(2026, 12, 22, 3, 0, 0, 0, time.UTC).Format(time.RFC3339),
		}
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		st := nextStatus
		errCode := nextErrorCode
		errMsg := nextErrorMsg
		corrupt := corruptResponse
		overrideRes := customResult
		nextStatus = 0
		nextErrorCode = ""
		nextErrorMsg = ""
		corruptResponse = false
		customResult = nil
		mu.Unlock()

		if st != 0 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(st)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": errCode, "message": errMsg},
			})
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
		lastPayload = body.Payload
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if overrideRes != nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"result": overrideRes})
			return
		}
		if corrupt {
			_ = json.NewEncoder(w).Encode(map[string]any{"result": map[string]any{"unexpected": true}})
			return
		}

		switch body.Action {
		case "dsh_extensions_list":
			_ = json.NewEncoder(w).Encode(map[string]any{"result": sampleSnapshot()})
		case "dsh_extensions_set_enabled":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"package_name": body.Payload["package_name"],
					"enabled":      false,
					"rolled_back":  true,
					"probe_status": "failed",
					"diagnostic":   "Extension wrote unexpected output and was turned off.",
					"snapshot":     sampleSnapshot(),
				},
			})
		case "dsh_extensions_install":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"package_name": "@deepseek-ai/dsh-feishu",
					"installed":    true,
					"enabled":      true,
					"rolled_back":  false,
					"probe_status": "passed",
					"snapshot":     sampleSnapshot(),
				},
			})
		case "dsh_extensions_uninstall":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"package_name": body.Payload["package_name"],
					"uninstalled":  true,
					"snapshot":     sampleSnapshot(),
				},
			})
		case "dsh_extensions_probe":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"passed":      true,
					"duration_ms": 180,
					"checked_at":  "2026-12-22T03:00:00Z",
					"snapshot":    sampleSnapshot(),
				},
			})
		case "dsh_extensions_refresh_market":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"market_index": map[string]any{
						"index_url":    body.Payload["index_url"],
						"title":        "Official Market",
						"refreshed_at": "2026-12-22T03:00:00Z",
						"plugin_count": 0,
						"plugins":      []any{},
					},
					"snapshot": sampleSnapshot(),
				},
			})
		}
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

	onlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_dsh"}}
	offlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}

	invokeLocalAiLabHandler := func(handler func(*gin.Context), method, path, rawBody string, params gin.Params) *httptest.ResponseRecorder {
		var body any
		if rawBody != "" {
			var parsed map[string]any
			if err := json.Unmarshal([]byte(rawBody), &parsed); err != nil {
				t.Fatalf("parse test json body %q: %v", rawBody, err)
			}
			body = parsed
		}
		c, rec := localAiTestContext(method, path, body, params)
		handler(c)
		return rec
	}

	// 1. Offline GET returns online=false without erroring or fabricating items.
	rec := invokeLocalAiLabHandler(application.getLocalComputerDshExtensions, http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_offline/dsh-extensions", "", offlineParams)
	if rec.Code != http.StatusOK {
		t.Fatalf("offline GET status=%d body=%s", rec.Code, rec.Body.String())
	}
	var offView httpapi.LocalDshExtensionsView
	if err := json.Unmarshal(rec.Body.Bytes(), &offView); err != nil || offView.Online {
		t.Fatalf("expected offline view, got %+v err=%v", offView, err)
	}

	// 2. Online GET returns full snapshot with MCP and Skills.
	rec = invokeLocalAiLabHandler(application.getLocalComputerDshExtensions, http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions", "", onlineParams)
	if rec.Code != http.StatusOK {
		t.Fatalf("online GET status=%d body=%s", rec.Code, rec.Body.String())
	}
	var onView httpapi.LocalDshExtensionsView
	if err := json.Unmarshal(rec.Body.Bytes(), &onView); err != nil || !onView.Online || onView.DshInstalled == nil || !*onView.DshInstalled {
		t.Fatalf("unexpected online view: %+v err=%v", onView, err)
	}
	if lastAction != "dsh_extensions_list" {
		t.Fatalf("lastAction=%q want dsh_extensions_list", lastAction)
	}
	if onView.McpServers == nil || len(*onView.McpServers) != 1 || onView.Skills == nil || len(*onView.Skills) != 1 {
		t.Fatalf("expected mcp_servers & skills populated, got %+v", onView)
	}

	// 3. Older Daemon returning LOCAL_AI_CONTROL_UNSUPPORTED gracefully reports unsupported=true.
	mu.Lock()
	nextStatus = http.StatusConflict
	nextErrorCode = "LOCAL_AI_CONTROL_UNSUPPORTED"
	nextErrorMsg = "Local Computer must be upgraded"
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.getLocalComputerDshExtensions, http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions", "", onlineParams)
	if rec.Code != http.StatusOK {
		t.Fatalf("unsupported GET status=%d body=%s", rec.Code, rec.Body.String())
	}
	var unsupView httpapi.LocalDshExtensionsView
	if err := json.Unmarshal(rec.Body.Bytes(), &unsupView); err != nil || unsupView.Unsupported == nil || !*unsupView.Unsupported {
		t.Fatalf("expected unsupported=true view, got %+v", unsupView)
	}

	// 4. Corrupt Daemon payload MUST fail with 502 (never silently return empty list!).
	mu.Lock()
	corruptResponse = true
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.getLocalComputerDshExtensions, http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions", "", onlineParams)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on corrupt daemon payload, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Toggle returns rolled_back diagnostic cleanly.
	rec = invokeLocalAiLabHandler(application.toggleLocalComputerDshExtension, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/toggle", `{"package_name":"@deepseek-ai/dsh-timeline","enabled":true}`, onlineParams)
	if rec.Code != http.StatusOK {
		t.Fatalf("toggle status=%d body=%s", rec.Code, rec.Body.String())
	}
	var togResp httpapi.LocalDshExtensionToggleResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &togResp); err != nil || !togResp.RolledBack || togResp.ProbeStatus != "failed" {
		t.Fatalf("unexpected toggle response: %+v err=%v", togResp, err)
	}

	// 6. Market refresh forwards AIRGAP_BLOCKED cleanly as HTTP 409.
	mu.Lock()
	nextStatus = http.StatusConflict
	nextErrorCode = "AIRGAP_BLOCKED"
	nextErrorMsg = "Air-Gapped Mode is active"
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.refreshLocalComputerDshMarket, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/market-refresh", `{"index_url":"https://market.example.test/index.json"}`, onlineParams)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 AIRGAP_BLOCKED, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 7. Install, uninstall, probe, and normal market refresh dispatch cleanly.
	rec = invokeLocalAiLabHandler(application.installLocalComputerDshExtension, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/install", `{"package_name":"@deepseek-ai/dsh-feishu"}`, onlineParams)
	if rec.Code != http.StatusOK || lastAction != "dsh_extensions_install" {
		t.Fatalf("install status=%d action=%q body=%s", rec.Code, lastAction, rec.Body.String())
	}
	rec = invokeLocalAiLabHandler(application.uninstallLocalComputerDshExtension, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/uninstall", `{"package_name":"@deepseek-ai/dsh-feishu"}`, onlineParams)
	if rec.Code != http.StatusOK || lastAction != "dsh_extensions_uninstall" {
		t.Fatalf("uninstall status=%d action=%q body=%s", rec.Code, lastAction, rec.Body.String())
	}
	rec = invokeLocalAiLabHandler(application.probeLocalComputerDshExtensions, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/probe", `{}`, onlineParams)
	if rec.Code != http.StatusOK || lastAction != "dsh_extensions_probe" {
		t.Fatalf("probe status=%d action=%q body=%s", rec.Code, lastAction, rec.Body.String())
	}
	rec = invokeLocalAiLabHandler(application.refreshLocalComputerDshMarket, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/market-refresh", `{"index_url":"https://market.example.test/index.json"}`, onlineParams)
	if rec.Code != http.StatusOK || lastAction != "dsh_extensions_refresh_market" || lastPayload["index_url"] != "https://market.example.test/index.json" {
		t.Fatalf("market refresh status=%d action=%q payload=%+v body=%s", rec.Code, lastAction, lastPayload, rec.Body.String())
	}

	// 8. P1-09: Partial online snapshot containing only dsh_installed MUST return 502 (never silently degrade to empty lists / false).
	mu.Lock()
	customResult = map[string]any{"dsh_installed": true}
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.getLocalComputerDshExtensions, http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions", "", onlineParams)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on partial online snapshot, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 9. P1-09: Missing required boolean in toggle / probe responses MUST return 502.
	mu.Lock()
	customResult = map[string]any{"package_name": "@deepseek-ai/dsh-timeline", "probe_status": "passed"}
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.toggleLocalComputerDshExtension, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/toggle", `{"package_name":"@deepseek-ai/dsh-timeline","enabled":true}`, onlineParams)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on toggle missing required booleans, got %d body=%s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	customResult = map[string]any{"duration_ms": 10}
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.probeLocalComputerDshExtensions, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/probe", `{}`, onlineParams)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 on probe missing required passed boolean, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 10. P2-2: Unknown legacy field approve_build_scripts is strictly rejected (HTTP 400).
	rec = invokeLocalAiLabHandler(
		application.installLocalComputerDshExtension,
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/install",
		`{"package_name":"acme-helper","confirm_risks":true,"approve_build_scripts":true}`,
		onlineParams,
	)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when legacy approve_build_scripts is sent, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 11. P1-04 & P2-2: Valid pinned market git install forwards pinned fields and never forwards approve_build_scripts.
	rec = invokeLocalAiLabHandler(
		application.installLocalComputerDshExtension,
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/install",
		`{"package_name":"acme-helper","version":"1.2.0","source_type":"market","git_url":"https://github.com/acme/helper","git_commit":"0123456789abcdef0123456789abcdef01234567","git_path":"packages/ext","confirm_risks":true}`,
		onlineParams,
	)
	if rec.Code != http.StatusOK {
		t.Fatalf("pinned market install status=%d body=%s", rec.Code, rec.Body.String())
	}
	if lastPayload["source_type"] != "market" || lastPayload["git_commit"] != "0123456789abcdef0123456789abcdef01234567" || lastPayload["git_url"] != "https://github.com/acme/helper" || lastPayload["git_path"] != "packages/ext" {
		t.Fatalf("expected pinned market git fields forwarded, got %+v", lastPayload)
	}
	if _, hasBuildScripts := lastPayload["approve_build_scripts"]; hasBuildScripts {
		t.Fatalf("approve_build_scripts must never be forwarded, got %+v", lastPayload)
	}

	// 12. P1-01: Specific daemon error codes (EXTENSION_COMMIT_FAILED, EXTENSION_UNINSTALL_FAILED,
	// PACKAGE_MANAGER_MISSING, LOCAL_AI_CONTROL_EXPIRED) MUST be preserved end-to-end, never
	// swallowed into generic DAEMON_REQUEST_FAILED.
	for _, tc := range []struct {
		upstreamStatus int
		code           string
		wantStatus     int
	}{
		{http.StatusConflict, "EXTENSION_UNINSTALL_FAILED", http.StatusConflict},
		{http.StatusConflict, "EXTENSION_COMMIT_FAILED", http.StatusConflict},
		{http.StatusBadGateway, "EXTENSION_COMMIT_FAILED", http.StatusBadGateway},
		{http.StatusConflict, "PACKAGE_MANAGER_MISSING", http.StatusConflict},
		{http.StatusGatewayTimeout, "LOCAL_AI_CONTROL_EXPIRED", http.StatusGatewayTimeout},
	} {
		mu.Lock()
		nextStatus = tc.upstreamStatus
		nextErrorCode = tc.code
		nextErrorMsg = "specific failure: " + tc.code
		mu.Unlock()
		rec = invokeLocalAiLabHandler(application.uninstallLocalComputerDshExtension, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/uninstall", `{"package_name":"@deepseek-ai/dsh-feishu"}`, onlineParams)
		if rec.Code != tc.wantStatus {
			t.Fatalf("code=%s got status=%d want=%d body=%s", tc.code, rec.Code, tc.wantStatus, rec.Body.String())
		}
		var errBody struct {
			Error struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil || errBody.Error.Code != tc.code {
			t.Fatalf("expected error code %q preserved, got %+v (body=%s)", tc.code, errBody, rec.Body.String())
		}
	}

	// 13. P1-07: Market refresh re-hydrates Snapshot.MarketIndex when Daemon omits
	// duplicate snapshot.market_index on the wire to stay under 4 MiB WS cap.
	snapNoDup := sampleSnapshot()
	delete(snapNoDup, "market_index")
	mu.Lock()
	customResult = map[string]any{
		"market_index": map[string]any{
			"index_url":    "https://market.example.test/index.json",
			"title":        "Deduped Market",
			"refreshed_at": "2026-12-22T03:00:00Z",
			"plugin_count": 0,
			"plugins":      []any{},
		},
		"snapshot": snapNoDup,
	}
	mu.Unlock()
	rec = invokeLocalAiLabHandler(application.refreshLocalComputerDshMarket, http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_dsh/dsh-extensions/market-refresh", `{"index_url":"https://market.example.test/index.json"}`, onlineParams)
	if rec.Code != http.StatusOK {
		t.Fatalf("deduped market refresh status=%d body=%s", rec.Code, rec.Body.String())
	}
	var mResp httpapi.LocalDshMarketRefreshResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &mResp); err != nil || mResp.Snapshot == nil || mResp.Snapshot.MarketIndex == nil || mResp.Snapshot.MarketIndex.Title != "Deduped Market" {
		t.Fatalf("expected Snapshot.MarketIndex re-hydrated from MarketIndex, got %+v err=%v", mResp, err)
	}
}
