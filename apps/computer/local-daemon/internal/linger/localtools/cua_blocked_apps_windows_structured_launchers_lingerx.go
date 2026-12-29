package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type windowsStructuredLauncherKind uint8

const (
	winStructuredLauncherNone windowsStructuredLauncherKind = iota
	winStructuredLauncherTar
	winStructuredLauncherSSH
	winStructuredLauncherSFTP
	winStructuredLauncherSCP
	winStructuredLauncherSudo
)

func windowsStructuredLauncherKindForBase(base string) windowsStructuredLauncherKind {
	switch base {
	case "tar":
		return winStructuredLauncherTar
	case "ssh":
		return winStructuredLauncherSSH
	case "sftp":
		return winStructuredLauncherSFTP
	case "scp":
		return winStructuredLauncherSCP
	case "sudo":
		return winStructuredLauncherSudo
	default:
		return winStructuredLauncherNone
	}
}

func stripWindowsLauncherSuffixes(base string) string {
	b := strings.TrimRight(strings.ToLower(stripWindowsEnvVarWrapper(base)), ". \t")
	for {
		stripped := false
		for _, suffix := range windowsExecOrShortcutSuffixes {
			if strings.HasSuffix(b, suffix) {
				b = strings.TrimRight(strings.TrimSuffix(b, suffix), ". \t")
				stripped = true
				break
			}
		}
		if !stripped {
			return b
		}
	}
}

func windowsStructuredLauncherKindForExe(raw string) windowsStructuredLauncherKind {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return winStructuredLauncherNone
	}
	// Resolve the full executable path/basename directly without splitting on
	// spaces so paths like `C:\Program Files\OpenSSH\ssh.exe` match while
	// multi-token command lines like `tar.exe -cf NUL -I1Password` are split
	// into argv segments instead of treated as bare executables.
	unescaped := stripWindowsShellEscapes(trimmed)
	directBase := strings.ToLower(permission.NormalizeWindowsAppPathBase(unescaped))
	if directBase != "" && !strings.ContainsAny(directBase, " \t") {
		if kind := windowsStructuredLauncherKindForBase(stripWindowsLauncherSuffixes(directBase)); kind != winStructuredLauncherNone {
			return kind
		}
	}
	if !strings.ContainsAny(trimmed, " \t") {
		if kind := windowsStructuredLauncherKindForBase(normalizeWindowsLauncherBase(trimmed)); kind != winStructuredLauncherNone {
			return kind
		}
	}
	if strings.Contains(unescaped, "~") {
		if longPath := strings.TrimSpace(windowsResolveLongPath(unescaped)); longPath != "" && !strings.EqualFold(longPath, unescaped) {
			return windowsStructuredLauncherKindForExe(longPath)
		}
	}
	return winStructuredLauncherNone
}

func isWindowsTarOldStyleBundle(tok string) bool {
	if tok == "" || len(tok) > 12 || tok[0] == '-' {
		return false
	}
	hasMode := false
	for i := 0; i < len(tok); i++ {
		ch := tok[i]
		if strings.IndexByte("cxtru", ch) >= 0 {
			hasMode = true
		}
		if strings.IndexByte("cxtruvpkmoPhLHnOqwzjJZaSWBIfCbTXs", ch) < 0 {
			return false
		}
	}
	return hasMode
}

func isWindowsTarLongDataValueFlag(lowName string) bool {
	switch lowName {
	case "file", "directory", "cd", "files-from", "exclude", "exclude-from",
		"include", "options", "format", "strip-components", "blocking-factor",
		"block-size", "tape-length", "label", "newer", "newer-mtime",
		"newer-than", "older", "older-mtime", "older-than", "uid", "uname",
		"gid", "gname", "mtime", "passphrase", "add-file", "listed-incremental",
		"checkpoint", "record-size", "suffix", "transform", "xform", "group",
		"owner", "mode", "pax-option", "sparse-version", "quoting-style",
		"verbosity", "substitute":
		return true
	default:
		return false
	}
}

