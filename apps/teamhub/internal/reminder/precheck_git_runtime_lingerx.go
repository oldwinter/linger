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
	maxGitIndexRecordBytes   = 64 << 10
	maxGitCheckedDirsCache   = 65536
	maxGitGitlinkAuditDepth  = 8
	maxGitGitlinkAuditCount  = 256

	gitCheckedDirPresent uint8 = 1
	gitCheckedDirMissing uint8 = 2
)

var gitIndexGitlinkModePrefix = []byte("160000 ")

type gitRuntimePolicyOutcome struct {
	allowed                   bool
	confirmedBlobOperandsOnly bool
	timedOut                  bool
	canceled                  bool
}

func verifyConfinedGitRuntimePolicy(
	runCtx, parentCtx context.Context,
	execPath string,
	args, env []string,
	workDir, resolvedRoot string,
) gitRuntimePolicyOutcome {
	inv, ok := parseReadOnlyGitInvocation(args)
	if !ok {
		return gitRuntimePolicyOutcome{}
	}
	topLevel, outsideSymlinkDirs, ctrlOK := verifyConfinedGitControlFiles(inv, workDir, resolvedRoot)
	if !ctrlOK {
		return gitRuntimePolicyOutcome{}
	}
	if len(outsideSymlinkDirs) > 0 {
		unusedOK, symTO, symCanc := verifyConfinedGitOutsideSymlinkDirsUnusedInHistory(
			runCtx, parentCtx, execPath, inv, env, topLevel, outsideSymlinkDirs,
		)
		if !unusedOK || symTO || symCanc {
			return gitRuntimePolicyOutcome{timedOut: symTO, canceled: symCanc}
		}
	}
	switch inv.subcommand {
	case "grep", "diff", "blame":
		treeOK, timedOut, canceled := verifyConfinedGitWorkingTree(runCtx, parentCtx, execPath, topLevel, env, resolvedRoot, true)
		if !treeOK || timedOut || canceled {
			return gitRuntimePolicyOutcome{timedOut: timedOut, canceled: canceled}
		}
	case "status", "show", "log", "ls-files", "shortlog", "rev-list":
		treeOK, timedOut, canceled := verifyConfinedGitWorkingTree(runCtx, parentCtx, execPath, topLevel, env, resolvedRoot, false)
		if !treeOK || timedOut || canceled {
			return gitRuntimePolicyOutcome{timedOut: timedOut, canceled: canceled}
		}
	}
	switch inv.subcommand {
	case "cat-file", "diff", "ls-tree", "grep":
		allowed, confirmedBlobs, timedOut, canceled := verifyConfinedGitObjectOperands(runCtx, parentCtx, execPath, args, inv, env, workDir, topLevel, resolvedRoot)
		return gitRuntimePolicyOutcome{
			allowed:                   allowed,
			confirmedBlobOperandsOnly: confirmedBlobs,
			timedOut:                  timedOut,
			canceled:                  canceled,
		}
	case "blame":
		leadRevs, blamePath, blameOK := gitBlameTarget(inv)
		if !blameOK {
			return gitRuntimePolicyOutcome{}
		}
		blameAllowed, blameTO, blameCanc := verifyConfinedGitFollowTarget(
			runCtx, parentCtx, execPath, args, inv, leadRevs, blamePath, true, env, workDir, resolvedRoot,
		)
		return gitRuntimePolicyOutcome{allowed: blameAllowed, timedOut: blameTO, canceled: blameCanc}
	case "show":
		allowed, confirmedBlobs, timedOut, canceled := verifyConfinedGitObjectOperands(runCtx, parentCtx, execPath, args, inv, env, workDir, topLevel, resolvedRoot)
		if !allowed || timedOut || canceled {
			return gitRuntimePolicyOutcome{timedOut: timedOut, canceled: canceled}
		}
		if len(inv.lineRangeSpecs) > 0 {
			rangeOK, rangeTO, rangeCanc := verifyConfinedGitLineRangeTargets(runCtx, parentCtx, execPath, args, inv, env, workDir, resolvedRoot)
			return gitRuntimePolicyOutcome{allowed: rangeOK, timedOut: rangeTO, canceled: rangeCanc}
		}
		return gitRuntimePolicyOutcome{allowed: true, confirmedBlobOperandsOnly: confirmedBlobs}
	case "log":
		if len(inv.lineRangeSpecs) > 0 {
			rangeOK, rangeTO, rangeCanc := verifyConfinedGitLineRangeTargets(runCtx, parentCtx, execPath, args, inv, env, workDir, resolvedRoot)
			if !rangeOK || rangeTO || rangeCanc {
				return gitRuntimePolicyOutcome{timedOut: rangeTO, canceled: rangeCanc}
			}
		}
		if hasFollow, leadRevs, followPath, followOK := gitLogFollowPathspec(inv); hasFollow {
			if !followOK {
				return gitRuntimePolicyOutcome{}
			}
			followAllowed, followTO, followCanc := verifyConfinedGitFollowTarget(
				runCtx, parentCtx, execPath, args, inv, leadRevs, followPath, true, env, workDir, resolvedRoot,
			)
			return gitRuntimePolicyOutcome{allowed: followAllowed, timedOut: followTO, canceled: followCanc}
		}
		if len(inv.lineRangeSpecs) == 0 {
			allowed, _, timedOut, canceled := verifyConfinedGitObjectOperands(runCtx, parentCtx, execPath, args, inv, env, workDir, topLevel, resolvedRoot)
			return gitRuntimePolicyOutcome{allowed: allowed, timedOut: timedOut, canceled: canceled}
		}
	}
	return gitRuntimePolicyOutcome{allowed: true}
}

