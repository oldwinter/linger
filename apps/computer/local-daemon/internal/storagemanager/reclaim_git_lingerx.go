package storagemanager

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	gitInspectTimeout      = 5 * time.Second
	maxGitPointerFileBytes = 4096
)

type worktreeCleanVerdict struct {
	Clean  bool
	Reason string
}

// verifyCleanGitWorktree inspects a verified real (non-symlink) wt* directory
// using bounded non-interactive git checks. It fails CLOSED on any error,
// untrusted/out-of-state .git pointer, dirty tracked/untracked file, stashed
// work, unpushed commit, or detached unique commit.
func verifyCleanGitWorktree(ctx context.Context, wtPath string, stateRootPath string) worktreeCleanVerdict {
	cleaned := filepath.Clean(wtPath)
	if cleaned == "" || !filepath.IsAbs(cleaned) {
		return worktreeCleanVerdict{Clean: false, Reason: "invalid_path"}
	}
	info, err := os.Lstat(cleaned)
	if err != nil || isSymlinkOrReparse(info) || !info.IsDir() {
		return worktreeCleanVerdict{Clean: false, Reason: "not_real_directory"}
	}
	// Verify .git entry exists, is not a symlink, and if it is a regular
	// gitdir pointer file, points strictly inside stateRootPath with a valid
	// mutual back-pointer.
	dotGitPath := filepath.Join(cleaned, ".git")
	dotGitInfo, dotGitErr := os.Lstat(dotGitPath)
	if dotGitErr != nil {
		return worktreeCleanVerdict{Clean: false, Reason: "missing_or_unsafe_git_metadata"}
	}
	if ok, reason := verifyGitMetadataConfined(cleaned, dotGitPath, dotGitInfo, stateRootPath); !ok {
		return worktreeCleanVerdict{Clean: false, Reason: reason}
	}

	// 1. Confirm git recognizes this exact directory as a work tree.
	insideOut, err := runBoundedGit(ctx, cleaned, "rev-parse", "--is-inside-work-tree")
	if err != nil || strings.TrimSpace(insideOut) != "true" {
		return worktreeCleanVerdict{Clean: false, Reason: "not_git_worktree"}
	}

	// 2. Working tree and index MUST be completely clean (zero staged, unstaged, or untracked files).
	statusArgs := []string{"status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"}
	var statusExtra [][2]string
	if runtime.GOOS == "windows" {
		if hostAutoCRLF := hostWindowsGitAutoCRLF(); hostAutoCRLF != "" {
			if unset, ok := repoLocalAutoCRLFUnset(ctx, cleaned); ok && unset {
				statusExtra = [][2]string{{"core.autocrlf", hostAutoCRLF}}
			}
		}
	}
	statusOut, err := runBoundedGitWithConfig(ctx, cleaned, statusExtra, statusArgs...)
	if err != nil {
		return worktreeCleanVerdict{Clean: false, Reason: "git_status_failed"}
	}
	if strings.TrimSpace(statusOut) != "" {
		return worktreeCleanVerdict{Clean: false, Reason: "dirty_working_tree"}
	}

	// Removing a standalone clone also removes its other branches, tags
	// and the metadata of any linked worktrees it owns.
	if dotGitInfo.IsDir() {
		if _, err := os.Lstat(filepath.Join(dotGitPath, "worktrees")); !errors.Is(err, os.ErrNotExist) {
			return worktreeCleanVerdict{Reason: "linked_worktrees"}
		}
		local, err := runBoundedGit(ctx, cleaned, "rev-list", "--max-count=1", "--branches", "--tags", "--not", "--remotes")
		if err != nil || strings.TrimSpace(local) != "" {
			return worktreeCleanVerdict{Reason: "unpublished_refs"}
		}
	}

	// 3. Stashes count as unsaved local work and must block cleanup.
	stashOut, err := runBoundedGit(ctx, cleaned, "stash", "list")
	if err != nil || strings.TrimSpace(stashOut) != "" {
		return worktreeCleanVerdict{Clean: false, Reason: "has_stash"}
	}

	// 4. HEAD must resolve to a valid commit.
	headSHA, err := runBoundedGit(ctx, cleaned, "rev-parse", "--verify", "HEAD")
	if err != nil || strings.TrimSpace(headSHA) == "" {
		return worktreeCleanVerdict{Clean: false, Reason: "unresolvable_head"}
	}

	// 5. Verify zero unpushed / unique commits against a verifiable remote ref.
	// Preferred check: upstream tracking branch exists and points to a remote
	// ref (refs/remotes/...) with rev-list @{u}..HEAD == 0.
	upstreamFullRef, upstreamErr := runBoundedGit(ctx, cleaned, "rev-parse", "--symbolic-full-name", "@{u}")
	upstreamFullRef = strings.TrimSpace(upstreamFullRef)
	if upstreamErr == nil && strings.HasPrefix(upstreamFullRef, "refs/remotes/") {
		aheadOut, aheadErr := runBoundedGit(ctx, cleaned, "rev-list", "--count", "@{u}..HEAD")
		if aheadErr != nil {
			return worktreeCleanVerdict{Clean: false, Reason: "upstream_rev_list_failed"}
		}
		ahead, parseErr := strconv.Atoi(strings.TrimSpace(aheadOut))
		if parseErr != nil || ahead != 0 {
			return worktreeCleanVerdict{Clean: false, Reason: "unpushed_commits"}
		}
		return worktreeCleanVerdict{Clean: true}
	}

	// Fallback check when no remote upstream is configured (e.g. detached HEAD
	// or a branch pushed to a remote without local tracking config): HEAD MUST
	// be reachable from a genuine remote-tracking ref under refs/remotes/.
	// Purely local branches under refs/heads/ NEVER qualify.
	refsOut, refsErr := runBoundedGit(ctx, cleaned, "for-each-ref", "--contains", "HEAD", "--format=%(refname)", "refs/remotes/")
	if refsErr != nil {
		return worktreeCleanVerdict{Clean: false, Reason: "no_remote_or_upstream_ref"}
	}
	for _, rawLine := range strings.Split(refsOut, "\n") {
		ref := strings.TrimSpace(rawLine)
		if strings.HasPrefix(ref, "refs/remotes/") {
			return worktreeCleanVerdict{Clean: true}
		}
	}

	return worktreeCleanVerdict{Clean: false, Reason: "no_remote_or_upstream_ref"}
}