func extractWindowsTarCommandArgs(args []string) []string {
	var cmds []string
	i := 0
	if len(args) > 0 {
		first := stripWindowsShellEscapes(unwrapMatchingQuotes(strings.TrimSpace(args[0])))
		if isWindowsTarOldStyleBundle(first) {
			nextArg := 1
			for j := 0; j < len(first); j++ {
				ch := first[j]
				switch {
				case ch == 'I':
					if nextArg < len(args) {
						cmds = append(cmds, args[nextArg])
						nextArg++
					}
				case strings.IndexByte("fCbTXs", ch) >= 0:
					if nextArg < len(args) {
						nextArg++
					}
				}
			}
			i = nextArg
		}
	}

	for ; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" {
			continue
		}
		tok := unwrapMatchingQuotes(rawArg)
		if tok == "--" {
			break
		}
		cleanTok := stripWindowsShellEscapes(tok)
		if strings.HasPrefix(cleanTok, "--") {
			name, val, hasEq := strings.Cut(cleanTok[2:], "=")
			lowName := strings.ToLower(strings.TrimSpace(name))
			rawVal := ""
			if hasEq {
				if eqIdx := strings.IndexByte(tok, '='); eqIdx >= 0 {
					rawVal = strings.TrimSpace(tok[eqIdx+1:])
				} else {
					rawVal = strings.TrimSpace(val)
				}
			}
			switch lowName {
			case "use-compress-program", "rsh-command", "to-command", "info-script", "new-volume-script":
				if hasEq {
					if rawVal != "" {
						cmds = append(cmds, rawVal)
					}
				} else if i+1 < len(args) {
					i++
					cmds = append(cmds, args[i])
				}
			case "checkpoint-action":
				actionVal := rawVal
				if !hasEq && i+1 < len(args) {
					i++
					actionVal = strings.TrimSpace(unwrapMatchingQuotes(args[i]))
				}
				if len(actionVal) > 5 && strings.EqualFold(actionVal[:5], "exec=") {
					if execCmd := strings.TrimSpace(actionVal[5:]); execCmd != "" {
						cmds = append(cmds, execCmd)
					}
				}
			default:
				if !hasEq && isWindowsTarLongDataValueFlag(lowName) && i+1 < len(args) {
					i++
				}
			}
			continue
		}
		if len(cleanTok) >= 2 && cleanTok[0] == '-' {
			for j := 1; j < len(cleanTok); j++ {
				ch := cleanTok[j]
				if ch == 'I' {
					if j+1 < len(cleanTok) {
						val := strings.TrimSpace(strings.TrimPrefix(cleanTok[j+1:], "="))
						if val != "" {
							cmds = append(cmds, val)
						}
					} else if i+1 < len(args) {
						i++
						cmds = append(cmds, args[i])
					}
					break
				}
				if strings.IndexByte("fCbTXs", ch) >= 0 {
					if j+1 >= len(cleanTok) && i+1 < len(args) {
						i++
					}
					break
				}
			}
		}
	}
	return cmds
}

func extractOpenSSHCommandDirective(optVal string) (string, bool) {
	s := unwrapMatchingQuotes(strings.TrimSpace(optVal))
	if s == "" {
		return "", false
	}
	delim := strings.IndexAny(s, "= \t")
	if delim <= 0 {
		return "", false
	}
	key := strings.ToLower(strings.TrimSpace(s[:delim]))
	rest := strings.TrimSpace(s[delim:])
	if strings.HasPrefix(rest, "=") {
		rest = strings.TrimSpace(rest[1:])
	}
	if rest == "" {
		return "", false
	}
	switch key {
	case "proxycommand", "localcommand", "knownhostscommand", "remotecommand", "matchexec":
		return rest, true
	case "match":
		if len(rest) > 4 && strings.EqualFold(rest[:4], "exec") {
			after := rest[4:]
			if after[0] == '=' || after[0] == ' ' || after[0] == '\t' {
				after = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(after), "="))
				if after != "" {
					return after, true
				}
			}
		}
		return "", false
	default:
		return "", false
	}
}

