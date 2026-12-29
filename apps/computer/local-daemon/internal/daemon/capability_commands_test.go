package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type blockingTelemetryProvider struct {
	started  chan string
	canceled chan struct{}
	release  <-chan struct{}
	panicOn  string
	calls    atomic.Int32
}

func (p *blockingTelemetryProvider) Sample(ctx context.Context) (wire.SystemTelemetrySnapshot, error) {
	n := p.calls.Add(1)
	if p.panicOn != "" && fmt.Sprintf("call-%d", n) == p.panicOn {
		panic("injected capability handler panic")
	}
	if p.started != nil {
		p.started <- fmt.Sprintf("call-%d", n)
	}
	select {
	case <-ctx.Done():
		if p.canceled != nil {
			select {
			case p.canceled <- struct{}{}:
			default:
			}
		}
		if p.release != nil {
			<-p.release
		}
		return wire.SystemTelemetrySnapshot{}, ctx.Err()
	case <-p.release:
		return wire.SystemTelemetrySnapshot{}, nil
	}
}

type capabilityEventStream struct {
	mu     sync.Mutex
	events []protocol.Event
	sent   chan protocol.Event
}

func newCapabilityEventStream() *capabilityEventStream {
	return &capabilityEventStream{sent: make(chan protocol.Event, 128)}
}

func (s *capabilityEventStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}

func (s *capabilityEventStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	s.events = append(s.events, event)
	s.mu.Unlock()
	select {
	case s.sent <- event:
	default:
	}
	return nil
}

func (s *capabilityEventStream) Close() error { return nil }

func (s *capabilityEventStream) snapshot() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]protocol.Event, len(s.events))
	copy(out, s.events)
	return out
}

func newSystemTelemetryCommand(cmdID string, epoch uint64) protocol.Command {
	payload, _ := json.Marshal(wire.CapabilitySystemTelemetry{
		ProtocolVersion: protocol.Version,
		CommandID:       cmdID,
		RunnerID:        "comp-cap-1",
		TenantID:        "ten-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: epoch,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindSystemTelemetry,
		Action:          "snapshot",
	})
	return protocol.Command{
		Type:            protocol.CommandCapabilitySystemTelemetry,
		ProtocolVersion: protocol.Version,
		CommandID:       cmdID,
		RunnerID:        "comp-cap-1",
		TenantID:        "ten-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: epoch,
		Payload:         payload,
	}
}

func newCapabilityTestDaemon(t *testing.T, telemetry SystemTelemetryProvider, limit int) *Daemon {
	t.Helper()
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-cap-1",
		Owners:            []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		ControlPlane:      fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
		SystemTelemetry:   telemetry,
	})
	if err != nil {
		t.Fatal(err)
	}
	d.setConnectionWelcome(1, time.Now())
	if limit > 0 {
		d.capabilityCommands.setLimit(limit)
	}
	return d
}

func TestCapabilityCommandsWaitForOperationsDrainsInFlightAndPreventsAddWaitRace(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	provider := &blockingTelemetryProvider{
		started:  make(chan string, 16),
		canceled: make(chan struct{}, 16),
		release:  release,
	}
	d := newCapabilityTestDaemon(t, provider, 8)
	stream := newCapabilityEventStream()

	for i := range 3 {
		cmd := newSystemTelemetryCommand(fmt.Sprintf("cmd-inflight-%d", i), 1)
		if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, cmd, 0); err != nil {
			t.Fatalf("handleConnectionCommand(%d): %v", i, err)
		}
	}
	for range 3 {
		select {
		case <-provider.started:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for in-flight capability commands to start")
		}
	}
	if got := d.ActiveCapabilityCommandCount(); got != 3 {
		t.Fatalf("ActiveCapabilityCommandCount = %d, want 3", got)
	}

	waitDone := make(chan struct{})
	go func() {
		defer close(waitDone)
		d.Drain()
		d.WaitForOperations()
	}()

	// All 3 active handlers must receive context cancellation immediately upon Drain,
	// while WaitForOperations keeps blocking until they finish unwinding.
	for range 3 {
		select {
		case <-provider.canceled:
		case <-time.After(2 * time.Second):
			t.Fatal("Drain did not cancel in-flight capability command")
		}
	}
	select {
	case <-waitDone:
		t.Fatal("WaitForOperations returned before in-flight capability commands exited")
	default:
	}

	// Hammer concurrent command arrivals while Drain/WaitForOperations is active
	// to prove zero sync.WaitGroup Add/Wait race and structured closing rejections.
	var hammerWG sync.WaitGroup
	for g := range 6 {
		hammerWG.Add(1)
		go func(worker int) {
			defer hammerWG.Done()
			for j := range 20 {
				cmd := newSystemTelemetryCommand(fmt.Sprintf("cmd-race-%d-%d", worker, j), 1)
				_ = d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, cmd, 0)
			}
		}(g)
	}
	hammerWG.Wait()

	close(release)
	select {
	case <-waitDone:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitForOperations did not return after in-flight capability commands exited")
	}
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount = %d after WaitForOperations, want 0", got)
	}
	if got := provider.calls.Load(); got != 3 {
		t.Fatalf("provider calls = %d, want exactly 3 (no post-Drain spawns)", got)
	}

	// Verify rejected post-Drain commands sent structured DAEMON_SHUTTING_DOWN frames.
	closingFrames := 0
	for _, ev := range stream.snapshot() {
		if ev.Type != protocol.EventCapabilitySystemTelemetryFailed {
			continue
		}
		var failed wire.CapabilitySystemTelemetryFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal failed event: %v", err)
		}
		if failed.Error.Code == capabilityClosingCode && failed.Error.Retryable {
			closingFrames++
		}
	}
	if closingFrames == 0 {
		t.Fatal("expected structured DAEMON_SHUTTING_DOWN rejection frames for commands arriving after Drain")
	}
}

