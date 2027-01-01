package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func isWindowsSCLauncher(raw string) bool {
	return normalizeWindowsLauncherBase(raw) == "sc"
}

func isWindowsNetLauncher(raw string) bool {
	base := normalizeWindowsLauncherBase(raw)
	return base == "net" || base == "net1"
}

func isASCIIPositiveInt(s string) bool {
	if s == "" || s[0] < '1' || s[0] > '9' {
		return false
	}
	for i := 1; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func isReadOnlyWindowsSCQueryFilterArgs(rest []string) bool {
	sawService := false
	for i := 0; i < len(rest); i++ {
		arg := strings.TrimSpace(rest[i])
		if eq := strings.IndexByte(arg, '='); eq >= 0 {
			key := strings.ToLower(strings.TrimSpace(arg[:eq]))
			val := strings.TrimSpace(arg[eq+1:])
			switch key {
			case "type", "state", "bufsize", "ri", "group":
			default:
				return false
			}
			if val == "" {
				if i+1 >= len(rest) {
					return false
				}
				nextVal := strings.TrimSpace(rest[i+1])
				if nextVal == "" || strings.ContainsRune(nextVal, '=') {
					return false
				}
				i++
			}
			continue
		}
		if sawService {
			return false
		}
		sawService = true
	}
	return true
}

func isReadOnlyWindowsSCQueryArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	idx := 0
	if strings.HasPrefix(strings.TrimSpace(args[0]), `\\`) {
		srv := strings.TrimSpace(args[0])
		if len(srv) <= 2 || hasWindowsSchtasksUnsafeMeta(srv) {
			return false
		}
		idx = 1
	}
	if idx >= len(args) {
		return false
	}
	sub := strings.ToLower(strings.TrimSpace(args[idx]))
	if sub == "" || hasWindowsSchtasksUnsafeMeta(sub) {
		return false
	}
	rest := args[idx+1:]
	for _, rawArg := range rest {
		arg := strings.TrimSpace(rawArg)
		if arg == "" || hasWindowsSchtasksUnsafeMeta(arg) {
			return false
		}
	}
	switch sub {
	case "querylock":
		return len(rest) == 0
	case "query", "queryex":
		return isReadOnlyWindowsSCQueryFilterArgs(rest)
	case "qc", "qdescription", "qfailure", "qfailureflag", "qsidtype", "qprivs",
		"qtriggerinfo", "qpreferrednode", "qmanagedaccount", "qprotection",
		"getdisplayname", "getkeyname", "enumdepend", "sdshow":
		if len(rest) < 1 || len(rest) > 2 || strings.ContainsRune(rest[0], '=') {
			return false
		}
		if len(rest) == 2 {
			return isASCIIPositiveInt(strings.TrimSpace(rest[1]))
		}
		return true
	default:
		return false
	}
}

