package worktree

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	ledgerFileName = "worktrees.json"
	maxLedgerBytes = 4 * 1024 * 1024
)

type ledgerState struct {
	Version int             `json:"version"`
	Entries map[string]Info `json:"entries"`
}

// Manager coordinates isolated Git worktrees, persistent metadata linkage,
// and confined read-only workspace / diff inspection.
type Manager struct {
	stateDir         string
	mu               sync.Mutex
	gitOpMu          sync.Mutex
	prDetector       func(timeout time.Duration, dirReal string) *PRInfo
	customPRDetector bool
	now              func() time.Time
}

// NewManager creates a Manager storing its worktree ledger and default managed
// worktree checkouts beneath stateDir.
func NewManager(stateDir string, opts ...Option) *Manager {
	m := &Manager{
		stateDir:   strings.TrimSpace(stateDir),
		prDetector: defaultDetectPR,
		now:        time.Now,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(m)
		}
	}
	return m
}

// Create provisions a new isolated Git worktree on a validated branch and
// persists its metadata record in the Manager ledger.
func (m *Manager) Create(ctx context.Context, opts CreateOptions) (Info, error) {
	repoReal, err := m.resolveRepoMainRoot(ctx, opts.RepoPath)
	if err != nil {
		return Info{}, err
	}

	branch := strings.TrimSpace(opts.Branch)
	if branch == "" {
		branch = BuildBranchName(opts.TaskID, opts.Slug)
	}
	if err := ValidateBranchName(branch); err != nil {
		return Info{}, err
	}

	baseRef := strings.TrimSpace(opts.BaseRef)
	if baseRef == "" {
		baseRef = "HEAD"
	} else if err := ValidateRefName(baseRef); err != nil {
		return Info{}, err
	}

	worktreeRoot, err := m.resolveManagedWorktreeRoot(opts.WorktreeRoot, repoReal)
	if err != nil {
		return Info{}, err
	}
	if err := os.MkdirAll(worktreeRoot, 0o750); err != nil {
		return Info{}, newError(CodeGitFailed, ErrGitFailed, "create managed worktree root: %v", err)
	}
	worktreeRootReal := tryEvalPath(worktreeRoot)
	if IsDisallowedWorkspaceRoot(worktreeRootReal) {
		return Info{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "resolved worktree_root is not permitted")
	}

	dirSlug := SanitizeSlug(strings.TrimPrefix(branch, DefaultBranchPrefix))
	if dirSlug == "" {
		dirSlug = "worktree"
	}
	m.gitOpMu.Lock()
	defer m.gitOpMu.Unlock()

	destPath, err := pickUniqueWorktreeDir(worktreeRootReal, dirSlug)
	if err != nil {
		return Info{}, err
	}

	// Double-check destination confinement under the managed root.
	if !isInsideRoot(worktreeRootReal, destPath) {
		return Info{}, newError(CodeOutsideWorktree, ErrOutsideWorktree, "computed worktree destination escaped managed root")
	}

	destReal, fullHeadSHA, err := addBranchWorktree(ctx, repoReal, destPath, branch, baseRef)
	if err != nil {
		return Info{}, err
	}
	headSHA := fullHeadSHA
	if len(headSHA) > 8 {
		headSHA = headSHA[:8]
	}

	info := Info{
		ID:              WorktreeIDForPath(destReal),
		RepoPath:        repoReal,
		Path:            destReal,
		Branch:          branch,
		BaseRef:         baseRef,
		HeadSHA:         headSHA,
		Slug:            SanitizeSlug(opts.Slug),
		TaskID:          strings.TrimSpace(opts.TaskID),
		TerminalAddress: strings.TrimSpace(opts.TerminalAddress),
		IsMain:          false,
		Managed:         true,
		CreatedAt:       m.now().UTC().Format(time.RFC3339),
	}
	if len(opts.Metadata) > 0 {
		info.Metadata = maps.Clone(opts.Metadata)
	}

	if err := m.upsertLedgerEntry(info); err != nil {
		rollbackBranchWorktree(ctx, repoReal, destReal, branch)
		return Info{}, err
	}
	return info, nil
}

