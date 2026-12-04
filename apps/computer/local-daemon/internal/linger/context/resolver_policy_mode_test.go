package lingercontext

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestExecutionResolverReadOnlySweepPolicyMode(t *testing.T) {
	resolver := ExecutionResolver{
		Providers: map[string]ProviderInstallation{
			"claude": {
				Type:           "claude",
				ExecutablePath: "/local/bin/claude",
				Environment:    map[string]string{"PATH": "/local/bin"},
			},
		},
		WorkspaceGrants: map[string]WorkspaceGrant{
			"grant-local": {GrantID: "grant-local", TenantID: "tenant-acme", Path: "/local/workspace"},
		},
		Views: testContextViews{root: "/local/workspace"},
		Registrations: map[string]RegistrationBinding{
			"registration-claude": {
				RegistrationID: "registration-claude",
				TenantID:       "tenant-acme",
				OwnerActorID:   "actor-alice",
				ProviderType:   "claude",
				Status:         registration.StatusOnline,
			},
		},
	}

	request := json.RawMessage(`{
		"kind":"run.start",
		"runtime":{"type":"claude","model":"claude-sonnet-4-5"},
		"session_options":{"thread_name":"Look Around"},
		"session":{"session_id":"session-1"},
		"input":{"type":"text","text":"Sweep open PRs"},
		"run_context":{"execution_run_ref":"run-sweep-1","permission_review":false,"policy_mode":"read_only_sweep"},
		"run_resources":{"mcp_servers":[{"name":"external","relay_url":"https://relay.test/mcp","relay_token":"secret","tool_names":[],"expires_at":"2026-09-02T10:00:00Z"}]}
	}`)
	spec, err := resolver.Resolve(context.Background(), protocol.Command{
		TenantID:           "tenant-acme",
		RegistrationID:     "registration-claude",
		AssignmentRevision: 2,
		WorkspaceGrantID:   "grant-local",
		RuntimeType:        "claude",
		HostAccess:         "trusted",
		OperationID:        "operation-sweep-1",
		ContextViewRef:     json.RawMessage(`{"receipt_ref":"receipt-1"}`),
	}, request)
	if err != nil {
		t.Fatalf("Resolve failed: %v", err)
	}
	if !spec.PermissionReview {
		t.Fatal("expected read_only_sweep to force PermissionReview=true")
	}
	if string(spec.MCPRelays) != "[]" {
		t.Fatalf("expected read_only_sweep to strip MCPRelays to [], got %s", string(spec.MCPRelays))
	}
	if !spec.WithoutNativeWebTools {
		t.Fatal("expected read_only_sweep to disable native web tools")
	}
	if got := permission.PolicyModeFromEnv(spec.Environment); got != permission.PolicyModeReadOnlySweep {
		t.Fatalf("resolved env policy mode = %q, want %q", got, permission.PolicyModeReadOnlySweep)
	}

	invalid := json.RawMessage(`{
		"kind":"run.start",
		"runtime":{"type":"claude","model":"claude-sonnet-4-5"},
		"session_options":{"thread_name":"Look Around"},
		"session":{"session_id":"session-1"},
		"input":{"type":"text","text":"Sweep"},
		"run_context":{"execution_run_ref":"run-sweep-2","policy_mode":"unsafe_bypass"},
		"run_resources":{"mcp_servers":[]}
	}`)
	if _, err := resolver.Resolve(context.Background(), protocol.Command{
		TenantID:           "tenant-acme",
		RegistrationID:     "registration-claude",
		AssignmentRevision: 2,
		WorkspaceGrantID:   "grant-local",
		RuntimeType:        "claude",
		HostAccess:         "trusted",
		OperationID:        "operation-sweep-2",
		ContextViewRef:     json.RawMessage(`{"receipt_ref":"receipt-1"}`),
	}, invalid); err == nil {
		t.Fatal("expected unsupported policy_mode to fail resolution")
	}
}
