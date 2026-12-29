package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
)

func (d *Daemon) awaitOperation(ctx context.Context, command protocol.Command, spec provider.OperationSpec, proxies *mcpproxy.Set, emit func(context.Context, protocol.Event) error, resultCh <-chan provider.Result) {
	var (
		diagDone   chan struct{}
		cancelDiag context.CancelCauseFunc
	)
	if d.mcpDiagnosis.Load() && proxies != nil && proxies.HasServers() && emit != nil {
		var diagCtx context.Context
		diagCtx, cancelDiag = context.WithCancelCause(context.WithoutCancel(ctx))
		defer cancelDiag(nil)
		diagDone = make(chan struct{})
		go func() {
			defer close(diagDone)
			d.observeOperationMCPReadiness(diagCtx, proxies, emit)
		}()
	}
	result, ok := <-resultCh
	// Give an in-flight MCP readiness probe a bounded grace window so fast
	// provider completions and fast failures never drop degraded or healthy
	// recovery diagnosis events.
	if diagDone != nil {
		select {
		case <-diagDone:
			cancelDiag(nil)
		default:
			grace := time.NewTimer(d.mcpDiagnosisGracePeriod())
			select {
			case <-diagDone:
				grace.Stop()
				cancelDiag(nil)
			case <-grace.C:
				cancelDiag(context.DeadlineExceeded)
				<-diagDone
			}
		}
	}
	if !ok {
		result = provider.Result{Status: "failed", Error: "provider result channel closed without a result"}
	}
	d.finishOperation(ctx, command, spec, result)
}

