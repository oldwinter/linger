package teambot

import (
	"regexp"
	"slices"
	"strings"
	"unicode"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/policy"
)

const (
	redactedPlaceholder = "[REDACTED_PRIVATE_CONTEXT]"
	minPrivateClauseLen = 14
	minIdentifierLen    = 6
)

var (
	secretDetectorPatterns = []*regexp.Regexp{
		regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----`),
		regexp.MustCompile(`\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|lxpool_[A-Za-z0-9_-]{12,})\b`),
		regexp.MustCompile(`(?i)\b(?:api_key|secret_key|private_key|access_token|password|ssn|tax_id)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}["']?`),
	}
	distinctiveIdentifierPattern = regexp.MustCompile(`[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\b[A-Z]{2,}[_-][0-9]{2,}[A-Za-z0-9_-]*\b|\b[A-Za-z]+[0-9]{3,}[A-Za-z0-9_-]*\b|\$[0-9]{2,}(?:,[0-9]{3})*(?:\.[0-9]+)?\b`)
	clauseSplitter               = regexp.MustCompile(`[\n\r.!?;:]+`)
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
	exemptedBaseline := strings.ToLower(strings.Join(append(slices.Clone(in.RoomContextBodies), in.ApprovedSharedText...), "\n"))
	candidateLower := strings.ToLower(candidate)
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

		// 2a. Personal authorized connector IDs/labels must never appear in public utterances.
		for _, connID := range corpus.ConnectorIDs {
			c := strings.TrimSpace(connID)
			if len(c) < minIdentifierLen {
				continue
			}
			cl := strings.ToLower(c)
			if strings.Contains(exemptedBaseline, cl) {
				continue
			}
			if strings.Contains(candidateLower, cl) {
				detectors["private_connector_leak"] = true
				memberMatched = true
				matchCount++
				sanitized = replaceCaseInsensitive(sanitized, c, redactedPlaceholder)
			}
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

	recordMatch := func(span string) {
		key := strings.ToLower(strings.TrimSpace(span))
		if key == "" || seenSpans[key] || strings.Contains(exemptedBaseline, key) {
			return
		}
		if strings.Contains(candidateLower, key) {
			seenSpans[key] = true
			matches++
			sanitized = replaceCaseInsensitive(sanitized, span, redactedPlaceholder)
		}
	}

	for _, text := range privateTexts {
		trimmed := strings.TrimSpace(text)
		if trimmed == "" {
			continue
		}
		// Check distinctive clauses/sentences.
		for _, rawClause := range clauseSplitter.Split(trimmed, -1) {
			clause := collapseSpaces(rawClause)
			if len([]rune(clause)) >= minClause {
				recordMatch(clause)
			}
			// Check 4-word sliding shingles for partial sentence reuse.
			words := strings.Fields(clause)
			if len(words) >= 4 {
				for i := 0; i <= len(words)-4; i++ {
					shingle := strings.Join(words[i:i+4], " ")
					if len([]rune(shingle)) >= 14 {
						recordMatch(shingle)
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
		// match exact normalized value when >= 8 runes.
		if isMemory {
			norm := collapseSpaces(trimmed)
			if len([]rune(norm)) >= 8 {
				recordMatch(norm)
			}
		}
	}
	return matches, sanitized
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
	n := strings.TrimSpace(needle)
	if n == "" {
		return haystack
	}
	pat, err := regexp.Compile("(?i)" + regexp.QuoteMeta(n))
	if err != nil {
		return haystack
	}
	return pat.ReplaceAllString(haystack, replacement)
}
