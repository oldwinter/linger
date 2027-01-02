package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	hosttelemetry "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

// providerPrepareBackend records provider executions. A SessionOnly execution
// may block until release, so tests can hold a prepare in flight.
type providerPrepareBackend struct {
	mu       sync.Mutex
	options  []native.RunSpec
	started  chan struct{}
	once     sync.Once
	release  chan struct{}
	failWith error
}

type multiRuntimePrepareResolver struct {
	specs map[string]provider.OperationSpec
}

func (r multiRuntimePrepareResolver) Resolve(_ context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	spec, ok := r.specs[command.RuntimeType]
	if !ok {
		return provider.OperationSpec{}, errors.New("unexpected runtime " + command.RuntimeType)
	}
	return spec, nil
}

func (b *providerPrepareBackend) Start(ctx context.Context, _ string, options native.RunSpec) (*native.Run, error) {
	b.mu.Lock()
	b.options = append(b.options, options)
	b.mu.Unlock()
	if options.PrepareOnly && b.started != nil {
		b.once.Do(func() { close(b.started) })
	}
	if options.PrepareOnly && b.release != nil {
		select {
		case <-b.release:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if options.PrepareOnly && b.failWith != nil {
		return nil, b.failWith
	}
	messages := make(chan native.Event)
	close(messages)
	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", SessionID: "thread-1"}
	close(results)
	return &native.Run{Events: messages, Outcome: results}, nil
}

func (b *providerPrepareBackend) executions() []native.RunSpec {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]native.RunSpec(nil), b.options...)
}

// blankRoomResolver resolves the spec of a Context that has no retained session yet.
type blankRoomResolver struct {
	provider   string
	executable string
}

func (r blankRoomResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		OperationKind: "run.start", Provider: r.provider, ExecutablePath: r.executable,
		WorkingDirectory: "/tmp", CodexVersion: "0.155.1",
	}, nil
}

func providerPrepareFixture(t *testing.T, backend *providerPrepareBackend) (*Daemon, *fakeStream) {
	t.Helper()
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return backend, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.touchParkedResident = func(string, string) bool { return false }
	return d, stream
}

func providerPrepareCommand(prepareID string) protocol.Command {
	command := prepareCommand("provider-prepare")
	command.Type = protocol.CommandProviderPrepare
	command.CommandID = "command-" + prepareID
	command.OperationID, command.OperationKind = "", ""
	command.ExecutionLeaseID, command.Generation = "", 0
	command.Payload = mustJSON(map[string]any{
		"prepare_id": prepareID,
		"runtime":    map[string]any{"type": "codex"},
		"session":    map[string]any{"threadId": "thread-1"},
	})
	return command
}

func providerPreparedEvents(stream *fakeStream) []map[string]any {
	stream.mu.Lock()
	defer stream.mu.Unlock()
	var result []map[string]any
	for _, event := range stream.events {
		if event.Type != protocol.EventProviderPrepared {
			continue
		}
		var payload map[string]any
		_ = json.Unmarshal(event.Payload, &payload)
		result = append(result, payload)
	}
	return result
}

