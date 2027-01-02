package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

type posixPrefixStripResult struct {
	argv        []string
	flags       []uint8
	envBindings []posixEnvBinding
	extraCands  []*permission.Desktop
}

func stripPosixEnvAndPrefixes(argv []string) []string {
	res := stripPosixEnvAndPrefixesDetailed(argv, nil, 0, false, false)
	return res.argv
}

func skipPosixControlPrefixKeyword(argv []string, idx int, low string) (nextIdx int, matched bool, stopAll bool) {
	switch low {
	case "!", "if", "then", "elif", "else", "fi", "while", "until", "do", "done":
		return idx + 1, true, false
	case "coproc":
		idx++
		if idx+1 < len(argv) && isValidPosixVarName(strings.TrimSpace(argv[idx])) {
			nxt := strings.TrimSpace(argv[idx+1])
			if nxt == "{" || nxt == "(" || strings.HasPrefix(nxt, "{") || strings.HasPrefix(nxt, "(") {
				idx++
			}
		}
		if idx < len(argv) && (strings.TrimSpace(argv[idx]) == "{" || strings.TrimSpace(argv[idx]) == "(") {
			idx++
		}
		return idx, true, false
	case "for", "select":
		for j := idx + 1; j < len(argv)-1; j++ {
			if strings.EqualFold(strings.TrimSpace(argv[j]), "do") {
				return j + 1, true, false
			}
		}
		return idx, true, true
	case "command":
		idx++
		for idx < len(argv) {
			t := strings.TrimSpace(argv[idx])
			if t == "--" {
				idx++
				break
			}
			if t == "-p" || t == "-v" || t == "-V" {
				idx++
				continue
			}
			break
		}
		return idx, true, false
	case "exec":
		return skipPosixExecPrefix(argv, idx), true, false
	case "builtin":
		idx++
		if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
			idx++
		}
		return idx, true, false
	default:
		return idx, false, false
	}
}

// stripPosixEnvAndPrefixesDetailed unwraps leading redirections, inline
// `VAR=VAL` assignments, `env` (including `-S`), shell control prefixes, and
// transparent POSIX wrappers (`timeout`, `nice`, `nohup`, `strace`, `ltrace`,
// `rlwrap`, `fakeroot`, `unshare`, `nsenter`, `doas`, `pkexec`, `chroot`, etc.)
// while collecting every stripped `VAR=VAL` binding and wrapper extra-execution
// candidate so chained wrappers can never silently drop env injections.
func stripPosixEnvAndPrefixesDetailed(argv []string, flags []uint8, depth int, allowTailFallback, inspectExtras bool) posixPrefixStripResult {
	var res posixPrefixStripResult
	idx := 0
	for idx < len(argv) {
		tok := strings.TrimSpace(argv[idx])
		if tok == "" {
			idx++
			continue
		}
		if !isPosixRedirTokenQuoted(flags, idx) {
			if consumesNext, _, isRedir, _ := matchPosixRedirToken(tok); isRedir {
				idx++
				if consumesNext && idx < len(argv) {
					idx++
				}
				continue
			}
		}
		if isPosixEnvAssignment(tok) {
			if inspectExtras {
				if name, val, ok := extractPosixAssignmentBinding(argv[idx]); ok {
					res.envBindings = append(res.envBindings, posixEnvBinding{name: name, val: val})
				}
			}
			idx++
			continue
		}
		low := asciiLowerString(tok)
		base := normalizeWindowsLauncherBase(tok)
		if base == "env" {
			expanded, envPairs, dyn := expandPosixEnvArgsWithBindings(argv[idx+1:])
			if inspectExtras && len(envPairs) > 0 {
				res.envBindings = append(res.envBindings, envPairs...)
			}
			if dyn {
				res.argv = append([]string{"$env_split_dynamic"}, expanded...)
				if inspectExtras {
					res.extraCands = append(res.extraCands, windowsFailClosedBlockedAppDesktop("dynamic POSIX env -S command expansion"))
				}
				return res
			}
			if len(flags) == len(argv) && len(expanded) <= len(argv[idx+1:]) && !hasEnvSplitStringFlag(argv[idx+1:]) {
				flags = flags[len(flags)-len(expanded):]
			} else {
				flags = nil
			}
			argv = expanded
			idx = 0
			continue
		}
		if base == "nohup" {
			idx++
			if idx < len(argv) && strings.TrimSpace(argv[idx]) == "--" {
				idx++
			}
			continue
		}
		if nextIdx, matched, stopAll := skipPosixControlPrefixKeyword(argv, idx, low); matched {
			if stopAll {
				return res
			}
			idx = nextIdx
			continue
		}
		if nextIdx, wrapEnv, wrapCands, matched := parsePosix3562WrapperPrefix(argv, idx, depth, allowTailFallback, inspectExtras); matched {
			if inspectExtras {
				if len(wrapEnv) > 0 {
					res.envBindings = append(res.envBindings, wrapEnv...)
				}
				if len(wrapCands) > 0 {
					res.extraCands = append(res.extraCands, wrapCands...)
				}
			}
			idx = nextIdx
			continue
		}
		if nextIdx, matched := skipPosixExternalWrapperPrefix(argv, idx); matched {
			idx = nextIdx
			continue
		}
		break
	}
	if idx >= len(argv) {
		return res
	}
	res.argv = argv[idx:]
	if idx < len(flags) {
		res.flags = flags[idx:]
	}
	return res
}

func hasEnvSplitStringFlag(args []string) bool {
	for _, a := range args {
		t := strings.TrimSpace(a)
		if t == "--" {
			return false
		}
		if t == "-S" || strings.HasPrefix(t, "-S") || strings.HasPrefix(t, "--split-string") {
			return true
		}
	}
	return false
}