func (d *Daemon) finishOperation(ctx context.Context, command protocol.Command, spec provider.OperationSpec, result provider.Result) {
	d.activeMu.Lock()
	active := d.activeOperations[command.OperationID]
	var releaseLocalModel func()
	if active != nil {
		releaseLocalModel = active.releaseLocalModel
		active.releaseLocalModel = nil
	}
	d.activeMu.Unlock()
	if releaseLocalModel != nil {
		defer releaseLocalModel()
	}
	reason := ""
	if active != nil {
		active.inputMu.Lock()
		active.finishing = true
		pending := make([]*pendingOperationInput, 0, len(active.pendingInputs))
		for _, input := range active.pendingInputs {
			pending = append(pending, input)
		}
		active.inputMu.Unlock()
		active.cancel(nil)
		// Finish every claimed input before committing the terminal sequence.
		// Cancellation releases native confirmation waits; reconnect alone does not.
		for _, input := range pending {
			<-input.done
			if input.failure != nil {
				// A terminal cannot overtake a missing input outcome. The input
				// worker reports fatal, stops admission and closes the Gateway;
				// the restarted Daemon reports the Operation as interrupted when
				// the Gateway sends it again.
				_ = active.mcpProxies.Close()
				return
			}
		}
		if err := active.mcpProxies.Close(); err != nil {
			result.Status, result.Error = "failed", "Local MCP cleanup failed"
			result.CleanupUnconfirmed = result.CleanupUnconfirmed || errors.Is(err, mcpproxy.ErrCleanupUnconfirmed)
		}
		d.activeMu.Lock()
		reason = active.reason
		d.activeMu.Unlock()
	}
	reapFinishedOperationLineage(command.OperationID, spec)
	yieldRequested := reason == schedulerYield
	if yieldRequested {
		// A natural completion can race the scheduler's cancel. Only an
		// interrupted turn with confirmed cleanup is safe to continue.
		if result.Status != "completed" && !result.CleanupConfirmed {
			result.CleanupUnconfirmed = true
		}
		if result.Status != "aborted" && result.Status != "cancelled" {
			reason = ""
		}
	}
	// Chat starts on this Runtime as soon as a yielded Task reports its
	// terminal, so a yield whose native turn may still run must hold the
	// Runtime. Any other stop only reports that its cleanup is unknown.
	if result.CleanupUnconfirmed && yieldRequested {
		result.Status = "failed"
		d.admissionMu.Lock()
		d.activeMu.Lock()
		d.uncleanOperations = append(d.uncleanOperations, operationIdentity(command))
		d.activeMu.Unlock()
		d.admissionMu.Unlock()
	}
	// Pi reports "cancelled" for our abort RPC and "aborted" for its own interruption.
	if spec.Provider == "pi" && result.Status == "aborted" && result.CleanupConfirmed && (reason == "" || yieldRequested) {
		reason = "runtime_aborted"
	}
	terminalType := protocol.EventOperationCompleted
	if reason != "" && !result.CleanupUnconfirmed {
		terminalType = protocol.EventOperationCancelled
	} else if result.Status != "completed" {
		terminalType = protocol.EventOperationFailed
		classified := provider.ClassifyExecutionFailure(spec.Provider, spec.CodexVersion, result.Status, result.FailureCode, result.Diagnostics)
		if classified.Code == "model_not_offered" {
			offered := d.offeredRuntimeModels(spec.Provider)
			slog.Warn("runner.model_not_offered",
				"operation_id", command.OperationID,
				"runtime_type", spec.Provider,
				"requested_model", redact.Text(spec.Model),
				"requested_thinking", spec.ThinkingLevel,
				"offered_models", len(offered),
				"reason", classifyModelNotOfferedReason(spec.Provider, spec.Model, spec.ThinkingLevel, offered),
			)
		}
		if spec.Model != "" && !result.ModelLoadFailed &&
			(classified.Code == "model_unavailable" || (classified.Code == "model_not_offered" && result.ModelRejected)) {
			rejectedModel := spec.Model
			if spec.PluginID != "" {
				// The catalog lists a plugin model under its plugin's ID.
				rejectedModel = spec.RequestedModel
			}
			if d.onModelUnavailableWithSnapshot != nil && active != nil && active.hasRejectionSnapshot {
				d.onModelUnavailableWithSnapshot(spec.Provider, rejectedModel, active.rejectionSnapshot)
			} else if d.onModelUnavailable != nil {
				d.onModelUnavailable(spec.Provider, rejectedModel)
			}
		}
		if classified.Code == "authentication_required" {
			if d.isByokRun(spec) {
				result.FailureCode = "byok_authentication_failed"
			} else if d.onRuntimeAuthFailure != nil && spec.Provider != "" {
				d.onRuntimeAuthFailure(spec.Provider)
			}
		}
	}
	finishLogArgs := []any{
		"operation_id", command.OperationID, "kind", spec.OperationKind,
		"provider", spec.Provider, "status", terminalType, "provider_status", result.Status,
		"scheduler_yield_requested", yieldRequested, "failure_code", result.FailureCode,
		"error", receiptReason(redact.Text(result.Error)),
	}
	if result.FailureCode == "model_not_offered" {
		offeredCount := len(spec.OfferedModels)
		if result.OfferedModelsCount != nil {
			offeredCount = *result.OfferedModelsCount
		}
		finishLogArgs = append(finishLogArgs, "requested_model", spec.Model, "offered_models_count", offeredCount)
	}
	if result.QuotaLimit != nil {
		retryAfterSec := max(int64(0), int64(time.Until(result.QuotaLimit.ResetsAt).Round(time.Second)/time.Second))
		finishLogArgs = append(finishLogArgs,
			"cooldown_until", result.QuotaLimit.ResetsAt.UTC().Format(time.RFC3339),
			"retry_after_seconds", retryAfterSec,
			"cooldown_blocked", result.CooldownBlocked,
		)
	}
	if accountEmail := provider.SanitizePublicAccountEmail(result.AccountEmail); accountEmail != "" {
		finishLogArgs = append(finishLogArgs, "account_email", accountEmail)
	}
	if overridePath := provider.SanitizeExecutableOverride(result.ExecutableOverride, spec.Environment); overridePath != "" {
		finishLogArgs = append(finishLogArgs, "executable_override", overridePath)
	}
	slog.Info("runner.operation.finished", finishLogArgs...)
	var worktreeSummary *worktree.TaskSummary
	if terminalType == protocol.EventOperationCompleted && spec.WorktreeIsolation != nil && d.agentTaskWorktree.Load() {
		worktreeSummary = d.captureTaskWorktreeSummary(context.WithoutCancel(ctx), spec)
	}
	if terminalType == protocol.EventOperationCancelled && !yieldRequested && spec.WorktreeIsolation != nil {
		d.releaseTaskWorktreeOnCancel(context.WithoutCancel(ctx), spec)
	}
	// Resolve the operation's actual local serving engine binding ONCE and use
	// it consistently for both retry/failure payload classification and
	// local-health Metal OOM incident recording.
	opModel := nonEmptyString(spec.Model, spec.Provider)
	opEngine := d.resolveOperationLocalEngine(spec)
	effectiveSpec := spec
	if strings.TrimSpace(effectiveSpec.LocalEngine) == "" {
		effectiveSpec.LocalEngine = opEngine
	}
	// Always record canonical failure fields in the ledger so a later compatible
	// connection receives full detail/quota metadata on replay; live delivery and
	// replay downgrade a wire copy per current connection capabilities.
	payload := terminalPayloadForWithQuotaAndWorktree(effectiveSpec, result, true, true, canonicalUsageProviderFeatures, worktreeSummary)
	if terminalType == protocol.EventOperationCancelled {
		payload = terminalWithUsage(map[string]any{"reason": reason}, effectiveSpec, result, canonicalUsageProviderFeatures)
	}
	terminal := withOperationIdentity(protocol.Event{
		Type:    terminalType,
		SentAt:  time.Now().UTC(),
		Payload: payload,
	}, command)
	if active != nil {
		active.inputMu.Lock()
		defer active.inputMu.Unlock()
	}
	terminal, err := d.ledger.Complete(context.WithoutCancel(ctx), operationIdentity(command), terminal)
	if errors.Is(err, ErrLedgerCapacity) {
		terminal = withOperationIdentity(protocol.Event{Type: protocol.EventOperationFailed, SentAt: time.Now().UTC(), Payload: terminalPayloadFor(effectiveSpec, provider.Result{Status: "failed", Error: "Operation terminal result exceeds its reserved capacity"}, true, canonicalUsageProviderFeatures)}, command)
		terminal, err = d.ledger.Complete(context.WithoutCancel(ctx), operationIdentity(command), terminal)
	}
	if err != nil {
		d.reportFatal(fmt.Errorf("record terminal Operation %q: %w", command.OperationID, err))
		return
	}
	d.activeMu.Lock()
	if active := d.activeOperations[command.OperationID]; active != nil {
		active.terminalCommitted = true
	}
	d.activeMu.Unlock()
	d.deliverRecordedOperationEvent(context.WithoutCancel(ctx), terminal)
	d.activeMu.Lock()
	var (
		telemetryResponses int
		telemetryTokens    int64
		telemetryStartedAt time.Time
	)
	if active := d.activeOperations[command.OperationID]; active != nil {
		telemetryResponses = active.telemetryModelResponses
		telemetryTokens = active.telemetryRecordedTokens
		telemetryStartedAt = active.telemetryStartedAt
	}
	delete(d.activeOperations, command.OperationID)
	d.activeMu.Unlock()
	d.recordOperationTerminalTelemetry(command, effectiveSpec, result, telemetryResponses, telemetryTokens, telemetryStartedAt)
	switch terminalType {
	case protocol.EventOperationFailed:
		d.recordHealthTerminal(opModel, opEngine, healthWorkloadInteractive, true, false, yieldRequested)
		if result.Diagnostics.StatusCode != nil {
			if cls, ok := localmodels.ClassifyOMLXStructuredFailure(opEngine, *result.Diagnostics.StatusCode, result.Diagnostics.Code, nil); ok && cls.IsMetalOOM {
				d.recordHealthOMLXMetalOOM(opModel, opEngine, cls)
			}
		}
	case protocol.EventOperationCancelled:
		d.recordHealthTerminal(opModel, opEngine, healthWorkloadInteractive, false, !yieldRequested, yieldRequested)
	}
}

