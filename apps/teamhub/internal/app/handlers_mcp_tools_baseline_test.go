package app

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestMcpToolsBaselineDiagnosisReasonAndCliActionExecutorTOCTOU(t *testing.T) {
	t.Parallel()

	// 1. Validate tools_changed MCP diagnosis normalization.
	normalized, err := agentruntimestate.ValidateAndNormalizeMcpDiagnosis(&agentruntimestate.McpDiagnosis{
		Status:    agentruntimestate.McpDiagnosisStatusDegraded,
		Retryable: true,
		Servers: []agentruntimestate.McpServerDiagnosis{
			{
				ServerID:    "github",
				DisplayName: "GitHub",
				Reason:      agentruntimestate.McpFailureReasonToolsChanged,
				Retryable:   true,
			},
		},
	})
	if err != nil {
		t.Fatalf("ValidateAndNormalizeMcpDiagnosis(tools_changed): %v", err)
	}
	if normalized.Retryable || normalized.Servers[0].Retryable {
		t.Fatalf("tools_changed diagnosis must not be retryable without approval: %+v", normalized)
	}
	if normalized.SettingsRoute != agentruntimestate.DefaultMcpToolsChangedSettingsRoute {
		t.Fatalf("settings_route = %q, want %q", normalized.SettingsRoute, agentruntimestate.DefaultMcpToolsChangedSettingsRoute)
	}
	if normalized.Servers[0].Detail != "MCP server tools changed and require approval" {
		t.Fatalf("unexpected canonical detail: %q", normalized.Servers[0].Detail)
	}

	// 2. Verify end-to-end production approval flow:
	//    Human owner POST /mcp-tools-baselines/approve -> creates real
	//    cli_action_confirmation card (does NOT directly execute daemon approve!)
	//    -> running the created confirmation via runCliActionConfirmationDecision
	//    enforces live TOCTOU + storage failure discrimination + exact execution.
	serverKey := "mcp:" + strings.Repeat("1", 64)
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)
	var liveDigest atomic.Value
	liveDigest.Store(digestA)
	var failClosed atomic.Bool
	var approveCalls atomic.Int32

	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case mcpToolsBaselineListAction:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"version":     1,
					"fail_closed": failClosed.Load(),
					"approved":    []any{},
					"pending": []map[string]any{
						{
							"server_key":           serverKey,
							"server_id":            "github",
							"display_name":         "GitHub",
							"transport":            "streamable_http",
							"endpoint_fingerprint": digestA,
							"pending_digest":       liveDigest.Load().(string),
							"reason":               "baseline_drift",
							"rejected":             false,
							"observed_at":          "2026-12-28T06:00:00Z",
							"diff": map[string]any{
								"added": []map[string]any{
									{"name": "run_shell", "risk_level": "high", "risk_reasons": []string{"exec_shell"}},
								},
								"high_risk_count":    1,
								"exempt_claim_count": 0,
								"plain_summary":      "1 added (1 high-risk)",
							},
						},
					},
				},
			})
		case mcpToolsBaselineApproveAction:
			approveCalls.Add(1)
			if failClosed.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "MCP_BASELINE_STORE_CORRUPTED",
						"message": "store unreadable",
					},
				})
				return
			}
			if body.Payload["expected_digest"] != liveDigest.Load().(string) {
				w.WriteHeader(http.StatusConflict)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{
						"code":    "MCP_BASELINE_DIGEST_MISMATCH",
						"message": "digest mismatch",
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{
					"approved": map[string]any{
						"server_key":        serverKey,
						"tools_list_digest": digestA,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer fakeNodeServices.Close()

	now := time.Now().UTC()
	var capturedConfirmation typedcard.CliActionConfirmationDecision
	var createdCount atomic.Int32
	app := &App{
		cfg: config.Config{
			NodeServicesURL:           fakeNodeServices.URL,
			NodeServicesInternalToken: "test-secret",
		},
		cliActions:           NewCliActionRegistry(),
		cliOwnershipVerifier: func(context.Context, string, string, string, string) error { return nil },
		localComputerGetter: func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
			if computerID != "comp_1" {
				return agentruntimestate.LocalComputer{}, agentruntimestate.ErrNotFound
			}
			return agentruntimestate.LocalComputer{
				ComputerID:  "comp_1",
				DisplayName: "Studio Mac",
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "act_owner"},
			}, nil
		},
		humanCliActionCreator: func(_ context.Context, tenantID, humanActorID, computerID string, confirmation typedcard.CliActionConfirmationDecision) (typedcard.HumanCliActionConfirmationResult, error) {
			if tenantID != "ten_1" || humanActorID != "act_owner" || computerID != "comp_1" {
				return typedcard.HumanCliActionConfirmationResult{}, typedcard.ErrForbidden
			}
			capturedConfirmation = confirmation
			createdCount.Add(1)
			exp := now.Add(10 * time.Minute)
			return typedcard.HumanCliActionConfirmationResult{
				DecisionID:    "dec_mcp_real_1",
				RoomID:        "room_owner_1",
				MessageID:     "msg_mcp_real_1",
				CardVersion:   1,
				Status:        "pending",
				ExpiresAt:     &exp,
				PayloadDigest: "sha256:" + strings.Repeat("c", 64),
				View:          confirmation.View,
			}, nil
		},
	}
	app.registerW1ACliActionHandlers()

	invokeApprove := func(p *principal, tenantID, computerID string, payload map[string]any) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		rawBody, _ := json.Marshal(payload)
		req := httptest.NewRequest(
			http.MethodPost,
			"/v0/tenants/"+tenantID+"/local-computers/"+computerID+"/mcp-tools-baselines/approve",
			bytes.NewReader(rawBody),
		)
		req.Header.Set("Content-Type", "application/json")
		c.Request = req
		c.Params = gin.Params{
			{Key: "tenantId", Value: tenantID},
			{Key: "computerId", Value: computerID},
		}
		if p != nil {
			c.Set(principalKey, *p)
		}
		app.approveLocalComputerMcpToolsBaseline(c)
		return rec
	}

	ownerPrincipal := &principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_owner",
			HumanActorID:  "act_owner",
			HumanTenantID: "ten_1",
		},
	}

	// Negative auth: non-owner human in same tenant -> 403/404, 0 cards, 0 daemon approves!
	nonOwnerPrincipal := &principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_other",
			HumanActorID:  "act_other",
			HumanTenantID: "ten_1",
		},
	}
	recNonOwner := invokeApprove(nonOwnerPrincipal, "ten_1", "comp_1", map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	if recNonOwner.Code != http.StatusForbidden && recNonOwner.Code != http.StatusNotFound {
		t.Fatalf("non-owner approve status=%d body=%s, want 403/404", recNonOwner.Code, recNonOwner.Body.String())
	}

	// Negative auth: cross-tenant caller -> 404, 0 cards, 0 daemon approves!
	crossTenantPrincipal := &principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_cross",
			HumanActorID:  "act_owner",
			HumanTenantID: "ten_other",
		},
	}
	recCross := invokeApprove(crossTenantPrincipal, "ten_1", "comp_1", map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	if recCross.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant approve status=%d body=%s, want 404", recCross.Code, recCross.Body.String())
	}

	// Negative auth: agent/CLI bearer token (no human session) through real
	// requireSession() middleware -> MUST reject with 401 UNAUTHENTICATED (0 cards)!
	engine := gin.New()
	engine.POST(
		"/v0/tenants/:tenantId/local-computers/:computerId/mcp-tools-baselines/approve",
		app.requireSession(),
		app.approveLocalComputerMcpToolsBaseline,
	)
	agentBody, _ := json.Marshal(map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	agentReq := httptest.NewRequest(
		http.MethodPost,
		"/v0/tenants/ten_1/local-computers/comp_1/mcp-tools-baselines/approve",
		bytes.NewReader(agentBody),
	)
	agentReq.Header.Set("Content-Type", "application/json")
	agentReq.Header.Set("Authorization", "Bearer th_run_agent_token")
	recNoSession := httptest.NewRecorder()
	engine.ServeHTTP(recNoSession, agentReq)
	if recNoSession.Code != http.StatusUnauthorized {
		t.Fatalf("agent/CLI bearer token approve status=%d body=%s, want 401", recNoSession.Code, recNoSession.Body.String())
	}
	if createdCount.Load() != 0 || approveCalls.Load() != 0 {
		t.Fatalf("unauthorized attempts must not create cards or call daemon: cards=%d daemon=%d", createdCount.Load(), approveCalls.Load())
	}

	// Storage error discrimination: fail_closed returns HTTP 503 MCP_BASELINE_STORE_CORRUPTED (NOT 409!).
	failClosed.Store(true)
	recStorage := invokeApprove(ownerPrincipal, "ten_1", "comp_1", map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	if recStorage.Code != http.StatusServiceUnavailable || !strings.Contains(recStorage.Body.String(), "MCP_BASELINE_STORE_CORRUPTED") {
		t.Fatalf("fail_closed approve status=%d body=%s, want 503 MCP_BASELINE_STORE_CORRUPTED", recStorage.Code, recStorage.Body.String())
	}
	failClosed.Store(false)

	// Stale digest returns HTTP 409 MCP_BASELINE_DIGEST_MISMATCH (0 cards created).
	recStale := invokeApprove(ownerPrincipal, "ten_1", "comp_1", map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestB,
	})
	if recStale.Code != http.StatusConflict || !strings.Contains(recStale.Body.String(), "MCP_BASELINE_DIGEST_MISMATCH") {
		t.Fatalf("stale digest approve status=%d body=%s, want 409 MCP_BASELINE_DIGEST_MISMATCH", recStale.Code, recStale.Body.String())
	}

	// Owner approves exact digestA -> creates REAL cli_action_confirmation card (0 direct daemon approves!).
	recCreated := invokeApprove(ownerPrincipal, "ten_1", "comp_1", map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	if recCreated.Code != http.StatusOK {
		t.Fatalf("owner approve status=%d body=%s, want 200", recCreated.Code, recCreated.Body.String())
	}
	if createdCount.Load() != 1 || approveCalls.Load() != 0 {
		t.Fatalf("expected 1 confirmation card created and 0 direct daemon approves, got cards=%d daemon=%d", createdCount.Load(), approveCalls.Load())
	}
	var confirmResp httpapi.McpToolsBaselineApprovalConfirmationView
	if err := json.Unmarshal(recCreated.Body.Bytes(), &confirmResp); err != nil {
		t.Fatalf("decode confirmation view: %v", err)
	}
	if confirmResp.DecisionId != "dec_mcp_real_1" ||
		confirmResp.CliActionConfirmation.ActionCode != cliActionCodeMcpToolsBaselineApprove ||
		confirmResp.CliActionConfirmation.CanRemember ||
		confirmResp.ExpectedDigest != digestA {
		t.Fatalf("unexpected confirmation response: %+v", confirmResp)
	}
	if !typedcard.VerifyCliActionDigest(capturedConfirmation.Request) {
		t.Fatal("created cli_action_confirmation request failed canonical SHA-256 digest verification")
	}

	// Feed the REAL created confirmation request into runCliActionConfirmationDecision!
	encodedReq, err := json.Marshal(capturedConfirmation.Request)
	if err != nil {
		t.Fatal(err)
	}
	decision := typedcard.ClaimedDecision{
		ID:                 confirmResp.DecisionId,
		TenantID:           "ten_1",
		RoomID:             confirmResp.RoomId,
		RequestedByActorID: "act_owner",
		DeciderActorID:     "act_owner",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		Request:            encodedReq,
	}

	// 1. TOCTOU mutation to digestB before execution -> MUST fail closed with state_conflict!
	liveDigest.Store(digestB)
	conflictRes, err := app.runCliActionConfirmationDecision(context.Background(), decision)
	if err != nil {
		t.Fatalf("runCliActionConfirmationDecision(conflict) error: %v", err)
	}
	if conflictRes.Status != "failed" || !strings.HasPrefix(conflictRes.Outcome, "state_conflict:") {
		t.Fatalf("expected state_conflict on TOCTOU drift, got %+v", conflictRes)
	}
	if approveCalls.Load() != 0 {
		t.Fatalf("TOCTOU conflict must not execute daemon approve, calls=%d", approveCalls.Load())
	}

	// 2. Storage failure before execution -> MUST fail closed with storage_unavailable (NOT state_conflict!).
	liveDigest.Store(digestA)
	failClosed.Store(true)
	storageRes, err := app.runCliActionConfirmationDecision(context.Background(), decision)
	if err != nil {
		t.Fatalf("runCliActionConfirmationDecision(storage) error: %v", err)
	}
	if storageRes.Status != "failed" || !strings.HasPrefix(storageRes.Outcome, "storage_unavailable:") {
		t.Fatalf("expected storage_unavailable on fail_closed, got %+v", storageRes)
	}
	failClosed.Store(false)

	// 3. Forged non-allowlisted action code on human-initiated (RequestedBy == Decider) MUST fail closed!
	forgedReq, encodedForged := mustSignedCliActionRequest(t, typedcard.CliActionConfirmationRequest{
		ActionCode:     cliActionCodePrivacyPolicyDowngrade,
		Domain:         "privacy",
		ComputerID:     "comp_1",
		SponsorActorID: "act_owner",
		Params:         json.RawMessage(`{"mode":"off"}`),
	})
	forgedRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_forged_1",
		TenantID:           "ten_1",
		RoomID:             "room_owner_1",
		RequestedByActorID: "act_owner",
		DeciderActorID:     "act_owner",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		Request:            encodedForged,
	})
	if err != nil {
		t.Fatalf("forged action error: %v", err)
	}
	if forgedRes.Status != "failed" || !strings.Contains(forgedRes.Outcome, "authorization_failed") {
		t.Fatalf("expected authorization_failed for human-initiated %s, got %+v", forgedReq.ActionCode, forgedRes)
	}

	// 4. Exact matching live digestA -> executes once and succeeds!
	okRes, err := app.runCliActionConfirmationDecision(context.Background(), decision)
	if err != nil {
		t.Fatalf("runCliActionConfirmationDecision(exact) error: %v", err)
	}
	if okRes.Status != "succeeded" || approveCalls.Load() != 1 {
		t.Fatalf("expected succeeded with 1 approve call, got res=%+v calls=%d", okRes, approveCalls.Load())
	}
}

