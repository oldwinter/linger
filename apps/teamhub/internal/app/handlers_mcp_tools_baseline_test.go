package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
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

	// 2. Verify cli_action_confirmation mcp.tools_baseline.approve enforces live anti-TOCTOU check.
	serverKey := "mcp:" + strings.Repeat("1", 64)
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)
	var liveDigest atomic.Value
	liveDigest.Store(digestA)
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
					"fail_closed": false,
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
								"high_risk_count":    1,
								"exempt_claim_count": 0,
								"plain_summary":      "1 changed (1 high-risk)",
							},
						},
					},
				},
			})
		case mcpToolsBaselineApproveAction:
			approveCalls.Add(1)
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

	app := &App{
		cfg: config.Config{
			NodeServicesURL:           fakeNodeServices.URL,
			NodeServicesInternalToken: "test-secret",
		},
		cliActions:           NewCliActionRegistry(),
		cliOwnershipVerifier: func(context.Context, string, string, string, string) error { return nil },
		localComputerGetter: func(context.Context, string) (agentruntimestate.LocalComputer, error) {
			return agentruntimestate.LocalComputer{
				ComputerID: "comp_1",
				Owner:      agentruntimestate.LocalComputerOwner{TenantID: "ten_1", OwnerActorID: "act_sponsor"},
			}, nil
		},
	}
	app.registerW1ACliActionHandlers()

	params, _ := json.Marshal(mcpToolsBaselineApproveParams{
		ServerKey:      serverKey,
		ExpectedDigest: digestA,
	})
	req := typedcard.CliActionConfirmationRequest{
		ActionCode:           cliActionCodeMcpToolsBaselineApprove,
		Domain:               "mcp",
		ComputerID:           "comp_1",
		ExpectedStateVersion: digestA,
		SponsorActorID:       "act_sponsor",
		Params:               params,
	}
	signedReq, encodedReq := mustSignedCliActionRequest(t, req)
	decision := typedcard.ClaimedDecision{
		ID:                 "dec_mcp_1",
		TenantID:           "ten_1",
		RoomID:             "room_1",
		RequestedByActorID: "act_agent",
		DeciderActorID:     "act_sponsor",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		Request:            encodedReq,
	}

	// Simulate TOCTOU mutation to digestB before approval runs -> MUST fail closed at CheckTOCTOU!
	liveDigest.Store(digestB)
	conflictRes, err := app.runCliActionConfirmationDecision(context.Background(), decision)
	if err != nil {
		t.Fatalf("runCliActionConfirmationDecision(conflict) error: %v", err)
	}
	if conflictRes.Status != "failed" || !strings.Contains(conflictRes.Outcome, "state_conflict") {
		t.Fatalf("expected state_conflict on TOCTOU drift, got %+v", conflictRes)
	}
	if approveCalls.Load() != 0 {
		t.Fatalf("TOCTOU conflict must not execute daemon approve, calls=%d", approveCalls.Load())
	}

	// When live digest matches exact reviewed digestA -> executes once and succeeds!
	liveDigest.Store(digestA)
	okRes, err := app.runCliActionConfirmationDecision(context.Background(), decision)
	if err != nil {
		t.Fatalf("runCliActionConfirmationDecision(exact) error: %v", err)
	}
	if okRes.Status != "succeeded" || approveCalls.Load() != 1 {
		t.Fatalf("expected succeeded with 1 approve call, got res=%+v calls=%d (digest=%s)", okRes, approveCalls.Load(), signedReq.ActionDigest)
	}
}
