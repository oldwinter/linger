package localtools

import (
	"strings"
)

func matchPowerShellCommandFlag(tok string) (matched bool, inlineCmd string, hasColon bool, isCWA bool) {
	s := normalizePowerShellToken(tok)
	if len(s) < 2 || (s[0] != '-' && s[0] != '/') {
		return false, "", false, false
	}
	flagPart, valPart, colon := strings.Cut(s[1:], ":")
	lowFlag := asciiLowerString(flagPart)
	if lowFlag == "cwa" || isUnambiguousOptionPrefix(lowFlag, "commandwithargs", 8) {
		return true, strings.TrimSpace(valPart), colon, true
	}
	if isUnambiguousOptionPrefix(lowFlag, "command", 1) {
		return true, strings.TrimSpace(valPart), colon, false
	}
	return false, "", false, false
}

func isWindowsPowerShellBenignStartupFlag(raw string) (matched bool, takesVal bool) {
	low := asciiLowerString(normalizePowerShellToken(raw))
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false, false
	}
	body, _, hasColon := strings.Cut(low[1:], ":")
	switch {
	case isUnambiguousOptionPrefix(body, "noprofile", 3),
		isUnambiguousOptionPrefix(body, "noprofileloadtime", 10),
		isUnambiguousOptionPrefix(body, "noninteractive", 3),
		isUnambiguousOptionPrefix(body, "interactive", 3),
		isUnambiguousOptionPrefix(body, "nologo", 3),
		isUnambiguousOptionPrefix(body, "mta", 1),
		body == "s", body == "st", body == "sta",
		isUnambiguousOptionPrefix(body, "sshservermode", 3),
		isUnambiguousOptionPrefix(body, "noexit", 3),
		isUnambiguousOptionPrefix(body, "login", 1):
		return true, false
	case body == "ep",
		isUnambiguousOptionPrefix(body, "executionpolicy", 2),
		isUnambiguousOptionPrefix(body, "windowstyle", 1),
		isUnambiguousOptionPrefix(body, "version", 1),
		body == "i", body == "if", body == "in", isUnambiguousOptionPrefix(body, "inputformat", 4),
		body == "o", body == "of", isUnambiguousOptionPrefix(body, "outputformat", 2),
		body == "wd", isUnambiguousOptionPrefix(body, "workingdirectory", 2),
		isUnambiguousOptionPrefix(body, "configurationname", 4),
		isUnambiguousOptionPrefix(body, "configurationfile", 14),
		isUnambiguousOptionPrefix(body, "settingsfile", 3),
		isUnambiguousOptionPrefix(body, "custompipename", 4):
		return true, !hasColon
	default:
		return false, false
	}
}

