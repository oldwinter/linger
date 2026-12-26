package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestConflictingReconnectPreservesRunningOperation(t *testing.T) {
	t.Parallel()
	ledger := NewMemoryLedger()
	release := make(chan struct{})
	starts := 0
	d, err := newTestDaemon(t, Options{ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: &fakeStream{}}, IdentityStore: fakeStore{}, Ledger: ledger, OperationResolver: fakeOperationResolver{},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			starts++
			return heldBackend{release: release}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	var releaseOnce sync.Once
	finish := func() { releaseOnce.Do(func() { close(release) }); d.WaitForOperations() }
	defer finish()
	stream := &fakeStream{}
	d.operationStream = stream
	command := daemonOperationStart("operation-reconnect", "agent-1")
	if err := d.handleOperationStart(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	conflict := command
	conflict.Payload = json.RawMessage(`{"kind":"run.start","runtime":{"type":"codex"},"input":{"type":"text","text":"changed"}}`)
	if err := d.handleOperationStart(context.Background(), stream, conflict); err != nil {
		t.Fatal(err)
	}
	retained, err := ledger.Begin(context.Background(), operationIdentity(command))
	if err != nil || retained.Disposition != BeginRunning {
		t.Fatalf("conflicting replay changed running ledger: %+v %v", retained, err)
	}
	if err := d.handleOperationStart(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	awaitOperationStarted(t, d)
	if starts != 1 || d.ActiveOperationCount() != 1 {
		t.Fatalf("starts=%d active=%d", starts, d.ActiveOperationCount())
	}
	for _, event := range stream.snapshotEvents() {
		if event.Type == protocol.EventOperationFailed {
			t.Fatal("conflict failed original operation")
		}
	}
	finish()
	if d.ActiveOperationCount() != 0 {
		t.Fatal("completed execution retained its slot")
	}
	if err := d.handleOperationStart(context.Background(), stream, daemonOperationStart("operation-next", "agent-1")); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()
	if starts != 2 {
		t.Fatalf("next operation was blocked: starts=%d", starts)
	}
}

func TestDebugInspectionFailureDoesNotDisconnect(t *testing.T) {
	t.Parallel()
	{
		{
			device, err := transport.GenerateIdentity()
			if err != nil {
				t.Fatal(err)
			}
			command := daemonAgentRunnerCommand(protocol.CommandDebugInspect, 1)
			command.ViewDigest = strings.Repeat("c", 64)
			command.Payload = mustJSON(map[string]any{"request": map[string]any{"runtime": map[string]string{"type": "codex"}, "session": map[string]string{"threadId": "thread-1"}}})
			stream := &fakeStream{commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 1}, command, {Type: "runner.reconciled", RunnerID: "computer-1", ConnectionEpoch: 1}}}
			d, err := newTestDaemon(t, Options{ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{value: device}, OperationResolver: fakeOperationResolver{}})
			if err != nil {
				t.Fatal(err)
			}
			_ = d.runConnection(context.Background(), device)
			if !d.Reconciled() {
				t.Fatal("inspection failure disconnected before next command")
			}
			var found bool
			for _, event := range stream.snapshotEvents() {
				if event.Type == protocol.EventDebugInspected {
					found = true
					var result map[string]any
					if err := json.Unmarshal(event.Payload, &result); err != nil {
						t.Fatal(err)
					}
					if result["status"] != "unavailable" || event.ViewDigest != strings.Repeat("c", 64) {
						t.Fatalf("wrong failed inspection: %+v", event)
					}
				}
			}
			if !found {
				t.Fatal("missing unavailable inspection response")
			}
		}
	}
}

type blockingLiveBrowserTools struct {
	started chan struct{}
	ctxErr  chan error
}

func (b *blockingLiveBrowserTools) Bind(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}

func (b *blockingLiveBrowserTools) BindUI(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
	return nil
}

func (b *blockingLiveBrowserTools) CallLiveBrowser(ctx context.Context, _, _, _, _, _ string, _ json.RawMessage) (json.RawMessage, error) {
	select {
	case b.started <- struct{}{}:
	default:
	}
	<-ctx.Done()
	select {
	case b.ctxErr <- ctx.Err():
	default:
	}
	return nil, ctx.Err()
}

type readyAssignmentStore struct {
	records []assignment.Record
}

func (s readyAssignmentStore) Apply(context.Context, assignment.Command, int) (assignment.Record, error) {
	return assignment.Record{}, nil
}

func (s readyAssignmentStore) List(context.Context) ([]assignment.Record, error) {
	return s.records, nil
}

// Regression test for DN-04: when the Gateway stream disconnects while a long
// CommandComputerToolCall (DeadlineMS=60000) is blocked in a dispatch worker,
// runConnection must cancel the worker's context immediately and reconnect in
// well under 1s instead of blocking up to 2 minutes in dispatch.waitWorkers().
func TestDisconnectCancelsBlockedComputerToolAndReconnectsImmediately(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	dropFirst := make(chan struct{})
	holdSecond := make(chan struct{})
	reconnected := make(chan struct{}, 1)
	browserTools := &blockingLiveBrowserTools{
		started: make(chan struct{}, 1),
		ctxErr:  make(chan error, 1),
	}

	toolCommand := protocol.Command{
		Type:            protocol.CommandComputerToolCall,
		ProtocolVersion: protocol.Version,
		CommandID:       "tool-cmd-1",
		RunnerID:        "computer-1",
		ConnectionEpoch: 1,
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		AgentID:         "agent-1",
		Payload: mustJSON(map[string]any{
			"tool_session_id": "session-1",
			"server":          "browser",
			"tool_name":       "open",
			"arguments":       map[string]any{"url": "https://example.com"},
			"deadline_ms":     60000,
		}),
	}
	firstStream := &fakeStream{
		commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 1},
			toolCommand,
		},
		wait:       dropFirst,
		receiveErr: io.EOF,
		idle:       func() bool { return true },
	}
	secondStream := &fakeStream{
		commands: []protocol.Command{
			{Type: protocol.CommandRunnerWelcome, ConnectionEpoch: 2},
			{Type: protocol.CommandRunnerReconciled, RunnerID: "computer-1", ConnectionEpoch: 2},
		},
		wait:       holdSecond,
		receiveErr: io.EOF,
		idle:       func() bool { return true },
	}
	plane := &sequenceControlPlane{
		streams: []*fakeStream{firstStream, secondStream},
		onConnect: func(n int) {
			if n == 2 {
				select {
				case reconnected <- struct{}{}:
				default:
				}
			}
		},
	}

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      plane,
		IdentityStore:     fakeStore{value: device},
		OperationResolver: fakeOperationResolver{},
		LocalTools:        browserTools,
		Owners:            []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
		Assignments: readyAssignmentStore{
			records: []assignment.Record{{
				RunnerID: "computer-1",
				TenantID: "tenant-1",
				AgentID:  "agent-1",
				State:    "ready",
			}},
		},
		RetryDelay: func(int) time.Duration { return 5 * time.Millisecond },
	})
	if err != nil {
		t.Fatal(err)
	}

	runCtx, cancelRun := context.WithCancel(context.Background())
	defer cancelRun()
	runDone := make(chan error, 1)
	go func() {
		runDone <- d.Run(runCtx)
	}()

	select {
	case <-browserTools.started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for CommandComputerToolCall to enter CallLiveBrowser")
	}

	disconnectAt := time.Now()
	close(dropFirst)

	select {
	case callErr := <-browserTools.ctxErr:
		if !errors.Is(callErr, context.Canceled) {
			t.Fatalf("CallLiveBrowser ctx.Err() = %v, want context.Canceled", callErr)
		}
	case <-time.After(time.Second):
		t.Fatal("CallLiveBrowser context was not canceled within 1s of disconnect")
	}

	select {
	case <-reconnected:
		if elapsed := time.Since(disconnectAt); elapsed >= time.Second {
			t.Fatalf("reconnect took %v after disconnect, want < 1s", elapsed)
		}
	case <-time.After(time.Second):
		t.Fatal("daemon failed to return from runConnection and reconnect within 1s of disconnect")
	}

	cancelRun()
	close(holdSecond)
	select {
	case err := <-runDone:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatalf("Daemon.Run exited with unexpected error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Daemon.Run did not stop after cancellation")
	}
}