func TestCapabilityCommandsBoundedConcurrencyNonBlockingAndRecovery(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	provider := &blockingTelemetryProvider{
		started: make(chan string, 8),
		release: release,
	}
	d := newCapabilityTestDaemon(t, provider, 2)
	stream := newCapabilityEventStream()

	for i := range 2 {
		if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand(fmt.Sprintf("cmd-slot-%d", i), 1), 0); err != nil {
			t.Fatalf("slot %d dispatch failed: %v", i, err)
		}
	}
	for range 2 {
		select {
		case <-provider.started:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for first 2 capability commands to start")
		}
	}

	// 3rd command must reject immediately without blocking the receive loop.
	dispatchDone := make(chan error, 1)
	go func() {
		dispatchDone <- d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-overflow", 1), 0)
	}()
	select {
	case err := <-dispatchDone:
		if err != nil {
			t.Fatalf("overflow command returned connection error: %v", err)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("handleConnectionCommand blocked the WS receive loop when concurrency cap was saturated")
	}

	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilitySystemTelemetryFailed || ev.CommandID != "cmd-overflow" {
			t.Fatalf("unexpected busy rejection event: %+v", ev)
		}
		var failed wire.CapabilitySystemTelemetryFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal overflow event: %v", err)
		}
		if failed.Error.Code != capabilityBusyCode || !failed.Error.Retryable {
			t.Fatalf("unexpected busy error payload: %+v", failed.Error)
		}
	case <-time.After(time.Second):
		t.Fatal("did not receive structured CAPABILITY_BUSY rejection frame")
	}
	if got := provider.calls.Load(); got != 2 {
		t.Fatalf("provider calls while saturated = %d, want 2", got)
	}

	// Release occupied slots and wait deterministically for them to finish.
	close(release)
	d.WaitForOperations()
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount after release = %d, want 0", got)
	}

	// Once slots free, a new command is admitted and completes cleanly.
	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-after-free", 1), 0); err != nil {
		t.Fatalf("post-recovery dispatch failed: %v", err)
	}
	select {
	case <-provider.started:
	case <-time.After(2 * time.Second):
		t.Fatal("command was not admitted after concurrency slot freed")
	}
	d.WaitForOperations()
	if got := provider.calls.Load(); got != 3 {
		t.Fatalf("provider calls after recovery = %d, want 3", got)
	}
}

