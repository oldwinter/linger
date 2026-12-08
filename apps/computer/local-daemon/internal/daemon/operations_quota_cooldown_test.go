package daemon

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestTerminalPayloadForWithQuotaIncludesRateLimitedAndResetsAt(t *testing.T) {
	resetsAt := time.Date(2026, 12, 13, 5, 50, 22, 0, time.UTC)
	spec := provider.OperationSpec{Provider: "antigravity", OperationKind: "run.start"}
	result := provider.Result{
		Status:          "failed",
		FailureCode:     "rate_limited",
		Error:           provider.FormatQuotaWaitReason("antigravity", resetsAt),
		PublicDetail:    provider.FormatQuotaWaitReason("antigravity", resetsAt),
		CooldownBlocked: true,
		QuotaLimit: &provider.QuotaLimitEvent{
			Runtime:         "antigravity",
			ResetsAt:        resetsAt,
			ParsedResetTime: true,
		},
	}
	raw := terminalPayloadForWithQuota(spec, result, true, true, usageProviderFeatures{})
	var decoded struct {
		Code    string `json:"code"`
		Failure struct {
			Code          string `json:"code"`
			RuntimeType   string `json:"runtime_type"`
			Detail        string `json:"detail"`
			QuotaResetsAt string `json:"quota_resets_at"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if decoded.Code != "RUNTIME_EXECUTION_FAILED" {
		t.Fatalf("code = %q, want RUNTIME_EXECUTION_FAILED", decoded.Code)
	}
	if decoded.Failure.Code != "rate_limited" {
		t.Fatalf("failure.code = %q, want rate_limited", decoded.Failure.Code)
	}
	if decoded.Failure.RuntimeType != "antigravity" {
		t.Fatalf("failure.runtime_type = %q, want antigravity", decoded.Failure.RuntimeType)
	}
	if decoded.Failure.QuotaResetsAt != "2026-12-13T05:50:22Z" {
		t.Fatalf("failure.quota_resets_at = %q, want 2026-12-13T05:50:22Z", decoded.Failure.QuotaResetsAt)
	}
	if decoded.Failure.Detail == "" {
		t.Fatalf("expected non-empty failure.detail")
	}
}
