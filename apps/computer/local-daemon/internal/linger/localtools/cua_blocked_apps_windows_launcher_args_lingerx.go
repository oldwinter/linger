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

type windowsShellDialect uint8

const (
	winShellDialectCmd windowsShellDialect = iota
	winShellDialectPowerShell
)

type windowsShellSegment struct {
	argv       []string
	rawText    string
	pipedOut   bool
	unsafeMeta bool
}

func isWindowsPowerShellLauncher(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil && spec.canonicalName == "PowerShell" {
		return true
	}
	base := normalizeWindowsLauncherBase(trimmed)
	switch base {
	case "powershell", "pwsh", "windowspowershell", "powershell_ise", "powershellise":
		return true
	}
	return matchesWindows83LauncherPrefix(base, "powers~")
}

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

func unwrapCmdOuterCommandQuotes(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if u := unwrapMatchingQuotes(trimmed); u != trimmed {
		return u
	}
	if len(trimmed) >= 4 && trimmed[0] == '"' && trimmed[1] == '"' && trimmed[len(trimmed)-1] == '"' {
		return strings.TrimSpace(trimmed[1 : len(trimmed)-1])
	}
	return trimmed
}

// splitWindowsShellCommandSegments splits a command string into segments
// separated by shell control operators while respecting dialect quote rules
// (cmd.exe quotes only with double quotes; PowerShell quotes with single or
// double quotes and expands $ / backtick inside double quotes).
func splitWindowsShellCommandSegments(raw string, dialect windowsShellDialect) []windowsShellSegment {
	var (
		segments  []windowsShellSegment
		argv      []string
		cur       strings.Builder
		hasToken  bool
		segUnsafe bool
		inQuote   byte
	)
	segStart := 0
	flushToken := func() {
		if hasToken {
			argv = append(argv, cur.String())
			cur.Reset()
			hasToken = false
		}
	}
	flushSegment := func(endIdx int, pipedOut bool) {
		flushToken()
		rawSeg := strings.TrimSpace(raw[segStart:endIdx])
		if len(argv) > 0 || rawSeg != "" {
			segments = append(segments, windowsShellSegment{
				argv:       argv,
				rawText:    rawSeg,
				pipedOut:   pipedOut,
				unsafeMeta: segUnsafe,
			})
		}
		argv = nil
		segUnsafe = false
	}

	n := len(raw)
	for i := 0; i < n; i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == inQuote {
				if i+1 < n && raw[i+1] == inQuote {
					cur.WriteByte(ch)
					hasToken = true
					i++
					continue
				}
				inQuote = 0
				continue
			}
			if dialect == winShellDialectCmd && (ch == '%' || ch == '!' || ch == '`' || ch == '$') {
				segUnsafe = true
			}
			if dialect == winShellDialectPowerShell && inQuote == '"' && (ch == '$' || ch == '`') {
				segUnsafe = true
			}
			cur.WriteByte(ch)
			hasToken = true
			continue
		}

		switch ch {
		case '"':
			inQuote = '"'
			hasToken = true
		case '\'':
			if dialect == winShellDialectPowerShell {
				inQuote = '\''
				hasToken = true
			} else {
				cur.WriteByte(ch)
				hasToken = true
			}
		case ' ', '\t':
			flushToken()
		case '\r', '\n', ';':
			flushSegment(i, false)
			segStart = i + 1
		case '&':
			flushSegment(i, false)
			if i+1 < n && raw[i+1] == '&' {
				i++
			}
			segStart = i + 1
		case '|':
			if i+1 < n && raw[i+1] == '|' {
				flushSegment(i, false)
				i++
			} else {
				flushSegment(i, true)
			}
			segStart = i + 1
		case '%', '!', '^', '<', '>', '(', ')', '{', '}', '`', '$':
			segUnsafe = true
			cur.WriteByte(ch)
			hasToken = true
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	if inQuote != 0 {
		segUnsafe = true
	}
	flushSegment(n, false)
	return segments
}

func isSafeWindowsPrintSegment(seg windowsShellSegment, dialect windowsShellDialect) bool {
	if len(seg.argv) == 0 || seg.pipedOut || seg.unsafeMeta {
		return false
	}
	exe := strings.ToLower(strings.TrimSpace(seg.argv[0]))
	switch dialect {
	case winShellDialectCmd:
		if exe != "echo" && exe != "@echo" {
			return false
		}
	case winShellDialectPowerShell:
		if exe != "echo" && exe != "write-output" && exe != "write-host" {
			return false
		}
	default:
		return false
	}
	for _, arg := range seg.argv[1:] {
		if strings.ContainsAny(arg, "&|;<>()%!^`$\r\n{}") {
			return false
		}
	}
	return true
}

