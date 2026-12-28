package agentruntimestate

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateAndNormalizeMcpDiagnosisClosedTemplateAndAllowlist(t *testing.T) {
	t.Parallel()

	diag, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status: McpDiagnosisStatusDegraded,
		Servers: []McpServerDiagnosis{
			{
				ServerID:    "github",
				DisplayName: "GitHub",
				Reason:      McpFailureReasonCredentialsMissing,
				Detail:      "token ABC123SECRET api_key XYZ999 unprefixed aB3dE6fG9hI2jK5lM8nO1pQ4 /srv/private/key.pem /workspace/secret /mnt/data/cred.json",
				Retryable:   true,
			},
			{
				ServerID:    "linear",
				DisplayName: "Linear",
				Reason:      McpFailureReasonTimeout,
				Detail:      `connect timed out at C:\Users\alice\secret`,
				Retryable:   true,
			},
			{
				ServerID:    "corp-db",
				DisplayName: "Corp DB",
				Reason:      McpFailureReasonPolicyBlocked,
				Detail:      "arbitrary stderr should never surface",
				Retryable:   true,
			},
		},
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("ValidateAndNormalizeMcpDiagnosis unexpected error: %v", err)
	}
	if diag.SettingsRoute != DefaultMcpSettingsRoute {
		t.Fatalf("SettingsRoute = %q, want %q", diag.SettingsRoute, DefaultMcpSettingsRoute)
	}
	if !diag.Retryable {
		t.Fatal("expected overall diagnosis to remain retryable when retryable servers exist")
	}
	if diag.Servers[0].Detail != "MCP server requires credentials" {
		t.Fatalf("github detail = %q, want closed template", diag.Servers[0].Detail)
	}
	if diag.Servers[1].Detail != "MCP server timed out while starting" {
		t.Fatalf("linear detail = %q, want closed template", diag.Servers[1].Detail)
	}
	if diag.Servers[2].Detail != "MCP server is blocked by policy" || diag.Servers[2].Retryable {
		t.Fatalf("policy_blocked server = %+v", diag.Servers[2])
	}

	encoded, err := json.Marshal(diag)
	if err != nil {
		t.Fatal(err)
	}
	for _, leaked := range []string{
		"ABC123SECRET",
		"XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		`C:\Users\alice\secret`,
		"arbitrary stderr",
	} {
		if strings.Contains(string(encoded), leaked) {
			t.Fatalf("normalized diagnosis leaked %q: %s", leaked, encoded)
		}
	}

	// Unsafe server IDs and display names fall back fail-closed with zero leaked substrings.
	unsafeDiag, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status: McpDiagnosisStatusDegraded,
		Servers: []McpServerDiagnosis{
			{
				ServerID:    "token ABC123SECRET",
				DisplayName: "/srv/private/key.pem",
				Reason:      McpFailureReasonStartFailed,
				Detail:      "api_key XYZ999 /mnt/data/cred.json",
				Retryable:   true,
			},
			{
				ServerID:    `/workspace/secret`,
				DisplayName: `C:\Users\alice\secret`,
				Reason:      McpFailureReasonTimeout,
				Detail:      "aB3dE6fG9hI2jK5lM8nO1pQ4",
				Retryable:   true,
			},
		},
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("unsafe identifier fallback unexpected error: %v", err)
	}
	unsafeBytes, _ := json.Marshal(unsafeDiag)
	for _, leaked := range []string{
		"ABC123SECRET",
		"XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		`C:\Users\alice\secret`,
	} {
		if strings.Contains(string(unsafeBytes), leaked) {
			t.Fatalf("unsafe identifier diagnosis leaked %q: %s", leaked, unsafeBytes)
		}
	}

	// Healthy diagnosis clears servers and retryable flag.
	healthy, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status:    McpDiagnosisStatusHealthy,
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("healthy diagnosis error: %v", err)
	}
	if healthy.Retryable || len(healthy.Servers) != 0 {
		t.Fatalf("healthy diagnosis = %+v, want retryable=false and empty servers", healthy)
	}
}