func verifyGitMetadataConfined(wtPath string, dotGitPath string, dotGitInfo os.FileInfo, stateRootPath string) (bool, string) {
	if isSymlinkOrReparse(dotGitInfo) {
		return false, "missing_or_unsafe_git_metadata"
	}
	if dotGitInfo.IsDir() {
		// Self-contained clone inside wt*.
		return true, ""
	}
	if !dotGitInfo.Mode().IsRegular() {
		return false, "missing_or_unsafe_git_metadata"
	}

	cleanedStateRoot := filepath.Clean(strings.TrimSpace(stateRootPath))
	if cleanedStateRoot == "" || !filepath.IsAbs(cleanedStateRoot) {
		return false, "gitdir_outside_state_root"
	}
	resolvedStateRoot, err := filepath.EvalSymlinks(cleanedStateRoot)
	if err != nil || strings.TrimSpace(resolvedStateRoot) == "" {
		return false, "gitdir_outside_state_root"
	}

	line, err := readBoundedSingleLine(dotGitPath, dotGitInfo, maxGitPointerFileBytes)
	if err != nil || !strings.HasPrefix(line, "gitdir:") {
		return false, "untrusted_gitdir_pointer"
	}
	targetRaw := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
	if targetRaw == "" {
		return false, "untrusted_gitdir_pointer"
	}
	targetPath := targetRaw
	if !filepath.IsAbs(targetPath) {
		targetPath = filepath.Join(wtPath, targetPath)
	}
	targetPath = filepath.Clean(targetPath)

	resolvedGitDir, err := filepath.EvalSymlinks(targetPath)
	if err != nil || strings.TrimSpace(resolvedGitDir) == "" {
		return false, "untrusted_gitdir_pointer"
	}
	resolvedGitDirInfo, err := os.Lstat(resolvedGitDir)
	if err != nil || isSymlinkOrReparse(resolvedGitDirInfo) || !resolvedGitDirInfo.IsDir() {
		return false, "untrusted_gitdir_pointer"
	}
	if !isStrictPathWithin(resolvedStateRoot, resolvedGitDir) {
		return false, "gitdir_outside_state_root"
	}

	// Verify mutual worktree ownership: <resolvedGitDir>/gitdir must exist as
	// a regular non-symlink file resolving back to this exact <wt>/.git file.
	backPtrPath := filepath.Join(resolvedGitDir, "gitdir")
	backPtrInfo, err := os.Lstat(backPtrPath)
	if err != nil || isSymlinkOrReparse(backPtrInfo) || !backPtrInfo.Mode().IsRegular() {
		return false, "untrusted_gitdir_pointer"
	}
	backLine, err := readBoundedSingleLine(backPtrPath, backPtrInfo, maxGitPointerFileBytes)
	if err != nil || backLine == "" {
		return false, "untrusted_gitdir_pointer"
	}
	backTarget := backLine
	if !filepath.IsAbs(backTarget) {
		backTarget = filepath.Join(resolvedGitDir, backTarget)
	}
	backTarget = filepath.Clean(backTarget)
	backTargetInfo, err := os.Lstat(backTarget)
	if err != nil || isSymlinkOrReparse(backTargetInfo) || !backTargetInfo.Mode().IsRegular() {
		return false, "untrusted_gitdir_pointer"
	}
	if !os.SameFile(dotGitInfo, backTargetInfo) {
		return false, "untrusted_gitdir_pointer"
	}

	// If commondir is present (standard linked git worktrees), verify it is
	// also a regular non-symlink file resolving strictly inside stateRootPath.
	commonDirPtrPath := filepath.Join(resolvedGitDir, "commondir")
	if commonInfo, cErr := os.Lstat(commonDirPtrPath); cErr == nil {
		if isSymlinkOrReparse(commonInfo) || !commonInfo.Mode().IsRegular() {
			return false, "untrusted_gitdir_pointer"
		}
		commonLine, cReadErr := readBoundedSingleLine(commonDirPtrPath, commonInfo, maxGitPointerFileBytes)
		if cReadErr != nil || commonLine == "" {
			return false, "untrusted_gitdir_pointer"
		}
		commonTarget := commonLine
		if !filepath.IsAbs(commonTarget) {
			commonTarget = filepath.Join(resolvedGitDir, commonTarget)
		}
		resolvedCommonDir, cEvalErr := filepath.EvalSymlinks(filepath.Clean(commonTarget))
		if cEvalErr != nil || !isStrictPathWithin(resolvedStateRoot, resolvedCommonDir) {
			return false, "gitdir_outside_state_root"
		}
	} else if !errors.Is(cErr, fs.ErrNotExist) {
		return false, "untrusted_gitdir_pointer"
	}

	return true, ""
}

