package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxWindowsTailFallbackWrapperSteps = 64

func isWindowsStartSwitch(low string) (known bool, takesVal bool) {
	if !strings.HasPrefix(low, "/") {
		return false, false
	}
	switch low {
	case "/d", "/node", "/affinity", "/machine":
		return true, true
	case "/b", "/i", "/min", "/max", "/separate", "/shared", "/low", "/normal",
		"/high", "/realtime", "/abovenormal", "/belownormal", "/wait", "/w":
		return true, false
	default:
		if strings.HasPrefix(low, "/d") && len(low) > 2 {
			return true, false
		}
		return false, false
	}
}

// unwrapWindowsStartTarget parses cmd.exe `start ["title"] [/switches...]
// [command [args...]]`, supporting single-string args, a quoted window title
// before or between switches (including title-only `start "Backup"`), and
// failing closed on unknown switches.
func unwrapWindowsStartTarget(args []string, quoted []bool) (exe string, rest []string, restQuoted []bool, titleOnly bool, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
			quoted = segs[0].quoted
		} else {
			return "", nil, nil, false, false
		}
	}
	i := 0
	sawTitle := false
	for i < len(args) {
		rawTok := strings.TrimSpace(args[i])
		if rawTok == "" {
			if !sawTitle {
				sawTitle = true
			}
			i++
			continue
		}
		wasQuoted := (i < len(quoted) && quoted[i]) ||
			(len(rawTok) >= 2 && rawTok[0] == '"' && rawTok[len(rawTok)-1] == '"')
		normSwitch := stripWindowsPairedInlineQuotes(rawTok)
		low := asciiLowerString(normSwitch)
		if !wasQuoted && strings.HasPrefix(low, "/") {
			known, takesVal := isWindowsStartSwitch(low)
			if !known {
				return "", nil, nil, false, false
			}
			i++
			if takesVal && i < len(args) {
				i++
			}
			continue
		}
		if !sawTitle {
			unwrapped := unwrapMatchingQuotes(rawTok)
			// In cmd.exe, ONLY a double-quoted first operand is a window title
			// (even when no target command follows, e.g. `start "Backup"`).
			// Unquoted first operands (e.g. `start 1Password.exe tar`) are
			// ALWAYS executed and must never be dropped as window titles.
			if unwrapped == "" || wasQuoted {
				sawTitle = true
				i++
				continue
			}
		}
		break
	}
	if i >= len(args) {
		return "", nil, nil, true, true
	}
	if strings.HasPrefix(strings.TrimSpace(args[i]), "/") {
		return "", nil, nil, false, false
	}
	return args[i], args[i+1:], quotedAfter(quoted, i+1), false, true
}

// unwrapWindowsConhostTarget parses conhost.exe flags (including --vtmode,
// --headless, 0xffffffff, -ForceV1, and value-taking --width/--height/--signal/
// --textmeasurement) and fails closed on unknown flags.
func unwrapWindowsConhostTarget(args []string) (targetExe string, targetRest []string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", nil, false
		}
	}
	i := 0
	for i < len(args) {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		low := asciiLowerString(tok)
		switch low {
		case "0xffffffff", "-forcev1", "--forcev1", "--headless", "--vtmode", "--inheritcursor":
			i++
			continue
		case "--width", "--height", "--signal", "--textmeasurement":
			if i+1 >= len(args) {
				return "", nil, false
			}
			i += 2
			continue
		}
		if strings.HasPrefix(low, "--width=") || strings.HasPrefix(low, "--height=") ||
			strings.HasPrefix(low, "--signal=") || strings.HasPrefix(low, "--textmeasurement=") {
			i++
			continue
		}
		if strings.HasPrefix(low, "-") {
			return "", nil, false
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

// unwrapWindowsPcaluaTarget parses pcalua.exe (-m, -d <dir>, -a <app>, -c <args...>)
// and fails closed on unknown switches.
func unwrapWindowsPcaluaTarget(args []string) (targetExe string, targetArgs []string, ok bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", nil, false
		}
	}
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(args[i])))
		low := asciiLowerString(tok)
		switch {
		case low == "-m" || low == "/m":
			continue
		case low == "-d" || low == "/d":
			if i+1 >= len(args) {
				return "", nil, false
			}
			i++
		case strings.HasPrefix(low, "-d:") || strings.HasPrefix(low, "/d:") || strings.HasPrefix(low, "-d=") || strings.HasPrefix(low, "/d="):
			continue
		case low == "-a" || low == "/a":
			if i+1 >= len(args) {
				return "", nil, false
			}
			i++
			targetExe = unwrapMatchingQuotes(args[i])
		case strings.HasPrefix(low, "-a:") || strings.HasPrefix(low, "/a:") || strings.HasPrefix(low, "-a=") || strings.HasPrefix(low, "/a="):
			targetExe = unwrapMatchingQuotes(tok[3:])
		case low == "-c" || low == "/c":
			// Collect ALL remaining tokens after -c (stopping only if -a appears
			// later and has not yet been seen).
			for j := i + 1; j < len(args); j++ {
				jTok := stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(strings.TrimSpace(args[j])))
				jLow := asciiLowerString(jTok)
				if targetExe == "" && (jLow == "-a" || jLow == "/a" || strings.HasPrefix(jLow, "-a:") || strings.HasPrefix(jLow, "/a:") || strings.HasPrefix(jLow, "-a=") || strings.HasPrefix(jLow, "/a=")) {
					i = j - 1
					break
				}
				targetArgs = append(targetArgs, unwrapMatchingQuotes(args[j]))
				i = j
			}
		case strings.HasPrefix(low, "-c:") || strings.HasPrefix(low, "/c:") || strings.HasPrefix(low, "-c=") || strings.HasPrefix(low, "/c="):
			targetArgs = append(targetArgs, unwrapMatchingQuotes(tok[3:]))
		default:
			if strings.HasPrefix(low, "-") || strings.HasPrefix(low, "/") {
				return "", nil, false
			}
		}
	}
	if strings.TrimSpace(targetExe) == "" || strings.HasPrefix(strings.TrimSpace(targetExe), "-") {
		return "", nil, false
	}
	return targetExe, targetArgs, true
}

