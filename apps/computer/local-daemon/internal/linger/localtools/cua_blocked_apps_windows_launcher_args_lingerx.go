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

type windowsIndirectLauncherMode uint8

const (
	winLauncherModeNone windowsIndirectLauncherMode = 0
	winLauncherModeTar  windowsIndirectLauncherMode = 1 << iota
	winLauncherModeSSH
	winLauncherModeSFTP
	winLauncherModeSCP
)

func windowsIndirectLauncherModeForBase(base string) windowsIndirectLauncherMode {
	switch base {
	case "tar":
		return winLauncherModeTar
	case "ssh":
		return winLauncherModeSSH
	case "sftp":
		return winLauncherModeSFTP
	case "scp":
		return winLauncherModeSCP
	default:
		return winLauncherModeNone
	}
}

func windowsIndirectLauncherModeForToken(raw string) windowsIndirectLauncherMode {
	trimmed := strings.Trim(strings.TrimSpace(raw), `"'`)
	if trimmed == "" {
		return winLauncherModeNone
	}
	if mode := windowsIndirectLauncherModeForBase(normalizeWindowsLauncherBase(trimmed)); mode != winLauncherModeNone {
		return mode
	}
	firstTok := trimmed
	if fields := tokenizeWindowsShellString(trimmed); len(fields) > 0 {
		firstTok = fields[0]
	}
	unescaped := stripWindowsShellEscapes(firstTok)
	if strings.Contains(unescaped, "~") {
		if longPath := strings.TrimSpace(windowsResolveLongPath(unescaped)); longPath != "" && !strings.EqualFold(longPath, unescaped) {
			return windowsIndirectLauncherModeForBase(normalizeWindowsLauncherBase(longPath))
		}
	}
	return winLauncherModeNone
}

func windowsIndirectLauncherModes(refs []string) windowsIndirectLauncherMode {
	var mode windowsIndirectLauncherMode
	for _, ref := range refs {
		mode |= windowsIndirectLauncherModeForToken(ref)
	}
	return mode
}

// extractWindowsFlagEqualsValue returns the right-hand value of a token such as
// "--use-compress-program=1Password", "-oProxyCommand=1Password", or
// "ProxyCommand=1Password" when "=" precedes any URI scheme separator.
func extractWindowsFlagEqualsValue(tok string) string {
	if tok == "" || permission.IsGenericWebURI(tok) {
		return ""
	}
	eqIdx := strings.IndexByte(tok, '=')
	if eqIdx < 0 {
		return ""
	}
	if schemeIdx := strings.Index(tok, "://"); schemeIdx >= 0 && eqIdx > schemeIdx {
		return ""
	}
	return strings.TrimSpace(tok[eqIdx+1:])
}

// extractWindowsShortFlagAttachedValue parses single-dash short flags
// (including bundled boolean flags such as "-cvI1Password" or "-qS1Password")
// and returns the attached value following any flag in valueFlags.
func extractWindowsShortFlagAttachedValue(tok, boolFlags, valueFlags string) string {
	if len(tok) < 3 || tok[0] != '-' || tok[1] == '-' {
		return ""
	}
	for i := 1; i < len(tok); i++ {
		ch := tok[i]
		if strings.IndexByte(valueFlags, ch) >= 0 {
			return strings.TrimSpace(tok[i+1:])
		}
		if strings.IndexByte(boolFlags, ch) >= 0 {
			continue
		}
		return ""
	}
	return ""
}

