package reminder

import "strings"

func isGitLongFlagPrefix(fullFlag, candidate string, minLen int) bool {
	return len(candidate) >= minLen && strings.HasPrefix(fullFlag, candidate)
}

func isGitPathValueFlag(name string) bool {
	switch name {
	case "--relative", "--skip-to", "--rotate-to", "--prefix", "--git-path", "--path":
		return true
	default:
		return false
	}
}

func isGitSeparatePathValueFlag(name string) bool {
	switch name {
	case "--skip-to", "--rotate-to", "--prefix", "--git-path", "--path":
		return true
	default:
		return false
	}
}

// extractGitLineRangeFlag inspects a short-option token on `log` or `show` for
// `-L` (standalone or bundled after `-q`, the only boolean short option in
// Git's log/show parse_options pass). Requiring every prefix char to be `q`
// ensures invalid bundles like `-kL` or `-pL` never skip a following banned
// flag while `-qL` and `-qL1,1:.env` are still intercepted.
func extractGitLineRangeFlag(arg string) (found, needsNextArg bool, inlineSpec string) {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return false, false, ""
	}
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		if ch == 'L' {
			if i == len(arg)-1 {
				return true, true, ""
			}
			return true, false, arg[i+1:]
		}
		if ch != 'q' {
			return false, false, ""
		}
	}
	return false, false, ""
}

func isGitLineRangeNextArgFlag(subcommand, arg string) bool {
	if subcommand != "log" && subcommand != "show" {
		return false
	}
	_, needsNext, _ := extractGitLineRangeFlag(arg)
	return needsNext
}

// hasTrailingBundledShortFlag reports whether a single-dash short option token
// consists solely of verified boolean prefix bytes in allowedPrefixFlags
// followed by a final mandatory-value short flag byte in targetFlags. Requiring
// every prefix byte to be in allowedPrefixFlags prevents unrecognized short
// bundles (such as `-kS` or `-pn`) from falsely skipping a subsequent flag.
func hasTrailingBundledShortFlag(arg, targetFlags, allowedPrefixFlags string) bool {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return false
	}
	last := arg[len(arg)-1]
	if strings.IndexByte(targetFlags, last) < 0 {
		return false
	}
	for i := 1; i < len(arg)-1; i++ {
		if strings.IndexByte(allowedPrefixFlags, arg[i]) < 0 {
			return false
		}
	}
	return true
}

// stripLeadingShortFlagChar trims one or more leading prefix bytes from a
// single-dash short option cluster and returns the remaining cluster. It
// returns false if arg is not a short cluster or consists solely of prefix.
func stripLeadingShortFlagChar(arg string, prefix byte) (string, bool) {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return "", false
	}
	i := 1
	for i < len(arg) && arg[i] == prefix {
		i++
	}
	if i >= len(arg) {
		return "", false
	}
	return "-" + arg[i:], true
}

// parseGitGrepEqLongFlag classifies a `--flag=value` option name for `git grep`
// against the verified allowlist of value-accepting long flags, failing closed
// on unrecognized option names.
func parseGitGrepEqLongFlag(name string) (setsPattern, recognized bool) {
	if !strings.HasPrefix(name, "--") {
		return false, false
	}
	if isGitLongFlagPrefix("--regexp", name, 5) {
		return true, true
	}
	if name == "--color" {
		return false, true
	}
	for _, opt := range []struct {
		full   string
		minLen int
	}{
		{"--after-context", 4},
		{"--before-context", 4},
		{"--context", 5},
		{"--max-count", 7},
		{"--max-depth", 7},
		{"--threads", 4},
		{"--parent-basename", 4},
	} {
		if isGitLongFlagPrefix(opt.full, name, opt.minLen) {
			return false, true
		}
	}
	return false, false
}

