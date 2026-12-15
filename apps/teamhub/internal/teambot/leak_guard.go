package teambot

import (
	"html"
	"regexp"
	"slices"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

const (
	redactedPlaceholder     = "[REDACTED_PRIVATE_CONTEXT]"
	minPrivateClauseLen     = 14
	minPrivateCJKClauseLen  = 6
	cjkShingleLen           = 6
	minIdentifierLen        = 6
	minConnectorLabelLen    = 4
	maxOrgRegexCacheEntries = 1024
)

var (
	secretDetectorPatterns = []*regexp.Regexp{
		regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----`),
		regexp.MustCompile(`\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|lxpool_[A-Za-z0-9_-]{12,})\b`),
		regexp.MustCompile(`(?i)\b(?:api_key|secret_key|private_key|access_token|password|ssn|tax_id)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}["']?`),
	}
	distinctiveIdentifierPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b[A-Z]{2,}[_-][0-9]{2,}[A-Za-z0-9_-]*\b|\b[A-Za-z]+[0-9]{3,}[A-Za-z0-9_-]*\b|\$[0-9]{2,}(?:,[0-9]{3})*(?:\.[0-9]+)?\b`)
	guardHTMLTagPattern          = regexp.MustCompile(`<[^>]*>`)
	defaultOrgRegexCache         = newOrgRegexRuleCache(maxOrgRegexCacheEntries)
)

type orgRegexRuleKey struct {
	id          string
	name        string
	pattern     string
	category    string
	replacement string
}

type cachedOrgRegexRule struct {
	re    *regexp.Regexp
	valid bool
}

// orgRegexRuleCache caches validated/compiled org DLP regexes with a bounded cap
// so hot-path public messages avoid re-running policy.ValidateRegexRule per call.
type orgRegexRuleCache struct {
	maxEntries int
	mu         sync.RWMutex
	entries    map[orgRegexRuleKey]cachedOrgRegexRule
}

func newOrgRegexRuleCache(maxEntries int) *orgRegexRuleCache {
	return &orgRegexRuleCache{
		maxEntries: maxEntries,
		entries:    make(map[orgRegexRuleKey]cachedOrgRegexRule),
	}
}

func (c *orgRegexRuleCache) compileRules(rules []policy.RegexRule, dst []*regexp.Regexp) []*regexp.Regexp {
	if len(rules) == 0 {
		return dst[:0]
	}
	out := dst[:0]
	var missedIdx []int

	c.mu.RLock()
	for i, rule := range rules {
		if rule.Disabled {
			continue
		}
		key := orgRegexRuleKey{
			id:          rule.ID,
			name:        rule.Name,
			pattern:     rule.Pattern,
			category:    rule.Category,
			replacement: rule.Replacement,
		}
		entry, ok := c.entries[key]
		if !ok {
			missedIdx = append(missedIdx, i)
			continue
		}
		if entry.valid && entry.re != nil {
			out = append(out, entry.re)
		}
	}
	c.mu.RUnlock()

	if len(missedIdx) == 0 {
		return out
	}

	// Validate/compile cache misses outside the lock, then populate cache and
	// rebuild output in original rule declaration order.
	type compiledMiss struct {
		key   orgRegexRuleKey
		entry cachedOrgRegexRule
	}
	misses := make([]compiledMiss, 0, len(missedIdx))
	for _, idx := range missedIdx {
		rule := rules[idx]
		key := orgRegexRuleKey{
			id:          rule.ID,
			name:        rule.Name,
			pattern:     rule.Pattern,
			category:    rule.Category,
			replacement: rule.Replacement,
		}
		re, err := policy.ValidateRegexRule(rule)
		misses = append(misses, compiledMiss{
			key: key,
			entry: cachedOrgRegexRule{
				re:    re,
				valid: err == nil && re != nil,
			},
		})
	}

	c.mu.Lock()
	if len(c.entries)+len(misses) > c.maxEntries {
		clear(c.entries)
	}
	for _, m := range misses {
		c.entries[m.key] = m.entry
	}
	out = out[:0]
	for _, rule := range rules {
		if rule.Disabled {
			continue
		}
		key := orgRegexRuleKey{
			id:          rule.ID,
			name:        rule.Name,
			pattern:     rule.Pattern,
			category:    rule.Category,
			replacement: rule.Replacement,
		}
		if entry, ok := c.entries[key]; ok && entry.valid && entry.re != nil {
			out = append(out, entry.re)
		}
	}
	c.mu.Unlock()
	return out
}

// MemberPrivateCorpus holds decrypted private 1:1 context for ONE member inside
// the leak guard evaluation ONLY; it never leaves the guard or appears in responses/logs.
type MemberPrivateCorpus struct {
	MemberAccountID string
	ChatBodies      []string
	Memories        []string
	ConnectorIDs    []string
	ConnectorLabels []string
}

// LeakGuardInput configures one public-channel anti-leak evaluation.
type LeakGuardInput struct {
	CandidateBody      string
	Mode               string
	RoomContextBodies  []string
	ApprovedSharedText []string
	PrivateCorpora     []MemberPrivateCorpus
	OrgRegexRules      []policy.RegexRule
}

type candidateIndex struct {
	candidateLower  string
	runeCount       int
	hasCJK          bool
	interiorBigrams map[[2]string]struct{}
	altAsSpace      *candidateIndex
	compactLower    string
	rawCandidate    string
}

func buildCandidateIndex(candidateLower string) candidateIndex {
	idx := candidateIndex{
		candidateLower: candidateLower,
		runeCount:      utf8.RuneCountInString(candidateLower),
		hasCJK:         hasCJK(candidateLower),
	}
	if candidateLower == "" {
		return idx
	}
	words := splitSingleSpace(candidateLower, nil)
	if len(words) >= 4 {
		// Any 4-word shingle (w0 w1 w2 w3) that is a substring of candidateLower
		// must have its two interior words (w1, w2) appear as exact adjacent
		// space-delimited tokens at positions [j, j+1] with 1 <= j <= len(words)-3.
		bigrams := make(map[[2]string]struct{}, len(words)-3)
		for j := 1; j <= len(words)-3; j++ {
			bigrams[[2]string{words[j], words[j+1]}] = struct{}{}
		}
		idx.interiorBigrams = bigrams
	}
	return idx
}

func buildCandidateIndexForGuard(rawCandidate string) (candidateIndex, string, bool) {
	decoded, decodedChanged := decodeSpaceAndFormatHTMLEntities(rawCandidate)
	hasFormat := containsInvisibleFormatChar(decoded)
	primaryLower := strings.ToLower(collapseSpaces(decoded))
	idx := buildCandidateIndex(primaryLower)
	idx.rawCandidate = rawCandidate
	if hasFormat {
		asSpaceLower := strings.ToLower(collapseSpacesCfAsSpace(decoded))
		if asSpaceLower != primaryLower {
			asSpaceIdx := buildCandidateIndex(asSpaceLower)
			idx.altAsSpace = &asSpaceIdx
		}
		idx.compactLower = stripASCIIWhitespace(primaryLower)
	}
	return idx, decoded, hasFormat || decodedChanged
}

func (idx *candidateIndex) maxRuneCount() int {
	n := idx.runeCount
	if idx.altAsSpace != nil && idx.altAsSpace.runeCount > n {
		n = idx.altAsSpace.runeCount
	}
	return n
}

func (idx *candidateIndex) hasInteriorBigram(w1, w2 string) bool {
	pair := [2]string{w1, w2}
	if _, hit := idx.interiorBigrams[pair]; hit {
		return true
	}
	if idx.altAsSpace != nil {
		if _, hit := idx.altAsSpace.interiorBigrams[pair]; hit {
			return true
		}
	}
	if idx.compactLower != "" && strings.Contains(idx.compactLower, w1+w2) {
		return true
	}
	return false
}

func (idx *candidateIndex) canHaveShingles() bool {
	return len(idx.interiorBigrams) > 0 ||
		(idx.altAsSpace != nil && len(idx.altAsSpace.interiorBigrams) > 0) ||
		idx.compactLower != ""
}

func (idx *candidateIndex) containsKey(norm, key string) bool {
	if key == "" {
		return false
	}
	if len(key) <= len(idx.candidateLower) && strings.Contains(idx.candidateLower, key) {
		return true
	}
	if idx.altAsSpace != nil && len(key) <= len(idx.altAsSpace.candidateLower) && strings.Contains(idx.altAsSpace.candidateLower, key) {
		return true
	}
	if idx.compactLower != "" {
		compactKey := stripASCIIWhitespace(key)
		if compactKey != "" && len(compactKey) <= len(idx.compactLower) && strings.Contains(idx.compactLower, compactKey) {
			return hasCaseInsensitiveMatch(idx.rawCandidate, norm)
		}
	}
	return false
}

func buildExemptedBaseline(roomContextBodies, approvedSharedText []string) string {
	total := len(roomContextBodies) + len(approvedSharedText)
	if total == 0 {
		return ""
	}
	size := total
	for _, s := range roomContextBodies {
		size += len(s)
	}
	for _, s := range approvedSharedText {
		size += len(s)
	}
	var b strings.Builder
	b.Grow(size)
	first := true
	for _, s := range roomContextBodies {
		if !first {
			b.WriteByte('\n')
		}
		b.WriteString(s)
		first = false
	}
	for _, s := range approvedSharedText {
		if !first {
			b.WriteByte('\n')
		}
		b.WriteString(s)
		first = false
	}
	return strings.ToLower(collapseSpaces(b.String()))
}

// EvaluatePublicChannelLeak runs deterministic multi-layer anti-leak checks on
// candidateBody before a Team Bot can speak in a multi-user Room/channel.
// Private member snippets and identities are NEVER echoed in the result.
func EvaluatePublicChannelLeak(in LeakGuardInput) PublicChannelCheckResult {
	return evaluatePublicChannelLeak(in, true)
}

func evaluatePublicChannelLeak(in LeakGuardInput, verifyRedaction bool) PublicChannelCheckResult {
	candidate := in.CandidateBody
	if strings.TrimSpace(candidate) == "" {
		return PublicChannelCheckResult{Allowed: true, Action: LeakActionAllowed, SanitizedBody: candidate, DetectorKinds: []string{}}
	}

	mode := in.Mode
	if mode != LeakGuardRedactAndAudit {
		mode = LeakGuardStrictBlock
	}
	needSanitized := mode == LeakGuardRedactAndAudit

	// Build normalized public/shared baseline so facts already present in the
	// public room or officially approved shared team knowledge are exempted.
	exemptedBaseline := buildExemptedBaseline(in.RoomContextBodies, in.ApprovedSharedText)
	candIdx, decodedCandidate, hasFormatOrEntity := buildCandidateIndexForGuard(candidate)
	sanitized := candidate

	detectors := make(map[string]bool, 4)
	protectedMembers := make(map[string]bool, 4)
	matchCount := 0

	// 1. Built-in credential / secret detection + Enterprise DLP RE2 regex rules.
	var cfViews []string
	if hasFormatOrEntity {
		cfStripped := stripInvisibleFormatChars(decodedCandidate)
		cfAsSpace := replaceInvisibleFormatCharsWithSpace(decodedCandidate)
		if cfStripped != candidate {
			cfViews = append(cfViews, cfStripped)
		}
		if cfAsSpace != candidate && cfAsSpace != cfStripped {
			cfViews = append(cfViews, cfAsSpace)
		}
	}
	checkRegexPattern := func(pat *regexp.Regexp, countAll bool) {
		rawMatched := false
		if countAll {
			locs := pat.FindAllStringIndex(candidate, -1)
			if len(locs) > 0 {
				rawMatched = true
				detectors["secret_or_dlp"] = true
				matchCount += len(locs)
				if needSanitized {
					sanitized = pat.ReplaceAllString(sanitized, redactedPlaceholder)
				}
			}
		} else if pat.MatchString(candidate) {
			rawMatched = true
			detectors["secret_or_dlp"] = true
			matchCount++
			if needSanitized {
				sanitized = pat.ReplaceAllString(sanitized, redactedPlaceholder)
			}
		}
		if !hasFormatOrEntity {
			return
		}
		if rawMatched && !needSanitized {
			return
		}
		views := cfViews
		if rawMatched && needSanitized {
			// Re-derive normalized views from already-redacted sanitized text so
			// we only catch remaining Cf/entity-obfuscated occurrences.
			decSan, _ := decodeSpaceAndFormatHTMLEntities(sanitized)
			v1 := stripInvisibleFormatChars(decSan)
			v2 := replaceInvisibleFormatCharsWithSpace(decSan)
			views = views[:0]
			if v1 != sanitized {
				views = append(views, v1)
			}
			if v2 != sanitized && v2 != v1 {
				views = append(views, v2)
			}
		}
		seenHits := false
		for _, view := range views {
			hits := pat.FindAllString(view, -1)
			if len(hits) == 0 {
				continue
			}
			if !seenHits {
				detectors["secret_or_dlp"] = true
				if countAll {
					matchCount += len(hits)
				} else {
					matchCount++
				}
				seenHits = true
			}
			if needSanitized {
				for _, hit := range hits {
					sanitized = replaceCaseInsensitive(sanitized, hit, redactedPlaceholder)
				}
			}
		}
	}
	for _, pat := range secretDetectorPatterns {
		checkRegexPattern(pat, true)
	}
	var stackRules [16]*regexp.Regexp
	compiledOrgRules := defaultOrgRegexCache.compileRules(in.OrgRegexRules, stackRules[:0])
	for _, compiled := range compiledOrgRules {
		checkRegexPattern(compiled, false)
	}

	// Reusable scratch buffers across all member corpora to avoid per-clause churn.
	var scratch privateMatchScratch

	// 2. Per-member private 1:1 chats, personal preference memories, and personal connectors.
	for _, corpus := range in.PrivateCorpora {
		memberMatched := false

		// 2a. Personal authorized connector IDs and labels must never appear in public utterances.
		checkConnectorToken := func(raw string, minRunes int) {
			c := collapseSpaces(raw)
			if utf8.RuneCountInString(c) < minRunes {
				return
			}
			cl := strings.ToLower(c)
			if !candIdx.containsKey(c, cl) {
				return
			}
			if exemptedBaseline != "" && strings.Contains(exemptedBaseline, cl) {
				return
			}
			detectors["private_connector_leak"] = true
			memberMatched = true
			matchCount++
			if needSanitized {
				sanitized = replaceCaseInsensitive(sanitized, c, redactedPlaceholder)
			}
		}
		for _, connID := range corpus.ConnectorIDs {
			checkConnectorToken(connID, minIdentifierLen)
		}
		for _, connLabel := range corpus.ConnectorLabels {
			checkConnectorToken(connLabel, minConnectorLabelLen)
		}

		// 2b. Private preference memories (high sensitivity: check clauses, identifiers, and 4-word shingles).
		if n, updated := matchPrivateTexts(candIdx, sanitized, exemptedBaseline, corpus.Memories, true, needSanitized, &scratch); n > 0 {
			detectors["private_memory_overlap"] = true
			memberMatched = true
			matchCount += n
			sanitized = updated
		}

		// 2c. Private 1:1 chat history.
		if n, updated := matchPrivateTexts(candIdx, sanitized, exemptedBaseline, corpus.ChatBodies, false, needSanitized, &scratch); n > 0 {
			detectors["private_chat_overlap"] = true
			memberMatched = true
			matchCount += n
			sanitized = updated
		}

		if memberMatched {
			protectedMembers[corpus.MemberAccountID] = true
		}
	}

	if matchCount == 0 {
		return PublicChannelCheckResult{
			Allowed:       true,
			Action:        LeakActionAllowed,
			SanitizedBody: candidate,
			DetectorKinds: []string{},
		}
	}

	kinds := make([]string, 0, len(detectors))
	for k := range detectors {
		kinds = append(kinds, k)
	}
	slices.Sort(kinds)

	if mode == LeakGuardRedactAndAudit {
		if verifyRedaction && !redactedBodyCleared(in, sanitized) {
			return PublicChannelCheckResult{
				Allowed:              false,
				Action:               LeakActionBlocked,
				SanitizedBody:        "",
				DetectorKinds:        kinds,
				MatchCount:           matchCount,
				ProtectedMemberCount: len(protectedMembers),
				Guidance:             "Blocked by Public-Channel Anti-Leak Guard: matched private context could not be safely redacted. Rephrase using only shared team knowledge or public Room facts.",
			}
		}
		return PublicChannelCheckResult{
			Allowed:              true,
			Action:               LeakActionRedacted,
			SanitizedBody:        sanitized,
			DetectorKinds:        kinds,
			MatchCount:           matchCount,
			ProtectedMemberCount: len(protectedMembers),
			Guidance:             "Matched private 1:1 context or sensitive patterns were automatically redacted before public-channel delivery.",
		}
	}

	return PublicChannelCheckResult{
		Allowed:              false,
		Action:               LeakActionBlocked,
		SanitizedBody:        "",
		DetectorKinds:        kinds,
		MatchCount:           matchCount,
		ProtectedMemberCount: len(protectedMembers),
		Guidance:             "Blocked by Public-Channel Anti-Leak Guard: candidate message matched isolated 1:1 private context or sensitive credentials. Rephrase using only shared team knowledge or public Room facts.",
	}
}

// PrecheckKnowledgeContribution scans a member's proposed shared workflow contribution
// for accidental secrets or private 1:1 leakage before admin review.
func PrecheckKnowledgeContribution(contentMarkdown string, privateCorpora []MemberPrivateCorpus, orgRegexRules []policy.RegexRule) (bool, []string) {
	res := EvaluatePublicChannelLeak(LeakGuardInput{
		CandidateBody:  contentMarkdown,
		Mode:           LeakGuardStrictBlock,
		PrivateCorpora: privateCorpora,
		OrgRegexRules:  orgRegexRules,
	})
	if res.Allowed {
		return true, []string{}
	}
	warnings := make([]string, 0, len(res.DetectorKinds))
	for _, kind := range res.DetectorKinds {
		switch kind {
		case "secret_or_dlp":
			warnings = append(warnings, "Potential secret or DLP-restricted pattern detected — redact before approval")
		case "private_memory_overlap":
			warnings = append(warnings, "Potential overlap with private personal preference memory — sanitize before publishing")
		case "private_chat_overlap":
			warnings = append(warnings, "Potential overlap with private 1:1 chat history — generalize into reusable steps")
		case "private_connector_leak":
			warnings = append(warnings, "Personal connector identifier detected — replace with enterprise connector reference")
		default:
			warnings = append(warnings, "Potential private context overlap detected ("+kind+")")
		}
	}
	return false, warnings
}

type wordSpan struct {
	start int
	end   int
}

type privateMatchScratch struct {
	wordsLower []string
	wordSpans  []wordSpan
}

func matchPrivateTexts(
	candIdx candidateIndex,
	sanitized, exemptedBaseline string,
	privateTexts []string,
	isMemory bool,
	needSanitized bool,
	scratch *privateMatchScratch,
) (int, string) {
	if len(privateTexts) == 0 {
		return 0, sanitized
	}
	maxCandRunes := candIdx.maxRuneCount()
	canHaveShingles := candIdx.canHaveShingles()
	matches := 0
	var seenSpans map[string]struct{}
	minClause := minPrivateClauseLen
	if isMemory {
		minClause = 10
	}

	recordMatchNormalized := func(norm, key string) bool {
		if key == "" {
			return false
		}
		if seenSpans != nil {
			if _, dup := seenSpans[key]; dup {
				return false
			}
		}
		if !candIdx.containsKey(norm, key) {
			return false
		}
		if exemptedBaseline != "" && strings.Contains(exemptedBaseline, key) {
			return false
		}
		if seenSpans == nil {
			seenSpans = make(map[string]struct{}, 4)
		}
		seenSpans[key] = struct{}{}
		matches++
		if needSanitized {
			sanitized = replaceCaseInsensitive(sanitized, norm, redactedPlaceholder)
		}
		return true
	}

	recordMatch := func(span string) bool {
		norm := collapseSpaces(span)
		if norm == "" {
			return false
		}
		return recordMatchNormalized(norm, strings.ToLower(norm))
	}

	for _, text := range privateTexts {
		trimmed := strings.TrimSpace(text)
		if trimmed == "" {
			continue
		}
		// Check distinctive clauses/sentences.
		forEachClause(trimmed, func(rawClause string) {
			clause := collapseSpaces(rawClause)
			if clause == "" {
				return
			}
			clauseHasCJK := hasCJK(clause)
			clauseMin := minClause
			if clauseHasCJK {
				clauseMin = minPrivateCJKClauseLen
			}
			clauseRuneCount := utf8.RuneCountInString(clause)
			var clauseLower string
			fullMatched := false
			if clauseRuneCount >= clauseMin && clauseRuneCount <= maxCandRunes {
				clauseLower = strings.ToLower(clause)
				fullMatched = recordMatchNormalized(clause, clauseLower)
			}
			if !fullMatched {
				// Check 4-word sliding shingles using O(1) pre-indexed interior bigrams.
				if canHaveShingles && strings.IndexByte(clause, ' ') >= 0 {
					if clauseLower == "" {
						clauseLower = strings.ToLower(clause)
					}
					wordsLower := splitSingleSpace(clauseLower, scratch.wordsLower[:0])
					scratch.wordsLower = wordsLower
					if len(wordsLower) >= 4 {
						var spans []wordSpan
						for i := 0; i <= len(wordsLower)-4; i++ {
							if !candIdx.hasInteriorBigram(wordsLower[i+1], wordsLower[i+2]) {
								continue
							}
							if spans == nil {
								spans = collectSingleSpaceSpans(clause, scratch.wordSpans[:0])
								scratch.wordSpans = spans
							}
							if i+3 >= len(spans) {
								continue
							}
							shingle := clause[spans[i].start:spans[i+3].end]
							if utf8.RuneCountInString(shingle) >= 14 {
								recordMatchNormalized(shingle, strings.ToLower(shingle))
							}
						}
					}
				}
				// Check maximal CJK sliding spans (>= 6 runes) so verbatim CJK clauses
				// without spaces cannot evade matching inside longer sentences.
				if candIdx.hasCJK && clauseHasCJK && clauseRuneCount > cjkShingleLen {
					clauseRunes := []rune(clause)
					for i := 0; i <= len(clauseRunes)-cjkShingleLen; {
						win := collapseSpaces(string(clauseRunes[i : i+cjkShingleLen]))
						winLower := strings.ToLower(win)
						if utf8.RuneCountInString(win) >= cjkShingleLen && hasCJK(win) &&
							candIdx.containsKey(win, winLower) &&
							(exemptedBaseline == "" || !strings.Contains(exemptedBaseline, winLower)) {
							end := i + cjkShingleLen
							for end < len(clauseRunes) {
								extNorm := collapseSpaces(string(clauseRunes[i : end+1]))
								ext := strings.ToLower(extNorm)
								if !candIdx.containsKey(extNorm, ext) || (exemptedBaseline != "" && strings.Contains(exemptedBaseline, ext)) {
									break
								}
								end++
							}
							recordMatch(string(clauseRunes[i:end]))
							i = end
							continue
						}
						i++
					}
				}
			}
		})
		// Check distinctive identifiers (emails, ticket/HR IDs, coded tokens, dollar figures).
		if hasDistinctiveIdentifierHint(trimmed) {
			for _, ident := range distinctiveIdentifierPattern.FindAllString(trimmed, -1) {
				if len(ident) >= minIdentifierLen || strings.HasPrefix(ident, "$") {
					recordMatch(ident)
				}
			}
		}
		// For short private preference memory values (e.g., "prefers Friday off"),
		// match exact normalized value when >= 8 runes (or >= 6 runes for CJK).
		if isMemory {
			norm := collapseSpaces(trimmed)
			minMem := 8
			if hasCJK(norm) {
				minMem = minPrivateCJKClauseLen
			}
			if utf8.RuneCountInString(norm) >= minMem {
				recordMatch(norm)
			}
		}
	}
	return matches, sanitized
}

func isClauseSeparator(r rune) bool {
	if r < 0x80 {
		switch r {
		case '\n', '\r', '.', '!', '?', ';', ':', '(', ')', '[', ']':
			return true
		default:
			return false
		}
	}
	switch r {
	case '\u3002', '\uff01', '\uff1f', '\uff1b', '\uff1a', '\uff0c', '\u3001',
		'\uff08', '\uff09', '\u3010', '\u3011', '\u300c', '\u300d', '\u300e',
		'\u300f', '\u300a', '\u300b', '\u201c', '\u201d', '\u2018', '\u2019':
		return true
	default:
		return false
	}
}

func forEachClause(s string, fn func(rawClause string)) {
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < 0x80 {
			if isClauseSeparator(rune(b)) {
				if i > start {
					fn(s[start:i])
				}
				i++
				for i < len(s) && s[i] < 0x80 && isClauseSeparator(rune(s[i])) {
					i++
				}
				start = i
				continue
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if isClauseSeparator(r) {
			if i > start {
				fn(s[start:i])
			}
			i += size
			for i < len(s) {
				nr, nsize := utf8.DecodeRuneInString(s[i:])
				if !isClauseSeparator(nr) {
					break
				}
				i += nsize
			}
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		fn(s[start:])
	}
}

func splitSingleSpace(s string, dst []string) []string {
	out := dst[:0]
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == ' ' {
			if i > start {
				out = append(out, s[start:i])
			}
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, s[start:])
	}
	return out
}

func collectSingleSpaceSpans(s string, dst []wordSpan) []wordSpan {
	out := dst[:0]
	start := 0
	for i := 0; i < len(s); i++ {
		if s[i] == ' ' {
			if i > start {
				out = append(out, wordSpan{start: start, end: i})
			}
			start = i + 1
		}
	}
	if start < len(s) {
		out = append(out, wordSpan{start: start, end: len(s)})
	}
	return out
}

// hasDistinctiveIdentifierHint performs a fast O(n) pre-filter guaranteeing zero
// false negatives against distinctiveIdentifierPattern: every match contains '@',
// '$', [A-Z][_-][0-9]{2}, or [A-Za-z][0-9]{3}.
func hasDistinctiveIdentifierHint(s string) bool {
	n := len(s)
	for i := 0; i < n; i++ {
		c := s[i]
		if c == '@' || c == '$' {
			return true
		}
		if c == '_' || c == '-' {
			if i > 0 && i+2 < n && isASCIIUpper(s[i-1]) && isASCIIDigit(s[i+1]) && isASCIIDigit(s[i+2]) {
				return true
			}
			continue
		}
		if isASCIIDigit(c) {
			if i > 0 && i+2 < n && isASCIILetter(s[i-1]) && isASCIIDigit(s[i+1]) && isASCIIDigit(s[i+2]) {
				return true
			}
		}
	}
	return false
}

func isASCIIUpper(c byte) bool  { return c >= 'A' && c <= 'Z' }
func isASCIILetter(c byte) bool { return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') }
func isASCIIDigit(c byte) bool  { return c >= '0' && c <= '9' }

func hasCJK(s string) bool {
	for i := 0; i < len(s); {
		if s[i] < 0x80 {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) {
			return true
		}
		i += size
	}
	return false
}

const maxHTMLEntityLen = 64

func isInvisibleFormatChar(r rune) bool {
	return unicode.Is(unicode.Cf, r) || r == '\u180e'
}

func containsInvisibleFormatChar(s string) bool {
	for i := 0; i < len(s); {
		if s[i] < 0x80 {
			i++
			continue
		}
		r, sz := utf8.DecodeRuneInString(s[i:])
		if isInvisibleFormatChar(r) {
			return true
		}
		if sz <= 0 {
			sz = 1
		}
		i += sz
	}
	return false
}

func stripInvisibleFormatChars(s string) string {
	if !containsInvisibleFormatChar(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isInvisibleFormatChar(r) {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func replaceInvisibleFormatCharsWithSpace(s string) string {
	if !containsInvisibleFormatChar(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if isInvisibleFormatChar(r) {
			b.WriteByte(' ')
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func stripASCIIWhitespace(s string) string {
	if strings.IndexByte(s, ' ') < 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] == ' ' {
			continue
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// consumeHTMLSpaceOrFormatEntity checks whether s[pos:] starts with an HTML
// character reference (named, decimal, or hexadecimal) whose decoded runes are
// exclusively Unicode whitespace or Unicode Cf invisible format characters.
func consumeHTMLSpaceOrFormatEntity(s string, pos int) (nextPos int, isSpace, isFormat bool) {
	if pos >= len(s) || s[pos] != '&' {
		return pos, false, false
	}
	limit := pos + maxHTMLEntityLen
	if limit > len(s) {
		limit = len(s)
	}
	end := -1
	if pos+1 < limit && s[pos+1] == '#' {
		j := pos + 2
		if j < limit && (s[j] == 'x' || s[j] == 'X') {
			j++
			hexStart := j
			for j < limit && ((s[j] >= '0' && s[j] <= '9') || (s[j] >= 'a' && s[j] <= 'f') || (s[j] >= 'A' && s[j] <= 'F')) {
				j++
			}
			if j > hexStart {
				if j < limit && s[j] == ';' {
					end = j + 1
				} else {
					end = j
				}
			}
		} else {
			decStart := j
			for j < limit && s[j] >= '0' && s[j] <= '9' {
				j++
			}
			if j > decStart {
				if j < limit && s[j] == ';' {
					end = j + 1
				} else {
					end = j
				}
			}
		}
	} else {
		for j := pos + 1; j < limit; j++ {
			c := s[j]
			if c == ';' {
				if j > pos+1 {
					end = j + 1
				}
				break
			}
			if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
				break
			}
		}
	}
	if end <= pos+1 {
		return pos, false, false
	}
	raw := s[pos:end]
	decoded := html.UnescapeString(raw)
	if decoded == raw || decoded == "" {
		return pos, false, false
	}
	for _, r := range decoded {
		if isInvisibleFormatChar(r) {
			isFormat = true
			continue
		}
		if unicode.IsSpace(r) {
			isSpace = true
			continue
		}
		return pos, false, false
	}
	return end, isSpace, isFormat
}

func decodeSpaceAndFormatHTMLEntities(s string) (string, bool) {
	if strings.IndexByte(s, '&') < 0 {
		return s, false
	}
	var b strings.Builder
	changed := false
	written := 0
	for i := 0; i < len(s); {
		if s[i] == '&' {
			if next, isSpace, isFormat := consumeHTMLSpaceOrFormatEntity(s, i); isSpace || isFormat {
				if !changed {
					b.Grow(len(s))
					changed = true
				}
				b.WriteString(s[written:i])
				b.WriteString(html.UnescapeString(s[i:next]))
				written = next
				i = next
				continue
			}
		}
		i++
	}
	if !changed {
		return s, false
	}
	b.WriteString(s[written:])
	return b.String(), true
}

func decodeSpaceAndFormatHTMLEntitiesWithMap(s string) (decoded string, origStart []int, origEnd []int, changed bool) {
	if strings.IndexByte(s, '&') < 0 {
		return s, nil, nil, false
	}
	// Quick scan to avoid allocating offset maps when '&' is not a space/format entity.
	hasEntity := false
	for i := 0; i < len(s); i++ {
		if s[i] == '&' {
			if _, isSpace, isFormat := consumeHTMLSpaceOrFormatEntity(s, i); isSpace || isFormat {
				hasEntity = true
				break
			}
		}
	}
	if !hasEntity {
		return s, nil, nil, false
	}
	var b strings.Builder
	b.Grow(len(s))
	origStart = make([]int, 0, len(s))
	origEnd = make([]int, 0, len(s))
	for i := 0; i < len(s); {
		if s[i] == '&' {
			if next, isSpace, isFormat := consumeHTMLSpaceOrFormatEntity(s, i); isSpace || isFormat {
				rep := html.UnescapeString(s[i:next])
				b.WriteString(rep)
				for range len(rep) {
					origStart = append(origStart, i)
					origEnd = append(origEnd, next)
				}
				i = next
				continue
			}
		}
		b.WriteByte(s[i])
		origStart = append(origStart, i)
		origEnd = append(origEnd, i+1)
		i++
	}
	return b.String(), origStart, origEnd, true
}

func collapseSpaces(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	prevSpace := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x80 {
			return collapseSpacesUnicode(s, false)
		}
		if c == ' ' {
			if prevSpace {
				return collapseSpacesUnicode(s, false)
			}
			prevSpace = true
			continue
		}
		if c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v' {
			return collapseSpacesUnicode(s, false)
		}
		prevSpace = false
	}
	return s
}

func collapseSpacesCfAsSpace(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	return collapseSpacesUnicode(s, true)
}

func collapseSpacesUnicode(s string, cfAsSpace bool) string {
	needsRewrite := false
	prevSpace := false
	for _, r := range s {
		if isInvisibleFormatChar(r) {
			needsRewrite = true
			break
		}
		if unicode.IsSpace(r) {
			if r != ' ' || prevSpace {
				needsRewrite = true
				break
			}
			prevSpace = true
			continue
		}
		prevSpace = false
	}
	if !needsRewrite {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	pendingSpace := false
	for _, r := range s {
		if isInvisibleFormatChar(r) {
			if cfAsSpace && b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	return b.String()
}

func isRE2Whitespace(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r'
}

func redactedBodyCleared(in LeakGuardInput, sanitized string) bool {
	verifyIn := in
	verifyIn.Mode = LeakGuardStrictBlock
	verifyIn.CandidateBody = sanitized
	if !evaluatePublicChannelLeak(verifyIn, false).Allowed {
		return false
	}
	if strings.ContainsAny(sanitized, "<&") {
		plainSpaced := html.UnescapeString(guardHTMLTagPattern.ReplaceAllString(sanitized, " "))
		if plainSpaced != sanitized {
			verifyIn.CandidateBody = plainSpaced
			if !evaluatePublicChannelLeak(verifyIn, false).Allowed {
				return false
			}
		}
		plainJoined := html.UnescapeString(guardHTMLTagPattern.ReplaceAllString(sanitized, ""))
		if plainJoined != sanitized && plainJoined != plainSpaced {
			verifyIn.CandidateBody = plainJoined
			if !evaluatePublicChannelLeak(verifyIn, false).Allowed {
				return false
			}
		}
	}
	return true
}

func isSafeLowerString(s string) bool {
	for i := 0; i < len(s); {
		if s[i] < 0x80 {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			return false
		}
		lr := unicode.ToLower(r)
		if utf8.RuneLen(lr) != size {
			return false
		}
		for f := unicode.SimpleFold(r); f != r; f = unicode.SimpleFold(f) {
			if utf8.RuneLen(f) != size || unicode.ToLower(f) != lr {
				return false
			}
		}
		i += size
	}
	return true
}

func isPureASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

func asciiLowerByte(b byte) byte {
	if b >= 'A' && b <= 'Z' {
		return b + ('a' - 'A')
	}
	return b
}

func hasPrefixFoldASCII(s, lowerPart string) bool {
	if len(s) < len(lowerPart) {
		return false
	}
	for i := 0; i < len(lowerPart); i++ {
		if asciiLowerByte(s[i]) != lowerPart[i] {
			return false
		}
	}
	return true
}

func indexFoldASCII(s, lowerPart string) int {
	n := len(lowerPart)
	if n == 0 {
		return 0
	}
	if len(s) < n {
		return -1
	}
	first := lowerPart[0]
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		if asciiLowerByte(s[i]) != first {
			continue
		}
		if hasPrefixFoldASCII(s[i:i+n], lowerPart) {
			return i
		}
	}
	return -1
}

func skipInvisibleFormatRunesAndEntities(s string, pos int) int {
	for pos < len(s) {
		b := s[pos]
		if b == '&' {
			if next, isSpace, isFormat := consumeHTMLSpaceOrFormatEntity(s, pos); isFormat && !isSpace {
				pos = next
				continue
			}
			break
		}
		if b < 0x80 {
			break
		}
		r, sz := utf8.DecodeRuneInString(s[pos:])
		if sz <= 0 || !isInvisibleFormatChar(r) {
			break
		}
		pos += sz
	}
	return pos
}

func matchFoldPartUTF8(s, lowerPart string) (int, bool) {
	hi := 0
	for pi := 0; pi < len(lowerPart); {
		if pi > 0 {
			hi = skipInvisibleFormatRunesAndEntities(s, hi)
		}
		if hi >= len(s) {
			return 0, false
		}
		pb := lowerPart[pi]
		hb := s[hi]
		if pb < 0x80 && hb < 0x80 {
			if asciiLowerByte(hb) != pb {
				return 0, false
			}
			hi++
			pi++
			continue
		}
		pr, pSize := utf8.DecodeRuneInString(lowerPart[pi:])
		hr, hSize := utf8.DecodeRuneInString(s[hi:])
		if unicode.ToLower(hr) != pr {
			return 0, false
		}
		hi += hSize
		pi += pSize
	}
	return hi, true
}

func indexFoldUTF8(s, lowerPart string) (int, int, bool) {
	if lowerPart == "" {
		return 0, 0, true
	}
	firstRune, _ := utf8.DecodeRuneInString(lowerPart)
	for i := 0; i < len(s); {
		hb := s[i]
		if hb < 0x80 {
			if firstRune < 0x80 && rune(asciiLowerByte(hb)) == firstRune {
				if mLen, ok := matchFoldPartUTF8(s[i:], lowerPart); ok {
					return i, mLen, true
				}
			}
			i++
			continue
		}
		hr, hSize := utf8.DecodeRuneInString(s[i:])
		if unicode.ToLower(hr) == firstRune {
			if mLen, ok := matchFoldPartUTF8(s[i:], lowerPart); ok {
				return i, mLen, true
			}
		}
		i += hSize
	}
	return -1, 0, false
}

func hasCaseInsensitiveMatch(haystack, needle string) bool {
	return replaceCaseInsensitive(haystack, needle, "\x00__LINGER_MATCH__") != haystack
}

func replaceCaseInsensitive(haystack, needle, replacement string) string {
	n := collapseSpaces(needle)
	if n == "" || haystack == "" {
		return haystack
	}
	asciiMode := strings.IndexByte(haystack, '&') < 0 && isPureASCII(haystack) && isPureASCII(n)
	if !asciiMode && (!isSafeLowerString(haystack) || !isSafeLowerString(n)) {
		return replaceCaseInsensitiveRegexFallback(haystack, n, replacement)
	}

	needleLower := strings.ToLower(n)
	parts := splitSingleSpace(needleLower, nil)
	if len(parts) == 0 {
		return haystack
	}
	firstPart := parts[0]

	var b strings.Builder
	written := 0
	pos := 0
	for pos < len(haystack) {
		var rel, firstMatchLen int
		if asciiMode {
			rel = indexFoldASCII(haystack[pos:], firstPart)
			if rel < 0 {
				break
			}
			firstMatchLen = len(firstPart)
		} else {
			var found bool
			rel, firstMatchLen, found = indexFoldUTF8(haystack[pos:], firstPart)
			if !found {
				break
			}
		}

		start := pos + rel
		cur := start + firstMatchLen
		matched := true
		for _, part := range parts[1:] {
			wsStart := cur
			if asciiMode {
				for cur < len(haystack) && isRE2Whitespace(haystack[cur]) {
					cur++
				}
			} else {
				for cur < len(haystack) {
					hb := haystack[cur]
					if hb == '&' {
						if next, isSpace, isFormat := consumeHTMLSpaceOrFormatEntity(haystack, cur); isSpace || isFormat {
							cur = next
							continue
						}
						break
					}
					if hb < 0x80 {
						if !isRE2Whitespace(hb) {
							break
						}
						cur++
						continue
					}
					r, sz := utf8.DecodeRuneInString(haystack[cur:])
					if sz <= 0 || (!unicode.IsSpace(r) && !isInvisibleFormatChar(r)) {
						break
					}
					cur += sz
				}
			}
			if cur == wsStart {
				matched = false
				break
			}
			if asciiMode {
				if !hasPrefixFoldASCII(haystack[cur:], part) {
					matched = false
					break
				}
				cur += len(part)
			} else {
				mLen, ok := matchFoldPartUTF8(haystack[cur:], part)
				if !ok {
					matched = false
					break
				}
				cur += mLen
			}
		}
		if matched {
			if b.Len() == 0 {
				b.Grow(len(haystack) + len(replacement))
			}
			b.WriteString(haystack[written:start])
			b.WriteString(replacement)
			written = cur
			pos = cur
			continue
		}
		// Advance past the first rune of this partial match directly on haystack.
		_, sz := utf8.DecodeRuneInString(haystack[start:])
		if sz <= 0 {
			sz = 1
		}
		pos = start + sz
	}

	if written == 0 {
		return haystack
	}
	b.WriteString(haystack[written:])
	return b.String()
}

func quoteWordWithFormatInfix(word string) string {
	var b strings.Builder
	first := true
	for _, r := range word {
		if !first {
			b.WriteString(`[\p{Cf}\x{180e}]*`)
		}
		b.WriteString(regexp.QuoteMeta(string(r)))
		first = false
	}
	return b.String()
}

func replaceCaseInsensitiveRegexFallback(haystack, collapsedNeedle, replacement string) string {
	parts := strings.Split(collapsedNeedle, " ")
	quoted := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			quoted = append(quoted, quoteWordWithFormatInfix(part))
		}
	}
	if len(quoted) == 0 {
		return haystack
	}
	pat, err := regexp.Compile(`(?i)` + strings.Join(quoted, `[\s\v\x{0085}\p{Z}\p{Cf}\x{180e}]+`))
	if err != nil {
		return haystack
	}
	decoded, origStart, origEnd, mapped := decodeSpaceAndFormatHTMLEntitiesWithMap(haystack)
	if !mapped {
		return pat.ReplaceAllString(haystack, replacement)
	}
	locs := pat.FindAllStringIndex(decoded, -1)
	if len(locs) == 0 {
		return haystack
	}
	var b strings.Builder
	b.Grow(len(haystack) + len(locs)*len(replacement))
	written := 0
	for _, loc := range locs {
		if loc[0] >= loc[1] || loc[0] < 0 || loc[1] > len(origStart) {
			continue
		}
		oStart := origStart[loc[0]]
		oEnd := origEnd[loc[1]-1]
		if oStart < written || oEnd > len(haystack) {
			continue
		}
		b.WriteString(haystack[written:oStart])
		b.WriteString(replacement)
		written = oEnd
	}
	if written == 0 {
		return haystack
	}
	b.WriteString(haystack[written:])
	return b.String()
}
