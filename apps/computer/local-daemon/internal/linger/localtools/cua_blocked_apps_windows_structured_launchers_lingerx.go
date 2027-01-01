package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxWindowsCommandInspectDepth = 32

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
	if len(trimmed) > 64 && !strings.ContainsAny(trimmed, `\/"'^`+"`"+` \t~`) {
		return winStructuredLauncherNone
	}
	trimmed = foldWindowsInlineDoubleQuotes(trimmed)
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

func isUnambiguousOptionPrefix(cand, full string, minLen int) bool {
	return len(cand) >= minLen && len(cand) <= len(full) && full[:len(cand)] == cand
}

func stripQuoteChars(s string) string {
	if !strings.ContainsAny(s, `"'`) {
		return s
	}
	return strings.NewReplacer(`"`, "", `'`, "").Replace(s)
}

// normalizeOptionTokenForPrefix strips embedded quote characters from the
// option-flag head (up to the first '=' or whitespace) so tokens such as
// `--"us"=1Password`, `"--us"=1Password`, `"-I"1Password`, `"-o"ProxyCommand=1Password`,
// and `"-S"1Password` normalize cleanly while keeping quoted values intact.
func normalizeOptionTokenForPrefix(raw string) string {
	tok := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if tok == "" {
		return ""
	}
	cut := strings.IndexAny(tok, "= \t")
	if cut < 0 {
		return stripQuoteChars(tok)
	}
	return stripQuoteChars(tok[:cut]) + tok[cut:]
}

func isWindowsTarOldStyleBundle(tok string) bool {
	if tok == "" || tok[0] == '-' {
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

// isBsdtarSubstitutionPattern reports whether arg matches bsdtar's
// `<delim>old<delim>new<delim>[flags]` substitution syntax (including escaped
// delimiters such as `/a\/b/c/` and trailing flags `gpshHrRSbi0-9`) without
// swallowing command-bearing flags such as `-I1Password`, `-F1Password`, `-W...`,
// or `--...`.
func isBsdtarSubstitutionPattern(arg string) bool {
	s := unwrapMatchingQuotes(strings.TrimSpace(arg))
	if len(s) < 3 || strings.HasPrefix(s, "--") {
		return false
	}
	delim := s[0]
	count := 1
	secondDelim := -1
	lastDelim := -1
	for i := 1; i < len(s); i++ {
		if s[i] == '\\' && i+1 < len(s) {
			i++
			continue
		}
		if s[i] == delim {
			count++
			if count == 2 {
				secondDelim = i
			}
			if count == 3 {
				lastDelim = i
				break
			}
		}
	}
	if count < 3 || lastDelim < 2 {
		return false
	}
	if delim == '-' && secondDelim > 1 && strings.ContainsAny(s[1:secondDelim], "IFW") {
		return false
	}
	for i := lastDelim + 1; i < len(s); i++ {
		if strings.IndexByte("gpshHrRSbi0123456789", s[i]) < 0 {
			return false
		}
	}
	return true
}

func isWindowsTarLongDataValueFlag(lowName string) bool {
	switch lowName {
	case "file", "directory", "cd", "files-from", "exclude", "exclude-from",
		"exclude-tag", "exclude-tag-all", "exclude-tag-under",
		"include", "index-file", "options", "format", "strip-components",
		"blocking-factor", "block-size", "tape-length", "label",
		"newer", "newer-mtime", "newer-than", "newer-mtime-than",
		"older", "older-mtime", "older-than", "older-mtime-than",
		"after-date", "uid", "uname", "gid", "gname", "mtime",
		"passphrase", "add-file", "listed-incremental", "record-size",
		"suffix", "transform", "xform", "group", "owner", "owner-map",
		"group-map", "mode", "pax-option", "sparse-version", "quoting-style",
		"verbosity", "substitute", "starting-file", "volno-file",
		"xattrs-include", "xattrs-exclude", "warning", "sort", "hole-detection":
		return true
	default:
		return isUnambiguousOptionPrefix(lowName, "directory", 3) ||
			isUnambiguousOptionPrefix(lowName, "options", 3) ||
			isUnambiguousOptionPrefix(lowName, "files-from", 5) ||
			isUnambiguousOptionPrefix(lowName, "exclude-from", 9) ||
			isUnambiguousOptionPrefix(lowName, "format", 3) ||
			isUnambiguousOptionPrefix(lowName, "include", 3) ||
			isUnambiguousOptionPrefix(lowName, "strip-components", 5) ||
			isUnambiguousOptionPrefix(lowName, "passphrase", 4) ||
			isUnambiguousOptionPrefix(lowName, "newer-than", 7) ||
			isUnambiguousOptionPrefix(lowName, "newer-mtime-than", 13) ||
			isUnambiguousOptionPrefix(lowName, "older-than", 7) ||
			isUnambiguousOptionPrefix(lowName, "older-mtime-than", 13) ||
			isUnambiguousOptionPrefix(lowName, "block-size", 7) ||
			isUnambiguousOptionPrefix(lowName, "blocking-factor", 8)
	}
}

type windowsTarLongCommandKind uint8

const (
	winTarLongCmdNone windowsTarLongCommandKind = iota
	winTarLongCmdExec
	winTarLongCmdCheckpointAction
)

// matchWindowsTarLongCommandOption matches bsdtar/GNU tar command-bearing long
// options and their unambiguous prefixes without colliding with benign flags
// such as --to-stdout, --index-file, --incremental, --newer*, or --checkpoint.
func matchWindowsTarLongCommandOption(lowName string) windowsTarLongCommandKind {
	switch {
	case isUnambiguousOptionPrefix(lowName, "use-compress-program", 2):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "rsh-command", 2):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "rmt-command", 2):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "to-command", 4):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "info-script", 3):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "new-volume-script", 4):
		return winTarLongCmdExec
	case isUnambiguousOptionPrefix(lowName, "checkpoint-action", 11):
		return winTarLongCmdCheckpointAction
	default:
		return winTarLongCmdNone
	}
}