// parseGitGrepOption classifies a bare (non-`=`) option token for `git grep`,
// returning whether it supplies a pattern, whether it consumes the next argv
// token as a value, and whether it is a recognized option. Digit bytes
// (`-NUM` context shortcuts) are included in the boolean short-prefix set so
// bundled clusters such as `-0eSECRET` and `-n0eSECRET` never desynchronize
// positional pattern tracking; unrecognized short clusters, bare `-`, and
// unrecognized bare long options return recognized=false so callers fail closed.
func parseGitGrepOption(arg string) (setsPattern, needsNextArg, recognized bool) {
	if strings.HasPrefix(arg, "--") {
		if isGitLongFlagPrefix("--regexp", arg, 5) {
			return true, true, true
		}
		for _, opt := range []struct {
			full   string
			minLen int
		}{
			{"--after-context", 4},
			{"--before-context", 4},
			{"--context", 5},
			{"--max-count", 7},
			{"--max-depth", 7},
			{"--threads", 4},
			{"--parent-basename", 4},
		} {
			if isGitLongFlagPrefix(opt.full, arg, opt.minLen) {
				return false, true, true
			}
		}
		if isVerifiedZeroArgBoolGitLongFlag("grep", arg) {
			return false, false, true
		}
		return false, false, false
	}
	if len(arg) < 2 || arg[0] != '-' {
		return false, false, false
	}
	const grepBoolShortPrefixes = "0123456789achilnopqrvwzEFGHILPW"
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		switch ch {
		case 'e':
			return true, i == len(arg)-1, true
		case 'A', 'B', 'C', 'm':
			if i == len(arg)-1 {
				return false, true, true
			}
			// Attached argument consumes the rest of this token and never
			// consumes the next argv slot; require ASCII digits so malformed
			// clusters such as `-A2eSECRET` fail closed.
			return false, false, isAllASCIIDigits(arg[i+1:])
		default:
			if strings.IndexByte(grepBoolShortPrefixes, ch) < 0 {
				return false, false, false
			}
		}
	}
	return false, false, true
}

// gitGrepPrePathspecOperands extracts the `<rev>...` operands from `git grep`
// arguments before the pathspec `--` separator. In Git's `grep` grammar, a
// `--` appearing before any pattern only ends options rather than starting
// pathspecs; operands after that pattern remain revision/object candidates
// until a subsequent `--`.
func gitGrepPrePathspecOperands(subArgs []string) (operands []string, hasPathspecSep bool) {
	afterOptions := false
	expectPathVal := false
	expectNonPathVal := false
	expectPatternVal := false
	hasPattern := false

	for _, arg := range subArgs {
		if expectPathVal {
			expectPathVal = false
			if !strings.HasPrefix(arg, "-") {
				continue
			}
		}
		if expectPatternVal {
			expectPatternVal = false
			if !strings.HasPrefix(arg, "--") {
				continue
			}
		}
		if expectNonPathVal {
			expectNonPathVal = false
			if !strings.HasPrefix(arg, "-") {
				continue
			}
		}
		if !afterOptions {
			if arg == "--" {
				if hasPattern {
					return operands, true
				}
				afterOptions = true
				continue
			}
			if arg == "--end-of-options" {
				afterOptions = true
				continue
			}
			if strings.HasPrefix(arg, "-") {
				if strings.HasPrefix(arg, "--") {
					if name, _, hasEq := strings.Cut(arg, "="); hasEq {
						if setsPattern, recognized := parseGitGrepEqLongFlag(name); !recognized || setsPattern {
							hasPattern = true
						}
						continue
					}
				}
				if isGitSeparatePathValueFlag(arg) {
					expectPathVal = true
					continue
				}
				setsPattern, needsNext, recognized := parseGitGrepOption(arg)
				if !recognized {
					// Fail closed if called directly on unvalidated args so an
					// unrecognized option can never swallow a following operand
					// as the search pattern.
					hasPattern = true
					continue
				}
				if setsPattern {
					hasPattern = true
				}
				if needsNext {
					if setsPattern && !strings.HasPrefix(arg, "--") {
						expectPatternVal = true
					} else {
						expectNonPathVal = true
					}
				}
				continue
			}
		} else if hasPattern && arg == "--" {
			return operands, true
		}

		if !hasPattern {
			hasPattern = true
			continue
		}
		operands = append(operands, arg)
	}
	return operands, false
}

