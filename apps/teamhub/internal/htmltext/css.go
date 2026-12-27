package htmltext

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

type cssTokenKind uint8

const (
	cssTokenEOF cssTokenKind = iota
	cssTokenSemicolon
	cssTokenColon
	cssTokenBang
	cssTokenIdent
	cssTokenOther
)

type cssToken struct {
	kind  cssTokenKind
	value string
}

// cssScanner tokenizes an inline CSS declaration list per CSS Syntax Level 3,
// tracking comments, strings, escapes, unquoted url(...) tokens, and balanced
// (...), [...], and {...} blocks in linear time without recursion.
type cssScanner struct {
	src string
	pos int
}

func (s *cssScanner) next() cssToken {
	s.skipWhitespaceAndComments()
	if s.pos >= len(s.src) {
		return cssToken{kind: cssTokenEOF}
	}
	ch := s.src[s.pos]
	switch ch {
	case ';':
		s.pos++
		return cssToken{kind: cssTokenSemicolon}
	case ':':
		s.pos++
		return cssToken{kind: cssTokenColon}
	case '!':
		s.pos++
		return cssToken{kind: cssTokenBang}
	case '"', '\'':
		s.skipString()
		return cssToken{kind: cssTokenOther}
	case '(', '[', '{':
		s.pos++
		s.skipBlock(matchingCSSCloser(ch))
		return cssToken{kind: cssTokenOther}
	}
	if s.startsIdent() {
		ident := s.scanIdent()
		if s.pos < len(s.src) && s.src[s.pos] == '(' {
			s.pos++
			s.skipFunctionOrURL(ident)
			return cssToken{kind: cssTokenOther}
		}
		return cssToken{kind: cssTokenIdent, value: ident}
	}
	s.pos++
	return cssToken{kind: cssTokenOther}
}

func (s *cssScanner) skipToSemicolon() {
	for {
		tok := s.next()
		if tok.kind == cssTokenSemicolon || tok.kind == cssTokenEOF {
			return
		}
	}
}

func (s *cssScanner) skipWhitespace() {
	for s.pos < len(s.src) && isCSSSpaceByte(s.src[s.pos]) {
		s.pos++
	}
}

func (s *cssScanner) skipWhitespaceAndComments() {
	for s.pos < len(s.src) {
		if isCSSSpaceByte(s.src[s.pos]) {
			s.pos++
			continue
		}
		if s.pos+1 < len(s.src) && s.src[s.pos] == '/' && s.src[s.pos+1] == '*' {
			s.skipComment()
			continue
		}
		return
	}
}

func (s *cssScanner) skipComment() {
	s.pos += 2
	if end := strings.Index(s.src[s.pos:], "*/"); end >= 0 {
		s.pos += end + 2
		return
	}
	s.pos = len(s.src)
}

func (s *cssScanner) skipString() {
	quote := s.src[s.pos]
	s.pos++
	for s.pos < len(s.src) {
		ch := s.src[s.pos]
		if ch == quote {
			s.pos++
			return
		}
		if isCSSNewlineByte(ch) {
			// Per CSS Syntax Level 3, an unescaped newline ends a bad-string token
			// without consuming the newline itself.
			return
		}
		if ch == '\\' {
			if s.pos+1 >= len(s.src) {
				s.pos++
				return
			}
			next := s.src[s.pos+1]
			if next == '\r' {
				s.pos += 2
				if s.pos < len(s.src) && s.src[s.pos] == '\n' {
					s.pos++
				}
				continue
			}
			if next == '\n' || next == '\f' {
				s.pos += 2
				continue
			}
			_, s.pos = consumeCSSEscape(s.src, s.pos)
			continue
		}
		s.pos++
	}
}

func (s *cssScanner) skipFunctionOrURL(name string) {
	if lowerASCII(name) == "url" {
		s.skipWhitespace()
		if s.pos < len(s.src) && (s.src[s.pos] == '"' || s.src[s.pos] == '\'') {
			s.skipBlock(')')
			return
		}
		s.skipUnquotedURL()
		return
	}
	s.skipBlock(')')
}

func (s *cssScanner) skipUnquotedURL() {
	for s.pos < len(s.src) {
		ch := s.src[s.pos]
		if ch == ')' {
			s.pos++
			return
		}
		if isCSSSpaceByte(ch) {
			s.skipWhitespace()
			if s.pos >= len(s.src) {
				return
			}
			if s.src[s.pos] == ')' {
				s.pos++
				return
			}
			s.skipBadURLRemnants()
			return
		}
		if ch == '"' || ch == '\'' || ch == '(' || isCSSNonPrintableByte(ch) {
			s.pos++
			s.skipBadURLRemnants()
			return
		}
		if ch == '\\' {
			if isValidCSSEscape(s.src, s.pos) {
				_, s.pos = consumeCSSEscape(s.src, s.pos)
				continue
			}
			s.pos++
			s.skipBadURLRemnants()
			return
		}
		s.pos++
	}
}

func (s *cssScanner) skipBadURLRemnants() {
	for s.pos < len(s.src) {
		ch := s.src[s.pos]
		if ch == ')' {
			s.pos++
			return
		}
		if ch == '\\' && isValidCSSEscape(s.src, s.pos) {
			_, s.pos = consumeCSSEscape(s.src, s.pos)
			continue
		}
		s.pos++
	}
}

