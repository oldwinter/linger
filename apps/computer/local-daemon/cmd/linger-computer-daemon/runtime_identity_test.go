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
		ExecutableOverride:       "~/.lingerx/tools/agy-locked",
		ExecutableOverrideSource: "env",
	}}, 7)
	if len(observations) != 1 {
		t.Fatalf("observations count = %d, want 1", len(observations))
	}
	text := string(observations[0].RuntimeDiagnostics)
	for _, forbidden := range []string{"account_email", "executable_override", "executable_override_source", "account-a@example.com", "agy-locked"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("runtimeObservations leaked %q: %s", forbidden, text)
		}
	}
}
