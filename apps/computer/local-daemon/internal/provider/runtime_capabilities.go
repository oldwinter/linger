package provider

import (
	"errors"
	"fmt"
	"strings"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// ErrCodeReadOnlySweepRuntimeUnsupported is the stable machine-readable error
// code returned when PolicyModeReadOnlySweep targets a Runtime that cannot
// guarantee code-level read-only enforcement.
const ErrCodeReadOnlySweepRuntimeUnsupported = "LOOK_AROUND_RUNTIME_UNSUPPORTED"

// ErrReadOnlySweepRuntimeUnsupported indicates that a Runtime is rejected by
// the fail-closed PolicyModeReadOnlySweep capability gate.
var ErrReadOnlySweepRuntimeUnsupported = errors.New("runtime does not support hard read_only_sweep enforcement")

// RuntimeSecurityCapabilities declares the local isolation, forced approval,
// and hard read-only sweep enforcement guarantees of a Local Computer Runtime.
type RuntimeSecurityCapabilities struct {
	RuntimeType               string
	IsolatedHome              bool
	ForcedApprovalFlags       bool
	ReadOnlySweepHardEnforced bool
	UnverifiedIsolation       bool
	Reason                    string
}

var runtimeSecurityCapabilities = []RuntimeSecurityCapabilities{
	{
		RuntimeType:               "codex",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: true,
	},
	{
		RuntimeType:               "claude",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: true,
	},
	{
		RuntimeType:               "pi",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: true,
	},
	{
		RuntimeType:               "antigravity",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: true,
	},
	{
		RuntimeType:               "gemini",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: false,
		UnverifiedIsolation:       true,
		Reason:                    "BYOR ACP runtime relies on passive permission callbacks without code-level PreToolUse read-only enforcement",
	},
	{
		RuntimeType:               "cursor",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: false,
		UnverifiedIsolation:       true,
		Reason:                    "BYOR ACP runtime relies on passive permission callbacks without code-level PreToolUse read-only enforcement",
	},
	{
		RuntimeType:               "opencode",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: false,
		UnverifiedIsolation:       true,
		Reason:                    "BYOR ACP runtime relies on passive permission callbacks without code-level PreToolUse read-only enforcement",
	},
	{
		RuntimeType:               "hermes",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: false,
		UnverifiedIsolation:       true,
		Reason:                    "BYOR ACP runtime relies on passive permission callbacks without code-level PreToolUse read-only enforcement",
	},
	{
		RuntimeType:               "dsh",
		IsolatedHome:              true,
		ForcedApprovalFlags:       true,
		ReadOnlySweepHardEnforced: false,
		UnverifiedIsolation:       true,
		Reason:                    "DeepSeek Harness read-only bridge handshake has not been verified for this runtime",
	},
}

func resolveRuntimeSecurityCapabilities(entry RuntimeSecurityCapabilities) RuntimeSecurityCapabilities {
	if entry.RuntimeType != "dsh" {
		return entry
	}
	verified, reason := localworkspace.DSHBridgeReadOnlyVerified("")
	entry.ReadOnlySweepHardEnforced = verified
	entry.UnverifiedIsolation = !verified
	if verified {
		entry.Reason = ""
	} else {
		entry.Reason = reason
	}
	return entry
}

// AllRuntimeSecurityCapabilities returns a copy of the declared security
// capabilities for all 9 supported Local Computer Runtimes in canonical order.
func AllRuntimeSecurityCapabilities() []RuntimeSecurityCapabilities {
	out := make([]RuntimeSecurityCapabilities, len(runtimeSecurityCapabilities))
	for i, entry := range runtimeSecurityCapabilities {
		out[i] = resolveRuntimeSecurityCapabilities(entry)
	}
	return out
}

// LookupRuntimeSecurityCapabilities returns the security capability record for
// runtimeType, or false when runtimeType is unknown.
func LookupRuntimeSecurityCapabilities(runtimeType string) (RuntimeSecurityCapabilities, bool) {
	normalized := strings.ToLower(strings.TrimSpace(runtimeType))
	for _, entry := range runtimeSecurityCapabilities {
		if entry.RuntimeType == normalized {
			return resolveRuntimeSecurityCapabilities(entry), true
		}
	}
	return RuntimeSecurityCapabilities{}, false
}

// ValidateReadOnlySweepRuntime enforces the fail-closed Look Around capability
// gate on the Local Computer Daemon side. Unknown Runtimes and Runtimes with
// ReadOnlySweepHardEnforced == false are rejected with
// ErrReadOnlySweepRuntimeUnsupported and ErrCodeReadOnlySweepRuntimeUnsupported.
func ValidateReadOnlySweepRuntime(runtimeType string) error {
	normalized := strings.ToLower(strings.TrimSpace(runtimeType))
	if normalized == "" {
		return fmt.Errorf(
			"%w (%s): runtime type is empty; switch to codex, claude, pi, antigravity, or dsh",
			ErrReadOnlySweepRuntimeUnsupported,
			ErrCodeReadOnlySweepRuntimeUnsupported,
		)
	}
	caps, ok := LookupRuntimeSecurityCapabilities(normalized)
	if !ok {
		return fmt.Errorf(
			"%w (%s): runtime %q is unknown; switch to codex, claude, pi, antigravity, or dsh",
			ErrReadOnlySweepRuntimeUnsupported,
			ErrCodeReadOnlySweepRuntimeUnsupported,
			normalized,
		)
	}
	if !caps.ReadOnlySweepHardEnforced {
		reason := caps.Reason
		if reason == "" {
			reason = "runtime lacks code-level read_only_sweep enforcement"
		}
		return fmt.Errorf(
			"%w (%s): runtime %q cannot run in PolicyModeReadOnlySweep (%s); switch to codex, claude, pi, antigravity, or dsh",
			ErrReadOnlySweepRuntimeUnsupported,
			ErrCodeReadOnlySweepRuntimeUnsupported,
			normalized,
			reason,
		)
	}
	return nil
}
