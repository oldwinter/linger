package reminder

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// extractGitLineRangeFilePath parses a Git `log -L` / `show -L` specification
// (`[start][,[end]]:<file>`, `:<funcname>:<file>`, or `^:<funcname>:<file>`)
// matching Git's line-range grammar and returns its literal file path operand,
// failing closed on malformed ranges, unclosed regex delimiters, or extra
// unparsed colons in `<file>`.
func extractGitLineRangeFilePath(spec string) (string, bool) {
	if spec == "" || spec != strings.TrimSpace(spec) || strings.ContainsRune(spec, '\x00') {
		return "", false
	}
	// Funcname forms: `:<funcname>:<file>` and `^:<funcname>:<file>`.
	if spec[0] == ':' || strings.HasPrefix(spec, "^:") {
		start := 1
		if spec[0] == '^' {
			start = 2
		}
		sepIdx, ok := scanGitLineLogDelim(spec, start, ':')
		if !ok || sepIdx <= start || sepIdx+1 >= len(spec) {
			return "", false
		}
		filePath := spec[sepIdx+1:]
		if filePath == "" || filePath != strings.TrimSpace(filePath) || strings.ContainsRune(filePath, ':') {
			return "", false
		}
		return filePath, true
	}

	// Range forms: `[<start>][,[<end>]]:<file>` where `<start>` may be omitted
	// before `,` (defaulting to line 1), `<end>` may be omitted before `:`, and
	// `<start>` regexes may carry a leading `^` anchor (`^/<regex>/`).
	pos := 0
	if spec[0] != ',' {
		var ok bool
		pos, ok = scanGitLineLogLoc(spec, 0, false)
		if !ok {
			return "", false
		}
	}
	if pos < len(spec) && spec[pos] == ',' {
		var ok bool
		pos, ok = scanGitLineLogLoc(spec, pos+1, true)
		if !ok {
			return "", false
		}
	}
	if pos >= len(spec) || spec[pos] != ':' || pos+1 >= len(spec) {
		return "", false
	}
	filePath := spec[pos+1:]
	if filePath == "" || filePath != strings.TrimSpace(filePath) || strings.ContainsRune(filePath, ':') {
		return "", false
	}
	return filePath, true
}

func scanGitLineLogLoc(s string, pos int, isEnd bool) (int, bool) {
	if pos >= len(s) {
		return 0, false
	}
	if isEnd && s[pos] == ':' {
		return pos, true
	}
	if !isEnd && s[pos] == '^' {
		if pos+1 >= len(s) || s[pos+1] != '/' {
			return 0, false
		}
		pos++
	}
	if s[pos] == '/' {
		endSlash, ok := scanGitLineLogDelim(s, pos+1, '/')
		if !ok || endSlash == pos+1 {
			return 0, false
		}
		return endSlash + 1, true
	}
	if s[pos] == '+' || (isEnd && s[pos] == '-') {
		pos++
	}
	digitStart := pos
	for pos < len(s) && s[pos] >= '0' && s[pos] <= '9' {
		pos++
	}
	if pos == digitStart {
		return 0, false
	}
	return pos, true
}

func scanGitLineLogDelim(s string, start int, delim byte) (int, bool) {
	for i := start; i < len(s); {
		ch := s[i]
		if ch == '\\' {
			if i+1 >= len(s) {
				return 0, false
			}
			i += 2
			continue
		}
		if ch == delim {
			return i, true
		}
		i++
	}
	return 0, false
}

