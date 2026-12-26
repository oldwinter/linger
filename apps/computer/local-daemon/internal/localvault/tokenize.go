package localvault

import (
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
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
	frags := ExtractQueryFragments(query)
	matchRune := findBestSnippetMatchRune(clean, frags)
	startRune := 0
	if matchRune > 0 {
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

type normByteSpan struct {
	normByteStart int
	origRuneStart int
}

// buildNormSearchIndex normalizes clean into lowercased NFC (or diacritic-stripped
// lowercase when stripMarks is true) along NFC boundary segments, tracking the exact
// original rune index for each segment so matched byte offsets map cleanly back to
// []rune(clean) regardless of NFD/NFC or Unicode case-fold length changes.
func buildNormSearchIndex(clean string, stripMarks bool) (string, []normByteSpan) {
	var b strings.Builder
	b.Grow(len(clean))
	spans := make([]normByteSpan, 0, 32)
	bytePos := 0
	runeIdx := 0
	for bytePos < len(clean) {
		rest := clean[bytePos:]
		next := norm.NFC.NextBoundaryInString(rest, true)
		if next <= 0 {
			_, sz := utf8.DecodeRuneInString(rest)
			if sz <= 0 {
				break
			}
			next = sz
		}
		seg := rest[:next]
		spans = append(spans, normByteSpan{normByteStart: b.Len(), origRuneStart: runeIdx})
		if stripMarks {
			b.WriteString(stripDiacriticsLower(seg))
		} else {
			b.WriteString(strings.ToLower(norm.NFC.String(seg)))
		}
		bytePos += next
		runeIdx += utf8.RuneCountInString(seg)
	}
	return b.String(), spans
}

func stripDiacriticsLower(s string) string {
	decomposed := norm.NFD.String(strings.ToLower(s))
	var out strings.Builder
	out.Grow(len(decomposed))
	for _, r := range decomposed {
		if !isCombiningMark(r) {
			out.WriteRune(r)
		}
	}
	return out.String()
}

func mapNormByteOffsetToRune(spans []normByteSpan, byteOffset int) int {
	if byteOffset <= 0 || len(spans) == 0 {
		return 0
	}
	idx := sort.Search(len(spans), func(i int) bool {
		return spans[i].normByteStart > byteOffset
	})
	if idx == 0 {
		return 0
	}
	return spans[idx-1].origRuneStart
}

func findBestSnippetMatchRune(clean string, frags []string) int {
	if len(frags) == 0 {
		return -1
	}
	nfcLower, nfcSpans := buildNormSearchIndex(clean, false)
	bestByte := -1
	for _, f := range frags {
		nf := strings.ToLower(norm.NFC.String(f))
		if nf == "" {
			continue
		}
		if idx := strings.Index(nfcLower, nf); idx >= 0 {
			if bestByte < 0 || idx < bestByte {
				bestByte = idx
			}
		}
	}
	if bestByte >= 0 {
		return mapNormByteOffsetToRune(nfcSpans, bestByte)
	}
	// Fallback: diacritic-stripped match so ASCII queries (e.g. "resume") also center
	// on accented NFC/NFD notes matching FTS5 remove_diacritics semantics.
	plainLower, plainSpans := buildNormSearchIndex(clean, true)
	for _, f := range frags {
		pf := stripDiacriticsLower(f)
		if pf == "" {
			continue
		}
		if idx := strings.Index(plainLower, pf); idx >= 0 {
			if bestByte < 0 || idx < bestByte {
				bestByte = idx
			}
		}
	}
	if bestByte >= 0 {
		return mapNormByteOffsetToRune(plainSpans, bestByte)
	}
	return -1
}
