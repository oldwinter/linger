package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func matchPosixFuncDefHeader(argv []string, idx int) (funcName string, nextIdx int, openedBrace bool, ok bool) {
	if idx >= len(argv) {
		return "", idx, false, false
	}
	tok := strings.TrimSpace(argv[idx])
	if tok == "function" && idx+1 < len(argv) {
		nameTok := strings.TrimSpace(argv[idx+1])
		name := strings.TrimSuffix(nameTok, "()")
		if !isValidPosixVarName(name) {
			return "", idx, false, false
		}
		j := idx + 2
		if !strings.HasSuffix(nameTok, "()") && j < len(argv) && strings.TrimSpace(argv[j]) == "()" {
			j++
		}
		if j < len(argv) && strings.TrimSpace(argv[j]) == "{" {
			return name, j + 1, true, true
		}
		if j < len(argv) && strings.HasPrefix(strings.TrimSpace(argv[j]), "{") {
			return name, j, true, true
		}
		if j < len(argv) && strings.TrimSpace(argv[j]) == "(" {
			return name, j + 1, false, true
		}
		return name, j, false, true
	}
	if strings.HasSuffix(tok, "()") && len(tok) > 2 {
		name := tok[:len(tok)-2]
		if !isValidPosixVarName(name) {
			return "", idx, false, false
		}
		j := idx + 1
		if j < len(argv) && strings.TrimSpace(argv[j]) == "{" {
			return name, j + 1, true, true
		}
		if j < len(argv) && strings.TrimSpace(argv[j]) == "(" {
			return name, j + 1, false, true
		}
		return name, j, false, true
	}
	if idx+1 < len(argv) && strings.TrimSpace(argv[idx+1]) == "()" && isValidPosixVarName(tok) {
		j := idx + 2
		if j < len(argv) && strings.TrimSpace(argv[j]) == "{" {
			return tok, j + 1, true, true
		}
		if j < len(argv) && strings.TrimSpace(argv[j]) == "(" {
			return tok, j + 1, false, true
		}
		return tok, j, false, true
	}
	return "", idx, false, false
}

const maxPosixSubshellDepth = 64

func isPosixSubshellHeadPrefixKeyword(word string) bool {
	switch word {
	case "!", "if", "then", "elif", "else", "while", "until", "do", "coproc", "time":
		return true
	default:
		return false
	}
}

