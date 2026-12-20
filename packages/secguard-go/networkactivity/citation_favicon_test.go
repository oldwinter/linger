package networkactivity

import "testing"

func TestRecordCitationFaviconDownstreamAndBlocked(t *testing.T) {
	var ledger Ledger

	ledger.RecordCitationFaviconDownstream("https://Docs.Example.ORG/secret/path?token=abc#frag", 2048, "complete")
	ledger.RecordCitationFaviconDownstream("vite.dev", -42, "failed")
	ledger.RecordCitationFaviconBlocked("internal.example.org/private", ReasonBlockedByAirgap)
	ledger.RecordCitationFaviconBlocked("rebind.example.net", "ssrf_blocked")

	events := ledger.Snapshot("")
	if len(events) != 4 {
		t.Fatalf("expected 4 recorded events, got %d", len(events))
	}

	first := events[0]
	if first.Source != SourceCitationFavicon || first.Kind != "image" {
		t.Fatalf("unexpected source/kind: %+v", first)
	}
	if first.Target != "docs.example.org" {
		t.Fatalf("expected sanitized host target docs.example.org, got %q", first.Target)
	}
	if first.Boundary != "internet" || first.Sent != 0 || first.Received != 2048 || first.State != "complete" {
		t.Fatalf("unexpected first event fields: %+v", first)
	}

	second := events[1]
	if second.Target != "vite.dev" || second.Sent != 0 || second.Received != 0 || second.State != "failed" {
		t.Fatalf("unexpected second event fields: %+v", second)
	}

	third := events[2]
	if third.Source != SourceCitationFavicon || third.Kind != "image" || third.Target != "internal.example.org" ||
		third.Boundary != "blocked" || third.State != "blocked" || third.Reason != ReasonBlockedByAirgap ||
		third.Sent != 0 || third.Received != 0 {
		t.Fatalf("unexpected airgap blocked event: %+v", third)
	}

	fourth := events[3]
	if fourth.Target != "rebind.example.net" || fourth.State != "blocked" || fourth.Reason != "ssrf_blocked" {
		t.Fatalf("unexpected ssrf blocked event: %+v", fourth)
	}
}
