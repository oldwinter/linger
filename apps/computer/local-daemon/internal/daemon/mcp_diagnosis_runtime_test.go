package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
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