func TestValidateAndNormalizeMcpDiagnosisRejectsInvalidInputs(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name  string
		input *McpDiagnosis
	}{
		{
			name:  "invalid status",
			input: &McpDiagnosis{Status: "unknown"},
		},
		{
			name:  "degraded without servers",
			input: &McpDiagnosis{Status: McpDiagnosisStatusDegraded},
		},
		{
			name: "healthy with servers",
			input: &McpDiagnosis{
				Status: McpDiagnosisStatusHealthy,
				Servers: []McpServerDiagnosis{
					{ServerID: "s1", DisplayName: "S1", Reason: McpFailureReasonTimeout, Retryable: true},
				},
			},
		},
		{
			name: "invalid reason",
			input: &McpDiagnosis{
				Status: McpDiagnosisStatusDegraded,
				Servers: []McpServerDiagnosis{
					{ServerID: "s1", DisplayName: "S1", Reason: "invalid_reason", Retryable: true},
				},
			},
		},
		{
			name: "duplicate server id",
			input: &McpDiagnosis{
				Status: McpDiagnosisStatusDegraded,
				Servers: []McpServerDiagnosis{
					{ServerID: "dup", DisplayName: "One", Reason: McpFailureReasonTimeout, Retryable: true},
					{ServerID: "dup", DisplayName: "Two", Reason: McpFailureReasonStartFailed, Retryable: true},
				},
			},
		},
		{
			name: "unsafe external settings route",
			input: &McpDiagnosis{
				Status:        McpDiagnosisStatusDegraded,
				SettingsRoute: "https://evil.example/phish",
				Servers: []McpServerDiagnosis{
					{ServerID: "s1", DisplayName: "S1", Reason: McpFailureReasonStartFailed, Retryable: true},
				},
			},
		},
		{
			name: "traversal settings route",
			input: &McpDiagnosis{
				Status:        McpDiagnosisStatusDegraded,
				SettingsRoute: "/settings/../admin",
				Servers: []McpServerDiagnosis{
					{ServerID: "s1", DisplayName: "S1", Reason: McpFailureReasonStartFailed, Retryable: true},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ValidateAndNormalizeMcpDiagnosis(tc.input); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestPresentationStatusEventCarriesSanitizedMcpDiagnosis(t *testing.T) {
	t.Parallel()

	raw := json.RawMessage(`{
		"type":"status.changed",
		"status":"working",
		"mcp_diagnosis":{
			"status":"degraded",
			"retryable":true,
			"settings_route":"/settings/services#mcp",
			"servers":[{
				"server_id":"github",
				"display_name":"GitHub",
				"reason":"credentials_missing",
				"detail":"token ABC123SECRET api_key XYZ999 /srv/private/key.pem",
				"retryable":true
			}]
		}
	}`)
	event, err := normalizeOfferedPresentationEvent(raw)
	if err != nil {
		t.Fatalf("normalizeOfferedPresentationEvent error: %v", err)
	}
	for _, secret := range []string{"ABC123SECRET", "XYZ999", "/srv/private/key.pem"} {
		if strings.Contains(string(event.Payload), secret) {
			t.Fatalf("normalized payload leaked %q: %s", secret, event.Payload)
		}
	}
	if !strings.Contains(string(event.Payload), `"MCP server requires credentials"`) {
		t.Fatalf("normalized payload missing canonical detail: %s", event.Payload)
	}

	// Terminal failure also carries closed-template sanitized mcp_diagnosis.
	termRaw := json.RawMessage(`{
		"type":"failed",
		"failure":{
			"code":"execution_failed",
			"runtime_type":"codex",
			"mcp_diagnosis":{
				"status":"degraded",
				"retryable":true,
				"servers":[{
					"server_id":"linear",
					"display_name":"Linear",
					"reason":"timeout",
					"detail":"timed out reading /workspace/secret",
					"retryable":true
				}]
			}
		}
	}`)
	failure, err := terminalRuntimeFailure(termRaw)
	if err != nil {
		t.Fatalf("terminalRuntimeFailure error: %v", err)
	}
	if failure == nil || failure.McpDiagnosis == nil || len(failure.McpDiagnosis.Servers) != 1 {
		t.Fatalf("unexpected failure diagnosis: %+v", failure)
	}
	if failure.McpDiagnosis.Servers[0].Detail != "MCP server timed out while starting" {
		t.Fatalf("terminal failure detail = %q, want canonical template", failure.McpDiagnosis.Servers[0].Detail)
	}
}
