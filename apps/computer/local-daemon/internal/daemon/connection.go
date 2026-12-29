package daemon

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	mathrand "math/rand/v2"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func (d *Daemon) runConnection(ctx context.Context, deviceIdentity transport.Identity) error {
	return d.runConnectionWithCancel(ctx, ctx, deviceIdentity)
}

func (d *Daemon) runConnectionWithCancel(daemonCtx, connCtx context.Context, deviceIdentity transport.Identity) (err error) {
	hello, helloRev, err := d.connectionHello(daemonCtx, deviceIdentity)
	if err != nil {
		return err
	}
	stream, err := d.controlPlane.Connect(connCtx, hello)
	if err != nil {
		return fmt.Errorf("connect Linger control plane: %w", err)
	}
	// The dispatch shutdown below closes the stream before this runs, which
	// releases a background delivery holding connectionMu on a socket write.
	defer d.clearDiagnosticsStream(stream)
	connectionCtx, cancelConnection := context.WithCancel(connCtx)
	rejectWriter := newCapabilityRejectWriter(connectionCtx, stream, d.capabilityRejectQueueLimit)
	d.capabilityRejectWriter.Store(rejectWriter)
	defer d.cancelPreparedOperations("")
	defer d.cancelRoomPrefixWarmup()
	defer d.cancelProviderPrepares(providerPrepareAll, "connection_lost")
	defer d.cancelSessionCompacts(sessionCompactAll, "connection_lost")
	defer d.cancelModelInvokes("connection_lost")
	defer d.cancelAllTtsStreams()
	defer d.heartbeat.stop()
	defer cancelConnection()
	dispatch := newCommandDispatcher(connectionCtx, stream, d.contextDispatchLimit)
	d.dispatcher.Store(dispatch)
	defer func() {
		// Cancel connectionCtx before waiting on workers so both dispatched
		// handlers and non-dispatcher goroutines exit immediately on disconnect.
		// Shutdown closes the stream first: a background delivery may hold
		// connectionMu while it waits on that stream. Workers end before the
		// connection cleanup above, so no queued command of this connection can
		// run or send after the connection returns.
		cancelConnection()
		dispatchErr := dispatch.shutdown()
		d.dispatcher.CompareAndSwap(dispatch, nil)
		rejectWriter.close()
		d.capabilityRejectWriter.CompareAndSwap(rejectWriter, nil)
		if dispatchErr != nil {
			err = dispatchErr
		}
	}()
	if err := stream.Send(connCtx, protocol.Event{
		Type:            protocol.EventDaemonHello,
		ProtocolVersion: d.protocolVersion,
		SentAt:          time.Now().UTC(),
		Payload: mustJSON(struct {
			DaemonID string `json:"daemon_id"`
		}{deviceIdentity.DaemonID}),
	}); err != nil {
		return fmt.Errorf("send daemon hello: %w", err)
	}
	for {
		command, err := stream.Receive(connCtx)
		if err != nil {
			if connCtx.Err() != nil {
				return connCtx.Err()
			}
			return err
		}
		if err := d.handleConnectionCommand(daemonCtx, connectionCtx, stream, dispatch, command, helloRev); err != nil {
			return err
		}
	}
}

type connectionHeartbeat struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

func (h *connectionHeartbeat) start(parent context.Context, run func(context.Context)) {
	h.mu.Lock()
	if h.cancel != nil {
		h.cancel()
	}
	hbCtx, cancel := context.WithCancel(parent)
	h.cancel = cancel
	h.wg.Add(1)
	h.mu.Unlock()
	go func() {
		defer h.wg.Done()
		defer cancel()
		run(hbCtx)
	}()
}

func (h *connectionHeartbeat) stop() {
	h.mu.Lock()
	cancel := h.cancel
	h.cancel = nil
	h.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	h.wg.Wait()
}

// connectionHello builds the signed hello that opens a Gateway connection from
// the retained Registrations, Assignments and active Operations.
func (d *Daemon) connectionHello(ctx context.Context, deviceIdentity transport.Identity) (hello transport.Hello, helloRev uint64, err error) {
	knownRegistrations, err := d.registrations.List(ctx)
	if err != nil {
		return transport.Hello{}, 0, fmt.Errorf("load Local Runtime Registrations: %w", err)
	}
	assignedRunners, err := d.assignments.List(ctx)
	if err != nil {
		return transport.Hello{}, 0, fmt.Errorf("load Agent Runtime Assignments: %w", err)
	}
	if assignedRunners == nil {
		assignedRunners = []assignment.Record{}
	}
	activeOperations, err := d.ledger.Active(ctx)
	if err != nil {
		return transport.Hello{}, 0, fmt.Errorf("load active Operation snapshots: %w", err)
	}
	nonce, err := connectionNonce()
	if err != nil {
		return transport.Hello{}, 0, err
	}
	runtimes, runtimeDiagnostics, runtimeObservations, snapshotRev := d.runtimeInventoryWithRevision()
	// runner.hello is sent before runner.welcome reveals service_features, so
	// welcome-gated fields (non-legacy reasoning efforts, available_version,
	// explicit model concurrency, runtime identity/override diagnostics,
	// runtime_health, and newly added dsh/acp runtime enum entries) are stripped
	// from runner.hello and republished right after welcome when supported.
	helloRuntimes := filterGatewayRuntimes(runtimes, false, false)
	helloDiagnostics, _ := filterGatewayDiagnosticsJSON(runtimeDiagnostics, diagnosticGates{})
	registrations := filterGatewayRegistrationObservations(
		d.enabledRegistrationObservations(mergeRegistrationObservations(runtimeObservations, registrationObservations(knownRegistrations))),
		diagnosticGates{},
	)
	if diagnosticsPayloadEmpty(helloDiagnostics) && !diagnosticsPayloadEmpty(runtimeDiagnostics) {
		// RuntimeDiagnostics has minItems: 1 on the wire; when a Computer only
		// has welcome-gated diagnostics (such as dsh or acp), send a schema-valid
		// legacy not_installed entry (matching helloRuntimes=[]) until
		// runner.welcome negotiates dsh_runtime or local_plugins.
		helloDiagnostics = dshOnlyLegacyHelloDiagnostic(firstRuntimeDiagnosticCheckedAt(runtimeDiagnostics))
	}
	helloAgentRunners, err := json.Marshal(filterGatewayAgentRunners(filterLegacyAgentRunnerEfforts(assignedRunners), false, false))
	if err != nil {
		return transport.Hello{}, 0, fmt.Errorf("encode Agent Runner snapshots: %w", err)
	}
	helloActiveOperations := filterGatewayActiveOperations(activeOperations, false, false)
	helloRev = d.advanceDiagnosticsRevisionAbove(registrations, snapshotRev)
	hello = transport.Hello{
		ProtocolVersion:    d.protocolVersion,
		RunnerID:           d.computerID,
		ConnectionNonce:    nonce,
		Identity:           deviceIdentity,
		SentAt:             time.Now().UTC(),
		DisplayName:        d.displayName,
		Runtimes:           helloRuntimes,
		RuntimeDiagnostics: helloDiagnostics,
		WorkspaceGrants:    append(json.RawMessage(nil), d.workspaceGrants...),
		Capabilities:       d.capabilities(),
		Registrations:      registrations,
		AgentRunners:       helloAgentRunners,
		ActiveOperations:   helloActiveOperations,
	}
	hello.Signature, err = deviceIdentity.Sign(transport.IdentityProofPayload(hello))
	if err != nil {
		return transport.Hello{}, 0, err
	}
	return hello, helloRev, nil
}

