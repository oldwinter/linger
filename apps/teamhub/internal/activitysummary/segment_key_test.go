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
}
