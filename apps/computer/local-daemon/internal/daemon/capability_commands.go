package daemon

import (
	"context"
	"encoding/json"
	"log/slog"
	"runtime/debug"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultCapabilityCommandLimit     = 32
	defaultCapabilityRejectQueueLimit = 64
	capabilityRejectSendTimeout       = 2 * time.Second

	capabilityBusyCode       = "CAPABILITY_BUSY"
	capabilityBusyMessage    = "Local Computer Daemon capability command concurrency limit reached; try again."
	capabilityClosingCode    = "DAEMON_SHUTTING_DOWN"
	capabilityClosingMessage = "Local Computer Daemon is shutting down."
	capabilityPanicCode      = "CAPABILITY_INTERNAL_ERROR"
	capabilityPanicMessage   = "Local Computer Daemon encountered an internal error while handling the capability command."
	kitRefusalUnknownError   = "UNKNOWN_ERROR"
)

type capabilityRejectReason int

const (
	capabilityAdmitted capabilityRejectReason = iota
	capabilityRejectedBusy
	capabilityRejectedClosing
	capabilityRejectedCanceled
	capabilityRejectedPanic
)

func (r capabilityRejectReason) String() string {
	switch r {
	case capabilityRejectedBusy:
		return "concurrency_limit"
	case capabilityRejectedClosing:
		return "daemon_closing"
	case capabilityRejectedCanceled:
		return "connection_canceled"
	case capabilityRejectedPanic:
		return "handler_panic"
	default:
		return "admitted"
	}
}

// capabilityCommandTracker bounds and tracks off-loop capability command
// goroutines. Its mutex gates WaitGroup.Add against terminal close so
// WaitForOperations never races with concurrent command arrivals.
type capabilityCommandTracker struct {
	mu            sync.Mutex
	maxConcurrent int
	inFlight      int
	closing       bool
	nextID        uint64
	cancels       map[uint64]context.CancelFunc
	idle          chan struct{}
	wg            sync.WaitGroup
}

func (t *capabilityCommandTracker) setLimit(limit int) {
	t.mu.Lock()
	t.maxConcurrent = limit
	t.mu.Unlock()
}

func (t *capabilityCommandTracker) activeCount() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.inFlight
}

func (t *capabilityCommandTracker) tryAcquire(parentCtx context.Context) (uint64, context.Context, capabilityRejectReason) {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closing {
		return 0, nil, capabilityRejectedClosing
	}
	if parentCtx.Err() != nil {
		return 0, nil, capabilityRejectedCanceled
	}
	limit := t.maxConcurrent
	if limit <= 0 {
		limit = defaultCapabilityCommandLimit
	}
	if t.inFlight >= limit {
		return 0, nil, capabilityRejectedBusy
	}
	cmdCtx, cancel := context.WithCancel(parentCtx)
	t.nextID++
	id := t.nextID
	if t.cancels == nil {
		t.cancels = make(map[uint64]context.CancelFunc)
	}
	t.cancels[id] = cancel
	if t.inFlight == 0 {
		t.idle = make(chan struct{})
	}
	t.inFlight++
	t.wg.Add(1)
	return id, cmdCtx, capabilityAdmitted
}

func (t *capabilityCommandTracker) release(id uint64) {
	t.mu.Lock()
	cancel := t.cancels[id]
	delete(t.cancels, id)
	t.inFlight--
	var idleToClose chan struct{}
	if t.inFlight == 0 && t.idle != nil {
		idleToClose = t.idle
		t.idle = nil
	}
	t.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	t.wg.Done()
	if idleToClose != nil {
		close(idleToClose)
	}
}

func (t *capabilityCommandTracker) closeAndCancel() {
	t.mu.Lock()
	t.closing = true
	cancels := make([]context.CancelFunc, 0, len(t.cancels))
	for _, cancel := range t.cancels {
		cancels = append(cancels, cancel)
	}
	t.mu.Unlock()
	for _, cancel := range cancels {
		cancel()
	}
}

func (t *capabilityCommandTracker) wait() {
	for {
		t.mu.Lock()
		if t.closing {
			t.mu.Unlock()
			t.wg.Wait()
			return
		}
		if t.inFlight == 0 {
			t.mu.Unlock()
			return
		}
		idle := t.idle
		t.mu.Unlock()
		if idle != nil {
			<-idle
		}
	}
}

// ActiveCapabilityCommandCount returns the number of in-flight off-loop
// capability command goroutines currently tracked by the Daemon.
func (d *Daemon) ActiveCapabilityCommandCount() int {
	if d == nil {
		return 0
	}
	return d.capabilityCommands.activeCount()
}

func (d *Daemon) currentTime() time.Time {
	if d != nil && d.now != nil {
		return d.now()
	}
	return time.Now()
}