func (d *Daemon) resolveOperationLocalEngine(spec provider.OperationSpec) string {
	if bound := strings.TrimSpace(spec.LocalEngine); bound != "" {
		return bound
	}
	return d.resolveLocalPiEngine(spec.Provider, spec.Model)
}

func (d *Daemon) handleOperationCancel(command protocol.Command) error {
	if err := d.cancelPreparedOperation(command); err != nil {
		return err
	}
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	active := d.activeOperations[command.OperationID]
	if active == nil {
		return nil
	}
	if !sameOperationIdentity(active.identity, operationIdentity(command)) {
		return ErrLedgerIdentityConflict
	}
	if active.reason == "" {
		var payload struct {
			Reason string `json:"reason"`
		}
		_ = json.Unmarshal(command.Payload, &payload)
		if payload.Reason == "" {
			payload.Reason = "Operation cancelled"
		}
		active.reason = payload.Reason
		var cause error
		if payload.Reason == "user_stop" {
			cause = native.ErrUserStop
		}
		active.cancel(cause)
	}
	return nil
}

type offeredRuntimeModel struct {
	ID                     string   `json:"id"`
	AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
}

func (d *Daemon) offeredRuntimeModels(runtimeType string) []offeredRuntimeModel {
	if d == nil || runtimeType == "" {
		return nil
	}
	d.inventoryMu.RLock()
	raw := append(json.RawMessage(nil), d.runtimeDiagnostics...)
	d.inventoryMu.RUnlock()
	if len(raw) == 0 {
		return nil
	}
	var diagnostics []struct {
		Type   string                `json:"type"`
		Models []offeredRuntimeModel `json:"models"`
	}
	if json.Unmarshal(raw, &diagnostics) != nil {
		return nil
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == runtimeType {
			return diagnostic.Models
		}
	}
	return nil
}

