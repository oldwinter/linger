package daemon

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type drainTestControlPlane struct {
	stream transport.Stream
}

func (p drainTestControlPlane) Connect(context.Context, transport.Hello) (transport.Stream, error) {
	return p.stream, nil
}

type ackingDrainStream struct {
	mu     sync.Mutex
	events []protocol.Event
	start  protocol.Command
	recvCh chan protocol.Command
}

func (s *ackingDrainStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	s.events = append(s.events, event)
	s.mu.Unlock()
	if event.Type == protocol.EventOperationCancelled && event.Sequence > 0 {
		ack := s.start
		ack.Type = protocol.CommandOperationAck
		ack.ThroughSequence = event.Sequence
		s.recvCh <- ack
	}
	return nil
}

func (s *ackingDrainStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case command := <-s.recvCh:
		return command, nil
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	}
}

func (s *ackingDrainStream) Close() error { return nil }

func (s *ackingDrainStream) snapshotEvents() []protocol.Event {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]protocol.Event(nil), s.events...)
}

type cancellableDrainBackend struct {
	started chan struct{}
}

func (b cancellableDrainBackend) Start(ctx context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
	messages := make(chan native.Event)
	results := make(chan native.Outcome, 1)
	close(b.started)
	go func() {
		<-ctx.Done()
		close(messages)
		results <- native.Outcome{Status: "cancelled"}
		close(results)
	}()
	return &native.Run{Events: messages, Outcome: results}, nil
}

func TestDrainAndWaitDeliversStructuredStopReasonAndWaitsForAck(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	start := daemonOperationStart("operation-stop-tasks", "agent-1")
	stream := &ackingDrainStream{
		start:  start,
		recvCh: make(chan protocol.Command, 8),
	}
	stream.recvCh <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	stream.recvCh <- start
	started := make(chan struct{})

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      drainTestControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return cancellableDrainBackend{started: started}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.runConnection(runCtx, device)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("Operation did not start its Provider")
	}
	awaitOperationStarted(t, d)

	drainCtx, cancelDrain := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancelDrain()
	d.DrainAndWait(drainCtx, DesktopQuitStopTasksReason)

	if unacked := d.ledger.Unacknowledged(); unacked != 0 {
		t.Fatalf("unacknowledged events after DrainAndWait = %d, want 0", unacked)
	}
	cancelRun()
	<-runDone

	var cancelled *protocol.Event
	for _, event := range stream.snapshotEvents() {
		if event.OperationID == start.OperationID && event.Type == protocol.EventOperationCancelled {
			copyEvent := event
			cancelled = &copyEvent
		}
	}
	if cancelled == nil {
		t.Fatalf("expected operation.cancelled event, got %+v", stream.snapshotEvents())
	}
	var payload struct {
		Reason string `json:"reason"`
	}
	if err := json.Unmarshal(cancelled.Payload, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if payload.Reason != DesktopQuitStopTasksReason {
		t.Fatalf("cancelled reason = %q, want %q", payload.Reason, DesktopQuitStopTasksReason)
	}
}

