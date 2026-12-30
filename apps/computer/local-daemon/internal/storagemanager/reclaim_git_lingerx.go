package storagemanager

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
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

type reclaimGitConfigRunner func(ctx context.Context, dir string, env []string, args ...string) (stdout, stderr []byte, err error)

type reclaimGitStatusRunner func(ctx context.Context, dir string, extra [][2]string, args ...string) (string, error)

// verifyCleanGitWorktree inspects a verified real (non-symlink) wt* directory
// using bounded non-interactive git checks. It fails CLOSED on any error,
// untrusted/out-of-state .git pointer, dirty tracked/untracked file, stashed
// work, unpushed commit, or detached unique commit.
func verifyCleanGitWorktree(ctx context.Context, wtPath string, stateRootPath string) worktreeCleanVerdict {
	return verifyCleanGitWorktreeWithHooks(
		ctx,
		wtPath,
		stateRootPath,
		defaultReclaimGitConfigRunner,
		runBoundedGitWithConfig,
		os.Environ(),
		runtime.GOOS,
	)
}

func verifyCleanGitWorktreeWithHooks(
	ctx context.Context,
	wtPath string,
	stateRootPath string,
	configRunner reclaimGitConfigRunner,
	statusRunner reclaimGitStatusRunner,
	hostEnv []string,
	targetGOOS string,
) worktreeCleanVerdict {
	if configRunner == nil {
		configRunner = defaultReclaimGitConfigRunner
	}
	if statusRunner == nil {
		statusRunner = runBoundedGitWithConfig
	}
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
	if targetGOOS == "windows" {
		autoCRLF, cfgErr := resolveWindowsStatusAutoCRLFWithRunner(ctx, cleaned, hostEnv, configRunner, targetGOOS)
		if cfgErr != nil {
			return worktreeCleanVerdict{Clean: false, Reason: "git_config_failed"}
		}
		if autoCRLF != "" {
			statusExtra = [][2]string{{"core.autocrlf", autoCRLF}}
		}
	}
	statusOut, err := statusRunner(ctx, cleaned, statusExtra, statusArgs...)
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
	"GIT_EXTERNAL_DIFF":       {},
	"GIT_CONFIG_PARAMETERS":   {},
	"GIT_CONFIG":              {},
	"GIT_CONFIG_COUNT":        {},
	"GIT_CONFIG_GLOBAL":       {},
	"GIT_CONFIG_SYSTEM":       {},
	"GIT_CONFIG_NOSYSTEM":     {},
	"GIT_CEILING_DIRECTORIES": {},
	"GIT_DIR":                 {},
	"GIT_WORK_TREE":           {},
	"GIT_COMMON_DIR":          {},
	"GIT_INDEX_FILE":          {},
	"GIT_SSH_COMMAND":         {},
	"GIT_PAGER":               {},
	"GIT_ASKPASS":             {},
	"GIT_EXEC_PATH":           {},
	"GIT_TEMPLATE_DIR":        {},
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

func defaultReclaimGitConfigRunner(ctx context.Context, dir string, env []string, args ...string) ([]byte, []byte, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = env
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := process.Run(ctx, cmd, 500*time.Millisecond)
	return stdout.Bytes(), stderr.Bytes(), err
}

// resolveWindowsStatusAutoCRLF determines whether a Windows git status check
// needs host global/system core.autocrlf injected (because sanitizedReclaimGitEnv
// isolates GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=NUL). It refreshes per
// call under ctx, never overrides repo-local/worktree config, honors global
// precedence over system (including explicit false/off/no/0/empty), rejects
// context-dependent includeIf directives, and fails closed on any config query
// error, timeout, or unrecognized value.
func resolveWindowsStatusAutoCRLF(ctx context.Context, repoDir string, hostEnv []string) (string, error) {
	return resolveWindowsStatusAutoCRLFWithRunner(ctx, repoDir, hostEnv, defaultReclaimGitConfigRunner, runtime.GOOS)
}

func resolveWindowsStatusAutoCRLFWithRunner(
	ctx context.Context,
	repoDir string,
	hostEnv []string,
	configRunner reclaimGitConfigRunner,
	targetGOOS string,
) (string, error) {
	if configRunner == nil {
		configRunner = defaultReclaimGitConfigRunner
	}
	if ctx != nil && ctx.Err() != nil {
		return "", ctx.Err()
	}
	// Evaluate ALL enabled scopes (local, global, and system when not disabled
	// by GIT_CONFIG_NOSYSTEM) without short-circuiting so an includeIf or
	// malformed/unreadable config in any enabled scope always fails closed.
	localSet, localErr := repoLocalAutoCRLFStateWithRunner(ctx, repoDir, configRunner, targetGOOS)
	if localErr != nil {
		return "", localErr
	}
	hostVal, hostErr := resolveHostGitAutoCRLFWithRunner(ctx, hostEnv, configRunner)
	if hostErr != nil {
		return "", hostErr
	}
	if localSet {
		return "", nil
	}
	return hostVal, nil
}

// parseExactGitAutoCRLFValue validates an explicit core.autocrlf value without
// trimming quoted whitespace (matching Git's boolean + "input" semantics).
func parseExactGitAutoCRLFValue(raw string) (string, error) {
	switch strings.ToLower(raw) {
	case "true", "on", "yes", "1":
		return "true", nil
	case "input":
		return "input", nil
	case "false", "off", "no", "0", "":
		return "", nil
	default:
		return "", fmt.Errorf("unrecognized core.autocrlf value %q", raw)
	}
}

// parseNullGitConfigAutoCRLF parses NUL-terminated output from
// `git config --includes --null --get-regexp`. It distinguishes bare keys
// (no LF -> implicit true) from explicit empty values (LF followed by empty
// string -> explicit false), preserves exact whitespace, and rejects any
// includeIf.* entry when rejectIncludeIf is true.
func parseNullGitConfigAutoCRLF(stdout []byte, rejectIncludeIf bool) (val string, found bool, err error) {
	if len(stdout) == 0 {
		return "", false, nil
	}
	if stdout[len(stdout)-1] != 0 {
		return "", false, errors.New("malformed non-NUL-terminated git config output")
	}

	var (
		lastFound  bool
		lastHasVal bool
		lastVal    string
	)
	for _, rec := range bytes.Split(stdout[:len(stdout)-1], []byte{0}) {
		if len(rec) == 0 {
			continue
		}
		nl := bytes.IndexByte(rec, '\n')
		var key string
		var hasVal bool
		var rawVal string
		if nl < 0 {
			key = string(rec)
			hasVal = false
		} else {
			key = string(rec[:nl])
			hasVal = true
			rawVal = string(rec[nl+1:])
		}
		keyLower := strings.ToLower(key)
		if rejectIncludeIf && strings.HasPrefix(keyLower, "includeif.") {
			return "", false, fmt.Errorf("ambiguous conditional include directive %q in host git config", key)
		}
		if keyLower == "core.autocrlf" {
			lastFound = true
			lastHasVal = hasVal
			lastVal = rawVal
		}
	}
	if !lastFound {
		return "", false, nil
	}
	if !lastHasVal {
		return "true", true, nil
	}
	parsed, parseErr := parseExactGitAutoCRLFValue(lastVal)
	if parseErr != nil {
		return "", false, parseErr
	}
	return parsed, true, nil
}

func isBenignWindowsAlternatesWarningLine(line string) bool {
	const prefix = "warning: unable to access '"
	const suffix = "': Filename too long"
	if !strings.HasPrefix(line, prefix) || !strings.HasSuffix(line, suffix) {
		return false
	}
	inner := strings.ReplaceAll(line[len(prefix):len(line)-len(suffix)], `\`, "/")
	return inner == ".git/objects/info/alternates" || strings.HasSuffix(inner, "/.git/objects/info/alternates")
}

func isBenignLocalGitConfigStderr(stderr []byte, targetGOOS string) bool {
	normalized := strings.ReplaceAll(string(stderr), "\r\n", "\n")
	for _, rawLine := range strings.Split(normalized, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if targetGOOS != "windows" || !isBenignWindowsAlternatesWarningLine(line) {
			return false
		}
	}
	return true
}

func isBareExitCode1(err error) bool {
	// Require a bare *exec.ExitError (rejecting wrapped/joined errors such as
	// process.ErrCleanupUnconfirmed + *exec.ExitError) without using a direct
	// error type assertion so errorlint stays clean with zero suppressions.
	if err == nil || errors.Unwrap(err) != nil {
		return false
	}
	if reflect.TypeOf(err) != reflect.TypeOf((*exec.ExitError)(nil)) {
		return false
	}
	var exitErr *exec.ExitError
	return errors.As(err, &exitErr) && exitErr.ExitCode() == 1
}

func parseGitNoSystemEnv(hostEnv []string) bool {
	var raw string
	for _, entry := range hostEnv {
		key, val, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(key, "GIT_CONFIG_NOSYSTEM") {
			raw = val
		}
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// resolveHostGitAutoCRLF queries only core.autocrlf (and detects any includeIf
// directives) from global then system gitconfig (with --includes) inside a
// freshly created empty non-repo directory whose parent is set as
// GIT_CEILING_DIRECTORIES, preserving exact Git scope precedence and failing
// closed on any error, includeIf ambiguity, or malformed value.
func resolveHostGitAutoCRLF(ctx context.Context, hostEnv []string) (string, error) {
	return resolveHostGitAutoCRLFWithRunner(ctx, hostEnv, defaultReclaimGitConfigRunner)
}

func resolveHostGitAutoCRLFWithRunner(ctx context.Context, hostEnv []string, configRunner reclaimGitConfigRunner) (string, error) {
	if configRunner == nil {
		configRunner = defaultReclaimGitConfigRunner
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return "", ctx.Err()
	}
	cmdCtx, cancel := context.WithTimeout(ctx, gitInspectTimeout)
	defer cancel()

	// Create an ephemeral empty directory and set GIT_CEILING_DIRECTORIES to its
	// parent (Git does not exclude cmd.Dir itself from discovery) so no .git
	// inside os.TempDir() or any ancestor can ever be discovered.
	neutralDir, mkErr := os.MkdirTemp("", "linger-gitcfg-*")
	if mkErr != nil {
		return "", fmt.Errorf("create neutral git config dir: %w", mkErr)
	}
	defer func() { _ = os.RemoveAll(neutralDir) }()
	neutralDir = filepath.Clean(neutralDir)

	env := make([]string, 0, len(hostEnv)+6)
	for _, entry := range hostEnv {
		key, _, _ := strings.Cut(entry, "=")
		upper := strings.ToUpper(key)
		switch upper {
		case "GIT_EXTERNAL_DIFF", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG", "GIT_CONFIG_COUNT",
			"GIT_CEILING_DIRECTORIES", "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR",
			"GIT_INDEX_FILE", "GIT_SSH_COMMAND", "GIT_PAGER", "GIT_ASKPASS",
			"GIT_EXEC_PATH", "GIT_TEMPLATE_DIR":
			continue
		}
		if strings.HasPrefix(upper, "GIT_CONFIG_KEY_") || strings.HasPrefix(upper, "GIT_CONFIG_VALUE_") {
			continue
		}
		env = append(env, entry)
	}
	env = append(env,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_PAGER=cat",
		"GIT_ASKPASS=",
		"LC_ALL=C",
		"GIT_CEILING_DIRECTORIES="+filepath.Dir(neutralDir),
	)

	queryScope := func(scope string) (val string, found bool, err error) {
		stdout, stderr, runErr := configRunner(cmdCtx, neutralDir, env,
			"--no-pager",
			"-c", "core.fsmonitor=false",
			"-c", "core.hooksPath="+os.DevNull,
			"-c", "core.pager=cat",
			"-c", "diff.external=",
			"-c", "core.sshCommand=false",
			"-c", "credential.helper=",
			"-c", "protocol.ext.allow=never",
			"config", scope, "--includes", "--null", "--get-regexp", `^(core\.autocrlf$|includeif\.)`,
		)
		if cmdCtx.Err() != nil {
			return "", false, cmdCtx.Err()
		}
		if runErr == nil {
			if strings.TrimSpace(string(stderr)) != "" {
				return "", false, fmt.Errorf("unexpected stderr from %s git config query", scope)
			}
			parsed, matched, parseErr := parseNullGitConfigAutoCRLF(stdout, true)
			if parseErr != nil {
				return "", false, parseErr
			}
			if !matched {
				return "", false, fmt.Errorf("unexpected empty match from %s git config query", scope)
			}
			return parsed, true, nil
		}
		if isBareExitCode1(runErr) && strings.TrimSpace(string(stderr)) == "" && len(stdout) == 0 {
			return "", false, nil
		}
		return "", false, fmt.Errorf("query %s core.autocrlf: %w", scope, runErr)
	}

	// Query BOTH global and enabled system scopes without short-circuiting so an
	// includeIf or error in --system is never masked by an explicit --global value.
	globalVal, globalFound, globalErr := queryScope("--global")
	if globalErr != nil {
		return "", globalErr
	}
	var systemVal string
	var systemFound bool
	if !parseGitNoSystemEnv(hostEnv) {
		var systemErr error
		systemVal, systemFound, systemErr = queryScope("--system")
		if systemErr != nil {
			return "", systemErr
		}
	}
	if globalFound {
		return globalVal, nil
	}
	if systemFound {
		return systemVal, nil
	}
	return "", nil
}

// repoLocalAutoCRLFStateWithRunner reports whether the repository's own
// local/worktree git config defines a valid core.autocrlf (exit 0 with valid
// matched value and allowed stderr -> true, bare exit 1 with empty stdout and
// allowed stderr -> false). Any includeIf, invalid local value, unexpected
// stderr, joined process-cleanup error, or timeout fails closed.
func repoLocalAutoCRLFStateWithRunner(
	ctx context.Context,
	repoDir string,
	configRunner reclaimGitConfigRunner,
	targetGOOS string,
) (localSet bool, err error) {
	if configRunner == nil {
		configRunner = defaultReclaimGitConfigRunner
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return false, ctx.Err()
	}
	cmdCtx, cancel := context.WithTimeout(ctx, gitInspectTimeout)
	defer cancel()

	cleanDir := filepath.Clean(repoDir)
	env := sanitizedReclaimGitEnv()
	if parent := filepath.Dir(cleanDir); parent != "" && parent != cleanDir {
		env = append(env, "GIT_CEILING_DIRECTORIES="+parent)
	}

	stdout, stderr, runErr := configRunner(cmdCtx, cleanDir, env,
		"--no-pager", "--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "core.hooksPath="+os.DevNull,
		"-c", "core.pager=cat",
		"-c", "diff.external=",
		"-c", "core.sshCommand=false",
		"-c", "credential.helper=",
		"-c", "protocol.ext.allow=never",
		"config", "--includes", "--null", "--get-regexp", `^(core\.autocrlf$|includeif\.)`,
	)
	if cmdCtx.Err() != nil {
		return false, cmdCtx.Err()
	}
	if runErr == nil {
		if !isBenignLocalGitConfigStderr(stderr, targetGOOS) {
			return false, errors.New("unexpected stderr from repo-local git config query")
		}
		_, found, parseErr := parseNullGitConfigAutoCRLF(stdout, true)
		if parseErr != nil {
			return false, fmt.Errorf("invalid repo-local core.autocrlf: %w", parseErr)
		}
		if !found {
			return false, errors.New("unexpected empty repo-local core.autocrlf output")
		}
		return true, nil
	}
	if isBareExitCode1(runErr) && isBenignLocalGitConfigStderr(stderr, targetGOOS) && len(stdout) == 0 {
		return false, nil
	}
	return false, fmt.Errorf("query repo-local core.autocrlf: %w", runErr)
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
