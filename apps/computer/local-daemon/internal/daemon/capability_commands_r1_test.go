package daemon

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runtimesetup"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type stalledRejectStream struct {
	mu           sync.Mutex
	commands     chan protocol.Command
	events       []protocol.Event
	sendEntered  chan protocol.Event
	sendRelease  <-chan struct{}
	delivered    chan protocol.Event
	stallEvent   string
	stallOnce    sync.Once
	closed       chan struct{}
	closeOnce    sync.Once
	stalledCount atomic.Int32
}

func newStalledRejectStream(stallEvent string, release <-chan struct{}) *stalledRejectStream {
	return &stalledRejectStream{
		commands:    make(chan protocol.Command, 16),
		sendEntered: make(chan protocol.Event, 8),
		sendRelease: release,
		delivered:   make(chan protocol.Event, 32),
		stallEvent:  stallEvent,
		closed:      make(chan struct{}),
	}
}

func (s *stalledRejectStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	case <-s.closed:
		return protocol.Command{}, io.EOF
	case cmd, ok := <-s.commands:
		if !ok {
			return protocol.Command{}, io.EOF
		}
		return cmd, nil
	}
}

func (s *stalledRejectStream) Send(ctx context.Context, event protocol.Event) error {
	if event.Type == s.stallEvent {
		stalled := false
		s.stallOnce.Do(func() {
			stalled = true
			s.stalledCount.Add(1)
			s.sendEntered <- event
		})
		if stalled {
			select {
			case <-s.sendRelease:
			case <-ctx.Done():
				return ctx.Err()
			case <-s.closed:
				return io.EOF
			}
		}
	}
	s.mu.Lock()
	s.events = append(s.events, event)
	s.mu.Unlock()
	select {
	case s.delivered <- event:
	default:
	}
	return nil
}

func (s *stalledRejectStream) Close() error {
	s.closeOnce.Do(func() { close(s.closed) })
	return nil
}

