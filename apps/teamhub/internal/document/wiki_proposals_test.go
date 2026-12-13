package document

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestNormalizeWikiProposalInput(t *testing.T) {
	t.Parallel()

	normalized, err := NormalizeWikiProposalInput(CreateWikiProposalInput{
		TenantID:        "tenant_alpha",
		OwnerActorID:    "actor_human",
		ProposerActorID: "actor_architect",
		PageKey:         " /adrs/river-queue.md ",
		Kind:            WikiProposalAddADR,
		Title:           "  Use River for background jobs  ",
		TargetSection:   " Decision ",
		Content:         "Adopt River on PostgreSQL.\r\nKeep zero extra brokers.",
		SourceRefs:      []string{" PR #789 ", "document://doc_123", "PR #789"},
	})
	if err != nil {
		t.Fatalf("NormalizeWikiProposalInput returned unexpected error: %v", err)
	}
	if normalized.PageKey != "adrs/river-queue" {
		t.Fatalf("PageKey = %q, want adrs/river-queue", normalized.PageKey)
	}
	if normalized.Title != "Use River for background jobs" {
		t.Fatalf("Title = %q", normalized.Title)
	}
	if normalized.TargetSection != "Decision" {
		t.Fatalf("TargetSection = %q", normalized.TargetSection)
	}
	if normalized.Content != "Adopt River on PostgreSQL.\nKeep zero extra brokers." {
		t.Fatalf("Content = %q", normalized.Content)
	}
	if len(normalized.SourceRefs) != 2 || normalized.SourceRefs[0] != "PR #789" || normalized.SourceRefs[1] != "document://doc_123" {
		t.Fatalf("SourceRefs = %#v, want deduplicated 2 items", normalized.SourceRefs)
	}
}

func TestNormalizeWikiProposalInputRejectsMalformedFields(t *testing.T) {
	t.Parallel()

	base := CreateWikiProposalInput{
		TenantID:        "tenant_alpha",
		OwnerActorID:    "actor_human",
		ProposerActorID: "actor_bot",
		PageKey:         "projects/lingerx",
		Kind:            WikiProposalAddFact,
		Title:           "Valid title",
		Content:         "Valid factual content",
	}

	cases := []struct {
		name   string
		mutate func(*CreateWikiProposalInput)
	}{
		{"invalid_kind", func(in *CreateWikiProposalInput) { in.Kind = "overwrite_all" }},
		{"traversal_page_key", func(in *CreateWikiProposalInput) { in.PageKey = "../secrets" }},
		{"empty_title", func(in *CreateWikiProposalInput) { in.Title = "   " }},
		{"newline_in_title", func(in *CreateWikiProposalInput) { in.Title = "line1\nline2" }},
		{"empty_content", func(in *CreateWikiProposalInput) { in.Content = "   " }},
		{"control_char_content", func(in *CreateWikiProposalInput) { in.Content = "bad\x00byte" }},
		{"too_many_refs", func(in *CreateWikiProposalInput) {
			in.SourceRefs = make([]string, MaxWikiProposalSourceRefs+1)
			for i := range in.SourceRefs {
				in.SourceRefs[i] = "ref"
			}
		}},
		{"empty_ref_entry", func(in *CreateWikiProposalInput) { in.SourceRefs = []string{"   "} }},
		{"missing_proposer", func(in *CreateWikiProposalInput) { in.ProposerActorID = "" }},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			candidate := base
			tc.mutate(&candidate)
			if _, err := NormalizeWikiProposalInput(candidate); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("case %s: err = %v, want ErrInvalidInput", tc.name, err)
			}
		})
	}
}

