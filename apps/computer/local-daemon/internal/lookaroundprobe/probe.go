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
	"slices"
	"strings"
	"sync"
	"time"

	perm "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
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
	perGHCmdTimeout     = 3 * time.Second
	minRemainingForGH   = 1500 * time.Millisecond
	maxCmdOutputBytes   = 256 * 1024
)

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

	const maxGitProbeConcurrency = 6
	repoSlots := make([]repoFingerprintEntry, len(repoDirs))
	repoIncluded := make([]bool, len(repoDirs))
	gitSem := make(chan struct{}, maxGitProbeConcurrency)
	var repoWG sync.WaitGroup
	for i, repoDir := range repoDirs {
		if probeCtx.Err() != nil {
			break
		}
		rel, relErr := filepath.Rel(resolvedRoot, repoDir)
		if relErr != nil {
			rel = "."
		}
		repoWG.Add(1)
		go func(idx int, dir, relSlash string) {
			defer repoWG.Done()
			if probeCtx.Err() != nil {
				return
			}
			repoSlots[idx] = probeGitRepoBounded(probeCtx, gitSem, dir, relSlash)
			repoIncluded[idx] = true
		}(i, repoDir, filepath.ToSlash(rel))
	}
	repoWG.Wait()
	repoEntries := make([]repoFingerprintEntry, 0, len(repoDirs))
	for i := range repoDirs {
		if repoIncluded[i] {
			repoEntries = append(repoEntries, repoSlots[i])
		}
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
		if _, lookErr := exec.LookPath("gh"); lookErr == nil {
			ghDigests := probeGitHubDigests(probeCtx, scopeSlugs)
			if len(ghDigests) > 0 {
				payload.GH = ghDigests
				ghIncluded = true
			}
		}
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

func probeGitRepoBounded(ctx context.Context, sem chan struct{}, repoDir, relPath string) repoFingerprintEntry {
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
		headOut, headErr = runReadOnlyCommand(ctx, perGitCmdTimeout, repoDir, "git", "rev-parse", "HEAD")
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
		statusOut, statusErr = runReadOnlyCommand(ctx, perGitCmdTimeout, repoDir, "git", "status", "--porcelain")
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
		refsOut, refsErr = runReadOnlyCommand(
			ctx,
			perGitCmdTimeout,
			repoDir,
			"git",
			"for-each-ref",
			"--sort=refname",
			"--format=%(refname) %(objectname)",
			"refs/heads",
			"refs/stash",
		)
	}()
	wg.Wait()

	head := strings.TrimSpace(string(headOut))
	if headErr != nil || head == "" {
		head = "unborn"
	}
	statusHash := sha256HexBytes(statusOut)
	if statusErr != nil {
		statusHash = "err"
	}
	refsHash := sha256HexBytes(refsOut)
	if refsErr != nil {
		refsHash = "err"
	}

	return repoFingerprintEntry{
		RelPath:      relPath,
		Head:         head,
		StatusSHA256: statusHash,
		RefsSHA256:   refsHash,
	}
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

func probeGitHubDigests(ctx context.Context, slugs []string) []ghRepoDigest {
	limit := min(len(slugs), maxGHRepos)
	if limit == 0 {
		return nil
	}
	const maxGHProbeConcurrency = 6
	ghSem := make(chan struct{}, maxGHProbeConcurrency)
	slots := make([]ghRepoDigest, limit)
	valid := make([]bool, limit)

	var wg sync.WaitGroup
	for i, slug := range slugs[:limit] {
		if !hasRemainingBudget(ctx, minRemainingForGH) {
			break
		}
		wg.Add(1)
		go func(idx int, repoSlug string) {
			defer wg.Done()
			if !hasRemainingBudget(ctx, minRemainingForGH) {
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
				if !acquireProbeSlot(ctx, ghSem) {
					prsErr = ctx.Err()
					return
				}
				defer func() { <-ghSem }()
				prsOut, prsErr = runReadOnlyCommand(
					ctx,
					perGHCmdTimeout,
					"",
					"gh",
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
				if !acquireProbeSlot(ctx, ghSem) {
					issuesErr = ctx.Err()
					return
				}
				defer func() { <-ghSem }()
				issuesOut, issuesErr = runReadOnlyCommand(
					ctx,
					perGHCmdTimeout,
					"",
					"gh",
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

	digests := make([]ghRepoDigest, 0, limit)
	for i := 0; i < limit; i++ {
		if valid[i] {
			digests = append(digests, slots[i])
		}
	}
	return digests
}

var strippedReadOnlyGitEnvKeys = map[string]struct{}{
	"GIT_EXTERNAL_DIFF":     {},
	"GIT_CONFIG_PARAMETERS": {},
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

func runReadOnlyCommand(ctx context.Context, timeout time.Duration, dir, bin string, args ...string) ([]byte, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmdArgs := args
	if bin == "git" {
		hardened := make([]string, 0, 16+len(args))
		hardened = append(hardened,
			"--no-pager",
			"--no-optional-locks",
			"-c", "core.fsmonitor=false",
			"-c", "diff.external=",
			"-c", "core.pager=cat",
			"-c", "core.hooksPath="+os.DevNull,
			"-c", "core.sshCommand=false",
			"-c", "credential.helper=",
			"-c", "protocol.ext.allow=never",
		)
		hardened = append(hardened, args...)
		cmdArgs = hardened
	}

	// #nosec G204 -- Fixed allowlisted binaries ("git", "gh") with validated arguments, no shell.
	cmd := exec.CommandContext(cmdCtx, bin, cmdArgs...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = sanitizedReadOnlyCommandEnv()
	var stdout limitedBuffer
	stdout.max = maxCmdOutputBytes
	cmd.Stdout = &stdout
	cmd.Stderr = nil
	if err := process.Run(cmdCtx, cmd, 500*time.Millisecond); err != nil {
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
