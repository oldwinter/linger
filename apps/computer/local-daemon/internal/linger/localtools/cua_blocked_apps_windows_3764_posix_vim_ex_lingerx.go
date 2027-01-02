package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func stripVimExModifiersAndFilter(line string, curOff int) int {
	for curOff < len(line) {
		before := curOff
		for curOff < len(line) && (line[curOff] == ' ' || line[curOff] == '\t' || line[curOff] == ':') {
			curOff++
		}
		if curOff >= len(line) {
			break
		}
		if afterRange := stripVimExLeadingRange(line[curOff:]); len(afterRange) < len(line)-curOff {
			curOff = len(line) - len(afterRange)
		}
		if curOff >= len(line) || !isASCIIIdentChar(line[curOff]) {
			break
		}
		end := curOff
		for end < len(line) && isASCIIIdentChar(line[end]) {
			end++
		}
		if end < len(line) && line[end] == '!' {
			end++
		}
		w := asciiLowerString(line[curOff:end])
		wBase := strings.TrimSuffix(w, "!")
		if isUnambiguousOptionPrefix(wBase, "filter", 4) {
			patStart := skipASCIIHorizSpace(line, end)
			if patStart < len(line) && !isASCIIIdentChar(line[patStart]) {
				delim := line[patStart]
				j := patStart + 1
				for j < len(line) {
					if line[j] == '\\' && j+1 < len(line) {
						j += 2
						continue
					}
					if line[j] == delim {
						j++
						break
					}
					j++
				}
				curOff = skipASCIIHorizSpace(line, j)
				continue
			}
		}
		if end < len(line) && (line[end] == ' ' || line[end] == '\t' || (strings.HasSuffix(w, "!") && line[end] != '|')) && isVimExModifierWord(w) {
			curOff = skipASCIIHorizSpace(line, end)
			continue
		}
		if curOff == before {
			break
		}
	}
	return curOff
}

func trimVimExPlusPlusFlags(rem string) string {
	for strings.HasPrefix(rem, "++") {
		sp := strings.IndexAny(rem, " \t")
		if sp < 0 {
			return ""
		}
		rem = strings.TrimSpace(rem[sp:])
	}
	return rem
}

func inspectVimExShellAndReadWriteCmd(cmdLow string, hasBang bool, afterWord string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	switch {
	case isUnambiguousOptionPrefix(cmdLow, "read", 1):
		rem := strings.TrimSpace(afterWord)
		if hasBang {
			// `:r!cmd` executes cmd directly in Vim/Ex.
			if rem == "" || hasPosixDollarRef(rem) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX vim/ex :read! shell command")}, true
			}
			return analyzePosixEmbeddedCommand(rem, depth, allowTailFallback), true
		}
		rem = trimVimExPlusPlusFlags(rem)
		if strings.HasPrefix(rem, "!") {
			shellCmd := strings.TrimSpace(rem[1:])
			if shellCmd == "" || hasPosixDollarRef(shellCmd) {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX vim/ex :read ! shell command")}, true
			}
			return analyzePosixEmbeddedCommand(shellCmd, depth, allowTailFallback), true
		}
		return nil, false
	case isUnambiguousOptionPrefix(cmdLow, "write", 1):
		if !hasBang {
			rem := trimVimExPlusPlusFlags(strings.TrimSpace(afterWord))
			if strings.HasPrefix(rem, "!") {
				shellCmd := strings.TrimSpace(rem[1:])
				if shellCmd == "" || hasPosixDollarRef(shellCmd) {
					return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX vim/ex :write ! shell command")}, true
				}
				return analyzePosixEmbeddedCommand(shellCmd, depth, allowTailFallback), true
			}
		}
		return nil, false
	case isUnambiguousOptionPrefix(cmdLow, "shell", 2):
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex :shell invocation")}, true
	case isUnambiguousOptionPrefix(cmdLow, "terminal", 3):
		rem := trimVimExPlusPlusFlags(strings.TrimSpace(afterWord))
		if rem == "" || hasPosixDollarRef(rem) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX vim/ex :terminal command")}, true
		}
		return analyzePosixEmbeddedCommand(rem, depth, allowTailFallback), true
	default:
		return nil, false
	}
}

