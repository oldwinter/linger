package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// splitWindowsWTArgTokens splits a Windows Terminal subcommand fragment on
// whitespace while respecting double quotes and NEVER splitting on `&` or `|`
// (so `new-tab cmd /c echo hi & 1Password` keeps `&` and `1Password` intact).
func splitWindowsWTArgTokens(s string) []string {
	var out []string
	var cur strings.Builder
	hasTok := false
	inQuote := byte(0)
	flush := func() {
		if hasTok {
			out = append(out, cur.String())
			cur.Reset()
			hasTok = false
		}
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == inQuote {
				inQuote = 0
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
			continue
		}
		switch ch {
		case '"':
			inQuote = ch
			hasTok = true
		case ' ', '\t':
			flush()
		default:
			cur.WriteByte(ch)
			hasTok = true
		}
	}
	flush()
	return out
}

// splitWindowsWTSubcommands splits Windows Terminal (`wt.exe`) command-line
// arguments on EVERY unescaped `;` (including inside quotes, matching real
// wt.exe parsing), using consecutive-backslash parity so an odd number of `\`
// before `;` escapes `;` while an even number (`\\;`, `\\\\;`) escapes the
// backslashes and treats `;` as a real subcommand separator.
func splitWindowsWTSubcommands(args []string) [][]string {
	var (
		subcmds [][]string
		curSub  []string
	)
	flushSub := func() {
		if len(curSub) > 0 {
			subcmds = append(subcmds, curSub)
			curSub = nil
		}
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t;") {
		var cur strings.Builder
		hasTok := false
		inQuote := byte(0)
		flushTok := func() {
			if hasTok {
				curSub = append(curSub, cur.String())
				cur.Reset()
				hasTok = false
			}
		}
		raw := args[0]
		for i := 0; i < len(raw); i++ {
			ch := raw[i]
			if ch == '\\' {
				k := 1
				for i+k < len(raw) && raw[i+k] == '\\' {
					k++
				}
				if i+k < len(raw) && raw[i+k] == ';' {
					for range k / 2 {
						cur.WriteByte('\\')
						hasTok = true
					}
					if k%2 == 1 {
						cur.WriteByte(';')
						hasTok = true
					} else {
						flushTok()
						flushSub()
						inQuote = 0
					}
					i += k
					continue
				}
				for range k {
					cur.WriteByte('\\')
					hasTok = true
				}
				i += k - 1
				continue
			}
			if ch == ';' {
				flushTok()
				flushSub()
				inQuote = 0
				continue
			}
			if inQuote != 0 {
				if ch == inQuote {
					inQuote = 0
					continue
				}
				cur.WriteByte(ch)
				hasTok = true
				continue
			}
			switch ch {
			case '"', '\'':
				inQuote = ch
				hasTok = true
			case ' ', '\t':
				flushTok()
			default:
				cur.WriteByte(ch)
				hasTok = true
			}
		}
		flushTok()
		flushSub()
		return subcmds
	}

	appendWTFragment := func(frag string) {
		u := unwrapMatchingQuotes(strings.TrimSpace(frag))
		if u == "" {
			return
		}
		if strings.ContainsAny(u, " \t") && !isWindowsAbsoluteOrEnvPathPrefix(u) {
			if toks := splitWindowsWTArgTokens(u); len(toks) > 0 {
				curSub = append(curSub, toks...)
				return
			}
		}
		curSub = append(curSub, u)
	}
	for _, elem := range args {
		if strings.TrimSpace(elem) == ";" {
			flushSub()
			continue
		}
		if !strings.ContainsRune(elem, ';') {
			curSub = append(curSub, elem)
			continue
		}
		var cur strings.Builder
		hasTok := false
		sawUnescapedSemi := false
		for i := 0; i < len(elem); i++ {
			ch := elem[i]
			if ch == '\\' {
				k := 1
				for i+k < len(elem) && elem[i+k] == '\\' {
					k++
				}
				if i+k < len(elem) && elem[i+k] == ';' {
					for range k / 2 {
						cur.WriteByte('\\')
						hasTok = true
					}
					if k%2 == 1 {
						cur.WriteByte(';')
						hasTok = true
					} else {
						sawUnescapedSemi = true
						if hasTok {
							appendWTFragment(cur.String())
							cur.Reset()
							hasTok = false
						}
						flushSub()
					}
					i += k
					continue
				}
				for range k {
					cur.WriteByte('\\')
					hasTok = true
				}
				i += k - 1
				continue
			}
			if ch == ';' {
				sawUnescapedSemi = true
				if hasTok {
					appendWTFragment(cur.String())
					cur.Reset()
					hasTok = false
				}
				flushSub()
				continue
			}
			cur.WriteByte(ch)
			hasTok = true
		}
		if hasTok {
			if sawUnescapedSemi {
				appendWTFragment(cur.String())
			} else {
				curSub = append(curSub, unwrapMatchingQuotes(cur.String()))
			}
		}
	}
	flushSub()
	return subcmds
}

func isWindowsWTControlOnlySubcommand(low string) bool {
	switch low {
	case "focus-tab", "ft", "move-focus", "mf", "move-pane", "mp",
		"move-tab", "mt", "swap-pane", "focus-pane", "fp":
		return true
	default:
		return false
	}
}

