package deeplink

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"unicode/utf8"

	"pgregory.net/rapid"
)

// Covers commit: 13b3669e9
// Bug class:
// - deeplink-parse-and-build-safety

func expectedI18nKeyForReason(r Reason) string {
	switch r {
	case ReasonUnknownRoute:
		return "handoff.deeplink.unknown_action"
	case ReasonInvalidID, ReasonDuplicateParam, ReasonUnknownParam:
		return "handoff.deeplink.invalid_target"
	default:
		return "handoff.deeplink.invalid"
	}
}

func TestProperty_ParseFailsClosedOnAdversarialInputs_13b3669e9(t *testing.T) {
	unsafeChars := []string{
		"\x00", "\x07", "\r", "\n", "\x1f", "\x7f",
		"\u0080", "\u009f", "\u2028", "\u2029", "\uFEFF",
		"\u200E", "\u200F", "\u061C",
		"\u202A", "\u202E", "\u2066", "\u2069",
	}

	rapid.Check(t, func(t *rapid.T) {
		caseKind := rapid.IntRange(0, 10).Draw(t, "caseKind")
		var uri string
		switch caseKind {
		case 0:
			// C0/C1/BOM/bidi-override unsafe character inside valid-looking URI.
			bad := rapid.SampledFrom(unsafeChars).Draw(t, "unsafeChar")
			uri = "lingerx://talk?utterance=hello" + bad + "world"
		case 1:
			// Invalid UTF-8 byte sequence.
			uri = "lingerx://talk?utterance=abc" + string([]byte{0xff, 0xfe})
		case 2:
			// Fragment present.
			frag := rapid.StringMatching(`[a-z0-9]{0,12}`).Draw(t, "frag")
			uri = "lingerx://talk?source=widget#" + frag
		case 3:
			// Backslash in path.
			uri = "lingerx://room/abc\\def"
		case 4:
			// Raw or percent-encoded dot/slash/backslash traversal segments.
			seg := rapid.SampledFrom([]string{"..", ".", "%2e%2e", "%2E", "%2f", "%5c"}).Draw(t, "seg")
			uri = "lingerx://room/" + seg
		case 5:
			// Too many query parameters (> MaxQueryParams).
			count := rapid.IntRange(MaxQueryParams+1, MaxQueryParams+10).Draw(t, "paramCount")
			var parts []string
			for i := 0; i < count; i++ {
				parts = append(parts, fmt.Sprintf("p%d=1", i))
			}
			uri = "lingerx://pair?" + strings.Join(parts, "&")
		case 6:
			// Case-insensitive duplicate query keys.
			key := rapid.SampledFrom([]string{"host_id", "room_id", "event_id", "decision_id"}).Draw(t, "dupKey")
			uri = fmt.Sprintf("lingerx://approval?%s=abc1&%s=abc2", key, strings.ToUpper(key))
		case 7:
			// Unknown query key on strict route.
			unk := rapid.StringMatching(`x_[a-z]{3,10}`).Draw(t, "unkKey")
			uri = fmt.Sprintf("lingerx://talk?%s=val", unk)
		case 8:
			// Oversized URI (> MaxURILength).
			extra := rapid.IntRange(1, 256).Draw(t, "extraLen")
			uri = "lingerx://talk?utterance=" + strings.Repeat("a", MaxURILength+extra)
		case 9:
			// Unknown route host.
			route := rapid.StringMatching(`unknown_[a-z]{2,10}`).Draw(t, "unknownRoute")
			uri = "lingerx://" + route
		default:
			// Non-supported scheme or arbitrary garbage string.
			uri = rapid.OneOf(
				rapid.Just("https://example.com/talk"),
				rapid.Just("javascript:alert(1)"),
				rapid.String(),
			).Draw(t, "arbitrary")
			if IsSupportedScheme(uri) {
				uri = "http://" + uri
			}
		}

		_, err := Parse(uri)
		if err == nil {
			t.Fatalf("Parse unexpectedly accepted adversarial URI (case=%d): %q", caseKind, uri)
		}
		if !errors.Is(err, ErrInvalidURI) {
			t.Fatalf("Parse error does not wrap ErrInvalidURI: %v", err)
		}
		reason := ErrorReason(err)
		if reason == ReasonNone {
			t.Fatalf("ErrorReason returned ReasonNone for %v", err)
		}
		gotKey := ErrorI18nKey(err)
		wantKey := expectedI18nKeyForReason(reason)
		if gotKey != wantKey {
			t.Fatalf("ErrorI18nKey(%v) = %q, want %q (reason=%q)", err, gotKey, wantKey, reason)
		}
	})
}

