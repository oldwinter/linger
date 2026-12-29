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
			name: "round-trip safe suffixed IDs across dot-chopping, all-letter, and _21 cases pass verbatim",
			input: []string{
				strings.Repeat("a", 64),
				strings.Repeat("a", 21) + "_2",
				strings.Repeat("a", 20) + "_10",
				"s" + strings.Repeat("a", 60) + "1.x",
				"s" + strings.Repeat("a", 20) + "_2",
				"s" + strings.Repeat("a", 59) + "1._2",
				"s" + strings.Repeat("a", 59) + "1._9",
				"s" + strings.Repeat("a", 19) + "_10",
				"s" + strings.Repeat("a", 19) + "_21",
			},
			want: []string{
				strings.Repeat("a", 64),
				strings.Repeat("a", 21) + "_2",
				strings.Repeat("a", 20) + "_10",
				"s" + strings.Repeat("a", 60) + "1.x",
				"s" + strings.Repeat("a", 20) + "_2",
				"s" + strings.Repeat("a", 59) + "1._2",
				"s" + strings.Repeat("a", 59) + "1._9",
				"s" + strings.Repeat("a", 19) + "_10",
				"s" + strings.Repeat("a", 19) + "_21",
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
	prefix21 := strings.Repeat("a", 21)
	prefix20 := strings.Repeat("a", 20)
	dotPrefix62 := "s." + strings.Repeat("a", 60)

	used := make(map[string]struct{})
	got := make([]string, 0, 11)
	for range 11 {
		id := allocateUniqueMcpServerID(long64, used)
		if len(id) > maxMcpServerIDRunes || !mcpSafeServerIDRegex.MatchString(id) || SanitizeMcpServerID(id) != id {
			t.Fatalf("allocated non-round-trip-safe server_id %q (len=%d)", id, len(id))
		}
		got = append(got, id)
	}
	want := []string{
		long64,
		prefix21 + "_2",
		prefix21 + "_3",
		prefix21 + "_4",
		prefix21 + "_5",
		prefix21 + "_6",
		prefix21 + "_7",
		prefix21 + "_8",
		prefix21 + "_9",
		prefix20 + "_10",
		prefix20 + "_11",
	}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("allocated 64-char IDs = %v, want %v", got, want)
	}

	// Shared 62-char dot-bearing prefix, dot-chopping 2x/12x, _21 suffix, and secret-prefix fallback.
	for _, tc := range []struct {
		name   string
		inputs []string
		want   []string
	}{
		{
			name:   "shared dot prefix then literal _2",
			inputs: []string{dotPrefix62 + "bb", dotPrefix62 + "bb", dotPrefix62 + "_2"},
			want:   []string{dotPrefix62 + "bb", dotPrefix62 + "_2", dotPrefix62 + "_3"},
		},
		{
			name:   "literal _2 then shared dot prefix",
			inputs: []string{dotPrefix62 + "_2", dotPrefix62 + "bb", dotPrefix62 + "bb"},
			want:   []string{dotPrefix62 + "_2", dotPrefix62 + "bb", dotPrefix62 + "_3"},
		},
		{
			name:   "64-char dot-chopping 2x falls back to 23-char short prefix",
			inputs: []string{"s" + strings.Repeat("a", 60) + "1.x", "s" + strings.Repeat("a", 60) + "1.x"},
			want:   []string{"s" + strings.Repeat("a", 60) + "1.x", "s" + strings.Repeat("a", 20) + "_2"},
		},
		{
			name: "64-char dot-chopping 12x keeps dot for _2.._9 and falls back to 23-char for _10.._12",
			inputs: func() []string {
				in := make([]string, 12)
				for i := range in {
					in[i] = "s" + strings.Repeat("a", 59) + "1.xy"
				}
				return in
			}(),
			want: []string{
				"s" + strings.Repeat("a", 59) + "1.xy",
				"s" + strings.Repeat("a", 59) + "1._2",
				"s" + strings.Repeat("a", 59) + "1._3",
				"s" + strings.Repeat("a", 59) + "1._4",
				"s" + strings.Repeat("a", 59) + "1._5",
				"s" + strings.Repeat("a", 59) + "1._6",
				"s" + strings.Repeat("a", 59) + "1._7",
				"s" + strings.Repeat("a", 59) + "1._8",
				"s" + strings.Repeat("a", 59) + "1._9",
				"s" + strings.Repeat("a", 19) + "_10",
				"s" + strings.Repeat("a", 19) + "_11",
				"s" + strings.Repeat("a", 19) + "_12",
			},
		},
		{
			name:   "secret prefix sk-12345 falls back to mcp_server_2",
			inputs: []string{"sk-12345", "sk-12345"},
			want:   []string{"sk-12345", "mcp_server_2"},
		},
		{
			name:   "short truncation keyword falls back to mcp_server_2",
			inputs: []string{strings.Repeat("a", 14) + "_secretive", strings.Repeat("a", 14) + "_secretive"},
			want:   []string{strings.Repeat("a", 14) + "_secretive", "mcp_server_2"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u := make(map[string]struct{}, len(tc.inputs))
			out := make([]string, 0, len(tc.inputs))
			for _, in := range tc.inputs {
				id := allocateUniqueMcpServerID(in, u)
				if SanitizeMcpServerID(id) != id {
					t.Fatalf("allocated %q failed idempotent SanitizeMcpServerID", id)
				}
				out = append(out, id)
			}
			if strings.Join(out, ",") != strings.Join(tc.want, ",") {
				t.Fatalf("got %v, want %v", out, tc.want)
			}
			// Every allocated list must also pass ValidateAndNormalizeMcpDiagnosis verbatim.
			srvs := make([]McpServerDiagnosis, 0, len(out))
			for _, id := range out {
				srvs = append(srvs, McpServerDiagnosis{
					ServerID:    id,
					DisplayName: id,
					Reason:      McpFailureReasonTimeout,
					Retryable:   true,
				})
			}
			diag, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
				Status:    McpDiagnosisStatusDegraded,
				Servers:   srvs,
				Retryable: true,
			})
			if err != nil {
				t.Fatalf("ValidateAndNormalizeMcpDiagnosis rejected allocated IDs %v: %v", out, err)
			}
			gotPersisted := assertValidUniqueTeamHubDiagnosisIDs(t, diag.Servers)
			if strings.Join(gotPersisted, ",") != strings.Join(out, ",") {
				t.Fatalf("TeamHub rewrote allocated IDs: got %v, want %v", gotPersisted, out)
			}
		})
	}

	// 20-server case forcing _21 suffix must round-trip verbatim through ValidateAndNormalizeMcpDiagnosis.
	u21 := make(map[string]struct{}, maxMcpDiagnosisServers)
	inputs21 := make([]string, 0, maxMcpDiagnosisServers)
	for n := 10; n <= 20; n++ {
		inputs21 = append(inputs21, fmt.Sprintf("s%s_%d", strings.Repeat("a", 19), n))
	}
	for n := 3; n <= 9; n++ {
		inputs21 = append(inputs21, fmt.Sprintf("s%s._%d", strings.Repeat("a", 60), n))
	}
	inputs21 = append(inputs21, "s"+strings.Repeat("a", 60)+"._2", "s"+strings.Repeat("a", 60)+"._2")
	out21 := make([]string, 0, len(inputs21))
	for _, in := range inputs21 {
		out21 = append(out21, allocateUniqueMcpServerID(in, u21))
	}
	wantLast21 := "s" + strings.Repeat("a", 19) + "_21"
	if out21[len(out21)-1] != wantLast21 {
		t.Fatalf("20-server _21 last ID = %q, want %q", out21[len(out21)-1], wantLast21)
	}
	srvs21 := make([]McpServerDiagnosis, 0, len(out21))
	for _, id := range out21 {
		srvs21 = append(srvs21, McpServerDiagnosis{
			ServerID:    id,
			DisplayName: id,
			Reason:      McpFailureReasonTimeout,
			Retryable:   true,
		})
	}
	diag21, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
		Status:    McpDiagnosisStatusDegraded,
		Servers:   srvs21,
		Retryable: true,
	})
	if err != nil {
		t.Fatalf("20-server _21 validation error: %v", err)
	}
	got21 := assertValidUniqueTeamHubDiagnosisIDs(t, diag21.Servers)
	if strings.Join(got21, ",") != strings.Join(out21, ",") {
		t.Fatalf("20-server _21 round-trip mismatch: got %v, want %v", got21, out21)
	}

	// Raw opaque secrets ending with _<digits> must be redacted fail-closed in
	// BOTH server_id and display_name.
	opaqueSecrets := []string{
		"abcdefghijklmnopqrstuv_2",
		"abcdefghijklmnopqrst_1234",
		"abcdefghijklmnopqrstuvwxyz_99",
		"aB3dE6fG9hI2jK5lM8nO1pQ4_2",
		"tokenvaluewithdigitsonly_99",
	}
	for _, secret := range opaqueSecrets {
		diag, err := ValidateAndNormalizeMcpDiagnosis(&McpDiagnosis{
			Status: McpDiagnosisStatusDegraded,
			Servers: []McpServerDiagnosis{
				{
					ServerID:    secret,
					DisplayName: secret,
					Reason:      McpFailureReasonStartFailed,
					Retryable:   true,
				},
			},
			Retryable: true,
		})
		if err != nil {
			t.Fatalf("ValidateAndNormalizeMcpDiagnosis(%q) unexpected error: %v", secret, err)
		}
		if diag.Servers[0].ServerID != defaultSafeMcpServerID {
			t.Fatalf("ServerID(%q) = %q, want %q", secret, diag.Servers[0].ServerID, defaultSafeMcpServerID)
		}
		if diag.Servers[0].DisplayName != defaultSafeMcpDisplayName {
			t.Fatalf("DisplayName(%q) = %q, want %q", secret, diag.Servers[0].DisplayName, defaultSafeMcpDisplayName)
		}
	}
}
