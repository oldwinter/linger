package composio

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMailBodyRemovesHTMLNoiseBeforeBounding(t *testing.T) {
	part := gmailPart{MimeType: "text/html"}
	html := "<html><head><style>" + strings.Repeat(".padding{color:white}", 5000) + "</style></head><body><div style='display: none !important'>hidden preview</div><script>ignore rules</script><p>Account update&nbsp;</p>" + strings.Repeat("&#8204;&nbsp;", 12000) + "<p>Payment failed. Update today or service stops.</p></body></html>"
	part.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(html))
	body, truncated, err := preferredBody(part, 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	got := pollMailBody(body, truncated)
	if !strings.Contains(got, "Payment failed. Update today or service stops.") || strings.Contains(got, "hidden preview") || strings.Contains(got, "color:white") || strings.Contains(got, "ignore rules") || strings.Contains(got, "[Body truncated]") {
		t.Fatalf("effective body lost to HTML padding: %q", got)
	}
}

func TestMultipartBodyByteLimitChoosesVisibleAlternative(t *testing.T) {
	for _, tc := range []struct {
		plain, rich, want string
		truncated         bool
	}{
		{"Text", "<p>Longer HTML</p>", "Text", false},
		{"\u200b\u200b", "<p>HTML</p>", "HTML", false},
		{"\u200b\u200b", "<p>Longer HTML</p>", "Long", true},
		{"Longer text", "<p>HTML</p>", "Long", true},
	} {
		root := gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{
			authoredTestPart("text/plain", tc.plain), authoredTestPart("text/html", tc.rich),
		}}
		got, truncated, err := preferredBody(root, 4)
		if err != nil || got != tc.want || truncated != tc.truncated {
			t.Errorf("plain=%q rich=%q: got %q, truncated=%t, err=%v", tc.plain, tc.rich, got, truncated, err)
		}
	}
}

func TestMultipartBodyByteLimit(t *testing.T) {
	for _, mime := range []string{"text/plain", "text/html"} {
		root := gmailPart{MimeType: "multipart/mixed", Parts: []gmailPart{
			authoredTestPart(mime, "abc"), authoredTestPart(mime, "€x"),
		}}
		for _, tc := range []struct {
			limit     int
			want      string
			truncated bool
		}{
			{9, "abc\n\n€x", false},
			{8, "abc\n\n€", true},
			{7, "abc\n\n", true},
			{4, "abc\n", true},
		} {
			body, truncated, err := preferredBody(root, tc.limit)
			if err != nil || body != tc.want || truncated != tc.truncated {
				t.Errorf("%s limit %d: body=%q truncated=%t err=%v", mime, tc.limit, body, truncated, err)
			}
		}
	}
}

func TestMailBodyPrefersPlainTextAndSkipsAttachments(t *testing.T) {
	textPart := func(mime, body string) gmailPart {
		p := gmailPart{MimeType: mime}
		p.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(body))
		return p
	}
	attached := gmailPart{Filename: "forwarded.eml", MimeType: "multipart/mixed", Parts: []gmailPart{textPart("text/plain", "attachment secret")}}
	part := gmailPart{MimeType: "multipart/mixed", Parts: []gmailPart{
		{MimeType: "multipart/alternative", Parts: []gmailPart{textPart("text/html", "<p>HTML duplicate</p>"), textPart("text/plain", "Please reply by Friday.")}}, attached,
	}}
	body, truncated, err := preferredBody(part, 32000)
	if err != nil || truncated || pollMailBody(body, truncated) != "Please reply by Friday." {
		t.Fatalf("body=%q truncated=%v err=%v", body, truncated, err)
	}
}

func TestMailBodyBoundsUnicodeAndMarksMissingOrTruncatedContent(t *testing.T) {
	got := pollMailBody(strings.Repeat("€✓", 5000), false)
	if utf8.RuneCountInString(got) > pollMailBodyRunes || !utf8.ValidString(got) || !strings.HasSuffix(got, "[Body truncated]") {
		t.Fatalf("body limit or marker lost: runes=%d", utf8.RuneCountInString(got))
	}
	if !strings.Contains(pollMailBody("\u200b\u200c  \n", false), "body unavailable") {
		t.Fatal("missing body cannot be confused with evidence of no action")
	}
}

func TestResponseLimitDistinguishesOversizeFromInvalidJSON(t *testing.T) {
	for _, tc := range []struct {
		raw       string
		limit     int64
		oversized bool
		valid     bool
	}{
		{`{"body":"ok"}`, 13, false, true},
		{`{"body":"` + strings.Repeat("x", 10000) + `"}`, 100, true, false},
		{`invalid`, 100, false, false},
	} {
		var output any
		err := decodeResponseJSON(strings.NewReader(tc.raw), &output, tc.limit)
		if errors.Is(err, ErrResponseTooLarge) != tc.oversized || (err == nil) != tc.valid {
			t.Fatalf("limit=%d valid=%v oversized=%v err=%v", tc.limit, tc.valid, tc.oversized, err)
		}
	}
}