func isWindowsPowerShellBenignStartupFlag(low string) (matched bool, takesVal bool) {
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false, false
	}
	body := low[1:]
	if strings.ContainsRune(body, ':') {
		return false, false
	}
	switch body {
	case "noprofile", "nop", "noninteractive", "noni", "nologo", "nol",
		"sta", "mta", "noexit", "noe", "login", "l":
		return true, false
	case "executionpolicy", "ep", "exec", "windowstyle", "w",
		"inputformat", "if", "outputformat", "of", "workingdirectory", "wd":
		return true, true
	default:
		return false, false
	}
}

func extractWindowsCmdWrappedRest(args []string) ([]string, bool) {
	idx := 0
	for idx < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[idx]))
		if isWindowsCmdWrapperSwitch(low) || low == "/e:on" || low == "/e:off" ||
			low == "/f:on" || low == "/f:off" || low == "/v:on" || low == "/v:off" {
			idx++
			continue
		}
		break
	}
	if idx >= len(args) {
		return nil, false
	}
	flag := strings.ToLower(strings.TrimSpace(args[idx]))
	if (flag != "/c" && flag != "/k") || idx+1 >= len(args) {
		return nil, false
	}
	return args[idx+1:], true
}

func extractWindowsPowerShellCommandRest(args []string) ([]string, bool) {
	idx := 0
	for idx < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[idx]))
		if isPowerShellEncodedCommandFlag(low) {
			return nil, false
		}
		if low == "-c" || low == "-command" || low == "/c" || low == "/command" {
			if idx+1 >= len(args) {
				return nil, false
			}
			return args[idx+1:], true
		}
		if ok, takesVal := isWindowsPowerShellBenignStartupFlag(low); ok {
			idx++
			if takesVal && idx < len(args) {
				idx++
			}
			continue
		}
		return nil, false
	}
	return nil, false
}

func isWindowsStartWrapper(raw string) bool {
	return normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw))) == "start"
}

func isWindowsConhostOrWTWrapper(raw string) bool {
	base := normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(raw)))
	return base == "conhost" || base == "wt" || base == "windowsterminal" ||
		matchesWindows83LauncherPrefix(base, "conhos~")
}