// handleConnectionCommand applies one Gateway command on the live connection.
// An error ends the connection.
func (d *Daemon) handleConnectionCommand(ctx, connectionCtx context.Context, stream transport.Stream, dispatch *commandDispatcher, command protocol.Command, helloRev uint64) error {
	switch command.Type {
	case protocol.CommandRegistrationSnapshot:
		if err := dispatch.awaitAll(); err != nil {
			return err
		}
		if err := d.applyRegistrationSnapshot(ctx, stream, command); err != nil {
			return err
		}
	case protocol.CommandRunnerWelcome:
		if err := d.acceptRunnerWelcome(ctx, connectionCtx, stream, command, helloRev); err != nil {
			return err
		}
	case protocol.CommandRunnerReconciled:
		if !d.validConnectionEpoch(command.ConnectionEpoch) || command.RunnerID != d.computerID {
			return errors.New("Reconciliation receipt uses a stale connection epoch")
		}
		d.gatewayStateMu.Lock()
		d.reconciled = true
		d.gatewayStateMu.Unlock()
	case protocol.CommandOperationPrepare:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Operation preparation uses a stale connection epoch")
		}
		if err := dispatch.route(command, func() error {
			return d.handleOperationPrepare(dispatch.ctx, stream, command)
		}); err != nil {
			return err
		}
	case protocol.CommandProviderPrepare:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Provider preparation uses a stale connection epoch")
		}
		composeSeq := d.reserveProviderPrepareComposeSeq(command)
		if err := dispatch.route(command, func() error {
			return d.handleProviderPrepareWithComposeSeq(dispatch.ctx, stream, command, composeSeq)
		}); err != nil {
			return err
		}
	case protocol.CommandSessionCompact:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Session compaction uses a stale connection epoch")
		}
		if err := dispatch.route(command, func() error {
			return d.handleSessionCompact(dispatch.ctx, stream, command)
		}); err != nil {
			return err
		}
	case protocol.CommandComputerToolCall:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Computer tool connection authority is stale")
		}
		// A synthetic dispatch key serializes one Live session without occupying
		// an AlterEgo's Context or starting a Runtime. Owner-scoped herdr_core
		// calls use per-command keys so concurrent reads, attaches, and waits do
		// not head-of-line block each other.
		command.ExecutionContextKey = "live-tools:" + command.AgentID
		if command.AgentID == ownerHerdrCoreAgentID && command.CommandID != "" {
			command.ExecutionContextKey = "herdr-core:" + command.CommandID
		}
		dispatch.submit(command, func() error { return d.handleComputerTool(dispatch.ctx, stream, command) })
	case protocol.CommandModelInvoke:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Model invocation uses a stale connection epoch")
		}
		// It has no Context, so it bypasses the Context dispatch queues; the
		// handler only admits and starts the call.
		if err := d.handleModelInvoke(connectionCtx, stream, command); err != nil {
			return err
		}
	case protocol.CommandModelInvokeCancel:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Model invocation cancel uses a stale connection epoch")
		}
		if err := d.cancelModelInvoke(command); err != nil {
			return err
		}
	case protocol.CommandOperationStart:
		if welcomeSeen, _, _ := d.connectionWelcomeState(); !welcomeSeen {
			return errors.New("operation uses a stale connection epoch")
		}
		slog.Info("runner.operation.start", "phase", "received", "operation_id", command.OperationID,
			"received_at_unix_ms", time.Now().UnixMilli())
		if err := dispatch.route(command, func() error {
			return d.handleOperationStart(ctx, stream, command)
		}); err != nil {
			return err
		}
	case protocol.CommandOperationInput:
		if welcomeSeen, _, _ := d.connectionWelcomeState(); !welcomeSeen {
			return errors.New("Operation input arrived before Runner Gateway welcome")
		}
		if !dispatch.followOperation(command, func() error { return d.handleOperationInput(ctx, stream, command) }) {
			if err := d.handleOperationInput(ctx, stream, command); err != nil {
				return err
			}
		}
	case protocol.CommandAgentRunnerEnsure, protocol.CommandAgentRunnerRemove:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Agent Runner command uses a stale connection epoch")
		}
		if err := dispatch.awaitAgent(command.TenantID, command.AgentID); err != nil {
			return err
		}
		if err := d.handleAgentRunnerCommand(ctx, stream, command); err != nil {
			return err
		}
	case protocol.CommandAgentCLICredentialPut:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Agent CLI credential command uses a stale connection epoch")
		}
		if err := dispatch.awaitAgent(command.TenantID, command.AgentID); err != nil {
			return err
		}
		if err := d.handleAgentCLICredentialPut(ctx, stream, command); err != nil {
			return err
		}
	case protocol.CommandDebugInspect:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Debug inspection uses a stale connection epoch")
		}
		if err := dispatch.route(command, func() error {
			return d.handleDebugInspect(dispatch.ctx, stream, command)
		}); err != nil {
			return err
		}
	case protocol.CommandCapabilitySkillsScan, protocol.CommandCapabilitySkillsPackage:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local Skill command uses a stale connection epoch")
		}
		if err := d.handleLocalSkillCommand(ctx, stream, command); err != nil {
			return err
		}
	case protocol.CommandCapabilityBrowserConnect:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Browser connection command uses a stale connection epoch")
		}
		// Verifying a token can take most of a minute. Operation
		// commands, including cancellation, must not wait behind it.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "browser connection outcome was not sent", func(cmdCtx context.Context) error {
			return d.handleBrowserCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityComputerPermission:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Computer permission command uses a stale connection epoch")
		}
		// Starting CuaDriver or waiting on the Desktop app takes seconds;
		// Operation commands must not wait behind it.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "computer permission outcome was not sent", func(cmdCtx context.Context) error {
			return d.handleComputerPermissionCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalModels:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local models command uses a stale connection epoch")
		}
		// Downloads and loads wait for the tool's first answer; Operation
		// commands must not wait behind them.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_models.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalModelsCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalModelsKit:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local models kit command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_models_kit.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalModelsKitCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalSpeechAction:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local speech action command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_speech.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalSpeechActionCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalAsrTranscribe:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local ASR transcribe command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_asr.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalAsrTranscribeCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalTtsAction:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local TTS action command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_tts.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalTtsActionCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalTtsSynthesize:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local TTS synthesize command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_tts.synthesize_outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalTtsSynthesizeCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalTtsStream:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local TTS stream command uses a stale connection epoch")
		}
		d.startLocalTtsStreamCommand(connectionCtx, stream, command)
	case protocol.CommandLocalTtsStreamCancel:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local TTS stream cancel uses a stale connection epoch")
		}
		if err := d.handleLocalTtsStreamCancel(command); err != nil {
			return err
		}
	case protocol.CommandCapabilityModelSource:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Model source command uses a stale connection epoch")
		}
		// Probing endpoints or mounting Bifrost can take seconds; Operation
		// commands must not wait behind them.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "model_source.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleModelSourceCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityDownloadSource:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Download source command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "download_source.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleDownloadSourceCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilitySystemTelemetry:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("System telemetry command uses a stale connection epoch")
		}
		// Host hardware and loopback inference probes run off the receive loop.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "system_telemetry.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleSystemTelemetryCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalAiControl:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local AI control command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_ai_control.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalAiControlCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityAntigravityVault:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Antigravity account vault command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "antigravity_vault.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleAntigravityVaultCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityGoogleDirect:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Direct Google OAuth command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "google_direct.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleGoogleDirectCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLocalModelsStaticMetrics:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Local models static metrics command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_models_static_metrics.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLocalModelsStaticMetricsCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityRuntimeSetup:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Runtime setup command uses a stale connection epoch")
		}
		// Starting an installer or waiting for an OAuth URL takes seconds;
		// Operation commands must not wait behind it.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "runtime_setup.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleRuntimeSetupCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityRoutinePrecheck:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Routine precheck command uses a stale connection epoch")
		}
		// Routine prechecks are read-only host probes isolated from Operation slots.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "routine_precheck.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleRoutinePrecheckCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityLookAroundProbe:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("Look Around probe command uses a stale connection epoch")
		}
		// Stage-0 Look Around fingerprint and wake probes run off the receive loop.
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "look_around_probe.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handleLookAroundProbeCommand(cmdCtx, stream, command)
		})
	case protocol.CommandCapabilityPlugin:
		if !d.validConnectionEpoch(command.ConnectionEpoch) {
			return errors.New("local plugin command uses a stale connection epoch")
		}
		d.dispatchCapabilityCommand(connectionCtx, stream, command, "local_plugin.outcome_not_sent", func(cmdCtx context.Context) error {
			return d.handlePluginCommand(cmdCtx, stream, command)
		})
	case protocol.CommandOperationCancel:
		if !dispatch.followOperation(command, func() error { return d.handleOperationCancel(command) }) {
			if err := d.handleOperationCancel(command); err != nil {
				return err
			}
		}
	case protocol.CommandOperationAck:
		if err := d.ledger.Acknowledge(ctx, operationIdentity(command), command.ThroughSequence); err != nil {
			slog.Warn("runner.operation.ack_ignored",
				"operation_id", command.OperationID,
				"through_sequence", command.ThroughSequence,
				"error", err,
			)
		}
	default:
		slog.Warn("runner.gateway.unknown_command")
		return errors.New("Unknown Runner Gateway command type")
	}
	return nil
}

