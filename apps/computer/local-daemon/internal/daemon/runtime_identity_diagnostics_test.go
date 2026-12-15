package daemon

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestFilterGatewayDiagnosticsGatesRuntimeIdentityDiagnostics(t *testing.T) {
	diagnostics := []provider.RuntimeDiagnostic{
		{
			Type:                     "antigravity",
			Status:                   "ready",
			Protocol:                 "acp",
			Version:                  "1.5.16",
			CheckedAt:                time.Date(2026, 12, 15, 4, 9, 15, 0, time.UTC),
			AccountEmail:             "oldwinter9@gmail.com",
			ExecutableOverride:       "~/.lingerx/tools/agy-locked",
			ExecutableOverrideSource: "env",
		},
	}
	rawInput, err := provider.DiagnosticsJSON(diagnostics)
	if err != nil {
		t.Fatal(err)
	}

	rawBeforeWelcome, changed := filterGatewayDiagnosticsJSON(rawInput, true, true, true, false)
	if !changed {
		t.Fatal("expected filterGatewayDiagnosticsJSON to report changed=true when runtimeIdentityDiagnostics is false")
	}
	beforeText := string(rawBeforeWelcome)
	for _, forbidden := range []string{"account_email", "executable_override", "executable_override_source", "oldwinter9@gmail.com", "agy-locked"} {
		if strings.Contains(beforeText, forbidden) {
			t.Fatalf("diagnostics before welcome leaked %q: %s", forbidden, beforeText)
		}
	}

	rawAfterWelcome, changedAfter := filterGatewayDiagnosticsJSON(rawInput, true, true, true, true)
	if changedAfter {
		t.Fatal("expected filterGatewayDiagnosticsJSON to leave diagnostics unchanged when all features are enabled")
	}
	afterText := string(rawAfterWelcome)
	for _, want := range []string{
		`"account_email":"oldwinter9@gmail.com"`,
		`"executable_override":"~/.lingerx/tools/agy-locked"`,
		`"executable_override_source":"env"`,
	} {
		if !strings.Contains(afterText, want) {
			t.Fatalf("diagnostics after welcome missing %q: %s", want, afterText)
		}
	}
}

func TestAntigravityInventoryChangedDetectsAccountSwitch(t *testing.T) {
	previous, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		AccountEmail: "oldwinter102@gmail.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	switched, err := provider.DiagnosticsJSON([]provider.RuntimeDiagnostic{{
		Type:         "antigravity",
		Status:       "ready",
		AccountEmail: "oldwinter9@gmail.com",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if !antigravityInventoryChanged(previous, switched) {
		t.Fatal("expected account email switch to trigger inventory change republish")
	}
	if antigravityInventoryChanged(switched, switched) {
		t.Fatal("identical diagnostics must not trigger spurious inventory change")
	}
}

func TestTerminalPayloadForWithQuotaCarriesIdentityOverrideAndDowngradesForOldGateway(t *testing.T) {
	resetsAt := time.Date(2026, 12, 20, 1, 10, 23, 0, time.UTC)
	spec := provider.OperationSpec{
		Provider:                 "antigravity",
		OperationKind:            "run.start",
		AccountEmail:             "oldwinter102@gmail.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}
	result := provider.Result{
		Status:                   "failed",
		FailureCode:              "rate_limited",
		Error:                    "429 quota exceeded; access_token=ya29.secret refresh_token=1//secret",
		PublicDetail:             provider.FormatQuotaWaitReason("antigravity", resetsAt),
		AccountEmail:             "oldwinter9@gmail.com",
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
		CooldownBlocked:          true,
		QuotaLimit: &provider.QuotaLimitEvent{
			Runtime:         "antigravity",
			AccountEmail:    "oldwinter9@gmail.com",
			ResetsAt:        resetsAt,
			ParsedResetTime: true,
		},
	}

	raw := terminalPayloadForWithQuota(spec, result, true, true, usageProviderFeatures{})
	text := string(raw)
	for _, forbidden := range []string{"ya29.secret", "1//secret", "refresh_token", "access_token", "oldwinter102@gmail.com"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("failure payload leaked %q: %s", forbidden, text)
		}
	}

	var decoded struct {
		Failure struct {
			Code                     string `json:"code"`
			RuntimeType              string `json:"runtime_type"`
			AccountEmail             string `json:"account_email"`
			QuotaResetsAt            string `json:"quota_resets_at"`
			ExecutableOverride       string `json:"executable_override"`
			ExecutableOverrideSource string `json:"executable_override_source"`
		} `json:"failure"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if decoded.Failure.Code != "rate_limited" ||
		decoded.Failure.RuntimeType != "antigravity" ||
		decoded.Failure.AccountEmail != "oldwinter9@gmail.com" ||
		decoded.Failure.QuotaResetsAt != "2026-12-20T01:10:23Z" ||
		decoded.Failure.ExecutableOverride != "~/.lingerx/tools/agy-locked" ||
		decoded.Failure.ExecutableOverrideSource != "env" {
		t.Fatalf("unexpected decoded failure: %+v", decoded.Failure)
	}

	event := protocol.Event{
		Type:    protocol.EventOperationFailed,
		Payload: raw,
	}

	// Older Agent Services without runtime_identity_diagnostics must receive the downgraded payload.
	downgraded := downgradeUnsupportedFailurePayload(event, failurePayloadFeatures{
		byokAuthenticationFailed:   true,
		runtimeFailureDetail:       true,
		quotaLimitMetadata:         true,
		runtimeIdentityDiagnostics: false,
	})
	downgradedText := string(downgraded.Payload)
	for _, stripped := range []string{"account_email", "executable_override", "executable_override_source"} {
		if strings.Contains(downgradedText, stripped) {
			t.Fatalf("downgraded failure payload still contained %q: %s", stripped, downgradedText)
		}
	}
	if !strings.Contains(downgradedText, `"quota_resets_at":"2026-12-20T01:10:23Z"`) {
		t.Fatalf("downgraded failure payload unexpectedly dropped quota_resets_at: %s", downgradedText)
	}

	// Newer Agent Services advertising runtime_identity_diagnostics keep the fields intact.
	preserved := string(downgradeUnsupportedFailurePayload(event, failurePayloadFeatures{
		byokAuthenticationFailed:   true,
		runtimeFailureDetail:       true,
		quotaLimitMetadata:         true,
		runtimeIdentityDiagnostics: true,
	}).Payload)
	for _, kept := range []string{
		`"account_email":"oldwinter9@gmail.com"`,
		`"executable_override":"~/.lingerx/tools/agy-locked"`,
		`"executable_override_source":"env"`,
	} {
		if !strings.Contains(preserved, kept) {
			t.Fatalf("supported failure payload dropped %q: %s", kept, preserved)
		}
	}
}