func verifyConfinedGitWorkingTree(
	runCtx, parentCtx context.Context,
	execPath string,
	topLevel string,
	env []string,
	resolvedRoot string,
	checkWorkingTreeFiles bool,
) (allowed, timedOut, canceled bool) {
	if resolvedRoot == "" || topLevel == "" {
		return false, false, false
	}

	lsCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"ls-files", "-s", "-z"}))
	lsCmd.Dir, lsCmd.Env = topLevel, env
	ok, gitlinks, to, canc := inspectGitTrackedWorkingTreeEntries(runCtx, parentCtx, lsCmd, topLevel, checkWorkingTreeFiles)
	if !ok || to || canc {
		return false, to, canc
	}
	if len(gitlinks) == 0 {
		return true, false, false
	}
	return verifyConfinedGitGitlinks(runCtx, parentCtx, execPath, topLevel, gitlinks, env, resolvedRoot)
}

func readBoundedNulRecord(reader *bufio.Reader, scratch []byte, maxBytes int) (rec, nextScratch []byte, eof, ok bool) {
	chunk, err := reader.ReadSlice(0)
	if err == nil {
		if len(chunk) == 0 || len(chunk)-1 > maxBytes {
			return nil, scratch[:0], false, false
		}
		return chunk[:len(chunk)-1], scratch[:0], false, true
	}
	if errors.Is(err, io.EOF) {
		if len(chunk) == 0 {
			return nil, scratch[:0], true, true
		}
		return nil, scratch[:0], false, false
	}
	if !errors.Is(err, bufio.ErrBufferFull) {
		return nil, scratch[:0], false, false
	}

	scratch = append(scratch[:0], chunk...)
	for {
		if len(scratch) > maxBytes {
			return nil, scratch[:0], false, false
		}
		part, partErr := reader.ReadSlice(0)
		if partErr == nil {
			if len(part) == 0 || len(scratch)+len(part)-1 > maxBytes {
				return nil, scratch[:0], false, false
			}
			scratch = append(scratch, part[:len(part)-1]...)
			return scratch, scratch, false, true
		}
		if errors.Is(partErr, bufio.ErrBufferFull) {
			if len(scratch)+len(part) > maxBytes {
				return nil, scratch[:0], false, false
			}
			scratch = append(scratch, part...)
			continue
		}
		return nil, scratch[:0], false, false
	}
}