// acceptRunnerWelcome activates the connection once the Gateway welcomes it.
func (d *Daemon) acceptRunnerWelcome(ctx, connectionCtx context.Context, stream transport.Stream, command protocol.Command, helloRev uint64) error {
	if command.ConnectionEpoch == 0 {
		return errors.New("Runner Gateway welcome omitted connection epoch")
	}
	d.observeRunCommunicationWelcome(command)
	d.setConnectionWelcome(command.ConnectionEpoch, time.Now())
	if d.selfUpdate != nil {
		d.selfUpdate.WelcomeAccepted(ctx, command.TargetRelease)
	}
	if p, ok := d.localTools.(localToolPrewarmer); ok {
		// Once per process, off the command path. ctx, not connectionCtx,
		// so a reconnect neither cancels nor repeats the discovery.
		d.prewarmOnce.Do(func() { go p.Prewarm(ctx) })
	}
	d.setGatewayState("connected")
	d.byokEndpoint.Store(slices.Contains(command.ServiceFeatures, serviceFeatureByokEndpoint))
	d.byokConcurrency.Store(slices.Contains(command.ServiceFeatures, serviceFeatureByokConcurrency))
	d.byokDisplayName.Store(slices.Contains(command.ServiceFeatures, serviceFeatureByokDisplayName))
	d.selfHostedModels.Store(slices.Contains(command.ServiceFeatures, "self_hosted_models"))
	d.directPiModelSource.Store(slices.Contains(command.ServiceFeatures, serviceFeatureDirectPiModelSource))
	d.localGatewayV1.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalGatewayV1))
	d.antigravityModelSource.Store(slices.Contains(command.ServiceFeatures, serviceFeatureAntigravityModelSource))
	d.localModelsDiagnostics.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsDiagnostics))
	d.localModelsEngine.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsEngine))
	d.localModelsConcurrencyProbe.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsConcurrencyProbe))
	d.localModelsExternalHolders.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsExternalHolders))
	d.localModelsStorage.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsStorage))
	d.localModelsAdmissionV2.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsAdmissionV2))
	d.localModelsCatalogV2.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsCatalogV2))
	d.localModelsBestForTier.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsBestForTier))
	d.localModelsDownloadSource.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsDownloadSource))
	d.localModelsForwardCompat.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsForwardCompat))
	d.localModelsEngineUpgrade.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsEngineUpgrade))
	d.localHealthTuning.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalHealthTuning))
	d.localModelsInactive.Store(slices.Contains(command.ServiceFeatures, "local_models_inactive"))
	d.remoteAudioMetadata.Store(slices.Contains(command.ServiceFeatures, "remote_audio_metadata"))
	d.localSpeechForwardCompat.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalSpeechForwardCompat))
	d.prestartRuntimeStages.Store(slices.Contains(command.ServiceFeatures, serviceFeaturePrestartRuntimeStages))
	d.activityProgress.Store(slices.Contains(command.ServiceFeatures, serviceFeatureActivityProgress))
	d.mcpDiagnosis.Store(slices.Contains(command.ServiceFeatures, serviceFeatureMcpDiagnosis))
	d.mcpToolsBaselineFeature.Store(slices.Contains(command.ServiceFeatures, serviceFeatureMcpToolsBaseline))
	d.modelResponseTelemetry.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelResponseTelemetry))
	d.modelResponseTruncation.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelResponseTruncation))
	d.modelResponsePromptCache.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelResponsePromptCache))
	d.localModelLoadingStatus.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelLoadingStatus))
	d.modelInvokeOutcomes.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelInvokeOutcomes))
	d.modelInvokeFailureCode.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelInvokeFailureCode))
	d.localModelUnavailable.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelUnavailable))
	d.modelGatewayUnavailable.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelGatewayUnavailable))
	d.byokAuthenticationFailed.Store(slices.Contains(command.ServiceFeatures, serviceFeatureByokAuthenticationFailed))
	d.runtimeFailureDetail.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeFailureDetail))
	d.quotaLimitMetadata.Store(slices.Contains(command.ServiceFeatures, serviceFeatureQuotaLimitMetadata))
	d.antigravityVault.Store(slices.Contains(command.ServiceFeatures, serviceFeatureAntigravityVault))
	d.googleDirect.Store(slices.Contains(command.ServiceFeatures, serviceFeatureGoogleDirect))
	d.routinePrecheck.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRoutinePrecheck))
	d.lookAroundProbe.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLookAroundProbe))
	d.agentTaskWorktree.Store(slices.Contains(command.ServiceFeatures, serviceFeatureAgentTaskWorktree))
	d.operationBackgroundWait.Store(slices.Contains(command.ServiceFeatures, serviceFeatureOperationBackgroundWait))
	d.dynamicReasoningEfforts.Store(slices.Contains(command.ServiceFeatures, serviceFeatureDynamicReasoningEfforts))
	d.herdrCoreV1.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHerdrCoreV1))
	d.herdrCoreStream.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHerdrCoreStream))
	d.herdrCoreViewer.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHerdrCoreViewer))
	d.herdrCoreStatusKind.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHerdrCoreStatusKind))
	d.herdrCorePhoneAlertGate.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHerdrCorePhoneAlertGate))
	d.closeHerdrCoreStreams("connection_epoch_changed")
	d.windowsGitBashFeature.Store(slices.Contains(command.ServiceFeatures, serviceFeatureWindowsGitBash))
	d.runtimeAvailableVersion.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeAvailableVersion))
	d.runtimeIdentityDiagnostics.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeIdentityDiagnostics))
	runtimeHealth := slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeHealth)
	d.runtimeHealth.Store(runtimeHealth)
	d.runtimeCommands.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeCommands))
	d.runtimeCatalogDiagnosticCodes.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeCatalogDiagnosticCodes))
	d.sandboxPassport.Store(runtimeHealth && slices.Contains(command.ServiceFeatures, serviceFeatureSandboxPassport))
	d.dshRuntime.Store(slices.Contains(command.ServiceFeatures, serviceFeatureDSHRuntime))
	d.cliTools.Store(slices.Contains(command.ServiceFeatures, serviceFeatureCLITools))
	d.reportRuntimeDiagnosticsPending.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRuntimeDiagnosticsPending))
	d.dshExtensions.Store(slices.Contains(command.ServiceFeatures, serviceFeatureDSHExtensions))
	d.antigravityHistory.Store(slices.Contains(command.ServiceFeatures, serviceFeatureAntigravityHistory))
	d.antigravityUsageProvider.Store(slices.Contains(command.ServiceFeatures, serviceFeatureAntigravityUsageProvider))
	d.piUsageProvider.Store(slices.Contains(command.ServiceFeatures, serviceFeaturePiUsageProvider))
	d.byorUsageProvider.Store(slices.Contains(command.ServiceFeatures, serviceFeatureBYORUsageProvider))
	d.modelInvokeUsageDetails.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelInvokeUsageDetails))
	d.modelInvokeDelta.Store(slices.Contains(command.ServiceFeatures, serviceFeatureModelInvokeDelta))
	d.sessionCompactUsage.Store(slices.Contains(command.ServiceFeatures, serviceFeatureSessionCompactUsage))
	d.compactionTokenDetails.Store(slices.Contains(command.ServiceFeatures, serviceFeatureCompactionTokenDetails))
	d.browserPairing.Store(slices.Contains(command.ServiceFeatures, serviceFeatureBrowserPairing))
	d.localPlugins.Store(slices.Contains(command.ServiceFeatures, serviceFeaturePlugins))
	d.runnerDraining.Store(slices.Contains(command.ServiceFeatures, serviceFeatureRunnerDraining))
	d.hostMemoryPressureFeature.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHostMemoryPressure))
	d.hostMemoryPressurePolicyFeature.Store(slices.Contains(command.ServiceFeatures, serviceFeatureHostMemoryPressurePolicy))
	d.systemTelemetryPinnedSource.Store(slices.Contains(command.ServiceFeatures, serviceFeatureSystemTelemetryPinnedSource))
	localModels := slices.Contains(command.ServiceFeatures, serviceFeatureLocalModels)
	localModelsKit := slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsKitUpdate)
	d.localModelsKitCurrentEngines.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsKitCurrentEngines))
	d.localModelsKitAutoUpdate.Store(slices.Contains(command.ServiceFeatures, serviceFeatureLocalModelsKitAutoUpdate))
	localVoiceAsr := slices.Contains(command.ServiceFeatures, serviceFeatureLocalVoiceAsr)
	localVoiceTts := slices.Contains(command.ServiceFeatures, serviceFeatureLocalVoiceTts)
	if err := d.activateStreamAndReplay(ctx, stream, command.ReconcileOperationIDs, localModels, helloRev); err != nil {
		return err
	}
	// Publish contentURL only after welcome service_features and post-welcome
	// diagnostics have been recorded and sent, so background prefix warm-up
	// never observes a new contentURL with stale feature flags.
	contentURL := d.resolveGatewayLoopbackURL(command.ContextContentURL)
	d.contentURL.Store(&contentURL)
	d.setLocalModelsKitStream(stream, localModelsKit)
	d.setLocalSpeechStream(stream, localVoiceAsr)
	d.setLocalTtsStream(stream, localVoiceTts)
	_, _, _, _, initialPressure := d.sampleHostMemorySnapshot()
	d.applyHostMemoryPressure(initialPressure)
	d.heartbeat.start(connectionCtx, func(hbCtx context.Context) {
		d.heartbeatLoop(hbCtx, stream, command.HeartbeatIntervalMs)
	})
	d.publishCurrentLocalModelsKit()
	d.bootstrapLocalCapabilities(connectionCtx, localModels, localVoiceAsr, localVoiceTts)
	return nil
}

func (d *Daemon) setConnectionWelcome(epoch uint64, welcomedAt time.Time) {
	d.gatewayStateMu.Lock()
	d.connectionEpoch = epoch
	d.welcomeSeen = true
	d.welcomedAt = welcomedAt
	if d.welcomedEpochs == nil {
		d.welcomedEpochs = make(map[uint64]bool)
	}
	d.welcomedEpochs[epoch] = true
	d.gatewayStateMu.Unlock()
}

func (d *Daemon) resetConnectionWelcome() {
	d.gatewayStateMu.Lock()
	d.connectionEpoch = 0
	d.welcomeSeen = false
	d.welcomedAt = time.Time{}
	d.gatewayStateMu.Unlock()
}

func (d *Daemon) connectionWelcomeState() (welcomeSeen bool, epoch uint64, welcomedAt time.Time) {
	d.gatewayStateMu.RLock()
	defer d.gatewayStateMu.RUnlock()
	return d.welcomeSeen, d.connectionEpoch, d.welcomedAt
}

func (d *Daemon) validConnectionEpoch(epoch uint64) bool {
	d.gatewayStateMu.RLock()
	defer d.gatewayStateMu.RUnlock()
	return d.welcomeSeen && epoch == d.connectionEpoch
}

func (d *Daemon) GatewayState() string {
	d.gatewayStateMu.RLock()
	defer d.gatewayStateMu.RUnlock()
	return d.gatewayState
}

func (d *Daemon) setGatewayState(state string) {
	d.gatewayStateMu.Lock()
	d.gatewayState = state
	if state != "connected" {
		d.reconciled = false
	}
	d.gatewayStateMu.Unlock()
}

func (d *Daemon) recordWelcomedEpoch(epoch uint64) {
	d.gatewayStateMu.Lock()
	d.welcomedEpochs[epoch] = true
	d.gatewayStateMu.Unlock()
}

func (d *Daemon) welcomedEpoch(epoch uint64) bool {
	d.gatewayStateMu.RLock()
	defer d.gatewayStateMu.RUnlock()
	return d.welcomedEpochs[epoch]
}

func (d *Daemon) Reconciled() bool {
	d.gatewayStateMu.RLock()
	defer d.gatewayStateMu.RUnlock()
	return d.reconciled && d.gatewayState == "connected"
}

// UpdateRuntimeInventory publishes the Computer snapshot under one revision.
func (d *Daemon) UpdateRuntimeInventory(ctx context.Context, runtimes []string, diagnostics json.RawMessage, observations []transport.RegistrationObservation, inventory ...*wire.PluginInventory) error {
	hasInventory := len(inventory) > 0
	var nextInventory *wire.PluginInventory
	if hasInventory {
		nextInventory = inventory[0]
	}
	return d.updateRuntimeInventory(ctx, runtimes, diagnostics, observations, "", false, true, nextInventory, hasInventory)
}

// CompleteStartupBackfill marks the startup discovery backfill complete and
// republishes the current inventory so a negotiated diagnostics barrier is
// released even when the visible catalog did not change.
func (d *Daemon) CompleteStartupBackfill(ctx context.Context) error {
	d.startupBackfillPending.Store(false)
	runtimes, diagnostics, observations, _ := d.runtimeInventoryWithRevision()
	return d.UpdateRuntimeInventory(ctx, runtimes, diagnostics, observations)
}

// UpdateRuntimeInventoryWithAntigravityIdentity updates the Daemon's runtime
// inventory along with the strictly local-only effective Antigravity account
// key hash (never serialized on the wire or logged) so ready-to-ready wrapper
// account switches invalidate parked residents and quota cooldowns even when
// the new account has no email claim and host credentials are unchanged.
func (d *Daemon) UpdateRuntimeInventoryWithAntigravityIdentity(
	ctx context.Context,
	runtimes []string,
	diagnostics json.RawMessage,
	observations []transport.RegistrationObservation,
	antigravityAccountKeyHash string,
) error {
	return d.updateRuntimeInventory(ctx, runtimes, diagnostics, observations, antigravityAccountKeyHash, true, true, nil, false)
}

// UpdateRuntimeInventoryWithAntigravityObservation updates the Daemon's runtime
// inventory while explicitly marking whether the Antigravity diagnostic came
// from a fresh accepted probe (false for cached/replayed ticks and republishes).
func (d *Daemon) UpdateRuntimeInventoryWithAntigravityObservation(
	ctx context.Context,
	runtimes []string,
	diagnostics json.RawMessage,
	observations []transport.RegistrationObservation,
	antigravityAccountKeyHash string,
	freshObservation bool,
	inventory ...*wire.PluginInventory,
) error {
	hasInventory := len(inventory) > 0
	var nextInventory *wire.PluginInventory
	if hasInventory {
		nextInventory = inventory[0]
	}
	return d.updateRuntimeInventory(ctx, runtimes, diagnostics, observations, antigravityAccountKeyHash, true, freshObservation, nextInventory, hasInventory)
}

