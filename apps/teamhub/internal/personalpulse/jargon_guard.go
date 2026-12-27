package personalpulse

import (
	"regexp"
	"strings"
)

// bannedJargonPhrases enforces the Style & Grounding Contract across both LLM
// output and offline fallback copy. Chinese terms use ASCII Unicode escapes for
// repository English-only compliance.
var bannedJargonPhrases = []string{
	// Engineering / contract audit / mystical Chinese jargon banlist:
	"\u9a8c\u6536\u6807\u51c6",             // acceptance criteria (audit phrasing)
	"\u5c01\u5b58\u8bc1\u636e",             // seal evidence
	"\u5c01\u5b58\u672c\u5730\u8bc1\u636e", // seal local evidence
	"\u5de5\u4f5c\u9879",                   // work item (Jira jargon)
	"\u95ed\u73af",                         // close the loop
	"\u6c89\u6dc0",                         // sediment/precipitate jargon
	"\u8de8\u6e90\u4e3b\u9898\u5171\u632f", // cross-source topic resonance
	"\u8de8\u6e90\u5171\u632f",             // cross-source resonance
	"\u63d0\u70bc\u672c\u5730\u4fe1\u53f7", // distill local signals
	"\u751f\u6d3b\u70bc\u91d1",             // life alchemy
	"\u6f5c\u6d41",                         // undercurrent
	"\u53cd\u520d",                         // rumination
	"\u9759\u9ed8\u7ebf\u7d22",             // quiet clues
	"\u5951\u5408\u5ea6",                   // fit score %
	"\u7ec8\u5c40\u7ed3\u679c",             // endgame outcome
	"\u6267\u884c\u8fb9\u754c",             // execution boundaries
	"\u62a4\u680f",                         // guardrails
	"\u4e0b\u8fbe\u8f6c\u5411",             // issue steering
	"\u5de1\u68c0",                         // patrol/inspection
	"\u79c1\u4eba\u6848\u5934",             // private desk metaphor
	"\u70b9\u5b50\u6848\u5934",             // ideas desk metaphor
	"\u5df2\u9501\u6807\u51c6",             // locked standard
	"\u5df2\u9501\u5b9a\u6807\u51c6",       // locked standard
	"\u9501\u5b9a\u6807\u51c6",             // lock standard
	"\u8282\u5f8b\u4fe1\u53f7",             // rhythm signal
	// Cross-language engineering/audit leaks:
	"sha-256",
	"sha256:",
	"seal local proof",
	"locked contracts",
	"signal fit",
}

var (
	roboticCountZhRe = regexp.MustCompile(`\x{5f53}\x{524d}\x{6709}\s*\d+\s*\x{4e2a}.*?\x{76ee}\x{6807}`)
	roboticCountEnRe = regexp.MustCompile(`(?i)you have \d+ active goals?,\s*\d+ locked contracts?`)
	shaDigestRe      = regexp.MustCompile(`(?i)\bsha-?256:[a-f0-9]{6,}\b`)
)

// jargonSoftReplacements rewrites isolated engineering terms inside otherwise
// good LLM prose before falling back to deterministic copy.
var jargonSoftReplacements = []struct {
	from string
	to   string
}{
	{"\u5de5\u4f5c\u9879", "\u4efb\u52a1"},                         // work item -> task
	{"\u6267\u884c\u8fb9\u754c", "\u63d0\u9192\u4e0e\u9650\u5236"}, // boundaries -> notes & limits
	{"\u62a4\u680f", "\u9650\u5236"},                               // guardrails -> limits
	{"\u9a8c\u6536\u6807\u51c6", "\u5173\u952e\u6b65\u9aa4"},       // acceptance criteria -> key steps
	{"\u5c01\u5b58\u672c\u5730\u8bc1\u636e", "\u66f4\u65b0\u8fdb\u5ea6"},
	{"\u5c01\u5b58\u8bc1\u636e", "\u66f4\u65b0\u8fdb\u5ea6"},
	{"\u4e0b\u8fbe\u8f6c\u5411", "\u8c03\u6574\u8ba1\u5212"},
	{"\u95ed\u73af", "\u6536\u5c3e"},
	{"\u6c89\u6dc0", "\u6574\u7406"},
	{"\u5de1\u68c0", "\u56de\u987e"},
	{"\u7ec8\u5c40\u7ed3\u679c", "\u60f3\u8fbe\u6210\u7684\u6837\u5b50"},
	{"\u79c1\u4eba\u6848\u5934", "\u4eca\u65e5\u52a8\u6001"},
	{"\u70b9\u5b50\u6848\u5934", "\u70b9\u5b50"},
}

// ContainsBannedJargon reports whether text contains any banned audit,
// engineering, mystical, or robotic-count phrase.
func ContainsBannedJargon(text string) (bool, string) {
	if strings.TrimSpace(text) == "" {
		return false, ""
	}
	lower := strings.ToLower(text)
	for _, phrase := range bannedJargonPhrases {
		if strings.Contains(lower, phrase) {
			return true, phrase
		}
	}
	if roboticCountZhRe.MatchString(text) {
		return true, "robotic_count_zh"
	}
	if roboticCountEnRe.MatchString(text) {
		return true, "robotic_count_en"
	}
	if shaDigestRe.MatchString(text) {
		return true, "sha256_digest"
	}
	return false, ""
}

// EnforceHumanVoice checks text against the anti-jargon guard, applying light
// safe rewrites when possible and falling back cleanly when banned phrases remain.
// Returns (cleanText, wasRewrittenOrRejected).
func EnforceHumanVoice(text, fallback string) (string, bool) {
	cleaned := strings.TrimSpace(text)
	if cleaned == "" {
		return fallback, true
	}
	if bad, _ := ContainsBannedJargon(cleaned); !bad {
		return cleaned, false
	}
	// Strip inline sha256 digests and apply light human-voice replacements.
	rewritten := shaDigestRe.ReplaceAllString(cleaned, "")
	for _, rep := range jargonSoftReplacements {
		rewritten = strings.ReplaceAll(rewritten, rep.from, rep.to)
	}
	rewritten = strings.TrimSpace(rewritten)
	if rewritten != "" {
		if bad, _ := ContainsBannedJargon(rewritten); !bad {
			return rewritten, true
		}
	}
	return fallback, true
}

// ValidateEvidenceIDs enforces strict grounding: every claimed evidence_id must
// exist in validCatalog. Every claimed ID is validated before capping the
// returned deduplicated slice to 8 items so a fabricated ID beyond index 8
// can never pass undetected.
func ValidateEvidenceIDs(claimed []string, validCatalog map[string]EvidenceItem) ([]EvidenceItem, bool) {
	if len(claimed) == 0 || len(validCatalog) == 0 {
		return nil, false
	}
	resolved := make([]EvidenceItem, 0, min(len(claimed), 8))
	seen := make(map[string]struct{}, len(claimed))
	for _, rawID := range claimed {
		id := strings.TrimSpace(rawID)
		if id == "" {
			return nil, false
		}
		ev, ok := validCatalog[id]
		if !ok {
			return nil, false
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		if len(resolved) < 8 {
			resolved = append(resolved, ev)
		}
	}
	return resolved, len(resolved) > 0
}
