package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestHerdrCoreAttachBridgeCloseDoesNotDeadlockOnStalledWriter(t *testing.T) {
	origCloseTimeout := herdrCoreStreamCloseTimeout
	herdrCoreStreamCloseTimeout = 80 * time.Millisecond
	t.Cleanup(func() { herdrCoreStreamCloseTimeout = origCloseTimeout })

	serverConns := make(chan *websocket.Conn, 1)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			t.Errorf("upgrade: %v", err)
			return
		}
		serverConns <- conn
	}))
	defer srv.Close()

	clientConn, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = clientConn.Close() }()

	serverConn := <-serverConns
	defer func() { _ = serverConn.Close() }()

	bridgeCtx, bridgeCancel := context.WithCancel(t.Context())
	d := &Daemon{
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
	}
	bridge := &herdrCoreAttachBridge{
		daemon:          d,
		sessionID:       "stalled-sess-1",
		connectionEpoch: 1,
		address:         "local/t1",
		ws:              clientConn,
		ctx:             bridgeCtx,
		cancel:          bridgeCancel,
		wsWriteSem:      make(chan struct{}, 1),
		closing:         make(chan struct{}),
	}
	d.herdrCoreStreams[bridge.sessionID] = bridge

	// Simulate a writer blocked inside writeBinary holding wsWriteSem (for example
	// on a full TCP send buffer against a stalled peer) and verify closeWithReason
	// / Drain unblocks quickly instead of deadlocking behind the 15s write deadline.
	writerEntered := make(chan struct{})
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		if !bridge.acquireWrite() {
			return
		}
		defer bridge.releaseWrite()
		close(writerEntered)
		// Hold the write semaphore while reading from the conn (which will fail
		// as soon as teardown closes the underlying socket).
		_, _, _ = clientConn.ReadMessage()
	}()
	<-writerEntered

	start := time.Now()
	d.Drain()
	elapsed := time.Since(start)
	if elapsed > 2*time.Second {
		t.Fatalf("Drain deadlocked on stalled attach writer: took %v", elapsed)
	}

	select {
	case <-writerDone:
	case <-time.After(2 * time.Second):
		t.Fatal("stalled writer goroutine was not unblocked by Drain")
	}
}

func TestHerdrCoreAttachBridgeRunSynchronizesAfterFuncBeforeWaitGroupDone(t *testing.T) {
	t.Parallel()
	hcSrv := newFakeHerdrCoreServer(t)
	hcSrv.terminals["vps/t7"] = herdrcore.Terminal{
		Address: "vps/t7",
		State:   herdrcore.TerminalStateLive,
		Cols:    80,
		Rows:    24,
	}
	arrivals := make(chan *websocket.Conn, 1)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		arrivals <- conn
	}))
	defer srv.Close()

	d := &Daemon{
		computerID:     "comp-1",
		owners:         []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		locallyStopped: map[string]bool{},
		herdrCore:      hcSrv.client(),
		herdrCoreStreamTarget: HerdrCoreStreamTarget{
			URL:         "ws" + strings.TrimPrefix(srv.URL, "http") + "/v1/runner-gateway/ws",
			BearerToken: "token",
		},
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreStream.Store(true)

	connCtx, cancelConn := context.WithCancel(t.Context())
	args, _ := json.Marshal(map[string]any{
		"session_id":  "sess-afterfunc",
		"stream_path": "/v1/herdr-core/attach",
		"address":     "vps/t7",
		"cols":        80,
		"rows":        24,
	})
	res := d.attachHerdrCoreStream(connCtx, connCtx, 1, args)
	if res["status"] != "accepted" {
		t.Fatalf("attachHerdrCoreStream = %+v, want accepted", res)
	}
	wsConn := <-arrivals
	defer func() { _ = wsConn.Close() }()

	// Cancel connection context to trigger context.AfterFunc(b.ctx, closeUnderlying)
	// concurrently with teardown, then verify WaitForOperations joins cleanly.
	cancelConn()
	d.closeHerdrCoreStreams("connection_lost")
	d.WaitForOperations()

	if got := d.ActiveHerdrCoreStreamCount(); got != 0 {
		t.Fatalf("ActiveHerdrCoreStreamCount = %d after WaitForOperations, want 0", got)
	}
}