func addBranchWorktree(ctx context.Context, repoReal, destPath, branch, baseRef string) (string, string, error) {
	_, stderr, err := runGit(ctx, repoReal, "worktree", "add", "-b", branch, "--", destPath, baseRef)
	if err != nil {
		if strings.Contains(strings.ToLower(stderr), "already exists") {
			return "", "", newError(CodeConflict, ErrConflict, "branch %q already exists: %s", branch, stderr)
		}
		return "", "", newError(CodeGitFailed, ErrGitFailed, "git worktree add failed: %s", stderr)
	}
	destReal := tryEvalPath(destPath)
	fullHeadSHA := ""
	if out, _, revErr := runGit(ctx, destReal, "rev-parse", "HEAD"); revErr == nil {
		fullHeadSHA = strings.TrimSpace(out)
	}
	return destReal, fullHeadSHA, nil
}

func rollbackBranchWorktree(ctx context.Context, repoReal, destReal, branch string) {
	_, _, _ = runGit(ctx, repoReal, "worktree", "remove", "--force", "--", destReal)
	if strings.HasPrefix(branch, DefaultBranchPrefix) {
		_, _, _ = runGit(ctx, repoReal, "branch", "-D", "--", branch)
	}
}

// List enumerates worktrees for repoPath (combining live git worktree list with
// Linger metadata), or all managed worktrees tracked in the ledger when repoPath is empty.
func (m *Manager) List(ctx context.Context, repoPath string) ([]Info, error) {
	ledger := m.loadLedgerSnapshot()

	if strings.TrimSpace(repoPath) == "" {
		out := make([]Info, 0, len(ledger.Entries))
		for _, entry := range ledger.Entries {
			if _, statErr := os.Stat(entry.Path); statErr != nil {
				continue
			}
			out = append(out, entry)
		}
		slices.SortFunc(out, func(a, b Info) int {
			if a.CreatedAt != b.CreatedAt {
				return strings.Compare(b.CreatedAt, a.CreatedAt)
			}
			return strings.Compare(a.Path, b.Path)
		})
		return out, nil
	}

	repoReal, err := m.resolveRepoMainRoot(ctx, repoPath)
	if err != nil {
		return nil, err
	}
	live, err := listGitWorktrees(ctx, repoReal)
	if err != nil {
		return nil, err
	}

	result := make([]Info, 0, len(live))
	for _, wt := range live {
		if wt.Bare {
			continue
		}
		shortSHA := wt.HeadSHA
		if len(shortSHA) > 8 {
			shortSHA = shortSHA[:8]
		}
		info := Info{
			ID:       WorktreeIDForPath(wt.Path),
			RepoPath: repoReal,
			Path:     wt.Path,
			Branch:   wt.Branch,
			HeadSHA:  shortSHA,
			IsMain:   wt.IsMain,
		}
		if saved, ok := lookupLedgerByPath(ledger, wt.Path); ok {
			info.BaseRef = saved.BaseRef
			info.Slug = saved.Slug
			info.TaskID = saved.TaskID
			info.TerminalAddress = saved.TerminalAddress
			info.Managed = saved.Managed
			info.CreatedAt = saved.CreatedAt
			if len(saved.Metadata) > 0 {
				info.Metadata = maps.Clone(saved.Metadata)
			}
		}
		result = append(result, info)
	}
	return result, nil
}

