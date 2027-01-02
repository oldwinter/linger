package reminder

import (
	"bufio"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

// verifyConfinedGitLocalConfigFilesNoIncludes inspects repo-controlled Git
// config files (config, config.worktree, and commondir equivalents) before
// running any repo-discovering `git config` command so include.path /
// includeIf.*.path FIFOs, non-allowlisted extensions.* keys, and Git 2.54.0+
// extensions.refStorage URI payloads (e.g. reftable:///outside) fail closed
// immediately before setup_git_directory opens any ref backend or include file.
func verifyConfinedGitLocalConfigFilesNoIncludes(
	runCtx context.Context,
	execPath string,
	globalArgs, env []string,
	dir string,
	entryAllowed func(scope, name string) bool,
) bool {
	if strings.TrimSpace(dir) == "" {
		return false
	}
	resolvedRoot, err := resolveConfinedPrecheckRoot(dir)
	if err != nil {
		return false
	}
	var globalCDirs []string
	expectCDir := false
	for _, arg := range globalArgs {
		if expectCDir {
			globalCDirs = append(globalCDirs, arg)
			expectCDir = false
			continue
		}
		switch arg {
		case "--no-pager":
			continue
		case "-C":
			expectCDir = true
		default:
			return false
		}
	}
	if expectCDir {
		return false
	}
	effectiveDir, err := resolveConfinedGitEffectiveDir(resolvedRoot, resolvedRoot, globalCDirs)
	if err != nil {
		return false
	}
	_, gitDir, err := findConfinedGitRepoRoot(resolvedRoot, effectiveDir)
	if err != nil {
		return false
	}
	return verifyConfinedGitDirConfigFilesNoIncludes(runCtx, execPath, env, resolvedRoot, gitDir, entryAllowed)
}

func verifyConfinedGitDirConfigFilesNoIncludes(
	runCtx context.Context,
	execPath string,
	env []string,
	resolvedRoot, gitDir string,
	entryAllowed func(scope, name string) bool,
) bool {
	_, ok := verifyConfinedGitDirConfigFilesInternal(runCtx, execPath, env, resolvedRoot, gitDir, false, entryAllowed)
	return ok
}

func verifyConfinedNestedDotGitEntry(resolvedRoot, parentDir, childPath string, budget *gitMetadataWalkBudget) bool {
	if resolvedRoot == "" || parentDir == "" || childPath == "" || budget == nil {
		return false
	}
	budget.nestedCount++
	if budget.nestedCount > maxGitNestedDotGitCount {
		return false
	}
	linfo, lerr := os.Lstat(childPath)
	if lerr != nil || linfo.Mode()&os.ModeSymlink != 0 || isPrecheckReparsePoint(childPath, linfo) {
		return false
	}
	var gitDir string
	switch {
	case linfo.IsDir():
		resolvedDir, dirErr := resolveDirectoryInsideRoot(resolvedRoot, childPath)
		if dirErr != nil {
			return false
		}
		gitDir = resolvedDir
	case linfo.Mode().IsRegular():
		resolvedTarget, ptrErr := resolveConfinedGitDirPointer(resolvedRoot, parentDir, childPath)
		if ptrErr != nil {
			return false
		}
		gitDir = resolvedTarget
	default:
		return false
	}
	if err := verifyConfinedGitDirMetadataWithBudget(resolvedRoot, gitDir, budget); err != nil {
		return false
	}
	budget.nestedRepos = append(budget.nestedRepos, confinedNestedGitRepo{
		repoDir: parentDir,
		gitDir:  gitDir,
	})
	return true
}

func isSamePrecheckRootDotGit(topLevel, candidatePath string) bool {
	rootInfo, err := os.Lstat(filepath.Join(topLevel, ".git"))
	if err != nil {
		return false
	}
	candInfo, err := os.Lstat(candidatePath)
	if err != nil {
		return false
	}
	return os.SameFile(rootInfo, candInfo)
}

func verifyConfinedNestedGitDirConfigs(
	runCtx, parentCtx context.Context,
	execPath string,
	env []string,
	resolvedRoot string,
	repos []confinedNestedGitRepo,
) (ok, timedOut, canceled bool) {
	if len(repos) == 0 {
		return true, false, false
	}
	if parentCtx != nil && parentCtx.Err() != nil {
		return false, false, errors.Is(parentCtx.Err(), context.Canceled)
	}
	cache := make(map[string][]string, len(repos))
	for _, repo := range repos {
		resolvedRepoDir, dirErr := resolveDirectoryInsideRoot(resolvedRoot, repo.repoDir)
		if dirErr != nil {
			return false, false, false
		}
		cleanGitDir := filepath.Clean(repo.gitDir)
		worktreeDirs, cached := cache[cleanGitDir]
		if !cached {
			var cfgOK bool
			worktreeDirs, cfgOK = verifyConfinedGitDirConfigFilesInternal(
				runCtx, execPath, env, resolvedRoot, cleanGitDir, true,
				func(scope, name string) bool {
					return isSafeGitSubmoduleConfigEntry(scope, name, nil)
				},
			)
			if !cfgOK {
				return checkGitRunCtxOutcome(runCtx, parentCtx)
			}
			cache[cleanGitDir] = worktreeDirs
		}
		for _, wt := range worktreeDirs {
			if wt != resolvedRepoDir {
				return false, false, false
			}
		}
	}
	return true, false, false
}

func verifyConfinedGitDirConfigFilesInternal(
	runCtx context.Context,
	execPath string,
	env []string,
	resolvedRoot, gitDir string,
	scanAllKeys bool,
	entryAllowed func(scope, name string) bool,
) (worktreeTargets []string, ok bool) {
	if resolvedRoot == "" || gitDir == "" {
		return nil, false
	}
	cleanGitDir := filepath.Clean(gitDir)
	configDirs := []string{cleanGitDir}
	if commonDir, hasCommon, commonErr := resolveConfinedGitCommonDir(resolvedRoot, cleanGitDir); commonErr != nil {
		return nil, false
	} else if hasCommon && commonDir != configDirs[0] {
		configDirs = append(configDirs, commonDir)
	}

	var fileEnv []string
	for _, cfgDir := range configDirs {
		if err := verifyConfinedGitReftableTablesList(resolvedRoot, cfgDir); err != nil {
			return nil, false
		}
		for _, baseName := range []string{"config", "config.worktree"} {
			cfgPath := filepath.Join(cfgDir, baseName)
			raw, readErr := readBoundedRegularSingleLinkFile(cfgPath, maxGitConfigStreamBytes)
			if errors.Is(readErr, os.ErrNotExist) {
				continue
			}
			if readErr != nil {
				return nil, false
			}
			if !scanAllKeys {
				needsScan := containsASCIIFold(raw, "include") ||
					containsASCIIFold(raw, "extension") ||
					containsASCIIFold(raw, "refstorage") ||
					containsASCIIFold(raw, "objectformat")
				if !needsScan {
					continue
				}
			}
			if fileEnv == nil {
				fileEnv = withIsolatedGitConfigFileEnv(env)
			}
			var sawRefStorage, sawObjectFormat, sawWorktree bool
			probeArgs := []string{"config", "--file", cfgPath, "--no-includes", "--null", "--list", "--name-only"}
			cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
			cmd.Dir, cmd.Env = resolvedRoot, fileEnv
			if !streamInspectGitConfigFileKeysWithPolicy(runCtx, cmd, func(name string) bool {
				if strings.EqualFold(name, "extensions.refstorage") {
					sawRefStorage = true
				} else if strings.EqualFold(name, "extensions.objectformat") {
					sawObjectFormat = true
				} else if scanAllKeys && strings.EqualFold(name, "core.worktree") {
					sawWorktree = true
				}
				return entryAllowed("local", name)
			}) {
				return nil, false
			}
			if sawRefStorage && !verifyConfinedGitConfigFileValuesAllowed(
				runCtx, execPath, fileEnv, resolvedRoot, cfgPath, "extensions.refstorage", isAllowedGitRefStorageValue,
			) {
				return nil, false
			}
			if sawObjectFormat && !verifyConfinedGitConfigFileValuesAllowed(
				runCtx, execPath, fileEnv, resolvedRoot, cfgPath, "extensions.objectformat", isAllowedGitObjectFormatValue,
			) {
				return nil, false
			}
			if sawWorktree {
				if !verifyConfinedGitConfigFileValuesAllowed(
					runCtx, execPath, fileEnv, resolvedRoot, cfgPath, "core.worktree",
					func(target string) bool {
						if target == "" || target != strings.TrimSpace(target) || strings.ContainsRune(target, '\x00') {
							return false
						}
						resolvedTarget, dirErr := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, cleanGitDir, target)
						if dirErr != nil {
							return false
						}
						worktreeTargets = append(worktreeTargets, resolvedTarget)
						return true
					},
				) {
					return nil, false
				}
			}
		}
	}
	return worktreeTargets, true
}

