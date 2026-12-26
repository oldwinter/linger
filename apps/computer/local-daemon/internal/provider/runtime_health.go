package provider

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// HealthStateHealthy, HealthStateFailed, and HealthStateUnknown are the
// sanitized aggregate states used by runtime health probes.
const (
	HealthStateHealthy = "healthy"
	HealthStateFailed  = "failed"
	HealthStateUnknown = "unknown"

	HealthTriggerStartup       = "startup"
	HealthTriggerInstall       = "install"
	HealthTriggerUpgrade       = "upgrade"
	HealthTriggerRuntimeSwitch = "runtime_switch"
	HealthTriggerManual        = "manual"
	HealthTriggerAutomatic     = "automatic"

	DefaultExecutionCapability = "desktop_default"
)

// RuntimeHealth is a sanitized, local-only projection of the five probes. It
// deliberately has no operation IDs, PIDs, commands, paths, messages, or raw
// events. The projection is persisted with a Runtime diagnostic so the status
// surface can explain what to do next while the original evidence is discarded.
type RuntimeHealth struct {
	Overall         string            `json:"overall_state"`
	Trigger         string            `json:"trigger"`
	Model           HealthObservation `json:"model"`
	Communication   HealthObservation `json:"communication"`
	Execution       HealthObservation `json:"execution"`
	Files           HealthObservation `json:"files"`
	Permissions     HealthObservation `json:"permissions"`
	SandboxPassport *sandbox.Passport `json:"sandbox_passport,omitempty"`
}

// HealthObservation is the sanitized result of one runtime health probe.
type HealthObservation struct {
	State         string `json:"state"`
	Evidence      string `json:"evidence"`
	FailureReason string `json:"failure_reason"`
	Next          string `json:"next"`
}

// SyntheticOperationEvent is an input-only event used by the isolated
// execution probe. It is never stored or emitted. ExitCode and PID are
// pointers so missing/null values remain distinct from zero and a real value.
type SyntheticOperationEvent struct {
	OperationID       string
	TurnID            string
	Scope             string
	Kind              string
	Official          bool
	CompletionStatus  string
	ExitCode          *int
	PID               *int
	ErrorCategory     string
	ExpectedMarkerHit *bool
}

// EvaluateAuthorizedExecution correlates only official per-operation terminal
// evidence. Turn-level events, null terminal fields, and events for a
// different operation cannot make the default capability healthy or provide a
// guessed failure reason.
func EvaluateAuthorizedExecution(capability string, events []SyntheticOperationEvent) HealthObservation {
	if !strings.EqualFold(strings.TrimSpace(capability), DefaultExecutionCapability) {
		return HealthObservation{HealthStateUnknown, "capability_not_default", "unknown", "verify_default_execution_capability"}
	}
	ids := make(map[string]struct{})
	for _, event := range events {
		if strings.TrimSpace(event.OperationID) != "" && strings.EqualFold(strings.TrimSpace(event.Scope), "operation") && strings.TrimSpace(event.TurnID) == "" && event.Official && isTerminalSyntheticEvent(event) {
			ids[event.OperationID] = struct{}{}
		}
	}
	if len(ids) == 0 {
		return evaluateAuthorizedExecutionFor(capability, "", events)
	}
	if len(ids) > 1 {
		return HealthObservation{HealthStateUnknown, "ambiguous_operation_evidence", "unknown", "retry_isolated_default_execution_probe"}
	}
	for operationID := range ids {
		return evaluateAuthorizedExecutionFor(capability, operationID, events)
	}
	return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
}

// EvaluateAuthorizedExecutionFor evaluates one operation identity. It is the
// boundary used when a batch contains several operation IDs, preventing a
// failed item from being attributed to a successful item.
func EvaluateAuthorizedExecutionFor(capability, operationID string, events []SyntheticOperationEvent) HealthObservation {
	return evaluateAuthorizedExecutionFor(capability, operationID, events)
}

func evaluateAuthorizedExecutionFor(capability, operationID string, events []SyntheticOperationEvent) HealthObservation {
	if !strings.EqualFold(strings.TrimSpace(capability), DefaultExecutionCapability) {
		return HealthObservation{HealthStateUnknown, "capability_not_default", "unknown", "verify_default_execution_capability"}
	}
	terminals := make(map[string][]SyntheticOperationEvent)
	for _, event := range events {
		if strings.TrimSpace(event.OperationID) == "" || !strings.EqualFold(strings.TrimSpace(event.Scope), "operation") || strings.TrimSpace(event.TurnID) != "" || (operationID != "" && event.OperationID != operationID) {
			continue
		}
		if !event.Official || !isTerminalSyntheticEvent(event) {
			continue
		}
		terminals[event.OperationID] = append(terminals[event.OperationID], event)
	}
	if len(terminals) == 0 {
		return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
	}
	if len(terminals) > 1 {
		return HealthObservation{HealthStateUnknown, "ambiguous_operation_evidence", "unknown", "retry_isolated_default_execution_probe"}
	}
	for _, items := range terminals {
		var outcome string
		unknownEvidence := false
		for _, event := range items {
			current := syntheticTerminalOutcome(event)
			if current == "unknown" {
				unknownEvidence = true
				continue
			}
			if outcome != "" && outcome != current {
				return HealthObservation{HealthStateUnknown, "ambiguous_operation_evidence", "unknown", "retry_isolated_default_execution_probe"}
			}
			outcome = current
		}
		if outcome == "" {
			return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
		}
		if unknownEvidence {
			return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
		}
		for _, event := range items {
			if syntheticTerminalOutcome(event) == outcome {
				return classifySyntheticTerminal(event, outcome)
			}
		}
	}
	return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
}
func isTerminalSyntheticEvent(event SyntheticOperationEvent) bool {
	switch strings.ToLower(strings.TrimSpace(event.Kind)) {
	case "operation.completed", "operation.failed", "completed", "failed", "terminal":
		return true
	default:
		return false
	}
}

