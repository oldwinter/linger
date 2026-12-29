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

func isSafeGitPrecheckConfigListing(raw []byte) bool {
	if len(raw) == 0 {
		return true
	}
	trimmed := bytes.TrimSuffix(raw, []byte{0})
	if len(trimmed) == 0 {
		return true
	}
	parts := bytes.Split(trimmed, []byte{0})
	if len(parts)%2 != 0 {
		return false
	}
	for i := 0; i < len(parts); i += 2 {
		scope := strings.ToLower(string(parts[i]))
		name := strings.ToLower(string(parts[i+1]))
		if strings.HasPrefix(name, "filter.") || name == "core.worktree" {
			return false
		}
		if scope == "command" {
			continue
		}
		if isBlockedRepoGitConfigKey(name) {
			return false
		}
	}
	return true
}

func isBlockedRepoGitConfigKey(lowerName string) bool {
	if strings.HasPrefix(lowerName, "includeif.") ||
		(strings.HasPrefix(lowerName, "credential.") && strings.HasSuffix(lowerName, ".helper")) ||
		(strings.HasPrefix(lowerName, "remote.") && (strings.HasSuffix(lowerName, ".uploadpack") || strings.HasSuffix(lowerName, ".receivepack"))) {
		return true
	}
	switch lowerName {
	case "include.path",
		"blame.ignorerevsfile",
		"mailmap.file",
		"mailmap.blob",
		"diff.orderfile",
		"core.excludesfile",
		"core.attributesfile",
		"commit.template",
		"core.hookspath",
		"core.fsmonitor",
		"core.sshcommand",
		"core.askpass",
		"core.gitproxy",
		"core.editor",
		"diff.external",
		"fsck.skiplist",
		"gpg.program",
		"gpg.ssh.program",
		"gpg.x509.program",
		"credential.helper",
		"http.cookiefile",
		"http.sslcainfo",
		"http.sslcert",
		"http.sslkey":
		return true
	default:
		return false
	}
}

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
	}
	return true, false, false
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
	for _, a := range inv.subArgs {
		if a == "--" {
			break
		}
		if a == "-z" {
			nulDelim = true
			break
		}
		if strings.HasPrefix(a, "-") && !strings.HasPrefix(a, "--") && strings.ContainsRune(a[1:], 'z') {
			nulDelim = true
			break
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
		if _, afterTab, hasTab := strings.Cut(entryPath, "\t"); hasTab {
			entryPath = afterTab
		}
		entryPath = strings.TrimSuffix(entryPath, "\r")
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