func inspectVimExInterpAndControlCmd(line, cmdLow, afterWord string, afterWordOff, depth int, allowTailFallback bool, enqueue func(int)) ([]*permission.Desktop, bool) {
	switch {
	case cmdLow == "py" || cmdLow == "py3" || cmdLow == "pyx" ||
		cmdLow == "python" || cmdLow == "python3" ||
		cmdLow == "pydo" || cmdLow == "py3do" || cmdLow == "pyxdo":
		rem := strings.TrimSpace(afterWord)
		if rem == "" || strings.HasPrefix(rem, "<<") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex embedded python block")}, true
		}
		return analyzePosixPythonCode(rem), true
	case cmdLow == "pyf" || cmdLow == "pyfile" || cmdLow == "py3f" || cmdLow == "py3file" || cmdLow == "pyxf" || cmdLow == "pyxfile":
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex python file execution")}, true
	case cmdLow == "lua" || cmdLow == "luado" || cmdLow == "luafile":
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/nvim embedded lua execution")}, true
	case cmdLow == "rub" || cmdLow == "ruby" || cmdLow == "rubydo":
		rem := strings.TrimSpace(afterWord)
		if rem == "" || strings.HasPrefix(rem, "<<") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex embedded ruby block")}, true
		}
		return analyzePosixRubyCode(rem), true
	case cmdLow == "rubyf" || cmdLow == "rubyfile":
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex ruby file execution")}, true
	case cmdLow == "perl" || cmdLow == "perldo":
		rem := strings.TrimSpace(afterWord)
		if rem == "" || strings.HasPrefix(rem, "<<") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex embedded perl block")}, true
		}
		return analyzePosixPerlCode(rem, depth, allowTailFallback), true
	case cmdLow == "perlf" || cmdLow == "perlfile":
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex perl file execution")}, true
	case cmdLow == "tcl" || cmdLow == "tcldo":
		rem := strings.TrimSpace(afterWord)
		if rem == "" || strings.HasPrefix(rem, "<<") {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex embedded tcl block")}, true
		}
		return analyzePosixTclExpectCode(rem, depth, allowTailFallback), true
	case cmdLow == "tclf" || cmdLow == "tclfile" || cmdLow == "mz" || cmdLow == "mzscheme" || cmdLow == "mzfile":
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex embedded script execution")}, true
	case cmdLow == "au" || isUnambiguousOptionPrefix(cmdLow, "autocmd", 4):
		if off2, ok2 := skipPosixVimWhitespaceTokens(line, afterWordOff, 2); ok2 {
			enqueue(off2)
		}
		if off3, ok3 := skipPosixVimWhitespaceTokens(line, afterWordOff, 3); ok3 {
			enqueue(off3)
		}
		return nil, true
	case isUnambiguousOptionPrefix(cmdLow, "normal", 4):
		rem := strings.TrimSpace(afterWord)
		if colon := strings.IndexByte(afterWord, ':'); colon >= 0 {
			exTail := strings.TrimSpace(afterWord[colon+1:])
			if idxCR := strings.Index(asciiLowerString(exTail), "<cr>"); idxCR >= 0 {
				return analyzePosixVimExScript(exTail[:idxCR], depth+1, allowTailFallback), true
			}
			enqueue(afterWordOff + colon + 1)
			return nil, true
		}
		if strings.ContainsRune(rem, '!') {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex :normal shell command")}, true
		}
		return nil, true
	case cmdLow == "g" || isUnambiguousOptionPrefix(cmdLow, "global", 2) ||
		cmdLow == "v" || isUnambiguousOptionPrefix(cmdLow, "vglobal", 2):
		patStart := skipASCIIHorizSpace(line, afterWordOff)
		if patStart+1 < len(line) && !isASCIIIdentChar(line[patStart]) {
			delim := line[patStart]
			j := patStart + 1
			for j < len(line) {
				if line[j] == '\\' && j+1 < len(line) {
					j += 2
					continue
				}
				if line[j] == delim {
					j++
					break
				}
				j++
			}
			if j < len(line) {
				enqueue(j)
			}
		}
		return nil, true
	case isUnambiguousOptionPrefix(cmdLow, "source", 2):
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex :source script execution")}, true
	case isUnambiguousOptionPrefix(cmdLow, "execute", 3):
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("POSIX vim/ex :execute dynamic command")}, true
	default:
		return nil, false
	}
}

