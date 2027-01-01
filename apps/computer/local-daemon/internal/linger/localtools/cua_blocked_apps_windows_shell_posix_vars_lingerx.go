package localtools

import (
	"strconv"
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

// hasUnsafePosixVarInLauncherArg reports whether a launcher/wrapper argument
// contains an unexpanded non-`$HOME` POSIX variable, any variable reference
// after `HOME` has been mutated, or a standalone `$HOME` / `${HOME}` operand
// (while preserving path prefixes such as `$HOME/out.tar` when HOME is unmutated).
func hasUnsafePosixVarInLauncherArg(arg string, homeMutated bool) bool {
	if hasNonHomePosixVar(arg) {
		return true
	}
	if homeMutated && hasPosixDollarRef(arg) {
		return true
	}
	trimmed := strings.TrimSpace(arg)
	return trimmed == "$HOME" || trimmed == "${HOME}"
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

func isPosixBracedPositionalHead(inner string) (idx int, isArg0 bool, isAll bool, rest string, ok bool) {
	if inner == "" {
		return 0, false, false, "", false
	}
	if inner[0] == '@' || inner[0] == '*' {
		return 0, false, true, inner[1:], true
	}
	j := 0
	for j < len(inner) && inner[j] >= '0' && inner[j] <= '9' {
		j++
	}
	if j == 0 {
		return 0, false, false, "", false
	}
	n, err := strconv.Atoi(inner[:j])
	if err != nil || n > 99 {
		return 0, false, false, "", false
	}
	if n == 0 {
		return 0, true, false, inner[j:], true
	}
	return n, false, false, inner[j:], true
}

func evalPosixBracedExpansion(val string, exists bool, rest string) (string, bool) {
	if rest == "" {
		if !exists {
			return "", false
		}
		return val, true
	}
	switch {
	case strings.HasPrefix(rest, ":-"), strings.HasPrefix(rest, ":="):
		if exists && val != "" {
			return val, true
		}
		return rest[2:], true
	case rest[0] == '-' || rest[0] == '=':
		if exists {
			return val, true
		}
		return rest[1:], true
	case strings.HasPrefix(rest, ":+"):
		if exists && val != "" {
			return rest[2:], true
		}
		return "", true
	case rest[0] == '+':
		if exists {
			return rest[1:], true
		}
		return "", true
	case strings.HasPrefix(rest, ":?"):
		if exists && val != "" {
			return val, true
		}
		return "", false
	case rest[0] == '?':
		if exists {
			return val, true
		}
		return "", false
	default:
		return "", false
	}
}

func hasPosixPositionalRef(script string) bool {
	inSingle := false
	inDouble := false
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
		if ch == '"' {
			inDouble = !inDouble
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = true
			continue
		}
		if ch == '$' && i+1 < len(script) {
			next := script[i+1]
			if (next >= '0' && next <= '9') || next == '@' || next == '*' {
				return true
			}
			if next == '{' {
				if end := strings.IndexByte(script[i+2:], '}'); end > 0 {
					if _, _, _, _, ok := isPosixBracedPositionalHead(script[i+2 : i+2+end]); ok {
						return true
					}
				}
			}
		}
	}
	return false
}

// substitutePosixPositionalArgs substitutes POSIX `sh -c <script> <arg0> <arg1>...`
// positional parameters (`$0`..`$9`, `${0}`..`${99}`, `${1:-...}`, `$@`, `$*`)
// outside single quotes while keeping single quotes inside double quotes literal.
func substitutePosixPositionalArgs(script string, arg0 string, posArgs []string) string {
	if !strings.ContainsRune(script, '$') {
		return script
	}
	var b strings.Builder
	b.Grow(len(script) + 32)
	inSingle := false
	inDouble := false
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
		if ch == '"' {
			inDouble = !inDouble
			b.WriteByte(ch)
			i++
			continue
		}
		if !inDouble && ch == '\'' {
			inSingle = true
			b.WriteByte(ch)
			i++
			continue
		}
		if ch == '$' && i+1 < len(script) {
			next := script[i+1]
			if next == '{' {
				if end := strings.IndexByte(script[i+2:], '}'); end > 0 {
					inner := script[i+2 : i+2+end]
					if idx, isArg0, isAll, rest, ok := isPosixBracedPositionalHead(inner); ok {
						var val string
						exists := false
						switch {
						case isArg0:
							val = arg0
							exists = true
						case isAll:
							val = joinedPos
							exists = len(posArgs) > 0
						case idx >= 1 && idx <= len(posArgs):
							val = posArgs[idx-1]
							exists = true
						}
						if resolved, okEval := evalPosixBracedExpansion(val, exists, rest); okEval {
							b.WriteString(resolved)
							i = i + 2 + end + 1
							continue
						}
					}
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

func isValidPosixVarName(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		valid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || (i > 0 && c >= '0' && c <= '9')
		if !valid {
			return false
		}
	}
	return true
}

// extractPosixSegmentVarBindings recognizes POSIX variable-binding segments:
// plain `VAR=VAL`, `export`/`declare`/`typeset`/`local`/`readonly` with flags
// (e.g. `export -- HOME=-D1Password`, `declare -x HOME=-D1Password`),
// `printf -v <var> ...`, and `read [-r ...] <var>`.
func extractPosixSegmentVarBindings(segArgv []string) (bindings map[string]string, mutatedHome bool, isBindingOnly bool) {
	if len(segArgv) == 0 {
		return nil, false, false
	}
	firstLow := asciiLowerString(strings.TrimSpace(segArgv[0]))
	switch firstLow {
	case "export", "local", "declare", "typeset", "readonly":
		idx := 1
		for idx < len(segArgv) {
			t := strings.TrimSpace(segArgv[idx])
			if t == "--" {
				idx++
				break
			}
			if len(t) >= 2 && (t[0] == '-' || t[0] == '+') {
				idx++
				continue
			}
			break
		}
		if idx >= len(segArgv) {
			return nil, false, true
		}
		bindings = make(map[string]string)
		for j := idx; j < len(segArgv); j++ {
			if name, val, ok := extractPosixAssignmentBinding(segArgv[j]); ok {
				bindings[name] = val
				if name == "HOME" {
					mutatedHome = true
				}
			} else if isValidPosixVarName(segArgv[j]) {
				if segArgv[j] == "HOME" {
					mutatedHome = true
				}
			} else {
				return nil, mutatedHome, false
			}
		}
		return bindings, mutatedHome, true
	case "printf", "read":
		return nil, false, false
	}
	for _, tok := range segArgv {
		if !isPosixEnvAssignment(tok) {
			return nil, false, false
		}
	}
	bindings = make(map[string]string, len(segArgv))
	for _, tok := range segArgv {
		if name, val, ok := extractPosixAssignmentBinding(tok); ok {
			bindings[name] = val
			if name == "HOME" {
				mutatedHome = true
			}
		}
	}
	return bindings, mutatedHome, true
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
				if end := strings.IndexByte(tok[i+2:], '}'); end > 0 {
					inner := tok[i+2 : i+2+end]
					j := 0
					for j < len(inner) && isASCIIIdentChar(inner[j]) {
						j++
					}
					if j > 0 {
						varName := inner[:j]
						rest := inner[j:]
						val, exists := vars[varName]
						if resolved, ok := evalPosixBracedExpansion(val, exists, rest); ok {
							b.WriteString(resolved)
							changed = true
							i = i + 2 + end + 1
							continue
						}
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

// stripPosixGroupingTokensWithFlags strips unquoted `{ ... }` and `( ... )`
// grouping delimiters while keeping per-token flags aligned with zero
// allocations on segments that have no grouping boundaries.
func stripPosixGroupingTokensWithFlags(argv []string, quoted []bool, flags []uint8) ([]string, []bool, []uint8) {
	if len(argv) == 0 {
		return argv, quoted, flags
	}
	firstT := strings.TrimSpace(argv[0])
	lastT := strings.TrimSpace(argv[len(argv)-1])
	firstMayStrip := (len(quoted) == 0 || !quoted[0]) && len(firstT) > 0 && (firstT[0] == '{' || firstT[0] == '(')
	lastMayStrip := (len(quoted) < len(argv) || !quoted[len(argv)-1]) && len(lastT) > 0 && (lastT[len(lastT)-1] == '}' || lastT[len(lastT)-1] == ')')
	if !firstMayStrip && !lastMayStrip {
		return argv, quoted, flags
	}
	outArgv := append([]string(nil), argv...)
	var outQuoted []bool
	if len(quoted) > 0 {
		outQuoted = append([]bool(nil), quoted...)
	}
	var outFlags []uint8
	if len(flags) > 0 {
		outFlags = append([]uint8(nil), flags...)
	}
	for len(outArgv) > 0 {
		isQ := len(outQuoted) > 0 && outQuoted[0]
		if isQ {
			break
		}
		t := strings.TrimSpace(outArgv[0])
		if t == "{" || t == "(" {
			outArgv = outArgv[1:]
			if len(outQuoted) > 0 {
				outQuoted = outQuoted[1:]
			}
			if len(outFlags) > 0 {
				outFlags = outFlags[1:]
			}
			continue
		}
		if len(t) > 1 && (t[0] == '(' || t[0] == '{') {
			if t[0] == '{' && strings.Count(t, "{") <= strings.Count(t, "}") {
				break
			}
			outArgv[0] = strings.TrimLeft(t, "({")
			if outArgv[0] == "" {
				outArgv = outArgv[1:]
				if len(outQuoted) > 0 {
					outQuoted = outQuoted[1:]
				}
				if len(outFlags) > 0 {
					outFlags = outFlags[1:]
				}
				continue
			}
		}
		break
	}
	for len(outArgv) > 0 {
		last := len(outArgv) - 1
		isQ := last < len(outQuoted) && outQuoted[last]
		if isQ {
			break
		}
		t := strings.TrimSpace(outArgv[last])
		if t == "}" || t == ")" {
			outArgv = outArgv[:last]
			if last < len(outQuoted) {
				outQuoted = outQuoted[:last]
			}
			if last < len(outFlags) {
				outFlags = outFlags[:last]
			}
			continue
		}
		if len(t) > 1 && (t[len(t)-1] == ')' || t[len(t)-1] == '}') {
			if t[len(t)-1] == '}' && strings.Count(t, "{") > 0 && strings.Count(t, "{") == strings.Count(t, "}") {
				break
			}
			outArgv[last] = strings.TrimRight(t, ")}")
			if outArgv[last] == "" {
				outArgv = outArgv[:last]
				if last < len(outQuoted) {
					outQuoted = outQuoted[:last]
				}
				if last < len(outFlags) {
					outFlags = outFlags[:last]
				}
				continue
			}
		}
		break
	}
	return outArgv, outQuoted, outFlags
}

// substitutePosixSegmentVarsWithIFS expands previously bound `VAR=VAL`
// values into segment tokens while preserving per-token flags, IFS word
// splitting, and marking unquoted variable expansions so subsequent checks catch them.
func substitutePosixSegmentVarsWithIFS(argv []string, quoted []bool, flags []uint8, vars map[string]string, ifsVal string, hasCustomIFS bool) ([]string, []uint8, bool) {
	if len(vars) == 0 || len(argv) == 0 {
		return argv, flags, false
	}
	out := make([]string, 0, len(argv))
	var outFlags []uint8
	if len(flags) > 0 {
		outFlags = make([]uint8, 0, len(argv))
	}
	anyChanged := false
	for i, tok := range argv {
		var f uint8
		if i < len(flags) {
			f = flags[i]
		}
		if f&posixTokSingleQuotedOnly != 0 {
			out = append(out, tok)
			if outFlags != nil {
				outFlags = append(outFlags, f)
			}
			continue
		}
		sub, changed := substitutePosixVarsInToken(tok, vars)
		if !changed {
			out = append(out, tok)
			if outFlags != nil {
				outFlags = append(outFlags, f)
			}
			continue
		}
		anyChanged = true
		isQuoted := i < len(quoted) && quoted[i]
		if !isQuoted {
			if parts := splitPosixByIFS(sub, ifsVal, hasCustomIFS); len(parts) > 0 {
				out = append(out, parts...)
				if outFlags != nil {
					for range parts {
						outFlags = append(outFlags, posixTokFromUnquotedVar)
					}
				}
				continue
			}
		}
		out = append(out, sub)
		if outFlags != nil {
			nf := f
			if !isQuoted {
				nf |= posixTokFromUnquotedVar
			}
			outFlags = append(outFlags, nf)
		}
	}
	if !anyChanged {
		return argv, flags, false
	}
	return out, outFlags, true
}
