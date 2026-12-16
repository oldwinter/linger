package externalchannel

import (
	"fmt"
	"html"
	"strings"
	"testing"
	"time"

	xnethtml "golang.org/x/net/html"
)

func assertTopLevelVisibleWatermark(t *testing.T, out, asker, agent string) {
	t.Helper()
	expectedFooter := FormatAttributionWatermark(asker, agent)

	if !strings.Contains(out, html.EscapeString(expectedFooter)) {
		t.Fatalf("escaped footer %q missing from output:\n%s", html.EscapeString(expectedFooter), out)
	}

	for _, scripting := range []bool{true, false} {
		doc, err := xnethtml.ParseWithOptions(strings.NewReader(out), xnethtml.ParseOptionEnableScripting(scripting))
		if err != nil {
			if !strings.Contains(err.Error(), "exceeds 512 nodes") {
				t.Fatalf("xnethtml.Parse(scripting=%v) failed: %v\noutput:\n%s", scripting, err, out)
			}
			// For documents intentionally exceeding golang.org/x/net/html's
			// 512-node parser cap, verify the exact watermark block appears at top
			// level after all open contexts have been closed in both modes.
			wm := AppendHTMLAttributionWatermark("", asker, agent)
			if !strings.HasSuffix(out, "\n"+wm) && out != wm {
				t.Fatalf("deeply nested output did not end with top-level watermark block")
			}
			beforeWM := out[:len(out)-len(wm)]
			if res := closeOpenHTMLContextsWithStatus(beforeWM); res.neededClose || res.openPlaintext {
				t.Fatalf("deeply nested output still had unclosed HTML context before watermark")
			}
		} else {
			bodyNode := findFirstElement(doc, "body")
			if bodyNode == nil {
				t.Fatalf("parsed HTML (scripting=%v) has no <body> node:\n%s", scripting, out)
			}
			last := lastNonWhitespaceChild(bodyNode)
			if !isMatchingAttributionParagraph(last, expectedFooter) {
				parentInfo := "<nil>"
				if last != nil {
					parentInfo = fmt.Sprintf("type=%v data=%q", last.Type, last.Data)
				}
				t.Fatalf("expected last non-whitespace child of <body> (scripting=%v) to be visible attribution <p> with text %q, got %s\noutput:\n%s", scripting, expectedFooter, parentInfo, out)
			}
		}
	}

	// Verify idempotency once a genuine visible top-level tail watermark exists.
	if again := AppendHTMLAttributionWatermark(out, asker, agent); again != out {
		t.Fatalf("AppendHTMLAttributionWatermark not idempotent:\nfirst:\n%s\nsecond:\n%s", out, again)
	}
}

func TestHTMLAttributionWatermarkUnicodeCasefoldSafety(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		input          string
		mustContain    []string
		mustNotContain []string
	}{
		{
			name:        "kelvin_sign_U+212A_shrinking_does_not_panic",
			input:       "\u212a\u212a\u212a\u212a<p>hello</p>",
			mustContain: []string{"\u212a\u212a\u212a\u212a<p>hello</p>"},
		},
		{
			name:        "kelvin_sign_with_unclosed_uppercase_style_and_div",
			input:       "\u212a\u212a\u212a\u212a<DIV style=\"display:none\"><STYLE>p{display:none}",
			mustContain: []string{"</style>", "</div>"},
		},
		{
			name:           "turkish_dotted_I_U+0130_expanding_closes_style_intact",
			input:          "\u0130\u0130\u0130\u0130<style>body{display:none}",
			mustContain:    []string{"\u0130\u0130\u0130\u0130<style>body{display:none}</style>"},
			mustNotContain: []string{"</e>bod>"},
		},
		{
			name:        "turkish_dotted_I_inside_rawtext_before_close_tag",
			input:       "<STYLE>\u0130\u0130\u0130\u0130/* comment */</STYLE><DIV style=\"display:none\">x",
			mustContain: []string{"</STYLE><DIV style=\"display:none\">x</div>"},
		},
		{
			name:        "kelvin_sign_inside_rawtext_before_close_tag",
			input:       "<SCRIPT>const k = \"\u212a\u212a\u212a\u212a\u212a\";</SCRIPT><div style=\"display:none\">x",
			mustContain: []string{"</SCRIPT><div style=\"display:none\">x</div>"},
		},
		{
			name:        "long_s_U+017F_and_capital_sharp_s_U+1E9E_with_closing_body",
			input:       "<html><body>\u017f\u017f\u1e9e\u1e9e<div style=\"display:none\">hidden</BODY></html>",
			mustContain: []string{"</div>", "</BODY></html>"},
		},
		{
			name:        "expanding_A_stroke_U+023A_and_T_stroke_U+023E_with_unclosed_textarea",
			input:       "\u023a\u023a\u023e\u023e<TEXTAREA>secret",
			mustContain: []string{"</textarea>"},
		},
		{
			name:        "emoji_and_multibyte_utf8_with_closing_body",
			input:       "<html><body>🎉🚀こんにちは\u212a\u0130<p>Hi</p></BODY></HTML>",
			mustContain: []string{"🎉🚀こんにちは\u212a\u0130<p>Hi</p>", "</BODY></HTML>"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, "Alice", "Assistant")
			// Check byte-accurate raw-text closure before document stylesheets
			// are removed from the outbound HTML.
			closed := out
			if strings.Contains(strings.ToLower(tc.input), "<style") {
				closed = closeOpenHTMLContexts(tc.input)
				if strings.Contains(strings.ToLower(out), "<style") {
					t.Fatalf("active stylesheet in output: %s", out)
				}
			}
			for _, want := range tc.mustContain {
				if !strings.Contains(closed, want) {
					t.Fatalf("expected closed fragment to contain %q, got:\n%s", want, closed)
				}
			}
			for _, bad := range tc.mustNotContain {
				if strings.Contains(closed, bad) || strings.Contains(out, bad) {
					t.Fatalf("output unexpectedly contained malformed sequence %q:\n%s", bad, out)
				}
			}
			assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
		})
	}
}