func syntheticTerminalOutcome(event SyntheticOperationEvent) string {
	status := strings.ToLower(strings.TrimSpace(event.CompletionStatus))
	exitKnown := event.ExitCode != nil
	markerKnown := event.ExpectedMarkerHit != nil
	errorCategory := strings.ToLower(strings.TrimSpace(event.ErrorCategory))
	failureSignal := status == "failed" ||
		(exitKnown && *event.ExitCode != 0) ||
		(markerKnown && !*event.ExpectedMarkerHit) ||
		(errorCategory != "" && errorCategory != "none" && errorCategory != "unknown")
	successSignal := (status == "succeeded" || status == "completed") &&
		exitKnown && *event.ExitCode == 0 && markerKnown && *event.ExpectedMarkerHit
	if failureSignal {
		return "failed"
	}
	if successSignal {
		return "succeeded"
	}
	return "unknown"
}

func classifySyntheticTerminal(event SyntheticOperationEvent, outcome string) HealthObservation {
	status := strings.ToLower(strings.TrimSpace(event.CompletionStatus))
	markerKnown := event.ExpectedMarkerHit != nil
	exitKnown := event.ExitCode != nil
	pidKnown := event.PID != nil && *event.PID > 0

	if outcome == "failed" || status == "failed" || (exitKnown && *event.ExitCode != 0) || (markerKnown && !*event.ExpectedMarkerHit) {
		reason := sanitizedHealthFailureReason(event.ErrorCategory)
		if reason == "unknown" {
			switch {
			case markerKnown && !*event.ExpectedMarkerHit:
				reason = "expected_marker_missing"
			case exitKnown && *event.ExitCode != 0:
				reason = "exit_nonzero"
			}
		}
		return HealthObservation{HealthStateFailed, "terminal_evidence", reason, "inspect_runtime_setup_and_retry"}
	}
	if outcome != "succeeded" || (status != "succeeded" && status != "completed") || !exitKnown || !pidKnown || !markerKnown {
		return HealthObservation{HealthStateUnknown, "insufficient_terminal_evidence", "unknown", "retry_isolated_default_execution_probe"}
	}
	return HealthObservation{HealthStateHealthy, "default_execution_marker", "none", "none"}
}

func sanitizedHealthFailureReason(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "permission_denied", "permission-denied":
		return "permission_denied"
	case "channel_unready", "channel-unready":
		return "channel_unready"
	case "model_unavailable", "model-unavailable":
		return "model_unavailable"
	case "runtime_not_installed", "runtime-not-installed":
		return "runtime_unavailable"
	case "runtime_authentication_required", "runtime-authentication-required":
		return "runtime_authentication_required"
	case "exit_nonzero", "exit-nonzero":
		return "exit_nonzero"
	case "expected_marker_missing", "expected-marker-missing":
		return "expected_marker_missing"
	default:
		return "unknown"
	}
}

// OfflineRuntimeHealth runs five synthetic/local probes. It never invokes a
// model, opens a TeamHub channel, sends a message, executes a command, or
// mutates a user workspace.
func OfflineRuntimeHealth(ctx context.Context, d RuntimeDiagnostic) RuntimeHealth {
	passport := sandbox.BuildPassport(sandbox.Probe(), nil, airgap.Enabled(), nil)
	h := RuntimeHealth{
		Overall: HealthStateUnknown, Trigger: HealthTriggerAutomatic,
		Model:           modelAvailabilityProbe(d),
		Communication:   HealthObservation{HealthStateUnknown, "isolated_channel_only", "unknown", "verify_teamhub_channel_readiness"},
		Execution:       EvaluateAuthorizedExecution(DefaultExecutionCapability, nil),
		Files:           HealthObservation{HealthStateUnknown, "no_scratch_result", "unknown", "retry_file_boundary_probe"},
		Permissions:     HealthObservation{HealthStateUnknown, "no_isolation_result", "unknown", "verify_permission_isolation"},
		SandboxPassport: &passport,
	}
	if ctx.Err() != nil {
		return h
	}

	root, err := os.MkdirTemp("", "linger-runtime-health-")
	if err != nil {
		h.Files = HealthObservation{HealthStateFailed, "scratch_unavailable", "filesystem_unavailable", "check_local_storage"}
	} else {
		defer os.RemoveAll(root)
		const marker = "runtime-health"
		file := filepath.Join(root, "probe")
		switch {
		case os.WriteFile(file, []byte(marker), 0600) != nil:
			h.Files = HealthObservation{HealthStateFailed, "scratch_write_failed", "filesystem_unavailable", "check_local_storage"}
		case func() bool {
			data, readErr := os.ReadFile(file)
			return readErr != nil || string(data) != marker
		}():
			h.Files = HealthObservation{HealthStateFailed, "scratch_read_failed", "filesystem_unavailable", "check_local_storage"}
		default:
			h.Files = HealthObservation{HealthStateHealthy, "scratch_round_trip", "none", "none"}
		}
		h.Permissions = permissionIsolationProbe(d, root)
	}
	h.Overall = aggregateHealthState(h.Model, h.Communication, h.Execution, h.Files, h.Permissions)
	return h
}