// isGitDiffNonPathLongValueFlag lists diff_opt_parse long options that
// unconditionally consume the next argv token as a non-path value. Optional or
// `=`-only flags (--abbrev, --find-renames, --find-copies, --stat, --unified)
// and object-resolving options (--find-object) are intentionally excluded so a
// following pathspec or object spec can never skip confinement.
func isGitDiffNonPathLongValueFlag(arg string) bool {
	switch arg {
	case "--diff-filter",
		"--diff-algorithm", "--ws-error-highlight", "--inter-hunk-context",
		"--src-prefix", "--dst-prefix", "--line-prefix",
		"--ignore-matching-lines", "--anchored", "--word-diff-regex",
		"--stat-width", "--stat-name-width", "--stat-count", "--stat-graph-width",
		"--output-indicator-new", "--output-indicator-old", "--output-indicator-context",
		"--color-moved-ws", "--max-depth":
		return true
	default:
		return false
	}
}

// isGitRevCommonNonPathLongValueFlag lists setup_revisions long options shared
// by log, show, rev-list, shortlog, and blame that unconditionally consume the
// next argv token as a non-path value. `--committer` is excluded here because
// shortlog defines `--committer` as a zero-argument boolean flag.
func isGitRevCommonNonPathLongValueFlag(arg string) bool {
	switch arg {
	case "--grep", "--grep-reflog",
		"--author",
		"--since", "--until", "--after", "--before", "--since-as-filter",
		"--max-count", "--skip", "--max-age", "--min-age",
		"--date", "--encoding",
		"--glob", "--exclude", "--exclude-hidden":
		return true
	default:
		return false
	}
}

// isGitSubcommandNonPathValueFlag reports whether arg unconditionally requires
// and consumes the next argv token as a non-path value in subcommand (including
// bundled short flags and unique long-option prefixes accepted by Git's
// parse_options). Optional-argument (`[=<val>]`) and `=`-only options are never
// included here so a following operand or banned option can never be skipped.
func isGitSubcommandNonPathValueFlag(subcommand, arg string) bool {
	switch subcommand {
	case "log", "show":
		if isGitRevCommonNonPathLongValueFlag(arg) || isGitDiffNonPathLongValueFlag(arg) ||
			arg == "--committer" || arg == "--decorate-refs" || arg == "--decorate-refs-exclude" || arg == "-n" {
			return true
		}
		// Git's log/show parse_options pass strips only leading `-q` flags before
		// forwarding the remainder of the cluster to setup_revisions/diff_opt_parse.
		// Requiring `q` strictly as a leading prefix handles `-qI`, `-qwI`, and
		// `-qn` without falsely matching invalid bundles such as `-wqI`.
		if rest, ok := stripLeadingShortFlagChar(arg, 'q'); ok {
			if rest == "-n" || hasTrailingBundledShortFlag(rest, "SGIl", "abpsuwzDRW") {
				return true
			}
		}
		return false
	case "rev-list":
		if isGitRevCommonNonPathLongValueFlag(arg) || isGitDiffNonPathLongValueFlag(arg) || arg == "--committer" || arg == "-n" {
			return true
		}
		return hasTrailingBundledShortFlag(arg, "SGIl", "abpsuwzDRW")
	case "shortlog":
		// In shortlog, `-n` (--numbered) and `--committer` are boolean flags,
		// while `--group` (down to `--g`) and bundled `-S`/`-G`/`-I`/`-l`
		// consume the next argv token.
		if isGitRevCommonNonPathLongValueFlag(arg) || isGitDiffNonPathLongValueFlag(arg) ||
			isGitLongFlagPrefix("--group", arg, 3) {
			return true
		}
		return hasTrailingBundledShortFlag(arg, "SGIl", "abcenpsuwzDRW")
	case "diff":
		if isGitRevCommonNonPathLongValueFlag(arg) || isGitDiffNonPathLongValueFlag(arg) ||
			arg == "--committer" || arg == "-n" {
			return true
		}
		return hasTrailingBundledShortFlag(arg, "SGIl", "abpsuwzDRW")
	case "blame":
		if isGitRevCommonNonPathLongValueFlag(arg) || isGitDiffNonPathLongValueFlag(arg) ||
			arg == "--committer" || arg == "--ignore-rev" ||
			isGitLongFlagPrefix("--diff-algorithm", arg, 3) {
			return true
		}
		return hasTrailingBundledShortFlag(arg, "L", "bceflnpstw") ||
			hasTrailingBundledShortFlag(arg, "GI", "abceflnpstuwzDRW")
	case "ls-files":
		if arg == "--exclude" || isGitLongFlagPrefix("--format", arg, 4) {
			return true
		}
		return hasTrailingBundledShortFlag(arg, "x", "cdfikmostuvz")
	case "describe":
		return isGitLongFlagPrefix("--match", arg, 3) ||
			isGitLongFlagPrefix("--candidates", arg, 4) ||
			isGitLongFlagPrefix("--exclude", arg, 5)
	case "grep":
		_, needsNext, _ := parseGitGrepOption(arg)
		return needsNext
	default:
		return false
	}
}

