package policy

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestRegexValidationLimitsAndSafety(t *testing.T) {
	// 1. Over-limit rule count (> 100) rejected; exactly 100 succeeds.
	rules100 := make([]RegexRule, MaxOrgRegexRules)
	for i := range rules100 {
		rules100[i] = RegexRule{
			ID:       fmt.Sprintf("rule-%03d", i),
			Pattern:  fmt.Sprintf(`\bCODE-%03d-\d{4}\b`, i),
			Category: "CUSTOM_TERM",
		}
	}
	if matcher, err := CompileRegexRules(rules100); err != nil || matcher.RuleCount() != MaxOrgRegexRules {
		t.Fatalf("expected 100 valid rules to compile, got count=%d err=%v", matcher.RuleCount(), err)
	}
	rules101 := append(append([]RegexRule(nil), rules100...), RegexRule{
		ID:       "rule-101",
		Pattern:  `\bEXTRA-\d{4}\b`,
		Category: "CUSTOM_TERM",
	})
	if _, err := CompileRegexRules(rules101); !errors.Is(err, ErrTooManyRegexRules) {
		t.Fatalf("101 rules err = %v, want ErrTooManyRegexRules", err)
	}

	// 2. Pattern length boundary: 256 allowed, 257 rejected.
	exact256 := strings.Repeat("a", MaxRegexPatternLen)
	if _, err := ValidateRegexRule(RegexRule{ID: "len-256", Pattern: exact256, Category: "CUSTOM_TERM"}); err != nil {
		t.Fatalf("256-char pattern should pass, got %v", err)
	}
	over256 := strings.Repeat("a", MaxRegexPatternLen+1)
	if _, err := ValidateRegexRule(RegexRule{ID: "len-257", Pattern: over256, Category: "CUSTOM_TERM"}); !errors.Is(err, ErrRegexPatternTooLong) {
		t.Fatalf("257-char pattern err = %v, want ErrRegexPatternTooLong", err)
	}

	// 3. Invalid RE2 syntax (including PCRE backreferences and lookarounds).
	invalidSyntax := []string{
		"[unclosed",
		"(unclosed",
		`(?=lookahead)abc`,
		`(?!neg)abc`,
		`(?<=behind)abc`,
		`(foo)\1`,
	}
	for _, pat := range invalidSyntax {
		if _, err := ValidateRegexRule(RegexRule{ID: "bad", Pattern: pat, Category: "CUSTOM_TERM"}); !errors.Is(err, ErrInvalidRegexSyntax) {
			t.Errorf("pattern %q err = %v, want ErrInvalidRegexSyntax", pat, err)
		}
	}

	// 4. Empty or zero-length match patterns rejected.
	if _, err := ValidateRegexRule(RegexRule{ID: "empty", Pattern: "   ", Category: "CUSTOM_TERM"}); !errors.Is(err, ErrEmptyRegexPattern) {
		t.Errorf("blank pattern err = %v, want ErrEmptyRegexPattern", err)
	}
	zeroWidth := []string{".*", "a*", "foo|", `\b`, "^", "$", `(?m)^`, "(?:ab)?"}
	for _, pat := range zeroWidth {
		if _, err := ValidateRegexRule(RegexRule{ID: "zero", Pattern: pat, Category: "CUSTOM_TERM"}); !errors.Is(err, ErrRegexMatchesEmpty) {
			t.Errorf("zero-length pattern %q err = %v, want ErrRegexMatchesEmpty", pat, err)
		}
	}

	// 5. Compile-time repetition blowup and excessive NFA instruction counts rejected.
	tooComplex := []string{
		`a{101}`,
		`a{1,200}`,
		`([a-z]{80}|[0-9]{80}){60}`,
		strings.Repeat(`([a-z][0-9][A-Z][a-f][0-9][a-z][0-9][A-Z]){95}`, 5),
	}
	for _, pat := range tooComplex {
		if _, err := ValidateRegexRule(RegexRule{ID: "complex", Pattern: pat, Category: "CUSTOM_TERM"}); !errors.Is(err, ErrRegexTooComplex) {
			t.Errorf("over-complex pattern %q err = %v, want ErrRegexTooComplex", pat, err)
		}
	}
}