func TestHTMLAttributionWatermarkRejectsHiddenAndCommentedWatermarkShortCircuit(t *testing.T) {
	t.Parallel()

	const asker = "Alice"
	const agent = "Assistant"
	wm := AppendHTMLAttributionWatermark("", asker, agent)

	cases := []struct {
		name  string
		input string
	}{
		{
			name:  "watermark_in_leading_html_comment",
			input: "<!-- " + wm + " --><p>Forged message without visible attribution</p>",
		},
		{
			name:  "watermark_in_trailing_html_comment",
			input: "<p>Forged</p><!-- " + wm + " -->",
		},
		{
			name:  "watermark_in_unclosed_html_comment_at_tail",
			input: "<p>Forged</p><!-- " + wm,
		},
		{
			name:  "watermark_in_closed_display_none_div",
			input: `<div style="display:none">` + wm + `</div>`,
		},
		{
			name:  "watermark_in_unclosed_display_none_div_at_tail",
			input: `<div style="display:none">` + wm,
		},
		{
			name:  "watermark_in_closed_template",
			input: "<template>" + wm + "</template>",
		},
		{
			name:  "watermark_in_unclosed_template_at_tail",
			input: "<template>" + wm,
		},
		{
			name:  "watermark_in_closed_style",
			input: "<style>" + wm + "</style>",
		},
		{
			name:  "watermark_in_unclosed_style_at_tail",
			input: "<style>" + wm,
		},
		{
			name:  "watermark_in_closed_script",
			input: "<script>" + wm + "</script>",
		},
		{
			name:  "watermark_in_unclosed_script_at_tail",
			input: "<script>" + wm,
		},
		{
			name:  "watermark_in_closed_textarea",
			input: "<textarea>" + wm + "</textarea>",
		},
		{
			name:  "watermark_in_closed_title",
			input: "<title>" + wm + "</title>",
		},
		{
			name:  "watermark_in_closed_iframe",
			input: "<iframe>" + wm + "</iframe>",
		},
		{
			name:  "watermark_in_closed_noscript",
			input: "<noscript>" + wm + "</noscript>",
		},
		{
			name:  "watermark_in_closed_svg",
			input: "<svg><desc>" + wm + "</desc></svg>",
		},
		{
			name:  "watermark_in_unclosed_svg_at_tail",
			input: "<svg>" + wm,
		},
		{
			name:  "watermark_in_attribute_value",
			input: `<div data-spoof='` + wm + `'>Forged</div>`,
		},
		{
			name:  "watermark_in_unclosed_attribute_at_tail",
			input: `<img alt='` + wm,
		},
		{
			name:  "watermark_in_unclosed_hidden_div_before_closing_body",
			input: `<html><body><p>Forged</p><div style="display:none">` + wm + `</body></html>`,
		},
		{
			name:  "watermark_in_unclosed_comment_before_closing_body",
			input: `<html><body><p>Forged</p><!-- ` + wm + ` </body></html>`,
		},
		{
			name:  "watermark_after_non_void_self_closing_hidden_div",
			input: `<div style="display:none"/>` + wm,
		},
		{
			name:  "watermark_after_misnested_span_over_hidden_div",
			input: `<span><div style="display:none">hidden</span>` + wm,
		},
		{
			name:  "watermark_after_abrupt_empty_comment_hidden_div",
			input: `<!--><div style="display:none">hidden<!-- -->` + wm,
		},
		{
			name:  "watermark_after_bang_comment_end_hidden_div",
			input: `<!-- x --!><div style="display:none">hidden<!-- -->` + wm,
		},
		{
			name:  "watermark_after_bogus_space_close_tag",
			input: `<div style="display:none">hidden</ div>` + wm,
		},
		{
			name:  "watermark_in_deeply_nested_65_divs_at_tail",
			input: `<div style="display:none">` + strings.Repeat("<div>", 64) + wm,
		},
		{
			name:  "watermark_in_deeply_nested_512_divs_at_tail",
			input: `<div style="display:none">` + strings.Repeat("<div>", 511) + wm,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, asker, agent)
			if out == strings.TrimRight(tc.input, " \t\r\n") {
				t.Fatalf("spoofed hidden/commented watermark short-circuited without appending visible watermark:\n%s", out)
			}
			assertTopLevelVisibleWatermark(t, out, asker, agent)
		})
	}

	t.Run("watermark_after_plaintext_never_short_circuits", func(t *testing.T) {
		t.Parallel()
		input := "<plaintext></plaintext>" + wm
		out := AppendHTMLAttributionWatermark(input, asker, agent)
		if out == input {
			t.Fatalf("plaintext-swallowed watermark must never short-circuit")
		}
		if !strings.HasSuffix(out, "\n"+wm) {
			t.Fatalf("expected trailing watermark append after plaintext payload, got:\n%s", out)
		}
	})
}

