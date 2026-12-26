package localvault

import (
	"strings"
	"unicode"
)

func isCJKScript(r rune) bool {
	return unicode.Is(unicode.Han, r) ||
		unicode.Is(unicode.Hiragana, r) ||
		unicode.Is(unicode.Katakana, r) ||
		unicode.Is(unicode.Hangul, r)
}

func isWordRune(r rune) bool {
	if isCJKScript(r) {
		return false
	}
	return unicode.IsLetter(r) || unicode.IsDigit(r)
}

func isCombiningMark(r rune) bool {
	return unicode.Is(unicode.Mn, r)
}

// TokenizeForIndex converts raw Markdown text into a deterministic FTS5 token
// stream that gives O(log N) exact matching for:
//   - Latin/ASCII words (lowercased),
//   - single-character CJK queries (via 1-grams),
//   - two-character CJK queries (via 2-grams), and
//   - 3+ character CJK phrase queries (via sequential 2-grams so FTS5 phrase
//     queries `"AB BC CD"` match exact contiguous `ABCD` with zero false hits).
func TokenizeForIndex(text string) string {
	if text == "" {
		return ""
	}
	var out strings.Builder
	out.Grow(len(text) * 2)
	writeTok := func(tok string) {
		if tok == "" {
			return
		}
		if out.Len() > 0 {
			out.WriteByte(' ')
		}
		out.WriteString(tok)
	}

	runes := []rune(text)
	n := len(runes)
	i := 0
	for i < n {
		r := runes[i]
		if isCJKScript(r) {
			start := i
			for i < n && isCJKScript(runes[i]) {
				i++
			}
			seg := runes[start:i]
			// Emit unigrams first for 1-char lookups.
			for _, cr := range seg {
				writeTok(string(cr))
			}
			// Emit contiguous bigrams in exact order so FTS5 phrase queries
			// match arbitrary 2+ char CJK strings accurately.
			if len(seg) >= 2 {
				for j := 0; j < len(seg)-1; j++ {
					writeTok(string(seg[j : j+2]))
				}
			}
			continue
		}
		if isWordRune(r) {
			start := i
			i++
			for i < n && (isWordRune(runes[i]) || isCombiningMark(runes[i])) {
				i++
			}
			writeTok(strings.ToLower(string(runes[start:i])))
			continue
		}
		i++
	}
	return out.String()
}

const (
	maxFTSTerms   = 64
	maxQueryRunes = 1024
)

func truncateQueryRunes(s string, limit int) []rune {
	runes := make([]rune, 0, min(len(s), limit))
	for _, r := range s {
		if len(runes) >= limit {
			break
		}
		runes = append(runes, r)
	}
	return runes
}

// BuildFTSQuery translates a user or Agent query into a safe SQLite FTS5 MATCH
// expression compatible with TokenizeForIndex. Never allows raw FTS5 syntax
// injection (quotes, parens, NEAR, column specifiers).
func BuildFTSQuery(query string) string {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		return ""
	}
	var terms []string
	runes := truncateQueryRunes(trimmed, maxQueryRunes)
	n := len(runes)
	budget := maxFTSTerms
	i := 0
	for i < n && budget > 0 {
		r := runes[i]
		if isCJKScript(r) {
			start := i
			for i < n && isCJKScript(runes[i]) {
				i++
			}
			seg := runes[start:i]
			switch len(seg) {
			case 1:
				terms = append(terms, quoteFTSTerm(string(seg[0])))
				budget--
			case 2:
				terms = append(terms, quoteFTSTerm(string(seg)))
				budget--
			default:
				// Adjacent bigrams as an exact FTS5 phrase match, bounded by remaining token budget.
				maxBigrams := min(len(seg)-1, budget)
				if maxBigrams == 1 {
					terms = append(terms, quoteFTSTerm(string(seg[0:2])))
					budget--
				} else {
					bigrams := make([]string, 0, maxBigrams)
					for j := 0; j < maxBigrams; j++ {
						bigrams = append(bigrams, string(seg[j:j+2]))
					}
					terms = append(terms, quoteFTSTerm(strings.Join(bigrams, " ")))
					budget -= maxBigrams
				}
			}
			continue
		}
		if isWordRune(r) {
			start := i
			baseRunes := 1
			i++
			for i < n && (isWordRune(runes[i]) || isCombiningMark(runes[i])) {
				if !isCombiningMark(runes[i]) {
					baseRunes++
				}
				i++
			}
			word := strings.ToLower(string(runes[start:i]))
			if baseRunes >= 3 {
				// Allow prefix matching for Latin words >= 3 base runes (e.g. "arch" -> "architecture").
				terms = append(terms, quoteFTSTerm(word)+"*")
			} else {
				terms = append(terms, quoteFTSTerm(word))
			}
			budget--
			continue
		}
		i++
	}
	if len(terms) == 0 {
		return ""
	}
	return strings.Join(terms, " AND ")
}