func unwrapWindowsStartTarget(args []string) (exe string, rest []string, ok bool) {
	i := 0
	for i < len(args) {
		low := strings.ToLower(strings.TrimSpace(args[i]))
		if low == "" {
			i++
			continue
		}
		if strings.HasPrefix(low, "/") {
			switch low {
			case "/d", "/node", "/affinity", "/machine":
				i += 2
				continue
			default:
				i++
				continue
			}
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	if unwrapMatchingQuotes(args[i]) == "" {
		i++
	} else if i+1 < len(args) &&
		windowsStructuredLauncherKindForExe(args[i]) == winStructuredLauncherNone &&
		!isWindowsCmdLauncher(args[i]) && !isWindowsPowerShellLauncher(args[i]) &&
		(windowsStructuredLauncherKindForExe(args[i+1]) != winStructuredLauncherNone ||
			isWindowsCmdLauncher(args[i+1]) || isWindowsPowerShellLauncher(args[i+1])) {
		i++
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func unwrapWindowsConhostOrWTTarget(exe string, args []string) (targetExe string, targetRest []string, ok bool) {
	base := normalizeWindowsLauncherBase(unwrapMatchingQuotes(strings.TrimSpace(exe)))
	i := 0
	for i < len(args) {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			i++
			continue
		}
		if tok == "--" {
			i++
			break
		}
		low := strings.ToLower(tok)
		if base == "wt" || base == "windowsterminal" {
			switch low {
			case "new-tab", "nt", "split-pane", "sp":
				i++
				continue
			case "-d", "--startingdirectory", "-p", "--profile", "-w", "--window", "--title", "--tabcolor", "--colorscheme":
				i += 2
				continue
			}
		} else if low == "--width" || low == "--height" {
			i += 2
			continue
		}
		if strings.HasPrefix(low, "-") {
			i++
			continue
		}
		break
	}
	if i >= len(args) {
		return "", nil, false
	}
	return args[i], args[i+1:], true
}

func analyzeWindowsShellSegment(seg windowsShellSegment, dialect windowsShellDialect, depth int) []*permission.Desktop {
	if depth > 4 {
		return nil
	}
	if len(seg.argv) == 0 {
		if seg.rawText != "" {
			return extractWindowsCommandArgCandidatesPlain(seg.rawText, true, depth+1)
		}
		return nil
	}
	if !seg.unsafeMeta {
		if isSafeWindowsPrintSegment(seg, dialect) {
			return windowsDesktopCandidatesFromResolvedPath(seg.argv[0], true)
		}
		if schtasksExes, ok := parseReadOnlyWindowsSchtasksQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range schtasksExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return out
		}
		if serviceExes, ok := parseReadOnlyWindowsServiceQueryCommand(seg.rawText); ok {
			var out []*permission.Desktop
			for _, exe := range serviceExes {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(exe, true)...)
			}
			return out
		}
		if subCands, handled := analyzeWindowsCommandInvocation(seg.argv[0], seg.argv[1:], depth+1); handled {
			return subCands
		}
		return extractWindowsCommandArgCandidatesPlain(seg.rawText, true, depth+1)
	}
	out := extractWindowsCommandArgCandidatesPlain(seg.rawText, true, depth+1)
	if kind := windowsStructuredLauncherKindForExe(seg.argv[0]); kind != winStructuredLauncherNone {
		out = append(out, analyzeWindowsStructuredLauncherArgs(kind, seg.argv[1:], depth+1)...)
	}
	return out
}

func hasStructuredOrSafeWindowsSegment(segs []windowsShellSegment, dialect windowsShellDialect) bool {
	for _, seg := range segs {
		if len(seg.argv) == 0 {
			continue
		}
		if !seg.unsafeMeta && isSafeWindowsPrintSegment(seg, dialect) {
			return true
		}
		if windowsStructuredLauncherKindForExe(seg.argv[0]) != winStructuredLauncherNone ||
			isWindowsCmdLauncher(seg.argv[0]) ||
			isWindowsPowerShellLauncher(seg.argv[0]) ||
			isWindowsStartWrapper(seg.argv[0]) ||
			isWindowsConhostOrWTWrapper(seg.argv[0]) {
			return true
		}
	}
	return false
}

func resolveStructuredWindowsShellString(raw string, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	if depth > 4 || strings.TrimSpace(raw) == "" {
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
		out = append(out, analyzeWindowsShellSegment(seg, dialect, depth)...)
	}
	return out, true
}

func resolveStructuredWindowsArgvSegments(rest []string, dialect windowsShellDialect, depth int) ([]*permission.Desktop, bool) {
	if depth > 4 || len(rest) == 0 {
		return nil, false
	}
	if len(rest) == 1 {
		return resolveStructuredWindowsShellString(rest[0], dialect, depth)
	}
	var (
		segs    []windowsShellSegment
		curArgv []string
		unsafe  bool
	)
	flush := func(pipedOut bool) {
		if len(curArgv) > 0 {
			segs = append(segs, windowsShellSegment{
				argv:       curArgv,
				rawText:    strings.Join(curArgv, " "),
				pipedOut:   pipedOut,
				unsafeMeta: unsafe,
			})
		}
		curArgv = nil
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
		unwrapped := unwrapMatchingQuotes(trimmed)
		if strings.ContainsAny(unwrapped, "&|;<>()%!^`$\r\n{}") {
			unsafe = true
		}
		curArgv = append(curArgv, unwrapped)
	}
	flush(false)
	if len(segs) == 0 || !hasStructuredOrSafeWindowsSegment(segs, dialect) {
		return nil, false
	}
	var out []*permission.Desktop
	for _, seg := range segs {
		out = append(out, analyzeWindowsShellSegment(seg, dialect, depth)...)
	}
	return out, true
}

func analyzeWindowsCommandInvocation(exe string, args []string, depth int) ([]*permission.Desktop, bool) {
	if depth > 4 {
		return nil, false
	}
	exeCands := windowsDesktopCandidatesFromResolvedPath(exe, true)
	if kind := windowsStructuredLauncherKindForExe(exe); kind != winStructuredLauncherNone {
		return append(exeCands, analyzeWindowsStructuredLauncherArgs(kind, args, depth)...), true
	}
	if isWindowsCmdLauncher(exe) {
		if rest, ok := extractWindowsCmdWrappedRest(args); ok {
			if segCands, handled := resolveStructuredWindowsArgvSegments(rest, winShellDialectCmd, depth+1); handled {
				return append(exeCands, segCands...), true
			}
		}
		return nil, false
	}
	if isWindowsPowerShellLauncher(exe) {
		if rest, ok := extractWindowsPowerShellCommandRest(args); ok {
			if segCands, handled := resolveStructuredWindowsArgvSegments(rest, winShellDialectPowerShell, depth+1); handled {
				return append(exeCands, segCands...), true
			}
		}
		return nil, false
	}
	if isWindowsStartWrapper(exe) {
		if targetExe, targetRest, ok := unwrapWindowsStartTarget(args); ok {
			if subCands, handled := analyzeWindowsCommandInvocation(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
		}
		return nil, false
	}
	if isWindowsConhostOrWTWrapper(exe) {
		if targetExe, targetRest, ok := unwrapWindowsConhostOrWTTarget(exe, args); ok {
			if subCands, handled := analyzeWindowsCommandInvocation(targetExe, targetRest, depth+1); handled {
				return append(exeCands, subCands...), true
			}
		}
		return nil, false
	}
	return nil, false
}

func resolveStructuredWindowsLaunchPayloadCandidates(items []string, launchRefs []string) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	var (
		structuredKind windowsStructuredLauncherKind
		sawCmd         bool
		sawPS          bool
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
		case isWindowsCmdLauncher(ref):
			sawCmd = true
		case isWindowsPowerShellLauncher(ref):
			sawPS = true
		case isWindowsStartWrapper(ref) || isWindowsConhostOrWTWrapper(ref):
			if wrapperExe != "" && !strings.EqualFold(wrapperExe, ref) {
				return nil, false
			}
			wrapperExe = ref
		case isWindowsIndirectLauncher(ref):
			return nil, false
		}
	}
	kindCount := 0
	if structuredKind != winStructuredLauncherNone {
		kindCount++
	}
	if sawCmd {
		kindCount++
	}
	if sawPS {
		kindCount++
	}
	if wrapperExe != "" {
		kindCount++
	}
	if kindCount != 1 {
		return nil, false
	}
	if structuredKind != winStructuredLauncherNone {
		return analyzeWindowsStructuredLauncherArgs(structuredKind, items, 0), true
	}
	if sawCmd {
		if rest, ok := extractWindowsCmdWrappedRest(items); ok {
			return resolveStructuredWindowsArgvSegments(rest, winShellDialectCmd, 0)
		}
		return nil, false
	}
	if sawPS {
		if rest, ok := extractWindowsPowerShellCommandRest(items); ok {
			return resolveStructuredWindowsArgvSegments(rest, winShellDialectPowerShell, 0)
		}
		return nil, false
	}
	return analyzeWindowsCommandInvocation(wrapperExe, items, 0)
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
	if depth > 4 {
		return nil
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
	if depth > 4 {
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
				if isIndirect && depth < 4 && variant != raw && strings.ContainsAny(variant, " \t&|;<>\"'") {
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
	hasURLField := false
	var items []string
	for _, k := range slices.Sorted(maps.Keys(step)) {
		v := step[k]
		switch strings.ToLower(strings.TrimSpace(k)) {
		case "urls", "url":
			vals := extractStringSliceFieldValues(v)
			if len(vals) > 0 {
				hasURLField = true
				items = append(items, vals...)
			}
		case "additional_arguments", "arguments", "args", "command", "cmd", "cmdline", "command_line", "commandline":
			items = append(items, extractStringSliceFieldValues(v)...)
		}
	}
	if len(items) == 0 {
		return nil
	}
	if !hasURLField {
		if cands, ok := resolveReadOnlyWindowsSchtasksPayloadCandidates(items, launchRefs); ok {
			return cands
		}
		if cands, ok := resolveReadOnlyWindowsServiceQueryPayloadCandidates(items, launchRefs); ok {
			return cands
		}
		if cands, ok := resolveStructuredWindowsLaunchPayloadCandidates(items, launchRefs); ok {
			return cands
		}
	}
	var out []*permission.Desktop
	for i := 0; i < len(items); i++ {
		item := items[i]
		if isPowerShellEncodedCommandFlag(item) && i+1 < len(items) {
			if decoded := decodePowerShellEncodedCommand(items[i+1]); decoded != "" {
				out = append(out, extractWindowsCommandArgCandidates(decoded, true, 0)...)
			}
			i++
			continue
		}
		out = append(out, extractWindowsCommandArgCandidates(item, isIndirect, 0)...)
	}
	return out
}