func extractWindowsAttachedLauncherFlagValues(tok string, mode windowsIndirectLauncherMode) []string {
	if mode == winLauncherModeNone || tok == "" {
		return nil
	}
	var out []string
	add := func(val string) {
		val = strings.TrimSpace(val)
		if val == "" || slices.Contains(out, val) {
			return
		}
		out = append(out, val)
	}
	unescaped := stripWindowsShellEscapes(tok)
	for _, variant := range []string{tok, unescaped} {
		if variant == "" {
			continue
		}
		if mode&winLauncherModeTar != 0 {
			if val := extractWindowsShortFlagAttachedValue(variant, "cxtruvpkmoPhLHnOqwzjJZaSWB", "I"); val != "" {
				add(strings.TrimPrefix(val, "="))
			}
		}
		if mode&winLauncherModeSSH != 0 {
			if val := extractWindowsShortFlagAttachedValue(variant, "1246AaCfGgKkMNnqsTtVvXxYy", "o"); val != "" {
				add(val)
			}
		}
		if mode&winLauncherModeSFTP != 0 {
			if val := extractWindowsShortFlagAttachedValue(variant, "1246aCfpqrv", "oSD"); val != "" {
				add(val)
			}
		}
		if mode&winLauncherModeSCP != 0 {
			if val := extractWindowsShortFlagAttachedValue(variant, "12346ABCTdfOpqrv", "oSD"); val != "" {
				add(val)
			}
		}
		if unescaped == tok {
			break
		}
	}
	return out
}

func extractWindowsCommandArgCandidates(raw string, isIndirect bool, depth int) []*permission.Desktop {
	mode := winLauncherModeNone
	if isIndirect {
		mode = windowsIndirectLauncherModeForToken(raw)
	}
	return extractWindowsCommandArgCandidatesWithMode(raw, isIndirect, mode, depth)
}

func extractWindowsCommandArgCandidatesWithMode(raw string, isIndirect bool, mode windowsIndirectLauncherMode, depth int) []*permission.Desktop {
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
	if isIndirect {
		mode |= windowsIndirectLauncherModeForToken(trimmed)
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
			out = append(out, extractWindowsCommandArgCandidatesWithMode(decodedQuotes, true, mode, depth+1)...)
		}
	}

	tokens := tokenizeWindowsShellString(raw)
	for i := 0; i < len(tokens); i++ {
		tok := strings.TrimSpace(tokens[i])
		if tok == "" {
			continue
		}
		if isIndirect {
			mode |= windowsIndirectLauncherModeForToken(tok)
		}
		if isPowerShellEncodedCommandFlag(tok) && i+1 < len(tokens) {
			if decoded := decodePowerShellEncodedCommand(tokens[i+1]); decoded != "" {
				out = append(out, extractWindowsCommandArgCandidatesWithMode(decoded, true, mode, depth+1)...)
			}
			i++
			continue
		}
		if isIndirect {
			if tok[0] == '-' || tok[0] == '/' {
				if flagName, flagVal, hasColon := strings.Cut(tok, ":"); hasColon && flagVal != "" && !strings.ContainsAny(flagName[1:], `/\.`) {
					out = append(out, extractWindowsCommandArgCandidatesWithMode(flagVal, true, mode, depth+1)...)
				}
			}
			eqVal := extractWindowsFlagEqualsValue(tok)
			if eqVal != "" && eqVal != raw && eqVal != tok {
				out = append(out, extractWindowsCommandArgCandidatesWithMode(eqVal, true, mode, depth+1)...)
			}
			for _, attachedVal := range extractWindowsAttachedLauncherFlagValues(tok, mode) {
				if attachedVal != "" && attachedVal != eqVal && attachedVal != raw && attachedVal != tok {
					out = append(out, extractWindowsCommandArgCandidatesWithMode(attachedVal, true, mode, depth+1)...)
				}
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
					out = append(out, extractWindowsCommandArgCandidatesWithMode(variant, true, mode, depth+1)...)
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
	mode := windowsIndirectLauncherModes(launchRefs)
	var out []*permission.Desktop
	for i := 0; i < len(items); i++ {
		item := items[i]
		if isIndirect {
			mode |= windowsIndirectLauncherModeForToken(item)
		}
		if isPowerShellEncodedCommandFlag(item) && i+1 < len(items) {
			if decoded := decodePowerShellEncodedCommand(items[i+1]); decoded != "" {
				out = append(out, extractWindowsCommandArgCandidatesWithMode(decoded, true, mode, 0)...)
			}
			i++
			continue
		}
		out = append(out, extractWindowsCommandArgCandidatesWithMode(item, isIndirect, mode, 0)...)
	}
	return out
}
