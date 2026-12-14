package policy

import (
	"errors"
	"fmt"
	"regexp"
	"regexp/syntax"
	"sort"
	"strings"
	"unicode/utf8"
)

// emptyMatchProbes are deterministic probe strings tested against compiled
// regexes to detect zero-width matchers (such as "\b", "^", "$", or "(?m)^")
// that might not match the empty string "" itself.
var emptyMatchProbes = []string{"", "a", "1", "a1 ", "\n", "a\nb"}

// RegexMatch records the position and metadata of a single matched span without
// retaining raw sensitive plaintext.
type RegexMatch struct {
	RuleID   string `json:"rule_id"`
	RuleName string `json:"rule_name,omitempty"`
	Category string `json:"category"`
	Start    int    `json:"start"`
	End      int    `json:"end"`
	Length   int    `json:"length"`
}

// RedactionResult summarizes the result of applying a RegexMatcher to text.
type RedactionResult struct {
	Redacted        string         `json:"redacted"`
	TotalMatches    int            `json:"total_matches"`
	CategoryCounts  map[string]int `json:"category_counts"`
	RuleMatchCounts map[string]int `json:"rule_match_counts"`
	Matches         []RegexMatch   `json:"matches"`
}

type compiledRegexRule struct {
	rule        RegexRule
	re          *regexp.Regexp
	replacement string
	order       int
}

// RegexMatcher is a compiled, linear-time Go RE2 organization regex redaction
// engine safe for concurrent use.
type RegexMatcher struct {
	rules []compiledRegexRule
}

func containsPolicyNULByte(value string) bool {
	return !utf8.ValidString(value) || strings.ContainsRune(value, '\x00')
}

func validateRegexRuleTextFields(rule RegexRule) error {
	if containsPolicyNULByte(rule.ID) ||
		containsPolicyNULByte(rule.Name) ||
		containsPolicyNULByte(rule.Pattern) ||
		containsPolicyNULByte(rule.Category) ||
		containsPolicyNULByte(rule.Replacement) {
		return fmt.Errorf("%w: regex rule %q must not contain NUL bytes or invalid UTF-8", ErrInvalidPolicy, strings.ReplaceAll(rule.ID, "\x00", ""))
	}
	return nil
}

// ValidateRegexRule validates a single RE2 redaction rule against length,
// syntax, NFA complexity, and non-empty-match invariants.
func ValidateRegexRule(rule RegexRule) (*regexp.Regexp, error) {
	if err := validateRegexRuleTextFields(rule); err != nil {
		return nil, err
	}
	cat := normalizeCategory(rule.Category)
	if !isValidCategoryName(cat) {
		return nil, fmt.Errorf("%w: invalid regex category %q", ErrInvalidPolicy, rule.Category)
	}
	pattern := rule.Pattern
	if strings.TrimSpace(pattern) == "" {
		return nil, fmt.Errorf("%w: rule %q", ErrEmptyRegexPattern, rule.ID)
	}
	if len(pattern) > MaxRegexPatternLen {
		return nil, fmt.Errorf("%w: rule %q has length %d (max %d)", ErrRegexPatternTooLong, rule.ID, len(pattern), MaxRegexPatternLen)
	}

	parsed, err := syntax.Parse(pattern, syntax.Perl)
	if err != nil {
		var synErr *syntax.Error
		if errors.As(err, &synErr) && (synErr.Code == syntax.ErrInvalidRepeatSize || synErr.Code == syntax.ErrNestingDepth) {
			return nil, fmt.Errorf("%w: rule %q: %w", ErrRegexTooComplex, rule.ID, err)
		}
		return nil, fmt.Errorf("%w: rule %q: %w", ErrInvalidRegexSyntax, rule.ID, err)
	}
	if err := checkSyntaxBounds(parsed); err != nil {
		return nil, fmt.Errorf("rule %q: %w", rule.ID, err)
	}
	simplified := parsed.Simplify()
	prog, err := syntax.Compile(simplified)
	if err != nil {
		return nil, fmt.Errorf("%w: rule %q: %w", ErrInvalidRegexSyntax, rule.ID, err)
	}
	if len(prog.Inst) > MaxCompiledNFAInsts {
		return nil, fmt.Errorf("%w: rule %q compiled to %d NFA instructions (max %d)", ErrRegexTooComplex, rule.ID, len(prog.Inst), MaxCompiledNFAInsts)
	}

	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, fmt.Errorf("%w: rule %q: %w", ErrInvalidRegexSyntax, rule.ID, err)
	}
	for _, probe := range emptyMatchProbes {
		if loc := re.FindStringIndex(probe); loc != nil && loc[0] == loc[1] {
			return nil, fmt.Errorf("%w: rule %q produced zero-length match", ErrRegexMatchesEmpty, rule.ID)
		}
	}
	return re, nil
}

func checkSyntaxBounds(re *syntax.Regexp) error {
	if re == nil {
		return nil
	}
	const maxRepeatBound = 100
	if re.Op == syntax.OpRepeat {
		if re.Min > maxRepeatBound || re.Max > maxRepeatBound {
			return fmt.Errorf("%w: repeat bound {%d,%d} exceeds %d", ErrRegexTooComplex, re.Min, re.Max, maxRepeatBound)
		}
	}
	for _, sub := range re.Sub {
		if err := checkSyntaxBounds(sub); err != nil {
			return err
		}
	}
	return nil
}