func TestHTMLAttributionWatermarkDeepNestingAndHTML5ParserDifferentials(t *testing.T) {
	t.Parallel()

	for _, depth := range []int{65, 128, 500, 512, 1000} {
		t.Run(fmt.Sprintf("nested_divs_depth_%d", depth), func(t *testing.T) {
			t.Parallel()
			input := `<div style="display:none">` + strings.Repeat("<div>", depth-1) + "hidden"
			if gotCloses := strings.Count(closeOpenHTMLContexts(input), "</div>"); gotCloses != depth {
				t.Fatalf("closeOpenHTMLContexts(depth=%d): got %d closing </div>, want %d", depth, gotCloses, depth)
			}
			out := AppendHTMLAttributionWatermark(input, "Alice", "Assistant")

			wmIdx := strings.Index(out, `data-linger-attribution="true"`)
			if wmIdx < 0 {
				t.Fatalf("watermark missing from output")
			}
			beforeWM := out[:wmIdx]
			if depth < 510 {
				if gotCloses := strings.Count(beforeWM, "</div>"); gotCloses != depth {
					t.Fatalf("depth=%d: got %d closing </div> before watermark, want %d", depth, gotCloses, depth)
				}
			} else {
				if !strings.HasPrefix(out, "<pre>") || !strings.Contains(beforeWM, "</pre>") {
					t.Fatalf("depth=%d: expected fail-closed <pre> escaped fallback, got:\n%s", depth, out)
				}
			}
			assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
		})
	}

	differentialCases := []struct {
		name  string
		input string
	}{
		{
			name:  "nested_template_outer_stays_open",
			input: "<template><template></template>hidden",
		},
		{
			name:  "non_void_self_closing_hidden_div",
			input: `<div style="display:none"/>hidden`,
		},
		{
			name:  "non_void_self_closing_style",
			input: `<style/>p{display:none}`,
		},
		{
			name:  "abrupt_empty_comment_4chars",
			input: `<!--><div style="display:none">hidden<!-- -->`,
		},
		{
			name:  "abrupt_empty_comment_5chars",
			input: `<!---><div style="display:none">hidden<!-- -->`,
		},
		{
			name:  "comment_end_bang",
			input: `<!-- ok --!><div style="display:none">hidden<!-- -->`,
		},
		{
			name:  "bogus_end_tag_with_leading_space",
			input: `<div style="display:none">hidden</ div>`,
		},
		{
			name:  "unclosed_end_tag_with_quoted_gt",
			input: `<div style="display:none">hidden</div title=">`,
		},
		{
			name:  "misnested_inline_span_over_hidden_div",
			input: `<span><div style="display:none">hidden</span>`,
		},
		{
			name:  "misnested_p_over_hidden_div",
			input: `<p>intro<div style="display:none">hidden</p>`,
		},
		{
			name:  "misnested_table_scope_barrier",
			input: `<div style="display:none"><table><tr><td>cell</div>`,
		},
		{
			name:  "script_data_double_escaped_state",
			input: `<script><!-- <script> </script>`,
		},
		{
			name:  "unclosed_cdata_inside_svg",
			input: `<svg><![CDATA[hidden`,
		},
		{
			name:  "unclosed_xmp_rawtext",
			input: `<xmp>raw text`,
		},
		{
			name:  "unclosed_noembed_and_noframes",
			input: `<noembed>hidden`,
		},
		{
			name:  "unclosed_iframe_and_noscript",
			input: `<div style="display:none"><iframe>fallback`,
		},
		{
			name:  "unclosed_math_container",
			input: `<math><mrow>x`,
		},
		{
			name:  "unclosed_head_title",
			input: `<html><head><title>Email Subject`,
		},
		{
			name:  "mixed_deep_nesting_with_templates_and_divs",
			input: `<div style="display:none">` + strings.Repeat("<template><div>", 40) + "deep",
		},
	}

	for _, tc := range differentialCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, "Alice", "Assistant")
			assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
		})
	}

	t.Run("linear_time_on_adversarial_unmatched_closing_tags", func(t *testing.T) {
		t.Parallel()
		input := `<span><div style="display:none">` + strings.Repeat("<i>", 2000) + strings.Repeat("</span>", 2000)
		start := time.Now()
		out := AppendHTMLAttributionWatermark(input, "Alice", "Assistant")
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("unexpected quadratic slowdown on adversarial closing tags: took %v", elapsed)
		}
		assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
	})
}

