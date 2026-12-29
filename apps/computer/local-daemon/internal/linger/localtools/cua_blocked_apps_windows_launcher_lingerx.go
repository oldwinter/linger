package localtools

import (
	"encoding/base64"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// windowsResolveLongPath is a test seam wrapping Win32 GetLongPathName so
// Windows 8.3 short paths resolve to canonical long paths when present on disk.
var windowsResolveLongPath = windowsResolveLongPathOS

var windowsIndirectLauncherTokens = map[string]bool{
	"cmd":                      true,
	"comspec":                  true,
	"commandprompt":            true,
	"powershell":               true,
	"powershell_ise":           true,
	"powershellise":            true,
	"windowspowershell":        true,
	"pwsh":                     true,
	"explorer":                 true,
	"fileexplorer":             true,
	"windowsexplorer":          true,
	"wscript":                  true,
	"cscript":                  true,
	"mshta":                    true,
	"rundll32":                 true,
	"regsvr32":                 true,
	"control":                  true,
	"conhost":                  true,
	"wt":                       true,
	"windowsterminal":          true,
	"start":                    true,
	"bash":                     true,
	"wsl":                      true,
	"forfiles":                 true,
	"pcalua":                   true,
	"wmic":                     true,
	"msiexec":                  true,
	"bitsadmin":                true,
	"certutil":                 true,
	"schtasks":                 true,
	"runas":                    true,
	"syncappvpublishingserver": true,
	"pcwrun":                   true,
	"scriptrunner":             true,
	"wlrmdr":                   true,
	"hh":                       true,
	"cmdl32":                   true,
	"cmstp":                    true,
	"odbcconf":                 true,
	"ftp":                      true,
	"mavinject":                true,
	"msdt":                     true,
	"presentationhost":         true,
	"regasm":                   true,
	"regsvcs":                  true,
	"verclsid":                 true,
	"at":                       true,
	"sc":                       true,
	"net":                      true,
	"net1":                     true,
	"mmc":                      true,
	"xwizard":                  true,
	"installutil":              true,
	"infdefaultinstall":        true,
	"ieexec":                   true,
	"msbuild":                  true,
}

var windowsIndirectLauncher83Prefixes = []string{
	"powers~",
	"explor~",
	"window~",
	"wscrip~",
	"cscrip~",
	"rundll~",
	"conhos~",
	"bitsad~",
	"schtas~",
	"syncap~",
	"script~",
	"mavinj~",
	"presen~",
	"infdef~",
	"instal~",
}

var windowsEmbeddedPathPattern = regexp.MustCompile(`(?i)(?:[a-z]:[\\/]|\\\\|%[a-z0-9_()]+%[\\/])[^\r\n"'&|;<>]+?\.(?:appref-ms|exe|lnk|url|com|scr|pif|bat|cmd|msi|vbs|vbe|ps1|hta|wsf|wsh|js|jse)\b`)

var windowsForfilesHexQuotePattern = regexp.MustCompile(`(?i)0x22`)

var windowsExecOrShortcutSuffixes = []string{
	".appref-ms",
	".exe",
	".lnk",
	".url",
	".com",
	".scr",
	".pif",
	".bat",
	".cmd",
	".msi",
	".vbs",
	".vbe",
	".ps1",
	".hta",
	".wsf",
	".wsh",
	".js",
	".jse",
}

func stripWindowsEnvVarWrapper(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 3 && s[0] == '%' && s[len(s)-1] == '%' {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "${env:") && strings.HasSuffix(low, "}") {
		return strings.TrimSpace(s[6 : len(s)-1])
	}
	if strings.HasPrefix(low, "$env:") {
		return strings.TrimSpace(s[5:])
	}
	return s
}

func isWindowsComSpecToken(raw string) bool {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return false
	}
	firstTok := trimmed
	if fields := tokenizeWindowsShellString(trimmed); len(fields) > 0 {
		firstTok = fields[0]
	}
	unescaped := stripWindowsShellEscapes(firstTok)
	inner := strings.TrimRight(strings.ToLower(stripWindowsEnvVarWrapper(unescaped)), ". \t")
	return inner == "comspec"
}