func isGitLogNonPathValueFlag(arg string) bool {
	return isGitSubcommandNonPathValueFlag("log", arg)
}

func isGitShortFlagClusterInSet(arg, allowedChars string) bool {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return false
	}
	for i := 1; i < len(arg); i++ {
		if strings.IndexByte(allowedChars, arg[i]) < 0 {
			return false
		}
	}
	return true
}

func isGitOptionalSimilarityScore(suffix string) bool {
	if suffix == "" {
		return true
	}
	trimmed := strings.TrimSuffix(suffix, "%")
	return trimmed != "" && isAllASCIIDigits(trimmed)
}

func isGitDiffZeroArgBoolLongFlag(flag string) bool {
	switch flag {
	case "--patch", "--no-patch", "--raw",
		"--patch-with-raw", "--patch-with-stat", "--numstat", "--shortstat", "--stat",
		"--compact-summary", "--summary", "--name-only", "--name-status", "--check",
		"--dirstat", "--cumulative", "--dirstat-by-file", "--binary", "--full-index",
		"--color", "--no-color", "--no-prefix", "--default-prefix", "--no-renames",
		"--rename-empty", "--no-rename-empty", "--irreversible-delete",
		"--find-renames", "--find-copies", "--find-copies-harder", "--no-find-copies-harder",
		"--break-rewrites", "--minimal", "--patience", "--histogram",
		"--indent-heuristic", "--no-indent-heuristic",
		"--ignore-all-space", "--ignore-space-change", "--ignore-space-at-eol",
		"--ignore-cr-at-eol", "--ignore-blank-lines",
		"--function-context", "--no-function-context",
		"--word-diff", "--color-words", "--color-moved", "--no-color-moved", "--no-color-moved-ws",
		"--relative", "--no-relative", "--text", "--no-text",
		"--exit-code", "--no-exit-code", "--quiet", "--no-quiet",
		"--no-ext-diff", "--no-textconv", "--pickaxe-all", "--pickaxe-regex",
		"--no-abbrev", "--abbrev", "--ita-invisible-in-index", "--ita-visible-in-index",
		"--unified":
		return true
	default:
		return false
	}
}

func isGitLogShowZeroArgBoolLongFlag(flag string) bool {
	if isGitDiffZeroArgBoolLongFlag(flag) {
		return true
	}
	switch flag {
	case "--oneline", "--abbrev-commit", "--no-abbrev-commit", "--graph",
		"--decorate", "--no-decorate", "--clear-decorations", "--source", "--no-source",
		"--parents", "--children", "--left-right", "--left-only", "--right-only",
		"--cherry", "--cherry-mark", "--cherry-pick", "--boundary", "--ancestry-path",
		"--simplify-by-decoration", "--simplify-merges", "--full-history",
		"--dense", "--sparse", "--first-parent", "--merges", "--no-merges",
		"--reverse", "--topo-order", "--date-order", "--author-date-order",
		"--all-match", "--invert-grep", "--regexp-ignore-case", "--basic-regexp",
		"--extended-regexp", "--fixed-strings", "--perl-regexp",
		"--do-walk", "--no-walk", "--no-notes", "--no-min-parents", "--no-max-parents",
		"--exclude-first-parent-only", "--show-linear-break",
		"--no-mailmap", "--no-use-mailmap", "--pretty":
		return true
	default:
		return false
	}
}

// isVerifiedZeroArgBoolGitFlag enforces a strict per-subcommand positive
// allowlist of exact flags (never abbreviated prefixes) verified against Git
// 2.54.0 to never consume the following `--` argv token. Any unknown, future,
// abbreviated, or value-taking bare flag directly before `--` fails closed.
func isVerifiedZeroArgBoolGitFlag(subcommand, flag string) bool {
	if !strings.HasPrefix(flag, "-") || strings.ContainsRune(flag, '=') || flag == "--" {
		return false
	}
	if !strings.HasPrefix(flag, "--") {
		return isVerifiedZeroArgBoolGitShortFlag(subcommand, flag)
	}
	return isVerifiedZeroArgBoolGitLongFlag(subcommand, flag)
}