// capabilityRejectWriter drains bounded capability rejection and panic frames
// on a dedicated per-connection goroutine so a slow WebSocket write never
// stalls the Gateway receive loop. Its channel is never closed; cancellation
// via ctx signals exit so concurrent enqueue calls cannot panic.
type capabilityRejectWriter struct {
	stream transport.Stream
	ctx    context.Context
	cancel context.CancelFunc
	ch     chan protocol.Event
	done   chan struct{}
}

func newCapabilityRejectWriter(parentCtx context.Context, stream transport.Stream, capacity int) *capabilityRejectWriter {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	if capacity <= 0 {
		capacity = defaultCapabilityRejectQueueLimit
	}
	ctx, cancel := context.WithCancel(parentCtx)
	w := &capabilityRejectWriter{
		stream: stream,
		ctx:    ctx,
		cancel: cancel,
		ch:     make(chan protocol.Event, capacity),
		done:   make(chan struct{}),
	}
	go w.run()
	return w
}

func (w *capabilityRejectWriter) run() {
	defer close(w.done)
	for {
		select {
		case <-w.ctx.Done():
			return
		case event := <-w.ch:
			if w.ctx.Err() != nil {
				return
			}
			sendCtx, cancel := context.WithTimeout(w.ctx, capabilityRejectSendTimeout)
			err := w.stream.Send(sendCtx, event)
			cancel()
			if err != nil && w.ctx.Err() == nil {
				slog.Warn("capability_command.reject_not_sent",
					"type", event.Type,
					"command_id", event.CommandID,
					"error", err,
				)
			}
		}
	}
}

func (w *capabilityRejectWriter) enqueue(event protocol.Event) bool {
	if w == nil || w.ctx.Err() != nil {
		return false
	}
	select {
	case <-w.ctx.Done():
		return false
	case w.ch <- event:
		return true
	default:
		slog.Warn("capability_command.reject_queue_full",
			"type", event.Type,
			"command_id", event.CommandID,
		)
		return false
	}
}

func (w *capabilityRejectWriter) close() {
	if w == nil {
		return
	}
	w.cancel()
	<-w.done
}

func (d *Daemon) handleCapabilityPanic(
	connectionCtx context.Context,
	stream transport.Stream,
	command protocol.Command,
	recovered any,
) {
	slog.Error("capability_command.panic",
		"type", command.Type,
		"command_id", command.CommandID,
		"panic", recovered,
		"stack", string(debug.Stack()),
	)
	d.sendCapabilityRejected(connectionCtx, stream, command, capabilityRejectedPanic)
}

func (d *Daemon) dispatchCapabilityCommand(
	connectionCtx context.Context,
	stream transport.Stream,
	command protocol.Command,
	logEvent string,
	run func(context.Context) error,
) {
	id, cmdCtx, reason := d.capabilityCommands.tryAcquire(connectionCtx)
	if reason != capabilityAdmitted {
		slog.Warn("capability_command.rejected",
			"type", command.Type,
			"command_id", command.CommandID,
			"reason", reason.String(),
		)
		if reason != capabilityRejectedCanceled {
			d.sendCapabilityRejected(connectionCtx, stream, command, reason)
		}
		return
	}
	go func() {
		defer d.capabilityCommands.release(id)
		defer func() {
			if recovered := recover(); recovered != nil {
				d.handleCapabilityPanic(connectionCtx, stream, command, recovered)
			}
		}()
		if err := run(cmdCtx); err != nil {
			slog.Warn(logEvent, "error", err)
		}
	}()
}

type capabilityRejectShape uint8

const (
	rejectShapeError capabilityRejectShape = iota + 1
	rejectShapeErrorCode
	rejectShapeRefusal
	rejectShapeKitRefusal
)

type capabilityRejectSpec struct {
	eventType      string
	kind           string
	shape          capabilityRejectShape
	includeAction  bool
	includeRuntime bool
	includeModelID bool
}