type gatedAttachHerdrCoreClient struct {
	HerdrCoreClient
	inAttach      chan struct{}
	releaseAttach chan struct{}
}

func (g *gatedAttachHerdrCoreClient) AttachWithOptions(ctx context.Context, params herdrcore.TerminalAttachParams, options herdrcore.AttachOptions) (*herdrcore.AttachSession, error) {
	close(g.inAttach)
	<-g.releaseAttach
	return g.HerdrCoreClient.AttachWithOptions(ctx, params, options)
}

func TestHerdrCoreAttachCloseGenRejectsInFlightDialAfterEpochChange(t *testing.T) {
	t.Parallel()
	hcSrv := newFakeHerdrCoreServer(t)
	hcSrv.terminals["vps/t7"] = herdrcore.Terminal{
		Address: "vps/t7",
		State:   herdrcore.TerminalStateLive,
		Cols:    80,
		Rows:    24,
	}
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	inAttach := make(chan struct{})
	releaseAttach := make(chan struct{})
	gated := &gatedAttachHerdrCoreClient{
		HerdrCoreClient: hcSrv.client(),
		inAttach:        inAttach,
		releaseAttach:   releaseAttach,
	}

	assignments := assignment.NewMemoryStore()
	putReadyAssignment(t, assignments, "comp-1", "ten-1", "agent-1")
	d := &Daemon{
		computerID:     "comp-1",
		owners:         []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		assignments:    assignments,
		locallyStopped: map[string]bool{},
		herdrCore:      gated,
		herdrCoreStreamTarget: HerdrCoreStreamTarget{
			URL:         "ws" + strings.TrimPrefix(srv.URL, "http") + "/v1/runner-gateway/ws",
			BearerToken: "token",
		},
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreStream.Store(true)

	args, _ := json.Marshal(map[string]any{
		"session_id":  "sess-epoch-race",
		"stream_path": "/v1/herdr-core/attach",
		"address":     "vps/t7",
		"cols":        80,
		"rows":        24,
	})
	resCh := make(chan map[string]any, 1)
	go func() {
		resCh <- d.attachHerdrCoreStream(t.Context(), t.Context(), 1, args)
	}()

	<-inAttach
	// Epoch changes and closes all streams while the attach dial is still in flight.
	d.closeHerdrCoreStreams("connection_epoch_changed")
	close(releaseAttach)

	res := <-resCh
	if res["status"] != "unavailable" {
		t.Fatalf("expected unavailable status when closeHerdrCoreStreams ran during dial, got %+v", res)
	}
	if got := d.ActiveHerdrCoreStreamCount(); got != 0 {
		t.Fatalf("ActiveHerdrCoreStreamCount = %d, want 0", got)
	}
	// Reservation must also be released so the same session_id is not stuck in conflict.
	d.herdrCoreStreamsMu.Lock()
	_, stillReserved := d.herdrCoreStreams["sess-epoch-race"]
	d.herdrCoreStreamsMu.Unlock()
	if stillReserved {
		t.Fatal("session reservation leaked after epoch-change abort")
	}
}

type blockingResolver struct {
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (r *blockingResolver) Resolve(_ context.Context, command protocol.Command, _ json.RawMessage) (provider.OperationSpec, error) {
	r.once.Do(func() { close(r.entered) })
	<-r.release
	return provider.OperationSpec{
		Provider:      command.RuntimeType,
		OperationKind: command.OperationKind,
	}, errors.New("resolver test abort")
}

type scriptedStream struct {
	mu       sync.Mutex
	events   []protocol.Event
	commands chan protocol.Command
	closed   chan struct{}
	once     sync.Once
}

func newScriptedStream() *scriptedStream {
	return &scriptedStream{
		commands: make(chan protocol.Command, 16),
		closed:   make(chan struct{}),
	}
}

func (s *scriptedStream) Receive(ctx context.Context) (protocol.Command, error) {
	select {
	case cmd, ok := <-s.commands:
		if !ok {
			return protocol.Command{}, io.EOF
		}
		return cmd, nil
	case <-s.closed:
		return protocol.Command{}, io.EOF
	case <-ctx.Done():
		return protocol.Command{}, ctx.Err()
	}
}

func (s *scriptedStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.closed:
		return errors.New("stream closed")
	default:
	}
	s.events = append(s.events, event)
	return nil
}

func (s *scriptedStream) Close() error {
	s.once.Do(func() { close(s.closed) })
	return nil
}

func (s *scriptedStream) countEvents(eventType string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, ev := range s.events {
		if ev.Type == eventType {
			n++
		}
	}
	return n
}

type scriptedControlPlane struct {
	stream transport.Stream
}

func (p scriptedControlPlane) Connect(context.Context, transport.Hello) (transport.Stream, error) {
	return p.stream, nil
}

func TestDaemonConnectionWelcomeEpochRaceWithOperationStartAndDisconnectCleanup(t *testing.T) {
	t.Parallel()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	stream := newScriptedStream()
	resolver := &blockingResolver{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-race-1",
		ControlPlane:      scriptedControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: resolver,
		EnabledRuntimes:   []string{"codex"},
	})
	if err != nil {
		t.Fatal(err)
	}

	connDone := make(chan error, 1)
	go func() { connDone <- d.runConnection(t.Context(), device) }()

	// First welcome with heartbeat enabled.
	stream.commands <- protocol.Command{
		Type:                protocol.CommandRunnerWelcome,
		ConnectionEpoch:     1,
		HeartbeatIntervalMs: 1000,
	}
	// Send an operation.start on a context queue so it runs on a dispatcher worker.
	stream.commands <- protocol.Command{
		Type:                protocol.CommandOperationStart,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-op-1",
		RunnerID:            "computer-race-1",
		TenantID:            "tenant-1",
		AgentID:             "agent-1",
		RegistrationID:      "reg-1",
		OperationID:         "op-race-1",
		ConnectionEpoch:     1,
		ExecutionLeaseID:    "lease-1",
		WorkspaceGrantID:    "grant-1",
		RuntimeType:         "codex",
		OperationKind:       "run.start",
		ExecutionContextKey: "ctx-race-1",
		RuntimeInstanceID:   "inst-1",
		ContextViewRef:      json.RawMessage(`{"view_digest":"sha256:abc"}`),
	}
	<-resolver.entered

	// Send a second welcome (epoch 2) and another operation.start while the first
	// worker is active — previously a data race on d.welcomeSeen / d.connectionEpoch
	// and a duplicate heartbeatLoop leak.
	stream.commands <- protocol.Command{
		Type:                protocol.CommandRunnerWelcome,
		ConnectionEpoch:     2,
		HeartbeatIntervalMs: 1000,
	}
	stream.commands <- protocol.Command{
		Type:                protocol.CommandOperationStart,
		ProtocolVersion:     protocol.Version,
		CommandID:           "cmd-op-2",
		RunnerID:            "computer-race-1",
		TenantID:            "tenant-1",
		AgentID:             "agent-1",
		RegistrationID:      "reg-1",
		OperationID:         "op-race-2",
		ConnectionEpoch:     2,
		ExecutionLeaseID:    "lease-2",
		WorkspaceGrantID:    "grant-1",
		RuntimeType:         "codex",
		OperationKind:       "run.start",
		ExecutionContextKey: "ctx-race-2",
		RuntimeInstanceID:   "inst-2",
		ContextViewRef:      json.RawMessage(`{"view_digest":"sha256:def"}`),
	}
	close(resolver.release)
	close(stream.commands)

	select {
	case <-connDone:
	case <-time.After(5 * time.Second):
		t.Fatal("runConnection did not exit cleanly")
	}

	// Verify clearDiagnosticsStream cleared diagnosticsStream on disconnect.
	d.connectionMu.Lock()
	diagStream := d.diagnosticsStream
	d.connectionMu.Unlock()
	if diagStream != nil {
		t.Fatal("d.diagnosticsStream was not cleared on connection close")
	}
	// Verify no heartbeat goroutine keeps writing after runConnection returned.
	before := stream.countEvents(protocol.EventRunnerHeartbeat)
	time.Sleep(50 * time.Millisecond)
	if after := stream.countEvents(protocol.EventRunnerHeartbeat); after != before {
		t.Fatalf("heartbeat goroutine kept running after disconnect: before=%d after=%d", before, after)
	}
}