func isVerifiedZeroArgBoolGitLongFlag(subcommand, flag string) bool {
	if !strings.HasPrefix(flag, "--") || strings.ContainsRune(flag, '=') || flag == "--" {
		return false
	}
	switch subcommand {
	case "status":
		switch flag {
		case "--short", "--branch", "--show-stash", "--ahead-behind", "--porcelain", "--long", "--null",
			"--untracked-files", "--ignored", "--column", "--renames", "--no-renames",
			"--no-short", "--no-branch", "--no-show-stash", "--no-ahead-behind",
			"--no-porcelain", "--no-long", "--no-null", "--no-untracked-files", "--no-ignored", "--no-column":
			return true
		}
	case "diff":
		return isGitDiffZeroArgBoolLongFlag(flag) || flag == "--cached" || flag == "--staged" || flag == "--follow" || flag == "--no-follow"
	case "show":
		return isGitLogShowZeroArgBoolLongFlag(flag)
	case "log":
		if isGitLogShowZeroArgBoolLongFlag(flag) {
			return true
		}
		switch flag {
		case "--all", "--branches", "--tags", "--remotes", "--follow", "--no-follow":
			return true
		}
	case "rev-list":
		switch flag {
		case "--count", "--reverse", "--all", "--branches", "--tags", "--remotes",
			"--first-parent", "--merges", "--no-merges", "--ancestry-path",
			"--left-right", "--left-only", "--right-only", "--cherry-pick", "--cherry-mark", "--cherry",
			"--boundary", "--parents", "--children", "--timestamp", "--header",
			"--oneline", "--abbrev-commit", "--no-abbrev-commit",
			"--regexp-ignore-case", "--fixed-strings", "--basic-regexp", "--extended-regexp", "--perl-regexp",
			"--invert-grep", "--all-match", "--do-walk", "--no-walk",
			"--topo-order", "--date-order", "--author-date-order",
			"--quiet", "--no-min-parents", "--no-max-parents",
			"--sparse", "--dense", "--full-history", "--simplify-merges", "--simplify-by-decoration",
			"--remove-empty", "--pretty", "--abbrev", "--no-abbrev",
			"--no-patch", "--patch", "--raw", "--stat", "--numstat", "--shortstat",
			"--name-only", "--name-status", "--object-names", "--no-object-names",
			"--disk-usage", "--unpacked":
			return true
		}
	case "shortlog":
		switch flag {
		case "--summary", "--no-summary", "--numbered", "--no-numbered",
			"--email", "--no-email", "--committer", "--no-committer", "--no-group",
			"--merges", "--no-merges", "--first-parent", "--all", "--branches", "--tags", "--remotes",
			"--reverse", "--topo-order", "--date-order", "--author-date-order",
			"--regexp-ignore-case", "--fixed-strings", "--basic-regexp", "--extended-regexp", "--perl-regexp",
			"--invert-grep", "--all-match", "--left-only", "--right-only", "--cherry-pick",
			"--boundary", "--ancestry-path", "--no-min-parents", "--no-max-parents":
			return true
		}
	case "ls-files":
		switch flag {
		case "--cached", "--no-cached", "--deleted", "--no-deleted", "--modified", "--no-modified",
			"--others", "--no-others", "--ignored", "--no-ignored", "--stage", "--no-stage",
			"--killed", "--no-killed", "--directory", "--no-directory", "--eol", "--no-eol",
			"--empty-directory", "--no-empty-directory", "--unmerged", "--no-unmerged",
			"--resolve-undo", "--no-resolve-undo", "--exclude-standard", "--full-name",
			"--error-unmatch", "--no-error-unmatch", "--abbrev", "--no-abbrev",
			"--debug", "--no-debug", "--deduplicate", "--no-deduplicate", "--sparse", "--no-sparse":
			return true
		}
	case "ls-tree":
		switch flag {
		case "--long", "--name-only", "--name-status", "--full-name", "--no-full-name",
			"--full-tree", "--no-full-tree", "--abbrev", "--no-abbrev":
			return true
		}
	case "grep":
		switch flag {
		case "--cached", "--no-cached", "--index", "--exclude-standard",
			"--invert-match", "--no-invert-match", "--ignore-case", "--no-ignore-case",
			"--word-regexp", "--no-word-regexp", "--text", "--no-text", "--no-textconv",
			"--recursive", "--no-recursive", "--extended-regexp", "--no-extended-regexp",
			"--basic-regexp", "--no-basic-regexp", "--fixed-strings", "--no-fixed-strings",
			"--perl-regexp", "--no-perl-regexp", "--line-number", "--no-line-number",
			"--column", "--no-column", "--full-name", "--no-full-name",
			"--files-with-matches", "--no-files-with-matches", "--name-only", "--no-name-only",
			"--files-without-match", "--no-files-without-match", "--only-matching", "--no-only-matching",
			"--count", "--no-count", "--color", "--no-color", "--break", "--no-break",
			"--heading", "--no-heading", "--show-function", "--no-show-function",
			"--function-context", "--no-function-context", "--and", "--or",
			"--no-context", "--no-threads", "--no-max-count",
			"--quiet", "--no-quiet", "--all-match", "--no-all-match", "--null", "--no-null":
			return true
		}
	case "blame":
		switch flag {
		case "--incremental", "--no-incremental", "--root", "--no-root",
			"--show-stats", "--no-show-stats", "--progress", "--no-progress",
			"--score-debug", "--no-score-debug", "--show-name", "--no-show-name",
			"--show-number", "--no-show-number", "--porcelain", "--no-porcelain",
			"--line-porcelain", "--no-line-porcelain", "--show-email", "--no-show-email",
			"--color-lines", "--no-color-lines", "--color-by-age", "--no-color-by-age",
			"--abbrev", "--no-abbrev", "--first-parent", "--no-merges", "--merges",
			"--no-textconv", "--no-mailmap", "--no-use-mailmap":
			return true
		}
	case "show-ref":
		switch flag {
		case "--tags", "--no-tags", "--branches", "--no-branches", "--exists", "--no-exists",
			"--verify", "--no-verify", "--head", "--no-head", "--dereference", "--no-dereference",
			"--hash", "--no-hash", "--abbrev", "--no-abbrev", "--quiet", "--no-quiet":
			return true
		}
	case "merge-base":
		switch flag {
		case "--all", "--no-all", "--octopus", "--independent", "--is-ancestor", "--fork-point":
			return true
		}
	case "describe":
		// `--contains` is intentionally omitted because git describe forwards
		// remaining arguments to `git name-rev` after stripping `--`.
		switch flag {
		case "--all", "--no-all", "--tags", "--no-tags", "--long", "--no-long",
			"--first-parent", "--no-first-parent", "--abbrev", "--no-abbrev",
			"--exact-match", "--no-exact-match", "--always", "--no-always",
			"--debug", "--no-debug":
			return true
		}
	case "cat-file":
		switch flag {
		case "--no-mailmap", "--no-use-mailmap", "--no-buffer", "--no-follow-symlinks", "--no-unordered":
			return true
		}
	case "rev-parse":
		switch flag {
		case "--verify", "--short", "--abbrev-ref", "--symbolic", "--symbolic-full-name",
			"--show-toplevel", "--show-prefix", "--show-cdup",
			"--is-inside-work-tree", "--is-inside-git-dir", "--is-bare-repository",
			"--git-common-dir", "--quiet", "--revs-only", "--no-revs", "--flags", "--no-flags",
			"--all", "--branches", "--tags", "--remotes":
			return true
		}
	}
	return false
}

