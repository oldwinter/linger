package agentruntimestate

import (
	"encoding/json"
	"fmt"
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

func assertValidUniqueTeamHubDiagnosisIDs(t *testing.T, servers []McpServerDiagnosis) []string {
	t.Helper()
	ids := make([]string, 0, len(servers))
	seen := make(map[string]struct{}, len(servers))
	for _, srv := range servers {
		if len(srv.ServerID) > maxMcpServerIDRunes {
			t.Fatalf("server_id %q exceeds max len %d (got %d)", srv.ServerID, maxMcpServerIDRunes, len(srv.ServerID))
		}
		if !mcpSafeServerIDRegex.MatchString(srv.ServerID) {
			t.Fatalf("server_id %q violates mcpSafeServerIDRegex", srv.ServerID)
		}
		if SanitizeMcpServerID(srv.ServerID) != srv.ServerID {
			t.Fatalf("server_id %q failed idempotent SanitizeMcpServerID (got %q)", srv.ServerID, SanitizeMcpServerID(srv.ServerID))
		}
		if _, dup := seen[srv.ServerID]; dup {
			t.Fatalf("duplicate persisted server_id %q in %+v", srv.ServerID, servers)
		}
		seen[srv.ServerID] = struct{}{}
		ids = append(ids, srv.ServerID)
	}
	return ids
}

func TestValidateAndNormalizeMcpDiagnosisCollisionParityAndLongSuffixRoundTrip(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name  string
		input []string
		want  []string
	}{
		{
			name:  "two unsafe names followed by literal mcp_server_2",
			input: []string{"https://a.invalid", "https://b.invalid", "mcp_server_2"},
			want:  []string{"mcp_server", "mcp_server_2", "mcp_server_2_2"},
		},
		{
			name:  "literal mcp_server_2 followed by two unsafe names",
			input: []string{"mcp_server_2", "https://a.invalid", "https://b.invalid"},
			want:  []string{"mcp_server_2", "mcp_server", "mcp_server_3"},
		},
		{
			name:  "idempotent acceptance of mcpproxy and runtime-status dedup output",
			input: []string{"mcp_server", "mcp_server_2", "mcp_server_2_2"},
			want:  []string{"mcp_server", "mcp_server_2", "mcp_server_2_2"},
		},
		{
			name: "64-char suffixed IDs across digit boundary round-trip without mcp_server rewrite",
			input: []string{
				strings.Repeat("a", 64),
				strings.Repeat("a", 62) + "_2",
				strings.Repeat("a", 62) + "_9",
				strings.Repeat("a", 61) + "_10",
				strings.Repeat("a", 61) + "_11",
			},
			want: []string{
				strings.Repeat("a", 64),
				strings.Repeat("a", 62) + "_2",
				strings.Repeat("a", 62) + "_9",
				strings.Repeat("a", 61) + "_10",
				strings.Repeat("a", 61) + "_11",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			servers := make([]McpServerDiagnosis, 0, len(tc.input))
			for _, id := range tc.input {
				servers = append(servers, McpServerDiagnosis{
					ServerID:    id,
					DisplayName: id,
					Reason:      McpFailureReasonTimeout,
					Retryable:   true,
				})
			}
			diag, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
				Status:    McpDiagnosisStatusDegraded,
				Servers:   servers,
				Retryable: true,
			})
			if err != nil {
				t.Fatalf("ValidateAndNormalizeMcpDiagnosis error: %v", err)
			}
			got := assertValidUniqueTeamHubDiagnosisIDs(t, diag.Servers)
			if strings.Join(got, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("got IDs %v, want %v", got, tc.want)
			}
		})
	}

	// Duplicate explicit literal mcp_server_2 must still be rejected.
	if _, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status: McpDiagnosisStatusDegraded,
		Servers: []McpServerDiagnosis{
			{ServerID: "mcp_server_2", DisplayName: "One", Reason: McpFailureReasonTimeout, Retryable: true},
			{ServerID: "mcp_server_2", DisplayName: "Two", Reason: McpFailureReasonStartFailed, Retryable: true},
		},
		Retryable: true,
	}); err == nil {
		t.Fatal("expected duplicate explicit mcp_server_2 to fail validation")
	}
}

