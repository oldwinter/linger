package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/autoreview"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLocalAiControlAutoReviewActionsAndEnterpriseLock(t *testing.T) {
	ctrl := NewLocalAiController("comp-t07")
	ctrl.SetStateDir(t.TempDir())

	// Hot local oMLX loopback server with zero cloud egress.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"content": `{"decision":"allow","risk_tier":"low","injection_detected":false,"reason_code":"local_ok","rationale":"Verified locally."}`,
					},
				},
			},
		})
	}))
	defer srv.Close()

	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:     "qwen3-4b-instruct",
					Engine: "omlx",
					State:  "loaded",
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: srv.URL,
					},
				},
			},
		}
	})

	status, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewStatus, nil)
	if err != nil {
		t.Fatalf("autoreview_status: %v", err)
	}
	modelStatus, _ := status["local_model_status"].(map[string]any)
	if ready, _ := modelStatus["ready"].(bool); !ready {
		t.Fatalf("expected hot loopback local model ready, got %+v", modelStatus)
	}

	// Upsert personal rule and dry-run evaluate.
	rulePayload, _ := json.Marshal(map[string]any{
		"label":       "Ask before browser clicks on bank",
		"instruction": "Always ask first before interacting with bank.example.com",
		"action":      "ask_first",
		"surfaces":    []string{"browser"},
		"domains":     []string{"bank.example.com"},
		"enabled":     true,
	})
	ruleRes, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewUpsertRule, rulePayload)
	if err != nil {
		t.Fatalf("autoreview_upsert_rule: %v", err)
	}
	savedRule, _ := ruleRes["rule"].(autoreview.PersonalRule)
	ruleID := savedRule.ID
	if ruleID == "" {
		t.Fatalf("expected generated rule ID, got %+v", ruleRes)
	}

	evalPayload, _ := json.Marshal(map[string]any{
		"surface":    "browser",
		"tool":       "mcp__browser__browser_click",
		"target_url": "https://portal.bank.example.com/transfer",
	})
	evalRes, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewEvaluate, evalPayload)
	if err != nil {
		t.Fatalf("autoreview_evaluate: %v", err)
	}
	if evalRes["decision"] != "ask" || evalRes["reason_code"] != "personal_rule_ask_first" {
		t.Fatalf("expected personal ask_first rule verdict, got %+v", evalRes)
	}

	// Record 3 clean approvals -> suggest_auto_allow becomes true.
	for range 3 {
		recPayload, _ := json.Marshal(map[string]any{
			"category":  "shell.workspace_command",
			"risk_tier": "medium",
			"approved":  true,
		})
		if _, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewRecordApproval, recPayload); err != nil {
			t.Fatalf("autoreview_record_approval: %v", err)
		}
	}

	// Adapter integrates cleanly with permission.Reviewer.
	adapter := ctrl.NewPermissionAutoReviewer()
	outcome := adapter.ReviewTool(context.Background(), permission.Request{
		Action: permission.Action{
			Runtime: "pi",
			Surface: "shell",
			Tool:    "Bash",
			Command: "go test ./...",
		},
	})
	if outcome.Decision != permission.AutoReviewAllow || !outcome.ExplicitAllow {
		t.Fatalf("expected local model explicit allow, got %+v", outcome)
	}

	// Enterprise policy lock propagates via update_org_policy and blocks weakening.
	orgPayload, _ := json.Marshal(map[string]any{
		"org_policy": map[string]any{
			"version":  "v9",
			"locked":   true,
			"min_mode": "standard",
			"autoreview_lock": map[string]any{
				"locked":                           true,
				"max_outbound_requests_per_minute": 5,
				"disable_graduated_autonomy":       true,
			},
		},
	})
	if _, err := ctrl.ExecuteContext(context.Background(), actionUpdateOrgPolicy, orgPayload); err != nil {
		t.Fatalf("update_org_policy: %v", err)
	}
	disablePayload, _ := json.Marshal(map[string]any{"enabled": false})
	if _, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewUpdateConfig, disablePayload); err == nil {
		t.Fatalf("expected POLICY_LOCKED error disabling autoreview under org lock")
	} else {
		code, _, _ := classifyLocalAiControlErrorWithEnterprise(err)
		if code != "POLICY_LOCKED" {
			t.Fatalf("expected wire code POLICY_LOCKED, got %q (%v)", code, err)
		}
	}

	// Delete personal rule and reset breaker succeed cleanly.
	delPayload, _ := json.Marshal(map[string]any{"rule_id": ruleID})
	if _, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewDeleteRule, delPayload); err != nil {
		t.Fatalf("autoreview_delete_rule: %v", err)
	}
	resetPayload, _ := json.Marshal(map[string]any{"target": "*"})
	if _, err := ctrl.ExecuteContext(context.Background(), actionAutoReviewResetBreaker, resetPayload); err != nil {
		t.Fatalf("autoreview_reset_breaker: %v", err)
	}
}