func readBoundedSingleLine(path string, expectedInfo os.FileInfo, maxBytes int64) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || !os.SameFile(expectedInfo, fi) {
		return "", errors.New("git pointer changed or not a regular file")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return "", err
	}
	if len(raw) == 0 || int64(len(raw)) > maxBytes || bytes.IndexByte(raw, 0) >= 0 {
		return "", errors.New("invalid git pointer content")
	}
	line := strings.TrimRight(string(raw), "\r\n")
	if line == "" || strings.ContainsAny(line, "\r\n") {
		return "", errors.New("empty or multi-line git pointer")
	}
	return line, nil
}

func isStrictPathWithin(parent, child string) bool {
	p := filepath.Clean(parent)
	c := filepath.Clean(child)
	if p == "" || c == "" || !filepath.IsAbs(p) || !filepath.IsAbs(c) {
		return false
	}
	if runtime.GOOS == "windows" {
		p = strings.ToLower(p)
		c = strings.ToLower(c)
	}
	rel, err := filepath.Rel(p, c)
	if err != nil {
		return false
	}
	if rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

var strippedReclaimGitEnvKeys = map[string]struct{}{
	"GIT_EXTERNAL_DIFF":     {},
	"GIT_CONFIG_PARAMETERS": {},
	"GIT_CONFIG":            {},
	"GIT_CONFIG_COUNT":      {},
	"GIT_CONFIG_GLOBAL":     {},
	"GIT_CONFIG_SYSTEM":     {},
	"GIT_CONFIG_NOSYSTEM":   {},
	"GIT_DIR":               {},
	"GIT_WORK_TREE":         {},
	"GIT_COMMON_DIR":        {},
	"GIT_INDEX_FILE":        {},
	"GIT_SSH_COMMAND":       {},
	"GIT_PAGER":             {},
	"GIT_ASKPASS":           {},
	"GIT_EXEC_PATH":         {},
	"GIT_TEMPLATE_DIR":      {},
}

func sanitizedReclaimGitEnv() []string {
	return sanitizedReclaimGitEnvWithConfig(nil)
}

func sanitizedReclaimGitEnvWithConfig(extra [][2]string) []string {
	raw := os.Environ()
	env := make([]string, 0, len(raw)+16)
	for _, entry := range raw {
		key, _, _ := strings.Cut(entry, "=")
		upper := strings.ToUpper(key)
		if _, strip := strippedReclaimGitEnvKeys[upper]; strip {
			continue
		}
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			continue
		}
		env = append(env, entry)
	}
	env = append(env,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
		"GIT_PAGER=cat",
		"GIT_ASKPASS=",
		"GCM_INTERACTIVE=never",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"LC_ALL=C",
	)

	cfg := make([][2]string, 0, len(extra)+1)
	if runtime.GOOS == "windows" {
		hasLongPaths := false
		for _, pair := range extra {
			if strings.EqualFold(pair[0], "core.longpaths") {
				hasLongPaths = true
				break
			}
		}
		if !hasLongPaths {
			cfg = append(cfg, [2]string{"core.longpaths", "true"})
		}
	}
	cfg = append(cfg, extra...)
	if len(cfg) > 0 {
		env = append(env, "GIT_CONFIG_COUNT="+strconv.Itoa(len(cfg)))
		for i, pair := range cfg {
			env = append(env,
				"GIT_CONFIG_KEY_"+strconv.Itoa(i)+"="+pair[0],
				"GIT_CONFIG_VALUE_"+strconv.Itoa(i)+"="+pair[1],
			)
		}
	}
	return env
}

