package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// splitPosixEnvSplitString splits a GNU `env -S` / `--split-string` payload
// into tokens, honoring single/double quotes and backslash escapes while
// flagging unexpanded `${...}` / `$VAR` references as dynamic.
func splitPosixEnvSplitString(raw string) (tokens []string, hasDynamic bool) {
	var (
		cur     strings.Builder
		hasTok  bool
		inQuote byte
	)
	flush := func() {
		if hasTok {
			tokens = append(tokens, cur.String())
			cur.Reset()
			hasTok = false
		}
	}
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inQuote == '\'' {
			if ch == '\\' && i+1 < len(raw) && (raw[i+1] == '\'' || raw[i+1] == '\\') {
				cur.WriteByte(raw[i+1])
				hasTok = true
				i++
				continue
			}
			if ch == '\'' {
				inQuote = 0
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if inQuote == '"' {
			if ch == '\\' && i+1 < len(raw) {
				i++
				switch raw[i] {
				case 'n':
					cur.WriteByte('\n')
				case 't':
					cur.WriteByte('\t')
				case 'r':
					cur.WriteByte('\r')
				default:
					cur.WriteByte(raw[i])
				}
				hasTok = true
				continue
			}
			if ch == '"' {
				inQuote = 0
				continue
			}
			if ch == '$' {
				hasDynamic = true
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		if ch == '\\' && i+1 < len(raw) {
			i++
			switch raw[i] {
			case '_':
				flush()
			case 'c':
				flush()
				return tokens, hasDynamic
			case 'n':
				cur.WriteByte('\n')
				hasTok = true
			case 't':
				cur.WriteByte('\t')
				hasTok = true
			case 'r':
				cur.WriteByte('\r')
				hasTok = true
			default:
				cur.WriteByte(raw[i])
				hasTok = true
			}
			continue
		}
		switch ch {
		case '\'', '"':
			inQuote = ch
			hasTok = true
		case ' ', '\t', '\r', '\n':
			flush()
		case '$':
			hasDynamic = true
			cur.WriteByte(ch)
			hasTok = true
		default:
			cur.WriteByte(ch)
			hasTok = true
		}
	}
	if inQuote != 0 {
		hasDynamic = true
	}
	flush()
	return tokens, hasDynamic
}

// expandPosixEnvArgs parses POSIX/GNU `env` options (including `-S` /
// `--split-string=`, `-u`, `-C`, `-i`, `VAR=VAL`, and `--`) and returns the
// unwrapped command argv along with whether dynamic `-S` interpolation was seen.
func expandPosixEnvArgs(args []string) (cmdArgv []string, hasDynamic bool) {
	cur := append([]string(nil), args...)
	for steps := 0; steps < 8 && len(cur) > 0; steps++ {
		idx := 0
		expanded := false
		for idx < len(cur) {
			t := strings.TrimSpace(cur[idx])
			if t == "" {
				idx++
				continue
			}
			if t == "--" {
				idx++
				return cur[idx:], hasDynamic
			}
			if t == "-" {
				idx++
				continue
			}
			if isPosixEnvAssignment(t) {
				idx++
				continue
			}
			if !strings.HasPrefix(t, "-") {
				return cur[idx:], hasDynamic
			}
			if strings.HasPrefix(t, "--") {
				switch {
				case t == "--split-string":
					if idx+1 >= len(cur) {
						return nil, true
					}
					splitToks, dyn := splitPosixEnvSplitString(cur[idx+1])
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(cur)-idx-2)
					next = append(next, splitToks...)
					next = append(next, cur[idx+2:]...)
					cur = next
					expanded = true
				case strings.HasPrefix(t, "--split-string="):
					splitToks, dyn := splitPosixEnvSplitString(strings.TrimPrefix(t, "--split-string="))
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(cur)-idx-1)
					next = append(next, splitToks...)
					next = append(next, cur[idx+1:]...)
					cur = next
					expanded = true
				case t == "--unset" || t == "--chdir" || t == "--argv0" ||
					t == "--block-signal" || t == "--default-signal" || t == "--ignore-signal":
					if idx+1 < len(cur) {
						idx += 2
					} else {
						idx++
					}
					continue
				default:
					idx++
					continue
				}
				if expanded {
					break
				}
				continue
			}
			j := 1
			for j < len(t) {
				switch t[j] {
				case 'i', '0', 'v':
					j++
				case 'u', 'C', 'a':
					if j+1 >= len(t) && idx+1 < len(cur) {
						idx++
					}
					j = len(t)
				case 'S':
					var payload string
					var restAfter []string
					if j+1 < len(t) {
						payload = t[j+1:]
						restAfter = cur[idx+1:]
					} else if idx+1 < len(cur) {
						payload = cur[idx+1]
						restAfter = cur[idx+2:]
					} else {
						return nil, true
					}
					splitToks, dyn := splitPosixEnvSplitString(payload)
					hasDynamic = hasDynamic || dyn
					next := make([]string, 0, len(splitToks)+len(restAfter))
					next = append(next, splitToks...)
					next = append(next, restAfter...)
					cur = next
					expanded = true
					j = len(t)
				default:
					j++
				}
			}
			if expanded {
				break
			}
			idx++
		}
		if !expanded {
			return nil, hasDynamic
		}
	}
	return cur, hasDynamic
}

// skipPosixExecPrefix skips POSIX/bash `exec` options including attached
// `-a<name>` and combined flag clusters (`-cl`, `-cafoo`, `-la foo`, `--`).
func skipPosixExecPrefix(argv []string, idx int) int {
	idx++
	for idx < len(argv) {
		t := strings.TrimSpace(argv[idx])
		if t == "--" {
			idx++
			break
		}
		if len(t) < 2 || t[0] != '-' {
			break
		}
		valid := true
		needsNext := false
		for j := 1; j < len(t); j++ {
			switch t[j] {
			case 'c', 'l':
				continue
			case 'a':
				if j+1 >= len(t) {
					needsNext = true
				}
				j = len(t)
			default:
				valid = false
			}
		}
		if !valid {
			break
		}
		idx++
		if needsNext && idx < len(argv) {
			idx++
		}
	}
	return idx
}

type posixExternalWrapperKind uint8

const (
	posixExtWrapNone posixExternalWrapperKind = iota
	posixExtWrapEnv
	posixExtWrapNohup
	posixExtWrapTimeout
	posixExtWrapNice
	posixExtWrapStdbuf
	posixExtWrapSetsid
	posixExtWrapFind
	posixExtWrapScript
	posixExtWrapWatch
	posixExtWrapFlock
	posixExtWrapBusybox
	posixExtWrapIonice
	posixExtWrapTaskset
	posixExtWrapPrlimit
	posixExtWrapSetarch
	posixExtWrapTime
	posixExtWrapUnbuffer
	posixExtWrapChrt
	posixExtWrapStrace
	posixExtWrapLtrace
	posixExtWrapFakeroot
	posixExtWrapUnshare
	posixExtWrapNsenter
	posixExtWrapRlwrap
)

func posixExternalWrapperKindForExe(exe string) posixExternalWrapperKind {
	switch normalizeWindowsLauncherBase(exe) {
	case "env":
		return posixExtWrapEnv
	case "nohup":
		return posixExtWrapNohup
	case "timeout":
		return posixExtWrapTimeout
	case "nice":
		return posixExtWrapNice
	case "stdbuf":
		return posixExtWrapStdbuf
	case "setsid":
		return posixExtWrapSetsid
	case "find":
		return posixExtWrapFind
	case "script":
		return posixExtWrapScript
	case "watch":
		return posixExtWrapWatch
	case "flock":
		return posixExtWrapFlock
	case "busybox":
		return posixExtWrapBusybox
	case "ionice":
		return posixExtWrapIonice
	case "taskset":
		return posixExtWrapTaskset
	case "prlimit":
		return posixExtWrapPrlimit
	case "setarch", "linux32", "linux64":
		return posixExtWrapSetarch
	case "time":
		return posixExtWrapTime
	case "unbuffer":
		return posixExtWrapUnbuffer
	case "chrt":
		return posixExtWrapChrt
	case "strace":
		return posixExtWrapStrace
	case "ltrace":
		return posixExtWrapLtrace
	case "fakeroot":
		return posixExtWrapFakeroot
	case "unshare":
		return posixExtWrapUnshare
	case "nsenter":
		return posixExtWrapNsenter
	case "rlwrap":
		return posixExtWrapRlwrap
	default:
		return posixExtWrapNone
	}
}

func isPosixExternalWrapper(exe string) bool {
	return posixExternalWrapperKindForExe(exe) != posixExtWrapNone
}

func analyzePosixSubcommandArgv(subArgv []string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth || len(subArgv) == 0 {
		return nil
	}
	stripped := stripPosixEnvAndPrefixes(subArgv)
	if len(stripped) == 0 {
		return nil
	}
	if strings.ContainsRune(stripped[0], '$') || tokenHasPosixCommandGlob(stripped[0]) || tokenHasBraceExpansionSyntax(stripped[0]) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic POSIX wrapped subcommand target")}
	}
	if isPosixXargsCommand(stripped[0]) {
		return analyzePosixXargsSegment(stripped, false, depth+1, allowTailFallback)
	}
	if subCands, handled := analyzeWindowsCommandInvocationWithFallback(stripped[0], stripped[1:], nil, depth+1, allowTailFallback); handled {
		return subCands
	}
	out := windowsDesktopCandidatesFromString(stripped[0], true)
	if isWindowsIndirectLauncher(stripped[0]) && len(stripped) > 1 {
		out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": stripped[1:]}, []string{stripped[0]}, allowTailFallback)...)
	} else {
		for _, arg := range stripped[1:] {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
		}
	}
	return out
}

func analyzePosixFindArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var out []*permission.Desktop
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		switch tok {
		case "-exec", "-execdir", "-ok", "-okdir":
			end := i + 1
			for end < len(args) {
				t := strings.TrimSpace(args[end])
				if t == ";" || t == "+" || t == `\;` {
					break
				}
				end++
			}
			subCmd := args[i+1 : end]
			i = end
			if len(subCmd) == 0 {
				continue
			}
			effCmd, prefixUnsafe := unwrapFindExecTransparentPrefix(subCmd)
			if prefixUnsafe || len(effCmd) == 0 {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec target"))
				continue
			}
			head := strings.TrimSpace(effCmd[0])
			if strings.Contains(head, "{}") || strings.ContainsRune(head, '$') {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec target"))
				continue
			}
			if windowsStructuredLauncherKindForExe(head) != winStructuredLauncherNone ||
				windowsWrapperKindForExe(head) != winWrapperNone ||
				isWindowsIndirectLauncher(head) ||
				isPosixScriptInterpreter(head) ||
				isPosixExternalWrapper(head) {
				interpKind := posixScriptInterpreterKindForExe(head)
				switch interpKind {
				case posixScriptInterpSed, posixScriptInterpAwk:
					if findExecHasUnsafePlaceholderForSedOrAwk(interpKind, effCmd[1:]) {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec placeholder in interpreter argument"))
					}
				case posixScriptInterpPython:
					if !isFindExecSafeCheckOnlyPython(effCmd[1:]) {
						for _, a := range effCmd[1:] {
							if strings.Contains(a, "{}") {
								out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec placeholder in python argument"))
								break
							}
						}
					}
				case posixScriptInterpNode:
					if !isFindExecSafeCheckOnlyNode(effCmd[1:]) {
						for _, a := range effCmd[1:] {
							if strings.Contains(a, "{}") {
								out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec placeholder in node argument"))
								break
							}
						}
					}
				default:
					for _, a := range effCmd[1:] {
						if strings.Contains(a, "{}") {
							out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec placeholder in launcher argument"))
							break
						}
					}
				}
			}
			if isPosixGitCommand(head) {
				for idxG, ga := range effCmd[1:] {
					t := strings.TrimSpace(ga)
					if (t == "-c" || t == "--config-env") && idxG+2 < len(effCmd) && strings.Contains(effCmd[idxG+2], "{}") {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec git config placeholder"))
						break
					}
					if (strings.HasPrefix(t, "-c") || strings.HasPrefix(t, "--config-env=")) && strings.Contains(t, "{}") {
						out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX find -exec git config placeholder"))
						break
					}
				}
			}
			out = append(out, analyzePosixSubcommandArgv(subCmd, depth+1, allowTailFallback)...)
		}
	}
	return out
}

func analyzePosixScriptArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		out         []*permission.Desktop
		cmdStr      string
		positionals []string
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			positionals = append(positionals, args[i+1:]...)
			break
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--command":
				if i+1 < len(args) {
					i++
					cmdStr = args[i]
				}
			case strings.HasPrefix(tok, "--command="):
				cmdStr = strings.TrimPrefix(tok, "--command=")
			case tok == "--log-in" || tok == "--log-out" || tok == "--log-io" ||
				tok == "--log-timing" || tok == "--echo" || tok == "--output-limit":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if strings.HasPrefix(tok, "-") && tok != "-" {
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c':
					if j+1 < len(tok) {
						cmdStr = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						cmdStr = args[i]
					}
					j = len(tok)
				case 'I', 'O', 'B', 'T', 'E', 'o':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				case 't':
					j = len(tok)
				}
			}
			continue
		}
		positionals = append(positionals, args[i])
	}
	if strings.TrimSpace(cmdStr) != "" {
		out = append(out, analyzePosixEmbeddedCommand(cmdStr, depth, allowTailFallback)...)
	} else if len(positionals) >= 2 {
		out = append(out, analyzePosixSubcommandArgv(positionals[1:], depth+1, allowTailFallback)...)
	}
	return out
}

func analyzePosixWatchArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	execMode := false
	cmdIdx := len(args)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			cmdIdx = i + 1
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			cmdIdx = i
			break
		}
		if strings.HasPrefix(tok, "--") {
			switch {
			case tok == "--exec":
				execMode = true
			case tok == "--interval" || tok == "--equexit":
				if i+1 < len(args) {
					i++
				}
			}
			continue
		}
		for j := 1; j < len(tok); j++ {
			switch tok[j] {
			case 'x':
				execMode = true
			case 'n', 'q':
				if j+1 >= len(tok) && i+1 < len(args) {
					i++
				}
				j = len(tok)
			}
		}
	}
	if cmdIdx >= len(args) {
		return nil
	}
	rem := args[cmdIdx:]
	if execMode {
		return analyzePosixSubcommandArgv(rem, depth+1, allowTailFallback)
	}
	return analyzePosixEmbeddedCommand(strings.Join(rem, " "), depth, allowTailFallback)
}

