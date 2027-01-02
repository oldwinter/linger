package localtools

import (
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// decodeQuotedEscapeSequence decodes a double-quoted escape sequence starting
// at s[pos] == '\\' (supporting C/awk/perl escapes: \\, \", \', \/, \n, \r,
// \t, \a, \b, \f, \v, \xHH, \x{HHHH}, octal \NNN, \o{NNN}, \uHHHH, \UHHHHHHHH).
// Returns ok=false on any unrecognized escape so callers fail closed instead of
// misinterpreting obfuscated literals.
func decodeQuotedEscapeSequence(s string, pos int) (decoded string, nextPos int, ok bool) {
	if pos+1 >= len(s) || s[pos] != '\\' {
		return "", pos, false
	}
	esc := s[pos+1]
	switch esc {
	case '\\', '"', '\'', '/':
		return string(esc), pos + 2, true
	case 'n':
		return "\n", pos + 2, true
	case 'r':
		return "\r", pos + 2, true
	case 't':
		return "\t", pos + 2, true
	case 'a':
		return "\a", pos + 2, true
	case 'b':
		return "\b", pos + 2, true
	case 'f':
		return "\f", pos + 2, true
	case 'v':
		return "\v", pos + 2, true
	case 'x':
		i := pos + 2
		if i < len(s) && s[i] == '{' {
			end := strings.IndexByte(s[i+1:], '}')
			if end <= 0 || end > 8 {
				return "", pos, false
			}
			var r rune
			for k := i + 1; k < i+1+end; k++ {
				d, valid := hexNibble(s[k])
				if !valid {
					return "", pos, false
				}
				r = r*16 + rune(d)
			}
			if !utf8.ValidRune(r) {
				return "", pos, false
			}
			return string(r), i + 1 + end + 1, true
		}
		var val byte
		digits := 0
		for digits < 2 && i < len(s) {
			d, valid := hexNibble(s[i])
			if !valid {
				break
			}
			val = val*16 + d
			i++
			digits++
		}
		if digits == 0 {
			return "", pos, false
		}
		return string(val), i, true
	case 'u', 'U':
		want := 4
		if esc == 'U' {
			want = 8
		}
		i := pos + 2
		if i+want > len(s) {
			return "", pos, false
		}
		var r rune
		for k := 0; k < want; k++ {
			d, valid := hexNibble(s[i+k])
			if !valid {
				return "", pos, false
			}
			r = r*16 + rune(d)
		}
		if !utf8.ValidRune(r) {
			return "", pos, false
		}
		return string(r), i + want, true
	case 'o':
		i := pos + 2
		if i >= len(s) || s[i] != '{' {
			return "", pos, false
		}
		end := strings.IndexByte(s[i+1:], '}')
		if end <= 0 || end > 6 {
			return "", pos, false
		}
		var r rune
		for k := i + 1; k < i+1+end; k++ {
			if s[k] < '0' || s[k] > '7' {
				return "", pos, false
			}
			r = r*8 + rune(s[k]-'0')
		}
		if !utf8.ValidRune(r) {
			return "", pos, false
		}
		return string(r), i + 1 + end + 1, true
	case '0', '1', '2', '3', '4', '5', '6', '7':
		val := int(esc - '0')
		i := pos + 2
		for digits := 1; digits < 3 && i < len(s); digits++ {
			if s[i] < '0' || s[i] > '7' {
				break
			}
			val = val*8 + int(s[i]-'0')
			i++
		}
		return string(byte(val & 0xff)), i, true
	default:
		return "", pos, false
	}
}

// isPerlCorePrefix reports whether s[:wordStart] ends with `CORE::` or
// `CORE::GLOBAL::` at a word boundary.
func isPerlCorePrefix(s string, wordStart int) bool {
	if wordStart < 6 || s[wordStart-1] != ':' || s[wordStart-2] != ':' {
		return false
	}
	prefix := asciiLowerString(s[:wordStart])
	for _, want := range []string{"core::global::", "core::"} {
		if strings.HasSuffix(prefix, want) {
			start := wordStart - len(want)
			if start == 0 || !isASCIIIdentChar(s[start-1]) {
				return true
			}
		}
	}
	return false
}

func perlMatchingCloseDelim(openD byte) byte {
	switch openD {
	case '(':
		return ')'
	case '{':
		return '}'
	case '[':
		return ']'
	case '<':
		return '>'
	default:
		return openD
	}
}

// skipPerlDelimitedBody consumes a Perl quote-like/regex delimited body
// starting at s[delimPos], honoring nested paired delimiters (`()`, `{}`, `[]`,
// `<>`) and backslash escapes.
func skipPerlDelimitedBody(s string, delimPos int) (inner string, afterClose int, openD byte, ok bool) {
	if delimPos < 0 || delimPos >= len(s) {
		return "", delimPos, 0, false
	}
	openD = s[delimPos]
	if isASCIIIdentChar(openD) || openD == ' ' || openD == '\t' || openD == '\r' || openD == '\n' {
		return "", delimPos, 0, false
	}
	closeD := perlMatchingCloseDelim(openD)
	paired := openD != closeD
	depth := 1
	i := delimPos + 1
	for i < len(s) && depth > 0 {
		if s[i] == '\\' && i+1 < len(s) {
			i += 2
			continue
		}
		if paired && s[i] == openD {
			depth++
		} else if s[i] == closeD {
			depth--
			if depth == 0 {
				return s[delimPos+1 : i], i + 1, openD, true
			}
		}
		i++
	}
	return "", len(s), openD, false
}

// skipPerlSubstOrTrans parses Perl `s///[flags]`, `tr///[flags]`, or
// `y///[flags]` starting at delimPos (the opening delimiter after `s`/`tr`/`y`).
func skipPerlSubstOrTrans(s string, delimPos int, isSubst bool) (afterFlags int, hasEvalFlag bool, ok bool) {
	if delimPos >= len(s) {
		return delimPos, false, false
	}
	openD := s[delimPos]
	if isASCIIIdentChar(openD) || openD == '=' || openD == ' ' || openD == '\t' || openD == '\r' || openD == '\n' {
		return delimPos, false, false
	}
	_, afterPat, _, patOK := skipPerlDelimitedBody(s, delimPos)
	if !patOK {
		return len(s), isSubst, true
	}
	paired := perlMatchingCloseDelim(openD) != openD
	var afterRepl int
	if paired {
		replStart := skipASCIIHorizSpace(s, afterPat)
		if replStart >= len(s) {
			return len(s), isSubst, true
		}
		_, endR, _, replOK := skipPerlDelimitedBody(s, replStart)
		if !replOK {
			return len(s), isSubst, true
		}
		afterRepl = endR
	} else {
		i := afterPat
		closed := false
		for i < len(s) {
			if s[i] == '\\' && i+1 < len(s) {
				i += 2
				continue
			}
			if s[i] == openD {
				i++
				closed = true
				break
			}
			i++
		}
		if !closed {
			return len(s), isSubst, true
		}
		afterRepl = i
	}
	flagEnd := afterRepl
	for flagEnd < len(s) && ((s[flagEnd] >= 'a' && s[flagEnd] <= 'z') || (s[flagEnd] >= 'A' && s[flagEnd] <= 'Z')) {
		if isSubst && s[flagEnd] == 'e' {
			hasEvalFlag = true
		}
		flagEnd++
	}
	return flagEnd, hasEvalFlag, true
}

func splitTopLevelCommasSimple(s string) []string {
	var parts []string
	start := 0
	inQuote := byte(0)
	depth := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				parts = append(parts, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" {
		parts = append(parts, tail)
	}
	return parts
}

// analyzePosixPerlOpenCallAt inspects Perl `open(...)` / `open FH, EXPR` at
// full[argStart:] using precomputed O(N) parenMatches to prevent O(N^2) rescans
// on thousands of unmatched `open(` tokens.
func analyzePosixPerlOpenCallAt(full string, argStart int, parenMatches []int, depth int, allowTailFallback bool) []*permission.Desktop {
	for argStart < len(full) && (full[argStart] == ' ' || full[argStart] == '\t' || full[argStart] == '\r' || full[argStart] == '\n') {
		argStart++
	}
	if argStart >= len(full) {
		return nil
	}
	var argsRaw string
	if full[argStart] == '(' {
		var closeIdx int
		if argStart < len(parenMatches) {
			closeIdx = parenMatches[argStart]
		} else {
			closeIdx = findBalancedParensSimple(full, argStart)
		}
		if closeIdx <= argStart {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("unbalanced POSIX perl open() call")}
		}
		argsRaw = full[argStart+1 : closeIdx]
	} else {
		tail := full[argStart:]
		if semi := strings.IndexAny(tail, ";\n}"); semi >= 0 {
			argsRaw = tail[:semi]
		} else {
			argsRaw = tail
		}
	}
	return analyzePosixPerlOpenArgsRaw(argsRaw, depth, allowTailFallback)
}

