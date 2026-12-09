package mobilepush

import (
	"net/url"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

func isForbiddenLiveActivityRune(r rune) bool {
	if r == 0x061C || r == 0x200E || r == 0x200F ||
		(r >= 0x202A && r <= 0x202E) ||
		(r >= 0x2066 && r <= 0x2069) {
		return true
	}
	return r < 0x20 || r == 0x7f || unicode.IsControl(r)
}

// Regression commits: a8b03f40c
func TestPropertyLiveActivitySanitizeGrantAndURL(t *testing.T) {
	t.Parallel()

	bidiRunes := []rune{
		0x061C, 0x200E, 0x200F,
		0x202A, 0x202B, 0x202C, 0x202D, 0x202E,
		0x2066, 0x2067, 0x2068, 0x2069,
	}
	ctrlRunes := []rune{0x00, 0x01, 0x07, 0x08, 0x0b, 0x0c, 0x1b, 0x1f, 0x7f, 0x85, 0x9f, '\u2028', '\u2029'}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. SanitizeLiveActivityLabel removes all BiDi and control runes, produces valid UTF-8 <= 32 runes.
		parts := rapid.IntRange(1, 8).Draw(rt, "label_parts")
		var sb strings.Builder
		for range parts {
			kind := rapid.IntRange(0, 6).Draw(rt, "part_kind")
			switch kind {
			case 0:
				sb.WriteString(rapid.String().Draw(rt, "arb_str"))
			case 1:
				sb.WriteRune(rapid.SampledFrom(bidiRunes).Draw(rt, "bidi"))
			case 2:
				sb.WriteRune(rapid.SampledFrom(ctrlRunes).Draw(rt, "ctrl"))
			case 3:
				sb.Write([]byte{0xff, 0xfe, 0xc3, 0x28})
			case 4:
				sb.WriteString(" https://secret.example.com/" + rapid.StringMatching(`[a-z0-9]{4,10}`).Draw(rt, "url_tok") + " ")
			case 5:
				sb.WriteString(" /Users/" + rapid.StringMatching(`[a-z]{3,8}`).Draw(rt, "unix_user") + "/key.pem ")
			case 6:
				sb.WriteString(" C:\\Users\\" + rapid.StringMatching(`[a-z]{3,8}`).Draw(rt, "win_user") + "\\secret ")
			}
		}
		gotLabel := SanitizeLiveActivityLabel(sb.String())
		if !utf8.ValidString(gotLabel) {
			rt.Fatalf("SanitizeLiveActivityLabel returned invalid UTF-8: %x", gotLabel)
		}
		if n := utf8.RuneCountInString(gotLabel); n > maxLiveActivityLabelRunes {
			rt.Fatalf("SanitizeLiveActivityLabel rune count %d > %d", n, maxLiveActivityLabelRunes)
		}
		for _, r := range gotLabel {
			if isForbiddenLiveActivityRune(r) {
				rt.Fatalf("SanitizeLiveActivityLabel retained forbidden rune U+%04X in %q", r, gotLabel)
			}
		}
		if gotLabel != strings.TrimSpace(gotLabel) || strings.Contains(gotLabel, "  ") {
			rt.Fatalf("SanitizeLiveActivityLabel did not normalize whitespace: %q", gotLabel)
		}

		// 2. SelectLiveActivityGrant: update/end NEVER returns push_to_start on iOS (or any platform).
		event := rapid.SampledFrom([]string{
			LiveActivityEventStart,
			LiveActivityEventUpdate,
			LiveActivityEventEnd,
			"",
			"unknown",
		}).Draw(rt, "event")
		platform := rapid.SampledFrom([]string{"ios", "iOS", "IOS", "android", "Android", "ANDROID", "", "web"}).Draw(rt, "platform")
		handoffEnabled := rapid.Bool().Draw(rt, "handoff_enabled")
		grantGen := rapid.SampledFrom([]string{"", "   ", "grant_pts", "grant_act", "grant_fcm"})
		target := store.ListLiveActivityTargetsForAccountRow{
			ID:                  "phone_1",
			Platform:            platform,
			HandoffEnabled:      handoffEnabled,
			PushToStartGrant:    grantGen.Draw(rt, "pts_grant"),
			ActiveActivityGrant: grantGen.Draw(rt, "act_grant"),
			PushGrant:           grantGen.Draw(rt, "push_grant"),
		}

		selected := SelectLiveActivityGrant(event, target)
		isAndroid := strings.EqualFold(strings.TrimSpace(platform), "android")
		pts := strings.TrimSpace(target.PushToStartGrant)
		act := strings.TrimSpace(target.ActiveActivityGrant)
		fcm := strings.TrimSpace(target.PushGrant)

		if !handoffEnabled {
			if selected.Grant != "" || selected.Kind != LiveActivityGrantKindNone {
				rt.Fatalf("disabled handoff returned grant=%+v", selected)
			}
		} else {
			switch event {
			case LiveActivityEventUpdate, LiveActivityEventEnd:
				if selected.Kind == LiveActivityGrantKindPushToStart {
					rt.Fatalf("SelectLiveActivityGrant(%q, platform=%q) illegally returned push_to_start", event, platform)
				}
				switch {
				case act != "":
					if selected.Kind != LiveActivityGrantKindActivityUpdate || selected.Grant != act {
						rt.Fatalf("update/end with active grant got %+v, want activity_update/%q", selected, act)
					}
				case isAndroid && fcm != "":
					if selected.Kind != LiveActivityGrantKindAndroidFallback || selected.Grant != fcm {
						rt.Fatalf("android update/end fallback got %+v, want android_fallback/%q", selected, fcm)
					}
				default:
					if selected.Grant != "" || selected.Kind != LiveActivityGrantKindNone {
						rt.Fatalf("update/end without eligible grant got %+v, want empty", selected)
					}
				}
			case LiveActivityEventStart:
				switch {
				case pts != "":
					if selected.Kind != LiveActivityGrantKindPushToStart || selected.Grant != pts {
						rt.Fatalf("start with push_to_start got %+v, want push_to_start/%q", selected, pts)
					}
				case isAndroid && fcm != "":
					if selected.Kind != LiveActivityGrantKindAndroidFallback || selected.Grant != fcm {
						rt.Fatalf("android start fallback got %+v, want android_fallback/%q", selected, fcm)
					}
				default:
					if selected.Grant != "" || selected.Kind != LiveActivityGrantKindNone {
						rt.Fatalf("start without eligible grant got %+v, want empty", selected)
					}
				}
			default:
				if selected.Grant != "" || selected.Kind != LiveActivityGrantKindNone {
					rt.Fatalf("unknown event %q returned %+v, want empty", event, selected)
				}
			}
		}

		// 3. ResolveLiveActivityServiceURL and parseHTTPSPushServiceURL enforce credential-free HTTPS URLs.
		genURL := func(label string) string {
			kind := rapid.IntRange(0, 7).Draw(rt, label+"_kind")
			host := rapid.SampledFrom([]string{"relay.example.com", "push.heylinger.com:8443", "evil.example.net"}).Draw(rt, label+"_host")
			switch kind {
			case 0:
				return ""
			case 1:
				return "https://" + host + rapid.SampledFrom([]string{"", "/v1/push"}).Draw(rt, label+"_path")
			case 2:
				return "HTTPS://" + strings.ToUpper(host)
			case 3:
				return "http://" + host
			case 4:
				return "https://user:pass@" + host
			case 5:
				return "https://" + host + "?token=secret"
			case 6:
				return "https://" + host + "#frag"
			default:
				return rapid.SampledFrom([]string{"https://", "wss://" + host, "://bad", "not-a-url", "ftp://" + host}).Draw(rt, label+"_bad")
			}
		}

		targetURL := genURL("target_url")
		defaultURL := genURL("default_url")
		resolved := ResolveLiveActivityServiceURL(targetURL, defaultURL)

		if resolved != "" {
			parsed, err := url.Parse(resolved)
			if err != nil {
				rt.Fatalf("ResolveLiveActivityServiceURL returned unparseable URL %q: %v", resolved, err)
			}
			if !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
				rt.Fatalf("ResolveLiveActivityServiceURL returned non-compliant URL %q", resolved)
			}
			if _, ok := parseHTTPSPushServiceURL(resolved); !ok {
				rt.Fatalf("parseHTTPSPushServiceURL rejected resolved URL %q", resolved)
			}
			if strings.TrimSpace(defaultURL) != "" {
				defParsed, defOK := parseHTTPSPushServiceURL(defaultURL)
				if !defOK {
					rt.Fatalf("resolved %q despite invalid defaultURL %q", resolved, defaultURL)
				}
				if !strings.EqualFold(parsed.Host, defParsed.Host) {
					rt.Fatalf("resolved host %q does not match default host %q", parsed.Host, defParsed.Host)
				}
			}
		} else {
			// Verify rejection was justified.
			defParsed, defOK := parseHTTPSPushServiceURL(defaultURL)
			tgtParsed, tgtOK := parseHTTPSPushServiceURL(targetURL)
			if strings.TrimSpace(defaultURL) == "" && tgtOK {
				rt.Fatalf("ResolveLiveActivityServiceURL rejected valid target %q with empty default", targetURL)
			}
			if defOK && strings.TrimSpace(targetURL) == "" {
				rt.Fatalf("ResolveLiveActivityServiceURL rejected valid default %q with empty target", defaultURL)
			}
			if defOK && tgtOK && strings.EqualFold(defParsed.Host, tgtParsed.Host) {
				rt.Fatalf("ResolveLiveActivityServiceURL rejected matching target %q and default %q", targetURL, defaultURL)
			}
		}
	})
}