func waitForProviderPrepared(t *testing.T, stream *fakeStream, prepareID string) map[string]any {
	t.Helper()
	watchdog := time.After(5 * time.Second)
	for {
		for _, payload := range providerPreparedEvents(stream) {
			if payload["prepare_id"] == prepareID {
				return payload
			}
		}
		select {
		case <-watchdog:
			t.Fatalf("no provider.prepared for %s", prepareID)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

func TestProviderPrepareUnsupportedRuntimeIsNotEligibleWithoutSpawn(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	command := providerPrepareCommand("prepare-unknown")
	command.RuntimeType = "unknown"
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-unknown")
	if payload["outcome"] != "not_eligible" || payload["reason"] == nil {
		t.Fatalf("payload=%v, want not_eligible with a reason", payload)
	}
	if got := len(backend.executions()); got != 0 {
		t.Fatalf("provider executions=%d, want none", got)
	}
}

func TestProviderPrepareAntigravityBlankRoomAndNotEligible(t *testing.T) {
	t.Parallel()
	t.Run("blank_room_succeeds", func(t *testing.T) {
		backend := &providerPrepareBackend{}
		d, stream := providerPrepareFixture(t, backend)
		d.operationResolver = blankRoomResolver{provider: "antigravity", executable: "/bin/agy"}
		command := providerPrepareCommand("prepare-agy-blank")
		command.RuntimeType = "antigravity"
		command.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-agy-blank",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-agy-blank"); payload["outcome"] == "not_eligible" || payload["outcome"] == "failed" {
			t.Fatalf("payload=%v, want ready or already_ready", payload)
		}
		executions := backend.executions()
		if len(executions) != 1 || !executions[0].PrepareOnly || executions[0].ResumeID != "" {
			t.Fatalf("provider executions=%+v, want one blank-room Antigravity prepare", executions)
		}
	})

	t.Run("legacy_not_eligible", func(t *testing.T) {
		backend := &providerPrepareBackend{failWith: native.ErrProviderPrepareNotEligible}
		d, stream := providerPrepareFixture(t, backend)
		d.operationResolver = blankRoomResolver{provider: "antigravity", executable: "/bin/agy"}
		command := providerPrepareCommand("prepare-agy-legacy")
		command.RuntimeType = "antigravity"
		command.Payload = mustJSON(map[string]any{
			"prepare_id": "prepare-agy-legacy",
			"runtime":    map[string]any{"type": "antigravity"},
			"session":    map[string]any{"threadId": ""},
		})
		if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
			t.Fatal(err)
		}
		if payload := waitForProviderPrepared(t, stream, "prepare-agy-legacy"); payload["outcome"] != "not_eligible" {
			t.Fatalf("payload=%v, want not_eligible", payload)
		}
	})
}

func TestProviderPrepareWithoutThreadStartsTheCodexContextsFirstThread(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.operationResolver = blankRoomResolver{provider: "codex", executable: "/bin/codex"}
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-first-run")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, stream, "prepare-first-run"); payload["outcome"] == "not_eligible" {
		t.Fatalf("payload=%v, want a prepare", payload)
	}
	executions := backend.executions()
	if len(executions) != 1 || !executions[0].PrepareOnly || executions[0].ResumeID != "" {
		t.Fatalf("provider executions=%+v, want one prepare without a thread", executions)
	}
}

func TestProviderPrepareDrainingOrStoppedAgentIsNotEligibleWithoutSpawn(t *testing.T) {
	t.Parallel()
	for name, setup := range map[string]func(*Daemon){
		"draining":        func(d *Daemon) { d.draining = true },
		"locally stopped": func(d *Daemon) { d.locallyStopped["agent-1"] = true },
	} {
		t.Run(name, func(t *testing.T) {
			backend := &providerPrepareBackend{}
			d, stream := providerPrepareFixture(t, backend)
			setup(d)
			if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-"+name)); err != nil {
				t.Fatal(err)
			}
			if payload := waitForProviderPrepared(t, stream, "prepare-"+name); payload["outcome"] != "not_eligible" {
				t.Fatalf("payload=%v, want not_eligible", payload)
			}
			if got := len(backend.executions()); got != 0 {
				t.Fatalf("provider executions=%d, want none", got)
			}
		})
	}
}

func TestProviderPrepareUnderHostMemoryPressure(t *testing.T) {
	t.Parallel()
	for _, pressure := range []string{"warning", "critical", " elevated "} {
		t.Run(pressure, func(t *testing.T) {
			backend := &prepareBackend{}
			d, stream, operation := prepareDaemonFixture(t, backend, true)
			d.lastHostMemoryPressure.Store(pressure)
			for _, id := range []string{"presence-1", "presence-2"} {
				if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand(id)); err != nil {
					t.Fatal(err)
				}
				receipt := waitForProviderPrepared(t, stream, id)
				if receipt["outcome"] != "not_eligible" || receipt["duration_ms"] != float64(0) ||
					receipt["reason"] != "Skipped speculative provider prewarm under host memory pressure" {
					t.Fatalf("unexpected pressure receipt: %v", receipt)
				}
			}
			d.WaitForOperations()
			if got := len(backend.snapshot()); got != 0 {
				t.Fatalf("provider executions=%d, want no speculative starts", got)
			}

			if err := d.handleOperationStart(t.Context(), stream, startFromPrepare(operation)); err != nil {
				t.Fatal(err)
			}
			d.WaitForOperations()
			if got := backend.snapshot(); len(got) != 1 || got[0].PrepareOnly {
				t.Fatalf("provider executions=%d, want one on-demand start", len(got))
			}
		})
	}
}