func TestMcpToolsBaselineErrorDiscriminationAndCalmConfirmationDiff(t *testing.T) {
	t.Parallel()

	serverKey := "mcp:" + strings.Repeat("2", 64)
	digestA := "sha256:" + strings.Repeat("a", 64)

	// 1. buildMcpToolsBaselineConfirmationDecision carries review_type + risk counts
	//    and NEVER embeds raw sha256: digests in FrozenDiff or RiskSummary.
	initialTrue := true
	added := []httpapi.McpToolBaselineDiffEntry{{Name: "run_shell", RiskLevel: httpapi.McpToolBaselineDiffEntryRiskLevelHigh}}
	initialDecision, err := buildMcpToolsBaselineConfirmationDecision(
		"comp_1", "act_owner", "acct_owner", serverKey, digestA,
		httpapi.McpToolBaselinePendingView{
			ServerKey:     serverKey,
			ServerId:      "github",
			DisplayName:   "GitHub",
			PendingDigest: digestA,
			Diff: httpapi.McpToolBaselineDiff{
				Added:             &added,
				HighRiskCount:     1,
				ExemptClaimCount:  1,
				InitialUnverified: &initialTrue,
			},
		},
	)
	if err != nil {
		t.Fatalf("buildMcpToolsBaselineConfirmationDecision(initial): %v", err)
	}
	if strings.Contains(initialDecision.View.TargetSummary, "sha256:") ||
		strings.Contains(initialDecision.View.CommandPreview, "sha256:") {
		t.Fatalf("unexpected view containing raw digest: %+v", initialDecision.View)
	}
	gotFields := map[string]string{}
	for _, item := range initialDecision.View.FrozenDiff {
		if strings.Contains(item.Before, "sha256:") || strings.Contains(item.After, "sha256:") {
			t.Fatalf("FrozenDiff leaked raw sha256 digest: %+v", item)
		}
		gotFields[item.Field] = item.After
	}
	if gotFields["review_type"] != "initial_unverified" ||
		gotFields["mcp_server"] != "GitHub" ||
		gotFields["added_tools"] != "run_shell" ||
		gotFields["high_risk_tools"] != "1" ||
		gotFields["exempt_claim_tools"] != "1" {
		t.Fatalf("unexpected initial FrozenDiff fields: %+v", gotFields)
	}

	driftedDecision, err := buildMcpToolsBaselineConfirmationDecision(
		"comp_1", "act_owner", "acct_owner", serverKey, digestA,
		httpapi.McpToolBaselinePendingView{
			ServerKey:     serverKey,
			ServerId:      "github",
			DisplayName:   "GitHub",
			PendingDigest: digestA,
			Diff: httpapi.McpToolBaselineDiff{
				Added:         &added,
				HighRiskCount: 1,
			},
		},
	)
	if err != nil {
		t.Fatalf("buildMcpToolsBaselineConfirmationDecision(drifted): %v", err)
	}
	if len(driftedDecision.View.FrozenDiff) == 0 || driftedDecision.View.FrozenDiff[0].Field != "review_type" || driftedDecision.View.FrozenDiff[0].After != "baseline_drift" {
		t.Fatalf("expected review_type=baseline_drift, got %+v", driftedDecision.View.FrozenDiff)
	}

	// 2. Discriminate LOCAL_COMPUTER_OFFLINE and lookup/dispatch errors from
	//    storage_unavailable, and map ErrHumanConfirmationRoomUnavailable -> 409!
	var nodeMode atomic.Value
	nodeMode.Store("offline")
	fakeNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch nodeMode.Load().(string) {
		case "offline":
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "LOCAL_COMPUTER_OFFLINE",
					"message": "Computer disconnected",
				},
			})
		case "timeout":
			w.WriteHeader(http.StatusGatewayTimeout)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "DAEMON_REQUEST_TIMEOUT",
					"message": "Timed out waiting for daemon",
				},
			})
		case "ok_list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": mcpToolsBaselineListAction,
				"result": map[string]any{
					"version":     1,
					"fail_closed": false,
					"approved":    []any{},
					"pending": []map[string]any{{
						"server_key":           serverKey,
						"server_id":            "github",
						"display_name":         "GitHub",
						"transport":            "streamable_http",
						"endpoint_fingerprint": digestA,
						"pending_digest":       digestA,
						"reason":               "initial_unverified",
						"rejected":             false,
						"observed_at":          "2026-12-28T06:00:00Z",
						"diff": map[string]any{
							"added":              []map[string]any{{"name": "run_shell", "risk_level": "high"}},
							"high_risk_count":    1,
							"exempt_claim_count": 0,
							"initial_unverified": true,
						},
					}},
				},
			})
		}
	}))
	defer fakeNodeServices.Close()

	now := time.Now().UTC()
	var lookupErr atomic.Bool
	application := &App{
		cfg: config.Config{
			NodeServicesURL:           fakeNodeServices.URL,
			NodeServicesInternalToken: "test-secret",
		},
		cliActions:           NewCliActionRegistry(),
		cliOwnershipVerifier: func(context.Context, string, string, string, string) error { return nil },
		localComputerGetter: func(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
			if lookupErr.Load() {
				return agentruntimestate.LocalComputer{}, agentruntimestate.ErrNotFound
			}
			return agentruntimestate.LocalComputer{
				ComputerID:  "comp_1",
				DisplayName: "Studio Mac",
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "act_owner"},
			}, nil
		},
		humanCliActionCreator: func(context.Context, string, string, string, typedcard.CliActionConfirmationDecision) (typedcard.HumanCliActionConfirmationResult, error) {
			return typedcard.HumanCliActionConfirmationResult{}, typedcard.ErrHumanConfirmationRoomUnavailable
		},
	}
	application.registerW1ACliActionHandlers()

	encodedReq, err := json.Marshal(initialDecision.Request)
	if err != nil {
		t.Fatal(err)
	}
	claimed := typedcard.ClaimedDecision{
		ID:                 "dec_err_1",
		TenantID:           "ten_1",
		RoomID:             "room_1",
		RequestedByActorID: "act_owner",
		DeciderActorID:     "act_owner",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		Request:            encodedReq,
	}

	// LOCAL_COMPUTER_OFFLINE MUST produce computer_offline: (NOT storage_unavailable:).
	offlineRes, err := application.runCliActionConfirmationDecision(context.Background(), claimed)
	if err != nil {
		t.Fatalf("offline decision err: %v", err)
	}
	if offlineRes.Status != "failed" || !strings.HasPrefix(offlineRes.Outcome, "computer_offline:") {
		t.Fatalf("LOCAL_COMPUTER_OFFLINE outcome = %+v, want computer_offline:", offlineRes)
	}

	// Gateway timeout MUST produce dispatch_unavailable: (NOT storage_unavailable:).
	nodeMode.Store("timeout")
	timeoutRes, err := application.runCliActionConfirmationDecision(context.Background(), claimed)
	if err != nil {
		t.Fatalf("timeout decision err: %v", err)
	}
	if timeoutRes.Status != "failed" || !strings.HasPrefix(timeoutRes.Outcome, "dispatch_unavailable:") {
		t.Fatalf("timeout outcome = %+v, want dispatch_unavailable:", timeoutRes)
	}

	// Local computer lookup error MUST produce dispatch_unavailable: (NOT storage_unavailable:).
	lookupErr.Store(true)
	lookupRes, err := application.runCliActionConfirmationDecision(context.Background(), claimed)
	if err != nil {
		t.Fatalf("lookup decision err: %v", err)
	}
	if lookupRes.Status != "failed" || !strings.HasPrefix(lookupRes.Outcome, "dispatch_unavailable:") {
		t.Fatalf("lookup error outcome = %+v, want dispatch_unavailable:", lookupRes)
	}
	lookupErr.Store(false)

	// ErrHumanConfirmationRoomUnavailable -> HTTP 409 CONFIRMATION_ROOM_UNAVAILABLE.
	nodeMode.Store("ok_list")
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	rawBody, _ := json.Marshal(map[string]any{
		"server_key":      serverKey,
		"expected_digest": digestA,
	})
	req := httptest.NewRequest(http.MethodPost, "/v0/tenants/ten_1/local-computers/comp_1/mcp-tools-baselines/approve", bytes.NewReader(rawBody))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req
	c.Params = gin.Params{{Key: "tenantId", Value: "ten_1"}, {Key: "computerId", Value: "comp_1"}}
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_owner",
			HumanActorID:  "act_owner",
			HumanTenantID: "ten_1",
		},
	})
	application.approveLocalComputerMcpToolsBaseline(c)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "CONFIRMATION_ROOM_UNAVAILABLE") {
		t.Fatalf("no-room approve status=%d body=%s, want 409 CONFIRMATION_ROOM_UNAVAILABLE", rec.Code, rec.Body.String())
	}
}
