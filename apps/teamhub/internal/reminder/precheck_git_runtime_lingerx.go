package reminder

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

const (
	maxGitTrackedFilesCheck  = 131072
	maxGitLsTreeCaptureBytes = 256 << 10
)

func isGitDiffColonBlobPair(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "diff" || len(inv.preDoubleDashArgs) != 2 || len(inv.positionalArgs) != 2 {
		return false
	}
	return strings.ContainsRune(inv.preDoubleDashArgs[0], ':') && strings.ContainsRune(inv.preDoubleDashArgs[1], ':')
}

func isGitShowColonBlobOnly(inv parsedReadOnlyGitInvocation) bool {
	if inv.subcommand != "show" || len(inv.preDoubleDashArgs) == 0 || len(inv.preDoubleDashArgs) != len(inv.positionalArgs) {
		return false
	}
	for _, arg := range inv.preDoubleDashArgs {
		if !strings.ContainsRune(arg, ':') {
			return false
		}
	}
	return true
}

func verifyConfinedGitRuntimePolicy(
	runCtx, parentCtx context.Context,
	execPath string,
	args, env []string,
	workDir, resolvedRoot string,
) (allowed, timedOut, canceled bool) {
	inv, ok := parseReadOnlyGitInvocation(args)
	if !ok {
		return false, false, false
	}
	switch inv.subcommand {
	case "grep", "diff", "blame":
		ok, timedOut, canceled = verifyConfinedGitWorkingTree(runCtx, parentCtx, execPath, args, inv, env, workDir, resolvedRoot)
		if !ok || timedOut || canceled {
			return false, timedOut, canceled
		}
	}
	switch inv.subcommand {
	case "cat-file", "show", "diff", "ls-tree":
		return verifyConfinedGitObjectOperands(runCtx, parentCtx, execPath, args, inv, env, workDir)
	case "log":
		if hasFollow, leadRevs, followPath, followOK := gitLogFollowPathspec(inv); hasFollow {
			if !followOK {
				return false, false, false
			}
			return verifyConfinedGitFollowTarget(runCtx, parentCtx, execPath, args, inv, leadRevs, followPath, env, workDir, resolvedRoot)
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
	topLevel, err := resolveDirectoryInsideRoot(resolvedRoot, strings.TrimSpace(string(topOut.Bytes())))
	if err != nil {
		return false, false, false
	}

	effectiveDir := workDir
	for _, cDir := range inv.globalCDirs {
		effectiveDir = filepath.Join(effectiveDir, cDir)
	}
	resolvedEff, err := resolveDirectoryInsideRoot(resolvedRoot, effectiveDir)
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
		validRev, to, canc := verifyGitCommitRevOrRange(runCtx, parentCtx, execPath, topLevel, env, rev)
		if to || canc {
			return false, to, canc
		}
		if !validRev {
			return false, false, false
		}
	}

	// Without `--`, reject a bare commit revision/range passed with no pathspec
	// (for example `git log --follow HEAD` or `git log --follow HEAD~1..HEAD`).
	if !inv.hasDoubleDash {
		isRev, to, canc := verifyGitCommitRevOrRange(runCtx, parentCtx, execPath, topLevel, env, followPath)
		if to || canc {
			return false, to, canc
		}
		if isRev {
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

	historyOK, validRecords, histTimedOut, histCanceled := inspectConfinedGitFollowHistory(
		runCtx, parentCtx, execPath, inv, leadRevs, repoRelSlash, env, topLevel,
	)
	if histTimedOut || histCanceled {
		return false, histTimedOut, histCanceled
	}
	if !historyOK {
		return false, false, false
	}
	if validRecords > 0 {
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
	probeArgs := []string{"ls-tree", "-z", ep, "--", repoRelSlash}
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
) (valid, timedOut, canceled bool) {
	trimmed := strings.TrimSpace(rev)
	if trimmed == "" || strings.HasPrefix(trimmed, "-") || strings.ContainsRune(trimmed, ':') {
		return false, false, false
	}
	if strings.HasPrefix(trimmed, "^") {
		inner := trimmed[1:]
		if inner == "" || strings.HasPrefix(inner, "^") || strings.Contains(inner, "..") {
			return false, false, false
		}
		return verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, inner)
	}
	sep := ""
	if strings.Contains(trimmed, "...") {
		sep = "..."
	} else if strings.Contains(trimmed, "..") {
		sep = ".."
	}
	if sep != "" {
		left, right, _ := strings.Cut(trimmed, sep)
		if (left == "" && right == "") || strings.HasPrefix(right, ".") ||
			strings.HasPrefix(left, "^") || strings.HasPrefix(right, "^") ||
			strings.Contains(left, "..") || strings.Contains(right, "..") {
			return false, false, false
		}
		if left != "" {
			ok, to, canc := verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, left)
			if !ok || to || canc {
				return false, to, canc
			}
		}
		if right != "" {
			ok, to, canc := verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, right)
			if !ok || to || canc {
				return false, to, canc
			}
		}
		return true, false, false
	}
	return verifyGitSingleCommitRev(runCtx, parentCtx, execPath, topLevel, env, trimmed)
}

func verifyGitSingleCommitRev(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	env []string,
	rev string,
) (valid, timedOut, canceled bool) {
	if rev == "" || strings.HasPrefix(rev, "-") || strings.ContainsRune(rev, ':') || strings.ContainsRune(rev, '\x00') {
		return false, false, false
	}
	probeArgs := []string{"rev-parse", "--verify", "--end-of-options", rev + "^{commit}"}
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = topLevel, env
	out := &limitedPrecheckBuffer{limit: 256}
	code, to, canc, execErr := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrDiscard, out)
	if to || canc {
		return false, to, canc
	}
	return execErr == nil && code == 0 && !out.Truncated() && strings.TrimSpace(string(out.Bytes())) != "", false, false
}

