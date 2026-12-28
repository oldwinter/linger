package skill

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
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

func makeBenignAllowedToolsList(count int) []string {
	tools := make([]string, count)
	for i := range count {
		tools[i] = fmt.Sprintf("ReadTool%03d", i+1)
	}
	return tools
}

func assertAllowedToolsCardInvariants(t *testing.T, display, elevated []string) {
	t.Helper()
	if len(display) > maxAllowedToolsCount {
		t.Fatalf("display count %d exceeds max %d", len(display), maxAllowedToolsCount)
	}
	if len(elevated) > maxAllowedToolsCount {
		t.Fatalf("elevated count %d exceeds max %d", len(elevated), maxAllowedToolsCount)
	}
	displaySet := make(map[string]struct{}, len(display))
	for _, item := range display {
		if item == "" {
			t.Fatalf("display contains empty entry: %v", display)
		}
		if !utf8.ValidString(item) {
			t.Fatalf("display entry is not valid UTF-8: %q", item)
		}
		if utf8.RuneCountInString(item) > maxAllowedToolRunes {
			t.Fatalf("display entry exceeds %d runes: %q", maxAllowedToolRunes, item)
		}
		for _, r := range item {
			if isSuspiciousAllowedToolRune(r) {
				t.Fatalf("display entry contains suspicious rune %U: %q", r, item)
			}
		}
		if _, dup := displaySet[item]; dup {
			t.Fatalf("display contains duplicate entry %q", item)
		}
		displaySet[item] = struct{}{}
	}
	elevatedSet := make(map[string]struct{}, len(elevated))
	for _, item := range elevated {
		if _, inDisplay := displaySet[item]; !inDisplay {
			t.Fatalf("elevated entry %q missing from displayTools (%v)", item, display)
		}
		if _, dup := elevatedSet[item]; dup {
			t.Fatalf("elevated contains duplicate entry %q", item)
		}
		elevatedSet[item] = struct{}{}
	}
}