// Regression commits: a8b03f40c
func TestPropertyLiveActivitySanitizeLabelBidiURLAndPathSmuggling(t *testing.T) {
	t.Parallel()
	bidiOrCtrl := []rune{0x00, 0x061C, 0x200E, 0x202E, 0x2066}
	rapid.Check(t, func(rt *rapid.T) {
		inject := string(rapid.SampledFrom(bidiOrCtrl).Draw(rt, "inject"))
		tok := rapid.StringMatching(`[a-z0-9]{4,8}`).Draw(rt, "tok")
		raw := "ht" + inject + "tps://ex.co/" + tok
		got := SanitizeLiveActivityLabel(raw)
		if strings.Contains(got, "https://") || strings.Contains(got, tok) {
			rt.Fatalf("BiDi/control rune inside URL scheme bypassed SanitizeLiveActivityLabel: raw=%q -> got=%q", raw, got)
		}
		if again := SanitizeLiveActivityLabel(got); again != got {
			rt.Fatalf("SanitizeLiveActivityLabel not idempotent: first=%q second=%q", got, again)
		}
		// Also verify Windows and Unix paths with embedded BiDi/control runes are stripped idempotently.
		winRaw := "C" + inject + ":\\Users\\" + tok
		winGot := SanitizeLiveActivityLabel(winRaw)
		if strings.Contains(winGot, tok) || SanitizeLiveActivityLabel(winGot) != winGot {
			rt.Fatalf("BiDi/control rune inside Windows path bypassed SanitizeLiveActivityLabel: raw=%q -> got=%q", winRaw, winGot)
		}
		unixRaw := inject + "/Users/" + tok + "/secret"
		unixGot := SanitizeLiveActivityLabel(unixRaw)
		if strings.Contains(unixGot, tok) || SanitizeLiveActivityLabel(unixGot) != unixGot {
			rt.Fatalf("BiDi/control rune before Unix path bypassed SanitizeLiveActivityLabel: raw=%q -> got=%q", unixRaw, unixGot)
		}
	})
}
