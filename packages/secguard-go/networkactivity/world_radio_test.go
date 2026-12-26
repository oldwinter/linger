package networkactivity

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"
)

func TestSanitizeWorldRadioHost(t *testing.T) {
	tests := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "plain public broadcast host",
			raw:  "ICE1.SomaFM.com",
			want: "ice1.somafm.com",
		},
		{
			name: "host with port and trailing dot",
			raw:  "stream.radio-france.fr.:8000",
			want: "stream.radio-france.fr",
		},
		{
			name: "full url strips userinfo port path query and fragment",
			raw:  "https://secretuser:secretpass@ICE2.SomaFM.com:8443/groovesalad-128-mp3?token=topsecret&session=42#live",
			want: "ice2.somafm.com",
		},
		{
			name: "schemeless url with userinfo and path",
			raw:  "alice:pwd@relay.radioparadise.com:8080/aac-320?key=hidden",
			want: "relay.radioparadise.com",
		},
		{
			name: "ipv4 literal with port",
			raw:  "93.184.216.34:8000",
			want: "93.184.216.34",
		},
		{
			name: "ipv6 literal bare",
			raw:  "2606:2800:220:1:248:1893:25c8:1946",
			want: "2606:2800:220:1:248:1893:25c8:1946",
		},
		{
			name: "ipv6 literal bracketed with port",
			raw:  "[2606:2800:220:1:248:1893:25c8:1946]:8000",
			want: "2606:2800:220:1:248:1893:25c8:1946",
		},
		{
			name: "ipv4-mapped ipv6 unmaps cleanly",
			raw:  "::ffff:93.184.216.34",
			want: "93.184.216.34",
		},
		{
			name: "zoned ipv6 rejected",
			raw:  "fe80::1%en0",
			want: "\u2026",
		},
		{
			name: "empty rejected",
			raw:  "   ",
			want: "\u2026",
		},
		{
			name: "underscore hostname rejected",
			raw:  "bad_host.example.com",
			want: "\u2026",
		},
		{
			name: "leading hyphen rejected",
			raw:  "-bad.example.com",
			want: "\u2026",
		},
		{
			name: "empty label rejected",
			raw:  "bad..example.com",
			want: "\u2026",
		},
		{
			name: "control character rejected",
			raw:  "ice1.somafm.com\r\nX-Inject: 1",
			want: "\u2026",
		},
		{
			name: "decimal integer ip rejected",
			raw:  "2130706433",
			want: "\u2026",
		},
		{
			name: "hex integer ip rejected",
			raw:  "0x7f000001",
			want: "\u2026",
		},
		{
			name: "overlong hostname rejected",
			raw:  strings.Repeat("a", 60) + "." + strings.Repeat("b", 60) + "." + strings.Repeat("c", 60) + "." + strings.Repeat("d", 60) + ".example.com",
			want: "\u2026",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := sanitizeWorldRadioHost(tc.raw); got != tc.want {
				t.Fatalf("sanitizeWorldRadioHost(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestRecordWorldRadioDownstreamAndBlocked(t *testing.T) {
	l := &Ledger{}
	l.RecordWorldRadioDownstream("https://user:pw@ICE1.SomaFM.com:8000/groovesalad?token=leak#frag", 65536, "active")
	l.RecordWorldRadioDownstream("ice1.somafm.com", 4096, "done")
	l.RecordWorldRadioDownstream("bad host !!", -10, "error")
	l.RecordWorldRadioBlocked("https://stream.radio.example:8443/live?secret=nope")

	events := l.Snapshot("")
	if len(events) != 4 {
		t.Fatalf("got %d events, want 4: %+v", len(events), events)
	}

	if events[0].Source != SourceWorldRadio ||
		events[0].Kind != "audio" ||
		events[0].Target != "ice1.somafm.com" ||
		events[0].Boundary != "internet" ||
		!IsAuditableBoundary(events[0].Boundary) ||
		events[0].Sent != 0 ||
		events[0].Received != 65536 ||
		events[0].State != "active" {
		t.Fatalf("unexpected active event: %+v", events[0])
	}

	if events[1].Source != SourceWorldRadio ||
		events[1].Target != "ice1.somafm.com" ||
		events[1].Boundary != "internet" ||
		events[1].Sent != 0 ||
		events[1].Received != 4096 ||
		events[1].State != "complete" {
		t.Fatalf("unexpected complete event: %+v", events[1])
	}

	if events[2].Target != "\u2026" ||
		events[2].Sent != 0 ||
		events[2].Received != 0 ||
		events[2].State != "failed" {
		t.Fatalf("unexpected failed event: %+v", events[2])
	}

	if events[3].Source != SourceWorldRadio ||
		events[3].Kind != "audio" ||
		events[3].Target != "stream.radio.example" ||
		events[3].Boundary != "blocked" ||
		events[3].Sent != 0 ||
		events[3].Received != 0 ||
		events[3].State != "blocked" {
		t.Fatalf("unexpected blocked event: %+v", events[3])
	}

	encoded, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	var decoded []map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	hexOrUUIDPattern := regexp.MustCompile(`^[0-9a-fA-F-]+$`)
	secrets := []string{"user", "pw", "groovesalad", "leak", "frag", "secret", "nope", "8000", "8443"}
	for i, item := range decoded {
		id, ok := item["id"].(string)
		if !ok || id == "" || !hexOrUUIDPattern.MatchString(id) {
			t.Fatalf("event[%d] expected strict hex/UUID id, got %#v", i, item["id"])
		}
		if at, ok := item["at"].(float64); !ok || at <= 0 {
			t.Fatalf("event[%d] missing positive timestamp: %+v", i, item)
		}
		for field, value := range item {
			if field == "id" || field == "at" {
				continue
			}
			rendered := fmt.Sprint(value)
			for _, secret := range secrets {
				if strings.Contains(rendered, secret) {
					t.Fatalf("event[%d].%s leaked sensitive URL component %q: %q", i, field, secret, rendered)
				}
			}
		}
	}
}

func TestDeviceWorldRadioConvenienceWrappers(t *testing.T) {
	Device.Clear("")
	t.Cleanup(func() { Device.Clear("") })

	RecordWorldRadioDownstream("stream.fip.fr:443", 1024, "active")
	RecordWorldRadioBlocked("stream.fip.fr:443")

	events := Device.Snapshot("")
	if len(events) != 2 {
		t.Fatalf("got %d Device events, want 2: %+v", len(events), events)
	}
	if events[0].Source != SourceWorldRadio || events[0].Target != "stream.fip.fr" || events[0].Sent != 0 || events[0].Received != 1024 {
		t.Fatalf("unexpected Device downstream event: %+v", events[0])
	}
	if events[1].Source != SourceWorldRadio || events[1].Target != "stream.fip.fr" || events[1].Boundary != "blocked" || events[1].State != "blocked" || events[1].Sent != 0 || events[1].Received != 0 {
		t.Fatalf("unexpected Device blocked event: %+v", events[1])
	}
}
