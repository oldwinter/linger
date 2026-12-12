package agentruntimestate

import (
	"strings"
	"testing"
)

func TestMatchesForgetFactAndRemoveMatchingLines(t *testing.T) {
	t.Parallel()

	markdown := strings.Join([]string{
		"# Agent memory",
		"",
		"## Preferences",
		"",
		"- Always uses dark mode in Ghostty",
		"- Old staging password policy: rotate weekly",
		"- Keeps secrets in root .env",
		"```bash",
		"- Old staging password policy inside code fence must stay intact",
		"```",
		"",
	}, "\n")

	next, removed := RemoveMatchingMemoryLines(markdown, "old staging password policy")
	if len(removed) != 1 || removed[0] != "- Old staging password policy: rotate weekly" {
		t.Fatalf("unexpected removed lines: %#v", removed)
	}
	if strings.Contains(next, "rotate weekly") {
		t.Fatalf("expected forgotten line to be removed from markdown: %s", next)
	}
	if !strings.Contains(next, "- Always uses dark mode in Ghostty") {
		t.Fatalf("expected unrelated durable line to remain: %s", next)
	}
	if !strings.Contains(next, "inside code fence must stay intact") {
		t.Fatalf("expected fenced code block to stay intact: %s", next)
	}
}

func TestCanonicalMemoryFingerprintMatchesNormalizedPayload(t *testing.T) {
	t.Parallel()

	a := canonicalMemoryFingerprint("- 2026-12-10 Prefers dark theme! · from: chat")
	b := canonicalMemoryFingerprint("- Prefers dark theme [2026-12-10]")
	if a != b {
		t.Fatalf("expected identical canonical fingerprints, got %s vs %s", a, b)
	}
	if !fingerprintPattern.MatchString(a) {
		t.Fatalf("expected 64-hex sha256 fingerprint, got %q", a)
	}
}

func TestRenderCanonicalUserMemory(t *testing.T) {
	t.Parallel()

	rendered := renderCanonicalUserMemory(map[string][]userMemoryEntryRecord{
		"profile":                         {{Text: "Alice Chen", Date: "2026-12-01"}},
		"career":                          {},
		"interests":                       {{Text: "Trail running", Date: "2026-12-05"}},
		"communication_and_working_style": {},
		"milestones":                      {},
	})
	if !strings.Contains(rendered, "# Memory\n\n## Profile\n- Alice Chen [2026-12-01]") {
		t.Fatalf("unexpected rendered profile: %s", rendered)
	}
	if !strings.Contains(rendered, "## Career\nNone recorded.") {
		t.Fatalf("unexpected empty section rendering: %s", rendered)
	}
}
