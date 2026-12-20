package networkactivity

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRecordAtlasVideoDownstreamAndBlocked(t *testing.T) {
	l := &Ledger{}
	l.RecordAtlasVideoDownstream("https://user:pw@media.lingerx.example:8443/v0.9.0/lingerx-v0.9.0-atlas.mp4?sig=secret", "video", 8_421_120, "complete")
	l.RecordAtlasVideoDownstream("127.0.0.1:18080", "poster", 42_100, "complete")
	l.RecordAtlasVideoDownstream("bad host !!", "video", -5, "error")
	l.RecordAtlasVideoBlocked("https://pub-demo.r2.dev/v0.9.0/lingerx-v0.9.0-atlas.mp4?tok=hidden", "video", ReasonBlockedByAirgap)

	events := l.Snapshot("")
	if len(events) != 4 {
		t.Fatalf("got %d events, want 4: %+v", len(events), events)
	}

	if events[0].Source != SourceAtlasVideo ||
		events[0].Kind != "video" ||
		events[0].Target != "media.lingerx.example" ||
		events[0].Boundary != "internet" ||
		events[0].Sent != 0 ||
		events[0].Received != 8_421_120 ||
		events[0].State != "complete" {
		t.Fatalf("unexpected internet downstream event: %+v", events[0])
	}

	if events[1].Source != SourceAtlasVideo ||
		events[1].Kind != "image" ||
		events[1].Target != "127.0.0.1" ||
		events[1].Boundary != "local" ||
		events[1].Sent != 0 ||
		events[1].Received != 42_100 ||
		events[1].State != "complete" {
		t.Fatalf("unexpected local downstream event: %+v", events[1])
	}

	if events[2].Target != "\u2026" ||
		events[2].Boundary != "unknown" ||
		events[2].Received != 0 ||
		events[2].State != "failed" {
		t.Fatalf("unexpected invalid host event: %+v", events[2])
	}

	if events[3].Source != SourceAtlasVideo ||
		events[3].Kind != "video" ||
		events[3].Target != "pub-demo.r2.dev" ||
		events[3].Boundary != "blocked" ||
		events[3].State != "blocked" ||
		events[3].Reason != ReasonBlockedByAirgap ||
		events[3].Sent != 0 ||
		events[3].Received != 0 {
		t.Fatalf("unexpected blocked event: %+v", events[3])
	}

	encoded, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{"user", "pw", "sig=secret", "tok=hidden", "lingerx-v0.9.0-atlas.mp4", "8443", "18080"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatalf("event payload leaked sensitive component %q: %s", secret, string(encoded))
		}
	}
}

func TestDeviceAtlasVideoConvenienceWrappers(t *testing.T) {
	Device.Clear("")
	t.Cleanup(func() { Device.Clear("") })

	RecordAtlasVideoDownstream("cdn.lingerx.dev", "video", 2048, "complete")
	RecordAtlasVideoBlocked("cdn.lingerx.dev", "poster", ReasonBlockedByAirgap)

	events := Device.Snapshot("")
	if len(events) != 2 {
		t.Fatalf("got %d Device events, want 2: %+v", len(events), events)
	}
	if events[0].Source != SourceAtlasVideo || events[0].Kind != "video" || events[0].Target != "cdn.lingerx.dev" || events[0].Received != 2048 {
		t.Fatalf("unexpected Device downstream event: %+v", events[0])
	}
	if events[1].Source != SourceAtlasVideo || events[1].Kind != "image" || events[1].Boundary != "blocked" || events[1].Reason != ReasonBlockedByAirgap {
		t.Fatalf("unexpected Device blocked event: %+v", events[1])
	}
}
