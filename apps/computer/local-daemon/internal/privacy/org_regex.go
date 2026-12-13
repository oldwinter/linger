package privacy

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"regexp"
	"regexp/syntax"
	"sort"
	"strings"
	"sync/atomic"
	"unicode/utf8"
)

const (
	// ErrorCodeOrgPolicyLocked is returned whenever a local update attempts to
	// weaken, delete, or bypass an organization-locked Airlock baseline.
	ErrorCodeOrgPolicyLocked = "POLICY_LOCKED"

	// MaxOrgRegexRules bounds the total number of organization RE2 rules.
	MaxOrgRegexRules = 100
	// MaxOrgRegexPatternLen bounds a single RE2 pattern in bytes and runes.
	MaxOrgRegexPatternLen = 256
	// MaxOrgRegexNFAInsts caps compiled RE2 NFA size against repetition blowups.
	MaxOrgRegexNFAInsts = 4096
	// MaxOrgRegexRepeatBound caps explicit quantifier bounds like {n,m}.
	MaxOrgRegexRepeatBound = 100

	// ReasonOrgCloudOverrideDisallowed marks blocks where org policy forbids cloud overrides.
	ReasonOrgCloudOverrideDisallowed = "org_policy_disallow_cloud_override"
)

const (
	// DomainClassNone denotes non-network or missing-host events.
	DomainClassNone = "none"
	// DomainClassLoopback denotes localhost or loopback IP traffic.
	DomainClassLoopback = "loopback"
	// DomainClassPrivateLAN denotes RFC1918, CGNAT, ULA, or internal LAN hosts.
	DomainClassPrivateLAN = "private_lan"
	// DomainClassAllowlisted denotes an explicitly allowlisted external host.
	DomainClassAllowlisted = "allowlisted_domain"
	// DomainClassInternet denotes public internet destination hosts.
	DomainClassInternet = "internet"
	// DomainClassMetadataBlocked denotes cloud metadata or link-local hosts.
	DomainClassMetadataBlocked = "metadata_blocked"
)

var (
	// ErrOrgPolicyLocked is matched by *OrgPolicyLockedError via errors.Is.
	ErrOrgPolicyLocked = errors.New("privacy setting is locked by organization policy")
	// ErrInvalidOrgPolicy reports a malformed organization policy payload.
	ErrInvalidOrgPolicy = errors.New("invalid organization privacy policy")
	// ErrOrgRegexRuleLimitExceeded reports more than MaxOrgRegexRules entries.
	ErrOrgRegexRuleLimitExceeded = errors.New("organization regex rule count exceeds limit")
	// ErrOrgRegexPatternEmpty reports an empty or blank regex pattern.
	ErrOrgRegexPatternEmpty = errors.New("organization regex pattern must not be empty")
	// ErrOrgRegexPatternTooLong reports a pattern exceeding MaxOrgRegexPatternLen.
	ErrOrgRegexPatternTooLong = errors.New("organization regex pattern exceeds maximum length")
	// ErrOrgRegexInvalidSyntax reports a pattern rejected by Go RE2 syntax parsing.
	ErrOrgRegexInvalidSyntax = errors.New("organization regex pattern has invalid RE2 syntax")
	// ErrOrgRegexMatchesEmpty reports a pattern capable of matching zero-length spans.
	ErrOrgRegexMatchesEmpty = errors.New("organization regex pattern must not match empty strings")
	// ErrOrgRegexTooComplex reports a pattern exceeding quantifier or NFA limits.
	ErrOrgRegexTooComplex = errors.New("organization regex pattern exceeds complexity limit")
	// ErrOrgCloudOverrideDisallowed reports a rejected cloud force-allow override.
	ErrOrgCloudOverrideDisallowed = errors.New("cloud override is prohibited by organization policy")
)

var zeroLengthProbes = []string{"", "a", "1", "a1 ", "\n", "a\nb"}

// OrgPolicyLockedError carries structured details when a local policy or
// decision action violates an organization security floor.
type OrgPolicyLockedError struct {
	Code      string `json:"code"`
	Field     string `json:"field"`
	Reason    string `json:"reason"`
	OrgFloor  string `json:"org_floor,omitempty"`
	Attempted string `json:"attempted,omitempty"`
}

// Error implements the error interface.
func (e *OrgPolicyLockedError) Error() string {
	if e == nil {
		return ErrorCodeOrgPolicyLocked
	}
	return fmt.Sprintf("%s: %s locked by organization policy (%s)", e.Code, e.Field, e.Reason)
}

// Is allows errors.Is(err, ErrOrgPolicyLocked) matching.
func (e *OrgPolicyLockedError) Is(target error) bool {
	return target == ErrOrgPolicyLocked
}

func newOrgPolicyLockedError(field, reason, floor, attempted string) *OrgPolicyLockedError {
	return &OrgPolicyLockedError{
		Code:      ErrorCodeOrgPolicyLocked,
		Field:     field,
		Reason:    reason,
		OrgFloor:  floor,
		Attempted: attempted,
	}
}

// OrgLockedField describes one policy field constrained by an active OrgPolicy.
type OrgLockedField struct {
	Field    string `json:"field"`
	Reason   string `json:"reason"`
	OrgFloor string `json:"org_floor,omitempty"`
	ReadOnly bool   `json:"read_only"`
}

// OrgRegexRule defines one linear-time Go RE2 organization redaction rule.
type OrgRegexRule struct {
	ID          string         `json:"id"`
	Name        string         `json:"name,omitempty"`
	Pattern     string         `json:"pattern"`
	Category    EntityCategory `json:"category"`
	Risk        RiskLevel      `json:"risk,omitempty"`
	Replacement string         `json:"replacement,omitempty"`
	Disabled    bool           `json:"disabled,omitempty"`
}

