package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// SystemTelemetryProvider samples rootless host hardware and local LLM
// inference telemetry on this Computer.
type SystemTelemetryProvider interface {
	Sample(ctx context.Context) (wire.SystemTelemetrySnapshot, error)
}

func (d *Daemon) handleSystemTelemetryCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilitySystemTelemetry
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid system telemetry command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid system telemetry command expiry")
	}
	sendFailed := func(code, message string, retryable bool) error {
		frame := wire.CapabilitySystemTelemetryFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindSystemTelemetry,
			Action:          request.Action,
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
			Type:            protocol.EventCapabilitySystemTelemetryFailed,
			ProtocolVersion: command.ProtocolVersion,
			CommandID:       command.CommandID,
			RunnerID:        command.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: command.ConnectionEpoch,
			SentAt:          time.Now().UTC(),
			Payload:         payload,
		})
	}

	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("SYSTEM_TELEMETRY_FORBIDDEN", "This Computer does not belong to the owner.", false)
	case !expiresAt.After(time.Now()):
		return sendFailed("SYSTEM_TELEMETRY_EXPIRED", "The system telemetry request expired; try again.", true)
	case request.Action != "snapshot":
		return sendFailed("SYSTEM_TELEMETRY_INVALID", "Unsupported system telemetry action.", false)
	case d.systemTelemetry == nil:
		return sendFailed("SYSTEM_TELEMETRY_UNSUPPORTED", "System telemetry is not enabled on this Computer.", false)
	}

	commandCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()

	if d.localAiControl != nil {
		d.localAiControl.NoteTelemetryDemand()
	}
	snapshot, err := d.systemTelemetry.Sample(commandCtx)
	if err != nil {
		slog.Warn("system_telemetry.sample_failed", "error", err)
		return sendFailed("SYSTEM_TELEMETRY_FAILED", "Could not sample system telemetry on this Computer.", true)
	}
	if !d.systemTelemetryPinnedSource.Load() {
		snapshot.Hardware.Memory.PinnedRetrievalSource = ""
	}

	frame := wire.CapabilitySystemTelemetrySucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindSystemTelemetry,
		Action:          request.Action,
		Outcome:         wire.OutcomeSucceeded,
		Telemetry:       snapshot,
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilitySystemTelemetrySucceeded,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		RunnerID:        command.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func (d *Daemon) observeOperationTelemetry(command protocol.Command, payload json.RawMessage) {
	if d.telemetryTracker == nil || len(payload) == 0 {
		return
	}
	switch payloadType(payload) {
	case "run.started":
		clientLabel := telemetryClientLabel(command.RuntimeType)
		d.telemetryTracker.BeginRequest(command.OperationID, clientLabel, command.RuntimeType, command.RuntimeType, 0)
		d.activeMu.Lock()
		if active := d.activeOperations[command.OperationID]; active != nil && active.telemetryStartedAt.IsZero() {
			active.telemetryStartedAt = time.Now()
		}
		d.activeMu.Unlock()
	case "message.delta":
		var frame struct {
			ObservedAtUnixMs int64 `json:"observed_at_unix_ms"`
		}
		observed := time.Now()
		if json.Unmarshal(payload, &frame) == nil && frame.ObservedAtUnixMs > 0 {
			observed = time.UnixMilli(frame.ObservedAtUnixMs)
		}
		d.telemetryTracker.MarkFirstToken(command.OperationID, observed)
	case "model.responded":
		var frame struct {
			Model             string `json:"model"`
			Engine            string `json:"engine"`
			StartedAtUnixMs   int64  `json:"started_at_unix_ms"`
			FirstItemAtUnixMs int64  `json:"first_item_at_unix_ms"`
			RespondedAtUnixMs int64  `json:"responded_at_unix_ms"`
			KVDegradedReason  string `json:"kv_degraded_reason"`
			Usage             struct {
				Input      int64 `json:"input"`
				CacheRead  int64 `json:"cache_read"`
				CacheWrite int64 `json:"cache_write"`
				Output     int64 `json:"output"`
				Reasoning  int64 `json:"reasoning"`
			} `json:"usage"`
		}
		if json.Unmarshal(payload, &frame) != nil {
			return
		}
		modelID := strings.TrimSpace(frame.Model)
		if modelID == "" {
			modelID = command.RuntimeType
		}
		var startedAt, firstAt, completedAt time.Time
		if frame.StartedAtUnixMs > 0 {
			startedAt = time.UnixMilli(frame.StartedAtUnixMs)
		}
		if frame.FirstItemAtUnixMs > 0 {
			firstAt = time.UnixMilli(frame.FirstItemAtUnixMs)
		}
		if frame.RespondedAtUnixMs > 0 {
			completedAt = time.UnixMilli(frame.RespondedAtUnixMs)
		}
		promptTokens := max(frame.Usage.Input, 0) + max(frame.Usage.CacheRead, 0) + max(frame.Usage.CacheWrite, 0)
		outTokens := max(frame.Usage.Output, 0)
		contextWindow := d.resolveTelemetryContextWindow(command.RuntimeType, modelID)
		rollupEngine := d.resolveTelemetryRollupEngine(command.RuntimeType, modelID, frame.Engine)
		d.telemetryTracker.RecordModelResponseDetail(telemetry.ModelResponseRecord{
			ID:                  command.OperationID,
			Client:              telemetryClientLabel(command.RuntimeType),
			ModelID:             modelID,
			ModelName:           modelID,
			Engine:              rollupEngine,
			StartedAt:           startedAt,
			FirstItemAt:         firstAt,
			CompletedAt:         completedAt,
			PromptTokens:        promptTokens,
			CachedTokens:        max(frame.Usage.CacheRead, 0),
			OutputTokens:        outTokens,
			ContextPromptTokens: promptTokens,
			ContextOutputTokens: outTokens,
			ContextWindow:       contextWindow,
		})
		d.activeMu.Lock()
		if active := d.activeOperations[command.OperationID]; active != nil {
			active.telemetryModelResponses++
			active.telemetryRecordedTokens += promptTokens + outTokens
		}
		d.activeMu.Unlock()
		var ttftMs, decodeTokS *float64
		if !startedAt.IsZero() && !firstAt.IsZero() && !firstAt.Before(startedAt) {
			v := float64(firstAt.Sub(startedAt).Milliseconds())
			ttftMs = &v
		}
		decodeStart := firstAt
		if decodeStart.IsZero() {
			decodeStart = startedAt
		}
		if outTokens > 0 && !decodeStart.IsZero() && !completedAt.IsZero() && completedAt.After(decodeStart) {
			rate := float64(outTokens) / completedAt.Sub(decodeStart).Seconds()
			decodeTokS = &rate
		}
		d.recordHealthResponse(daemonHealthResponseSample{
			Timestamp:        completedAt,
			ModelID:          modelID,
			Engine:           d.resolveLocalPiEngine(command.RuntimeType, modelID),
			WorkloadGroup:    healthWorkloadInteractive,
			PromptTokens:     promptTokens,
			CachedTokens:     max(frame.Usage.CacheRead, 0),
			CompletionTokens: outTokens,
			ReasoningTokens:  max(frame.Usage.Reasoning, 0),
			DecodeTokS:       decodeTokS,
			TTFTMs:           ttftMs,
			QueueWaitMs:      d.consumeActiveOperationQueueWait(command.OperationID),
			KVDegradedReason: frame.KVDegradedReason,
		})
	}
}

