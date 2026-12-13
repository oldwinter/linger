package helpers

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Unicode-escaped bilingual signal matchers keep source files 100% ASCII-clean
// while supporting both English and Simplified Chinese user intents locally.
var (
	ongoingSignalRE = regexp.MustCompile(
		`(?i)(?:\b(?:every|each|daily|weekly|monthly|hourly|remind|reminder|reminders|recurring|regularly|ongoing|schedule|scheduled|check[\s-]?in|every\s+morning|every\s+evening|every\s+week|every\s+day)\b|` +
			`\x{6bcf}\x{5468}|\x{6bcf}\x{6708}|\x{6bcf}\x{5929}|\x{6bcf}\x{65e5}|\x{6bcf}\x{665a}|\x{6bcf}\x{65e9}|\x{6bcf}\x{4e2a}|\x{6bcf}\x{9022}|` +
			`\x{5b9a}\x{671f}|\x{5b9a}\x{65f6}|\x{957f}\x{671f}|\x{6301}\x{7eed}|\x{63d0}\x{9192}|\x{56de}\x{987e}|\x{590d}\x{76d8})`,
	)

	referenceSignalRE = regexp.MustCompile(
		`(?i)(?:\b(?:notes?|handbook|manual|wiki|faq|docs?|documents?|reference|lookup|look\s+up|search|consult|advisor|guide|knowledge|ask\s+anytime|when\s+i\s+ask)\b|` +
			`\x{7b14}\x{8bb0}|\x{624b}\x{518c}|\x{8d44}\x{6599}|\x{67e5}\x{8be2}|\x{67e5}\x{9605}|\x{67e5}\x{627e}|\x{767e}\x{79d1}|\x{95ee}\x{5230}|\x{968f}\x{65f6}\x{95ee}|\x{987e}\x{95ee}|\x{77e5}\x{8bc6}|\x{89e3}\x{7b54}|\x{53c2}\x{8003})`,
	)

	zhLeadPrefixRE = regexp.MustCompile(
		`^(?:\x{8bf7}|\x{60f3}|\x{4ee5}\x{540e}|\x{53ef}\x{4ee5}|\x{4f60}|\x{5e2e}\x{6211}|\x{6211}\x{8981}|\x{5e2e}\x{5fd9}|\x{7ed9}\x{6211}|\x{6211}\x{60f3}|\x{5b89}\x{6392}|\x{4e00}\x{4e0b}|\x{5e2e}|\s)+`,
	)

	enLeadPrefixRE = regexp.MustCompile(
		`(?i)^(?:please\s+|help\s+me\s+|can\s+you\s+|could\s+you\s+|i\s+want\s+to\s+|i\s+need\s+to\s+|i'd\s+like\s+to\s+|remind\s+me\s+to\s+)+`,
	)

	sentenceSplitRE = regexp.MustCompile(`[,\.\!\?;:\n\x{ff0c}\x{3002}\x{ff01}\x{ff1f}\x{3001}\x{ff1b}\x{ff1a}]+`)
)

// GuessKind infers a novice-facing helper kind from a single-sentence intent.
// This is strictly a local suggestion; callers must always allow manual override.
func GuessKind(intent string) Kind {
	trimmed := strings.TrimSpace(intent)
	if trimmed == "" {
		return KindGoal
	}
	if ongoingSignalRE.MatchString(trimmed) {
		return KindOngoing
	}
	if referenceSignalRE.MatchString(trimmed) {
		return KindReference
	}
	return KindGoal
}

// SuggestName derives a short, readable helper name from a one-sentence intent.
func SuggestName(intent string) string {
	trimmed := strings.TrimSpace(intent)
	if trimmed == "" {
		return ""
	}
	cleaned := zhLeadPrefixRE.ReplaceAllString(trimmed, "")
	cleaned = enLeadPrefixRE.ReplaceAllString(cleaned, "")
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		cleaned = trimmed
	}
	parts := sentenceSplitRE.Split(cleaned, 2)
	head := strings.TrimSpace(parts[0])
	if head == "" {
		head = cleaned
	}
	return truncateRunes(head, 18)
}

