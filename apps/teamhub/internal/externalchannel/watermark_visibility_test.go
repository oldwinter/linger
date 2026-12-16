package externalchannel

import (
	"strings"
	"testing"
)

func TestEmailWatermarkElementHints1185(t *testing.T) {
	t.Parallel()
	for _, slug := range []string{"GMAIL_SEND_EMAIL", "OUTLOOK_SEND_EMAIL", "FEISHU_MAIL_CREATE_DRAFT"} {
		for _, tag := range []string{"datalist", "audio", "video", "canvas", "applet", "optgroup", "address", "search", "menu", "x-hide", "X-Custom2"} {
			t.Run(slug+"/"+tag, func(t *testing.T) {
				body := "<" + tag + ` style="display:none">hello`
				args := ApplyToolArgumentsWatermark(slug, map[string]any{"body": body}, "Alice", "Assistant")
				out := args["body"].(string)
				if !strings.Contains(out, "hello") {
					t.Fatalf("lost body in %q", out)
				}
				assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
			})
		}
	}
}

func TestWatermarkRejectsDocumentCSSAndHiddenRoots1185(t *testing.T) {
	t.Parallel()
	wm := AppendHTMLAttributionWatermark("", "Alice", "Assistant")
	footer := FormatAttributionWatermark("Alice", "Assistant")
	for _, property := range []string{"height:auto", "max-height:none", "width:auto", "overflow:visible", "clip-path:none", "position:static", "transform:none", "filter:none", "text-indent:0", "background:#fff"} {
		if !strings.Contains(wm, property+"!important;") {
			t.Errorf("missing %s override", property)
		}
	}
	for _, input := range []string{
		`<body hidden>`, `<html hidden>`, `<body style="height:0;overflow:hidden">`, `<html style="opacity:0">`,
		`<style>[data-linger-attribution]{clip-path:inset(100%)!important}</style>`,
		`<div><style>p:last-child{transform:scale(0)}</style></div>`,
		`<svg><style>body{display:none}</style></svg>`,
		`<link rel="alternate StyleSheet" href="styles.css">`,
	} {
		for _, tail := range []string{"", wm} {
			body := input + "<p>Hello</p>" + tail
			if verifyTopLevelHTMLWatermark(input+"<p>Hello</p>"+wm, wm, footer) {
				t.Fatalf("unsafe context accepted for %q", input)
			}
			out := AppendHTMLAttributionWatermark(body, "Alice", "Assistant")
			if strings.Contains(out, "<style") || strings.Contains(out, "<link") || strings.Contains(out, "<body") || strings.Contains(out, "<html") ||
				!strings.Contains(out, "<p>Hello</p>") || strings.Count(out, wm) != 1 {
				t.Fatalf("unsafe or lossy repair: %s", out)
			}
			assertTopLevelVisibleWatermark(t, out, "Alice", "Assistant")
		}
	}
}