func isValidCategoryName(cat string) bool {
	if len(cat) == 0 || len(cat) > 64 {
		return false
	}
	if cat[0] < 'A' || cat[0] > 'Z' {
		return false
	}
	for i := 1; i < len(cat); i++ {
		c := cat[i]
		isUpper := c >= 'A' && c <= 'Z'
		isDigit := c >= '0' && c <= '9'
		if !isUpper && !isDigit && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

// ValidateRegexRules validates a slice of organization regex rules without
// retaining compiled state.
func ValidateRegexRules(rules []RegexRule) error {
	_, err := CompileRegexRules(rules)
	return err
}

// CompileRegexRules validates and compiles up to MaxOrgRegexRules linear-time
// RE2 redaction rules into an immutable RegexMatcher.
func CompileRegexRules(rules []RegexRule) (*RegexMatcher, error) {
	if len(rules) > MaxOrgRegexRules {
		return nil, fmt.Errorf("%w: got %d rules (max %d)", ErrTooManyRegexRules, len(rules), MaxOrgRegexRules)
	}
	seenIDs := make(map[string]struct{}, len(rules))
	compiled := make([]compiledRegexRule, 0, len(rules))
	for i, raw := range rules {
		if err := validateRegexRuleTextFields(raw); err != nil {
			return nil, err
		}
		id := strings.TrimSpace(raw.ID)
		if id != "" {
			if _, dup := seenIDs[id]; dup {
				return nil, fmt.Errorf("%w: duplicate regex rule id %q", ErrInvalidPolicy, id)
			}
			seenIDs[id] = struct{}{}
		}
		if raw.Disabled {
			continue
		}
		re, err := ValidateRegexRule(raw)
		if err != nil {
			return nil, err
		}
		cat := normalizeCategory(raw.Category)
		normRule := RegexRule{
			ID:          id,
			Name:        strings.TrimSpace(raw.Name),
			Pattern:     raw.Pattern,
			Category:    cat,
			Replacement: strings.TrimSpace(raw.Replacement),
			Disabled:    false,
		}
		replacement := normRule.Replacement
		if replacement == "" {
			replacement = fmt.Sprintf("[REDACTED:%s]", cat)
		}
		compiled = append(compiled, compiledRegexRule{
			rule:        normRule,
			re:          re,
			replacement: replacement,
			order:       i,
		})
	}
	return &RegexMatcher{rules: compiled}, nil
}

// RuleCount returns the number of active compiled RE2 rules.
func (m *RegexMatcher) RuleCount() int {
	if m == nil {
		return 0
	}
	return len(m.rules)
}

type rawSpanMatch struct {
	match       RegexMatch
	replacement string
	order       int
}

func (m *RegexMatcher) collectNonOverlapping(input string) []rawSpanMatch {
	if m == nil || len(m.rules) == 0 || input == "" {
		return nil
	}
	var all []rawSpanMatch
	for _, cr := range m.rules {
		locs := cr.re.FindAllStringIndex(input, -1)
		for _, loc := range locs {
			if len(loc) != 2 || loc[1] <= loc[0] {
				continue
			}
			all = append(all, rawSpanMatch{
				match: RegexMatch{
					RuleID:   cr.rule.ID,
					RuleName: cr.rule.Name,
					Category: cr.rule.Category,
					Start:    loc[0],
					End:      loc[1],
					Length:   loc[1] - loc[0],
				},
				replacement: cr.replacement,
				order:       cr.order,
			})
		}
	}
	if len(all) == 0 {
		return nil
	}
	// Leftmost-longest, breaking ties by rule declaration order.
	sort.Slice(all, func(i, j int) bool {
		if all[i].match.Start != all[j].match.Start {
			return all[i].match.Start < all[j].match.Start
		}
		if all[i].match.End != all[j].match.End {
			return all[i].match.End > all[j].match.End
		}
		return all[i].order < all[j].order
	})

	selected := make([]rawSpanMatch, 0, len(all))
	cursor := 0
	for _, cand := range all {
		if cand.match.Start < cursor {
			continue
		}
		selected = append(selected, cand)
		cursor = cand.match.End
	}
	return selected
}

// Match returns all non-overlapping metadata spans matched by the compiled
// rules without exposing raw sensitive plaintext.
func (m *RegexMatcher) Match(input string) []RegexMatch {
	spans := m.collectNonOverlapping(input)
	if len(spans) == 0 {
		return []RegexMatch{}
	}
	out := make([]RegexMatch, len(spans))
	for i, s := range spans {
		out[i] = s.match
	}
	return out
}

// Redact replaces every non-overlapping match in input with its configured
// replacement placeholder (or "[REDACTED:<CATEGORY>]") and returns aggregate
// counts suitable for zero-plaintext compliance auditing.
func (m *RegexMatcher) Redact(input string) RedactionResult {
	res := RedactionResult{
		Redacted:        input,
		CategoryCounts:  make(map[string]int),
		RuleMatchCounts: make(map[string]int),
		Matches:         []RegexMatch{},
	}
	spans := m.collectNonOverlapping(input)
	if len(spans) == 0 {
		return res
	}

	var b strings.Builder
	b.Grow(len(input))
	pos := 0
	for _, s := range spans {
		b.WriteString(input[pos:s.match.Start])
		b.WriteString(s.replacement)
		pos = s.match.End
		res.TotalMatches++
		res.CategoryCounts[s.match.Category]++
		ruleKey := s.match.RuleID
		if ruleKey == "" {
			ruleKey = s.match.Category
		}
		res.RuleMatchCounts[ruleKey]++
		res.Matches = append(res.Matches, s.match)
	}
	b.WriteString(input[pos:])
	res.Redacted = b.String()
	return res
}
