package lookaroundprobe

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	perm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/readonlygit"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/precheck"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// MinTimeout is the lowest allowed Stage-0 probe timeout.
	MinTimeout = 500 * time.Millisecond
	// DefaultTimeout bounds one Stage-0 workspace fingerprint probe.
	DefaultTimeout = 10 * time.Second
	// MaxTimeout is the hard upper bound for a Stage-0 probe.
	MaxTimeout = 15 * time.Second

	maxDiscoveredRepos  = 16
	maxGHRepos          = 5
	maxDirDigestEntries = 256
	perGitCmdTimeout    = 2500 * time.Millisecond
	// Windows Git process creation under antivirus and Job Object overhead
	// needs a wider per-command budget and lower spawn concurrency to avoid
	// self-inflicted timeout storms across multi-repo workspaces.
	windowsPerGitCmdTimeout       = 6 * time.Second
	defaultMaxGitProbeConcurrency = 6
	windowsMaxGitProbeConcurrency = 3
	perGHCmdTimeout               = 3 * time.Second
	minRemainingForGH             = 1500 * time.Millisecond
	maxCmdOutputBytes             = 256 * 1024
)

func platformMaxGitProbeConcurrency() int {
	if runtime.GOOS == "windows" {
		return windowsMaxGitProbeConcurrency
	}
	return defaultMaxGitProbeConcurrency
}

func platformPerGitCmdTimeout() time.Duration {
	if runtime.GOOS == "windows" {
		return windowsPerGitCmdTimeout
	}
	return perGitCmdTimeout
}

type probeDeps struct {
	maxGitConcurrency int
	perGitTimeout     time.Duration
	perGHTimeout      time.Duration
	prepareGit        func(ctx context.Context, timeout time.Duration, dir string, env []string) (*readonlygit.Prepared, error)
	runGit            func(ctx context.Context, timeout time.Duration, dir string, env []string, prepared *readonlygit.Prepared, args ...string) ([]byte, error)
	lookPathGH        func() (string, error)
	runGH             func(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error)
}

func defaultProbeDeps() probeDeps {
	return probeDeps{
		maxGitConcurrency: platformMaxGitProbeConcurrency(),
		perGitTimeout:     platformPerGitCmdTimeout(),
		perGHTimeout:      perGHCmdTimeout,
		prepareGit:        defaultPrepareGit,
		runGit:            defaultRunPreparedGit,
		lookPathGH:        func() (string, error) { return exec.LookPath("gh") },
		runGH:             defaultRunGH,
	}
}

var ghSlugPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// Request configures one read-only Stage-0 Look Around fingerprint probe.
type Request struct {
	GrantRoot  string
	ScopeRepos []string
	CheckWake  bool
	IncludeGH  bool
	Timeout    time.Duration
	// CheckWakeFn optionally overrides host wake detection in unit tests.
	CheckWakeFn func(ctx context.Context) WakeStatus
}

// Result reports the deterministic Stage-0 probe outcome.
type Result struct {
	Awake                bool
	WakeReason           string
	WorkspaceFingerprint string
	RepoCount            int
	GHDigestIncluded     bool
	Detail               string
	DurationMs           int64
}

type repoFingerprintEntry struct {
	RelPath      string `json:"rel_path"`
	Head         string `json:"head"`
	StatusSHA256 string `json:"status_sha256"`
	RefsSHA256   string `json:"refs_sha256"`
}

type ghRepoDigest struct {
	Repo         string `json:"repo"`
	PRsSHA256    string `json:"prs_sha256"`
	IssuesSHA256 string `json:"issues_sha256"`
}

type probeDigestPayload struct {
	Version   int                    `json:"v"`
	Repos     []repoFingerprintEntry `json:"repos"`
	DirDigest string                 `json:"dir_digest,omitempty"`
	GH        []ghRepoDigest         `json:"gh,omitempty"`
}

// Run executes a strictly read-only, shell-free Stage-0 fingerprint and
// wake-state probe inside req.GrantRoot.
func Run(ctx context.Context, req Request) (Result, error) {
	return runWithDeps(ctx, req, defaultProbeDeps())
}