func TestValidateAndNormalizeMcpDiagnosisServerBoundAndRetryableParity(t *testing.T) {
	t.Parallel()

	nonRetryable20 := make([]McpServerDiagnosis, 0, maxMcpDiagnosisServers)
	for i := 1; i <= maxMcpDiagnosisServers; i++ {
		nonRetryable20 = append(nonRetryable20, McpServerDiagnosis{
			ServerID:    fmt.Sprintf("s%02d", i),
			DisplayName: fmt.Sprintf("S%02d", i),
			Reason:      McpFailureReasonPolicyBlocked,
			Retryable:   true,
		})
	}
	diagFalse, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status:    McpDiagnosisStatusDegraded,
		Servers:   nonRetryable20,
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("20 non-retryable servers unexpected error: %v", err)
	}
	if diagFalse.Retryable {
		t.Fatalf("expected Retryable=false when all 20 servers are policy_blocked")
	}

	mixed20 := append([]McpServerDiagnosis(nil), nonRetryable20...)
	mixed20[19] = McpServerDiagnosis{
		ServerID:    "s20",
		DisplayName: "S20",
		Reason:      McpFailureReasonTimeout,
		Retryable:   true,
	}
	diagTrue, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status:    McpDiagnosisStatusDegraded,
		Servers:   mixed20,
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("20 servers with retryable #20 unexpected error: %v", err)
	}
	if !diagTrue.Retryable {
		t.Fatalf("expected Retryable=true when server #20 is retryable")
	}

	tooMany := append(append([]McpServerDiagnosis(nil), nonRetryable20...), McpServerDiagnosis{
		ServerID:    "s21",
		DisplayName: "S21",
		Reason:      McpFailureReasonTimeout,
		Retryable:   true,
	})
	if _, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status:    McpDiagnosisStatusDegraded,
		Servers:   tooMany,
		Retryable: true,
	}); err == nil {
		t.Fatal("expected >20 servers to fail validation")
	}
}

func TestAllocateUniqueMcpServerIDTruncationAndOpaqueSecretSuffixGuard(t *testing.T) {
	t.Parallel()

	long64 := strings.Repeat("a", 64)
	prefix62 := strings.Repeat("a", 62)
	prefix61 := strings.Repeat("a", 61)

	used := make(map[string]struct{})
	got := make([]string, 0, 11)
	for range 11 {
		id := allocateUniqueMcpServerID(long64, used)
		if len(id) > maxMcpServerIDRunes || !mcpSafeServerIDRegex.MatchString(id) {
			t.Fatalf("allocated invalid server_id %q (len=%d)", id, len(id))
		}
		got = append(got, id)
	}
	want := []string{
		long64,
		prefix62 + "_2",
		prefix62 + "_3",
		prefix62 + "_4",
		prefix62 + "_5",
		prefix62 + "_6",
		prefix62 + "_7",
		prefix62 + "_8",
		prefix62 + "_9",
		prefix61 + "_10",
		prefix61 + "_11",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("allocated 64-char IDs = %v, want %v", got, want)
	}

	// Shared 62-char prefix colliding with literal a*62+"_2" in both orders.
	for _, tc := range []struct {
		name   string
		inputs []string
		want   []string
	}{
		{
			name:   "shared prefix then literal _2",
			inputs: []string{prefix62 + "bb", prefix62 + "bb", prefix62 + "_2"},
			want:   []string{prefix62 + "bb", prefix62 + "_2", prefix62 + "_3"},
		},
		{
			name:   "literal _2 then shared prefix",
			inputs: []string{prefix62 + "_2", prefix62 + "bb", prefix62 + "bb"},
			want:   []string{prefix62 + "_2", prefix62 + "bb", prefix62 + "_3"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u := make(map[string]struct{}, len(tc.inputs))
			out := make([]string, 0, len(tc.inputs))
			for _, in := range tc.inputs {
				out = append(out, allocateUniqueMcpServerID(in, u))
			}
			if strings.Join(out, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("got %v, want %v", out, tc.want)
			}
		})
	}

	// Opaque secrets ending with _2 must remain blocked fail-closed.
	if got := SanitizeMcpServerID("aB3dE6fG9hI2jK5lM8nO1pQ4_2"); got != defaultSafeMcpServerID {
		t.Fatalf("SanitizeMcpServerID(opaque_secret_2) = %q, want %q", got, defaultSafeMcpServerID)
	}
}
