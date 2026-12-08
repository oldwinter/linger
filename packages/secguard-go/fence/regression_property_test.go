package fence

import (
	"fmt"
	"regexp"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Covers commits: c8126360c, 3a97db9d0
// Bug classes:
// - secguard-go-fence-tag-neutralization
// - secguard-go-nonce-prompt-fencing-and-tag-neutralization

var (
	hexNonce16Pattern    = regexp.MustCompile(`^[0-9a-f]{16}$`)
	rawOpeningFenceRegex = regexp.MustCompile(`(?i)<\s*untrusted_data\b[^<>\r\n]*>`)
	rawClosingFenceRegex = regexp.MustCompile(`(?i)<\s*/\s*untrusted_data\b[^<>\r\n]*>`)
)

var reservedTagNames = []string{
	"event",
	"system-reminder",
	"recent_messages",
	"agent_memory",
	"summary",
	"untrusted_data",
	"untrusted_webhook_payload",
	"untrusted_external_message",
}

func genMixedCase(t *rapid.T, s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' && rapid.Bool().Draw(t, fmt.Sprintf("up_%d", i)) {
			c -= 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func genAdversarialPayload(t *rapid.T) string {
	chunks := rapid.IntRange(0, 8).Draw(t, "chunks")
	var b strings.Builder
	for i := 0; i < chunks; i++ {
		kind := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("kind_%d", i))
		switch kind {
		case 0:
			tag := genMixedCase(t, rapid.SampledFrom(reservedTagNames).Draw(t, fmt.Sprintf("tag_%d", i)))
			closing := ""
			if rapid.Bool().Draw(t, fmt.Sprintf("close_%d", i)) {
				closing = "/"
			}
			ws1 := strings.Repeat(" ", rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("ws1_%d", i)))
			ws2 := strings.Repeat("\t", rapid.IntRange(0, 2).Draw(t, fmt.Sprintf("ws2_%d", i)))
			attr := ""
			if rapid.Bool().Draw(t, fmt.Sprintf("hasAttr_%d", i)) {
				attr = ` nonce="deadbeef" source="spoof"`
			}
			gt := ">"
			if rapid.Bool().Draw(t, fmt.Sprintf("omitGT_%d", i)) {
				gt = ""
			}
			b.WriteString("<" + ws1 + closing + ws2 + tag + attr + gt)
		case 1:
			// Inject NUL bytes inside a reserved tag to verify NUL removal precedes neutralization.
			tag := rapid.SampledFrom(reservedTagNames).Draw(t, fmt.Sprintf("nulTag_%d", i))
			mid := len(tag) / 2
			b.WriteString("<" + tag[:mid] + "\x00" + tag[mid:] + ">")
		case 2:
			b.WriteString(rapid.String().Draw(t, fmt.Sprintf("raw_%d", i)))
		case 3:
			b.WriteString("\x00\r\n'\"<>")
		default:
			b.WriteString("<benign_tag attr=\"1\">hello</benign_tag>")
		}
	}
	return b.String()
}

func TestProperty_NewNonceFormatAndUniqueness_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		n1 := NewNonce()
		n2 := NewNonce()
		if !hexNonce16Pattern.MatchString(n1) {
			t.Fatalf("NewNonce() produced invalid 16-hex nonce: %q", n1)
		}
		if !hexNonce16Pattern.MatchString(n2) {
			t.Fatalf("NewNonce() produced invalid 16-hex nonce: %q", n2)
		}
		if n1 == n2 {
			t.Fatalf("consecutive NewNonce() calls collided: %q", n1)
		}
	})
}

func TestProperty_NeutralizeTagsInvariants_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		raw := genAdversarialPayload(t)
		out := NeutralizeTags(raw)

		if strings.ContainsRune(out, '\x00') {
			t.Fatalf("NeutralizeTags left NUL byte in output: %q", out)
		}
		if m := reservedTagPattern.FindString(out); m != "" {
			t.Fatalf("NeutralizeTags left raw reserved tag %q in output %q (input %q)", m, out, raw)
		}
		if again := NeutralizeTags(out); again != out {
			t.Fatalf("NeutralizeTags not idempotent: %q -> %q", out, again)
		}
	})
}