func analyzePosixFlockArgs(args []string, depth int, allowTailFallback bool) []*permission.Desktop {
	var (
		cmdStr string
		cmdIdx = -1
		sawPos = false
	)
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			if !sawPos {
				if i+2 < len(args) {
					cmdIdx = i + 2
				}
			} else if i+1 < len(args) {
				cmdIdx = i + 1
			}
			break
		}
		if !sawPos && strings.HasPrefix(tok, "-") && tok != "-" {
			if strings.HasPrefix(tok, "--") {
				switch {
				case tok == "--command":
					if i+1 < len(args) {
						i++
						cmdStr = args[i]
					}
				case strings.HasPrefix(tok, "--command="):
					cmdStr = strings.TrimPrefix(tok, "--command=")
				case tok == "--timeout" || tok == "--wait" || tok == "--conflict-exit-code":
					if i+1 < len(args) {
						i++
					}
				}
				continue
			}
			for j := 1; j < len(tok); j++ {
				switch tok[j] {
				case 'c':
					if j+1 < len(tok) {
						cmdStr = tok[j+1:]
					} else if i+1 < len(args) {
						i++
						cmdStr = args[i]
					}
					j = len(tok)
				case 'w', 'E':
					if j+1 >= len(tok) && i+1 < len(args) {
						i++
					}
					j = len(tok)
				}
			}
			continue
		}
		if !sawPos {
			sawPos = true
			continue
		}
		if tok == "-c" || tok == "--command" {
			if i+1 < len(args) {
				cmdStr = args[i+1]
			}
			break
		}
		if strings.HasPrefix(tok, "--command=") {
			cmdStr = strings.TrimPrefix(tok, "--command=")
			break
		}
		cmdIdx = i
		break
	}
	if strings.TrimSpace(cmdStr) != "" {
		return analyzePosixEmbeddedCommand(cmdStr, depth, allowTailFallback)
	}
	if cmdIdx >= 0 && cmdIdx < len(args) {
		return analyzePosixSubcommandArgv(args[cmdIdx:], depth+1, allowTailFallback)
	}
	return nil
}

