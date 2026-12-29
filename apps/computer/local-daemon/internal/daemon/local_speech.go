package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func resolveDefaultAudioProvider(explicit *multimodal.AudioProvider, stateDirectory, localModelsStateDir string, lib LocalModelLibrary, sharedArbiter *multimodal.MemoryArbiter) *multimodal.AudioProvider {
	if explicit != nil {
		return explicit
	}
	trimmed := strings.TrimSpace(stateDirectory)
	if trimmed == "" {
		return nil
	}
	arbiter := sharedArbiter
	if arbiter == nil {
		hostTotal, hostMetal := localmodels.DetectHostUnifiedMemory()
		var llmCtrl multimodal.LLMController
		if lib != nil {
			if snapReader, ok := lib.(localModelSnapshotReader); ok {
				llmCtrl = multimodal.NewSnapshotLLMController(
					snapReader.Snapshot,
					func(ctx context.Context, modelID string) error {
						refusal, answered := lib.Act(ctx, localmodels.Action{
							Name:  localmodels.ActionUnload,
							Model: modelID,
						}, time.Now().Add(multimodal.DefaultUnloadTimeout))
						if !answered {
							return errors.New("unload local LLM timed out")
						}
						if refusal != nil {
							return errors.New(refusal.Code)
						}
						return nil
					},
				)
			}
		}
		arbiter = multimodal.NewMemoryArbiter(multimodal.ArbiterConfig{
			HostTotalMemoryBytes:     hostTotal,
			HostMetalWorkingSetBytes: hostMetal,
			PinnedBytes:              multimodal.DefaultPinnedReserveBytes,
			LLM:                      llmCtrl,
		})
	}
	var pyResolver func() string
	var remoteAudioFn func() string
	if lib != nil {
		if pp, ok := lib.(localModelPythonProvider); ok {
			pyResolver = pp.ManagedPythonPath
		}
		if reader, ok := lib.(remoteAudioSelectorReader); ok {
			remoteAudioFn = reader.RemoteAudioSelector
		}
	}
	modelSourceDir := strings.TrimSpace(localModelsStateDir)
	if modelSourceDir == "" {
		modelSourceDir = trimmed
	}
	provider, err := multimodal.NewAudioProvider(multimodal.AudioProviderConfig{
		StateDirectory:       trimmed,
		ModelSourceDirectory: modelSourceDir,
		RemoteAudioSelector:  remoteAudioFn,
		PythonResolver:       pyResolver,
		Arbiter:              arbiter,
	})
	if err != nil {
		slog.Warn("local_speech.audio_provider_init_failed", "error", err)
		return nil
	}
	return provider
}

// serviceFeatureLocalVoiceAsr in runner.welcome's service_features says the
// Agent Service accepts runner.local_speech snapshots and sends
// local_speech_action / local_asr_transcribe commands.
const serviceFeatureLocalVoiceAsr = "local_voice_asr"

// serviceFeatureLocalSpeechForwardCompat in runner.welcome's service_features
// says the Agent Service accepts speech engines outside sherpa-onnx/whisper.cpp
// and empty degraded quality_rating values on LocalSpeechModel rows.
const serviceFeatureLocalSpeechForwardCompat = "local_speech_forward_compat"

// LocalSpeechLibrary runs localmodels speech actions and local ASR
// transcriptions on this Computer.
type LocalSpeechLibrary interface {
	Act(ctx context.Context, action localmodels.SpeechAction, deadline time.Time) (refusal *wire.LocalSpeechActionRefusal, answered bool)
	Refresh(ctx context.Context) wire.LocalSpeechSnapshot
	Transcribe(ctx context.Context, req localmodels.SpeechTranscribeRequest) (localmodels.SpeechTranscribeResult, error)
}

type remoteAudioSelectorReader interface {
	RemoteAudioSelector() string
}

func (d *Daemon) remoteAudioSelector() string {
	if d == nil {
		return ""
	}
	if d.localModels != nil {
		if reader, ok := d.localModels.(remoteAudioSelectorReader); ok {
			return strings.TrimSpace(reader.RemoteAudioSelector())
		}
	}
	activeDir := strings.TrimSpace(d.localModelsStateDir)
	if activeDir == "" {
		activeDir = strings.TrimSpace(d.stateDirectory)
	}
	if activeDir == "" {
		return ""
	}
	if source := localmodels.ReadOverlay(activeDir); source != nil && source.RemoteAudio {
		return strings.TrimSpace(localmodels.NormalizeLocalPiModel(source.RuntimeModel))
	}
	return ""
}

func (d *Daemon) isRemoteAudioActive() bool {
	return d.remoteAudioSelector() != ""
}