func TestProperty_WrapWithNonceAndNoticeInvariants_c8126360c_3a97db9d0(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		nonceIn := rapid.OneOf(
			rapid.String(),
			rapid.StringMatching(`[ \t\r\n"'<>\x00]{0,12}`),
			rapid.StringMatching(`[0-9a-f]{16}`),
		).Draw(t, "nonce")
		sourceIn := rapid.String().Draw(t, "source")
		content := genAdversarialPayload(t)

		wrapped := WrapWithNonce(nonceIn, content, sourceIn)

		if strings.ContainsRune(wrapped, '\x00') {
			t.Fatalf("WrapWithNonce output contains NUL byte: %q", wrapped)
		}
		openMatches := rawOpeningFenceRegex.FindAllString(wrapped, -1)
		closeMatches := rawClosingFenceRegex.FindAllString(wrapped, -1)
		if len(openMatches) != 1 || len(closeMatches) != 1 {
			t.Fatalf("expected exactly 1 open and 1 close <untrusted_data> fence, got open=%d close=%d in %q", len(openMatches), len(closeMatches), wrapped)
		}

		// Extract opening line and body between opening and closing lines.
		firstNL := strings.IndexByte(wrapped, '\n')
		lastNL := strings.LastIndexByte(wrapped, '\n')
		if firstNL < 0 || lastNL <= firstNL {
			t.Fatalf("unexpected WrapWithNonce layout: %q", wrapped)
		}
		openLine := wrapped[:firstNL]
		body := wrapped[firstNL+1 : lastNL]
		closeLine := wrapped[lastNL+1:]

		if closeLine != "</untrusted_data>" {
			t.Fatalf("unexpected closing fence line: %q", closeLine)
		}
		if m := reservedTagPattern.FindString(body); m != "" {
			t.Fatalf("body still contains raw reserved tag %q in %q", m, body)
		}

		// Opening tag attributes must never contain forbidden characters.
		if !strings.HasPrefix(openLine, `<untrusted_data nonce="`) || !strings.HasSuffix(openLine, `">`) {
			t.Fatalf("malformed opening fence: %q", openLine)
		}
		inner := strings.TrimSuffix(strings.TrimPrefix(openLine, `<untrusted_data nonce="`), `">`)
		var gotNonce, gotSource string
		if n, s, hasSrc := strings.Cut(inner, `" source="`); hasSrc {
			gotNonce = n
			gotSource = s
		} else {
			gotNonce = inner
		}
		for _, attr := range []string{gotNonce, gotSource} {
			if strings.ContainsAny(attr, "\"'<>\r\n\x00") {
				t.Fatalf("attribute value %q contains forbidden characters", attr)
			}
		}
		expectedSanitizedNonce := sourceAttrSanitizer.Replace(strings.TrimSpace(nonceIn))
		if expectedSanitizedNonce == "" {
			if !hexNonce16Pattern.MatchString(gotNonce) {
				t.Fatalf("expected random 16-hex fallback nonce when sanitized empty, got %q", gotNonce)
			}
		} else if gotNonce != expectedSanitizedNonce {
			t.Fatalf("nonce mismatch: got %q want %q", gotNonce, expectedSanitizedNonce)
		}

		// WrapWithNotice uses DefaultNotice when notice is blank and preserves non-blank custom notice.
		noticeIn := rapid.OneOf(
			rapid.Just(""),
			rapid.Just("   \t\n  "),
			rapid.StringMatching(`[A-Za-z0-9 .,:-]{1,40}`),
		).Draw(t, "notice")
		withNotice := WrapWithNotice(content, sourceIn, noticeIn)
		if strings.TrimSpace(noticeIn) == "" {
			if !strings.HasSuffix(withNotice, "\n"+DefaultNotice) {
				t.Fatalf("WrapWithNotice did not append DefaultNotice for blank notice %q", noticeIn)
			}
		} else if !strings.HasSuffix(withNotice, "\n"+noticeIn) {
			t.Fatalf("WrapWithNotice did not append custom notice %q", noticeIn)
		}
	})
}