// countPosixSubshellParenDelta computes genuine unquoted subshell `(` opens
// and `)` closes in rawSeg. Only `(` in command-head position (segment start
// or immediately after control-flow head keywords / `{` / `(`) opens a
// subshell; parens inside `case` headers/branches, array assignments
// (`a=(...)`, `a+=(...)`), arithmetic `((...))`, extglobs, `$(...)`/`<(...)`/
// `>(...)`, and `name()` function headers are never treated as subshells.
// Returns overflow=true if activeSubshells+opens exceeds maxPosixSubshellDepth.
func countPosixSubshellParenDelta(rawSeg string, inCase bool, activeSubshells int) (opens int, closes int, overflow bool) {
	if inCase {
		return 0, 0, false
	}
	rawSeg = stripPosixLineContinuationsOutsideSingleQuotes(rawSeg)
	inQuote := byte(0)
	cmdSubDepth := 0
	nonSubParenDepth := 0
	atCmdHead := true
	n := len(rawSeg)
	for i := 0; i < n; i++ {
		ch := rawSeg[i]
		if inQuote == '\'' {
			if ch == '\'' {
				inQuote = 0
			}
			continue
		}
		if inQuote == '"' {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == '`' {
				_, closeIdx, closed := scanPosixBacktickSpan(rawSeg, i, true, false)
				if !closed {
					break
				}
				i = closeIdx
				continue
			}
			if ch == '"' {
				inQuote = 0
			}
			continue
		}
		if ch == '`' {
			atCmdHead = false
			_, closeIdx, closed := scanPosixBacktickSpan(rawSeg, i, false, false)
			if !closed {
				break
			}
			i = closeIdx
			continue
		}
		if ch == '\\' && i+1 < n {
			atCmdHead = false
			i++
			continue
		}
		switch ch {
		case ' ', '\t', '\r', '\n':
			continue
		case '\'', '"':
			atCmdHead = false
			inQuote = ch
		case '{':
			if atCmdHead && (i+1 >= n || rawSeg[i+1] == ' ' || rawSeg[i+1] == '\t' || rawSeg[i+1] == '\r' || rawSeg[i+1] == '\n' || rawSeg[i+1] == '(' || rawSeg[i+1] == '{') {
				continue
			}
			atCmdHead = false
		case '(':
			if i > 0 && (rawSeg[i-1] == '$' || rawSeg[i-1] == '<' || rawSeg[i-1] == '>') {
				cmdSubDepth++
				continue
			}
			if i+1 < n && rawSeg[i+1] == ')' {
				// Function header `f()` or empty `()`, not a multi-segment subshell.
				atCmdHead = false
				i++
				continue
			}
			if cmdSubDepth > 0 {
				cmdSubDepth++
				continue
			}
			if atCmdHead {
				if i+1 < n && rawSeg[i+1] == '(' {
					// Arithmetic command `(( ... ))` runs in the current shell.
					atCmdHead = false
					nonSubParenDepth += 2
					i++
					continue
				}
				opens++
				if activeSubshells+opens > maxPosixSubshellDepth {
					return opens, closes, true
				}
				continue
			}
			nonSubParenDepth++
		case ')':
			if cmdSubDepth > 0 {
				cmdSubDepth--
				continue
			}
			if nonSubParenDepth > 0 {
				nonSubParenDepth--
				continue
			}
			if activeSubshells+opens > closes {
				closes++
			}
		default:
			if atCmdHead {
				end := i
				for end < n {
					c := rawSeg[end]
					if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '(' || c == ')' || c == '\'' || c == '"' || c == '\\' {
						break
					}
					end++
				}
				word := rawSeg[i:end]
				if word == "case" {
					return 0, 0, false
				}
				if !isPosixSubshellHeadPrefixKeyword(word) {
					atCmdHead = false
				}
				i = end - 1
			}
		}
	}
	return opens, closes, false
}

// splitPosixByIFS performs POSIX IFS word-splitting on an unquoted variable
// expansion value when custom `IFS` is set (returning nil/unchanged for empty
// `IFS=`, default whitespace splitting when IFS is unset).
func splitPosixByIFS(val string, ifsVal string, hasCustomIFS bool) []string {
	if !hasCustomIFS {
		if !strings.ContainsAny(val, " \t\n") {
			return nil
		}
		return strings.Fields(val)
	}
	if ifsVal == "" {
		// Empty IFS disables field splitting completely.
		return nil
	}
	if !strings.ContainsAny(val, ifsVal) {
		return nil
	}
	return strings.FieldsFunc(val, func(r rune) bool {
		return strings.ContainsRune(ifsVal, r)
	})
}

// analyzePosixAliasCommand parses POSIX `alias [name[=value] ...]` definitions,
// recording active alias mappings (so aliased commands like `alias echo=...`
// never hit benign print fast-paths) and inspecting every alias value as an
// embedded POSIX command.
func analyzePosixAliasCommand(argv []string, aliases map[string]string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 1; i < len(argv); i++ {
		tok := strings.TrimSpace(argv[i])
		if tok == "" || tok == "--" || tok == "-p" {
			continue
		}
		name, val, hasEq := strings.Cut(argv[i], "=")
		if !hasEq {
			continue
		}
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		aliases[name] = val
		trimmedVal := strings.TrimSpace(val)
		if trimmedVal == "" {
			continue
		}
		if hasPosixDollarRef(trimmedVal) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX alias command definition"))
		}
		out = append(out, analyzePosixEmbeddedCommand(trimmedVal, depth, allowTailFallback)...)
	}
	return out
}

