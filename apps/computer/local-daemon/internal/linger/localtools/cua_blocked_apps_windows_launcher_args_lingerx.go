package localtools

import (
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

var windowsEmbeddedPathPattern = regexp.MustCompile(`(?i)(?:[a-z]:[\\/]|\\\\|%[a-z0-9_()]+%[\\/])[^\r\n"'&|;<>]+?\.(?:appref-ms|exe|lnk|url|com|scr|pif|bat|cmd|msi|vbs|vbe|ps1|hta|wsf|wsh|js|jse)\b`)

// windowsForfilesHexEscapePattern matches TAB (0x09) and printable ASCII
// 0x20-0x7E escapes decoded by Windows forfiles.exe /c.
var windowsForfilesHexEscapePattern = regexp.MustCompile(`(?i)0x(?:09|[2-6][0-9a-f]|7[0-9a-e])`)

func decodeWindowsForfilesHexEscapes(raw string) string {
	return windowsForfilesHexEscapePattern.ReplaceAllStringFunc(raw, func(m string) string {
		v, err := strconv.ParseUint(m[2:], 16, 8)
		if err != nil {
			return m
		}
		return string(byte(v))
	})
}

// unwrapWindowsForfilesCommand extracts the `/c` command string from valid
// forfiles arguments (skipping benign `/p`, `/m`, `/d`, `/s` flags) so hex
// escapes in `/c` decode before structured parsing without flagging benign
// `/p C:\Backup` paths. Returns ok=false on unknown flags or missing `/c`.
func unwrapWindowsForfilesCommand(args []string) (string, bool) {
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitWindowsShellCommandSegments(args[0], winShellDialectCmd)
		if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) > 0 {
			args = segs[0].argv
		} else {
			return "", false
		}
	}
	var cmdStr string
	sawCmd := false
	for i := 0; i < len(args); i++ {
		tok := stripWindowsPairedInlineQuotes(strings.TrimSpace(args[i]))
		low := asciiLowerString(tok)
		switch low {
		case "/s", "-s":
			continue
		case "/p", "-p", "/m", "-m", "/d", "-d":
			if i+1 >= len(args) {
				return "", false
			}
			i++
		case "/c", "-c":
			if i+1 >= len(args) {
				return "", false
			}
			i++
			cmdStr = unwrapMatchingQuotes(args[i])
			sawCmd = true
		default:
			if len(low) > 2 && (strings.HasPrefix(low, "/c:") || strings.HasPrefix(low, "-c:") || strings.HasPrefix(low, "/c=") || strings.HasPrefix(low, "-c=")) {
				cmdStr = unwrapMatchingQuotes(tok[3:])
				sawCmd = true
				continue
			}
			return "", false
		}
	}
	if !sawCmd || strings.TrimSpace(cmdStr) == "" {
		return "", false
	}
	return cmdStr, true
}