func inspectGitTrackedWorkingTreeEntries(
	runCtx, parentCtx context.Context,
	cmd *exec.Cmd,
	topLevel string,
	checkWorkingTreeFiles bool,
) (allowed bool, gitlinks []string, timedOut, canceled bool) {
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
		return false, nil, false, false
	}
	_ = w.Close()

	var checkedDirs map[string]uint8
	if checkWorkingTreeFiles {
		checkedDirs = make(map[string]uint8, 64)
	}
	checkedControlDirs := make(map[string]uint8, 64)
	seenGitlinks := make(map[string]struct{}, 4)
	scanSafe := true
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		reader := bufio.NewReaderSize(r, 32<<10)
		var (
			scratch        []byte
			lastControlDir []byte
		)
		for {
			var (
				rec []byte
				eof bool
				ok  bool
			)
			rec, scratch, eof, ok = readBoundedNulRecord(reader, scratch, maxGitIndexRecordBytes)
			if !ok {
				scanSafe = false
				closeRead()
				return
			}
			if eof {
				return
			}
			tabIdx := bytes.IndexByte(rec, '\t')
			if tabIdx <= 0 || tabIdx+1 >= len(rec) {
				scanSafe = false
				closeRead()
				return
			}
			relBytes := rec[tabIdx+1:]
			if lastSlash := bytes.LastIndexByte(relBytes, '/'); lastSlash > 0 {
				dirBytes := relBytes[:lastSlash]
				if !bytes.Equal(dirBytes, lastControlDir) {
					if !verifyConfinedGitAncestorControlDirs(topLevel, string(dirBytes), checkedControlDirs) {
						scanSafe = false
						closeRead()
						return
					}
					lastControlDir = append(lastControlDir[:0], dirBytes...)
				}
			}
			// Subcommands that do not read regular working-tree files still
			// audit 160000 gitlinks and tracked Git control files while
			// avoiding per-file Lstat overhead on large repositories.
			if !checkWorkingTreeFiles &&
				!bytes.HasPrefix(rec[:tabIdx], gitIndexGitlinkModePrefix) &&
				!isGitControlFilePathBytes(relBytes) {
				continue
			}
			if checkedDirs == nil {
				checkedDirs = make(map[string]uint8, 64)
			}
			entryOK, gitlinkRel := verifyTrackedGitIndexEntryOnDisk(topLevel, string(rec), checkedDirs)
			if !entryOK {
				scanSafe = false
				closeRead()
				return
			}
			if gitlinkRel != "" {
				if _, seen := seenGitlinks[gitlinkRel]; !seen {
					if len(seenGitlinks) >= maxGitGitlinkAuditCount {
						scanSafe = false
						closeRead()
						return
					}
					seenGitlinks[gitlinkRel] = struct{}{}
					gitlinks = append(gitlinks, gitlinkRel)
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
		if res.err != nil || !scanSafe {
			return false, nil, false, false
		}
		return true, gitlinks, false, false
	case <-runCtx.Done():
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-scanDone
		if parentCtx != nil && errors.Is(parentCtx.Err(), context.Canceled) {
			return false, nil, false, true
		}
		return false, nil, true, false
	}
}

func verifyTrackedGitIndexEntryOnDisk(topLevel, record string, checkedDirs map[string]uint8) (ok bool, gitlinkRel string) {
	meta, relPath, hasTab := strings.Cut(record, "\t")
	if !hasTab || relPath == "" {
		return false, ""
	}
	mode, _, _ := strings.Cut(meta, " ")
	slashed := filepath.ToSlash(relPath)
	if strings.HasPrefix(slashed, "/") || strings.ContainsRune(slashed, '\x00') {
		return false, ""
	}
	parts := strings.Split(slashed, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return false, ""
		}
	}

	// Verify every ancestor directory of the tracked entry is a real directory
	// (never a symlink or Windows reparse point redirecting outside WorkDir).
	for i := 1; i < len(parts); i++ {
		ancestor := strings.Join(parts[:i], "/")
		if state, done := checkedDirs[ancestor]; done {
			if state == gitCheckedDirMissing {
				return true, ""
			}
			continue
		}
		if len(checkedDirs) >= maxGitCheckedDirsCache {
			clear(checkedDirs)
		}
		dirPath := filepath.Join(topLevel, filepath.FromSlash(ancestor))
		dinfo, derr := os.Lstat(dirPath)
		if errors.Is(derr, os.ErrNotExist) {
			checkedDirs[ancestor] = gitCheckedDirMissing
			return true, ""
		}
		if derr != nil || dinfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(dirPath, dinfo) {
			return false, ""
		}
		checkedDirs[ancestor] = gitCheckedDirPresent
	}

	fullPath := filepath.Join(topLevel, filepath.FromSlash(slashed))
	finfo, ferr := os.Lstat(fullPath)
	if errors.Is(ferr, os.ErrNotExist) {
		return true, ""
	}
	if ferr != nil {
		return false, ""
	}
	if finfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(fullPath, finfo) {
		// Control files must never be symlinks. For other tracked entries,
		// allow legitimately tracked git symlinks (mode 120000) and reject any
		// tracked regular file or 160000 gitlink swapped for a symlink on disk.
		if isGitWorkingTreeControlFileName(filepath.Base(slashed)) {
			return false, ""
		}
		return mode == "120000", ""
	}
	if mode == "160000" {
		if !finfo.IsDir() {
			return false, ""
		}
		return true, slashed
	}
	if finfo.Mode().IsRegular() {
		links, lerr := precheckFileLinkCount(fullPath, finfo)
		if errors.Is(lerr, os.ErrNotExist) {
			return true, ""
		}
		if lerr != nil || links != 1 {
			return false, ""
		}
	}
	return true, ""
}