func TestProviderPrepareResumesAfterHostMemoryPressureClears(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.lastHostMemoryPressure.Store("critical")
	if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand("skipped")); err != nil {
		t.Fatal(err)
	}
	if got := waitForProviderPrepared(t, stream, "skipped")["outcome"]; got != "not_eligible" {
		t.Fatalf("prepare outcome under pressure=%v", got)
	}
	d.lastHostMemoryPressure.Store("normal")
	if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand("allowed")); err != nil {
		t.Fatal(err)
	}
	d.WaitForOperations()
	if got := backend.executions(); len(got) != 1 || !got[0].PrepareOnly {
		t.Fatalf("provider executions=%d, want one prepare after recovery", len(got))
	}
	if got := waitForProviderPrepared(t, stream, "allowed")["outcome"]; got != "ready" && got != "already_ready" {
		t.Fatalf("prepare outcome after recovery=%v", got)
	}
}

func TestProviderPrepareSingleFlightAnswersSecondPrepareAlreadyReady(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-a")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-b")); err != nil {
		t.Fatal(err)
	}
	if payload := waitForProviderPrepared(t, stream, "prepare-b"); payload["outcome"] != "already_ready" {
		t.Fatalf("second concurrent prepare payload=%v, want already_ready", payload)
	}
	// The same id while it is still in flight gets no second receipt; its own
	// prepare answers it.
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-a")); err != nil {
		t.Fatal(err)
	}
	close(backend.release)
	d.WaitForOperations()
	if got := len(backend.executions()); got != 1 {
		t.Fatalf("provider executions=%d, want one for the Context", got)
	}
	if got := len(providerPreparedEvents(stream)); got != 2 {
		t.Fatalf("receipts=%v, want one per distinct prepare id", providerPreparedEvents(stream))
	}
}

func TestProviderPrepareStopsForAgentStopAndDrain(t *testing.T) {
	t.Parallel()
	for name, stop := range map[string]func(*Daemon){
		"agent stop": func(d *Daemon) {
			d.cancelProviderPrepares(providerPrepareForAgent("agent-1"), "agent_runner_stop")
		},
		"drain":           func(d *Daemon) { d.Drain() },
		"connection loss": func(d *Daemon) { d.cancelProviderPrepares(providerPrepareAll, "connection_lost") },
	} {
		t.Run(name, func(t *testing.T) {
			backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
			d, stream := providerPrepareFixture(t, backend)
			if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-"+name)); err != nil {
				t.Fatal(err)
			}
			<-backend.started
			stop(d)
			if payload := waitForProviderPrepared(t, stream, "prepare-"+name); payload["outcome"] != "canceled" {
				t.Fatalf("payload=%v, want canceled", payload)
			}
			d.WaitForOperations()
			d.providerPrepareMu.Lock()
			remaining := len(d.providerPrepares)
			d.providerPrepareMu.Unlock()
			if remaining != 0 {
				t.Fatalf("%s left %d prepare entries", name, remaining)
			}
		})
	}
}

func TestProviderPrepareStartJoinWaitsForInFlightPrepare(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-join")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	joined := make(chan struct{})
	go func() {
		d.joinProviderPrepare(context.Background(), protocol.Command{ExecutionContextKey: "context-1", OperationID: "operation-1"})
		close(joined)
	}()
	select {
	case <-joined:
		t.Fatal("start joined before the in-flight prepare finished")
	case <-time.After(50 * time.Millisecond):
	}
	close(backend.release)
	select {
	case <-joined:
	case <-time.After(5 * time.Second):
		t.Fatal("start did not resume after the prepare finished")
	}
}

func TestProviderPrepareFailureNeverFailsJoinedStart(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{}), failWith: errors.New("resume failed")}
	d, stream := providerPrepareFixture(t, backend)
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-fail")); err != nil {
		t.Fatal(err)
	}
	<-backend.started
	close(backend.release)
	d.joinProviderPrepare(context.Background(), protocol.Command{ExecutionContextKey: "context-1", OperationID: "operation-1"})
	if payload := waitForProviderPrepared(t, stream, "prepare-fail"); payload["outcome"] != "failed" {
		t.Fatalf("payload=%v, want failed", payload)
	}
	d.providerPrepareMu.Lock()
	remaining := len(d.providerPrepares)
	d.providerPrepareMu.Unlock()
	if remaining != 0 {
		t.Fatalf("failed prepare left %d entries", remaining)
	}
}