func analyzeWindowsShellSegmentWithFallback(seg windowsShellSegment, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		if inner, ok := unwrapPowerShellScriptBlock(seg.rawText); ok {
			if blockCands, handled := resolveStructuredWindowsShellStringWithFallback(inner, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				return blockCands, true
			}
			return extractWindowsCommandArgCandidatesPlainWithFallback(inner, true, 0, allowTailFallback), true
		}
	}
	if len(seg.argv) == 0 {
		if seg.rawText != "" {
			return extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback), true
		}
		return nil, true
	}
	argv := seg.argv
	quoted := seg.quoted
	var elseArgv []string
	var elseQuoted []bool
	if dialect == winShellDialectCmd {
		argv, quoted = stripWindowsCmdCommandPrefixes(argv, quoted)
		argv, quoted, elseArgv, elseQuoted = splitWindowsCmdIfElseBranches(argv, quoted)
	} else {
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		var strippedAssign bool
		argv, quoted, strippedAssign = stripPowerShellAssignmentPrefix(argv, quoted)
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
		if strippedAssign && seg.unsafeMeta && !seg.hasRedirect {
			rhsRaw := stripPowerShellRawAssignmentPrefix(seg.rawText)
			if rhsRaw != "" && !strings.ContainsAny(rhsRaw, "$`(){}<>&|;\r\n") {
				seg.unsafeMeta = false
				seg.rawText = rhsRaw
			}
		}
	}
	if len(argv) == 0 {
		return nil, true
	}

	var elseCands []*permission.Desktop
	if len(elseArgv) > 0 {
		elseSeg := windowsShellSegment{
			argv:       elseArgv,
			quoted:     elseQuoted,
			rawText:    strings.Join(elseArgv, " "),
			unsafeMeta: seg.unsafeMeta,
		}
		if ec, ok := analyzeWindowsShellSegmentWithFallback(elseSeg, dialect, depth+1, allowTailFallback); ok {
			elseCands = ec
		} else {
			elseCands = extractWindowsCommandArgCandidatesPlainWithFallback(elseSeg.rawText, true, 0, allowTailFallback)
		}
	}

	// Decode forfiles /c hex escapes (0x09, 0x20-0x7E) BEFORE structured parsing
	// so `forfiles ... /c "echo ok 0x26 1Password"` or `"tar -cf NUL 0x2dI1Password a"`
	// never short-circuits before decoding.
	if normalizeWindowsLauncherBase(argv[0]) == "forfiles" {
		out := append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), elseCands...)
		if cmdStr, ok := unwrapWindowsForfilesCommand(argv[1:]); ok {
			decoded := decodeWindowsForfilesHexEscapes(cmdStr)
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth+1, allowTailFallback)...)
			return out, true
		}
		for i := 1; i < len(argv); i++ {
			decoded := decodeWindowsForfilesHexEscapes(argv[i])
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth+1, allowTailFallback)...)
		}
		return out, true
	}

	if !seg.unsafeMeta {
		if isSafeWindowsPrintSegment(seg, dialect) {
			return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), elseCands...), true
		}
		if schtasksExes, ok := parseReadOnlyWindowsSchtasksQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range schtasksExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return append(out, elseCands...), true
		}
		if serviceExes, ok := parseReadOnlyWindowsServiceQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range serviceExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return append(out, elseCands...), true
		}
		if dialect == winShellDialectPowerShell && isWindowsPowerShellIEXCmdlet(argv[0]) {
			if expr, ok := extractWindowsPowerShellIEXArg(argv[1:]); ok {
				return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), extractWindowsPowerShellCommandCandidatesWithFallback(expr, depth+1, allowTailFallback)...), true
			}
			return nil, false
		}
		if dialect == winShellDialectPowerShell && isWindowsPowerShellStartProcessCmdlet(argv[0]) {
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
				if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); handled {
					return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), subCands...), true
				}
			}
			return nil, false
		}
		if subCands, handled := analyzeWindowsCommandInvocationWithFallback(argv[0], argv[1:], quotedAfter(quoted, 1), depth+1, allowTailFallback); handled {
			return append(subCands, elseCands...), true
		}
		return append(extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback), elseCands...), true
	}

	// Segment contains unsafe shell metacharacters: fail closed by taking the
	// UNION of generic plain extraction with structured launcher/wrapper,
	// Start-Process, iex, PowerShell backtick/dynamic-call/`$(...)`/condition/
	// `{...}` blocks, and cmd else-branches.
	out := append(extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback), elseCands...)
	if dialect == winShellDialectPowerShell {
		if unescapedPS := unescapePowerShellBackticks(seg.rawText); unescapedPS != seg.rawText {
			if uCands, handled := resolveStructuredWindowsShellStringWithFallback(unescapedPS, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, uCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(unescapedPS, true, 0, allowTailFallback)...)
			}
		}
		if foldedPS, ok := foldPowerShellDynamicCallOperator(seg.rawText); ok {
			if fCands, handled := resolveStructuredWindowsShellStringWithFallback(foldedPS, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, fCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(foldedPS, true, 0, allowTailFallback)...)
			}
		} else if dynRest, isDyn := extractPowerShellDynamicCallRest(seg.rawText); isDyn {
			// Unfolded dynamic call (`& $x ...`, `$null = & $x ...`, `& ($cmd) ...`):
			// always fail closed (non-Start-Process targets like `& $x -D1Password`
			// cannot be resolved statically) AND inspect any Start-Process-shaped tail.
			out = append(out, windowsFailClosedBlockedAppDesktop("dynamic PowerShell call operator target"))
			if dynRest != "" {
				restSegs := splitWindowsShellCommandSegments(dynRest, winShellDialectPowerShell)
				if len(restSegs) == 1 && len(restSegs[0].argv) > 0 {
					if targetExe, targetArgs, spOK := unwrapWindowsPowerShellStartProcess(dynRest, restSegs[0].argv, restSegs[0].quoted); spOK {
						if spCands, spHandled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); spHandled {
							out = append(out, spCands...)
						}
					}
				}
			}
		}
		for _, block := range extractPowerShellEmbeddedScriptBlocks(seg.rawText) {
			if blockCands, handled := resolveStructuredWindowsShellStringWithFallback(block, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, blockCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(block, true, 0, allowTailFallback)...)
			}
		}
		for _, subExpr := range extractPowerShellSubexpressions(seg.rawText) {
			if subCands, handled := resolveStructuredWindowsShellStringWithFallback(subExpr, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, subCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(subExpr, true, 0, allowTailFallback)...)
			}
		}
		for _, condExpr := range extractPowerShellConditionParens(seg.rawText) {
			if condCands, handled := resolveStructuredWindowsShellStringWithFallback(condExpr, winShellDialectPowerShell, depth+1, allowTailFallback); handled {
				out = append(out, condCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(condExpr, true, 0, allowTailFallback)...)
			}
		}
		if isWindowsPowerShellIEXCmdlet(argv[0]) {
			if expr, ok := extractWindowsPowerShellIEXArg(argv[1:]); ok {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(expr, depth+1, allowTailFallback)...)
			}
		}
		if isWindowsPowerShellStartProcessCmdlet(argv[0]) {
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
				if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); handled {
					out = append(out, subCands...)
				}
			}
		}
	}
	if subCands, handled := analyzeWindowsCommandInvocationWithFallback(argv[0], argv[1:], quotedAfter(quoted, 1), depth+1, allowTailFallback); handled {
		out = append(out, subCands...)
	}
	return out, true
}