var capabilityRejectSpecs = map[string]capabilityRejectSpec{
	protocol.CommandCapabilityBrowserConnect:           {protocol.EventCapabilityBrowserFailed, wire.KindBrowserConnect, rejectShapeError, true, false, false},
	protocol.CommandCapabilityComputerPermission:       {protocol.EventCapabilityComputerPermissionFailed, wire.KindComputerPermission, rejectShapeError, true, false, false},
	protocol.CommandCapabilityLocalModels:              {protocol.EventCapabilityLocalModelsRefused, wire.KindLocalModels, rejectShapeRefusal, true, false, true},
	protocol.CommandCapabilityLocalModelsKit:           {protocol.EventCapabilityLocalModelsKitRefused, wire.KindLocalModelsKit, rejectShapeKitRefusal, true, false, false},
	protocol.CommandCapabilityLocalSpeechAction:        {protocol.EventCapabilityLocalSpeechActionRefused, wire.KindLocalSpeechAction, rejectShapeRefusal, true, false, true},
	protocol.CommandCapabilityLocalAsrTranscribe:       {protocol.EventCapabilityLocalAsrTranscribeFailed, wire.KindLocalAsrTranscribe, rejectShapeErrorCode, false, false, false},
	protocol.CommandCapabilityLocalTtsAction:           {protocol.EventCapabilityLocalTtsActionRefused, wire.KindLocalTtsAction, rejectShapeRefusal, true, false, true},
	protocol.CommandCapabilityLocalTtsSynthesize:       {protocol.EventCapabilityLocalTtsSynthesizeFailed, wire.KindLocalTtsSynthesize, rejectShapeErrorCode, false, false, false},
	protocol.CommandCapabilityLocalTtsStream:           {protocol.EventCapabilityLocalTtsStreamFailed, wire.KindLocalTtsStream, rejectShapeErrorCode, false, false, false},
	protocol.CommandCapabilityModelSource:              {protocol.EventCapabilityModelSourceFailed, wire.KindModelSource, rejectShapeError, true, false, false},
	protocol.CommandCapabilityDownloadSource:           {protocol.EventCapabilityDownloadSourceFailed, wire.KindDownloadSource, rejectShapeError, true, false, false},
	protocol.CommandCapabilitySystemTelemetry:          {protocol.EventCapabilitySystemTelemetryFailed, wire.KindSystemTelemetry, rejectShapeError, true, false, false},
	protocol.CommandCapabilityLocalAiControl:           {protocol.EventCapabilityLocalAiControlFailed, wire.KindLocalAiControl, rejectShapeError, true, false, false},
	protocol.CommandCapabilityAntigravityVault:         {protocol.EventCapabilityAntigravityVaultFailed, wire.KindAntigravityVault, rejectShapeError, true, false, false},
	protocol.CommandCapabilityGoogleDirect:             {protocol.EventCapabilityGoogleDirectFailed, wire.KindGoogleDirect, rejectShapeError, true, false, false},
	protocol.CommandCapabilityLocalModelsStaticMetrics: {protocol.EventCapabilityLocalModelsStaticMetricsFailed, wire.KindLocalModelsStaticMetrics, rejectShapeError, false, false, false},
	protocol.CommandCapabilityRuntimeSetup:             {protocol.EventCapabilityRuntimeSetupFailed, wire.KindRuntimeSetup, rejectShapeError, true, true, false},
	protocol.CommandCapabilityRoutinePrecheck:          {protocol.EventCapabilityRoutinePrecheckFailed, wire.KindRoutinePrecheck, rejectShapeError, false, false, false},
	protocol.CommandCapabilityLookAroundProbe:          {protocol.EventCapabilityLookAroundProbeFailed, wire.KindLookAroundProbe, rejectShapeError, false, false, false},
	protocol.CommandCapabilityPlugin:                   {protocol.EventCapabilityPluginFailed, wire.KindLocalPlugin, rejectShapeError, true, false, false},
}

type capabilityCommandEnvelope struct {
	ProtocolVersion string `json:"protocol_version"`
	CommandID       string `json:"command_id"`
	RunnerID        string `json:"runner_id"`
	TenantID        string `json:"tenant_id"`
	OwnerActorID    string `json:"owner_actor_id"`
	ConnectionEpoch uint64 `json:"connection_epoch"`
	ExpiresAt       string `json:"expires_at"`
	Action          string `json:"action"`
	ModelID         string `json:"model_id"`
	Runtime         string `json:"runtime"`
}

type capabilityRejectedFrame struct {
	ProtocolVersion string                 `json:"protocol_version"`
	CommandID       string                 `json:"command_id"`
	RunnerID        string                 `json:"runner_id"`
	TenantID        string                 `json:"tenant_id"`
	OwnerActorID    string                 `json:"owner_actor_id"`
	ConnectionEpoch uint64                 `json:"connection_epoch"`
	ExpiresAt       string                 `json:"expires_at"`
	Type            string                 `json:"type"`
	Kind            string                 `json:"kind"`
	Runtime         *string                `json:"runtime,omitempty"`
	Action          *string                `json:"action,omitempty"`
	ModelID         string                 `json:"model_id,omitempty"`
	Outcome         string                 `json:"outcome"`
	Error           *wire.AgentRunnerError `json:"error,omitempty"`
	ErrorCode       string                 `json:"error_code,omitempty"`
	ErrorMessage    string                 `json:"error_message,omitempty"`
	Retryable       *bool                  `json:"retryable,omitempty"`
	Refusal         *capabilityRefusalBody `json:"refusal,omitempty"`
}