// A joined start must not hold the connection receive loop: while its prepare
// is still in flight, the loop has to keep handling frames for other work.
func TestProviderPrepareJoinedStartDoesNotBlockReceiveLoop(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	if _, err := d.assignments.Apply(t.Context(), assignment.Command{
		Type: protocol.CommandAgentRunnerEnsure, CommandID: "fixture-assignment", RunnerID: "computer-1",
		TenantID: "tenant-1", AgentID: "agent-1", RegistrationID: "registration-1", AssignmentRevision: 1,
		RunnerRevision: 3, WorkspaceGrantID: "grant-1", Runtime: json.RawMessage(`{"type":"codex"}`),
	}, 1); err != nil {
		t.Fatal(err)
	}
	d.openMCPProxies = func(context.Context, json.RawMessage, mcpproxy.OperationIdentity) (*mcpproxy.Set, error) {
		return &mcpproxy.Set{}, nil
	}
	if err := d.handleProviderPrepare(context.Background(), stream, providerPrepareCommand("prepare-loop")); err != nil {
		t.Fatal(err)
	}
	<-backend.started

	start := startFromPrepare(prepareCommand("operation-loop"))
	start.ExecutionContextKey = "context-1"
	startReturned := make(chan error, 1)
	go func() { startReturned <- d.handleOperationStart(context.Background(), stream, start) }()
	select {
	case err := <-startReturned:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("operation.start blocked the receive loop while its prepare was in flight")
	}

	// Another Operation's cancel is still handled on the same loop.
	other := prepareCommand("operation-other")
	cancelled := make(chan error, 1)
	go func() { cancelled <- d.handleOperationCancel(other) }()
	select {
	case err := <-cancelled:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("operation.cancel was blocked behind the joined start")
	}

	close(backend.release)
	d.WaitForOperations()
	if got := backend.executions(); len(got) != 2 || !got[0].PrepareOnly || got[1].PrepareOnly {
		t.Fatalf("executions=%d, want one prepare then one start", len(got))
	}
}

type piPrepareResolver struct {
	model string
}

func (r piPrepareResolver) Resolve(_ context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{
		OperationKind:           "run.start",
		Provider:                "pi",
		ExecutablePath:          "/bin/pi",
		Model:                   r.model,
		TenantID:                command.TenantID,
		OwnerActorID:            "owner-1",
		AgentID:                 command.AgentID,
		ScopeID:                 command.ExecutionContextKey,
		CreateProviderSessionID: "pi-session-1",
		WorkingDirectory:        "/tmp",
	}, nil
}

func TestProviderPrepareSkipsStandbyLocalPiModelWithoutSpawning(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.operationResolver = piPrepareResolver{model: localRunModel}
	d.localModels = &fakeLocalModels{standby: map[string]bool{localRunModel: true}}

	command := providerPrepareCommand("prepare-standby-pi")
	command.RuntimeType = "pi"
	command.Payload = mustJSON(map[string]any{
		"prepare_id": "prepare-standby-pi",
		"runtime":    map[string]any{"type": "pi", "model": localRunModel},
	})
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-standby-pi")
	if payload["outcome"] != "not_eligible" || payload["reason"] != "Local model is on standby" {
		t.Fatalf("payload=%v, want not_eligible with standby reason", payload)
	}
	if got := len(backend.executions()); got != 0 {
		t.Fatalf("provider executions=%d, want none", got)
	}
}

func TestProviderPrepareAppliesLocalModelPiProfile(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	stream := &fakeStream{}
	var seenProfile native.Profile
	d, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
		OperationResolver: piPrepareResolver{model: localRunModel},
		Executor: provider.Executor{
			RuntimeHomeRoot: t.TempDir(),
			TempBase:        t.TempDir(),
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				seenProfile = profile
				return backend, nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	managedDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d.localModels = &fakeLocalModels{managedPiDir: managedDir}

	command := providerPrepareCommand("prepare-local-pi")
	command.RuntimeType = "pi"
	command.Payload = mustJSON(map[string]any{
		"prepare_id": "prepare-local-pi",
		"runtime":    map[string]any{"type": "pi", "model": localRunModel},
	})
	if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
		t.Fatal(err)
	}
	payload := waitForProviderPrepared(t, stream, "prepare-local-pi")
	if payload["outcome"] != "ready" && payload["outcome"] != "already_ready" {
		t.Fatalf("payload=%v, want ready or already_ready", payload)
	}
	execs := backend.executions()
	if len(execs) != 1 {
		t.Fatalf("provider executions=%d, want 1", len(execs))
	}
	const wantModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"
	if execs[0].Model != wantModel {
		t.Fatalf("prepare Model = %q, want normalized %q", execs[0].Model, wantModel)
	}
	if seenProfile.Env["PI_CODING_AGENT_DIR"] != managedDir {
		t.Fatalf("prepare PI_CODING_AGENT_DIR = %q, want %q", seenProfile.Env["PI_CODING_AGENT_DIR"], managedDir)
	}
	if _, ok := seenProfile.Env[native.PiPrefillProgressEnvKey]; ok {
		t.Fatalf("prepare unexpectedly set %s without PolyStrata/activityProgress", native.PiPrefillProgressEnvKey)
	}
}