func findVimExUnquotedBar(cur string) int {
	inQ := byte(0)
	for k := 0; k < len(cur); k++ {
		ch := cur[k]
		if inQ != 0 {
			if ch == '\\' && inQ == '"' && k+1 < len(cur) {
				k++
				continue
			}
			if ch == inQ {
				inQ = 0
			}
			continue
		}
		if ch == '\'' || ch == '"' {
			inQ = ch
			continue
		}
		if ch == '\\' && k+1 < len(cur) {
			k++
			continue
		}
		if ch == '|' {
			return k
		}
	}
	return len(cur)
}

// analyzePosixVimExScript inspects Vim/Ex/Neovim Ex command strings (from `-c`,
// `--cmd`, `+cmd`, or Ex-mode stdin) for `!cmd`, `r !cmd`, `w !cmd`, `term`,
// `py`/`py3`/`lua`/`ruby`/`perl`/`tcl`, `source`, `execute`, `system(...)`,
// `jobstart(...)`, and dangerous option overrides while keeping benign Ex
// commands (`set number`, `%s/foo/bar/g`, `wq`, `q!`) zero-FP.
func analyzePosixVimExScript(script string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return nil
	}
	decoded := decodePosixAnsiCFragments(script)
	var out []*permission.Desktop
	for _, rawLine := range strings.Split(decoded, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		work := []int{0}
		var visited map[int]struct{}
		enqueue := func(off int) {
			if off < 0 || off >= len(line) {
				return
			}
			if visited == nil {
				visited = make(map[int]struct{}, 8)
			}
			if _, dup := visited[off]; dup {
				return
			}
			visited[off] = struct{}{}
			work = append(work, off)
		}
		for len(work) > 0 {
			curOff := work[len(work)-1]
			work = work[:len(work)-1]
			for curOff < len(line) {
				for curOff < len(line) && (line[curOff] == ' ' || line[curOff] == '\t' || line[curOff] == ':') {
					curOff++
				}
				if curOff >= len(line) || line[curOff] == '"' {
					break
				}
				curOff = stripVimExModifiersAndFilter(line, curOff)
				if curOff >= len(line) || line[curOff] == '"' {
					break
				}
				cur := line[curOff:]
				if cur[0] == '!' {
					shellCmd := strings.TrimSpace(cur[1:])
					if shellCmd == "" || hasPosixDollarRef(shellCmd) {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX vim/ex shell escape"))
					} else {
						out = append(out, analyzePosixEmbeddedCommand(shellCmd, depth, allowTailFallback)...)
					}
					break
				}
				wordEnd := 0
				for wordEnd < len(cur) && isASCIIIdentChar(cur[wordEnd]) {
					wordEnd++
				}
				cmdLow := asciiLowerString(cur[:wordEnd])
				afterWordOff := curOff + wordEnd
				afterWord := cur[wordEnd:]
				hasBang := strings.HasPrefix(afterWord, "!")
				if hasBang {
					afterWord = afterWord[1:]
					afterWordOff++
				}
				if cands, consumed := inspectVimExShellAndReadWriteCmd(cmdLow, hasBang, afterWord, depth, allowTailFallback); consumed {
					out = append(out, cands...)
					break
				}
				if cands, consumed := inspectVimExInterpAndControlCmd(line, cmdLow, afterWord, afterWordOff, depth, allowTailFallback, enqueue); consumed {
					out = append(out, cands...)
					break
				}
				segEnd := findVimExUnquotedBar(cur)
				stmt := strings.TrimSpace(cur[:segEnd])
				if segEnd < len(cur) {
					curOff += segEnd + 1
				} else {
					curOff = len(line)
				}
				if stmt == "" {
					continue
				}
				stmtLow := asciiLowerString(stmt)
				if (cmdLow == "se" || isUnambiguousOptionPrefix(cmdLow, "set", 3) ||
					isUnambiguousOptionPrefix(cmdLow, "setlocal", 4) ||
					isUnambiguousOptionPrefix(cmdLow, "setglobal", 4)) && isVimDangerousOptionSet(stmtLow) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim/ex dangerous shell/prg option override"))
					continue
				}
				if cmdLow == "let" && strings.ContainsRune(stmtLow, '&') && isVimDangerousOptionSet(stmtLow) {
					out = append(out, windowsFailClosedBlockedAppDesktop("POSIX vim/ex dangerous &option assignment"))
					continue
				}
				out = append(out, inspectVimExecExprCalls(stmt, depth, allowTailFallback)...)
			}
		}
	}
	return out
}
