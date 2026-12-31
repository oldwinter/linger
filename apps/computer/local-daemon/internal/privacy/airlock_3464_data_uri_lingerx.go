package privacy

import "strings"

// skipRFC2045OWSAndComments3464 advances past horizontal whitespace and
// balanced RFC 2045 (...) comments (supporting nested parens and backslash-
// escaped pairs) up to limit, reporting unclosed comments so Strict callers
// fail closed.
func skipRFC2045OWSAndComments3464(s string, i, limit int) (next int, sawComment, unclosed bool) {
	for i < limit {
		c := s[i]
		if c == ' ' || c == '\t' {
			i++
			continue
		}
		if c != '(' {
			break
		}
		sawComment = true
		depth := 1
		i++
		for i < limit && depth > 0 {
			ch := s[i]
			if ch == '\n' || ch == '\r' {
				return i, true, true
			}
			if ch == '\\' && i+1 < limit {
				i += 2
				continue
			}
			if ch == '(' {
				depth++
			} else if ch == ')' {
				depth--
			}
			i++
		}
		if depth > 0 {
			return i, true, true
		}
	}
	return i, sawComment, false
}

// stripRFC2045Comments3464 strips balanced RFC 2045 (...) comments outside
// double-quoted strings from a data: URI header (zero allocations when no '('
// appears), flagging unclosed comments for Strict fail-closed enforcement.
func stripRFC2045Comments3464(header string) (cleaned string, sawComment, unclosed bool) {
	if strings.IndexByte(header, '(') < 0 {
		return header, false, false
	}
	var b strings.Builder
	b.Grow(len(header))
	inQuote := false
	for i := 0; i < len(header); {
		c := header[i]
		if inQuote {
			b.WriteByte(c)
			if c == '\\' && i+1 < len(header) {
				i++
				b.WriteByte(header[i])
			} else if c == '"' {
				inQuote = false
			}
			i++
			continue
		}
		if c == '"' {
			inQuote = true
			b.WriteByte(c)
			i++
			continue
		}
		if c == '(' {
			sawComment = true
			depth := 1
			i++
			for i < len(header) && depth > 0 {
				ch := header[i]
				if ch == '\\' && i+1 < len(header) {
					i += 2
					continue
				}
				if ch == '(' {
					depth++
				} else if ch == ')' {
					depth--
				}
				i++
			}
			if depth > 0 {
				return b.String(), true, true
			}
			continue
		}
		b.WriteByte(c)
		i++
	}
	return b.String(), sawComment, false
}

// findDataURIHeaderCommaWithOWS3464 extends findDataURIHeaderCommaWithOWS3432
// to balanced RFC 2045 (...) comments (with nested/escaped parens) and locates
// same-line commas after unclosed comments so Strict callers fail closed.
func findDataURIHeaderCommaWithOWS3464(s string, headerStart int) (int, bool) {
	n := len(s)
	limit := min(n, headerStart+maxDataURIHeaderOWSScan3432)
	i := headerStart
	if i >= limit || s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r' {
		return -1, false
	}
	baseEnd := i
	for baseEnd < limit && s[baseEnd] != ';' && s[baseEnd] != ',' && s[baseEnd] != '(' &&
		s[baseEnd] != ' ' && s[baseEnd] != '\t' && s[baseEnd] != '\n' && s[baseEnd] != '\r' {
		baseEnd++
	}
	base := s[i:baseEnd]
	if base != "" && !equalFoldASCII(base, "base64") && !isMediaTypeShape(base) {
		return -1, false
	}

	findSameLineComma := func(from int) (int, bool) {
		for k := from; k < limit; k++ {
			if s[k] == '\n' || s[k] == '\r' {
				return -1, false
			}
			if s[k] == ',' {
				return k, true
			}
		}
		return -1, false
	}

	before := baseEnd
	i, sawComment, unclosed := skipRFC2045OWSAndComments3464(s, before, limit)
	if unclosed {
		return findSameLineComma(before)
	}
	if i >= limit {
		return -1, false
	}
	if s[i] == ',' {
		if sawComment && base != "" && isAuditableTextMediaType(base) &&
			(i+1 >= n || s[i+1] == ' ' || s[i+1] == '\t' || s[i+1] == '\n' || s[i+1] == '\r') {
			return -1, false
		}
		return i, true
	}
	if s[i] != ';' {
		return -1, false
	}
	params := 0
	for i < limit && s[i] == ';' {
		params++
		if params > maxDataURIHeaderParams3432 {
			return -1, false
		}
		i++
		var cmt, unc bool
		before = i
		i, cmt, unc = skipRFC2045OWSAndComments3464(s, before, limit)
		sawComment = sawComment || cmt
		if unc {
			return findSameLineComma(before)
		}
		if i >= limit || s[i] == '\n' || s[i] == '\r' {
			return -1, false
		}
		attrStart := i
		for i < limit && isRFC2045TokenByte(s[i]) {
			i++
		}
		if i == attrStart {
			return -1, false
		}
		attr := s[attrStart:i]
		before = i
		i, cmt, unc = skipRFC2045OWSAndComments3464(s, before, limit)
		sawComment = sawComment || cmt
		if unc {
			return findSameLineComma(before)
		}
		if i < limit && s[i] == '=' {
			i++
			before = i
			i, cmt, unc = skipRFC2045OWSAndComments3464(s, before, limit)
			sawComment = sawComment || cmt
			if unc {
				return findSameLineComma(before)
			}
			if i >= limit || s[i] == '\n' || s[i] == '\r' {
				return -1, false
			}
			if s[i] == '"' {
				i++
				closed := false
				for i < limit && s[i] != '\n' && s[i] != '\r' {
					if s[i] == '\\' && i+1 < limit {
						i += 2
						continue
					}
					if s[i] == '"' {
						i++
						closed = true
						break
					}
					i++
				}
				if !closed {
					return -1, false
				}
			} else {
				valStart := i
				for i < limit && s[i] != ';' && s[i] != ',' && s[i] != '(' &&
					s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r' {
					i++
				}
				if i == valStart {
					return -1, false
				}
			}
		} else if !equalFoldASCII(attr, "base64") {
			return -1, false
		}
		before = i
		i, cmt, unc = skipRFC2045OWSAndComments3464(s, before, limit)
		sawComment = sawComment || cmt
		if unc {
			return findSameLineComma(before)
		}
		if i < limit && s[i] == ',' {
			return i, true
		}
	}
	return -1, false
}

