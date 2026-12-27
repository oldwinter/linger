package document

import (
	"bytes"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestHTMLExcerptSkipsFallbackMarkupAndTitles(t *testing.T) {
	for _, hidden := range []string{
		"<iframe><p>Fallback</p></iframe>",
		"<noembed><b>Fallback</b></noembed>",
		"<noframes><div>Fallback</div></noframes>",
		"<svg><title>Logo</title></svg>",
		"<title>Late metadata</title>",
		"<div style='display: none'>Draft</div>",
		"<span style='color:red; VISIBILITY: hidden !important'>Draft</span>",
		"<span style='visibility: collapse'>Draft</span>",
		"<div style='mso-hide:all'>Draft</div>",
		"<div hidden style='display:block!important'>Draft</div>",
		"<div style='display:none /* preview */'>Draft</div>",
		"<div style=\"content:'unfinished\n;display:none\">Draft</div>",
		"<div style='content:\"unfinished\n;visibility:hidden'>Draft</div>",
		"<div style='/* ui */ visibility /* key */ : /* value */ hidden ! /* required */ important'>Draft</div>",
		"<div style='color:red; mso-hide:all /* preview; */'>Draft</div>",
	} {
		raw := "<body><p>Before</p>" + hidden + "<p>After</p></body>"
		if got := ExtractTextExcerpt("text/html", "file.html", []byte(raw)); got != "Before After" {
			t.Errorf("excerpt with %q = %q", hidden, got)
		}
	}
}

func TestHTMLExcerptKeepsVisibleStyles(t *testing.T) {
	for _, style := range []string{
		"--mobile-display:none", "--visibility:hidden", "display:none-other", "visibility:hidden-label",
		"color:red /* ; display:none; */", "content:'text; visibility:hidden; more'", "display:no/**/ne",
		"color:red /* note\n; display:none; */", "content:'line\\\n; display:none; more'",
	} {
		raw := `<p style="` + style + `">Visible report</p>`
		if got := ExtractTextExcerpt("text/html", "file.html", []byte(raw)); got != "Visible report" {
			t.Errorf("visible paragraph with %q returned %q", style, got)
		}
	}
}

func TestHTMLExcerptBlockBoundaries(t *testing.T) {
	raw := "<dl><dt>Status</dt><dd>Ready</dd></dl><p>Re<strong>view</strong></p>"
	if got := ExtractTextExcerpt("text/html", "file.html", []byte(raw)); got != "Status Ready Review" {
		t.Errorf("compact HTML excerpt = %q", got)
	}
}

func TestHTMLExcerptResolvesInlineVisibilityOverrides(t *testing.T) {
	for _, tc := range []struct {
		style string
		want  string
	}{
		{"display:none;display:block", "Orchid budget"},
		{"display:none;DISPLAY:inline !important", "Orchid budget"},
		{"visibility:hidden;visibility:visible", "Orchid budget"},
		{"visibility:collapse;visibility:visible", "Orchid budget"},
		{"visibility:collapse!important;visibility:visible !important", "Orchid budget"},
		{"display:block !important;display:none", "Orchid budget"},
		{"visibility:hidden!important;visibility:visible !important", "Orchid budget"},
		{"mso-hide:all;mso-hide:none", "Orchid budget"},
		{"display:none!important;display:block", ""},
		{"display:block;display:none", ""},
		{"display:none;display:invalid", ""},
		{"display:none;display:\u00a0block", ""},
		{"display:none;background:url(data:image/gif;display:block;x)", ""},
		{"display:none;--x:(a;display:block;b)", ""},
		{`display:\6e one`, ""},
		{`dis\70 lay:none`, ""},
		{`display:\00006Eone`, ""},
		{`visibility:\68 idden`, ""},
		{"display:/*x*/none", ""},
		{"visibility:collapse", ""},
		{"visibility:collapse!important;visibility:visible", ""},
		{"visibility:collapse;visibility:invalid", ""},
		{"visibility:hidden;visibility:\u00a0visible", ""},
		{"display:none;visibility:hidden;display:block", ""},
		{"mso-hide:all;display:block", ""},
	} {
		raw := `<p style="` + tc.style + `">Orchid budget</p>`
		if got := ExtractTextExcerpt("text/html", "report.html", []byte(raw)); got != tc.want {
			t.Errorf("style %q: excerpt = %q, want %q", tc.style, got, tc.want)
		}
	}
}

func TestHTMLExcerptPropagatesInheritedVisibility(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "visibility hidden parent with visibility visible direct child",
			raw:  `<div style="visibility:hidden"><span style="visibility:visible">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "visibility collapse parent with visibility visible child",
			raw:  `<div style="visibility:collapse"><span style="visibility:visible">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "table row visibility collapse with visibility visible cell",
			raw:  `<table><tr style="visibility:collapse"><td>Hidden</td><td style="visibility:visible">Shown</td></tr></table>`,
			want: "Shown",
		},
		{
			name: "deeply nested visibility visible descendant",
			raw:  `<div style="visibility:hidden"><section><p><span style="visibility:visible">Deep <strong>shown</strong></span></p></section></div>`,
			want: "Deep shown",
		},
		{
			name: "sibling hidden text is excluded around visible child",
			raw:  `<div style="visibility:hidden">Secret lead <span style="visibility:visible">Shown</span> secret tail</div>`,
			want: "Shown",
		},
		{
			name: "nested re-hide and re-show across hidden and collapse",
			raw:  `<div style="visibility:hidden">A<span style="visibility:visible">B <em style="visibility:hidden">C<b style="visibility:visible">D</b></em> E <i style="visibility:collapse">F<u style="visibility:visible">G</u></i> H</span>I</div>`,
			want: "B D E G H",
		},
		{
			name: "block boundaries preserved between visible descendants in hidden container",
			raw:  `<div style="visibility:hidden"><p><span style="visibility:visible">First</span></p><p><span style="visibility:visible">Second</span></p></div>`,
			want: "First Second",
		},
		{
			name: "visibility inherit and unset stay hidden inside hidden parent",
			raw:  `<div style="visibility:hidden"><span style="visibility:inherit">A</span><span style="visibility:unset">B</span><span style="visibility:revert">C</span></div>`,
			want: "",
		},
		{
			name: "visibility initial overrides inherited hidden",
			raw:  `<div style="visibility:hidden"><span style="visibility:initial">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "display block override with visibility hidden still allows visible child",
			raw:  `<div style="display:none;visibility:hidden;display:block">Hidden <span style="visibility:visible">Shown</span></div>`,
			want: "Shown",
		},
		{
			name: "display none parent drops visibility visible and display block children",
			raw:  `<div style="display:none"><span style="visibility:visible">Hidden1</span><div style="display:block !important">Hidden2</div></div>`,
			want: "",
		},
		{
			name: "hidden attribute parent drops visibility visible and display block children",
			raw:  `<div hidden><span style="visibility:visible">Hidden1</span><div style="display:block !important">Hidden2</div></div>`,
			want: "",
		},
		{
			name: "mso-hide all parent drops visibility visible and display block children",
			raw:  `<div style="mso-hide:all"><span style="visibility:visible">Hidden1</span><div style="display:block;mso-hide:none">Hidden2</div></div>`,
			want: "",
		},
		{
			name: "fallback element inside hidden parent stays dropped even with visibility visible",
			raw:  `<div style="visibility:hidden"><script style="visibility:visible">secret()</script><span style="visibility:visible">Shown</span></div>`,
			want: "Shown",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := ExtractTextExcerpt("text/html", "report.html", []byte(tc.raw)); got != tc.want {
				t.Fatalf("excerpt = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestHTMLFolderExcerpt(t *testing.T) {
	raw := `<head><title>Metadata</title><style>p { color: red }</style></head>
	<body><script>setup()</script><template>Draft</template><div hidden>Secret</div>
	<h1 data-range="a > b">R&amp;D</h1><p>Re<strong>view</strong><br>3 &lt; 4 &amp;lt;</p></body>`
	const want = "R&D Review 3 < 4 &lt;"
	for _, tc := range []struct{ media, filename string }{
		{"text/html; charset=utf-8", "report"},
		{"application/octet-stream", "report.HTML"},
	} {
		if got := ExtractTextExcerpt(tc.media, tc.filename, []byte(raw)); got != want {
			t.Errorf("excerpt = %q, want %q", got, want)
		}
	}
	if got := ExtractTextExcerpt("text/html", "file.html", []byte("<p>Lead</p><script>incomplete")); got != "Lead" {
		t.Errorf("truncated HTML excerpt = %q", got)
	}
}

func TestExtractTextExcerpt(t *testing.T) {
	t.Run("strips frontmatter, redundant heading, markdown formatting, and code fences", func(t *testing.T) {
		raw := "\uFEFF---\ntitle: Test\ntags: [qa]\n---\n\n# 01-desktop-install\n\n```bash\necho skip\n```\n\nCovers **macOS**, _Windows_, and [Linux](https://example.test) install checklists.\n- Upgrade retention check\n"
		got := ExtractTextExcerpt("text/markdown", "01-desktop-install.md", []byte(raw))
		want := "Covers macOS, _Windows_, and Linux install checklists. Upgrade retention check"
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	})

	t.Run("handles UTF-8 truncation boundary cleanly", func(t *testing.T) {
		repeated := strings.Repeat("\u4e2d\u6587\u6d4b\u8bd5", 100)
		// Cut in the middle of a 3-byte UTF-8 rune.
		raw := []byte(repeated)[:199]
		got := ExtractTextExcerpt("text/plain", "notes.txt", raw)
		if !utf8.ValidString(got) {
			t.Fatalf("expected valid UTF-8, got %q", got)
		}
		if got == "" {
			t.Fatal("expected non-empty excerpt")
		}
		if runes := utf8.RuneCountInString(got); runes > ExcerptMaxRunes {
			t.Fatalf("expected <= %d runes, got %d", ExcerptMaxRunes, runes)
		}
	})

	t.Run("truncates long text with ellipsis", func(t *testing.T) {
		long := strings.Repeat("word ", 60)
		got := ExtractTextExcerpt("text/plain", "readme.txt", []byte(long))
		if !strings.HasSuffix(got, "\u2026") {
			t.Fatalf("expected ellipsis suffix, got %q", got)
		}
		if runes := utf8.RuneCountInString(got); runes > ExcerptMaxRunes {
			t.Fatalf("expected <= %d runes, got %d", ExcerptMaxRunes, runes)
		}
	})

	t.Run("ignores binary payloads and non-text media types", func(t *testing.T) {
		if got := ExtractTextExcerpt("image/png", "shot.png", []byte("not-text")); got != "" {
			t.Fatalf("expected empty for image/png, got %q", got)
		}
		if got := ExtractTextExcerpt("text/plain", "weird.txt", bytes.Join([][]byte{[]byte("hi"), {0}, []byte("there")}, nil)); got != "" {
			t.Fatalf("expected empty for NUL bytes, got %q", got)
		}
	})
}

func TestExcerptKeepsHTMLClosureBeforeFence(t *testing.T) {
	for _, block := range []string{
		"<!--\ndraft note\n--> Launch checklist for macOS",
		"<pre>\nexample\n</pre> Launch checklist for macOS",
	} {
		// Adding a fenced example must not change the preceding excerpt.
		want := ExtractTextExcerpt("text/markdown", "notes.md", []byte(block))
		got := ExtractTextExcerpt("text/markdown", "notes.md", []byte(block+"\n\n~~~\ncode\n~~~"))
		if got != want || !strings.Contains(got, "Launch checklist for macOS") {
			t.Errorf("excerpt for %q with fence = %q, want %q", block, got, want)
		}
	}
}

func TestExcerptMatchesOpeningFence(t *testing.T) {
	for _, tc := range []struct{ raw, want string }{
		{"Before\n````md\n```go\nexample\n```\n````\nAfter", "Before After"},
		{"Before\n~~~\n```\nexample\n~~~~  \nAfter", "Before After"},
		{"Before\n```\n```text\nexample\n```\nAfter", "Before After"},
		{"Before\n~~~~\n~~~\nexample", "Before"},
		{"Before\n~~~md\n    ~~~\nexample\n~~~\nAfter", "Before After"},
		{"Before\n   ~~~md\n\t~~~\nexample\n   ~~~\t\nAfter", "Before After"},
		{"Before\n    ```\nAfter", "Before After"},
		{"10. Run\n\n    ```sh\n    echo demo\n    ```\n\n    Done", "Run Done"},
		{"> Before\n> ~~~md\n> example\n> ~~~\n> After", "Before After"},
		{"- Before\n  ~~~\n  example\n\nAfter", "Before After"},
		{"Before\n```inline```\nAfter", "Before inline After"},
	} {
		if got := ExtractTextExcerpt("text/markdown", "notes.md", []byte(tc.raw)); got != tc.want {
			t.Errorf("excerpt of %q = %q, want %q", tc.raw, got, tc.want)
		}
	}
}

