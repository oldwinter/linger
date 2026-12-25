package activitysummary

import (
	"strings"
	"testing"
)

func TestSegmentKeyDeterministicOrderAndTrimming(t *testing.T) {
	k1 := SegmentKey("linger", []string{"msg_1", "msg_2", "msg_3"})
	k2 := SegmentKey("linger", []string{"  msg_1 ", "", "   ", "msg_2", "msg_3\t"})
	if k1 != k2 {
		t.Fatalf("whitespace/empty normalization mismatch: %q != %q", k1, k2)
	}
	if !strings.HasPrefix(k1, "linger:") || len(k1) != len("linger:")+16 {
		t.Fatalf("unexpected segment key format: %q", k1)
	}

	// Order-sensitive: swapping two IDs must change the digest.
	swapped := SegmentKey("linger", []string{"msg_2", "msg_1", "msg_3"})
	if swapped == k1 {
		t.Fatalf("SegmentKey must be order-sensitive, got identical key %q", swapped)
	}

	// Scope-sensitive: different scopes must yield different keys.
	otherScope := SegmentKey("herdr", []string{"msg_1", "msg_2", "msg_3"})
	if otherScope == k1 || !strings.HasPrefix(otherScope, "herdr:") {
		t.Fatalf("SegmentKey must isolate scopes: %q vs %q", otherScope, k1)
	}

	// Empty or whitespace-only IDs produce empty string.
	if got := SegmentKey("linger", []string{"", "  "}); got != "" {
		t.Fatalf("expected empty key for blank IDs, got %q", got)
	}

	// Default scope when omitted.
	if got := SegmentKey("", []string{"msg_1", "msg_2", "msg_3"}); got != k1 {
		t.Fatalf("default scope mismatch: %q != %q", got, k1)
	}
}

func TestSegmentKeyGoldenVectorsMatchTypeScript(t *testing.T) {
	// Cross-checked against the exact SHA-256("linger:msg-1|msg-2") hex prefix
	// in apps/web/src/features/rooms/chat/activity-group/summary-lingerx/summary-lingerx.test.tsx.
	got := SegmentKey("linger", []string{"msg-1", "msg-2"})
	const want = "linger:f5ae7ce76d1ae8bf"
	if got != want {
		t.Fatalf("golden vector mismatch: got %q, want %q", got, want)
	}

	// Cross-tier BOM (U+FEFF) and NEL (U+0085) edge whitespace must trim
	// identically in Go and TypeScript so segment keys and signatures never drift.
	bomAndNel := SegmentKey("\uFEFFlinger\u0085", []string{"\uFEFFmsg-1\u0085", "\uFEFF\u0085", "\u0085msg-2\uFEFF"})
	if bomAndNel != want {
		t.Fatalf("BOM/NEL cross-tier vector mismatch: got %q, want %q", bomAndNel, want)
	}
	if blank := SegmentKey("linger", []string{"\uFEFF", "\u0085", "\uFEFF \u0085"}); blank != "" {
		t.Fatalf("BOM/NEL-only IDs must produce empty key, got %q", blank)
	}

	sigBase := EntrySignature([]Entry{{ID: "msg-1", Kind: "agent_progress", Status: "completed"}})
	sigBOM := EntrySignature([]Entry{{ID: "\uFEFFmsg-1\u0085", Kind: "\u0085agent_progress\uFEFF", Status: "\uFEFFcompleted\u0085"}})
	if sigBase == "" || sigBOM != sigBase {
		t.Fatalf("EntrySignature BOM/NEL mismatch: got %q, want %q", sigBOM, sigBase)
	}
}