// MatchExistingHelper finds the closest active (non-archived) helper that could
// absorb intent instead of creating a duplicate helper. Archived helpers are
// strictly excluded.
func MatchExistingHelper(intent string, activeHelpers []Helper) *MatchCandidate {
	trimmed := strings.TrimSpace(intent)
	if trimmed == "" || len(activeHelpers) == 0 {
		return nil
	}
	normIntent := normalizeForMatch(trimmed)
	if normIntent == "" {
		return nil
	}
	intentTokens := extractMatchTokens(normIntent)

	var best *MatchCandidate
	for _, h := range activeHelpers {
		if h.IsArchived() {
			continue
		}
		nameNorm := normalizeForMatch(h.Name)
		if nameNorm == "" {
			continue
		}

		score := 0.0
		reason := ""

		// Direct name match inside intent (strongest signal).
		if utf8.RuneCountInString(nameNorm) >= 2 && strings.Contains(normIntent, nameNorm) {
			score = 1.0
			reason = "name_match"
		} else {
			haystack := normalizeForMatch(strings.Join([]string{h.Name, h.Description, h.Rule}, " "))
			helperTokens := extractMatchTokens(haystack)
			overlap := tokenOverlapScore(intentTokens, helperTokens)
			if overlap >= 0.34 {
				score = overlap
				reason = "topic_overlap"
			}
		}

		if score <= 0 {
			continue
		}
		if best == nil || score > best.Score || (score == best.Score && h.ID < best.HelperID) {
			cand := MatchCandidate{
				HelperID: h.ID,
				Name:     h.Name,
				Kind:     h.Kind,
				Score:    score,
				Reason:   reason,
			}
			best = &cand
		}
	}
	return best
}

// Recommend runs the local one-sentence recommendation flow:
// kind recommendation (respecting manualKind when set), suggested name,
// single follow-up prompt key, and optional active-helper reuse suggestion.
func Recommend(intent string, activeHelpers []Helper, manualKind *Kind) Recommendation {
	kind := GuessKind(intent)
	manual := false
	if manualKind != nil {
		if normalized, ok := NormalizeKind(string(*manualKind)); ok {
			kind = normalized
			manual = true
		}
	}
	return Recommendation{
		RecommendedKind: kind,
		SuggestedName:   SuggestName(intent),
		FollowUpKey:     FollowUpPromptKey(kind),
		ManualOverride:  manual,
		Match:           MatchExistingHelper(intent, activeHelpers),
	}
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

func normalizeForMatch(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(lower))
	lastSpace := false
	for _, r := range lower {
		if unicode.IsLetter(r) || unicode.IsNumber(r) {
			b.WriteRune(r)
			lastSpace = false
		} else if !lastSpace {
			b.WriteByte(' ')
			lastSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

var enStopWords = map[string]bool{
	"the": true, "and": true, "for": true, "with": true, "that": true,
	"this": true, "from": true, "have": true, "help": true, "want": true,
	"need": true, "please": true, "about": true, "into": true, "your": true,
	"just": true, "when": true, "what": true, "make": true,
}

// extractMatchTokens builds normalized word tokens for Latin scripts and
// overlapping 2-rune shingles for CJK/unspaced scripts so matching works
// accurately in both English and Chinese without prose keyword tables.
func extractMatchTokens(norm string) map[string]struct{} {
	out := map[string]struct{}{}
	for _, field := range strings.Fields(norm) {
		runes := []rune(field)
		hasHan := false
		for _, r := range runes {
			if unicode.Is(unicode.Han, r) {
				hasHan = true
				break
			}
		}
		if hasHan {
			if len(runes) >= 2 {
				for i := 0; i < len(runes)-1; i++ {
					shingle := string(runes[i : i+2])
					out[shingle] = struct{}{}
				}
			}
			continue
		}
		if len(field) >= 3 && !enStopWords[field] {
			out[field] = struct{}{}
		}
	}
	return out
}

func tokenOverlapScore(a, b map[string]struct{}) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	common := 0
	for tok := range a {
		if _, ok := b[tok]; ok {
			common++
		}
	}
	if common == 0 {
		return 0
	}
	denom := len(a)
	if len(b) < denom {
		denom = len(b)
	}
	if denom == 0 {
		return 0
	}
	return float64(common) / float64(denom)
}