// analyzePosixTrapCommand inspects POSIX `trap <action> <sig...>` action
// strings for direct command execution AND returns variable names mutated inside
// the trap body (plus taintAll=true when dynamic eval/source is present).
func analyzePosixTrapCommand(argv []string, depth int, allowTailFallback bool) (cands []*permission.Desktop, taintedVars []string, taintAll bool) {
	idx := 1
	if idx < len(argv) {
		t := strings.TrimSpace(argv[idx])
		if t == "--" {
			idx++
		} else if t == "-l" || t == "-p" {
			return nil, nil, false
		}
	}
	rem := argv[idx:]
	if len(rem) < 2 {
		return nil, nil, false
	}
	action := strings.TrimSpace(rem[0])
	if action == "" || action == "-" {
		return nil, nil, false
	}
	if subCands, ok := analyzePosixShellCommandStringWithFallback(action, depth+1, allowTailFallback); ok {
		cands = append(cands, subCands...)
	} else {
		cands = append(cands, extractWindowsCommandArgCandidatesPlainWithFallback(action, true, 0, allowTailFallback)...)
	}
	scannedHereDocTail := false
	for _, seg := range splitPosixShellSegments(action) {
		if seg.rawText != "" && (strings.ContainsRune(seg.rawText, '$') || strings.Contains(seg.rawText, "((")) {
			mutVars, mutAll := extractPosixEmbeddedMutations(seg.rawText)
			if mutAll {
				taintAll = true
			}
			taintedVars = append(taintedVars, mutVars...)
		}
		if !scannedHereDocTail && seg.hereDocOpEnd >= 0 && seg.hereDocOpEnd < len(action) {
			scannedHereDocTail = true
			if nl := strings.IndexByte(action[seg.hereDocOpEnd:], '\n'); nl >= 0 {
				tailStart := seg.hereDocOpEnd + nl + 1
				if tailStart < len(action) {
					hdVars, hdAll, _ := extractPosixUnquotedHereDocEffects(action[tailStart:])
					if hdAll {
						taintAll = true
					}
					taintedVars = append(taintedVars, hdVars...)
				}
			}
		}
		cleaned, _, _ := stripPosixGroupingTokensWithFlags(seg.argv, seg.quoted, seg.tokFlags)
		cleaned, _, ctrlInfo := stripPosixVarControlPrefixes(cleaned, nil)
		taintedVars = append(taintedVars, ctrlInfo.forLoopVars...)
		cleaned = skipLeadingPosixRedirs(cleaned)
		if len(cleaned) == 0 {
			continue
		}
		_, trapCmdArgv, _ := splitPosixLeadingAssignsForBuiltin(cleaned, nil)
		if len(trapCmdArgv) == 0 {
			continue
		}
		head := asciiLowerString(strings.TrimSpace(trapCmdArgv[0]))
		if head == "eval" || head == "source" || head == "." {
			taintAll = true
			continue
		}
		if head == "mapfile" || head == "readarray" {
			mf := parsePosixMapfileArgs(trapCmdArgv, nil)
			taintedVars = append(taintedVars, mf.tainted...)
			if len(mf.callbacks) > 0 || mf.hasDynamicOption || mf.hasDynamicTarget {
				taintAll = true
			}
			continue
		}
		if dt, refs, all, _, handled := extractPosixDeclareSpecialMutations(trapCmdArgv); handled {
			if all {
				taintAll = true
			}
			taintedVars = append(taintedVars, dt...)
			for k, v := range refs {
				taintedVars = append(taintedVars, k, v)
			}
			continue
		}
		if mt, appends, _, isMut := extractPosixVarMutations(trapCmdArgv); isMut {
			taintedVars = append(taintedVars, mt...)
			for k := range appends {
				taintedVars = append(taintedVars, k)
			}
			continue
		}
		if bindings, _, isBind := extractPosixSegmentVarBindings(trapCmdArgv); isBind {
			for k := range bindings {
				taintedVars = append(taintedVars, k)
			}
			continue
		}
		for _, tok := range cleaned {
			if name, _, ok := extractPosixAssignmentBinding(tok); ok {
				taintedVars = append(taintedVars, name)
			} else {
				break
			}
		}
	}
	return cands, taintedVars, taintAll
}

