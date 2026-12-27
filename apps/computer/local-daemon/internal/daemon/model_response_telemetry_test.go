package daemon

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

type telemetryCaptureStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *telemetryCaptureStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
	return nil
}

func (s *telemetryCaptureStream) Receive(_ context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}

func (s *telemetryCaptureStream) Close() error {
	return nil
}

func TestDeliverRecordedOperationEventDowngradesTelemetryAfterReconnectToLegacyGateway(t *testing.T) {
	t.Parallel()
	d := &Daemon{}
	stream := &telemetryCaptureStream{}
	d.operationStream = stream

	liveEvent := protocol.Event{
		Type: protocol.EventOperationEvent,
		Payload: json.RawMessage(`{
			"type":"model.responded",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"first_item_at_unix_ms":1400,
			"responded_at_unix_ms":4200,
			"usage":{"input":180,"cache_read":820,"cache_write":0,"output":242},
			"engine":"llama.cpp",
			"prompt_ms":380,
			"decode_ms":2800,
			"tokens_per_second":86.4,
			"kv_hit_ratio":0.82,
			"cumulative_kv_hit_ratio":0.82
		}`),
	}

	// Connected to a modern Agent Service: telemetry passes through intact.
	d.modelResponseTelemetry.Store(true)
	d.deliverRecordedOperationEvent(t.Context(), liveEvent)
	if len(stream.events) != 1 {
		t.Fatalf("sent events = %d, want 1", len(stream.events))
	}
	if !strings.Contains(string(stream.events[0].Payload), `"tokens_per_second"`) {
		t.Fatalf("expected telemetry preserved when negotiated: %s", stream.events[0].Payload)
	}

	// Reconnected mid-operation to an older Agent Service without model_response_telemetry:
	// subsequent live frames must strip all new optional telemetry fields.
	d.modelResponseTelemetry.Store(false)
	d.deliverRecordedOperationEvent(t.Context(), liveEvent)
	if len(stream.events) != 2 {
		t.Fatalf("sent events = %d, want 2", len(stream.events))
	}
	downgraded := string(stream.events[1].Payload)
	for _, forbidden := range []string{"engine", "prompt_ms", "decode_ms", "tokens_per_second", "kv_hit_ratio", "cumulative_kv_hit_ratio", "kv_degraded_reason"} {
		if strings.Contains(downgraded, `"`+forbidden+`"`) {
			t.Fatalf("live frame after reconnect to legacy gateway leaked %q: %s", forbidden, downgraded)
		}
	}
	var parsed map[string]any
	if err := json.Unmarshal(stream.events[1].Payload, &parsed); err != nil {
		t.Fatalf("downgraded payload is invalid JSON: %v", err)
	}
	if parsed["type"] != "model.responded" || parsed["model"] != "localmodels-lib-qwen/Qwen3-14B" {
		t.Fatalf("downgraded payload lost core fields: %#v", parsed)
	}
}

func TestDeliverRecordedOperationEventDowngradesTruncationReasonAfterReconnect(t *testing.T) {
	t.Parallel()
	d := &Daemon{}
	stream := &telemetryCaptureStream{}
	d.operationStream = stream

	liveEvent := protocol.Event{
		Type: protocol.EventOperationEvent,
		Payload: json.RawMessage(`{
			"type":"model.responded",
			"model":"localmodels-lib-qwen/Qwen3-14B",
			"granularity":"delta",
			"started_at_unix_ms":1000,
			"responded_at_unix_ms":4200,
			"usage":{"input":180,"output":4096},
			"engine":"llama.cpp",
			"tokens_per_second":86.4,
			"truncated_reason":"max_tokens"
		}`),
	}

	// Modern Agent Service supporting both telemetry and truncation.
	d.modelResponseTelemetry.Store(true)
	d.modelResponseTruncation.Store(true)
	d.deliverRecordedOperationEvent(t.Context(), liveEvent)
	if !strings.Contains(string(stream.events[0].Payload), `"truncated_reason":"max_tokens"`) {
		t.Fatalf("expected truncated_reason preserved when negotiated: %s", stream.events[0].Payload)
	}

	// Phase 1A Agent Service: supports telemetry, does not support truncation.
	d.modelResponseTelemetry.Store(true)
	d.modelResponseTruncation.Store(false)
	d.deliverRecordedOperationEvent(t.Context(), liveEvent)
	phase1A := string(stream.events[1].Payload)
	if strings.Contains(phase1A, `"truncated_reason"`) {
		t.Fatalf("Phase 1A downgrade leaked truncated_reason: %s", phase1A)
	}
	if !strings.Contains(phase1A, `"tokens_per_second"`) {
		t.Fatalf("Phase 1A downgrade dropped telemetry fields: %s", phase1A)
	}

	// Legacy Agent Service supporting neither: strips both telemetry and truncated_reason.
	d.modelResponseTelemetry.Store(false)
	d.modelResponseTruncation.Store(false)
	d.deliverRecordedOperationEvent(t.Context(), liveEvent)
	legacy := string(stream.events[2].Payload)
	if strings.Contains(legacy, `"truncated_reason"`) || strings.Contains(legacy, `"tokens_per_second"`) {
		t.Fatalf("legacy downgrade leaked optional fields: %s", legacy)
	}
}