// matchWindowsTarWCommandOption matches ONLY command-bearing long options
// supported by bsdtar's `-W` carrier (`use-compress-program`, unambiguous from
// `us`). GNU-only options such as `info-script` do not exist in bsdtar, while
// GNU tar treats `-W` as boolean `--verify`.
func matchWindowsTarWCommandOption(lowName string) windowsTarLongCommandKind {
	if isUnambiguousOptionPrefix(lowName, "use-compress-program", 2) {
		return winTarLongCmdExec
	}
	return winTarLongCmdNone
}

func looksLikeWindowsTarWLongOption(cand string) bool {
	s := normalizeOptionTokenForPrefix(cand)
	if s == "" || strings.HasPrefix(s, "-") {
		return false
	}
	if name, _, hasEq := strings.Cut(s, "="); hasEq {
		lowName := asciiLowerString(strings.TrimSpace(stripQuoteChars(name)))
		return matchWindowsTarWCommandOption(lowName) != winTarLongCmdNone || isWindowsTarLongDataValueFlag(lowName)
	}
	low := asciiLowerString(strings.TrimSpace(s))
	return matchWindowsTarWCommandOption(low) != winTarLongCmdNone
}

func isWindowsTarWAttachedLongOption(rem string) bool {
	s := normalizeOptionTokenForPrefix(rem)
	if len(s) < 2 || strings.HasPrefix(s, "-") {
		return false
	}
	name, _, _ := strings.Cut(s, "=")
	lowName := asciiLowerString(strings.TrimSpace(stripQuoteChars(name)))
	return matchWindowsTarWCommandOption(lowName) != winTarLongCmdNone || isWindowsTarLongDataValueFlag(lowName)
}

// extractWindowsTarInlineCommandFromToken inspects a single consumed `-W` data
// operand for self-contained GNU tar inline command payloads (such as
// `-I1Password`, `-F1Password`, or `--use-compress-program=1Password`) without
// consuming any subsequent argv token, preserving GNU `tar -W file -I1Password`.
func extractWindowsTarInlineCommandFromToken(rawVal string, cmds *[]string) {
	tok := normalizeOptionTokenForPrefix(strings.TrimSpace(rawVal))
	if len(tok) < 3 || tok[0] != '-' {
		return
	}
	clean := stripWindowsShellEscapes(tok)
	if strings.HasPrefix(clean, "--") {
		if strings.ContainsRune(clean, '=') {
			rawBody := strings.TrimPrefix(tok, "--")
			if rawBody == tok {
				rawBody = clean[2:]
			}
			dummyIdx := 0
			processWindowsTarLongOption(rawBody, []string{rawVal}, &dummyIdx, cmds, false)
		}
		return
	}
	for j := 1; j < len(clean); j++ {
		if clean[j] == 'I' || clean[j] == 'F' {
			if j+1 < len(clean) {
				if val := strings.TrimSpace(strings.TrimPrefix(clean[j+1:], "=")); val != "" {
					*cmds = append(*cmds, val)
				}
			}
			return
		}
	}
}

