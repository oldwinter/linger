package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/lookaroundprobe"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type wakeCheckFunc func(context.Context) lookaroundprobe.WakeStatus

func (d *Daemon) isAuthorizedForOwner(runnerID, tenantID, ownerActorID string) bool {
	return runnerID == d.computerID && d.ownedBy(tenantID, ownerActorID)
}

// serviceFeatureLookAroundProbe in runner.welcome's service_features advertises
// that the Agent Service supports read-only execute:look_around_probe RPCs.
const serviceFeatureLookAroundProbe = "look_around_probe"

// lookAroundProbeErrorSendTimeout bounds terminal error-frame delivery when
// detaching from a canceled or expired operation context on a live stream.
const lookAroundProbeErrorSendTimeout = 5 * time.Second

// handleLookAroundProbeCommand runs a strictly read-only, shell-free Stage-0
// Look Around workspace fingerprint and host wake-state probe inside the
// requested authorized WorkspaceGrant without starting any LLM turn or Operation.
func (d *Daemon) handleLookAroundProbeCommand(ctx context.Context, stream gatewayStream, command protocol.Command) error {
	var request wire.CapabilityLookAroundProbe
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid look_around_probe command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid look_around_probe command expiry")
	}

	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityLookAroundProbeFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLookAroundProbe,
			Outcome:         wire.OutcomeFailed,
			Error: wire.AgentRunnerError{
				Code:      code,
				Message:   message,
				Retryable: retryable,
			},
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		sendCtx := ctx
		if sendCtx.Err() != nil {
			// Detach from a canceled or expired operation context with a short
			// bounded deadline so a still-live gateway stream delivers the
			// terminal failure frame instead of rejecting Send before writing,
			// while a torn-down stream still fails fast on Send.
			var cancelSend context.CancelFunc
			sendCtx, cancelSend = context.WithTimeout(context.WithoutCancel(ctx), lookAroundProbeErrorSendTimeout)
			defer cancelSend()
		}
		return stream.Send(sendCtx, protocol.Event{
			Type:            protocol.EventCapabilityLookAroundProbeFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          d.now().UTC(),
			Payload:         payload,
		})
	}

	now := d.now()
	if !d.isAuthorizedForOwner(request.RunnerID, request.TenantID, request.OwnerActorID) {
		return sendFailed("LOOK_AROUND_PROBE_FORBIDDEN", "This Computer does not belong to the owner.", false)
	}
	if !expiresAt.After(now) {
		return sendFailed("LOOK_AROUND_PROBE_EXPIRED", "The Look Around probe command expired; try again.", true)
	}

	tenantID := request.TenantID
	grantID := request.WorkspaceGrantID
	grantRoot, ok := d.lookupWorkspaceGrantRoot(tenantID, grantID)
	if !ok {
		return sendFailed("LOOK_AROUND_PROBE_GRANT_UNAVAILABLE", "Authorized workspace grant is unavailable on this Computer.", false)
	}

	timeout := lookaroundprobe.DefaultTimeout
	if request.TimeoutMs != nil && *request.TimeoutMs > 0 {
		timeout = time.Duration(*request.TimeoutMs) * time.Millisecond
	}
	if timeout > lookaroundprobe.MaxTimeout {
		timeout = lookaroundprobe.MaxTimeout
	}
	remaining := expiresAt.Sub(now)
	if remaining < timeout {
		timeout = remaining
	}

	checkWake := true
	if request.CheckWake != nil {
		checkWake = *request.CheckWake
	}
	includeGH := false
	if request.IncludeGh != nil {
		includeGH = *request.IncludeGh
	}

	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	res, probeErr := lookaroundprobe.Run(callCtx, lookaroundprobe.Request{
		GrantRoot:   grantRoot,
		ScopeRepos:  request.ScopeRepos,
		CheckWake:   checkWake,
		IncludeGH:   includeGH,
		Timeout:     timeout,
		CheckWakeFn: d.lookAroundWakeCheck,
	})
	if probeErr != nil {
		if errors.Is(probeErr, context.Canceled) {
			return sendFailed("LOOK_AROUND_PROBE_CANCELED", "Look Around probe was canceled.", true)
		}
		if errors.Is(probeErr, context.DeadlineExceeded) {
			slog.Warn("look_around_probe.execution_timed_out",
				"command_id", request.CommandID,
				"workspace_grant_id", request.WorkspaceGrantID,
				"error", probeErr,
			)
			return sendFailed("LOOK_AROUND_PROBE_TIMEOUT", "Look Around probe timed out on this Computer.", true)
		}
		slog.Warn("look_around_probe.execution_failed",
			"command_id", request.CommandID,
			"workspace_grant_id", request.WorkspaceGrantID,
			"error", probeErr,
		)
		return sendFailed("LOOK_AROUND_PROBE_FAILED", "Look Around probe execution failed on this Computer.", true)
	}

	wireResult := wire.LookAroundProbeResult{
		Awake:                res.Awake,
		WakeReason:           res.WakeReason,
		WorkspaceFingerprint: res.WorkspaceFingerprint,
		RepoCount:            uint64(max(res.RepoCount, 0)),
		Detail:               res.Detail,
		DurationMs:           uint64(max(res.DurationMs, 0)),
	}
	if res.GHDigestIncluded {
		included := true
		wireResult.GhDigestIncluded = &included
	}

	frame := wire.CapabilityLookAroundProbeSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLookAroundProbe,
		Outcome:         wire.OutcomeSucceeded,
		Result:          wireResult,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLookAroundProbeSucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          d.now().UTC(),
		Payload:         payload,
	})
}
