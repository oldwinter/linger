package mcpproxy

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestClassifyServerErrorAndClosedTemplateSanitization(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name          string
		serverID      string
		displayName   string
		err           error
		wantReason    string
		wantDetail    string
		wantRetryable bool
	}{
		{
			name:          "timeout via deadline exceeded",
			serverID:      "linear",
			displayName:   "Linear",
			err:           context.DeadlineExceeded,
			wantReason:    ReasonTimeout,
			wantDetail:    "MCP server timed out while starting",
			wantRetryable: true,
		},
		{
			name:          "credentials missing via 401",
			serverID:      "github",
			displayName:   "GitHub",
			err:           HTTPStatusError{Method: "initialize", StatusCode: http.StatusUnauthorized},
			wantReason:    ReasonCredentialsMissing,
			wantDetail:    "MCP server requires credentials",
			wantRetryable: true,
		},
		{
			name:          "policy blocked via 403",
			serverID:      "corp-db",
			displayName:   "Corp DB",
			err:           HTTPStatusError{Method: "tools/list", StatusCode: http.StatusForbidden},
			wantReason:    ReasonPolicyBlocked,
			wantDetail:    "MCP server is blocked by policy",
			wantRetryable: false,
		},
		{
			name:          "explicit policy error",
			serverID:      "internal",
			displayName:   "Internal",
			err:           ErrPolicyBlocked,
			wantReason:    ReasonPolicyBlocked,
			wantDetail:    "MCP server is blocked by policy",
			wantRetryable: false,
		},
		{
			name:          "generic start error strips all raw secrets and paths via closed template",
			serverID:      "github",
			displayName:   "GitHub",
			err:           errors.New("token ABC123SECRET api_key XYZ999 unprefixed aB3dE6fG9hI2jK5lM8nO1pQ4 /srv/private/key.pem /workspace/secret /mnt/data/cred.json C:\\Users\\alice\\secret"),
			wantReason:    ReasonStartFailed,
			wantDetail:    "MCP server failed to start",
			wantRetryable: true,
		},
	}

	forbidden := []string{
		"ABC123SECRET",
		"XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		"C:\\Users\\alice\\secret",
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			diag := ClassifyServerError(tc.serverID, tc.displayName, tc.err)
			if diag.Reason != tc.wantReason || diag.Retryable != tc.wantRetryable || diag.Detail != tc.wantDetail {
				t.Fatalf("ClassifyServerError() = %+v, want reason=%q detail=%q retryable=%v", diag, tc.wantReason, tc.wantDetail, tc.wantRetryable)
			}
			for _, secret := range forbidden {
				if strings.Contains(diag.Detail, secret) || strings.Contains(diag.ServerID, secret) || strings.Contains(diag.DisplayName, secret) {
					t.Fatalf("diagnosis leaked %q: %+v", secret, diag)
				}
			}
		})
	}
}

func TestClassifyServerErrorSanitizesUnsafeIdentifiers(t *testing.T) {
	t.Parallel()

	unsafeInputs := []string{
		"token ABC123SECRET",
		"api_key XYZ999",
		"aB3dE6fG9hI2jK5lM8nO1pQ4",
		"/srv/private/key.pem",
		"/workspace/secret",
		"/mnt/data/cred.json",
		`C:\Users\alice\secret`,
		"https://user:pass@mcp.example/v1",
	}

	for _, raw := range unsafeInputs {
		diag := ClassifyServerError(raw, raw, errors.New("boom: "+raw))
		if diag.ServerID != defaultSafeServerID {
			t.Fatalf("SanitizeServerID(%q) = %q, want %q", raw, diag.ServerID, defaultSafeServerID)
		}
		if diag.DisplayName != defaultSafeDisplayName {
			t.Fatalf("SanitizeDisplayName(%q) = %q, want %q", raw, diag.DisplayName, defaultSafeDisplayName)
		}
		if diag.Detail != "MCP server failed to start" {
			t.Fatalf("Detail(%q) = %q, want canonical template", raw, diag.Detail)
		}
		for _, leaked := range []string{"ABC123SECRET", "XYZ999", "aB3dE6fG9hI2jK5lM8nO1pQ4", "/srv/", "/workspace/", "/mnt/", `C:\Users`, "pass@"} {
			if strings.Contains(diag.ServerID, leaked) || strings.Contains(diag.DisplayName, leaked) || strings.Contains(diag.Detail, leaked) {
				t.Fatalf("leaked %q for raw %q: %+v", leaked, raw, diag)
			}
		}
	}
}

func TestSetDiagnoseReadinessHealthyAndDegraded(t *testing.T) {
	t.Parallel()

	emptySet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-empty", ExecutionLeaseID: "lease-0"})
	if err != nil {
		t.Fatal(err)
	}
	defer emptySet.Close()
	if emptySet.HasServers() {
		t.Fatal("empty set must report HasServers() == false")
	}

	healthySet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-healthy", ExecutionLeaseID: "lease-1"})
	if err != nil {
		t.Fatal(err)
	}
	defer healthySet.Close()
	if err := healthySet.AddLocal(LocalBinding{
		Name:      "linear",
		URL:       "http://127.0.0.1:9001/mcp",
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	if !healthySet.HasServers() {
		t.Fatal("healthy set with binding must report HasServers() == true")
	}
	healthy := healthySet.DiagnoseReadiness(context.Background())
	if healthy.Status != DiagnosisStatusHealthy || len(healthy.Servers) != 0 || healthy.Retryable {
		t.Fatalf("healthy diagnosis = %+v", healthy)
	}

	degradedSet, err := Open(context.Background(), nil, OperationIdentity{OperationID: "op-degraded", ExecutionLeaseID: "lease-2"})
	if err != nil {
		t.Fatal(err)
	}
	defer degradedSet.Close()
	if err := degradedSet.AddLocal(LocalBinding{
		Name:      "github",
		URL:       "http://127.0.0.1:9002/mcp",
		WaitReady: func(context.Context) error { return ErrCredentialsMissing },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	if err := degradedSet.AddLocal(LocalBinding{
		Name:      "linear",
		URL:       "http://127.0.0.1:9003/mcp",
		WaitReady: func(context.Context) error { return context.DeadlineExceeded },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	degraded := degradedSet.DiagnoseReadiness(context.Background())
	if degraded.Status != DiagnosisStatusDegraded || !degraded.Retryable || len(degraded.Servers) != 2 {
		t.Fatalf("degraded diagnosis = %+v", degraded)
	}
	if degraded.Servers[0].ServerID != "github" || degraded.Servers[0].Reason != ReasonCredentialsMissing {
		t.Fatalf("server[0] = %+v", degraded.Servers[0])
	}
	if degraded.Servers[1].ServerID != "linear" || degraded.Servers[1].Reason != ReasonTimeout {
		t.Fatalf("server[1] = %+v", degraded.Servers[1])
	}
}