func verifyConfinedGitLineRangeTargets(
	runCtx, parentCtx context.Context,
	execPath string,
	args []string,
	inv parsedReadOnlyGitInvocation,
	env []string,
	workDir, resolvedRoot string,
) (allowed, timedOut, canceled bool) {
	if len(inv.lineRangeSpecs) == 0 || len(inv.postDoubleDashArgs) > 0 {
		return false, false, false
	}
	for _, spec := range inv.lineRangeSpecs {
		filePath, ok := extractGitLineRangeFilePath(spec)
		if !ok {
			return false, false, false
		}
		targetOK, to, canc := verifyConfinedGitFollowTarget(
			runCtx, parentCtx, execPath, args, inv, inv.preDoubleDashArgs, filePath, false, env, workDir, resolvedRoot,
		)
		if to || canc {
			return false, to, canc
		}
		if !targetOK {
			return false, false, false
		}
	}
	return true, false, false
}

func verifyConfinedGitFollowTarget(
	runCtx, parentCtx context.Context,
	execPath string,
	args []string,
	inv parsedReadOnlyGitInvocation,
	leadRevs []string,
	followPath string,
	requireNonRevPath bool,
	env []string,
	workDir, resolvedRoot string,
) (allowed, timedOut, canceled bool) {
	if resolvedRoot == "" {
		return false, false, false
	}
	topProbe := append(slices.Clone(args[:inv.subcommandIdx]), "rev-parse", "--show-toplevel")
	topCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(topProbe))
	topCmd.Dir, topCmd.Env = workDir, env
	topOut := &limitedPrecheckBuffer{limit: 8 << 10}
	topCode, topTimedOut, topCanceled, topErr := executePrecheckProcess(runCtx, parentCtx, topCmd, precheckStderrDiscard, topOut)
	if topTimedOut || topCanceled {
		return false, topTimedOut, topCanceled
	}
	if topErr != nil || topCode != 0 || topOut.Truncated() {
		return false, false, false
	}
	topLevel, err := resolveNonProtectedDirectoryInsideRoot(resolvedRoot, strings.TrimRight(string(topOut.Bytes()), "\r\n"))
	if err != nil {
		return false, false, false
	}

	resolvedEff, err := resolveConfinedGitEffectiveDir(resolvedRoot, workDir, inv.globalCDirs)
	if err != nil {
		return false, false, false
	}

	// Verify every leading revision/range argument unambiguously resolves as a
	// commit (and, without `--`, is not also an on-disk pathspec).
	for _, rev := range leadRevs {
		if !inv.hasDoubleDash {
			candidate := filepath.Join(resolvedEff, filepath.FromSlash(rev))
			if _, lerr := os.Lstat(candidate); lerr == nil || !errors.Is(lerr, os.ErrNotExist) {
				return false, false, false
			}
		}
		validRev, _, to, canc := verifyGitCommitRevOrRange(runCtx, parentCtx, execPath, topLevel, env, rev)
		if to || canc {
			return false, to, canc
		}
		if !validRev {
			return false, false, false
		}
	}

	// Without `--`, reject a bare commit revision/range passed with no pathspec
	// (for example `git log --follow HEAD` or `git log --follow HEAD~1..HEAD`).
	if requireNonRevPath && !inv.hasDoubleDash {
		isRev, isAmbiguous, to, canc := verifyGitCommitRevOrRange(runCtx, parentCtx, execPath, topLevel, env, followPath)
		if to || canc {
			return false, to, canc
		}
		if isRev || isAmbiguous {
			return false, false, false
		}
	}

	absTarget := filepath.Clean(filepath.Join(resolvedEff, filepath.FromSlash(followPath)))
	repoRel, err := filepath.Rel(topLevel, absTarget)
	if err != nil || !isWithinPrecheckRel(repoRel) || repoRel == "." {
		return false, false, false
	}
	repoRelSlash := filepath.ToSlash(repoRel)
	if isProtectedPrecheckPath(repoRelSlash) {
		return false, false, false
	}

	if info, lerr := os.Lstat(absTarget); lerr == nil {
		if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(absTarget, info) {
			return false, false, false
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return false, false, false
	}

	if hasDisallowedGitFollowRefFlag(inv.subcommand, inv.subArgs) {
		return false, false, false
	}
	historyOK, validRecords, histTimedOut, histCanceled := inspectConfinedGitFollowHistory(
		runCtx, parentCtx, execPath, inv, leadRevs, repoRelSlash, env, topLevel,
	)
	if histTimedOut || histCanceled {
		return false, histTimedOut, histCanceled
	}
	if !historyOK {
		return false, false, false
	}
	lineageOK, lineageRecords, linTimedOut, linCanceled := inspectConfinedGitAllParentLineage(
		runCtx, parentCtx, execPath, inv, leadRevs, repoRelSlash, env, topLevel,
	)
	if linTimedOut || linCanceled {
		return false, linTimedOut, linCanceled
	}
	if !lineageOK {
		return false, false, false
	}
	if validRecords > 0 || lineageRecords > 0 {
		return true, false, false
	}
	return verifyConfinedGitFollowAtEndpoints(
		runCtx, parentCtx, execPath, leadRevs, repoRelSlash, env, topLevel,
	)
}