func TestProviderPrepareUsesKitOptionsMatchingRunStart(t *testing.T) {
	t.Parallel()
	managedDir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const wantModel = "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B-Q4_K_M"

	const progress = `{"header":"X-Fixture-Progress","value":"1","event":"fixture_progress"}`
	cases := []struct {
		name             string
		engine           string
		activityProgress bool
		descriptor       string
		wantPrefillEnv   string
	}{
		{
			name:             "polystrata with activity_progress injects env",
			engine:           "polystrata",
			activityProgress: true,
			descriptor:       progress,
			wantPrefillEnv:   progress,
		},
		{
			name:             "descriptor without activity_progress omits env",
			descriptor:       progress,
			engine:           "polystrata",
			activityProgress: false,
			wantPrefillEnv:   "",
		},
		{
			name:             "engine family alone does not authorize progress",
			engine:           "polystrata",
			activityProgress: true,
			wantPrefillEnv:   "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			backend := &providerPrepareBackend{}
			stream := &fakeStream{}
			var seenProfile native.Profile
			d, err := newTestDaemon(t, Options{
				ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream}, IdentityStore: fakeStore{},
				OperationResolver: piPrepareResolver{model: localRunModel},
				Executor: provider.Executor{
					RuntimeHomeRoot: t.TempDir(),
					TempBase:        t.TempDir(),
					NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
						seenProfile = profile
						return backend, nil
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.activityProgress.Store(tc.activityProgress)
			d.localModels = &fakeLocalModels{
				managedPiDir: managedDir,
				engines:      map[string]string{wantModel: tc.engine},
				progress:     map[string]string{wantModel: tc.descriptor},
				piSpecs:      map[string]localmodels.DirectPiModelSpec{wantModel: {PiModel: wantModel, Adapter: &kitpolicy.Adapter{UIBudgetField: "fixture_budget"}}},
			}

			command := providerPrepareCommand("prepare-local-pi-" + tc.engine)
			command.RuntimeType = "pi"
			command.Payload = mustJSON(map[string]any{
				"prepare_id": "prepare-local-pi-" + tc.engine,
				"runtime":    map[string]any{"type": "pi", "model": localRunModel},
			})
			if err := d.handleProviderPrepare(context.Background(), stream, command); err != nil {
				t.Fatal(err)
			}
			payload := waitForProviderPrepared(t, stream, "prepare-local-pi-"+tc.engine)
			if payload["outcome"] != "ready" && payload["outcome"] != "already_ready" {
				t.Fatalf("payload=%v, want ready or already_ready", payload)
			}
			var option struct{ Model, Field string }
			if err := json.Unmarshal([]byte(seenProfile.Env[native.PiUIBudgetEnvKey]), &option); err != nil || option.Model != wantModel || option.Field != "fixture_budget" {
				t.Fatalf("missing or incorrect Kit budget, got %+v, err %v", option, err)
			}
			got := seenProfile.Env[native.PiPrefillProgressEnvKey]
			if got != tc.wantPrefillEnv {
				t.Fatalf("prepare %s = %q, want %q", native.PiPrefillProgressEnvKey, got, tc.wantPrefillEnv)
			}
		})
	}
}

func TestProviderPrepareColdStartHostMemoryPressureBlocksPrewarm(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.sampleHostMemory = func() hosttelemetry.HostMemorySnapshot {
		return hosttelemetry.HostMemorySnapshot{HasPressure: true, NativePressure: true, Pressure: "critical"}
	}

	if got := d.CurrentHostMemoryPressure(); got != "critical" {
		t.Fatalf("cold-start CurrentHostMemoryPressure() = %q, want critical", got)
	}
	if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand("cold-start-critical")); err != nil {
		t.Fatal(err)
	}
	receipt := waitForProviderPrepared(t, stream, "cold-start-critical")
	if receipt["outcome"] != "not_eligible" {
		t.Fatalf("cold-start pressure receipt = %v, want not_eligible", receipt)
	}
	d.WaitForOperations()
	if got := len(backend.executions()); got != 0 {
		t.Fatalf("provider executions = %d, want 0 under cold-start critical pressure", got)
	}
}

