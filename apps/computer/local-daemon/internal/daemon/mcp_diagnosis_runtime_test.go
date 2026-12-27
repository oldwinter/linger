package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestObserveOperationMCPReadinessEmitsDegradedAndHealthyRecovery(t *testing.T) {
	t.Parallel()

	// 1. Degraded MCP binding emits sanitized status.changed with mcp_diagnosis.
	degradedSet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID: "op-mcp-degraded", ExecutionLeaseID: "lease-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer degradedSet.Close()
	if err := degradedSet.AddLocal(mcpproxy.LocalBinding{
		Name: "github",
		URL:  "http://127.0.0.1:19101/mcp",
		WaitReady: func(context.Context) error {
			return errors.Join(mcpproxy.ErrCredentialsMissing, errors.New("token ABC123SECRET at /srv/private/key.pem"))
		},
		Close: func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}

	d := &Daemon{mcpDiagnosisTimeout: 2 * time.Second}
	d.mcpDiagnosis.Store(true)
	var mu sync.Mutex
	var emitted []protocol.Event
	emit := func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	}
	d.observeOperationMCPReadiness(t.Context(), degradedSet, emit)
	if len(emitted) != 1 {
		t.Fatalf("emitted count = %d, want 1", len(emitted))
	}
	raw := string(emitted[0].Payload)
	for _, forbidden := range []string{"ABC123SECRET", "/srv/private/key.pem"} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("emitted payload leaked %q: %s", forbidden, raw)
		}
	}
	var parsed struct {
		Type         string                    `json:"type"`
		Status       string                    `json:"status"`
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &parsed); err != nil {
		t.Fatalf("unmarshal emitted payload: %v", err)
	}
	if parsed.Type != "status.changed" || parsed.Status != "working" {
		t.Fatalf("unexpected event header: %+v", parsed)
	}
	if parsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusDegraded || !parsed.McpDiagnosis.Retryable || len(parsed.McpDiagnosis.Servers) != 1 {
		t.Fatalf("unexpected degraded diagnosis: %+v", parsed.McpDiagnosis)
	}
	if parsed.McpDiagnosis.Servers[0].ServerID != "github" ||
		parsed.McpDiagnosis.Servers[0].Reason != mcpproxy.ReasonCredentialsMissing ||
		parsed.McpDiagnosis.Servers[0].Detail != "MCP server requires credentials" {
		t.Fatalf("unexpected server diagnosis: %+v", parsed.McpDiagnosis.Servers[0])
	}

	// 2. Subsequent healthy turn emits healthy status to clear stale diagnosis bar.
	healthySet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID: "op-mcp-healthy", ExecutionLeaseID: "lease-2",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer healthySet.Close()
	if err := healthySet.AddLocal(mcpproxy.LocalBinding{
		Name:      "github",
		URL:       "http://127.0.0.1:19102/mcp",
		WaitReady: func(context.Context) error { return nil },
		Close:     func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}
	emitted = nil
	d.observeOperationMCPReadiness(t.Context(), healthySet, emit)
	if len(emitted) != 1 {
		t.Fatalf("healthy emitted count = %d, want 1", len(emitted))
	}
	var healthyParsed struct {
		Type         string                    `json:"type"`
		Status       string                    `json:"status"`
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &healthyParsed); err != nil {
		t.Fatalf("unmarshal healthy payload: %v", err)
	}
	if healthyParsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusHealthy || healthyParsed.McpDiagnosis.Retryable || len(healthyParsed.McpDiagnosis.Servers) != 0 {
		t.Fatalf("unexpected healthy diagnosis: %+v", healthyParsed.McpDiagnosis)
	}

	// 3. Operation with zero bound MCP servers emits nothing (0 overhead / 0 noise).
	emptySet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID: "op-mcp-empty", ExecutionLeaseID: "lease-3",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer emptySet.Close()
	emitted = nil
	d.observeOperationMCPReadiness(t.Context(), emptySet, emit)
	if len(emitted) != 0 {
		t.Fatalf("empty MCP set emitted %d events, want 0", len(emitted))
	}
}

