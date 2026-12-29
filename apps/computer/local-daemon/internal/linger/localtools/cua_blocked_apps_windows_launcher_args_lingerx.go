package localtools

import (
	"maps"
	"regexp"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

var windowsEmbeddedPathPattern = regexp.MustCompile(`(?i)(?:[a-z]:[\\/]|\\\\|%[a-z0-9_()]+%[\\/])[^\r\n"'&|;<>]+?\.(?:appref-ms|exe|lnk|url|com|scr|pif|bat|cmd|msi|vbs|vbe|ps1|hta|wsf|wsh|js|jse)\b`)

var windowsForfilesHexQuotePattern = regexp.MustCompile(`(?i)0x22`)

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
	if dialect == winShellDialectCmd {
		argv, quoted = stripWindowsCmdCommandPrefixes(argv, quoted)
	} else {
		argv, quoted = stripPowerShellInvocationPrefixes(argv, quoted)
	}
	if len(argv) == 0 {
		return nil, true
	}
	if !seg.unsafeMeta {
		if isSafeWindowsPrintSegment(seg, dialect) {
			return windowsDesktopCandidatesFromResolvedPath(argv[0], true), true
		}
		if schtasksExes, ok := parseReadOnlyWindowsSchtasksQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range schtasksExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return out, true
		}
		if serviceExes, ok := parseReadOnlyWindowsServiceQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range serviceExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return out, true
		}
		if dialect == winShellDialectPowerShell && isWindowsPowerShellStartProcessCmdlet(argv[0]) {
			if targetExe, targetArgs, ok := unwrapWindowsPowerShellStartProcess(argv[1:]); ok {
				if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetArgs, depth+1); handled {
					return append(windowsDesktopCandidatesFromResolvedPath(argv[0], true), subCands...), true
				}
				return nil, false
			}
		}
		if subCands, handled := analyzeWindowsCommandInvocationQuoted(argv[0], argv[1:], quotedAfter(quoted, 1), depth+1); handled {
			return subCands, true
		}
		return extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0), true
	}
	out := extractWindowsCommandArgCandidatesPlain(seg.rawText, true, 0)
	if kind := windowsStructuredLauncherKindForExe(argv[0]); kind != winStructuredLauncherNone {
		if structCands, ok := analyzeWindowsStructuredLauncherArgs(kind, argv[1:], depth+1); ok {
			out = append(out, structCands...)
		}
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
		}
		if len(argv) == 0 {
			continue
		}
		if dialect == winShellDialectPowerShell && isWindowsPowerShellStartProcessCmdlet(argv[0]) {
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
		unsafe    bool
	)
	flush := func(pipedOut bool) {
		if len(curArgv) > 0 {
			cleanArgv, cleanQuoted, hasRedir, unsafeRedir := stripBenignWindowsRedirections(curArgv, curQuoted)
			segs = append(segs, windowsShellSegment{
				argv:        cleanArgv,
				quoted:      cleanQuoted,
				rawText:     strings.Join(curArgv, " "),
				pipedOut:    pipedOut,
				hasRedirect: hasRedir,
				unsafeMeta:  unsafe || unsafeRedir,
			})
		}
		curArgv = nil
		curQuoted = nil
		unsafe = false
	}
	for _, elem := range rest {
		trimmed := strings.TrimSpace(elem)
		switch trimmed {
		case "&&", "||", "&", ";":
			flush(false)
			continue
		case "|":
			flush(true)
			continue
		}
		wasQuoted := len(trimmed) >= 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"'
		unwrapped := unwrapMatchingQuotes(trimmed)
		if strings.ContainsAny(unwrapped, "&|;()%!^`$\r\n{}") {
			unsafe = true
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
	exeCands := windowsDesktopCandidatesFromResolvedPath(exe, true)
	if kind := windowsStructuredLauncherKindForExe(exe); kind != winStructuredLauncherNone {
		cands, ok := analyzeWindowsStructuredLauncherArgs(kind, args, depth)
		if !ok {
			return nil, false
		}
		return append(exeCands, cands...), true
	}
	switch windowsWrapperKindForExe(exe) {
	case winWrapperCmd:
		if rest, ok := extractWindowsCmdWrappedRest(args); ok {
			if segCands, handled := resolveStructuredWindowsArgvSegments(rest, winShellDialectCmd, depth+1); handled {
				return append(exeCands, segCands...), true
			}
		}
		return nil, false
	case winWrapperPowerShell:
		if rest, ok := extractWindowsPowerShellCommandRest(args); ok {
			if segCands, handled := resolveStructuredWindowsArgvSegments(rest, winShellDialectPowerShell, depth+1); handled {
				return append(exeCands, segCands...), true
			}
		}
		return nil, false
	case winWrapperStart:
		if targetExe, targetRest, ok := unwrapWindowsStartTarget(args, quoted); ok {
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
		}
		return nil, false
	case winWrapperConhost:
		if targetExe, targetRest, ok := unwrapWindowsConhostTarget(args); ok {
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
		}
		return nil, false
	case winWrapperWT:
		if wtCands, handled := analyzeWindowsWTArgs(args, depth+1); handled {
			return append(exeCands, wtCands...), true
		}
		return nil, false
	case winWrapperPcalua:
		if targetExe, targetArgs, ok := unwrapWindowsPcaluaTarget(args); ok {
			if subCands, handled := analyzeWindowsUnwrappedTarget(targetExe, targetArgs, depth+1); handled {
				return append(exeCands, subCands...), true
			}
		}
		return nil, false
	default:
		return nil, false
	}
}

func resolveStructuredWindowsLaunchPayloadCandidates(items []string, launchRefs []string) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	var (
		structuredKind windowsStructuredLauncherKind
		wrapperKind    windowsWrapperKind
		wrapperExe     string
	)
	for _, ref := range launchRefs {
		switch {
		case windowsStructuredLauncherKindForExe(ref) != winStructuredLauncherNone:
			kind := windowsStructuredLauncherKindForExe(ref)
			if structuredKind != winStructuredLauncherNone && structuredKind != kind {
				return nil, false
			}
			structuredKind = kind
		case windowsWrapperKindForExe(ref) != winWrapperNone:
			wk := windowsWrapperKindForExe(ref)
			if wrapperKind != winWrapperNone && wrapperKind != wk {
				return nil, false
			}
			wrapperKind = wk
			wrapperExe = ref
		case isWindowsIndirectLauncher(ref):
			return nil, false
		}
	}
	if structuredKind != winStructuredLauncherNone && wrapperKind != winWrapperNone {
		return nil, false
	}
	if structuredKind != winStructuredLauncherNone {
		return analyzeWindowsStructuredLauncherArgs(structuredKind, items, 0)
	}
	if wrapperKind != winWrapperNone {
		return analyzeWindowsCommandInvocation(wrapperExe, items, 0)
	}
	return nil, false
}