func TestProviderPrepareAllowedOnWindowsWithHealthyRAMAndLargePagefile(t *testing.T) {
	prev := CurrentMemoryPressurePolicy()
	t.Cleanup(func() { SetMemoryPressurePolicy(prev) })
	SetMemoryPressurePolicy(DefaultMemoryPressurePolicy())

	const gib int64 = 1 << 30
	backend := &providerPrepareBackend{}
	d, stream := providerPrepareFixture(t, backend)
	d.sampleHostMemory = func() hosttelemetry.HostMemorySnapshot {
		return hosttelemetry.HostMemorySnapshot{
			Platform:          "windows",
			RAMTotalBytes:     32 * gib,
			RAMAvailableBytes: (32 * gib * 40) / 100,
			SwapUsedBytes:     12 * gib,
			HasRAMTotal:       true,
			HasRAMAvailable:   true,
			HasSwap:           true,
		}
	}

	if got := d.CurrentHostMemoryPressure(); got != "normal" {
		t.Fatalf("windows healthy RAM + 12 GiB pagefile CurrentHostMemoryPressure() = %q, want normal", got)
	}
	if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand("win-healthy-pagefile")); err != nil {
		t.Fatal(err)
	}
	receipt := waitForProviderPrepared(t, stream, "win-healthy-pagefile")
	if receipt["outcome"] != "ready" && receipt["outcome"] != "already_ready" {
		t.Fatalf("windows healthy RAM + 12 GiB pagefile prepare receipt = %v, want ready or already_ready", receipt)
	}
	d.WaitForOperations()
	if got := len(backend.executions()); got != 1 {
		t.Fatalf("provider executions = %d, want 1 when Windows physical RAM is healthy", got)
	}
}

func TestHeartbeatHostMemoryPressureSpikeCancelsInFlightProviderPrepare(t *testing.T) {
	t.Parallel()
	backend := &providerPrepareBackend{started: make(chan struct{}), release: make(chan struct{})}
	d, stream := providerPrepareFixture(t, backend)
	var currentPressure atomic.Value
	currentPressure.Store("normal")
	d.sampleHostMemory = func() hosttelemetry.HostMemorySnapshot {
		return hosttelemetry.HostMemorySnapshot{HasPressure: true, NativePressure: true, Pressure: currentPressure.Load().(string)}
	}

	hbCtx, cancelHB := context.WithCancel(t.Context())
	hbDone := make(chan struct{})
	go func() {
		defer close(hbDone)
		d.heartbeatLoop(hbCtx, stream, 60_000)
	}()
	t.Cleanup(func() {
		cancelHB()
		<-hbDone
	})

	if err := d.handleProviderPrepare(t.Context(), stream, providerPrepareCommand("inflight-spike")); err != nil {
		t.Fatal(err)
	}
	<-backend.started

	currentPressure.Store("critical")
	select {
	case d.heartbeatNotify <- struct{}{}:
	case <-time.After(time.Second):
		t.Fatal("failed to notify heartbeatLoop")
	}

	receipt := waitForProviderPrepared(t, stream, "inflight-spike")
	if receipt["outcome"] != "canceled" {
		t.Fatalf("in-flight prepare receipt after pressure spike = %v, want canceled", receipt)
	}
	d.WaitForOperations()
	d.providerPrepareMu.Lock()
	remaining := len(d.providerPrepares)
	d.providerPrepareMu.Unlock()
	if remaining != 0 {
		t.Fatalf("remaining in-flight prepares = %d, want 0", remaining)
	}
}