// verifyConfinedGitGitlinks audits every checked-out 160000 gitlink submodule
// inside topLevel so an external gitdir pointer, symlinked metadata, chained
// external alternate, or malicious submodule .git/config (filter.* / diff.*)
// always fails closed before Git inspects the repository.
func verifyConfinedGitGitlinks(
	runCtx, parentCtx context.Context,
	execPath, topLevel string,
	initialGitlinks []string,
	env []string,
	resolvedRoot string,
) (allowed, timedOut, canceled bool) {
	type auditItem struct {
		repoRoot string
		relPath  string
		depth    int
	}
	queue := make([]auditItem, 0, len(initialGitlinks))
	for _, rel := range initialGitlinks {
		queue = append(queue, auditItem{repoRoot: topLevel, relPath: rel, depth: 1})
	}
	visited := make(map[string]struct{}, len(initialGitlinks))
	audited := 0

	for len(queue) > 0 {
		item := queue[0]
		queue = queue[1:]
		if item.depth > maxGitGitlinkAuditDepth {
			return false, false, false
		}
		audited++
		if audited > maxGitGitlinkAuditCount {
			return false, false, false
		}

		subPath := filepath.Clean(filepath.Join(item.repoRoot, filepath.FromSlash(item.relPath)))
		subInfo, subErr := os.Lstat(subPath)
		if errors.Is(subErr, os.ErrNotExist) {
			continue
		}
		if subErr != nil || subInfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(subPath, subInfo) || !subInfo.IsDir() {
			return false, false, false
		}

		subDotGit := filepath.Join(subPath, ".git")
		if _, dgErr := os.Lstat(subDotGit); errors.Is(dgErr, os.ErrNotExist) {
			continue
		} else if dgErr != nil {
			return false, false, false
		}

		resolvedSub, dirErr := resolveDirectoryInsideRoot(resolvedRoot, subPath)
		if dirErr != nil {
			return false, false, false
		}
		if _, seen := visited[resolvedSub]; seen {
			continue
		}
		visited[resolvedSub] = struct{}{}

		subRoot, subGitDir, repoErr := verifyConfinedGitRepositoryDetailed(resolvedRoot, resolvedSub)
		if repoErr != nil || subRoot != resolvedSub {
			return false, false, false
		}
		if !verifyConfinedGitControlFilesInDir(resolvedSub) {
			return false, false, false
		}
		subOutsideSymlinks, subCtrlOK := verifyConfinedGitWorkingTreeUntrackedControlDirs(resolvedSub)
		if !subCtrlOK {
			return false, false, false
		}
		// Audit submodule config (starting with isolated --file --no-includes
		// pre-scan) strictly before spawning any repo-discovering git subprocess
		// in resolvedSub so an include.path / includeIf.*.path FIFO cannot block
		// history discovery or ls-files during setup_git_directory.
		cfgOK, cfgTO, cfgCanc := gitPrecheckSubmoduleConfigSafe(runCtx, parentCtx, execPath, resolvedSub, subGitDir, env, resolvedRoot)
		if cfgTO || cfgCanc {
			return false, cfgTO, cfgCanc
		}
		if !cfgOK {
			return false, false, false
		}
		if len(subOutsideSymlinks) > 0 {
			unusedOK, symTO, symCanc := verifyConfinedGitOutsideSymlinkDirsUnusedInHistory(
				runCtx, parentCtx, execPath, parsedReadOnlyGitInvocation{}, env, resolvedSub, subOutsideSymlinks,
			)
			if !unusedOK || symTO || symCanc {
				return false, symTO, symCanc
			}
		}

		lsCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"ls-files", "-s", "-z"}))
		lsCmd.Dir, lsCmd.Env = resolvedSub, env
		nestedOK, nestedGitlinks, to, canc := inspectGitTrackedWorkingTreeEntries(runCtx, parentCtx, lsCmd, resolvedSub, false)
		if to || canc {
			return false, to, canc
		}
		if !nestedOK {
			return false, false, false
		}
		for _, nested := range nestedGitlinks {
			if item.depth+1 > maxGitGitlinkAuditDepth {
				return false, false, false
			}
			queue = append(queue, auditItem{repoRoot: resolvedSub, relPath: nested, depth: item.depth + 1})
		}
	}
	return true, false, false
}