func isRemoteSpeechSnapshot(snapshot wire.LocalSpeechSnapshot) bool {
	return snapshot.Remote != nil && *snapshot.Remote
}

// PublishLocalSpeech sends one runner.local_speech snapshot on the live
// connection when its Agent Service announced local_voice_asr.
func (d *Daemon) PublishLocalSpeech(snapshot wire.LocalSpeechSnapshot) {
	d.localSpeechMu.Lock()
	defer d.localSpeechMu.Unlock()
	baseCopy := snapshot
	d.lastSpeechBase = &baseCopy
	d.connectionMu.Lock()
	stream := d.localSpeechStream
	d.connectionMu.Unlock()
	if stream == nil {
		return
	}
	if d.audioProvider != nil && !d.isRemoteAudioActive() && !isRemoteSpeechSnapshot(snapshot) {
		snapshot = d.audioProvider.MergeSpeechSnapshot(context.Background(), snapshot)
	}
	if !d.localSpeechForwardCompat.Load() {
		snapshot = downgradeLocalSpeechSnapshot(snapshot)
	}
	if !d.remoteAudioMetadata.Load() {
		snapshot.Remote = nil
	}
	d.localSpeechRevision++
	sentAt := time.Now().UTC()
	frame := wire.RunnerLocalSpeech{
		Type:            wire.TypeRunnerLocalSpeech,
		ProtocolVersion: d.protocolVersion,
		RunnerID:        d.computerID,
		SentAt:          sentAt.Format(time.RFC3339Nano),
		Revision:        d.localSpeechRevision,
		LocalSpeech:     snapshot,
	}
	payload, err := json.Marshal(frame)
	if err == nil {
		err = stream.Send(context.Background(), protocol.Event{
			Type:            protocol.EventLocalSpeech,
			ProtocolVersion: d.protocolVersion,
			RunnerID:        d.computerID,
			Revision:        d.localSpeechRevision,
			SentAt:          sentAt,
			Payload:         payload,
		})
	}
	if err != nil {
		slog.Warn("local_speech.snapshot_not_sent", "revision", d.localSpeechRevision, "error", err)
	}
}

func (d *Daemon) republishMergedLocalSpeech() {
	if d == nil || d.isRemoteAudioActive() {
		return
	}
	d.localSpeechMu.Lock()
	var base wire.LocalSpeechSnapshot
	if d.lastSpeechBase != nil {
		if isRemoteSpeechSnapshot(*d.lastSpeechBase) {
			d.localSpeechMu.Unlock()
			return
		}
		base = *d.lastSpeechBase
	} else {
		base = wire.LocalSpeechSnapshot{
			Available:  false,
			ObservedAt: time.Now().UTC().Format(time.RFC3339Nano),
			Models:     []wire.LocalSpeechModel{},
		}
	}
	d.localSpeechMu.Unlock()
	d.PublishLocalSpeech(base)
}

func downgradeLocalSpeechSnapshot(snapshot wire.LocalSpeechSnapshot) wire.LocalSpeechSnapshot {
	if snapshot.Runtime != nil {
		rt := *snapshot.Runtime
		if rt.Engine != "" && !isLegacySpeechEngine(rt.Engine) {
			rt.Engine = ""
		}
		snapshot.Runtime = &rt
	}
	if len(snapshot.Models) > 0 {
		models := make([]wire.LocalSpeechModel, 0, len(snapshot.Models))
		for _, model := range snapshot.Models {
			if !isLegacySpeechEngine(model.Engine) || !isLegacySpeechQualityRating(model.QualityRating) {
				continue
			}
			models = append(models, model)
		}
		snapshot.Models = models
	}
	return snapshot
}

func isLegacySpeechEngine(engine string) bool {
	return engine == "sherpa-onnx" || engine == "whisper.cpp"
}

func isLegacySpeechQualityRating(rating string) bool {
	return rating == "fast-cjk" || rating == "high-multilingual"
}

func (d *Daemon) acceptsLocalSpeech(stream transport.Stream) bool {
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	return d.localSpeechStream != nil && d.localSpeechStream == stream
}

func (d *Daemon) handleLocalSpeechActionCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalSpeechActionExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local speech action command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local speech action expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_speech.command_expired", "action", request.Action, "model", request.ModelID)
		return nil
	}
	action := localmodels.SpeechAction{
		Name:              request.Action,
		Model:             request.ModelID,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		Language:          request.Language,
		IncludeGPUEngine:  request.IncludeGpuEngine,
	}
	remoteAudio := d.isRemoteAudioActive()
	var refusal *wire.LocalSpeechActionRefusal
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		slog.Warn("local_speech.command_rejected", "reason", "owner", "action", request.Action)
		refusal = &wire.LocalSpeechActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the command does not name this Computer's owner"}
	case !validLocalSpeechActionCommand(action):
		slog.Warn("local_speech.command_rejected", "reason", "shape", "action", request.Action)
		refusal = &wire.LocalSpeechActionRefusal{Code: "MODEL_UNKNOWN", Detail: "the command names no valid speech action"}
	case !d.acceptsLocalSpeech(stream):
		slog.Warn("local_speech.command_rejected", "reason", "service_features", "action", request.Action)
		refusal = &wire.LocalSpeechActionRefusal{Code: localmodels.CodeToolFailed, Detail: "the Agent Service did not announce local_voice_asr on this connection"}
	case !remoteAudio && d.audioProvider != nil && multimodal.IsAudioSpeechModelID(action.Model):
		slog.Info("local_speech.audio_provider_command_received", "action", action.Name, "model", action.Model)
		var answered bool
		refusal, answered = d.audioProvider.ActSpeech(ctx, action, expiresAt)
		if !answered {
			slog.Info("local_speech.answer_missed_deadline", "action", action.Name, "model", action.Model)
			return nil
		}
	case d.localSpeech == nil && (remoteAudio || d.audioProvider == nil):
		refusal = &wire.LocalSpeechActionRefusal{Code: localmodels.CodeToolNotInstalled}
	case !remoteAudio && d.localSpeech == nil && d.audioProvider != nil:
		var answered bool
		refusal, answered = d.audioProvider.ActSpeech(ctx, action, expiresAt)
		if !answered {
			return nil
		}
	default:
		slog.Info("local_speech.command_received", "action", action.Name, "model", action.Model)
		var answered bool
		refusal, answered = d.localSpeech.Act(ctx, action, expiresAt)
		if !answered {
			slog.Info("local_speech.answer_missed_deadline", "action", action.Name, "model", action.Model)
			return nil
		}
		if !remoteAudio && d.audioProvider != nil && refusal == nil {
			switch action.Name {
			case localmodels.SpeechActionRefresh:
				_, _ = d.audioProvider.ActSpeech(ctx, action, expiresAt)
			case localmodels.SpeechActionConfigure:
				_, _ = d.audioProvider.ActSpeech(ctx, action, expiresAt)
			case localmodels.SpeechActionUnload:
				// Only unload lx-* ASR models on a global speech unload (empty target);
				// targeting a specific upstream model never touches lx-* workers.
				if strings.TrimSpace(action.Model) == "" {
					_, _ = d.audioProvider.ActSpeech(ctx, action, expiresAt)
				}
			}
		}
	}
	route := protocol.EventCapabilityLocalSpeechActionAccepted
	var frame any = wire.CapabilityLocalSpeechActionAccepted{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalSpeechAction,
		Action:          request.Action,
		ModelID:         request.ModelID,
		Outcome:         wire.OutcomeAccepted,
	}
	if refusal != nil {
		route = protocol.EventCapabilityLocalSpeechActionRefused
		frame = wire.CapabilityLocalSpeechActionRefused{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalSpeechAction,
			Action:          request.Action,
			ModelID:         request.ModelID,
			Refusal:         *refusal,
			Outcome:         wire.OutcomeRefused,
		}
		slog.Info("local_speech.command_refused", "action", action.Name, "model", action.Model, "code", refusal.Code)
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            route,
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

func (d *Daemon) handleLocalAsrTranscribeCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	var request wire.CapabilityLocalAsrTranscribeExecute
	if err := json.Unmarshal(command.Payload, &request); err != nil {
		return errors.New("invalid local ASR transcribe command")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, request.ExpiresAt)
	if err != nil {
		return errors.New("invalid local ASR transcribe expiry")
	}
	if !expiresAt.After(time.Now()) {
		slog.Info("local_asr.transcribe_expired", "command_id", request.CommandID)
		return nil
	}

	sendFailed := func(code, message string, retryable bool) error {
		retryFlag := retryable
		frame := wire.CapabilityLocalAsrTranscribeFailed{
			ProtocolVersion: request.ProtocolVersion,
			CommandID:       request.CommandID,
			RunnerID:        request.RunnerID,
			TenantID:        request.TenantID,
			OwnerActorID:    request.OwnerActorID,
			ConnectionEpoch: request.ConnectionEpoch,
			ExpiresAt:       request.ExpiresAt,
			Type:            wire.TypeExecuted,
			Kind:            wire.KindLocalAsrTranscribe,
			Outcome:         wire.OutcomeFailed,
			ErrorCode:       code,
			ErrorMessage:    message,
			Retryable:       &retryFlag,
		}
		payload, marshalErr := json.Marshal(frame)
		if marshalErr != nil {
			return marshalErr
		}
		return stream.Send(ctx, protocol.Event{
			Type:            protocol.EventCapabilityLocalAsrTranscribeFailed,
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

	useAudioProvider := !d.isRemoteAudioActive() && d.audioProvider != nil && d.audioProvider.ShouldHandleSpeechTranscribe(request.ModelID)
	switch {
	case request.RunnerID != d.computerID || !d.ownedBy(request.TenantID, request.OwnerActorID):
		return sendFailed("OWNER_MISMATCH", "the command does not name this Computer's owner", false)
	case !d.acceptsLocalSpeech(stream):
		return sendFailed("LOCAL_VOICE_ASR_UNSUPPORTED", "the Agent Service did not announce local_voice_asr on this connection", false)
	case !useAudioProvider && d.localSpeech == nil:
		return sendFailed(localmodels.CodeToolNotInstalled, "localmodels tool is not installed", false)
	}

	runCtx, cancel := context.WithDeadline(ctx, expiresAt)
	defer cancel()
	transcribeReq := localmodels.SpeechTranscribeRequest{
		ModelID:           request.ModelID,
		Language:          request.Language,
		SpokenLanguages:   request.SpokenLanguages,
		CustomVocabulary:  request.CustomVocabulary,
		UseGPU:            request.UseGpu,
		KeepLoadedSeconds: request.KeepLoadedSeconds,
		AudioWavBase64:    request.AudioWavBase64,
		IsFinal:           request.IsFinal,
	}
	var result localmodels.SpeechTranscribeResult
	if useAudioProvider {
		result, err = d.audioProvider.Transcribe(runCtx, transcribeReq)
	} else {
		result, err = d.localSpeech.Transcribe(runCtx, transcribeReq)
	}
	if err != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) && !expiresAt.After(time.Now()) {
			return nil
		}
		if arbCode, retryable, isArb := localmodels.IsMemoryArbiterError(err); isArb {
			return sendFailed(arbCode, localmodels.MemoryArbiterSafeMessage(arbCode), retryable)
		}
		var speechErr *localmodels.SpeechTranscribeError
		if errors.As(err, &speechErr) {
			return sendFailed(speechErr.Code, speechErr.Message, speechErr.Retryable)
		}
		return sendFailed("TRANSCRIBE_FAILED", err.Error(), true)
	}
	frame := wire.CapabilityLocalAsrTranscribeSucceeded{
		ProtocolVersion: request.ProtocolVersion,
		CommandID:       request.CommandID,
		RunnerID:        request.RunnerID,
		TenantID:        request.TenantID,
		OwnerActorID:    request.OwnerActorID,
		ConnectionEpoch: request.ConnectionEpoch,
		ExpiresAt:       request.ExpiresAt,
		Type:            wire.TypeExecuted,
		Kind:            wire.KindLocalAsrTranscribe,
		Outcome:         wire.OutcomeSucceeded,
		Text:            result.Text,
		Language:        result.Language,
		Duration:        result.Duration,
		Model:           result.Model,
		RequestedDevice: result.RequestedDevice,
		EffectiveDevice: result.EffectiveDevice,
		FallbackReason:  result.FallbackReason,
		Segments:        result.Segments,
	}
	// A legacy Agent has a strict envelope decoder and never sends is_final.
	if request.IsFinal != nil && !*request.IsFinal && result.LoopDetected {
		frame.LoopDetected = &result.LoopDetected
	}
	payload, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventCapabilityLocalAsrTranscribeSucceeded,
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

func validLocalSpeechActionCommand(action localmodels.SpeechAction) bool {
	if action.Model != "" && !localmodels.ValidModelID(action.Model) {
		return false
	}
	if action.Language != "" && !localmodels.ValidSpeechLanguage(action.Language) {
		return false
	}
	if action.KeepLoadedSeconds != nil && (*action.KeepLoadedSeconds < -1 || *action.KeepLoadedSeconds > 86400) {
		return false
	}
	switch action.Name {
	case localmodels.SpeechActionRefresh, localmodels.SpeechActionUnload:
		return true
	case localmodels.SpeechActionDownload, localmodels.SpeechActionCancel,
		localmodels.SpeechActionRemove, localmodels.SpeechActionLoad:
		return action.Model != ""
	case localmodels.SpeechActionConfigure:
		return action.Model != "" || action.UseGPU != nil || action.KeepLoadedSeconds != nil || action.Language != ""
	default:
		return false
	}
}
