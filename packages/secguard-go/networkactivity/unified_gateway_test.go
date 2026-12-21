package networkactivity

import "testing"

func TestRecordUnifiedGatewayEvent(t *testing.T) {
	var ledger Ledger
	ledger.RecordUnifiedGatewayEvent("messages", "inkling-2-mini", "local", "complete", 512, 2048)
	ledger.RecordUnifiedGatewayEvent("chat", "qwen3.5-9b", "lan", "complete", 128, 1024)
	ledger.RecordUnifiedGatewayEvent("chat", "bad target with spaces?key=sk-lx-secret", "local", "blocked", 999, 999)
	ledger.RecordUnifiedGatewayEvent("chat", "sk-lx-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcde", "local", "failed", 0, 128)

	events := ledger.Snapshot("")
	if len(events) != 4 {
		t.Fatalf("expected 4 events, got %d", len(events))
	}
	if events[0].Source != SourceUnifiedGateway || events[0].Kind != "prompt" || events[0].Boundary != "local" || events[0].Target != "inkling-2-mini" || events[0].Sent != 512 || events[0].Received != 2048 || events[0].State != "complete" {
		t.Fatalf("unexpected first event: %+v", events[0])
	}
	if events[1].Boundary != "lan" || events[1].Target != "qwen3.5-9b" {
		t.Fatalf("unexpected second event: %+v", events[1])
	}
	if events[2].Boundary != "blocked" || events[2].State != "blocked" || events[2].Target != unifiedGatewayFallbackTarget || events[2].Sent != 0 || events[2].Received != 0 {
		t.Fatalf("expected sanitized zero-byte blocked event, got %+v", events[2])
	}
	if events[3].Target != unifiedGatewayFallbackTarget {
		t.Fatalf("expected secret-like target to be sanitized, got %+v", events[3])
	}
}