func collectGitFollowPositiveEndpoints(leadRevs []string) []string {
	if len(leadRevs) == 0 {
		return []string{"HEAD"}
	}
	seen := make(map[string]struct{}, len(leadRevs)+1)
	endpoints := make([]string, 0, len(leadRevs))
	add := func(ep string) {
		if ep == "" {
			return
		}
		if _, ok := seen[ep]; ok {
			return
		}
		seen[ep] = struct{}{}
		endpoints = append(endpoints, ep)
	}
	for _, raw := range leadRevs {
		rev := strings.TrimSpace(raw)
		if rev == "" || strings.HasPrefix(rev, "^") {
			continue
		}
		if left, right, ok := strings.Cut(rev, "..."); ok {
			if left != "" {
				add(left)
			} else {
				add("HEAD")
			}
			if right != "" {
				add(right)
			} else {
				add("HEAD")
			}
			continue
		}
		if _, right, ok := strings.Cut(rev, ".."); ok {
			if right != "" {
				add(right)
			} else {
				add("HEAD")
			}
			continue
		}
		add(rev)
	}
	return endpoints
}

func inspectGitFollowPathAtEndpoint(
	runCtx, parentCtx context.Context,
	execPath, ep, repoRelSlash string,
	env []string,
	topLevel string,
) (present, regularBlob, timedOut, canceled bool) {
	probeArgs := []string{"--literal-pathspecs", "ls-tree", "-z", ep, "--", repoRelSlash}
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env
	out := &limitedPrecheckBuffer{limit: 16 << 10}
	code, to, canc, execErr := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrDiscard, out)
	if to || canc {
		return false, false, to, canc
	}
	if execErr != nil || code != 0 || out.Truncated() {
		return true, false, false, false
	}
	rawOut := out.Bytes()
	if len(rawOut) == 0 {
		return false, false, false, false
	}
	if rawOut[len(rawOut)-1] != '\x00' {
		return true, false, false, false
	}
	records := bytes.Split(rawOut[:len(rawOut)-1], []byte{0})
	if len(records) != 1 {
		return true, false, false, false
	}
	meta, entryPath, hasTab := strings.Cut(string(records[0]), "\t")
	if !hasTab || entryPath != repoRelSlash || isProtectedPrecheckPath(entryPath) {
		return true, false, false, false
	}
	fields := strings.Fields(meta)
	if len(fields) != 3 {
		return true, false, false, false
	}
	mode, objType := fields[0], fields[1]
	if objType != "blob" || (mode != "100644" && mode != "100755") {
		return true, false, false, false
	}
	return true, true, false, false
}