func isAllowedGitRefStorageValue(val string) bool {
	return val == "files" || val == "reftable"
}

func isAllowedGitObjectFormatValue(val string) bool {
	return val == "sha1" || val == "sha256"
}

func verifyConfinedGitConfigFileValuesAllowed(
	runCtx context.Context,
	execPath string,
	fileEnv []string,
	resolvedRoot, cfgPath, key string,
	valueAllowed func(val string) bool,
) bool {
	probeArgs := []string{"config", "--file", cfgPath, "--no-includes", "--null", "--get-all", key}
	cmd := buildDirectPrecheckCommand(execPath, hardenGitPrecheckBaseArgs(probeArgs))
	cmd.Dir, cmd.Env = resolvedRoot, fileEnv
	return streamInspectGitConfigFileNulTokens(runCtx, cmd, true, valueAllowed)
}

func resolveConfinedGitCommonDir(resolvedRoot, gitDir string) (commonDir string, present bool, err error) {
	commonFile := filepath.Join(gitDir, "commondir")
	raw, readErr := readBoundedRegularSingleLinkFile(commonFile, maxGitMetadataFileBytes)
	if errors.Is(readErr, os.ErrNotExist) {
		return "", false, nil
	}
	if readErr != nil {
		return "", false, errors.New("git commondir metadata is unsafe")
	}
	target, ok := parseSingleLineGitMetadata(raw)
	if !ok || target == "" || target != strings.TrimSpace(target) {
		return "", false, errors.New("git commondir target is invalid")
	}
	resolvedCommon, dirErr := resolveConfinedDirectoryNoLexicalClean(resolvedRoot, gitDir, target)
	if dirErr != nil {
		return "", false, errors.New("git commondir cannot be resolved safely inside confined workspace")
	}
	return filepath.Clean(resolvedCommon), true, nil
}

