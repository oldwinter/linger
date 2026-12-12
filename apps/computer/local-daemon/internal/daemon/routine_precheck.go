package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"strings"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/precheck"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// serviceFeatureRoutinePrecheck in runner.welcome's service_features advertises
// that the Agent Service supports read-only execute:routine_precheck RPCs.
const serviceFeatureRoutinePrecheck = "routine_precheck"

func cloneWorkspaceGrantRoots(grants map[string]lingercontext.WorkspaceGrant) map[string]lingercontext.WorkspaceGrant {
	if len(grants) == 0 {
		return nil
	}
	copied := make(map[string]lingercontext.WorkspaceGrant, len(grants))
	maps.Copy(copied, grants)
	return copied
}

func (d *Daemon) lookupWorkspaceGrantRoot(tenantID, grantID string) (string, bool) {
	if d == nil || strings.TrimSpace(grantID) == "" || strings.TrimSpace(tenantID) == "" {
		return "", false
	}
	if grant, ok := d.workspaceGrantRoots[grantID]; ok && grant.TenantID == tenantID && strings.TrimSpace(grant.Path) != "" {
		return grant.Path, true
	}
	if resolver, ok := d.operationResolver.(lingercontext.ExecutionResolver); ok {
		if grant, found := resolver.WorkspaceGrants[grantID]; found && grant.TenantID == tenantID && strings.TrimSpace(grant.Path) != "" {
			return grant.Path, true
		}
	}
	return "", false
}

// handleRoutinePrecheckCommand runs a lexically validated, strictly read-only
// Routine precheck command inside the requested authorized WorkspaceGrant on
// the host Computer without starting any LLM turn or Runtime Operation.
func (d *Daemon) handleRoutinePrecheckCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityRoutinePrecheck
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid routine_precheck command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid routine_precheck command expiry")
	}

	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilityRoutinePrecheckFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindRoutinePrecheck,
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
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityRoutinePrecheckFailed,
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
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("ROUTINE_PRECHECK_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(now):
		return sendFailed("ROUTINE_PRECHECK_EXPIRED", "The Routine precheck command expired; try again.", true)
	}

	grantRoot, ok := d.lookupWorkspaceGrantRoot(request.TenantID, request.WorkspaceGrantID)
	if !ok {
		return sendFailed("ROUTINE_PRECHECK_GRANT_UNAVAILABLE", "Authorized workspace grant is unavailable on this Computer.", false)
	}

	timeout := precheck.DefaultTimeout
	if request.TimeoutMs != nil && *request.TimeoutMs > 0 {
		timeout = time.Duration(*request.TimeoutMs) * time.Millisecond
	}
	if timeout > precheck.MaxTimeout {
		timeout = precheck.MaxTimeout
	}
	remaining := expiresAt.Sub(now)
	if remaining < timeout {
		timeout = remaining
	}

	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	res, execErr := precheck.Run(callCtx, precheck.Request{
		Command:       request.Command,
		GrantRoot:     grantRoot,
		Timeout:       timeout,
		TeamHubCLIBin: d.teamhubCLIBin,
	})
	if execErr != nil {
		if errors.Is(execErr, context.Canceled) {
			return sendFailed("ROUTINE_PRECHECK_CANCELED", "Routine precheck was canceled.", true)
		}
		slog.Warn("routine_precheck.execution_failed",
			"command_id", request.CommandID,
			"workspace_grant_id", request.WorkspaceGrantID,
			"error", execErr,
		)
		return sendFailed("ROUTINE_PRECHECK_FAILED", "Routine precheck execution failed on this Computer.", true)
	}

	wireResult := wire.RoutinePrecheckResult{
		Passed:     res.Passed,
		ExitCode:   int64(res.ExitCode),
		Output:     res.Output,
		Truncated:  res.Truncated,
		Detail:     res.Detail,
		DurationMs: res.DurationMs,
	}
	if res.RejectedByPolicy {
		rejected := true
		wireResult.RejectedByPolicy = &rejected
	}
	if res.TimedOut {
		timedOut := true
		wireResult.TimedOut = &timedOut
	}

	frame := wire.CapabilityRoutinePrecheckSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindRoutinePrecheck,
		Outcome:         wire.OutcomeSucceeded,
		Result:          wireResult,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityRoutinePrecheckSucceeded,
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