func handleWindowsTarWLongOption(optTok string, args []string, idx int, cmds *[]string, createMode bool, hasMemberSource bool, attached bool) (int, bool) {
	optLow := asciiLowerString(normalizeOptionTokenForPrefix(optTok))
	optName, _, optHasEq := strings.Cut(optLow, "=")
	if isUnambiguousOptionPrefix(optName, "files-from", 5) {
		hasMemberSource = true
	}
	if looksLikeWindowsTarWLongOption(optTok) {
		// In create mode with no member source (-T/--files-from/@archive)
		// and no positional members before or after `-W us <arg>`
		// (e.g. GNU `tar -cf archive.tar -W us Backup`), bsdtar errors with
		// "no files or directories specified" while GNU tar archives both.
		if !attached && !optHasEq && createMode && !hasMemberSource && idx+3 == len(args) {
			return idx + 2, hasMemberSource
		}
		rawBody := optTok
		if !attached {
			idx++
			rawBody = args[idx]
		}
		processWindowsTarLongOption(rawBody, args, &idx, cmds, true)
		return idx, hasMemberSource
	}
	if !attached {
		idx++
	}
	// Consume bsdtar `-W <value-opt>`'s data operand unconditionally (even if it
	// starts with `-` such as `--`, `-f`, or `-I`) without setting sawPositional,
	// while still checking if that token carries an inline GNU `-I<cmd>` payload.
	if !optHasEq && isWindowsTarLongDataValueFlag(optName) && idx+1 < len(args) {
		idx++
		extractWindowsTarInlineCommandFromToken(args[idx], cmds)
	}
	return idx, hasMemberSource
}

func processWindowsTarLongOption(rawBody string, args []string, idx *int, cmds *[]string, fromShortW bool) {
	tok := normalizeOptionTokenForPrefix(rawBody)
	if tok == "" {
		return
	}
	cleanTok := stripWindowsShellEscapes(tok)
	name, val, hasEq := strings.Cut(cleanTok, "=")
	lowName := asciiLowerString(strings.TrimSpace(stripQuoteChars(name)))
	rawVal := ""
	if hasEq {
		if eqIdx := strings.IndexByte(tok, '='); eqIdx >= 0 {
			rawVal = strings.TrimSpace(tok[eqIdx+1:])
		} else {
			rawVal = strings.TrimSpace(val)
		}
	}
	var cmdKind windowsTarLongCommandKind
	if fromShortW {
		cmdKind = matchWindowsTarWCommandOption(lowName)
	} else {
		cmdKind = matchWindowsTarLongCommandOption(lowName)
	}
	switch cmdKind {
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
		// Real `--data-flag val` consumes the next argument unconditionally,
		// whereas BSD `-W <data-flag>` never swallows a separate argv token
		// (preserving GNU `tar -W file -I1Password -cf NUL a`).
		if !fromShortW && !hasEq && isWindowsTarLongDataValueFlag(lowName) && *idx+1 < len(args) {
			*idx++
		}
	}
}