// extractWindowsPowerShellCommandRest extracts the command tokens passed to
// powershell/pwsh via -Command / -CommandWithArgs (or unambiguous prefixes),
// or as positional arguments following startup flags (including single-string args).
// Returns unresolvedArgs=true if a -cwa args reference could not be resolved.
func extractWindowsPowerShellCommandRest(args []string) (rest []string, unresolvedArgs bool, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		raw := normalizePowerShellCommandText(strings.TrimSpace(args[0]))
		if len(raw) >= 2 && (raw[0] == '-' || raw[0] == '/' || raw[0] == '"') {
			pos := 0
			for pos < len(raw) {
				for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
					pos++
				}
				if pos >= len(raw) {
					return nil, false, false
				}
				end := pos
				for end < len(raw) && raw[end] != ' ' && raw[end] != '\t' {
					end++
				}
				tok := normalizePowerShellToken(raw[pos:end])
				low := asciiLowerString(tok)
				if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
					return []string{strings.TrimSpace(raw[pos:])}, false, true
				}
				if _, ok := extractPowerShellEncodedCommandInline(tok); ok || isPowerShellEncodedCommandFlag(low) ||
					isUnambiguousOptionPrefix(strings.TrimLeft(low, "-/"), "file", 1) {
					return nil, false, false
				}
				if matched, inlineCmd, hasColon, isCWA := matchPowerShellCommandFlag(tok); matched {
					tail := strings.TrimSpace(raw[end:])
					if isCWA {
						if hasColon && inlineCmd != "" {
							extra := splitWindowsWTArgTokens(tail)
							sub, unresolved := substitutePowerShellCWAArgs(unwrapMatchingQuotes(inlineCmd), extra)
							return []string{sub}, unresolved, !unresolved
						}
						if tail == "" || tail == "-" {
							return nil, false, false
						}
						parts := splitWindowsWTArgTokens(tail)
						if len(parts) == 0 {
							return nil, false, false
						}
						if len(parts) == 1 {
							sub, unresolved := substitutePowerShellCWAArgs(parts[0], nil)
							return []string{sub}, unresolved, !unresolved
						}
						sub, unresolved := substitutePowerShellCWAArgs(parts[0], parts[1:])
						return []string{sub}, unresolved, !unresolved
					}
					if hasColon {
						if inlineCmd != "" && tail != "" {
							return []string{inlineCmd + " " + tail}, false, true
						}
						if inlineCmd != "" {
							return []string{inlineCmd}, false, true
						}
					}
					if tail == "" || tail == "-" {
						return nil, false, false
					}
					return []string{tail}, false, true
				}
				if ok, takesVal := isWindowsPowerShellBenignStartupFlag(low); ok {
					pos = end
					if takesVal {
						for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t') {
							pos++
						}
						for pos < len(raw) && raw[pos] != ' ' && raw[pos] != '\t' {
							pos++
						}
					}
					continue
				}
				return nil, false, false
			}
		}
	}
	idx := 0
	for idx < len(args) {
		tok := normalizePowerShellToken(args[idx])
		low := asciiLowerString(tok)
		if low == "" {
			idx++
			continue
		}
		if _, ok := extractPowerShellEncodedCommandInline(tok); ok || isPowerShellEncodedCommandFlag(low) ||
			(isUnambiguousOptionPrefix(strings.TrimLeft(low, "-/"), "file", 1) && (low[0] == '-' || low[0] == '/')) {
			return nil, false, false
		}
		if matched, inlineCmd, hasColon, isCWA := matchPowerShellCommandFlag(tok); matched {
			if isCWA {
				if hasColon && inlineCmd != "" {
					sub, unresolved := substitutePowerShellCWAArgs(unwrapMatchingQuotes(inlineCmd), args[idx+1:])
					return []string{sub}, unresolved, !unresolved
				}
				if idx+1 >= len(args) || strings.TrimSpace(args[idx+1]) == "-" {
					return nil, false, false
				}
				if idx+2 < len(args) {
					sub, unresolved := substitutePowerShellCWAArgs(unwrapMatchingQuotes(args[idx+1]), args[idx+2:])
					return []string{sub}, unresolved, !unresolved
				}
				sub, unresolved := substitutePowerShellCWAArgs(unwrapMatchingQuotes(args[idx+1]), nil)
				return []string{sub}, unresolved, !unresolved
			}
			if hasColon && inlineCmd != "" {
				rest := make([]string, 0, 1+len(args)-idx-1)
				rest = append(rest, inlineCmd)
				rest = append(rest, args[idx+1:]...)
				return rest, false, true
			}
			if idx+1 >= len(args) || strings.TrimSpace(args[idx+1]) == "-" {
				return nil, false, false
			}
			return args[idx+1:], false, true
		}
		if ok, takesVal := isWindowsPowerShellBenignStartupFlag(low); ok {
			idx++
			if takesVal && idx < len(args) {
				idx++
			}
			continue
		}
		if low[0] == '-' || low[0] == '/' {
			return nil, false, false
		}
		return args[idx:], false, true
	}
	return nil, false, false
}