func isWindowsWTKnownFlag(rawTok string) (known bool, takesVal bool) {
	tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(rawTok))
	if !strings.HasPrefix(tok, "-") || len(tok) < 2 {
		return false, false
	}
	if strings.ContainsRune(tok, '=') {
		flagName, _, _ := strings.Cut(tok, "=")
		k, _ := isWindowsWTKnownFlag(flagName)
		return k, false
	}
	if !strings.HasPrefix(tok, "--") {
		// CLI11 case-sensitive short flags, attached values (`-d<dir>`, `-w<id>`,
		// `-p<profile>`, `-s<size>`, `-t<idx>`), and bundled flags (`-MF`, `-MFd<dir>`).
		for j := 1; j < len(tok); j++ {
			ch := tok[j]
			if strings.IndexByte("dpwst", ch) >= 0 {
				return true, j == len(tok)-1
			}
			if strings.IndexByte("MFfHVDrvh?", ch) < 0 {
				return false, false
			}
		}
		return true, false
	}
	switch asciiLowerString(tok) {
	case "--startingdirectory", "--profile", "--window", "--title",
		"--tabcolor", "--colorscheme", "--size", "--pos", "--target":
		return true, true
	case "--maximized", "--fullscreen", "--focus", "--horizontal", "--vertical",
		"--duplicate", "--suppressapplicationtitle", "--useapplicationtitle",
		"--appendcommandline", "--tabswitcher", "--reloadenvironment",
		"--inheritenvironment", "--version", "--help":
		return true, false
	default:
		return false, false
	}
}

func analyzeWindowsWTSubcommandWithFallback(subArgs []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	// Expand space-containing leading wt tokens (e.g. `"new-tab 1Password"` or
	// `"new-tab cmd /c echo hi & 1Password"`) when not an absolute path with spaces.
	if len(subArgs) >= 1 && strings.ContainsAny(subArgs[0], " \t") && !isWindowsAbsoluteOrEnvPathPrefix(unwrapMatchingQuotes(strings.TrimSpace(subArgs[0]))) {
		toks := splitWindowsWTArgTokens(subArgs[0])
		if len(toks) > 1 {
			firstHead := asciiLowerString(stripWindowsPairedInlineQuotes(toks[0]))
			if len(subArgs) == 1 || firstHead == "new-tab" || firstHead == "nt" || firstHead == "split-pane" || firstHead == "sp" || strings.HasPrefix(firstHead, "-") {
				expanded := make([]string, 0, len(toks)+len(subArgs)-1)
				expanded = append(expanded, toks...)
				expanded = append(expanded, subArgs[1:]...)
				subArgs = expanded
			}
		}
	}
	i := 0
	sawSubcmd := false
	for i < len(subArgs) {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(subArgs[i]))
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		low := asciiLowerString(tok)
		if !sawSubcmd && (low == "new-tab" || low == "nt" || low == "split-pane" || low == "sp") {
			sawSubcmd = true
			i++
			continue
		}
		if !sawSubcmd && isWindowsWTControlOnlySubcommand(low) {
			return nil, true
		}
		if strings.HasPrefix(tok, "-") {
			known, takesVal := isWindowsWTKnownFlag(tok)
			if !known {
				return nil, false
			}
			i++
			if takesVal {
				if i >= len(subArgs) {
					return nil, false
				}
				i++
			}
			continue
		}
		break
	}
	if i >= len(subArgs) {
		return nil, true
	}
	return analyzeWindowsUnwrappedTargetWithFallback(subArgs[i], subArgs[i+1:], nil, depth+1, allowTailFallback)
}

func analyzeWindowsWTArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	subcmds := splitWindowsWTSubcommands(args)
	if len(subcmds) == 0 {
		return nil, true
	}
	var out []*permission.Desktop
	allOK := true
	for _, sub := range subcmds {
		cands, ok := analyzeWindowsWTSubcommandWithFallback(sub, depth, allowTailFallback)
		if !ok {
			allOK = false
			continue
		}
		out = append(out, cands...)
	}
	return out, allOK
}

func analyzeWindowsUnwrappedTargetWithFallback(targetExe string, targetRest []string, restQuoted []bool, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	targetExe = foldWindowsInlineDoubleQuotes(targetExe)
	if strings.HasPrefix(strings.TrimSpace(unwrapMatchingQuotes(targetExe)), "-") {
		return nil, false
	}
	if isDynamicWindowsCmdExecutableHead(targetExe) {
		return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic Windows variable executable target")}, true
	}
	if subCands, handled := analyzeWindowsCommandInvocationWithFallback(targetExe, targetRest, restQuoted, depth, allowTailFallback); handled {
		return subCands, true
	}
	out := windowsDesktopCandidatesFromString(targetExe, true)
	if len(targetRest) == 0 {
		return out, true
	}
	if isWindowsIndirectLauncher(targetExe) {
		out = append(out, windowsDesktopCandidatesFromLaunchPayloadWithFallback(map[string]any{"arguments": targetRest}, []string{targetExe}, allowTailFallback)...)
		return out, true
	}
	for _, arg := range targetRest {
		out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(arg, false, depth+1, allowTailFallback)...)
	}
	return out, true
}