// extractWindowsTailSliceFallbackCandidates enforces Pillar 3 in a single
// strictly non-reentrant, budget-bounded linear pass: it scans every position i
// (including i == 0 for outer fallback wrappers such as pcwrun/explorer/cmd)
// without ever recursively re-entering tail-slice fallback on overlapping
// suffixes (preventing exponential O(2^N) blowup on repeated `start` tokens).
func extractWindowsTailSliceFallbackCandidates(tokens []string, quoted []bool) []*permission.Desktop {
	budget := maxWindowsTailFallbackWrapperSteps
	return extractWindowsTailSliceFallbackWithBudget(tokens, quoted, &budget)
}

func normalizeTailFallbackToken(raw string) string {
	rawTok := strings.TrimSpace(raw)
	if rawTok == "" {
		return ""
	}
	tok := stripWindowsPairedInlineQuotes(unwrapMatchingQuotes(rawTok))
	cleaned := strings.TrimLeft(tok, "@(")
	if foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(cleaned); valid && foundCK && inlineCmd != "" {
		cleaned = strings.TrimLeft(inlineCmd, "@(")
	}
	return cleaned
}

func isTailFallbackLauncherOrWrapperToken(cleaned string) bool {
	if cleaned == "" {
		return false
	}
	return windowsStructuredLauncherKindForExe(cleaned) != winStructuredLauncherNone ||
		isWindowsPowerShellStartProcessCmdlet(cleaned) ||
		isWindowsPowerShellIEXCmdlet(cleaned) ||
		windowsWrapperKindForExe(cleaned) != winWrapperNone
}

func hasRemainingWindowsLauncherOrWrapper(tokens []string) bool {
	for _, raw := range tokens {
		if isTailFallbackLauncherOrWrapperToken(normalizeTailFallbackToken(raw)) {
			return true
		}
	}
	return false
}

