package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

// modelInvokeLogReasonLimit keeps a failed call's log line short; the full
// receipt reason still goes to the Agent Service.
const modelInvokeLogReasonLimit = 300

// serviceFeatureModelInvokeOutcomes in runner.welcome's service_features says
// the Agent Service accepts context_too_long and unsupported outcomes on
// executed model_invoke. Older services close the connection on them.
const serviceFeatureModelInvokeOutcomes = "model_invoke_outcomes"

// serviceFeatureModelInvokeDelta in runner.welcome's service_features says the
// Agent Service accepts model_invoke.delta frames streamed during a call.
const serviceFeatureModelInvokeDelta = "model_invoke_delta"

// serviceFeatureModelInvokeFailureCode in runner.welcome's service_features
// says the Agent Service accepts structured failure_code on ModelInvoked.
const serviceFeatureModelInvokeFailureCode = "model_invoke_failure_code"

// modelInvokeDeltaMaxChunkBytes bounds one streamed model_invoke.delta payload
// below the contract's 65536-byte limit.
const modelInvokeDeltaMaxChunkBytes = 32 << 10

// ModelInvoker runs one execute model_invoke on a local Runtime.
type ModelInvoker interface {
	Invoke(ctx context.Context, request provider.ModelInvokeRequest) provider.ModelInvokeResult
	// Close stops the processes it keeps between calls.
	Close()
}

// modelInvoke is the Daemon's record of one in-flight model invocation. It has no
// Context, takes no Operation slot and is never written to the ledger: a lost
// connection or a drain kills its process and nobody replays it.
type modelInvoke struct {
	id     string
	cancel context.CancelFunc
}

type modelInvokeRequest struct {
	InvokeID                  string                     `json:"invoke_id"`
	Model                     string                     `json:"model"`
	Mode                      string                     `json:"mode"`
	ReasoningEffort           string                     `json:"reasoning_effort"`
	Instructions              string                     `json:"instructions"`
	Input                     string                     `json:"input"`
	OutputSchema              json.RawMessage            `json:"output_schema"`
	WorkspaceFiles            []provider.ModelInvokeFile `json:"workspace_files"`
	TimeoutMS                 int64                      `json:"timeout_ms"`
	MaxOutputChars            int                        `json:"max_output_chars"`
	Temperature               *float64                   `json:"temperature,omitempty"`
	MaxTokens                 int                        `json:"max_tokens,omitempty"`
	SessionKey                string                     `json:"session_key"`
	ExpectedSessionInstanceID string                     `json:"expected_session_instance_id,omitempty"`
	WakeLocalModel            *bool                      `json:"wake_local_model,omitempty"`
	StreamDeltas              bool                       `json:"stream_deltas,omitempty"`
	QueueWaitMs               *uint64                    `json:"queue_wait_ms,omitempty"`
	Warmup                    bool                       `json:"warmup,omitempty"`
	Ephemeral                 bool                       `json:"ephemeral,omitempty"`
	Incognito                 bool                       `json:"incognito,omitempty"`
	PureProbe                 bool                       `json:"pure_probe,omitempty"`
	OMLXCacheOff              bool                       `json:"omlx_cache_off,omitempty"`
}

func (r modelInvokeRequest) wakeLocalModel() bool {
	return r.WakeLocalModel == nil || *r.WakeLocalModel
}

func (r modelInvokeRequest) isEphemeralChat() bool {
	if r.Warmup {
		return false
	}
	return r.Ephemeral || r.Incognito || r.PureProbe || r.OMLXCacheOff
}

// handleModelInvoke admits one model call and runs it off the receive loop.
// The Agent Service's model scheduler decides how many run at once; a call the
// Daemon refuses is answered at once and nothing is queued.
func (d *Daemon) handleModelInvoke(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request modelInvokeRequest
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return fmt.Errorf("decode model invocation: %w", err)
	}
	if request.InvokeID == "" {
		return errors.New("model invocation is incomplete")
	}
	receivedAt := time.Now()
	slog.Info("runner.model.invoke", "phase", "received", "invoke_id", request.InvokeID,
		"agent_id", command.AgentID, "runtime_type", command.RuntimeType, "model", request.Model, "mode", request.Mode)
	d.admissionMu.Lock()
	result, blockedFailureCode := d.modelInvokeBlockedWithCode(command, request)
	var entry *modelInvoke
	var invokeCtx context.Context
	if result.Outcome == "" {
		d.modelInvokeMu.Lock()
		if d.modelInvokes[request.InvokeID] != nil {
			result = provider.ModelInvokeResult{Outcome: provider.ModelInvokeFailed, Reason: "Model invocation is already running"}
			blockedFailureCode = "failed"
		} else {
			var cancel context.CancelFunc
			invokeCtx, cancel = context.WithCancel(ctx)
			entry = &modelInvoke{id: request.InvokeID, cancel: cancel}
			d.modelInvokes[request.InvokeID] = entry
		}
		d.modelInvokeMu.Unlock()
	}
	if entry != nil {
		d.cancelRoomPrefixWarmup()
	}
	d.admissionMu.Unlock()
	if entry == nil {
		if blockedFailureCode == "local_model_standby" {
			d.recordHealthStandbyReject(nonEmptyString(request.Model, command.RuntimeType), d.resolveLocalPiEngine(command.RuntimeType, request.Model), healthWorkloadBackground)
		}
		return d.sendModelInvokedWithFailureCode(ctx, stream, command, request.InvokeID, result, blockedFailureCode, time.Since(receivedAt))
	}
	d.preparationWG.Add(1)
	go func() {
		defer d.preparationWG.Done()
		d.runModelInvoke(invokeCtx, stream, command, request, entry, receivedAt)
	}()
	return nil
}

