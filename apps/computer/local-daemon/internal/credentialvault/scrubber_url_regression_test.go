package credentialvault

import (
	"errors"
	"strings"
	"testing"
)

func TestSecretScrubberDecodesSlashesQuotesES6UnicodeAndHTMLLigatures(t *testing.T) {
	t.Parallel()

	s := NewSecretScrubber(0, 0)
	defer s.Clear()
	s.Register([]byte("my/sec'ret"))
	s.Register([]byte(`my"dbl`))
	s.Register([]byte("passf"))

	cases := []struct {
		name string
		in   string
		want string
	}{
		{
			name: "json_escaped_slash_and_single_quote",
			in:   `{"v":"my\/sec\'ret"}`,
			want: `{"v":"` + RedactedPlaceholder + `"}`,
		},
		{
			name: "json_escaped_double_quote",
			in:   `{"v":"my\"dbl"}`,
			want: `{"v":"` + RedactedPlaceholder + `"}`,
		},
		{
			name: "es6_unicode_codepoint_escape",
			in:   `const s = "\u{6d}y/sec'ret";`,
			want: `const s = "` + RedactedPlaceholder + `";`,
		},
		{
			name: "es6_unicode_codepoint_escape_leading_zeros",
			in:   `const s = "\u{00006D}y/sec'ret";`,
			want: `const s = "` + RedactedPlaceholder + `";`,
		},
		{
			name: "html_ligature_entity_expanded_to_full_entity_boundary",
			in:   `<div>pass&fjlig;</div>`,
			want: `<div>` + RedactedPlaceholder + `</div>`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := s.ScrubString(tc.in)
			if got != tc.want {
				t.Fatalf("ScrubString(%q) = %q, want %q", tc.in, got, tc.want)
			}
			if strings.Contains(got, "&fjlig;") || strings.Contains(got, "sec") || strings.Contains(got, "dbl") {
				t.Fatalf("ScrubString(%q) left secret fragment in %q", tc.in, got)
			}
		})
	}
}

func TestMatchExpectedPageURLRejectsEncodedSlashBackslashAndDotTraversal(t *testing.T) {
	t.Parallel()

	traversalCases := []struct {
		name        string
		liveURL     string
		expectedURL string
	}{
		{"encoded_slash_dotdot", "https://acme.com/evil%2F..%2Flogin", "https://acme.com/login"},
		{"encoded_lowercase_slash_dotdot", "https://acme.com/evil%2f..%2flogin", "https://acme.com/login"},
		{"encoded_backslash_dotdot", "https://acme.com/evil%5C..%5Clogin", "https://acme.com/login"},
		{"encoded_lowercase_backslash", "https://acme.com/evil%5c..%5clogin", "https://acme.com/login"},
		{"raw_dotdot_segment", "https://acme.com/evil/../login", "https://acme.com/login"},
		{"encoded_dotdot_segment", "https://acme.com/evil/%2e%2e/login", "https://acme.com/login"},
		{"single_dot_segment", "https://acme.com/./login", "https://acme.com/login"},
		{"expected_url_with_traversal", "https://acme.com/login", "https://acme.com/evil%2F..%2Flogin"},
	}

	for _, tc := range traversalCases {
		t.Run(tc.name, func(t *testing.T) {
			err := MatchExpectedPageURL(tc.liveURL, tc.expectedURL)
			if !errors.Is(err, ErrDomainMismatch) {
				t.Fatalf("MatchExpectedPageURL(%q, %q) = %v, want ErrDomainMismatch", tc.liveURL, tc.expectedURL, err)
			}
		})
	}
}