// joinPowerShellCommandArgs joins multi-element PowerShell command arguments
// with a single space like real powershell.exe -Command, while preserving any
// single space-containing OpenSSH -o directive value so test-style argv arrays
// keep ProxyCommand values intact.
func joinPowerShellCommandArgs(rest []string) string {
	if len(rest) == 1 {
		return rest[0]
	}
	parts := make([]string, len(rest))
	for i, arg := range rest {
		if i > 0 && strings.TrimSpace(rest[i-1]) == "-o" &&
			strings.ContainsAny(arg, " \t") &&
			!strings.HasPrefix(strings.TrimSpace(arg), `"`) &&
			!strings.HasPrefix(strings.TrimSpace(arg), `'`) {
			if _, ok := extractOpenSSHCommandDirective(arg); ok {
				parts[i] = `"` + arg + `"`
				continue
			}
		}
		parts[i] = arg
	}
	return strings.Join(parts, " ")
}

func stripPowerShellInvocationPrefixes(argv []string, quoted []bool) ([]string, []bool) {
	idx := 0
	for idx+1 < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "&" || tok == "." {
			idx++
			continue
		}
		break
	}
	if idx == 0 {
		return argv, quoted
	}
	return argv[idx:], quotedAfter(quoted, idx)
}

func unwrapPowerShellScriptBlock(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	for strings.HasPrefix(s, "&") || strings.HasPrefix(s, ".") {
		rest := strings.TrimSpace(s[1:])
		if !strings.HasPrefix(rest, "{") {
			break
		}
		s = rest
	}
	if len(s) >= 2 && s[0] == '{' && s[len(s)-1] == '}' {
		inner := strings.TrimSpace(s[1 : len(s)-1])
		if inner != "" {
			return inner, true
		}
	}
	return "", false
}

// extractPowerShellEmbeddedScriptBlocks extracts balanced top-level `{ ... }`
// scriptblocks inside PowerShell expressions such as `if(1){sftp -D1Password}`
// or `1 | % { sftp -D1Password }` while respecting single and double quotes.
func extractPowerShellEmbeddedScriptBlocks(raw string) []string {
	var blocks []string
	inQuote := byte(0)
	braceDepth := 0
	blockStart := -1
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < len(raw) && raw[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case '{':
			if braceDepth == 0 {
				blockStart = i + 1
			}
			braceDepth++
		case '}':
			if braceDepth > 0 {
				braceDepth--
				if braceDepth == 0 && blockStart >= 0 {
					if inner := strings.TrimSpace(raw[blockStart:i]); inner != "" {
						blocks = append(blocks, inner)
					}
					blockStart = -1
				}
			}
		}
	}
	return blocks
}

func isWindowsPowerShellStartProcessCmdlet(raw string) bool {
	low := strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	if idx := strings.LastIndexByte(low, '\\'); idx >= 0 {
		prefix := low[:idx]
		if prefix != "microsoft.powershell.management" {
			return false
		}
		low = low[idx+1:]
	}
	switch low {
	case "start-process", "saps", "start":
		return true
	default:
		return false
	}
}

type windowsPSStartProcessFlagKind uint8

const (
	winPSStartFlagUnknown windowsPSStartProcessFlagKind = iota
	winPSStartFlagFilePath
	winPSStartFlagArgList
	winPSStartFlagBenignValue
	winPSStartFlagBenignBool
)

func isPowerShellActionPreference(raw string) bool {
	switch asciiLowerString(unwrapMatchingQuotes(strings.TrimSpace(raw))) {
	case "silentlycontinue", "stop", "continue", "inquire", "ignore", "suspend", "break",
		"0", "1", "2", "3", "4", "5", "6":
		return true
	default:
		return false
	}
}