func runWithDeps(ctx context.Context, req Request, deps probeDeps) (Result, error) {
	if deps.maxGitConcurrency <= 0 {
		deps.maxGitConcurrency = platformMaxGitProbeConcurrency()
	}
	if deps.perGitTimeout <= 0 {
		deps.perGitTimeout = platformPerGitCmdTimeout()
	}
	if deps.perGHTimeout <= 0 {
		deps.perGHTimeout = perGHCmdTimeout
	}
	if deps.prepareGit == nil {
		deps.prepareGit = defaultPrepareGit
	}
	if deps.runGit == nil {
		deps.runGit = defaultRunPreparedGit
	}
	if deps.lookPathGH == nil {
		deps.lookPathGH = func() (string, error) { return exec.LookPath("gh") }
	}
	if deps.runGH == nil {
		deps.runGH = defaultRunGH
	}

	started := time.Now()
	timeout := clampTimeout(req.Timeout)
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	if req.CheckWake {
		wakeFn := req.CheckWakeFn
		if wakeFn == nil {
			wakeFn = CheckWakeState
		}
		wake := wakeFn(probeCtx)
		if !wake.Awake {
			reason := strings.TrimSpace(wake.Reason)
			if reason == "" {
				reason = "host_asleep"
			}
			return Result{
				Awake:      false,
				WakeReason: reason,
				Detail:     "host is asleep or in dark wake; skipped Stage-0 probe",
				DurationMs: time.Since(started).Milliseconds(),
			}, nil
		}
	}

	resolvedRoot, err := resolveAuthorizedRoot(req.GrantRoot)
	if err != nil {
		return Result{}, err
	}

	scopeSlugs := extractGitHubSlugs(req.ScopeRepos)
	scopeNames := extractScopeRepoNames(req.ScopeRepos)
	repoDirs := discoverGitRepos(resolvedRoot, scopeNames)

	repoEntries := make([]repoFingerprintEntry, len(repoDirs))
	if len(repoDirs) > 0 {
		gitEnv := sanitizedReadOnlyCommandEnv()
		gitSem := make(chan struct{}, deps.maxGitConcurrency)
		repoCtx, cancelRepos := context.WithCancel(probeCtx)
		defer cancelRepos()

		var (
			repoWG   sync.WaitGroup
			errMu    sync.Mutex
			firstErr error
		)
		for i, repoDir := range repoDirs {
			if repoCtx.Err() != nil {
				break
			}
			rel, relErr := filepath.Rel(resolvedRoot, repoDir)
			if relErr != nil {
				rel = "."
			}
			repoWG.Add(1)
			go func(idx int, dir, relSlash string) {
				defer repoWG.Done()
				if repoCtx.Err() != nil {
					return
				}
				entry, probeErr := probeGitRepoBounded(repoCtx, gitSem, gitEnv, dir, relSlash, deps)
				if probeErr != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = probeErr
						cancelRepos()
					}
					errMu.Unlock()
					return
				}
				repoEntries[idx] = entry
			}(i, repoDir, filepath.ToSlash(rel))
		}
		repoWG.Wait()
		if firstErr != nil {
			return Result{}, firstErr
		}
		if probeCtx.Err() != nil {
			return Result{}, fmt.Errorf("look around probe incomplete: %w", probeCtx.Err())
		}
	}

	if probeCtx.Err() != nil {
		return Result{}, probeCtx.Err()
	}

	payload := probeDigestPayload{
		Version: 1,
		Repos:   repoEntries,
	}
	if len(repoEntries) == 0 {
		payload.DirDigest = hashWorkspaceDirEntries(resolvedRoot)
	}

	ghIncluded := false
	if req.IncludeGH && len(scopeSlugs) > 0 && hasRemainingBudget(probeCtx, minRemainingForGH) {
		if _, lookErr := deps.lookPathGH(); lookErr == nil {
			ghDigests, ghErr := probeGitHubDigests(probeCtx, scopeSlugs, deps)
			if ghErr != nil {
				return Result{}, ghErr
			}
			if len(ghDigests) > 0 {
				payload.GH = ghDigests
				ghIncluded = true
			}
		}
	}
	if probeCtx.Err() != nil {
		return Result{}, probeCtx.Err()
	}

	canonical, err := json.Marshal(payload)
	if err != nil {
		return Result{}, fmt.Errorf("marshal look around probe digest: %w", err)
	}
	sum := sha256.Sum256(canonical)
	return Result{
		Awake:                true,
		WorkspaceFingerprint: hex.EncodeToString(sum[:]),
		RepoCount:            len(repoEntries),
		GHDigestIncluded:     ghIncluded,
		DurationMs:           time.Since(started).Milliseconds(),
	}, nil
}

