package skill

import (
	"crypto/sha256"
	"encoding/hex"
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

	// Duplicate token #101 MUST still overflow, elevate, and hash every raw
	// occurrence deterministically before display deduplication.
	displayDup, statusDup, elevatedDup, digestDup := ParseAndClassifyAllowedTools(hundredBenign + " ReadTool001")
	if statusDup != AllowedToolsStatusElevated || len(elevatedDup) == 0 || len(displayDup) != maxAllowedToolsCount {
		t.Fatalf("100 benign + dup #101 = (len=%d, %q, %v), want (100, %q, non-empty)", len(displayDup), statusDup, elevatedDup, AllowedToolsStatusElevated)
	}
	assertAllowedToolsCardInvariants(t, displayDup, elevatedDup)
	if digestDup == digest100 {
		t.Fatalf("100 benign + dup #101 canonicalDigest collided with 100-token digest")
	}
	_, _, _, digestDupOther := ParseAndClassifyAllowedTools(hundredBenign + " ReadTool002")
	if digestDupOther == digestDup || digestDupOther == digest100 {
		t.Fatalf("mutating duplicate token #101 did not change canonicalDigest")
	}
	if statusTwoStep, elevatedTwoStep := ClassifyAllowedTools(ParseAllowedTools(hundredBenign + " ReadTool001")); statusTwoStep != AllowedToolsStatusElevated || len(elevatedTwoStep) == 0 {
		t.Fatalf("100 benign + dup #101 two-step = (%q, %v), want elevated", statusTwoStep, elevatedTwoStep)
	}

	// Duplicates within the 100-occurrence budget deduplicate for display and
	// preserve baseline canonical digest compatibility for unchanged valid
	// packages, while exceeding 100 raw occurrences switches to V2 framing.
	displayDupSmall, statusDupSmall, elevatedDupSmall, digestDupSmall := ParseAndClassifyAllowedTools("Read, Grep Glob Read")
	_, _, _, digestUniqueSmall := ParseAndClassifyAllowedTools("Read, Grep Glob")
	if statusDupSmall != AllowedToolsStatusDeclared || len(elevatedDupSmall) != 0 || !reflect.DeepEqual(displayDupSmall, []string{"Read", "Grep", "Glob"}) {
		t.Fatalf("Read, Grep Glob Read = (%v, %q, %v)", displayDupSmall, statusDupSmall, elevatedDupSmall)
	}
	if digestDupSmall != digestUniqueSmall {
		t.Fatalf("valid <=100 duplicate declaration digest = %s, want baseline %s", digestDupSmall, digestUniqueSmall)
	}

	// 101 raw copies of a single benign token must fail closed and commit to
	// the exact raw occurrence count (distinct from <=100 and 102 copies).
	repeated100 := strings.TrimSpace(strings.Repeat("Read ", 100))
	repeated101 := strings.TrimSpace(strings.Repeat("Read ", 101))
	repeated102 := strings.TrimSpace(strings.Repeat("Read ", 102))
	_, statusRep100, _, digestRep100 := ParseAndClassifyAllowedTools(repeated100)
	displayRep101, statusRep101, elevatedRep101, digestRep101 := ParseAndClassifyAllowedTools(repeated101)
	_, _, _, digestRep102 := ParseAndClassifyAllowedTools(repeated102)
	if statusRep100 != AllowedToolsStatusDeclared {
		t.Fatalf("100x Read status = %q, want %q", statusRep100, AllowedToolsStatusDeclared)
	}
	if statusRep101 != AllowedToolsStatusElevated || len(elevatedRep101) == 0 {
		t.Fatalf("101x Read = (%v, %q, %v), want elevated", displayRep101, statusRep101, elevatedRep101)
	}
	assertAllowedToolsCardInvariants(t, displayRep101, elevatedRep101)
	if digestRep101 == digestRep100 || digestRep101 == digestRep102 {
		t.Fatalf("101x Read canonicalDigest failed to distinguish from 100x and 102x Read")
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

	// Direct ClassifyAllowedTools fails closed when passed >100 raw tokens,
	// including when token #101 is a duplicate.
	if statusDirect, elevDirect := ClassifyAllowedTools(makeBenignAllowedToolsList(101)); statusDirect != AllowedToolsStatusElevated || len(elevDirect) == 0 {
		t.Fatalf("ClassifyAllowedTools(101 benign) = (%q, %v), want elevated", statusDirect, elevDirect)
	}
	directWithDup := append(makeBenignAllowedToolsList(100), "ReadTool001")
	if statusDirectDup, elevDirectDup := ClassifyAllowedTools(directWithDup); statusDirectDup != AllowedToolsStatusElevated || len(elevDirectDup) == 0 {
		t.Fatalf("ClassifyAllowedTools(100 benign + dup #101) = (%q, %v), want elevated", statusDirectDup, elevDirectDup)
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
		{name: "space-separated trailing unknown text after scope", raw: "Read(foo) extra"},
		{name: "space-separated trailing capitalized junk after scope", raw: "Read(foo) Extra"},
		{name: "space-separated trailing flag after scope", raw: "Read(foo) --flag"},
		{name: "space-separated trailing words then known tool", raw: "Read(foo) extra Grep"},
		{name: "space-separated trailing unknown scoped text after scope", raw: "Read(foo) extra(arg)"},
		{name: "comma-delimited item with trailing unknown text after scope", raw: "Read(foo) extra, Grep"},
		{name: "comma-delimited item with trailing known tool after scope", raw: "Read(foo) Grep, Glob"},
		{name: "comma-delimited item with glued tool after scope", raw: "Read(foo)Bash, Grep"},
		{name: "comma-delimited second item with trailing text after scope", raw: "Read, Read(foo) extra"},
		{name: "newline-separated scalar with trailing text on scoped line", raw: "Read(foo) extra\nGrep"},
		{name: "YAML-list-like scalar string with post-scope text", raw: `["Read(foo) extra"]`},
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
		{name: "space-separated scoped tool followed by known tool", raw: "Read(foo) Grep", want: []string{"Read(foo)", "Grep"}},
		{name: "space-separated scoped tool followed by mcp tool", raw: "Read(foo) mcp__docs__search", want: []string{"Read(foo)", "mcp__docs__search"}},
		{name: "comma-delimited scoped tool followed by custom tool", raw: "Read(foo), CustomTool", want: []string{"Read(foo)", "CustomTool"}},
		{name: "newline-separated scoped tool followed by custom tool", raw: "Read(foo)\nCustomTool", want: []string{"Read(foo)", "CustomTool"}},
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

func TestAllowedToolsDelimiterContextForYAMLListItemsAndScalars(t *testing.T) {
	t.Parallel()

	// YAML sequence frontmatter (`allowed-tools: ["Read(foo) extra"]`) is
	// rejected fail-closed at frontmatter parse time because allowed-tools must
	// remain a string scalar.
	yamlListSkill := []byte("---\nname: demo-skill\ndescription: Demo.\nallowed-tools:\n  - \"Read(foo) extra\"\n---\n\n# Body\n")
	if _, err := ParsePackageFrontmatter(yamlListSkill); err == nil {
		t.Fatalf("ParsePackageFrontmatter accepted YAML sequence allowed-tools, want error")
	}

	// Single pre-split list items (e.g. YAML sequence elements passed to
	// ClassifyAllowedTools) must fail closed on ANY non-whitespace trailing
	// text after a scoped tool's closing ')', even if the trailing word names a
	// known tool.
	for _, tc := range []struct {
		name  string
		items []string
	}{
		{name: "single list item trailing extra", items: []string{"Read(foo) extra"}},
		{name: "single list item trailing known tool", items: []string{"Read(foo) Grep"}},
		{name: "single list item glued Bash", items: []string{"Read(foo)Bash"}},
		{name: "single list item trailing flag", items: []string{"Read(foo) --flag"}},
		{name: "second list item trailing extra", items: []string{"Read(foo)", "Grep(bar) extra"}},
	} {
		t.Run("list-negative/"+tc.name, func(t *testing.T) {
			t.Parallel()
			status, elevated := ClassifyAllowedTools(tc.items)
			if status != AllowedToolsStatusElevated || len(elevated) == 0 {
				t.Fatalf("ClassifyAllowedTools(%v) = (%q, %v), want elevated", tc.items, status, elevated)
			}
		})
	}

	// Clean separate list items remain declared.
	if status, elevated := ClassifyAllowedTools([]string{"Read(foo)", "Grep", "Glob"}); status != AllowedToolsStatusDeclared || len(elevated) != 0 {
		t.Fatalf("ClassifyAllowedTools(clean items) = (%q, %v), want declared", status, elevated)
	}

	// Space-separated scalar with scoped tool + elevated known tool parses as
	// two distinct entries so the elevated tool is surfaced cleanly.
	display, status, elevated, _ := ParseAndClassifyAllowedTools("Read(foo) Bash(git status)")
	if status != AllowedToolsStatusElevated || !reflect.DeepEqual(display, []string{"Read(foo)", "Bash(git status)"}) || !reflect.DeepEqual(elevated, []string{"Bash(git status)"}) {
		t.Fatalf("Read(foo) Bash(git status) = (%v, %q, %v)", display, status, elevated)
	}

	// Space-separated scalar with trailing unrecognized text keeps the
	// ambiguous span intact and elevates it distinctly from comma-separated tools.
	displayJunk, statusJunk, elevatedJunk, digestJunk := ParseAndClassifyAllowedTools("Read(foo) extra")
	if statusJunk != AllowedToolsStatusElevated || !reflect.DeepEqual(displayJunk, []string{"Read(foo) extra"}) || !reflect.DeepEqual(elevatedJunk, []string{"Read(foo) extra"}) {
		t.Fatalf("Read(foo) extra = (%v, %q, %v)", displayJunk, statusJunk, elevatedJunk)
	}
	_, statusComma, _, digestComma := ParseAndClassifyAllowedTools("Read(foo), extra")
	if statusComma != AllowedToolsStatusDeclared || digestJunk == digestComma {
		t.Fatalf("Read(foo) extra vs Read(foo), extra failed to separate status/digest: commaStatus=%q sameDigest=%v", statusComma, digestJunk == digestComma)
	}
}

func baselineAllowedToolsDigest(tokens ...string) string {
	h := sha256.New()
	for _, token := range tokens {
		_, _ = h.Write([]byte(token))
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

func TestParseAndClassifyAllowedToolsPreservesBaselineDigestForUnchangedValidSkills(t *testing.T) {
	t.Parallel()

	hundredBenign := makeBenignAllowedToolsList(100)
	cases := []struct {
		name       string
		raw        string
		wantTokens []string
		wantStatus string
	}{
		{name: "empty", raw: "", wantTokens: nil, wantStatus: AllowedToolsStatusEmpty},
		{name: "whitespace empty", raw: "   \n\t ", wantTokens: nil, wantStatus: AllowedToolsStatusEmpty},
		{name: "single Read", raw: "Read", wantTokens: []string{"Read"}, wantStatus: AllowedToolsStatusDeclared},
		{name: "comma and space valid", raw: "Read, Grep Glob", wantTokens: []string{"Read", "Grep", "Glob"}, wantStatus: AllowedToolsStatusDeclared},
		{name: "comma and space valid with duplicate within cap", raw: "Read, Grep Glob Read", wantTokens: []string{"Read", "Grep", "Glob"}, wantStatus: AllowedToolsStatusDeclared},
		{name: "scoped balanced", raw: "Read(docs/spec.md), Grep(pattern), Glob", wantTokens: []string{"Read(docs/spec.md)", "Grep(pattern)", "Glob"}, wantStatus: AllowedToolsStatusDeclared},
		{name: "valid elevated Bash", raw: "Read Bash(git status)", wantTokens: []string{"Read", "Bash(git status)"}, wantStatus: AllowedToolsStatusElevated},
		{name: "100 unique benign", raw: strings.Join(hundredBenign, " "), wantTokens: hundredBenign, wantStatus: AllowedToolsStatusDeclared},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, status, _, gotDigest := ParseAndClassifyAllowedTools(tc.raw)
			wantDigest := baselineAllowedToolsDigest(tc.wantTokens...)
			if status != tc.wantStatus {
				t.Fatalf("status = %q, want %q", status, tc.wantStatus)
			}
			if gotDigest != wantDigest {
				t.Fatalf("canonicalDigest(%q) = %s, want baseline %s", tc.raw, gotDigest, wantDigest)
			}
		})
	}

	// Hardened v2 inputs (overflow past 100 raw occurrences including duplicate
	// #101, embedded NUL, and malformed post-scope syntax) must diverge from
	// baseline NUL-delimited digests and never collide with clean skills.
	_, _, _, readDigest := ParseAndClassifyAllowedTools("Read")
	_, _, _, readOverflow101Digest := ParseAndClassifyAllowedTools(strings.TrimSpace(strings.Repeat("Read ", 101)))
	_, _, _, readSpaceGrepDigest := ParseAndClassifyAllowedTools("Read Grep")
	_, _, _, readNulGrepDigest := ParseAndClassifyAllowedTools("Read\x00Grep")
	if readOverflow101Digest == readDigest {
		t.Fatalf("101x Read overflow collided with baseline single-Read digest")
	}
	if readNulGrepDigest == readSpaceGrepDigest {
		t.Fatalf("embedded NUL token collided with baseline Read Grep digest")
	}
}
