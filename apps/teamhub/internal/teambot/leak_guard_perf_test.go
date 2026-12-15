package teambot

import (
	"fmt"
	"html"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

func buildBenchLeakGuardInput(mode string, candidate string) LeakGuardInput {
	orgRules := make([]policy.RegexRule, 10)
	for i := 0; i < 10; i++ {
		orgRules[i] = policy.RegexRule{
			ID:       fmt.Sprintf("org_rule_%02d", i),
			Name:     fmt.Sprintf("Rule %02d", i),
			Pattern:  fmt.Sprintf(`CONFIDENTIAL-PROJ%02d-[0-9]{4,6}`, i),
			Category: "INTERNAL_CODE",
		}
	}

	// 500 private messages x ~50 words across 5 members (100 messages each).
	corpora := make([]MemberPrivateCorpus, 5)
	for m := 0; m < 5; m++ {
		chats := make([]string, 100)
		for i := 0; i < 100; i++ {
			var sb strings.Builder
			fmt.Fprintf(&sb, "Private discussion member%d message%d about quarterly planning roadmap budget review ", m, i)
			for w := 0; w < 10; w++ {
				fmt.Fprintf(&sb, "topic%d_%d_%d detail%d milestone%d ", m, i, w, i%17, w%7)
			}
			sb.WriteString("with strictly confidential notes for one-on-one coaching followups.")
			chats[i] = sb.String()
		}
		corpora[m] = MemberPrivateCorpus{
			MemberAccountID: fmt.Sprintf("acc_member_%d", m),
			ChatBodies:      chats,
			Memories: []string{
				fmt.Sprintf("Member %d prefers concise runbook bullets and private friday medical appointments", m),
				fmt.Sprintf("Member %d target bonus expectation is $25%d,000 this cycle", m, m),
			},
			ConnectorIDs:    []string{fmt.Sprintf("personal_drive_member_%d_8821", m)},
			ConnectorLabels: []string{fmt.Sprintf("Member %d Private Drive", m)},
		}
	}

	return LeakGuardInput{
		CandidateBody:      candidate,
		Mode:               mode,
		RoomContextBodies:  []string{"Shared team sprint goals and Kubernetes deployment runbook for service-api."},
		ApprovedSharedText: []string{"Use standard rollout restart procedures for HTTP 502 incidents in production."},
		PrivateCorpora:     corpora,
		OrgRegexRules:      orgRules,
	}
}

func BenchmarkEvaluatePublicChannelLeak(b *testing.B) {
	cleanCandidate := "For production HTTP 502 spikes on service-api, inspect ingress latency histograms, verify upstream pod readiness probes, and run a standard Kubernetes rollout restart."
	leakyCandidate := "Discussed CONFIDENTIAL-PROJ03-48219 and Member 2 Private Drive plus quarterly planning roadmap budget review topic2_42_0 detail8 milestone0 and target bonus expectation is $252,000 this cycle."

	cases := []struct {
		name string
		in   LeakGuardInput
	}{
		{
			name: "StrictBlock_Clean_500msgs_10rules",
			in:   buildBenchLeakGuardInput(LeakGuardStrictBlock, cleanCandidate),
		},
		{
			name: "StrictBlock_Leaky_500msgs_10rules",
			in:   buildBenchLeakGuardInput(LeakGuardStrictBlock, leakyCandidate),
		},
		{
			name: "RedactAndAudit_Leaky_500msgs_10rules",
			in:   buildBenchLeakGuardInput(LeakGuardRedactAndAudit, leakyCandidate),
		},
	}

	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				res := EvaluatePublicChannelLeak(tc.in)
				if res.Action == "" {
					b.Fatal("empty action")
				}
			}
		})
	}
}