func TestDrainWithUpdateInstallRejectsNewStartsAsRetryableNotAdmitted(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	activeStart := daemonOperationStart("operation-active-update", "agent-1")
	lateStart := daemonOperationStart("operation-during-drain", "agent-1")
	lateStart.ExecutionContextKey = "context-other"
	stream := &ackingDrainStream{
		start:  activeStart,
		recvCh: make(chan protocol.Command, 8),
	}
	stream.recvCh <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	stream.recvCh <- activeStart
	started := make(chan struct{})

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      drainTestControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return cancellableDrainBackend{started: started}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.runConnection(runCtx, device)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("Operation did not start its Provider")
	}
	awaitOperationStarted(t, d)

	drainCtx, cancelDrain := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancelDrain()
	d.DrainAndWait(drainCtx, UpdateInstallShutdownReason)

	// A new operation.start arriving while draining for update_install must be
	// refused at admission as retryable EXECUTION_NOT_ADMITTED without mutating
	// the ledger.
	if err := d.handleOperationStart(t.Context(), stream, lateStart); err != nil {
		t.Fatalf("handleOperationStart during update_install drain returned error: %v", err)
	}
	if unacked := d.ledger.Unacknowledged(); unacked != 0 {
		t.Fatalf("unacknowledged ledger entries = %d, want 0", unacked)
	}

	cancelRun()
	<-runDone

	var cancelledReason string
	var rejectedPayload struct {
		Code      string `json:"code"`
		Message   string `json:"message"`
		Retryable bool   `json:"retryable"`
	}
	var sawRejected bool
	for _, event := range stream.snapshotEvents() {
		if event.OperationID == activeStart.OperationID && event.Type == protocol.EventOperationCancelled {
			var payload struct {
				Reason string `json:"reason"`
			}
			if err := json.Unmarshal(event.Payload, &payload); err != nil {
				t.Fatalf("unmarshal cancelled payload: %v", err)
			}
			cancelledReason = payload.Reason
		}
		if event.OperationID == lateStart.OperationID && event.Type == protocol.EventOperationFailed {
			if event.Stage != "operation_admission" || event.Sequence != 1 {
				t.Fatalf("unexpected admission rejection envelope: stage=%q seq=%d", event.Stage, event.Sequence)
			}
			if err := json.Unmarshal(event.Payload, &rejectedPayload); err != nil {
				t.Fatalf("unmarshal failed payload: %v", err)
			}
			sawRejected = true
		}
	}
	if cancelledReason != UpdateInstallShutdownReason {
		t.Fatalf("cancelled reason = %q, want %q", cancelledReason, UpdateInstallShutdownReason)
	}
	if !sawRejected {
		t.Fatalf("expected retryable EXECUTION_NOT_ADMITTED event for lateStart, got %+v", stream.snapshotEvents())
	}
	if rejectedPayload.Code != "EXECUTION_NOT_ADMITTED" || !rejectedPayload.Retryable {
		t.Fatalf("unexpected admission rejection payload: %+v", rejectedPayload)
	}
}

func TestBeginEndUpdateDrainPublishesImmediateHeartbeatAndPreservesActiveOps(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	activeStart := daemonOperationStart("operation-soft-drain-active", "agent-1")
	lateStart := daemonOperationStart("operation-soft-drain-late", "agent-1")
	lateStart.ExecutionContextKey = "context-other"
	stream := &ackingDrainStream{
		start:  activeStart,
		recvCh: make(chan protocol.Command, 8),
	}
	stream.recvCh <- protocol.Command{
		Type:                protocol.CommandRunnerWelcome,
		ConnectionEpoch:     1,
		HeartbeatIntervalMs: 60_000,
		ServiceFeatures:     []string{serviceFeatureRunnerDraining},
	}
	stream.recvCh <- activeStart
	started := make(chan struct{})

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      drainTestControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return cancellableDrainBackend{started: started}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.runConnection(runCtx, device)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("Operation did not start its Provider")
	}
	awaitOperationStarted(t, d)

	if !d.BeginUpdateDrain(UpdateInstallShutdownReason) {
		t.Fatal("BeginUpdateDrain returned false while daemon was open")
	}
	// Active operations must remain running under a soft drain fence.
	if got := d.ActiveOperationCount(); got != 1 {
		t.Fatalf("ActiveOperationCount during soft drain = %d, want 1", got)
	}

	// New starts during soft drain are rejected as retryable EXECUTION_NOT_ADMITTED.
	if err := d.handleOperationStart(t.Context(), stream, lateStart); err != nil {
		t.Fatalf("handleOperationStart during soft drain returned error: %v", err)
	}

	// Immediate heartbeat notifies Gateway of draining=true without waiting 60s.
	awaitHeartbeatDraining := func(want bool) {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			for _, event := range stream.snapshotEvents() {
				if event.Type != protocol.EventRunnerHeartbeat {
					continue
				}
				var payload struct {
					Draining *bool `json:"draining"`
				}
				if err := json.Unmarshal(event.Payload, &payload); err == nil && payload.Draining != nil && *payload.Draining == want {
					return
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for runner.heartbeat with draining=%v", want)
	}
	awaitHeartbeatDraining(true)

	// Lifting the drain fence reopens admissions and pushes draining=false.
	if !d.EndUpdateDrain() {
		t.Fatal("EndUpdateDrain returned false while draining")
	}
	awaitHeartbeatDraining(false)

	// InterruptForUpdate cancels active operations with update_install without closing the Daemon.
	intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancelInt()
	d.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)
	if got := d.ActiveOperationCount(); got != 0 {
		t.Fatalf("ActiveOperationCount after InterruptForUpdate = %d, want 0", got)
	}
	if !d.IsDraining() {
		t.Fatal("expected daemon to remain draining after InterruptForUpdate")
	}
	// Because InterruptForUpdate does not mark the Daemon closing, EndUpdateDrain can still reopen it (e.g. on rollback).
	if !d.EndUpdateDrain() {
		t.Fatal("EndUpdateDrain after InterruptForUpdate returned false; daemon should remain reusable on rollback")
	}

	cancelRun()
	<-runDone

	var sawUpdateCancel bool
	for _, event := range stream.snapshotEvents() {
		if event.OperationID == activeStart.OperationID && event.Type == protocol.EventOperationCancelled {
			var payload struct {
				Reason string `json:"reason"`
			}
			if err := json.Unmarshal(event.Payload, &payload); err == nil && payload.Reason == UpdateInstallShutdownReason {
				sawUpdateCancel = true
			}
		}
	}
	if !sawUpdateCancel {
		t.Fatalf("expected operation.cancelled with reason=%q after InterruptForUpdate", UpdateInstallShutdownReason)
	}
}