func classifyWindowsPSStartProcessFlag(rawTok string) (windowsPSStartProcessFlagKind, string, bool) {
	cleaned := normalizePowerShellToken(rawTok)
	if !strings.HasPrefix(cleaned, "-") || len(cleaned) < 2 {
		return winPSStartFlagUnknown, "", false
	}
	rawFlagName, inlineVal, hasColon := strings.Cut(cleaned[1:], ":")
	flagName := asciiLowerString(rawFlagName)
	switch {
	case isUnambiguousOptionPrefix(flagName, "filepath", 2), flagName == "file", flagName == "path":
		return winPSStartFlagFilePath, inlineVal, hasColon
	case isUnambiguousOptionPrefix(flagName, "argumentlist", 2), flagName == "args":
		return winPSStartFlagArgList, inlineVal, hasColon
	case isUnambiguousOptionPrefix(flagName, "workingdirectory", 2),
		isUnambiguousOptionPrefix(flagName, "windowstyle", 2),
		flagName == "w",
		flagName == "verb",
		isUnambiguousOptionPrefix(flagName, "credential", 2),
		isUnambiguousOptionPrefix(flagName, "environment", 1),
		isUnambiguousOptionPrefix(flagName, "redirectstandardinput", 17),
		isUnambiguousOptionPrefix(flagName, "redirectstandardoutput", 17),
		isUnambiguousOptionPrefix(flagName, "redirectstandarderror", 17),
		// PowerShell CommonParameters (value-taking) and standard aliases.
		flagName == "ea", isUnambiguousOptionPrefix(flagName, "erroraction", 6),
		flagName == "ev", isUnambiguousOptionPrefix(flagName, "errorvariable", 6),
		flagName == "wa", isUnambiguousOptionPrefix(flagName, "warningaction", 8),
		flagName == "wv", isUnambiguousOptionPrefix(flagName, "warningvariable", 8),
		flagName == "infa", isUnambiguousOptionPrefix(flagName, "informationaction", 12),
		flagName == "iv", isUnambiguousOptionPrefix(flagName, "informationvariable", 12),
		isUnambiguousOptionPrefix(flagName, "progressaction", 2),
		flagName == "ov", isUnambiguousOptionPrefix(flagName, "outvariable", 4),
		flagName == "ob", isUnambiguousOptionPrefix(flagName, "outbuffer", 4),
		flagName == "pv", isUnambiguousOptionPrefix(flagName, "pipelinevariable", 2):
		return winPSStartFlagBenignValue, inlineVal, hasColon
	case isUnambiguousOptionPrefix(flagName, "wait", 3),
		isUnambiguousOptionPrefix(flagName, "nonewwindow", 2),
		isUnambiguousOptionPrefix(flagName, "passthru", 2),
		isUnambiguousOptionPrefix(flagName, "usenewenvironment", 1),
		isUnambiguousOptionPrefix(flagName, "loaduserprofile", 1),
		isUnambiguousOptionPrefix(flagName, "whatif", 2),
		isUnambiguousOptionPrefix(flagName, "confirm", 2),
		// PowerShell CommonParameters (boolean switches).
		flagName == "vb", isUnambiguousOptionPrefix(flagName, "verbose", 5),
		flagName == "db", isUnambiguousOptionPrefix(flagName, "debug", 2):
		return winPSStartFlagBenignBool, inlineVal, hasColon
	default:
		return winPSStartFlagUnknown, "", false
	}
}

