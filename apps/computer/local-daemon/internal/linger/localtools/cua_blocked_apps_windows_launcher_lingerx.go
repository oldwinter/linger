package localtools

import (
	"strings"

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
	"rbash":                    true,
	"sh":                       true,
	"dash":                     true,
	"zsh":                      true,
	"ksh":                      true,
	"mksh":                     true,
	"ash":                      true,
	"busybox":                  true,
	"git-bash":                 true,
	"gitbash":                  true,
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
	"tar":                      true,
	"ssh":                      true,
	"sftp":                     true,
	"scp":                      true,
	"sudo":                     true,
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
	if s == "" || (s[0] != '%' && s[0] != '$') {
		return s
	}
	if len(s) >= 3 && s[0] == '%' && s[len(s)-1] == '%' {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	low := asciiLowerString(s)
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
	firstTok := scanFirstWindowsShellToken(trimmed)
	if !strings.ContainsAny(firstTok, "cC") {
		return false
	}
	unescaped := stripWindowsShellEscapes(firstTok)
	inner := strings.TrimRight(strings.ToLower(stripWindowsEnvVarWrapper(unescaped)), ". \t")
	return inner == "comspec"
}

func isWindowsAbsoluteOrEnvPathPrefix(s string) bool {
	if len(s) >= 3 && ((s[0] >= 'a' && s[0] <= 'z') || (s[0] >= 'A' && s[0] <= 'Z')) && s[1] == ':' && (s[2] == '\\' || s[2] == '/') {
		return true
	}
	if strings.HasPrefix(s, `\\`) {
		return true
	}
	if len(s) >= 4 && s[0] == '%' {
		if end := strings.IndexByte(s[1:], '%'); end >= 1 {
			after := end + 2
			if after < len(s) && (s[after] == '\\' || s[after] == '/') {
				return true
			}
		}
	}
	return false
}

func isWindowsExtensionlessPathLauncherBase(base string) bool {
	switch base {
	case "pwsh", "powershell", "windowspowershell", "powershell_ise", "powershellise",
		"wt", "windowsterminal", "windowsterminalpreview",
		"cmd", "bash", "rbash", "sh", "dash", "zsh", "ksh", "mksh", "ash", "busybox", "git-bash", "wsl",
		"conhost", "pcalua", "tar", "ssh", "sftp", "scp", "sudo",
		"forfiles", "wscript", "cscript", "mshta", "explorer",
		"rundll32", "regsvr32", "pcwrun", "runas", "msiexec":
		return true
	default:
		return false
	}
}

// splitWindowsLeadingExePathAndArgs splits a quoted or unquoted Windows
// absolute/env executable path (which may contain spaces and may omit .exe,
// such as `"C:\Program Files\PowerShell\7\pwsh" sftp -D1Password` or
// `C:\Program Files\WindowsApps\...\wt new-tab sftp -D1Password`) into
// (exePath, restArgs, true) using byte-length-preserving ASCII casefolding.
func splitWindowsLeadingExePathAndArgs(raw string) (exePath string, rest string, matched bool) {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') {
		q := s[0]
		if closeQ := strings.IndexByte(s[1:], q); closeQ > 0 {
			quotedPart := stripWindowsShellEscapes(strings.TrimSpace(s[1 : closeQ+1]))
			tailPart := strings.TrimSpace(s[closeQ+2:])
			if isWindowsAbsoluteOrEnvPathPrefix(quotedPart) {
				return quotedPart, tailPart, true
			}
		}
	}
	unescapedFull := stripWindowsShellEscapes(s)
	if !isWindowsAbsoluteOrEnvPathPrefix(unescapedFull) {
		return "", "", false
	}
	low := asciiLowerString(unescapedFull)
	for _, suffix := range windowsExecOrShortcutSuffixes {
		if idx := strings.Index(low, suffix); idx > 0 {
			end := idx + len(suffix)
			if end == len(unescapedFull) || unescapedFull[end] == ' ' || unescapedFull[end] == '\t' || unescapedFull[end] == '"' || unescapedFull[end] == '\'' || unescapedFull[end] == '.' || unescapedFull[end] == ':' {
				return unescapedFull[:end], strings.TrimSpace(unescapedFull[end:]), true
			}
		}
	}
	// Detect extensionless indirect launcher/wrapper basenames at path boundaries
	// (e.g. `C:\Program Files\PowerShell\7\pwsh sftp -D1Password` or
	// `C:\Program Files\WindowsApps\...\wt new-tab ...`).
	for i := 0; i < len(unescapedFull); i++ {
		if unescapedFull[i] != '\\' && unescapedFull[i] != '/' {
			continue
		}
		start := i + 1
		if start >= len(unescapedFull) {
			break
		}
		end := start
		for end < len(unescapedFull) && unescapedFull[end] != ' ' && unescapedFull[end] != '\t' && unescapedFull[end] != '\\' && unescapedFull[end] != '/' {
			end++
		}
		if end > start && (end == len(unescapedFull) || unescapedFull[end] == ' ' || unescapedFull[end] == '\t') {
			baseCand := asciiLowerString(unescapedFull[start:end])
			if isWindowsExtensionlessPathLauncherBase(baseCand) {
				return unescapedFull[:end], strings.TrimSpace(unescapedFull[end:]), true
			}
		}
	}
	// Handle general extensionless paths with optional trailing flags.
	prefix := unescapedFull
	cutIdx := len(unescapedFull)
	for _, sep := range []string{" -", " /", "\t-", "\t/"} {
		if cut := strings.Index(prefix, sep); cut > 0 && cut < cutIdx {
			cutIdx = cut
		}
	}
	prefix = strings.TrimSpace(unescapedFull[:cutIdx])
	directBase := permission.NormalizeWindowsAppPathBase(prefix)
	if directBase != "" && !strings.ContainsAny(directBase, " \t") {
		return prefix, strings.TrimSpace(unescapedFull[cutIdx:]), true
	}
	return "", "", false
}