func isReadOnlyWindowsNetQueryArgs(args []string) bool {
	if len(args) == 0 {
		return false
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	if sub == "" || hasWindowsSchtasksUnsafeMeta(sub) {
		return false
	}
	rest := args[1:]
	for _, rawArg := range rest {
		arg := strings.TrimSpace(rawArg)
		if arg == "" || hasWindowsSchtasksUnsafeMeta(arg) {
			return false
		}
	}
	isHelpSwitch := func(low string) bool {
		return low == "/help" || low == "/?"
	}
	switch sub {
	case "user", "users", "localgroup", "group":
		positional := 0
		for _, rawArg := range rest {
			arg := strings.TrimSpace(rawArg)
			low := strings.ToLower(arg)
			if strings.HasPrefix(low, "/") || strings.HasPrefix(low, "-") {
				if low == "/domain" || isHelpSwitch(low) {
					continue
				}
				return false
			}
			if arg == "*" || strings.ContainsRune(arg, '=') {
				return false
			}
			positional++
			if positional > 1 {
				return false
			}
		}
		return true
	case "view":
		positional := 0
		for _, rawArg := range rest {
			arg := strings.TrimSpace(rawArg)
			low := strings.ToLower(arg)
			if strings.HasPrefix(low, "/") || strings.HasPrefix(low, "-") {
				if low == "/all" || low == "/cache" || low == "/domain" || strings.HasPrefix(low, "/domain:") || isHelpSwitch(low) {
					continue
				}
				return false
			}
			if !strings.HasPrefix(arg, `\\`) || len(arg) <= 2 {
				return false
			}
			positional++
			if positional > 1 {
				return false
			}
		}
		return true
	case "accounts":
		for _, rawArg := range rest {
			low := strings.ToLower(strings.TrimSpace(rawArg))
			if low == "/domain" || isHelpSwitch(low) {
				continue
			}
			return false
		}
		return true
	case "share":
		positional := 0
		for _, rawArg := range rest {
			arg := strings.TrimSpace(rawArg)
			low := strings.ToLower(arg)
			if strings.HasPrefix(low, "/") || strings.HasPrefix(low, "-") {
				if isHelpSwitch(low) {
					continue
				}
				return false
			}
			if strings.ContainsRune(arg, '=') {
				return false
			}
			positional++
			if positional > 1 {
				return false
			}
		}
		return true
	case "session", "sessions", "sess":
		positional := 0
		for _, rawArg := range rest {
			arg := strings.TrimSpace(rawArg)
			low := strings.ToLower(arg)
			if strings.HasPrefix(low, "/") || strings.HasPrefix(low, "-") {
				if low == "/list" || isHelpSwitch(low) {
					continue
				}
				return false
			}
			if !strings.HasPrefix(arg, `\\`) || len(arg) <= 2 {
				return false
			}
			positional++
			if positional > 1 {
				return false
			}
		}
		return true
	case "statistics", "stats", "config":
		if len(rest) == 0 {
			return true
		}
		if len(rest) == 1 {
			low := strings.ToLower(strings.TrimSpace(rest[0]))
			return low == "server" || low == "workstation" || isHelpSwitch(low)
		}
		return false
	case "help", "helpmsg":
		return len(rest) <= 1
	default:
		return false
	}
}

func matchCmdWrappedReadOnlyServiceQueryArgs(args []string) (string, bool) {
	idx := 0
	for idx < len(args) && isWindowsCmdWrapperSwitch(args[idx]) {
		idx++
	}
	if idx+2 >= len(args) || !strings.EqualFold(strings.TrimSpace(args[idx]), "/c") {
		return "", false
	}
	exeTok := strings.TrimSpace(args[idx+1])
	subArgs := args[idx+2:]
	if (isWindowsSCLauncher(exeTok) && isReadOnlyWindowsSCQueryArgs(subArgs)) ||
		(isWindowsNetLauncher(exeTok) && isReadOnlyWindowsNetQueryArgs(subArgs)) {
		return exeTok, true
	}
	return "", false
}

func parseReadOnlyWindowsServiceQueryCommand(raw string) ([]string, bool) {
	firstTok := scanFirstWindowsShellToken(strings.TrimSpace(raw))
	if !isWindowsSCLauncher(firstTok) && !isWindowsNetLauncher(firstTok) && !isWindowsCmdLauncher(firstTok) {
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
		if isWindowsSCLauncher(argv[0]) && isReadOnlyWindowsSCQueryArgs(argv[1:]) {
			return []string{argv[0]}, true
		}
		if isWindowsNetLauncher(argv[0]) && isReadOnlyWindowsNetQueryArgs(argv[1:]) {
			return []string{argv[0]}, true
		}
		if isWindowsCmdLauncher(argv[0]) {
			if exeTok, ok := matchCmdWrappedReadOnlyServiceQueryArgs(argv[1:]); ok {
				return []string{argv[0], exeTok}, true
			}
		}
	}
	return nil, false
}

func resolveReadOnlyWindowsServiceQueryPayloadCandidates(items []string, launchRefs []string) ([]*permission.Desktop, bool) {
	if len(items) == 0 || len(launchRefs) == 0 {
		return nil, false
	}
	sawSC := false
	sawNet := false
	sawCmd := false
	for _, ref := range launchRefs {
		switch {
		case isWindowsSCLauncher(ref):
			sawSC = true
		case isWindowsNetLauncher(ref):
			sawNet = true
		case isWindowsCmdLauncher(ref):
			sawCmd = true
		case isWindowsIndirectLauncher(ref):
			return nil, false
		}
	}
	kindCount := 0
	if sawSC {
		kindCount++
	}
	if sawNet {
		kindCount++
	}
	if sawCmd {
		kindCount++
	}
	if kindCount != 1 {
		return nil, false
	}
	if sawSC {
		if isReadOnlyWindowsSCQueryArgs(items) {
			return nil, true
		}
		if len(items) == 1 {
			if argv, ok := splitWindowsCommandArgvStrict(items[0]); ok {
				if isReadOnlyWindowsSCQueryArgs(argv) {
					return nil, true
				}
				if len(argv) >= 2 && isWindowsSCLauncher(argv[0]) && isReadOnlyWindowsSCQueryArgs(argv[1:]) {
					return windowsDesktopCandidatesFromResolvedPath(argv[0], true), true
				}
			}
		}
		return nil, false
	}
	if sawNet {
		if isReadOnlyWindowsNetQueryArgs(items) {
			return nil, true
		}
		if len(items) == 1 {
			if argv, ok := splitWindowsCommandArgvStrict(items[0]); ok {
				if isReadOnlyWindowsNetQueryArgs(argv) {
					return nil, true
				}
				if len(argv) >= 2 && isWindowsNetLauncher(argv[0]) && isReadOnlyWindowsNetQueryArgs(argv[1:]) {
					return windowsDesktopCandidatesFromResolvedPath(argv[0], true), true
				}
			}
		}
		return nil, false
	}
	if exeTok, ok := matchCmdWrappedReadOnlyServiceQueryArgs(items); ok {
		return windowsDesktopCandidatesFromResolvedPath(exeTok, true), true
	}
	if len(items) == 1 {
		if argv, ok := splitWindowsCommandArgvStrict(items[0]); ok {
			if exeTok, ok := matchCmdWrappedReadOnlyServiceQueryArgs(argv); ok {
				return windowsDesktopCandidatesFromResolvedPath(exeTok, true), true
			}
		}
	}
	return nil, false
}