func gitPrecheckSubmoduleConfigSafe(
	runCtx, parentCtx context.Context,
	execPath, subDir, subGitDir string,
	env []string,
	resolvedRoot string,
) (safe, timedOut, canceled bool) {
	if parentCtx != nil && parentCtx.Err() != nil {
		return false, false, errors.Is(parentCtx.Err(), context.Canceled)
	}
	sawWorktree := false
	if !verifyConfinedGitDirConfigFilesNoIncludes(runCtx, execPath, env, resolvedRoot, subGitDir, func(scope, name string) bool {
		return isSafeGitSubmoduleConfigEntry(scope, name, &sawWorktree)
	}) {
		return checkGitRunCtxOutcome(runCtx, parentCtx)
	}
	localCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"config", "--local", "--no-includes", "--null", "--list", "--name-only"}))
	localCmd.Dir, localCmd.Env = subDir, env
	if !runGitLocalConfigRepoCheck(runCtx, localCmd) {
		return checkGitRunCtxOutcome(runCtx, parentCtx)
	}

	scopeCmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"config", "--show-scope", "--no-includes", "--null", "--list", "--name-only"}))
	scopeCmd.Dir, scopeCmd.Env = subDir, env
	if !streamInspectGitConfigScopeKeysWithPolicy(runCtx, scopeCmd, func(scope, name string) bool {
		return isSafeGitSubmoduleConfigEntry(scope, name, &sawWorktree)
	}) {
		return checkGitRunCtxOutcome(runCtx, parentCtx)
	}

	if sawWorktree {
		wtOK, to, canc := verifyConfinedSubmoduleWorktree(runCtx, parentCtx, execPath, subDir, subGitDir, env, resolvedRoot)
		if !wtOK || to || canc {
			return false, to, canc
		}
	}
	return true, false, false
}