func collectGitFollowProbeFlags(subArgs []string) []string {
	var flags []string
	addedAll := false
	skipNext := false
	for _, arg := range subArgs {
		if skipNext {
			skipNext = false
			continue
		}
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		if isGitLogNonPathValueFlag(arg) || isGitSeparatePathValueFlag(arg) || arg == "-L" {
			if arg == "--glob" && !addedAll {
				flags = append(flags, "--all")
				addedAll = true
			}
			skipNext = true
			continue
		}
		name, _, _ := strings.Cut(arg, "=")
		switch name {
		case "--all", "--branches", "--tags", "--remotes", "--glob":
			if !addedAll {
				flags = append(flags, "--all")
				addedAll = true
			}
		case "--find-renames", "--find-copies", "--find-copies-harder", "--break-rewrites":
			flags = append(flags, arg)
		default:
			if strings.HasPrefix(arg, "-M") || strings.HasPrefix(arg, "-C") || strings.HasPrefix(arg, "-B") {
				flags = append(flags, arg)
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
	probeArgs := []string{"log", "--follow", "-m", "--format=", "--raw", "--no-abbrev", "-z"}
	probeArgs = append(probeArgs, collectGitFollowProbeFlags(inv.subArgs)...)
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

func verifyConfinedGitWorkingTree(
	runCtx, parentCtx context.Context,
	execPath string,
	args []string,
	inv parsedReadOnlyGitInvocation,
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
	rawTop := strings.TrimSpace(string(topOut.Bytes()))
	if rawTop == "" {
		return false, false, false
	}
	topLevel, err := resolveDirectoryInsideRoot(resolvedRoot, rawTop)
	if err != nil {
		return false, false, false
	}

	lsCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"ls-files", "-s", "-z"}))
	lsCmd.Dir, lsCmd.Env = topLevel, env
	return inspectGitTrackedWorkingTreeEntries(runCtx, parentCtx, lsCmd, topLevel)
}

func inspectGitTrackedWorkingTreeEntries(
	runCtx, parentCtx context.Context,
	cmd *exec.Cmd,
	topLevel string,
) (allowed, timedOut, canceled bool) {
	r, w, err := os.Pipe()
	if err != nil {
		return false, false, false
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
		return false, false, false
	}
	_ = w.Close()

	checkedDirs := make(map[string]struct{}, 64)
	scanSafe := true
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		reader := bufio.NewReaderSize(r, 32<<10)
		entries := 0
		for {
			rec, readErr := reader.ReadString(0)
			if len(rec) > 0 {
				rec = strings.TrimSuffix(rec, "\x00")
				if rec != "" {
					entries++
					if entries > maxGitTrackedFilesCheck || !verifyTrackedGitIndexEntryOnDisk(topLevel, rec, checkedDirs) {
						scanSafe = false
						closeRead()
						return
					}
				}
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) {
					scanSafe = false
				}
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
		if res.err != nil || !scanSafe {
			return false, false, false
		}
		return true, false, false
	case <-runCtx.Done():
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-scanDone
		if errors.Is(parentCtx.Err(), context.Canceled) {
			return false, false, true
		}
		return false, true, false
	}
}

func verifyTrackedGitIndexEntryOnDisk(topLevel, record string, checkedDirs map[string]struct{}) bool {
	meta, relPath, ok := strings.Cut(record, "\t")
	if !ok || relPath == "" {
		return false
	}
	mode, _, _ := strings.Cut(meta, " ")
	slashed := filepath.ToSlash(relPath)
	if strings.HasPrefix(slashed, "/") || strings.ContainsRune(slashed, '\x00') {
		return false
	}
	parts := strings.Split(slashed, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}

	// Verify every ancestor directory of the tracked entry is a real directory
	// (never a symlink or Windows reparse point redirecting outside WorkDir).
	for i := 1; i < len(parts); i++ {
		ancestor := strings.Join(parts[:i], "/")
		if _, done := checkedDirs[ancestor]; done {
			continue
		}
		checkedDirs[ancestor] = struct{}{}
		dirPath := filepath.Join(topLevel, filepath.FromSlash(ancestor))
		dinfo, derr := os.Lstat(dirPath)
		if errors.Is(derr, os.ErrNotExist) {
			break
		}
		if derr != nil || dinfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(dirPath, dinfo) {
			return false
		}
	}

	fullPath := filepath.Join(topLevel, filepath.FromSlash(slashed))
	finfo, ferr := os.Lstat(fullPath)
	if errors.Is(ferr, os.ErrNotExist) {
		return true
	}
	if ferr != nil {
		return false
	}
	if finfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(fullPath, finfo) {
		// Allow legitimately tracked git symlinks (mode 120000); reject any
		// tracked regular file swapped for a symlink on disk.
		return mode == "120000"
	}
	if finfo.Mode().IsRegular() {
		links, lerr := precheckFileLinkCount(fullPath, finfo)
		if errors.Is(lerr, os.ErrNotExist) {
			return true
		}
		if lerr != nil || links != 1 {
			return false
		}
	}
	return true
}

func verifyConfinedGitObjectOperands(
	runCtx, parentCtx context.Context,
	execPath string,
	args []string,
	inv parsedReadOnlyGitInvocation,
	env []string,
	workDir string,
) (allowed, timedOut, canceled bool) {
	prefix := slices.Clone(args[:inv.subcommandIdx])
	probeType := func(obj string) (objType string, found, to, canc bool) {
		if obj == "" || strings.HasPrefix(obj, "-") {
			return "", false, false, false
		}
		probeArgs := append(slices.Clone(prefix), "cat-file", "-t", obj)
		cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
		cmd.Dir, cmd.Env = workDir, env
		out := &limitedPrecheckBuffer{limit: 256}
		code, to, canc, err := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrDiscard, out)
		if to || canc {
			return "", false, to, canc
		}
		if err != nil || code != 0 || out.Truncated() {
			return "", false, false, false
		}
		return strings.TrimSpace(string(out.Bytes())), true, false, false
	}
	resolveTagTarget := func(obj, objType string) (string, bool, bool) {
		if objType != "tag" {
			return objType, false, false
		}
		peeled, found, to, canc := probeType(obj + "^{}")
		if to || canc {
			return "", to, canc
		}
		if !found {
			return "", false, false
		}
		return peeled, false, false
	}

	switch inv.subcommand {
	case "cat-file":
		operand, ok := gitCatFileObjectOperand(inv)
		if !ok {
			return false, false, false
		}
		objType, found, to, canc := probeType(operand)
		if to || canc {
			return false, to, canc
		}
		if found && objType != "blob" {
			return false, false, false
		}
		return true, false, false

	case "show", "diff":
		for _, arg := range inv.preDoubleDashArgs {
			if strings.Contains(arg, "..") {
				continue
			}
			objType, found, to, canc := probeType(arg)
			if to || canc {
				return false, to, canc
			}
			if !found {
				continue
			}
			resolvedType, to, canc := resolveTagTarget(arg, objType)
			if to || canc {
				return false, to, canc
			}
			if strings.ContainsRune(arg, ':') {
				if resolvedType == "tree" || resolvedType == "" {
					return false, false, false
				}
				continue
			}
			if resolvedType != "commit" {
				return false, false, false
			}
		}
		return true, false, false

	case "ls-tree":
		if len(inv.preDoubleDashArgs) == 0 {
			return false, false, false
		}
		treeIsh := inv.preDoubleDashArgs[0]
		objType, found, to, canc := probeType(treeIsh)
		if to || canc {
			return false, to, canc
		}
		if !found {
			return true, false, false
		}
		resolvedType, to, canc := resolveTagTarget(treeIsh, objType)
		if to || canc {
			return false, to, canc
		}
		if strings.ContainsRune(treeIsh, ':') {
			return resolvedType == "tree" || resolvedType == "blob", false, false
		}
		return resolvedType == "commit", false, false
	}
	return true, false, false
}