// Remove deletes a non-main Git worktree after verifying it is clean (unless
// opts.Force is true), optionally deleting its managed linger/* branch.
func (m *Manager) Remove(ctx context.Context, opts RemoveOptions) error {
	rawPath := strings.TrimSpace(opts.Path)
	if rawPath == "" || !filepath.IsAbs(rawPath) {
		return newError(CodeInvalidPath, ErrInvalidPath, "worktree path must be an absolute path")
	}
	if IsDisallowedWorkspaceRoot(rawPath) {
		return newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "worktree path is not permitted")
	}

	targetReal := tryEvalPath(rawPath)
	ledger := m.loadLedgerSnapshot()
	saved, hasSaved := lookupLedgerByPath(ledger, targetReal)

	repoHint := strings.TrimSpace(opts.RepoPath)
	if repoHint == "" && hasSaved {
		repoHint = saved.RepoPath
	}
	if repoHint == "" {
		repoHint = targetReal
	}
	repoReal, err := m.resolveRepoMainRoot(ctx, repoHint)
	if err != nil {
		return err
	}

	m.gitOpMu.Lock()
	defer m.gitOpMu.Unlock()

	live, err := listGitWorktrees(ctx, repoReal)
	if err != nil {
		return err
	}
	var matched *porcelainWorktree
	for i := range live {
		if sameCanonicalPath(live[i].Path, targetReal) {
			matched = &live[i]
			break
		}
	}
	if matched == nil {
		return newError(CodeNotFound, ErrNotFound, "worktree was not found in repository")
	}
	if matched.IsMain {
		return newError(CodeMainWorktreeBlocked, ErrMainWorktreeBlocked, "main repository working tree cannot be removed")
	}

	if !opts.Force {
		statusOut, stderr, statusErr := runGit(ctx, matched.Path, "status", "--porcelain=v2", "--", ".")
		if statusErr != nil {
			return newError(CodeGitFailed, ErrGitFailed, "unable to verify worktree cleanliness before removal: %s", stderr)
		}
		parsed := parsePorcelainV2Status(statusOut)
		if len(parsed.Files) > 0 {
			return newError(CodeWorktreeDirty, ErrWorktreeDirty, "worktree has %d uncommitted change(s); confirm force removal to proceed", len(parsed.Files))
		}
	}

	removeArgs := []string{"worktree", "remove"}
	if opts.Force {
		removeArgs = append(removeArgs, "--force")
	}
	removeArgs = append(removeArgs, "--", matched.Path)
	if _, stderr, err := runGit(ctx, repoReal, removeArgs...); err != nil {
		return newError(CodeGitFailed, ErrGitFailed, "git worktree remove failed: %s", stderr)
	}

	branchToDelete := matched.Branch
	if branchToDelete == "" && hasSaved {
		branchToDelete = saved.Branch
	}
	if opts.DeleteBranch && strings.HasPrefix(branchToDelete, DefaultBranchPrefix) && ValidateBranchName(branchToDelete) == nil {
		flag := "-d"
		if opts.Force {
			flag = "-D"
		}
		_, _, _ = runGit(ctx, repoReal, "branch", flag, "--", branchToDelete)
	}

	return m.deleteLedgerEntry(targetReal)
}

// Prune runs git worktree prune and drops stale entries whose directories no longer exist.
func (m *Manager) Prune(ctx context.Context, repoPath string) (PruneResult, error) {
	result := PruneResult{
		PrunedRepos:  []string{},
		RemovedPaths: []string{},
	}
	repoSet := map[string]struct{}{}
	if strings.TrimSpace(repoPath) != "" {
		repoReal, err := m.resolveRepoMainRoot(ctx, repoPath)
		if err != nil {
			return PruneResult{}, err
		}
		repoSet[repoReal] = struct{}{}
	} else {
		ledger := m.loadLedgerSnapshot()
		for _, entry := range ledger.Entries {
			if entry.RepoPath != "" {
				repoSet[entry.RepoPath] = struct{}{}
			}
		}
	}

	m.gitOpMu.Lock()
	defer m.gitOpMu.Unlock()

	for repo := range repoSet {
		if _, err := os.Stat(repo); err != nil {
			continue
		}
		if _, _, err := runGit(ctx, repo, "worktree", "prune"); err == nil {
			result.PrunedRepos = append(result.PrunedRepos, repo)
		}
	}
	slices.Sort(result.PrunedRepos)

	ledgerFilter := ""
	if strings.TrimSpace(repoPath) != "" {
		for repo := range repoSet {
			ledgerFilter = repo
			break
		}
	}
	removed, err := m.pruneMissingLedgerEntries(ledgerFilter)
	if err != nil {
		return PruneResult{}, err
	}
	result.RemovedPaths = removed
	return result, nil
}

// BindTerminal associates a herdr-core terminal address with a worktree path in the ledger.
func (m *Manager) BindTerminal(ctx context.Context, worktreePath, terminalAddress string) (Info, error) {
	addr := strings.TrimSpace(terminalAddress)
	if addr == "" {
		return Info{}, newError(CodeInvalidPath, ErrInvalidPath, "terminal address is required")
	}
	rootReal, err := validateInspectableRoot(worktreePath)
	if err != nil {
		return Info{}, err
	}
	info := m.describeWorktree(ctx, rootReal, "", "", 0)
	info.TerminalAddress = addr
	if info.CreatedAt == "" {
		info.CreatedAt = m.now().UTC().Format(time.RFC3339)
	}
	if err := m.upsertLedgerEntry(info); err != nil {
		return Info{}, err
	}
	return info, nil
}