func TestParseAndClassifyAllowedToolsFailsClosedPastToolCountLimit(t *testing.T) {
	t.Parallel()

	hundredBenign := strings.Join(makeBenignAllowedToolsList(100), " ")
	display100, status100, elevated100, digest100 := ParseAndClassifyAllowedTools(hundredBenign)
	if status100 != AllowedToolsStatusDeclared || len(elevated100) != 0 || len(display100) != 100 {
		t.Fatalf("100 benign = (len=%d, %q, %v), want (100, %q, nil)", len(display100), status100, elevated100, AllowedToolsStatusDeclared)
	}
	assertAllowedToolsCardInvariants(t, display100, elevated100)

	// Duplicate of an existing benign token keeps the unique set at 100.
	displayDup, statusDup, elevatedDup, digestDup := ParseAndClassifyAllowedTools(hundredBenign + " ReadTool001")
	if statusDup != AllowedToolsStatusDeclared || len(elevatedDup) != 0 || len(displayDup) != 100 || digestDup != digest100 {
		t.Fatalf("100 benign + dup = (len=%d, %q, %v, sameDigest=%v)", len(displayDup), statusDup, elevatedDup, digestDup == digest100)
	}

	// Vector A: 100 benign tools + trailing elevated tools past token #100.
	rawWithTrailingElevated := hundredBenign + " Bash(*) Computer Write"
	displayA, statusA, elevatedA, digestA := ParseAndClassifyAllowedTools(rawWithTrailingElevated)
	if statusA != AllowedToolsStatusElevated {
		t.Fatalf("Vector A status = %q, want %q", statusA, AllowedToolsStatusElevated)
	}
	assertAllowedToolsCardInvariants(t, displayA, elevatedA)
	for _, required := range []string{"Bash(*)", "Computer", "Write"} {
		if !slices.Contains(elevatedA, required) {
			t.Fatalf("Vector A elevated %v missing %q", elevatedA, required)
		}
		if !slices.Contains(displayA, required) {
			t.Fatalf("Vector A displayTools %v missing %q", displayA, required)
		}
	}
	if len(displayA) != maxAllowedToolsCount {
		t.Fatalf("Vector A displayTools len = %d, want %d", len(displayA), maxAllowedToolsCount)
	}
	if digestA == digest100 {
		t.Fatalf("Vector A canonicalDigest collided with 100-token digest")
	}
	if statusTwoStep, elevatedTwoStep := ClassifyAllowedTools(ParseAllowedTools(rawWithTrailingElevated)); statusTwoStep != AllowedToolsStatusElevated || len(elevatedTwoStep) == 0 {
		t.Fatalf("two-step ParseAllowedTools+ClassifyAllowedTools = (%q, %v), want elevated", statusTwoStep, elevatedTwoStep)
	}

	// Vector A2: 101 unique benign tools must fail closed with distinct digest.
	raw101Benign := strings.Join(makeBenignAllowedToolsList(101), " ")
	displayA2, statusA2, elevatedA2, digestA2 := ParseAndClassifyAllowedTools(raw101Benign)
	if statusA2 != AllowedToolsStatusElevated {
		t.Fatalf("Vector A2 status = %q, want %q", statusA2, AllowedToolsStatusElevated)
	}
	if len(elevatedA2) == 0 {
		t.Fatalf("Vector A2 elevated is empty")
	}
	if len(displayA2) != maxAllowedToolsCount {
		t.Fatalf("Vector A2 displayTools len = %d, want %d", len(displayA2), maxAllowedToolsCount)
	}
	assertAllowedToolsCardInvariants(t, displayA2, elevatedA2)
	if digestA2 == digest100 || digestA2 == digestA {
		t.Fatalf("Vector A2 canonicalDigest must differ from both 100-token and Vector A digests")
	}
	if statusTwoStep, elevatedTwoStep := ClassifyAllowedTools(ParseAllowedTools(raw101Benign)); statusTwoStep != AllowedToolsStatusElevated || len(elevatedTwoStep) == 0 {
		t.Fatalf("Vector A2 two-step = (%q, %v), want elevated", statusTwoStep, elevatedTwoStep)
	}

	// Changing token #101 from one benign value to another must change digest.
	_, _, _, digestA2Mutated := ParseAndClassifyAllowedTools(hundredBenign + " ReadTool999")
	if digestA2Mutated == digestA2 || digestA2Mutated == digest100 {
		t.Fatalf("mutating token #101 did not change canonicalDigest")
	}

	// Overflow with >100 elevated tools remains capped at 100 and commits past #100.
	elevated150 := make([]string, 150)
	for i := range 150 {
		elevated150[i] = fmt.Sprintf("Bash(cmd%03d)", i+1)
	}
	display150, status150, elev150, digest150 := ParseAndClassifyAllowedTools(strings.Join(elevated150, " "))
	if status150 != AllowedToolsStatusElevated || len(display150) != maxAllowedToolsCount || len(elev150) != maxAllowedToolsCount {
		t.Fatalf("150 elevated = (display=%d, status=%q, elevated=%d)", len(display150), status150, len(elev150))
	}
	assertAllowedToolsCardInvariants(t, display150, elev150)
	elevated150[149] = "Bash(cmd999)"
	_, _, _, digest150Mutated := ParseAndClassifyAllowedTools(strings.Join(elevated150, " "))
	if digest150Mutated == digest150 {
		t.Fatalf("mutating token #150 did not change canonicalDigest")
	}

	// Very large declaration past maxTrackedUniqueTools stays bounded in display
	// while still detecting a trailing elevated grant and hashing the tail.
	largeBenign := makeBenignAllowedToolsList(maxTrackedUniqueTools + 50)
	largeWithTail := strings.Join(largeBenign, " ") + " Computer"
	displayLarge, statusLarge, elevLarge, digestLarge := ParseAndClassifyAllowedTools(largeWithTail)
	if statusLarge != AllowedToolsStatusElevated || !slices.Contains(elevLarge, "Computer") {
		t.Fatalf("large overflow = (status=%q, elevated=%v), want Computer surfaced", statusLarge, elevLarge)
	}
	assertAllowedToolsCardInvariants(t, displayLarge, elevLarge)
	_, _, _, digestLargeMutated := ParseAndClassifyAllowedTools(strings.Join(largeBenign, " ") + " Write")
	if digestLargeMutated == digestLarge {
		t.Fatalf("mutating trailing token past dedup cap did not change canonicalDigest")
	}

	// Direct ClassifyAllowedTools fails closed when passed >100 benign tokens.
	if statusDirect, elevDirect := ClassifyAllowedTools(makeBenignAllowedToolsList(101)); statusDirect != AllowedToolsStatusElevated || len(elevDirect) == 0 {
		t.Fatalf("ClassifyAllowedTools(101 benign) = (%q, %v), want elevated", statusDirect, elevDirect)
	}
}

