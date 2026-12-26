package provider

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

// EvaluateRunCommunicationProbe produces a sanitized #1944 RuntimeHealth
// communication observation for any of the 5 runtimes (codex, claude,
// antigravity, pi, dsh). It never emits tokens, paths, or fake-green results.
func EvaluateRunCommunicationProbe(
	runtimeKind string,
	client *runcommunication.Client,
	reviewer *permission.Reviewer,
	readOnlySweep bool,
	bridgeReady bool,
) HealthObservation {
	kind := strings.TrimSpace(runtimeKind)
	if !native.RuntimeSupportsRunCommunication(kind) {
		return HealthObservation{
			State:         HealthStateUnknown,
			Evidence:      "runtime_run_communication_unsupported",
			FailureReason: "unsupported_runtime",
			Next:          "use_supported_runtime_for_run_communication",
		}
	}
	if readOnlySweep || (reviewer != nil && reviewer.PolicyMode() != permission.PolicyModeDefault) {
		return HealthObservation{
			State:         HealthStateUnknown,
			Evidence:      "read_only_sweep_write_tools_disabled",
			FailureReason: "policy_read_only_sweep",
			Next:          "run_communication_disabled_during_read_only_sweep",
		}
	}
	if client == nil {
		return HealthObservation{
			State:         HealthStateFailed,
			Evidence:      "run_communication_grant_unavailable",
			FailureReason: "missing_run_grant",
			Next:          "verify_teamhub_run_communication_capability",
		}
	}
	if (reviewer == nil && !client.Standard()) || (reviewer != nil && reviewer.Requester == nil) {
		return HealthObservation{
			State:         HealthStateFailed,
			Evidence:      "run_communication_reviewer_required",
			FailureReason: "missing_permission_reviewer",
			Next:          "configure_room_permission_reviewer",
		}
	}
	if kind != "codex" && !bridgeReady {
		return HealthObservation{
			State:         HealthStateFailed,
			Evidence:      "run_communication_loopback_bridge_unavailable",
			FailureReason: "bridge_not_ready",
			Next:          "check_local_daemon_loopback_listener_and_mcp_extension",
		}
	}
	return HealthObservation{
		State:         HealthStateHealthy,
		Evidence:      "run_communication_ready_" + kind,
		FailureReason: "",
		Next:          "",
	}
}

// EvaluateSandboxReadinessProbe produces a sanitized #1944/#35 sandbox
// observation that strictly forbids fake-green reporting whenever OS sandbox
// enforcement is absent or degraded.
func EvaluateSandboxReadinessProbe(backend string, enforced bool, degradedReason string) HealthObservation {
	b := sandbox.Backend(strings.TrimSpace(backend))
	if !enforced || b == "" || b == sandbox.BackendNone {
		reason := strings.TrimSpace(degradedReason)
		if reason == "" {
			reason = "sandbox_not_enforced"
		}
		return HealthObservation{
			State:         HealthStateUnknown,
			Evidence:      "sandbox_unprotected",
			FailureReason: reason,
			Next:          "enable_os_sandbox_or_review_degraded_reason",
		}
	}
	switch b {
	case sandbox.BackendSeatbelt, sandbox.BackendLandlock, sandbox.BackendBubblewrap, sandbox.BackendWindowsACLJob:
		return HealthObservation{
			State:         HealthStateHealthy,
			Evidence:      "sandbox_enforced_" + string(b),
			FailureReason: "",
			Next:          "",
		}
	default:
		return HealthObservation{
			State:         HealthStateUnknown,
			Evidence:      "sandbox_backend_unrecognized",
			FailureReason: "unknown_backend",
			Next:          "verify_daemon_sandbox_backend",
		}
	}
}