func TestResolveProviderPrepareRunCommunicationShapeNegotiation(t *testing.T) {
	roomKey := string(mustJSON([]string{"meta", "agent-1", "room", "room-1"}))
	for _, tc := range []struct {
		runtime     string
		grant       bool
		want        bool
		unsupported bool
	}{
		{runtime: "claude", grant: false, want: false},
		{runtime: "claude", grant: true, want: true},
		{runtime: "pi", grant: true, want: true},
		{runtime: "antigravity", grant: true, want: true},
		{runtime: "codex", grant: true, want: false},
		{runtime: "alter_ego", grant: true, want: false, unsupported: true},
		{runtime: "document", grant: true, want: false, unsupported: true},
	} {
		t.Run(tc.runtime+"/grant="+fmt.Sprint(tc.grant), func(t *testing.T) {
			backend := &providerPrepareBackend{}
			d, _ := providerPrepareFixture(t, backend)
			resolved := provider.OperationSpec{
				OperationKind: "run.start", Provider: tc.runtime, ExecutablePath: "/bin/" + tc.runtime,
				WorkingDirectory: t.TempDir(), CodexVersion: "0.155.1",
			}
			switch tc.runtime {
			case "claude", "pi":
				resolved.ResumeSessionID = "12345678-1234-4234-8234-123456789012"
			case "codex":
				resolved.ResumeSessionID = "thread-1"
			}
			d.operationResolver = multiRuntimePrepareResolver{specs: map[string]provider.OperationSpec{tc.runtime: resolved}}
			d.observeRunCommunicationWelcome(protocol.Command{ContextContentURL: "https://hub.example.test/context"})
			if tc.grant {
				d.observeRunCommunicationGrant(roomKey, true)
			}
			command := providerPrepareCommand("shape-" + tc.runtime)
			command.RuntimeType = tc.runtime
			command.ExecutionContextKey = roomKey
			command.Payload = mustJSON(map[string]any{
				"prepare_id": "shape-" + tc.runtime,
				"runtime":    map[string]any{"type": tc.runtime},
				"session":    map[string]any{"threadId": "thread-1"},
			})
			var request providerPrepareRequest
			if err := json.Unmarshal(command.Payload, &request); err != nil {
				t.Fatal(err)
			}
			got, outcome, reason := d.resolveProviderPrepareSpec(t.Context(), command, request, true)
			if tc.unsupported {
				if outcome == "" {
					t.Fatalf("unsupported runtime resolved unexpectedly: spec=%+v", got)
				}
				return
			}
			if outcome != "" {
				t.Fatalf("resolve outcome=%q reason=%q", outcome, reason)
			}
			if got.PrepareRunCommunicationShape != tc.want {
				t.Fatalf("PrepareRunCommunicationShape=%v, want %v", got.PrepareRunCommunicationShape, tc.want)
			}
		})
	}
}

func TestRunCommunicationNegotiationSurvivesSameServerAndResetsOnDifferentServer(t *testing.T) {
	d := &Daemon{}
	roomKey := string(mustJSON([]string{"meta", "agent-1", "room", "room-1"}))
	d.observeRunCommunicationWelcome(protocol.Command{ContextContentURL: "https://hub-a.example.test/context"})
	d.observeRunCommunicationGrant(roomKey, true)
	d.setConnectionWelcome(7, time.Now())
	d.observeRunCommunicationWelcome(protocol.Command{ContextContentURL: "https://hub-a.example.test/context"})
	if !d.runCommunicationPrepareAllowed(roomKey) {
		t.Fatal("run communication negotiation did not survive a same-server reconnect")
	}
	stream := &fakeStream{}
	d.connectionMu.Lock()
	d.diagnosticsStream = stream
	d.connectionMu.Unlock()
	d.clearDiagnosticsStream(stream)
	d.observeRunCommunicationWelcome(protocol.Command{ContextContentURL: "https://hub-b.example.test/context"})
	if d.runCommunicationPrepareAllowed(roomKey) {
		t.Fatal("run communication negotiation survived a different server")
	}
}