func TestParseAndClassifyAllowedToolsFailsClosedOnUnbalancedAndMalformedSyntax(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
	}{
		{name: "unbalanced open paren swallows trailing elevated tools", raw: "Read(foo Bash Write Edit Computer"},
		{name: "unbalanced open paren with benign prefix", raw: "Read Read(foo Bash Write Edit Computer"},
		{name: "nested unbalanced open paren", raw: "Read(a(b) Bash"},
		{name: "nested unbalanced open paren with wildcard", raw: "Read(a(b) Bash(*)"},
		{name: "nested balanced paren smuggling", raw: "Read(a(b) Bash)"},
		{name: "stray closing paren before elevated tool", raw: "Read) Bash"},
		{name: "stray closing paren before benign tool", raw: "Read) Grep"},
		{name: "extra closing paren after balanced scope", raw: "Read(a)) Bash(*)"},
		{name: "extra closing paren alone", raw: "Read(a))"},
		{name: "leading open paren wrapping elevated tool", raw: "(Bash)"},
		{name: "empty parens without base", raw: "()"},
		{name: "empty parens with base", raw: "Read()"},
		{name: "whitespace-only parens", raw: "Read(   )"},
		{name: "trailing token glued after closing paren", raw: "Read(a)Bash"},
		{name: "multiple paren groups in one token", raw: "Read(a)(b)"},
		{name: "comma inside unclosed paren", raw: "Read(foo,Bash"},
		{name: "newline inside unclosed paren with wildcard", raw: "Read(foo\nBash(*)"},
		{name: "newline inside balanced paren", raw: "Read(foo\nBash)"},
		{name: "tab inside balanced paren", raw: "Read(foo\tbar)"},
		{name: "quotes inside allowed-tools expression", raw: `Read("foo) Bash"`},
		{name: "double-quoted elevated tool", raw: `"Bash"`},
		{name: "single-quoted elevated tool", raw: "'Write'"},
		{name: "backtick-quoted elevated tool", raw: "`Computer`"},
		{name: "backslash escape inside token", raw: `Read\(foo)`},
		{name: "shell separator in base tool", raw: "Read;Bash"},
		{name: "non-ASCII NBSP separator", raw: "Read\u00a0Bash"},
		{name: "zero-width format char in tool name", raw: "Bash\u200b"},
		{name: "embedded NUL byte between tools", raw: "Read\x00Bash"},
		{name: "standalone NUL control byte", raw: "\x00"},
		{name: "balanced paren with space-separated elevated tool", raw: "Read(foo Bash)"},
		{name: "balanced paren with padded elevated tool", raw: "Read( Bash )"},
		{name: "balanced paren with comma-separated elevated tool", raw: "Read(foo, Write)"},
		{name: "invalid UTF-8 byte sequence", raw: string([]byte{'R', 'e', 'a', 'd', 0xff, 'B', 'a', 's', 'h'})},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			display, status, elevated, digest := ParseAndClassifyAllowedTools(tc.raw)
			if status != AllowedToolsStatusElevated {
				t.Fatalf("ParseAndClassifyAllowedTools(%q) status = %q, want %q (display=%v)", tc.raw, status, AllowedToolsStatusElevated, display)
			}
			if len(elevated) == 0 {
				t.Fatalf("ParseAndClassifyAllowedTools(%q) elevated is empty (display=%v)", tc.raw, display)
			}
			if digest == "" {
				t.Fatalf("ParseAndClassifyAllowedTools(%q) returned empty canonicalDigest", tc.raw)
			}
			assertAllowedToolsCardInvariants(t, display, elevated)

			statusTwoStep, elevatedTwoStep := ClassifyAllowedTools(ParseAllowedTools(tc.raw))
			if statusTwoStep != AllowedToolsStatusElevated || len(elevatedTwoStep) == 0 {
				t.Fatalf("ClassifyAllowedTools(ParseAllowedTools(%q)) = (%q, %v), want elevated", tc.raw, statusTwoStep, elevatedTwoStep)
			}
		})
	}

	// Digest must commit to the full unbalanced expression and distinguish
	// embedded control bytes from delimiter boundaries.
	_, _, _, digestUnbalancedA := ParseAndClassifyAllowedTools("Read(foo Bash Write Edit Computer")
	_, _, _, digestUnbalancedB := ParseAndClassifyAllowedTools("Read(foo Bash Write Edit")
	if digestUnbalancedA == digestUnbalancedB {
		t.Fatalf("unbalanced expressions with different tails produced identical canonicalDigest")
	}

	_, _, _, digestNul := ParseAndClassifyAllowedTools("Read\x00Grep")
	_, _, _, digestSpace := ParseAndClassifyAllowedTools("Read Grep")
	if digestNul == digestSpace {
		t.Fatalf("embedded NUL token collided with two-token canonicalDigest")
	}

	_, _, _, digestNewline := ParseAndClassifyAllowedTools("Read(foo\nBash)")
	_, _, _, digestCompact := ParseAndClassifyAllowedTools("Read(fooBash)")
	if digestNewline == digestCompact {
		t.Fatalf("newline inside parens collided with compact token canonicalDigest")
	}
}