func extractWindowsOpenSSHCommandArgs(kind windowsStructuredLauncherKind, args []string) []string {
	var (
		dataFlags  string
		allowSD    bool
		stopAtDest bool
	)
	switch kind {
	case winStructuredLauncherSSH:
		// OpenSSH ssh.c optstring: 1246AaCfGgKkMNnqsTtVvXxYyB:b:c:D:E:e:F:I:i:J:L:l:m:O:o:p:Q:R:S:W:w:
		dataFlags = "BbcDEeFIiJLlmOpQRSWw"
		allowSD = false
		stopAtDest = true
	case winStructuredLauncherSFTP:
		// OpenSSH sftp.c optstring: 1246aCfpqrvB:b:c:D:F:i:J:l:o:P:R:S:s:
		dataFlags = "BbcFiJlPRs"
		allowSD = true
		stopAtDest = false
	case winStructuredLauncherSCP:
		// OpenSSH scp.c optstring: 12346ABCTdfOpqrvCc:D:F:i:J:l:o:P:S:X:
		dataFlags = "cFiJlPX"
		allowSD = true
		stopAtDest = false
	default:
		return nil
	}

	var cmds []string
	for i := 0; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" {
			continue
		}
		tok := unwrapMatchingQuotes(rawArg)
		if tok == "--" {
			break
		}
		cleanTok := stripWindowsShellEscapes(tok)
		if len(cleanTok) < 2 || cleanTok[0] != '-' || cleanTok[1] == '-' {
			if stopAtDest {
				break
			}
			continue
		}
		for j := 1; j < len(cleanTok); j++ {
			ch := cleanTok[j]
			if ch == 'o' {
				var optVal string
				if j+1 < len(cleanTok) {
					optVal = strings.TrimSpace(strings.TrimPrefix(cleanTok[j+1:], "="))
				} else if i+1 < len(args) {
					i++
					optVal = args[i]
				}
				if cmd, ok := extractOpenSSHCommandDirective(optVal); ok {
					cmds = append(cmds, cmd)
				}
				break
			}
			if allowSD && (ch == 'S' || ch == 'D') {
				var prog string
				if j+1 < len(cleanTok) {
					prog = strings.TrimSpace(strings.TrimPrefix(cleanTok[j+1:], "="))
				} else if i+1 < len(args) {
					i++
					prog = args[i]
				}
				if prog != "" {
					cmds = append(cmds, prog)
				}
				break
			}
			if strings.IndexByte(dataFlags, ch) >= 0 {
				if j+1 >= len(cleanTok) && i+1 < len(args) {
					i++
				}
				break
			}
		}
	}
	return cmds
}

func isWindowsSudoLongValueFlag(lowName string) bool {
	switch lowName {
	case "chdir", "user", "group", "prompt", "close-from", "command-timeout",
		"chroot", "host", "other-user", "role", "type", "askpass":
		return true
	default:
		return false
	}
}

func consumesNextWindowsSudoShortFlagArg(shortBody string) bool {
	for i := 0; i < len(shortBody); i++ {
		ch := shortBody[i]
		if ch == '=' {
			return false
		}
		if strings.IndexByte("DugpCTR", ch) >= 0 {
			return i == len(shortBody)-1
		}
	}
	return false
}

func parseWindowsSudoCommand(args []string) (targetExe string, targetArgs []string, hasTarget bool) {
	afterRun := false
	for i := 0; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" {
			continue
		}
		tok := unwrapMatchingQuotes(rawArg)
		if tok == "--" {
			if i+1 < len(args) {
				return args[i+1], args[i+2:], true
			}
			return "", nil, false
		}
		if strings.HasPrefix(tok, "--") {
			flagName := strings.ToLower(tok[2:])
			if strings.ContainsRune(flagName, '=') {
				continue
			}
			if isWindowsSudoLongValueFlag(flagName) && i+1 < len(args) {
				i++
			}
			continue
		}
		if len(tok) >= 2 && tok[0] == '-' {
			if consumesNextWindowsSudoShortFlagArg(tok[1:]) && i+1 < len(args) {
				i++
			}
			continue
		}
		if !afterRun {
			switch strings.ToLower(tok) {
			case "run":
				if i+1 < len(args) {
					afterRun = true
					continue
				}
				return "", nil, false
			case "config", "help":
				return "", nil, false
			}
		}
		return args[i], args[i+1:], true
	}
	return "", nil, false
}