// recordOperationTerminalTelemetry ensures the system telemetry token ledger
// records cumulative Usage totals even when a multi-step Operation omitted
// EventModelResponse / LastUsage (or emitted only a single-step usage_update
// reading smaller than total turn tokens), while omitting ContextUsedPct when
// single-step occupancy is unavailable.
func (d *Daemon) recordOperationTerminalTelemetry(
	command protocol.Command,
	spec provider.OperationSpec,
	result provider.Result,
	observedResponses int,
	observedTokens int64,
	startedAt time.Time,
) {
	if d.telemetryTracker == nil {
		return
	}
	models := make([]string, 0, len(result.Usage))
	var totalResultTokens int64
	for model, counts := range result.Usage {
		inputTokens := max(counts.Input, 0) + max(counts.CacheRead, 0) + max(counts.CacheWrite, 0)
		out := max(counts.Output, 0)
		if inputTokens+out <= 0 {
			continue
		}
		models = append(models, model)
		totalResultTokens += inputTokens + out
	}
	sort.Strings(models)
	if observedResponses == 0 && len(models) > 0 {
		completedAt := time.Now()
		clientLabel := telemetryClientLabel(command.RuntimeType)
		for i, model := range models {
			counts := result.Usage[model]
			inputTokens := max(counts.Input, 0) + max(counts.CacheRead, 0) + max(counts.CacheWrite, 0)
			cached := max(counts.CacheRead, 0)
			out := max(counts.Output, 0)
			var ctxPrompt, ctxOut int64
			if last, ok := result.LastUsage[model]; ok {
				lastPrompt := max(last.Input, 0) + max(last.CacheRead, 0) + max(last.CacheWrite, 0)
				lastOut := max(last.Output, 0)
				if lastPrompt+lastOut > 0 {
					ctxPrompt = lastPrompt
					ctxOut = lastOut
				}
			}
			reqID := command.OperationID
			if i > 0 {
				reqID = command.OperationID + ":" + model
			}
			modelID := strings.TrimSpace(model)
			if modelID == "" {
				modelID = nonEmptyString(spec.Model, command.RuntimeType)
			}
			contextWindow := d.resolveTelemetryContextWindow(command.RuntimeType, modelID)
			d.telemetryTracker.RecordModelResponseDetail(telemetry.ModelResponseRecord{
				ID:                  reqID,
				Client:              clientLabel,
				ModelID:             modelID,
				ModelName:           modelID,
				Engine:              d.resolveTelemetryRollupEngine(command.RuntimeType, modelID, ""),
				StartedAt:           startedAt,
				CompletedAt:         completedAt,
				PromptTokens:        inputTokens,
				CachedTokens:        cached,
				OutputTokens:        out,
				ContextPromptTokens: ctxPrompt,
				ContextOutputTokens: ctxOut,
				ContextWindow:       contextWindow,
			})
		}
	} else if observedResponses > 0 && totalResultTokens > observedTokens {
		remainder := uint64(totalResultTokens - observedTokens)
		if len(models) == 1 {
			d.telemetryTracker.AddTrackedModelTokens(models[0], remainder)
		} else {
			d.telemetryTracker.AddSessionTokens(remainder)
		}
	}
	d.telemetryTracker.FinishRequest(command.OperationID)
}