func verifyConfinedGitFollowAtEndpoints(
	runCtx, parentCtx context.Context,
	execPath string,
	leadRevs []string,
	repoRelSlash string,
	env []string,
	topLevel string,
) (allowed, timedOut, canceled bool) {
	endpoints := collectGitFollowPositiveEndpoints(leadRevs)
	if len(endpoints) == 0 {
		return false, false, false
	}
	foundRegularBlob := false
	checkedHEAD := false
	for _, ep := range endpoints {
		if ep == "HEAD" {
			checkedHEAD = true
		}
		present, regularBlob, to, canc := inspectGitFollowPathAtEndpoint(
			runCtx, parentCtx, execPath, ep, repoRelSlash, env, topLevel,
		)
		if to || canc {
			return false, to, canc
		}
		if !present {
			continue
		}
		if !regularBlob {
			return false, false, false
		}
		foundRegularBlob = true
	}
	if foundRegularBlob {
		return true, false, false
	}
	if len(leadRevs) > 0 && !checkedHEAD {
		present, regularBlob, to, canc := inspectGitFollowPathAtEndpoint(
			runCtx, parentCtx, execPath, "HEAD", repoRelSlash, env, topLevel,
		)
		if to || canc {
			return false, to, canc
		}
		return present && regularBlob, false, false
	}
	return false, false, false
}

func verifyGitCommitRevOrRange(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	rev string,
) (valid, ambiguous, timedOut, canceled bool) {
	if rev == "" || rev != strings.TrimSpace(rev) || strings.HasPrefix(rev, "-") || strings.ContainsRune(rev, ':') {
		return false, false, false, false
	}
	if strings.HasPrefix(rev, "^") {
		inner := rev[1:]
		if inner == "" || inner != strings.TrimSpace(inner) || strings.HasPrefix(inner, "^") || strings.Contains(inner, "..") {
			return false, false, false, false
		}
		return verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, inner)
	}
	sep := ""
	if strings.Contains(rev, "...") {
		sep = "..."
	} else if strings.Contains(rev, "..") {
		sep = ".."
	}
	if sep != "" {
		left, right, _ := strings.Cut(rev, sep)
		if (left == "" && right == "") ||
			left != strings.TrimSpace(left) || right != strings.TrimSpace(right) ||
			strings.HasPrefix(right, ".") ||
			strings.HasPrefix(left, "^") || strings.HasPrefix(right, "^") ||
			strings.Contains(left, "..") || strings.Contains(right, "..") {
			return false, false, false, false
		}
		if left != "" {
			ok, amb, to, canc := verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, left)
			if !ok || to || canc {
				return false, amb, to, canc
			}
		}
		if right != "" {
			ok, amb, to, canc := verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, right)
			if !ok || to || canc {
				return false, amb, to, canc
			}
		}
		return true, false, false, false
	}
	return verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, rev)
}

func verifyGitSingleCommitRev(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	rev string,
) (valid, ambiguous, timedOut, canceled bool) {
	_, valid, ambiguous, timedOut, canceled = resolveGitSingleCommitSHA(runCtx, parentCtx, execPath, topLevel, env, rev)
	return valid, ambiguous, timedOut, canceled
}

func resolveGitSingleCommitSHA(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	rev string,
) (sha string, valid, ambiguous, timedOut, canceled bool) {
	if rev == "" || strings.HasPrefix(rev, "-") || strings.ContainsRune(rev, '\x00') || hasUnbracketedGitColon(rev) {
		return "", false, false, false, false
	}
	// Force core.warnAmbiguousRefs=true and merge stderr so any refname
	// ambiguity warning (regardless of repo config or locale) fails the strict
	// lower-hex SHA check and rejects fail-closed.
	probeArgs := []string{"-c", "core.warnAmbiguousRefs=true", "rev-parse", "--verify", "--end-of-options", rev + "^{commit}"}
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env
	out := &limitedPrecheckBuffer{limit: 512}
	code, to, canc, execErr := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrToStdout, out)
	if to || canc {
		return "", false, false, to, canc
	}
	if execErr != nil || code != 0 {
		return "", false, false, false, false
	}
	if out.Truncated() {
		return "", false, true, false, false
	}
	sha = strings.TrimSpace(string(out.Bytes()))
	if len(sha) < 40 || !isLowerHexString(sha) {
		return "", false, true, false, false
	}
	return sha, true, false, false, false
}