func normalizeWindowsLauncherBase(raw string) string {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return ""
	}
	firstTok := trimmed
	if fields := tokenizeWindowsShellString(trimmed); len(fields) > 0 {
		firstTok = fields[0]
	}
	unescaped := stripWindowsShellEscapes(firstTok)
	base := strings.ToLower(permission.NormalizeWindowsAppPathBase(unescaped))
	if base == "" {
		base = strings.ToLower(strings.Trim(unescaped, `"'`))
	}
	base = strings.TrimRight(strings.ToLower(stripWindowsEnvVarWrapper(base)), ". \t")
	for {
		stripped := false
		for _, suffix := range windowsExecOrShortcutSuffixes {
			if strings.HasSuffix(base, suffix) {
				base = strings.TrimRight(strings.TrimSuffix(base, suffix), ". \t")
				stripped = true
				break
			}
		}
		if !stripped {
			break
		}
	}
	return base
}

func matchesWindows83LauncherPrefix(base, prefix string) bool {
	if len(base) > 8 || !strings.HasSuffix(prefix, "~") {
		return false
	}
	prefStem := strings.TrimSuffix(prefix, "~")
	if len(prefStem) != 6 {
		return false
	}
	tilde := strings.IndexByte(base, '~')
	if tilde < 5 || tilde+1 >= len(base) {
		return false
	}
	head := base[:tilde]
	digits := base[tilde+1:]
	if len(head)+1+len(digits) != 8 {
		return false
	}
	if digits[0] < '1' || digits[0] > '9' {
		return false
	}
	for i := 1; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return false
		}
	}
	return head == prefStem[:len(head)]
}

func isWindowsSchtasksLauncher(raw string) bool {
	base := normalizeWindowsLauncherBase(raw)
	return base == "schtasks" || matchesWindows83LauncherPrefix(base, "schtas~")
}

func hasWindowsSchtasksUnsafeMeta(raw string) bool {
	if strings.ContainsAny(raw, "&|;<>\r\n`^%") {
		return true
	}
	return strings.Contains(raw, "$(") || strings.Contains(raw, "${")
}

func isWindowsSchtasksFlagToken(tok string) bool {
	return len(tok) >= 2 && (tok[0] == '/' || tok[0] == '-')
}

func splitWindowsCommandArgvStrict(raw string) ([]string, bool) {
	if hasWindowsSchtasksUnsafeMeta(raw) {
		return nil, false
	}
	var argv []string
	var cur strings.Builder
	hasToken := false
	flush := func() {
		if hasToken {
			argv = append(argv, cur.String())
			cur.Reset()
			hasToken = false
		}
	}
	inQuote := byte(0)
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(raw) && raw[i+1] == inQuote {
				return nil, false
			}
			if ch == inQuote {
				inQuote = 0
				continue
			}
			cur.WriteByte(ch)
			hasToken = true
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
			hasToken = true
		case ' ', '\t':
			flush()
		case '(', ')', '$':
			return nil, false
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	if inQuote != 0 {
		return nil, false
	}
	flush()
	return argv, len(argv) > 0
}

func isReadOnlyWindowsSchtasksQueryArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	sawQuery := false
	for i := 0; i < len(args); i++ {
		rawArg := strings.TrimSpace(args[i])
		if rawArg == "" || hasWindowsSchtasksUnsafeMeta(rawArg) || !isWindowsSchtasksFlagToken(rawArg) {
			return false
		}
		flagBody := rawArg[1:]
		flagName := flagBody
		inlineVal := ""
		hasInlineVal := false
		if idx := strings.IndexAny(flagBody, ":="); idx >= 0 {
			flagName = flagBody[:idx]
			inlineVal = flagBody[idx+1:]
			hasInlineVal = true
		}
		switch strings.ToLower(flagName) {
		case "query":
			if hasInlineVal {
				return false
			}
			sawQuery = true
		case "v", "nh", "h", "?":
			if hasInlineVal {
				return false
			}
		case "tn", "s", "u":
			if hasInlineVal {
				if strings.TrimSpace(inlineVal) == "" {
					return false
				}
				continue
			}
			if i+1 >= len(args) {
				return false
			}
			nextVal := strings.TrimSpace(args[i+1])
			if nextVal == "" || hasWindowsSchtasksUnsafeMeta(nextVal) || isWindowsSchtasksFlagToken(nextVal) {
				return false
			}
			i++
		case "fo":
			val := inlineVal
			if !hasInlineVal {
				if i+1 >= len(args) {
					return false
				}
				i++
				val = args[i]
			}
			val = strings.TrimSpace(val)
			if hasWindowsSchtasksUnsafeMeta(val) {
				return false
			}
			switch strings.ToLower(val) {
			case "table", "list", "csv":
			default:
				return false
			}
		case "xml":
			if hasInlineVal {
				if !strings.EqualFold(strings.TrimSpace(inlineVal), "one") {
					return false
				}
				continue
			}
			if i+1 < len(args) && strings.EqualFold(strings.TrimSpace(args[i+1]), "one") {
				i++
			}
		case "p":
			if hasInlineVal {
				continue
			}
			if i+1 < len(args) {
				nextVal := strings.TrimSpace(args[i+1])
				if nextVal != "" && !isWindowsSchtasksFlagToken(nextVal) {
					if hasWindowsSchtasksUnsafeMeta(nextVal) {
						return false
					}
					i++
				}
			}
		default:
			return false
		}
	}
	return sawQuery
}

func isWindowsCmdLauncher(raw string) bool {
	if isWindowsComSpecToken(raw) {
		return true
	}
	base := normalizeWindowsLauncherBase(raw)
	return base == "cmd" || base == "commandprompt"
}

func isWindowsCmdWrapperSwitch(tok string) bool {
	switch strings.ToLower(strings.TrimSpace(tok)) {
	case "/q", "/d", "/a", "/u", "/s":
		return true
	default:
		return false
	}
}

func matchCmdWrappedReadOnlySchtasksArgs(args []string) (string, bool) {
	idx := 0
	for idx < len(args) && isWindowsCmdWrapperSwitch(args[idx]) {
		idx++
	}
	if idx+2 >= len(args) || !strings.EqualFold(strings.TrimSpace(args[idx]), "/c") {
		return "", false
	}
	exeTok := strings.TrimSpace(args[idx+1])
	if !isWindowsSchtasksLauncher(exeTok) || !isReadOnlyWindowsSchtasksQueryArgs(args[idx+2:]) {
		return "", false
	}
	return exeTok, true
}

func parseReadOnlyWindowsSchtasksQueryCommand(raw string) ([]string, bool) {
	candidates := []string{strings.TrimSpace(raw)}
	if s := candidates[0]; len(s) >= 2 && s[0] == s[len(s)-1] && (s[0] == '"' || s[0] == '\'') {
		candidates = append(candidates, strings.TrimSpace(s[1:len(s)-1]))
	}
	for _, cand := range candidates {
		argv, ok := splitWindowsCommandArgvStrict(cand)
		if !ok || len(argv) < 2 {
			continue
		}
		if isWindowsSchtasksLauncher(argv[0]) && isReadOnlyWindowsSchtasksQueryArgs(argv[1:]) {
			return []string{argv[0]}, true
		}
		if isWindowsCmdLauncher(argv[0]) {
			if schtasksExe, ok := matchCmdWrappedReadOnlySchtasksArgs(argv[1:]); ok {
				return []string{argv[0], schtasksExe}, true
			}
		}
	}
	return nil, false
}