// stripPosixCaseBranchPrefix strips `case <word> in` and `<pattern>)` prefixes
// inside `case ... in ... esac` blocks so assignments and commands inside case
// branches are always tracked and analyzed.
func stripPosixCaseBranchPrefix(argv []string, quoted []bool, flags []uint8, inCase bool) ([]string, []bool, []uint8, bool) {
	if len(argv) == 0 {
		return argv, quoted, flags, inCase
	}
	idx := 0
	if !isPosixRedirTokenQuoted(flags, 0) && strings.TrimSpace(argv[0]) == "case" {
		inCase = true
		idx = 1
		for idx < len(argv) {
			if !isPosixRedirTokenQuoted(flags, idx) && strings.TrimSpace(argv[idx]) == "in" {
				idx++
				break
			}
			idx++
		}
	}
	if inCase && idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if !isPosixRedirTokenQuoted(flags, idx) {
			if tok == "esac" {
				idx++
				inCase = false
			} else if tok == "(" {
				for j := idx + 1; j < len(argv); j++ {
					jt := strings.TrimSpace(argv[j])
					if !isPosixRedirTokenQuoted(flags, j) && strings.HasSuffix(jt, ")") && !strings.HasSuffix(jt, "()") {
						idx = j + 1
						break
					}
				}
			} else if strings.HasSuffix(tok, ")") && !strings.HasSuffix(tok, "()") {
				idx++
			} else if idx+1 < len(argv) && !isPosixRedirTokenQuoted(flags, idx+1) && strings.TrimSpace(argv[idx+1]) == ")" {
				// Pattern atom before `)` (e.g. `case x in x ) a=1Pass`).
				idx += 2
			}
		}
	}
	if idx == 0 {
		return argv, quoted, flags, inCase
	}
	if idx >= len(argv) {
		return nil, nil, nil, inCase
	}
	var outQ []bool
	if idx < len(quoted) {
		outQ = quoted[idx:]
	}
	var outF []uint8
	if idx < len(flags) {
		outF = flags[idx:]
	}
	return argv[idx:], outQ, outF, inCase
}

func xargsHasSafeDataOnlySedOrAwk(kind posixScriptInterpreterKind, args []string, replaceStr string) bool {
	if kind != posixScriptInterpSed && kind != posixScriptInterpAwk {
		return false
	}
	if replaceStr != "" {
		return false
	}
	hasInlineScript := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			return hasInlineScript || i+1 < len(args)
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			switch kind {
			case posixScriptInterpSed:
				if _, hasEq, ok := matchPosixSedLongOpt(tok, "--expression", 3); ok {
					if !hasEq {
						if i+1 >= len(args) {
							return false
						}
						i++
					}
					hasInlineScript = true
				} else if _, _, ok := matchPosixSedLongOpt(tok, "--file", 4); ok {
					return false
				} else if _, hasEq, ok := matchPosixSedLongOpt(tok, "--line-length", 3); ok {
					if !hasEq {
						if i+1 >= len(args) {
							return false
						}
						i++
					}
				} else if !strings.HasPrefix(tok, "--") {
					for j := 1; j < len(tok); j++ {
						switch tok[j] {
						case 'e':
							if j+1 >= len(tok) {
								if i+1 >= len(args) {
									return false
								}
								i++
							}
							hasInlineScript = true
							j = len(tok)
						case 'f':
							return false
						case 'l':
							if j+1 >= len(tok) {
								if i+1 >= len(args) {
									return false
								}
								i++
							}
							j = len(tok)
						case 'i':
							j = len(tok)
						}
					}
				}
			case posixScriptInterpAwk:
				switch {
				case tok == "-e" || tok == "--source":
					if i+1 >= len(args) {
						return false
					}
					i++
					hasInlineScript = true
				case strings.HasPrefix(tok, "-e") && len(tok) > 2, strings.HasPrefix(tok, "--source="):
					hasInlineScript = true
				case tok == "-f" || tok == "--file" || tok == "-E" || tok == "--exec" ||
					strings.HasPrefix(tok, "-f") || strings.HasPrefix(tok, "-E") ||
					strings.HasPrefix(tok, "--file=") || strings.HasPrefix(tok, "--exec=") ||
					tok == "-l" || tok == "--load" || strings.HasPrefix(tok, "-l") || strings.HasPrefix(tok, "--load=") ||
					tok == "-i" || tok == "--include" || strings.HasPrefix(tok, "-i") || strings.HasPrefix(tok, "--include="):
					return false
				case tok == "-F" || tok == "-v" || tok == "-W" ||
					tok == "--field-separator" || tok == "--assign":
					if i+1 >= len(args) {
						return false
					}
					i++
				}
			}
			continue
		}
		if !hasInlineScript {
			hasInlineScript = true
		}
	}
	return hasInlineScript
}

