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

func analyzeWindowsShellSegment(seg windowsShellSegment, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		if inner, ok := unwrapPowerShellScriptBlock(seg.rawText); ok {
			if blockCands, handled := resolveStructuredWindowsShellString(inner, winShellDialectPowerShell, depth+1); handled {
				return blockCands, true
			}
			return extractWindowsCommandArgCandidatesPlain(inner, true, 0), true
		}
	}
	if len(seg.argv) == 0 {
		if seg.rawText != "" {
			return extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0), true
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
		argv, quoted, _ = stripPowerShellAssignmentPrefix(argv, quoted)
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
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
		if ec, ok := analyzeWindowsShellSegment(elseSeg, dialect, depth+1); ok {
			elseCands = ec
		} else {
			elseCands = extractWindowsCommandArgCandidatesPlain(elseSeg.rawText, true, 0)
		}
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
				return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), extractWindowsPowerShellCommandCandidates(expr, depth+1)...), true
			}
			return nil, false
		}
		if dialect == winShellDialectPowerShell && isWindowsPowerShellStartProcessCmdlet(argv[0]) {
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
				if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetArgs, depth+1); handled {
					return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), subCands...), true
				}
			}
			return nil, false
		}
		if subCands, handled := analyzeWindowsCommandInvocationQuoted(argv[0], argv[1:], quotedAfter(quoted, 1), depth+1); handled {
			return append(subCands, elseCands...), true
		}
		return append(extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0), elseCands...), true
	}

	// Segment contains unsafe shell metacharacters: fail closed by taking the
	// UNION of generic plain extraction with structured launcher/wrapper,
	// Start-Process, iex, PowerShell `$(...)` / condition `(...)` / `{...}`
	// blocks, and cmd else-branches.
	out := append(extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0), elseCands...)
	if dialect == winShellDialectPowerShell {
		for _, block := range extractPowerShellEmbeddedScriptBlocks(seg.rawText) {
			if blockCands, handled := resolveStructuredWindowsShellString(block, winShellDialectPowerShell, depth+1); handled {
				out = append(out, blockCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlain(block, true, 0)...)
			}
		}
		for _, subExpr := range extractPowerShellSubexpressions(seg.rawText) {
			if subCands, handled := resolveStructuredWindowsShellString(subExpr, winShellDialectPowerShell, depth+1); handled {
				out = append(out, subCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlain(subExpr, true, 0)...)
			}
		}
		for _, condExpr := range extractPowerShellConditionParens(seg.rawText) {
			if condCands, handled := resolveStructuredWindowsShellString(condExpr, winShellDialectPowerShell, depth+1); handled {
				out = append(out, condCands...)
			} else {
				out = append(out, extractWindowsCommandArgCandidatesPlain(condExpr, true, 0)...)
			}
		}
		if isWindowsPowerShellIEXCmdlet(argv[0]) {
			if expr, ok := extractWindowsPowerShellIEXArg(argv[1:]); ok {
				out = append(out, extractWindowsPowerShellCommandCandidates(expr, depth+1)...)
			}
		}
		if isWindowsPowerShellStartProcessCmdlet(argv[0]) {
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(seg.rawText, argv[1:], quotedAfter(quoted, 1)); ok {
				if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetArgs, depth+1); handled {
					out = append(out, subCands...)
				}
			}
		}
	}
	if subCands, handled := analyzeWindowsCommandInvocationQuoted(argv[0], argv[1:], quotedAfter(quoted, 1), depth+1); handled {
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

func resolveStructuredWindowsShellString(raw string, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || strings.TrimSpace(raw) == "" {
		return nil, false
	}
	if dialect == winShellDialectCmd {
		raw = unwrapCmdOuterCommandQuotes(raw)
	}
	segs := splitWindowsShellCommandSegments(raw, dialect)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		return nil, false
	}
	var out []*permission.Desktop
	for _, seg := range segs {
		segCands, ok := analyzeWindowsShellSegment(seg, dialect, depth)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func resolveStructuredWindowsArgvSegments(rest []string, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	return resolveStructuredWindowsArgvSegmentsQuoted(rest, nil, dialect, depth)
}

func resolveStructuredWindowsArgvSegmentsQuoted(rest []string, quoted []bool, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth || len(rest) == 0 {
		return nil, false
	}
	if dialect == winShellDialectPowerShell {
		return resolveStructuredWindowsShellString(joinPowerShellCommandArgs(rest), winShellDialectPowerShell, depth)
	}
	if len(rest) == 1 {
		return resolveStructuredWindowsShellString(rest[0], dialect, depth)
	}
	var (
		segs      []windowsShellSegment
		curArgv   []string
		curQuoted []bool
	)
	flush := func(pipedOut bool) {
		if len(curArgv) > 0 {
			cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(curArgv, curQuoted)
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
		curArgv = append(curArgv, unwrapped)
		curQuoted = append(curQuoted, wasQuoted)
	}
	flush(false)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		return nil, false
	}
	var out []*permission.Desktop
	for _, seg := range segs {
		segCands, ok := analyzeWindowsShellSegment(seg, dialect, depth)
		if !ok {
			out = append(out, extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)...)
			continue
		}
		out = append(out, segCands...)
	}
	return out, true
}

func analyzeWindowsCommandInvocation(exe string, args []string, depth int) ([]*permission.Desktop, bool) {
	return analyzeWindowsCommandInvocationQuoted(exe, args, nil, depth)
}

func analyzeWindowsCommandInvocationQuoted(exe string, args []string, quoted []bool, depth int) ([]*permission.Desktop, bool) {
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
			cands, ok := analyzeWindowsStructuredLauncherArgs(kind, args, depth)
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
			if segCands, handled := resolveStructuredWindowsArgvSegmentsQuoted(rest, restQ, winShellDialectCmd, depth); handled {
				return append(exeCands, segCands...), true
			}
			return nil, false
		case winWrapperPowerShell:
			if rest, ok := extractWindowsPowerShellCommandRest(args); ok {
				if segCands, handled := resolveStructuredWindowsArgvSegments(rest, winShellDialectPowerShell, depth); handled {
					return append(exeCands, segCands...), true
				}
			}
			return nil, false
		case winWrapperStart:
			targetExe, targetRest, targetQ, ok := unwrapWindowsStartTarget(args, quoted)
			if !ok {
				return nil, false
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
			if subCands, handled := analyzeWindowsUnwrappedTargetQuoted(targetExe, targetRest, targetQ, depth+1); handled {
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
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWT:
			if wtCands, handled := analyzeWindowsWTArgs(args, depth+1); handled {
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
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetArgs, depth+1); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperWSL:
			targetExe, targetRest, posixCmd, ok := unwrapWindowsWSLTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandString(posixCmd, depth+1); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
			return nil, false
		case winWrapperPosixShell:
			posixCmd, directExe, directRest, ok := unwrapWindowsPosixShellTarget(args)
			if !ok {
				return nil, false
			}
			if posixCmd != "" {
				if subCands, handled := analyzePosixShellCommandString(posixCmd, depth+1); handled {
					return append(exeCands, subCands...), true
				}
				return nil, false
			}
			if subCands, handled := analyzeWindowsUnwrappedTarget(directExe, directRest, depth+1); handled {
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
func resolveStructuredWindowsLaunchPayloadCandidates(items []string, launchRefs []string) ([]*permission.Desktop, bool) {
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
			cands, ok := analyzeWindowsStructuredLauncherArgs(kind, items, 0)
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
			cands, ok := analyzeWindowsCommandInvocation(ref, items, 0)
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

func extractWindowsScopedLauncherFallbackCandidates(raw string) []*permission.Desktop {
	return extractWindowsTailSliceFallbackFromString(raw)
}

func extractWindowsPowerShellCommandCandidates(raw string, depth int) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlain(raw, true, 0)
	}
	rawTrimmed := strings.TrimSpace(raw)
	if cands, ok := resolveStructuredWindowsShellString(rawTrimmed, winShellDialectPowerShell, depth); ok {
		return cands
	}
	return extractWindowsCommandArgCandidatesPlain(raw, true, depth)
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
	if depth > maxWindowsCommandInspectDepth {
		return extractWindowsCommandArgCandidatesPlain(raw, isIndirect, 0)
	}
	rawTrimmed := strings.TrimSpace(raw)
	if isIndirect {
		if cands, ok := resolveStructuredWindowsShellString(rawTrimmed, winShellDialectCmd, depth); ok {
			return cands
		}
	}
	return extractWindowsCommandArgCandidatesPlain(raw, isIndirect, depth)
}

func extractWindowsCommandArgCandidatesPlain(raw string, isIndirect bool, depth int) []*permission.Desktop {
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
	if isIndirect {
		out = append(out, extractWindowsScopedLauncherFallbackCandidates(rawTrimmed)...)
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
			out = append(out, extractWindowsCommandArgCandidates(decoded, true, depth+1)...)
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
				out = append(out, extractWindowsPowerShellCommandCandidates(decoded, depth+1)...)
			}
			continue
		}
		if isPowerShellEncodedCommandFlag(tok) && i+1 < len(tokens) {
			if decoded := decodePowerShellEncodedCommand(tokens[i+1]); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidates(decoded, depth+1)...)
			}
			i++
			continue
		}
		if isIndirect && (tok[0] == '-' || tok[0] == '/') {
			if flagName, flagVal, hasColon := strings.Cut(tok, ":"); hasColon && flagVal != "" && !strings.ContainsAny(flagName[1:], `/\.`) {
				out = append(out, extractWindowsCommandArgCandidates(flagVal, true, depth+1)...)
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
					out = append(out, extractWindowsCommandArgCandidates(variant, true, depth+1)...)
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
		out = append(out, extractWindowsCommandArgCandidates(u, isIndirect, 0)...)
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
	structCands, handled := resolveStructuredWindowsLaunchPayloadCandidates(argItems, launchRefs)
	out = append(out, structCands...)
	if handled {
		return out
	}
	// Pillar 3: NEVER shatter argItems element-by-element without also running
	// the full ordered tail-slice fallback scanner whenever an indirect launcher
	// falls back (unknown flag, unsafeMeta, depth overflow, or custom wrapper).
	if isIndirect && len(argItems) > 1 {
		out = append(out, extractWindowsTailSliceFallbackCandidates(argItems, nil, 0)...)
	}
	isPosixShell := false
	for _, ref := range launchRefs {
		if isWindowsPosixShellWrapper(ref) || isWindowsWSLWrapper(ref) {
			isPosixShell = true
			break
		}
	}
	for i := 0; i < len(argItems); i++ {
		item := argItems[i]
		if inlineB64, ok := extractPowerShellEncodedCommandInline(item); ok {
			if decoded := decodePowerShellEncodedCommand(inlineB64); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidates(decoded, 0)...)
			}
			continue
		}
		if isPowerShellEncodedCommandFlag(item) && i+1 < len(argItems) {
			if decoded := decodePowerShellEncodedCommand(argItems[i+1]); decoded != "" {
				out = append(out, extractWindowsPowerShellCommandCandidates(decoded, 0)...)
			}
			i++
			continue
		}
		if isPosixShell {
			if posixCands, ok := analyzePosixShellCommandString(item, 0); ok {
				out = append(out, posixCands...)
			} else {
				out = append(out, extractWindowsPowerShellCommandCandidates(item, 0)...)
			}
		} else {
			out = append(out, extractWindowsCommandArgCandidates(item, isIndirect, 0)...)
		}
	}
	return out
}
