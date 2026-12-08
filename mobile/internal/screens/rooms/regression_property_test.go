package rooms

import (
	"strings"
	"testing"

	"pgregory.net/rapid"
)

// Covers commit: b43871516
// Bug class:
// - rooms-html-fragment-webview-navigation-lockdown

func TestProperty_RoomsHTMLFragmentWebViewNavigationLockdown_b43871516(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		mode := rapid.IntRange(0, 3).Draw(t, "mode")
		var rawURL string
		switch mode {
		case 0:
			// Arbitrary UTF-8 string.
			rawURL = rapid.String().Draw(t, "raw")
		case 1:
			// Adversarial schemes and origins.
			scheme := rapid.SampledFrom([]string{
				"http://", "https://", "file://", "javascript:", "data:", "linger://", "lingerx://", "about:", "blob:", "ftp://",
			}).Draw(t, "scheme")
			rest := rapid.SampledFrom([]string{
				"example.com", "/etc/passwd", "alert(1)", "text/html,<b>x</b>", "blank", "blank#frag", "blank?x=1", "srcdoc",
			}).Draw(t, "rest")
			rawURL = scheme + rest
		case 2:
			// Case and whitespace variants of about:blank or empty string.
			padL := rapid.SampledFrom([]string{"", " ", "\t", "\n"}).Draw(t, "padL")
			padR := rapid.SampledFrom([]string{"", " ", "\t", "\r"}).Draw(t, "padR")
			body := rapid.SampledFrom([]string{"", "about:blank", "ABOUT:BLANK", "About:Blank", "aBoUt:BlAnK"}).Draw(t, "body")
			rawURL = padL + body + padR
		case 3:
			// Confusable strings close to about:blank.
			rawURL = rapid.SampledFrom([]string{
				"about:blank ", "about:blank/", "about:blank#1", "about:blank?a=1", "about:srcdoc", " about:blank\x00",
			}).Draw(t, "confusable")
		}

		trimmed := strings.TrimSpace(rawURL)
		want := trimmed == "" || strings.EqualFold(trimmed, "about:blank")
		got := allowHTMLFragmentNavigation(rawURL)
		if got != want {
			t.Fatalf("allowHTMLFragmentNavigation(%q) = %v, want %v", rawURL, got, want)
		}
	})
}