func quotedAfter(quoted []bool, start int) []bool {
	if start >= len(quoted) {
		return nil
	}
	return quoted[start:]
}

func hasStructuredOrSafeWindowsSegment(segs []windowsShellSegment, dialect windowsShellDialect) bool {
	for _, seg := range segs {
		if dialect == winShellDialectPowerShell {
			if _, ok := unwrapPowerShellScriptBlock(seg.rawText); ok {
				return true
			}
			if _, ok := foldPowerShellDynamicCallOperator(seg.rawText); ok {
				return true
			}
			if _, ok := extractPowerShellDynamicCallRest(seg.rawText); ok {
				return true
			}
			if strings.ContainsRune(seg.rawText, '`') {
				return true
			}
			if len(extractPowerShellEmbeddedScriptBlocks(seg.rawText)) > 0 ||
				len(extractPowerShellSubexpressions(seg.rawText)) > 0 ||
				len(extractPowerShellConditionParens(seg.rawText)) > 0 {
				return true
			}
		}
		if len(seg.argv) == 0 {
			continue
		}
		if !seg.unsafeMeta && isSafeWindowsPrintSegment(seg, dialect) {
			return true
		}
		argv := seg.argv
		if dialect == winShellDialectCmd {
			argv, _ = stripWindowsCmdCommandPrefixes(argv, nil)
			if _, _, elseArgv, _ := splitWindowsCmdIfElseBranches(argv, nil); len(elseArgv) > 0 {
				return true
			}
		} else {
			argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
			argv, _, _ = stripPowerShellAssignmentPrefix(argv, nil)
			argv, _ = stripPowerShellInvocationPrefixes(argv, nil)
		}
		if len(argv) == 0 {
			continue
		}
		if dialect == winShellDialectPowerShell && (isWindowsPowerShellStartProcessCmdlet(argv[0]) || isWindowsPowerShellIEXCmdlet(argv[0])) {
			return true
		}
		if windowsStructuredLauncherKindForExe(argv[0]) != winStructuredLauncherNone ||
			windowsWrapperKindForExe(argv[0]) != winWrapperNone {
			return true
		}
	}
	return false
}