func withIsolatedGitConfigFileEnv(env []string) []string {
	out := make([]string, 0, len(env)+1)
	for _, entry := range env {
		key, _, ok := strings.Cut(entry, "=")
		if ok && (strings.EqualFold(key, "GIT_DIR") || strings.EqualFold(key, "GIT_WORK_TREE")) {
			continue
		}
		out = append(out, entry)
	}
	return append(out, "GIT_DIR="+os.DevNull)
}

func containsASCIIFold(haystack []byte, lowerNeedle string) bool {
	n := len(lowerNeedle)
	if n == 0 {
		return true
	}
	if len(haystack) < n {
		return false
	}
	first := lowerNeedle[0]
	limit := len(haystack) - n
	for i := 0; i <= limit; i++ {
		b := haystack[i]
		if b >= 'A' && b <= 'Z' {
			b += 'a' - 'A'
		}
		if b != first {
			continue
		}
		matched := true
		for j := 1; j < n; j++ {
			c := haystack[i+j]
			if c >= 'A' && c <= 'Z' {
				c += 'a' - 'A'
			}
			if c != lowerNeedle[j] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

func streamInspectGitConfigFileKeysWithPolicy(
	runCtx context.Context,
	cmd *exec.Cmd,
	nameAllowed func(name string) bool,
) bool {
	return streamInspectGitConfigFileNulTokens(runCtx, cmd, false, nameAllowed)
}

func streamInspectGitConfigFileNulTokens(
	runCtx context.Context,
	cmd *exec.Cmd,
	requireNonEmpty bool,
	tokenAllowed func(tok string) bool,
) bool {
	r, w, err := os.Pipe()
	if err != nil {
		return false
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
		return false
	}
	_ = w.Close()

	scanSafe := true
	entries := 0
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		reader := bufio.NewReaderSize(r, 32<<10)
		var totalBytes int64
		for {
			tok, eof, ok := readBoundedNulToken(reader, &totalBytes)
			if !ok {
				scanSafe = false
				closeRead()
				return
			}
			if eof {
				return
			}
			entries++
			if entries > maxGitConfigEntries || !tokenAllowed(tok) {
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
		return res.err == nil && scanSafe && (!requireNonEmpty || entries > 0)
	case <-runCtx.Done():
		killProcessGroup(cmd.Process)
		closeRead()
		<-waitDone
		<-scanDone
		return false
	}
}
