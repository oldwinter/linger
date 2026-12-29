package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"sync/atomic"
	"time"

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

type acceptedLocalModelFeaturesKey struct{}

// acceptedLocalModelFeatures carries the accept-time snapshot of welcomed
// local-model feature flags on an Operation's context so a transient control
// stream disconnect (which clears Daemon atomic flags via clearDiagnosticsStream)
// cannot drop loading_local_model status events or downgrade failure_code from
// local_model_unavailable to model_unavailable.
type acceptedLocalModelFeatures struct {
	loadingStatus  bool
	unavailable    bool
	emit           func(context.Context, protocol.Event) error
	loadingEmitted *atomic.Bool
}

func withAcceptedLocalModelFeatures(ctx context.Context, snap acceptedLocalModelFeatures) context.Context {
	return context.WithValue(ctx, acceptedLocalModelFeaturesKey{}, snap)
}

func acceptedLocalModelFeaturesFromContext(ctx context.Context) (acceptedLocalModelFeatures, bool) {
	if ctx == nil {
		return acceptedLocalModelFeatures{}, false
	}
	snap, ok := ctx.Value(acceptedLocalModelFeaturesKey{}).(acceptedLocalModelFeatures)
	return snap, ok
}

func isLoadingLocalModelStatusEvent(event protocol.Event) bool {
	if event.Type != protocol.EventOperationEvent || len(event.Payload) == 0 {
		return false
	}
	var body struct {
		Type   string `json:"type"`
		Status string `json:"status"`
		Stage  string `json:"stage"`
	}
	if err := json.Unmarshal(event.Payload, &body); err != nil {
		return false
	}
	return body.Type == "status.changed" && body.Status == "queued" && body.Stage == "loading_local_model"
}

// deferredSendStream captures a single outbound event while admissionMu is held
// so ledger commits remain atomic with admission checks while blocking network
// stream.Send calls always run after admissionMu is released.
type deferredSendStream struct {
	transport.Stream
	hasPending bool
	pending    protocol.Event
}

func (s *deferredSendStream) Send(_ context.Context, event protocol.Event) error {
	s.pending = event
	s.hasPending = true
	return nil
}

func (s *deferredSendStream) flush(ctx context.Context) error {
	if !s.hasPending {
		return nil
	}
	return s.Stream.Send(ctx, s.pending)
}