func TestComposeWikiProposalAnnotationMappingAndBounds(t *testing.T) {
	t.Parallel()

	kind, body := ComposeWikiProposalAnnotation(WikiProposal{
		Kind:                WikiProposalCorrection,
		Title:               "Fix port number",
		ProposerDisplayName: "Architecture Bot",
		Content:             "TeamHub listens on 8080 by default.",
		SourceRefs:          []string{"PR #42", "doc_99"},
	})
	if kind != WikiAnnotationCorrection {
		t.Fatalf("correction proposal kind = %q, want %q", kind, WikiAnnotationCorrection)
	}
	if strings.Contains(body, "[correction]") {
		t.Fatalf("annotation body must not leak internal enum prefix: %q", body)
	}
	if !strings.Contains(body, "Correction: Fix port number (proposed by Architecture Bot)") ||
		!strings.Contains(body, "Sources: PR #42, doc_99") {
		t.Fatalf("unexpected annotation body: %q", body)
	}

	// Oversized 4,000-rune content with 20 long citations (>1,000 runes total)
	// must stay within the 2,000-rune annotation cap while preserving citations
	// instead of silently dropping all source references.
	longRefs := make([]string, 0, MaxWikiProposalSourceRefs)
	for i := 0; i < MaxWikiProposalSourceRefs; i++ {
		longRefs = append(longRefs, "https://github.com/oldwinter/linger/pull/"+strings.Repeat("9", 40)+"/"+string(rune('a'+i)))
	}
	adrKind, adrBody := ComposeWikiProposalAnnotation(WikiProposal{
		Kind:                WikiProposalAddADR,
		Title:               "PostgreSQL first",
		ProposerDisplayName: "Architecture Lead",
		Content:             strings.Repeat("x", MaxWikiProposalContentRunes),
		SourceRefs:          longRefs,
	})
	if adrKind != WikiAnnotationPinnedFact {
		t.Fatalf("adr proposal kind = %q, want %q", adrKind, WikiAnnotationPinnedFact)
	}
	if strings.Contains(adrBody, "[add_adr]") {
		t.Fatalf("annotation body must not leak raw [add_adr] token: %q", adrBody)
	}
	if utf8.RuneCountInString(adrBody) > MaxWikiAnnotationContentRunes {
		t.Fatalf("annotation body exceeded MaxWikiAnnotationContentRunes: %d > %d",
			utf8.RuneCountInString(adrBody), MaxWikiAnnotationContentRunes)
	}
	if !strings.Contains(adrBody, "ADR: PostgreSQL first (proposed by Architecture Lead)") {
		t.Fatalf("annotation body lost clean label or proposer attribution: %q", adrBody)
	}
	if !strings.Contains(adrBody, "Sources: "+longRefs[0]) {
		t.Fatalf("truncated annotation lost first source citation: %q", adrBody)
	}
	if !strings.Contains(adrBody, "more)") {
		t.Fatalf("expected bounded citation summary marker (+N more): %q", adrBody)
	}
}

func TestComposeWikiProposalSourceMarkdownPreservesFullContentAndAllCitations(t *testing.T) {
	t.Parallel()

	refs := make([]string, 0, MaxWikiProposalSourceRefs)
	for i := 0; i < MaxWikiProposalSourceRefs; i++ {
		refs = append(refs, "https://github.com/oldwinter/linger/issues/"+string(rune('a'+i))+"-citation")
	}
	longBody := strings.Repeat("a", MaxWikiProposalContentRunes-12) + "TAIL_MARKER!"
	markdown := ComposeWikiProposalSourceMarkdown(WikiProposal{
		ID:                  "wprop_full_1",
		PageKey:             "adrs/river-queue",
		Kind:                WikiProposalAddADR,
		Title:               "Adopt River on PostgreSQL",
		TargetSection:       "Decision",
		ProposerActorID:     "actor_arch",
		ProposerDisplayName: "Architecture Lead",
		DecisionNote:        "Approved for v0.6 rollout",
		Content:             longBody,
		SourceRefs:          refs,
	})
	if !strings.Contains(markdown, "TAIL_MARKER!") {
		t.Fatalf("source markdown truncated 4,000-rune proposal body")
	}
	if !strings.Contains(markdown, "- Target Page: adrs/river-queue.md") ||
		!strings.Contains(markdown, "- Target Section: Decision") ||
		!strings.Contains(markdown, "- Proposed By: Architecture Lead") ||
		!strings.Contains(markdown, "- Approval Note: Approved for v0.6 rollout") {
		t.Fatalf("source markdown missing expected metadata:\n%s", markdown)
	}
	for _, ref := range refs {
		if !strings.Contains(markdown, "- "+ref) {
			t.Fatalf("source markdown dropped citation %q", ref)
		}
	}
}

func TestWikiProposalRefreshPageKey(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"adrs/river-queue":       "adrs/river-queue.md",
		"/Projects/LingerX.MD/":  "projects/lingerx.md",
		"runbooks/deploy-checks": "runbooks/deploy-checks.md",
		"index":                  "",
		"projects/index":         "",
		"../secrets":             "",
		"":                       "",
	}
	for input, want := range cases {
		if got := wikiProposalRefreshPageKey(input); got != want {
			t.Fatalf("wikiProposalRefreshPageKey(%q) = %q, want %q", input, got, want)
		}
	}
}