func gitCatFileObjectOperand(inv parsedReadOnlyGitInvocation) (string, bool) {
	if len(inv.positionalArgs) == 1 {
		if !strings.ContainsRune(inv.positionalArgs[0], ':') {
			return "", false
		}
		return inv.positionalArgs[0], true
	}
	if len(inv.positionalArgs) == 2 && inv.positionalArgs[0] == "blob" {
		if !strings.ContainsRune(inv.positionalArgs[1], ':') {
			return "", false
		}
		return inv.positionalArgs[1], true
	}
	return "", false
}

func filterProtectedGitLsTreeOutput(raw []byte, truncated bool, args []string, resolvedRoot string) []byte {
	if len(raw) == 0 {
		return nil
	}
	inv, ok := parseReadOnlyGitInvocation(args)
	if !ok {
		return nil
	}
	nulDelim := false
	nameOnly := false
	for _, a := range inv.subArgs {
		if a == "--" {
			break
		}
		if a == "-z" {
			nulDelim = true
			continue
		}
		if strings.HasPrefix(a, "--") {
			flagName, _, hasEq := strings.Cut(a, "=")
			if !hasEq && len(flagName) >= 8 {
				for _, opt := range []string{"--name-only", "--name-status"} {
					if strings.HasPrefix(opt, flagName) {
						nameOnly = true
						break
					}
				}
			}
			continue
		}
		if strings.HasPrefix(a, "-") && strings.ContainsRune(a[1:], 'z') {
			nulDelim = true
		}
	}

	relPrefix := ""
	if resolvedRoot != "" && len(inv.globalCDirs) > 0 {
		relPrefix = filepath.ToSlash(filepath.Clean(filepath.Join(inv.globalCDirs...)))
		if relPrefix == "." {
			relPrefix = ""
		}
	}
	treePathPrefix := ""
	if len(inv.preDoubleDashArgs) > 0 {
		if _, p, hasColon := strings.Cut(inv.preDoubleDashArgs[0], ":"); hasColon {
			treePathPrefix = strings.TrimLeft(filepath.ToSlash(p), "/")
		}
	}

	delim := byte('\n')
	if nulDelim {
		delim = 0
	}

	// Drop any incomplete trailing fragment when truncated so partial protected
	// paths can never leak into Detail.
	work := raw
	hadTrailingDelim := len(work) > 0 && work[len(work)-1] == delim
	if truncated && !hadTrailingDelim {
		last := bytes.LastIndexByte(work, delim)
		if last < 0 {
			return nil
		}
		work = work[:last+1]
	}

	var out bytes.Buffer
	out.Grow(len(work))
	for _, rec := range bytes.Split(bytes.TrimSuffix(work, []byte{delim}), []byte{delim}) {
		if len(rec) == 0 {
			continue
		}
		entryPath := string(rec)
		if !nameOnly {
			if _, afterTab, hasTab := strings.Cut(entryPath, "\t"); hasTab {
				entryPath = afterTab
			}
		}
		if !nulDelim {
			entryPath = strings.TrimSuffix(entryPath, "\r")
		}
		if isProtectedGitLsTreeEntry(entryPath, relPrefix, treePathPrefix) {
			continue
		}
		out.Write(rec)
		out.WriteByte(delim)
	}
	return out.Bytes()
}

func isProtectedGitLsTreeEntry(entryPath, relPrefix, treePathPrefix string) bool {
	if isProtectedPrecheckPath(entryPath) {
		return true
	}
	if relPrefix != "" && isProtectedPrecheckPath(relPrefix+"/"+entryPath) {
		return true
	}
	if treePathPrefix != "" && isProtectedPrecheckPath(treePathPrefix+"/"+entryPath) {
		return true
	}
	return false
}
