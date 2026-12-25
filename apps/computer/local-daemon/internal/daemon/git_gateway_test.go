package daemon

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/gitgateway"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestGitGatewayServiceLifecycleAndFailClosedDefault(t *testing.T) {
	svc := NewGitGatewayService(GitGatewayServiceOptions{
		Tokens: gitgateway.NewStaticPATSource("github_pat_unit_test_1234567890"),
	})
	defer svc.Close()

	if repos := svc.AllowedRepos(); len(repos) != 0 {
		t.Fatalf("disabled service must report empty AllowedRepos, got %v", repos)
	}
	if binding, err := svc.BindOperation("op-1", "agent-1", false); err != nil || binding != nil {
		t.Fatalf("disabled service BindOperation = (%v, %v), want (nil, nil)", binding, err)
	}

	svc.UpdatePolicy(gitgateway.Policy{
		Enabled:      true,
		AllowedRepos: []string{"oldwinter/linger"},
	})
	repos := svc.AllowedRepos()
	if len(repos) != 1 || repos[0] != "oldwinter/linger" {
		t.Fatalf("AllowedRepos = %v, want [oldwinter/linger]", repos)
	}

	binding, err := svc.BindOperation("op-2", "agent-1", true)
	if err != nil || binding == nil {
		t.Fatalf("enabled BindOperation = (%v, %v)", binding, err)
	}
	if !strings.HasPrefix(binding.GitBaseURL, "http://127.0.0.1:") || !strings.HasPrefix(binding.CapabilityToken, "lx_gitcap_") || !binding.ReadOnlySweep {
		t.Fatalf("unexpected binding: %+v", binding)
	}
	binding.Release()

	svc.Close()
	if binding2, err := svc.BindOperation("op-3", "agent-1", false); err != nil || binding2 != nil {
		t.Fatalf("closed service BindOperation = (%v, %v), want (nil, nil)", binding2, err)
	}
}

func TestFilterGatewayDiagnosticsGatesSandboxPassport(t *testing.T) {
	passport := sandbox.BuildPassport(sandbox.Capabilities{Available: true, Backend: sandbox.BackendSeatbelt}, nil, false, []string{"oldwinter/linger"})
	diags := []provider.RuntimeDiagnostic{{
		Type:   "codex",
		Status: "ready",
		Health: &provider.RuntimeHealth{
			Overall:         provider.HealthStateHealthy,
			Trigger:         provider.HealthTriggerStartup,
			SandboxPassport: &passport,
		},
	}}
	raw, err := json.Marshal(diags)
	if err != nil {
		t.Fatal(err)
	}

	// When runtime_health is allowed but sandbox_passport is NOT negotiated,
	// sandbox_passport must be stripped while preserving health.
	stripped, changed := filterGatewayDiagnosticsJSON(raw, true, true, true, true, true, true, false)
	if !changed {
		t.Fatal("expected sandbox_passport to be stripped when feature not negotiated")
	}
	if strings.Contains(string(stripped), "sandbox_passport") {
		t.Fatalf("sandbox_passport remained after stripping: %s", stripped)
	}
	if !strings.Contains(string(stripped), `"overall_state"`) {
		t.Fatalf("health was unexpectedly removed: %s", stripped)
	}

	// When sandbox_passport IS negotiated, it must be preserved intact.
	kept, changed2 := filterGatewayDiagnosticsJSON(raw, true, true, true, true, true, true, true)
	if changed2 {
		t.Fatal("expected diagnostics unchanged when sandbox_passport negotiated")
	}
	if !strings.Contains(string(kept), `"sandbox_passport"`) {
		t.Fatalf("sandbox_passport missing when negotiated: %s", kept)
	}
}