// modelInvokeBlocked returns the outcome for a call the Daemon must refuse, or
// an empty result. The caller holds admissionMu.
func (d *Daemon) modelInvokeBlocked(command protocol.Command, request modelInvokeRequest) provider.ModelInvokeResult {
	res, _ := d.modelInvokeBlockedWithCode(command, request)
	return res
}

func (d *Daemon) modelInvokeBlockedWithCode(command protocol.Command, request modelInvokeRequest) (provider.ModelInvokeResult, string) {
	if d.draining {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeUnavailable, Reason: "Local Computer Daemon is draining"}, "daemon_draining"
	}
	d.activeMu.Lock()
	stopped := d.locallyStopped[command.AgentID]
	d.activeMu.Unlock()
	if stopped {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeUnavailable, Reason: "Agent Runner is locally stopped"}, "agent_locally_stopped"
	}
	if d.runtimeCleanupUnconfirmed(command.RuntimeType) {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeRuntimeUnavailable, Reason: cleanupUnconfirmedMessage}, "runtime_unavailable"
	}
	if d.modelInvoker == nil {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeRuntimeUnavailable, Reason: "Model invocation is unavailable"}, "runtime_unavailable"
	}
	if request.Model == "" && d.modelInvokeUnready != nil && d.modelInvokeUnready(command.RuntimeType) {
		if !request.wakeLocalModel() {
			if command.RuntimeType == "pi" {
				if arbErr := d.checkLocalModelArbiterExecution(""); arbErr != nil {
					return localModelInvokeFailure(context.Background(), "", arbErr), "runtime_unavailable"
				}
			}
			return provider.ModelInvokeResult{Outcome: provider.ModelInvokeUnavailable, Reason: "Local model is on standby"}, "local_model_standby"
		}
		// When wake_local_model=true and a wakeable default local model (or an
		// in-flight unload/restart transition) exists, let the unified wait +
		// Ensure + concrete-model lease path wake and pin it instead of failing
		// early on LibraryOnly=true.
		if command.RuntimeType != "pi" || !d.canWakeDefaultLocalModel() {
			return provider.ModelInvokeResult{Outcome: provider.ModelInvokeRuntimeUnavailable, Reason: "The Runtime has no loaded model"}, "runtime_unavailable"
		}
	}
	if reason := invalidModelInvokeRequest(request); reason != "" {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeFailed, Reason: reason}, "failed"
	}
	return provider.ModelInvokeResult{}, ""
}

// invalidModelInvokeRequest restates the schema's cross-field rules so a call
// the Agent should never send fails instead of running.
func invalidModelInvokeRequest(request modelInvokeRequest) string {
	switch request.ReasoningEffort {
	case "none", "low", "medium", "high":
	default:
		return "Model invocation reasoning effort is invalid"
	}
	switch request.Mode {
	case provider.ModelInvokeStructured:
		var schema map[string]any
		if json.Unmarshal(request.OutputSchema, &schema) != nil || schema == nil {
			return "Structured model invocation requires an output schema"
		}
	case provider.ModelInvokeText:
	case provider.ModelInvokeWorkspace:
	default:
		return "Model invocation mode is invalid"
	}
	if request.Mode != provider.ModelInvokeWorkspace && len(request.WorkspaceFiles) != 0 {
		return "Only workspace model invocations carry files"
	}
	if request.Input == "" {
		return "Model invocation input is empty"
	}
	if request.Temperature != nil {
		t := *request.Temperature
		if math.IsNaN(t) || math.IsInf(t, 0) || t < 0 || t > 2 {
			return "Model invocation temperature must be between 0 and 2"
		}
	}
	if request.MaxTokens < 0 || request.MaxTokens > 131072 {
		return "Model invocation max_tokens is out of range"
	}
	return ""
}