func (d *Daemon) handleOperationStart(ctx context.Context, stream transport.Stream, command protocol.Command) error {
	// Bring the Context to its View before admission, outside admissionMu so
	// other Contexts keep starting. Commands of one Context run in order, so
	// only a retained Operation of this Context can hold it; its View stays.
	viewStartedAt := time.Now()
	var viewErr error
	welcomeSeen, currentEpoch, _ := d.connectionWelcomeState()
	staleEpoch := welcomeSeen && command.ConnectionEpoch != currentEpoch
	if !staleEpoch && len(command.ContextViewRef) > 0 && !d.contextHasActiveOperation(command) {
		viewErr = d.ensureContextView(ctx, command, command.ContextViewRef)
	}
	contextViewMs := time.Since(viewStartedAt).Milliseconds()
	d.admissionMu.Lock()
	admissionLocked := true
	unlockAdmission := func() {
		if admissionLocked {
			admissionLocked = false
			d.admissionMu.Unlock()
		}
	}
	defer unlockAdmission()

	deferred := &deferredSendStream{Stream: stream}
	finishDeferred := func(err error) error {
		unlockAdmission()
		if err != nil {
			return err
		}
		return deferred.flush(ctx)
	}

	if d.draining {
		shutdownReason := d.shutdownReason
		unlockAdmission()
		if (shutdownReason == UpdateInstallShutdownReason || shutdownReason == HostRestartShutdownReason) &&
			command.OperationID != "" && command.ExecutionContextKey != "" && command.RuntimeInstanceID != "" {
			event := withOperationIdentity(protocol.Event{
				Type:            protocol.EventOperationFailed,
				Stage:           "operation_admission",
				ProtocolVersion: command.ProtocolVersion,
				Sequence:        1,
				SentAt:          time.Now().UTC(),
				Payload: mustJSON(map[string]any{
					"code":      "EXECUTION_NOT_ADMITTED",
					"message":   "Local Computer is restarting (" + shutdownReason + ")",
					"retryable": true,
				}),
			}, command)
			if sendErr := stream.Send(ctx, event); sendErr == nil {
				return nil
			}
		}
		return errors.New("Local Computer Daemon is draining")
	}
	if command.OperationID == "" || command.ExecutionContextKey == "" || command.RuntimeInstanceID == "" || len(command.ContextViewRef) == 0 {
		return finishDeferred(d.finishFailureWithDetail(ctx, deferred, command, operationCodeExecutionFailed, "operation_id and the Execution Context identity are required", "operation_admission", "missing_operation_identity"))
	}
	admissionStartedAt := time.Now()
	identity := operationIdentity(command)
	begin, err := d.ledger.Begin(ctx, identity)
	ledgerBeginMs := time.Since(admissionStartedAt).Milliseconds()
	if errors.Is(err, ErrLedgerIdentityConflict) {
		// Reject the replay, not the retained execution. A terminal here would
		// corrupt the ledger while the Provider still owns the Context slot.
		slog.Warn("Runner Operation replay rejected", "operation_id", command.OperationID,
			"command_id", command.CommandID, "connection_epoch", command.ConnectionEpoch,
			"reason", "operation_identity_conflict")
		return nil
	}
	if err != nil {
		return err
	}
	if begin.Disposition == BeginTerminal || begin.Disposition == BeginRunning {
		// A replacement cloud may have deferred the welcome replay until it
		// acquired its Context fence. Replay every unacknowledged frame outside
		// admissionMu so network writes never stall concurrent admissions.
		unlockAdmission()
		d.connectionMu.Lock()
		defer d.connectionMu.Unlock()
		return d.replayRetainedEvents(ctx, stream, []string{command.OperationID})
	}
	if welcomeSeen, currentEpoch, _ := d.connectionWelcomeState(); welcomeSeen && command.ConnectionEpoch != currentEpoch {
		return finishDeferred(d.finishStaleEpochStart(ctx, deferred, command, identity))
	}
	d.activeMu.Lock()
	stopped := d.locallyStopped[command.AgentID]
	migrating := d.migratingAgents[command.AgentID] > 0
	d.activeMu.Unlock()
	if d.runtimeCleanupUnconfirmed(command.RuntimeType) {
		return finishDeferred(d.finishFailure(ctx, deferred, command, cleanupUnconfirmedCode, cleanupUnconfirmedMessage))
	}
	_, contextBusy := d.operationOccupancy(identity)
	if stopped {
		return finishDeferred(d.finishFailure(ctx, deferred, command, operationCodeRunnerStopped, "Agent Runner is locally stopped"))
	}
	if migrating {
		return finishDeferred(d.finishAdmissionBusy(ctx, deferred, command, "Assistant is currently migrating workspace files"))
	}
	if contextBusy {
		return finishDeferred(d.finishAdmissionBusy(ctx, deferred, command, "Context already has an active Operation"))
	}
	if viewErr != nil {
		return finishDeferred(d.finishContextViewFailure(ctx, deferred, command, viewErr))
	}
	// Cancel any speculative Layer-2 Room warm-up and read-only parkedOnly
	// compose prepares as soon as a real Operation enters admission so the local
	// inference engine is immediately free and starts never wait on compose resolves.
	d.cancelRoomPrefixWarmup()
	d.cancelProviderPrepares(providerPrepareParkedOnly, "operation_start")
	resolveStartedAt := time.Now()
	spec, err := d.operationResolver.Resolve(lingercontext.WithLegacyACLRepair(ctx), command, command.Payload)
	resolveMs := time.Since(resolveStartedAt).Milliseconds()
	if err != nil {
		return finishDeferred(d.finishFailureWithDetail(ctx, deferred, command, operationCodeExecutionFailed, err.Error(), "operation_resolve", preAdmissionFailureReason(err, "resolve_failed")))
	}
	spec = bindOperationSpec(command, spec)
	if !d.runtimeEnabled(spec.Provider) {
		return finishDeferred(d.finishFailure(ctx, deferred, command, operationCodeRuntimeNotEnabled, "Runtime is not enabled on this Computer"))
	}
	operationCtx, cancelOperation := context.WithCancelCause(ctx)
	prepared := d.takePreparedOperation(command.OperationID)
	cancel := func(cause error) {
		cancelOperation(cause)
		if prepared != nil {
			prepared.suppressReceipt()
			prepared.cancelFrom("operation_lifecycle")
		}
	}
	active := &activeOperation{
		identity:    identity,
		ctx:         operationCtx,
		cancel:      cancel,
		queueWaitMs: d.extractQueueWaitMs(command.Payload),
	}
	emitEvent := d.operationEventEmitter(command, identity, active)
	var preparedCLI lingercontext.PreparedRunCLI
	if spec.OperationKind == "run.start" {
		// Only run.start rewrites the per-run CLI files, after the Context
		// occupancy check and before any provider process starts or is reused.
		var credentials lingercontext.CLICredentialLookup
		if d.cliCredentials != nil {
			credentials = d.cliCredentials
		}
		var prepErr error
		preparedCLI, prepErr = lingercontext.PrepareRunCLIWithContext(ctx, spec.ContextWorkspaceDir(), command.TenantID, command.AgentID,
			credentials, command.Payload)
		if prepErr != nil {
			d.discardPreparedOperationAsync(prepared, "cli_run_context_failure")
			cancel(nil)
			return finishDeferred(d.finishFailureWithDetail(ctx, deferred, command, operationCodeExecutionFailed, prepErr.Error(), "cli_run_context", preAdmissionFailureReason(prepErr, "prepare_failed")))
		}
	}
	spec.Communication = preparedCLI.Communication
	// Record the token-exchange result per Room. A grant-bearing run proves
	// server support, while a grant-absent Room must not inherit another
	// context's shaping decision.
	d.observeRunCommunicationGrant(command.ExecutionContextKey, spec.Communication != nil)
	acceptedAppendStartedAt := time.Now()
	accepted, err := d.ledger.Append(ctx, identity, operationAcceptedEvent(command))
	acceptedAppendMs := time.Since(acceptedAppendStartedAt).Milliseconds()
	if err != nil {
		d.discardPreparedOperationAsync(prepared, "admission_failure")
		cancel(nil)
		return err
	}
	if prepared != nil {
		prepared.suppressReceipt()
	}
	// Register activeOperations, capture authorityRevision, and add to
	// operationWG before releasing admissionMu so an immediate cancel, drain,
	// removal, or occupancy check never misses the Operation while stream.Send
	// runs off-lock.
	d.activeMu.Lock()
	d.activeOperations[command.OperationID] = active
	d.activeMu.Unlock()
	d.cancelRoomPrefixWarmup()
	acceptedRevision := d.authorityRevision
	// Capture the welcomed feature flags before releasing admissionMu and
	// returning to the connection loop so a transient stream drop during gateway
	// remount cannot downgrade an already-accepted Operation.
	modelGatewayUnavailable := d.modelGatewayUnavailable.Load()
	spec.SupportsPrestartRuntimeStages = d.prestartRuntimeStages.Load()
	spec.SupportsActivityProgress = d.activityProgress.Load()
	spec.SupportsModelResponseTelemetry = d.modelResponseTelemetry.Load()
	spec.SupportsModelResponseTruncation = d.modelResponseTruncation.Load()
	spec.SupportsModelResponsePromptCache = d.modelResponsePromptCache.Load()
	operationBackgroundWait := d.operationBackgroundWait.Load()
	localModelLoadingStatus := d.localModelLoadingStatus.Load()
	localModelUnavailable := d.localModelUnavailable.Load()
	d.operationWG.Add(1)
	unlockAdmission()

	slog.Info("runner.operation.accepted", "operation_id", command.OperationID, "command_id", command.CommandID,
		"runner_id", command.RunnerID, "agent_id", command.AgentID, "kind", command.OperationKind,
		"accepted_at_unix_ms", time.Now().UnixMilli())
	acceptedSendStartedAt := time.Now()
	acceptanceSendErr := stream.Send(ctx, accepted)
	acceptedSendMs := time.Since(acceptedSendStartedAt).Milliseconds()
	preparedAdopted := prepared != nil
	slog.Info("runner.operation.admission_timing",
		"operation_id", command.OperationID, "kind", command.OperationKind,
		"context_view_ms", contextViewMs, "ledger_begin_ms", ledgerBeginMs, "resolve_ms", resolveMs,
		"accepted_append_ms", acceptedAppendMs, "accepted_send_ms", acceptedSendMs,
		"prepared", preparedAdopted,
		"total_ms", time.Since(admissionStartedAt).Milliseconds())
	// A failed acceptance send leaves the accepted event in the ledger, like
	// any later event whose delivery fails. The Operation stays admitted and
	// starts; the returned error reconnects, the next hello reports it active,
	// and the Gateway's re-sent start replays the accepted event.
	localModelSnapshot := acceptedLocalModelFeatures{
		loadingStatus:  localModelLoadingStatus,
		unavailable:    localModelUnavailable,
		emit:           emitEvent,
		loadingEmitted: &atomic.Bool{},
	}
	startCtx := withAcceptedLocalModelFeatures(operationCtx, localModelSnapshot)
	wrappedEmit := func(emitCtx context.Context, event protocol.Event) error {
		if isLoadingLocalModelStatusEvent(event) {
			if !localModelLoadingStatus || !localModelSnapshot.loadingEmitted.CompareAndSwap(false, true) {
				return nil
			}
		}
		return emitEvent(emitCtx, event)
	}
	go func() {
		defer d.operationWG.Done()
		// Capture the start-time rejection snapshot strictly outside admissionMu
		// so slow Keychain / Orca IPC probes for one runtime never stall
		// concurrent admission of unrelated runtimes (e.g. Codex or Claude).
		if d.captureModelRejectionSnapshot != nil {
			snapshot := d.captureModelRejectionSnapshot(spec.Provider)
			active.rejectionSnapshot = snapshot
			active.hasRejectionSnapshot = true
		}
		var stopRenew context.CancelFunc
		if preparedCLI.CanRenew() && d.cliCredentials != nil {
			var renewCtx context.Context
			renewCtx, stopRenew = context.WithCancel(operationCtx)
			go d.renewRunTokenLoop(renewCtx, preparedCLI)
		}
		if stopRenew != nil {
			defer stopRenew()
		}
		d.startAcceptedOperation(startCtx, command, spec, prepared, acceptedRevision, modelGatewayUnavailable, operationBackgroundWait, wrappedEmit)
	}()
	return acceptanceSendErr
}