// findDoubleNewlineFast3464 locates the next blank-line separator using SIMD
// strings.Index / strings.IndexByte instead of byte-by-byte TSAN loops.
func findDoubleNewlineFast3464(s string, start int) int {
	n := len(s)
	if start >= n {
		return n
	}
	if strings.IndexByte(s[start:], '\r') < 0 {
		if rel := strings.Index(s[start:], "\n\n"); rel >= 0 {
			return start + rel
		}
		return n
	}
	for i := start; i < n; {
		relLF := strings.IndexByte(s[i:], '\n')
		relCR := strings.IndexByte(s[i:], '\r')
		if relLF < 0 && relCR < 0 {
			return n
		}
		pos := n
		if relLF >= 0 {
			pos = i + relLF
		}
		if relCR >= 0 && i+relCR < pos {
			pos = i + relCR
		}
		if s[pos] == '\n' {
			if pos+1 < n && s[pos+1] == '\n' {
				return pos
			}
			if pos+2 < n && s[pos+1] == '\r' && s[pos+2] == '\n' {
				return pos
			}
		} else {
			if pos+1 < n && s[pos+1] == '\r' {
				return pos
			}
			if pos+3 < n && s[pos+1] == '\n' && s[pos+2] == '\r' && s[pos+3] == '\n' {
				return pos
			}
		}
		i = pos + 1
	}
	return n
}

// scanClosedDelimDataURI3464 stages wrapped data: URI scanning through a 4 KiB
// non-escaping stack buffer while tracking RFC 2045 quoted parameters and
// balanced (), [], {}, and <> nesting depth.
func scanClosedDelimDataURI3464(
	s string,
	start, n int,
	prev, closeDelim byte,
) (end, commaIdx int, seenComma bool, strictWrap byte) {
	commaIdx = -1
	nestedDepth := 0
	inQuote := false
	escaped := false
	trackBracket := prev == '(' || prev == '[' || prev == '{' || prev == '<'

	var buf [4096]byte
	j := start
	for j < n {
		m := copy(buf[:], s[j:n])
		for off := 0; off < m; off++ {
			c := buf[off]
			if isASCIIWhitespace(c) {
				return j + off, commaIdx, seenComma, strictWrap
			}
			if !seenComma {
				if inQuote {
					if escaped {
						escaped = false
					} else if c == '\\' {
						escaped = true
					} else if c == '"' {
						inQuote = false
					}
					continue
				}
				if c == '"' && closeDelim != '"' {
					inQuote = true
					continue
				}
				if c == ',' {
					commaIdx = j + off
					seenComma = true
				}
			}
			if trackBracket {
				if c == prev {
					nestedDepth++
					continue
				}
				if c == closeDelim && nestedDepth > 0 {
					nestedDepth--
					continue
				}
			}
			if c == closeDelim {
				pos := j + off
				if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, pos, seenComma) {
					continue
				}
				if prev == '[' || prev == '{' || prev == '`' || prev == '|' || prev == '^' {
					strictWrap = prev
				}
				return pos, commaIdx, seenComma, strictWrap
			}
		}
		j += m
	}
	return n, commaIdx, seenComma, strictWrap
}