func (d *Daemon) runModelInvoke(ctx context.Context, stream transport.Stream, command protocol.Command, request modelInvokeRequest, entry *modelInvoke, receivedAt time.Time) {
	slog.Info("runner.model.invoke", "phase", "started", "invoke_id", entry.id)
	invokeModel := request.Model
	if invokeModel == "" {
		invokeModel = command.RuntimeType
	}
	if d.telemetryTracker != nil {
		d.telemetryTracker.BeginRequest(entry.id, telemetryClientLabel(command.RuntimeType), invokeModel, invokeModel, 0)
	}
	var result provider.ModelInvokeResult
	var invokeFailureCode string
	var gatewayMs float64
	if command.RuntimeType == "pi" && isPiDefault(request.Model) && d.modelSource != nil {
		if source, err := d.modelSource.Status(ctx); err == nil && source.Mode == "local" {
			request.Model = managedPiSelector(command.RuntimeType, request.Model, source.RuntimeModel)
		}
	}
	wake := request.wakeLocalModel()
	workloadGroup := healthWorkloadInteractive
	if !wake {
		workloadGroup = healthWorkloadBackground
	}
	localEngine := d.resolveLocalPiEngine(command.RuntimeType, request.Model)
	if !wake {
		// Take the use lease before checking health so an idle sweeper tick
		// cannot start unloading the model between IsLoadedHealthy and Invoke,
		// and pin the leased concrete local model ID so Pi never drifts to a
		// different default model. Distinguish MemoryArbiter denials from
		// standby so active exclusive workloads are not misclassified as standby.
		leasedModel, releaseLocalModel, healthy, arbiterErr := d.acquireLocalModelUseForHealthyCheckWithArbiter(ctx, command.RuntimeType, request.Model)
		effectiveModel := request.Model
		if leasedModel != "" {
			effectiveModel = leasedModel
		}
		if arbiterErr != nil {
			releaseLocalModel()
			result = localModelInvokeFailure(ctx, "", arbiterErr)
			invokeFailureCode = localModelArbiterFailureCode(ctx)
		} else if !healthy {
			releaseLocalModel()
			result = provider.ModelInvokeResult{Outcome: provider.ModelInvokeUnavailable, Reason: "Local model is on standby"}
			invokeFailureCode = "local_model_standby"
			d.recordHealthStandbyReject(invokeModel, localEngine, workloadGroup)
		} else if failureCode, err := d.ensureModelGateway(ctx, command.RuntimeType, effectiveModel, false); err != nil {
			releaseLocalModel()
			result = modelGatewayInvokeFailure(ctx, failureCode, err)
			invokeFailureCode = modelGatewayFailureCode(ctx, failureCode)
		} else {
			gatewayMs = float64(max(time.Since(receivedAt).Milliseconds(), 0))
			result = d.invokeModelWithLease(ctx, stream, command, request, effectiveModel, entry, releaseLocalModel)
		}
	} else {
		// Ensure model gateway first, then enforce the hard local-model lease
		// invariant: wait for unloading/restarting transitions, ensure loaded,
		// confirm an active use lease, and pin the concrete leased model ID.
		if failureCode, err := d.ensureModelGateway(ctx, command.RuntimeType, request.Model, false); err != nil {
			result = modelGatewayInvokeFailure(ctx, failureCode, err)
			invokeFailureCode = modelGatewayFailureCode(ctx, failureCode)
		} else if leasedModel, releaseLocalModel, failureCode, err := d.ensureAndAcquireLocalModelUse(ctx, command.RuntimeType, request.Model); err != nil {
			result = localModelInvokeFailure(ctx, failureCode, err)
			if failureCode == airgap.FailureCodeCloudModelBlocked {
				invokeFailureCode = failureCode
			} else if _, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
				invokeFailureCode = localModelArbiterFailureCode(ctx)
			} else {
				invokeFailureCode = localModelLoadFailureCode(ctx)
			}
		} else {
			effectiveModel := request.Model
			if leasedModel != "" {
				effectiveModel = leasedModel
			}
			gatewayMs = float64(max(time.Since(receivedAt).Milliseconds(), 0))
			result = d.invokeModelWithLease(ctx, stream, command, request, effectiveModel, entry, releaseLocalModel)
		}
	}
	completedAt := time.Now()
	reportedModel := result.Model
	if reportedModel == "" {
		reportedModel = invokeModel
	}
	if localEngine == "" && command.RuntimeType == "pi" {
		localEngine = d.resolveLocalPiEngine(command.RuntimeType, reportedModel)
	}
	if result.Usage != nil {
		promptTokens := max(result.Usage.InputTokens, max(result.Usage.CachedInputTokens, 0)+max(result.Usage.CacheWriteInputTokens, 0))
		outTokens := max(result.Usage.OutputTokens, 0)
		if d.telemetryTracker != nil {
			contextWindow := d.resolveTelemetryContextWindow(command.RuntimeType, reportedModel)
			var ctxPromptTokens, ctxOutTokens int64
			if result.LastUsage != nil {
				ctxPromptTokens = max(result.LastUsage.InputTokens, max(result.LastUsage.CachedInputTokens, 0)+max(result.LastUsage.CacheWriteInputTokens, 0))
				ctxOutTokens = max(result.LastUsage.OutputTokens, 0)
			} else if !result.LastUsageUnavailable {
				ctxPromptTokens = promptTokens
				ctxOutTokens = outTokens
			}
			d.telemetryTracker.RecordModelResponseWithContextUsage(
				entry.id,
				telemetryClientLabel(command.RuntimeType),
				reportedModel,
				reportedModel,
				receivedAt,
				time.Time{},
				completedAt,
				promptTokens,
				max(result.Usage.CachedInputTokens, 0),
				outTokens,
				ctxPromptTokens,
				ctxOutTokens,
				gatewayMs,
				contextWindow,
			)
		}
		var decodeTokS *float64
		decodeMs := float64(max(completedAt.Sub(receivedAt).Milliseconds(), 0)) - gatewayMs
		if outTokens > 0 && decodeMs > 0 {
			rate := float64(outTokens) / (decodeMs / 1000.0)
			decodeTokS = &rate
		}
		d.recordHealthResponse(daemonHealthResponseSample{
			Timestamp:        completedAt,
			ModelID:          reportedModel,
			Engine:           localEngine,
			WorkloadGroup:    workloadGroup,
			PromptTokens:     promptTokens,
			CachedTokens:     max(result.Usage.CachedInputTokens, 0),
			CompletionTokens: outTokens,
			ReasoningTokens:  max(result.Usage.ReasoningTokens, 0),
			DecodeTokS:       decodeTokS,
			QueueWaitMs:      request.QueueWaitMs,
		})
	} else if d.telemetryTracker != nil {
		d.telemetryTracker.FinishRequest(entry.id)
	}
	if invokeFailureCode != "local_model_standby" {
		switch result.Outcome {
		case provider.ModelInvokeCompleted:
		case provider.ModelInvokeCanceled:
			d.recordHealthTerminal(reportedModel, localEngine, workloadGroup, false, true, false)
		default:
			d.recordHealthTerminal(reportedModel, localEngine, workloadGroup, true, false, false)
		}
	}
	entry.cancel()
	d.modelInvokeMu.Lock()
	if d.modelInvokes[entry.id] == entry {
		delete(d.modelInvokes, entry.id)
	}
	d.modelInvokeMu.Unlock()
	if err := d.sendModelInvokedWithFailureCode(context.WithoutCancel(ctx), stream, command, entry.id, result, invokeFailureCode, time.Since(receivedAt)); err != nil {
		slog.Debug("runner.model.invoke receipt unavailable", "invoke_id", entry.id)
	}
}

