package networkactivity

import "testing"

func TestRecordUnifiedGatewayEvent(t *testing.T) {
	var ledger Ledger
	ledger.RecordUnifiedGatewayEvent("messages", "inkling-2-mini", "local", "complete", 512, 2048)
	ledger.RecordUnifiedGatewayEvent("chat", "qwen3.5-9b", "lan", "complete", 128, 1024)
	ledger.RecordUnifiedGatewayEvent("chat", "bad target with spaces?key=sk-lx-secret", "local", "blocked", 999, 999)
	ledger.RecordUnifiedGatewayEvent("chat", "sk-lx-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcde", "local", "failed", 0, 128)
	ledger.RecordUnifiedGatewayEvent("embeddings", "qwen3-embedding-0.6b", "local", "complete", 256, 4096)
	ledger.RecordUnifiedGatewayEvent("audio_transcription", "sensevoice-small", "local", "complete", 128, 32768)
	ledger.RecordUnifiedGatewayEvent("audio_speech", "kokoro-v1.0-int8", "lan", "complete", 65536, 96)
	ledger.RecordUnifiedGatewayEvent("image_generation", "flux2-klein-4b", "local", "complete", 131072, 256)
	ledger.RecordUnifiedGatewayEvent("ocr", "pp-ocrv6-medium", "local", "complete", 102400, 512)

	events := ledger.Snapshot("")
	if len(events) != 9 {
		t.Fatalf("expected 9 events, got %d", len(events))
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
	if events[4].Kind != "embeddings" || events[4].Target != "qwen3-embedding-0.6b" || events[4].Boundary != "local" {
		t.Fatalf("unexpected embeddings event: %+v", events[4])
	}
	if events[5].Kind != "audio_transcription" || events[5].Target != "sensevoice-small" || events[5].Boundary != "local" {
		t.Fatalf("unexpected audio_transcription event: %+v", events[5])
	}
	if events[6].Kind != "audio_speech" || events[6].Target != "kokoro-v1.0-int8" || events[6].Boundary != "lan" {
		t.Fatalf("unexpected audio_speech event: %+v", events[6])
	}
	if events[7].Kind != "image_generation" || events[7].Target != "flux2-klein-4b" || events[7].Boundary != "local" || events[7].Sent != 131072 || events[7].Received != 256 {
		t.Fatalf("unexpected image_generation event: %+v", events[7])
	}
	if events[8].Kind != "ocr" || events[8].Target != "pp-ocrv6-medium" || events[8].Boundary != "local" {
		t.Fatalf("unexpected ocr event: %+v", events[8])
	}
}