func analyzePosixPerlOpenArgsRaw(argsRaw string, depth int, allowTailFallback bool) []*permission.Desktop {
	if strings.ContainsRune(argsRaw, '|') {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX perl piped open() execution")}
	}
	parts := splitTopLevelCommasSimple(argsRaw)
	if len(parts) < 2 {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX perl single-arg open() execution")}
	}
	modeExpr := parts[1]
	folded, ok := foldSimpleQuotedConcat(modeExpr, true)
	if !ok {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX perl open() mode/target")}
	}
	if strings.ContainsRune(folded, '|') {
		cmdPart := strings.TrimSpace(strings.Trim(folded, "|"))
		out := []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX perl piped open() execution")}
		if cmdPart != "" {
			out = append(out, analyzePosixEmbeddedCommand(cmdPart, depth, allowTailFallback)...)
		}
		return out
	}
	return nil
}

func isPosixPerlStdinExec(args []string) bool {
	hasInline := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if i+1 < len(args) {
				return isPosixFDOrStdinDevicePath(args[i+1])
			}
			return !hasInline
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			return isPosixFDOrStdinDevicePath(tok)
		}
		if strings.HasPrefix(tok, "--") {
			continue
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'e', 'E':
				hasInline = true
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			case 'M', 'm', 'I', 'F', 'x', 'd':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	return !hasInline
}