func classifyModelNotOfferedReason(runtimeType, requestedModel, requestedThinking string, offered []offeredRuntimeModel) string {
	if len(offered) == 0 {
		return "catalog_empty"
	}
	target := strings.TrimSpace(requestedModel)
	if runtimeType == "pi" {
		target = localmodels.NormalizeLocalPiModel(target)
	}
	if target == "" {
		return "runtime_rejected"
	}
	idx := slices.IndexFunc(offered, func(model offeredRuntimeModel) bool {
		id := strings.TrimSpace(model.ID)
		if runtimeType == "pi" {
			id = localmodels.NormalizeLocalPiModel(id)
		}
		return id == target
	})
	if idx < 0 {
		return "model_missing"
	}
	thinking := strings.ToLower(strings.TrimSpace(requestedThinking))
	if thinking == "off" {
		thinking = "none"
	}
	if thinking != "" && len(offered[idx].AllowedReasoningEffort) > 0 && !slices.ContainsFunc(offered[idx].AllowedReasoningEffort, func(effort string) bool {
		normalized := strings.ToLower(strings.TrimSpace(effort))
		if normalized == "off" {
			normalized = "none"
		}
		return normalized == thinking
	}) {
		return "thinking_unsupported"
	}
	return "runtime_rejected"
}

func (d *Daemon) activeOperationIDs() []string {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	result := make([]string, 0, len(d.activeOperations))
	for operationID := range d.activeOperations {
		result = append(result, operationID)
	}
	sort.Strings(result)
	return result
}

func operationContextKey(identity OperationIdentity) string {
	return identity.TenantID + ":" + identity.ExecutionContextKey
}

const maxOperationFailureMessageRunes = 4000

func truncateWireText(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	if limit <= 3 {
		return string(runes[:limit])
	}
	return strings.TrimRight(string(runes[:limit-3]), " ") + "..."
}

