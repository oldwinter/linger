package reminder

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	maxGitLineageNames           = 64
	maxGitLineageCommitsPerName  = 4096
	maxGitLineageTotalDiffCommit = 4096
)

var disallowedGitFollowRefLongFlags = []struct {
	full   string
	minLen int
}{
	{"--reflog", 5},
	{"--walk-reflogs", 4},
	{"--alternate-refs", 5},
	{"--default", 5},
	{"--bisect", 5},
	{"--bisect-vars", 5},
	{"--bisect-all", 5},
	{"--stdin", 5},
	{"--merge", 7},
}

func isDisallowedGitFollowRefFlag(subcommand, arg string) bool {
	flagName, _, _ := strings.Cut(arg, "=")
	if strings.HasPrefix(flagName, "--") {
		for _, spec := range disallowedGitFollowRefLongFlags {
			if isGitLongFlagPrefix(spec.full, flagName, spec.minLen) {
				return true
			}
		}
		return false
	}
	if len(arg) < 2 || arg[0] != '-' {
		return false
	}
	if subcommand == "blame" {
		return hasBundledShortFlag(arg, 'g', "LSCM")
	}
	return hasBundledShortFlag(arg, 'g', "SGILCMBUlnO")
}

func hasDisallowedGitFollowRefFlag(subcommand string, subArgs []string) bool {
	skipNext := false
	for _, arg := range subArgs {
		if skipNext {
			skipNext = false
			if strings.HasPrefix(arg, "-") {
				return true
			}
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isDisallowedGitFollowRefFlag(subcommand, arg) {
			return true
		}
		if isGitSeparatePathValueFlag(arg) || isGitLineRangeNextArgFlag(subcommand, arg) ||
			isGitSubcommandNonPathValueFlag(subcommand, arg) {
			skipNext = true
		}
	}
	return false
}

func extractBundledGitRenameFlag(arg string) (string, bool) {
	if len(arg) < 2 || arg[0] != '-' || strings.HasPrefix(arg, "--") {
		return "", false
	}
	for i := 1; i < len(arg); i++ {
		ch := arg[i]
		if ch == 'M' || ch == 'C' || ch == 'B' {
			return "-" + arg[i:], true
		}
		if strings.IndexByte("SGILUlnO", ch) >= 0 {
			return "", false
		}
	}
	return "", false
}

func isGitAllRefSelectorFlag(name string) bool {
	if name == "--all" {
		return true
	}
	for _, spec := range []struct {
		full   string
		minLen int
	}{
		{"--branches", 5},
		{"--tags", 4},
		{"--remotes", 5},
		{"--glob", 4},
	} {
		if isGitLongFlagPrefix(spec.full, name, spec.minLen) {
			return true
		}
	}
	return false
}

func collectGitLineageRefFlags(subcommand string, subArgs []string) []string {
	skipNext := false
	for _, arg := range subArgs {
		if skipNext {
			skipNext = false
			if !strings.HasPrefix(arg, "-") {
				continue
			}
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		name, _, _ := strings.Cut(arg, "=")
		if isGitAllRefSelectorFlag(name) {
			return []string{"--all"}
		}
		if isGitSeparatePathValueFlag(arg) || isGitLineRangeNextArgFlag(subcommand, arg) ||
			isGitSubcommandNonPathValueFlag(subcommand, arg) {
			skipNext = true
		}
	}
	return nil
}

func collectGitLineageRenameFlags(inv parsedReadOnlyGitInvocation) (flags []string, hasCopyOrBreak bool) {
	flags = append(flags, "--find-renames")
	addedCopiesHarder := false
	if hasFollow, _, _, _ := gitLogFollowPathspec(inv); hasFollow {
		// Git's `log --follow` (`try_to_follow_renames`) implicitly enables
		// copy-from-unmodified-file detection even without `-C`. Mirror that
		// in the all-parent diff-tree probe so a side-branch copy from a
		// protected file cannot hide behind traversal or author filters.
		addedCopiesHarder = true
		flags = append(flags, "--find-copies-harder")
	}
	skipNext := false
	for _, arg := range inv.subArgs {
		if skipNext {
			skipNext = false
			if !strings.HasPrefix(arg, "-") {
				continue
			}
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isGitSeparatePathValueFlag(arg) || isGitLineRangeNextArgFlag(inv.subcommand, arg) ||
			isGitSubcommandNonPathValueFlag(inv.subcommand, arg) {
			skipNext = true
			continue
		}
		name, _, _ := strings.Cut(arg, "=")
		switch {
		case isGitLongFlagPrefix("--find-renames", name, 8):
			flags = append(flags, arg)
		case isGitLongFlagPrefix("--find-copies-harder", name, 14):
			hasCopyOrBreak = true
			if !addedCopiesHarder {
				addedCopiesHarder = true
				flags = append(flags, arg)
			}
		case isGitLongFlagPrefix("--find-copies", name, 8):
			hasCopyOrBreak = true
			flags = append(flags, arg)
			if !addedCopiesHarder {
				addedCopiesHarder = true
				flags = append(flags, "--find-copies-harder")
			}
		case isGitLongFlagPrefix("--break-rewrites", name, 7):
			hasCopyOrBreak = true
			flags = append(flags, arg)
		default:
			if extracted, ok := extractBundledGitRenameFlag(arg); ok {
				flags = append(flags, extracted)
				if extracted[1] == 'C' || extracted[1] == 'B' {
					hasCopyOrBreak = true
				}
				if extracted[1] == 'C' && !addedCopiesHarder {
					addedCopiesHarder = true
					flags = append(flags, "--find-copies-harder")
				}
			}
		}
	}
	return flags, hasCopyOrBreak
}

// inspectConfinedGitAllParentLineage performs an order-independent,
// all-parent BFS rename/copy lineage audit starting from repoRelSlash across
// the exact commit selector. Unlike single-pathspec `git log --follow`, which
// mutates one pathspec along whichever parent branch is visited first, this
// visits every parent branch of merges (`--full-history --diff-merges=separate`)
// and inspects each candidate commit with `git diff-tree --stdin -r -m --diff-filter=RC`
// so no protected historical source file can hide behind a dual-branch rename
// merge, subdirectory rename, renameLimit asymmetry, or traversal-order flag.
func inspectConfinedGitAllParentLineage(
	runCtx, parentCtx context.Context,
	execPath string,
	inv parsedReadOnlyGitInvocation,
	leadRevs []string,
	repoRelSlash string,
	env []string,
	topLevel string,
) (safe bool, totalRecords int, timedOut, canceled bool) {
	refFlags := collectGitLineageRefFlags(inv.subcommand, inv.subArgs)
	renameFlags, checkModCommits := collectGitLineageRenameFlags(inv)

	queue := []string{repoRelSlash}
	visitedNames := map[string]struct{}{repoRelSlash: {}}
	totalDiffCommits := 0

	for len(queue) > 0 {
		curPath := queue[0]
		queue = queue[1:]

		scanOK, recs, candidateCommits, to, canc := scanConfinedGitPathAllParentCommits(
			runCtx, parentCtx, execPath, refFlags, leadRevs, curPath, checkModCommits, env, topLevel,
		)
		if to || canc {
			return false, 0, to, canc
		}
		if !scanOK {
			return false, 0, false, false
		}
		totalRecords += recs

		if len(candidateCommits) == 0 {
			continue
		}
		totalDiffCommits += len(candidateCommits)
		if totalDiffCommits > maxGitLineageTotalDiffCommit {
			return false, 0, false, false
		}

		dtOK, discoveredSources, to, canc := scanConfinedGitDiffTreeRenameEdges(
			runCtx, parentCtx, execPath, renameFlags, candidateCommits, curPath, env, topLevel,
		)
		if to || canc {
			return false, 0, to, canc
		}
		if !dtOK {
			return false, 0, false, false
		}
		for _, srcPath := range discoveredSources {
			if isProtectedPrecheckPath(srcPath) {
				return false, 0, false, false
			}
			if _, seen := visitedNames[srcPath]; seen {
				continue
			}
			if len(visitedNames) >= maxGitLineageNames {
				return false, 0, false, false
			}
			visitedNames[srcPath] = struct{}{}
			queue = append(queue, srcPath)
		}
	}
	return true, totalRecords, false, false
}

func scanConfinedGitPathAllParentCommits(
	runCtx, parentCtx context.Context,
	execPath string,
	refFlags, leadRevs []string,
	curPath string,
	checkModCommits bool,
	env []string,
	topLevel string,
) (safe bool, validRecords int, candidateCommits []string, timedOut, canceled bool) {
	probeArgs := []string{"--literal-pathspecs", "log", "--full-history", "--diff-merges=separate", "--format=%x1e%H", "--raw", "--no-abbrev", "-z"}
	probeArgs = append(probeArgs, refFlags...)
	probeArgs = append(probeArgs, leadRevs...)
	probeArgs = append(probeArgs, "--", curPath)

	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env

	r, w, err := os.Pipe()
	if err != nil {
		return false, 0, nil, false, false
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
		return false, 0, nil, false, false
	}
	_ = w.Close()

	lowerChildPrefix := strings.ToLower(curPath) + "/"
	seenCandidate := make(map[string]struct{}, 8)
	scanSafe := true
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		br := bufio.NewReaderSize(r, 8192)
		var totalBytes int64
		currentCommit := ""
		for {
			tok, eof, ok := readBoundedNulToken(br, &totalBytes)
			if !ok {
				scanSafe = false
				closeRead()
				return
			}
			if eof {
				return
			}
			trimmed := strings.TrimLeft(tok, "\r\n")
			if trimmed == "" {
				continue
			}
			if trimmed[0] == '\x1e' {
				sha := strings.TrimSpace(trimmed[1:])
				if len(sha) < 40 || !isLowerHexString(sha) {
					scanSafe = false
					closeRead()
					return
				}
				currentCommit = sha
				continue
			}
			if trimmed[0] != ':' || (len(trimmed) > 1 && trimmed[1] == ':') || currentCommit == "" {
				scanSafe = false
				closeRead()
				return
			}
			fields := strings.Fields(trimmed[1:])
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
			statusKind := status[0]
			if statusKind == 'A' || statusKind == 'R' || statusKind == 'C' || statusKind == 'T' ||
				(checkModCommits && statusKind == 'M') {
				if _, seen := seenCandidate[currentCommit]; !seen {
					if len(candidateCommits) >= maxGitLineageCommitsPerName {
						scanSafe = false
						closeRead()
						return
					}
					seenCandidate[currentCommit] = struct{}{}
					candidateCommits = append(candidateCommits, currentCommit)
				}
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
		return res.err == nil && scanSafe, validRecords, candidateCommits, false, false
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
		return false, 0, nil, timedOut, canceled
	}
}

type nonEmptyStderrWriter struct {
	nonEmpty atomic.Bool
}

func (w *nonEmptyStderrWriter) Write(p []byte) (int, error) {
	if len(p) > 0 {
		w.nonEmpty.Store(true)
	}
	return len(p), nil
}

func scanConfinedGitDiffTreeRenameEdges(
	runCtx, parentCtx context.Context,
	execPath string,
	renameFlags, commitSHAs []string,
	targetPath string,
	env []string,
	topLevel string,
) (safe bool, sources []string, timedOut, canceled bool) {
	// Always pass -r so subdirectory renames/copies (sub/.env.old -> sub/clean.go)
	// are emitted, and raise diff.renameLimit=0 (Git maximum) while failing closed
	// on any stderr output (e.g. skipped exhaustive rename detection warnings) so
	// N*N vs 1*N renameLimit asymmetry can never blind the lineage audit.
	probeArgs := []string{"-c", "diff.renameLimit=0", "diff-tree", "--stdin", "-r", "-m", "--root", "--no-commit-id", "--raw", "--no-abbrev", "-z", "--diff-filter=RC"}
	probeArgs = append(probeArgs, renameFlags...)

	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env

	var stdinBuf bytes.Buffer
	stdinBuf.Grow(len(commitSHAs) * 41)
	for _, sha := range commitSHAs {
		stdinBuf.WriteString(sha)
		stdinBuf.WriteByte('\n')
	}
	cmd.Stdin = &stdinBuf

	r, w, err := os.Pipe()
	if err != nil {
		return false, nil, false, false
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	var stderrSeen nonEmptyStderrWriter
	cmd.Stdout = w
	cmd.Stderr = &stderrSeen

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return false, nil, false, false
	}
	_ = w.Close()

	seenSources := make(map[string]struct{}, 4)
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
			if status == "" || (status[0] != 'R' && status[0] != 'C') {
				scanSafe = false
				closeRead()
				return
			}
			srcPath, srcEOF, srcOK := readBoundedNulToken(br, &totalBytes)
			if !srcOK || srcEOF || srcPath == "" {
				scanSafe = false
				closeRead()
				return
			}
			dstPath, dstEOF, dstOK := readBoundedNulToken(br, &totalBytes)
			if !dstOK || dstEOF || dstPath == "" {
				scanSafe = false
				closeRead()
				return
			}
			if dstPath != targetPath {
				continue
			}
			if !isRegularGitFollowMode(oldMode) || !isRegularGitFollowMode(newMode) || isProtectedPrecheckPath(srcPath) {
				scanSafe = false
				closeRead()
				return
			}
			if _, seen := seenSources[srcPath]; !seen {
				seenSources[srcPath] = struct{}{}
				sources = append(sources, srcPath)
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
		return res.err == nil && scanSafe && !stderrSeen.nonEmpty.Load(), sources, false, false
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
		return false, nil, timedOut, canceled
	}
}