func extractWindowsLeadingExeToken(trimmed string) string {
	hasPathSep := strings.IndexByte(trimmed, '\\') >= 0 || strings.IndexByte(trimmed, '/') >= 0
	hasSpace := strings.IndexByte(trimmed, ' ') >= 0 || strings.IndexByte(trimmed, '\t') >= 0 ||
		strings.IndexByte(trimmed, '\r') >= 0 || strings.IndexByte(trimmed, '\n') >= 0
	if !hasPathSep && !hasSpace && (strings.IndexByte(trimmed, '(') >= 0 || strings.IndexByte(trimmed, ')') >= 0) && strings.IndexByte(trimmed, '"') < 0 {
		return ""
	}
	if !hasSpace && strings.IndexByte(trimmed, '"') < 0 && strings.IndexByte(trimmed, '\'') < 0 &&
		strings.IndexByte(trimmed, '^') < 0 && strings.IndexByte(trimmed, '`') < 0 {
		return trimmed
	}
	if hasPathSep || hasSpace {
		if exePath, _, ok := splitWindowsLeadingExePathAndArgs(trimmed); ok {
			return foldWindowsInlineDoubleQuotes(exePath)
		}
	}
	if strings.IndexByte(trimmed, '"') >= 0 {
		if segs := splitWindowsShellCommandSegments(trimmed, winShellDialectCmd); len(segs) > 0 && len(segs[0].argv) > 0 {
			return stripWindowsShellEscapes(foldWindowsInlineDoubleQuotes(segs[0].argv[0]))
		}
	}
	// Scan only the first shell token (stopping at the first unquoted
	// whitespace) so long unspaced or trailing payloads are not fully tokenized.
	return stripWindowsShellEscapes(scanFirstWindowsShellToken(trimmed))
}

