package reminder

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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
}

var abbreviatedBannedGitLongFlags = []struct {
	full   string
	minLen int
}{
	{"--open-files-in-pager", len("--open")},
	{"--ext-diff", len("--ext-d")},
	{"--ext-grep", len("--ext-g")},
	{"--textconv", len("--textc")},
	{"--paginate", len("--pagin")},
	{"--contents", len("--con")},
	{"--ignore-revs-file", len("--ignore-revs")},
	{"--pathspec-from-file", len("--pathspec-fr")},
	{"--exclude-from", len("--exclude-f")},
	{"--exclude-per-directory", len("--exclude-p")},
	{"--orderfile", len("--orderf")},
}

func parsePrecheckClauses(raw string) ([]precheckClause, error) {
	if strings.Contains(raw, "$(") || strings.ContainsRune(raw, '`') {
		return nil, ErrPrecheckInvalid
	}
	var clauses []precheckClause
	pendingOp := precheckChainNone
	var args []string

	flush := func(nextOp precheckChainOp) error {
		clause, ok := buildValidatedPrecheckClause(pendingOp, args)
		if !ok {
			return ErrPrecheckInvalid
		}
		clauses = append(clauses, clause)
		if len(clauses) > 16 {
			return ErrPrecheckInvalid
		}
		args = nil
		pendingOp = nextOp
		return nil
	}

	for len(raw) > 0 {
		raw = strings.TrimLeft(raw, " \t")
		if raw == "" {
			break
		}
		switch raw[0] {
		case ';', '&', '|':
			var nextOp precheckChainOp
			if raw[0] == ';' {
				nextOp = precheckChainSeq
				raw = raw[1:]
			} else if strings.HasPrefix(raw, "&&") {
				nextOp = precheckChainAnd
				raw = raw[2:]
			} else if strings.HasPrefix(raw, "||") {
				nextOp = precheckChainOr
				raw = raw[2:]
			} else {
				return nil, ErrPrecheckInvalid
			}
			if err := flush(nextOp); err != nil {
				return nil, err
			}
			continue
		}
		var word strings.Builder
		redirect := ""
		for _, op := range []string{"2>&1", "2>/dev/null"} {
			if strings.HasPrefix(raw, op) && (len(raw) == len(op) || strings.ContainsRune(" \t;|&", rune(raw[len(op)]))) {
				redirect = op
				break
			}
		}
		if redirect != "" {
			word.WriteString(redirect)
			raw = raw[len(redirect):]
		} else {
			for len(raw) > 0 && !strings.ContainsRune(" \t;|&", rune(raw[0])) {
				ch := raw[0]
				raw = raw[1:]
				switch ch {
				case '\'':
					literal, rest, ok := strings.Cut(raw, "'")
					if !ok {
						return nil, ErrPrecheckInvalid
					}
					word.WriteString(literal)
					raw = rest
				case '"', '<', '>', '$', '(', ')', '{', '}', '\\', '*', '?', '#':
					return nil, ErrPrecheckInvalid
				case '[', ']', '!':
					if word.Len() != 0 {
						return nil, ErrPrecheckInvalid
					}
					word.WriteByte(ch)
					if ch == '!' && strings.HasPrefix(raw, "=") {
						word.WriteByte('=')
						raw = raw[1:]
					}
					if len(raw) > 0 && !strings.ContainsRune(" \t;|&", rune(raw[0])) {
						return nil, ErrPrecheckInvalid
					}
				case '~':
					if word.Len() == 0 || strings.HasSuffix(word.String(), "=") {
						return nil, ErrPrecheckInvalid
					}
					word.WriteByte(ch)
				default:
					if ch < 32 || ch == 127 {
						return nil, ErrPrecheckInvalid
					}
					word.WriteByte(ch)
				}
			}
		}
		args = append(args, word.String())
	}
	if err := flush(precheckChainNone); err != nil {
		return nil, err
	}
	return clauses, nil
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
	case "ls", "stat", "test", "jq":
		return true
	case "[":
		return len(args) > 0 && args[len(args)-1] == "]"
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

func validateReadOnlyGitArgs(args []string) bool {
	idx := 0
	for idx < len(args) && strings.HasPrefix(args[idx], "-") {
		flag := args[idx]
		switch flag {
		case "--no-pager", "--literal-pathspecs":
			idx++
		case "-C":
			if idx+2 >= len(args) {
				return false
			}
			dir := args[idx+1]
			if dir == "" || strings.HasPrefix(dir, "-") || isUnsafeGitPathOperand(dir) {
				return false
			}
			idx += 2
		default:
			return false
		}
	}
	if idx >= len(args) {
		return false
	}
	subcommand := args[idx]
	if !slices.Contains(allowedReadOnlyGitSubcommands, subcommand) {
		return false
	}
	subArgs := args[idx+1:]
	afterDoubleDash := false
	expectPathVal := false
	for _, arg := range subArgs {
		if expectPathVal {
			expectPathVal = false
			if isUnsafeGitPathOperand(arg) {
				return false
			}
			continue
		}
		if !afterDoubleDash && arg == "--" {
			afterDoubleDash = true
			continue
		}
		if !afterDoubleDash && strings.HasPrefix(arg, "-") {
			if isBannedReadOnlyGitFlag(subcommand, arg) {
				return false
			}
			if name, eqVal, hasEq := strings.Cut(arg, "="); hasEq {
				if isGitPathFlag(name) && isUnsafeGitPathOperand(eqVal) {
					return false
				}
			} else if isGitPathFlag(arg) {
				expectPathVal = true
			}
			continue
		}
		if subcommand == "diff" || subcommand == "status" || subcommand == "ls-files" || subcommand == "ls-tree" || subcommand == "blame" {
			if isUnsafeGitPathOperand(arg) {
				return false
			}
		} else if afterDoubleDash && isUnsafeGitPathOperand(arg) {
			return false
		}
	}
	return !expectPathVal
}

func isBannedReadOnlyGitFlag(subcommand, arg string) bool {
	for _, prefix := range bannedGitLongFlags {
		if arg == prefix || strings.HasPrefix(arg, prefix+"=") {
			return true
		}
	}
	flagName, _, _ := strings.Cut(arg, "=")
	if strings.HasPrefix(flagName, "--") {
		for _, abbr := range abbreviatedBannedGitLongFlags {
			if len(flagName) >= abbr.minLen && strings.HasPrefix(abbr.full, flagName) {
				return true
			}
		}
		return false
	}
	// Short flags (single leading '-' and not "--").
	if len(arg) < 2 || arg[0] != '-' {
		return false
	}
	if arg == "-c" || (strings.HasPrefix(arg, "-c") && len(arg) > 2 && arg != "-color") {
		return true
	}
	if strings.HasPrefix(arg, "-o") || strings.HasPrefix(arg, "-O") || strings.HasPrefix(arg, "-X") {
		return true
	}
	switch subcommand {
	case "grep":
		if hasBundledShortFlag(arg, 'O', "efABCm") || hasBundledShortFlag(arg, 'f', "eOABCm") {
			return true
		}
	case "diff", "log", "show":
		if hasBundledShortFlag(arg, 'O', "SGILCMUln") {
			return true
		}
	case "blame":
		if hasBundledShortFlag(arg, 'S', "LCMGIU") {
			return true
		}
	case "ls-files":
		if hasBundledShortFlag(arg, 'X', "x") {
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

func isGitPathFlag(name string) bool {
	switch name {
	case "--relative", "--skip-to", "--rotate-to", "--prefix", "--git-path":
		return true
	default:
		return false
	}
}

func isUnsafeGitPathOperand(arg string) bool {
	trimmed := strings.TrimSpace(arg)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return true
	}
	normalized := strings.ReplaceAll(trimmed, "\\", "/")
	if strings.HasPrefix(normalized, "/") || strings.HasPrefix(normalized, "~") {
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

func hardenGitPrecheckArgs(args []string) []string {
	hardened := make([]string, 0, len(args)+10)
	hardened = append(hardened,
		"--no-pager",
		"-c", "core.fsmonitor=false",
		"-c", "diff.external=",
		"-c", "core.pager=cat",
		"-c", "pager.grep=false",
	)
	return append(hardened, args...)
}

func applyHardenedGitPrecheckEnv(kept map[string]string) {
	kept["GIT_PAGER"] = "cat"
	kept["PAGER"] = "cat"
	kept["GIT_TERMINAL_PROMPT"] = "0"
	kept["GIT_CONFIG_COUNT"] = "4"
	kept["GIT_CONFIG_KEY_0"] = "core.fsmonitor"
	kept["GIT_CONFIG_VALUE_0"] = "false"
	kept["GIT_CONFIG_KEY_1"] = "diff.external"
	kept["GIT_CONFIG_VALUE_1"] = ""
	kept["GIT_CONFIG_KEY_2"] = "core.pager"
	kept["GIT_CONFIG_VALUE_2"] = "cat"
	kept["GIT_CONFIG_KEY_3"] = "pager.grep"
	kept["GIT_CONFIG_VALUE_3"] = "false"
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
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return false
	}
	// If the command is a standalone git invocation that failed read-only
	// policy parsing, refuse execution rather than passing it to a shell.
	if trimmed == "git" || strings.HasPrefix(trimmed, "git ") || strings.HasPrefix(trimmed, "git\t") {
		return true
	}
	return false
}

func runValidatedPrecheckClauses(
	ctx context.Context,
	clauses []precheckClause,
	timeout time.Duration,
	procVars []string,
	workDir string,
) (PrecheckResult, error) {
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
		if clause.program == "git" {
			args = hardenGitPrecheckArgs(args)
		}
		execPath := resolvePrecheckExecutable(clause.program, pathEnv)
		cmd := buildDirectPrecheckCommand(execPath, args)
		cmd.Env = procVars
		if workDir != "" {
			cmd.Dir = workDir
		}

		exitCode, timedOut, canceled, startErr := executePrecheckProcess(runCtx, ctx, cmd, clause.stderr, out)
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