// scanClosedDelimDataURIPayload3464 scans post-comma bytes of a wrapped OWS
// data: URI through a 4 KiB stack buffer with (), [], {}, and <> depth tracking.
func scanClosedDelimDataURIPayload3464(
	s string,
	start, n int,
	prev, closeDelim byte,
	initDepth int,
) (end int, strictWrap byte) {
	nestedDepth := initDepth
	trackBracket := prev == '(' || prev == '[' || prev == '{' || prev == '<'
	var buf [4096]byte
	j := start
	for j < n {
		m := copy(buf[:], s[j:n])
		for off := 0; off < m; off++ {
			c := buf[off]
			if isASCIIWhitespace(c) {
				return j + off, strictWrap
			}
			if trackBracket {
				if c == prev {
					nestedDepth++
					continue
				}
				if c == closeDelim && nestedDepth > 0 {
					nestedDepth--
					continue
				}
			}
			if c == closeDelim {
				pos := j + off
				if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, pos, true) {
					continue
				}
				if prev == '[' || prev == '{' || prev == '`' || prev == '|' || prev == '^' {
					strictWrap = prev
				}
				return pos, strictWrap
			}
		}
		j += m
	}
	return n, strictWrap
}

// scanSpacedDataURIBracketEnd3464 scans a spaced plain data: URI span through
// a 4 KiB stack buffer tracking RFC 2045 header quotes and balanced (), [],
// {}, and <> nesting depth.
func scanSpacedDataURIBracketEnd3464(
	raw string,
	start, commaIdx, spanEnd int,
	openDelim, closeDelim byte,
) int {
	trackBracket := openDelim == '(' || openDelim == '[' || openDelim == '{' || openDelim == '<'
	nestedDepth := 0
	inQuote := false
	escaped := false

	var buf [4096]byte
	k := start
	for k < spanEnd {
		m := copy(buf[:], raw[k:spanEnd])
		if k >= commaIdx && trackBracket {
			for off := 0; off < m; off++ {
				c := buf[off]
				if c == openDelim {
					nestedDepth++
				} else if c == closeDelim {
					if nestedDepth > 0 {
						nestedDepth--
					} else {
						return k + off
					}
				}
			}
			k += m
			continue
		}
		for off := 0; off < m; off++ {
			pos := k + off
			c := buf[off]
			if pos < commaIdx {
				if inQuote {
					if escaped {
						escaped = false
					} else if c == '\\' {
						escaped = true
					} else if c == '"' {
						inQuote = false
					}
					continue
				}
				if c == '"' && closeDelim != '"' {
					inQuote = true
					continue
				}
			}
			if trackBracket {
				if c == openDelim {
					nestedDepth++
					continue
				}
				if c == closeDelim {
					if nestedDepth > 0 {
						nestedDepth--
						continue
					}
					return pos
				}
			} else if c == closeDelim {
				if closeDelim == '\'' && !canCloseSingleQuotedCandidate(raw, pos, pos > commaIdx) {
					continue
				}
				return pos
			}
		}
		k += m
	}
	return spanEnd
}

// scanSanitizeClosedDelimDataURI3464 accelerates findDataURICandidates's
// wrapped scan via a 4 KiB stack buffer while keeping exact RFC 2397 semantics.
func scanSanitizeClosedDelimDataURI3464(s string, start, n int, closeDelim byte) int {
	parenDepth := 0
	seenComma := false
	var buf [4096]byte
	j := start
	for j < n {
		m := copy(buf[:], s[j:n])
		for off := 0; off < m; off++ {
			c := buf[off]
			if isASCIIWhitespace(c) {
				return j + off
			}
			if c == ',' {
				seenComma = true
			}
			if closeDelim == ')' {
				if c == '(' {
					parenDepth++
					continue
				}
				if c == ')' && parenDepth > 0 {
					parenDepth--
					continue
				}
			}
			if c == closeDelim {
				pos := j + off
				if closeDelim == '\'' && !canCloseSingleQuotedCandidate(s, pos, seenComma) {
					continue
				}
				return pos
			}
		}
		j += m
	}
	return n
}