func verifyConfinedSubmoduleWorktree(
	runCtx, parentCtx context.Context,
	execPath, subDir, subGitDir string,
	env []string,
	resolvedRoot string,
) (ok, timedOut, canceled bool) {
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs([]string{"config", "--no-includes", "--null", "--get-all", "core.worktree"}))
	cmd.Dir, cmd.Env = subDir, env
	out := &limitedPrecheckBuffer{limit: maxGitMetadataFileBytes}
	code, to, canc, err := executePrecheckProcess(runCtx, parentCtx, cmd, precheckStderrDiscard, out)
	if to || canc {
		return false, to, canc
	}
	if err != nil || code != 0 || out.Truncated() {
		return false, false, false
	}
	raw := out.Bytes()
	if len(raw) == 0 || raw[len(raw)-1] != '\x00' {
		return false, false, false
	}
	for _, entry := range bytes.Split(raw[:len(raw)-1], []byte{0}) {
		target := strings.TrimSpace(string(entry))
		if target == "" || strings.ContainsRune(target, '\x00') {
			return false, false, false
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(subGitDir, target)
		}
		resolvedTarget, dirErr := resolveDirectoryInsideRoot(resolvedRoot, target)
		if dirErr != nil || resolvedTarget != subDir {
			return false, false, false
		}
	}
	return true, false, false
}

func checkGitRunCtxOutcome(runCtx, parentCtx context.Context) (ok, timedOut, canceled bool) {
	if runCtx.Err() != nil {
		if parentCtx != nil && errors.Is(parentCtx.Err(), context.Canceled) {
			return false, false, true
		}
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			return false, true, false
		}
	}
	return false, false, false
}