var (
	hostWinAutoCRLFOnce sync.Once
	hostWinAutoCRLFVal  string
)

// hostWindowsGitAutoCRLF reads only the host's configured core.autocrlf from
// global then system gitconfig outside any untrusted worktree (cached once per
// process) so clean Windows checkouts created under Git for Windows' default
// core.autocrlf=true are not misclassified as dirty while keeping
// GIT_CONFIG_NOSYSTEM/GLOBAL isolation.
func hostWindowsGitAutoCRLF() string {
	if runtime.GOOS != "windows" {
		return ""
	}
	hostWinAutoCRLFOnce.Do(func() {
		cmdCtx, cancel := context.WithTimeout(context.Background(), gitInspectTimeout)
		defer cancel()

		raw := os.Environ()
		env := make([]string, 0, len(raw)+4)
		for _, entry := range raw {
			key, _, _ := strings.Cut(entry, "=")
			upper := strings.ToUpper(key)
			switch upper {
			case "GIT_EXTERNAL_DIFF", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG", "GIT_CONFIG_COUNT",
				"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
				"GIT_SSH_COMMAND", "GIT_PAGER", "GIT_ASKPASS", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR":
				continue
			}
			if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
				continue
			}
			env = append(env, entry)
		}
		env = append(env, "GIT_TERMINAL_PROMPT=0", "GIT_PAGER=cat", "GIT_ASKPASS=", "LC_ALL=C")

		for _, scope := range []string{"--global", "--system"} {
			cmd := exec.CommandContext(cmdCtx, "git",
				"--no-pager",
				"-c", "core.fsmonitor=false",
				"-c", "core.hooksPath="+os.DevNull,
				"-c", "core.pager=cat",
				"-c", "diff.external=",
				"-c", "core.sshCommand=false",
				"-c", "credential.helper=",
				"-c", "protocol.ext.allow=never",
				"config", scope, "--get", "core.autocrlf",
			)
			cmd.Dir = os.TempDir()
			cmd.Env = env
			var stdout bytes.Buffer
			cmd.Stdout = &stdout
			if err := process.Run(cmdCtx, cmd, 500*time.Millisecond); err != nil {
				continue
			}
			val := strings.ToLower(strings.TrimSpace(stdout.String()))
			switch val {
			case "true", "input":
				hostWinAutoCRLFVal = val
				return
			case "false":
				hostWinAutoCRLFVal = ""
				return
			}
		}
	})
	return hostWinAutoCRLFVal
}

// repoLocalAutoCRLFUnset reports whether the repository's own local/worktree
// git config leaves core.autocrlf unset (git config --get exits 1). It fails
// closed (ok=false) on any other error so explicit repo-local config or broken
// repositories are never overridden.
func repoLocalAutoCRLFUnset(ctx context.Context, dir string) (unset bool, ok bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(ctx, gitInspectTimeout)
	defer cancel()

	cmd := exec.CommandContext(cmdCtx, "git",
		"--no-pager", "--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath="+os.DevNull,
		"-c", "core.pager=cat",
		"-c", "diff.external=",
		"-c", "core.sshCommand=false",
		"-c", "credential.helper=",
		"-c", "protocol.ext.allow=never",
		"config", "--includes", "--get", "core.autocrlf",
	)
	cmd.Dir = dir
	cmd.Env = sanitizedReclaimGitEnv()
	err := process.Run(cmdCtx, cmd, 500*time.Millisecond)
	if err == nil {
		return false, true
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
		return true, true
	}
	return false, false
}

func runBoundedGit(ctx context.Context, dir string, args ...string) (string, error) {
	return runBoundedGitWithConfig(ctx, dir, nil, args...)
}

func runBoundedGitWithConfig(ctx context.Context, dir string, extra [][2]string, args ...string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cmdCtx, cancel := context.WithTimeout(ctx, gitInspectTimeout)
	defer cancel()

	env := sanitizedReclaimGitEnvWithConfig(extra)
	fullArgs, err := readonlygit.Args(cmdCtx, dir, env, args)
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(cmdCtx, "git", fullArgs...)
	cmd.Dir = dir
	process.Prepare(cmd)
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(cmdCtx.Err(), context.DeadlineExceeded) {
			return "", cmdCtx.Err()
		}
		return "", err
	}
	return stdout.String(), nil
}