func extractWindowsTarCommandArgs(args []string) []string {
	var cmds []string
	i := 0
	createMode := false
	hasMemberSource := false
	if len(args) > 0 {
		first := stripWindowsShellEscapes(stripQuoteChars(strings.TrimSpace(args[0])))
		if isWindowsTarOldStyleBundle(first) {
			if strings.ContainsRune(first, 'c') && !strings.ContainsAny(first, "xt") {
				createMode = true
			}
			if strings.ContainsRune(first, 'T') {
				hasMemberSource = true
			}
			nextArg := 1
			hasCmdAfterAmbig := false
			sawAmbig := false
			for j := 0; j < len(first); j++ {
				if first[j] == 'W' || first[j] == 'H' {
					sawAmbig = true
				} else if sawAmbig && (first[j] == 'I' || first[j] == 'F') {
					hasCmdAfterAmbig = true
					break
				}
			}
			ambiguousCount := 0
			for j := 0; j < len(first); j++ {
				ch := first[j]
				switch {
				case ch == 'I' || ch == 'F':
					if nextArg < len(args) {
						cmds = append(cmds, args[nextArg])
					}
					for k := 1; k <= ambiguousCount && nextArg+k < len(args); k++ {
						cmds = append(cmds, args[nextArg+k])
					}
					if nextArg < len(args) {
						nextArg++
					}
				case ch == 'W':
					if nextArg < len(args) && looksLikeWindowsTarWLongOption(args[nextArg]) {
						cur := nextArg
						processWindowsTarLongOption(args[cur], args, &cur, &cmds, true)
						nextArg = cur + 1
					} else if hasCmdAfterAmbig && nextArg < len(args) {
						// In bsdtar old-style bundles like `cWfI verbose NUL 1Password a`,
						// `W` consumes one cluster operand (`verbose`) before `f` and `I`.
						ambiguousCount++
					}
				case ch == 'H':
					// GNU tar `-H` takes a format name (`cHfI ustar NUL 1Password a`),
					// whereas bsdtar `-H` is boolean; handle both offsets when I/F follows.
					if hasCmdAfterAmbig && nextArg < len(args) {
						ambiguousCount++
					}
				case ch == 's':
					if nextArg < len(args) && isBsdtarSubstitutionPattern(args[nextArg]) {
						nextArg++
					}
				case strings.IndexByte("fCbTXKVNgL", ch) >= 0:
					if nextArg < len(args) {
						nextArg++
					}
				}
			}
			i = nextArg
		}
	}

	sawPositional := false
	for ; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" {
			continue
		}
		tok := normalizeOptionTokenForPrefix(rawArg)
		if tok == "--" {
			break
		}
		cleanTok := stripWindowsShellEscapes(tok)
		if strings.HasPrefix(cleanTok, "--") {
			rawBody := strings.TrimPrefix(tok, "--")
			if rawBody == tok {
				rawBody = cleanTok[2:]
			}
			bodyLow := asciiLowerString(rawBody)
			bodyName, _, _ := strings.Cut(bodyLow, "=")
			if bodyName == "create" {
				createMode = true
			} else if bodyName == "extract" || bodyName == "get" || bodyName == "list" {
				createMode = false
			} else if isUnambiguousOptionPrefix(bodyName, "files-from", 5) {
				hasMemberSource = true
			}
			processWindowsTarLongOption(rawBody, args, &i, &cmds, false)
			continue
		}
		if len(cleanTok) < 2 || cleanTok[0] != '-' {
			if len(cleanTok) > 1 && cleanTok[0] == '@' {
				// bsdtar `@archive` member-source operand: do not suppress subsequent `-W`.
				hasMemberSource = true
				continue
			}
			sawPositional = true
			continue
		}
		for j := 1; j < len(cleanTok); j++ {
			ch := cleanTok[j]
			if ch == 'c' {
				createMode = true
			} else if ch == 'x' || ch == 't' {
				createMode = false
			}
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
				if sawPositional {
					continue
				}
				if j+1 < len(cleanTok) {
					// O(1) fast path: repeated `W` flags (such as `-WWWW...fyear=2026.tar`)
					// skip immediately without allocating or rescanning the suffix.
					if cleanTok[j+1] == 'W' {
						continue
					}
					k := j + 1
					if cleanTok[k] == '=' {
						k++
					}
					if k < len(cleanTok) && isWindowsTarWAttachedLongOption(cleanTok[k:]) {
						longBody := strings.TrimSpace(cleanTok[k:])
						if rawPos := strings.IndexByte(tok, 'W'); rawPos >= 0 && rawPos+1 < len(tok) {
							longBody = strings.TrimSpace(strings.TrimPrefix(tok[rawPos+1:], "="))
						}
						i, hasMemberSource = handleWindowsTarWLongOption(longBody, args, i, &cmds, createMode, hasMemberSource, true)
						break
					}
					// GNU tar -W is boolean --verify (e.g. `-cWf archive.tar`).
					continue
				}
				if i+1 < len(args) {
					nextArg := strings.TrimSpace(args[i+1])
					if nextArg != "" && !strings.HasPrefix(nextArg, "-") {
						i, hasMemberSource = handleWindowsTarWLongOption(nextArg, args, i, &cmds, createMode, hasMemberSource, false)
					}
				}
				break
			}
			if ch == 's' {
				if j+1 < len(cleanTok) {
					if isBsdtarSubstitutionPattern(cleanTok[j+1:]) {
						break
					}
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
			if ch == 'H' {
				if j+1 >= len(cleanTok) && i+1 < len(args) && !strings.HasPrefix(strings.TrimSpace(args[i+1]), "-") {
					i++
				}
				break
			}
			if strings.IndexByte("fCbTXKVNgL", ch) >= 0 {
				if ch == 'T' {
					hasMemberSource = true
				}
				if j+1 >= len(cleanTok) && i+1 < len(args) {
					i++
				}
				break
			}
		}
	}
	return cmds
}

