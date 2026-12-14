package policy

import (
	"errors"
	"testing"
)

func TestCategoryNameParityMatchesDaemonLeadingUppercaseRule(t *testing.T) {
	t.Parallel()

	invalidCategories := []string{
		"",
		"1_SECRET",
		"_CUSTOM",
		"-INTERNAL",
		"0123",
		"BAD\x00CAT",
		"TOO_LONG_" + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
	}
	for _, cat := range invalidCategories {
		_, err := ValidateRegexRule(RegexRule{
			ID:       "r1",
			Pattern:  `ACME-[0-9]{4}`,
			Category: cat,
		})
		if !errors.Is(err, ErrInvalidPolicy) {
			t.Fatalf("category %q: err=%v, want ErrInvalidPolicy", cat, err)
		}
	}

	validCategories := []string{"A", "CORP_ID", "PII-2", "SECRET_01"}
	for _, cat := range validCategories {
		if _, err := ValidateRegexRule(RegexRule{
			ID:       "r1",
			Pattern:  `ACME-[0-9]{4}`,
			Category: cat,
		}); err != nil {
			t.Fatalf("valid category %q rejected: %v", cat, err)
		}
	}
}

func TestOrgPolicyAndRegexRulesRejectNULBytes(t *testing.T) {
	t.Parallel()

	nulCases := []struct {
		name string
		rule RegexRule
	}{
		{"nul_id", RegexRule{ID: "r\x001", Pattern: `ACME-[0-9]{4}`, Category: "CORP_ID"}},
		{"nul_name", RegexRule{ID: "r1", Name: "bad\x00name", Pattern: `ACME-[0-9]{4}`, Category: "CORP_ID"}},
		{"nul_pattern", RegexRule{ID: "r1", Pattern: "ACME-\x00[0-9]{4}", Category: "CORP_ID"}},
		{"nul_replacement", RegexRule{ID: "r1", Pattern: `ACME-[0-9]{4}`, Category: "CORP_ID", Replacement: "[RED\x00ACTED]"}},
		{"nul_disabled_rule", RegexRule{ID: "r1", Name: "bad\x00disabled", Pattern: `ACME-[0-9]{4}`, Category: "CORP_ID", Disabled: true}},
	}
	for _, tc := range nulCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if err := ValidateRegexRules([]RegexRule{tc.rule}); !errors.Is(err, ErrInvalidPolicy) {
				t.Fatalf("%s: err=%v, want ErrInvalidPolicy", tc.name, err)
			}
		})
	}

	pol := DefaultOrgSecurityPolicy()
	pol.PrivacyOrgGlossary = []GlossaryEntry{{Term: "secret\x00term", Category: "CORP_ID"}}
	if err := ValidateOrgPolicy(pol); !errors.Is(err, ErrInvalidPolicy) {
		t.Fatalf("glossary NUL term err=%v, want ErrInvalidPolicy", err)
	}

	pol = DefaultOrgSecurityPolicy()
	pol.PrivacyRequiredBlockCategories = []string{"1_SECRET"}
	if err := ValidateOrgPolicy(pol); !errors.Is(err, ErrInvalidPolicy) {
		t.Fatalf("block category 1_SECRET err=%v, want ErrInvalidPolicy", err)
	}
}