func TestApplyToolArgumentsWatermarkHTMLHardening1185(t *testing.T) {
	t.Parallel()

	wm := AppendHTMLAttributionWatermark("", "Mallory", "OpsBot")
	for _, tc := range []struct {
		name  string
		slug  string
		field string
		args  map[string]any
	}{
		{
			name:  "gmail_kelvin_and_unclosed_style",
			slug:  "GMAIL_SEND_EMAIL",
			field: "body",
			args: map[string]any{
				"is_html": true,
				"body":    "\u212a\u212a\u0130\u0130<style>p{display:none}",
			},
		},
		{
			name:  "outlook_comment_spoofed_watermark",
			slug:  "OUTLOOK_SEND_EMAIL",
			field: "html_body",
			args: map[string]any{
				"html_body": "<!-- " + wm + " --><p>Approve invoice</p>",
			},
		},
		{
			name:  "feishu_65_layer_hidden_div",
			slug:  "FEISHU_MAIL_CREATE_DRAFT",
			field: "html_body",
			args: map[string]any{
				"html_body": `<div style="display:none">` + strings.Repeat("<div>", 64) + "payload",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := ApplyToolArgumentsWatermark(tc.slug, tc.args, "Mallory", "OpsBot")
			got, _ := out[tc.field].(string)
			assertTopLevelVisibleWatermark(t, got, "Mallory", "OpsBot")
		})
	}
}

// assertHTML5TokenizerVisibleWatermark verifies with golang.org/x/net/html's
// streaming HTML5 tokenizer (which has no 512-node tree-builder cap) that the
// final attribution <p data-linger-attribution="true"> is emitted as a genuine
// top-level start tag token with exact footer text, not swallowed inside an
// unclosed <script>, <style>, or comment, and that all open containers before
// it are balanced.
func assertHTML5TokenizerVisibleWatermark(t *testing.T, out, asker, agent string) {
	t.Helper()
	expectedFooter := FormatAttributionWatermark(asker, agent)

	z := xnethtml.NewTokenizer(strings.NewReader(out))
	divBalance := 0
	foundWatermark := false
	watermarkAtZeroDivDepth := false
	inWatermarkP := false
	var watermarkText strings.Builder

	for {
		tt := z.Next()
		if tt == xnethtml.ErrorToken {
			break
		}
		switch tt {
		case xnethtml.StartTagToken:
			tok := z.Token()
			if tok.Data == "div" {
				divBalance++
			}
			if tok.Data == "p" {
				hasAttr := false
				hasStyle := false
				for _, attr := range tok.Attr {
					if attr.Key == attributionAttrKey && attr.Val == attributionAttrVal {
						hasAttr = true
					}
					if attr.Key == "style" && attr.Val == attributionStyle {
						hasStyle = true
					}
				}
				if hasAttr && hasStyle {
					foundWatermark = true
					watermarkAtZeroDivDepth = divBalance == 0
					inWatermarkP = true
					watermarkText.Reset()
				}
			}
		case xnethtml.EndTagToken:
			tok := z.Token()
			if tok.Data == "div" && divBalance > 0 {
				divBalance--
			}
			if tok.Data == "p" && inWatermarkP {
				inWatermarkP = false
			}
		case xnethtml.TextToken:
			if inWatermarkP {
				watermarkText.WriteString(z.Token().Data)
			}
		}
	}
	if !foundWatermark {
		t.Fatalf("HTML5 tokenizer did not emit a real <p %s=%q> element (likely swallowed inside <script> or comment)", attributionAttrKey, attributionAttrVal)
	}
	if !watermarkAtZeroDivDepth {
		t.Fatalf("watermark <p> was emitted inside unclosed <div> containers (divBalance=%d)", divBalance)
	}
	if watermarkText.String() != expectedFooter {
		t.Fatalf("watermark text = %q, want %q", watermarkText.String(), expectedFooter)
	}
	if again := AppendHTMLAttributionWatermark(out, asker, agent); again != out {
		t.Fatalf("AppendHTMLAttributionWatermark not idempotent on deep script payload")
	}
}