func extractOpenSSHMatchExecCommand(rest string) (string, bool) {
	// OpenSSH Match directives allow criteria before `exec` (including criteria
	// containing `&` such as `Match !host a&b exec 1Password`), so inspect all
	// flattened tokens across every segment.
	segs := splitWindowsShellCommandSegments(rest, winShellDialectCmd)
	if len(segs) == 0 {
		return "", false
	}
	var toks []string
	for _, seg := range segs {
		toks = append(toks, seg.argv...)
	}
	for i := 0; i < len(toks); i++ {
		tok := strings.TrimSpace(toks[i])
		low := strings.TrimPrefix(asciiLowerString(stripQuoteChars(tok)), "!")
		if low == "exec" {
			if i+1 < len(toks) {
				cmd := strings.TrimSpace(strings.Join(toks[i+1:], " "))
				if cmd != "" {
					return cmd, true
				}
			}
			return "", false
		}
		if k, v, hasEq := strings.Cut(tok, "="); hasEq && strings.EqualFold(strings.TrimPrefix(strings.TrimSpace(stripQuoteChars(k)), "!"), "exec") {
			cmd := strings.TrimSpace(v)
			if i+1 < len(toks) {
				cmd = strings.TrimSpace(cmd + " " + strings.Join(toks[i+1:], " "))
			}
			if cmd != "" {
				return cmd, true
			}
		}
	}
	return "", false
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
	key := asciiLowerString(strings.TrimSpace(stripWindowsShellEscapes(stripQuoteChars(s[:delim]))))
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
		return extractOpenSSHMatchExecCommand(rest)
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
		tok := normalizeOptionTokenForPrefix(rawArg)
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
// mandatory separate argument. Boolean flags such as --askpass, --edit,
// --inline, --new-window, --disable-input, and --preserve-env (without =) are excluded.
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
	sawEdit := false
	for i := 0; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" {
			continue
		}
		tok := stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(rawArg))
		if tok == "--" {
			if sawEdit {
				return "", nil, false
			}
			if i+1 < len(args) {
				return foldWindowsInlineDoubleQuotes(args[i+1]), args[i+2:], true
			}
			return "", nil, false
		}
		if strings.HasPrefix(tok, "--") {
			flagName := strings.ToLower(tok[2:])
			if flagName == "edit" {
				sawEdit = true
				continue
			}
			if strings.ContainsRune(flagName, '=') {
				continue
			}
			if isWindowsSudoLongValueFlag(flagName) && i+1 < len(args) {
				i++
			}
			continue
		}
		if len(tok) >= 2 && tok[0] == '-' {
			body := tok[1:]
			// Track Unix `sudo -e <file>` (edit mode; operands are data files).
			for j := 0; j < len(body); j++ {
				if body[j] == '=' || strings.IndexByte("DugpCTRUrt", body[j]) >= 0 {
					break
				}
				if body[j] == 'e' {
					sawEdit = true
				}
			}
			if consumesNextWindowsSudoShortFlagArg(body) && i+1 < len(args) {
				i++
			} else if body == "h" && i+2 < len(args) {
				// Unix `sudo -h <host> <cmd>` consumes <host> only when a
				// command operand follows; bare `sudo -h 1Password` never
				// swallows `1Password`.
				i++
			}
			continue
		}
		if sawEdit {
			return "", nil, false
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
		return foldWindowsInlineDoubleQuotes(args[i]), args[i+1:], true
	}
	return "", nil, false
}