func (d *Daemon) updateRuntimeInventory(
	ctx context.Context,
	runtimes []string,
	diagnostics json.RawMessage,
	observations []transport.RegistrationObservation,
	antigravityAccountKeyHash string,
	hasAccountKeyHash bool,
	freshAntigravityObservation bool,
	inventory *wire.PluginInventory,
	hasInventory bool,
) error {
	if err := validateRuntimeInventoryScope(d.enabledRuntimes, runtimes, diagnostics, observations); err != nil {
		return err
	}
	d.inventoryMu.Lock()
	nextAccountKeyHash := d.antigravityState.accountKeyHash
	if hasAccountKeyHash {
		nextAccountKeyHash = strings.TrimSpace(antigravityAccountKeyHash)
	} else if curr, ok := runtimeDiagnosticFor(diagnostics, "antigravity"); !ok || curr.Status != "ready" {
		nextAccountKeyHash = ""
	} else if d.antigravityState.present && !strings.EqualFold(strings.TrimSpace(d.antigravityState.accountEmail), strings.TrimSpace(curr.AccountEmail)) {
		nextAccountKeyHash = ""
	}
	nextState := antigravityIdentityStateFromJSON(diagnostics, nextAccountKeyHash)
	if nextState.status == "ready" {
		// The wire payload deliberately omits the locally reconciled login.
		nextState.login = d.antigravityState.login
	}
	nextState.cached = !freshAntigravityObservation
	reconcileAction := d.reconcileAntigravityStateLocked(nextState, true)
	d.runtimes = append([]string(nil), runtimes...)
	d.runtimeDiagnostics = append(json.RawMessage(nil), diagnostics...)
	if hasInventory {
		d.pluginInventory = inventory
	}
	publishedInventory := d.pluginInventory
	if observations != nil {
		d.runtimeObservations = append([]transport.RegistrationObservation(nil), observations...)
	}
	d.diagnosticsRevision = nextRevisionAbove(saturatingIncrement(d.diagnosticsRevision), d.runtimeObservations)
	revision := d.diagnosticsRevision
	payload := append(json.RawMessage(nil), d.runtimeDiagnostics...)
	rawDiagnostics := append(json.RawMessage(nil), d.runtimeDiagnostics...)
	pendingBackfill := d.startupBackfillPending.Load()
	reportPending := d.reportRuntimeDiagnosticsPending.Load()
	d.inventoryMu.Unlock()

	if reconcileAction.reason != "" {
		d.invalidateAntigravityForReconcile(reconcileAction)
	}

	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	if d.diagnosticsStream == nil || revision <= d.sentDiagnosticsRevision {
		return nil
	}
	gates := d.diagnosticGates()
	payload, _ = filterGatewayDiagnosticsJSON(payload, gates)
	if !gates.localPlugins {
		publishedInventory = nil
	}
	if gates.runtimeHealth && gates.sandboxPassport {
		payload = d.projectSandboxPassports(payload)
	}
	if diagnosticsPayloadEmpty(payload) && reportPending && !diagnosticsPayloadEmpty(rawDiagnostics) {
		payload = dshOnlyLegacyHelloDiagnostic(firstRuntimeDiagnosticCheckedAt(rawDiagnostics))
	}
	if diagnosticsPayloadEmpty(payload) {
		// RuntimeDiagnostics requires minItems: 1 on the wire; when only
		// unsupported runtimes (such as dsh before dsh_runtime negotiation)
		// exist, skip emitting an empty diagnostics frame.
		return nil
	}
	ev := protocol.Event{
		Type: protocol.EventRuntimeDiagnostics, ProtocolVersion: d.protocolVersion,
		RunnerID: d.computerID, Revision: revision, SentAt: time.Now().UTC(),
		WindowsGitBash:  d.WindowsGitBashReport(),
		PluginInventory: publishedInventory,
		Payload:         payload,
	}
	if d.cliTools.Load() {
		ev.CLIToolsSupported = new(true)
	}
	if reportPending {
		ev.RuntimeDiagnosticsPending = &pendingBackfill
	}
	if d.dshExtensions.Load() {
		supported := true
		ev.DshExtensionsSupported = &supported
	}
	if d.mcpToolsBaselineFeature.Load() {
		supported := true
		ev.McpToolsBaselineSupported = &supported
	}
	if err := d.diagnosticsStream.Send(ctx, ev); err != nil {
		return err
	}
	d.sentDiagnosticsRevision = max(d.sentDiagnosticsRevision, revision)
	return nil
}

// InvalidateAntigravityResidents cancels in-flight Antigravity provider
// prepares and session compactions, stops parked Antigravity residents, and
// clears single-account quota cooldowns and background model sessions when
// credentials change.
func (d *Daemon) InvalidateAntigravityResidents(reason string) {
	d.invalidateAntigravityResidentsWithQuotaClear(reason, func(tracker *provider.QuotaCooldownTracker) {
		tracker.InvalidateAntigravityOAuth()
	})
}

// InvalidateAntigravityResidentsForCredentialSwitch stops parked Antigravity
// residents and evicts retired cooldown entries while preserving cooldowns and
// in-flight completions already belonging to currentCredFingerprint.
func (d *Daemon) InvalidateAntigravityResidentsForCredentialSwitch(reason, previousCredFingerprint, currentCredFingerprint string) {
	if previousCredFingerprint == "" || currentCredFingerprint == "" || previousCredFingerprint == currentCredFingerprint {
		return
	}
	d.cancelProviderPrepares(func(entry *providerPrepare) bool {
		return entry.runtimeType == "antigravity" && entry.credential == previousCredFingerprint
	}, reason)
	d.cancelSessionCompacts(func(entry *sessionCompact) bool {
		return entry.runtimeType == "antigravity" && entry.credential == previousCredFingerprint
	}, reason)
	d.executor.QuotaCooldown.ClearRuntimeForCredentialSwitch("antigravity", previousCredFingerprint, currentCredFingerprint)
	if closer, ok := d.modelInvoker.(interface{ CloseAntigravitySessionsForCredential(string) }); ok {
		closer.CloseAntigravitySessionsForCredential(previousCredFingerprint)
	}
	if err := native.StopAntigravityResidentsForCredential(previousCredFingerprint); err != nil {
		slog.Warn("runner.resident.stop_failed", "provider", "antigravity", "reason", reason, "error", err)
	}
}

// InvalidateAntigravityResidentsForAccountSwitch stops parked Antigravity
// residents and evicts cooldown entries not matching currentAccountKeyHash so
// a newly switched account's cooldowns and in-flight completions survive.
func (d *Daemon) InvalidateAntigravityResidentsForAccountSwitch(reason, currentAccountKeyHash string) {
	d.invalidateAntigravityResidentsWithQuotaClear(reason, func(tracker *provider.QuotaCooldownTracker) {
		tracker.ClearRuntimeExceptAccount("antigravity", currentAccountKeyHash)
	})
}

func (d *Daemon) invalidateAntigravityResidentsWithQuotaClear(reason string, clearQuota func(*provider.QuotaCooldownTracker)) {
	d.cancelProviderPrepares(providerPrepareForRuntime("antigravity"), reason)
	d.cancelSessionCompacts(sessionCompactForRuntime("antigravity"), reason)
	if reason == "credentials_changed" || reason == "account_switched" {
		if d.executor.QuotaCooldown != nil && clearQuota != nil {
			clearQuota(d.executor.QuotaCooldown)
		}
		if closer, ok := d.modelInvoker.(interface{ CloseAntigravitySessions() }); ok {
			closer.CloseAntigravitySessions()
		}
	}
	if err := native.StopParkedAntigravityResidentsForCredentials(); err != nil {
		slog.Warn("runner.resident.stop_failed", "provider", "antigravity", "reason", reason, "error", err)
	}
}

type runtimeDiagnosticSummary struct {
	Type               string `json:"type"`
	Status             string `json:"status"`
	Version            string `json:"version"`
	AccountEmail       string `json:"account_email"`
	ExecutableOverride string `json:"executable_override"`
}

func runtimeDiagnosticFor(raw json.RawMessage, runtimeType string) (runtimeDiagnosticSummary, bool) {
	if len(raw) == 0 {
		return runtimeDiagnosticSummary{}, false
	}
	var diagnostics []runtimeDiagnosticSummary
	if json.Unmarshal(raw, &diagnostics) != nil {
		return runtimeDiagnosticSummary{}, false
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == runtimeType {
			return diagnostic, true
		}
	}
	return runtimeDiagnosticSummary{}, false
}

func (d *Daemon) runtimeInventoryWithRevision() ([]string, json.RawMessage, []transport.RegistrationObservation, uint64) {
	d.inventoryMu.RLock()
	defer d.inventoryMu.RUnlock()
	return append([]string(nil), d.runtimes...),
		append(json.RawMessage(nil), d.runtimeDiagnostics...),
		append([]transport.RegistrationObservation(nil), d.runtimeObservations...),
		d.diagnosticsRevision
}

func nextRevisionAbove(minimum uint64, observations []transport.RegistrationObservation) uint64 {
	next := max(minimum, 1)
	for _, observation := range observations {
		if observation.Revision >= next {
			next = saturatingIncrement(observation.Revision)
		}
	}
	return next
}

func saturatingIncrement(revision uint64) uint64 {
	if revision == math.MaxUint64 {
		return math.MaxUint64
	}
	return revision + 1
}

func (d *Daemon) advanceDiagnosticsRevisionAbove(observations []transport.RegistrationObservation, snapshotRevision uint64) uint64 {
	if len(observations) == 0 {
		return snapshotRevision
	}
	d.inventoryMu.Lock()
	defer d.inventoryMu.Unlock()
	previous := d.diagnosticsRevision
	d.diagnosticsRevision = nextRevisionAbove(d.diagnosticsRevision, observations)
	if previous == snapshotRevision {
		return d.diagnosticsRevision
	}
	return snapshotRevision
}