func (d *Daemon) invokeModelWithLease(ctx context.Context, stream transport.Stream, command protocol.Command, request modelInvokeRequest, effectiveModel string, entry *modelInvoke, releaseLocalModel func()) provider.ModelInvokeResult {
	defer releaseLocalModel()
	binding := d.resolvePiModel(command.RuntimeType, effectiveModel)
	piDir, model := binding.Directory, binding.Selector(effectiveModel)
	var envOverrides map[string]string
	if piDir != "" {
		envOverrides = map[string]string{"PI_CODING_AGENT_DIR": piDir}
	}
	caps := binding.PiCapabilities
	piNativeJSONSchema := caps.SupportsNativeJSONSchema(request.StreamDeltas)
	reasoningEffort := caps.InvokeThinking(request.ReasoningEffort, request.StreamDeltas, request.Mode == provider.ModelInvokeStructured && piNativeJSONSchema)
	piDisableThinking := d.piShouldDisableThinking(command.RuntimeType, model, request.ReasoningEffort, reasoningEffort)
	timeout := time.Duration(request.TimeoutMS) * time.Millisecond
	invokeCtx, cancelInvoke := context.WithTimeout(ctx, provider.ModelInvokeTimeout(timeout))
	var (
		finished    atomic.Bool
		deltaMu     sync.Mutex
		deltaClosed bool
	)
	defer func() {
		finished.Store(true)
		cancelInvoke()
		// Wait for any in-flight onDelta call that entered before finished was
		// set (unblocked by cancelInvoke) so no model_invoke.delta can race
		// after the terminal executed:model_invoke event.
		deltaMu.Lock()
		deltaClosed = true
		deltaMu.Unlock()
	}()
	if command.RuntimeType == "pi" && !request.StreamDeltas && request.ExpectedSessionInstanceID == "" {
		if waitErr := d.WaitForLocalUnifiedMemoryIdle(invokeCtx, model); waitErr != nil {
			if ctx.Err() != nil {
				return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCanceled, Reason: "Model invocation was canceled"}
			}
			return provider.ModelInvokeResult{Outcome: provider.ModelInvokeTimedOut, Reason: "Model invocation timed out"}
		}
	}
	var onDelta func(string)
	if request.StreamDeltas && d.modelInvokeDelta.Load() && stream != nil {
		var seq atomic.Int64
		onDelta = func(chunk string) {
			if chunk == "" || finished.Load() || invokeCtx.Err() != nil {
				return
			}
			deltaMu.Lock()
			defer deltaMu.Unlock()
			if deltaClosed || finished.Load() || invokeCtx.Err() != nil {
				return
			}
			for len(chunk) > 0 {
				if finished.Load() || invokeCtx.Err() != nil {
					return
				}
				part := chunk
				if len(part) > modelInvokeDeltaMaxChunkBytes {
					part = sliceUTF8Prefix(chunk, modelInvokeDeltaMaxChunkBytes)
					if part == "" {
						return
					}
				}
				chunk = chunk[len(part):]
				n := seq.Add(1) - 1
				if err := d.sendModelInvokeDelta(invokeCtx, stream, command, entry.id, n, part); err != nil {
					return
				}
			}
		}
	}
	effectiveTemp := request.Temperature
	effectiveMaxTokens := request.MaxTokens
	if command.RuntimeType == "pi" && localmodels.IsLocalRuntimeModel(model) {
		if presetProvider, ok := d.localModels.(localModelPresetProvider); ok {
			if preset, found := presetProvider.PresetForRuntimeModel(model); found {
				if effectiveTemp == nil && preset.Temperature != nil {
					v := *preset.Temperature
					effectiveTemp = &v
				}
				if effectiveMaxTokens <= 0 && preset.MaxTokens != nil && *preset.MaxTokens > 0 {
					ctxWin := d.resolveLocalModelContextWindow(command.RuntimeType, model, 0)
					effectiveMaxTokens = int(localmodels.ClampPresetMaxTokensToContext(*preset.MaxTokens, uint64(max(ctxWin, 0))))
				}
			}
		}
	}
	var inferencePriority string
	if command.RuntimeType == "pi" && native.IsManagedLocalKitModel(model) {
		if request.StreamDeltas || request.ExpectedSessionInstanceID != "" {
			inferencePriority = native.SkydivePriorityForeground
		} else {
			inferencePriority = native.SkydivePriorityBackground
		}
	}
	invokeReq := provider.ModelInvokeRequest{
		RuntimeType: command.RuntimeType, Model: model, Mode: request.Mode, ReasoningEffort: reasoningEffort,
		Instructions: request.Instructions, Input: request.Input, OutputSchema: request.OutputSchema,
		WorkspaceFiles: request.WorkspaceFiles, Timeout: timeout,
		SessionKey: request.SessionKey, ExpectedSessionInstanceID: request.ExpectedSessionInstanceID, MaxOutputChars: request.MaxOutputChars,
		PiNativeJSONSchema: piNativeJSONSchema,
		Temperature:        filterModelInvokeTemperature(command.RuntimeType, model, effectiveTemp),
		MaxTokens:          effectiveMaxTokens,
		PiDisableThinking:  piDisableThinking,
		LocalEngine:        caps.Engine,
		LocalOnly:          command.RuntimeType == "pi" && native.IsLocalManagedPiModel(model),
		OMLXCacheOff:       request.isEphemeralChat(),
		OMLXController:     d.omlxRequestController(),
		InferencePriority:  inferencePriority,
		Environment:        envOverrides,
		StreamDeltas:       request.StreamDeltas,
		Warmup:             request.Warmup,
		OnDelta:            onDelta,
	}
	if request.Mode == provider.ModelInvokeStructured && !request.StreamDeltas && request.SessionKey == "" {
		invokeReq.PiPromptExceedsContext = binding.PromptExceedsContext
	}
	result := d.networkUnavailableModelInvoke(ctx, entry.id, command.RuntimeType, model, d.modelInvoker.Invoke(ctx, invokeReq))
	if piNativeJSONSchema &&
		request.Mode == provider.ModelInvokeStructured &&
		!request.StreamDeltas &&
		result.Outcome == provider.ModelInvokeFailed &&
		!result.SessionMismatch &&
		ctx.Err() == nil &&
		invokeCtx.Err() == nil {
		// Some OpenAI-compatible proxies/servers reject complex or long
		// response_format json_schema calls with HTTP 502 while handling the
		// exact same prompt cleanly under prompt-level schema instructions.
		fallbackReq := invokeReq
		fallbackReq.PiNativeJSONSchema = false
		if deadline, ok := invokeCtx.Deadline(); ok {
			remaining := time.Until(deadline)
			if remaining <= 0 {
				return result
			}
			fallbackReq.Timeout = remaining
		}
		slog.Warn("runner.model.invoke.native_schema_fallback",
			"invoke_id", entry.id,
			"model", model,
			"reason", result.Reason,
		)
		result = d.networkUnavailableModelInvoke(ctx, entry.id, command.RuntimeType, model, d.modelInvoker.Invoke(ctx, fallbackReq))
	}
	return result
}

