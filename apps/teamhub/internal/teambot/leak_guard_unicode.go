package teambot

import (
	"html"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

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