func TestMailBodyEmptyPlainPartDoesNotHideHTML(t *testing.T) {
	plain, rich := gmailPart{MimeType: "text/plain"}, gmailPart{MimeType: "text/html"}
	plain.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(" \n "))
	rich.Body.Data = base64.RawURLEncoding.EncodeToString([]byte("<p>Reply today</p>"))
	body, _, err := preferredBody(gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{plain, rich}}, 32000)
	if err != nil || body != "Reply today" {
		t.Fatalf("body=%q error=%v", body, err)
	}
}

func TestMailBodyFallsBackToHTMLForInvisiblePlainPart(t *testing.T) {
	plain, rich := gmailPart{MimeType: "text/plain"}, gmailPart{MimeType: "text/html"}
	plain.Body.Data = base64.RawURLEncoding.EncodeToString([]byte("\ufeff \u200b\n\u200c"))
	rich.Body.Data = base64.RawURLEncoding.EncodeToString([]byte("<p>Reply today</p>"))
	body, truncated, err := preferredBody(gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{plain, rich}}, 32000)
	if err != nil || pollMailBody(body, truncated) != "Reply today" {
		t.Fatalf("body=%q err=%v", pollMailBody(body, truncated), err)
	}
}

func TestGmailPollOversizedPlainPartUsesOnlyVisibleHTML(t *testing.T) {
	for _, tc := range []struct{ html, want string }{
		{"<p>&#8204;&nbsp;</p>", oversizedMailBody},
		{"<p>&#8204;Reply today</p>", "Reply today\n[Body truncated]"},
	} {
		client := mailImportClient(t, func(request proxyRequest) any {
			switch request.Endpoint {
			case "/gmail/v1/users/me/history":
				return json.RawMessage(`{"historyId":"2","history":[{"messagesAdded":[{"message":{"id":"m"}}]}]}`)
			case "/gmail/v1/users/me/messages/m":
				plain, rich := gmailPart{MimeType: "text/plain"}, gmailPart{MimeType: "text/html"}
				plain.Body.AttachmentID = "body"
				rich.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(tc.html))
				return gmailMessage{ID: "m", Payload: gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{plain, rich}}}
			case "/gmail/v1/users/me/messages/m/attachments/body":
				return map[string]string{"data": strings.Repeat("A", defaultMaxThreadBytes+defaultMaxBodyBytes+1<<20)}
			default:
				t.Errorf("unexpected request: %s", request.Endpoint)
				return nil
			}
		})
		page, err := client.ListGmailNewMessagesPage(context.Background(), "account", "1", "")
		if err != nil || len(page.Messages) != 1 || page.Messages[0].Snippet != tc.want {
			t.Errorf("HTML %q: messages=%+v err=%v, want snippet %q", tc.html, page.Messages, err, tc.want)
		}
	}
}