func (d *Daemon) clearDiagnosticsStream(stream transport.Stream) {
	cleared := false
	d.connectionMu.Lock()
	if d.diagnosticsStream == stream {
		d.diagnosticsStream = nil
		d.sentDiagnosticsRevision = 0
		d.modelInvokeOutcomes.Store(false)
		d.modelInvokeFailureCode.Store(false)
		d.modelGatewayUnavailable.Store(false)
		d.byokAuthenticationFailed.Store(false)
		d.runtimeFailureDetail.Store(false)
		d.quotaLimitMetadata.Store(false)
		d.operationBackgroundWait.Store(false)
		d.dynamicReasoningEfforts.Store(false)
		d.herdrCoreV1.Store(false)
		d.herdrCoreStream.Store(false)
		d.herdrCoreStatusKind.Store(false)
		d.herdrCorePhoneAlertGate.Store(false)
		d.herdrCoreViewer.Store(false)
		d.windowsGitBashFeature.Store(false)
		d.byokConcurrency.Store(false)
		d.byokDisplayName.Store(false)
		d.selfHostedModels.Store(false)
		d.antigravityModelSource.Store(false)
		d.runtimeAvailableVersion.Store(false)
		d.runtimeIdentityDiagnostics.Store(false)
		d.runtimeHealth.Store(false)
		d.runtimeCommands.Store(false)
		d.runtimeCatalogDiagnosticCodes.Store(false)
		d.sandboxPassport.Store(false)
		d.dshRuntime.Store(false)
		d.dshExtensions.Store(false)
		d.cliTools.Store(false)
		d.antigravityHistory.Store(false)
		d.antigravityUsageProvider.Store(false)
		d.piUsageProvider.Store(false)
		d.byorUsageProvider.Store(false)
		d.modelInvokeUsageDetails.Store(false)
		d.modelInvokeDelta.Store(false)
		d.sessionCompactUsage.Store(false)
		d.compactionTokenDetails.Store(false)
		d.prestartRuntimeStages.Store(false)
		d.activityProgress.Store(false)
		d.mcpDiagnosis.Store(false)
		d.mcpToolsBaselineFeature.Store(false)
		d.modelResponseTelemetry.Store(false)
		d.modelResponseTruncation.Store(false)
		d.modelResponsePromptCache.Store(false)
		d.localModelLoadingStatus.Store(false)
		d.browserPairing.Store(false)
		d.localPlugins.Store(false)
		d.localGatewayV1.Store(false)
		d.systemTelemetryPinnedSource.Store(false)
		cleared = true
	}
	if d.localModelsStream == stream {
		d.localModelsStream = nil
		d.localModelsInactive.Store(false)
		d.localModelsDiagnostics.Store(false)
		d.localModelsEngine.Store(false)
		d.localModelsConcurrencyProbe.Store(false)
		d.localModelsExternalHolders.Store(false)
		d.localModelsStorage.Store(false)
		d.localModelsAdmissionV2.Store(false)
		d.localModelsCatalogV2.Store(false)
		d.localModelsBestForTier.Store(false)
		d.localModelsDownloadSource.Store(false)
		d.localModelsForwardCompat.Store(false)
		d.localModelsEngineUpgrade.Store(false)
		d.localHealthTuning.Store(false)
		d.localModelUnavailable.Store(false)
	}
	if d.localModelsKitStream == stream {
		d.localModelsKitStream = nil
		d.localModelsKitUpdate.Store(false)
		d.localModelsKitCurrentEngines.Store(false)
		d.localModelsKitAutoUpdate.Store(false)
	}
	if d.localSpeechStream == stream {
		d.localSpeechStream = nil
		d.remoteAudioMetadata.Store(false)
		d.localSpeechForwardCompat.Store(false)
	}
	if d.localTtsStream == stream {
		d.localTtsStream = nil
	}
	if cleared {
		d.antigravityVault.Store(false)
		d.googleDirect.Store(false)
	}
	d.connectionMu.Unlock()
	if cleared {
		d.cancelWelcomeBootstrap()
		d.closeHerdrCoreStreams("connection_lost")
	}
}

// capabilities lists the host features this Computer has; everything else is
// part of protocol 2 itself.
func (d *Daemon) capabilities() []string {
	// Every platform answers computer_permission: a non-macOS Computer
	// reports that it has no permissions to grant.
	capabilities := []string{wire.CapabilityComputerPermissions}
	if d.browserConnections != nil {
		capabilities = append(capabilities, wire.CapabilityBrowserConnection)
	}
	return capabilities
}

func (d *Daemon) handleLocalSkillCommand(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	if d.localSkills == nil {
		return errors.New("Local Skill catalog is unavailable")
	}
	outcome, err := d.localSkills.Handle(ctx, command.Payload)
	if err != nil {
		return err
	}
	var header struct {
		Kind    string `json:"kind"`
		Outcome string `json:"outcome"`
	}
	if err := json.Unmarshal(outcome, &header); err != nil || header.Outcome == "" {
		return errors.New("Local Skill catalog returned an invalid outcome")
	}
	route := protocol.EventCapabilitySkillsScanned
	switch header.Kind {
	case wire.KindSkillsPackage:
		route = protocol.EventCapabilitySkillsPackaged
		if header.Outcome == wire.OutcomeFailed {
			route = protocol.EventCapabilitySkillsPackageFailed
		}
	default:
		if header.Outcome == wire.OutcomeFailed {
			route = protocol.EventCapabilitySkillsFailed
		}
	}
	return stream.Send(ctx, protocol.Event{
		Type: route, ProtocolVersion: command.ProtocolVersion,
		CommandID: command.CommandID, RunnerID: command.RunnerID,
		TenantID: command.TenantID, OwnerActorID: command.OwnerActorID,
		ConnectionEpoch: command.ConnectionEpoch, SentAt: time.Now().UTC(), Payload: outcome,
	})
}

func mergeRegistrationObservations(discovered, retained []transport.RegistrationObservation) []transport.RegistrationObservation {
	values := make(map[string]transport.RegistrationObservation, len(discovered)+len(retained))
	for _, observation := range retained {
		key := observation.TenantID + "\x00" + observation.OwnerActorID + "\x00" + observation.ProviderType
		values[key] = observation
	}
	for _, observation := range discovered {
		key := observation.TenantID + "\x00" + observation.OwnerActorID + "\x00" + observation.ProviderType
		if retainedObservation, ok := values[key]; ok {
			// Server snapshots and local probes have independent counters. Use
			// the current probe's state, advancing past the retained high-water
			// mark instead of replaying a stale unavailable/offline observation.
			if observation.Revision <= retainedObservation.Revision {
				observation.Revision = retainedObservation.Revision + 1
			}
		}
		values[key] = observation
	}
	result := make([]transport.RegistrationObservation, 0, len(values))
	for _, observation := range values {
		result = append(result, observation)
	}
	sort.Slice(result, func(i, j int) bool {
		left := result[i].TenantID + "\x00" + result[i].OwnerActorID + "\x00" + result[i].ProviderType
		right := result[j].TenantID + "\x00" + result[j].OwnerActorID + "\x00" + result[j].ProviderType
		return left < right
	})
	return result
}

// Losing a Gateway session that lasted this long restarts backoff at the
// shortest delay; quicker rejections keep backing off.
const stableGatewayConnection = time.Minute

// A restarting Agent Service is back within seconds; escalating backoff from
// refused dials would delay the first user message after the deploy.
const gatewayRestartRedialWindow = 2 * time.Minute

func defaultRetryDelay(override func(int) time.Duration) func(int) time.Duration {
	if override != nil {
		return override
	}
	return func(attempt int) time.Duration {
		if attempt < 0 {
			attempt = 0
		}
		if attempt > 5 {
			attempt = 5
		}
		ceiling := time.Second * time.Duration(1<<attempt)
		// Jitter keeps Computers that lose a shared link from redialing in lockstep.
		return ceiling/2 + mathrand.N(ceiling/2+1) //nolint:gosec // reconnect jitter is not security sensitive
	}
}

// The ledger keeps the original payload so a later compatible peer can replay it.
func (d *Daemon) negotiatedPrestartStatus(event protocol.Event) protocol.Event {
	if d.prestartRuntimeStages.Load() || event.Type != protocol.EventOperationEvent || !bytes.Contains(event.Payload, []byte(`"stage"`)) {
		return event
	}
	var status struct{ Type, Status, Stage string }
	if json.Unmarshal(event.Payload, &status) == nil && status.Type == "status.changed" && status.Status == "queued" &&
		(status.Stage == "retrying_model" || status.Stage == "compacting_context") {
		event.Payload = json.RawMessage(`{"type":"status.changed","status":"working"}`)
	}
	return event
}

// negotiatedActivityProgress strips structured progress fields from activity
// frames when replaying or delivering to an Agent Service without
// serviceFeatureActivityProgress.
func (d *Daemon) negotiatedActivityProgress(event protocol.Event) protocol.Event {
	if d.activityProgress.Load() || event.Type != protocol.EventOperationEvent || !bytes.Contains(event.Payload, []byte(`"progress"`)) {
		return event
	}
	var body map[string]any
	if json.Unmarshal(event.Payload, &body) != nil {
		return event
	}
	kind, _ := body["type"].(string)
	if (kind != "activity.started" && kind != "activity.updated") || body["progress"] == nil {
		return event
	}
	delete(body, "progress")
	if rewritten, err := json.Marshal(body); err == nil {
		event.Payload = rewritten
	}
	return event
}

// negotiatedMcpDiagnosis strips optional mcp_diagnosis payloads when the Agent
// Service does not advertise serviceFeatureMcpDiagnosis, and projects
// tools_changed entries to legacy-safe policy_blocked when the Agent Service
// advertises serviceFeatureMcpDiagnosis without serviceFeatureMcpToolsBaseline.
func (d *Daemon) negotiatedMcpDiagnosis(event protocol.Event) protocol.Event {
	if event.Type != protocol.EventOperationEvent || !bytes.Contains(event.Payload, []byte(`"mcp_diagnosis"`)) {
		return event
	}
	allowDiagnosis := d.mcpDiagnosis.Load()
	allowBaseline := d.mcpToolsBaselineFeature.Load()
	if allowDiagnosis && allowBaseline {
		return event
	}
	var body map[string]any
	if json.Unmarshal(event.Payload, &body) != nil {
		return event
	}
	kind, _ := body["type"].(string)
	if kind != "status.changed" || body["mcp_diagnosis"] == nil {
		return event
	}
	if !allowDiagnosis {
		delete(body, "mcp_diagnosis")
		if rewritten, err := json.Marshal(body); err == nil {
			event.Payload = rewritten
		}
		return event
	}
	diag, ok := body["mcp_diagnosis"].(map[string]any)
	if !ok {
		return event
	}
	changed := false
	if servers, ok := diag["servers"].([]any); ok {
		for _, item := range servers {
			server, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if reason, _ := server["reason"].(string); reason == string(mcpproxy.ReasonToolsChanged) {
				server["reason"] = string(mcpproxy.ReasonPolicyBlocked)
				server["detail"] = "MCP server is blocked by policy"
				server["retryable"] = false
				changed = true
			}
		}
	}
	if route, _ := diag["settings_route"].(string); route == mcpproxy.ToolsBaselineSettingsRoute {
		diag["settings_route"] = mcpproxy.DefaultSettingsRoute
		changed = true
	}
	if !changed {
		return event
	}
	if rewritten, err := json.Marshal(body); err == nil {
		event.Payload = rewritten
	}
	return event
}

// negotiatedModelResponseTelemetry strips optional model.responded telemetry
// and truncation fields when replaying or delivering to an Agent Service
// without serviceFeatureModelResponseTelemetry or
// serviceFeatureModelResponseTruncation.
func (d *Daemon) negotiatedModelResponseTelemetry(event protocol.Event) protocol.Event {
	allowTelemetry := d.modelResponseTelemetry.Load()
	allowTruncation := d.modelResponseTruncation.Load()
	allowPromptCache := d.modelResponsePromptCache.Load()
	if (allowTelemetry && allowTruncation && allowPromptCache) || event.Type != protocol.EventOperationEvent || !bytes.Contains(event.Payload, []byte(`"model.responded"`)) {
		return event
	}
	var body map[string]any
	if json.Unmarshal(event.Payload, &body) != nil {
		return event
	}
	if kind, _ := body["type"].(string); kind != "model.responded" {
		return event
	}
	changed := false
	if !allowTelemetry {
		for _, key := range []string{"engine", "prompt_ms", "decode_ms", "tokens_per_second", "kv_hit_ratio", "cumulative_kv_hit_ratio", "kv_degraded_reason"} {
			if _, exists := body[key]; exists {
				delete(body, key)
				changed = true
			}
		}
	}
	if !allowTruncation {
		if _, exists := body["truncated_reason"]; exists {
			delete(body, "truncated_reason")
			changed = true
		}
	}
	if !allowPromptCache {
		for _, key := range []string{"prompt_cache_ttl_seconds", "prompt_cache_expires_at", "prompt_cache_estimated"} {
			if _, exists := body[key]; exists {
				delete(body, key)
				changed = true
			}
		}
	}
	if !changed {
		return event
	}
	if rewritten, err := json.Marshal(body); err == nil {
		event.Payload = rewritten
	}
	return event
}