func TestLocalTtsStreamReplacementPreservesCancelAndDrainWaits(t *testing.T) {
	t.Parallel()
	stream := &syncedEventStream{ch: make(chan protocol.Event, 16)}
	startedA := make(chan struct{})
	exitedA := make(chan struct{})
	startedB := make(chan struct{})
	canceledB := make(chan struct{})
	var callNum atomic.Int32

	fake := &fakeStreamingLocalTtsLibrary{
		streamFunc: func(ctx context.Context, _ localmodels.TtsSynthesizeRequest, _ func(localmodels.TtsStreamMeta, []byte) error) (localmodels.TtsStreamResult, error) {
			n := callNum.Add(1)
			if n == 1 {
				close(startedA)
				<-ctx.Done()
				close(exitedA)
				return localmodels.TtsStreamResult{}, ctx.Err()
			}
			close(startedB)
			<-ctx.Done()
			close(canceledB)
			return localmodels.TtsStreamResult{}, ctx.Err()
		},
	}
	d := &Daemon{
		protocolVersion: protocol.Version,
		computerID:      "comp_1",
		owners:          []ComputerOwner{{TenantID: "ten_1", OwnerActorID: "act_1"}},
		localTts:        fake,
		localTtsStream:  stream,
	}

	makePayload := func(cmdID string) json.RawMessage {
		raw, _ := json.Marshal(wire.CapabilityLocalTtsStreamExecute{
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalTtsStream,
			ProtocolVersion: protocol.Version,
			CommandID:       cmdID,
			RunnerID:        "comp_1",
			TenantID:        "ten_1",
			OwnerActorID:    "act_1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
			Input:           "hello",
		})
		return raw
	}
	cmd := protocol.Command{
		Type:            protocol.CommandCapabilityLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "dup-cmd",
		RunnerID:        "comp_1",
		ConnectionEpoch: 1,
		Payload:         makePayload("dup-cmd"),
	}

	// Start stream A, wait for it to run, then replace it with stream B using the same CommandID.
	d.startLocalTtsStreamCommand(t.Context(), stream, cmd)
	<-startedA
	d.startLocalTtsStreamCommand(t.Context(), stream, cmd)
	<-startedB
	<-exitedA

	// Wait briefly to ensure stream A's deferred unregisterTtsStream has finished.
	time.Sleep(15 * time.Millisecond)

	// Canceling "dup-cmd" must still cancel stream B (previously deleted by stream A's defer).
	cancelPayload, _ := json.Marshal(wire.LocalTtsStreamCancel{
		Type:            wire.TypeCancel,
		Target:          wire.TargetLocalTtsStream,
		CommandID:       "cancel-dup",
		StreamCommandID: "dup-cmd",
		ProtocolVersion: protocol.Version,
		RunnerID:        "comp_1",
		ConnectionEpoch: 1,
	})
	if err := d.handleLocalTtsStreamCancel(protocol.Command{
		Type:            protocol.CommandLocalTtsStreamCancel,
		ProtocolVersion: protocol.Version,
		CommandID:       "cancel-dup",
		RunnerID:        "comp_1",
		ConnectionEpoch: 1,
		Payload:         cancelPayload,
	}); err != nil {
		t.Fatalf("handleLocalTtsStreamCancel: %v", err)
	}
	select {
	case <-canceledB:
	case <-time.After(2 * time.Second):
		t.Fatal("replacement TTS stream B lost its cancel registration when stream A exited")
	}
	d.WaitForOperations()

	// After DrainWithReason, new TTS streams must be refused without starting goroutines.
	d.Drain()
	beforeCalls := callNum.Load()
	d.startLocalTtsStreamCommand(t.Context(), stream, protocol.Command{
		Type:            protocol.CommandCapabilityLocalTtsStream,
		ProtocolVersion: protocol.Version,
		CommandID:       "after-drain",
		RunnerID:        "comp_1",
		ConnectionEpoch: 1,
		Payload:         makePayload("after-drain"),
	})
	d.WaitForOperations()
	if got := callNum.Load(); got != beforeCalls {
		t.Fatalf("TTS stream started after Drain: calls %d -> %d", beforeCalls, got)
	}
}

