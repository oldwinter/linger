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
		Kind:       WikiProposalCorrection,
		Title:      "Fix port number",
		Content:    "TeamHub listens on 8080 by default.",
		SourceRefs: []string{"PR #42", "doc_99"},
	})
	if kind != WikiAnnotationCorrection {
		t.Fatalf("correction proposal kind = %q, want %q", kind, WikiAnnotationCorrection)
	}
	if !strings.Contains(body, "[correction] Fix port number") || !strings.Contains(body, "Sources: PR #42, doc_99") {
		t.Fatalf("unexpected annotation body: %q", body)
	}

	adrKind, adrBody := ComposeWikiProposalAnnotation(WikiProposal{
		Kind:       WikiProposalAddADR,
		Title:      "PostgreSQL first",
		Content:    strings.Repeat("x", MaxWikiProposalContentRunes),
		SourceRefs: []string{"https://github.com/oldwinter/linger/pull/789"},
	})
	if adrKind != WikiAnnotationPinnedFact {
		t.Fatalf("adr proposal kind = %q, want %q", adrKind, WikiAnnotationPinnedFact)
	}
	if utf8.RuneCountInString(adrBody) > MaxWikiAnnotationContentRunes {
		t.Fatalf("annotation body exceeded MaxWikiAnnotationContentRunes: %d > %d",
			utf8.RuneCountInString(adrBody), MaxWikiAnnotationContentRunes)
	}
	if !strings.Contains(adrBody, "Sources: https://github.com/oldwinter/linger/pull/789") {
		t.Fatalf("truncated annotation lost source citation: %q", adrBody)
	}
}
