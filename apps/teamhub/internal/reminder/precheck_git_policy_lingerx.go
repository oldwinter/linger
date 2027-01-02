package reminder

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type precheckChainOp int

const (
	precheckChainNone precheckChainOp = iota
	precheckChainSeq
	precheckChainAnd
	precheckChainOr
)

type precheckStderrMode int

const (
	precheckStderrDefault precheckStderrMode = iota
	precheckStderrToStdout
	precheckStderrDiscard
)

type precheckClause struct {
	op      precheckChainOp
	program string
	args    []string
	stderr  precheckStderrMode
}

var allowedReadOnlyGitSubcommands = []string{
	"status",
	"diff",
	"show",
	"log",
	"rev-parse",
	"ls-files",
	"ls-tree",
	"show-ref",
	"describe",
	"grep",
	"blame",
	"rev-list",
	"merge-base",
	"shortlog",
	"cat-file",
}

// isAllowedReadOnlyGitBranchArgs permits only the exact read-only
// `git branch --show-current` tuple. `branch` is intentionally excluded from
// allowedReadOnlyGitSubcommands so create/delete/rename/upstream mutations can
// never slip through as general read-only subcommands.
func isAllowedReadOnlyGitBranchArgs(subArgs []string) bool {
	return len(subArgs) == 1 && subArgs[0] == "--show-current"
}

var bannedGitLongFlags = []string{
	"--config",
	"--config-env",
	"--contents",
	"--exec-path",
	"--exec",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--ext-diff",
	"--ext-grep",
	"--textconv",
	"--upload-pack",
	"--receive-pack",
	"--output",
	"--orderfile",
	"--exclude-from",
	"--exclude-per-directory",
	"--ignore-revs-file",
	"--mailmap",
	"--use-mailmap",
	"--pathspec-from-file",
	"--file",
	"--no-index",
	"--resolve-git-dir",
	"--parseopt",
	"--attr-source",
	"--paginate",
	"--pager",
	"--open-files-in-pager",
	"--filters",
	"--show-signature",
	"--recurse-submodules",
	"--submodule",
	"--ignore-submodules",
	"--no-ignore-submodules",
	"--ignore-missing",
	"--no-ignore-missing",
	"--with-tree",
	"--untracked",
	"--no-exclude-standard",
	"--batch",
	"--batch-check",
	"--batch-all-objects",
	"--batch-command",
	"--full-diff",
	"--indexed-objects",
	"--objects",
	"--objects-edge",
	"--objects-edge-aggressive",
	"--notes",
	"--show-notes",
	"--standard-notes",
	"--remerge-diff",
	"--diff-merges",
	"--alternate-refs",
	"--bisect-vars",
	"--bisect-all",
	"--stdin",
	"--end-of-options",
	"--reflog",
	"--walk-reflogs",
	"--default",
}

func buildValidatedPrecheckClause(op precheckChainOp, argv []string) (precheckClause, bool) {
	if len(argv) == 0 {
		return precheckClause{}, false
	}
	program, args := argv[0], argv[1:]
	stderr := precheckStderrDefault
	if len(args) > 0 {
		switch args[len(args)-1] {
		case "2>&1":
			stderr = precheckStderrToStdout
			args = args[:len(args)-1]
		case "2>/dev/null":
			stderr = precheckStderrDiscard
			args = args[:len(args)-1]
		}
	}
	for _, arg := range args {
		if arg == "2>&1" || arg == "2>/dev/null" {
			return precheckClause{}, false
		}
	}
	if !validateReadOnlyPrecheckProgram(program, args) {
		return precheckClause{}, false
	}
	return precheckClause{
		op:      op,
		program: program,
		args:    args,
		stderr:  stderr,
	}, true
}

