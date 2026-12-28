package networkactivity

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestRecordAtlasVideoDownstreamAndBlocked(t *testing.T) {
	l := &Ledger{nowMilli: func() int64 { return pinnedTimestampWithPort8443 }}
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
		events[0].State != "complete" ||
		events[0].At != pinnedTimestampWithPort8443 {
		t.Fatalf("unexpected internet downstream event: %+v", events[0])
	}

	if events[1].Source != SourceAtlasVideo ||
		events[1].Kind != "image" ||
		events[1].Target != "127.0.0.1" ||
		events[1].Boundary != "local" ||
		events[1].Sent != 0 ||
		events[1].Received != 42_100 ||
		events[1].State != "complete" ||
		events[1].At != pinnedTimestampWithPort8443 {
		t.Fatalf("unexpected local downstream event: %+v", events[1])
	}

	if events[2].Target != "\u2026" ||
		events[2].Boundary != "unknown" ||
		events[2].Received != 0 ||
		events[2].State != "failed" ||
		events[2].At != pinnedTimestampWithPort8443 {
		t.Fatalf("unexpected invalid host event: %+v", events[2])
	}

	if events[3].Source != SourceAtlasVideo ||
		events[3].Kind != "video" ||
		events[3].Target != "pub-demo.r2.dev" ||
		events[3].Boundary != "blocked" ||
		events[3].State != "blocked" ||
		events[3].Reason != ReasonBlockedByAirgap ||
		events[3].Sent != 0 ||
		events[3].Received != 0 ||
		events[3].At != pinnedTimestampWithPort8443 {
		t.Fatalf("unexpected blocked event: %+v", events[3])
	}

	encoded, err := json.Marshal(events)
	if err != nil {
		t.Fatal(err)
	}
	secrets := []string{"user", "pw", "sig=secret", "tok=hidden", "lingerx-v0.9.0-atlas.mp4", "8443", "18080"}
	assertNoSensitiveLeaks(t, encoded, secrets, pinnedTimestampWithPort8443)

	// Guard against regression: bypassing redaction on any recorded event must
	// still fail the leak check immediately.
	unredacted := append([]Event(nil), events...)
	unredacted[0].Target = "media.lingerx.example:8443"
	unredactedEncoded, err := json.Marshal(unredacted)
	if err != nil {
		t.Fatal(err)
	}
	if err := checkEncodedEventsForLeaks(unredactedEncoded, secrets, pinnedTimestampWithPort8443); err == nil {
		t.Fatal("expected unredacted target port to fail leak assertion")
	}
}

func TestRecordAtlasVideoPinnedTimestampsWithPortSubstrings(t *testing.T) {
	secrets := []string{"user", "pw", "sig=secret", "tok=hidden", "lingerx-v0.9.0-atlas.mp4", "8443", ":8443", "18080"}
	for _, tc := range []struct {
		name string
		at   int64
	}{
		{name: "timestamp containing 8443", at: pinnedTimestampWithPort8443},
		{name: "timestamp containing 18080", at: pinnedTimestampWithPort18080},
	} {
		t.Run(tc.name, func(t *testing.T) {
			l := &Ledger{nowMilli: func() int64 { return tc.at }}
			l.RecordAtlasVideoDownstream("https://user:pw@media.lingerx.example:8443/v0.9.0/lingerx-v0.9.0-atlas.mp4?sig=secret", "video", 8_421_120, "complete")
			l.RecordAtlasVideoDownstream("127.0.0.1:18080", "poster", 42_100, "complete")
			l.RecordAtlasVideoBlocked("https://pub-demo.r2.dev/v0.9.0/lingerx-v0.9.0-atlas.mp4?tok=hidden", "video", ReasonBlockedByAirgap)

			encoded, err := json.Marshal(l.Snapshot(""))
			if err != nil {
				t.Fatal(err)
			}
			assertNoSensitiveLeaks(t, encoded, secrets, tc.at)
		})
	}
}