// isFindExecSafeCheckOnlyPython reports whether `find -exec python3 ... {} +`
// runs strictly `-m py_compile` (bytecode compilation only, never executing `{}`).
func isFindExecSafeCheckOnlyPython(args []string) bool {
	sawPyCompile := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if sawPyCompile {
			if tok == "{}" || tok == "-q" || strings.HasPrefix(tok, "--invalidation-mode") {
				continue
			}
			if strings.HasPrefix(tok, "-") {
				return false
			}
			continue
		}
		if strings.Contains(tok, "{}") {
			return false
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			return false
		}
		if tok == "-m" {
			if i+1 >= len(args) {
				return false
			}
			i++
			if strings.TrimSpace(args[i]) != "py_compile" {
				return false
			}
			sawPyCompile = true
			continue
		}
		if tok == "-mpy_compile" {
			sawPyCompile = true
			continue
		}
		if strings.HasPrefix(tok, "--") {
			return false
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'B', 'E', 'I', 'O', 'q', 's', 'S', 'u', 'v':
			default:
				return false
			}
		}
	}
	return sawPyCompile
}

// isFindExecSafeCheckOnlyNode reports whether `find -exec node ... {} +` runs
// strictly `--check` / `-c` syntax validation without code execution flags.
func isFindExecSafeCheckOnlyNode(args []string) bool {
	sawCheck := false
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			return sawCheck
		}
		if tok == "--check" || tok == "-c" {
			sawCheck = true
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			if strings.Contains(tok, "{}") {
				return false
			}
			low := asciiLowerString(tok)
			if low == "-e" || low == "--eval" || low == "-p" || low == "--print" ||
				low == "-r" || low == "--require" || low == "--import" ||
				low == "--loader" || low == "--experimental-loader" ||
				low == "--inspect" || low == "--inspect-brk" ||
				strings.HasPrefix(low, "--eval=") || strings.HasPrefix(low, "--print=") ||
				strings.HasPrefix(low, "--require=") || strings.HasPrefix(low, "--import=") ||
				strings.HasPrefix(low, "--loader=") || strings.HasPrefix(low, "--experimental-loader=") {
				return false
			}
			continue
		}
		if !sawCheck {
			return false
		}
	}
	return sawCheck
}

// unwrapFindExecTransparentPrefix unwraps transparent POSIX command wrappers
// (such as `timeout 10 gofmt -l {}`) inside `find -exec`, failing closed if
// `{}` or `$` appears inside any stripped wrapper prefix or option.
func unwrapFindExecTransparentPrefix(subCmd []string) (effCmd []string, prefixUnsafe bool) {
	cur := subCmd
	for step := 0; step < 8 && len(cur) > 0; step++ {
		head := strings.TrimSpace(cur[0])
		if strings.Contains(head, "{}") || strings.ContainsRune(head, '$') {
			return cur, true
		}
		base := asciiLowerString(normalizeWindowsLauncherBase(head))
		if base == "env" {
			expanded, _, dyn := expandPosixEnvArgsWithBindings(cur[1:])
			if dyn || len(expanded) == 0 {
				return cur, true
			}
			prefixLen := len(cur) - len(expanded)
			for k := 0; k < prefixLen && k < len(cur); k++ {
				if strings.Contains(cur[k], "{}") || strings.ContainsRune(cur[k], '$') {
					return cur, true
				}
			}
			cur = expanded
			continue
		}
		if nextIdx, matched := skipPosixExternalWrapperPrefix(cur, 0); matched {
			for k := 0; k < nextIdx && k < len(cur); k++ {
				if strings.Contains(cur[k], "{}") || strings.ContainsRune(cur[k], '$') {
					return cur, true
				}
			}
			if nextIdx >= len(cur) {
				return cur, true
			}
			cur = cur[nextIdx:]
			continue
		}
		break
	}
	return cur, false
}

func isPosixGitCommand(exe string) bool {
	return normalizeWindowsLauncherBase(exe) == "git"
}