func TestCapabilityCommandsDisconnectCancelsWithoutBlockingReconnect(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	release := make(chan struct{})
	provider := &blockingTelemetryProvider{
		started:  make(chan string, 2),
		canceled: make(chan struct{}, 2),
		release:  release,
	}
	disconnect := make(chan struct{})
	stream := &fakeStream{
		commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1},
			newSystemTelemetryCommand("cmd-disconnect", 1),
		},
		wait: disconnect,
	}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-cap-1",
		Owners:            []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		SystemTelemetry:   provider,
	})
	if err != nil {
		t.Fatal(err)
	}

	connDone := make(chan error, 1)
	go func() {
		connDone <- d.runConnection(t.Context(), device)
	}()

	select {
	case <-provider.started:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for capability command to start on connection")
	}

	// Ending the stream cancels connectionCtx and returns immediately so
	// reconnect does NOT hang on a slow unwinding handler.
	close(disconnect)
	select {
	case <-provider.canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("disconnect did not cancel in-flight capability command context")
	}
	select {
	case connErr := <-connDone:
		_ = connErr
	case <-time.After(2 * time.Second):
		t.Fatal("runConnection blocked waiting for slow capability handler during reconnect")
	}

	// Meanwhile, Daemon shutdown WaitForOperations STILL blocks until the slow
	// handler exits, preventing premature resource teardown.
	waitDone := make(chan struct{})
	go func() {
		defer close(waitDone)
		d.Drain()
		d.WaitForOperations()
	}()
	select {
	case <-waitDone:
		t.Fatal("WaitForOperations returned before unwinding capability handler exited")
	default:
	}

	close(release)
	select {
	case <-waitDone:
	case <-time.After(2 * time.Second):
		t.Fatal("WaitForOperations did not return after unwinding handler finished")
	}
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount = %d, want 0", got)
	}
}

func TestCapabilityCommandsPanicRecoveryReleasesSlotAndWaitGroup(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	close(release)
	provider := &blockingTelemetryProvider{
		started: make(chan string, 4),
		release: release,
		panicOn: "call-1",
	}
	d := newCapabilityTestDaemon(t, provider, 1)
	stream := newCapabilityEventStream()

	// 1st call panics inside handler; it must emit a schema-valid failure frame
	// and still release the slot and WaitGroup cleanly.
	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-panic", 1), 0); err != nil {
		t.Fatalf("panic command dispatch: %v", err)
	}
	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilitySystemTelemetryFailed || ev.CommandID != "cmd-panic" {
			t.Fatalf("unexpected panic event: %+v", ev)
		}
		var failed wire.CapabilitySystemTelemetryFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal panic event: %v", err)
		}
		if failed.Error.Code != capabilityPanicCode || failed.Error.Retryable {
			t.Fatalf("unexpected panic error payload: %+v", failed.Error)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("recovered panic did not emit structured failure frame")
	}
	d.WaitForOperations()
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount after panic = %d, want 0", got)
	}

	// 2nd call must acquire the recovered slot and succeed.
	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-after-panic", 1), 0); err != nil {
		t.Fatalf("post-panic command dispatch: %v", err)
	}
	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilitySystemTelemetrySucceeded || ev.CommandID != "cmd-after-panic" {
			t.Fatalf("unexpected post-panic event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("post-panic capability command did not succeed")
	}
	d.WaitForOperations()
}

func TestCapabilityCommandsWaitForOperationsReusableBeforeDrain(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	close(release)
	provider := &blockingTelemetryProvider{
		started: make(chan string, 4),
		release: release,
	}
	d := newCapabilityTestDaemon(t, provider, 2)
	stream := newCapabilityEventStream()

	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-batch-1", 1), 0); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()
	if got := provider.calls.Load(); got != 1 {
		t.Fatalf("batch 1 calls = %d, want 1", got)
	}

	// Calling WaitForOperations without Drain must keep admitting later commands.
	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-batch-2", 1), 0); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()
	if got := provider.calls.Load(); got != 2 {
		t.Fatalf("batch 2 calls = %d, want 2", got)
	}

	// Terminal Drain permanently closes capability command admissions.
	d.Drain()
	d.WaitForOperations()
	if err := d.handleConnectionCommand(t.Context(), t.Context(), stream, nil, newSystemTelemetryCommand("cmd-batch-3", 1), 0); err != nil {
		t.Fatal(err)
	}
	if got := provider.calls.Load(); got != 2 {
		t.Fatalf("post-Drain calls = %d, want 2", got)
	}
}

type blockingTtsStreamer struct {
	started chan struct{}
	release <-chan struct{}
	panicOn atomic.Bool
}

func (s *blockingTtsStreamer) Act(context.Context, localmodels.TtsAction, time.Time) (*wire.LocalTtsActionRefusal, bool) {
	return nil, true
}

func (s *blockingTtsStreamer) Refresh(context.Context) wire.LocalTtsSnapshot {
	return wire.LocalTtsSnapshot{}
}