func TestCapabilityCommandsRejectionWriterNonBlockingAndOverflow(t *testing.T) {
	t.Parallel()

	t.Run("stalled_send_does_not_block_ws_read_loop", func(t *testing.T) {
		t.Parallel()
		device, err := transport.GenerateIdentity()
		if err != nil {
			t.Fatal(err)
		}
		handlerRelease := make(chan struct{})
		provider := &blockingTelemetryProvider{
			started: make(chan string, 4),
			release: handlerRelease,
		}
		sendRelease := make(chan struct{})
		stream := newStalledRejectStream(protocol.EventCapabilitySystemTelemetryFailed, sendRelease)

		d, err := newTestDaemon(t, Options{
			ComputerID:        "comp-cap-1",
			Owners:            []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
			ControlPlane:      fakeControlPlaneStub{stream: stream},
			IdentityStore:     fakeStore{value: device},
			OperationResolver: fakeOperationResolver{},
			SystemTelemetry:   provider,
		})
		if err != nil {
			t.Fatal(err)
		}
		d.capabilityCommands.setLimit(1)

		// Register a live cancelable TTS stream so we can prove a cancel command
		// arriving AFTER a stalled rejection is processed immediately by the WS loop.
		ttsCanceled := make(chan struct{})
		ttsCancelCtx, ttsCancel := context.WithCancel(t.Context())
		defer ttsCancel()
		go func() {
			<-ttsCancelCtx.Done()
			close(ttsCanceled)
		}()
		d.ttsStreamsMu.Lock()
		d.ttsStreams["active-tts-1"] = &ttsStreamEntry{cancel: ttsCancel}
		d.ttsStreamsMu.Unlock()

		connDone := make(chan error, 1)
		go func() {
			connDone <- d.runConnection(t.Context(), device)
		}()

		stream.commands <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
		waitForGatewayState(t, d, "connected")

		// 1. Occupy the sole capability slot.
		stream.commands <- newSystemTelemetryCommand("cmd-hold", 1)
		select {
		case <-provider.started:
		case <-time.After(2 * time.Second):
			t.Fatal("holding capability command did not start")
		}

		// 2. Overflow command triggers rejection whose Send stalls on the writer goroutine.
		stream.commands <- newSystemTelemetryCommand("cmd-overflow-1", 1)
		select {
		case stalledEv := <-stream.sendEntered:
			if stalledEv.CommandID != "cmd-overflow-1" {
				t.Fatalf("unexpected stalled event command_id = %q", stalledEv.CommandID)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("rejection writer did not reach stalled Send")
		}

		// 3. Second overflow command enqueues O(1), followed immediately by a cancel
		//    command and an ACK command. Both MUST execute while Send is still stalled.
		stream.commands <- newSystemTelemetryCommand("cmd-overflow-2", 1)
		cancelPayload, _ := json.Marshal(wire.LocalTtsStreamCancel{
			Type:            wire.TypeCancel,
			Target:          wire.TargetLocalTtsStream,
			CommandID:       "cmd-cancel-tts",
			StreamCommandID: "active-tts-1",
			ProtocolVersion: protocol.Version,
			RunnerID:        "comp-cap-1",
			ConnectionEpoch: 1,
		})
		stream.commands <- protocol.Command{
			Type:            protocol.CommandLocalTtsStreamCancel,
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-cancel-tts",
			RunnerID:        "comp-cap-1",
			ConnectionEpoch: 1,
			Payload:         cancelPayload,
		}
		stream.commands <- protocol.Command{
			Type:            protocol.CommandOperationAck,
			OperationID:     "op-ack-1",
			ThroughSequence: 1,
		}

		select {
		case <-ttsCanceled:
		case <-time.After(500 * time.Millisecond):
			t.Fatal("WS read loop blocked behind stalled capability rejection Send")
		}

		// Release stalled Send and verify both rejection frames deliver cleanly.
		close(sendRelease)
		seen := make(map[string]bool)
		deadline := time.After(2 * time.Second)
		for len(seen) < 2 {
			select {
			case ev := <-stream.delivered:
				if ev.Type == protocol.EventCapabilitySystemTelemetryFailed {
					seen[ev.CommandID] = true
				}
			case <-deadline:
				t.Fatalf("did not deliver both rejection frames after unblocking Send; seen=%v", seen)
			}
		}
		if !seen["cmd-overflow-1"] || !seen["cmd-overflow-2"] {
			t.Fatalf("missing expected rejection frames: %v", seen)
		}

		close(stream.commands)
		close(handlerRelease)
		select {
		case connErr := <-connDone:
			_ = connErr
		case <-time.After(2 * time.Second):
			t.Fatal("runConnection did not exit cleanly")
		}
		d.Drain()
		d.WaitForOperations()
	})

	t.Run("queue_overflow_drops_cleanly_without_panic", func(t *testing.T) {
		t.Parallel()
		sendRelease := make(chan struct{})
		stream := newStalledRejectStream(protocol.EventCapabilitySystemTelemetryFailed, sendRelease)
		writer := newCapabilityRejectWriter(t.Context(), stream, 2)

		// First event enters stalled Send; next 2 fill buffer; remaining drop cleanly.
		if !writer.enqueue(protocol.Event{Type: protocol.EventCapabilitySystemTelemetryFailed, CommandID: "first"}) {
			t.Fatal("first enqueue failed unexpectedly")
		}
		select {
		case <-stream.sendEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("writer did not enter stalled Send")
		}

		var enqueueWG sync.WaitGroup
		var dropped atomic.Int32
		for g := range 4 {
			enqueueWG.Add(1)
			go func(worker int) {
				defer enqueueWG.Done()
				for i := range 25 {
					ok := writer.enqueue(protocol.Event{
						Type:      protocol.EventCapabilitySystemTelemetryFailed,
						CommandID: fmt.Sprintf("drop-%d-%d", worker, i),
					})
					if !ok {
						dropped.Add(1)
					}
				}
			}(g)
		}
		enqueueWG.Wait()
		if dropped.Load() == 0 {
			t.Fatal("expected bounded rejection queue to drop excess events without blocking")
		}

		// Close concurrently with extra enqueues must never panic or leak goroutines.
		closeDone := make(chan struct{})
		go func() {
			defer close(closeDone)
			writer.close()
		}()
		for i := range 20 {
			_ = writer.enqueue(protocol.Event{
				Type:      protocol.EventCapabilitySystemTelemetryFailed,
				CommandID: fmt.Sprintf("post-close-%d", i),
			})
		}
		select {
		case <-closeDone:
		case <-time.After(2 * time.Second):
			t.Fatal("capabilityRejectWriter.close hung on stalled Send")
		}
	})
}

type fakeControlPlaneStub struct{ stream transport.Stream }

func (p fakeControlPlaneStub) Connect(context.Context, transport.Hello) (transport.Stream, error) {
	return p.stream, nil
}

func TestCapabilityCommandsTtsStreamConcurrentWaitForOperationsStress(t *testing.T) {
	t.Parallel()
	release := make(chan struct{})
	close(release)
	streamer := &blockingTtsStreamer{release: release}
	stream := newCapabilityEventStream()
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp-tts-stress",
		owners:          []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		localTts:        streamer,
		localTtsStream:  stream,
	}
	d.capabilityCommands.setLimit(4)

	makeCmd := func(id string) protocol.Command {
		raw, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-tts-stress",
			TenantID:        "ten-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalTtsStream,
			Input:           "stress",
		})
		return protocol.Command{
			Type:            protocol.CommandCapabilityLocalTtsStream,
			ProtocolVersion: protocol.Version,
			CommandID:       id,
			RunnerID:        "comp-tts-stress",
			ConnectionEpoch: 1,
			Payload:         raw,
		}
	}

	// Hammer concurrent TTS stream starts/finishes alongside concurrent pre-drain
	// WaitForOperations calls to prove zero sync.WaitGroup reuse panic under -race.
	var wg sync.WaitGroup
	for g := range 4 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 25 {
				d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd(fmt.Sprintf("tts-s-%d-%d", worker, i)))
			}
		}(g)
	}
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 25 {
				d.WaitForOperations()
			}
		}()
	}
	wg.Wait()

	// Transition cleanly into terminal Drain alongside concurrent late starts.
	var lateWG sync.WaitGroup
	lateWG.Add(1)
	go func() {
		defer lateWG.Done()
		for i := range 20 {
			d.startLocalTtsStreamCommand(t.Context(), stream, makeCmd(fmt.Sprintf("tts-late-%d", i)))
		}
	}()
	d.Drain()
	d.WaitForOperations()
	lateWG.Wait()
	d.WaitForOperations()
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount after terminal drain = %d, want 0", got)
	}
}