func sliceUTF8Prefix(text string, maxBytes int) string {
	if len(text) <= maxBytes {
		return text
	}
	end := maxBytes
	for end > 0 && (text[end]&0xc0) == 0x80 {
		end--
	}
	return text[:end]
}

func (d *Daemon) sendModelInvokeDelta(ctx context.Context, stream transport.Stream, command protocol.Command, invokeID string, seq int64, delta string) error {
	payload := map[string]any{
		"type":       wire.TypeModelInvokeDelta,
		"command_id": command.CommandID,
		"runner_id":  command.RunnerID,
		"invoke_id":  invokeID,
		"seq":        seq,
		"delta":      delta,
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventModelInvokeDelta,
		ProtocolVersion: command.ProtocolVersion,
		CommandID:       command.CommandID,
		SentAt:          time.Now().UTC(),
		Payload:         mustJSON(payload),
	})
}

// localModelInvokeFailure answers a Pi model call whose library model could
// not be loaded, matching ensureLocalModel on a Run.
func localModelInvokeFailure(ctx context.Context, _ string, err error) provider.ModelInvokeResult {
	if ctx.Err() != nil {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCanceled, Reason: "Model invocation was canceled"}
	}
	if errors.Is(err, airgap.ErrBlocked) {
		return provider.ModelInvokeResult{
			Outcome: provider.ModelInvokeFailed,
			Reason:  airgap.ErrorCodeCloudModelBlocked + ": " + err.Error(),
		}
	}
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return provider.ModelInvokeResult{
			Outcome: provider.ModelInvokeRuntimeUnavailable,
			Reason:  localmodels.MemoryArbiterSafeMessage(arbCode) + " (" + arbCode + ")",
		}
	}
	if errors.Is(err, errLocalModelLeaseUnavailable) {
		return provider.ModelInvokeResult{
			Outcome: provider.ModelInvokeRuntimeUnavailable,
			Reason:  "The local model is unloading or restarting",
		}
	}
	reason := "The local model could not be loaded"
	var loadErr *localmodels.LocalModelLoadError
	if errors.As(err, &loadErr) && loadErr.Code != "" {
		reason += " (" + loadErr.Code + ")"
	}
	return provider.ModelInvokeResult{Outcome: provider.ModelInvokeRuntimeUnavailable, Reason: reason}
}