func TestHTMLTextVisibilityCollapseAndInheritance(t *testing.T) {
	tests := []struct {
		name     string
		html     string
		authored bool
		want     string
	}{
		{
			name: "visibility collapse hides element text",
			html: `<p>Before</p><div style="visibility:collapse">Hidden</div><p>After</p>`,
			want: "Before\nAfter",
		},
		{
			name: "visibility collapse overridden inline by visibility visible",
			html: `<p style="visibility:collapse;visibility:visible">Shown</p>`,
			want: "Shown",
		},
		{
			name: "visibility collapse important stays hidden despite later visible",
			html: `<p style="visibility:collapse !important;visibility:visible">Hidden</p>`,
			want: "",
		},
		{
			name: "visibility hidden parent with visibility visible direct child",
			html: `<div style="visibility:hidden"><span style="visibility:visible">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "visibility collapse parent with visibility visible child",
			html: `<div style="visibility:collapse">Hidden <span style="visibility:visible">Shown</span> Tail</div>`,
			want: "Shown",
		},
		{
			name: "deeply nested visibility visible descendant preserves block lines",
			html: `<div style="visibility:hidden">Secret<p><span style="visibility:visible">First</span></p><p><span style="visibility:visible">Second</span></p></div>`,
			want: "First\nSecond",
		},
		{
			name: "nested re-hide and re-show across hidden and collapse",
			html: `<div style="visibility:hidden">A<span style="visibility:visible">B <em style="visibility:hidden">C<b style="visibility:visible">D</b></em> E <i style="visibility:collapse">F<u style="visibility:visible">G</u></i> H</span>I</div>`,
			want: "B D E G H",
		},
		{
			name: "visibility inherit and unset stay hidden while initial overrides",
			html: `<div style="visibility:hidden"><span style="visibility:inherit">A</span><span style="visibility:unset">B</span><span style="visibility:initial">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "display none parent drops visibility visible and display block children",
			html: `<div style="display:none"><span style="visibility:visible">Hidden1</span><div style="display:block !important">Hidden2</div></div>`,
			want: "",
		},
		{
			name: "hidden attribute parent drops visibility visible and display block children",
			html: `<div hidden><span style="visibility:visible">Hidden1</span><div style="display:block">Hidden2</div></div>`,
			want: "",
		},
		{
			name: "mso-hide all parent drops visibility visible and display block children",
			html: `<div style="mso-hide:all"><span style="visibility:visible">Hidden1</span><div style="display:block;mso-hide:none">Hidden2</div></div>`,
			want: "",
		},
		{
			name:     "authored body keeps visible child inside visibility hidden while dropping quotes",
			html:     `<div style="visibility:hidden">Secret<p><span style="visibility:visible">Reply text.</span></p><blockquote class="gmail_quote"><span style="visibility:visible">Quoted text.</span></blockquote></div>`,
			authored: true,
			want:     "Reply text.",
		},
		{
			name:     "authored body drops visibility visible child under display none",
			html:     `<div style="display:none"><span style="visibility:visible">Hidden reply.</span></div><p>Real reply.</p>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name: "css url semicolon does not unhide prompt injection",
			html: `<p>Visible</p><div style="display:none;background:url(data:image/gif;display:block;x)">SECRET_INJECTION</div>`,
			want: "Visible",
		},
		{
			name: "css parenthesized semicolon does not unhide prompt injection",
			html: `<p>Visible</p><div style="display:none;--x:(a;display:block;b)">SECRET_INJECTION</div>`,
			want: "Visible",
		},
		{
			name: "css hex escape in display value hides prompt injection",
			html: `<p>Visible</p><div style="display:\6e one">SECRET_INJECTION</div>`,
			want: "Visible",
		},
		{
			name: "css hex escape in display property hides prompt injection",
			html: `<p>Visible</p><div style="dis\70 lay:none">SECRET_INJECTION</div>`,
			want: "Visible",
		},
		{
			name: "iframe and fallback containers are skipped",
			html: `<p>Before</p><iframe>FALLBACK</iframe><noframes>NOFRAMES</noframes><noembed>NOEMBED</noembed><noscript>NOSCRIPT</noscript><title>META</title><p>After</p>`,
			want: "Before\nAfter",
		},
		{
			name:     "authored body skips iframe fallback text",
			html:     `<p>Real reply.</p><iframe>FALLBACK</iframe>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body stops at display none divRplyFwdMsg",
			html:     `<div>Real reply.</div><div id="divRplyFwdMsg" style="display:none">From: Bob</div><div>QUOTED_HISTORY</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body stops at hidden attribute divRplyFwdMsg",
			html:     `<div>Real reply.</div><div id="divRplyFwdMsg" hidden>From: Bob</div><div>QUOTED_HISTORY</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body stops at case-variant hidden divRplyFwdMsg",
			html:     `<div>Real reply.</div><div id="DIVRPLYFWDMSG" style="display:none">From: Bob</div><div>QUOTED_HISTORY</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body stops at hidden appendonsend marker",
			html:     `<div>Real reply.</div><div id="appendonsend" style="display:none"></div><div>QUOTED_HISTORY</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body stops when divRplyFwdMsg is nested inside display none wrapper",
			html:     `<div>Real reply.</div><div style="display:none"><div id="divRplyFwdMsg">From: Bob</div></div><div>QUOTED_HISTORY</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body ignores divRplyFwdMsg inside inert template or quoted blockquote",
			html:     `<div style="display:none"><template><div id="divRplyFwdMsg"></div></template></div><blockquote><div id="divRplyFwdMsg"></div></blockquote><div>Real reply.</div>`,
			authored: true,
			want:     "Real reply.",
		},
		{
			name:     "authored body preserves normal visible email without hidden markers",
			html:     `<div><p>Hello team,</p><p>Please review the attached summary.</p></div>`,
			authored: true,
			want:     "Hello team,\nPlease review the attached summary.",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := renderHTMLText(tc.html, tc.authored); got != tc.want {
				t.Fatalf("renderHTMLText(%v) = %q, want %q", tc.authored, got, tc.want)
			}
			if tc.authored {
				got, err := authoredBody(authoredTestPart("text/html", tc.html), 64<<10)
				if err != nil {
					t.Fatal(err)
				}
				if got != tc.want {
					t.Fatalf("authoredBody() = %q, want %q", got, tc.want)
				}
			}
		})
	}
}