func isGitFollowCommitFilterSeparateValueFlag(arg string) bool {
	switch arg {
	case "--author", "--committer", "--grep", "--grep-reflog",
		"--since", "--after", "--until", "--before", "--since-as-filter",
		"--max-age", "--min-age",
		"--exclude", "--exclude-hidden":
		return true
	default:
		return false
	}
}

func isGitFollowCommitFilterEqFlag(name string) bool {
	switch name {
	case "--author", "--committer", "--grep", "--grep-reflog",
		"--since", "--after", "--until", "--before", "--since-as-filter",
		"--max-age", "--min-age",
		"--min-parents", "--max-parents",
		"--exclude", "--exclude-hidden", "--ancestry-path", "--no-walk":
		return true
	default:
		return false
	}
}

func isGitFollowCommitFilterBoolFlag(name string) bool {
	switch name {
	case "--all-match", "--invert-grep",
		"--regexp-ignore-case", "--basic-regexp", "--extended-regexp",
		"--fixed-strings", "--perl-regexp",
		"--merges", "--no-merges",
		"--no-min-parents", "--no-max-parents",
		"--ancestry-path", "--left-only", "--right-only",
		"--cherry-pick", "--cherry", "--cherry-mark", "--boundary",
		"--simplify-merges", "--full-history", "--dense", "--sparse",
		"--simplify-by-decoration", "--exclude-first-parent-only",
		"--no-walk", "--do-walk":
		return true
	default:
		return false
	}
}

func collectGitFollowProbeFlags(subcommand string, subArgs []string) []string {
	var flags []string
	addedAll := false
	for i := 0; i < len(subArgs); i++ {
		arg := subArgs[i]
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isGitFollowCommitFilterSeparateValueFlag(arg) {
			if i+1 < len(subArgs) && !strings.HasPrefix(subArgs[i+1], "-") {
				flags = append(flags, arg, subArgs[i+1])
				if arg == "--exclude" || arg == "--exclude-hidden" {
					addedAll = false
				}
				i++
			}
			continue
		}
		if isGitSeparatePathValueFlag(arg) || isGitLineRangeNextArgFlag(subcommand, arg) ||
			isGitSubcommandNonPathValueFlag(subcommand, arg) {
			if arg == "--glob" && !addedAll {
				flags = append(flags, "--all")
				addedAll = true
			}
			if i+1 < len(subArgs) && !strings.HasPrefix(subArgs[i+1], "-") {
				i++
			}
			continue
		}
		name, _, hasEq := strings.Cut(arg, "=")
		switch {
		case isGitAllRefSelectorFlag(name):
			if !addedAll {
				flags = append(flags, "--all")
				addedAll = true
			}
		case hasEq && isGitFollowCommitFilterEqFlag(name):
			flags = append(flags, arg)
			if name == "--exclude" || name == "--exclude-hidden" {
				addedAll = false
			}
		case !hasEq && isGitFollowCommitFilterBoolFlag(name):
			flags = append(flags, arg)
		case subcommand != "blame" && (arg == "-i" || arg == "-E" || arg == "-F" || arg == "-P"):
			flags = append(flags, arg)
		case !hasEq && isGitLongFlagPrefix("--author-date-order", name, 10):
			flags = append(flags, "--author-date-order")
		case !hasEq && isGitLongFlagPrefix("--date-order", name, 7):
			flags = append(flags, "--date-order")
		case !hasEq && isGitLongFlagPrefix("--topo-order", name, 6):
			flags = append(flags, "--topo-order")
		case !hasEq && isGitLongFlagPrefix("--reverse", name, 5):
			flags = append(flags, "--reverse")
		case !hasEq && isGitLongFlagPrefix("--first-parent", name, 7):
			flags = append(flags, "--first-parent")
		case isGitLongFlagPrefix("--find-renames", name, 8),
			isGitLongFlagPrefix("--find-copies", name, 8),
			isGitLongFlagPrefix("--find-copies-harder", name, 14),
			isGitLongFlagPrefix("--break-rewrites", name, 7):
			flags = append(flags, arg)
		default:
			if extracted, ok := extractBundledGitRenameFlag(arg); ok {
				flags = append(flags, extracted)
			}
		}
	}
	return flags
}