type capabilityRefusalBody struct {
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

func (d *Daemon) sendCapabilityRejected(
	connectionCtx context.Context,
	stream transport.Stream,
	command protocol.Command,
	reason capabilityRejectReason,
) {
	if stream == nil || (connectionCtx != nil && connectionCtx.Err() != nil) {
		return
	}
	event, ok := d.buildCapabilityRejectedEvent(command, reason)
	if !ok {
		return
	}
	if writer := d.capabilityRejectWriter.Load(); writer != nil {
		if writer.stream == stream {
			writer.enqueue(event)
		}
		return
	}
	baseCtx := connectionCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	sendCtx, cancel := context.WithTimeout(baseCtx, capabilityRejectSendTimeout)
	defer cancel()
	if err := stream.Send(sendCtx, event); err != nil {
		slog.Warn("capability_command.reject_not_sent",
			"type", command.Type,
			"command_id", event.CommandID,
			"reason", reason.String(),
			"error", err,
		)
	}
}

func (d *Daemon) buildCapabilityRejectedEvent(command protocol.Command, reason capabilityRejectReason) (protocol.Event, bool) {
	spec, ok := capabilityRejectSpecs[command.Type]
	if !ok {
		return protocol.Event{}, false
	}
	var meta capabilityCommandEnvelope
	if len(command.Payload) > 0 {
		if err := json.Unmarshal(command.Payload, &meta); err != nil {
			return protocol.Event{}, false
		}
	}
	now := d.currentTime().UTC()
	meta.ProtocolVersion = nonEmptyString(meta.ProtocolVersion, nonEmptyString(command.ProtocolVersion, d.protocolVersion))
	meta.CommandID = nonEmptyString(meta.CommandID, command.CommandID)
	meta.RunnerID = nonEmptyString(meta.RunnerID, nonEmptyString(command.RunnerID, d.computerID))
	meta.TenantID = nonEmptyString(meta.TenantID, command.TenantID)
	meta.OwnerActorID = nonEmptyString(meta.OwnerActorID, command.OwnerActorID)
	if meta.ConnectionEpoch == 0 {
		meta.ConnectionEpoch = command.ConnectionEpoch
	}
	if meta.ExpiresAt == "" {
		meta.ExpiresAt = now.Format(time.RFC3339Nano)
	}

	code, message, refusalCode, kitRefusalCode, retryable := capabilityBusyCode, capabilityBusyMessage, "JOB_RUNNING", kitRefusalInProgress, true
	switch reason {
	case capabilityRejectedClosing:
		code, message, refusalCode, kitRefusalCode, retryable = capabilityClosingCode, capabilityClosingMessage, "CANCELLED", kitRefusalDisabled, true
	case capabilityRejectedPanic:
		code, message, refusalCode, kitRefusalCode, retryable = capabilityPanicCode, capabilityPanicMessage, "TOOL_FAILED", kitRefusalUnknownError, false
	}
	frame := capabilityRejectedFrame{
		ProtocolVersion: meta.ProtocolVersion, CommandID: meta.CommandID, RunnerID: meta.RunnerID,
		TenantID: meta.TenantID, OwnerActorID: meta.OwnerActorID, ConnectionEpoch: meta.ConnectionEpoch,
		ExpiresAt: meta.ExpiresAt, Type: wire.TypeExecuted, Kind: spec.kind,
	}
	if spec.includeAction {
		action := meta.Action
		frame.Action = &action
	}
	if spec.includeRuntime {
		runtimeName := meta.Runtime
		frame.Runtime = &runtimeName
	}
	if spec.includeModelID {
		frame.ModelID = meta.ModelID
	}
	switch spec.shape {
	case rejectShapeError:
		frame.Outcome = wire.OutcomeFailed
		frame.Error = &wire.AgentRunnerError{Code: code, Message: message, Retryable: retryable}
	case rejectShapeErrorCode:
		frame.Outcome = wire.OutcomeFailed
		frame.ErrorCode, frame.ErrorMessage, frame.Retryable = code, message, &retryable
	case rejectShapeRefusal:
		frame.Outcome = wire.OutcomeRefused
		frame.Refusal = &capabilityRefusalBody{Code: refusalCode, Detail: message}
	case rejectShapeKitRefusal:
		frame.Outcome = wire.OutcomeRefused
		frame.Refusal = &capabilityRefusalBody{Code: kitRefusalCode, Detail: message}
	}

	payload, err := json.Marshal(frame)
	if err != nil {
		return protocol.Event{}, false
	}
	return protocol.Event{
		Type: spec.eventType, ProtocolVersion: meta.ProtocolVersion, CommandID: meta.CommandID,
		RunnerID: meta.RunnerID, TenantID: meta.TenantID, OwnerActorID: meta.OwnerActorID,
		ConnectionEpoch: meta.ConnectionEpoch, SentAt: now, Payload: payload,
	}, true
}