func (d *Daemon) resolveTelemetryContextWindow(runtimeType, modelID string) uint64 {
	rt := strings.TrimSpace(runtimeType)
	model := strings.TrimSpace(modelID)
	if rt == "" {
		return 0
	}
	if localWindow := d.resolveLocalModelContextWindow(rt, model, 0); localWindow > 0 {
		return uint64(localWindow)
	}
	d.inventoryMu.RLock()
	rawDiag := append([]byte(nil), d.runtimeDiagnostics...)
	d.inventoryMu.RUnlock()
	if len(rawDiag) == 0 {
		return 0
	}
	var diagnostics []struct {
		Type   string `json:"type"`
		Models []struct {
			ID            string `json:"id"`
			IsDefault     bool   `json:"is_default"`
			ContextWindow int64  `json:"context_window"`
			Link          string `json:"link"`
		} `json:"models"`
	}
	if json.Unmarshal(rawDiag, &diagnostics) != nil {
		return 0
	}
	normalizedTarget := model
	if rt == "pi" {
		normalizedTarget = localmodels.NormalizeLocalPiModel(model)
	}
	for _, entry := range diagnostics {
		if entry.Type != rt || len(entry.Models) == 0 {
			continue
		}
		matchedIndex := -1
		for i, candidate := range entry.Models {
			if candidate.ID == model ||
				(rt == "pi" && normalizedTarget != "" && localmodels.NormalizeLocalPiModel(candidate.ID) == normalizedTarget) {
				matchedIndex = i
				break
			}
		}
		if matchedIndex == -1 && (model == "" || model == rt || model == rt+"-default") {
			for i, candidate := range entry.Models {
				if candidate.IsDefault {
					matchedIndex = i
					break
				}
			}
			if matchedIndex == -1 {
				matchedIndex = 0
			}
		}
		if matchedIndex == -1 {
			return 0
		}
		matched := entry.Models[matchedIndex]
		if matched.ContextWindow > 0 {
			return uint64(matched.ContextWindow)
		}
		if rt == "claude" && strings.TrimSpace(matched.Link) == "subscription" {
			if strings.HasSuffix(matched.ID, "[1m]") {
				return 1_000_000
			}
			return 200_000
		}
		return 0
	}
	return 0
}

func (d *Daemon) resolveTelemetryRollupEngine(runtimeType, modelID, explicitEngine string) string {
	if localEngine := strings.TrimSpace(d.resolveLocalPiEngine(runtimeType, modelID)); localEngine != "" {
		return localEngine
	}
	if eng := strings.TrimSpace(explicitEngine); eng != "" && !strings.EqualFold(eng, "local") && !strings.EqualFold(eng, "pi") {
		return eng
	}
	switch rt := strings.ToLower(strings.TrimSpace(runtimeType)); rt {
	case "", "pi":
		return ""
	default:
		return rt
	}
}

func telemetryClientLabel(runtimeType string) string {
	switch strings.ToLower(strings.TrimSpace(runtimeType)) {
	case "pi":
		return "Pi Agent"
	case "claude":
		return "Claude Code"
	case "codex":
		return "Codex"
	case "antigravity":
		return "Antigravity"
	default:
		return "Local Agent"
	}
}