func resolveStructuredWindowsShellStringWithFallback(raw string, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	var rule2AltCands []*permission.Desktop
	if dialect == winShellDialectCmd {
		if alt, ok := unwrapCmdRule2Variant(raw); ok {
			if altCands, altHandled := resolveStructuredWindowsShellStringWithFallback(alt, winShellDialectCmd, depth+1, allowTailFallback); altHandled {
				rule2AltCands = append(rule2AltCands, altCands...)
			} else {
				rule2AltCands = append(rule2AltCands, extractWindowsCommandArgCandidatesPlainWithFallback(alt, true, 0, allowTailFallback)...)
			}
		}
		raw = unwrapCmdOuterCommandQuotes(raw)
	}
	segs := splitWindowsShellCommandSegments(raw, dialect)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		if len(rule2AltCands) > 0 {
			return rule2AltCands, true
		}
		return nil, false
	}
	out := rule2AltCands
	for _, seg := range segs {
		segCands, ok := analyzeWindowsShellSegmentWithFallback(seg, dialect, depth, allowTailFallback)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func resolveStructuredWindowsArgvSegmentsWithFallback(rest []string, quoted []bool, dialect windowsShellDialect, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || len(rest) == 0 {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		return resolveStructuredWindowsShellStringWithFallback(joinPowerShellCommandArgs(rest), winShellDialectPowerShell, depth, allowTailFallback)
	}
	if len(rest) == 1 {
		return resolveStructuredWindowsShellStringWithFallback(rest[0], dialect, depth, allowTailFallback)
	}
	var (
		segs      []windowsShellSegment
		curArgv   []string
		curQuoted []bool
	)
	flush := func(pipedOut bool) {
		if len(curArgv) > 0 {
			cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(curArgv, curQuoted, nil)
			unsafeClean := unsafeRedir
			for _, tok := range cleanArgv {
				if strings.ContainsAny(tok, "&|()%!^`$\r\n{}") {
					unsafeClean = true
					break
				}
			}
			segs = append(segs, windowsShellSegment{
				argv:        cleanArgv,
				quoted:      cleanQuoted,
				rawText:     strings.Join(curArgv, " "),
				pipedOut:    pipedOut,
				hasRedirect: hasRedir,
				unsafeMeta:  unsafeClean,
			})
		}
		curArgv = nil
		curQuoted = nil
	}
	for i, elem := range rest {
		trimmed := strings.TrimSpace(elem)
		switch trimmed {
		case "&&", "||", "&":
			flush(false)
			continue
		case "|":
			flush(true)
			continue
		}
		wasQuoted := (i < len(quoted) && quoted[i]) || (len(trimmed) >= 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"')
		unwrapped := unwrapMatchingQuotes(trimmed)
		// Split unquoted tokens containing inline control operators (e.g. `hi&1Password`)
		// while keeping benign fd redirections (`2>&1`, `1>&2`) intact.
		if !wasQuoted && strings.ContainsAny(unwrapped, "&|") &&
			!strings.HasSuffix(unwrapped, ">&1") && !strings.HasSuffix(unwrapped, ">&2") {
			subSegs := splitWindowsShellCommandSegments(unwrapped, dialect)
			if len(subSegs) > 1 {
				for sIdx, sub := range subSegs {
					curArgv = append(curArgv, sub.argv...)
					curQuoted = append(curQuoted, sub.quoted...)
					if sIdx+1 < len(subSegs) {
						flush(sub.pipedOut)
					}
				}
				continue
			}
		}
		curArgv = append(curArgv, unwrapped)
		curQuoted = append(curQuoted, wasQuoted)
	}
	flush(false)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		return nil, false
	}
	var out []*permission.Desktop
	for _, seg := range segs {
		segCands, ok := analyzeWindowsShellSegmentWithFallback(seg, dialect, depth, allowTailFallback)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlainWithFallback(seg.rawText, true, 0, allowTailFallback)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func analyzeWindowsCommandInvocation(exe string, args []string, depth int) ([]*permission.Desktop, bool) {
	return analyzeWindowsCommandInvocationWithFallback(exe, args, nil, depth, true)
}

func analyzeWindowsCommandInvocationWithFallback(exe string, args []string, quoted []bool, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	var exeCands []*permission.Desktop
	// Iteratively peel flat wrapper chains (cmd /c|/r, start, conhost, pcalua)
	// in O(N) without exhausting recursion depth on 40x+ nested chains.
	const maxFlatUnwrapSteps = 256
	for step := 0; step < maxFlatUnwrapSteps; step++ {
		exeCands = append(exeCands, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
		if kind := windowsStructuredLauncherKindForExe(exe); kind != winStructuredLauncherNone {
			cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, args, depth, allowTailFallback)
			if !ok {
				return nil, false
			}
			return append(exeCands, cands...), true
		}
		switch windowsWrapperKindForExe(exe) {
		case winWrapperCmd:
			rest, restQ, ok := extractWindowsCmdWrappedRestQuoted(args, quoted)
			if !ok {
				return nil, false
			}
			// Peel flat single-segment cmd /c chains iteratively when safe.
			if len(rest) == 1 {
				unwrapped := unwrapCmdOuterCommandQuotes(rest[0])
				segs := splitWindowsShellCommandSegments(unwrapped, winShellDialectCmd)
				if len(segs) == 1 && !segs[0].unsafeMeta && len(segs[0].argv) >= 2 {
					innerArgv, innerQ := stripWindowsCmdCommandPrefixes(segs[0].argv, segs[0].quoted)
					if len(innerArgv) >= 2 && isWindowsCmdLauncher(innerArgv[0]) {
						exe = innerArgv[0]
						args = innerArgv[1:]
						quoted = quotedAfter(innerQ, 1)
						continue
					}
				}
			} else if len(rest) >= 2 && isWindowsCmdLauncher(rest[0]) {
				exe = rest[0]
				args = rest[1:]
				quoted = quotedAfter(restQ, 1)
				continue
			}
			if segCands, handled := resolveStructuredWindowsArgvSegmentsWithFallback(rest, restQ, winShellDialectCmd, depth, allowTailFallback); handled {
				return append(exeCands, segCands...), true
			}
			return nil, false
		case winWrapperPowerShell:
			rest, unresolvedArgs, ok := extractWindowsPowerShellCommandRest(args)
			if unresolvedArgs {
				return append(exeCands, windowsFailClosedBlockedAppDesktop("unresolved PowerShell -CommandWithArgs reference")), true
			}
			if ok {
				if segCands, handled := resolveStructuredWindowsArgvSegmentsWithFallback(rest, nil, winShellDialectPowerShell, depth, allowTailFallback); handled {
					return append(exeCands, segCands...), true
				}
			}
			return nil, false
		case winWrapperStart:
			targetExe, targetRest, targetQ, titleOnly, ok := unwrapWindowsStartTarget(args, quoted)
			if !ok {
				return nil, false
			}
			if titleOnly {
				return exeCands, true
			}
			if strings.HasPrefix(strings.TrimSpace(unwrapMatchingQuotes(targetExe)), "-") {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetRest
				quoted = targetQ
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, targetQ, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperConhost:
			targetExe, targetRest, ok := unwrapWindowsConhostTarget(args)
			if !ok {
				return nil, false
			}
			if strings.HasPrefix(strings.TrimSpace(unwrapMatchingQuotes(targetExe)), "-") {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetRest
				quoted = nil
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWT:
			if wtCands, handled := analyzeWindowsWTArgsWithFallback(args, depth+1, allowTailFallback); handled {
				return append(exeCands, wtCands...), true
			}
			return nil, false
		case winWrapperPcalua:
			targetExe, targetArgs, ok := unwrapWindowsPcaluaTarget(args)
			if !ok {
				return nil, false
			}
			if windowsWrapperKindForExe(targetExe) != winWrapperNone || windowsStructuredLauncherKindForExe(targetExe) != winStructuredLauncherNone {
				exe = targetExe
				args = targetArgs
				quoted = nil
				continue
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetArgs, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWSL:
			targetExe, targetRest, posixCmd, ok := unwrapWindowsWSLTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandStringWithFallback(posixCmd, depth+1, allowTailFallback); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(targetExe, targetRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperPosixShell:
			posixCmd, directExe, directRest, ok := unwrapWindowsPosixShellTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandStringWithFallback(posixCmd, depth+1, allowTailFallback); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTargetWithFallback(directExe, directRest, nil, depth+1, allowTailFallback); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		default:
			return nil, false
		}
	}
	return nil, false
}

// resolveStructuredWindowsLaunchPayloadCandidates inspects EVERY recognized
// structured launcher and wrapper in launchRefs and takes the UNION of
// candidates. If any unrecognized indirect launcher is also present alongside
// a recognized launcher, it returns handled=false while still surfacing all
// structured candidates via the caller's union path.
func resolveStructuredWindowsLaunchPayloadCandidatesWithFallback(items []string, launchRefs []string, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	var (
		out                []*permission.Desktop
		seenStructured     [6]bool
		seenWrapper        [winWrapperCount]bool
		recognizedCount    int
		allHandled         = true
		hasUnknownIndirect bool
	)
	for _, ref := range launchRefs {
		if kind := windowsStructuredLauncherKindForExe(ref); kind != winStructuredLauncherNone {
			if seenStructured[kind] {
				continue
			}
			seenStructured[kind] = true
			recognizedCount++
			cands, ok := analyzeWindowsStructuredLauncherArgsWithFallback(kind, items, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if wk := windowsWrapperKindForExe(ref); wk != winWrapperNone {
			if seenWrapper[wk] {
				continue
			}
			seenWrapper[wk] = true
			recognizedCount++
			cands, ok := analyzeWindowsCommandInvocationWithFallback(ref, items, nil, 0, allowTailFallback)
			if !ok {
				allHandled = false
			}
			out = append(out, cands...)
			continue
		}
		if isWindowsIndirectLauncher(ref) {
			hasUnknownIndirect = true
		}
	}
	if recognizedCount == 0 {
		return nil, false
	}
	if hasUnknownIndirect || !allHandled {
		return out, false
	}
	return out, true
}

func extractWindowsPowerShellCommandCandidatesWithFallback(raw string, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlainWithFallback(raw, true, 0, allowTailFallback)
	}
	rawTrimmed := strings.TrimSpace(raw)
	if cands, ok := resolveStructuredWindowsShellStringWithFallback(rawTrimmed, winShellDialectPowerShell, depth, allowTailFallback); ok {
		return cands
	}
	return extractWindowsCommandArgCandidatesPlainWithFallback(raw, true, depth, allowTailFallback)
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
	return extractWindowsCommandArgCandidatesWithFallback(raw, isIndirect, depth, true)
}

func extractWindowsCommandArgCandidatesWithFallback(raw string, isIndirect bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlainWithFallback(raw, isIndirect, 0, allowTailFallback)
	}
	rawTrimmed := strings.TrimSpace(raw)
	if isIndirect {
		if cands, ok := resolveStructuredWindowsShellStringWithFallback(rawTrimmed, winShellDialectCmd, depth, allowTailFallback); ok {
			return cands
		}
	}
	return extractWindowsCommandArgCandidatesPlainWithFallback(raw, isIndirect, depth, allowTailFallback)
}

func extractWindowsCommandArgCandidatesPlainWithFallback(raw string, isIndirect bool, depth int, allowTailFallback bool) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return nil
	}
	rawTrimmed := strings.TrimSpace(raw)
	if schtasksExes, ok := parseReadOnlyWindowsSchtasksQueryCommand(rawTrimmed); ok {
		var out []*permission.Desktop
		for _, exe := range schtasksExes {
			out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
		}
		return out
	}
	if serviceExes, ok := parseReadOnlyWindowsServiceQueryCommand(rawTrimmed); ok {
		var out []*permission.Desktop
		for _, exe := range serviceExes {
			out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
		}
		return out
	}
	trimmed := strings.Trim(rawTrimmed, `"'`)
	if trimmed == "" {
		return nil
	}
	if aumid := permission.ExtractWindowsShellAppsFolderAUMID(trimmed); aumid != "" {
		out := []*permission.Desktop{{AUMID: aumid, SkipPerAppGate: true}}
		if spec := resolveCanonicalWindowsAppSpec(aumid); spec != nil {
			out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
		}
		return out
	}
	if permission.IsGenericWebURI(trimmed) {
		if exeBase := permission.ExtractGenericWebURIExeBase(trimmed); exeBase != "" {
			return windowsDesktopCandidatesFromResolvedPath(exeBase, true)
		}
		return nil
	}
	var out []*permission.Desktop
	if isIndirect && allowTailFallback {
		out = append(out, extractWindowsTailSliceFallbackFromString(rawTrimmed)...)
	}
	if filePath := permission.ExtractWindowsFileURIPath(trimmed); filePath != "" {
		out = append(out, windowsDesktopCandidatesFromString(filePath, true)...)
	}
	if scheme := permission.ExtractWindowsCustomURIScheme(trimmed); scheme != "" {
		out = append(out, windowsExtraCandidatesFromString(trimmed, true)...)
	}
	if isIndirect || looksLikeWindowsExecutableOrShortcutRef(trimmed) {
		out = append(out, windowsDesktopCandidatesFromResolvedPath(trimmed, true)...)
		if strings.Contains(trimmed, "~") {
			if longPath := strings.TrimSpace(windowsResolveLongPath(trimmed)); longPath != "" && !strings.EqualFold(longPath, trimmed) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, true)...)
			}
		}
	}
	// Extract any unquoted Windows executable/shortcut paths containing spaces
	// (e.g. `Start-Process C:\Program Files\1Password\1Password.exe`).
	for _, match := range windowsEmbeddedPathPattern.FindAllString(raw, -1) {
		out = append(out, windowsDesktopCandidatesFromResolvedPath(match, true)...)
		if strings.Contains(match, "~") {
			if longPath := strings.TrimSpace(windowsResolveLongPath(match)); longPath != "" && !strings.EqualFold(longPath, match) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, true)...)
			}
		}
	}

	if isIndirect && windowsForfilesHexEscapePattern.MatchString(raw) {
		decoded := decodeWindowsForfilesHexEscapes(raw)
		if decoded != raw {
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, depth+1, allowTailFallback)...)
		}
	}

	tokens := tokenizeWindowsShellString(raw)
	for i := 0; i < len(tokens); i++ {
		tok := strings.TrimSpace(tokens[i])
		if tok == "" {
			continue
		}
		if inlineB64, ok := extractPowerShellEncodedCommandInline(tok); ok {
			if decoded := decodePowerShellEncodedCommand(inlineB64); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(decoded, depth+1, allowTailFallback)...)
			}
			continue
		}
		if isPowerShellEncodedCommandFlag(tok) && i+1 < len(tokens) {
			if decoded := decodePowerShellEncodedCommand(tokens[i+1]); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(decoded, depth+1, allowTailFallback)...)
			}
			i++
			continue
		}
		if isIndirect && (tok[0] == '-' || tok[0] == '/') {
			if flagName, flagVal, hasColon := strings.Cut(tok, ":"); hasColon && flagVal != "" && !strings.ContainsAny(flagName[1:], `/\.`) {
				out = append(out, extractWindowsCommandArgCandidatesWithFallback(flagVal, true, depth+1, allowTailFallback)...)
			}
		}
		if isWindowsShellFlagToken(tok) || permission.IsGenericWebURI(tok) {
			if exeBase := permission.ExtractGenericWebURIExeBase(tok); exeBase != "" {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exeBase, true)...)
			}
			continue
		}
		unescaped := stripUnmatchedWindowsBraces(stripWindowsShellEscapes(tok))
		for _, variant := range []string{tok, unescaped} {
			if variant == "" {
				continue
			}
			if isIndirect || looksLikeWindowsExecutableOrShortcutRef(variant) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(variant, true)...)
				out = append(out, windowsExtraCandidatesFromStringDepth(variant, true, depth+1)...)
				if isIndirect && depth < maxWindowsCommandInspectDepth && variant != raw && strings.ContainsAny(variant, " \t&|;<>\"'") {
					out = append(out, extractWindowsCommandArgCandidatesWithFallback(variant, true, depth+1, allowTailFallback)...)
				}
			}
			if unescaped == tok {
				break
			}
		}
	}
	return out
}