func unwrapPowerShellArrayExpr(raw string) string {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "@(") && strings.HasSuffix(s, ")") {
		return strings.TrimSpace(s[2 : len(s)-1])
	}
	if len(s) >= 2 && s[0] == '(' && s[len(s)-1] == ')' {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

// appendPowerShellArgListItems splits PowerShell `-ArgumentList` values on
// unquoted commas (respecting `'...'`, `"..."`, and `@(...)`/`(...)` wrappers)
// so commas inside quoted arguments such as `'a,Backup'` stay intact.
func appendPowerShellArgListItems(out []string, raw string) []string {
	s := unwrapPowerShellArrayExpr(raw)
	if s == "" {
		return out
	}
	var cur strings.Builder
	inQuote := byte(0)
	hasTok := false
	flush := func() {
		if hasTok {
			if u := unwrapMatchingQuotes(strings.TrimSpace(cur.String())); u != "" {
				out = append(out, u)
			}
			cur.Reset()
			hasTok = false
		}
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < len(s) && s[i+1] == inQuote {
					cur.WriteByte(ch)
					hasTok = true
					i++
					continue
				}
				inQuote = 0
				cur.WriteByte(ch)
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
			cur.WriteByte(ch)
			hasTok = true
		case ',':
			flush()
		default:
			cur.WriteByte(ch)
			if ch != ' ' && ch != '\t' {
				hasTok = true
			}
		}
	}
	flush()
	return out
}

func isPowerShellWindowStyleValue(raw string) bool {
	switch strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(raw))) {
	case "normal", "hidden", "minimized", "maximized":
		return true
	default:
		return false
	}
}