func boundOperationFailureMessage(message, fallback string) string {
	trimmed := strings.TrimSpace(message)
	if trimmed == "" {
		trimmed = strings.TrimSpace(fallback)
	}
	if trimmed == "" {
		trimmed = "Operation failed"
	}
	return truncateWireText(trimmed, maxOperationFailureMessageRunes)
}

func (d *Daemon) finishAdmissionBusy(ctx context.Context, stream transport.Stream, command protocol.Command, message string) error {
	event := withOperationIdentity(protocol.Event{
		Type: protocol.EventOperationFailed, Stage: "operation_admission", SentAt: time.Now().UTC(),
		Payload: mustJSON(map[string]any{
			"code":      "OPERATION_CAPACITY_BUSY",
			"message":   boundOperationFailureMessage(message, "OPERATION_CAPACITY_BUSY"),
			"retryable": true,
		}),
	}, command)
	persisted, err := d.ledger.Complete(ctx, operationIdentity(command), event)
	if err != nil {
		return err
	}
	return stream.Send(ctx, persisted)
}

const (
	schedulerYield            = "scheduler_yield"
	cleanupUnconfirmedCode    = "RUNTIME_CLEANUP_UNCONFIRMED"
	cleanupUnconfirmedMessage = "Provider cancellation cleanup is unconfirmed"
)

// A Daemon cannot dispatch new work on a Runtime with a potentially live turn.
func (d *Daemon) runtimeCleanupUnconfirmed(runtime string) bool {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	for _, identity := range d.uncleanOperations {
		if identity.RuntimeType == runtime {
			return true
		}
	}
	return false
}

// Operation failure codes for a start this Computer refused.
const (
	operationCodeRunnerStopped     = "RUNNER_STOPPED"
	operationCodeRuntimeNotEnabled = "RUNTIME_NOT_ENABLED"
	operationCodeExecutionFailed   = "RUNTIME_EXECUTION_FAILED"
)

func (d *Daemon) finishFailure(ctx context.Context, stream transport.Stream, command protocol.Command, code, message string) error {
	return d.finishFailureWithDetail(ctx, stream, command, code, message, "operation_admission", "admission_failed")
}

func preAdmissionPublicMessage(code, stage, reason string) string {
	switch code {
	case operationCodeRunnerStopped:
		return "Agent Runner is locally stopped"
	case operationCodeRuntimeNotEnabled:
		return "Runtime is not enabled on this Computer"
	case cleanupUnconfirmedCode:
		return cleanupUnconfirmedMessage
	}
	switch stage {
	case "context_view":
		return "Context View unavailable: " + canonicalPreAdmissionToken(reason, "ensure_failed")
	case "operation_resolve":
		reason = canonicalPreAdmissionToken(reason, "resolve_failed")
		if reason == "resolve_failed" {
			return "Runtime binding failed"
		}
		return "Operation resolve failed: " + reason
	case "cli_run_context":
		return "TeamHub CLI run context preparation failed: " + canonicalPreAdmissionToken(reason, "prepare_failed")
	case "registration_snapshot":
		return "Registration snapshot failed: " + canonicalPreAdmissionToken(reason, "apply_failed")
	case "operation_admission":
		if reason == "missing_operation_identity" {
			return "operation_id and the Execution Context identity are required"
		}
		return "Operation admission failed: " + canonicalPreAdmissionToken(reason, "admission_failed")
	default:
		return "Operation admission failed: " + canonicalPreAdmissionToken(reason, "admission_failed")
	}
}

func canonicalPreAdmissionToken(token, fallback string) string {
	trimmed := strings.TrimSpace(token)
	if trimmed == "" {
		return fallback
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_') {
			return fallback
		}
	}
	return trimmed
}