// FindByTerminal looks up the latest tracked worktree linked to terminalAddress.
func (m *Manager) FindByTerminal(terminalAddress string) (Info, bool) {
	addr := strings.TrimSpace(terminalAddress)
	if addr == "" {
		return Info{}, false
	}
	ledger := m.loadLedgerSnapshot()
	var best Info
	found := false
	for _, entry := range ledger.Entries {
		if entry.TerminalAddress == addr {
			if !found || entry.CreatedAt > best.CreatedAt {
				best = entry
				found = true
			}
		}
	}
	return best, found
}

// FindByPath looks up tracked metadata for a canonical worktree path.
func (m *Manager) FindByPath(targetPath string) (Info, bool) {
	trimmed := strings.TrimSpace(targetPath)
	if trimmed == "" {
		return Info{}, false
	}
	return lookupLedgerByPath(m.loadLedgerSnapshot(), tryEvalPath(trimmed))
}

func (m *Manager) detectPR(ctx context.Context, dirReal string) *PRInfo {
	if m.prDetector == nil || ctx.Err() != nil {
		return nil
	}
	if !m.customPRDetector {
		return defaultDetectPRCtx(ctx, defaultPRTimeout, dirReal)
	}
	return m.prDetector(defaultPRTimeout, dirReal)
}

func (m *Manager) describeWorktree(ctx context.Context, rootReal, branch, headSHA string, dirtyCount int) Info {
	shortSHA := headSHA
	if len(shortSHA) > 8 {
		shortSHA = shortSHA[:8]
	}
	info := Info{
		ID:         WorktreeIDForPath(rootReal),
		Path:       rootReal,
		Branch:     branch,
		HeadSHA:    shortSHA,
		DirtyCount: dirtyCount,
	}
	if saved, ok := lookupLedgerByPath(m.loadLedgerSnapshot(), rootReal); ok {
		info.RepoPath = saved.RepoPath
		if info.Branch == "" {
			info.Branch = saved.Branch
		}
		info.BaseRef = saved.BaseRef
		info.Slug = saved.Slug
		info.TaskID = saved.TaskID
		info.TerminalAddress = saved.TerminalAddress
		info.Managed = saved.Managed
		info.CreatedAt = saved.CreatedAt
		if len(saved.Metadata) > 0 {
			info.Metadata = maps.Clone(saved.Metadata)
		}
	}
	if live, err := listGitWorktrees(ctx, rootReal); err == nil && len(live) > 0 {
		if info.RepoPath == "" {
			info.RepoPath = live[0].Path
		}
		for _, wt := range live {
			if sameCanonicalPath(wt.Path, rootReal) {
				info.IsMain = wt.IsMain
				if info.Branch == "" {
					info.Branch = wt.Branch
				}
				if info.HeadSHA == "" && wt.HeadSHA != "" {
					if len(wt.HeadSHA) > 8 {
						info.HeadSHA = wt.HeadSHA[:8]
					} else {
						info.HeadSHA = wt.HeadSHA
					}
				}
				break
			}
		}
	}
	return info
}

func (m *Manager) resolveRepoMainRoot(ctx context.Context, repoPath string) (string, error) {
	rootReal, err := validateInspectableRoot(repoPath)
	if err != nil {
		return "", err
	}
	topReal, err := resolveGitTopLevel(ctx, rootReal)
	if err != nil {
		return "", err
	}
	if IsDisallowedWorkspaceRoot(topReal) {
		return "", newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "git repository root is not permitted")
	}
	live, err := listGitWorktrees(ctx, topReal)
	if err == nil && len(live) > 0 && live[0].Path != "" && !live[0].Bare {
		mainReal := live[0].Path
		if !IsDisallowedWorkspaceRoot(mainReal) {
			return mainReal, nil
		}
	}
	return topReal, nil
}