func clampTimeout(d time.Duration) time.Duration {
	if d <= 0 {
		return DefaultTimeout
	}
	if d < MinTimeout {
		return MinTimeout
	}
	if d > MaxTimeout {
		return MaxTimeout
	}
	return d
}

func hasRemainingBudget(ctx context.Context, minBudget time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return true
	}
	return time.Until(deadline) >= minBudget
}

func resolveAuthorizedRoot(grantRoot string) (string, error) {
	trimmed := strings.TrimSpace(grantRoot)
	if trimmed == "" {
		return "", errors.New("workspace grant root path is required")
	}
	confined, err := precheck.ConfinePath(trimmed, ".")
	if err != nil {
		return "", fmt.Errorf("resolve workspace grant root: %w", err)
	}
	return confined, nil
}

func discoverGitRepos(resolvedRoot string, scopeNames map[string]bool) []string {
	var allRepos []string
	if hasGitDir(resolvedRoot) {
		allRepos = append(allRepos, resolvedRoot)
	}
	entries, err := os.ReadDir(resolvedRoot)
	if err == nil {
		names := make([]string, 0, len(entries))
		for _, entry := range entries {
			name := entry.Name()
			if name == "" || strings.HasPrefix(name, ".") || name == "node_modules" {
				continue
			}
			if perm.IsProtectedWorkspacePath(name) {
				continue
			}
			names = append(names, name)
		}
		slices.Sort(names)
		for _, name := range names {
			if len(allRepos) >= maxDiscoveredRepos {
				break
			}
			candidate, confineErr := precheck.ConfinePath(resolvedRoot, name)
			if confineErr != nil {
				continue
			}
			info, statErr := os.Stat(candidate)
			if statErr != nil || !info.IsDir() {
				continue
			}
			if hasGitDir(candidate) {
				allRepos = append(allRepos, candidate)
			}
		}
	}
	if len(scopeNames) == 0 || len(allRepos) <= 1 {
		return allRepos
	}
	var matched []string
	for _, repoDir := range allRepos {
		base := strings.ToLower(filepath.Base(repoDir))
		if scopeNames[base] {
			matched = append(matched, repoDir)
		}
	}
	if len(matched) > 0 {
		return matched
	}
	return allRepos
}

func hasGitDir(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}

