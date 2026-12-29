package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxWindowsCommandInspectDepth = 8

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
	if tok == "" || len(tok) > 64 || tok[0] == '-' {
		return false
	}
	hasMode := false
	for i := 0; i < len(tok); i++ {
		ch := tok[i]
		isLetter := (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
		isTapeDigit := ch >= '0' && ch <= '7'
		if !isLetter && !isTapeDigit {
			return false
		}
		if strings.IndexByte("cxtruAd", ch) >= 0 {
			hasMode = true
		}
	}
	return hasMode
}

func isBsdtarSubstitutionPattern(arg string) bool {
	s := unwrapMatchingQuotes(strings.TrimSpace(arg))
	if len(s) < 3 {
		return false
	}
	delim := s[0]
	if delim == '-' || (delim >= 'a' && delim <= 'z') || (delim >= 'A' && delim <= 'Z') || (delim >= '0' && delim <= '9') {
		return false
	}
	return strings.Count(s, string(delim)) >= 3
}

func isWindowsTarLongDataValueFlag(lowName string) bool {
	switch lowName {
	case "file", "directory", "cd", "files-from", "exclude", "exclude-from",
		"include", "options", "format", "strip-components", "blocking-factor",
		"block-size", "tape-length", "label", "newer", "newer-mtime",
		"newer-than", "older", "older-mtime", "older-than", "uid", "uname",
		"gid", "gname", "mtime", "passphrase", "add-file", "listed-incremental",
		"record-size", "suffix", "transform", "xform", "group",
		"owner", "mode", "pax-option", "sparse-version", "quoting-style",
		"verbosity", "substitute":
		return true
	default:
		return false
	}
}

type windowsTarLongCommandKind uint8

const (
	winTarLongCmdNone windowsTarLongCommandKind = iota
	winTarLongCmdExec
	winTarLongCmdCheckpointAction
)

func isUnambiguousOptionPrefix(cand, full string, minLen int) bool {
	return len(cand) >= minLen && len(cand) <= len(full) && full[:len(cand)] == cand
}

// matchWindowsTarLongCommandOption matches bsdtar/GNU tar command-bearing long
// options and their unambiguous prefixes without colliding with benign flags
// such as --to-stdout, --index-file, --incremental, --newer*, or --checkpoint.
func matchWindowsTarLongCommandOption(lowName string) windowsTarLongCommandKind {
	switch {
	case isUnambiguousOptionPrefix(lowName, "use-compress-program", 2):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "rsh-command", 3):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "to-command", 4):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "info-script", 3):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "new-volume-script", 5):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "checkpoint-action", 11):
		return winTarLongCmdCheckpointAction
	default:
		return winTarLongCmdNone
	}
}