func TestAtlasVideoLeakAssertionCounterexamples(t *testing.T) {
	secrets := []string{"user", "pw", "sig=secret", "tok=hidden", "lingerx-v0.9.0-atlas.mp4", "8443", ":8443", "18080"}

	// Positive counterexample: properly redacted event whose numeric timestamp
	// contains "8443" passes strictly.
	validPayload := []byte(`[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"media.lingerx.example","boundary":"internet","sent":0,"received":8421120,"estimated":false,"state":"complete"}]`)
	assertNoSensitiveLeaks(t, validPayload, secrets, pinnedTimestampWithPort8443)

	// Negative counterexamples: real leaks and crafted/corrupted "at" or "id"
	// fields must always be rejected.
	negativeCases := []struct {
		name        string
		payload     string
		wantErrPart string
	}{
		{
			name:        "leaked port in target string",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"media.lingerx.example:8443","boundary":"internet","sent":0,"received":100,"estimated":false,"state":"complete"}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "leaked url path and credentials in reason",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"pub-demo.r2.dev","boundary":"blocked","sent":0,"received":0,"estimated":false,"state":"blocked","reason":"https://user:pw@host/v0.9.0/lingerx-v0.9.0-atlas.mp4?tok=hidden"}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "leaked port in numeric payload field",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"media.lingerx.example","boundary":"internet","sent":0,"received":8443,"estimated":false,"state":"complete"}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "leaked port in nested object and nested at key",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"media.lingerx.example","meta":{"at":1798443842003,"url":"https://host:8443/path"}}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "leaked port in nested array",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"source":"atlas_video","kind":"video","target":"media.lingerx.example","extra":["ok","https://host:8443"]}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "leaked port in json key name",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"port_8443":1,"target":"media.lingerx.example"}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "unicode escaped port leak in string",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"target":"media.lingerx.example:\u0038\u0034\u0034\u0033"}]`,
			wantErrPart: "leaked sensitive component",
		},
		{
			name:        "crafted string at with digits",
			payload:     `[{"id":"0123456789abcdef01234567","at":"1798443842003","target":"media.lingerx.example"}]`,
			wantErrPart: "must be a JSON integer timestamp",
		},
		{
			name:        "crafted string at with url and port",
			payload:     `[{"id":"0123456789abcdef01234567","at":"http://host:8443","target":"media.lingerx.example"}]`,
			wantErrPart: "must be a JSON integer timestamp",
		},
		{
			name:        "crafted float at",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003.5,"target":"media.lingerx.example"}]`,
			wantErrPart: "canonical positive integer timestamp",
		},
		{
			name:        "crafted scientific notation at",
			payload:     `[{"id":"0123456789abcdef01234567","at":1.798443842003e12,"target":"media.lingerx.example"}]`,
			wantErrPart: "canonical positive integer timestamp",
		},
		{
			name:        "crafted object at",
			payload:     `[{"id":"0123456789abcdef01234567","at":{"port":8443},"target":"media.lingerx.example"}]`,
			wantErrPart: "must be a JSON integer timestamp",
		},
		{
			name:        "mismatched numeric at hiding raw port",
			payload:     `[{"id":"0123456789abcdef01234567","at":8443,"target":"media.lingerx.example"}]`,
			wantErrPart: "want pinned timestamp",
		},
		{
			name:        "duplicate at key smuggling string leak",
			payload:     `[{"id":"0123456789abcdef01234567","at":"http://host:8443","at":1798443842003,"target":"media.lingerx.example"}]`,
			wantErrPart: "must be a JSON integer timestamp",
		},
		{
			name:        "duplicate at key after valid timestamp",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"at":"http://host:8443","target":"media.lingerx.example"}]`,
			wantErrPart: "duplicate JSON key",
		},
		{
			name:        "missing at field",
			payload:     `[{"id":"0123456789abcdef01234567","target":"media.lingerx.example"}]`,
			wantErrPart: "missing required integer timestamp",
		},
		{
			name:        "crafted non-hex id smuggling url and port",
			payload:     `[{"id":"http://host:8443","at":1798443842003,"target":"media.lingerx.example"}]`,
			wantErrPart: "24-char lowercase hex nonce",
		},
		{
			name:        "crafted short numeric id",
			payload:     `[{"id":"8443","at":1798443842003,"target":"media.lingerx.example"}]`,
			wantErrPart: "24-char lowercase hex nonce",
		},
		{
			name:        "crafted non-positive at",
			payload:     `[{"id":"0123456789abcdef01234567","at":0,"target":"media.lingerx.example"}]`,
			wantErrPart: "canonical positive integer timestamp",
		},
		{
			name:        "trailing json token smuggling port",
			payload:     `[{"id":"0123456789abcdef01234567","at":1798443842003,"target":"media.lingerx.example"}] 8443`,
			wantErrPart: "unexpected trailing JSON",
		},
	}

	for _, tc := range negativeCases {
		t.Run(tc.name, func(t *testing.T) {
			err := checkEncodedEventsForLeaks([]byte(tc.payload), secrets, pinnedTimestampWithPort8443)
			if err == nil {
				t.Fatalf("expected leak/validation failure for %s, got nil", tc.name)
			}
			if !strings.Contains(err.Error(), tc.wantErrPart) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantErrPart)
			}
		})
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