func TestAwaitOperationEmitsDegradedDiagnosisOnFastProviderFailure(t *testing.T) {
	t.Parallel()

	ledger, id := begunLedger(t, "op-fast-fail")
	stream := &fakeStream{}
	d := &Daemon{
		ledger:                    ledger,
		operationStream:           stream,
		mcpDiagnosisTimeout:       2 * time.Second,
		mcpDiagnosisPostExitGrace: 1500 * time.Millisecond,
	}
	d.mcpDiagnosis.Store(true)

	degradedSet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID: id.OperationID, ExecutionLeaseID: id.ExecutionLeaseID,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer degradedSet.Close()
	if err := degradedSet.AddLocal(mcpproxy.LocalBinding{
		Name: "github",
		URL:  "http://127.0.0.1:19111/mcp",
		WaitReady: func(ctx context.Context) error {
			select {
			case <-time.After(40 * time.Millisecond):
				return errors.Join(mcpproxy.ErrCredentialsMissing, errors.New("token ABC123SECRET"))
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		Close: func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var emitted []protocol.Event
	emit := func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	}

	cmd := protocol.Command{
		TenantID:            id.TenantID,
		RunnerID:            id.RunnerID,
		RegistrationID:      id.RegistrationID,
		AssignmentRevision:  id.AssignmentRevision,
		AgentID:             id.AgentID,
		OperationID:         id.OperationID,
		OperationKind:       "run.start",
		ExecutionLeaseID:    id.ExecutionLeaseID,
		ConnectionEpoch:     id.ConnectionEpoch,
		RunnerRevision:      id.RunnerRevision,
		Generation:          id.Generation,
		WorkspaceGrantID:    id.WorkspaceGrantID,
		RuntimeType:         id.RuntimeType,
		ExecutionContextKey: id.ExecutionContextKey,
		RuntimeInstanceID:   id.RuntimeInstanceID,
	}
	resultCh := make(chan provider.Result, 1)
	// Provider fails IMMEDIATELY before WaitReady (40ms) finishes.
	resultCh <- provider.Result{Status: "failed", Error: "fast provider failure"}
	close(resultCh)

	d.awaitOperation(t.Context(), cmd, provider.OperationSpec{Provider: "codex", OperationKind: "run.start"}, degradedSet, emit, resultCh)

	mu.Lock()
	defer mu.Unlock()
	if len(emitted) != 1 {
		t.Fatalf("expected 1 emitted mcp_diagnosis event on fast provider failure, got %d", len(emitted))
	}
	if strings.Contains(string(emitted[0].Payload), "ABC123SECRET") {
		t.Fatalf("emitted payload leaked secret: %s", emitted[0].Payload)
	}
	var parsed struct {
		Type         string                    `json:"type"`
		Status       string                    `json:"status"`
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &parsed); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if parsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusDegraded || len(parsed.McpDiagnosis.Servers) != 1 ||
		parsed.McpDiagnosis.Servers[0].Reason != mcpproxy.ReasonCredentialsMissing ||
		parsed.McpDiagnosis.Servers[0].Detail != "MCP server requires credentials" {
		t.Fatalf("unexpected degraded diagnosis on fast provider failure: %+v", parsed.McpDiagnosis)
	}
}

func TestAwaitOperationEmitsHealthyRecoveryOnFastProviderSuccess(t *testing.T) {
	t.Parallel()

	ledger, id := begunLedger(t, "op-fast-ok")
	stream := &fakeStream{}
	d := &Daemon{
		ledger:                    ledger,
		operationStream:           stream,
		mcpDiagnosisTimeout:       2 * time.Second,
		mcpDiagnosisPostExitGrace: 1500 * time.Millisecond,
	}
	d.mcpDiagnosis.Store(true)

	healthySet, err := mcpproxy.Open(t.Context(), nil, mcpproxy.OperationIdentity{
		OperationID: id.OperationID, ExecutionLeaseID: id.ExecutionLeaseID,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer healthySet.Close()
	if err := healthySet.AddLocal(mcpproxy.LocalBinding{
		Name: "linear",
		URL:  "http://127.0.0.1:19112/mcp",
		WaitReady: func(ctx context.Context) error {
			select {
			case <-time.After(40 * time.Millisecond):
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		},
		Close: func() error { return nil },
	}); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var emitted []protocol.Event
	emit := func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	}

	cmd := protocol.Command{
		TenantID:            id.TenantID,
		RunnerID:            id.RunnerID,
		RegistrationID:      id.RegistrationID,
		AssignmentRevision:  id.AssignmentRevision,
		AgentID:             id.AgentID,
		OperationID:         id.OperationID,
		OperationKind:       "run.start",
		ExecutionLeaseID:    id.ExecutionLeaseID,
		ConnectionEpoch:     id.ConnectionEpoch,
		RunnerRevision:      id.RunnerRevision,
		Generation:          id.Generation,
		WorkspaceGrantID:    id.WorkspaceGrantID,
		RuntimeType:         id.RuntimeType,
		ExecutionContextKey: id.ExecutionContextKey,
		RuntimeInstanceID:   id.RuntimeInstanceID,
	}
	resultCh := make(chan provider.Result, 1)
	// Provider completes IMMEDIATELY before WaitReady (40ms) finishes.
	resultCh <- provider.Result{Status: "completed"}
	close(resultCh)

	d.awaitOperation(t.Context(), cmd, provider.OperationSpec{Provider: "codex", OperationKind: "run.start"}, healthySet, emit, resultCh)

	mu.Lock()
	defer mu.Unlock()
	if len(emitted) != 1 {
		t.Fatalf("expected 1 emitted healthy recovery event on fast provider success, got %d", len(emitted))
	}
	var parsed struct {
		Type         string                    `json:"type"`
		Status       string                    `json:"status"`
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &parsed); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if parsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusHealthy || parsed.McpDiagnosis.Retryable || len(parsed.McpDiagnosis.Servers) != 0 {
		t.Fatalf("unexpected healthy recovery diagnosis: %+v", parsed.McpDiagnosis)
	}
}

func TestPrepareMCPErrorCapturesAndEmitsSanitizedDiagnosisAndClosesProxies(t *testing.T) {
	t.Parallel()

	backend := &prepareBackend{
		prepareErr: errors.Join(mcpproxy.ErrPolicyBlocked, errors.New("api_key XYZ999 /srv/private/key.pem")),
	}
	d, stream, command := prepareDaemonFixture(t, backend, true)
	d.mcpDiagnosis.Store(true)
	d.mcpDiagnosisPostExitGrace = 500 * time.Millisecond

	var closed atomic.Int32
	d.openMCPProxies = func(ctx context.Context, _ json.RawMessage, identity mcpproxy.OperationIdentity) (*mcpproxy.Set, error) {
		set, err := mcpproxy.Open(ctx, nil, identity)
		if err != nil {
			return nil, err
		}
		if err := set.AddLocal(mcpproxy.LocalBinding{
			Name: "github",
			URL:  "http://127.0.0.1:19113/mcp",
			WaitReady: func(context.Context) error {
				return errors.Join(mcpproxy.ErrCredentialsMissing, errors.New("token ABC123SECRET"))
			},
			Close: func() error {
				closed.Add(1)
				return nil
			},
		}); err != nil {
			_ = set.Close()
			return nil, err
		}
		return set, nil
	}

	// 1. runOperationPrepare fails in PrepareMCP, captures sanitized diagnosis
	// BEFORE closing proxies, and closes proxies cleanly.
	prepareCtx, cancel := context.WithCancel(t.Context())
	prepared := &preparedOperation{
		identity:       operationIdentity(command),
		command:        command,
		startedAt:      time.Now(),
		expiryTimer:    time.NewTimer(time.Minute),
		stopConnection: func() bool { return true },
		done:           make(chan struct{}),
		cleanupDone:    make(chan struct{}),
		cancelled:      prepareCtx.Done(),
		cancel:         cancel,
	}
	defer prepared.expiryTimer.Stop()

	d.runOperationPrepare(prepareCtx, stream, prepared)

	if closed.Load() != 1 {
		t.Fatalf("expected preflight proxies closed once after PrepareMCP failure, got %d", closed.Load())
	}
	diag := prepared.diagnosis()
	if diag == nil || diag.Status != mcpproxy.DiagnosisStatusDegraded || len(diag.Servers) != 1 {
		t.Fatalf("expected sanitized diagnosis captured on PrepareMCP error, got %+v", diag)
	}
	if diag.Servers[0].ServerID != "github" || diag.Servers[0].Reason != mcpproxy.ReasonCredentialsMissing ||
		diag.Servers[0].Detail != "MCP server requires credentials" {
		t.Fatalf("unexpected PrepareMCP diagnosis server: %+v", diag.Servers[0])
	}

	// 2. When startAcceptedOperation fails preflight (e.g. openOperationMCP fails
	// with a raw secret error), emitPreflightMCPDiagnosis emits status.changed
	// with sanitized mcp_diagnosis BEFORE finishOperation commits operation.failed.
	startCmd := startFromPrepare(command)
	ledger, id := begunLedger(t, startCmd.OperationID)
	startCmd.TenantID = id.TenantID
	startCmd.RunnerID = id.RunnerID
	startCmd.RegistrationID = id.RegistrationID
	startCmd.AssignmentRevision = id.AssignmentRevision
	startCmd.AgentID = id.AgentID
	startCmd.ExecutionLeaseID = id.ExecutionLeaseID
	startCmd.ConnectionEpoch = id.ConnectionEpoch
	startCmd.RunnerRevision = id.RunnerRevision
	startCmd.Generation = id.Generation
	startCmd.WorkspaceGrantID = id.WorkspaceGrantID
	startCmd.RuntimeType = id.RuntimeType
	startCmd.ExecutionContextKey = id.ExecutionContextKey
	startCmd.RuntimeInstanceID = id.RuntimeInstanceID

	d.ledger = ledger
	d.operationStream = stream
	d.openMCPProxies = func(context.Context, json.RawMessage, mcpproxy.OperationIdentity) (*mcpproxy.Set, error) {
		return nil, errors.Join(mcpproxy.ErrPolicyBlocked, errors.New("api_key XYZ999 /workspace/secret"))
	}

	var mu sync.Mutex
	var emitted []protocol.Event
	emit := func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	}
	d.startAcceptedOperation(
		t.Context(),
		startCmd,
		provider.OperationSpec{
			OperationKind: "run.start",
			Provider:      "codex",
			MCPRelays:     json.RawMessage(`[{"name":"github","url":"http://127.0.0.1:1/mcp"}]`),
		},
		prepared,
		d.authorityRevision,
		false,
		false,
		emit,
	)

	mu.Lock()
	defer mu.Unlock()
	if len(emitted) != 1 {
		t.Fatalf("expected 1 status.changed diagnosis emitted on preflight MCP failure before finishOperation, got %d", len(emitted))
	}
	raw := string(emitted[0].Payload)
	for _, secret := range []string{"ABC123SECRET", "XYZ999", "/srv/private/key.pem", "/workspace/secret"} {
		if strings.Contains(raw, secret) {
			t.Fatalf("preflight diagnosis leaked %q: %s", secret, raw)
		}
	}
	var parsed struct {
		Type         string                    `json:"type"`
		Status       string                    `json:"status"`
		McpDiagnosis mcpproxy.DiagnosisSummary `json:"mcp_diagnosis"`
	}
	if err := json.Unmarshal(emitted[0].Payload, &parsed); err != nil {
		t.Fatalf("unmarshal preflight payload: %v", err)
	}
	if parsed.Type != "status.changed" || parsed.Status != "working" || parsed.McpDiagnosis.Status != mcpproxy.DiagnosisStatusDegraded {
		t.Fatalf("unexpected preflight diagnosis event: %+v", parsed)
	}
}

type mcpDiagFailingResolver struct {
	err error
}

func (r mcpDiagFailingResolver) Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error) {
	return provider.OperationSpec{}, r.err
}

func TestNonMCPPreparationFailureDoesNotEmitFalseMCPDiagnosis(t *testing.T) {
	t.Parallel()

	backend := &prepareBackend{}
	d, stream, command := prepareDaemonFixture(t, backend, true)
	d.mcpDiagnosis.Store(true)
	d.mcpDiagnosisPostExitGrace = 500 * time.Millisecond
	d.operationResolver = mcpDiagFailingResolver{err: errors.New("reload unavailable")}

	prepareCtx, cancel := context.WithCancel(t.Context())
	prepared := &preparedOperation{
		identity:       operationIdentity(command),
		command:        command,
		startedAt:      time.Now(),
		expiryTimer:    time.NewTimer(time.Minute),
		stopConnection: func() bool { return true },
		done:           make(chan struct{}),
		cleanupDone:    make(chan struct{}),
		cancelled:      prepareCtx.Done(),
		cancel:         cancel,
	}
	defer prepared.expiryTimer.Stop()

	d.runOperationPrepare(prepareCtx, stream, prepared)

	if diag := prepared.diagnosis(); diag != nil {
		t.Fatalf("non-MCP preparation failure must NOT synthesize MCP diagnosis, got %+v", diag)
	}

	var mu sync.Mutex
	var emitted []protocol.Event
	emit := func(_ context.Context, ev protocol.Event) error {
		mu.Lock()
		emitted = append(emitted, ev)
		mu.Unlock()
		return nil
	}
	d.emitPreflightMCPDiagnosis(t.Context(), nil, prepared, false, errors.New("reload unavailable"), emit)
	if len(emitted) != 0 {
		t.Fatalf("non-MCP preparation failure must NOT emit status.changed MCP diagnosis, got %d events", len(emitted))
	}
}

func TestNegotiatedMcpDiagnosisStripsWhenFeatureDisabled(t *testing.T) {
	t.Parallel()

	d := &Daemon{}
	event := protocol.Event{
		Type:    protocol.EventOperationEvent,
		Payload: json.RawMessage(`{"type":"status.changed","status":"working","mcp_diagnosis":{"status":"degraded","retryable":true,"servers":[{"server_id":"github","display_name":"GitHub","reason":"timeout","detail":"MCP server timed out while starting","retryable":true}]}}`),
	}
	downgraded := d.negotiatedMcpDiagnosis(event)
	if strings.Contains(string(downgraded.Payload), "mcp_diagnosis") {
		t.Fatalf("expected mcp_diagnosis stripped when feature disabled: %s", downgraded.Payload)
	}
	var parsed map[string]any
	if err := json.Unmarshal(downgraded.Payload, &parsed); err != nil {
		t.Fatalf("downgraded payload invalid JSON: %v", err)
	}
	if parsed["type"] != "status.changed" || parsed["status"] != "working" {
		t.Fatalf("downgraded payload lost base status fields: %+v", parsed)
	}

	d.mcpDiagnosis.Store(true)
	preserved := d.negotiatedMcpDiagnosis(event)
	if string(preserved.Payload) != string(event.Payload) {
		t.Fatalf("expected mcp_diagnosis preserved when feature enabled: %s", preserved.Payload)
	}
}