func processWindowsTarLongOption(rawBody string, args []string, idx *int, cmds *[]string) {
	tok := unwrapMatchingQuotes(strings.TrimSpace(rawBody))
	if tok == "" {
		return
	}
	cleanTok := stripWindowsShellEscapes(tok)
	name, val, hasEq := strings.Cut(cleanTok, "=")
	lowName := strings.ToLower(strings.TrimSpace(name))
	rawVal := ""
	if hasEq {
		if eqIdx := strings.IndexByte(tok, '='); eqIdx >= 0 {
			rawVal = strings.TrimSpace(tok[eqIdx+1:])
		} else {
			rawVal = strings.TrimSpace(val)
		}
	}
	switch matchWindowsTarLongCommandOption(lowName) {
	case winTarLongCmdExec:
		if hasEq {
			if rawVal != "" {
				*cmds = append(*cmds, rawVal)
			}
		} else if *idx+1 < len(args) {
			*idx++
			*cmds = append(*cmds, args[*idx])
		}
	case winTarLongCmdCheckpointAction:
		actionVal := rawVal
		if !hasEq && *idx+1 < len(args) {
			*idx++
			actionVal = args[*idx]
		}
		actionVal = unwrapMatchingQuotes(strings.TrimSpace(actionVal))
		if actKey, actRest, hasActEq := strings.Cut(actionVal, "="); hasActEq &&
			strings.EqualFold(strings.TrimSpace(stripQuoteChars(actKey)), "exec") {
			if execCmd := unwrapMatchingQuotes(strings.TrimSpace(actRest)); execCmd != "" {
				*cmds = append(*cmds, execCmd)
			}
		}
	default:
		if !hasEq && isWindowsTarLongDataValueFlag(lowName) && *idx+1 < len(args) {
			*idx++
		}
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
				case ch == 'I' || ch == 'F':
					if nextArg < len(args) {
						cmds = append(cmds, args[nextArg])
						nextArg++
					}
				case ch == 'W':
					if nextArg < len(args) {
						cur := nextArg
						processWindowsTarLongOption(args[cur], args, &cur, &cmds)
						nextArg = cur + 1
					}
				case ch == 's':
					if nextArg < len(args) && isBsdtarSubstitutionPattern(args[nextArg]) {
						nextArg++
					}
				case strings.IndexByte("fCbTXKVN", ch) >= 0:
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
			rawBody := strings.TrimPrefix(tok, "--")
			if rawBody == tok {
				rawBody = cleanTok[2:]
			}
			processWindowsTarLongOption(rawBody, args, &i, &cmds)
			continue
		}
		if len(cleanTok) >= 2 && cleanTok[0] == '-' {
			for j := 1; j < len(cleanTok); j++ {
				ch := cleanTok[j]
				if ch == 'I' || ch == 'F' {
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
				if ch == 'W' {
					var longBody string
					if j+1 < len(cleanTok) {
						if rawPos := strings.IndexByte(tok, 'W'); rawPos >= 0 && rawPos+1 < len(tok) {
							longBody = strings.TrimSpace(strings.TrimPrefix(tok[rawPos+1:], "="))
						} else {
							longBody = strings.TrimSpace(strings.TrimPrefix(cleanTok[j+1:], "="))
						}
					} else if i+1 < len(args) {
						i++
						longBody = args[i]
					}
					processWindowsTarLongOption(longBody, args, &i, &cmds)
					break
				}
				if ch == 's' {
					if j+1 < len(cleanTok) {
						nextCh := cleanTok[j+1]
						isLetter := (nextCh >= 'a' && nextCh <= 'z') || (nextCh >= 'A' && nextCh <= 'Z')
						if !isLetter {
							break
						}
						continue
					}
					if i+1 < len(args) && isBsdtarSubstitutionPattern(args[i+1]) {
						i++
					}
					break
				}
				if strings.IndexByte("fCbTXKVN", ch) >= 0 {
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

func stripQuoteChars(s string) string {
	if !strings.ContainsAny(s, `"'`) {
		return s
	}
	return strings.NewReplacer(`"`, "", `'`, "").Replace(s)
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
	key := strings.ToLower(strings.TrimSpace(stripQuoteChars(s[:delim])))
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
		subDelim := strings.IndexAny(rest, "= \t")
		if subDelim > 0 {
			subKey := strings.ToLower(strings.TrimSpace(stripQuoteChars(rest[:subDelim])))
			if subKey == "exec" {
				after := strings.TrimSpace(rest[subDelim:])
				after = strings.TrimSpace(strings.TrimPrefix(after, "="))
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
		// OpenSSH ssh.c optstring: 1246AaCfGgKkMNnqsTtVvXxYyB:b:c:D:E:e:F:I:i:J:L:l:m:O:o:P:p:Q:R:S:W:w:
		dataFlags = "BbcDEeFIiJLlmOPpQRSWw"
		allowSD = false
		stopAtDest = true
	case winStructuredLauncherSFTP:
		// OpenSSH sftp.c optstring: 1246aCfpqrvB:b:c:D:F:i:J:l:o:P:R:S:s:X:
		dataFlags = "BbcFiJlPRsX"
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
					if rawPos := strings.IndexByte(tok, 'o'); rawPos >= 0 && rawPos+1 < len(tok) {
						optVal = strings.TrimSpace(strings.TrimPrefix(tok[rawPos+1:], "="))
					} else {
						optVal = strings.TrimSpace(strings.TrimPrefix(cleanTok[j+1:], "="))
					}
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

// isWindowsSudoLongValueFlag reports only long sudo options that take a
// mandatory separate argument. Boolean flags such as --askpass, --inline,
// --new-window, --disable-input, and --preserve-env (without =) are excluded.
func isWindowsSudoLongValueFlag(lowName string) bool {
	switch lowName {
	case "chdir", "user", "group", "prompt", "close-from", "command-timeout",
		"chroot", "host", "other-user", "role", "type":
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
		if strings.IndexByte("DugpCTRUrt", ch) >= 0 {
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
	if strings.HasPrefix(tok, "--") {
		if name, _, hasEq := strings.Cut(tok[2:], "="); hasEq {
			return kind == winStructuredLauncherTar && matchWindowsTarLongCommandOption(strings.ToLower(strings.TrimSpace(name))) != winTarLongCmdNone
		}
	}
	switch kind {
	case winStructuredLauncherTar:
		return len(tok) >= 3 && tok[0] == '-' && (tok[1] == 'I' || tok[1] == 'F' || tok[1] == 'W')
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
	if trimmed == "" {
		return nil
	}
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlain(trimmed, true, 0)
	}
	return extractWindowsCommandArgCandidates(trimmed, true, depth)
}

func analyzeWindowsStructuredLauncherArgs(kind windowsStructuredLauncherKind, args []string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 0 {
		return nil, true
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t&|;\r\n<>") && !isSingleStructuredCommandOptionArg(kind, args[0]) {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) > 0 {
			var out []*permission.Desktop
			firstSeg := segs[0]
			firstArgv := firstSeg.argv
			if len(firstArgv) > 0 && windowsStructuredLauncherKindForExe(firstArgv[0]) == kind {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(firstArgv[0], true)...)
				firstArgv = firstArgv[1:]
			}
			cands, ok := analyzeWindowsStructuredLauncherArgv(kind, firstArgv, depth)
			if !ok {
				return nil, false
			}
			out = append(out, cands...)
			if firstSeg.unsafeMeta {
				out = append(out, extractWindowsCommandArgCandidatesPlain(firstSeg.rawText, true, 0)...)
			}
			for _, extra := range segs[1:] {
				extraCands, extraOK := analyzeWindowsShellSegment(extra, winShellDialectCmd, depth+1)
				if !extraOK {
					out = append(out, extractWindowsCommandArgCandidatesPlain(extra.rawText, true, 0)...)
				} else {
					out = append(out, extraCands...)
				}
			}
			return out, true
		}
	}
	return analyzeWindowsStructuredLauncherArgv(kind, args, depth)
}

func analyzeWindowsStructuredLauncherArgv(kind windowsStructuredLauncherKind, args []string, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 0 {
		return nil, true
	}
	switch kind {
	case winStructuredLauncherTar:
		var out []*permission.Desktop
		for _, cmdStr := range extractWindowsTarCommandArgs(args) {
			out = append(out, analyzeWindowsEmbeddedCommandString(cmdStr, depth+1)...)
		}
		return out, true
	case winStructuredLauncherSSH, winStructuredLauncherSFTP, winStructuredLauncherSCP:
		var out []*permission.Desktop
		for _, cmdStr := range extractWindowsOpenSSHCommandArgs(kind, args) {
			out = append(out, analyzeWindowsEmbeddedCommandString(cmdStr, depth+1)...)
		}
		return out, true
	case winStructuredLauncherSudo:
		targetExe, targetArgs, hasTarget := parseWindowsSudoCommand(args)
		if !hasTarget {
			return nil, true
		}
		var out []*permission.Desktop
		out = append(out, windowsDesktopCandidatesFromString(targetExe, true)...)
		if len(targetArgs) == 0 {
			return out, true
		}
		if subCands, subHandled := analyzeWindowsCommandInvocation(targetExe, targetArgs, depth+1); subHandled {
			out = append(out, subCands...)
			return out, true
		}
		if isWindowsIndirectLauncher(targetExe) {
			out = append(out, windowsDesktopCandidatesFromLaunchPayload(map[string]any{"arguments": targetArgs}, []string{targetExe})...)
			return out, true
		}
		for _, arg := range targetArgs {
			out = append(out, extractWindowsCommandArgCandidatesPlain(arg, false, depth+1)...)
		}
		return out, true
	default:
		return nil, false
	}
}