func (d *Daemon) replayRetainedEvents(ctx context.Context, stream transport.Stream, operationIDs []string) error {
	_, err := d.replayRetainedEventsWithSeq(ctx, stream, operationIDs)
	return err
}

func (d *Daemon) replayRetainedEventsWithSeq(ctx context.Context, stream transport.Stream, operationIDs []string) (map[string]uint64, error) {
	events, err := d.ledger.Replay(ctx, operationIDs)
	if err != nil {
		return nil, err
	}
	usageFeatures := d.usageProviderFeatures()
	failureFeatures := d.failurePayloadFeatures()
	allowDSHRuntime := d.dshRuntime.Load()
	allowLocalPlugins := d.localPlugins.Load()
	maxReplayedSeq := make(map[string]uint64, len(operationIDs))
	for _, event := range events {
		if (!allowDSHRuntime && event.RuntimeType == "dsh") ||
			(!allowLocalPlugins && event.RuntimeType == "acp") {
			// Older Agent Services without dsh_runtime / local_plugins reject
			// runtime_type="dsh" / "acp" on operation frames; keep events
			// retained in the ledger instead of breaking the connection.
			continue
		}
		event, err = transport.BoundToolOutput(event)
		if err != nil {
			return nil, err
		}
		event = downgradeUnsupportedUsageProviders(event, usageFeatures)
		event = downgradeUnsupportedFailurePayload(event, failureFeatures)
		event = d.negotiatedPrestartStatus(event)
		event = d.negotiatedActivityProgress(event)
		event = d.negotiatedMcpDiagnosis(event)
		event = d.negotiatedModelResponseTelemetry(event)
		if err := stream.Send(ctx, event); err != nil {
			return nil, err
		}
		if event.Sequence > maxReplayedSeq[event.OperationID] {
			maxReplayedSeq[event.OperationID] = event.Sequence
		}
	}
	return maxReplayedSeq, nil
}

// setLocalSpeechStream updates the live stream used to publish runner.local_speech snapshots.
func (d *Daemon) setLocalSpeechStream(stream transport.Stream, enabled bool) {
	d.connectionMu.Lock()
	if enabled {
		d.localSpeechStream = stream
	} else {
		d.localSpeechStream = nil
	}
	d.connectionMu.Unlock()
}

// setLocalTtsStream updates the live stream used to publish runner.local_tts snapshots.
func (d *Daemon) setLocalTtsStream(stream transport.Stream, enabled bool) {
	d.connectionMu.Lock()
	if enabled {
		d.localTtsStream = stream
	} else {
		d.localTtsStream = nil
	}
	d.connectionMu.Unlock()
}

// activateStreamAndReplay makes stream the live connection; localModels says
// whether its Agent Service accepts runner.local_models. It publishes the
// latest runtime diagnostics when inventory advanced after runner.hello, when
// the Agent Service advertises dynamic_reasoning_efforts / byok_concurrency
// and runner.hello stripped those fields, or when a Windows Computer reports
// negotiated windows_git_bash availability.
func (d *Daemon) activateStreamAndReplay(ctx context.Context, stream transport.Stream, operationIDs []string, localModels bool, helloRev uint64) error {
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	d.diagnosticsStream = stream
	d.sentDiagnosticsRevision = helloRev
	d.operationStream = stream
	d.localModelsStream = nil
	if localModels {
		d.localModelsStream = stream
	}
	gates := d.diagnosticGates()
	allowDSHExtensions := d.dshExtensions.Load()
	allowMcpToolsBaseline := d.mcpToolsBaselineFeature.Load()
	reportWindowsGitBash := d.WindowsGitBashReport()
	reportByokDisplayName := d.ByokDisplayNameReport()
	// Always replay retained events BEFORE sending the post-welcome diagnostics
	// sync frame so any DSH operation that completed while disconnected delivers
	// its real terminal outcome before the Gateway runs deferred host_restart
	// reconciliation on runner.runtime_diagnostics.
	maxReplayedSeq, err := d.replayRetainedEventsWithSeq(ctx, stream, operationIDs)
	if err != nil {
		return err
	}
	var postWelcomeActiveOps json.RawMessage
	var postWelcomeAgentRunners json.RawMessage
	var hasDeferredActiveOps bool
	var hasDeferredRunners bool
	if gates.dshRuntime || gates.localPlugins {
		type retainedSyncLedger interface {
			ActiveOrPendingReplay(context.Context, map[string]struct{}, map[string]uint64) (json.RawMessage, error)
		}
		reconciledIDs := make(map[string]struct{}, len(operationIDs))
		for _, opID := range operationIDs {
			reconciledIDs[opID] = struct{}{}
		}
		var activeOps json.RawMessage
		var activeErr error
		if syncLedger, ok := d.ledger.(retainedSyncLedger); ok {
			activeOps, activeErr = syncLedger.ActiveOrPendingReplay(ctx, reconciledIDs, maxReplayedSeq)
		} else {
			activeOps, activeErr = d.ledger.Active(ctx)
		}
		if activeErr == nil && len(activeOps) > 0 {
			filteredActiveOps := filterGatewayActiveOperations(activeOps, gates.dshRuntime, gates.localPlugins)
			helloActiveOps := filterGatewayActiveOperations(activeOps, false, false)
			if !bytes.Equal(helloActiveOps, filteredActiveOps) {
				hasDeferredActiveOps = true
				postWelcomeActiveOps = filteredActiveOps
			}
		}
		if assignedRunners, assignErr := d.assignments.List(ctx); assignErr == nil && len(assignedRunners) > 0 {
			filteredRunners := filterGatewayAgentRunners(assignedRunners, gates.dshRuntime, gates.localPlugins)
			helloRunners := filterGatewayAgentRunners(assignedRunners, false, false)
			if len(helloRunners) != len(filteredRunners) {
				hasDeferredRunners = true
				runnersForWire := filteredRunners
				if !gates.dynamicEfforts {
					runnersForWire = filterLegacyAgentRunnerEfforts(runnersForWire)
				}
				if encoded, encErr := json.Marshal(runnersForWire); encErr == nil {
					postWelcomeAgentRunners = encoded
				}
			}
		}
	}
	// Lock order is strictly connectionMu -> inventoryMu; never invert.
	d.inventoryMu.Lock()
	latestRev := d.diagnosticsRevision
	pendingBackfill := d.startupBackfillPending.Load()
	helloFiltered, _ := filterGatewayDiagnosticsJSON(d.runtimeDiagnostics, diagnosticGates{})
	if diagnosticsPayloadEmpty(helloFiltered) && !diagnosticsPayloadEmpty(d.runtimeDiagnostics) {
		helloFiltered = dshOnlyLegacyHelloDiagnostic(firstRuntimeDiagnosticCheckedAt(d.runtimeDiagnostics))
	}
	postWelcomeDiag, _ := filterGatewayDiagnosticsJSON(d.runtimeDiagnostics, gates)
	inventory := d.pluginInventory
	if !gates.localPlugins {
		inventory = nil
	}
	postWelcomeDiagEmpty := diagnosticsPayloadEmpty(postWelcomeDiag)
	unlockedByWelcome := inventory != nil || (!postWelcomeDiagEmpty && !bytes.Equal(helloFiltered, postWelcomeDiag))
	dshDiagUnlocked := gates.dshRuntime && !bytes.Equal(
		mustFilterDiagnosticsWithoutDSH(d.runtimeDiagnostics, gates),
		postWelcomeDiag,
	)
	acpDiagUnlocked := gates.localPlugins && !bytes.Equal(
		mustFilterDiagnosticsWithoutACP(d.runtimeDiagnostics, gates),
		postWelcomeDiag,
	)
	deferredSyncNeeded := (gates.dshRuntime || gates.localPlugins) &&
		(dshDiagUnlocked || acpDiagUnlocked || hasDeferredActiveOps || hasDeferredRunners)
	needPublish := (!postWelcomeDiagEmpty &&
		((helloRev != 0 && latestRev > d.sentDiagnosticsRevision) ||
			unlockedByWelcome ||
			deferredSyncNeeded ||
			reportWindowsGitBash != nil)) ||
		d.reportRuntimeDiagnosticsPending.Load() ||
		d.cliTools.Load() ||
		allowDSHExtensions ||
		allowMcpToolsBaseline ||
		reportByokDisplayName != nil ||
		(gates.localPlugins && (inventory != nil || hasDeferredActiveOps || hasDeferredRunners))
	if postWelcomeDiagEmpty && needPublish && !diagnosticsPayloadEmpty(d.runtimeDiagnostics) {
		postWelcomeDiag = dshOnlyLegacyHelloDiagnostic(firstRuntimeDiagnosticCheckedAt(d.runtimeDiagnostics))
		postWelcomeDiagEmpty = diagnosticsPayloadEmpty(postWelcomeDiag)
	}
	// The wire contract requires at least one runtime diagnostic. A Computer
	// with no diagnostics has nothing safe to publish during stream activation,
	// even when a feature flag would otherwise force an update.
	if postWelcomeDiagEmpty {
		needPublish = false
	}
	if needPublish && latestRev <= d.sentDiagnosticsRevision {
		d.diagnosticsRevision = nextRevisionAbove(saturatingIncrement(d.diagnosticsRevision), d.runtimeObservations)
		latestRev = d.diagnosticsRevision
	}
	d.inventoryMu.Unlock()
	if !needPublish {
		return nil
	}
	payloadDiag := postWelcomeDiag
	if gates.runtimeHealth && gates.sandboxPassport {
		payloadDiag = d.projectSandboxPassports(payloadDiag)
	}
	if len(payloadDiag) == 0 {
		payloadDiag = json.RawMessage("[]")
	}
	ev := protocol.Event{
		Type: protocol.EventRuntimeDiagnostics, ProtocolVersion: d.protocolVersion,
		RunnerID: d.computerID, Revision: latestRev, SentAt: time.Now().UTC(),
		WindowsGitBash:  reportWindowsGitBash,
		ByokDisplayName: reportByokDisplayName,
		PluginInventory: inventory,
		Payload:         payloadDiag,
	}
	if d.reportRuntimeDiagnosticsPending.Load() {
		ev.RuntimeDiagnosticsPending = &pendingBackfill
	}
	if gates.dshRuntime || gates.localPlugins {
		ev.ActiveOperations = postWelcomeActiveOps
		ev.AgentRunners = postWelcomeAgentRunners
	}
	if d.cliTools.Load() {
		ev.CLIToolsSupported = new(true)
	}
	if allowDSHExtensions {
		supported := true
		ev.DshExtensionsSupported = &supported
	}
	if allowMcpToolsBaseline {
		supported := true
		ev.McpToolsBaselineSupported = &supported
	}
	if err := stream.Send(ctx, ev); err != nil {
		return err
	}
	d.sentDiagnosticsRevision = max(d.sentDiagnosticsRevision, latestRev)
	return nil
}