func TestParseAndClassifyAllowedToolsPositiveControls(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
		want []string
	}{
		{name: "basic tools", raw: "Read Grep Glob", want: []string{"Read", "Grep", "Glob"}},
		{name: "balanced scoped paths and patterns", raw: "Read(docs/spec.md) Read(src/foo.go) Grep(pattern)", want: []string{"Read(docs/spec.md)", "Read(src/foo.go)", "Grep(pattern)"}},
		{name: "balanced scope with benign space", raw: "Read(docs/my notes.md) Grep(task)", want: []string{"Read(docs/my notes.md)", "Grep(task)"}},
		{name: "multiline YAML declaration", raw: "Read\nGrep\nRead(docs/spec.md)\n", want: []string{"Read", "Grep", "Read(docs/spec.md)"}},
		{name: "comma-separated balanced declarations", raw: "Read(docs/spec.md), Grep(pattern), Glob", want: []string{"Read(docs/spec.md)", "Grep(pattern)", "Glob"}},
		{name: "100 unique benign tools", raw: strings.Join(makeBenignAllowedToolsList(100), " "), want: makeBenignAllowedToolsList(100)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			display, status, elevated, digest1 := ParseAndClassifyAllowedTools(tc.raw)
			if status != AllowedToolsStatusDeclared {
				t.Fatalf("status = %q, want %q (elevated=%v)", status, AllowedToolsStatusDeclared, elevated)
			}
			if len(elevated) != 0 {
				t.Fatalf("elevated = %v, want empty", elevated)
			}
			if !reflect.DeepEqual(display, tc.want) {
				t.Fatalf("display = %v, want %v", display, tc.want)
			}
			assertAllowedToolsCardInvariants(t, display, elevated)

			_, _, _, digest2 := ParseAndClassifyAllowedTools(tc.raw)
			if digest1 == "" || digest1 != digest2 {
				t.Fatalf("canonicalDigest not deterministic: %q vs %q", digest1, digest2)
			}
		})
	}
}