func TestProperty_BuildersBoundsAndRoundTrip_13b3669e9(t *testing.T) {
	idGen := rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,40}`)
	srcGen := rapid.StringMatching(`[a-z0-9_-]{1,24}`)

	rapid.Check(t, func(t *rapid.T) {
		hostID := idGen.Draw(t, "hostID")
		roomID := idGen.Draw(t, "roomID")
		decisionID := idGen.Draw(t, "decisionID")
		briefingID := idGen.Draw(t, "briefingID")
		eventID := idGen.Draw(t, "eventID")
		source := srcGen.Draw(t, "source")

		// Generate multi-byte UTF-8 utterances including ASCII, escaped CJK (\u4e2d\u6587), and 4-byte emoji (\U0001F680).
		unit := rapid.SampledFrom([]string{"hello ", "\u4e2d\u6587", "\U0001F680", "task-123 "}).Draw(t, "unit")
		repeat := rapid.IntRange(0, 900).Draw(t, "repeat")
		utterance := strings.Repeat(unit, repeat)

		talkURI := BuildTalkURI(hostID, utterance, source)
		if len(talkURI) > MaxURILength {
			t.Fatalf("BuildTalkURI len=%d > MaxURILength=%d", len(talkURI), MaxURILength)
		}
		parsedURL, err := url.Parse(talkURI)
		if err != nil {
			t.Fatalf("url.Parse(BuildTalkURI): %v", err)
		}
		for k, vals := range parsedURL.Query() {
			for _, v := range vals {
				if len(v) > MaxQueryValueLength {
					t.Fatalf("BuildTalkURI query %q len=%d > MaxQueryValueLength=%d", k, len(v), MaxQueryValueLength)
				}
			}
		}
		talkLink, err := Parse(talkURI)
		if err != nil {
			t.Fatalf("Parse(BuildTalkURI) failed: %v (uri len=%d)", err, len(talkURI))
		}
		if talkLink.Kind != KindTalk || talkLink.HostID != hostID || talkLink.Source != source {
			t.Fatalf("Talk round-trip mismatch: %+v", talkLink)
		}
		if !utf8.ValidString(talkLink.Utterance) || utf8.RuneCountInString(talkLink.Utterance) > MaxUtteranceRunes {
			t.Fatalf("Talk round-trip utterance invalid or oversized")
		}

		// Briefing URI round-trip.
		briefURI := BuildBriefingSessionURI(briefingID, hostID)
		if len(briefURI) > MaxURILength {
			t.Fatalf("BuildBriefingSessionURI exceeded MaxURILength")
		}
		briefLink, err := Parse(briefURI)
		if err != nil || briefLink.Kind != KindBriefing || briefLink.BriefingID != briefingID || briefLink.HostID != hostID {
			t.Fatalf("Briefing round-trip failed: link=%+v err=%v", briefLink, err)
		}

		// Approval URI round-trip.
		appURI := BuildApprovalURI(decisionID, roomID, hostID, eventID)
		if len(appURI) > MaxURILength {
			t.Fatalf("BuildApprovalURI exceeded MaxURILength")
		}
		appLink, err := Parse(appURI)
		if err != nil || appLink.Kind != KindApproval || appLink.DecisionID != decisionID ||
			appLink.RoomID != roomID || appLink.HostID != hostID || appLink.EventID != eventID {
			t.Fatalf("Approval round-trip failed: link=%+v err=%v", appLink, err)
		}

		// Room URI round-trip.
		roomURI := BuildRoomURI(roomID, hostID, eventID)
		if len(roomURI) > MaxURILength {
			t.Fatalf("BuildRoomURI exceeded MaxURILength")
		}
		roomLink, err := Parse(roomURI)
		if err != nil || roomLink.Kind != KindRoom || roomLink.RoomID != roomID ||
			roomLink.HostID != hostID || roomLink.EventID != eventID {
			t.Fatalf("Room round-trip failed: link=%+v err=%v", roomLink, err)
		}
	})
}