func resolveReadOnlyWindowsSchtasksPayloadCandidates(items []string, launchRefs []string) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	sawSchtasks := false
	sawCmd := false
	for _, ref := range launchRefs {
		switch {
		case isWindowsSchtasksLauncher(ref):
			sawSchtasks = true
		case isWindowsCmdLauncher(ref):
			sawCmd = true
		case isWindowsIndirectLauncher(ref):
			return nil, false
		}
	}
	if sawSchtasks && !sawCmd {
		if isReadOnlyWindowsSchtasksQueryArgs(items) {
			return nil, true
		}
		if len(items) == 1 {
			if argv, ok := splitWindowsCommandArgvStrict(items[0]); ok {
				if isReadOnlyWindowsSchtasksQueryArgs(argv) {
					return nil, true
				}
				if len(argv) >= 2 && isWindowsSchtasksLauncher(argv[0]) && isReadOnlyWindowsSchtasksQueryArgs(argv[1:]) {
					return windowsDesktopCandidatesFromResolvedPath(argv[0], true), true
				}
			}
		}
		return nil, false
	}
	if sawCmd && !sawSchtasks {
		if schtasksExe, ok := matchCmdWrappedReadOnlySchtasksArgs(items); ok {
			return windowsDesktopCandidatesFromResolvedPath(schtasksExe, true), true
		}
		if len(items) == 1 {
			if argv, ok := splitWindowsCommandArgvStrict(items[0]); ok {
				if schtasksExe, ok := matchCmdWrappedReadOnlySchtasksArgs(argv); ok {
					return windowsDesktopCandidatesFromResolvedPath(schtasksExe, true), true
				}
			}
		}
	}
	return nil, false
}

var windowsIndirectLauncherDisplayAliases = map[string]bool{
	"command prompt":               true,
	"windows powershell":           true,
	"windows powershell (x86)":     true,
	"windows powershell ise":       true,
	"windows powershell ise (x86)": true,
	"powershell ise":               true,
	"windows terminal":             true,
	"windows terminal preview":     true,
	"file explorer":                true,
	"windows explorer":             true,
}

func isWindowsIndirectLauncherDisplayAlias(raw string) bool {
	if strings.ContainsAny(raw, `/\:`) {
		return false
	}
	fields := strings.Fields(strings.ToLower(raw))
	if len(fields) < 2 {
		return false
	}
	return windowsIndirectLauncherDisplayAliases[strings.Join(fields, " ")]
}

func isWindowsIndirectLauncher(raw string) bool {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return false
	}
	if isWindowsIndirectLauncherDisplayAlias(trimmed) {
		return true
	}
	firstTok := trimmed
	if fields := tokenizeWindowsShellString(trimmed); len(fields) > 0 {
		firstTok = fields[0]
	}
	unescaped := stripWindowsShellEscapes(firstTok)
	if isWindowsComSpecToken(unescaped) {
		return true
	}
	for _, candidate := range []string{firstTok, unescaped} {
		if spec := resolveCanonicalWindowsAppSpec(candidate); spec != nil {
			switch spec.canonicalName {
			case "Command Prompt", "PowerShell", "File Explorer", "Windows Terminal":
				return true
			}
		}
	}
	base := normalizeWindowsLauncherBase(raw)
	if windowsIndirectLauncherTokens[base] {
		return true
	}
	for _, pref := range windowsIndirectLauncher83Prefixes {
		if matchesWindows83LauncherPrefix(base, pref) {
			return true
		}
	}
	if strings.Contains(unescaped, "~") {
		if longPath := strings.TrimSpace(windowsResolveLongPath(unescaped)); longPath != "" && !strings.EqualFold(longPath, unescaped) {
			longBase := normalizeWindowsLauncherBase(longPath)
			if windowsIndirectLauncherTokens[longBase] {
				return true
			}
		}
	}
	return false
}

func anyWindowsIndirectLauncher(refs []string) bool {
	for _, ref := range refs {
		if isWindowsIndirectLauncher(ref) {
			return true
		}
	}
	return false
}