func isSingleStructuredCommandOptionArg(kind windowsStructuredLauncherKind, raw string) bool {
	tok := stripWindowsShellEscapes(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	low := strings.ToLower(tok)
	switch kind {
	case winStructuredLauncherTar:
		return strings.HasPrefix(low, "--use-compress-program=") ||
			strings.HasPrefix(low, "--rsh-command=") ||
			strings.HasPrefix(low, "--to-command=") ||
			strings.HasPrefix(low, "--info-script=") ||
			strings.HasPrefix(low, "--new-volume-script=") ||
			strings.HasPrefix(low, "--checkpoint-action=") ||
			(len(tok) >= 3 && tok[0] == '-' && tok[1] == 'I')
	case winStructuredLauncherSSH:
		return len(tok) >= 3 && tok[0] == '-' && tok[1] == 'o'
	case winStructuredLauncherSFTP, winStructuredLauncherSCP:
		return len(tok) >= 3 && tok[0] == '-' && (tok[1] == 'o' || tok[1] == 'S' || tok[1] == 'D')
	default:
		return false
	}
}

func analyzeWindowsEmbeddedCommandString(cmdStr string, depth int) []*permission.Desktop {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(cmdStr))
	if trimmed == "" || depth > 4 {
		return nil
	}
	return extractWindowsCommandArgCandidates(trimmed, true, depth)
}

func analyzeWindowsStructuredLauncherArgs(kind windowsStructuredLauncherKind, args []string, depth int) []*permission.Desktop {
	if depth > 4 || len(args) == 0 {
		return nil
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t&|;\r\n") && !isSingleStructuredCommandOptionArg(kind, args[0]) {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) > 0 {
			var out []*permission.Desktop
			firstSeg := segs[0]
			firstArgv := firstSeg.argv
			if len(firstArgv) > 0 && windowsStructuredLauncherKindForExe(firstArgv[0]) == kind {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(firstArgv[0], true)...)
				firstArgv = firstArgv[1:]
			}
			out = append(out, analyzeWindowsStructuredLauncherArgv(kind, firstArgv, depth)...)
			if firstSeg.unsafeMeta {
				out = append(out, extractWindowsCommandArgCandidatesPlain(firstSeg.rawText, true, depth+1)...)
			}
			for _, extra := range segs[1:] {
				out = append(out, analyzeWindowsShellSegment(extra, winShellDialectCmd, depth+1)...)
			}
			return out
		}
	}
	return analyzeWindowsStructuredLauncherArgv(kind, args, depth)
}

func analyzeWindowsStructuredLauncherArgv(kind windowsStructuredLauncherKind, args []string, depth int) []*permission.Desktop {
	if depth > 4 || len(args) == 0 {
		return nil
	}
	switch kind {
	case winStructuredLauncherTar:
		var out []*permission.Desktop
		for _, cmdStr := range extractWindowsTarCommandArgs(args) {
			out = append(out, analyzeWindowsEmbeddedCommandString(cmdStr, depth+1)...)
		}
		return out
	case winStructuredLauncherSSH, winStructuredLauncherSFTP, winStructuredLauncherSCP:
		var out []*permission.Desktop
		for _, cmdStr := range extractWindowsOpenSSHCommandArgs(kind, args) {
			out = append(out, analyzeWindowsEmbeddedCommandString(cmdStr, depth+1)...)
		}
		return out
	case winStructuredLauncherSudo:
		targetExe, targetArgs, hasTarget := parseWindowsSudoCommand(args)
		if !hasTarget {
			return nil
		}
		var out []*permission.Desktop
		out = append(out, windowsDesktopCandidatesFromString(targetExe, true)...)
		if len(targetArgs) == 0 {
			return out
		}
		if subCands, subHandled := analyzeWindowsCommandInvocation(targetExe, targetArgs, depth+1); subHandled {
			out = append(out, subCands...)
			return out
		}
		if isWindowsIndirectLauncher(targetExe) {
			out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"arguments": targetArgs}, []string{targetExe})...)
			return out
		}
		for _, arg := range targetArgs {
			out = append(out, extractWindowsCommandArgCandidatesPlain(arg, false, depth+1)...)
		}
		return out
	default:
		return nil
	}
}