func TestLocalAiControllerConcurrentAccessDeepCopyAndBoundedDecisionsLog(t *testing.T) {
	t.Parallel()
	ctrl := NewLocalAiController("comp-1")
	ctrl.mu.Lock()
	ctrl.audit.EntityCounts["API_KEY"] = 2
	ctrl.pending["dec-0"] = LocalAiPendingDecision{
		DecisionID:   "dec-0",
		SessionID:    "s1",
		EntityCounts: map[string]int{"API_KEY": 1},
		Choices:      []string{"allow", "block"},
	}
	ctrl.mu.Unlock()

	stream := &syncedEventStream{}
	d := &Daemon{
		computerID:     "comp-1",
		owners:         []ComputerOwner{{TenantID: "ten-1", OwnerActorID: "owner-1"}},
		localAiControl: ctrl,
	}

	execCmd := func(action string, payload any) {
		raw, _ := json.Marshal(payload)
		frame, _ := json.Marshal(wire.CapabilityLocalAiControl{
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-" + action,
			RunnerID:        "comp-1",
			TenantID:        "ten-1",
			OwnerActorID:    "owner-1",
			ConnectionEpoch: 1,
			ExpiresAt:       time.Now().UTC().Add(30 * time.Second).Format(time.RFC3339Nano),
			Type:            wire.TypeExecute,
			Kind:            wire.KindLocalAiControl,
			Action:          action,
			Payload:         raw,
		})
		_ = d.handleLocalAiControlCommand(t.Context(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityLocalAiControl,
			ProtocolVersion: protocol.Version,
			CommandID:       "cmd-" + action,
			RunnerID:        "comp-1",
			ConnectionEpoch: 1,
			Payload:         frame,
		})
	}

	var wg sync.WaitGroup
	wg.Add(4)
	go func() {
		defer wg.Done()
		for range 100 {
			res, err := ctrl.Execute("airlock_status", nil)
			if err != nil {
				t.Errorf("airlock_status: %v", err)
				return
			}
			// Mutate returned slices/maps aggressively to verify deep copies isolate state.
			if audit, ok := res["session_audit"].(LocalAiSessionAudit); ok {
				audit.EntityCounts["MUTATED"] = 999
			}
			if policy, ok := res["policy"].(LocalAiPolicyState); ok && len(policy.BlockCategories) > 0 {
				policy.BlockCategories[0] = "MUTATED"
			}
			if glossary, ok := res["glossary"].([]LocalAiGlossaryEntry); ok && len(glossary) > 0 {
				glossary[0].Term = "MUTATED"
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 100 {
			execCmd("update_policy", map[string]any{
				"mode":             "strict",
				"block_categories": []string{"PRIVATE_KEY", fmt.Sprintf("CAT_%d", i)},
			})
			execCmd("update_glossary", map[string]any{
				"entries": []LocalAiGlossaryEntry{{Term: fmt.Sprintf("Secret-%d", i), Category: "PROPRIETARY"}},
			})
		}
	}()
	go func() {
		defer wg.Done()
		for range 100 {
			execCmd("airlock_status", nil)
			execCmd("purge_vault", map[string]any{"session_id": "all"})
		}
	}()
	go func() {
		defer wg.Done()
		for i := range 200 {
			id := fmt.Sprintf("conc-dec-%d", i)
			ctrl.mu.Lock()
			ctrl.pending[id] = LocalAiPendingDecision{
				DecisionID:   id,
				SessionID:    "s1",
				Reason:       "blocked_category:PRIVATE_KEY",
				EntityCounts: map[string]int{"PRIVATE_KEY": 1},
				Choices:      []string{"pseudonymize_and_send", "fallback_local", "abort"},
			}
			ctrl.pendingOrder = append(ctrl.pendingOrder, id)
			ctrl.mu.Unlock()
			_, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
				"decision_id": id,
				"choice":      "pseudonymize_and_send",
			}))
			if err != nil && !strings.Contains(err.Error(), "unknown or already resolved decision_id") {
				t.Errorf("submit_decision(%s): %v", id, err)
				return
			}
		}
	}()
	wg.Wait()

	for i := range maxLocalAiDecisionsLog + 200 {
		id := fmt.Sprintf("dec-%d", i)
		ctrl.mu.Lock()
		ctrl.pending[id] = LocalAiPendingDecision{
			DecisionID:   id,
			SessionID:    "s1",
			Reason:       "blocked_category:PRIVATE_KEY",
			EntityCounts: map[string]int{"PRIVATE_KEY": 1},
			Choices:      []string{"pseudonymize_and_send", "fallback_local", "abort"},
		}
		ctrl.pendingOrder = append(ctrl.pendingOrder, id)
		ctrl.mu.Unlock()
		if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": id,
			"choice":      "pseudonymize_and_send",
		})); err != nil {
			t.Fatalf("submit_decision(%s): %v", id, err)
		}
	}

	ctrl.mu.RLock()
	logLen := len(ctrl.decisionsLog)
	_, hasOldest := ctrl.decisionsLog["dec-0"]
	_, hasNewest := ctrl.decisionsLog[fmt.Sprintf("dec-%d", maxLocalAiDecisionsLog+199)]
	ctrl.mu.RUnlock()
	if logLen > maxLocalAiDecisionsLog {
		t.Fatalf("decisionsLog grew past cap: got %d, max %d", logLen, maxLocalAiDecisionsLog)
	}
	if hasOldest || !hasNewest {
		t.Fatalf("expected FIFO eviction of oldest decision: hasOldest=%v hasNewest=%v", hasOldest, hasNewest)
	}
}