func validateReadOnlyPrecheckProgram(program string, args []string) bool {
	switch program {
	case "true", "false":
		return len(args) == 0
	case "ls":
		return validateReadOnlyLSArgs(args)
	case "stat":
		return validateReadOnlyStatArgs(args)
	case "test":
		return validateReadOnlyTestArgs(args)
	case "[":
		return len(args) > 0 && args[len(args)-1] == "]" && validateReadOnlyTestArgs(args[:len(args)-1])
	case "jq":
		return validateReadOnlyJQArgs(args)
	case "git":
		return validateReadOnlyGitArgs(args)
	case "gh":
		if len(args) < 2 {
			return false
		}
		switch args[0] {
		case "pr":
			return slices.Contains([]string{"list", "view", "checks", "diff", "status"}, args[1])
		case "issue":
			return slices.Contains([]string{"list", "view", "status"}, args[1])
		case "run", "workflow", "release", "repo":
			return args[1] == "list" || args[1] == "view"
		case "search":
			return slices.Contains([]string{"prs", "issues", "repos", "code", "commits"}, args[1])
		}
	case "teamhub":
		if len(args) < 2 {
			return false
		}
		for _, verb := range args[1:min(3, len(args))] {
			if verb == "suggest" {
				return false
			}
		}
		return slices.Contains([]string{"list", "get", "show", "view", "search", "read", "status", "history", "query", "peek", "inspect"}, args[1])
	}
	return false
}

func gitSubcommandIndex(args []string) int {
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx], "-") {
		flag := args[idx]
		switch flag {
		case "--no-pager":
			idx++
		case "-C":
			if idx+2 >= len(args) {
				return -1
			}
			dir := args[idx+1]
			if dir == "" || strings.HasPrefix(dir, "-") || !validateGitPathOperandLexical(dir) {
				return -1
			}
			idx += 2
		default:
			return -1
		}
	}
	if idx >= len(args) {
		return -1
	}
	return idx
}

func validateReadOnlyGitArgs(args []string) bool {
	_, ok := parseReadOnlyGitInvocation(args)
	return ok
}

func isAllowedExactReadOnlyGitLongFlag(subcommand, flagName string) bool {
	switch flagName {
	case "--exclude":
		// Exact ref-exclusion filter on revision-walking subcommands; all
		// prefixes of --exclude-from / --exclude-per-directory (including
		// --exclude-f, --exclude-p, --exclude-, --exc) and ls-files --exclude
		// remain rejected fail-closed.
		return subcommand == "log" || subcommand == "rev-list" || subcommand == "shortlog"
	case "--text":
		// Exact equivalent of -a on diff/log/show/grep; --textc..--textconv
		// remain rejected fail-closed.
		return subcommand == "diff" || subcommand == "log" || subcommand == "show" || subcommand == "grep"
	case "--ignore-rev":
		// Commit-OID-only blame filter (never reads a file from disk);
		// --ignore-revs..--ignore-revs-file remain rejected fail-closed.
		return subcommand == "blame"
	default:
		return false
	}
}

