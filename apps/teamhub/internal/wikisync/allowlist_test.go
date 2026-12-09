package wikisync

import (
	"strings"
	"testing"
)

func TestHasStrictFrontmatterPublishTrue(t *testing.T) {
	t.Parallel()

	accepted := []struct {
		name string
		md   string
	}{
		{
			name: "strict boolean true",
			md:   "---\ntitle: \"Public Note\"\npublish: true\n---\n\n# Public Note\n",
		},
		{
			name: "strict boolean true with trailing comment",
			md:   "---\ntitle: \"Public Note\"\npublish: true # owner approved\n---\n\nBody\n",
		},
		{
			name: "crlf frontmatter with trailing spaces on delimiter",
			md:   "---  \r\npublish: true\r\n---  \r\n\r\nBody\r\n",
		},
		{
			name: "quoted title containing indented delimiter line before real publish true",
			md:   "---\ntitle: \"Intro\n  ---\nSection\"\npublish: true\n---\n\nBody\n",
		},
	}
	for _, tc := range accepted {
		t.Run("accept_"+tc.name, func(t *testing.T) {
			if !HasStrictFrontmatterPublishTrue(tc.md) {
				t.Fatalf("expected publish: true to be accepted for %q", tc.md)
			}
		})
	}

	rejected := []struct {
		name string
		md   string
	}{
		{
			name: "no frontmatter",
			md:   "# Plain Note\n\npublish: true\n",
		},
		{
			name: "double-quoted string true",
			md:   "---\npublish: \"true\"\n---\n\nBody\n",
		},
		{
			name: "single-quoted string true",
			md:   "---\npublish: 'true'\n---\n\nBody\n",
		},
		{
			name: "yaml 1.1 yes",
			md:   "---\npublish: yes\n---\n\nBody\n",
		},
		{
			name: "numeric 1",
			md:   "---\npublish: 1\n---\n\nBody\n",
		},
		{
			name: "capitalized True",
			md:   "---\npublish: True\n---\n\nBody\n",
		},
		{
			name: "uppercase TRUE",
			md:   "---\npublish: TRUE\n---\n\nBody\n",
		},
		{
			name: "boolean false",
			md:   "---\npublish: false\n---\n\nBody\n",
		},
		{
			name: "indented nested publish key",
			md:   "---\nmeta:\n  publish: true\n---\n\nBody\n",
		},
		{
			name: "duplicate conflicting publish keys fail closed",
			md:   "---\npublish: true\npublish: false\n---\n\nBody\n",
		},
		{
			name: "unclosed frontmatter",
			md:   "---\npublish: true\n# Body without closing delimiter\n",
		},
		{
			name: "multiline double-quoted scalar smuggling publish true",
			md:   "---\ntitle: \"Draft\npublish: true\nend\"\n---\n\nBody\n",
		},
		{
			name: "multiline single-quoted scalar smuggling publish true",
			md:   "---\ntitle: 'Draft\npublish: true\nend'\n---\n\nBody\n",
		},
		{
			name: "multiline flow sequence smuggling publish true",
			md:   "---\ntags: [\npublish: true\n]\n---\n\nBody\n",
		},
		{
			name: "multiline quoted delimiter smuggling publish true inside string",
			md:   "---\ntitle: \"Draft\n---\npublish: true\n\"\n---\n\nBody\n",
		},
		{
			name: "duplicate publish true keys fail closed",
			md:   "---\npublish: true\npublish: true\n---\n\nBody\n",
		},
		{
			name: "quoted publish key fails closed",
			md:   "---\n\"publish\": true\n---\n\nBody\n",
		},
		{
			name: "yaml alias to boolean true fails closed",
			md:   "---\nanchor: &t true\npublish: *t\n---\n\nBody\n",
		},
		{
			name: "yaml merge key fails closed",
			md:   "---\nbase: &b\n  publish: true\n<<: *b\n---\n\nBody\n",
		},
		{
			name: "block literal scalar true fails closed",
			md:   "---\npublish: |\n  true\n---\n\nBody\n",
		},
		{
			name: "malformed yaml fails closed",
			md:   "---\ntitle: [unclosed\npublish: true\n---\n\nBody\n",
		},
	}
	for _, tc := range rejected {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			if HasStrictFrontmatterPublishTrue(tc.md) {
				t.Fatalf("expected non-strict publish value to be rejected for %q", tc.md)
			}
		})
	}
}