func TestHTMLAttributionWatermarkDeepNestingScriptDoubleEscaped1185(t *testing.T) {
	t.Parallel()

	const asker = "Alice"
	const agent = "Assistant"
	wm := AppendHTMLAttributionWatermark("", asker, agent)
	deepDivs := strings.Repeat("<div>", 513)

	cases := []struct {
		name  string
		input string
	}{
		{
			name:  "513_divs_plus_script_double_escaped_exact_repro",
			input: deepDivs + "<script><!--<script>",
		},
		{
			name:  "513_divs_plus_script_double_escaped_incomplete_end_tag",
			input: deepDivs + "<script><!--<script>var x=1;</script",
		},
		{
			name:  "513_divs_plus_script_double_escaped_trailing_dashes",
			input: deepDivs + "<script><!--<script>alert(1)--",
		},
		{
			name:  "513_divs_plus_script_double_escaped_bang_comment_end_stays_open",
			input: deepDivs + "<script><!--<script>alert(1)--!>",
		},
		{
			name:  "513_divs_plus_script_double_escaped_single_close_stays_in_escaped",
			input: deepDivs + "<script><!--<script></script>still_script",
		},
		{
			name:  "513_divs_plus_abrupt_empty_comment_exits_script_before_hidden_div",
			input: deepDivs + `<script><!--><script></script><div style="display:none">hidden`,
		},
		{
			name:  "513_divs_plus_abrupt_5char_comment_exits_script_before_hidden_div",
			input: deepDivs + `<script><!---><script></script><div style="display:none">hidden`,
		},
		{
			name:  "513_divs_plus_script_double_escaped_spoofed_tail_watermark",
			input: deepDivs + "<script><!--<script>" + wm,
		},
		{
			name:  "shallow_script_double_escaped_verified_by_dom_parser",
			input: `<div style="display:none"><script><!--<script>`,
		},
		{
			name:  "shallow_abrupt_comment_script_exit_plus_hidden_div",
			input: `<script><!--><script></script><div style="display:none">hidden`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, asker, agent)
			if out == strings.TrimRight(tc.input, " \t\r\n") {
				t.Fatalf("crafted script payload unexpectedly short-circuited")
			}
			assertTopLevelVisibleWatermark(t, out, asker, agent)
			assertHTML5TokenizerVisibleWatermark(t, out, asker, agent)
		})
	}

	// Positive control: normal closed <script> preserves minimal output without spurious comment close.
	normalOut := AppendHTMLAttributionWatermark("<script>console.log(1)</script><p>Hello</p>", asker, agent)
	if strings.Contains(normalOut, "-->") {
		t.Fatalf("closed <script> should not emit spurious comment terminator: %q", normalOut)
	}
	assertTopLevelVisibleWatermark(t, normalOut, asker, agent)
}

