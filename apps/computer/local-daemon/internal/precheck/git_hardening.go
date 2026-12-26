package precheck

import "os"

func hardenedGitGlobalPrefixArgs() []string {
	return []string{
		"--no-pager",
		"--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "diff.external=",
		"-c", "core.pager=cat",
		"-c", "core.hooksPath=" + os.DevNull,
		"-c", "core.sshCommand=false",
		"-c", "credential.helper=",
		"-c", "protocol.ext.allow=never",
	}
}

// hardenGitArgs prepends safe global Git overrides to prevent untrusted
// repository-local .git/config entries (core.fsmonitor, diff.external, hooks,
// pagers, ext protocol) from executing arbitrary commands, and disables
// external diff and textconv drivers on diff-producing subcommands.
func hardenGitArgs(args []string) []string {
	prefix := hardenedGitGlobalPrefixArgs()
	subIdx := findValidatedGitSubcommandIndex(args)
	injectDiffGuards := subIdx >= 0 && isDiffCapableGitSubcommand(args[subIdx])

	extra := 0
	if injectDiffGuards {
		extra = 2
	}
	out := make([]string, 0, len(prefix)+len(args)+extra)
	out = append(out, prefix...)
	if !injectDiffGuards {
		out = append(out, args...)
		return out
	}
	out = append(out, args[:subIdx+1]...)
	out = append(out, "--no-ext-diff", "--no-textconv")
	out = append(out, args[subIdx+1:]...)
	return out
}

func findValidatedGitSubcommandIndex(args []string) int {
	for i := 0; i < len(args); {
		arg := args[i]
		if arg == "--no-pager" || arg == "--literal-pathspecs" {
			i++
			continue
		}
		if arg == "-C" {
			i += 2
			continue
		}
		return i
	}
	return -1
}

func isDiffCapableGitSubcommand(subcmd string) bool {
	switch subcmd {
	case "diff", "log", "show":
		return true
	default:
		return false
	}
}