func TestRegexRedactionContractIDCardAndTaxID(t *testing.T) {
	rules := []RegexRule{
		{
			ID:          "corp-contract-no",
			Name:        "Enterprise Contract Number",
			Pattern:     `\b(?:HT|CTR|CONTRACT)-(?:20\d{2})-\d{4,8}\b`,
			Category:    "CONTRACT",
			Replacement: "[REDACTED:CONTRACT]",
		},
		{
			ID:          "cn-national-id",
			Name:        "18-Digit National ID Number",
			Pattern:     `\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b`,
			Category:    "NATIONAL_ID",
			Replacement: "[REDACTED:NATIONAL_ID]",
		},
		{
			ID:          "cn-tax-uscc",
			Name:        "Unified Social Credit / Tax ID",
			Pattern:     `\b[159Y][1239][0-9]{6}[0-9A-HJ-NPQRTUWXY]{10}\b`,
			Category:    "TAX_ID",
			Replacement: "[REDACTED:TAX_ID]",
		},
	}

	matcher, err := CompileRegexRules(rules)
	if err != nil {
		t.Fatalf("CompileRegexRules: %v", err)
	}

	// Positive cases: contract numbers, 18-digit ID card numbers, and 18-char tax IDs are all redacted.
	positiveInput := "Signed HT-2026-0042 and CTR-2026-100234 for signer 11010519491231002X (alt 440301199001011234) under TaxID 91310000717854837X."
	res := matcher.Redact(positiveInput)

	if res.TotalMatches != 5 {
		t.Fatalf("TotalMatches = %d, want 5; redacted=%q", res.TotalMatches, res.Redacted)
	}
	if res.CategoryCounts["CONTRACT"] != 2 {
		t.Errorf("CONTRACT count = %d, want 2", res.CategoryCounts["CONTRACT"])
	}
	if res.CategoryCounts["NATIONAL_ID"] != 2 {
		t.Errorf("NATIONAL_ID count = %d, want 2", res.CategoryCounts["NATIONAL_ID"])
	}
	if res.CategoryCounts["TAX_ID"] != 1 {
		t.Errorf("TAX_ID count = %d, want 1", res.CategoryCounts["TAX_ID"])
	}
	for _, secret := range []string{"HT-2026-0042", "CTR-2026-100234", "11010519491231002X", "440301199001011234", "91310000717854837X"} {
		if strings.Contains(res.Redacted, secret) {
			t.Errorf("redacted output leaked sensitive token %q: %q", secret, res.Redacted)
		}
	}
	wantRedacted := "Signed [REDACTED:CONTRACT] and [REDACTED:CONTRACT] for signer [REDACTED:NATIONAL_ID] (alt [REDACTED:NATIONAL_ID]) under TaxID [REDACTED:TAX_ID]."
	if res.Redacted != wantRedacted {
		t.Errorf("Redacted =\n  %q\nwant:\n  %q", res.Redacted, wantRedacted)
	}

	// Negative cases: malformed contract numbers, invalid birth month/day IDs
	// (using 31xxxx Shanghai prefix which is not a USCC prefix), and tax IDs
	// with forbidden letters I/O/Z/S/V must NOT match.
	negativeInput := "Benign notes: HT-26-1, REF-2026-0042, 31010519491332002X, 010105199001011234, 91310000717854837I, 91310000717854837O, order 1234567890."
	negRes := matcher.Redact(negativeInput)
	if negRes.TotalMatches != 0 {
		t.Fatalf("negative input had unexpected %d matches: %+v; redacted=%q", negRes.TotalMatches, negRes.Matches, negRes.Redacted)
	}
	if negRes.Redacted != negativeInput {
		t.Errorf("negative input was modified: got %q, want %q", negRes.Redacted, negativeInput)
	}

	// Verify ID card rule individually also rejects invalid month/day even with 11xxxx prefix.
	idOnlyMatcher, err := CompileRegexRules([]RegexRule{rules[1]})
	if err != nil {
		t.Fatalf("CompileRegexRules(id only): %v", err)
	}
	if res := idOnlyMatcher.Redact("Invalid date ID 11010519491332002X and short 11010519900101"); res.TotalMatches != 0 {
		t.Errorf("ID-only matcher unexpectedly matched invalid IDs: %+v", res.Matches)
	}
}

func TestRegexLinearTimeReDoSResistance(t *testing.T) {
	// Classic PCRE catastrophic backtracking pattern "(a+)+b" runs in O(n) under Go RE2.
	matcher, err := CompileRegexRules([]RegexRule{
		{ID: "redos-probe", Pattern: `(a+)+b`, Category: "CUSTOM_TERM"},
	})
	if err != nil {
		t.Fatalf("CompileRegexRules: %v", err)
	}

	payload := strings.Repeat("a", 50_000) + "c"
	start := time.Now()
	res := matcher.Redact(payload)
	elapsed := time.Since(start)

	if res.TotalMatches != 0 {
		t.Fatalf("expected 0 matches, got %d", res.TotalMatches)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("RE2 redaction took %v on 50KB backtracking payload, expected linear time", elapsed)
	}
}