func inspectConfinedGitFollowHistory(
	runCtx, parentCtx context.Context,
	execPath string,
	inv parsedReadOnlyGitInvocation,
	leadRevs []string,
	repoRelSlash string,
	env []string,
	topLevel string,
) (safe bool, validRecords int, timedOut, canceled bool) {
	probeArgs := []string{"--literal-pathspecs", "-c", "diff.renameLimit=0", "log", "--follow", "--diff-merges=separate", "--format=", "--raw", "--no-abbrev", "-z"}
	probeArgs = append(probeArgs, collectGitFollowProbeFlags(inv.subcommand, inv.subArgs)...)
	probeArgs = append(probeArgs, leadRevs...)
	probeArgs = append(probeArgs, "--", repoRelSlash)

	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env

	r, w, err := os.Pipe()
	if err != nil {
		return false, 0, false, false
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	cmd.Stdin = nil
	cmd.Stdout = w
	devNull, nullErr := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if nullErr == nil {
		defer func() { _ = devNull.Close() }()
		cmd.Stderr = devNull
	} else {
		cmd.Stderr = nil
	}

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return false, 0, false, false
	}
	_ = w.Close()

	lowerChildPrefix := strings.ToLower(repoRelSlash) + "/"
	scanSafe := true
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		br := bufio.NewReaderSize(r, 8192)
		var totalBytes int64
		for {
			hdr, eof, ok := readBoundedNulToken(br, &totalBytes)
			if !ok {
				scanSafe = false
				closeRead()
				return
			}
			if eof {
				return
			}
			trimmedHdr := strings.TrimLeft(hdr, "\r\n")
			if trimmedHdr == "" {
				continue
			}
			if trimmedHdr[0] != ':' || (len(trimmedHdr) > 1 && trimmedHdr[1] == ':') {
				scanSafe = false
				closeRead()
				return
			}
			fields := strings.Fields(trimmedHdr[1:])
			if len(fields) != 5 {
				scanSafe = false
				closeRead()
				return
			}
			oldMode, newMode, status := fields[0], fields[1], fields[4]
			if !isRegularGitFollowMode(oldMode) || !isRegularGitFollowMode(newMode) || status == "" {
				scanSafe = false
				closeRead()
				return
			}
			pathCount := 1
			if status[0] == 'R' || status[0] == 'C' {
				pathCount = 2
			}
			for range pathCount {
				p, pathEOF, pathOK := readBoundedNulToken(br, &totalBytes)
				if !pathOK || pathEOF || p == "" {
					scanSafe = false
					closeRead()
					return
				}
				if isProtectedPrecheckPath(p) || strings.HasPrefix(strings.ToLower(p), lowerChildPrefix) {
					scanSafe = false
					closeRead()
					return
				}
			}
			validRecords++
			if validRecords > maxGitTrackedFilesCheck {
				scanSafe = false
				closeRead()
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

	select {
	case res := <-waitDone:
		<-scanDone
		return res.err == nil && scanSafe, validRecords, false, false
	case <-runCtx.Done():
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			timedOut = true
		} else if parentCtx != nil && errors.Is(parentCtx.Err(), context.Canceled) {
			canceled = true
		}
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-scanDone
		return false, 0, timedOut, canceled
	}
}

func isRegularGitFollowMode(mode string) bool {
	return mode == "000000" || mode == "100644" || mode == "100755"
}