// modelGatewayInvokeFailure answers a model call whose Runtime's gateway
// could not be mounted. When the tool could not reach the endpoint or the
// network, the call is unavailable, so the caller waits for this Computer as
// it does for a disconnected one; otherwise the Computer is online, its
// Runtime cannot run the call, and the reason names the tool's code.
func modelGatewayInvokeFailure(ctx context.Context, failureCode string, err error) provider.ModelInvokeResult {
	if ctx.Err() != nil {
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeCanceled, Reason: "Model invocation was canceled"}
	}
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		return provider.ModelInvokeResult{
			Outcome: provider.ModelInvokeRuntimeUnavailable,
			Reason:  localmodels.MemoryArbiterSafeMessage(arbCode) + " (" + arbCode + ")",
		}
	}
	reason := "The model gateway could not be started"
	var sourceErr *localmodels.ModelSourceError
	if errors.As(err, &sourceErr) {
		reason += " (" + sourceErr.Code + ")"
	}
	switch failureCode {
	case "authentication_required", "byok_authentication_failed":
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeAuthRequired, Reason: reason}
	case "network_error":
		return provider.ModelInvokeResult{Outcome: provider.ModelInvokeUnavailable, Reason: reason}
	}
	return provider.ModelInvokeResult{Outcome: provider.ModelInvokeRuntimeUnavailable, Reason: reason}
}

// cancelModelInvoke cancels one in-flight model call; its canceled receipt
// follows unless it finished first. A call that is not running is already
// answered, so the cancel does nothing.
func (d *Daemon) cancelModelInvoke(command protocol.Command) error {
	var cancel wire.ModelInvokeCancel
	if err := json.Unmarshal(command.Payload, &cancel); err != nil {
		return fmt.Errorf("decode model invocation cancel: %w", err)
	}
	if cancel.InvokeID == "" {
		return errors.New("model invocation cancel is incomplete")
	}
	d.modelInvokeMu.Lock()
	defer d.modelInvokeMu.Unlock()
	entry := d.modelInvokes[cancel.InvokeID]
	if entry == nil {
		slog.Info("runner.model.invoke", "phase", "cancel_ignored", "invoke_id", cancel.InvokeID, "cancellation_source", cancel.Reason)
		return nil
	}
	entry.cancel()
	slog.Info("runner.model.invoke", "phase", "cancel_requested", "invoke_id", entry.id, "cancellation_source", cancel.Reason)
	return nil
}

// cancelModelInvokes cancels every in-flight model call; each still sends its
// canceled receipt if the connection is open.
func (d *Daemon) cancelModelInvokes(source string) {
	d.modelInvokeMu.Lock()
	defer d.modelInvokeMu.Unlock()
	for _, entry := range d.modelInvokes {
		entry.cancel()
		slog.Info("runner.model.invoke", "phase", "cancel_requested", "invoke_id", entry.id, "cancellation_source", source)
	}
}

func (d *Daemon) sendModelInvoked(ctx context.Context, stream transport.Stream, command protocol.Command, invokeID string, result provider.ModelInvokeResult, duration time.Duration) error {
	return d.sendModelInvokedWithFailureCode(ctx, stream, command, invokeID, result, "", duration)
}