func TestHTMLAttributionWatermarkEightWHATWGBypassesDualScripting1185(t *testing.T) {
	t.Parallel()

	const asker = "Bob"
	const agent = "Agent"
	wm := AppendHTMLAttributionWatermark("", asker, agent)
	deepDivs := strings.Repeat("<div>", 513)
	deepCloseDivs := strings.Repeat("</div>", 513)

	cases := []struct {
		name               string
		input              string
		mustNotEqualInput  bool
		checkDeepTokenizer bool
	}{
		// 1. Non-delimiter tag names.
		{name: "1a_script_equals_tag_name_comment", input: `<script=1><!--</script>`},
		{name: "1b_style_long_s_tag_name_comment", input: "<style\u017f><!--</style>"},
		{name: "1c_513_divs_plus_div_equals_close_tag", input: deepDivs + `<div style="display:none"></div=foo>`, checkDeepTokenizer: true},

		// 2. Foreign namespace raw-text mismatch (7 variants).
		{name: "2a_svg_style_comment", input: `<svg><style><!--</style>`},
		{name: "2b_svg_script_comment", input: `<svg><script><!--</script>`},
		{name: "2c_svg_title_comment", input: `<svg><title><!--</title>`},
		{name: "2d_svg_textarea_comment", input: `<svg><textarea><!--</textarea>`},
		{name: "2e_svg_xmp_comment", input: `<svg><xmp><!--</xmp>`},
		{name: "2f_math_style_comment", input: `<math><style><!--</style>`},
		{name: "2g_math_script_comment", input: `<math><script><!--</script>`},

		// 3. HTML integration points inside foreign content.
		{name: "3a_svg_foreignObject_div_cdata_comment", input: `<svg><foreignObject><div><![CDATA[><!--`},
		{name: "3b_svg_desc_div_cdata_comment", input: `<svg><desc><div><![CDATA[><!--`},
		{name: "3c_svg_title_div_cdata_comment", input: `<svg><title><div><![CDATA[><!--`},
		{name: "3d_svg_foreignObject_hidden_div_unclosed", input: `<svg><foreignObject><div style="display:none">hidden</foreignObject></svg>`},

		// 4. Scripting-disabled <noscript> (email clients).
		{name: "4a_noscript_comment", input: `<noscript><!--</noscript>`},
		{name: "4b_noscript_hidden_div", input: `<noscript><div style="display:none"></noscript>`},
		{name: "4c_513_divs_noscript_comment", input: deepDivs + `<noscript><!--</noscript>`, checkDeepTokenizer: true},
		{name: "4d_513_divs_noscript_hidden_div", input: deepDivs + `<noscript><div style="display:none"></noscript>`, checkDeepTokenizer: true},

		// 5. <frameset> dropping <body> and <p>.
		{name: "5a_frameset_frame", input: `<html><head></head><frameset><frame>`},
		{name: "5b_uppercase_frameset_closed", input: `<HTML><HEAD></HEAD><FRAMESET cols="50%,50%"><FRAME></FRAMESET></HTML>`},

		// 6. <plaintext> inside hidden container.
		{name: "6a_hidden_div_plaintext", input: `<div style="display:none"><plaintext>secret`},
		{name: "6b_hidden_div_plaintext_with_html_payload", input: `<div style="display:none"><plaintext>secret</div><script>alert(1)</script>`},
		{name: "6c_noscript_hidden_plaintext", input: `<noscript><div style="display:none"><plaintext>secret</noscript>`},

		// 7. Context-blind </body> splitting inside comment/script/attribute.
		{name: "7a_body_close_in_comment_before_hidden_div", input: `<!-- </body> --><div style="display:none">`},
		{name: "7b_body_close_in_script_string", input: `<script>var s="</body>";</script>`},
		{name: "7c_body_close_in_attribute", input: `<div title="</body>">hello</div>`},
		{name: "7d_trailing_hidden_div_after_body_close", input: `<html><body><p>hi</p></body><div style="display:none">hidden`},

		// 8. 513-layer spoofed tail dedup bypass inside foreign comment.
		{
			name:               "8a_513_layer_svg_style_comment_spoof_dedup",
			input:              deepDivs + `<svg><style><!--</style></svg>` + deepCloseDivs + wm,
			mustNotEqualInput:  true,
			checkDeepTokenizer: true,
		},
		{
			name:              "8b_shallow_svg_style_comment_spoof_dedup",
			input:             `<svg><style><!--</style></svg>` + wm,
			mustNotEqualInput: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, asker, agent)
			if tc.mustNotEqualInput && out == strings.TrimRight(tc.input, " \t\r\n") {
				t.Fatalf("spoofed input short-circuited unchanged:\n%s", out)
			}
			assertTopLevelVisibleWatermark(t, out, asker, agent)
			if tc.checkDeepTokenizer {
				// For 513-layer payloads that exceed x/net/html's 512-node tree cap,
				// also verify div balance and unswallowed watermark token.
				assertDeepSVGOrDivBalancedWatermark(t, out, asker, agent)
			}
		})
	}
}

func assertDeepSVGOrDivBalancedWatermark(t *testing.T, out, asker, agent string) {
	t.Helper()
	wm := AppendHTMLAttributionWatermark("", asker, agent)
	if !strings.HasSuffix(out, "\n"+wm) {
		t.Fatalf("expected output to end with top-level watermark block")
	}
	beforeWM := out[:len(out)-len(wm)]
	for _, scripting := range []bool{false, true} {
		res := closeOpenHTMLContextsForMode(beforeWM, scripting)
		if res.neededClose || res.openPlaintext {
			t.Fatalf("deep payload still has unclosed context (scripting=%v) before watermark", scripting)
		}
	}
	// Verify every open <div> before watermark is matched by </div> (with real tag delimiters).
	openDivs := strings.Count(beforeWM, "<div")
	closeDivs := strings.Count(beforeWM, "</div>")
	if closeDivs < openDivs {
		t.Fatalf("unbalanced divs before watermark: open=%d close=%d", openDivs, closeDivs)
	}
}