func TestRunCommunicationWelcomeFeatureAndNonRoomGates(t *testing.T) {
	roomKey := string(mustJSON([]string{"meta", "agent-1", "room", "room-1"}))
	alterEgoKey := string(mustJSON([]string{"alter_ego", "agent-1", "task-1"}))
	documentKey := string(mustJSON([]string{"document", "agent-1", "doc-1"}))
	for _, tc := range []struct {
		name    string
		runtime string
		key     string
		want    bool
	}{
		{name: "room_claude", runtime: "claude", key: roomKey, want: true},
		{name: "alter_ego_context_claude", runtime: "claude", key: alterEgoKey},
		{name: "alter_ego_context_pi", runtime: "pi", key: alterEgoKey},
		{name: "alter_ego_context_antigravity", runtime: "antigravity", key: alterEgoKey},
		{name: "document_context_claude", runtime: "claude", key: documentKey},
		{name: "document_context_pi", runtime: "pi", key: documentKey},
		{name: "document_context_antigravity", runtime: "antigravity", key: documentKey},
	} {
		t.Run(tc.name, func(t *testing.T) {
			backend := &providerPrepareBackend{}
			d, _ := providerPrepareFixture(t, backend)
			d.observeRunCommunicationWelcome(protocol.Command{
				ContextContentURL: "https://hub.example.test/context",
				ServiceFeatures:   []string{runCommunicationWelcomeFeature},
			})
			resolved := provider.OperationSpec{
				OperationKind: "run.start", Provider: tc.runtime, ExecutablePath: "/bin/" + tc.runtime,
				WorkingDirectory: t.TempDir(), CodexVersion: "0.155.1",
			}
			if tc.runtime == "claude" || tc.runtime == "pi" {
				resolved.ResumeSessionID = "12345678-1234-4234-8234-123456789012"
			}
			d.operationResolver = multiRuntimePrepareResolver{specs: map[string]provider.OperationSpec{tc.runtime: resolved}}
			command := providerPrepareCommand("welcome-" + tc.name)
			command.RuntimeType = tc.runtime
			command.ExecutionContextKey = tc.key
			command.Payload = mustJSON(map[string]any{
				"prepare_id": "welcome-" + tc.name,
				"runtime":    map[string]any{"type": tc.runtime},
				"session":    map[string]any{"threadId": "thread-1"},
			})
			var request providerPrepareRequest
			if err := json.Unmarshal(command.Payload, &request); err != nil {
				t.Fatal(err)
			}
			got, outcome, reason := d.resolveProviderPrepareSpec(t.Context(), command, request, true)
			if outcome != "" {
				t.Fatalf("resolve outcome=%q reason=%q", outcome, reason)
			}
			if got.PrepareRunCommunicationShape != tc.want {
				t.Fatalf("PrepareRunCommunicationShape=%v, want %v", got.PrepareRunCommunicationShape, tc.want)
			}
		})
	}
}

func TestRunCommunicationGrantExchangeTracksRoomContexts(t *testing.T) {
	backend := &prepareBackend{}
	d, stream, template := prepareDaemonFixture(t, backend, true)
	store := seededCLICredentials(t)
	grant := true
	store.SetRunTokenExchanger(func(_ context.Context, profile clicredential.Profile, _ string, req clicredential.RunTokenRequest) (clicredential.IssuedRunToken, error) {
		issued := clicredential.IssuedRunToken{
			AccessToken: fakeDaemonRunToken(req.ContextID),
			RunID:       req.RunID, ContextKind: req.ContextKind, ContextID: req.ContextID,
			PolicyMode: req.PolicyMode, ExpiresAt: time.Now().Add(time.Minute), Profile: profile,
		}
		if grant {
			issued.CommunicationGrant = "grant-" + req.ContextID
			issued.CommunicationStandard = true
		}
		return issued, nil
	})
	d.cliCredentials = store
	grantedRoomKey := string(mustJSON([]string{"meta", "agent-1", "room", "granted-room"}))
	grantAbsentRoomKey := string(mustJSON([]string{"meta", "agent-1", "room", "absent-room"}))
	startRoom := func(operationID, contextKey, roomID string) {
		start := startFromPrepare(template)
		start.OperationID = operationID
		start.CommandID = "start-" + operationID
		start.ExecutionContextKey = contextKey
		start.RuntimeInstanceID = "runtime-" + operationID
		start.Payload = mustJSON(map[string]any{
			"kind": "run.start", "runtime": map[string]any{"type": "codex"},
			"session":         map[string]any{"threadId": "thread-1"},
			"input":           map[string]any{"type": "text", "text": "hello"},
			"cli_run_context": map[string]any{"run_id": operationID, "scope": map[string]string{"kind": "room", "id": roomID}},
		})
		if err := d.handleOperationStart(t.Context(), stream, start); err != nil {
			t.Fatal(err)
		}
		d.WaitForOperations()
	}

	startRoom("grant-room", grantedRoomKey, "granted-room")
	if !d.runCommunicationPrepareAllowed(grantedRoomKey) {
		t.Fatal("grant-bearing handleOperationStart did not enable Room shaping")
	}
	grant = false
	startRoom("absent-room", grantAbsentRoomKey, "absent-room")
	if d.runCommunicationPrepareAllowed(grantAbsentRoomKey) {
		t.Fatal("grant-absent Room context was shaped")
	}
	if !d.runCommunicationPrepareAllowed(grantedRoomKey) {
		t.Fatal("grant-bearing Room context lost shaping after another Room lacked a grant")
	}
}
