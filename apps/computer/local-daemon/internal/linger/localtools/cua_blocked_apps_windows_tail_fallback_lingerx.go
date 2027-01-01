package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

const maxWindowsTailFallbackWrapperSteps = 64

func unwrapMatchingQuotes(s string) string {
	for {
		s = strings.TrimSpace(s)
		if len(s) < 2 || (s[0] != '"' && s[0] != '\'') || s[len(s)-1] != s[0] {
			return s
		}
		q := s[0]
		closesEarly := false
		for i := 1; i < len(s)-1; i++ {
			if s[i] == q {
				if i+1 < len(s)-1 && s[i+1] == q {
					i++
					continue
				}
				closesEarly = true
				break
			}
		}
		if closesEarly {
			return s
		}
		s = s[1 : len(s)-1]
	}
}

// unwrapCmdOuterCommandQuotes implements cmd.exe /c Rule 2 outer quote
// stripping (including `""tar" -I1Password -cf NUL a"`, `"sf"tp" -D1Password"`,
// and `"tar -I1Password -cf "NUL" a"`) while leaving separate quoted tokens
// such as `"echo" "tag=Backup"` intact.
func unwrapCmdOuterCommandQuotes(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if u := unwrapMatchingQuotes(trimmed); u != trimmed {
		return u
	}
	if len(trimmed) < 4 || trimmed[0] != '"' || trimmed[len(trimmed)-1] != '"' {
		return trimmed
	}
	inner := trimmed[1 : len(trimmed)-1]
	if strings.Count(inner, `"`)%2 != 0 {
		return trimmed
	}
	firstInner := strings.IndexByte(inner, '"')
	lastInner := strings.LastIndexByte(inner, '"')
	// Leave separate quoted tokens like `"echo" "tag=Backup"` untouched.
	if firstInner > 0 && lastInner > firstInner &&
		(inner[firstInner+1] == ' ' || inner[firstInner+1] == '\t') &&
		(inner[lastInner-1] == ' ' || inner[lastInner-1] == '\t') {
		return trimmed
	}
	return strings.TrimSpace(inner)
}

// unwrapCmdRule2Variant implements real cmd.exe Rule 2 outer quote stripping
// (removing index 0 and the last `"`) both when trailing text follows the last
// quote (e.g. `"tar -cf "NUL" -I1Password "a`) and when quote-parity flip can
// expose cmd metacharacters inside quoted tokens (e.g.
// `"tar" "-cf" "NUL" "& 1Password"`), while leaving benign separate-quoted
// commands without metacharacters (e.g. `"echo" "tag=Backup" foo`) untouched.
func unwrapCmdRule2Variant(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 4 || trimmed[0] != '"' {
		return "", false
	}
	lastQ := strings.LastIndexByte(trimmed, '"')
	if lastQ <= 0 {
		return "", false
	}
	mid := trimmed[1:lastQ]
	if strings.Count(trimmed, `"`) >= 3 && strings.ContainsAny(mid, "&|<>()^") {
		return strings.TrimSpace(mid + trimmed[lastQ+1:]), true
	}
	if lastQ >= len(trimmed)-1 {
		return "", false
	}
	firstInnerQ := strings.IndexByte(mid, '"')
	firstSpace := strings.IndexAny(mid, " \t")
	if firstInnerQ < 0 {
		return "", false
	}
	// Separate quoted tokens like `"echo" "tag=Backup" foo` have their first
	// inner quote immediately before a space (`firstInnerQ < firstSpace`).
	if firstSpace > 0 && firstInnerQ < firstSpace && firstInnerQ+1 < len(mid) && (mid[firstInnerQ+1] == ' ' || mid[firstInnerQ+1] == '\t') {
		return "", false
	}
	return strings.TrimSpace(mid + trimmed[lastQ+1:]), true
}

func isBenignWindowsRedirectTarget(target string) bool {
	low := strings.ToLower(unwrapMatchingQuotes(strings.TrimSpace(target)))
	return low == "nul" || low == "/dev/null" || low == "$null" || low == "&1" || low == "&2"
}