func windowsDesktopCandidatesFromResolvedPath(raw string, expandCanonical bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	base := windowsPathBase(trimmed)
	aumid := permission.ExtractWindowsShellAppsFolderAUMID(trimmed)
	if aumid == "" && strings.Contains(base, "!") {
		aumid = base
	}
	unquoted := strings.Trim(trimmed, `"'`)
	var out []*permission.Desktop
	out = append(out, &permission.Desktop{
		App:            firstNonEmptyCuaToken(base, unquoted),
		ProcessName:    firstNonEmptyCuaToken(base, unquoted),
		ExeBase:        base,
		AUMID:          firstNonEmptyCuaToken(aumid, unquoted),
		BundleID:       unquoted,
		SkipPerAppGate: true,
	})
	if expandCanonical {
		if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil {
			out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
		}
		if base != "" && !strings.EqualFold(base, trimmed) {
			if spec := resolveCanonicalWindowsAppSpec(base); spec != nil {
				out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
			}
		}
	}
	return out
}

func windowsExtraCandidatesFromString(raw string, expandCanonical bool) []*permission.Desktop {
	return windowsExtraCandidatesFromStringDepth(raw, expandCanonical, 0)
}

func windowsExtraCandidatesFromStringDepth(raw string, expandCanonical bool, depth int) []*permission.Desktop {
	if depth > 4 {
		return nil
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if permission.IsGenericWebURI(trimmed) {
		if exeBase := permission.ExtractGenericWebURIExeBase(trimmed); exeBase != "" {
			return windowsDesktopCandidatesFromResolvedPath(exeBase, expandCanonical)
		}
		return nil
	}
	var out []*permission.Desktop
	if filePath := permission.ExtractWindowsFileURIPath(trimmed); filePath != "" {
		out = append(out, windowsDesktopCandidatesFromResolvedPath(filePath, expandCanonical)...)
		if strings.Contains(filePath, "~") {
			if longPath := strings.TrimSpace(windowsResolveLongPath(filePath)); longPath != "" && !strings.EqualFold(longPath, filePath) {
				out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, expandCanonical)...)
			}
		}
	}
	if scheme := permission.ExtractWindowsCustomURIScheme(trimmed); scheme != "" {
		out = append(out, &permission.Desktop{
			App:            scheme,
			ProcessName:    scheme,
			ExeBase:        scheme,
			SkipPerAppGate: true,
		})
		if expandCanonical {
			if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil {
				out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
			} else if spec := resolveCanonicalWindowsAppSpec(scheme); spec != nil {
				out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
			}
		}
	}
	unquoted := strings.Trim(trimmed, `"'`)
	if isWindowsComSpecToken(unquoted) {
		if spec := resolveCanonicalWindowsAppSpec("cmd"); spec != nil {
			out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
		}
	}
	if strings.Contains(unquoted, "~") {
		if longPath := strings.TrimSpace(windowsResolveLongPath(unquoted)); longPath != "" && !strings.EqualFold(longPath, unquoted) {
			out = append(out, windowsDesktopCandidatesFromResolvedPath(longPath, expandCanonical)...)
		}
	}
	if strings.ContainsAny(trimmed, " \t") && isWindowsIndirectLauncher(trimmed) {
		out = append(out, extractWindowsCommandArgCandidates(trimmed, true, depth+1)...)
	}
	return out
}

