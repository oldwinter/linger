package skill

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseAndClassifyAllowedTools(t *testing.T) {
	t.Parallel()

	tools, status, elevated, digest := ParseAndClassifyAllowedTools("   ")
	if len(tools) != 0 || status != AllowedToolsStatusEmpty || len(elevated) != 0 || digest == "" {
		t.Fatalf("empty = (%v, %q, %v, %q)", tools, status, elevated, digest)
	}

	scoped, status, elevated, _ := ParseAndClassifyAllowedTools("Read, Grep Glob Read")
	wantScoped := []string{"Read", "Grep", "Glob"}
	if !reflect.DeepEqual(scoped, wantScoped) || status != AllowedToolsStatusDeclared || len(elevated) != 0 {
		t.Fatalf("scoped = (%v, %q, %v), want (%v, %q, nil)", scoped, status, elevated, wantScoped, AllowedToolsStatusDeclared)
	}

	mixed, status, elevated, _ := ParseAndClassifyAllowedTools("Read Bash(git status, git diff) mcp__computer__* Write")
	wantMixed := []string{"Read", "Bash(git status, git diff)", "mcp__computer__*", "Write"}
	wantElevated := []string{"Bash(git status, git diff)", "mcp__computer__*", "Write"}
	if !reflect.DeepEqual(mixed, wantMixed) || status != AllowedToolsStatusElevated || !reflect.DeepEqual(elevated, wantElevated) {
		t.Fatalf("mixed = (%v, %q, %v), want (%v, %q, %v)", mixed, status, elevated, wantMixed, AllowedToolsStatusElevated, wantElevated)
	}
}

func TestClassifyAllowedToolsFailsClosedOnWildcardsAndOversizedTokensBeforeTruncation(t *testing.T) {
	t.Parallel()

	oversizedWithTrailingWildcard := strings.Repeat("a", 149) + "*"
	oversizedPlainToken := strings.Repeat("b", 150)

	cases := []struct {
		name string
		raw  string
	}{
		{name: "suffix wildcard Foo*", raw: "Read Foo*"},
		{name: "prefix wildcard mcp_*", raw: "mcp_*"},
		{name: "infix wildcard *read*", raw: "*read*"},
		{name: "single char glob Read?", raw: "Read?"},
		{name: "bracket glob Read[0-9]", raw: "Read[0-9]"},
		{name: "150-rune token ending in wildcard beyond rune 120", raw: oversizedWithTrailingWildcard},
		{name: "150-rune oversized token without wildcard", raw: oversizedPlainToken},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			display, status, elevated, _ := ParseAndClassifyAllowedTools(tc.raw)
			if status != AllowedToolsStatusElevated {
				t.Fatalf("ParseAndClassifyAllowedTools(%q) status = %q, want %q (display=%v)", tc.raw, status, AllowedToolsStatusElevated, display)
			}
			if len(elevated) == 0 {
				t.Fatalf("ParseAndClassifyAllowedTools(%q) elevated is empty", tc.raw)
			}
			for _, item := range display {
				if len([]rune(item)) > maxAllowedToolRunes {
					t.Fatalf("display token exceeds %d runes: %d", maxAllowedToolRunes, len([]rune(item)))
				}
			}
		})
	}
}

func TestSanitizeSkillSourceAndResolveAction(t *testing.T) {
	t.Parallel()

	sanitized := SanitizeSkillSource("https://alice:ghp_secret1234567890@github.com/acme/skills/tree/main/notes?token=abc#frag")
	if sanitized != "https://github.com/acme/skills/tree/main/notes" {
		t.Fatalf("sanitized URL = %q", sanitized)
	}
	for _, secret := range []string{"alice", "ghp_secret1234567890", "token=abc"} {
		if strings.Contains(sanitized, secret) {
			t.Fatalf("sanitized source leaked %q: %q", secret, sanitized)
		}
	}
	if got := ResolveSkillReviewAction("", sanitized); got != ReviewActionInstall {
		t.Fatalf("ResolveSkillReviewAction(url) = %q, want %q", got, ReviewActionInstall)
	}

	localSanitized := SanitizeSkillSource("/Users/alice/playground/room_1/my-skill")
	if strings.Contains(localSanitized, "/Users/alice") {
		t.Fatalf("local source leaked home path: %q", localSanitized)
	}
	if got := ResolveSkillReviewAction("", localSanitized); got != ReviewActionPublish {
		t.Fatalf("ResolveSkillReviewAction(local) = %q, want %q", got, ReviewActionPublish)
	}
	if got := ResolveSkillReviewAction("install", "local-folder"); got != ReviewActionInstall {
		t.Fatalf("ResolveSkillReviewAction(explicit install) = %q, want %q", got, ReviewActionInstall)
	}
}