// renewRunTokenLoop silently refreshes the workspace's isolated th_run_* token
// at half its remaining TTL while the Run remains active.
func (d *Daemon) renewRunTokenLoop(ctx context.Context, prepared lingercontext.PreparedRunCLI) {
	const minRenewInterval = 5 * time.Second
	expiresAt := prepared.ExpiresAt
	for {
		remaining := time.Until(expiresAt)
		wait := remaining / 2
		if wait < minRenewInterval {
			wait = minRenewInterval
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		nextExpiry, err := lingercontext.RenewRunCLIToken(ctx, prepared, d.cliCredentials)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			slog.Warn("runner.cli_run_token.renew_failed", "run_id", prepared.Request.RunID, "error", err)
			return
		}
		if !nextExpiry.IsZero() {
			expiresAt = nextExpiry
		}
	}
}

// finishStaleEpochStart answers an unknown start sent on another connection
// epoch with a terminal receipt; it never starts a native turn.
func (d *Daemon) finishStaleEpochStart(ctx context.Context, stream transport.Stream, command protocol.Command, identity OperationIdentity) error {
	// A retained Operation takes the replay branches of handleOperationStart,
	// so this one is unknown to this process and can never start a native turn here.
	if !d.welcomedEpoch(command.ConnectionEpoch) {
		// It was sent on a connection of an earlier Daemon process, which
		// may have run it: its outcome is unknown and it is not retried.
		event := withOperationIdentity(protocol.Event{Type: protocol.EventOperationFailed,
			Stage: "runtime_execution", ProtocolVersion: command.ProtocolVersion, SentAt: time.Now().UTC(),
			Payload: mustJSON(map[string]any{"code": "DAEMON_RESTARTED", "message": "Local Computer Daemon restarted after the Operation was sent; native execution may have taken effect and its outcome is unknown", "retryable": false}),
		}, command)
		persisted, err := d.ledger.Interrupt(ctx, identity, event)
		if err != nil {
			return err
		}
		return stream.Send(ctx, persisted)
	}
	// This process never admitted it: record a definitive no-start receipt
	// instead of disconnecting forever or executing an old-epoch command.
	event := withOperationIdentity(protocol.Event{Type: protocol.EventOperationFailed,
		Stage: "operation_admission", ProtocolVersion: command.ProtocolVersion, SentAt: time.Now().UTC(),
		Payload: mustJSON(map[string]any{"code": "EXECUTION_NOT_ADMITTED", "message": "Cloud replaced before Local execution admission", "retryable": true}),
	}, command)
	persisted, err := d.ledger.Complete(ctx, identity, event)
	if err != nil {
		return err
	}
	return stream.Send(ctx, persisted)
}