func extractWindowsTailSliceFallbackWithBudget(tokens []string, quoted []bool, budget *int) []*permission.Desktop {
	if len(tokens) == 0 || budget == nil {
		return nil
	}
	if *budget <= 0 {
		if hasRemainingWindowsLauncherOrWrapper(tokens) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("indirect launcher chain exceeded inspection budget")}
		}
		return nil
	}
	var out []*permission.Desktop
	for i := 0; i < len(tokens); i++ {
		cleaned := normalizeTailFallbackToken(tokens[i])
		if cleaned == "" {
			continue
		}
		if *budget <= 0 {
			if hasRemainingWindowsLauncherOrWrapper(tokens[i:]) {
				out = append(out, windowsFailClosedBlockedAppDesktop("indirect launcher chain exceeded inspection budget"))
			}
			break
		}
		tail := tokens[i+1:]
		tailQuoted := quotedAfter(quoted, i+1)
		nextCleaned := ""
		if len(tail) >= 1 {
			nextCleaned = normalizeTailFallbackToken(tail[0])
		}

		if kind := windowsStructuredLauncherKindForExe(cleaned); kind != winStructuredLauncherNone {
			// Skip adjacent identical structured launcher tokens (e.g. 65x `tar`)
			// in O(1) without burning inspection budget.
			if nextCleaned != "" && windowsStructuredLauncherKindForExe(nextCleaned) == kind {
				continue
			}
			*budget--
			if cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, tail, 0, false); ok {
				out = append(out, cands...)
			}
			// Handle `pcalua -unknown -a sftp -c -D1Password` where `-c` belongs to
			// pcalua rather than sftp's `-c <cipher>` flag.
			if i > 0 && len(tail) >= 2 && *budget > 0 {
				prevLow := asciiLowerString(stripWindowsPairedInlineQuotes(strings.TrimSpace(tokens[i-1])))
				firstTailLow := asciiLowerString(stripWindowsPairedInlineQuotes(strings.TrimSpace(tail[0])))
				if (prevLow == "-a" || prevLow == "/a") && (firstTailLow == "-c" || firstTailLow == "/c") {
					*budget--
					if cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, tail[1:], 0, false); ok {
						out = append(out, cands...)
					}
				}
			}
			continue
		}
		// Skip adjacent redundant flat `start start ...` wrappers BEFORE checking
		// Start-Process (since `start` is also a PowerShell Start-Process alias),
		// so repeated `start` tokens scan in strictly O(N) linear time.
		if isWindowsStartWrapper(cleaned) && nextCleaned != "" && isWindowsStartWrapper(nextCleaned) {
			continue
		}
		if isWindowsPowerShellStartProcessCmdlet(cleaned) {
			if nextCleaned != "" && isWindowsPowerShellStartProcessCmdlet(nextCleaned) {
				continue
			}
			usePSStartProc := !strings.EqualFold(cleaned, "start")
			if !usePSStartProc {
				for _, t := range tail {
					if strings.HasPrefix(strings.TrimSpace(t), "-") {
						usePSStartProc = true
						break
					}
				}
			}
			if usePSStartProc {
				*budget--
				rawTail := strings.Join(tokens[i:], " ")
				if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(rawTail, tail, tailQuoted); ok {
					if cands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, 0, false); handled {
						out = append(out, cands...)
					}
				}
				continue
			}
		}
		if isWindowsPowerShellIEXCmdlet(cleaned) {
			*budget--
			if expr, ok := extractWindowsPowerShellIEXArg(tail); ok {
				if cands, handled := resolveStructuredWindowsShellStringWithFallback(expr, winShellDialectPowerShell, 1, false); handled {
					out = append(out, cands...)
				} else {
					out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(expr, true, 1, false)...)
				}
			}
			continue
		}
		wk := windowsWrapperKindForExe(cleaned)
		if wk == winWrapperNone {
			continue
		}
		// Skip ONLY adjacent redundant `cmd /c cmd ...` (never `cmd /c echo ...`)
		// and identical adjacent non-cmd wrapper tokens in O(1).
		if wk == winWrapperCmd && len(tail) >= 2 {
			if foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(tail[0]); valid && foundCK && inlineCmd == "" &&
				windowsWrapperKindForExe(normalizeTailFallbackToken(tail[1])) == winWrapperCmd {
				continue
			}
		} else if wk != winWrapperCmd && nextCleaned != "" && windowsWrapperKindForExe(nextCleaned) == wk {
			continue
		}
		*budget--
		if cands, handled := analyzeWindowsCommandInvocationWithFallback(cleaned, tail, tailQuoted, 0, false); handled {
			out = append(out, cands...)
			continue
		}
		// When wt.exe fails due to an unknown flag (e.g. `wt --unknown new-tab
		// echo "a;new-tab sftp" -D1Password`), split on unescaped `;` (even inside
		// quotes) so every subsequent wt subcommand segment is still inspected.
		if wk == winWrapperWT {
			for _, sub := range splitWindowsWTSubcommands(tail) {
				if *budget <= 0 {
					if hasRemainingWindowsLauncherOrWrapper(sub) {
						out = append(out, windowsFailClosedBlockedAppDesktop("indirect launcher chain exceeded inspection budget"))
					}
					break
				}
				if subCands, ok := analyzeWindowsWTSubcommandWithFallback(sub, 0, false); ok {
					out = append(out, subCands...)
				} else {
					out = append(out, extractWindowsTailSliceFallbackWithBudget(sub, nil, budget)...)
				}
			}
		}
	}
	return out
}

func extractWindowsTailSliceFallbackFromString(raw string) []*permission.Desktop {
	budget := maxWindowsTailFallbackWrapperSteps
	return extractWindowsTailSliceFallbackFromStringWithBudget(raw, &budget, 0)
}

func extractWindowsTailSliceFallbackFromStringWithBudget(raw string, budget *int, depth int) []*permission.Desktop {
	if strings.TrimSpace(raw) == "" || budget == nil || depth > 4 {
		return nil
	}
	var out []*permission.Desktop
	for _, block := range extractPowerShellEmbeddedScriptBlocks(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(block, budget, depth+1)...)
	}
	for _, sub := range extractPowerShellSubexpressions(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(sub, budget, depth+1)...)
	}
	for _, sub := range extractPosixCommandSubstitutions(raw) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(sub, budget, depth+1)...)
	}
	segs := splitWindowsShellCommandSegments(raw, winShellDialectPowerShell)
	for _, seg := range segs {
		if len(seg.argv) < 2 {
			continue
		}
		if isSafeWindowsPrintSegment(seg, winShellDialectCmd) || isSafeWindowsPrintSegment(seg, winShellDialectPowerShell) {
			continue
		}
		argv, quoted := stripWindowsCmdCommandPrefixes(seg.argv, seg.quoted)
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		argv, quoted, _ = stripPowerShellAssignmentPrefix(argv, quoted)
		out = append(out, extractWindowsTailSliceFallbackWithBudget(argv, quoted, budget)...)
	}
	return out
}