func isBannedReadOnlyGitFlag(subcommand, arg string) bool {
	flagName, _, _ := strings.Cut(arg, "=")
	if strings.HasPrefix(flagName, "--") {
		// Exact `--merge` (and `--merge=...`) implicitly loads `.git/MERGE_HEAD`
		// without a CLI revision argument, bypassing outside-symlink history checks.
		// Match exact flagName so benign `--merges` and `--merge-base` stay allowed.
		if flagName == "--merge" {
			return true
		}
		if subcommand == "status" && len(flagName) > 2 {
			verboseFlag := "--verbose"
			if strings.HasPrefix(verboseFlag, flagName) {
				return true
			}
		}
		if subcommand == "ls-tree" && len(flagName) > 2 {
			for _, banned := range []string{"--object-only", "--format"} {
				if strings.HasPrefix(banned, flagName) {
					return true
				}
			}
		}
		if subcommand == "describe" && len(flagName) > 2 {
			for _, banned := range []string{"--dirty", "--broken"} {
				if strings.HasPrefix(banned, flagName) {
					return true
				}
			}
		}
		if (subcommand == "show" || subcommand == "blame") && len(flagName) > 2 {
			if isBannedGitShowOrBlameLongFlag(subcommand, flagName) {
				return true
			}
		}
		if !isAllowedExactReadOnlyGitLongFlag(subcommand, flagName) {
			// Git accepts unique prefixes. The shortest one depends on the
			// subcommand and Git version, so reject every prefix of a banned name.
			for _, banned := range bannedGitLongFlags {
				if strings.HasPrefix(banned, flagName) {
					return true
				}
			}
		}
		return false
	}
	// Short flags (single leading '-' and not "--").
	if len(arg) < 2 || arg[0] != '-' {
		return false
	}
	if strings.HasPrefix(arg, "-O") || strings.HasPrefix(arg, "-X") {
		return true
	}
	switch subcommand {
	case "status":
		if hasBundledShortFlag(arg, 'v', "u") || hasBundledShortFlag(arg, 'g', "u") {
			return true
		}
	case "grep":
		if hasBundledShortFlag(arg, 'O', "efABCm") ||
			hasBundledShortFlag(arg, 'f', "eOABCm") ||
			hasBundledShortFlag(arg, 'g', "efABCm") {
			return true
		}
	case "diff", "log", "show", "rev-list":
		if hasBundledShortFlag(arg, 'O', "SGILCMUln") ||
			hasBundledShortFlag(arg, 'g', "SGILCMBUlnO") ||
			hasBundledShortFlag(arg, '-', "SGILCMBUlnO") {
			return true
		}
	case "shortlog":
		if hasBundledShortFlag(arg, 'O', "SGILCMUl") ||
			hasBundledShortFlag(arg, 'g', "SGILCMBUlO") ||
			hasBundledShortFlag(arg, '-', "SGILCMBUlOw") {
			return true
		}
	case "blame":
		if hasBundledShortFlag(arg, 'S', "LCM") ||
			hasBundledShortFlag(arg, 'C', "LS") ||
			hasBundledShortFlag(arg, 'M', "LS") ||
			hasBundledShortFlag(arg, 'g', "LSCM") ||
			hasBundledShortFlag(arg, '-', "LSCMGI") {
			return true
		}
	case "ls-files":
		if hasBundledShortFlag(arg, 'X', "x") || hasBundledShortFlag(arg, 'g', "xX") {
			return true
		}
	default:
		if hasBundledShortFlag(arg, 'g', "") {
			return true
		}
	}
	return false
}

// hasBundledShortFlag reports whether a single-dash short option token contains
// target as a flag byte before any value-taking short flag consumes the rest of
// the token as its argument.
func hasBundledShortFlag(arg string, target byte, valueTakingFlags string) bool {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return false
	}
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		if ch == target {
			return true
		}
		if strings.IndexByte(valueTakingFlags, ch) >= 0 {
			return false
		}
	}
	return false
}