func TestReplaceCaseInsensitiveUnicodeEquivalence(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		haystack string
		needle   string
	}{
		{"ascii_simple", "Hello Secret Token world SECRET token!", "secret token"},
		{"ascii_multi_whitespace", "Heard about confidential  executive\tsalary\nbonus today.", "confidential executive salary bonus"},
		{"ascii_regex_meta", "Target is $315,000.50 (USD) [a+b*c?]", "$315,000.50 (USD) [a+b*c?]"},
		{"ascii_overlapping_prefix", "a   a   b and A\tB", "a b"},
		{"ascii_no_match", "completely unrelated message body", "secret token"},
		{"empty_needle", "some content", "   "},
		{"accented_latin", "Discuss Caf\u00e9 R\u00e9sum\u00e9 and CAF\u00c9  r\u00e9sum\u00e9 notes", "caf\u00e9 r\u00e9sum\u00e9"},
		{"cjk_phrase", "\u5173\u4e8e\u673a\u5bc6\u9879\u76ee\u6781\u5149\u8ba1\u5212\u7684\u8fdb\u5c55", "\u673a\u5bc6\u9879\u76ee\u6781\u5149\u8ba1\u5212"},
		{"turkish_dotted_I_haystack", "Project \u0130stanbul secret roadmap", "istanbul"},
		{"turkish_dotted_I_needle", "Project \u0130stanbul secret roadmap", "\u0130stanbul"},
		{"german_sharp_s", "Stra\u00dfe and STRA\u1e9eE plan", "stra\u00dfe"},
		{"german_capital_sharp_s", "Stra\u00dfe and STRA\u1e9eE plan", "STRA\u1e9eE"},
		{"kelvin_sign_fold", "Temp 300\u212a limit", "300k"},
		{"long_s_fold", "Historic \u017fecret note", "secret"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := replaceCaseInsensitive(tc.haystack, tc.needle, redactedPlaceholder)
			want := replaceCaseInsensitiveRegexFallback(tc.haystack, collapseSpaces(tc.needle), redactedPlaceholder)
			if got != want {
				t.Fatalf("replaceCaseInsensitive(%q, %q) = %q, want %q", tc.haystack, tc.needle, got, want)
			}
		})
	}
}

func TestLeakGuardShingleSubstringBoundaryAndOrgRuleCacheConcurrency(t *testing.T) {
	t.Parallel()

	// 1. Substring boundary equivalence: private 4-word shingle "alpha beta gamma delta"
	// must still match "prefixalpha beta gamma deltasuffix" via interior bigram ("beta", "gamma").
	resSub := EvaluatePublicChannelLeak(LeakGuardInput{
		CandidateBody: "Mentioned prefixalpha beta gamma deltasuffix in channel.",
		Mode:          LeakGuardRedactAndAudit,
		PrivateCorpora: []MemberPrivateCorpus{{
			MemberAccountID: "acc_1",
			ChatBodies:      []string{"private note alpha beta gamma delta confidential"},
		}},
	})
	if resSub.Action != LeakActionRedacted || resSub.MatchCount == 0 || !strings.Contains(resSub.SanitizedBody, redactedPlaceholder) {
		t.Fatalf("expected substring-boundary shingle match, got %+v", resSub)
	}

	// 2. Bounded orgRegexRuleCache handles valid, disabled, invalid rules and concurrent evaluations cleanly.
	smallCache := newOrgRegexRuleCache(4)
	rules := []policy.RegexRule{
		{ID: "r1", Pattern: `SECRET-[0-9]{4}`, Category: "SECRET"},
		{ID: "r2", Pattern: `[invalid-regex`, Category: "SECRET"},
		{ID: "r3", Pattern: `DISABLED-[0-9]{4}`, Category: "SECRET", Disabled: true},
		{ID: "r4", Pattern: `TOKEN-[A-Z]{4}`, Category: "SECRET"},
	}
	got := smallCache.compileRules(rules, nil)
	if len(got) != 2 {
		t.Fatalf("expected 2 valid active regexes, got %d", len(got))
	}
	// Cache hit returns identical order and ignores invalid/disabled rules.
	got2 := smallCache.compileRules(rules, nil)
	if len(got2) != 2 || got2[0].String() != `SECRET-[0-9]{4}` || got2[1].String() != `TOKEN-[A-Z]{4}` {
		t.Fatalf("unexpected cached rule order: %v", got2)
	}
	// Eviction bound check: inserting > maxEntries keeps cache bounded.
	for i := 0; i < 10; i++ {
		_ = smallCache.compileRules([]policy.RegexRule{
			{ID: fmt.Sprintf("ev_%d", i), Pattern: fmt.Sprintf(`EV%02d-[0-9]{3}`, i), Category: "SECRET"},
		}, nil)
	}
	smallCache.mu.RLock()
	cacheLen := len(smallCache.entries)
	smallCache.mu.RUnlock()
	if cacheLen > smallCache.maxEntries {
		t.Fatalf("orgRegexRuleCache len=%d exceeds maxEntries=%d", cacheLen, smallCache.maxEntries)
	}

	// 3. Concurrent race check across EvaluatePublicChannelLeak with shared org rules.
	in := buildBenchLeakGuardInput(LeakGuardRedactAndAudit, "Leaked CONFIDENTIAL-PROJ02-12345 and Member 1 Private Drive.")
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := EvaluatePublicChannelLeak(in)
			if r.Action != LeakActionRedacted || strings.Contains(r.SanitizedBody, "CONFIDENTIAL-PROJ02-12345") {
				t.Errorf("unexpected concurrent leak guard result: %+v", r)
			}
		}()
	}
	wg.Wait()
}