func (d *Daemon) finishFailureWithDetail(ctx context.Context, stream transport.Stream, command protocol.Command, code, _ string, stage, reason string) error {
	publicMessage := boundOperationFailureMessage(preAdmissionPublicMessage(code, stage, reason), code)
	slog.Warn("runner.operation.pre_admission_failed",
		"operation_id", command.OperationID,
		"command_id", command.CommandID,
		"agent_id", command.AgentID,
		"runtime_type", command.RuntimeType,
		"stage", stage,
		"code", code,
		"reason", reason,
		"error", publicMessage,
	)
	payload := map[string]any{
		"code":      code,
		"message":   publicMessage,
		"retryable": false,
	}
	if code == operationCodeExecutionFailed {
		d.attachPreAdmissionFailure(payload, command.RuntimeType, stage, code, reason)
	}
	event := withOperationIdentity(protocol.Event{
		Type:    protocol.EventOperationFailed,
		Stage:   "operation_admission",
		SentAt:  time.Now().UTC(),
		Payload: mustJSON(payload),
	}, command)
	if command.OperationID != "" {
		persisted, err := d.ledger.Complete(ctx, operationIdentity(command), event)
		if err != nil {
			return err
		}
		event = persisted
	}
	return stream.Send(ctx, downgradeUnsupportedFailurePayload(event, d.failurePayloadFeatures()))
}

// payloadType decodes only the top-level type of an event payload for logging.
func payloadType(payload json.RawMessage) string {
	var head struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(payload, &head) != nil {
		return ""
	}
	return head.Type
}

func withOperationIdentity(event protocol.Event, command protocol.Command) protocol.Event {
	event.CommandID = command.CommandID
	event.ProtocolVersion = command.ProtocolVersion
	event.HostAccess = command.HostAccess
	event.TenantID = command.TenantID
	event.OwnerActorID = command.OwnerActorID
	event.RegistrationID = command.RegistrationID
	event.AssignmentRevision = command.AssignmentRevision
	event.AgentID = command.AgentID
	event.OperationID = command.OperationID
	event.ConnectionEpoch = command.ConnectionEpoch
	event.RunnerRevision = command.RunnerRevision
	event.Generation = command.Generation
	event.ExecutionLeaseID = command.ExecutionLeaseID
	event.RunnerID = command.RunnerID
	event.ExecutionContextKey = command.ExecutionContextKey
	event.RuntimeInstanceID = command.RuntimeInstanceID
	event.ContextViewRef = append(json.RawMessage(nil), command.ContextViewRef...)
	event.WorkspaceGrantID = command.WorkspaceGrantID
	event.RuntimeType = command.RuntimeType
	return event
}

func operationIdentity(command protocol.Command) OperationIdentity {
	identity := OperationIdentity{
		ProtocolVersion:     command.ProtocolVersion,
		HostAccess:          command.HostAccess,
		TenantID:            command.TenantID,
		RunnerID:            command.RunnerID,
		OwnerActorID:        command.OwnerActorID,
		RegistrationID:      command.RegistrationID,
		AssignmentRevision:  command.AssignmentRevision,
		AgentID:             command.AgentID,
		OperationID:         command.OperationID,
		ConnectionEpoch:     command.ConnectionEpoch,
		RunnerRevision:      command.RunnerRevision,
		Generation:          command.Generation,
		ExecutionLeaseID:    command.ExecutionLeaseID,
		WorkspaceGrantID:    command.WorkspaceGrantID,
		RuntimeType:         command.RuntimeType,
		OperationKind:       command.OperationKind,
		ExecutionContextKey: command.ExecutionContextKey,
		RuntimeInstanceID:   command.RuntimeInstanceID,
		ContextViewRef:      string(command.ContextViewRef),
	}
	if command.Type == protocol.CommandOperationStart {
		if digest, err := commandDigest(command); err == nil {
			identity.StartCommandDigest = digest
		}
	}
	return identity
}

type failurePayloadFeatures struct {
	byokAuthenticationFailed   bool
	runtimeFailureDetail       bool
	quotaLimitMetadata         bool
	runtimeIdentityDiagnostics bool
}