func isVerifiedZeroArgBoolGitShortFlag(subcommand, flag string) bool {
	if len(flag) < 2 || flag[0] != '-' || strings.HasPrefix(flag, "--") {
		return false
	}
	body := flag[1:]
	switch subcommand {
	case "status":
		if isGitShortFlagClusterInSet(flag, "sbz") {
			return true
		}
		if flag == "-u" || flag == "-uno" || flag == "-unormal" || flag == "-uall" {
			return true
		}
		return body[0] == 'M' && isGitOptionalSimilarityScore(body[1:])
	case "diff":
		if isGitShortFlagClusterInSet(flag, "puszRawbWqcmrtD") {
			return true
		}
		if body[0] == 'U' && len(body) > 1 && isAllASCIIDigits(body[1:]) {
			return true
		}
		return (body[0] == 'M' || body[0] == 'C' || body[0] == 'B') && isGitOptionalSimilarityScore(body[1:])
	case "log", "show":
		if isAllASCIIDigits(body) || isGitShortFlagClusterInSet(flag, "puszqmcrtwbaRWiEFPD") {
			return true
		}
		if (body[0] == 'n' || body[0] == 'U') && len(body) > 1 && isAllASCIIDigits(body[1:]) {
			return true
		}
		return (body[0] == 'M' || body[0] == 'C' || body[0] == 'B') && isGitOptionalSimilarityScore(body[1:])
	case "rev-list":
		if isAllASCIIDigits(body) || isGitShortFlagClusterInSet(flag, "iFEPzqmcpus") {
			return true
		}
		return body[0] == 'n' && len(body) > 1 && isAllASCIIDigits(body[1:])
	case "shortlog":
		if isAllASCIIDigits(body) {
			return true
		}
		for i := 0; i < len(body); i++ {
			switch body[i] {
			case 's', 'n', 'e', 'c', 'i', 'F', 'E', 'P':
				continue
			case 'w':
				return isValidGitShortlogWidthSpec(body[i+1:])
			default:
				return false
			}
		}
		return true
	case "ls-files":
		return isGitShortFlagClusterInSet(flag, "ztvfcdmoisku")
	case "ls-tree":
		return isGitShortFlagClusterInSet(flag, "drtzl")
	case "grep":
		_, needsNext, recognized := parseGitGrepOption(flag)
		return recognized && !needsNext
	case "blame":
		return isGitShortFlagClusterInSet(flag, "bfnpctlsew")
	case "show-ref":
		return isGitShortFlagClusterInSet(flag, "dsq")
	case "merge-base":
		return flag == "-a"
	case "cat-file":
		return flag == "-e" || flag == "-p" || flag == "-t" || flag == "-s"
	case "rev-parse":
		return flag == "-q"
	default:
		return false
	}
}