// OrgPolicy defines the organization-pushed read-only Privacy Airlock baseline
// enforced locally by the Computer Daemon.
type OrgPolicy struct {
	Version                 string           `json:"version,omitempty"`
	Locked                  bool             `json:"locked"`
	MinMode                 PolicyMode       `json:"min_mode"`
	RequiredBlockCategories []EntityCategory `json:"required_block_categories,omitempty"`
	OrgGlossary             []GlossaryEntry  `json:"org_glossary,omitempty"`
	RegexRules              []OrgRegexRule   `json:"regex_rules,omitempty"`
	DisallowCloudOverride   bool             `json:"disallow_cloud_override"`
	NetworkMode             string           `json:"network_mode,omitempty"`
}

// PolicyModeRank returns the monotonic strictness rank of mode (higher is
// stricter): off(0) < permissive(1) < standard(2) < strict(3).
func PolicyModeRank(mode PolicyMode) (int, bool) {
	switch mode {
	case PolicyModeOff:
		return 0, true
	case PolicyModePermissive:
		return 1, true
	case PolicyModeStandard:
		return 2, true
	case PolicyModeStrict:
		return 3, true
	default:
		return -1, false
	}
}

// EffectiveMinMode returns the enforced minimum Privacy Airlock mode floor.
// Unrecognized non-empty modes fail closed to PolicyModeStrict.
func (p OrgPolicy) EffectiveMinMode() PolicyMode {
	floor := p.MinMode
	if floor == "" {
		floor = PolicyModeOff
	} else if _, ok := PolicyModeRank(floor); !ok {
		floor = PolicyModeStrict
	}
	if p.Locked {
		rank, _ := PolicyModeRank(floor)
		permRank, _ := PolicyModeRank(PolicyModePermissive)
		if rank < permRank {
			floor = PolicyModePermissive
		}
	}
	return floor
}

// EffectiveDisallowCloudOverride reports whether cloud override choices
// (such as pseudonymize_and_send) are strictly prohibited.
func (p OrgPolicy) EffectiveDisallowCloudOverride() bool {
	return p.DisallowCloudOverride || strings.EqualFold(strings.TrimSpace(p.NetworkMode), "strict_airgap")
}

// Clone returns a deep copy of p.
func (p OrgPolicy) Clone() OrgPolicy {
	out := p
	if p.RequiredBlockCategories != nil {
		out.RequiredBlockCategories = append([]EntityCategory(nil), p.RequiredBlockCategories...)
	}
	if p.OrgGlossary != nil {
		out.OrgGlossary = append([]GlossaryEntry(nil), p.OrgGlossary...)
	}
	if p.RegexRules != nil {
		out.RegexRules = append([]OrgRegexRule(nil), p.RegexRules...)
	}
	return out
}

// LockedFields returns metadata listing every field constrained by p.
func (p OrgPolicy) LockedFields() []OrgLockedField {
	fields := make([]OrgLockedField, 0, 5)
	if p.Locked {
		fields = append(fields, OrgLockedField{
			Field:    "privacy_airlock_locked",
			Reason:   "privacy_airlock_locked_by_org",
			OrgFloor: "true",
			ReadOnly: true,
		})
	}
	floor := p.EffectiveMinMode()
	if rank, ok := PolicyModeRank(floor); ok && rank > 0 {
		fields = append(fields, OrgLockedField{
			Field:    "privacy_min_mode",
			Reason:   "privacy_mode_floor_enforced_by_org",
			OrgFloor: string(floor),
			ReadOnly: floor == PolicyModeStrict,
		})
	}
	reqCats := normalizeEntityCategories(p.RequiredBlockCategories)
	if len(reqCats) > 0 {
		names := make([]string, len(reqCats))
		for i, cat := range reqCats {
			names[i] = string(cat)
		}
		fields = append(fields, OrgLockedField{
			Field:    "privacy_required_block_categories",
			Reason:   "org_required_block_categories_cannot_be_removed",
			OrgFloor: strings.Join(names, ","),
			ReadOnly: false,
		})
	}
	if len(p.OrgGlossary) > 0 {
		fields = append(fields, OrgLockedField{
			Field:    "privacy_org_glossary",
			Reason:   "org_glossary_terms_cannot_be_deleted_or_weakened",
			OrgFloor: fmt.Sprintf("%d_terms", len(p.OrgGlossary)),
			ReadOnly: false,
		})
	}
	activeRules := 0
	for _, r := range p.RegexRules {
		if !r.Disabled && strings.TrimSpace(r.Pattern) != "" {
			activeRules++
		}
	}
	if activeRules > 0 {
		fields = append(fields, OrgLockedField{
			Field:    "privacy_org_regex_rules",
			Reason:   "org_regex_rules_cannot_be_deleted_or_disabled",
			OrgFloor: fmt.Sprintf("%d_rules", activeRules),
			ReadOnly: true,
		})
	}
	if p.EffectiveDisallowCloudOverride() {
		fields = append(fields, OrgLockedField{
			Field:    "privacy_disallow_cloud_override",
			Reason:   "cloud_override_disallowed_by_org",
			OrgFloor: "true",
			ReadOnly: true,
		})
	}
	return fields
}

func normalizeOrgCategory(cat EntityCategory) EntityCategory {
	return EntityCategory(strings.ToUpper(strings.TrimSpace(string(cat))))
}

