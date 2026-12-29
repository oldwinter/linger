package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func windowsFailClosedBlockedAppDesktop(reason string) *permission.Desktop {
	return &permission.Desktop{
		App:            reason,
		DenyCode:       permission.CodeCuaAppBlockedByUser,
		SkipPerAppGate: true,
	}
}

// isBenignPosixHomeVar returns (endIdx, true) ONLY when raw[start:] is a
// read-only `$HOME` or `${HOME}` reference (not followed by identifier chars).
func isBenignPosixHomeVar(raw string, start int) (endIdx int, ok bool) {
	if start+5 <= len(raw) && raw[start:start+5] == "$HOME" {
		after := start + 5
		if after == len(raw) || !isASCIIIdentChar(raw[after]) {
			return after - 1, true
		}
	}
	if start+7 <= len(raw) && raw[start:start+7] == "${HOME}" {
		return start + 6, true
	}
	return start, false
}

// hasNonHomePosixVar reports whether tok contains any `$` reference other than
// plain `$HOME` / `${HOME}`.
func hasNonHomePosixVar(tok string) bool {
	for i := 0; i < len(tok); i++ {
		if tok[i] != '$' {
			continue
		}
		if endIdx, ok := isBenignPosixHomeVar(tok, i); ok {
			i = endIdx
			continue
		}
		return true
	}
	return false
}

// hasPosixDollarRef reports whether tok contains a variable or command
// substitution reference (`$VAR`, `${VAR}`, `$1`, `$HOME`, `$(...)`), without
// false-matching trailing Windows UNC share `$` such as `\\server\C$\tool`.
func hasPosixDollarRef(tok string) bool {
	for i := 0; i+1 < len(tok); i++ {
		if tok[i] != '$' {
			continue
		}
		next := tok[i+1]
		if isASCIIIdentChar(next) || next == '{' || next == '(' || next == '@' || next == '*' {
			return true
		}
	}
	return false
}

func hasPosixPositionalRef(script string) bool {
	inSingle := false
	for i := 0; i < len(script); i++ {
		ch := script[i]
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '\\' && i+1 < len(script) {
			i++
			continue
		}
		if ch == '\'' {
			inSingle = true
			continue
		}
		if ch == '$' && i+1 < len(script) {
			next := script[i+1]
			if (next >= '0' && next <= '9') || next == '@' || next == '*' {
				return true
			}
			if next == '{' && i+3 < len(script) && script[i+3] == '}' {
				c := script[i+2]
				if (c >= '0' && c <= '9') || c == '@' || c == '*' {
					return true
				}
			}
		}
	}
	return false
}

// substitutePosixPositionalArgs substitutes POSIX `sh -c <script> <arg0> <arg1>...`
// positional parameters (`$0`..`$9`, `${0}`..`${9}`, `$@`, `$*`, `${@}`, `${*}`)
// outside single quotes.
func substitutePosixPositionalArgs(script string, arg0 string, posArgs []string) string {
	if !strings.ContainsRune(script, '$') {
		return script
	}
	var b strings.Builder
	b.Grow(len(script) + 32)
	inSingle := false
	joinedPos := strings.Join(posArgs, " ")
	for i := 0; i < len(script); {
		ch := script[i]
		if inSingle {
			b.WriteByte(ch)
			if ch == '\'' {
				inSingle = false
			}
			i++
			continue
		}
		if ch == '\\' && i+1 < len(script) {
			b.WriteByte(ch)
			b.WriteByte(script[i+1])
			i += 2
			continue
		}
		if ch == '\'' {
			inSingle = true
			b.WriteByte(ch)
			i++
			continue
		}
		if ch == '$' && i+1 < len(script) {
			next := script[i+1]
			if next == '{' && i+3 < len(script) && script[i+3] == '}' {
				c := script[i+2]
				if c == '0' {
					b.WriteString(arg0)
					i += 4
					continue
				}
				if c >= '1' && c <= '9' {
					idx := int(c - '1')
					if idx < len(posArgs) {
						b.WriteString(posArgs[idx])
						i += 4
						continue
					}
				}
				if c == '@' || c == '*' {
					b.WriteString(joinedPos)
					i += 4
					continue
				}
			}
			if next == '0' {
				b.WriteString(arg0)
				i += 2
				continue
			}
			if next >= '1' && next <= '9' {
				idx := int(next - '1')
				if idx < len(posArgs) {
					b.WriteString(posArgs[idx])
					i += 2
					continue
				}
			}
			if next == '@' || next == '*' {
				b.WriteString(joinedPos)
				i += 2
				continue
			}
		}
		b.WriteByte(ch)
		i++
	}
	return b.String()
}

func extractPosixAssignmentBinding(tok string) (name string, val string, ok bool) {
	if !isPosixEnvAssignment(tok) {
		return "", "", false
	}
	eq := strings.IndexByte(tok, '=')
	return tok[:eq], tok[eq+1:], true
}

func substitutePosixVarsInToken(tok string, vars map[string]string) (string, bool) {
	if len(vars) == 0 || !strings.ContainsRune(tok, '$') {
		return tok, false
	}
	var b strings.Builder
	b.Grow(len(tok) + 16)
	changed := false
	for i := 0; i < len(tok); {
		if tok[i] == '$' && i+1 < len(tok) {
			if tok[i+1] == '{' {
				end := strings.IndexByte(tok[i+2:], '}')
				if end > 0 {
					varName := tok[i+2 : i+2+end]
					if val, exists := vars[varName]; exists {
						b.WriteString(val)
						changed = true
						i = i + 2 + end + 1
						continue
					}
				}
			} else if (tok[i+1] >= 'a' && tok[i+1] <= 'z') || (tok[i+1] >= 'A' && tok[i+1] <= 'Z') || tok[i+1] == '_' {
				j := i + 2
				for j < len(tok) && isASCIIIdentChar(tok[j]) {
					j++
				}
				varName := tok[i+1 : j]
				if val, exists := vars[varName]; exists {
					b.WriteString(val)
					changed = true
					i = j
					continue
				}
			}
		}
		b.WriteByte(tok[i])
		i++
	}
	if !changed {
		return tok, false
	}
	return b.String(), true
}

// substitutePosixSegmentVars expands previously bound `VAR=VAL` values into
// segment tokens, keeping double-quoted tokens intact (so `"$A"` with spaces
// stays a single path) and word-splitting unquoted expansions containing spaces.
func substitutePosixSegmentVars(argv []string, quoted []bool, vars map[string]string) ([]string, bool) {
	if len(vars) == 0 || len(argv) == 0 {
		return argv, false
	}
	out := make([]string, 0, len(argv))
	anyChanged := false
	for i, tok := range argv {
		sub, changed := substitutePosixVarsInToken(tok, vars)
		if !changed {
			out = append(out, tok)
			continue
		}
		anyChanged = true
		isQuoted := i < len(quoted) && quoted[i]
		if !isQuoted && strings.ContainsAny(sub, " \t") {
			out = append(out, strings.Fields(sub)...)
		} else {
			out = append(out, sub)
		}
	}
	if !anyChanged {
		return argv, false
	}
	return out, true
}