func verifyConfinedGitObjectOperands(
	runCtx, parentCtx context.Context,
	execPath string, args []string, inv parsedReadOnlyGitInvocation,
	env []string, workDir, topLevel, resolvedRoot string,
) (allowed, confirmedBlobOperandsOnly, timedOut, canceled bool) {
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
		if to || canc || !found {
			return "", to, canc
		}
		return peeled, false, false
	}
	verifyCommit := func(obj string, allowMissing bool) (ok, to, canc bool) {
		objType, found, to, canc := probeType(obj)
		if to || canc {
			return false, to, canc
		}
		if !found {
			return allowMissing, false, false
		}
		resolvedType, to, canc := resolveTagTarget(obj, objType)
		if to || canc {
			return false, to, canc
		}
		return resolvedType == "commit", false, false
	}
	verifyRequiredCommit := func(obj string) (ok, to, canc bool) {
		if _, hasNested := stripGitCaretRangeSuffix(obj); obj == "" || strings.HasPrefix(obj, "^") || hasNested {
			return false, false, false
		}
		return verifyCommit(obj, false)
	}
	verifyCommitOperand := func(raw string) (ok, to, canc bool) {
		trimmed, neg := strings.CutPrefix(strings.TrimSpace(raw), "^")
		if base, hasCaretRange := stripGitCaretRangeSuffix(trimmed); hasCaretRange {
			return verifyRequiredCommit(base)
		}
		if neg {
			return verifyRequiredCommit(trimmed)
		}
		return verifyCommit(trimmed, true)
	}
	verifyRevPathPrefix := func(rev, pathPart string, isIndexStage bool) (ok, to, canc bool) {
		if !validateGitPathOperandLexical(pathPart) {
			return false, false, false
		}
		if isIndexStage {
			return true, false, false
		}
		if _, _, isRevRange := splitGitDotRange(rev); isRevRange {
			return false, false, false
		}
		return verifyCommit(rev, true)
	}
	verifyDotRangeOperand := func(arg, left, right string, allowPathspec bool) (ok, to, canc bool) {
		if strings.TrimSpace(left) == "" && strings.TrimSpace(right) == "" {
			return false, false, false
		}
		validRange := true
		for _, side := range []string{left, right} {
			side = strings.TrimSpace(side)
			if side == "" {
				continue
			}
			if strings.HasPrefix(side, ".") || strings.Contains(side, "..") || hasUnbracketedGitColon(side) {
				validRange = false
				break
			}
			sideOK, to, canc := verifyRequiredCommit(side)
			if to || canc {
				return false, to, canc
			}
			if !sideOK {
				validRange = false
				break
			}
		}
		if validRange {
			return true, false, false
		}
		if !allowPathspec || strings.HasPrefix(arg, "^") || hasUnbracketedGitColon(arg) || hasGitUnsafeOutsideSymlinkRevSyntax(arg) {
			return false, false, false
		}
		if !isConfinedExistingGitWorktreePath(resolvedRoot, topLevel, workDir, inv.globalCDirs, arg) {
			return false, false, false
		}
		oids, probeOK, to, canc := runGitRevsOnlyProbe(runCtx, parentCtx, execPath, topLevel, env, arg)
		if to || canc {
			return false, to, canc
		}
		return probeOK && len(oids) == 0, false, false
	}

	switch inv.subcommand {
	case "cat-file":
		operand, ok := gitCatFileObjectOperand(inv)
		if !ok {
			return false, false, false, false
		}
		rev, pathPart, isIndexStage, isRevPath := splitGitRevPathSpec(operand)
		if !isRevPath {
			return false, false, false, false
		}
		if revOK, to, canc := verifyRevPathPrefix(rev, pathPart, isIndexStage); !revOK || to || canc {
			return false, false, to, canc
		}
		objType, found, to, canc := probeType(operand)
		return !to && !canc && (!found || objType == "blob"), false, to, canc

	case "show", "diff":
		if inv.subcommand == "show" && len(inv.preDoubleDashArgs) == 0 {
			if headOK, to, canc := verifyCommit("HEAD", true); !headOK || to || canc {
				return false, false, to, canc
			}
		}
		allConfirmedBlobs := len(inv.preDoubleDashArgs) > 0 &&
			len(inv.preDoubleDashArgs) == len(inv.positionalArgs) &&
			(inv.subcommand == "show" || len(inv.preDoubleDashArgs) == 2) &&
			(inv.subcommand != "show" || len(inv.lineRangeSpecs) == 0)

		for _, arg := range inv.preDoubleDashArgs {
			rev, pathPart, isIndexStage, isRevPath := splitGitRevPathSpec(arg)
			if isRevPath {
				if revOK, to, canc := verifyRevPathPrefix(rev, pathPart, isIndexStage); !revOK || to || canc {
					return false, false, to, canc
				}
				objType, found, to, canc := probeType(arg)
				if to || canc {
					return false, false, to, canc
				}
				if !found {
					allConfirmedBlobs = false
					continue
				}
				if objType == "blob" {
					continue
				}
				resolvedType, to, canc := resolveTagTarget(arg, objType)
				if to || canc {
					return false, false, to, canc
				}
				if resolvedType != "commit" {
					return false, false, false, false
				}
				allConfirmedBlobs = false
				continue
			}
			if left, right, isRange := splitGitDotRange(arg); isRange {
				allConfirmedBlobs = false
				if rangeOK, to, canc := verifyDotRangeOperand(arg, left, right, !inv.hasDoubleDash); !rangeOK || to || canc {
					return false, false, to, canc
				}
				continue
			}

			allConfirmedBlobs = false
			if argOK, to, canc := verifyCommitOperand(arg); !argOK || to || canc {
				return false, false, to, canc
			}
		}
		return true, allConfirmedBlobs, false, false

	case "grep", "log":
		operands, hasPathspecSep := inv.preDoubleDashArgs, inv.hasDoubleDash
		if inv.subcommand == "grep" {
			operands, hasPathspecSep = gitGrepPrePathspecOperands(inv.subArgs)
		}
		for _, arg := range operands {
			if left, right, isRange := splitGitDotRange(arg); isRange {
				if rangeOK, to, canc := verifyDotRangeOperand(arg, left, right, !hasPathspecSep); !rangeOK || to || canc {
					return false, false, to, canc
				}
				continue
			}
			if argOK, to, canc := verifyCommitOperand(arg); !argOK || to || canc {
				return false, false, to, canc
			}
		}
		return true, false, false, false

	case "ls-tree":
		if len(inv.preDoubleDashArgs) == 0 {
			return false, false, false, false
		}
		treeIsh := inv.preDoubleDashArgs[0]
		if _, hasCaretRange := stripGitCaretRangeSuffix(strings.TrimPrefix(strings.TrimSpace(treeIsh), "^")); hasCaretRange {
			return false, false, false, false
		}
		rev, pathPart, isIndexStage, isRevPath := splitGitRevPathSpec(treeIsh)
		if isRevPath {
			if revOK, to, canc := verifyRevPathPrefix(rev, pathPart, isIndexStage); !revOK || to || canc {
				return false, false, to, canc
			}
		} else if _, _, isRange := splitGitDotRange(treeIsh); isRange {
			return false, false, false, false
		}
		objType, found, to, canc := probeType(treeIsh)
		if to || canc || !found {
			return !to && !canc, false, to, canc
		}
		resolvedType, to, canc := resolveTagTarget(treeIsh, objType)
		if to || canc {
			return false, false, to, canc
		}
		if isRevPath {
			return resolvedType == "tree" || resolvedType == "blob", false, false, false
		}
		return resolvedType == "commit", false, false, false
	}
	return true, false, false, false
}