type blockingRuntimeSetup struct {
	mu       sync.Mutex
	events   []string
	entered  chan struct{}
	canceled chan struct{}
	release  <-chan struct{}
	closed   chan struct{}
}

func (r *blockingRuntimeSetup) record(ev string) {
	r.mu.Lock()
	r.events = append(r.events, ev)
	r.mu.Unlock()
}

func (r *blockingRuntimeSetup) snapshot() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.events...)
}

func (r *blockingRuntimeSetup) Act(ctx context.Context, _ runtimesetup.ActRequest) (wire.RuntimeSetupStatus, error) {
	r.record("act_enter")
	close(r.entered)
	<-ctx.Done()
	r.record("act_canceled")
	close(r.canceled)
	<-r.release
	r.record("act_exit")
	return wire.RuntimeSetupStatus{}, ctx.Err()
}

func (r *blockingRuntimeSetup) Close() {
	r.record("runtime_setup_close")
	close(r.closed)
}

func TestDaemonRunDrainsCapabilityCommandsBeforeClosingDependencies(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	releaseAct := make(chan struct{})
	setupMgr := &blockingRuntimeSetup{
		entered:  make(chan struct{}),
		canceled: make(chan struct{}),
		release:  releaseAct,
		closed:   make(chan struct{}),
	}

	setupPayload, _ := json.Marshal(wire.CapabilityRuntimeSetup{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-setup-drain",
		RunnerID:        "comp-run-drain",
		TenantID:        "ten-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindRuntimeSetup,
		Runtime:         "codex",
		Action:          "install",
	})
	setupCmd := protocol.Command{
		Type:            protocol.CommandCapabilityRuntimeSetup,
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-setup-drain",
		RunnerID:        "comp-run-drain",
		TenantID:        "ten-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		Payload:         setupPayload,
	}

	stream := newStalledRejectStream("", make(chan struct{}))
	d, err := newTestDaemon(t, Options{
		ComputerID:        "comp-run-drain",
		EnabledRuntimes:   []string{"codex"},
		Owners:            []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		ControlPlane:      fakeControlPlaneStub{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		RuntimeSetup:      setupMgr,
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.Run(runCtx)
	}()

	stream.commands <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	waitForGatewayState(t, d, "connected")
	stream.commands <- setupCmd

	select {
	case <-setupMgr.entered:
	case <-time.After(2 * time.Second):
		t.Fatal("runtimeSetup.Act did not enter")
	}

	// Simulate SIGTERM cancelling Run's context.
	cancelRun()
	select {
	case <-setupMgr.canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("runtimeSetup.Act was not canceled when Run exited")
	}
	// Run MUST NOT call runtimeSetup.Close() while Act is still unwinding.
	select {
	case <-setupMgr.closed:
		t.Fatal("runtimeSetup.Close ran before in-flight capability command exited")
	case <-runDone:
		t.Fatal("Daemon.Run returned before in-flight capability command exited")
	default:
	}

	close(releaseAct)
	select {
	case runErr := <-runDone:
		_ = runErr
	case <-time.After(2 * time.Second):
		t.Fatal("Daemon.Run did not finish after capability command exited")
	}

	wantOrder := []string{"act_enter", "act_canceled", "act_exit", "runtime_setup_close"}
	if got := setupMgr.snapshot(); !slices.Equal(got, wantOrder) {
		t.Fatalf("shutdown order = %v, want %v", got, wantOrder)
	}
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount after Run exit = %d, want 0", got)
	}

	// Subsequent main.go Drain + WaitForOperations calls remain idempotent and instant.
	d.Drain()
	d.WaitForOperations()
}

type reconnectBrowserProvider struct {
	firstStarted  chan struct{}
	firstCanceled chan struct{}
	firstRelease  <-chan struct{}
	secondDone    chan struct{}
	calls         atomic.Int32
}

func (p *reconnectBrowserProvider) BrowserConnection(ctx context.Context, _, _, _, _, _ string) (localtools.BrowserStatus, error) {
	if p.calls.Add(1) == 1 {
		close(p.firstStarted)
		<-ctx.Done()
		close(p.firstCanceled)
		<-p.firstRelease
		// Even a panic while unwinding after reconnect must not leak onto connection 2.
		panic("late conn1 unwind panic")
	}
	close(p.secondDone)
	return localtools.BrowserStatus{State: "disconnected"}, nil
}

func newBrowserConnectCommand(cmdID string, epoch uint64) protocol.Command {
	payload, _ := json.Marshal(map[string]any{
		"protocol_version": protocol.Version,
		"command_id":       cmdID,
		"runner_id":        "comp-cap-1",
		"tenant_id":        "ten-1",
		"owner_actor_id":   "owner-1",
		"connection_epoch": epoch,
		"expires_at":       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
		"type":             wire.TypeExecute,
		"kind":             wire.KindBrowserConnect,
		"action":           "status",
	})
	return protocol.Command{
		Type:            protocol.CommandCapabilityBrowserConnect,
		ProtocolVersion: protocol.Version,
		CommandID:       cmdID,
		RunnerID:        "comp-cap-1",
		TenantID:        "ten-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: epoch,
		Payload:         payload,
	}
}

func TestCapabilityCommandsReconnectSecondConnectionNotBlockedBySlowFirstConnection(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	releaseConn1 := make(chan struct{})
	provider := &reconnectBrowserProvider{
		firstStarted:  make(chan struct{}),
		firstCanceled: make(chan struct{}),
		firstRelease:  releaseConn1,
		secondDone:    make(chan struct{}),
	}

	stream1 := newStalledRejectStream("", make(chan struct{}))
	stream2 := newStalledRejectStream("", make(chan struct{}))
	connected2 := make(chan struct{})
	var connectCalls atomic.Int32
	plane := &multiStreamControlPlane{
		streams: []transport.Stream{stream1, stream2},
		onConnect: func(n int) {
			connectCalls.Store(int32(n))
			if n == 2 {
				close(connected2)
			}
		},
	}

	d, err := newTestDaemon(t, Options{
		ComputerID:         "comp-cap-1",
		Owners:             []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		ControlPlane:       plane,
		IdentityStore:      fakeStore{value: device},
		OperationResolver:  fakeOperationResolver{},
		BrowserConnections: provider,
		RetryDelay:         func(int) time.Duration { return time.Millisecond },
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(t.Context())
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.Run(runCtx)
	}()

	// Connection 1 welcomes and starts a slow capability command.
	stream1.commands <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	waitForGatewayState(t, d, "connected")
	stream1.commands <- newBrowserConnectCommand("cmd-conn1-slow", 1)
	select {
	case <-provider.firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("conn1 slow capability command did not start")
	}

	// Disconnect connection 1 while conn1 handler is still blocked on releaseConn1.
	close(stream1.commands)
	select {
	case <-provider.firstCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("disconnect did not cancel conn1 capability command")
	}

	// Reconnect to connection 2 MUST happen immediately without waiting for releaseConn1.
	select {
	case <-connected2:
	case <-time.After(2 * time.Second):
		t.Fatal("Daemon.Run failed to reconnect to connection 2 while conn1 handler was unwinding")
	}
	stream2.commands <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 2}
	waitForGatewayState(t, d, "connected")

	// Dispatch a fresh capability command on connection 2 while conn1 is still unwinding.
	stream2.commands <- newBrowserConnectCommand("cmd-conn2-fast", 2)
	select {
	case <-provider.secondDone:
	case <-time.After(2 * time.Second):
		t.Fatal("conn2 capability command did not execute")
	}

	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-stream2.delivered:
			if ev.Type == protocol.EventCapabilityBrowserConnected && ev.CommandID == "cmd-conn2-fast" {
				goto conn2Succeeded
			}
		case <-deadline:
			t.Fatal("did not observe conn2 capability succeeded event")
		}
	}