func isSingleStructuredCommandOptionArg(kind windowsStructuredLauncherKind, raw string) bool {
	tok := stripWindowsShellEscapes(normalizeOptionTokenForPrefix(raw))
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

func analyzeWindowsEmbeddedCommandStringWithFallback(cmdStr string, depth int, allowTailFallback bool) []*permission.Desktop {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(cmdStr))
	if trimmed == "" {
		return nil
	}
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlainWithFallback(trimmed, true, 0, allowTailFallback)
	}
	return extractWindowsCommandArgCandidatesWithFallback(trimmed, true, depth, allowTailFallback)
}

func analyzeWindowsStructuredLauncherArgsWithFallback(kind windowsStructuredLauncherKind, args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 0 {
		return nil, true
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t&|\r\n<>") && !isSingleStructuredCommandOptionArg(kind, args[0]) {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) > 0 {
			var out []*permission.Desktop
			firstSeg := segs[0]
			firstArgv := firstSeg.argv
			if len(firstArgv) > 0 && windowsStructuredLauncherKindForExe(firstArgv[0]) == kind {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(firstArgv[0], true)...)
				firstArgv = firstArgv[1:]
			}
			cands, ok := analyzeWindowsStructuredLauncherArgvWithFallback(kind, firstArgv, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			out = append(out, cands...)
			if firstSeg.unsafeMeta {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(firstSeg.rawText, true, 0, allowTailFallback)...)
			}
			for _, extra := range segs[1:] {
				extraCands, extraOK := analyzeWindowsShellSegmentWithFallback(extra, winShellDialectCmd, depth+1, allowTailFallback)
				if !extraOK {
					out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(extra.rawText, true, 0, allowTailFallback)...)
				} else {
					out = append(out, extraCands...)
				}
			}
			return out, true
		}
	}
	return analyzeWindowsStructuredLauncherArgvWithFallback(kind, args, depth, allowTailFallback)
}

func analyzeWindowsStructuredLauncherArgvWithFallback(kind windowsStructuredLauncherKind, args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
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
			if hasPosixDollarRef(cmdStr) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic variable in tar command option"))
			}
			out = append(out, analyzeWindowsEmbeddedCommandStringWithFallback(cmdStr, depth+1, allowTailFallback)...)
		}
		return out, true
	case winStructuredLauncherSSH, winStructuredLauncherSFTP, winStructuredLauncherSCP:
		var out []*permission.Desktop
		for _, cmdStr := range extractWindowsOpenSSHCommandArgs(kind, args) {
			if hasPosixDollarRef(cmdStr) {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic variable in OpenSSH command option"))
			}
			out = append(out, analyzeWindowsEmbeddedCommandStringWithFallback(cmdStr, depth+1, allowTailFallback)...)
		}
		return out, true
	case winStructuredLauncherSudo:
		targetExe, targetArgs, hasTarget := parseWindowsSudoCommand(args)
		if !hasTarget {
			return nil, true
		}
		var out []*permission.Desktop
		if isPosixEnvAssignment(targetExe) {
			stripRes := stripPosixEnvAndPrefixesDetailed(append([]string{targetExe}, targetArgs...), nil, depth, allowTailFallback, true)
			out = append(out, stripRes.extraCands...)
			nextTarget := ""
			if len(stripRes.argv) > 0 {
				nextTarget = stripRes.argv[0]
			}
			if len(stripRes.envBindings) > 0 {
				envCands, _ := inspectPosixRuntimeEnvBindings(stripRes.envBindings, nextTarget, depth, allowTailFallback)
				out = append(out, envCands...)
			}
			if len(stripRes.argv) == 0 {
				return out, true
			}
			targetExe = stripRes.argv[0]
			targetArgs = stripRes.argv[1:]
		}
		if isDynamicWindowsCmdExecutableHead(targetExe) {
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic variable in sudo target"))
		}
		out = append(out, windowsDesktopCandidatesFromString(targetExe, true)...)
		if len(targetArgs) == 0 {
			return out, true
		}
		if subCands, subHandled := analyzeWindowsCommandInvocationWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); subHandled {
			out = append(out, subCands...)
			return out, true
		}
		if isWindowsIndirectLauncher(targetExe) {
			out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": targetArgs}, []string{targetExe}, allowTailFallback)...)
			return out, true
		}
		for _, arg := range targetArgs {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
		}
		return out, true
	default:
		return nil, false
	}
}