func windowsDesktopCandidatesFromLaunchPayload(step map[string]any, launchRefs []string) []*permission.Desktop {
	return windowsDesktopCandidatesFromLaunchPayloadWithFallback(step, launchRefs, true)
}

func windowsDesktopCandidatesFromLaunchPayloadWithFallback(step map[string]any, launchRefs []string, allowTailFallback bool) []*permission.Desktop {
	if step == nil {
		return nil
	}
	isIndirect := anyWindowsIndirectLauncher(launchRefs)
	var (
		urlItems []string
		argItems []string
	)
	for _, k := range slices.Sorted(maps.Keys(step)) {
		v := step[k]
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "urls", "url":
			urlItems = append(urlItems, extractStringSliceFieldValues(v)...)
		case "additional_arguments", "arguments", "args", "command", "cmd", "cmdline", "command_line", "commandline":
			argItems = append(argItems, extractStringSliceFieldValues(v)...)
		}
	}
	if len(urlItems) == 0 && len(argItems) == 0 {
		return nil
	}
	var out []*permission.Desktop
	for _, u := range urlItems {
		out = append(out, extractWindowsCommandArgCandidatesWithFallback(u, isIndirect, 0, allowTailFallback)...)
	}
	if len(argItems) == 0 {
		return out
	}
	if len(urlItems) == 0 {
		if cands, ok := resolveReadOnlyWindowsSchtasksPayloadCandidates(argItems, launchRefs); ok {
			return cands
		}
		if cands, ok := resolveReadOnlyWindowsServiceQueryPayloadCandidates(argItems, launchRefs); ok {
			return cands
		}
	}
	// Decode forfiles /c hex escapes (0x09, 0x20-0x7E) BEFORE structured parsing.
	isForfiles := false
	isPosixShell := false
	isPowerShell := false
	for _, ref := range launchRefs {
		if normalizeWindowsLauncherBase(ref) == "forfiles" {
			isForfiles = true
		}
		if isWindowsPosixShellWrapper(ref) || isWindowsWSLWrapper(ref) {
			isPosixShell = true
		}
		if isWindowsPowerShellLauncher(ref) {
			isPowerShell = true
		}
	}
	if isForfiles {
		if cmdStr, ok := unwrapWindowsForfilesCommand(argItems); ok {
			decoded := decodeWindowsForfilesHexEscapes(cmdStr)
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(decoded, true, 0, allowTailFallback)...)
			return out
		}
		decodedArgs := make([]string, len(argItems))
		for i, item := range argItems {
			decodedArgs[i] = decodeWindowsForfilesHexEscapes(item)
		}
		argItems = decodedArgs
	}
	structCands, handled := resolveStructuredWindowsLaunchPayloadCandidatesWithFallback(argItems, launchRefs, allowTailFallback)
	out = append(out, structCands...)
	if handled {
		return out
	}
	// Pillar 3 (non-reentrant, bounded): run the ordered tail-slice fallback
	// scanner once across the full argItems slice without shattering it.
	if isIndirect && allowTailFallback {
		out = append(out, extractWindowsTailSliceFallbackCandidates(argItems, nil)...)
	}
	for i := 0; i < len(argItems); i++ {
		item := argItems[i]
		if inlineB64, ok := extractPowerShellEncodedCommandInline(item); ok {
			if decoded := decodePowerShellEncodedCommand(inlineB64); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(decoded, 0, allowTailFallback)...)
			}
			continue
		}
		if isPowerShellEncodedCommandFlag(item) && i+1 < len(argItems) {
			if decoded := decodePowerShellEncodedCommand(argItems[i+1]); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(decoded, 0, allowTailFallback)...)
			}
			i++
			continue
		}
		if isPosixShell {
			if posixCands, ok := analyzePosixShellCommandStringWithFallback(item, 0, allowTailFallback); ok {
				out = append(out, posixCands...)
			} else {
				out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(item, 0, allowTailFallback)...)
			}
		} else if isPowerShell {
			out = append(out, extractWindowsPowerShellCommandCandidatesWithFallback(item, 0, allowTailFallback)...)
		} else {
			out = append(out, extractWindowsCommandArgCandidatesWithFallback(item, isIndirect, 0, allowTailFallback)...)
		}
	}
	return out
}