func (d *Daemon) sendModelInvokedWithFailureCode(ctx context.Context, stream transport.Stream, command protocol.Command, invokeID string, result provider.ModelInvokeResult, explicitFailureCode string, duration time.Duration) error {
	outcome := result.Outcome
	if !d.modelInvokeOutcomes.Load() {
		switch outcome {
		case provider.ModelInvokeContextTooLong:
			outcome = provider.ModelInvokeFailed
		case provider.ModelInvokeUnsupported:
			outcome = provider.ModelInvokeRuntimeUnavailable
		}
	}
	if outcome == provider.ModelInvokeRateLimited && !d.byokConcurrency.Load() {
		outcome = provider.ModelInvokeFailed
	}
	payload := map[string]any{
		"type": wire.TypeExecuted, "kind": wire.KindModelInvoke, "command_id": command.CommandID, "runner_id": command.RunnerID,
		"invoke_id": invokeID, "outcome": outcome, "duration_ms": duration.Milliseconds(),
	}
	if d.modelInvokeFailureCode.Load() && outcome != provider.ModelInvokeCompleted {
		if fc := resolveModelInvokeFailureCode(outcome, explicitFailureCode); fc != "" {
			payload["failure_code"] = fc
		}
	}
	// The Gateway closes the connection on a frame its schema rejects, so
	// optional fields are sent only when they fit it.
	// A session call that stopped early carries what it streamed so far.
	if outcome != provider.ModelInvokeCompleted && result.Text != "" {
		payload["text"] = result.Text
	}
	if outcome == provider.ModelInvokeCompleted {
		payload["text"] = result.Text
		if result.WorkspaceFiles != nil {
			payload["workspace_files"] = result.WorkspaceFiles
		}
	}
	if result.Usage != nil {
		payload["usage"] = modelInvokedUsagePayload(result.Usage, d.modelInvokeUsageDetails.Load())
	}
	if result.Model != "" && len(result.Model) <= 200 {
		payload["model"] = result.Model
	}
	if result.RuntimeVersion != "" && len(result.RuntimeVersion) <= 128 {
		payload["runtime_version"] = result.RuntimeVersion
	}
	if d.modelInvokeDelta.Load() {
		if result.StatefulSession && !result.SessionMismatch {
			payload["stateful_session"] = true
			if result.SessionInstanceID != "" && len(result.SessionInstanceID) <= 128 {
				payload["session_instance_id"] = result.SessionInstanceID
			}
		}
		if outcome != provider.ModelInvokeCompleted && result.SessionMismatch {
			payload["session_mismatch"] = true
		}
	}
	if reason := receiptReason(redact.Text(result.Reason)); reason != "" && outcome != provider.ModelInvokeCompleted {
		payload["reason"] = reason
	}
	encoded := mustJSON(payload)
	if len(encoded) > transport.MaxFrameBytes {
		// JSON escaping and base64 can push a reply that is within the text
		// and tree bounds past the frame limit, and an oversized frame would
		// close the connection for every other Operation on it.
		slog.Warn("runner.model.invoke", "phase", "reply_oversized", "invoke_id", invokeID, "frame_bytes", len(encoded))
		for _, field := range []string{"text", "workspace_files"} {
			delete(payload, field)
		}
		outcome = provider.ModelInvokeFailed
		payload["outcome"] = outcome
		payload["reason"] = "Model invocation reply exceeds the Runner Gateway frame limit"
		encoded = mustJSON(payload)
	}
	attrs := []any{"phase", outcome, "invoke_id", invokeID, "duration_ms", duration.Milliseconds()}
	// The reason sent above is already redacted, so a diagnostics bundle can
	// show why a call failed without leaking a credential.
	if reason, _ := payload["reason"].(string); reason != "" {
		if runes := []rune(reason); len(runes) > modelInvokeLogReasonLimit {
			reason = string(runes[:modelInvokeLogReasonLimit])
		}
		attrs = append(attrs, "reason", reason)
	}
	slog.Info("runner.model.invoke", attrs...)
	return stream.Send(ctx, protocol.Event{
		Type: protocol.EventModelInvoked, ProtocolVersion: command.ProtocolVersion, CommandID: command.CommandID,
		SentAt: time.Now().UTC(), Payload: encoded,
	})
}

func modelInvokedUsagePayload(usage *provider.ModelInvokeUsage, includeDetails bool) map[string]any {
	outTokens := max(usage.OutputTokens, 0)
	payload := map[string]any{
		"input_tokens":        max(usage.InputTokens, 0),
		"cached_input_tokens": max(usage.CachedInputTokens, 0),
		"output_tokens":       outTokens,
	}
	if !includeDetails {
		return payload
	}
	payload["input_includes_cached"] = true
	if usage.CacheWriteInputTokens > 0 {
		payload["cache_write_input_tokens"] = usage.CacheWriteInputTokens
	}
	if usage.ReasoningTokens > 0 && usage.ReasoningTokens <= outTokens {
		payload["reasoning_tokens"] = usage.ReasoningTokens
	}
	return payload
}

func modelGatewayFailureCode(ctx context.Context, failureCode string) string {
	if ctx.Err() != nil {
		return "canceled"
	}
	switch failureCode {
	case "authentication_required", "byok_authentication_failed":
		return "auth_required"
	default:
		return "model_gateway_unavailable"
	}
}

func localModelLoadFailureCode(ctx context.Context) string {
	if ctx.Err() != nil {
		return "canceled"
	}
	return "local_model_load_failed"
}

func localModelArbiterFailureCode(ctx context.Context) string {
	if ctx.Err() != nil {
		return "canceled"
	}
	return "runtime_unavailable"
}

func modelBasenameLower(model string) string {
	trimmed := strings.ToLower(strings.TrimSpace(model))
	if trimmed == "" {
		return ""
	}
	if idx := strings.LastIndex(trimmed, "/"); idx >= 0 && idx < len(trimmed)-1 {
		return trimmed[idx+1:]
	}
	return trimmed
}

func matchesModelTokenPrefix(name, prefix string, allowDigits bool) bool {
	if name == prefix {
		return true
	}
	if !strings.HasPrefix(name, prefix) || len(name) <= len(prefix) {
		return false
	}
	next := name[len(prefix)]
	if next == '-' || next == '_' || next == '.' || next == ':' {
		return true
	}
	return allowDigits && next >= '0' && next <= '9'
}

func isFixedTemperatureModel(model string) bool {
	base := modelBasenameLower(model)
	if base == "" {
		return false
	}
	for _, prefix := range []string{
		"o1", "o3", "o4", "gpt-5",
		"deepseek-reasoner", "deepseek-v3-thinking",
		"gemini-2.0-flash-thinking",
		"claude-3-7-sonnet", "claude-3.7-sonnet",
		"claude-sonnet-4", "claude-opus-4", "claude-haiku-4",
		"claude-5",
	} {
		if matchesModelTokenPrefix(base, prefix, false) {
			return true
		}
	}
	return false
}