func TestPreparedOperationReleaseStopsExpiryTimerAndPreservesCancelSource(t *testing.T) {
	t.Parallel()
	connCtx, cancelConn := context.WithCancel(t.Context())
	prepCtx, cancelPrep := context.WithCancel(context.WithoutCancel(connCtx))
	defer cancelPrep()

	fired := atomic.Bool{}
	d := &Daemon{
		preparedOperations: make(map[string]*preparedOperation),
	}
	prepared := &preparedOperation{
		command:   protocol.Command{OperationID: "op-prep-timer"},
		done:      make(chan struct{}),
		cancelled: prepCtx.Done(),
		cancel:    cancelPrep,
	}
	prepared.stopConnection = context.AfterFunc(connCtx, func() {
		prepared.cancelMu.Lock()
		defer prepared.cancelMu.Unlock()
		if !prepared.adopted {
			if prepared.cancelSource == "" {
				prepared.cancelSource = "gateway_context"
			}
			prepared.cancel()
		}
	})
	prepared.expiryTimer = time.AfterFunc(50*time.Millisecond, func() {
		fired.Store(true)
	})
	d.preparedOperations[prepared.command.OperationID] = prepared

	// Record explicit cancellation first, then cancel connection context concurrently.
	prepared.cancelFrom("operation_cancel")
	cancelConn()
	d.releasePreparedOperation(prepared)

	time.Sleep(80 * time.Millisecond)
	if fired.Load() {
		t.Fatal("expiryTimer still fired after releasePreparedOperation")
	}
	if got := prepared.cancellationCategory(nil); got != "operation_cancel" {
		t.Fatalf("cancellationCategory = %q, want operation_cancel", got)
	}
}