func isGitConfirmedBlobDisallowedRefFlag(name string) bool {
	return name == "--exclude" || name == "--exclude-hidden" || isGitAllRefSelectorFlag(name)
}

func isVerifiedConfirmedBlobEqFlag(subcommand, name string) bool {
	if !strings.HasPrefix(name, "--") || isGitConfirmedBlobDisallowedRefFlag(name) {
		return false
	}
	if isGitDiffZeroArgBoolLongFlag(name) || isGitDiffNonPathLongValueFlag(name) {
		return true
	}
	switch name {
	case "--skip-to", "--rotate-to",
		"--author", "--committer", "--grep", "--grep-reflog",
		"--since", "--until", "--after", "--before", "--since-as-filter",
		"--max-count", "--skip", "--max-age", "--min-age",
		"--date", "--encoding":
		return true
	}
	if subcommand == "show" {
		if isGitLogShowZeroArgBoolLongFlag(name) {
			return true
		}
		switch name {
		case "--format", "--tformat",
			"--decorate-refs", "--decorate-refs-exclude",
			"--min-parents", "--max-parents":
			return true
		}
	}
	return false
}

// gitSubArgsAllowConfirmedBlobOperandsOnly enforces a strict positive allowlist
// over every flag in `show` or `diff` before allowing confirmedBlobOperandsOnly
// to omit protected exclude pathspecs. Any unrecognized, abbreviated,
// ref-selecting, or unverified flag fails closed so a flag can never silently
// consume a following `rev:path` blob operand and strip `.env` exclusion.
func gitSubArgsAllowConfirmedBlobOperandsOnly(subcommand string, subArgs []string) bool {
	if subcommand != "show" && subcommand != "diff" {
		return false
	}
	if hasPreDoubleDashBannedReadOnlyGitFlag(subcommand, subArgs) {
		return false
	}
	expectPathVal := false
	expectNonPathVal := false
	for _, arg := range subArgs {
		if expectPathVal {
			expectPathVal = false
			if strings.HasPrefix(arg, "-") || !validateGitPathOperandLexical(arg) {
				return false
			}
			continue
		}
		if expectNonPathVal {
			expectNonPathVal = false
			if strings.ContainsRune(arg, '\x00') || strings.HasPrefix(arg, "-") {
				return false
			}
			continue
		}
		if arg == "--" {
			return false
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isBannedReadOnlyGitFlag(subcommand, arg) {
			return false
		}
		if strings.HasPrefix(arg, "--") {
			if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq {
				if !isVerifiedConfirmedBlobEqFlag(subcommand, name) {
					return false
				}
				if isGitPathValueFlag(name) && eqVal != "" && !validateGitPathOperandLexical(eqVal) {
					return false
				}
				if (name == "--min-parents" || name == "--max-parents") && !isValidGitSignedASCIIInt(eqVal) {
					return false
				}
				continue
			}
			if isGitConfirmedBlobDisallowedRefFlag(arg) {
				return false
			}
			if arg == "--skip-to" || arg == "--rotate-to" {
				expectPathVal = true
				continue
			}
			if isGitSubcommandNonPathValueFlag(subcommand, arg) {
				expectNonPathVal = true
				continue
			}
			if isVerifiedZeroArgBoolGitLongFlag(subcommand, arg) {
				continue
			}
			return false
		}
		if subcommand == "show" {
			if foundL, _, _ := extractGitLineRangeFlag(arg); foundL {
				return false
			}
		}
		if isGitSubcommandNonPathValueFlag(subcommand, arg) {
			expectNonPathVal = true
			continue
		}
		if isVerifiedZeroArgBoolGitShortFlag(subcommand, arg) {
			continue
		}
		return false
	}
	return !expectPathVal && !expectNonPathVal
}

// gitSubcommandTakesRevisionOperands reports whether a read-only Git
// subcommand accepts revision/object operands before `--`, excluding pure
// pathspec or ref-pattern commands (`status`, `ls-files`, `branch`, `show-ref`).
func gitSubcommandTakesRevisionOperands(subcommand string) bool {
	switch subcommand {
	case "status", "ls-files", "branch", "show-ref":
		return false
	default:
		return true
	}
}

func collectGitOutsideSymlinkOperandSpecs(inv parsedReadOnlyGitInvocation) (operands []string, requireRev bool) {
	if !gitSubcommandTakesRevisionOperands(inv.subcommand) {
		return nil, false
	}
	switch inv.subcommand {
	case "grep":
		return gitGrepPrePathspecOperands(inv.subArgs)
	case "ls-tree":
		if len(inv.preDoubleDashArgs) == 0 {
			return nil, false
		}
		return inv.preDoubleDashArgs[:1], true
	case "cat-file":
		if operand, ok := gitCatFileObjectOperand(inv); ok {
			return []string{operand}, true
		}
		return inv.preDoubleDashArgs, inv.hasDoubleDash
	default:
		return inv.preDoubleDashArgs, inv.hasDoubleDash
	}
}

func isInvalidGitDotRangeEnds(arg, left, right string) bool {
	trimmedArg := strings.TrimSpace(arg)
	trimmedLeft := strings.TrimSpace(left)
	trimmedRight := strings.TrimSpace(right)
	return (trimmedLeft == "" && trimmedRight == "") ||
		strings.HasPrefix(trimmedArg, "-") ||
		strings.HasPrefix(trimmedLeft, "-") ||
		strings.HasPrefix(trimmedRight, "-") ||
		strings.HasPrefix(strings.TrimPrefix(trimmedLeft, "^"), "-") ||
		strings.HasPrefix(strings.TrimPrefix(trimmedRight, "^"), "-")
}

func gitCatFileObjectOperand(inv parsedReadOnlyGitInvocation) (string, bool) {
	if len(inv.positionalArgs) == 1 {
		if _, _, _, isRevPath := splitGitRevPathSpec(inv.positionalArgs[0]); !isRevPath {
			return "", false
		}
		return inv.positionalArgs[0], true
	}
	if len(inv.positionalArgs) == 2 && inv.positionalArgs[0] == "blob" {
		if _, _, _, isRevPath := splitGitRevPathSpec(inv.positionalArgs[1]); !isRevPath {
			return "", false
		}
		return inv.positionalArgs[1], true
	}
	return "", false
}
