package networkactivity

import "testing"

func TestRecordBrowserNavigationStripsPathsQueriesAndCredentials(t *testing.T) {
	var ledger Ledger
	ledger.RecordBrowserNavigation(
		Scope{Room: "room-1", Turn: "run-1"},
		"https://alice:secret@app.example.com:8443/private/settings?token=abc123#frag",
		"complete",
	)
	events := ledger.Snapshot("")
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1", len(events))
	}
	ev := events[0]
	if ev.Source != SourceBrowser || ev.Kind != "url" {
		t.Fatalf("unexpected source/kind: %+v", ev)
	}
	if ev.Target != "app.example.com" {
		t.Fatalf("Target = %q, want app.example.com", ev.Target)
	}
	if ev.Boundary != "internet" || ev.State != "complete" {
		t.Fatalf("Boundary/State = %q/%q, want internet/complete", ev.Boundary, ev.State)
	}
	if ev.Room != "room-1" || ev.Turn != "run-1" {
		t.Fatalf("Room/Turn = %q/%q, want room-1/run-1", ev.Room, ev.Turn)
	}
}

func TestRecordBrowserNavigationBoundariesAndAirgapBlocked(t *testing.T) {
	var ledger Ledger
	ledger.RecordBrowserNavigation(Scope{}, "http://127.0.0.1:3000/local", "active")
	ledger.RecordBrowserNavigation(Scope{}, "http://192.168.1.50/router", "complete")
	ledger.RecordBrowserBlocked(Scope{Room: "room-2"}, "https://news.example.org/login?code=999", ReasonBlockedByAirgap)

	events := ledger.Snapshot("")
	if len(events) != 3 {
		t.Fatalf("got %d events, want 3", len(events))
	}
	if events[0].Boundary != "local" || events[0].Target != "127.0.0.1" {
		t.Fatalf("loopback event = %+v, want local/127.0.0.1", events[0])
	}
	if events[1].Boundary != "lan" || events[1].Target != "192.168.1.50" {
		t.Fatalf("lan event = %+v, want lan/192.168.1.50", events[1])
	}
	if events[2].Boundary != "blocked" || events[2].State != "blocked" || events[2].Reason != ReasonBlockedByAirgap {
		t.Fatalf("blocked event = %+v, want blocked/blocked/%s", events[2], ReasonBlockedByAirgap)
	}
	if events[2].Target != "news.example.org" {
		t.Fatalf("blocked target = %q, want news.example.org", events[2].Target)
	}
	if events[2].Sent != 0 || events[2].Received != 0 {
		t.Fatalf("blocked event must transfer 0 bytes, got sent=%d recv=%d", events[2].Sent, events[2].Received)
	}
}