func TestSanitizeArchiveRootName(t *testing.T) {
	cases := []struct {
		raw, fallback, want string
	}{
		{"linger-test-map-v3.8", "group_1", "linger-test-map-v3.8"},
		{"room_1/sub/docs", "group_1", "docs"},
		{"..\\..\\evil:dir*", "group_1", "evil_dir_"},
		{"..", "group_1", "group_1"},
		{"...", "...", "folder"},
	}
	for _, tc := range cases {
		if got := SanitizeArchiveRootName(tc.raw, tc.fallback); got != tc.want {
			t.Errorf("SanitizeArchiveRootName(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
	}
}

func TestSanitizeArchiveEntryPath(t *testing.T) {
	used := map[string]int{}
	p1, err := SanitizeArchiveEntryPath("docs/00-index.md", "00-index.md", used)
	if err != nil || p1 != "docs/00-index.md" {
		t.Fatalf("unexpected p1=%q err=%v", p1, err)
	}
	// Case-insensitive collision is disambiguated cleanly.
	p2, err := SanitizeArchiveEntryPath("docs/00-INDEX.md", "00-INDEX.md", used)
	if err != nil || p2 != "docs/00-INDEX (2).md" {
		t.Fatalf("unexpected p2=%q err=%v", p2, err)
	}

	for _, bad := range []string{
		"",
		"/etc/passwd",
		"../secret.txt",
		"a/../../secret.txt",
		"C:/windows/system32/cmd.exe",
		"foo\x00bar.txt",
		"./hidden.md",
	} {
		if got, err := SanitizeArchiveEntryPath(bad, "fallback.txt", map[string]int{}); err == nil {
			t.Errorf("expected error for unsafe path %q, got %q", bad, got)
		}
	}
}