func normalizeWindowsLauncherBase(raw string) string {
	if isSimpleASCIIAlnumToken(raw) {
		if len(raw) > 256 {
			return ""
		}
		return asciiLowerString(raw)
	}
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return ""
	}
	if isSimpleASCIIAlnumToken(trimmed) {
		if len(trimmed) > 256 {
			return ""
		}
		return asciiLowerString(trimmed)
	}
	unescaped := extractWindowsLeadingExeToken(trimmed)
	if unescaped == "" {
		return ""
	}
	if len(unescaped) > 256 && strings.IndexByte(unescaped, '\\') < 0 && strings.IndexByte(unescaped, '/') < 0 && strings.IndexByte(unescaped, ':') < 0 {
		return ""
	}
	rawBase := permission.NormalizeWindowsAppPathBase(unescaped)
	if rawBase == "" {
		rawBase = strings.Trim(unescaped, `"'`)
	}
	if len(rawBase) > 256 {
		return ""
	}
	base := strings.TrimRight(asciiLowerString(stripWindowsEnvVarWrapper(rawBase)), ". \t")
	if strings.IndexByte(base, '.') >= 0 {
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

func resolveCanonicalWindowsLauncherSpec(raw string) *canonicalWindowsAppSpec {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return nil
	}
	if isWindowsPowerShellAUMID(trimmed) {
		return resolveCanonicalWindowsAppSpec("pwsh")
	}
	if !strings.ContainsAny(trimmed, `/\:`) ||
		permission.ExtractWindowsShellAppsFolderAUMID(trimmed) != "" ||
		(!strings.ContainsAny(trimmed, " \t") && strings.ContainsRune(trimmed, '!')) {
		if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil {
			return spec
		}
	}
	lead := extractWindowsLeadingExeToken(trimmed)
	if lead == "" {
		return nil
	}
	if spec := resolveCanonicalWindowsAppSpec(lead); spec != nil {
		return spec
	}
	return resolveCanonicalWindowsAppSpec(stripWindowsShellEscapes(lead))
}

