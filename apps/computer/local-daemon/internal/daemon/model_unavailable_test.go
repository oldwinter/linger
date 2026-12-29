package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type modelOperationResolver struct {
	fakeOperationResolver
	pluginID string
}

func (r modelOperationResolver) Resolve(ctx context.Context, command protocol.Command, request json.RawMessage) (provider.OperationSpec, error) {
	spec, err := r.fakeOperationResolver.Resolve(ctx, command, request)
	spec.Model, spec.RequestedModel, spec.PluginID = "gpt-pro-only", "requested-name", r.pluginID
	return spec, err
}

// A Run whose Runtime reported the model unavailable reports its model, so
// the Computer stops offering it in the model picker.
func TestDaemonReportsAModelTheLoginRefused(t *testing.T) {
	t.Parallel()
	offeredTwo := 2
	for _, tc := range []struct {
		name    string
		plugin  string
		outcome native.Outcome
		want    []string
	}{
		{"refused", "", native.Outcome{Status: "failed", Error: "model refused", FailureCode: "model_unavailable"}, []string{"codex", "gpt-pro-only"}},
		{"model_not_offered_rejected_model", "", native.Outcome{Status: "failed", Error: "model not offered", FailureCode: "model_not_offered", ModelRejected: true, OfferedModelsCount: &offeredTwo}, []string{"codex", "gpt-pro-only"}},
		{"model_not_offered_effort_only", "", native.Outcome{Status: "failed", Error: "effort not offered", FailureCode: "model_not_offered", ModelRejected: false}, nil},
		{"transient_model_service_error_does_not_reject", "", native.Outcome{Status: "failed", Error: native.FormatAntigravityModelCatalogUnavailable("gpt-pro-only"), PublicDetail: native.FormatAntigravityModelCatalogUnavailable("gpt-pro-only"), FailureCode: "model_service_error", ModelRejected: false}, nil},
		{"refused by Codex", "", native.Outcome{Status: "failed", Error: "refused", Diagnostics: native.RuntimeFailureDiagnostics{Code: "modelNotFound"}}, []string{"codex", "gpt-pro-only"}},
		{"refused by a plugin", "alpha", native.Outcome{Status: "failed", Error: "model refused", FailureCode: "model_unavailable"}, []string{"codex", "requested-name"}},
		{"other failure", "", native.Outcome{Status: "failed", Error: "model refused", Diagnostics: native.RuntimeFailureDiagnostics{Code: "unauthorized"}}, nil},
		{"prose about the model", "", native.Outcome{Status: "failed", Error: "model_not_found: the model gpt-pro-only does not exist", Diagnostics: native.RuntimeFailureDiagnostics{Code: "other"}}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			device, err := transport.GenerateIdentity()
			if err != nil {
				t.Fatal(err)
			}
			messages := make(chan native.Event)
			results := make(chan native.Outcome, 1)
			close(messages)
			results <- tc.outcome
			close(results)
			payload := mustJSON(map[string]any{
				"kind": "run.start", "runtime": map[string]any{"type": "codex"},
				"input": map[string]any{"type": "text", "text": "hello"},
			})
			stream := &fakeStream{commands: []protocol.Command{
				{Type: "runner.welcome", ConnectionEpoch: 7},
				{Type: protocol.CommandRegistrationSnapshot, CommandID: "registration-snapshot-1", ConnectionEpoch: 7,
					Payload: mustJSON([]transport.RuntimeRegistration{{
						RegistrationID: "reg-1",
						Observation: transport.RegistrationObservation{
							TenantID: "tenant-1", OwnerActorID: "owner-1", ProviderType: "codex",
							Status: "online", Revision: 1, Capabilities: []string{"turn"},
						},
					}})},
				{Type: protocol.CommandOperationStart, CommandID: "cmd-123",
					ProtocolVersion: "1.2", TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
					AgentID: "agent-1", OperationID: "op-1", ConnectionEpoch: 7, Payload: payload,
					RunnerRevision: 1, Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "codex",
					ExecutionContextKey: "context-1", RuntimeInstanceID: "runtime-1", ContextViewRef: testContextViewRef,
				},
			}}
			var reported []string
			daemon, err := newTestDaemon(t, Options{
				ComputerID:        "computer-1",
				OperationResolver: modelOperationResolver{pluginID: tc.plugin},
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{value: device},
				Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
					return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
				}},
				OnModelUnavailable: func(runtimeType, modelID string) { reported = append(reported, runtimeType, modelID) },
			})
			if err != nil {
				t.Fatal(err)
			}
			daemon.daemonID = device.DaemonID
			if err := daemon.runConnection(context.Background(), device); !errors.Is(err, io.EOF) {
				t.Fatalf("Run() error = %v, want EOF from fake stream", err)
			}
			waitForEvents(t, stream, 4)
			events := stream.snapshotEvents()
			if events[len(events)-1].Type != protocol.EventOperationFailed {
				t.Fatalf("terminal = %s, want failed", events[len(events)-1].Type)
			}
			if len(reported) != len(tc.want) || (len(tc.want) > 0 && (reported[0] != tc.want[0] || reported[1] != tc.want[1])) {
				t.Fatalf("reported = %v, want %v", reported, tc.want)
			}
		})
	}
}

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestDaemonOperationFinishedLogsModelNotOfferedDiagnostics(t *testing.T) {
	var buf syncLogBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	offeredTwo := 2
	messages := make(chan native.Event)
	results := make(chan native.Outcome, 1)
	close(messages)
	results <- native.Outcome{
		Status:             "failed",
		Error:              `Antigravity model "gpt-pro-only" is not available for this account.`,
		PublicDetail:       `Antigravity model "gpt-pro-only" is not available for this account.`,
		FailureCode:        "model_not_offered",
		ModelRejected:      true,
		OfferedModelsCount: &offeredTwo,
		ExitConfirmed:      true,
	}
	close(results)
	payload := mustJSON(map[string]any{
		"kind": "run.start", "runtime": map[string]any{"type": "codex"},
		"input": map[string]any{"type": "text", "text": "hello"},
	})
	stream := &fakeStream{commands: []protocol.Command{
		{Type: "runner.welcome", ConnectionEpoch: 7},
		{Type: protocol.CommandRegistrationSnapshot, CommandID: "registration-snapshot-1", ConnectionEpoch: 7,
			Payload: mustJSON([]transport.RuntimeRegistration{{
				RegistrationID: "reg-1",
				Observation: transport.RegistrationObservation{
					TenantID: "tenant-1", OwnerActorID: "owner-1", ProviderType: "codex",
					Status: "online", Revision: 1, Capabilities: []string{"turn"},
				},
			}})},
		{Type: protocol.CommandOperationStart, CommandID: "cmd-124",
			ProtocolVersion: "1.2", TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
			AgentID: "agent-1", OperationID: "op-2", ConnectionEpoch: 7, Payload: payload,
			RunnerRevision: 1, Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "codex",
			ExecutionContextKey: "context-1", RuntimeInstanceID: "runtime-1", ContextViewRef: testContextViewRef,
		},
	}}
	daemon, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		OperationResolver: modelOperationResolver{},
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	daemon.daemonID = device.DaemonID
	if err := daemon.runConnection(context.Background(), device); !errors.Is(err, io.EOF) {
		t.Fatalf("Run() error = %v, want EOF from fake stream", err)
	}
	waitForEvents(t, stream, 4)
	logged := buf.String()
	for _, want := range []string{
		"runner.operation.finished",
		"failure_code=model_not_offered",
		"requested_model=gpt-pro-only",
		"offered_models_count=2",
	} {
		if !strings.Contains(logged, want) {
			t.Fatalf("runner.operation.finished log missing %q:\n%s", want, logged)
		}
	}
}