func isUnsafeGitPathOperand(arg string) bool {
	if arg == "" || arg != strings.TrimSpace(arg) || strings.ContainsRune(arg, '\x00') {
		return true
	}
	normalized := strings.ReplaceAll(arg, "\\", "/")
	if strings.HasPrefix(normalized, "/") || strings.HasPrefix(normalized, "~") || strings.HasPrefix(normalized, "-") {
		return true
	}
	if len(normalized) >= 2 && normalized[1] == ':' &&
		((normalized[0] >= 'a' && normalized[0] <= 'z') || (normalized[0] >= 'A' && normalized[0] <= 'Z')) {
		return true
	}
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

var gitPrecheckConfig = []string{
	"core.fsmonitor=false", "diff.external=", "core.pager=cat", "pager.grep=false",
	"log.showSignature=false", "gpg.program=false", "gpg.openpgp.program=false",
	"gpg.ssh.program=false", "gpg.x509.program=false",
	"core.sshCommand=false", "core.askPass=false", "core.editor=true",
	"core.attributesFile=" + os.DevNull, "core.hooksPath=" + os.DevNull,
	"credential.helper=", "submodule.recurse=false",
	"diff.submodule=short", "status.submoduleSummary=false", "diff.ignoreSubmodules=all",
	"blame.ignoreRevsFile=", "mailmap.file=", "mailmap.blob=", "log.mailmap=false",
	"core.notesRef=", "notes.displayRef=",
	"log.diffMerges=none", "merge.default=", "merge.tool=",
	"core.alternateRefsCommand=", "core.alternateRefsPrefixes=",
	"attr.tree=", "diff.renameLimit=1000", "grep.fallbackToNoIndex=false",
	"diff.orderFile=" + os.DevNull, "core.excludesFile=" + os.DevNull, "commit.template=",
	"core.quotePath=false", "log.follow=false",
	"core.multiPackIndex=false", "core.commitGraph=false",
}

type gitPrecheckHardenOptions struct {
	confirmedBlobOperandsOnly bool
}

func hardenGitPrecheckBaseArgs(args []string) []string {
	hardened := make([]string, 0, 3+2*len(gitPrecheckConfig)+len(args))
	hardened = append(hardened, "--no-pager", "--no-optional-locks", "--no-replace-objects")
	for _, setting := range gitPrecheckConfig {
		hardened = append(hardened, "-c", setting)
	}
	return append(hardened, args...)
}

func hardenGitPrecheckArgs(args []string) []string {
	return hardenGitPrecheckArgsWithOptions(args, gitPrecheckHardenOptions{})
}

func hardenGitPrecheckArgsWithOptions(args []string, opts gitPrecheckHardenOptions) []string {
	hardened := make([]string, 0, 3+2*len(gitPrecheckConfig)+len(args)+3)
	hardened = append(hardened, "--no-pager", "--no-optional-locks", "--no-replace-objects")
	for _, setting := range gitPrecheckConfig {
		hardened = append(hardened, "-c", setting)
	}
	idx := gitSubcommandIndex(args)
	hardened = append(hardened, args[:idx+1]...)
	subcmd := args[idx]
	switch subcmd {
	case "diff":
		// Repository attributes still select local drivers even when the
		// global attributes file and diff.external are disabled, and
		// .gitmodules `ignore = none` overrides diff.ignoreSubmodules=all
		// unless --ignore-submodules=all is passed on the command line.
		hardened = append(hardened, "--no-ext-diff", "--no-textconv", "--ignore-submodules=all")
	case "log", "show":
		hardened = append(hardened, "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-notes")
	case "status":
		hardened = append(hardened, "--ignore-submodules=all")
	case "blame", "grep":
		hardened = append(hardened, "--no-textconv")
	}
	hardened = append(hardened, args[idx+1:]...)
	inv, parsed := parseReadOnlyGitInvocation(args)
	// Appended protected exclude pathspecs intentionally omit a synthetic `--`
	// separator because benign invocations may pass unseparated pathspecs
	// (for example `git diff HEAD README.md`), where appending `--` causes Git
	// to resolve those pathspecs as revisions and fail. Banned revision options
	// (`--ignore-missing`, `--no-ignore-missing`, `--end-of-options`,
	// `--no-index`, `--stdin`, `--default`) are blocked in bannedGitLongFlags
	// so setup_revisions cannot drop or reinterpret appended exclude pathspecs.
	switch subcmd {
	case "grep", "status", "ls-files":
		hardened = append(hardened, gitProtectedExcludePathspecs()...)
	case "show":
		if !parsed || (len(inv.lineRangeSpecs) == 0 && !opts.confirmedBlobOperandsOnly && !gitShowIsPureMetadataNoPatch(inv)) {
			hardened = append(hardened, gitProtectedExcludePathspecs()...)
		}
	case "log":
		hasFollow, _, _, followValid := gitLogFollowPathspec(inv)
		if !parsed || (len(inv.lineRangeSpecs) == 0 && !(hasFollow && followValid) && !gitLogIsPureMetadata(inv)) {
			hardened = append(hardened, gitProtectedExcludePathspecs()...)
		}
	case "diff":
		if !parsed || !opts.confirmedBlobOperandsOnly {
			hardened = append(hardened, gitProtectedExcludePathspecs()...)
		}
	case "rev-list":
		if !parsed || !gitRevListIsPureMetadata(inv) {
			hardened = append(hardened, gitProtectedExcludePathspecs()...)
		}
	case "shortlog":
		if !parsed || !gitShortlogIsPureMetadata(inv) {
			hardened = append(hardened, gitProtectedExcludePathspecs()...)
		}
	}
	return hardened
}

func applyHardenedGitPrecheckEnv(kept map[string]string) {
	kept["GIT_PAGER"] = "cat"
	kept["PAGER"] = "cat"
	kept["GIT_TERMINAL_PROMPT"] = "0"
	kept["GIT_CONFIG_NOSYSTEM"] = "1"
	kept["GIT_CONFIG_GLOBAL"] = os.DevNull
	kept["GIT_CONFIG_SYSTEM"] = os.DevNull
	kept["GIT_ATTR_NOSYSTEM"] = "1"
	kept["GIT_NO_LAZY_FETCH"] = "1"
	kept["GIT_NO_REPLACE_OBJECTS"] = "1"
	kept["GIT_ALLOW_PROTOCOL"] = ""
	kept["GIT_CONFIG_COUNT"] = strconv.Itoa(len(gitPrecheckConfig))
	for i, setting := range gitPrecheckConfig {
		key, value, _ := strings.Cut(setting, "=")
		kept["GIT_CONFIG_KEY_"+strconv.Itoa(i)] = key
		kept["GIT_CONFIG_VALUE_"+strconv.Itoa(i)] = value
	}
}

// Clean and process filters and file-reading repository configs can execute or
// disclose outside files even during read-only commands. Pre-scan repo-local
// config files with --no-includes before repo discovery so include.path /
// includeIf.*.path pointing to a FIFO fails closed immediately without hanging,
// then verify the target is a real Git repository (--local fails closed outside
// a repo) and inspect all effective key names and scopes with --no-includes.
// Never expose config in Detail.
func gitPrecheckFiltersSafe(ctx, parent context.Context, executable string, args, env []string, dir string) bool {
	if parent != nil && parent.Err() != nil {
		return false
	}
	idx := gitSubcommandIndex(args)
	if idx < 0 {
		return false
	}
	if !verifyConfinedGitLocalConfigFilesNoIncludes(ctx, executable, args[:idx], env, dir, isSafeGitPrecheckConfigEntry) {
		return false
	}
	localProbe := append(slices.Clone(args[:idx]), "config", "--local", "--no-includes", "--null", "--list", "--name-only")
	localCmd := buildDirectPrecheckCommand(executable, hardenGitPrecheckBaseArgs(localProbe))
	localCmd.Dir, localCmd.Env = dir, env
	if !runGitLocalConfigRepoCheck(ctx, localCmd) {
		return false
	}

	probe := append(slices.Clone(args[:idx]), "config", "--show-scope", "--no-includes", "--null", "--list", "--name-only")
	cmd := buildDirectPrecheckCommand(executable, hardenGitPrecheckBaseArgs(probe))
	cmd.Dir, cmd.Env = dir, env
	return streamInspectGitConfigScopeKeys(ctx, cmd)
}

func resolvePrecheckExecutable(program, pathEnv string) string {
	if strings.ContainsAny(program, `/\`) {
		return program
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, program)
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() && info.Mode()&0o111 != 0 {
			return candidate
		}
	}
	return program
}

func extractEnvValue(vars []string, key string) string {
	prefix := key + "="
	for _, entry := range vars {
		if strings.HasPrefix(entry, prefix) {
			return strings.TrimPrefix(entry, prefix)
		}
	}
	return ""
}

func hasUnsafeRawGitInvocation(command string) bool {
	// Only reached after policy parsing failed. Keep Git out of the legacy
	// shell fallback even in chains, subshells, split quoted words, globs,
	// and brace expansions.
	unquoted := strings.NewReplacer("'", "", "\"", "", "\\", "").Replace(command)
	if strings.Contains(strings.ToLower(unquoted), "git") {
		return true
	}
	return hasGlobbedOrBracedRawGitCommand(command, 0)
}

func runValidatedPrecheckClauses(
	ctx context.Context,
	clauses []precheckClause,
	timeout time.Duration,
	procVars []string,
	workDir string,
	confinedWorkDir string,
) (PrecheckResult, error) {
	resolvedConfinedDir, policyErr := validateServerFallbackClauses(clauses, confinedWorkDir)
	if policyErr != nil {
		return PrecheckResult{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           sanitizePrecheckDetail([]byte("precheck rejected by read-only policy: "+policyErr.Error()), false),
		}, nil
	}
	if resolvedConfinedDir != "" {
		workDir = resolvedConfinedDir
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	pathEnv := extractEnvValue(procVars, "PATH")
	out := &limitedPrecheckBuffer{limit: maxPrecheckOutputBytes}
	lastExitCode := 0

	for _, clause := range clauses {
		switch clause.op {
		case precheckChainAnd:
			if lastExitCode != 0 {
				continue
			}
		case precheckChainOr:
			if lastExitCode == 0 {
				continue
			}
		}

		if runCtx.Err() != nil {
			if errors.Is(ctx.Err(), context.Canceled) {
				return PrecheckResult{
					Passed:   false,
					ExitCode: -1,
					Detail:   "precheck canceled",
				}, ctx.Err()
			}
			prefix := "precheck timed out"
			if !errors.Is(ctx.Err(), context.DeadlineExceeded) {
				prefix = "precheck timed out after " + timeout.String()
			}
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   formatPrecheckDetail(prefix, out.Bytes(), out.Truncated()),
			}, nil
		}

		switch clause.program {
		case "true":
			lastExitCode = 0
			continue
		case "false":
			lastExitCode = 1
			continue
		}

		args := clause.args
		execPath := resolvePrecheckExecutable(clause.program, pathEnv)
		clauseEnv := procVars
		isGitLsTree := false
		if clause.program == "git" {
			clauseEnv = withGitCeilingEnv(procVars, resolvedConfinedDir)
			if !gitPrecheckFiltersSafe(runCtx, ctx, execPath, args, clauseEnv, workDir) {
				if ctx.Err() != nil {
					return PrecheckResult{ExitCode: -1, Detail: "precheck canceled"}, ctx.Err()
				}
				return PrecheckResult{ExitCode: -1, RejectedByPolicy: true, Detail: "precheck git filter policy check failed"}, nil
			}
			runtimeRes := verifyConfinedGitRuntimePolicy(runCtx, ctx, execPath, args, clauseEnv, workDir, resolvedConfinedDir)
			if runtimeRes.canceled {
				return PrecheckResult{Passed: false, ExitCode: -1, Detail: "precheck canceled"}, ctx.Err()
			}
			if runtimeRes.timedOut {
				prefix := "precheck timed out after " + timeout.String()
				if errors.Is(ctx.Err(), context.DeadlineExceeded) {
					prefix = "precheck timed out"
				}
				return PrecheckResult{
					Passed:   false,
					ExitCode: -1,
					Detail:   formatPrecheckDetail(prefix, out.Bytes(), out.Truncated()),
				}, nil
			}
			if !runtimeRes.allowed {
				return PrecheckResult{ExitCode: -1, RejectedByPolicy: true, Detail: "precheck git confinement policy check failed"}, nil
			}
			if idx := gitSubcommandIndex(args); idx >= 0 && args[idx] == "ls-tree" {
				isGitLsTree = true
			}
			args = hardenGitPrecheckArgsWithOptions(args, gitPrecheckHardenOptions{
				confirmedBlobOperandsOnly: runtimeRes.confirmedBlobOperandsOnly,
			})
		}
		cmd := buildDirectPrecheckCommand(execPath, args)
		cmd.Env = clauseEnv
		if workDir != "" {
			cmd.Dir = workDir
		}

		clauseOut := out
		if isGitLsTree {
			clauseOut = &limitedPrecheckBuffer{limit: maxGitLsTreeCaptureBytes}
		}
		exitCode, timedOut, canceled, startErr := executePrecheckProcess(runCtx, ctx, cmd, clause.stderr, clauseOut)
		if isGitLsTree {
			filtered := filterProtectedGitLsTreeOutput(clauseOut.Bytes(), clauseOut.Truncated(), clause.args, resolvedConfinedDir)
			if len(filtered) > 0 {
				_, _ = out.Write(filtered)
			}
			if clauseOut.Truncated() {
				out.truncated = true
			}
		}
		if canceled {
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   "precheck canceled",
			}, ctx.Err()
		}
		if timedOut {
			prefix := "precheck timed out after " + timeout.String()
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				prefix = "precheck timed out"
			}
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   formatPrecheckDetail(prefix, out.Bytes(), out.Truncated()),
			}, nil
		}
		if startErr != nil {
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   sanitizePrecheckDetail([]byte("failed to start precheck: "+startErr.Error()), false),
			}, nil
		}
		lastExitCode = exitCode
	}

	if lastExitCode == 0 {
		return PrecheckResult{
			Passed:   true,
			ExitCode: 0,
		}, nil
	}
	rawOut := out.Bytes()
	truncated := out.Truncated()
	cleaned := sanitizePrecheckDetail(rawOut, false)
	var detail string
	if cleaned != "" || truncated {
		detail = formatPrecheckDetail("exit "+strconvItoa(lastExitCode), rawOut, truncated)
	} else if lastExitCode >= 0 {
		detail = "precheck exited with status " + strconvItoa(lastExitCode)
	} else {
		detail = "precheck failed"
	}
	return PrecheckResult{
		Passed:   false,
		ExitCode: lastExitCode,
		Detail:   detail,
	}, nil
}

func strconvItoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

func executePrecheckProcess(
	runCtx, parentCtx context.Context,
	cmd *exec.Cmd,
	stderrMode precheckStderrMode,
	out *limitedPrecheckBuffer,
) (exitCode int, timedOut, canceled bool, startErr error) {
	r, w, err := os.Pipe()
	if err != nil {
		return -1, false, false, err
	}
	closedRead := false
	closeRead := func() {
		if !closedRead {
			closedRead = true
			_ = r.Close()
		}
	}
	defer closeRead()

	cmd.Stdin = nil
	cmd.Stdout = w
	if stderrMode == precheckStderrDiscard {
		devNull, nullErr := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
		if nullErr == nil {
			defer devNull.Close()
			cmd.Stderr = devNull
		} else {
			cmd.Stderr = w
		}
	} else {
		cmd.Stderr = w
	}

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return -1, false, false, err
	}
	_ = w.Close()

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 4096)
		for {
			n, readErr := r.Read(buf)
			if n > 0 {
				_, _ = out.Write(buf[:n])
			}
			if readErr != nil {
				return
			}
		}
	}()

	type waitOutcome struct {
		err error
	}
	waitDone := make(chan waitOutcome, 1)
	go func() {
		waitDone <- waitOutcome{err: cmd.Wait()}
	}()

	var waitErr error
	select {
	case res := <-waitDone:
		waitErr = res.err
		drainTimer := time.NewTimer(precheckPipeDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			killProcessGroup(cmd.Process)
			killTimer := time.NewTimer(precheckKillDrainGrace)
			select {
			case <-readDone:
				killTimer.Stop()
			case <-killTimer.C:
				closeRead()
				<-readDone
			}
		}
	case <-runCtx.Done():
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			timedOut = true
		} else if errors.Is(parentCtx.Err(), context.Canceled) {
			canceled = true
		}
		killProcessGroup(cmd.Process)
		<-waitDone
		drainTimer := time.NewTimer(precheckKillDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			closeRead()
			<-readDone
		}
		return -1, timedOut, canceled, nil
	}

	if waitErr == nil {
		return 0, false, false, nil
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		return exitErr.ExitCode(), false, false, nil
	}
	return -1, false, false, nil
}