func extractStringSliceFieldValues(raw any) []string {
	switch typed := raw.(type) {
	case string:
		if strings.TrimSpace(typed) != "" {
			return []string{typed}
		}
	case []string:
		return typed
	case []any:
		out := make([]string, 0, len(typed))
		for _, entry := range typed {
			if s, ok := entry.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

func isPowerShellEncodedCommandFlag(tok string) bool {
	const encodedCommandName = "encodedcommand"
	low := strings.ToLower(strings.TrimSpace(tok))
	if len(low) < 2 || (low[0] != '-' && low[0] != '/') {
		return false
	}
	flag := low[1:]
	if flag == "e" || flag == "ec" {
		return true
	}
	return len(flag) >= 2 && len(flag) <= len(encodedCommandName) && encodedCommandName[:len(flag)] == flag
}

func decodePowerShellEncodedCommand(raw string) string {
	cleaned := strings.TrimSpace(strings.Trim(raw, `"'`))
	if cleaned == "" || len(cleaned) > 24*1024 {
		return ""
	}
	var decoded []byte
	var err error
	if decoded, err = base64.StdEncoding.DecodeString(cleaned); err != nil {
		if decoded, err = base64.RawStdEncoding.DecodeString(cleaned); err != nil {
			return ""
		}
	}
	if len(decoded) == 0 || len(decoded) > 16*1024 {
		return ""
	}
	if len(decoded)%2 == 0 {
		zeroHigh := 0
		units := make([]uint16, len(decoded)/2)
		for i := range units {
			lo := decoded[i*2]
			hi := decoded[i*2+1]
			if hi == 0 && lo != 0 {
				zeroHigh++
			}
			units[i] = uint16(lo) | uint16(hi)<<8
		}
		if zeroHigh >= len(units)/2 {
			return strings.TrimSpace(string(utf16.Decode(units)))
		}
	}
	if utf8.Valid(decoded) {
		return strings.TrimSpace(string(decoded))
	}
	return ""
}

func tokenizeWindowsShellString(input string) []string {
	var tokens []string
	var cur strings.Builder
	flush := func() {
		if cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
		}
	}
	inQuote := byte(0)
	for i := 0; i < len(input); i++ {
		ch := input[i]
		if inQuote != 0 {
			if ch == inQuote {
				// Treat doubled quotes inside a quoted literal as an escaped quote.
				if i+1 < len(input) && input[i+1] == inQuote {
					cur.WriteByte(ch)
					i++
					continue
				}
				flush()
				inQuote = 0
				continue
			}
			cur.WriteByte(ch)
			continue
		}
		switch ch {
		case '"', '\'':
			flush()
			inQuote = ch
		case ' ', '\t', '\r', '\n', '&', '|', ';', '(', ')', ',', '<', '>':
			flush()
		case '=':
			// Keep query strings inside URIs intact while splitting CLI flags
			// like -FilePath=C:\...\1Password.exe.
			if strings.Contains(cur.String(), "://") {
				cur.WriteByte(ch)
			} else {
				flush()
			}
		default:
			cur.WriteByte(ch)
		}
	}
	flush()
	return tokens
}

func stripWindowsShellEscapes(tok string) string {
	if !strings.ContainsAny(tok, "^`") {
		return tok
	}
	return strings.NewReplacer("^", "", "`", "").Replace(tok)
}

func stripUnmatchedWindowsBraces(tok string) string {
	s := tok
	if strings.HasPrefix(s, "{") && !strings.ContainsRune(s[1:], '}') {
		s = strings.TrimLeft(s, "{")
	}
	if strings.HasSuffix(s, "}") && !strings.ContainsRune(s[:len(s)-1], '{') {
		s = strings.TrimRight(s, "}")
	}
	return s
}

func isWindowsShellFlagToken(tok string) bool {
	trimmed := strings.TrimSpace(tok)
	if trimmed == "" {
		return true
	}
	if trimmed == "--" || trimmed == "-" || trimmed == "/" {
		return true
	}
	if (trimmed[0] == '-' || trimmed[0] == '/') && !strings.ContainsAny(trimmed, `\.:~`) && len(trimmed) <= 24 {
		return true
	}
	return false
}

func looksLikeWindowsExecutableOrShortcutRef(tok string) bool {
	low := strings.ToLower(strings.Trim(strings.TrimSpace(tok), `"'`))
	if low == "" {
		return false
	}
	if permission.ExtractWindowsShellAppsFolderAUMID(low) != "" ||
		permission.ExtractWindowsFileURIPath(low) != "" ||
		permission.ExtractWindowsCustomURIScheme(low) != "" {
		return true
	}
	if strings.Contains(low, "~") {
		return true
	}
	base := strings.ToLower(permission.NormalizeWindowsAppPathBase(low))
	for _, suffix := range windowsExecOrShortcutSuffixes {
		if strings.HasSuffix(base, suffix) {
			return true
		}
	}
	return false
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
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