func TestDaemonPinsRejectionSnapshotAtStartAndIgnoresLateRefusalAfterAccountSwitch(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	rejected := provider.NewRejectedModels(nil)
	var fpMu sync.Mutex
	currentFP := "fp-account-a"
	rejected.SetCheckedFingerprint("antigravity", func() (string, bool) {
		fpMu.Lock()
		defer fpMu.Unlock()
		return currentFP, false
	})

	started := make(chan struct{})
	release := make(chan struct{})
	messages := make(chan native.Event)
	results := make(chan native.Outcome, 1)
	close(messages)
	offeredOne := 1
	go func() {
		<-release
		results <- native.Outcome{
			Status:             "failed",
			Error:              "model not offered",
			FailureCode:        "model_not_offered",
			ModelRejected:      true,
			OfferedModelsCount: &offeredOne,
		}
		close(results)
	}()

	payload := mustJSON(map[string]any{
		"kind": "run.start", "runtime": map[string]any{"type": "antigravity"},
		"input": map[string]any{"type": "text", "text": "hello"},
	})
	stream := &fakeStream{commands: []protocol.Command{
		{Type: "runner.welcome", ConnectionEpoch: 7},
		{Type: protocol.CommandRegistrationSnapshot, CommandID: "registration-snapshot-1", ConnectionEpoch: 7,
			Payload: mustJSON([]transport.RuntimeRegistration{{
				RegistrationID: "reg-1",
				Observation: transport.RegistrationObservation{
					TenantID: "tenant-1", OwnerActorID: "owner-1", ProviderType: "antigravity",
					Status: "online", Revision: 1, Capabilities: []string{"turn"},
				},
			}})},
		{Type: protocol.CommandOperationStart, CommandID: "cmd-agy-1",
			ProtocolVersion: "1.2", TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
			AgentID: "agent-1", OperationID: "op-agy-1", ConnectionEpoch: 7, Payload: payload,
			RunnerRevision: 1, Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "antigravity",
			ExecutionContextKey: "context-1", RuntimeInstanceID: "runtime-1", ContextViewRef: testContextViewRef,
		},
	}}

	recorded := false
	daemon, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		Runtimes:          []string{"antigravity"},
		OperationResolver: modelOperationResolver{},
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			close(started)
			return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
		}},
		CaptureModelRejectionSnapshot: rejected.Snapshot,
		OnModelUnavailableWithSnapshot: func(runtimeType, modelID string, snap provider.RejectionSnapshot) {
			if rejected.RejectIfCurrent(runtimeType, modelID, snap) {
				recorded = true
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	daemon.daemonID = device.DaemonID

	runErrCh := make(chan error, 1)
	go func() {
		runErrCh <- daemon.runConnection(context.Background(), device)
	}()

	// Wait until Account A's operation has started (and pinned start-time fp-account-a).
	<-started
	// Switch credentials to Account B before Account A's late refusal finishes.
	fpMu.Lock()
	currentFP = "fp-account-b"
	fpMu.Unlock()
	rejected.InvalidateRuntime("antigravity")
	close(release)

	if err := <-runErrCh; !errors.Is(err, io.EOF) {
		t.Fatalf("Run() error = %v, want EOF", err)
	}
	waitForEvents(t, stream, 4)
	if recorded {
		t.Fatal("late Account A model refusal was recorded after switching to Account B")
	}
	filtered := rejected.Filter([]provider.RuntimeDiagnostic{{
		Type:   "antigravity",
		Status: "ready",
		Models: []provider.RuntimeModel{{ID: "gpt-pro-only"}},
	}})
	if len(filtered[0].Models) != 1 {
		t.Fatalf("Account B lost model due to stale Account A refusal: %+v", filtered[0].Models)
	}
}

type runtimeSpecificResolver struct{ fakeOperationResolver }

func (r runtimeSpecificResolver) Resolve(ctx context.Context, command protocol.Command, request json.RawMessage) (provider.OperationSpec, error) {
	spec, err := r.fakeOperationResolver.Resolve(ctx, command, request)
	spec.Provider = command.RuntimeType
	spec.Model = "default"
	return spec, err
}

func TestOperationStartSlowAntigravityRejectionSnapshotDoesNotBlockCodexAdmission(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	agySnapEntered := make(chan struct{})
	releaseAgySnap := make(chan struct{})
	var agySnapOnce sync.Once

	stream := &fakeStream{}
	daemon, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		Runtimes:          []string{"antigravity", "codex"},
		OperationResolver: runtimeSpecificResolver{},
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			messages := make(chan native.Event)
			results := make(chan native.Outcome, 1)
			close(messages)
			results <- native.Outcome{Status: "completed", Output: "ok"}
			close(results)
			return fakeBackend{session: &native.Run{Events: messages, Outcome: results}}, nil
		}},
		CaptureModelRejectionSnapshot: func(runtimeType string) provider.RejectionSnapshot {
			if runtimeType == "antigravity" {
				agySnapOnce.Do(func() { close(agySnapEntered) })
				<-releaseAgySnap
			}
			return provider.RejectionSnapshot{Fingerprint: "fp-" + runtimeType}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	daemon.daemonID = device.DaemonID
	daemon.recordWelcomedEpoch(7)

	agyPayload := mustJSON(map[string]any{
		"kind": "run.start", "runtime": map[string]any{"type": "antigravity"},
		"input": map[string]any{"type": "text", "text": "hello-agy"},
	})
	codexPayload := mustJSON(map[string]any{
		"kind": "run.start", "runtime": map[string]any{"type": "codex"},
		"input": map[string]any{"type": "text", "text": "hello-codex"},
	})

	// 1. Start Antigravity operation: handleOperationStart MUST return immediately
	// without holding admissionMu while CaptureModelRejectionSnapshot("antigravity")
	// blocks asynchronously in the execution goroutine.
	if err := daemon.handleOperationStart(context.Background(), stream, protocol.Command{
		Type: protocol.CommandOperationStart, CommandID: "cmd-agy",
		ProtocolVersion: "2", TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
		AgentID: "agent-agy", OperationID: "op-agy", ConnectionEpoch: 7, Payload: agyPayload,
		RunnerRevision: 1, Generation: 1, ExecutionLeaseID: "lease-agy", WorkspaceGrantID: "grant-1", RuntimeType: "antigravity",
		ExecutionContextKey: "ctx-agy", RuntimeInstanceID: "rt-agy", ContextViewRef: testContextViewRef,
	}); err != nil {
		t.Fatalf("handleOperationStart(antigravity): %v", err)
	}

	select {
	case <-agySnapEntered:
	case <-time.After(2 * time.Second):
		close(releaseAgySnap)
		t.Fatal("timed out waiting for Antigravity rejection snapshot goroutine to start")
	}

	// 2. While Antigravity is still blocked inside CaptureModelRejectionSnapshot,
	// Codex admission MUST complete immediately without waiting on admissionMu.
	codexDone := make(chan error, 1)
	go func() {
		codexDone <- daemon.handleOperationStart(context.Background(), stream, protocol.Command{
			Type: protocol.CommandOperationStart, CommandID: "cmd-codex",
			ProtocolVersion: "2", TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-2", AssignmentRevision: 1,
			AgentID: "agent-codex", OperationID: "op-codex", ConnectionEpoch: 7, Payload: codexPayload,
			RunnerRevision: 1, Generation: 1, ExecutionLeaseID: "lease-codex", WorkspaceGrantID: "grant-1", RuntimeType: "codex",
			ExecutionContextKey: "ctx-codex", RuntimeInstanceID: "rt-codex", ContextViewRef: testContextViewRef,
		})
	}()

	select {
	case codexErr := <-codexDone:
		if codexErr != nil {
			close(releaseAgySnap)
			t.Fatalf("handleOperationStart(codex): %v", codexErr)
		}
	case <-time.After(1 * time.Second):
		close(releaseAgySnap)
		t.Fatal("Codex operation admission blocked on slow Antigravity rejection snapshot")
	}

	close(releaseAgySnap)
	daemon.WaitForOperations()
}