func quoteFTSTerm(term string) string {
	escaped := strings.ReplaceAll(term, `"`, `""`)
	return `"` + escaped + `"`
}

// ExtractQueryFragments returns lowercased raw query pieces for snippet windowing.
func ExtractQueryFragments(query string) []string {
	var frags []string
	runes := truncateQueryRunes(strings.TrimSpace(query), maxQueryRunes)
	n := len(runes)
	i := 0
	for i < n && len(frags) < maxFTSTerms {
		r := runes[i]
		if isCJKScript(r) {
			start := i
			for i < n && isCJKScript(runes[i]) {
				i++
			}
			frags = append(frags, string(runes[start:i]))
			continue
		}
		if isWordRune(r) {
			start := i
			i++
			for i < n && (isWordRune(runes[i]) || isCombiningMark(runes[i])) {
				i++
			}
			frags = append(frags, strings.ToLower(string(runes[start:i])))
			continue
		}
		i++
	}
	return frags
}

// BuildCleanSnippet extracts a readable excerpt centered on the first matching
// query fragment without exposing synthetic tokenization spaces.
func BuildCleanSnippet(rawText, query string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = 280
	}
	clean := strings.TrimSpace(rawText)
	if clean == "" {
		return ""
	}
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}
	lowerClean := strings.ToLower(clean)
	frags := ExtractQueryFragments(query)
	bestBytePos := -1
	for _, f := range frags {
		if f == "" {
			continue
		}
		if idx := strings.Index(lowerClean, f); idx >= 0 {
			if bestBytePos < 0 || idx < bestBytePos {
				bestBytePos = idx
			}
		}
	}
	startRune := 0
	if bestBytePos > 0 {
		matchRune := mapLowerByteOffsetToRune(runes, bestBytePos)
		startRune = matchRune - maxRunes/3
		if startRune < 0 {
			startRune = 0
		}
	}
	endRune := startRune + maxRunes
	if endRune > len(runes) {
		endRune = len(runes)
		startRune = endRune - maxRunes
		if startRune < 0 {
			startRune = 0
		}
	}
	snippet := strings.TrimSpace(string(runes[startRune:endRune]))
	if startRune > 0 {
		snippet = "..." + snippet
	}
	if endRune < len(runes) {
		snippet += "..."
	}
	return snippet
}

// mapLowerByteOffsetToRune maps a UTF-8 byte offset inside strings.ToLower(string(runes))
// back to the corresponding rune index in runes, avoiding out-of-bounds panics or
// mid-rune slicing when Unicode case folding changes UTF-8 byte or rune lengths
// (for example U+023A -> U+2C65 or Turkish U+0130 -> 'i' + U+0307).
func mapLowerByteOffsetToRune(runes []rune, lowerByteOffset int) int {
	if lowerByteOffset <= 0 {
		return 0
	}
	lowerBytes := 0
	for idx, r := range runes {
		if lowerBytes >= lowerByteOffset {
			return idx
		}
		lowerBytes += len(strings.ToLower(string(r)))
	}
	return len(runes)
}