func isGitCommandExecConfigKey(keyLow string) (isAlias bool, isCredentialHelper bool, isExec bool) {
	switch {
	case strings.HasPrefix(keyLow, "alias."):
		return true, false, true
	case keyLow == "credential.helper" || (strings.HasPrefix(keyLow, "credential.") && strings.HasSuffix(keyLow, ".helper")):
		return false, true, true
	case keyLow == "core.pager",
		keyLow == "core.editor",
		keyLow == "core.sshcommand",
		keyLow == "core.fsmonitor",
		keyLow == "core.askpass",
		keyLow == "diff.external",
		keyLow == "sequence.editor",
		keyLow == "gpg.program",
		keyLow == "gpg.x509.program",
		keyLow == "gpg.openpgp.program",
		keyLow == "gpg.ssh.program",
		keyLow == "sendemail.sendmailcmd":
		return false, false, true
	case strings.HasPrefix(keyLow, "pager."),
		strings.HasPrefix(keyLow, "mergetool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "difftool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "filter.") && (strings.HasSuffix(keyLow, ".clean") || strings.HasSuffix(keyLow, ".smudge") || strings.HasSuffix(keyLow, ".process")),
		strings.HasPrefix(keyLow, "diff.") && strings.HasSuffix(keyLow, ".textconv"):
		return false, false, true
	default:
		return false, false, false
	}
}

func inspectGitConfigAssignment(entry string, depth int, allowTailFallback bool) []*permission.Desktop {
	k, v, hasEq := strings.Cut(entry, "=")
	if !hasEq {
		return nil
	}
	keyLow := asciiLowerString(strings.TrimSpace(k))
	isAlias, isCredHelper, isExec := isGitCommandExecConfigKey(keyLow)
	if !isExec {
		return nil
	}
	val := strings.TrimSpace(v)
	if val == "" {
		return nil
	}
	if isAlias {
		if strings.HasPrefix(val, "!") {
			cmd := strings.TrimSpace(val[1:])
			if cmd == "" {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty git shell alias execution")}
			}
			return analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)
		}
		if hasPosixDollarRef(val) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic git alias config value")}
		}
		return nil
	}
	if isCredHelper {
		if strings.HasPrefix(val, "!") {
			return analyzePosixEmbeddedCommand(strings.TrimSpace(val[1:]), depth, allowTailFallback)
		}
		lowVal := asciiLowerString(val)
		switch lowVal {
		case "cache", "store", "osxkeychain", "manager", "manager-core", "wincred", "libsecret", "gnome-keyring":
			return nil
		}
		if strings.HasPrefix(lowVal, "cache ") || strings.HasPrefix(lowVal, "store ") {
			return nil
		}
		return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
	}
	if strings.HasPrefix(keyLow, "pager.") {
		lowVal := asciiLowerString(val)
		if lowVal == "true" || lowVal == "false" || lowVal == "0" || lowVal == "1" {
			return nil
		}
	}
	return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
}

// analyzePosixGitArgsWithFallback inspects `git -c <key>=<val>` and
// `--config-env=<key>=<env>` overrides for command-executing config keys
// (such as `alias.*=!cmd`, `core.pager`, `core.editor`, `diff.external`,
// `core.sshCommand`, `core.fsmonitor`, `credential.helper`) while keeping
// benign `git status` and `git -c color.ui=false status` zero-FP.
func analyzePosixGitArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	var out []*permission.Desktop
	subCmdIdx := -1
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			subCmdIdx = i
			break
		}
		switch {
		case tok == "-c":
			if i+1 < len(args) {
				i++
				out = append(out, inspectGitConfigAssignment(args[i], depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "-c") && len(tok) > 2:
			out = append(out, inspectGitConfigAssignment(tok[2:], depth, allowTailFallback)...)
		case tok == "--config-env":
			if i+1 < len(args) {
				i++
				k, _, _ := strings.Cut(args[i], "=")
				if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
				}
			}
		case strings.HasPrefix(tok, "--config-env="):
			val := strings.TrimPrefix(tok, "--config-env=")
			k, _, _ := strings.Cut(val, "=")
			if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
			}
		case tok == "-C" || tok == "--git-dir" || tok == "--work-tree" || tok == "--namespace" ||
			tok == "--super-prefix" || tok == "--exec-path" || tok == "--list-cmds":
			if i+1 < len(args) {
				i++
			}
		}
	}
	if subCmdIdx >= 0 && subCmdIdx+1 < len(args) {
		out = append(out, analyzePosixGitSubcommandArgs(asciiLowerString(strings.TrimSpace(args[subCmdIdx])), args[subCmdIdx+1:], depth, allowTailFallback)...)
	}
	return out, true
}