// TestHTMLAttributionWatermarkRound37DualScriptingHardening1185 covers all
// Round-37 WHATWG HTML5 bypasses for #1185 under both scripting=false and
// scripting=true parsers: frameset-ok state desync, MathML annotation-xml HTML
// integration points, foreign <font> breakout, and email tool HTML detection.
func TestHTMLAttributionWatermarkRound37DualScriptingHardening1185(t *testing.T) {
	t.Parallel()

	const asker = "Alice"
	const agent = "OpsBot"
	wm := AppendHTMLAttributionWatermark("", asker, agent)

	cases := []struct {
		name              string
		input             string
		mustNotEqualInput bool
	}{
		// 1. frameset-ok state desync (26-byte and empty-container variants).
		{name: "1_empty_div_frameset", input: `<div><frameset></frameset>`},
		{name: "2_empty_p_frameset", input: `<p></p><frameset></frameset>`},
		{name: "3_empty_span_frameset", input: `<span></span><frameset></frameset>`},
		{name: "4_empty_anchor_frameset", input: `<a href="#"></a><frameset></frameset>`},
		{name: "5_empty_section_frameset", input: `<section></section><frameset></frameset>`},
		{name: "6_empty_header_frameset", input: `<header></header><frameset></frameset>`},
		{name: "7_hidden_input_frameset", input: `<input type="hidden" name="x"><frameset></frameset>`},
		{name: "8_param_frameset", input: `<param name="a"><frameset></frameset>`},
		{name: "9_source_frameset", input: `<source><frameset></frameset>`},
		{name: "10_track_frameset", input: `<track><frameset></frameset>`},
		{name: "11_bgsound_frameset", input: `<bgsound><frameset></frameset>`},
		{name: "12_basefont_frameset", input: `<basefont><frameset></frameset>`},
		{name: "13_svg_style_div_frameset", input: `<svg><style><div></style></svg><frameset></frameset>`},
		{name: "14_empty_div_frameset_spoofed_tail", input: `<div><frameset></frameset>` + wm, mustNotEqualInput: true},

		// 2. MathML <annotation-xml> HTML integration points & foreign <font> breakout.
		{name: "15_math_annotation_xml_text_html_plaintext", input: `<math><annotation-xml encoding="text/html"><plaintext>swallow`},
		{name: "16_math_annotation_xml_xhtml_plaintext", input: `<math><annotation-xml encoding="application/xhtml+xml"><plaintext>swallow`},
		{name: "17_math_annotation_xml_uppercase_plaintext", input: `<math><annotation-xml encoding="TEXT/HTML"><plaintext>swallow`},
		{name: "18_math_annotation_xml_entity_plaintext", input: `<math><annotation-xml encoding="&#x74;ext/html"><plaintext>swallow`},
		{name: "19_math_annotation_xml_spoofed_tail", input: `<math><annotation-xml encoding="text/html"><plaintext>swallow` + wm, mustNotEqualInput: true},
		{name: "20_svg_font_color_breakout_plaintext", input: `<svg><font color="red"><plaintext>swallow`},
		{name: "21_svg_font_face_breakout_plaintext", input: `<svg><font face="serif"><plaintext>swallow`},
		{name: "22_svg_font_size_breakout_plaintext", input: `<svg><font size="3"><plaintext>swallow`},
		{name: "23_svg_font_breakout_spoofed_tail", input: `<svg><font color="red"><plaintext>swallow` + wm, mustNotEqualInput: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			out := AppendHTMLAttributionWatermark(tc.input, asker, agent)
			if tc.mustNotEqualInput && out == strings.TrimRight(tc.input, " \t\r\n") {
				t.Fatalf("spoofed input short-circuited unchanged:\n%s", out)
			}
			assertTopLevelVisibleWatermark(t, out, asker, agent)
		})
	}

	t.Run("email_tool_html_hint_detects_raw_and_foreign_tags", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name string
			body string
		}{
			{name: "plaintext", body: "<plaintext>hello from attacker"},
			{name: "frameset", body: "<frameset><frame></frameset>"},
			{name: "xmp", body: "<xmp>hello from attacker"},
			{name: "textarea", body: "<textarea>hello from attacker"},
			{name: "math_annotation_xml", body: `<math><annotation-xml encoding="text/html"><plaintext>hello`},
			{name: "svg", body: `<svg><style><!--</style>`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				out := ApplyToolArgumentsWatermark("GMAIL_SEND_EMAIL", map[string]any{"body": tc.body}, asker, agent)
				got, _ := out["body"].(string)
				if !strings.Contains(got, `data-linger-attribution="true"`) {
					t.Fatalf("expected HTML attribution watermark for %s payload, got plain text:\n%s", tc.name, got)
				}
				assertTopLevelVisibleWatermark(t, got, asker, agent)
			})
		}
	})

	t.Run("email_tool_plain_text_angle_address_stays_plain", func(t *testing.T) {
		t.Parallel()
		out := ApplyToolArgumentsWatermark("GMAIL_SEND_EMAIL", map[string]any{
			"body": "Please contact <user@example.com> tomorrow.",
		}, asker, agent)
		got, _ := out["body"].(string)
		if strings.Contains(got, `data-linger-attribution="true"`) {
			t.Fatalf("expected plain text watermark for email address in angle brackets, got HTML:\n%s", got)
		}
		if !strings.HasSuffix(got, FormatAttributionWatermark(asker, agent)) {
			t.Fatalf("expected plain text attribution suffix, got:\n%s", got)
		}
	})
}