func extractRawPowerShellArgListSlice(rawSegment string) (string, bool) {
	rawSegment = normalizePowerShellCommandText(rawSegment)
	// Recover verbatim raw `-ArgumentList` substring (matching any unambiguous
	// prefix such as `-ar`, `-arg`, `-argumentlist`, `-args`) when quotes around
	// comma elements were stripped during outer segment tokenization.
	inQuote := byte(0)
	for i := 0; i < len(rawSegment); i++ {
		ch := rawSegment[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < len(rawSegment) && rawSegment[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == '-' && (i == 0 || rawSegment[i-1] == ' ' || rawSegment[i-1] == '\t') {
			end := i + 1
			for end < len(rawSegment) && rawSegment[end] != ' ' && rawSegment[end] != '\t' && rawSegment[end] != ':' {
				end++
			}
			flagTok := strings.ToLower(rawSegment[i:end])
			if kind, _, _ := classifyWindowsPSStartProcessFlag(flagTok); kind == winPSStartFlagArgList {
				rest := strings.TrimSpace(rawSegment[end:])
				if strings.HasPrefix(rest, ":") {
					rest = strings.TrimSpace(rest[1:])
				}
				if rest != "" {
					return rest, true
				}
			}
		}
	}
	return "", false
}

func unwrapWindowsPowerShellStartProcess(rawSegment string, args []string, quoted []bool) (exe string, argItems []string, ok bool) {
	rawSegment = normalizePowerShellCommandText(rawSegment)
	var positionals []string
	for i := 0; i < len(args); i++ {
		tok := normalizePowerShellQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			continue
		}
		wasQuoted := i < len(quoted) && quoted[i]
		cleanedTok := normalizePowerShellToken(tok)
		low := asciiLowerString(cleanedTok)
		if !wasQuoted && strings.HasPrefix(low, "-") {
			kind, inlineVal, hasColon := classifyWindowsPSStartProcessFlag(cleanedTok)
			switch kind {
			case winPSStartFlagFilePath:
				if hasColon {
					exe = unwrapMatchingQuotes(inlineVal)
				} else if i+1 < len(args) {
					i++
					exe = unwrapMatchingQuotes(args[i])
				} else {
					return "", nil, false
				}
			case winPSStartFlagArgList:
				if hasColon {
					argItems = appendPowerShellArgListItems(argItems, inlineVal)
				} else if i+1 < len(args) {
					if rawArgRest, okRaw := extractRawPowerShellArgListSlice(rawSegment); okRaw && strings.ContainsAny(rawArgRest, `"'@(`) {
						// Parse directly from the raw slice up to any subsequent top-level token/flag.
						argSlice := trimPowerShellArgListBeforeNextFlag(rawArgRest)
						argItems = appendPowerShellArgListItems(argItems, argSlice)
						// Advance past tokens consumed by -ArgumentList.
						i++
						parenDepth := strings.Count(args[i], "(") - strings.Count(args[i], ")")
						for i+1 < len(args) {
							nextTok := strings.TrimSpace(args[i+1])
							nextLow := asciiLowerString(nextTok)
							if parenDepth <= 0 {
								if fKind, _, _ := classifyWindowsPSStartProcessFlag(nextLow); fKind != winPSStartFlagUnknown {
									break
								}
								if !strings.HasSuffix(strings.TrimSpace(args[i]), ",") && !strings.HasPrefix(nextTok, ",") {
									break
								}
							}
							i++
							parenDepth += strings.Count(args[i], "(") - strings.Count(args[i], ")")
						}
						continue
					}
					i++
					argItems = appendPowerShellArgListItems(argItems, args[i])
					for strings.HasSuffix(strings.TrimSpace(args[i]), ",") && i+1 < len(args) {
						nextLow := asciiLowerString(strings.TrimSpace(args[i+1]))
						if fKind, _, _ := classifyWindowsPSStartProcessFlag(nextLow); fKind != winPSStartFlagUnknown {
							break
						}
						i++
						argItems = appendPowerShellArgListItems(argItems, args[i])
					}
				} else {
					return "", nil, false
				}
			case winPSStartFlagBenignValue:
				if !hasColon {
					if i+1 >= len(args) {
						return "", nil, false
					}
					// Bare `-w` and `-wa` only consume valid enum values; fail closed otherwise
					// so `Start-Process -W 1Password whoami` and `-Wa 1Password` never bypass.
					if low == "-w" && !isPowerShellWindowStyleValue(args[i+1]) {
						return "", nil, false
					}
					if low == "-wa" && !isPowerShellActionPreference(args[i+1]) {
						return "", nil, false
					}
					i++
				} else {
					if strings.HasPrefix(low, "-w:") && !isPowerShellWindowStyleValue(inlineVal) {
						return "", nil, false
					}
					if strings.HasPrefix(low, "-wa:") && !isPowerShellActionPreference(inlineVal) {
						return "", nil, false
					}
				}
			case winPSStartFlagBenignBool:
				continue
			default:
				// Fail closed on any unknown flag so Start-Process never drops args.
				return "", nil, false
			}
			continue
		}
		positionals = append(positionals, unwrapMatchingQuotes(tok))
	}
	if exe == "" && len(positionals) > 0 {
		exe = positionals[0]
		positionals = positionals[1:]
	}
	if exe == "" || strings.HasPrefix(strings.TrimSpace(exe), "-") {
		return "", nil, false
	}
	for _, posArg := range positionals {
		argItems = appendPowerShellArgListItems(argItems, posArg)
	}
	return exe, argItems, true
}

func trimPowerShellArgListBeforeNextFlag(raw string) string {
	inQuote := byte(0)
	parenDepth := 0
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < len(raw) && raw[i+1] == inQuote {
					i++
					continue
				}
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case '(':
			parenDepth++
		case ')':
			if parenDepth > 0 {
				parenDepth--
			}
		case '<', '>':
			if parenDepth == 0 {
				return strings.TrimSpace(raw[:i])
			}
		case ' ', '\t':
			if parenDepth == 0 {
				prevIdx := i - 1
				for prevIdx >= 0 && (raw[prevIdx] == ' ' || raw[prevIdx] == '\t') {
					prevIdx--
				}
				nextIdx := i + 1
				for nextIdx < len(raw) && (raw[nextIdx] == ' ' || raw[nextIdx] == '\t') {
					nextIdx++
				}
				prevComma := prevIdx >= 0 && raw[prevIdx] == ','
				nextComma := nextIdx < len(raw) && raw[nextIdx] == ','
				if !prevComma && !nextComma {
					return strings.TrimSpace(raw[:i])
				}
			}
		}
	}
	return strings.TrimSpace(raw)
}
