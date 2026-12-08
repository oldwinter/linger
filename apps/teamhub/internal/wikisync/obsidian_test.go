package wikisync

import (
	"errors"
	"strings"
	"testing"
)

func TestValidateVaultPageKey(t *testing.T) {
	valid, err := ValidateVaultPageKey("projects/lingerx.md")
	if err != nil || valid != "projects/lingerx.md" {
		t.Fatalf("expected valid page key, got %q err=%v", valid, err)
	}

	for _, bad := range []string{
		"",
		"/etc/passwd",
		"../secret.md",
		"projects/../../outside.md",
		`projects\lingerx.md`,
		"projects/lingerx.txt",
		"projects/UPPER.md",
	} {
		if _, err := ValidateVaultPageKey(bad); !errors.Is(err, ErrInvalidPageKey) {
			t.Errorf("expected ErrInvalidPageKey for %q, got %v", bad, err)
		}
	}
}

func TestVaultFrontmatterAndObsidianLinkRoundTrip(t *testing.T) {
	meta := VaultFrontmatter{
		Title:      "LingerX Architecture",
		Collection: "projects",
		PageKey:    "projects/lingerx.md",
		DocumentID: "doc_123",
		VersionID:  "ver_456",
		SHA256:     strings.Repeat("a", 64),
		UpdatedAt:  "2026-12-06T12:00:00Z",
	}
	originalBody := strings.Join([]string{
		"# LingerX Architecture",
		"",
		"See [Sync Spec](../topics/sync-spec.md#conflicts) and [lingerx](lingerx.md).",
		"External [GitHub](https://github.com/oldwinter/linger) and image ![diagram](./diagram.png) stay unchanged.",
		"Inline code `[Not a link](../topics/code.md)` stays unchanged.",
		"",
		"```markdown",
		"[Inside fence](../topics/fence.md)",
		"```",
		"",
	}, "\n")

	rendered := RenderVaultMarkdown(meta, originalBody, true)
	if !strings.Contains(rendered, "[[topics/sync-spec#conflicts|Sync Spec]]") {
		t.Fatalf("expected Obsidian alias+anchor wikilink, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "[[projects/lingerx]]") {
		t.Fatalf("expected simplified Obsidian wikilink for matching basename, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "[GitHub](https://github.com/oldwinter/linger)") {
		t.Fatalf("expected external URL untouched, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "![diagram](./diagram.png)") {
		t.Fatalf("expected image syntax untouched, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "`[Not a link](../topics/code.md)`") {
		t.Fatalf("expected inline code untouched, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "[Inside fence](../topics/fence.md)") {
		t.Fatalf("expected fenced code untouched, got:\n%s", rendered)
	}

	parsedMeta, parsedBody, ok := ParseVaultMarkdown(rendered)
	if !ok {
		t.Fatalf("expected frontmatter to parse")
	}
	if parsedMeta.DocumentID != meta.DocumentID || parsedMeta.PageKey != meta.PageKey || parsedMeta.VersionID != meta.VersionID {
		t.Fatalf("parsed frontmatter mismatch: got %+v want %+v", parsedMeta, meta)
	}

	restored := ObsidianLinksToMarkdown(parsedBody, meta.PageKey)
	if !strings.Contains(restored, "[Sync Spec](../topics/sync-spec.md#conflicts)") {
		t.Fatalf("expected Obsidian wikilink round-trip to relative Markdown, got:\n%s", restored)
	}
	if !strings.Contains(restored, "[lingerx](lingerx.md)") {
		t.Fatalf("expected same-folder wikilink round-trip, got:\n%s", restored)
	}
}

func TestYAMLQuoteUnquoteRoundTripPreservesBackslashesAndEscapes(t *testing.T) {
	cases := []string{
		`C:\notes\new-doc`,
		`C:\t\r\n"quoted"\end`,
		"line1\nline2\\nliteral",
		`trailing-backslash\`,
		`escaped\"quote and \\n sequence`,
		"tab\tand\rcr",
	}
	for _, want := range cases {
		quoted := yamlQuote(want)
		got := yamlUnquote(quoted)
		if got != want {
			t.Errorf("yamlUnquote(yamlQuote(%q)) = %q (quoted=%s), want %q", want, got, quoted, want)
		}

		// Verify end-to-end vault frontmatter round-trip as well.
		rendered := RenderVaultMarkdown(VaultFrontmatter{
			Title:      want,
			Collection: "topics",
			PageKey:    "topics/escapes.md",
			DocumentID: "doc_escape",
			VersionID:  "ver_escape",
			SHA256:     strings.Repeat("b", 64),
			Tags:       []string{"lingerx-wiki", want},
		}, "# Body\n", false)
		parsed, _, ok := ParseVaultMarkdown(rendered)
		if !ok {
			t.Fatalf("failed to parse rendered frontmatter for %q:\n%s", want, rendered)
		}
		if parsed.Title != want {
			t.Errorf("frontmatter title round-trip for %q got %q", want, parsed.Title)
		}
	}

	// Single-quoted YAML preserves backslashes literally and unescapes doubled quotes.
	if got := yamlUnquote(`'C:\notes\it''s'`); got != `C:\notes\it's` {
		t.Errorf("single-quoted yamlUnquote got %q", got)
	}
}