func isWindowsCmdLauncher(raw string) bool {
	if isWindowsComSpecToken(raw) {
		return true
	}
	if spec := resolveCanonicalWindowsLauncherSpec(raw); spec != nil && spec.canonicalName == "Command Prompt" {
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
	firstTok := scanFirstWindowsShellToken(strings.TrimSpace(raw))
	if !isWindowsSchtasksLauncher(firstTok) && !isWindowsCmdLauncher(firstTok) {
		return nil, false
	}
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
	if len(raw) > 64 || !strings.ContainsAny(raw, " \t") || strings.ContainsAny(raw, `/\:`) {
		return false
	}
	fields := strings.Fields(strings.ToLower(raw))
	if len(fields) < 2 {
		return false
	}
	return windowsIndirectLauncherDisplayAliases[strings.Join(fields, " ")]
}

func isWindowsPowerShellAUMID(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	aumid := ""
	if strings.ContainsRune(trimmed[:min(len(trimmed), 20)], ':') {
		aumid = permission.ExtractWindowsShellAppsFolderAUMID(trimmed)
	}
	if aumid == "" && !strings.ContainsAny(trimmed, " \t") {
		aumid = trimmed
	}
	aumid = strings.TrimSpace(aumid)
	const psPrefix = "microsoft.powershell"
	return len(aumid) >= len(psPrefix) && strings.EqualFold(aumid[:len(psPrefix)], psPrefix)
}

func isWindowsIndirectLauncher(raw string) bool {
	trimmed := unwrapMatchingQuotes(strings.TrimSpace(raw))
	if trimmed == "" {
		return false
	}
	if isWindowsIndirectLauncherDisplayAlias(trimmed) || isWindowsTerminalAUMIDOrAlias(trimmed) || isWindowsPowerShellAUMID(trimmed) {
		return true
	}
	firstTok := extractWindowsLeadingExeToken(trimmed)
	unescaped := stripWindowsShellEscapes(firstTok)
	if isWindowsComSpecToken(unescaped) {
		return true
	}
	if spec := resolveCanonicalWindowsLauncherSpec(trimmed); spec != nil {
		switch spec.canonicalName {
		case "Command Prompt", "PowerShell", "File Explorer", "Windows Terminal":
			return true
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

func isSimpleASCIIAlnumToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')) {
			return false
		}
	}
	return true
}

func windowsDesktopCandidatesFromResolvedPath(raw string, expandCanonical bool) []*permission.Desktop {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if len(trimmed) > 512 && strings.IndexByte(trimmed, '/') < 0 && strings.IndexByte(trimmed, '\\') < 0 && strings.IndexByte(trimmed, ':') < 0 && strings.IndexByte(trimmed, '!') < 0 {
		return nil
	}
	if isSimpleASCIIAlnumToken(trimmed) {
		cand := &permission.Desktop{
			ProcessName:    trimmed,
			BundleID:       trimmed,
			SkipPerAppGate: true,
		}
		if expandCanonical {
			if spec := resolveCanonicalWindowsAppSpecFast(trimmed); spec != nil {
				return append([]*permission.Desktop{cand}, windowsCanonicalSpecDesktopCandidates(spec)...)
			}
		}
		return []*permission.Desktop{cand}
	}
	base := windowsPathBase(trimmed)
	aumid := ""
	if strings.IndexByte(trimmed[:min(len(trimmed), 24)], ':') >= 0 {
		aumid = permission.ExtractWindowsShellAppsFolderAUMID(trimmed)
	}
	if aumid == "" && strings.IndexByte(base, '!') >= 0 {
		aumid = base
	}
	unquoted := strings.Trim(trimmed, `"'`)
	proc := firstNonEmptyCuaToken(base, unquoted)
	aumidField := aumid
	if aumidField == "" && (strings.IndexByte(unquoted, '!') >= 0 || strings.IndexByte(unquoted, '.') >= 0 || strings.IndexByte(unquoted, '_') >= 0 || strings.IndexByte(unquoted, '\\') >= 0) {
		aumidField = unquoted
	}
	var out []*permission.Desktop
	out = append(out, &permission.Desktop{
		ProcessName:    proc,
		AUMID:          aumidField,
		BundleID:       unquoted,
		SkipPerAppGate: true,
	})
	if expandCanonical {
		if len(trimmed) <= 256 {
			if spec := resolveCanonicalWindowsAppSpec(trimmed); spec != nil {
				out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
			} else if isWindowsPowerShellAUMID(trimmed) {
				if spec := resolveCanonicalWindowsAppSpec("pwsh"); spec != nil {
					out = append(out, windowsCanonicalSpecDesktopCandidates(spec)...)
				}
			}
		}
		if base != "" && len(base) <= 256 && !strings.EqualFold(base, trimmed) {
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
	if strings.IndexByte(trimmed, ':') < 0 && strings.IndexByte(trimmed, '%') < 0 &&
		strings.IndexByte(trimmed, '!') < 0 && strings.IndexByte(trimmed, '~') < 0 &&
		strings.IndexByte(trimmed, '/') < 0 && strings.IndexByte(trimmed, '\\') < 0 &&
		strings.IndexByte(trimmed, ' ') < 0 && strings.IndexByte(trimmed, '\t') < 0 {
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
	if strings.ContainsAny(trimmed, " \t") && (isWindowsIndirectLauncher(trimmed) || isPosixExternalWrapper(extractWindowsLeadingExeToken(trimmed)) || isPosixScriptInterpreter(extractWindowsLeadingExeToken(trimmed)) || isPosixGitCommand(extractWindowsLeadingExeToken(trimmed))) {
		if exePath, rest, ok := splitWindowsLeadingExePathAndArgs(trimmed); ok && rest != "" && (isWindowsIndirectLauncher(exePath) || isPosixExternalWrapper(exePath) || isPosixScriptInterpreter(exePath) || isPosixGitCommand(exePath)) {
			if subCands, handled := analyzeWindowsCommandInvocation(exePath, []string{rest}, depth+1); handled {
				out = append(out, subCands...)
				return out
			}
			out = append(out, extractWindowsCommandArgCandidates(rest, true, depth+1)...)
			return out
		}
		if isPosixExternalWrapper(extractWindowsLeadingExeToken(trimmed)) || isPosixScriptInterpreter(extractWindowsLeadingExeToken(trimmed)) || isPosixGitCommand(extractWindowsLeadingExeToken(trimmed)) {
			if posixCands, ok := analyzePosixShellCommandStringWithFallback(trimmed, depth+1, true); ok {
				out = append(out, posixCands...)
				return out
			}
		}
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

func tokenizeWindowsShellString(input string) []string {
	return tokenizeWindowsShellStringFast(input)
}

func stripWindowsShellEscapes(tok string) string {
	return stripWindowsShellEscapesFast(tok)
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