func (s *blockingTtsStreamer) Synthesize(context.Context, localmodels.TtsSynthesizeRequest) (localmodels.TtsSynthesizeResult, error) {
	return localmodels.TtsSynthesizeResult{}, nil
}

func (s *blockingTtsStreamer) SynthesizeStream(
	ctx context.Context,
	_ localmodels.TtsSynthesizeRequest,
	_ func(localmodels.TtsStreamMeta, []byte) error,
) (localmodels.TtsStreamResult, error) {
	if s.panicOn.Swap(false) {
		panic("injected tts stream panic")
	}
	if s.started != nil {
		s.started <- struct{}{}
	}
	select {
	case <-ctx.Done():
		return localmodels.TtsStreamResult{}, ctx.Err()
	case <-s.release:
		return localmodels.TtsStreamResult{SampleRate: 24000}, nil
	}
}

func TestCapabilityCommandsTtsStreamBoundedAndPanicSafe(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	streamer := &blockingTtsStreamer{
		started: make(chan struct{}, 4),
		release: release,
	}
	stream := newCapabilityEventStream()
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp-tts-1",
		owners:          []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		localTts:        streamer,
		localTtsStream:  stream,
	}
	d.capabilityCommands.setLimit(1)

	makeCmd := func(id string) protocol.Command {
		raw, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-tts-1",
			TenantID:        "ten-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalTtsStream,
			Input:           "hello",
		})
		return protocol.Command{
			Type:            protocol.CommandCapabilityLocalTtsStream,
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-tts-1",
			ConnectionEpoch: 1,
			Payload:         raw,
		}
	}

	d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd("tts-1"))
	select {
	case <-streamer.started:
	case <-time.After(2 * time.Second):
		t.Fatal("first TTS stream did not start")
	}

	// Second concurrent stream exceeds cap=1 and fails immediately with CAPABILITY_BUSY.
	d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd("tts-2"))
	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilityLocalTtsStreamFailed || ev.CommandID != "tts-2" {
			t.Fatalf("unexpected busy TTS stream event: %+v", ev)
		}
		var failed wire.CapabilityLocalTtsStreamFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal TTS stream failed: %v", err)
		}
		if failed.ErrorCode != capabilityBusyCode || failed.Retryable == nil || !*failed.Retryable {
			t.Fatalf("unexpected TTS stream busy payload: %+v", failed)
		}
	case <-time.After(time.Second):
		t.Fatal("did not receive CAPABILITY_BUSY rejection for saturated TTS stream")
	}

	close(release)
	d.WaitForOperations()

	// Drain the succeeded event from tts-1 before testing panic recovery.
	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilityLocalTtsStreamSucceeded || ev.CommandID != "tts-1" {
			t.Fatalf("unexpected tts-1 completion event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("did not receive tts-1 completion event")
	}

	// Panic inside TTS stream handler must emit a failure frame and release the slot.
	streamer.panicOn.Store(true)
	d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd("tts-panic"))
	select {
	case ev := <-stream.sent:
		if ev.Type != protocol.EventCapabilityLocalTtsStreamFailed || ev.CommandID != "tts-panic" {
			t.Fatalf("unexpected TTS panic event: %+v", ev)
		}
		var failed wire.CapabilityLocalTtsStreamFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("unmarshal TTS panic event: %v", err)
		}
		if failed.ErrorCode != capabilityPanicCode || failed.Retryable == nil || *failed.Retryable {
			t.Fatalf("unexpected TTS panic payload: %+v", failed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("TTS stream panic did not emit structured failure frame")
	}
	d.WaitForOperations()
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount after TTS panic = %d, want 0", got)
	}

	// Next TTS stream is admitted after panic recovery.
	d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd("tts-after-panic"))
	select {
	case <-streamer.started:
	case <-time.After(2 * time.Second):
		t.Fatal("TTS stream was not admitted after panic recovery")
	}
	d.WaitForOperations()
}

