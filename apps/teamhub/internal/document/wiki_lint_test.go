package document

import (
	"errors"
	"testing"
)

func TestValidateLintOnlyMarkdownChange(t *testing.T) {
	t.Parallel()

	existingJSON := []byte("---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": false,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  }\n}\n---\n\n# Alpha\n\nBody paragraph.\n")
	validCandidate := []byte("---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": false,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  },\n  \"lint_warnings\": [\n    {\n      \"id\": \"lint_1\",\n      \"claim\": \"Date mismatch\",\n      \"concern\": \"Line 3 says May 1, line 7 says July 9\",\n      \"source_ref\": \"projects/alpha.md:L3\",\n      \"source_line\": 3,\n      \"severity\": \"high\",\n      \"checked_by\": \"gpt-5.4 (heterogeneous)\"\n    }\n  ]\n}\n---\n\n# Alpha\n\nBody paragraph.\n")
	if err := validateLintOnlyMarkdownChange(existingJSON, validCandidate); err != nil {
		t.Fatalf("expected valid lint_warnings addition to pass, got %v", err)
	}

	// Clearing stale lint_warnings while keeping body and other keys identical must pass.
	if err := validateLintOnlyMarkdownChange(validCandidate, existingJSON); err != nil {
		t.Fatalf("expected clearing lint_warnings to pass, got %v", err)
	}

	// Mutating publish flag must fail closed.
	publishMutated := []byte("---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": true,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  }\n}\n---\n\n# Alpha\n\nBody paragraph.\n")
	if err := validateLintOnlyMarkdownChange(existingJSON, publishMutated); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected publish mutation to return ErrInvalidInput, got %v", err)
	}

	// Mutating body bytes must fail closed.
	bodyMutated := []byte("---\n{\n  \"type\": \"Project\",\n  \"title\": \"Alpha\",\n  \"publish\": false,\n  \"generated\": {\n    \"by\": \"linger-llm-wiki/1\",\n    \"model\": \"claude-sonnet-4-6\"\n  }\n}\n---\n\n# Alpha\n\nTampered body.\n")
	if err := validateLintOnlyMarkdownChange(existingJSON, bodyMutated); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected body mutation to return ErrInvalidInput, got %v", err)
	}

	// More than 2 lint_warnings items must fail closed.
	tooManyWarnings := []byte("---\ntype: Project\ntitle: Alpha\npublish: false\ngenerated:\n  by: linger-llm-wiki/1\n  model: claude-sonnet-4-6\nlint_warnings:\n  - id: w1\n    claim: c1\n    concern: x1\n    source_ref: projects/alpha.md:L1\n    severity: high\n    checked_by: gpt-5.4\n  - id: w2\n    claim: c2\n    concern: x2\n    source_ref: projects/alpha.md:L2\n    severity: medium\n    checked_by: gpt-5.4\n  - id: w3\n    claim: c3\n    concern: x3\n    source_ref: projects/alpha.md:L3\n    severity: medium\n    checked_by: gpt-5.4\n---\n\n# Alpha\n\nBody paragraph.\n")
	if err := validateLintOnlyMarkdownChange(existingJSON, tooManyWarnings); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected >2 lint_warnings to return ErrInvalidInput, got %v", err)
	}

	// Forbidden keys inside lint_warnings item must fail closed.
	poisonedWarning := []byte("---\ntype: Project\ntitle: Alpha\npublish: false\ngenerated:\n  by: linger-llm-wiki/1\n  model: claude-sonnet-4-6\nlint_warnings:\n  - id: w1\n    claim: c1\n    concern: x1\n    source_ref: projects/alpha.md:L1\n    severity: high\n    checked_by: gpt-5.4\n    publish: true\n---\n\n# Alpha\n\nBody paragraph.\n")
	if err := validateLintOnlyMarkdownChange(existingJSON, poisonedWarning); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected publish inside lint_warnings item to return ErrInvalidInput, got %v", err)
	}
}