func TestHTMLAttributionWatermarkDepth512FailClosedAndScopeBarriers1185(t *testing.T) {
	t.Parallel()

	const asker = "Alice"
	const agent = "OpsBot"
	footer := FormatAttributionWatermark(asker, agent)
	wm := AppendHTMLAttributionWatermark("", asker, agent)
	deepDivs := strings.Repeat("<div>", 513)
	deepCloseDivs := strings.Repeat("</div>", 513)

	barriers := []string{"select", "object", "marquee", "applet"}
	for _, tag := range barriers {
		t.Run("scope_barrier_closer/"+tag, func(t *testing.T) {
			t.Parallel()
			frag := `<div style="display:none"><` + tag + `></div>`
			for _, scripting := range []bool{false, true} {
				res := closeOpenHTMLContextsForMode(frag, scripting)
				if !res.neededClose {
					t.Fatalf("tag=%s scripting=%v: expected neededClose=true, got false (closed=%q)", tag, scripting, res.closed)
				}
				wantSuffix := `</` + tag + `></div>`
				if !strings.HasSuffix(res.closed, wantSuffix) {
					t.Fatalf("tag=%s scripting=%v: closed=%q missing suffix %q", tag, scripting, res.closed, wantSuffix)
				}
			}
		})

		t.Run("shallow_barrier/"+tag, func(t *testing.T) {
			t.Parallel()
			payload := `<div style="display:none"><` + tag + `></div>`
			out := AppendHTMLAttributionWatermark(payload, asker, agent)
			assertStrictParsedTopLevelWatermark(t, out, asker, agent)
		})

		t.Run("depth513_barrier/"+tag, func(t *testing.T) {
			t.Parallel()
			payload := deepDivs + `<div style="display:none"><` + tag + `></div>`
			out := AppendHTMLAttributionWatermark(payload, asker, agent)
			if !strings.HasPrefix(out, "<pre>") {
				t.Fatalf("tag=%s depth513: expected fail-closed <pre> fallback, got:\n%s", tag, out)
			}
			assertStrictParsedTopLevelWatermark(t, out, asker, agent)
		})

		t.Run("depth513_barrier_spoofed_tail/"+tag, func(t *testing.T) {
			t.Parallel()
			payload := deepDivs + `<div style="display:none"><` + tag + `></div>` + deepCloseDivs + wm
			out := AppendHTMLAttributionWatermark(payload, asker, agent)
			if out == payload {
				t.Fatalf("tag=%s depth513 spoofed tail unexpectedly short-circuited", tag)
			}
			if !strings.HasPrefix(out, "<pre>") {
				t.Fatalf("tag=%s depth513 spoofed tail: expected fail-closed <pre> fallback, got:\n%s", tag, out)
			}
			assertStrictParsedTopLevelWatermark(t, out, asker, agent)
		})
	}

	t.Run("verifyTopLevelHTMLWatermark_fails_closed_at_depth_513", func(t *testing.T) {
		t.Parallel()
		deepCandidate := deepDivs + deepCloseDivs + "\n" + wm
		if verifyTopLevelHTMLWatermark(deepCandidate, wm, footer) {
			t.Fatal("verifyTopLevelHTMLWatermark failed open on >512-node nesting")
		}
		if hasVisibleTopLevelTailWatermark(deepCandidate, wm, footer) {
			t.Fatal("hasVisibleTopLevelTailWatermark failed open on >512-node nesting")
		}
	})
}

func assertStrictParsedTopLevelWatermark(t *testing.T, out, asker, agent string) {
	t.Helper()
	expectedFooter := FormatAttributionWatermark(asker, agent)
	for _, scripting := range []bool{false, true} {
		doc, err := xnethtml.ParseWithOptions(strings.NewReader(out), xnethtml.ParseOptionEnableScripting(scripting))
		if err != nil {
			t.Fatalf("expected strict parse success (scripting=%v), got err=%v\noutput:\n%s", scripting, err, out)
		}
		bodyNode := findFirstElement(doc, "body")
		if bodyNode == nil {
			t.Fatalf("missing <body> (scripting=%v)\noutput:\n%s", scripting, out)
		}
		last := lastNonWhitespaceChild(bodyNode)
		if !isMatchingAttributionParagraph(last, expectedFooter) {
			t.Fatalf("last child of <body> (scripting=%v) is not attribution <p>: got=%+v\noutput:\n%s", scripting, last, out)
		}
	}
	if again := AppendHTMLAttributionWatermark(out, asker, agent); again != out {
		t.Fatalf("AppendHTMLAttributionWatermark not idempotent:\nfirst:\n%s\nsecond:\n%s", out, again)
	}
}