func stepWindowsFallbackWrapperPrefix(argv []string, quoted []bool, i int) (int, bool) {
	tok := unwrapMatchingQuotes(strings.TrimSpace(argv[i]))
	cleaned := strings.TrimLeft(tok, "@")
	low := strings.ToLower(cleaned)
	if low == "" || low == "call" || low == "&" || low == "." || low == "{" {
		return i + 1, true
	}
	if windowsWrapperKindForExe(cleaned) == winWrapperNone &&
		windowsStructuredLauncherKindForExe(cleaned) != winStructuredLauncherSudo &&
		!isWindowsIndirectLauncher(cleaned) {
		return i, false
	}
	isStart := isWindowsStartWrapper(cleaned)
	nextIdx := i + 1
	for nextIdx < len(argv) {
		uArg := unwrapMatchingQuotes(strings.TrimSpace(argv[nextIdx]))
		lowArg := strings.ToLower(uArg)
		if uArg == "" || uArg == "--" {
			nextIdx++
			if uArg == "--" {
				break
			}
			continue
		}
		if lowArg == "run" || lowArg == "new-tab" || lowArg == "nt" || lowArg == "split-pane" || lowArg == "sp" {
			nextIdx++
			continue
		}
		isQ := nextIdx < len(quoted) && quoted[nextIdx]
		if isStart && isQ && nextIdx+1 < len(argv) {
			nextIdx++
			continue
		}
		if len(uArg) > 2 && (strings.HasPrefix(lowArg, "/c") || strings.HasPrefix(lowArg, "/k")) {
			break
		}
		if strings.HasPrefix(lowArg, "-") || strings.HasPrefix(lowArg, "/") {
			switch lowArg {
			case "-d", "--chdir", "-u", "--user", "-g", "--group",
				"-p", "--profile", "-w", "--window", "--title",
				"-s", "--size", "--pos", "/d", "/node", "/affinity", "/machine":
				nextIdx += 2
			default:
				nextIdx++
			}
			continue
		}
		break
	}
	return nextIdx, true
}