// filterLegacyAgentRunnerEfforts returns a copy of records with any non-legacy
// runtime.reasoning_effort removed so runner.hello remains valid for older
// Agent Services enforcing the 7-value enum schema.
func filterLegacyAgentRunnerEfforts(records []assignment.Record) []assignment.Record {
	if len(records) == 0 {
		return records
	}
	result := make([]assignment.Record, len(records))
	for i, record := range records {
		result[i] = record
		if len(record.Runtime) == 0 {
			continue
		}
		var runtimeFields map[string]json.RawMessage
		if json.Unmarshal(record.Runtime, &runtimeFields) != nil {
			continue
		}
		rawEffort, ok := runtimeFields["reasoning_effort"]
		if !ok {
			continue
		}
		var effort string
		if json.Unmarshal(rawEffort, &effort) != nil || provider.LegacyRuntimeReasoningEffort(effort) {
			continue
		}
		delete(runtimeFields, "reasoning_effort")
		if encoded, err := json.Marshal(runtimeFields); err == nil {
			result[i].Runtime = encoded
		}
	}
	return result
}

func filterGatewayRuntimes(runtimes []string, allowDSHRuntime, allowLocalPlugins bool) []string {
	if (allowDSHRuntime && allowLocalPlugins) || len(runtimes) == 0 {
		return runtimes
	}
	out := make([]string, 0, len(runtimes))
	for _, rt := range runtimes {
		if (!allowDSHRuntime && rt == "dsh") || (!allowLocalPlugins && rt == "acp") {
			continue
		}
		out = append(out, rt)
	}
	return out
}

func filterGatewayAgentRunners(records []assignment.Record, allowDSHRuntime, allowLocalPlugins bool) []assignment.Record {
	if (allowDSHRuntime && allowLocalPlugins) || len(records) == 0 {
		return records
	}
	out := make([]assignment.Record, 0, len(records))
	for _, record := range records {
		if len(record.Runtime) > 0 {
			var rt struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(record.Runtime, &rt) == nil &&
				((!allowDSHRuntime && rt.Type == "dsh") || (!allowLocalPlugins && rt.Type == "acp")) {
				continue
			}
		}
		out = append(out, record)
	}
	return out
}

func firstRuntimeDiagnosticCheckedAt(raw json.RawMessage) time.Time {
	var diagnostics []provider.RuntimeDiagnostic
	if json.Unmarshal(raw, &diagnostics) == nil && len(diagnostics) > 0 && !diagnostics[0].CheckedAt.IsZero() {
		return diagnostics[0].CheckedAt.UTC()
	}
	return time.Time{}
}

func diagnosticsPayloadEmpty(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return true
	}
	var diagnostics []json.RawMessage
	if err := json.Unmarshal(trimmed, &diagnostics); err != nil {
		return false
	}
	return len(diagnostics) == 0
}

func dshOnlyLegacyHelloDiagnostic(checkedAt time.Time) json.RawMessage {
	if checkedAt.IsZero() {
		checkedAt = time.Now().UTC()
	}
	fallback := []provider.RuntimeDiagnostic{{
		Type:      "codex",
		Status:    "not_installed",
		Protocol:  "app-server",
		CheckedAt: checkedAt.UTC(),
		Models:    []provider.RuntimeModel{},
		Error: &provider.DiagnosticError{
			Code:    "RUNTIME_NOT_INSTALLED",
			Message: "Not installed",
		},
	}}
	encoded, err := json.Marshal(fallback)
	if err != nil {
		return nil
	}
	return encoded
}

// diagnosticGates captures the negotiated fields for a single publication.
// Its zero value is the legacy runner.hello projection.
type diagnosticGates struct {
	dynamicEfforts         bool
	availableVersion       bool
	byokConcurrency        bool
	runtimeIdentity        bool
	runtimeHealth          bool
	runtimeCommands        bool
	catalogDiagnosticCodes bool
	sandboxPassport        bool
	dshRuntime             bool
	localPlugins           bool
}

func (d *Daemon) diagnosticGates() diagnosticGates {
	return diagnosticGates{
		dynamicEfforts:         d.dynamicReasoningEfforts.Load(),
		availableVersion:       d.runtimeAvailableVersion.Load(),
		byokConcurrency:        d.byokConcurrency.Load(),
		runtimeIdentity:        d.runtimeIdentityDiagnostics.Load(),
		runtimeHealth:          d.runtimeHealth.Load(),
		runtimeCommands:        d.runtimeCommands.Load(),
		catalogDiagnosticCodes: d.runtimeCatalogDiagnosticCodes.Load(),
		sandboxPassport:        d.sandboxPassport.Load(),
		dshRuntime:             d.dshRuntime.Load(),
		localPlugins:           d.localPlugins.Load(),
	}
}

func (g diagnosticGates) allFields() bool {
	return g.dynamicEfforts && g.availableVersion && g.byokConcurrency && g.runtimeIdentity && g.runtimeHealth && g.sandboxPassport && g.catalogDiagnosticCodes
}

func mustFilterDiagnosticsWithoutDSH(raw json.RawMessage, gates diagnosticGates) json.RawMessage {
	gates.dshRuntime = false
	filtered, _ := filterGatewayDiagnosticsJSON(raw, gates)
	return filtered
}

func mustFilterDiagnosticsWithoutACP(raw json.RawMessage, gates diagnosticGates) json.RawMessage {
	gates.localPlugins = false
	filtered, _ := filterGatewayDiagnosticsJSON(raw, gates)
	return filtered
}

func filterGatewayActiveOperations(raw json.RawMessage, allowDSHRuntime, allowLocalPlugins bool) json.RawMessage {
	if (allowDSHRuntime && allowLocalPlugins) || len(raw) == 0 {
		return raw
	}
	var items []map[string]json.RawMessage
	if json.Unmarshal(raw, &items) != nil || len(items) == 0 {
		return raw
	}
	kept := make([]map[string]json.RawMessage, 0, len(items))
	changed := false
	for _, item := range items {
		var rt string
		if rawRT, ok := item["runtime_type"]; ok && json.Unmarshal(rawRT, &rt) == nil &&
			((!allowDSHRuntime && rt == "dsh") || (!allowLocalPlugins && rt == "acp")) {
			changed = true
			continue
		}
		kept = append(kept, item)
	}
	if !changed {
		return raw
	}
	encoded, err := json.Marshal(kept)
	if err != nil {
		return raw
	}
	return encoded
}

func filterGatewayDiagnosticSlice(diagnostics []provider.RuntimeDiagnostic, gates diagnosticGates) ([]provider.RuntimeDiagnostic, bool) {
	changed := false
	if (!gates.dshRuntime || !gates.localPlugins) && len(diagnostics) > 0 {
		kept := make([]provider.RuntimeDiagnostic, 0, len(diagnostics))
		for _, d := range diagnostics {
			if (!gates.dshRuntime && d.Type == "dsh") || (!gates.localPlugins && d.Type == "acp") {
				changed = true
				continue
			}
			kept = append(kept, d)
		}
		diagnostics = kept
	}
	if !gates.dynamicEfforts {
		var effortChanged bool
		diagnostics, effortChanged = provider.FilterLegacyReasoningEfforts(diagnostics)
		changed = changed || effortChanged
	}
	if !gates.availableVersion {
		var versionChanged bool
		diagnostics, versionChanged = provider.StripAvailableVersions(diagnostics)
		changed = changed || versionChanged
	}
	if !gates.byokConcurrency {
		var concurrencyChanged bool
		diagnostics, concurrencyChanged = provider.StripRuntimeModelConcurrency(diagnostics)
		changed = changed || concurrencyChanged
	}
	if !gates.runtimeIdentity {
		var identityChanged bool
		diagnostics, identityChanged = provider.StripRuntimeIdentityDiagnostics(diagnostics)
		changed = changed || identityChanged
	}
	if !gates.runtimeHealth {
		var healthChanged bool
		diagnostics, healthChanged = provider.StripRuntimeHealth(diagnostics)
		changed = changed || healthChanged
	} else if !gates.sandboxPassport {
		var passportChanged bool
		diagnostics, passportChanged = provider.StripSandboxPassport(diagnostics)
		changed = changed || passportChanged
	}
	if !gates.catalogDiagnosticCodes {
		var codeChanged bool
		diagnostics, codeChanged = provider.StripRuntimeCatalogDiagnosticCodes(diagnostics)
		changed = changed || codeChanged
	}
	return diagnostics, changed
}

func (d *Daemon) projectSandboxPassports(raw json.RawMessage) json.RawMessage {
	var diagnostics []provider.RuntimeDiagnostic
	if !bytes.Contains(raw, []byte(`"sandbox_passport"`)) || json.Unmarshal(raw, &diagnostics) != nil {
		return raw
	}
	for i := range diagnostics {
		if health := diagnostics[i].Health; health != nil {
			*health = d.ProjectRuntimeHealth(*health)
		}
	}
	projected, err := json.Marshal(diagnostics)
	if err != nil {
		return nil
	}
	return projected
}

func filterGatewayDiagnosticsJSON(raw json.RawMessage, gates diagnosticGates) (json.RawMessage, bool) {
	if len(raw) == 0 {
		return raw, false
	}
	if gates.allFields() && gates.dshRuntime && gates.localPlugins {
		if gates.runtimeCommands {
			return raw, false
		}
		return omitGatewayCommands(raw, false)
	}
	var diagnostics []provider.RuntimeDiagnostic
	if json.Unmarshal(raw, &diagnostics) != nil {
		return raw, false
	}
	diagnostics, changed := filterGatewayDiagnosticSlice(diagnostics, gates)
	if !changed {
		if gates.runtimeCommands {
			return raw, false
		}
		return omitGatewayCommands(raw, false)
	}
	if len(diagnostics) == 0 {
		return nil, true
	}
	encoded, err := json.Marshal(diagnostics)
	if err != nil {
		return raw, false
	}
	if gates.runtimeCommands {
		return encoded, true
	}
	return omitGatewayCommands(encoded, true)
}

