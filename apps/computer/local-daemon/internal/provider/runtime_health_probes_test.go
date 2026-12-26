package provider

import (
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

func TestEvaluateRunCommunicationAndSandboxProbesNeverFakeGreen(t *testing.T) {
	client := runcommunication.New(
		clicredential.RunTokenRequest{
			TenantID: "t1", AgentID: "a1", RunID: "r1",
			ContextKind: "room", ContextID: "room_1", PolicyMode: "default",
		},
		clicredential.IssuedRunToken{
			AccessToken:           "th_run_synthetic.probe",
			CommunicationGrant:    "grant_probe",
			CommunicationStandard: true,
			RunID:                 "r1", ContextKind: "room", ContextID: "room_1", PolicyMode: "default",
			ExpiresAt: time.Now().Add(time.Minute),
			Profile:   clicredential.Profile{TenantID: "t1", AgentID: "a1", URL: "http://127.0.0.1:1"},
		},
	)
	if client == nil {
		t.Fatal("expected runcommunication client")
	}

	// All 5 first-class runtimes report healthy only when grant + bridge are genuinely ready.
	for _, kind := range []string{"codex", "claude", "antigravity", "pi", "dsh"} {
		obs := EvaluateRunCommunicationProbe(kind, client, nil, false, true)
		if obs.State != HealthStateHealthy || obs.Evidence != "run_communication_ready_"+kind {
			t.Fatalf("%s healthy probe got %+v", kind, obs)
		}
		// ReadOnlySweep never claims healthy write communication.
		sweep := EvaluateRunCommunicationProbe(kind, client, nil, true, true)
		if sweep.State == HealthStateHealthy {
			t.Fatalf("%s ReadOnlySweep falsely reported healthy: %+v", kind, sweep)
		}
		// Missing grant fails honestly.
		noGrant := EvaluateRunCommunicationProbe(kind, nil, nil, false, true)
		if noGrant.State != HealthStateFailed {
			t.Fatalf("%s missing grant got %+v, want failed", kind, noGrant)
		}
		// Non-Codex runtimes with bridge not ready fail honestly.
		if kind != "codex" {
			noBridge := EvaluateRunCommunicationProbe(kind, client, nil, false, false)
			if noBridge.State != HealthStateFailed {
				t.Fatalf("%s unready bridge got %+v, want failed", kind, noBridge)
			}
		}
	}

	// Permission reviewer in read_only_sweep mode disables probe cleanly.
	sweepReviewer := &permission.Reviewer{Environment: permission.Environment{PolicyMode: permission.PolicyModeReadOnlySweep}}
	if obs := EvaluateRunCommunicationProbe("pi", client, &permission.Reviewer{}, false, true); obs.State == HealthStateHealthy {
		t.Fatal("incomplete reviewer cannot mount the bridge")
	}
	if obs := EvaluateRunCommunicationProbe("dsh", client, sweepReviewer, false, true); obs.State == HealthStateHealthy {
		t.Fatalf("read_only_sweep reviewer falsely reported healthy: %+v", obs)
	}

	// Sandbox probe strictly forbids fake-green when backend=none or enforced=false.
	if obs := EvaluateSandboxReadinessProbe("none", true, ""); obs.State == HealthStateHealthy {
		t.Fatalf("backend=none falsely reported healthy: %+v", obs)
	}
	if obs := EvaluateSandboxReadinessProbe("seatbelt", false, "nested_sandbox"); obs.State == HealthStateHealthy || obs.FailureReason != "nested_sandbox" {
		t.Fatalf("enforced=false falsely reported healthy: %+v", obs)
	}
	for _, backend := range []sandbox.Backend{
		sandbox.BackendSeatbelt,
		sandbox.BackendLandlock,
		sandbox.BackendBubblewrap,
		sandbox.BackendWindowsACLJob,
	} {
		obs := EvaluateSandboxReadinessProbe(string(backend), true, "")
		if obs.State != HealthStateHealthy || obs.Evidence != "sandbox_enforced_"+string(backend) {
			t.Fatalf("enforced %q got %+v", backend, obs)
		}
	}
	if obs := EvaluateSandboxReadinessProbe("bwrap", true, ""); obs.State == HealthStateHealthy {
		t.Fatalf("non-canonical backend alias falsely reported healthy: %+v", obs)
	}
}