func TestBeginUpdateDrainWithSnapshotReturnsAtomicLiveCountsUnderAdmissionLock(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	activeStart := daemonOperationStart("operation-snap-1", "agent-1")
	stream := &ackingDrainStream{
		start:  activeStart,
		recvCh: make(chan protocol.Command, 4),
	}
	stream.recvCh <- protocol.Command{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1}
	stream.recvCh <- activeStart
	started := make(chan struct{})

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      drainTestControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return cancellableDrainBackend{started: started}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	runCtx, cancelRun := context.WithCancel(t.Context())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.runConnection(runCtx, device)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("Operation did not start its Provider")
	}
	awaitOperationStarted(t, d)

	// Add a synthetic in-flight model invocation alongside the running operation.
	d.modelInvokeMu.Lock()
	d.modelInvokes["invoke-1"] = &modelInvoke{}
	d.modelInvokeMu.Unlock()

	snap := d.BeginUpdateDrainWithSnapshot(UpdateInstallShutdownReason)
	if !snap.Draining {
		t.Fatal("expected snapshot Draining=true")
	}
	if snap.ActiveOperations < 1 {
		t.Fatalf("snapshot ActiveOperations = %d, want >= 1", snap.ActiveOperations)
	}
	if snap.ActiveModelInvokes != 1 {
		t.Fatalf("snapshot ActiveModelInvokes = %d, want 1", snap.ActiveModelInvokes)
	}
	if !d.IsDraining() {
		t.Fatal("expected daemon IsDraining=true after BeginUpdateDrainWithSnapshot")
	}

	// Clean up and verify EndUpdateDrain reopens and subsequent snapshot reports (0, 0).
	d.modelInvokeMu.Lock()
	delete(d.modelInvokes, "invoke-1")
	d.modelInvokeMu.Unlock()
	intCtx, cancelInt := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancelInt()
	d.InterruptForUpdate(intCtx, UpdateInstallShutdownReason)
	if !d.EndUpdateDrain() {
		t.Fatal("expected EndUpdateDrain=true")
	}
	idleSnap := d.BeginUpdateDrainWithSnapshot(UpdateInstallShutdownReason)
	if idleSnap.ActiveOperations != 0 || idleSnap.ActiveModelInvokes != 0 || !idleSnap.Draining {
		t.Fatalf("idle snapshot = %+v, want Draining=true and zero counts", idleSnap)
	}

	cancelRun()
	<-runDone
}