func TestIsGardenPagePublishableBlocksPrivateCollectionsEvenWhenApproved(t *testing.T) {
	t.Parallel()

	publishMD := "---\npublish: true\n---\n\n# Private\n"
	for _, pageKey := range []string{
		"contacts/alice.md",
		"clients/acme.md",
		"sessions/2026-12-08.md",
		"timeline/2026-12.md",
		"daily/2026-12-08.md",
		"private/diary.md",
		"topics/private/secret.md",
		"index.md",
		"topics/index.md",
	} {
		col := CollectionFromPageKey(pageKey)
		if IsGardenPagePublishable(pageKey, col, publishMD, true) {
			t.Fatalf("private page %q must NEVER be publishable even with publish: true and publishApproved=true", pageKey)
		}
	}

	// Non-private pages are unpublished by default (fail-closed).
	plainMD := "# Topic\n\nBody.\n"
	if IsGardenPagePublishable("topics/architecture.md", "topics", plainMD, false) {
		t.Fatal("unpublished topic must default to false (fail-closed)")
	}
	if !IsGardenPagePublishable("topics/architecture.md", "topics", plainMD, true) {
		t.Fatal("owner publishApproved=true must allow eligible topic page")
	}
	if !IsGardenPagePublishable("topics/architecture.md", "topics", publishMD, false) {
		t.Fatal("strict frontmatter publish: true must allow eligible topic page")
	}
}

func TestSanitizeForGardenStripsLintWarningsAndPrunesUnpublishedLinks(t *testing.T) {
	t.Parallel()

	raw := strings.Join([]string{
		"---",
		`title: "System Design"`,
		"publish: true",
		"lint_warnings:",
		`  - "Claim contradicts private session 2026-12-01"`,
		`  - "Unverified deadline for Q4"`,
		`linger_page_key: "topics/system-design.md"`,
		"---",
		"",
		"# System Design",
		"",
		"Approved link: [Architecture](./architecture.md#overview) and [[topics/architecture|Arch Obsidian]].",
		"Unpublished MD link: [Secret Roadmap](../projects/secret-roadmap.md).",
		"Unpublished Obsidian link: [[projects/secret-roadmap|Secret Roadmap]].",
		"Private timeline link: [March Log](../timeline/2026-03.md) and [[daily/2026-12-08|Today]].",
		"Private folder link: [Diary](../private/diary.md).",
	}, "\n")

	slugs := AllocateGardenSlugs([]GardenSlugCandidate{
		{PageKey: "topics/system-design.md", Title: "System Design", Collection: "topics"},
		{PageKey: "topics/architecture.md", Title: "Architecture", Collection: "topics"},
	})
	opts := DefaultGardenExportOptions()
	opts.EnforceAllowedLinks = true
	opts.AllowedPageSlugs = BuildAllowedPageSlugMap(slugs)
	opts.SlugOverride = slugs["topics/system-design.md"]

	res := SanitizeForGarden(GardenExportInput{
		PageKey:    "topics/system-design.md",
		Title:      "System Design",
		Collection: "topics",
		UpdatedAt:  "2026-12-09T12:00:00Z",
		Markdown:   raw,
		Options:    opts,
	})
	if res.Blocked {
		t.Fatalf("unexpected block: %+v", res.Findings)
	}
	out := res.SanitizedMarkdown
	for _, forbidden := range []string{
		"lint_warnings",
		"Claim contradicts private session",
		"Unverified deadline",
		"secret-roadmap",
		"Secret Roadmap",
		"timeline/2026-03",
		"daily/2026-12-08",
		"private/diary",
	} {
		if strings.Contains(out, forbidden) {
			t.Errorf("sanitized markdown leaked %q:\n%s", forbidden, out)
		}
	}
	for _, required := range []string{
		"[Architecture](./architecture.md#overview)",
		"[Arch Obsidian](./architecture.md)",
		"[redacted-internal-link]",
	} {
		if !strings.Contains(out, required) {
			t.Errorf("sanitized markdown missing %q:\n%s", required, out)
		}
	}

	hasInternalFM := false
	hasUnpublished := false
	for _, r := range res.Redactions {
		if r.Kind == "internal_frontmatter" && r.Count >= 2 {
			hasInternalFM = true
		}
		if r.Kind == "unpublished_links" && r.Count == 2 {
			hasUnpublished = true
		}
	}
	if !hasInternalFM {
		t.Errorf("expected internal_frontmatter redaction counting lint_warnings + internal keys, got %+v", res.Redactions)
	}
	if !hasUnpublished {
		t.Errorf("expected unpublished_links redaction count=2, got %+v", res.Redactions)
	}

	// Graph and search index must contain ONLY approved pages and edges.
	graph := BuildGardenPublicGraph([]GardenPublicPageInput{
		{Slug: "system-design", Title: "System Design", Collection: "topics", SanitizedMarkdown: out},
		{Slug: "architecture", Title: "Architecture", Collection: "topics", SanitizedMarkdown: "# Architecture\n"},
	})
	if len(graph.Nodes) != 2 || len(graph.Edges) != 1 || graph.Edges[0].SourceSlug != "system-design" || graph.Edges[0].TargetSlug != "architecture" {
		t.Fatalf("unexpected public graph: %+v", graph)
	}
	index := BuildGardenSearchIndex([]GardenPublicPageInput{
		{Slug: "system-design", Title: "System Design", Collection: "topics", SanitizedMarkdown: out},
	})
	if len(index) != 1 || strings.Contains(index[0].Excerpt, "secret-roadmap") {
		t.Fatalf("unexpected search index: %+v", index)
	}

	// Full-scope metadata secret scan catches secrets in snapshot title/description without raw echo.
	syntheticSecret := "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
	metaFindings := ScanGardenMetadataForSecrets("Garden "+syntheticSecret, "", graph, index)
	if len(metaFindings) == 0 {
		t.Fatal("expected secret in snapshot title to be detected")
	}
	for _, f := range metaFindings {
		if strings.Contains(f.MaskedLocation, syntheticSecret) {
			t.Fatalf("metadata finding leaked raw secret: %q", f.MaskedLocation)
		}
	}
}