func isPosixAwkStdinProgram(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--" {
			break
		}
		switch {
		case tok == "-f" || tok == "--file" || tok == "-E" || tok == "--exec":
			if i+1 < len(args) && isPosixFDOrStdinDevicePath(args[i+1]) {
				return true
			}
			if i+1 < len(args) {
				i++
			}
		case strings.HasPrefix(tok, "-f") && len(tok) > 2:
			if isPosixFDOrStdinDevicePath(tok[2:]) {
				return true
			}
		case strings.HasPrefix(tok, "-E") && len(tok) > 2:
			if isPosixFDOrStdinDevicePath(tok[2:]) {
				return true
			}
		case strings.HasPrefix(tok, "--file="):
			if isPosixFDOrStdinDevicePath(strings.TrimPrefix(tok, "--file=")) {
				return true
			}
		case strings.HasPrefix(tok, "--exec="):
			if isPosixFDOrStdinDevicePath(strings.TrimPrefix(tok, "--exec=")) {
				return true
			}
		case tok == "-e" || tok == "--source" || tok == "-F" || tok == "-v" || tok == "-W" || tok == "-i":
			if i+1 < len(args) {
				i++
			}
		}
	}
	return false
}

func isPosixSedStdinScript(args []string) bool {
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "--" {
			break
		}
		if strings.HasPrefix(tok, "--") {
			if val, hasEq, ok := matchPosixSedLongOpt(tok, "--file", 4); ok {
				if hasEq {
					if isPosixFDOrStdinDevicePath(val) {
						return true
					}
				} else if i+1 < len(args) {
					i++
					if isPosixFDOrStdinDevicePath(args[i]) {
						return true
					}
				}
			} else if _, hasEq, ok := matchPosixSedLongOpt(tok, "--expression", 3); ok && !hasEq {
				if i+1 < len(args) {
					i++
				}
			} else if _, hasEq, ok := matchPosixSedLongOpt(tok, "--line-length", 3); ok && !hasEq {
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'f':
					var val string
					if j+1 < len(tok) {
						val = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						val = args[i]
					}
					if isPosixFDOrStdinDevicePath(val) {
						return true
					}
					j = len(tok)
				case 'e', 'l':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				case 'i':
					j = len(tok)
				}
			}
		}
	}
	return false
}

// extractAwkPipeExpr reads a full awk pipe RHS expression starting at start up
// to the statement terminator (`;`, `\n`, `}`, `)`, or top-level `,`).
func extractAwkPipeRHSExpr(s string, start int) (expr string, endIdx int) {
	i := start
	inDQ := false
	parenDepth := 0
	for i < len(s) {
		ch := s[i]
		if inDQ {
			if ch == '\\' && i+1 < len(s) {
				i += 2
				continue
			}
			if ch == '"' {
				inDQ = false
			}
			i++
			continue
		}
		switch ch {
		case '"':
			inDQ = true
		case '(':
			parenDepth++
		case ')':
			if parenDepth == 0 {
				return strings.TrimSpace(s[start:i]), i
			}
			parenDepth--
		case ';', '\n', '}':
			if parenDepth == 0 {
				return strings.TrimSpace(s[start:i]), i
			}
		case ',':
			if parenDepth == 0 {
				return strings.TrimSpace(s[start:i]), i
			}
		}
		i++
	}
	return strings.TrimSpace(s[start:]), len(s)
}

// extractAwkPipeLHSExpr reads the full awk expression immediately preceding
// `| getline` back to the nearest statement/expression delimiter.
func extractAwkPipeLHSExpr(s string, pipeIdx int) string {
	end := pipeIdx
	for end > 0 && (s[end-1] == ' ' || s[end-1] == '\t') {
		end--
	}
	inDQ := false
	parenDepth := 0
	start := 0
scan:
	for i := end - 1; i >= 0; i-- {
		ch := s[i]
		if inDQ {
			if ch == '"' && (i == 0 || s[i-1] != '\\') {
				inDQ = false
			}
			continue
		}
		switch ch {
		case '"':
			inDQ = true
		case ')':
			parenDepth++
		case '(':
			if parenDepth == 0 {
				start = i + 1
				break scan
			}
			parenDepth--
		case ';', '\n', '{', '=', '&', '|', ',':
			if parenDepth == 0 {
				start = i + 1
				break scan
			}
		}
	}
	return strings.TrimSpace(s[start:end])
}