func (d *Daemon) failurePayloadFeatures() failurePayloadFeatures {
	return failurePayloadFeatures{
		byokAuthenticationFailed:   d.byokAuthenticationFailed.Load(),
		runtimeFailureDetail:       d.runtimeFailureDetail.Load(),
		quotaLimitMetadata:         d.quotaLimitMetadata.Load(),
		runtimeIdentityDiagnostics: d.runtimeIdentityDiagnostics.Load(),
	}
}

// downgradeUnsupportedFailurePayload downgrades operation.failed failure fields
// when delivering or replaying a recorded ledger event to an Agent Service whose
// current welcome omitted the corresponding feature flags. The ledger retains
// the full canonical payload for future compatible connections.
func downgradeUnsupportedFailurePayload(event protocol.Event, features failurePayloadFeatures) protocol.Event {
	if (features.byokAuthenticationFailed && features.runtimeFailureDetail && features.quotaLimitMetadata && features.runtimeIdentityDiagnostics) ||
		event.Type != protocol.EventOperationFailed ||
		len(event.Payload) == 0 {
		return event
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(event.Payload, &top) != nil {
		return event
	}
	rawFailure, ok := top["failure"]
	if !ok {
		return event
	}
	var failure map[string]json.RawMessage
	if json.Unmarshal(rawFailure, &failure) != nil {
		return event
	}
	changed := false
	if !features.byokAuthenticationFailed {
		var code string
		if json.Unmarshal(failure["code"], &code) == nil && code == "byok_authentication_failed" {
			failure["code"] = json.RawMessage(`"authentication_required"`)
			changed = true
		}
	}
	if !features.runtimeFailureDetail {
		if _, hasDetail := failure["detail"]; hasDetail {
			delete(failure, "detail")
			changed = true
		}
	}
	if !features.quotaLimitMetadata {
		if _, hasReset := failure["quota_resets_at"]; hasReset {
			delete(failure, "quota_resets_at")
			changed = true
		}
		if _, hasProfile := failure["profile_id"]; hasProfile {
			delete(failure, "profile_id")
			changed = true
		}
	}
	if !features.runtimeIdentityDiagnostics {
		for _, field := range []string{"account_email", "executable_override", "executable_override_source"} {
			if _, exists := failure[field]; exists {
				delete(failure, field)
				changed = true
			}
		}
	}
	if !changed {
		return event
	}
	encodedFailure, err := json.Marshal(failure)
	if err != nil {
		return event
	}
	top["failure"] = encodedFailure
	encoded, err := json.Marshal(top)
	if err != nil {
		return event
	}
	event.Payload = encoded
	return event
}

func terminalPayloadFor(spec provider.OperationSpec, result provider.Result, includeDetail bool, features usageProviderFeatures) json.RawMessage {
	return terminalPayloadForWithQuota(spec, result, includeDetail, false, features)
}

func terminalPayloadForWithQuota(spec provider.OperationSpec, result provider.Result, includeDetail, includeQuotaMetadata bool, features usageProviderFeatures) json.RawMessage {
	return terminalPayloadForWithQuotaAndWorktree(spec, result, includeDetail, includeQuotaMetadata, features, nil)
}

func terminalPayloadForWithQuotaAndWorktree(spec provider.OperationSpec, result provider.Result, includeDetail, includeQuotaMetadata bool, features usageProviderFeatures, worktreeSummary *worktree.TaskSummary) json.RawMessage {
	if result.CleanupUnconfirmed {
		return terminalWithUsage(map[string]any{"code": cleanupUnconfirmedCode, "message": cleanupUnconfirmedMessage, "retryable": false}, spec, result, features)
	}
	if result.Status != "completed" {
		failure := provider.ClassifyExecutionFailure(spec.Provider, spec.CodexVersion, result.Status, result.FailureCode, result.Diagnostics)
		if result.QuotaLimit != nil {
			if failure.Code == "" || failure.Code == "execution_failed" {
				failure.Code = "rate_limited"
			}
			if includeQuotaMetadata {
				failure.QuotaResetsAt = result.QuotaLimit.ResetsAt.UTC().Format(time.RFC3339)
				failure.ProfileID = result.QuotaLimit.ProfileID
			}
		}
		if includeQuotaMetadata && (result.QuotaLimit != nil || failure.Code == "rate_limited" || failure.Code == "authentication_required") {
			accountEmail := ""
			accountIdentityKnown := result.AccountIdentityKnown
			if result.QuotaLimit != nil {
				accountEmail = provider.SanitizePublicAccountEmail(result.QuotaLimit.AccountEmail)
				accountIdentityKnown = accountIdentityKnown || result.QuotaLimit.AccountIdentityKnown
			}
			if accountEmail == "" {
				accountEmail = provider.SanitizePublicAccountEmail(result.AccountEmail)
			}
			if accountEmail == "" && !accountIdentityKnown {
				accountEmail = provider.SanitizePublicAccountEmail(spec.AccountEmail)
			}
			failure.AccountEmail = accountEmail
			overridePath := provider.SanitizeExecutableOverride(result.ExecutableOverride, spec.Environment)
			overrideSource := provider.NormalizeExecutableOverrideSource(result.ExecutableOverrideSource)
			if overridePath == "" {
				overridePath = provider.SanitizeExecutableOverride(spec.ExecutableOverride, spec.Environment)
				overrideSource = provider.NormalizeExecutableOverrideSource(spec.ExecutableOverrideSource)
			}
			if overridePath != "" {
				failure.ExecutableOverride = overridePath
				failure.ExecutableOverrideSource = overrideSource
			}
		}
		omlxMetalOOM := false
		var omlxClass localmodels.OMLXInferenceErrorClassification
		if result.Diagnostics.StatusCode != nil {
			if cls, ok := localmodels.ClassifyOMLXStructuredFailure(spec.LocalEngine, *result.Diagnostics.StatusCode, result.Diagnostics.Code, nil); ok && cls.IsMetalOOM {
				omlxMetalOOM = true
				omlxClass = cls
				if failure.Code == "" || failure.Code == "execution_failed" {
					failure.Code = "model_service_error"
				}
			}
		}
		if includeDetail {
			detailSource := result.PublicDetail
			if omlxMetalOOM {
				detailSource = fmt.Sprintf(
					"%s: %s suggested_actions=%s",
					omlxClass.Code,
					omlxClass.Summary,
					strings.Join(omlxClass.SuggestedActions, ","),
				)
			} else if detailSource == "" && result.QuotaLimit != nil {
				detailSource = provider.FormatQuotaWaitReason(spec.Provider, result.QuotaLimit.ResetsAt)
			}
			failure.Detail = provider.FormatFailureDetail(detailSource, result.Diagnostics)
		}
		payload := map[string]any{"code": "RUNTIME_EXECUTION_FAILED", "message": "Runtime execution failed", "retryable": result.Retryable || omlxMetalOOM, "failure": failure}
		if diagnostics := result.Diagnostics.Sanitized(); diagnostics != nil {
			payload["diagnostics"] = diagnostics
			if spec.Provider == "codex" && (diagnostics.Signal != "" || diagnostics.ExitCode != nil) {
				payload["message"] = "codex process exited"
			}
		}
		return terminalWithUsage(payload, spec, result, features)
	}
	sessionID := result.SessionID
	if sessionID == "" {
		sessionID = spec.ResumeSessionID
	}
	var session map[string]any
	switch spec.Provider {
	case "codex", "antigravity", "acp", "gemini", "cursor", "opencode", "hermes", "dsh":
		session = map[string]any{"threadId": sessionID}
	case "claude", "pi":
		session = map[string]any{"provider": spec.Provider, "sessionId": sessionID, "lingerMaterialized": true}
	default:
		session = map[string]any{"threadId": sessionID}
	}
	runPayload := map[string]any{"type": "run", "final_response": result.Output, "session": session}
	if worktreeSummary != nil {
		runPayload["worktree_summary"] = worktreeSummary
	}
	return terminalWithUsage(runPayload, spec, result, features)
}