// operationEventEmitter records each event of an accepted Operation in its
// ledger sequence and then delivers it on the current connection.
func (d *Daemon) operationEventEmitter(command protocol.Command, identity OperationIdentity, active *activeOperation) func(context.Context, protocol.Event) error {
	runStartedLogged := false
	return func(emitCtx context.Context, event protocol.Event) error {
		event = withOperationIdentity(event, command)
		event, boundErr := transport.BoundToolOutput(event)
		if boundErr != nil {
			return boundErr
		}
		active.inputMu.Lock()
		defer active.inputMu.Unlock()
		ledgerAppendStartedAt := time.Now()
		recorded, recordErr := d.ledger.Append(emitCtx, identity, event)
		ledgerAppendMs := time.Since(ledgerAppendStartedAt).Milliseconds()
		if recordErr != nil {
			return recordErr
		}
		// A recorded event belongs to the sequence even after the Operation is
		// cancelled; skipping its send would put a later event, such as the
		// cancelled terminal, on the wire first.
		connectionLockWait, sendDuration := d.deliverRecordedOperationEvent(context.WithoutCancel(emitCtx), recorded)
		if event.Type == protocol.EventOperationEvent {
			d.observeOperationTelemetry(command, event.Payload)
		}
		// Only the first run.started frame is logged at Info; later frames stay at Debug.
		level := slog.LevelDebug
		if !runStartedLogged && event.Type == protocol.EventOperationEvent && payloadType(event.Payload) == "run.started" {
			runStartedLogged = true
			level = slog.LevelInfo
		}
		slog.Log(emitCtx, level, "runner.operation.event_sent", "operation_id", command.OperationID,
			"event_type", event.Type, "sequence", recorded.Sequence,
			"ledger_append_ms", ledgerAppendMs, "connection_lock_wait_ms", connectionLockWait.Milliseconds(),
			"send_ms", sendDuration.Milliseconds(), "sent_at_unix_ms", time.Now().UnixMilli())
		return nil
	}
}
