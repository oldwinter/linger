package provider

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestRuntimeHealthRunsFiveOfflineProbes(t *testing.T) {
	t.Parallel()
	d := RuntimeDiagnostic{Type: "codex", Status: "ready", Models: []RuntimeModel{{ID: "model"}}}
	h := OfflineRuntimeHealth(t.Context(), d)
	if h.Model.State != HealthStateHealthy || h.Model.Evidence != "catalog_available" {
		t.Fatalf("model probe: %#v", h.Model)
	}
	if h.Communication.State != HealthStateUnknown || h.Communication.FailureReason != "unknown" {
		t.Fatalf("communication probe inferred readiness: %#v", h.Communication)
	}
	if h.Execution.State != HealthStateUnknown || h.Execution.FailureReason != "unknown" {
		t.Fatalf("execution probe inferred success: %#v", h.Execution)
	}
	if h.Files.State != HealthStateHealthy || h.Permissions.State != HealthStateHealthy {
		t.Fatalf("local probes: %#v", h)
	}
	if h.Overall != HealthStateUnknown {
		t.Fatalf("overall state=%q, want unknown while channel and execution are unverified", h.Overall)
	}
}

func TestRuntimeHealthUnavailableAndCanceled(t *testing.T) {
	t.Parallel()
	d := RuntimeDiagnostic{Type: "codex", Status: "not_installed"}
	if got := OfflineRuntimeHealth(t.Context(), d); got.Model.State != HealthStateFailed || got.Model.FailureReason != "runtime_unavailable" {
		t.Fatalf("missing installation: %#v", got.Model)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got := OfflineRuntimeHealth(ctx, d); got.Files.State != HealthStateUnknown || got.Files.Evidence != "no_scratch_result" {
		t.Fatal("canceled probe reported a filesystem result")
	}
}

func TestAuthorizedExecutionDistinguishesNullAndZero(t *testing.T) {
	t.Parallel()
	pid := 42
	marker := true
	zero := 0
	healthy := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "real-op", Scope: "operation", Kind: "completed", Official: true,
		CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &marker,
	}})
	if healthy.State != HealthStateHealthy {
		t.Fatalf("zero exit code was not healthy: %#v", healthy)
	}
	missingExit := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "real-op", Scope: "operation", Kind: "completed", Official: true,
		CompletionStatus: "succeeded", PID: &pid, ExpectedMarkerHit: &marker,
	}})
	if missingExit.State != HealthStateUnknown || missingExit.FailureReason != "unknown" {
		t.Fatalf("null exit code inferred a result: %#v", missingExit)
	}
	failed := -1
	failedHealth := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "real-op", Scope: "operation", Kind: "failed", Official: true,
		CompletionStatus: "failed", ExitCode: &failed, PID: &pid, ExpectedMarkerHit: &marker,
	}})
	if failedHealth.State != HealthStateFailed || failedHealth.FailureReason != "exit_nonzero" {
		t.Fatalf("nonzero exit code was not failed: %#v", failedHealth)
	}
}

func TestAuthorizedExecutionIsolatesOutOfOrderAndTurnEvents(t *testing.T) {
	t.Parallel()
	pid := 7
	zero := 0
	marker := true
	falseMarker := false
	got := EvaluateAuthorizedExecutionFor(DefaultExecutionCapability, "target", []SyntheticOperationEvent{
		{OperationID: "other", Scope: "operation", Kind: "failed", Official: true, CompletionStatus: "failed", ErrorCategory: "permission_denied"},
		{OperationID: "turn-1", TurnID: "turn-1", Scope: "turn", Kind: "turn_error", Official: true, CompletionStatus: "failed", ErrorCategory: "permission_denied"},
		{OperationID: "target", Scope: "operation", Kind: "started", Official: true},
		{OperationID: "target", Scope: "operation", Kind: "completed", Official: true, CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &marker},
	})
	if got.State != HealthStateHealthy {
		t.Fatalf("turn or unrelated item bled into target: %#v", got)
	}
	missing := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "target", Scope: "operation", Kind: "completed", Official: true,
		CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &falseMarker,
	}})
	if missing.State != HealthStateFailed || missing.FailureReason != "expected_marker_missing" {
		t.Fatalf("missing marker: %#v", missing)
	}
}

func TestAuthorizedExecutionReviewReadNeverReportsDefaultHealthy(t *testing.T) {
	t.Parallel()
	pid := 42
	zero := 0
	marker := true
	got := EvaluateAuthorizedExecution("review_read", []SyntheticOperationEvent{{
		OperationID: "review", Scope: "operation", Kind: "completed", Official: true,
		CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &marker,
	}})
	if got.State != HealthStateUnknown || got.FailureReason != "unknown" {
		t.Fatalf("review-read capability promoted default execution: %#v", got)
	}
}