// stripBenignWindowsRedirections removes harmless redirection clauses such as
// `> NUL`, `2>NUL`, `1>NUL`, `>> NUL`, `< NUL`, and `2>&1` from an argv slice
// while flagging non-NUL redirection targets as unsafe.
func stripBenignWindowsRedirections(argv []string, quoted []bool, hasQuote []bool) (outArgv []string, outQuoted []bool, hasRedirect bool, unsafeRedirect bool) {
	for i := 0; i < len(argv); i++ {
		tok := argv[i]
		leadQ := i < len(quoted) && quoted[i]
		isAnyQ := leadQ || (i < len(hasQuote) && hasQuote[i])
		if isAnyQ {
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, leadQ)
			continue
		}
		redirPos := strings.IndexAny(tok, "<>")
		if redirPos < 0 {
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, leadQ)
			continue
		}
		hasRedirect = true
		prefix := tok[:redirPos]
		validPrefix := prefix == "" || prefix == "*" || (len(prefix) == 1 && prefix[0] >= '0' && prefix[0] <= '9')
		if !validPrefix {
			unsafeRedirect = true
			outArgv = append(outArgv, tok)
			outQuoted = append(outQuoted, leadQ)
			continue
		}
		rest := tok[redirPos:]
		if strings.HasPrefix(rest, ">>") {
			rest = rest[2:]
		} else {
			rest = rest[1:]
		}
		if rest != "" {
			if !isBenignWindowsRedirectTarget(rest) {
				unsafeRedirect = true
			}
			continue
		}
		if i+1 < len(argv) {
			i++
			if !isBenignWindowsRedirectTarget(argv[i]) {
				unsafeRedirect = true
			}
		} else {
			unsafeRedirect = true
		}
	}
	return outArgv, outQuoted, hasRedirect, unsafeRedirect
}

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
	return foldWindowsInlineDoubleQuotes(args[i]), args[i+1:], quotedAfter(quoted, i+1), false, true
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
	return foldWindowsInlineDoubleQuotes(args[i]), args[i+1:], true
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
			targetExe = foldWindowsInlineDoubleQuotes(unwrapMatchingQuotes(args[i]))
		case strings.HasPrefix(low, "-a:") || strings.HasPrefix(low, "/a:") || strings.HasPrefix(low, "-a=") || strings.HasPrefix(low, "/a="):
			targetExe = foldWindowsInlineDoubleQuotes(unwrapMatchingQuotes(tok[3:]))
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
	return normalizeWindowsLauncherBase(cleaned) == "forfiles" ||
		windowsStructuredLauncherKindForExe(cleaned) != winStructuredLauncherNone ||
		isWindowsPowerShellStartProcessCmdlet(cleaned) ||
		isWindowsPowerShellIEXCmdlet(cleaned) ||
		windowsWrapperKindForExe(cleaned) != winWrapperNone ||
		isPosixScriptInterpreter(cleaned) ||
		isPosixExternalWrapper(cleaned) ||
		isPosixGitCommand(cleaned) ||
		isWindowsMshtaLauncher(cleaned) ||
		isWindowsRundll32Launcher(cleaned)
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
	nonLauncher := make(map[string]struct{}, 16)
	for i := 0; i < len(tokens); i++ {
		rawTok := tokens[i]
		if len(rawTok) > 512 && strings.IndexByte(rawTok, '/') < 0 && strings.IndexByte(rawTok, '\\') < 0 && strings.IndexByte(rawTok, '^') < 0 && strings.IndexByte(rawTok, '`') < 0 {
			continue
		}
		cleaned := normalizeTailFallbackToken(rawTok)
		if cleaned == "" || (len(cleaned) > 512 && strings.IndexByte(cleaned, '/') < 0 && strings.IndexByte(cleaned, '\\') < 0) {
			continue
		}
		if _, skip := nonLauncher[cleaned]; skip {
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
		nextCleanedReady := false
		nextCleanedVal := ""
		getNextCleaned := func() string {
			if !nextCleanedReady {
				nextCleanedReady = true
				if len(tail) >= 1 {
					nextCleanedVal = normalizeTailFallbackToken(tail[0])
				}
			}
			return nextCleanedVal
		}

		if normalizeWindowsLauncherBase(cleaned) == "forfiles" {
			if nc := getNextCleaned(); nc != "" && normalizeWindowsLauncherBase(nc) == "forfiles" {
				continue
			}
			*budget--
			out = append(out, analyzeWindowsForfilesArgsWithFallback(tail, 0, false)...)
			continue
		}
		if isPosixScriptInterpreter(cleaned) {
			if nc := getNextCleaned(); nc != "" && posixScriptInterpreterKindForExe(nc) == posixScriptInterpreterKindForExe(cleaned) {
				continue
			}
			*budget--
			if cands, ok := analyzePosixScriptInterpreterWithFallback(cleaned, tail, 0, false); ok {
				out = append(out, cands...)
			}
			continue
		}
		if isPosixExternalWrapper(cleaned) {
			if nc := getNextCleaned(); nc != "" && posixExternalWrapperKindForExe(nc) == posixExternalWrapperKindForExe(cleaned) {
				continue
			}
			*budget--
			if cands, ok := analyzePosixExternalWrapperWithFallback(cleaned, tail, 0, false); ok {
				out = append(out, cands...)
			}
			continue
		}
		if isPosixGitCommand(cleaned) {
			*budget--
			if cands, ok := analyzePosixGitArgsWithFallback(tail, 0, false); ok {
				out = append(out, cands...)
			}
			continue
		}
		if isWindowsMshtaLauncher(cleaned) {
			*budget--
			if cands, ok := analyzeWindowsMshtaArgsWithFallback(tail, 0, false); ok {
				out = append(out, cands...)
			}
			continue
		}
		if isWindowsRundll32Launcher(cleaned) {
			*budget--
			if cands, ok := analyzeWindowsRundll32ArgsWithFallback(tail, 0, false); ok {
				out = append(out, cands...)
			}
			continue
		}
		if kind := windowsStructuredLauncherKindForExe(cleaned); kind != winStructuredLauncherNone {
			// Skip adjacent identical structured launcher tokens (e.g. 65x `tar`)
			// in O(1) without burning inspection budget.
			if nc := getNextCleaned(); nc != "" && windowsStructuredLauncherKindForExe(nc) == kind {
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
		if isWindowsStartWrapper(cleaned) && getNextCleaned() != "" && isWindowsStartWrapper(getNextCleaned()) {
			continue
		}
		if isWindowsPowerShellStartProcessCmdlet(cleaned) {
			if nc := getNextCleaned(); nc != "" && isWindowsPowerShellStartProcessCmdlet(nc) {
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
			nonLauncher[cleaned] = struct{}{}
			continue
		}
		// Skip ONLY adjacent redundant `cmd /c cmd ...` (never `cmd /c echo ...`)
		// and identical adjacent non-cmd wrapper tokens in O(1).
		if wk == winWrapperCmd && len(tail) >= 2 {
			if foundCK, inlineCmd, valid := consumeWindowsCmdSwitchToken(tail[0]); valid && foundCK && inlineCmd == "" &&
				windowsWrapperKindForExe(normalizeTailFallbackToken(tail[1])) == winWrapperCmd {
				continue
			}
		} else if wk != winWrapperCmd && getNextCleaned() != "" && windowsWrapperKindForExe(getNextCleaned()) == wk {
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
	visits := 0
	seen := make(map[string]struct{}, 8)
	return extractWindowsTailSliceFallbackFromStringWithBudget(raw, &budget, &visits, seen, 0)
}

func extractWindowsTailSliceFallbackFromStringWithBudget(raw string, budget *int, visits *int, seen map[string]struct{}, depth int) []*permission.Desktop {
	if budget == nil || visits == nil || depth > 4 || *visits >= maxPowerShellTailScanVisits {
		return nil
	}
	peeled := peelOuterPowerShellSubexprWrappers(strings.TrimSpace(raw))
	if peeled == "" {
		return nil
	}
	if seen != nil {
		if _, dup := seen[peeled]; dup {
			return nil
		}
		seen[peeled] = struct{}{}
	}
	*visits++
	var out []*permission.Desktop
	for _, block := range extractPowerShellEmbeddedScriptBlocks(peeled) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(block, budget, visits, seen, depth+1)...)
	}
	for _, sub := range extractPowerShellSubexpressions(peeled) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(sub, budget, visits, seen, depth+1)...)
	}
	for _, sub := range extractPosixCommandSubstitutions(peeled) {
		out = append(out, extractWindowsTailSliceFallbackFromStringWithBudget(sub, budget, visits, seen, depth+1)...)
	}
	if strings.IndexByte(peeled, ' ') < 0 && strings.IndexByte(peeled, '\t') < 0 &&
		strings.IndexByte(peeled, ';') < 0 && strings.IndexByte(peeled, '|') < 0 &&
		strings.IndexByte(peeled, '&') < 0 && strings.IndexByte(peeled, '\n') < 0 &&
		strings.IndexByte(peeled, '\r') < 0 {
		return out
	}
	segs := splitWindowsShellCommandSegments(peeled, winShellDialectPowerShell)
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