func TestHasDistinctiveIdentifierHintZeroFalseNegatives(t *testing.T) {
	t.Parallel()

	samples := []struct {
		text      string
		wantMatch bool
	}{
		{"contact alice.smith@acme.example.com soon", true},
		{"invoice HR-99182 pending", true},
		{"ticket OPS_4219 closed", true},
		{"project code alpha9012x confidential", true},
		{"target compensation $315,000.50", true},
		{"small fee $25 only", true},
		{"ordinary prose without identifiers or codes", false},
		{"lowercase tag topic2_42_0 detail8 milestone0", false},
	}

	for _, tc := range samples {
		reMatched := distinctiveIdentifierPattern.MatchString(tc.text)
		hint := hasDistinctiveIdentifierHint(tc.text)
		if reMatched && !hint {
			t.Fatalf("FALSE NEGATIVE: distinctiveIdentifierPattern matched %q but hasDistinctiveIdentifierHint returned false", tc.text)
		}
		if reMatched != tc.wantMatch {
			t.Fatalf("sample %q regex match=%v, want %v", tc.text, reMatched, tc.wantMatch)
		}
	}
}

func TestRedactAndAuditRedactsUnicodeWhitespaceAndHTMLNBSP1491(t *testing.T) {
	t.Parallel()

	secretPhrase := "project phoenix executive compensation review board"
	corpora := []MemberPrivateCorpus{{
		MemberAccountID: "acc_exec",
		ChatBodies:      []string{"Strictly private: " + secretPhrase},
	}}

	cases := []struct {
		name      string
		candidate string
	}{
		{
			name:      "nbsp_u00a0",
			candidate: "Leak: project\u00a0phoenix\u00a0executive\u00a0compensation\u00a0review\u00a0board approved.",
		},
		{
			name:      "ideographic_space_u3000",
			candidate: "Leak: project\u3000phoenix\u3000executive\u3000compensation\u3000review\u3000board approved.",
		},
		{
			name:      "mixed_unicode_spaces_and_case",
			candidate: "Leak: Project\u00a0\u3000PHOENIX\u2009Executive\u00a0Compensation\u3000Review\u00a0Board!",
		},
		{
			name:      "html_nbsp_unescaped_fragment",
			candidate: html.UnescapeString("<p>Quarterly update: project&nbsp;phoenix&nbsp;executive&nbsp;compensation&nbsp;review&nbsp;board approved.</p>"),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			res := EvaluatePublicChannelLeak(LeakGuardInput{
				CandidateBody:  tc.candidate,
				Mode:           LeakGuardRedactAndAudit,
				PrivateCorpora: corpora,
			})
			if !res.Allowed || res.Action != LeakActionRedacted {
				t.Fatalf("%s: expected Allowed=true Action=redacted, got %+v", tc.name, res)
			}
			if !strings.Contains(res.SanitizedBody, redactedPlaceholder) {
				t.Fatalf("%s: expected redacted placeholder in %q", tc.name, res.SanitizedBody)
			}
			normSanitized := strings.ToLower(collapseSpaces(res.SanitizedBody))
			if strings.Contains(normSanitized, "phoenix") || strings.Contains(normSanitized, "compensation") {
				t.Fatalf("%s: secret leaked unredacted in sanitized body: %q", tc.name, res.SanitizedBody)
			}
		})
	}

	// Verify replaceCaseInsensitiveRegexFallback also matches \u00a0 and \u3000 (including Kelvin fold fallback).
	fallbackIn := "Leak: \u212aey\u00a0secret\u3000phrase"
	gotFast := replaceCaseInsensitive(fallbackIn, "key secret phrase", redactedPlaceholder)
	gotRegex := replaceCaseInsensitiveRegexFallback(fallbackIn, "key secret phrase", redactedPlaceholder)
	if !strings.Contains(gotFast, redactedPlaceholder) || strings.Contains(strings.ToLower(gotFast), "secret") {
		t.Fatalf("replaceCaseInsensitive unicode whitespace fallback failed: %q", gotFast)
	}
	if gotFast != gotRegex {
		t.Fatalf("fast=%q != regex=%q", gotFast, gotRegex)
	}

	// Post-redaction fail-closed check: raw HTML with &nbsp; entities around a secret
	// must NOT pass redactedBodyCleared if raw entity form still unescapes to a secret.
	rawHTMLWithEntities := "<p>Quarterly update: project&nbsp;phoenix&nbsp;executive&nbsp;compensation&nbsp;review&nbsp;board approved.</p>"
	if redactedBodyCleared(LeakGuardInput{PrivateCorpora: corpora}, rawHTMLWithEntities) {
		t.Fatal("redactedBodyCleared unexpectedly accepted unredacted HTML &nbsp; entity leak")
	}
}