func acquireProbeSlot(ctx context.Context, sem chan struct{}) bool {
	if sem == nil {
		return ctx.Err() == nil
	}
	select {
	case sem <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func isContextTerminationError(err error) bool {
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

func isUnbornHeadExit(err error) bool {
	if err == nil || isContextTerminationError(err) {
		return false
	}
	var exitErr *exec.ExitError
	return errors.As(err, &exitErr) && exitErr.ExitCode() == 1
}

// verifyUnbornHead confirms HEAD is a genuine unborn branch rather than a
// corrupt/empty branch ref file, invalid symbolic ref, or detached broken HEAD.
func verifyUnbornHead(
	ctx context.Context,
	sem chan struct{},
	env []string,
	repoDir, relPath string,
	prepared *readonlygit.Prepared,
	refsOut []byte,
	deps probeDeps,
) error {
	runStep := func(args ...string) ([]byte, error) {
		if !acquireProbeSlot(ctx, sem) {
			return nil, ctx.Err()
		}
		defer func() {
			if sem != nil {
				<-sem
			}
		}()
		return deps.runGit(ctx, deps.perGitTimeout, repoDir, env, prepared, args...)
	}

	symOut, symErr := runStep("symbolic-ref", "--quiet", "HEAD")
	if symErr != nil {
		return fmt.Errorf("verify unborn HEAD symbolic-ref for %s: %w", relPath, symErr)
	}
	symRef := strings.TrimSpace(string(symOut))
	if !strings.HasPrefix(symRef, "refs/heads/") {
		return fmt.Errorf("HEAD for %s points to non-branch ref %q", relPath, symRef)
	}
	if _, fmtErr := runStep("check-ref-format", symRef); fmtErr != nil {
		return fmt.Errorf("invalid symbolic HEAD ref %q for %s: %w", symRef, relPath, fmtErr)
	}
	for line := range strings.SplitSeq(string(refsOut), "\n") {
		if strings.HasPrefix(line, symRef+" ") {
			return fmt.Errorf("branch ref %s exists despite unresolved HEAD for %s", symRef, relPath)
		}
	}
	commonOut, commonErr := runStep("rev-parse", "--git-common-dir")
	if commonErr != nil {
		return fmt.Errorf("resolve git common dir for %s: %w", relPath, commonErr)
	}
	commonDir := strings.TrimSpace(string(commonOut))
	if commonDir == "" {
		return fmt.Errorf("empty git common dir for %s", relPath)
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repoDir, commonDir)
	}
	looseRefPath := filepath.Join(filepath.Clean(commonDir), filepath.FromSlash(symRef))
	if _, statErr := os.Lstat(looseRefPath); statErr == nil {
		return fmt.Errorf("corrupt or empty branch ref file %s for %s", symRef, relPath)
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf("inspect branch ref file %s for %s: %w", symRef, relPath, statErr)
	}
	return nil
}

func probeGitRepoBounded(
	ctx context.Context,
	sem chan struct{},
	env []string,
	repoDir, relPath string,
	deps probeDeps,
) (repoFingerprintEntry, error) {
	if !acquireProbeSlot(ctx, sem) {
		return repoFingerprintEntry{}, ctx.Err()
	}
	prepared, prepErr := deps.prepareGit(ctx, deps.perGitTimeout, repoDir, env)
	if sem != nil {
		<-sem
	}
	if prepErr != nil {
		return repoFingerprintEntry{}, fmt.Errorf("prepare git probe for %s: %w", relPath, prepErr)
	}

	var (
		headOut   []byte
		headErr   error
		statusOut []byte
		statusErr error
		refsOut   []byte
		refsErr   error
		wg        sync.WaitGroup
	)
	wg.Add(3)
	go func() {
		defer wg.Done()
		if !acquireProbeSlot(ctx, sem) {
			headErr = ctx.Err()
			return
		}
		defer func() {
			if sem != nil {
				<-sem
			}
		}()
		headOut, headErr = deps.runGit(ctx, deps.perGitTimeout, repoDir, env, prepared, "rev-parse", "--verify", "--quiet", "HEAD")
	}()
	go func() {
		defer wg.Done()
		if !acquireProbeSlot(ctx, sem) {
			statusErr = ctx.Err()
			return
		}
		defer func() {
			if sem != nil {
				<-sem
			}
		}()
		statusOut, statusErr = deps.runGit(ctx, deps.perGitTimeout, repoDir, env, prepared, "status", "--porcelain")
	}()
	go func() {
		defer wg.Done()
		if !acquireProbeSlot(ctx, sem) {
			refsErr = ctx.Err()
			return
		}
		defer func() {
			if sem != nil {
				<-sem
			}
		}()
		refsOut, refsErr = deps.runGit(
			ctx,
			deps.perGitTimeout,
			repoDir,
			env,
			prepared,
			"for-each-ref",
			"--sort=refname",
			"--format=%(refname) %(objectname)",
			"refs/heads",
			"refs/stash",
		)
	}()
	wg.Wait()

	if statusErr != nil {
		return repoFingerprintEntry{}, fmt.Errorf("probe git status for %s: %w", relPath, statusErr)
	}
	if refsErr != nil {
		return repoFingerprintEntry{}, fmt.Errorf("probe git refs for %s: %w", relPath, refsErr)
	}
	var head string
	if headErr != nil {
		if !isUnbornHeadExit(headErr) {
			return repoFingerprintEntry{}, fmt.Errorf("probe git HEAD for %s: %w", relPath, headErr)
		}
		if verifyErr := verifyUnbornHead(ctx, sem, env, repoDir, relPath, prepared, refsOut, deps); verifyErr != nil {
			return repoFingerprintEntry{}, verifyErr
		}
		head = "unborn"
	} else {
		head = strings.TrimSpace(string(headOut))
		if head == "" {
			return repoFingerprintEntry{}, fmt.Errorf("probe git HEAD for %s returned empty OID", relPath)
		}
	}

	return repoFingerprintEntry{
		RelPath:      relPath,
		Head:         head,
		StatusSHA256: sha256HexBytes(statusOut),
		RefsSHA256:   sha256HexBytes(refsOut),
	}, nil
}

func hashWorkspaceDirEntries(resolvedRoot string) string {
	entries, err := os.ReadDir(resolvedRoot)
	if err != nil {
		return "unreadable"
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if name == "" || strings.HasPrefix(name, ".") || name == "node_modules" {
			continue
		}
		if perm.IsProtectedWorkspacePath(name) {
			continue
		}
		names = append(names, name)
	}
	slices.Sort(names)
	if len(names) > maxDirDigestEntries {
		names = names[:maxDirDigestEntries]
	}
	var b strings.Builder
	for _, name := range names {
		info, statErr := os.Lstat(filepath.Join(resolvedRoot, name))
		if statErr != nil {
			continue
		}
		fmt.Fprintf(&b, "%s|%t|%d|%d\n", name, info.IsDir(), info.Size(), info.ModTime().UTC().Unix())
	}
	return sha256HexBytes([]byte(b.String()))
}

func probeGitHubDigests(ctx context.Context, slugs []string, deps probeDeps) ([]ghRepoDigest, error) {
	limit := min(len(slugs), maxGHRepos)
	if limit == 0 {
		return nil, nil
	}
	const maxGHProbeConcurrency = 6
	ghSem := make(chan struct{}, maxGHProbeConcurrency)
	slots := make([]ghRepoDigest, limit)
	valid := make([]bool, limit)
	ghCtx, cancelGH := context.WithCancel(ctx)
	defer cancelGH()

	var (
		wg       sync.WaitGroup
		errMu    sync.Mutex
		firstErr error
	)
	recordTermination := func(err error) {
		errMu.Lock()
		if firstErr == nil {
			firstErr = err
			cancelGH()
		}
		errMu.Unlock()
	}

	for i, slug := range slugs[:limit] {
		if ghCtx.Err() != nil || !hasRemainingBudget(ghCtx, minRemainingForGH) {
			break
		}
		wg.Add(1)
		go func(idx int, repoSlug string) {
			defer wg.Done()
			if ghCtx.Err() != nil || !hasRemainingBudget(ghCtx, minRemainingForGH) {
				return
			}
			var (
				prsOut    []byte
				prsErr    error
				issuesOut []byte
				issuesErr error
				subWG     sync.WaitGroup
			)
			subWG.Add(2)
			go func() {
				defer subWG.Done()
				if !acquireProbeSlot(ghCtx, ghSem) {
					prsErr = ghCtx.Err()
					return
				}
				defer func() { <-ghSem }()
				prsOut, prsErr = deps.runGH(
					ghCtx,
					deps.perGHTimeout,
					"pr",
					"list",
					"--repo",
					repoSlug,
					"--state",
					"open",
					"--limit",
					"20",
					"--json",
					"number,updatedAt,headRefOid,isDraft,reviewDecision",
				)
			}()
			go func() {
				defer subWG.Done()
				if !acquireProbeSlot(ghCtx, ghSem) {
					issuesErr = ghCtx.Err()
					return
				}
				defer func() { <-ghSem }()
				issuesOut, issuesErr = deps.runGH(
					ghCtx,
					deps.perGHTimeout,
					"issue",
					"list",
					"--repo",
					repoSlug,
					"--state",
					"open",
					"--limit",
					"20",
					"--json",
					"number,updatedAt,state",
				)
			}()
			subWG.Wait()
			if isContextTerminationError(prsErr) {
				recordTermination(fmt.Errorf("probe gh prs for %s: %w", repoSlug, prsErr))
				return
			}
			if isContextTerminationError(issuesErr) {
				recordTermination(fmt.Errorf("probe gh issues for %s: %w", repoSlug, issuesErr))
				return
			}
			if prsErr != nil && issuesErr != nil {
				// Skip unauthenticated or unreachable repos without failing the probe.
				return
			}
			entry := ghRepoDigest{Repo: repoSlug}
			if prsErr == nil {
				entry.PRsSHA256 = sha256HexBytes(prsOut)
			}
			if issuesErr == nil {
				entry.IssuesSHA256 = sha256HexBytes(issuesOut)
			}
			slots[idx] = entry
			valid[idx] = true
		}(i, slug)
	}
	wg.Wait()

	if firstErr != nil {
		return nil, firstErr
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	digests := make([]ghRepoDigest, 0, limit)
	for i := 0; i < limit; i++ {
		if valid[i] {
			digests = append(digests, slots[i])
		}
	}
	return digests, nil
}

var strippedReadOnlyGitEnvKeys = map[string]struct{}{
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

func sanitizedReadOnlyCommandEnv() []string {
	raw := os.Environ()
	env := make([]string, 0, len(raw)+9)
	for _, entry := range raw {
		key, _, _ := strings.Cut(entry, "=")
		if _, strip := strippedReadOnlyGitEnvKeys[strings.ToUpper(key)]; strip {
			continue
		}
		env = append(env, entry)
	}
	return append(env,
		"GIT_TERMINAL_PROMPT=0",
		"GIT_OPTIONAL_LOCKS=0",
		"GIT_PAGER=cat",
		"GIT_ASKPASS=",
		"GCM_INTERACTIVE=never",
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GH_PROMPT_DISABLED=1",
		"LC_ALL=C",
	)
}

func defaultPrepareGit(ctx context.Context, timeout time.Duration, dir string, env []string) (*readonlygit.Prepared, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	prepared, err := readonlygit.Prepare(cmdCtx, dir, env, nil)
	if err != nil {
		if cmdCtx.Err() != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			return nil, fmt.Errorf("%w: %w", cmdCtx.Err(), err)
		}
		return nil, err
	}
	return prepared, nil
}

func defaultRunGH(ctx context.Context, timeout time.Duration, args ...string) ([]byte, error) {
	return runReadOnlyCommand(ctx, timeout, "", "gh", args...)
}

func defaultRunPreparedGit(
	ctx context.Context,
	timeout time.Duration,
	dir string,
	env []string,
	prepared *readonlygit.Prepared,
	args ...string,
) ([]byte, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmdArgs, err := prepared.Args(args)
	if err != nil {
		return nil, err
	}
	return execReadOnlyCommand(cmdCtx, dir, env, "git", cmdArgs)
}

func runReadOnlyCommand(ctx context.Context, timeout time.Duration, dir, bin string, args ...string) ([]byte, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	env := sanitizedReadOnlyCommandEnv()
	cmdArgs := args
	if bin == "git" {
		var err error
		cmdArgs, err = readonlygit.Args(cmdCtx, dir, env, args)
		if err != nil {
			if cmdCtx.Err() != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
				return nil, fmt.Errorf("%w: %w", cmdCtx.Err(), err)
			}
			return nil, err
		}
	}
	return execReadOnlyCommand(cmdCtx, dir, env, bin, cmdArgs)
}

func execReadOnlyCommand(cmdCtx context.Context, dir string, env []string, bin string, cmdArgs []string) ([]byte, error) {
	// #nosec G204 -- Fixed allowlisted binaries ("git", "gh") with validated arguments, no shell.
	cmd := exec.CommandContext(cmdCtx, bin, cmdArgs...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = env
	var stdout limitedBuffer
	stdout.max = maxCmdOutputBytes
	cmd.Stdout = &stdout
	cmd.Stderr = nil
	if err := process.Run(cmdCtx, cmd, 500*time.Millisecond); err != nil {
		if cmdCtx.Err() != nil && !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
			return nil, fmt.Errorf("%w: %w", cmdCtx.Err(), err)
		}
		return nil, err
	}
	return stdout.buf.Bytes(), nil
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.max <= 0 {
		return len(p), nil
	}
	remaining := l.max - l.buf.Len()
	if remaining > 0 {
		if len(p) > remaining {
			_, _ = l.buf.Write(p[:remaining])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func extractGitHubSlugs(scopeRepos []string) []string {
	seen := make(map[string]bool, len(scopeRepos))
	out := make([]string, 0, len(scopeRepos))
	for _, raw := range scopeRepos {
		slug := normalizeGitHubSlug(raw)
		if slug == "" || seen[slug] {
			continue
		}
		seen[slug] = true
		out = append(out, slug)
	}
	slices.Sort(out)
	return out
}

func normalizeGitHubSlug(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.User != nil || !strings.EqualFold(parsed.Hostname(), "github.com") {
			return ""
		}
		trimmed = strings.Trim(parsed.Path, "/")
	}
	trimmed = strings.TrimSuffix(trimmed, ".git")
	if !ghSlugPattern.MatchString(trimmed) {
		return ""
	}
	return strings.ToLower(trimmed)
}

func extractScopeRepoNames(scopeRepos []string) map[string]bool {
	out := make(map[string]bool, len(scopeRepos))
	for _, raw := range scopeRepos {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if strings.Contains(trimmed, "://") {
			if parsed, err := url.Parse(trimmed); err == nil {
				trimmed = strings.Trim(parsed.Path, "/")
			}
		}
		trimmed = strings.TrimSuffix(trimmed, ".git")
		parts := strings.Split(trimmed, "/")
		if last := strings.ToLower(strings.TrimSpace(parts[len(parts)-1])); last != "" {
			out[last] = true
		}
	}
	return out
}

func sha256HexBytes(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