// isConfinedExistingGitWorktreePath reports whether arg names an existing
// non-symlink regular file or directory strictly inside both resolvedRoot and
// topLevel relative to the effective -C working directory.
func isConfinedExistingGitWorktreePath(resolvedRoot, topLevel, workDir string, globalCDirs []string, arg string) bool {
	if resolvedRoot == "" || topLevel == "" || arg != strings.TrimSpace(arg) || !validateGitPathOperandLexical(arg) {
		return false
	}
	effectiveDir := workDir
	for _, cDir := range globalCDirs {
		effectiveDir = filepath.Join(effectiveDir, cDir)
	}
	resolvedEff, err := resolveDirectoryInsideRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return false
	}
	slashed := strings.ReplaceAll(arg, `\`, "/")
	absPath := filepath.Clean(filepath.Join(resolvedEff, filepath.FromSlash(arg)))
	if relRoot, relErr := filepath.Rel(resolvedRoot, absPath); relErr != nil || !isWithinPrecheckRel(relRoot) || relRoot == "." || isProtectedPrecheckPath(relRoot) {
		return false
	}
	relTop, err := filepath.Rel(topLevel, absPath)
	if err != nil || !isWithinPrecheckRel(relTop) || relTop == "." || isProtectedPrecheckPath(relTop) {
		return false
	}
	parts := strings.Split(filepath.ToSlash(relTop), "/")
	cur := topLevel
	for _, seg := range parts[:len(parts)-1] {
		cur = filepath.Join(cur, seg)
		if info, lerr := os.Lstat(cur); lerr != nil || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(cur, info) || !info.IsDir() {
			return false
		}
	}
	info, lerr := os.Lstat(absPath)
	if lerr != nil || info.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(absPath, info) {
		return false
	}
	if info.IsDir() {
		return true
	}
	if strings.HasSuffix(slashed, "/") || strings.HasSuffix(slashed, "/.") || !info.Mode().IsRegular() {
		return false
	}
	links, linkErr := precheckFileLinkCount(absPath, info)
	return linkErr == nil && links == 1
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
		if _, p, _, isRevPath := splitGitRevPathSpec(inv.preDoubleDashArgs[0]); isRevPath {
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