func TestMemoryLedgerAcknowledgeClearsVacatedEventPayloads(t *testing.T) {
	t.Parallel()
	ledger := NewMemoryLedger()
	id := OperationIdentity{
		OperationID:    "op-ack-clear",
		RegistrationID: "reg-1",
		AgentID:        "agent-1",
	}
	if _, err := ledger.Begin(t.Context(), id); err != nil {
		t.Fatalf("Begin: %v", err)
	}
	for i := range 100 {
		if _, err := ledger.Append(t.Context(), id, protocol.Event{
			Type:    protocol.EventOperationEvent,
			Payload: json.RawMessage(fmt.Sprintf(`{"idx":%d}`, i)),
		}); err != nil {
			t.Fatalf("Append %d: %v", i, err)
		}
	}
	if err := ledger.Acknowledge(t.Context(), id, 100); err != nil {
		t.Fatalf("Acknowledge: %v", err)
	}
	ledger.mu.Lock()
	op := ledger.operations[id.OperationID]
	eventsNil := op.events == nil
	eventBytes := op.eventBytes
	ledger.mu.Unlock()
	if !eventsNil || eventBytes != 0 {
		t.Fatalf("expected oversized empty events slice released after full ack: nil=%v bytes=%d", eventsNil, eventBytes)
	}
}
