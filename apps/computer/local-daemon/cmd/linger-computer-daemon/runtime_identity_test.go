package main

import (
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestRuntimeObservationsOmitsWelcomeGatedIdentityFields(t *testing.T) {
	computer := computerconfig.Config{
		Owners: []computerconfig.Owner{{
			TenantID:     "ten-1",
			OwnerActorID: "act-1",
		}},
	}
	observations := runtimeObservations(computer, []provider.RuntimeDiagnostic{{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		CheckedAt:                time.Date(2026, 12, 16, 0, 0, 0, 0, time.UTC),
		AccountEmail:             "account-a@example.com",
		AccountKeyHash:           "local-only-hash-a",
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}}, 7)
	if len(observations) != 1 {
		t.Fatalf("observations count = %d, want 1", len(observations))
	}
	text := string(observations[0].RuntimeDiagnostics)
	for _, forbidden := range []string{
		"account_email",
		"executable_override",
		"executable_override_source",
		"account-a@example.com",
		"agy-locked",
		"local-only-hash-a",
		"AccountKeyHash",
		"account_key_hash",
		"AccountIdentityKnown",
		"account_identity_known",
	} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("runtimeObservations leaked %q: %s", forbidden, text)
		}
	}
}

func TestProviderInstallationsPropagatesLocalAntigravityIdentityMetadata(t *testing.T) {
	diag := provider.RuntimeDiagnostic{
		Type:                     "antigravity",
		Status:                   "ready",
		Protocol:                 "acp",
		Version:                  "1.5.26",
		ExecutablePath:           "/usr/bin/agy-locked",
		AccountEmail:             "",
		AccountKeyHash:           "hash-email-less-b",
		AccountIdentityKnown:     true,
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}
	discovered := provider.DiscoveryResult{
		Diagnostics:   []provider.RuntimeDiagnostic{diag},
		Installations: map[string]provider.RuntimeDiagnostic{"antigravity": diag},
	}
	providers, _ := providerInstallations(discovered, map[string]string{}, t.TempDir())
	got := providers["antigravity"]
	if got.AccountEmail != "" || !got.AccountIdentityKnown || got.AccountKeyHash != "hash-email-less-b" {
		t.Fatalf("providerInstallations antigravity identity = (%q, known=%v, hash=%q), want empty email + known + hash-email-less-b",
			got.AccountEmail, got.AccountIdentityKnown, got.AccountKeyHash)
	}
	if gotHash := antigravityAccountKeyHashFromDiagnostics(discovered.Diagnostics); gotHash != "hash-email-less-b" {
		t.Fatalf("antigravityAccountKeyHashFromDiagnostics(ready) = %q, want hash-email-less-b", gotHash)
	}
	diag.Status = "authentication_required"
	if gotHash := antigravityAccountKeyHashFromDiagnostics([]provider.RuntimeDiagnostic{diag}); gotHash != "" {
		t.Fatalf("antigravityAccountKeyHashFromDiagnostics(auth_required) = %q, want empty", gotHash)
	}
}
