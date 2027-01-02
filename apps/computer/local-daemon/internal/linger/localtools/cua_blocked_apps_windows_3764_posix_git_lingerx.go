package localtools

import (
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

// unwrapFindExecTransparentPrefix unwraps transparent POSIX command wrappers
// (such as `timeout 10 gofmt -l {}`) inside `find -exec`, failing closed if
// `{}` or `$` appears inside any stripped wrapper prefix or option.
func unwrapFindExecTransparentPrefix(subCmd []string) (effCmd []string, prefixUnsafe bool) {
	cur := subCmd
	for step := 0; step < 8 && len(cur) > 0; step++ {
		head := strings.TrimSpace(cur[0])
		if strings.Contains(head, "{}") || strings.ContainsRune(head, '$') {
			return cur, true
		}
		base := asciiLowerString(normalizeWindowsLauncherBase(head))
		if base == "env" {
			expanded, _, dyn := expandPosixEnvArgsWithBindings(cur[1:])
			if dyn || len(expanded) == 0 {
				return cur, true
			}
			prefixLen := len(cur) - len(expanded)
			for k := 0; k < prefixLen && k < len(cur); k++ {
				if strings.Contains(cur[k], "{}") || strings.ContainsRune(cur[k], '$') {
					return cur, true
				}
			}
			cur = expanded
			continue
		}
		if nextIdx, matched := skipPosixExternalWrapperPrefix(cur, 0); matched {
			for k := 0; k < nextIdx && k < len(cur); k++ {
				if strings.Contains(cur[k], "{}") || strings.ContainsRune(cur[k], '$') {
					return cur, true
				}
			}
			if nextIdx >= len(cur) {
				return cur, true
			}
			cur = cur[nextIdx:]
			continue
		}
		break
	}
	return cur, false
}

func isPosixGitCommand(exe string) bool {
	return normalizeWindowsLauncherBase(exe) == "git"
}

func isGitCommandExecConfigKey(keyLow string) (isAlias bool, isCredentialHelper bool, isExec bool) {
	switch {
	case strings.HasPrefix(keyLow, "alias."):
		return true, false, true
	case keyLow == "credential.helper" || (strings.HasPrefix(keyLow, "credential.") && strings.HasSuffix(keyLow, ".helper")):
		return false, true, true
	case keyLow == "core.pager",
		keyLow == "core.editor",
		keyLow == "core.sshcommand",
		keyLow == "core.fsmonitor",
		keyLow == "core.askpass",
		keyLow == "diff.external",
		keyLow == "sequence.editor",
		keyLow == "gpg.program",
		keyLow == "gpg.x509.program",
		keyLow == "gpg.openpgp.program",
		keyLow == "gpg.ssh.program",
		keyLow == "sendemail.sendmailcmd":
		return false, false, true
	case strings.HasPrefix(keyLow, "pager."),
		strings.HasPrefix(keyLow, "mergetool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "difftool.") && strings.HasSuffix(keyLow, ".cmd"),
		strings.HasPrefix(keyLow, "filter.") && (strings.HasSuffix(keyLow, ".clean") || strings.HasSuffix(keyLow, ".smudge") || strings.HasSuffix(keyLow, ".process")),
		strings.HasPrefix(keyLow, "diff.") && strings.HasSuffix(keyLow, ".textconv"):
		return false, false, true
	default:
		return false, false, false
	}
}

func inspectGitConfigAssignment(entry string, depth int, allowTailFallback bool) []*permission.Desktop {
	k, v, hasEq := strings.Cut(entry, "=")
	if !hasEq {
		return nil
	}
	keyLow := asciiLowerString(strings.TrimSpace(k))
	isAlias, isCredHelper, isExec := isGitCommandExecConfigKey(keyLow)
	if !isExec {
		return nil
	}
	val := strings.TrimSpace(v)
	if val == "" {
		return nil
	}
	if isAlias {
		if strings.HasPrefix(val, "!") {
			cmd := strings.TrimSpace(val[1:])
			if cmd == "" {
				return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("empty git shell alias execution")}
			}
			return analyzePosixEmbeddedCommand(cmd, depth, allowTailFallback)
		}
		if hasPosixDollarRef(val) {
			return []*permission.Desktop{windowsFailClosedBlockedAppDesktop("dynamic git alias config value")}
		}
		return nil
	}
	if isCredHelper {
		if strings.HasPrefix(val, "!") {
			return analyzePosixEmbeddedCommand(strings.TrimSpace(val[1:]), depth, allowTailFallback)
		}
		lowVal := asciiLowerString(val)
		switch lowVal {
		case "cache", "store", "osxkeychain", "manager", "manager-core", "wincred", "libsecret", "gnome-keyring":
			return nil
		}
		if strings.HasPrefix(lowVal, "cache ") || strings.HasPrefix(lowVal, "store ") {
			return nil
		}
		return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
	}
	if strings.HasPrefix(keyLow, "pager.") {
		lowVal := asciiLowerString(val)
		if lowVal == "true" || lowVal == "false" || lowVal == "0" || lowVal == "1" {
			return nil
		}
	}
	return analyzePosixEmbeddedCommand(val, depth, allowTailFallback)
}

// analyzePosixGitArgsWithFallback inspects `git -c <key>=<val>` and
// `--config-env=<key>=<env>` overrides for command-executing config keys
// (such as `alias.*=!cmd`, `core.pager`, `core.editor`, `diff.external`,
// `core.sshCommand`, `core.fsmonitor`, `credential.helper`) while keeping
// benign `git status` and `git -c color.ui=false status` zero-FP.
func analyzePosixGitArgsWithFallback(args []string, depth int, allowTailFallback bool) ([]*permission.Desktop, bool) {
	if depth > maxWindowsCommandInspectDepth {
		return nil, false
	}
	if len(args) == 1 && strings.ContainsAny(args[0], " \t") {
		segs := splitPosixShellSegments(args[0])
		if len(segs) == 1 && len(segs[0].argv) > 1 {
			args = segs[0].argv
		}
	}
	var out []*permission.Desktop
	subCmdIdx := -1
	for i := 0; i < len(args); i++ {
		tok := strings.TrimSpace(args[i])
		if tok == "" {
			continue
		}
		if tok == "--" {
			break
		}
		if !strings.HasPrefix(tok, "-") || tok == "-" {
			subCmdIdx = i
			break
		}
		switch {
		case tok == "-c":
			if i+1 < len(args) {
				i++
				out = append(out, inspectGitConfigAssignment(args[i], depth, allowTailFallback)...)
			}
		case strings.HasPrefix(tok, "-c") && len(tok) > 2:
			out = append(out, inspectGitConfigAssignment(tok[2:], depth, allowTailFallback)...)
		case tok == "--config-env":
			if i+1 < len(args) {
				i++
				k, _, _ := strings.Cut(args[i], "=")
				if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
					out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
				}
			}
		case strings.HasPrefix(tok, "--config-env="):
			val := strings.TrimPrefix(tok, "--config-env=")
			k, _, _ := strings.Cut(val, "=")
			if _, _, isExec := isGitCommandExecConfigKey(asciiLowerString(strings.TrimSpace(k))); isExec {
				out = append(out, windowsFailClosedBlockedAppDesktop("dynamic git --config-env command option"))
			}
		case tok == "-C" || tok == "--git-dir" || tok == "--work-tree" || tok == "--namespace" ||
			tok == "--super-prefix" || tok == "--exec-path" || tok == "--list-cmds":
			if i+1 < len(args) {
				i++
			}
		}
	}
	if subCmdIdx >= 0 && subCmdIdx+1 < len(args) {
		out = append(out, analyzePosixGitSubcommandArgs(asciiLowerString(strings.TrimSpace(args[subCmdIdx])), args[subCmdIdx+1:], depth, allowTailFallback)...)
	}
	return out, true
}