func isTrustedLocalPiModelID(model string) bool {
	lower := strings.ToLower(strings.TrimSpace(model))
	if lower == "" {
		return false
	}
	if strings.HasPrefix(lower, "localmodels-byok") || strings.HasPrefix(lower, "subscription/") {
		return false
	}
	for _, prefix := range []string{
		"localmodels-lib",
		"localmodels-library/",
		"localmodels-llm/",
		"localmodels/",
		"local/",
		"ollama/",
		"lmstudio/",
		"lm-studio/",
		"omlx/",
		"mlx/",
		"vllm/",
		"llamacpp/",
		"llama.cpp/",
	} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

// exactCloudTemperatureMaxByModel mirrors packages/service-kit/src/local-model-sampling.ts:
// only exact classic non-thinking cloud model IDs receive custom temperature on
// Pi BYOK, bounded by their provider's protocol ceiling (1.0 for classic
// Anthropic Claude 3/3.5, 2.0 for classic OpenAI/DeepSeek/Gemini).
var exactCloudTemperatureMaxByModel = map[string]float64{
	// OpenAI classic non-thinking (0..2)
	"gpt-4o":                  2.0,
	"gpt-4o-2024-05-13":       2.0,
	"gpt-4o-2024-08-06":       2.0,
	"gpt-4o-2024-11-20":       2.0,
	"gpt-4o-mini":             2.0,
	"gpt-4o-mini-2024-07-18":  2.0,
	"gpt-4.1":                 2.0,
	"gpt-4.1-2025-04-14":      2.0,
	"gpt-4.1-mini":            2.0,
	"gpt-4.1-mini-2025-04-14": 2.0,
	"gpt-4.1-nano":            2.0,
	"gpt-4.1-nano-2025-04-14": 2.0,
	"gpt-4-turbo":             2.0,
	"gpt-4-turbo-2024-04-09":  2.0,
	"gpt-4-0613":              2.0,
	"gpt-3.5-turbo":           2.0,
	"gpt-3.5-turbo-0125":      2.0,
	// Anthropic classic non-thinking Claude 3 / 3.5 ONLY (strictly 0..1)
	"claude-3-5-sonnet-latest":   1.0,
	"claude-3-5-sonnet-20241022": 1.0,
	"claude-3-5-sonnet-20240620": 1.0,
	"claude-3-5-haiku-latest":    1.0,
	"claude-3-5-haiku-20241022":  1.0,
	"claude-3-haiku-20240307":    1.0,
	"claude-3-sonnet-20240229":   1.0,
	"claude-3-opus-20240229":     1.0,
	// DeepSeek classic non-thinking (0..2; excludes deepseek-reasoner & deepseek-v3-thinking)
	"deepseek-chat":    2.0,
	"deepseek-v3":      2.0,
	"deepseek-v3-0324": 2.0,
	"deepseek-v3.1":    2.0,
	// Google classic non-thinking (0..2)
	"gemini-1.5-pro":            2.0,
	"gemini-1.5-pro-002":        2.0,
	"gemini-1.5-flash":          2.0,
	"gemini-1.5-flash-002":      2.0,
	"gemini-2.0-flash":          2.0,
	"gemini-2.0-flash-001":      2.0,
	"gemini-2.0-flash-lite":     2.0,
	"gemini-2.0-flash-lite-001": 2.0,
}

func cloudTemperatureMax(model string) (float64, bool) {
	if isFixedTemperatureModel(model) {
		return 0, false
	}
	base := modelBasenameLower(model)
	if base == "" {
		return 0, false
	}
	maxTemp, ok := exactCloudTemperatureMaxByModel[base]
	return maxTemp, ok
}

func filterModelInvokeTemperature(runtimeType, model string, temp *float64) *float64 {
	if temp == nil || runtimeType != "pi" || isFixedTemperatureModel(model) {
		return nil
	}
	t := *temp
	if math.IsNaN(t) || math.IsInf(t, 0) || t < 0 {
		return nil
	}
	if isTrustedLocalPiModelID(model) {
		if t > 2.0 {
			return nil
		}
		return temp
	}
	maxTemp, ok := cloudTemperatureMax(model)
	if !ok || t > maxTemp {
		return nil
	}
	return temp
}

func resolveModelInvokeFailureCode(outcome, explicit string) string {
	if explicit != "" {
		return explicit
	}
	switch outcome {
	case provider.ModelInvokeUnavailable:
		return "computer_offline"
	case provider.ModelInvokeRuntimeUnavailable, provider.ModelInvokeRuntimeIncompatible:
		return "runtime_unavailable"
	case provider.ModelInvokeAuthRequired:
		return "auth_required"
	case provider.ModelInvokeRateLimited:
		return "rate_limited"
	case provider.ModelInvokeContextTooLong:
		return "context_too_long"
	case provider.ModelInvokeUnsupported:
		return "unsupported"
	case provider.ModelInvokeTimedOut:
		return "timed_out"
	case provider.ModelInvokeCanceled:
		return "canceled"
	default:
		return "failed"
	}
}