conn2Succeeded:

	// Release conn1 handler (which panics on unwind) and ensure conn2 stream never
	// receives conn1's panic frame.
	close(releaseConn1)
	cancelRun()
	select {
	case runErr := <-runDone:
		_ = runErr
	case <-time.After(2 * time.Second):
		t.Fatal("Daemon.Run did not exit cleanly after cancel")
	}

	stream2.mu.Lock()
	for _, ev := range stream2.events {
		if ev.CommandID == "cmd-conn1-slow" {
			stream2.mu.Unlock()
			t.Fatalf("stale conn1 event leaked onto conn2 stream: %+v", ev)
		}
	}
	stream2.mu.Unlock()
	if got := d.ActiveCapabilityCommandCount(); got != 0 {
		t.Fatalf("ActiveCapabilityCommandCount = %d, want 0", got)
	}
}

type multiStreamControlPlane struct {
	mu        sync.Mutex
	streams   []transport.Stream
	calls     int
	onConnect func(int)
}

func (p *multiStreamControlPlane) Connect(_ context.Context, _ transport.Hello) (transport.Stream, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.calls++
	if p.onConnect != nil {
		p.onConnect(p.calls)
	}
	if len(p.streams) == 0 {
		return nil, io.EOF
	}
	s := p.streams[0]
	p.streams = p.streams[1:]
	return s, nil
}