func isValidOrgCategory(cat EntityCategory) bool {
	s := string(cat)
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	if s[0] < 'A' || s[0] > 'Z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		isUpper := c >= 'A' && c <= 'Z'
		isNum := c >= '0' && c <= '9'
		if !isUpper && !isNum && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func normalizeEntityCategories(cats []EntityCategory) []EntityCategory {
	if len(cats) == 0 {
		return nil
	}
	seen := make(map[EntityCategory]struct{}, len(cats))
	out := make([]EntityCategory, 0, len(cats))
	for _, raw := range cats {
		cat := normalizeOrgCategory(raw)
		if cat == "" {
			continue
		}
		if _, dup := seen[cat]; dup {
			continue
		}
		seen[cat] = struct{}{}
		out = append(out, cat)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func verifyOrgRegexAST(node *syntax.Regexp) error {
	if node == nil {
		return nil
	}
	if node.Op == syntax.OpRepeat {
		if node.Min > MaxOrgRegexRepeatBound || node.Max > MaxOrgRegexRepeatBound {
			return fmt.Errorf(
				"%w: repeat bound {%d,%d} exceeds %d",
				ErrOrgRegexTooComplex, node.Min, node.Max, MaxOrgRegexRepeatBound,
			)
		}
	}
	for _, sub := range node.Sub {
		if err := verifyOrgRegexAST(sub); err != nil {
			return err
		}
	}
	return nil
}

// ValidateOrgRegexRule validates one RE2 rule for category format, length,
// syntax, NFA instruction budget, and non-empty-match invariants.
func ValidateOrgRegexRule(rule OrgRegexRule) (*regexp.Regexp, error) {
	cat := normalizeOrgCategory(rule.Category)
	if !isValidOrgCategory(cat) {
		return nil, fmt.Errorf("%w: invalid regex category %q", ErrInvalidOrgPolicy, rule.Category)
	}
	if rule.Risk != "" && riskRank(rule.Risk) == 0 {
		return nil, fmt.Errorf("%w: invalid regex risk %q", ErrInvalidOrgPolicy, rule.Risk)
	}
	pat := rule.Pattern
	if strings.TrimSpace(pat) == "" {
		return nil, fmt.Errorf("%w: rule %q", ErrOrgRegexPatternEmpty, rule.ID)
	}
	if len(pat) > MaxOrgRegexPatternLen || utf8.RuneCountInString(pat) > MaxOrgRegexPatternLen {
		return nil, fmt.Errorf(
			"%w: rule %q length %d exceeds %d",
			ErrOrgRegexPatternTooLong, rule.ID, len(pat), MaxOrgRegexPatternLen,
		)
	}

	parsed, err := syntax.Parse(pat, syntax.Perl)
	if err != nil {
		var synErr *syntax.Error
		if errors.As(err, &synErr) &&
			(synErr.Code == syntax.ErrInvalidRepeatSize || synErr.Code == syntax.ErrNestingDepth) {
			return nil, fmt.Errorf("%w: rule %q: %w", ErrOrgRegexTooComplex, rule.ID, err)
		}
		return nil, fmt.Errorf("%w: rule %q: %w", ErrOrgRegexInvalidSyntax, rule.ID, err)
	}
	if err := verifyOrgRegexAST(parsed); err != nil {
		return nil, fmt.Errorf("rule %q: %w", rule.ID, err)
	}
	prog, err := syntax.Compile(parsed.Simplify())
	if err != nil {
		return nil, fmt.Errorf("%w: rule %q: %w", ErrOrgRegexInvalidSyntax, rule.ID, err)
	}
	if len(prog.Inst) > MaxOrgRegexNFAInsts {
		return nil, fmt.Errorf(
			"%w: rule %q compiled to %d NFA insts (max %d)",
			ErrOrgRegexTooComplex, rule.ID, len(prog.Inst), MaxOrgRegexNFAInsts,
		)
	}

	re, err := regexp.Compile(pat)
	if err != nil {
		return nil, fmt.Errorf("%w: rule %q: %w", ErrOrgRegexInvalidSyntax, rule.ID, err)
	}
	if re.MatchString("") {
		return nil, fmt.Errorf("%w: rule %q matches empty input", ErrOrgRegexMatchesEmpty, rule.ID)
	}
	for _, probe := range zeroLengthProbes {
		if loc := re.FindStringIndex(probe); loc != nil && loc[0] == loc[1] {
			return nil, fmt.Errorf("%w: rule %q produced zero-width match", ErrOrgRegexMatchesEmpty, rule.ID)
		}
	}
	return re, nil
}

type compiledOrgRegex struct {
	rule        OrgRegexRule
	re          *regexp.Regexp
	label       string
	risk        RiskLevel
	replacement string
	order       int
}

// OrgRegexMatcher holds immutable compiled Go RE2 organization regex rules
// safe for lock-free concurrent execution on the Privacy Airlock hot path.
type OrgRegexMatcher struct {
	rules []compiledOrgRegex
}

// CompileOrgRegexRules validates and compiles up to MaxOrgRegexRules linear-time
// Go RE2 rules into an immutable OrgRegexMatcher.
func CompileOrgRegexRules(rules []OrgRegexRule) (*OrgRegexMatcher, error) {
	if len(rules) > MaxOrgRegexRules {
		return nil, fmt.Errorf(
			"%w: got %d rules (max %d)",
			ErrOrgRegexRuleLimitExceeded, len(rules), MaxOrgRegexRules,
		)
	}
	seenIDs := make(map[string]struct{}, len(rules))
	compiled := make([]compiledOrgRegex, 0, len(rules))
	for i, raw := range rules {
		id := strings.TrimSpace(raw.ID)
		if id != "" {
			if _, dup := seenIDs[id]; dup {
				return nil, fmt.Errorf("%w: duplicate regex rule id %q", ErrInvalidOrgPolicy, id)
			}
			seenIDs[id] = struct{}{}
		}
		if raw.Disabled {
			continue
		}
		re, err := ValidateOrgRegexRule(raw)
		if err != nil {
			return nil, err
		}
		cat := normalizeOrgCategory(raw.Category)
		risk := raw.Risk
		if risk == "" {
			risk = RiskMedium
		}
		replacement := strings.TrimSpace(raw.Replacement)
		if replacement == "" {
			replacement = fmt.Sprintf("[REDACTED:%s]", cat)
		}
		labelKey := string(cat)
		if id != "" {
			labelKey = id
		}
		compiled = append(compiled, compiledOrgRegex{
			rule: OrgRegexRule{
				ID:          id,
				Name:        strings.TrimSpace(raw.Name),
				Pattern:     raw.Pattern,
				Category:    cat,
				Risk:        risk,
				Replacement: replacement,
				Disabled:    false,
			},
			re:          re,
			label:       "ORG_REGEX_" + strings.ToUpper(labelKey),
			risk:        risk,
			replacement: replacement,
			order:       i,
		})
	}
	return &OrgRegexMatcher{rules: compiled}, nil
}

// RuleCount returns the count of active compiled RE2 rules.
func (m *OrgRegexMatcher) RuleCount() int {
	if m == nil {
		return 0
	}
	return len(m.rules)
}

type orgRegexCandidate struct {
	finding     Finding
	replacement string
	order       int
}

func (m *OrgRegexMatcher) collectCandidates(
	text string,
	requiredBlock map[EntityCategory]struct{},
) []orgRegexCandidate {
	if m == nil || len(m.rules) == 0 || text == "" {
		return nil
	}
	excluded := placeholderRanges(text)
	var all []orgRegexCandidate
	for _, cr := range m.rules {
		locs := cr.re.FindAllStringIndex(text, -1)
		for _, loc := range locs {
			if len(loc) != 2 || loc[1] <= loc[0] {
				continue
			}
			if overlapsRange(loc[0], loc[1], excluded) {
				continue
			}
			risk := cr.risk
			if _, mustBlock := requiredBlock[cr.rule.Category]; mustBlock && riskRank(risk) < riskRank(RiskCritical) {
				risk = RiskCritical
			}
			all = append(all, orgRegexCandidate{
				finding: Finding{
					Start:      loc[0],
					End:        loc[1],
					Category:   cr.rule.Category,
					Label:      cr.label,
					Value:      text[loc[0]:loc[1]],
					Risk:       risk,
					Confidence: 1.0,
					Source:     SourceDeterministic,
				},
				replacement: cr.replacement,
				order:       cr.order,
			})
		}
	}
	if len(all) == 0 {
		return nil
	}
	sort.Slice(all, func(i, j int) bool {
		if all[i].finding.Start != all[j].finding.Start {
			return all[i].finding.Start < all[j].finding.Start
		}
		if all[i].finding.End != all[j].finding.End {
			return all[i].finding.End > all[j].finding.End
		}
		if riskRank(all[i].finding.Risk) != riskRank(all[j].finding.Risk) {
			return riskRank(all[i].finding.Risk) > riskRank(all[j].finding.Risk)
		}
		return all[i].order < all[j].order
	})
	selected := make([]orgRegexCandidate, 0, len(all))
	cursor := 0
	for _, cand := range all {
		if cand.finding.Start < cursor {
			continue
		}
		selected = append(selected, cand)
		cursor = cand.finding.End
	}
	return selected
}

// Detect scans text using all compiled organization RE2 rules and returns
// non-overlapping findings ready for policy evaluation and Vault masking.
func (m *OrgRegexMatcher) Detect(text string) []Finding {
	return m.DetectWithBlockSet(text, nil)
}

// DetectWithBlockSet scans text with compiled organization RE2 rules, elevating
// any finding whose category is in requiredBlock to RiskCritical.
func (m *OrgRegexMatcher) DetectWithBlockSet(text string, requiredBlock map[EntityCategory]struct{}) []Finding {
	cands := m.collectCandidates(text, requiredBlock)
	if len(cands) == 0 {
		return nil
	}
	out := make([]Finding, len(cands))
	for i, c := range cands {
		out[i] = c.finding
	}
	return out
}

// Redact replaces every organization regex match in text with its configured
// one-way redaction marker and returns category counts plus total matches.
func (m *OrgRegexMatcher) Redact(text string) (string, map[EntityCategory]int, int) {
	counts := make(map[EntityCategory]int)
	cands := m.collectCandidates(text, nil)
	if len(cands) == 0 {
		return text, counts, 0
	}
	var b strings.Builder
	b.Grow(len(text))
	pos := 0
	for _, c := range cands {
		b.WriteString(text[pos:c.finding.Start])
		b.WriteString(c.replacement)
		pos = c.finding.End
		counts[c.finding.Category]++
	}
	b.WriteString(text[pos:])
	return b.String(), counts, len(cands)
}

// RedactWithVault pseudonymizes every organization regex match in text using
// session-scoped reversible placeholders in vault so streaming responses can
// rehydrate the exact original values without leaking plaintext upstream.
func (m *OrgRegexMatcher) RedactWithVault(vault *Vault, sessionID, text string) (string, int, []Finding) {
	findings := m.Detect(text)
	if len(findings) == 0 || vault == nil {
		return text, 0, findings
	}
	masked, count := vault.Pseudonymize(sessionID, text, findings)
	return masked, count, findings
}

// mergeFindingsWithOrgPrecedence combines detector findings with organization
// regex findings, giving organization rules deterministic precedence on
// overlapping spans while monotonically preserving the highest risk level
// (and never letting a non-critical org match swallow a RiskCritical base block
// such as a full PEM private key).
func mergeFindingsWithOrgPrecedence(base, orgFindings []Finding, textLen int) []Finding {
	if len(orgFindings) == 0 {
		return normalizeSpans(base, textLen)
	}
	if len(base) == 0 {
		return normalizeSpans(orgFindings, textLen)
	}
	orgNorm := normalizeSpans(orgFindings, textLen)
	baseNorm := normalizeSpans(base, textLen)

	out := make([]Finding, 0, len(orgNorm)+len(baseNorm))
	survivingOrg := make([]bool, len(orgNorm))
	for i := range survivingOrg {
		survivingOrg[i] = true
	}

	for _, bf := range baseNorm {
		overlapped := false
		beatsAll := bf.Risk == RiskCritical
		for i, of := range orgNorm {
			if bf.Start < of.End && bf.End > of.Start {
				overlapped = true
				if riskRank(of.Risk) >= riskRank(RiskCritical) {
					beatsAll = false
				}
				if !beatsAll && riskRank(bf.Risk) > riskRank(orgNorm[i].Risk) {
					orgNorm[i].Risk = bf.Risk
				}
			}
		}
		if !overlapped {
			out = append(out, bf)
			continue
		}
		if beatsAll {
			for i, of := range orgNorm {
				if bf.Start < of.End && bf.End > of.Start {
					survivingOrg[i] = false
				}
			}
			out = append(out, bf)
		}
	}
	for i, of := range orgNorm {
		if survivingOrg[i] {
			out = append(out, of)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Start != out[j].Start {
			return out[i].Start < out[j].Start
		}
		return out[i].End > out[j].End
	})
	return out
}

// ValidateOrgPolicy validates all fields and compiles all RE2 regex rules in org.
func ValidateOrgPolicy(org OrgPolicy) error {
	_, err := compileOrgPolicyLock(org)
	return err
}

type orgPolicyLock struct {
	policy        OrgPolicy
	minMode       PolicyMode
	disallowCloud bool
	requiredBlock map[EntityCategory]struct{}
	protectedCats map[EntityCategory]struct{}
	glossary      []GlossaryEntry
	matcher       *OrgRegexMatcher
}

func compileOrgPolicyLock(org OrgPolicy) (*orgPolicyLock, error) {
	if org.MinMode != "" {
		if _, ok := PolicyModeRank(org.MinMode); !ok {
			return nil, fmt.Errorf("%w: invalid min_mode %q", ErrInvalidOrgPolicy, org.MinMode)
		}
	}
	reqCats := make([]EntityCategory, 0, len(org.RequiredBlockCategories))
	reqSet := make(map[EntityCategory]struct{}, len(org.RequiredBlockCategories))
	protectedSet := make(map[EntityCategory]struct{}, len(org.RequiredBlockCategories)+len(org.RegexRules))
	for _, raw := range org.RequiredBlockCategories {
		cat := normalizeOrgCategory(raw)
		if !isValidOrgCategory(cat) {
			return nil, fmt.Errorf("%w: invalid required block category %q", ErrInvalidOrgPolicy, raw)
		}
		if _, exists := reqSet[cat]; !exists {
			reqSet[cat] = struct{}{}
			protectedSet[cat] = struct{}{}
			reqCats = append(reqCats, cat)
		}
	}
	sort.Slice(reqCats, func(i, j int) bool { return reqCats[i] < reqCats[j] })

	normGlossary := make([]GlossaryEntry, 0, len(org.OrgGlossary))
	for _, entry := range org.OrgGlossary {
		term := strings.TrimSpace(entry.Term)
		if term == "" {
			return nil, fmt.Errorf("%w: organization glossary term must not be empty", ErrInvalidOrgPolicy)
		}
		cat := normalizeOrgCategory(entry.Category)
		if cat == "" {
			cat = CategoryCustomTerm
		}
		if !isValidOrgCategory(cat) {
			return nil, fmt.Errorf("%w: invalid organization glossary category %q", ErrInvalidOrgPolicy, entry.Category)
		}
		if entry.Risk != "" && riskRank(entry.Risk) == 0 {
			return nil, fmt.Errorf("%w: invalid organization glossary risk %q", ErrInvalidOrgPolicy, entry.Risk)
		}
		protectedSet[cat] = struct{}{}
		normGlossary = append(normGlossary, GlossaryEntry{
			Term:          term,
			Category:      cat,
			CaseSensitive: entry.CaseSensitive,
			WholeWord:     entry.WholeWord,
			Risk:          entry.Risk,
		})
	}

	matcher, err := CompileOrgRegexRules(org.RegexRules)
	if err != nil {
		return nil, err
	}
	for _, r := range org.RegexRules {
		if !r.Disabled {
			protectedSet[normalizeOrgCategory(r.Category)] = struct{}{}
		}
	}

	cloned := org.Clone()
	cloned.Version = strings.TrimSpace(cloned.Version)
	cloned.NetworkMode = strings.TrimSpace(cloned.NetworkMode)
	cloned.RequiredBlockCategories = reqCats
	cloned.OrgGlossary = normGlossary

	return &orgPolicyLock{
		policy:        cloned,
		minMode:       cloned.EffectiveMinMode(),
		disallowCloud: cloned.EffectiveDisallowCloudOverride(),
		requiredBlock: reqSet,
		protectedCats: protectedSet,
		glossary:      normGlossary,
		matcher:       matcher,
	}, nil
}

// MergePolicyConfigWithOrg monotonically merges personal with org so the
// effective configuration can never weaken below org's floor.
func MergePolicyConfigWithOrg(org *OrgPolicy, personal PolicyConfig) PolicyConfig {
	if org == nil {
		return clonePolicyConfig(personal)
	}
	lock, err := compileOrgPolicyLock(*org)
	if err != nil {
		// Fail closed on corrupted organization policy.
		fallback := clonePolicyConfig(personal)
		fallback.Mode = PolicyModeStrict
		fallback.DefaultDecisionChoices = filterOutCloudOverrideChoices(fallback.DefaultDecisionChoices)
		return fallback
	}
	return mergePolicyConfigWithLock(lock, personal)
}

func mergePolicyConfigWithLock(lock *orgPolicyLock, personal PolicyConfig) PolicyConfig {
	out := clonePolicyConfig(personal)
	if lock == nil {
		return out
	}

	// 1. Mode floor: max(org floor, personal mode).
	orgRank, _ := PolicyModeRank(lock.minMode)
	persRank, ok := PolicyModeRank(out.Mode)
	if !ok || persRank < orgRank {
		out.Mode = lock.minMode
	}

	// 2. BlockCategories: union(org required, personal).
	blockSet := make(map[EntityCategory]struct{}, len(lock.policy.RequiredBlockCategories)+len(out.BlockCategories))
	mergedBlocks := make([]EntityCategory, 0, len(lock.policy.RequiredBlockCategories)+len(out.BlockCategories))
	for _, cat := range lock.policy.RequiredBlockCategories {
		if _, seen := blockSet[cat]; !seen {
			blockSet[cat] = struct{}{}
			mergedBlocks = append(mergedBlocks, cat)
		}
	}
	for _, raw := range out.BlockCategories {
		cat := normalizeOrgCategory(raw)
		if cat == "" {
			continue
		}
		if _, seen := blockSet[cat]; !seen {
			blockSet[cat] = struct{}{}
			mergedBlocks = append(mergedBlocks, cat)
		}
	}
	sort.Slice(mergedBlocks, func(i, j int) bool { return mergedBlocks[i] < mergedBlocks[j] })
	out.BlockCategories = mergedBlocks

	// 3. AllowCategories: strip any org-protected categories.
	if len(out.AllowCategories) > 0 {
		kept := make([]EntityCategory, 0, len(out.AllowCategories))
		for _, raw := range out.AllowCategories {
			cat := normalizeOrgCategory(raw)
			if _, protected := lock.protectedCats[cat]; protected {
				continue
			}
			kept = append(kept, cat)
		}
		out.AllowCategories = kept
	}

	// 4. Decision choices: strip cloud override when disallowed.
	if len(out.DefaultDecisionChoices) == 0 {
		out.DefaultDecisionChoices = []DecisionChoice{
			DecisionPseudonymizeAndSend,
			DecisionFallbackLocal,
			DecisionAbort,
		}
	}
	if lock.disallowCloud {
		out.DefaultDecisionChoices = filterOutCloudOverrideChoices(out.DefaultDecisionChoices)
	}
	return out
}

func filterOutCloudOverrideChoices(choices []DecisionChoice) []DecisionChoice {
	out := make([]DecisionChoice, 0, len(choices))
	for _, ch := range choices {
		if ch == DecisionPseudonymizeAndSend {
			continue
		}
		out = append(out, ch)
	}
	if len(out) == 0 {
		return []DecisionChoice{DecisionFallbackLocal, DecisionAbort}
	}
	return out
}

// ValidatePersonalPolicyUpdate rejects any proposed local policy downgrade
// below an active OrgPolicy floor with *OrgPolicyLockedError (POLICY_LOCKED).
func ValidatePersonalPolicyUpdate(org *OrgPolicy, proposed PolicyConfig) error {
	if org == nil {
		return nil
	}
	floor := org.EffectiveMinMode()
	floorRank, _ := PolicyModeRank(floor)

	if proposed.Mode != "" {
		if org.Locked && proposed.Mode == PolicyModeOff {
			return newOrgPolicyLockedError(
				"privacy_airlock_locked",
				"privacy_airlock_cannot_be_disabled",
				string(floor),
				string(proposed.Mode),
			)
		}
		propRank, ok := PolicyModeRank(proposed.Mode)
		if !ok || propRank < floorRank {
			return newOrgPolicyLockedError(
				"privacy_min_mode",
				"cannot_downgrade_privacy_mode_below_org_floor",
				string(floor),
				string(proposed.Mode),
			)
		}
	}

	reqCats := normalizeEntityCategories(org.RequiredBlockCategories)
	if len(reqCats) > 0 {
		propSet := make(map[EntityCategory]struct{}, len(proposed.BlockCategories))
		for _, raw := range proposed.BlockCategories {
			if cat := normalizeOrgCategory(raw); cat != "" {
				propSet[cat] = struct{}{}
			}
		}
		for _, req := range reqCats {
			if _, ok := propSet[req]; !ok {
				return newOrgPolicyLockedError(
					"privacy_required_block_categories",
					"cannot_remove_org_required_block_category",
					string(req),
					"missing",
				)
			}
		}
		for _, raw := range proposed.AllowCategories {
			cat := normalizeOrgCategory(raw)
			for _, req := range reqCats {
				if cat == req {
					return newOrgPolicyLockedError(
						"privacy_required_block_categories",
						"cannot_allowlist_org_required_block_category",
						string(req),
						string(cat),
					)
				}
			}
		}
	}
	return nil
}

// ValidatePersonalGlossaryUpdate rejects any proposed glossary update that
// removes or weakens an organization-locked glossary entry.
func ValidatePersonalGlossaryUpdate(org *OrgPolicy, proposed []GlossaryEntry) error {
	if org == nil || len(org.OrgGlossary) == 0 {
		return nil
	}
	for _, orgEntry := range org.OrgGlossary {
		if !glossaryContainsOrgEntry(proposed, orgEntry) {
			return newOrgPolicyLockedError(
				"privacy_org_glossary",
				"cannot_delete_or_weaken_org_glossary_term",
				strings.TrimSpace(orgEntry.Term),
				"removed_or_weakened",
			)
		}
	}
	return nil
}

func glossaryContainsOrgEntry(proposed []GlossaryEntry, orgEntry GlossaryEntry) bool {
	orgTerm := strings.TrimSpace(orgEntry.Term)
	if orgTerm == "" {
		return true
	}
	orgKey := strings.ToLower(orgTerm)
	for _, p := range proposed {
		pTerm := strings.TrimSpace(p.Term)
		if strings.ToLower(pTerm) != orgKey {
			continue
		}
		if !orgEntry.CaseSensitive && p.CaseSensitive {
			return false
		}
		if !orgEntry.WholeWord && p.WholeWord {
			return false
		}
		if orgEntry.CaseSensitive && p.CaseSensitive && pTerm != orgTerm {
			return false
		}
		return true
	}
	return false
}

// MergeGlossaryWithOrg returns the monotonic union of organization and personal
// glossary entries, preserving organization matching breadth (false = broader).
func MergeGlossaryWithOrg(org *OrgPolicy, personal []GlossaryEntry) []GlossaryEntry {
	if org == nil || len(org.OrgGlossary) == 0 {
		return append([]GlossaryEntry(nil), personal...)
	}
	byKey := make(map[string]GlossaryEntry, len(org.OrgGlossary)+len(personal))
	add := func(raw GlossaryEntry) {
		term := strings.TrimSpace(raw.Term)
		if term == "" {
			return
		}
		cat := normalizeOrgCategory(raw.Category)
		if cat == "" {
			cat = CategoryCustomTerm
		}
		key := strings.ToLower(term)
		entry := GlossaryEntry{
			Term:          term,
			Category:      cat,
			CaseSensitive: raw.CaseSensitive,
			WholeWord:     raw.WholeWord,
			Risk:          raw.Risk,
		}
		if prev, exists := byKey[key]; exists {
			prev.CaseSensitive = prev.CaseSensitive && entry.CaseSensitive
			prev.WholeWord = prev.WholeWord && entry.WholeWord
			if riskRank(entry.Risk) > riskRank(prev.Risk) {
				prev.Risk = entry.Risk
			}
			byKey[key] = prev
			return
		}
		byKey[key] = entry
	}
	for _, e := range org.OrgGlossary {
		add(e)
	}
	for _, e := range personal {
		add(e)
	}
	out := make([]GlossaryEntry, 0, len(byKey))
	for _, e := range byKey {
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool {
		li, lj := strings.ToLower(out[i].Term), strings.ToLower(out[j].Term)
		if li != lj {
			return li < lj
		}
		return out[i].Term < out[j].Term
	})
	return out
}

// SetOrgPolicy installs or clears (when org == nil) the read-only organization
// security policy lock on PolicyEngine. Returns an error without mutating
// engine state if org fails validation.
func (e *PolicyEngine) SetOrgPolicy(org *OrgPolicy) error {
	if org == nil {
		e.mu.Lock()
		e.orgLock = nil
		e.mu.Unlock()
		return nil
	}
	lock, err := compileOrgPolicyLock(*org)
	if err != nil {
		return err
	}
	e.mu.Lock()
	e.orgLock = lock
	e.cfg = mergePolicyConfigWithLock(lock, e.cfg)
	e.mu.Unlock()
	return nil
}

// UpdatePersonalConfig validates proposed against any active OrgPolicy floor
// before atomically updating the engine configuration.
func (e *PolicyEngine) UpdatePersonalConfig(proposed PolicyConfig) error {
	if proposed.Mode == "" {
		proposed.Mode = PolicyModeStandard
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.orgLock != nil {
		if err := ValidatePersonalPolicyUpdate(&e.orgLock.policy, proposed); err != nil {
			return err
		}
		e.cfg = mergePolicyConfigWithLock(e.orgLock, proposed)
		return nil
	}
	if len(proposed.DefaultDecisionChoices) == 0 {
		proposed.DefaultDecisionChoices = []DecisionChoice{
			DecisionPseudonymizeAndSend,
			DecisionFallbackLocal,
			DecisionAbort,
		}
	}
	e.cfg = clonePolicyConfig(proposed)
	return nil
}

// OrgPolicy returns a copy of the active organization policy, or nil in personal mode.
func (e *PolicyEngine) OrgPolicy() *OrgPolicy {
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.orgLock == nil {
		return nil
	}
	cp := e.orgLock.policy.Clone()
	return &cp
}

// HasOrgPolicy reports whether an organization policy lock is currently active.
func (e *PolicyEngine) HasOrgPolicy() bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.orgLock != nil
}

// OrgPolicyVersion returns the active organization policy version, or "".
func (e *PolicyEngine) OrgPolicyVersion() string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.orgLock == nil {
		return ""
	}
	return e.orgLock.policy.Version
}

// OrgNetworkMode returns the active organization network mode, or "".
func (e *PolicyEngine) OrgNetworkMode() string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.orgLock == nil {
		return ""
	}
	return e.orgLock.policy.NetworkMode
}

// DisallowCloudOverride reports whether organization policy forbids cloud override choices.
func (e *PolicyEngine) DisallowCloudOverride() bool {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.orgLock != nil && e.orgLock.disallowCloud
}

// OrgRegexMatcher returns the compiled organization RE2 matcher, or nil.
func (e *PolicyEngine) OrgRegexMatcher() *OrgRegexMatcher {
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.orgLock == nil {
		return nil
	}
	return e.orgLock.matcher
}

func (e *PolicyEngine) orgLockSnapshot() *orgPolicyLock {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.orgLock
}

func isOrgRequiredBlock(lock *orgPolicyLock, cat EntityCategory) bool {
	if lock == nil || len(lock.requiredBlock) == 0 {
		return false
	}
	_, ok := lock.requiredBlock[normalizeOrgCategory(cat)]
	return ok
}

func detectOrgSlotFindings(lock *orgPolicyLock, text string) []Finding {
	if lock == nil || text == "" {
		return nil
	}
	var findings []Finding
	if lock.matcher != nil && lock.matcher.RuleCount() > 0 {
		findings = append(findings, lock.matcher.DetectWithBlockSet(text, lock.requiredBlock)...)
	}
	if len(lock.glossary) > 0 {
		excluded := placeholderRanges(text)
		for _, f := range detectGlossary(text, lock.glossary) {
			if overlapsRange(f.Start, f.End, excluded) {
				continue
			}
			if isOrgRequiredBlock(lock, f.Category) && riskRank(f.Risk) < riskRank(RiskCritical) {
				f.Risk = RiskCritical
			}
			findings = append(findings, f)
		}
	}
	if len(findings) == 0 {
		return nil
	}
	return normalizeSpans(findings, len(text))
}

// EnterpriseAuditRecord augments AuditRecord with zero-plaintext enterprise
// compliance metadata (policy version, domain classification, and byte counts).
type EnterpriseAuditRecord struct {
	AuditRecord
	PolicyVersion   string `json:"policy_version,omitempty"`
	NetworkMode     string `json:"network_mode,omitempty"`
	AirlockMode     string `json:"airlock_mode,omitempty"`
	DomainClass     string `json:"domain_class"`
	TargetHost      string `json:"target_host,omitempty"`
	BytesSent       int64  `json:"bytes_sent"`
	BytesReceived   int64  `json:"bytes_received"`
	OrgPolicyLocked bool   `json:"org_policy_locked"`
}

// EnterpriseAuditSink is optionally implemented by an AuditSink to receive
// enriched zero-plaintext enterprise audit records alongside base telemetry.
type EnterpriseAuditSink interface {
	AuditSink
	RecordEnterprise(record EnterpriseAuditRecord)
}

// ClassifyTargetHost extracts a bare, secret-free hostname from r and maps it
// to a compliance DomainClass without performing DNS lookups.
func ClassifyTargetHost(r *http.Request) (string, string) {
	if r == nil {
		return "", DomainClassNone
	}
	rawHost := ""
	if r.URL != nil {
		rawHost = strings.TrimSpace(r.URL.Hostname())
	}
	if rawHost == "" && strings.TrimSpace(r.Host) != "" {
		h := strings.TrimSpace(r.Host)
		if splitHost, _, err := net.SplitHostPort(h); err == nil {
			rawHost = splitHost
		} else {
			rawHost = strings.TrimPrefix(strings.TrimSuffix(h, "]"), "[")
		}
	}
	host := strings.ToLower(strings.TrimRight(strings.TrimSpace(rawHost), "."))
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " \t\r\n\x00/?#@\\") {
		return "", DomainClassNone
	}
	if host == "localhost" {
		return host, DomainClassLoopback
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		switch {
		case addr.IsLoopback():
			return host, DomainClassLoopback
		case addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast():
			return host, DomainClassMetadataBlocked
		case isPrivateLANAddr(addr):
			return host, DomainClassPrivateLAN
		default:
			return host, DomainClassInternet
		}
	}
	if host == "metadata.google.internal" || host == "metadata.goog" || host == "instance-data" {
		return host, DomainClassMetadataBlocked
	}
	if !strings.Contains(host, ".") ||
		strings.HasSuffix(host, ".local") ||
		strings.HasSuffix(host, ".internal") ||
		strings.HasSuffix(host, ".lan") ||
		strings.HasSuffix(host, ".home.arpa") {
		return host, DomainClassPrivateLAN
	}
	return host, DomainClassInternet
}

func isPrivateLANAddr(addr netip.Addr) bool {
	if addr.IsPrivate() {
		return true
	}
	if addr.Is4() {
		b := addr.As4()
		// RFC 6598 / Tailscale CGNAT space (100.64.0.0/10).
		if b[0] == 100 && b[1] >= 64 && b[1] <= 127 {
			return true
		}
	}
	return false
}

type countingReadCloser struct {
	src io.ReadCloser
	n   atomic.Int64
}

func (c *countingReadCloser) Read(p []byte) (int, error) {
	n, err := c.src.Read(p)
	if n > 0 {
		c.n.Add(int64(n))
	}
	return n, err
}

func (c *countingReadCloser) Close() error {
	return c.src.Close()
}

func (c *countingReadCloser) Count() int64 {
	return c.n.Load()
}