func TestAuthorizedExecutionRejectsContradictoryTerminalEvidence(t *testing.T) {
	t.Parallel()
	pid := 42
	zero := 0
	marker := true
	got := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{
		{OperationID: "same", Scope: "operation", Kind: "failed", Official: true, CompletionStatus: "failed"},
		{OperationID: "same", Scope: "operation", Kind: "operation.completed", Official: true, CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &marker},
	})
	if got.State != HealthStateUnknown || got.Evidence != "ambiguous_operation_evidence" || got.FailureReason != "unknown" {
		t.Fatalf("contradictory terminal evidence was promoted: %#v", got)
	}
	ignored := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "same", Scope: " item ", Kind: "operation.completed", Official: true, CompletionStatus: "succeeded", ExitCode: &zero, PID: &pid, ExpectedMarkerHit: &marker,
	}})
	if ignored.State != HealthStateUnknown || ignored.FailureReason != "unknown" {
		t.Fatalf("non-operation scope was accepted: %#v", ignored)
	}
}

func TestAuthorizedExecutionRejectsNonDefaultCapabilityBeforeBatchAmbiguity(t *testing.T) {
	t.Parallel()
	got := EvaluateAuthorizedExecution("review_read", []SyntheticOperationEvent{
		{OperationID: "one", Scope: "operation", Kind: "completed", Official: true},
		{OperationID: "two", Scope: "operation", Kind: "completed", Official: true},
	})
	if got.State != HealthStateUnknown || got.Evidence != "capability_not_default" {
		t.Fatalf("non-default capability was hidden by multiple operations: %#v", got)
	}
}

func TestAuthorizedExecutionRequiresTerminalTupleForCompletedKind(t *testing.T) {
	t.Parallel()
	got := EvaluateAuthorizedExecution(DefaultExecutionCapability, []SyntheticOperationEvent{{
		OperationID: "same", Scope: "operation", Kind: "completed", Official: true,
		CompletionStatus: "succeeded",
	}})
	if got.State != HealthStateUnknown || got.Evidence != "insufficient_terminal_evidence" {
		t.Fatalf("completed kind inferred success without terminal tuple: %#v", got)
	}
}

func TestRuntimeHealthPersistenceIsSanitized(t *testing.T) {
	t.Parallel()
	h := RuntimeHealth{
		Overall: HealthStateFailed, Trigger: HealthTriggerManual,
		Execution: HealthObservation{State: HealthStateFailed, Evidence: "terminal_evidence", FailureReason: "permission_denied", Next: "inspect_runtime_setup_and_retry"},
	}
	raw, err := json.Marshal(h)
	if err != nil {
		t.Fatal(err)
	}
	encoded := string(raw)
	for _, secret := range []string{"real-op", "12345", "/private/path", "secret-command", "message body"} {
		if strings.Contains(encoded, secret) {
			t.Fatalf("health persisted sensitive value %q: %s", secret, encoded)
		}
	}
	for _, token := range []string{"overall_state", "failure_reason", "permission_denied"} {
		if !strings.Contains(encoded, token) {
			t.Fatalf("health omitted sanitized token %q: %s", token, encoded)
		}
	}
	diagnostic, err := DiagnosticsJSON([]RuntimeDiagnostic{
		{Type: "codex", Status: "ready", ExecutionPath: "/private/path", AccountKeyHash: "secret-account", Health: &h},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, privateValue := range []string{"/private/path", "secret-account", "real-op", "12345"} {
		if strings.Contains(string(diagnostic), privateValue) {
			t.Fatalf("diagnostic persisted private value %q: %s", privateValue, diagnostic)
		}
	}
}

func TestOfflineRuntimeHealthIncludesSanitizedSandboxPassportAndStrip(t *testing.T) {
	d := RuntimeDiagnostic{Type: "codex", Status: "ready", Models: []RuntimeModel{{ID: "model"}}}
	h := OfflineRuntimeHealth(t.Context(), d)
	if h.SandboxPassport == nil {
		t.Fatal("expected OfflineRuntimeHealth to attach SandboxPassport")
	}
	if h.SandboxPassport.Enforced || h.SandboxPassport.DegradedReason == "" || len(h.SandboxPassport.GitGatewayRepos) != 0 {
		t.Fatalf("offline probe claimed enforcement or repository access: %+v", h.SandboxPassport)
	}
	raw, err := json.Marshal(h.SandboxPassport)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "/Users/") || strings.Contains(string(raw), "/home/") {
		t.Fatalf("host path leaked into SandboxPassport: %s", raw)
	}

	input := []RuntimeDiagnostic{{Type: "codex", Status: "ready", Health: &h}}
	stripped, changed := StripSandboxPassport(input)
	if !changed || stripped[0].Health == nil || stripped[0].Health.SandboxPassport != nil {
		t.Fatalf("StripSandboxPassport did not strip cleanly: changed=%v health=%+v", changed, stripped[0].Health)
	}
	if input[0].Health.SandboxPassport == nil {
		t.Fatal("StripSandboxPassport mutated caller input")
	}
}