// extractWindowsScopedLauncherFallbackCandidates provides defense-in-depth when
// any shell string falls back to extractWindowsCommandArgCandidatesPlain (for
// example after exceeding maxWindowsCommandInspectDepth or passing through an
// unrecognized wrapper). It steps strictly across known wrappers/prefixes and
// never activates after arbitrary non-wrapper commands such as echo or findstr.
func extractWindowsScopedLauncherFallbackCandidates(raw string) []*permission.Desktop {
	segs := splitWindowsShellCommandSegments(raw, winShellDialectCmd)
	var out []*permission.Desktop
	for _, seg := range segs {
		if len(seg.argv) < 2 {
			continue
		}
		if isSafeWindowsPrintSegment(seg, winShellDialectCmd) || isSafeWindowsPrintSegment(seg, winShellDialectPowerShell) {
			continue
		}
		for i := 0; i < len(seg.argv); {
			tok := unwrapMatchingQuotes(strings.TrimSpace(seg.argv[i]))
			if tok == "--" {
				break
			}
			cleaned := strings.TrimLeft(tok, "@")
			lowClean := strings.ToLower(cleaned)
			if len(cleaned) > 2 && (strings.HasPrefix(lowClean, "/c") || strings.HasPrefix(lowClean, "/k")) {
				cleaned = strings.TrimLeft(strings.TrimSpace(cleaned[2:]), "@")
			}
			kind := windowsStructuredLauncherKindForExe(cleaned)
			if kind != winStructuredLauncherNone && kind != winStructuredLauncherSudo {
				var extracted []string
				if kind == winStructuredLauncherTar {
					extracted = extractWindowsTarCommandArgs(seg.argv[i+1:])
				} else {
					extracted = extractWindowsOpenSSHCommandArgs(kind, seg.argv[i+1:])
				}
				for _, cmdStr := range extracted {
					unwrapped := unwrapMatchingQuotes(strings.TrimSpace(cmdStr))
					if unwrapped == "" {
						continue
					}
					out = append(out, windowsDesktopCandidatesFromResolvedPath(unwrapped, true)...)
					for _, subTok := range tokenizeWindowsShellString(unwrapped) {
						subTok = strings.TrimSpace(subTok)
						if subTok == "" || isWindowsShellFlagToken(subTok) || permission.IsGenericWebURI(subTok) {
							continue
						}
						out = append(out, windowsDesktopCandidatesFromResolvedPath(subTok, true)...)
						if unesc := stripUnmatchedWindowsBraces(stripWindowsShellEscapes(subTok)); unesc != "" && unesc != subTok {
							out = append(out, windowsDesktopCandidatesFromResolvedPath(unesc, true)...)
						}
					}
				}
				break
			}
			nextIdx, stepped := stepWindowsFallbackWrapperPrefix(seg.argv, seg.quoted, i)
			if !stepped || nextIdx <= i {
				break
			}
			i = nextIdx
		}
	}
	return out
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

	if isIndirect && windowsForfilesHexQuotePattern.MatchString(raw) {
		decodedQuotes := windowsForfilesHexQuotePattern.ReplaceAllString(raw, `"`)
		if decodedQuotes != raw {
			out = append(out, extractWindowsCommandArgCandidates(decodedQuotes, true, depth+1)...)
		}
	}

	tokens := tokenizeWindowsShellString(raw)
	for i := 0; i < len(tokens); i++ {
		tok := strings.TrimSpace(tokens[i])
		if tok == "" {
			continue
		}
		if isPowerShellEncodedCommandFlag(tok) && i+1 < len(tokens) {
			if decoded := decodePowerShellEncodedCommand(tokens[i+1]); decoded != "" {
				out = append(out, extractWindowsCommandArgCandidates(decoded, true, depth+1)...)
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
	if cands, ok := resolveStructuredWindowsLaunchPayloadCandidates(argItems, launchRefs); ok {
		return append(out, cands...)
	}
	for i := 0; i < len(argItems); i++ {
		item := argItems[i]
		if isPowerShellEncodedCommandFlag(item) && i+1 < len(argItems) {
			if decoded := decodePowerShellEncodedCommand(argItems[i+1]); decoded != "" {
				out = append(out, extractWindowsCommandArgCandidates(decoded, true, 0)...)
			}
			i++
			continue
		}
		out = append(out, extractWindowsCommandArgCandidates(item, isIndirect, 0)...)
	}
	return out
}
