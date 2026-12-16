package teambot

import (
	"html"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/unicode/norm"
)

// Named references have a finite vocabulary. Numeric references can have
// arbitrarily many leading zeros and are scanned through the final digit.
const maxNamedEntityLen = 64

func isInvisibleFormatChar(r rune) bool {
	return unicode.Is(unicode.Cf, r) || r == '\u180e' || unicode.In(r, unicode.Mn, unicode.Me) ||
		r == '\u115f' || r == '\u1160' || r == '\u3164' || r == '\uffa0' || r == '\u2800'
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

// consumeHTMLSpaceOrFormatEntity also recognizes visible references: a
// rendered word can contain a mix of literal letters and encoded letters.
func consumeHTMLSpaceOrFormatEntity(s string, pos int) int {
	i := pos + 1
	if i < len(s) && s[i] == '#' {
		i++
		hex := i < len(s) && (s[i] == 'x' || s[i] == 'X')
		if hex {
			i++
		}
		start := i
		for i < len(s) {
			c := s[i]
			if !isASCIIDigit(c) && !(hex && (c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F')) {
				break
			}
			i++
		}
		if i == start {
			return pos
		}
		if i < len(s) && s[i] == ';' {
			i++
		}
		return i
	}
	for i < len(s) && i-pos < maxNamedEntityLen && (isASCIILetter(s[i]) || isASCIIDigit(s[i])) {
		i++
	}
	if i > pos+1 && i < len(s) && s[i] == ';' {
		return i + 1
	}
	return pos
}

// Fold one code point at a time. Whole-string NFKC could compose an inserted
// combining mark into the preceding letter before the guard can ignore it.
// Use one marker for all ambiguous gaps (word break or intra-word insertion).
const guardGap = '\u200b'

func foldGuardText(s string) string {
	if isPureASCII(s) || !containsInvisibleFormatChar(s) && norm.NFKC.IsNormalString(s) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	writeFoldedGuardText(&b, s)
	return b.String()
}

func writeFoldedGuardText(b *strings.Builder, s string) {
	for i, r := range s {
		if r < utf8.RuneSelf {
			b.WriteByte(byte(r))
		} else if isInvisibleFormatChar(r) {
			b.WriteRune(guardGap)
		} else {
			_, size := utf8.DecodeRuneInString(s[i:])
			b.WriteString(norm.NFKC.String(s[i : i+size]))
		}
	}
}

func decodeSpaceAndFormatHTMLEntities(s string) (string, bool) {
	var b strings.Builder
	written := 0
	for i := 0; i < len(s); i++ {
		if s[i] != '&' {
			continue
		}
		if next := consumeHTMLSpaceOrFormatEntity(s, i); next > i {
			b.WriteString(foldGuardText(s[written:i]))
			b.WriteString(foldGuardText(html.UnescapeString(s[i:next])))
			written = next
			i = next - 1
		}
	}
	if written == 0 {
		folded := foldGuardText(s)
		return folded, folded != s
	}
	b.WriteString(foldGuardText(s[written:]))
	return b.String(), true
}

// Map every folded byte to the entire source rune or character reference.
// Compatibility expansions and multi-rune entities must be redacted atomically.
func decodeSpaceAndFormatHTMLEntitiesWithMap(s string) (decoded string, origStart []int, origEnd []int, changed bool) {
	if strings.IndexByte(s, '&') < 0 && isPureASCII(s) {
		return s, nil, nil, false
	}
	var b strings.Builder
	b.Grow(len(s))
	origStart = make([]int, 0, len(s))
	origEnd = make([]int, 0, len(s))
	for i := 0; i < len(s); {
		_, size := utf8.DecodeRuneInString(s[i:])
		next := i + size
		rep := s[i:next]
		if s[i] == '&' {
			if end := consumeHTMLSpaceOrFormatEntity(s, i); end > i {
				next = end
				rep = html.UnescapeString(s[i:end])
			}
		}
		before := b.Len()
		writeFoldedGuardText(&b, rep)
		for range b.Len() - before {
			origStart = append(origStart, i)
			origEnd = append(origEnd, next)
		}
		i = next
	}
	return b.String(), origStart, origEnd, true
}

func skipInvisibleFormatRunes(s string, pos int) int {
	for pos < len(s) && s[pos] >= utf8.RuneSelf {
		r, sz := utf8.DecodeRuneInString(s[pos:])
		if !isInvisibleFormatChar(r) {
			break
		}
		pos += sz
	}
	return pos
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