func (s *cssScanner) skipBlock(initialCloser byte) {
	stack := []byte{initialCloser}
	for len(stack) > 0 && s.pos < len(s.src) {
		if s.pos+1 < len(s.src) && s.src[s.pos] == '/' && s.src[s.pos+1] == '*' {
			s.skipComment()
			continue
		}
		ch := s.src[s.pos]
		switch ch {
		case '"', '\'':
			s.skipString()
		case '(', '[', '{':
			s.pos++
			stack = append(stack, matchingCSSCloser(ch))
		case ')', ']', '}':
			s.pos++
			if stack[len(stack)-1] == ch {
				stack = stack[:len(stack)-1]
			}
		default:
			if s.startsIdent() {
				ident := s.scanIdent()
				if s.pos < len(s.src) && s.src[s.pos] == '(' {
					s.pos++
					if lowerASCII(ident) == "url" {
						s.skipWhitespace()
						if s.pos < len(s.src) && (s.src[s.pos] == '"' || s.src[s.pos] == '\'') {
							stack = append(stack, ')')
						} else {
							s.skipUnquotedURL()
						}
					} else {
						stack = append(stack, ')')
					}
				}
				continue
			}
			s.pos++
		}
	}
}

func (s *cssScanner) startsIdent() bool {
	if s.pos >= len(s.src) {
		return false
	}
	ch := s.src[s.pos]
	if isCSSIdentStartByte(ch) {
		return true
	}
	if ch == '\\' {
		return isValidCSSEscape(s.src, s.pos)
	}
	if ch == '-' {
		if s.pos+1 >= len(s.src) {
			return false
		}
		next := s.src[s.pos+1]
		if isCSSIdentStartByte(next) || next == '-' {
			return true
		}
		if next == '\\' {
			return isValidCSSEscape(s.src, s.pos+1)
		}
	}
	return false
}

func (s *cssScanner) scanIdent() string {
	start := s.pos
	for s.pos < len(s.src) && isCSSIdentByte(s.src[s.pos]) {
		s.pos++
	}
	if s.pos >= len(s.src) || s.src[s.pos] != '\\' || !isValidCSSEscape(s.src, s.pos) {
		return s.src[start:s.pos]
	}

	var b strings.Builder
	b.WriteString(s.src[start:s.pos])
	for s.pos < len(s.src) {
		ch := s.src[s.pos]
		if isCSSIdentByte(ch) {
			b.WriteByte(ch)
			s.pos++
			continue
		}
		if ch == '\\' && isValidCSSEscape(s.src, s.pos) {
			r, next := consumeCSSEscape(s.src, s.pos)
			b.WriteRune(r)
			s.pos = next
			continue
		}
		break
	}
	return b.String()
}

func matchingCSSCloser(open byte) byte {
	switch open {
	case '(':
		return ')'
	case '[':
		return ']'
	default:
		return '}'
	}
}

func isCSSSpaceByte(c byte) bool {
	return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f'
}

func isCSSNewlineByte(c byte) bool {
	return c == '\n' || c == '\r' || c == '\f'
}

func isCSSNonPrintableByte(c byte) bool {
	return c <= 0x08 || c == 0x0B || (c >= 0x0E && c <= 0x1F) || c == 0x7F
}

func isCSSIdentStartByte(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c >= 0x80
}

func isCSSIdentByte(c byte) bool {
	return isCSSIdentStartByte(c) || (c >= '0' && c <= '9') || c == '-'
}

func isValidCSSEscape(src string, pos int) bool {
	if pos >= len(src) || src[pos] != '\\' {
		return false
	}
	if pos+1 >= len(src) {
		return true
	}
	return !isCSSNewlineByte(src[pos+1])
}

func hexDigitValue(c byte) (uint32, bool) {
	switch {
	case c >= '0' && c <= '9':
		return uint32(c - '0'), true
	case c >= 'a' && c <= 'f':
		return uint32(c-'a') + 10, true
	case c >= 'A' && c <= 'F':
		return uint32(c-'A') + 10, true
	default:
		return 0, false
	}
}

// consumeCSSEscape decodes one CSS Syntax Level 3 escape sequence starting at
// src[pos] == '\\' and returns the decoded rune and the next byte offset.
func consumeCSSEscape(src string, pos int) (rune, int) {
	pos++
	if pos >= len(src) {
		return unicode.ReplacementChar, pos
	}
	if d, ok := hexDigitValue(src[pos]); ok {
		cp := d
		pos++
		for digits := 1; digits < 6 && pos < len(src); digits++ {
			next, ok := hexDigitValue(src[pos])
			if !ok {
				break
			}
			cp = cp*16 + next
			pos++
		}
		if pos < len(src) {
			if src[pos] == '\r' {
				pos++
				if pos < len(src) && src[pos] == '\n' {
					pos++
				}
			} else if isCSSSpaceByte(src[pos]) {
				pos++
			}
		}
		if cp == 0 || cp > unicode.MaxRune || (cp >= 0xD800 && cp <= 0xDFFF) {
			return unicode.ReplacementChar, pos
		}
		return rune(cp), pos
	}
	r, size := utf8.DecodeRuneInString(src[pos:])
	if r == 0 {
		r = unicode.ReplacementChar
	}
	return r, pos + size
}