func modelAvailabilityProbe(d RuntimeDiagnostic) HealthObservation {
	switch d.Status {
	case "not_installed", "incompatible":
		return HealthObservation{HealthStateFailed, d.Status, "runtime_unavailable", "check_runtime_setup"}
	case "auth_required", "authentication_required":
		return HealthObservation{HealthStateFailed, "authentication_required", "runtime_authentication_required", "sign_in_to_runtime"}
	case "error":
		return HealthObservation{HealthStateFailed, "runtime_error", "model_unavailable", "check_runtime_setup"}
	case "ready":
		if len(d.Models) == 0 {
			return HealthObservation{HealthStateUnknown, "catalog_missing", "unknown", "refresh_runtime_model_catalog"}
		}
		return HealthObservation{HealthStateHealthy, "catalog_available", "none", "none"}
	default:
		return HealthObservation{HealthStateUnknown, "status_unreported", "unknown", "refresh_runtime_diagnostics"}
	}
}

func permissionIsolationProbe(d RuntimeDiagnostic, workspace string) HealthObservation {
	caps, ok := LookupRuntimeSecurityCapabilitiesForTarget(d.Type, d.ExecutablePath, d.Version)
	if !ok || !caps.IsolatedHome || !caps.ForcedApprovalFlags || !caps.ReadOnlySweepHardEnforced {
		return HealthObservation{HealthStateFailed, "isolation_unverified", "permission_isolation_unverified", "use_a_runtime_with_hard_isolation"}
	}
	if strings.EqualFold(strings.TrimSpace(d.Type), "dsh") {
		if verified, _ := localworkspace.DSHBridgeReadOnlyVerifiedForVersion(d.ExecutablePath, d.Version); !verified {
			return HealthObservation{HealthStateFailed, "isolation_unverified", "permission_isolation_unverified", "use_a_runtime_with_hard_isolation"}
		}
	}
	verdict := permission.EvaluateReadOnlySweep(permission.Request{Action: permission.Action{
		Runtime: d.Type, Surface: "connected_app", Tool: "teamhub_run_reply",
	}}, workspace)
	if verdict.Decision != permission.Deny {
		return HealthObservation{HealthStateFailed, "read_only_denial_missing", "permission_isolation_unverified", "check_runtime_policy"}
	}
	return HealthObservation{HealthStateHealthy, "read_only_denial", "none", "none"}
}

func aggregateHealthState(observations ...HealthObservation) string {
	for _, observation := range observations {
		if observation.State == HealthStateFailed {
			return HealthStateFailed
		}
	}
	for _, observation := range observations {
		if observation.State != HealthStateHealthy {
			return HealthStateUnknown
		}
	}
	return HealthStateHealthy
}

// EnrichRuntimeDiagnostics computes health from each diagnostic and returns a
// copy. It is used before each inventory publication, so install and upgrade
// discovery automatically refreshes the persisted status without reusing old
// evidence.
func EnrichRuntimeDiagnostics(ctx context.Context, diagnostics []RuntimeDiagnostic, trigger string) []RuntimeDiagnostic {
	out := slices.Clone(diagnostics)
	for index := range out {
		health := OfflineRuntimeHealth(ctx, out[index])
		health.Trigger = sanitizeHealthTrigger(trigger)
		out[index].Health = &health
	}
	return out
}

func sanitizeHealthTrigger(raw string) string {
	switch strings.TrimSpace(raw) {
	case HealthTriggerStartup, HealthTriggerInstall, HealthTriggerUpgrade, HealthTriggerRuntimeSwitch, HealthTriggerManual:
		return strings.TrimSpace(raw)
	default:
		return HealthTriggerAutomatic
	}
}

// StripSandboxPassport returns a copy of diagnostics without sandbox_passport
// inside Health for Agent Services that have not advertised sandbox_passport.
func StripSandboxPassport(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	for _, item := range observations {
		if item.Health != nil && item.Health.SandboxPassport != nil {
			changed = true
			break
		}
	}
	if !changed {
		return observations, false
	}
	out := slices.Clone(observations)
	for i := range out {
		if out[i].Health != nil && out[i].Health.SandboxPassport != nil {
			copied := *out[i].Health
			copied.SandboxPassport = nil
			out[i].Health = &copied
		}
	}
	return out, true
}