func filterGatewayDiagnosticObjectJSON(raw json.RawMessage, gates diagnosticGates) (json.RawMessage, bool) {
	if len(raw) == 0 || gates.allFields() {
		return raw, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil || len(fields) == 0 {
		return raw, false
	}
	var diagnostic provider.RuntimeDiagnostic
	if json.Unmarshal(raw, &diagnostic) == nil && diagnostic.Type != "" {
		// Registration rows are already filtered by their provider type.
		gates.dshRuntime = true
		gates.localPlugins = true
		filtered, changed := filterGatewayDiagnosticSlice([]provider.RuntimeDiagnostic{diagnostic}, gates)
		if !changed {
			return raw, false
		}
		encoded, err := json.Marshal(filtered[0])
		if err != nil {
			return raw, false
		}
		return encoded, true
	}
	changed := false
	if !gates.availableVersion {
		if _, exists := fields["available_version"]; exists {
			delete(fields, "available_version")
			changed = true
		}
	}
	if !gates.runtimeIdentity {
		for _, key := range []string{"account_email", "executable_override", "executable_override_source"} {
			if _, exists := fields[key]; exists {
				delete(fields, key)
				changed = true
			}
		}
	}
	if !gates.runtimeHealth {
		if _, exists := fields["health"]; exists {
			delete(fields, "health")
			changed = true
		}
	} else if !gates.sandboxPassport {
		if rawHealth, exists := fields["health"]; exists {
			var healthFields map[string]json.RawMessage
			if json.Unmarshal(rawHealth, &healthFields) == nil {
				if _, hasPassport := healthFields["sandbox_passport"]; hasPassport {
					delete(healthFields, "sandbox_passport")
					if enc, err := json.Marshal(healthFields); err == nil {
						fields["health"] = enc
						changed = true
					}
				}
			}
		}
	}
	if !changed {
		return raw, false
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		return raw, false
	}
	return encoded, true
}

func filterGatewayRegistrationObservations(observations []transport.RegistrationObservation, gates diagnosticGates) []transport.RegistrationObservation {
	if len(observations) == 0 {
		return observations
	}
	filtered := make([]transport.RegistrationObservation, 0, len(observations))
	for _, observation := range observations {
		if (!gates.dshRuntime && observation.ProviderType == "dsh") ||
			(!gates.localPlugins && observation.ProviderType == "acp") {
			continue
		}
		observation.RuntimeDiagnostics, _ = filterGatewayDiagnosticObjectJSON(observation.RuntimeDiagnostics, gates)
		filtered = append(filtered, observation)
	}
	return filtered
}

// deliverRecordedOperationEvent reports how long the delivery waited for the
// connection lock separately from the stream send, for event timing logs.
func (d *Daemon) deliverRecordedOperationEvent(ctx context.Context, event protocol.Event) (connectionLockWait, send time.Duration) {
	lockStartedAt := time.Now()
	d.connectionMu.Lock()
	defer d.connectionMu.Unlock()
	connectionLockWait = time.Since(lockStartedAt)
	if d.operationStream == nil {
		return connectionLockWait, 0
	}
	if (!d.dshRuntime.Load() && event.RuntimeType == "dsh") ||
		(!d.localPlugins.Load() && event.RuntimeType == "acp") {
		// Older Agent Services without dsh_runtime / local_plugins reject
		// runtime_type="dsh" / "acp" on operation frames; leave the event
		// retained in the ledger.
		return connectionLockWait, 0
	}
	event = downgradeUnsupportedUsageProviders(event, d.usageProviderFeatures())
	event = downgradeUnsupportedFailurePayload(event, d.failurePayloadFeatures())
	event = d.negotiatedPrestartStatus(event)
	event = d.negotiatedActivityProgress(event)
	event = d.negotiatedMcpDiagnosis(event)
	event = d.negotiatedModelResponseTelemetry(event)
	sendStartedAt := time.Now()
	_ = d.operationStream.Send(ctx, event)
	return connectionLockWait, time.Since(sendStartedAt)
}

// serviceFeatureRunnerDraining in runner.welcome's service_features says the
// Agent Service decodes the optional draining boolean on runner.heartbeat.
const serviceFeatureRunnerDraining = "runner_draining"

// serviceFeatureHostMemoryPressure in runner.welcome's service_features says
// the Agent Service accepts optional host memory pressure fields on runner.heartbeat.
const serviceFeatureHostMemoryPressure = "host_memory_pressure"

// serviceFeatureHostMemoryPressurePolicy in runner.welcome's service_features
// says the Agent Service accepts host_memory_pressure_policy on runner.heartbeat.
const serviceFeatureHostMemoryPressurePolicy = "host_memory_pressure_policy"

// serviceFeatureRuntimeHealth says the Agent Service accepts the optional health field on runtime diagnostics.
const serviceFeatureRuntimeHealth = "runtime_health"
const serviceFeatureRuntimeCommands = "runtime_commands"
const serviceFeatureRuntimeCatalogDiagnosticCodes = "runtime_catalog_diagnostic_codes"

// serviceFeatureSandboxPassport says the Agent Service accepts the optional
// sanitized sandbox_passport field inside runtime health diagnostics.
const serviceFeatureSandboxPassport = "sandbox_passport"

// serviceFeatureDSHRuntime says the Agent Service recognizes the "dsh" runtime
// type in diagnostics, registrations, and usage payloads.
const serviceFeatureDSHRuntime = "dsh_runtime"
const serviceFeatureCLITools = "cli_tools"
const serviceFeatureRuntimeDiagnosticsPending = "runtime_diagnostics_pending"
const serviceFeatureDSHExtensions = "dsh_extensions"
const serviceFeatureMcpToolsBaseline = "mcp_tools_baseline"

// serviceFeatureSystemTelemetryPinnedSource in runner.welcome's service_features
// says the Agent Service accepts pinned_retrieval_source on system_telemetry snapshots.
const serviceFeatureSystemTelemetryPinnedSource = "system_telemetry_pinned_source"

func (d *Daemon) applyHostMemoryPressure(effectivePressure string) {
	d.lastHostMemoryPressure.Store(effectivePressure)
	if effectivePressure == "" || effectivePressure == "normal" {
		return
	}
	d.cancelProviderPrepares(providerPrepareAll, "host_memory_pressure")
	if d.idleEvictInFlight.CompareAndSwap(false, true) {
		go func() {
			defer d.idleEvictInFlight.Store(false)
			_, _ = native.EvictIdleResidents("host_memory_pressure")
		}()
	}
}

func (d *Daemon) heartbeatLoop(ctx context.Context, stream transport.Stream, intervalMs int64) {
	if intervalMs < 1000 {
		return
	}
	send := func(now time.Time) {
		payload, effectivePressure := d.buildHeartbeatPayload()
		d.applyHostMemoryPressure(effectivePressure)
		_ = stream.Send(ctx, protocol.Event{
			Type: protocol.EventRunnerHeartbeat, ProtocolVersion: d.protocolVersion,
			RunnerID: d.computerID, SentAt: now.UTC(), Payload: mustJSON(payload),
		})
	}
	if v, ok := d.lastHostMemoryPressure.Load().(string); !ok || v == "" {
		_, _, _, _, initialPressure := d.sampleHostMemorySnapshot()
		d.applyHostMemoryPressure(initialPressure)
	}
	if d.runnerDraining.Load() && d.IsDraining() {
		send(time.Now())
	}
	ticker := time.NewTicker(time.Duration(intervalMs) * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			send(now)
		case <-d.heartbeatNotify:
			send(time.Now())
		}
	}
}

func connectionNonce() (string, error) {
	value := make([]byte, 16)
	if _, err := rand.Read(value); err != nil {
		return "", fmt.Errorf("generate connection nonce: %w", err)
	}
	return "nonce-" + hex.EncodeToString(value), nil
}

func (d *Daemon) applyRegistrationSnapshot(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	var snapshot []transport.RuntimeRegistration
	if err := json.Unmarshal(command.Payload, &snapshot); err != nil {
		return d.finishFailureWithDetail(ctx, stream, command, operationCodeExecutionFailed, fmt.Sprintf("invalid registration snapshot: %v", err), "registration_snapshot", "invalid_snapshot")
	}
	for _, item := range snapshot {
		if !d.runtimeEnabled(item.Observation.ProviderType) {
			return d.finishFailure(ctx, stream, command, operationCodeRuntimeNotEnabled, "Runtime is not enabled on this Computer")
		}
	}
	d.authorityRevision++
	var maxRevision uint64
	for _, item := range snapshot {
		observation := registration.Observation{
			RegistrationID: item.RegistrationID,
			Key: registration.Key{
				DaemonID: d.daemonID, TenantID: item.Observation.TenantID,
				OwnerActorID: item.Observation.OwnerActorID, ProviderType: item.Observation.ProviderType,
			},
			Status: registration.Status(item.Observation.Status), Revision: item.Observation.Revision,
			Capabilities: append([]string{}, item.Observation.Capabilities...),
		}
		applied, err := d.registrations.Apply(ctx, observation)
		if err != nil {
			return d.finishFailureWithDetail(ctx, stream, command, operationCodeExecutionFailed, err.Error(), "registration_snapshot", preAdmissionFailureReason(err, "apply_failed"))
		}
		maxRevision = max(maxRevision, item.Observation.Revision, applied.Revision)
	}
	if maxRevision > 0 {
		d.inventoryMu.Lock()
		if maxRevision >= d.diagnosticsRevision {
			d.diagnosticsRevision = saturatingIncrement(maxRevision)
		}
		d.inventoryMu.Unlock()
	}
	payload := mustJSON(struct {
		Count int `json:"count"`
	}{len(snapshot)})
	return stream.Send(ctx, protocol.Event{
		Type:            protocol.EventRuntimeObserved,
		CommandID:       command.CommandID,
		ProtocolVersion: d.protocolVersion,
		ConnectionEpoch: command.ConnectionEpoch,
		SentAt:          time.Now().UTC(),
		Payload:         payload,
	})
}

func registrationObservations(items []registration.Observation) []transport.RegistrationObservation {
	result := make([]transport.RegistrationObservation, 0, len(items))
	for _, item := range items {
		result = append(result, transport.RegistrationObservation{
			TenantID:           item.Key.TenantID,
			OwnerActorID:       item.Key.OwnerActorID,
			ProviderType:       item.Key.ProviderType,
			Status:             string(item.Status),
			Revision:           item.Revision,
			Capabilities:       append([]string{}, item.Capabilities...),
			RuntimeDiagnostics: json.RawMessage(`{}`),
		})
	}
	return result
}