func (m *Manager) resolveManagedWorktreeRoot(override, repoReal string) (string, error) {
	base := strings.TrimSpace(override)
	if base != "" {
		if !filepath.IsAbs(base) {
			return "", newError(CodeInvalidPath, ErrInvalidPath, "worktree_root must be an absolute path")
		}
		if IsDisallowedWorkspaceRoot(base) {
			return "", newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "worktree_root is not permitted")
		}
		return filepath.Clean(base), nil
	}
	if m.stateDir == "" {
		return "", newError(CodeInvalidPath, ErrInvalidPath, "worktree manager state directory is not configured")
	}
	repoSlug := SanitizeSlug(filepath.Base(repoReal))
	if repoSlug == "" {
		repoSlug = "repo"
	}
	sum := sha256.Sum256([]byte(repoReal))
	repoKey := repoSlug + "-" + hex.EncodeToString(sum[:4])
	return filepath.Join(m.stateDir, repoKey), nil
}

func pickUniqueWorktreeDir(rootReal, baseName string) (string, error) {
	candidate := filepath.Join(rootReal, baseName)
	if _, err := os.Lstat(candidate); errors.Is(err, os.ErrNotExist) {
		return candidate, nil
	}
	for range 16 {
		alt := filepath.Join(rootReal, baseName+"-"+randomShortHex(2))
		if _, err := os.Lstat(alt); errors.Is(err, os.ErrNotExist) {
			return alt, nil
		}
	}
	return "", newError(CodeConflict, ErrConflict, "unable to allocate unique worktree directory under %s", rootReal)
}

func (m *Manager) ledgerPath() string {
	if m.stateDir == "" {
		return ""
	}
	return filepath.Join(m.stateDir, ledgerFileName)
}

func (m *Manager) loadLedgerSnapshot() ledgerState {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.readLedgerLocked()
}

func (m *Manager) readLedgerLocked() ledgerState {
	state := ledgerState{Version: 1, Entries: map[string]Info{}}
	p := m.ledgerPath()
	if p == "" {
		return state
	}
	f, err := os.Open(p)
	if err != nil {
		return state
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxLedgerBytes+1))
	if err != nil || len(data) > maxLedgerBytes {
		return state
	}
	var parsed ledgerState
	if err := json.Unmarshal(data, &parsed); err != nil || parsed.Entries == nil {
		return state
	}
	return parsed
}

func (m *Manager) writeLedgerLocked(state ledgerState) error {
	p := m.ledgerPath()
	if p == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
		return err
	}
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(p), "worktrees-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, p); err != nil {
		// Windows os.Rename may fail if destination exists in some older filesystems.
		_ = os.Remove(p)
		if retryErr := os.Rename(tmpName, p); retryErr != nil {
			_ = os.Remove(tmpName)
			return retryErr
		}
	}
	return nil
}

func (m *Manager) upsertLedgerEntry(info Info) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.readLedgerLocked()
	state.Version = 1
	state.Entries[info.ID] = info
	return m.writeLedgerLocked(state)
}

func (m *Manager) deleteLedgerEntry(targetReal string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.readLedgerLocked()
	changed := false
	for id, entry := range state.Entries {
		if sameCanonicalPath(entry.Path, targetReal) {
			delete(state.Entries, id)
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return m.writeLedgerLocked(state)
}

func (m *Manager) pruneMissingLedgerEntries(repoFilter string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	state := m.readLedgerLocked()
	var filterReal string
	if strings.TrimSpace(repoFilter) != "" {
		filterReal = tryEvalPath(repoFilter)
	}
	removed := []string{}
	for id, entry := range state.Entries {
		if filterReal != "" && !sameCanonicalPath(entry.RepoPath, filterReal) {
			continue
		}
		if _, err := os.Stat(entry.Path); errors.Is(err, os.ErrNotExist) {
			removed = append(removed, entry.Path)
			delete(state.Entries, id)
		}
	}
	slices.Sort(removed)
	if len(removed) > 0 {
		if err := m.writeLedgerLocked(state); err != nil {
			return nil, err
		}
	}
	return removed, nil
}

func lookupLedgerByPath(state ledgerState, targetReal string) (Info, bool) {
	if entry, ok := state.Entries[WorktreeIDForPath(targetReal)]; ok && sameCanonicalPath(entry.Path, targetReal) {
		return entry, true
	}
	for _, entry := range state.Entries {
		if sameCanonicalPath(entry.Path, targetReal) {
			return entry, true
		}
	}
	return Info{}, false
}