func analyzePosixExternalWrapperWithFallback(exe string, args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	kind := posixExternalWrapperKindForExe(exe)
	if kind == posixExtWrapNone {
		return nil, false
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	switch kind {
	case posixExtWrapEnv:
		subCmd, envBindings, dyn := expandPosixEnvArgsWithBindings(args)
		var out []*permission.Desktop
		if dyn {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic POSIX env -S command expansion"))
		}
		targetExe := ""
		if len(subCmd) > 0 {
			targetExe = subCmd[0]
		}
		if len(envBindings) > 0 {
			envCands, _ := inspectPosixRuntimeEnvBindings(envBindings, targetExe, depth, allowTailFallback)
			out = append(out, envCands...)
		}
		out = append(out, analyzePosixSubcommandArgv(subCmd, depth+1, allowTailFallback)...)
		return out, true
	case posixExtWrapNohup, posixExtWrapTimeout, posixExtWrapNice, posixExtWrapStdbuf, posixExtWrapSetsid,
		posixExtWrapIonice, posixExtWrapTaskset, posixExtWrapPrlimit, posixExtWrapSetarch, posixExtWrapTime, posixExtWrapUnbuffer, posixExtWrapChrt,
		posixExtWrapStrace, posixExtWrapLtrace, posixExtWrapFakeroot, posixExtWrapUnshare, posixExtWrapNsenter, posixExtWrapRlwrap:
		full := append([]string{exe}, args...)
		nextIdx, matched := skipPosixExternalWrapperPrefix(full, 0)
		var out []*permission.Desktop
		targetExe := ""
		if matched && nextIdx < len(full) {
			targetExe = full[nextIdx]
		}
		if kind == posixExtWrapStrace {
			out = append(out, analyzePosixStraceExtra(args, targetExe, depth, allowTailFallback)...)
		} else if kind == posixExtWrapRlwrap {
			out = append(out, analyzePosixRlwrapExtra(args, depth, allowTailFallback)...)
		}
		if !matched || nextIdx >= len(full) {
			return out, true
		}
		return append(out, analyzePosixSubcommandArgv(full[nextIdx:], depth+1, allowTailFallback)...), true
	case posixExtWrapFind:
		return analyzePosixFindArgs(args, depth, allowTailFallback), true
	case posixExtWrapScript:
		return analyzePosixScriptArgs(args, depth, allowTailFallback), true
	case posixExtWrapWatch:
		return analyzePosixWatchArgs(args, depth, allowTailFallback), true
	case posixExtWrapFlock:
		return analyzePosixFlockArgs(args, depth, allowTailFallback), true
	case posixExtWrapBusybox:
		idx := 0
		if idx < len(args) && strings.TrimSpace(args[idx]) == "--" {
			idx++
		}
		if idx >= len(args) || strings.HasPrefix(strings.TrimSpace(args[idx]), "-") {
			return nil, true
		}
		return analyzePosixSubcommandArgv(args[idx:], depth+1, allowTailFallback), true
	default:
		return nil, false
	}
}