func TestCapabilityCommandsAll20RejectionWireFramesSchemaValid(t *testing.T) {
	t.Parallel()
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp-wire-1",
	}
	expiresAt := time.Now().UTC().Add(time.Minute).Format(time.RFC3339Nano)

	type wireCase struct {
		cmdType       string
		wantEventType string
		action        string
		modelID       string
		runtimeName   string
		newTarget     func() wire.Shape
	}
	cases := []wireCase{
		{protocol.CommandCapabilityBrowserConnect, protocol.EventCapabilityBrowserFailed, "status", "", "", func() wire.Shape { return &wire.CapabilityBrowserFailed{} }},
		{protocol.CommandCapabilityComputerPermission, protocol.EventCapabilityComputerPermissionFailed, "status", "", "", func() wire.Shape { return &wire.CapabilityComputerPermissionFailed{} }},
		{protocol.CommandCapabilityLocalModels, protocol.EventCapabilityLocalModelsRefused, "refresh", "qwen-test", "", func() wire.Shape { return &wire.CapabilityLocalModelsRefused{} }},
		{protocol.CommandCapabilityLocalModelsKit, protocol.EventCapabilityLocalModelsKitRefused, "check", "", "", func() wire.Shape { return &wire.CapabilityLocalModelsKitRefused{} }},
		{protocol.CommandCapabilityLocalSpeechAction, protocol.EventCapabilityLocalSpeechActionRefused, "refresh", "whisper-test", "", func() wire.Shape { return &wire.CapabilityLocalSpeechActionRefused{} }},
		{protocol.CommandCapabilityLocalAsrTranscribe, protocol.EventCapabilityLocalAsrTranscribeFailed, "", "", "", func() wire.Shape { return &wire.CapabilityLocalAsrTranscribeFailed{} }},
		{protocol.CommandCapabilityLocalTtsAction, protocol.EventCapabilityLocalTtsActionRefused, "refresh", "kokoro-test", "", func() wire.Shape { return &wire.CapabilityLocalTtsActionRefused{} }},
		{protocol.CommandCapabilityLocalTtsSynthesize, protocol.EventCapabilityLocalTtsSynthesizeFailed, "", "", "", func() wire.Shape { return &wire.CapabilityLocalTtsSynthesizeFailed{} }},
		{protocol.CommandCapabilityLocalTtsStream, protocol.EventCapabilityLocalTtsStreamFailed, "", "", "", func() wire.Shape { return &wire.CapabilityLocalTtsStreamFailed{} }},
		{protocol.CommandCapabilityModelSource, protocol.EventCapabilityModelSourceFailed, "status", "", "", func() wire.Shape { return &wire.CapabilityModelSourceFailed{} }},
		{protocol.CommandCapabilityDownloadSource, protocol.EventCapabilityDownloadSourceFailed, "status", "", "", func() wire.Shape { return &wire.CapabilityDownloadSourceFailed{} }},
		{protocol.CommandCapabilitySystemTelemetry, protocol.EventCapabilitySystemTelemetryFailed, "snapshot", "", "", func() wire.Shape { return &wire.CapabilitySystemTelemetryFailed{} }},
		{protocol.CommandCapabilityLocalAiControl, protocol.EventCapabilityLocalAiControlFailed, "airlock_status", "", "", func() wire.Shape { return &wire.CapabilityLocalAiControlFailed{} }},
		{protocol.CommandCapabilityAntigravityVault, protocol.EventCapabilityAntigravityVaultFailed, "list", "", "", func() wire.Shape { return &wire.CapabilityAntigravityVaultFailed{} }},
		{protocol.CommandCapabilityGoogleDirect, protocol.EventCapabilityGoogleDirectFailed, "status", "", "", func() wire.Shape { return &wire.CapabilityGoogleDirectFailed{} }},
		{protocol.CommandCapabilityLocalModelsStaticMetrics, protocol.EventCapabilityLocalModelsStaticMetricsFailed, "", "", "", func() wire.Shape { return &wire.CapabilityLocalModelsStaticMetricsFailed{} }},
		{protocol.CommandCapabilityRuntimeSetup, protocol.EventCapabilityRuntimeSetupFailed, "status", "", "codex", func() wire.Shape { return &wire.CapabilityRuntimeSetupFailed{} }},
		{protocol.CommandCapabilityRoutinePrecheck, protocol.EventCapabilityRoutinePrecheckFailed, "", "", "", func() wire.Shape { return &wire.CapabilityRoutinePrecheckFailed{} }},
		{protocol.CommandCapabilityLookAroundProbe, protocol.EventCapabilityLookAroundProbeFailed, "", "", "", func() wire.Shape { return &wire.CapabilityLookAroundProbeFailed{} }},
		{protocol.CommandCapabilityPlugin, protocol.EventCapabilityPluginFailed, "configure", "", "", func() wire.Shape { return &wire.CapabilityPluginFailed{} }},
	}
	if len(cases) != len(capabilityRejectSpecs) {
		t.Fatalf("test covers %d capability specs, registry has %d", len(cases), len(capabilityRejectSpecs))
	}

	for _, reason := range []capabilityRejectReason{capabilityRejectedBusy, capabilityRejectedClosing, capabilityRejectedPanic} {
		for _, tc := range cases {
			t.Run(tc.cmdType+"/"+reason.String(), func(t *testing.T) {
				inPayload, err := json.Marshal(map[string]any{
					"protocol_version": protocol.Version,
					"command_id":       "cmd-wire-1",
					"runner_id":        "comp-wire-1",
					"tenant_id":        "ten-1",
					"owner_actor_id":   "owner-1",
					"connection_epoch": uint64(3),
					"expires_at":       expiresAt,
					"action":           tc.action,
					"model_id":         tc.modelID,
					"runtime":          tc.runtimeName,
				})
				if err != nil {
					t.Fatal(err)
				}
				ev, ok := d.buildCapabilityRejectedEvent(protocol.Command{
					Type:            tc.cmdType,
					ProtocolVersion: protocol.Version,
					CommandID:       "cmd-wire-1",
					RunnerID:        "comp-wire-1",
					TenantID:        "ten-1",
					OwnerActorID:    "owner-1",
					ConnectionEpoch: 3,
					Payload:         inPayload,
				}, reason)
				if !ok {
					t.Fatalf("buildCapabilityRejectedEvent returned ok=false for %s", tc.cmdType)
				}
				if ev.Type != tc.wantEventType {
					t.Fatalf("event.Type = %q, want %q", ev.Type, tc.wantEventType)
				}

				target := tc.newTarget()
				dec := json.NewDecoder(bytes.NewReader(ev.Payload))
				dec.DisallowUnknownFields()
				if err := dec.Decode(target); err != nil {
					t.Fatalf("strict wire decode failed for %s: %v\npayload=%s", tc.cmdType, err, string(ev.Payload))
				}

				var raw map[string]any
				if err := json.Unmarshal(ev.Payload, &raw); err != nil {
					t.Fatalf("unmarshal map: %v", err)
				}
				for k, wantVal := range target.FixedFields() {
					if got, _ := raw[k].(string); got != wantVal {
						t.Fatalf("fixed field %q = %q, want %q", k, got, wantVal)
					}
				}
				for _, reqKey := range target.RequiredFields() {
					if _, exists := raw[reqKey]; !exists {
						t.Fatalf("required field %q missing in payload: %s", reqKey, string(ev.Payload))
					}
				}
				wantCode := capabilityBusyCode
				wantRefusal := "JOB_RUNNING"
				wantKitRefusal := kitRefusalInProgress
				wantRetryable := true
				switch reason {
				case capabilityRejectedClosing:
					wantCode = capabilityClosingCode
					wantRefusal = "CANCELLED"
					wantKitRefusal = kitRefusalDisabled
				case capabilityRejectedPanic:
					wantCode = capabilityPanicCode
					wantRefusal = "TOOL_FAILED"
					wantKitRefusal = kitRefusalUnknownError
					wantRetryable = false
				}
				switch spec := capabilityRejectSpecs[tc.cmdType]; spec.shape {
				case rejectShapeError:
					errObj, _ := raw["error"].(map[string]any)
					if got, _ := errObj["code"].(string); got != wantCode {
						t.Fatalf("error.code = %q, want %q", got, wantCode)
					}
					if retryable, _ := errObj["retryable"].(bool); retryable != wantRetryable {
						t.Fatalf("error.retryable = %v, want %v", errObj["retryable"], wantRetryable)
					}
				case rejectShapeErrorCode:
					if got, _ := raw["error_code"].(string); got != wantCode {
						t.Fatalf("error_code = %q, want %q", got, wantCode)
					}
					if retryable, _ := raw["retryable"].(bool); retryable != wantRetryable {
						t.Fatalf("retryable = %v, want %v", raw["retryable"], wantRetryable)
					}
				case rejectShapeRefusal:
					refObj, _ := raw["refusal"].(map[string]any)
					if got, _ := refObj["code"].(string); got != wantRefusal {
						t.Fatalf("refusal.code = %q, want %q", got, wantRefusal)
					}
				case rejectShapeKitRefusal:
					refObj, _ := raw["refusal"].(map[string]any)
					if got, _ := refObj["code"].(string); got != wantKitRefusal {
						t.Fatalf("refusal.code = %q, want %q", got, wantKitRefusal)
					}
				}
			})
		}
	}
}