func TestSanitizeForGardenPrunesReferenceLinksEmbedsAndSpacedAngleTargets(t *testing.T) {
	t.Parallel()

	raw := strings.Join([]string{
		"---",
		`title: "Public Spec"`,
		"publish: true",
		"---",
		"",
		"# Public Spec",
		"",
		"Embed unpublished: ![Secret](../projects/secret.md) and ![Alice](../contacts/alice.md).",
		"Angle spaced unpublished: [Draft](<../projects/secret plan.md>).",
		"Angle spaced approved: [Arch](<./architecture.md>).",
		"Reference link usage: [Alice][c], [Secret][r], [Spaced][s], [Approved][ok].",
		"",
		"[c]: ../contacts/alice.md",
		"[r]: ../projects/secret.md",
		"[s]: <../projects/secret plan.md>",
		"[ok]: ./architecture.md",
		"",
		"```python",
		"# CodeCommentNotHeading",
		"x = 1",
		"```",
		"",
		"## Real Heading",
	}, "\n")

	slugs := AllocateGardenSlugs([]GardenSlugCandidate{
		{PageKey: "topics/public-spec.md", Title: "Public Spec", Collection: "topics"},
		{PageKey: "topics/architecture.md", Title: "Architecture", Collection: "topics"},
	})
	opts := DefaultGardenExportOptions()
	opts.EnforceAllowedLinks = true
	opts.AllowedPageSlugs = BuildAllowedPageSlugMap(slugs)
	opts.SlugOverride = slugs["topics/public-spec.md"]

	res := SanitizeForGarden(GardenExportInput{
		PageKey:    "topics/public-spec.md",
		Title:      "Public Spec",
		Collection: "topics",
		UpdatedAt:  "2026-12-09T12:00:00Z",
		Markdown:   raw,
		Options:    opts,
	})
	if res.Blocked {
		t.Fatalf("unexpected block: %+v", res.Findings)
	}
	out := res.SanitizedMarkdown
	for _, forbidden := range []string{
		"contacts/alice",
		"projects/secret.md",
		"secret plan.md",
	} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("sanitized markdown leaked private/unpublished link %q:\n%s", forbidden, out)
		}
	}
	for _, required := range []string{
		"[Arch](./architecture.md)",
		"[ok]: ./architecture.md",
	} {
		if !strings.Contains(out, required) {
			t.Fatalf("sanitized markdown missing approved link %q:\n%s", required, out)
		}
	}

	// BuildGardenSearchIndex must ignore # comments inside fenced code blocks.
	index := BuildGardenSearchIndex([]GardenPublicPageInput{
		{Slug: "public-spec", Title: "Public Spec", Collection: "topics", SanitizedMarkdown: out},
	})
	if len(index) != 1 {
		t.Fatalf("expected 1 search index entry, got %d", len(index))
	}
	for _, h := range index[0].Headings {
		if strings.Contains(h, "CodeCommentNotHeading") {
			t.Fatalf("search index mistakenly extracted fenced code comment as heading: %+v", index[0].Headings)
		}
	}
	if !strings.Contains(strings.Join(index[0].Headings, ","), "Real Heading") {
		t.Fatalf("expected Real Heading in search index headings, got %+v", index[0].Headings)
	}
}
