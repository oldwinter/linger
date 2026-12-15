package teambot

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

const (
	redactedPlaceholder    = "[REDACTED_PRIVATE_CONTEXT]"
	minPrivateClauseLen    = 14
	minPrivateCJKClauseLen = 6
	cjkShingleLen          = 6
	minIdentifierLen       = 6
	minConnectorLabelLen   = 4
)

var (
	secretDetectorPatterns = []*regexp.Regexp{
		regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----`),
		regexp.MustCompile(`\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|lxpool_[A-Za-z0-9_-]{12,})\b`),
		regexp.MustCompile(`(?i)\b(?:api_key|secret_key|private_key|access_token|password|ssn|tax_id)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}["']?`),
	}
	distinctiveIdentifierPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b[A-Z]{2,}[_-][0-9]{2,}[A-Za-z0-9_-]*\b|\b[A-Za-z]+[0-9]{3,}[A-Za-z0-9_-]*\b|\$[0-9]{2,}(?:,[0-9]{3})*(?:\.[0-9]+)?\b`)
	clauseSplitter               = regexp.MustCompile("[\n\r.!?;:\u3002\uff01\uff1f\uff1b\uff1a\uff0c\u3001\uff08\uff09()\u3010\u3011\\[\\]\u300c\u300d\u300e\u300f\u300a\u300b\u201c\u201d\u2018\u2019]+")
)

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

// EvaluatePublicChannelLeak runs deterministic multi-layer anti-leak checks on
// candidateBody before a Team Bot can speak in a multi-user Room/channel.
// Private member snippets and identities are NEVER echoed in the result.
func EvaluatePublicChannelLeak(in LeakGuardInput) PublicChannelCheckResult {
	candidate := in.CandidateBody
	if strings.TrimSpace(candidate) == "" {
		return PublicChannelCheckResult{Allowed: true, Action: LeakActionAllowed, SanitizedBody: candidate, DetectorKinds: []string{}}
	}

	mode := in.Mode
	if mode != LeakGuardRedactAndAudit {
		mode = LeakGuardStrictBlock
	}

	// Build normalized public/shared baseline so facts already present in the
	// public room or officially approved shared team knowledge are exempted.
	exemptedBaseline := strings.ToLower(collapseSpaces(strings.Join(append(slices.Clone(in.RoomContextBodies), in.ApprovedSharedText...), "\n")))
	candidateLower := strings.ToLower(collapseSpaces(candidate))
	sanitized := candidate

	detectors := map[string]bool{}
	protectedMembers := map[string]bool{}
	matchCount := 0

	// 1. Built-in credential / secret detection + Enterprise DLP RE2 regex rules.
	for _, pat := range secretDetectorPatterns {
		locs := pat.FindAllString(candidate, -1)
		if len(locs) > 0 {
			detectors["secret_or_dlp"] = true
			matchCount += len(locs)
			sanitized = pat.ReplaceAllString(sanitized, redactedPlaceholder)
		}
	}
	for _, rule := range in.OrgRegexRules {
		if rule.Disabled {
			continue
		}
		compiled, err := policy.ValidateRegexRule(rule)
		if err != nil {
			continue
		}
		if compiled.MatchString(candidate) {
			detectors["secret_or_dlp"] = true
			matchCount++
			sanitized = compiled.ReplaceAllString(sanitized, redactedPlaceholder)
		}
	}

	// 2. Per-member private 1:1 chats, personal preference memories, and personal connectors.
	for _, corpus := range in.PrivateCorpora {
		memberMatched := false

		// 2a. Personal authorized connector IDs and labels must never appear in public utterances.
		checkConnectorToken := func(raw string, minRunes int) {
			c := collapseSpaces(raw)
			if len([]rune(c)) < minRunes {
				return
			}
			cl := strings.ToLower(c)
			if strings.Contains(exemptedBaseline, cl) {
				return
			}
			if strings.Contains(candidateLower, cl) {
				detectors["private_connector_leak"] = true
				memberMatched = true
				matchCount++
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
		if n, updated := matchPrivateTexts(candidate, candidateLower, sanitized, exemptedBaseline, corpus.Memories, true); n > 0 {
			detectors["private_memory_overlap"] = true
			memberMatched = true
			matchCount += n
			sanitized = updated
		}

		// 2c. Private 1:1 chat history.
		if n, updated := matchPrivateTexts(candidate, candidateLower, sanitized, exemptedBaseline, corpus.ChatBodies, false); n > 0 {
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

func matchPrivateTexts(
	candidate, candidateLower, sanitized, exemptedBaseline string,
	privateTexts []string,
	isMemory bool,
) (int, string) {
	matches := 0
	seenSpans := map[string]bool{}
	minClause := minPrivateClauseLen
	if isMemory {
		minClause = 10
	}

	recordMatch := func(span string) bool {
		norm := collapseSpaces(span)
		key := strings.ToLower(norm)
		if key == "" || seenSpans[key] || strings.Contains(exemptedBaseline, key) {
			return false
		}
		if strings.Contains(candidateLower, key) {
			seenSpans[key] = true
			matches++
			sanitized = replaceCaseInsensitive(sanitized, norm, redactedPlaceholder)
			return true
		}
		return false
	}

	for _, text := range privateTexts {
		trimmed := strings.TrimSpace(text)
		if trimmed == "" {
			continue
		}
		// Check distinctive clauses/sentences.
		for _, rawClause := range clauseSplitter.Split(trimmed, -1) {
			clause := collapseSpaces(rawClause)
			clauseRunes := []rune(clause)
			clauseHasCJK := hasCJK(clause)
			clauseMin := minClause
			if clauseHasCJK {
				clauseMin = minPrivateCJKClauseLen
			}
			fullMatched := false
			if len(clauseRunes) >= clauseMin {
				fullMatched = recordMatch(clause)
			}
			if !fullMatched {
				// Check 4-word sliding shingles for partial whitespace-delimited sentence reuse.
				words := strings.Fields(clause)
				if len(words) >= 4 {
					for i := 0; i <= len(words)-4; i++ {
						shingle := strings.Join(words[i:i+4], " ")
						if len([]rune(shingle)) >= 14 {
							recordMatch(shingle)
						}
					}
				}
				// Check maximal CJK sliding spans (>= 6 runes) so verbatim CJK clauses
				// without spaces cannot evade matching inside longer sentences.
				if clauseHasCJK && len(clauseRunes) > cjkShingleLen {
					for i := 0; i <= len(clauseRunes)-cjkShingleLen; {
						win := collapseSpaces(string(clauseRunes[i : i+cjkShingleLen]))
						winLower := strings.ToLower(win)
						if len([]rune(win)) >= cjkShingleLen && hasCJK(win) &&
							strings.Contains(candidateLower, winLower) && !strings.Contains(exemptedBaseline, winLower) {
							end := i + cjkShingleLen
							for end < len(clauseRunes) {
								ext := strings.ToLower(collapseSpaces(string(clauseRunes[i : end+1])))
								if !strings.Contains(candidateLower, ext) || strings.Contains(exemptedBaseline, ext) {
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
		}
		// Check distinctive identifiers (emails, ticket/HR IDs, coded tokens, dollar figures).
		for _, ident := range distinctiveIdentifierPattern.FindAllString(trimmed, -1) {
			if len(ident) >= minIdentifierLen || strings.HasPrefix(ident, "$") {
				recordMatch(ident)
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
			if len([]rune(norm)) >= minMem {
				recordMatch(norm)
			}
		}
	}
	return matches, sanitized
}

func hasCJK(s string) bool {
	for _, r := range s {
		if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) {
			return true
		}
	}
	return false
}

func collapseSpaces(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range strings.TrimSpace(s) {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return b.String()
}

func replaceCaseInsensitive(haystack, needle, replacement string) string {
	n := collapseSpaces(needle)
	if n == "" {
		return haystack
	}
	parts := strings.Split(n, " ")
	quoted := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			quoted = append(quoted, regexp.QuoteMeta(part))
		}
	}
	if len(quoted) == 0 {
		return haystack
	}
	pat, err := regexp.Compile("(?i)" + strings.Join(quoted, `\s+`))
	if err != nil {
		return haystack
	}
	return pat.ReplaceAllString(haystack, replacement)
}
