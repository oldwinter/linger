package worktree

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	// AgentTasksSubdir holds isolated Git worktrees provisioned for native Agent Tasks
	// under <StateDirectory>/worktrees/agent-tasks/<task-id>.
	AgentTasksSubdir = "agent-tasks"

	// MetadataKeyOwnerKind distinguishes worktrees created by native Agent Tasks
	// from Herdr Core terminals in the shared worktree ledger.
	MetadataKeyOwnerKind = "owner_kind"
	// MetadataKeyBaseSHA stores the base commit SHA captured when provisioning an Agent Task worktree.
	MetadataKeyBaseSHA = "base_sha"
	// MetadataKeyReclaimable marks a preserved Agent Task worktree as eligible for later cleanup.
	MetadataKeyReclaimable = "reclaimable"
	// MetadataKeyReclaimableAt records the UTC timestamp when a worktree was marked reclaimable.
	MetadataKeyReclaimableAt = "reclaimable_at"

	// OwnerKindAgentTask identifies worktrees owned by native AlterEgo Agent Tasks.
	OwnerKindAgentTask = "agent_task"

	maxTaskDiffStatBytes = 2048
	maxTaskIDLength      = 128
)

// AgentTaskWorktreeOptions describes an isolated Git worktree request for a
// native Agent Task (AlterEgo).
type AgentTaskWorktreeOptions struct {
	RepoPath   string
	TaskID     string
	BaseBranch string
	Branch     string
	Metadata   map[string]string
}

// TaskSummary is the compact, deterministic Git summary attached to an Agent
// Task completion payload after running inside an isolated worktree.
type TaskSummary struct {
	Branch            string `json:"branch"`
	HeadSHA           string `json:"head_sha"`
	ChangedFilesCount int    `json:"changed_files_count"`
	DiffStat          string `json:"diff_stat,omitempty"`
	Dirty             bool   `json:"dirty"`
}

// ReleaseResult reports how an Agent Task worktree was handled on task teardown.
type ReleaseResult struct {
	Removed     bool
	Preserved   bool
	Reclaimable bool
	Reason      string
	Info        Info
}

// ValidateTaskWorktreeID ensures taskID is safe to use as a single directory
// component under <StateDirectory>/worktrees/agent-tasks/.
func ValidateTaskWorktreeID(taskID string) (string, error) {
	trimmed := strings.TrimSpace(taskID)
	if trimmed == "" || trimmed != taskID || len(trimmed) > maxTaskIDLength {
		return "", newError(CodeInvalidPath, ErrInvalidPath, "task_id must be a non-empty identifier without surrounding whitespace")
	}
	if trimmed == "." || trimmed == ".." || strings.HasPrefix(trimmed, ".") || strings.HasPrefix(trimmed, "-") || strings.Contains(trimmed, "..") {
		return "", newError(CodeInvalidPath, ErrInvalidPath, "task_id contains disallowed path prefix or traversal sequence")
	}
	for _, r := range trimmed {
		isAlphaNum := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9')
		if !isAlphaNum && r != '_' && r != '-' && r != '.' {
			return "", newError(CodeInvalidPath, ErrInvalidPath, "task_id contains disallowed character %q", r)
		}
	}
	return trimmed, nil
}

// ProvisionForAgentTask allocates or reuses an isolated Git worktree under
// <StateDirectory>/worktrees/agent-tasks/<task-id> rooted from opts.RepoPath.
func (m *Manager) ProvisionForAgentTask(ctx context.Context, opts AgentTaskWorktreeOptions) (Info, error) {
	taskID, err := ValidateTaskWorktreeID(opts.TaskID)
	if err != nil {
		return Info{}, err
	}
	if m.stateDir == "" {
		return Info{}, newError(CodeInvalidPath, ErrInvalidPath, "worktree manager state directory is not configured")
	}
	repoReal, err := m.resolveRepoMainRoot(ctx, opts.RepoPath)
	if err != nil {
		return Info{}, err
	}

	baseRef := strings.TrimSpace(opts.BaseBranch)
	if baseRef == "" {
		baseRef = "HEAD"
	} else if err := ValidateRefName(baseRef); err != nil {
		return Info{}, err
	}

	agentTasksRoot := filepath.Join(m.stateDir, AgentTasksSubdir)
	if IsDisallowedWorkspaceRoot(agentTasksRoot) {
		return Info{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "agent-tasks worktree root is not permitted")
	}
	if err := os.MkdirAll(agentTasksRoot, 0o750); err != nil {
		return Info{}, newError(CodeGitFailed, ErrGitFailed, "create agent-tasks worktree root: %v", err)
	}
	agentTasksRootReal := tryEvalPath(agentTasksRoot)
	if IsDisallowedWorkspaceRoot(agentTasksRootReal) {
		return Info{}, newError(CodeSensitiveFileBlocked, ErrSensitiveFileBlocked, "resolved agent-tasks worktree root is not permitted")
	}

	destPath := filepath.Clean(filepath.Join(agentTasksRootReal, taskID))
	if !isInsideRoot(agentTasksRootReal, destPath) || sameCanonicalPath(agentTasksRootReal, destPath) {
		return Info{}, newError(CodeOutsideWorktree, ErrOutsideWorktree, "computed agent-task worktree destination escaped managed root")
	}

	m.gitOpMu.Lock()
	defer m.gitOpMu.Unlock()

	if existing, ok := m.findExistingAgentTaskLocked(ctx, taskID, repoReal, destPath); ok {
		return existing, nil
	}

	if _, statErr := os.Lstat(destPath); statErr == nil {
		return Info{}, newError(CodeConflict, ErrConflict, "agent-task worktree path %s already exists for a different repository or unmanaged directory", destPath)
	}

	baseSHA := ""
	if out, _, revErr := runGit(ctx, repoReal, "rev-parse", "--verify", baseRef+"^{commit}"); revErr == nil {
		baseSHA = strings.TrimSpace(out)
	}

	branch, err := m.selectAgentTaskBranch(ctx, repoReal, taskID, opts.Branch)
	if err != nil {
		return Info{}, err
	}

	checkoutPath, headFull, err := addBranchWorktree(ctx, repoReal, destPath, branch, baseRef)
	if err != nil {
		return Info{}, err
	}
	headSHA := headFull
	if len(headSHA) > 8 {
		headSHA = headSHA[:8]
	}
	if baseSHA == "" {
		baseSHA = headFull
	}

	metadata := map[string]string{
		MetadataKeyOwnerKind: OwnerKindAgentTask,
	}
	if baseSHA != "" {
		metadata[MetadataKeyBaseSHA] = baseSHA
	}
	for key, value := range opts.Metadata {
		if strings.TrimSpace(key) != "" && key != MetadataKeyOwnerKind && key != MetadataKeyBaseSHA {
			metadata[key] = value
		}
	}

	info := Info{
		ID:        WorktreeIDForPath(checkoutPath),
		RepoPath:  repoReal,
		Path:      checkoutPath,
		Branch:    branch,
		BaseRef:   baseRef,
		HeadSHA:   headSHA,
		Slug:      SanitizeSlug(taskID),
		TaskID:    taskID,
		IsMain:    false,
		Managed:   true,
		CreatedAt: m.now().UTC().Format(time.RFC3339),
		Metadata:  metadata,
	}
	if err := m.upsertLedgerEntry(info); err != nil {
		rollbackBranchWorktree(ctx, repoReal, checkoutPath, branch)
		return Info{}, err
	}
	return info, nil
}

func (m *Manager) findExistingAgentTaskLocked(ctx context.Context, taskID, repoReal, destPath string) (Info, bool) {
	if _, statErr := os.Stat(destPath); statErr != nil {
		return Info{}, false
	}
	destReal := tryEvalPath(destPath)
	saved, ok := lookupLedgerByPath(m.loadLedgerSnapshot(), destReal)
	if !ok || !saved.Managed || saved.TaskID != taskID {
		return Info{}, false
	}
	if saved.RepoPath != "" && !sameCanonicalPath(saved.RepoPath, repoReal) {
		return Info{}, false
	}
	topReal, err := resolveGitTopLevel(ctx, destReal)
	if err != nil || !sameCanonicalPath(topReal, destReal) {
		return Info{}, false
	}
	if saved.Metadata != nil && saved.Metadata[MetadataKeyReclaimable] != "" {
		updated := saved
		updated.Metadata = maps.Clone(saved.Metadata)
		delete(updated.Metadata, MetadataKeyReclaimable)
		delete(updated.Metadata, MetadataKeyReclaimableAt)
		updated.HeadSHA = shortHeadSHA(ctx, destReal)
		_ = m.upsertLedgerEntry(updated)
		return updated, true
	}
	if sha := shortHeadSHA(ctx, destReal); sha != "" {
		saved.HeadSHA = sha
	}
	return saved, true
}

func (m *Manager) selectAgentTaskBranch(ctx context.Context, repoReal, taskID, requested string) (string, error) {
	explicit := strings.TrimSpace(requested)
	if explicit != "" {
		if err := ValidateBranchName(explicit); err != nil {
			return "", err
		}
		return explicit, nil
	}
	base := BuildBranchName(taskID, "task")
	if err := ValidateBranchName(base); err != nil {
		return "", err
	}
	if !gitBranchExists(ctx, repoReal, base) {
		return base, nil
	}
	for range 8 {
		candidate := base + "-" + randomShortHex(2)
		if ValidateBranchName(candidate) == nil && !gitBranchExists(ctx, repoReal, candidate) {
			return candidate, nil
		}
	}
	return "", newError(CodeConflict, ErrConflict, "branch %q already exists", base)
}

func gitBranchExists(ctx context.Context, repoReal, branch string) bool {
	_, _, err := runGit(ctx, repoReal, "show-ref", "--verify", "--quiet", "refs/heads/"+branch)
	return err == nil
}

func shortHeadSHA(ctx context.Context, dir string) string {
	out, _, err := runGit(ctx, dir, "rev-parse", "HEAD")
	if err != nil {
		return ""
	}
	sha := strings.TrimSpace(out)
	if len(sha) > 8 {
		return sha[:8]
	}
	return sha
}

// FindByTaskID looks up the managed Agent Task worktree associated with taskID.
func (m *Manager) FindByTaskID(taskID string) (Info, bool) {
	trimmed := strings.TrimSpace(taskID)
	if trimmed == "" {
		return Info{}, false
	}
	ledger := m.loadLedgerSnapshot()
	var best Info
	found := false
	for _, entry := range ledger.Entries {
		if entry.TaskID != trimmed || !entry.Managed {
			continue
		}
		if entry.Metadata != nil && entry.Metadata[MetadataKeyOwnerKind] != "" && entry.Metadata[MetadataKeyOwnerKind] != OwnerKindAgentTask {
			continue
		}
		if !found || entry.CreatedAt > best.CreatedAt {
			best = entry
			found = true
		}
	}
	return best, found
}

// SummarizeTaskWorktree computes a compact, deterministic Git summary covering
// both committed changes since worktree creation (base_sha) and uncommitted /
// untracked working-tree changes, filtering sensitive paths.
func (m *Manager) SummarizeTaskWorktree(ctx context.Context, targetPath string) (TaskSummary, error) {
	rootReal, err := validateInspectableRoot(targetPath)
	if err != nil {
		return TaskSummary{}, err
	}
	if _, err := resolveGitTopLevel(ctx, rootReal); err != nil {
		return TaskSummary{}, err
	}

	branch := ""
	if out, _, branchErr := runGit(ctx, rootReal, "rev-parse", "--abbrev-ref", "HEAD"); branchErr == nil {
		branch = strings.TrimSpace(out)
	}
	headSHA := shortHeadSHA(ctx, rootReal)

	saved, hasSaved := lookupLedgerByPath(m.loadLedgerSnapshot(), rootReal)
	if branch == "" && hasSaved {
		branch = saved.Branch
	}
	baseSHA := ""
	if hasSaved && saved.Metadata != nil {
		baseSHA = strings.TrimSpace(saved.Metadata[MetadataKeyBaseSHA])
	}

	dirtySet := map[string]struct{}{}
	untrackedSet := map[string]struct{}{}
	if statusOut, _, statusErr := runGit(ctx, rootReal, "status", "--porcelain=v1", "-z"); statusErr == nil {
		for _, entry := range parsePorcelainZStatus(statusOut) {
			relPath := entry.path
			if relPath == "" || isSensitiveOrGitPath(relPath) || isSensitiveOrGitPath(entry.origPath) {
				continue
			}
			dirtySet[relPath] = struct{}{}
			if entry.untracked {
				untrackedSet[relPath] = struct{}{}
			}
		}
	}

	diffTarget := "HEAD"
	if baseSHA != "" && ValidateRefName(baseSHA) == nil {
		if _, _, verifyErr := runGit(ctx, rootReal, "rev-parse", "--verify", "--quiet", baseSHA+"^{commit}"); verifyErr == nil {
			diffTarget = baseSHA
		}
	}

	changedSet := map[string]struct{}{}
	for path := range dirtySet {
		changedSet[path] = struct{}{}
	}
	blockedDiffPaths := map[string]struct{}{}
	if namesOut, _, namesErr := runGit(ctx, rootReal, "diff", "--name-status", "-z", diffTarget); namesErr == nil {
		for _, entry := range parseDiffNameStatusZ(namesOut) {
			if isSensitiveOrGitPath(entry.oldPath) || isSensitiveOrGitPath(entry.newPath) {
				if entry.oldPath != "" {
					blockedDiffPaths[entry.oldPath] = struct{}{}
					delete(changedSet, entry.oldPath)
					delete(dirtySet, entry.oldPath)
					delete(untrackedSet, entry.oldPath)
				}
				if entry.newPath != "" {
					blockedDiffPaths[entry.newPath] = struct{}{}
					delete(changedSet, entry.newPath)
					delete(dirtySet, entry.newPath)
					delete(untrackedSet, entry.newPath)
				}
				continue
			}
			if entry.newPath != "" {
				changedSet[entry.newPath] = struct{}{}
			}
		}
	}

	var statParts []string
	if statOut, _, statErr := runGit(ctx, rootReal, "diff", "--stat=80,60", "--no-color", diffTarget); statErr == nil {
		filtered := filterDiffStatLinesWithBlocked(statOut, blockedDiffPaths)
		if filtered != "" {
			statParts = append(statParts, filtered)
		}
	}
	untrackedFiles := make([]string, 0, len(untrackedSet))
	for relPath := range untrackedSet {
		untrackedFiles = append(untrackedFiles, relPath)
	}
	if len(untrackedFiles) > 0 {
		slices.Sort(untrackedFiles)
		preview := untrackedFiles
		extra := 0
		if len(preview) > 5 {
			extra = len(preview) - 5
			preview = preview[:5]
		}
		note := fmt.Sprintf("untracked (%d): %s", len(untrackedFiles), strings.Join(preview, ", "))
		if extra > 0 {
			note += fmt.Sprintf(" (+%d more)", extra)
		}
		statParts = append(statParts, note)
	}

	diffStat := strings.TrimSpace(strings.Join(statParts, "\n"))
	if trimmedStat, truncated := TruncateUTF8(diffStat, maxTaskDiffStatBytes); truncated {
		diffStat = strings.TrimSpace(trimmedStat) + "\n... (truncated)"
	}

	return TaskSummary{
		Branch:            branch,
		HeadSHA:           headSHA,
		ChangedFilesCount: len(changedSet),
		DiffStat:          diffStat,
		Dirty:             len(dirtySet) > 0,
	}, nil
}

// ReleaseForAgentTask cleans up an Agent Task's worktree on cancellation or
// completion. When force is false and the worktree has uncommitted changes or
// commits ahead of its base commit, the checkout and branch are preserved safely
// and marked reclaimable in the ledger.
func (m *Manager) ReleaseForAgentTask(ctx context.Context, taskID string, force bool) (ReleaseResult, error) {
	info, ok := m.FindByTaskID(taskID)
	if !ok {
		return ReleaseResult{}, nil
	}
	if _, statErr := os.Stat(info.Path); errors.Is(statErr, os.ErrNotExist) {
		_ = m.deleteLedgerEntry(info.Path)
		return ReleaseResult{Removed: true, Reason: "already_missing", Info: info}, nil
	}

	if !force {
		preserveReason := m.agentTaskPreserveReason(ctx, info)
		if preserveReason != "" {
			updated := info
			if updated.Metadata == nil {
				updated.Metadata = map[string]string{}
			} else {
				updated.Metadata = maps.Clone(updated.Metadata)
			}
			updated.Metadata[MetadataKeyReclaimable] = "true"
			updated.Metadata[MetadataKeyReclaimableAt] = m.now().UTC().Format(time.RFC3339)
			_ = m.upsertLedgerEntry(updated)
			return ReleaseResult{
				Preserved:   true,
				Reclaimable: true,
				Reason:      preserveReason,
				Info:        updated,
			}, nil
		}
	}

	if err := m.Remove(ctx, RemoveOptions{
		RepoPath:     info.RepoPath,
		Path:         info.Path,
		Force:        force,
		DeleteBranch: true,
	}); err != nil {
		return ReleaseResult{Info: info}, err
	}
	return ReleaseResult{Removed: true, Info: info}, nil
}

func (m *Manager) agentTaskPreserveReason(ctx context.Context, info Info) string {
	if statusOut, _, err := runGit(ctx, info.Path, "status", "--porcelain=v1"); err != nil {
		return "status_unavailable"
	} else if strings.TrimSpace(statusOut) != "" {
		return "uncommitted_changes"
	}
	baseSHA := ""
	if info.Metadata != nil {
		baseSHA = strings.TrimSpace(info.Metadata[MetadataKeyBaseSHA])
	}
	if baseSHA != "" && ValidateRefName(baseSHA) == nil {
		if countOut, _, err := runGit(ctx, info.Path, "rev-list", "--count", baseSHA+"..HEAD"); err == nil {
			if n, convErr := strconv.Atoi(strings.TrimSpace(countOut)); convErr == nil && n > 0 {
				return "unpushed_commits"
			}
		}
	}
	return ""
}

type porcelainStatusEntry struct {
	path      string
	origPath  string
	untracked bool
}

func parsePorcelainZStatus(raw string) []porcelainStatusEntry {
	if raw == "" {
		return nil
	}
	tokens := strings.Split(raw, "\x00")
	entries := make([]porcelainStatusEntry, 0, len(tokens))
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if len(tok) < 4 {
			continue
		}
		code := tok[:2]
		filePath := tok[3:]
		origPath := ""
		if (code[0] == 'R' || code[0] == 'C' || code[1] == 'R' || code[1] == 'C') && i+1 < len(tokens) {
			origPath = filepath.ToSlash(strings.TrimSpace(tokens[i+1]))
			i++
		}
		entries = append(entries, porcelainStatusEntry{
			path:      filepath.ToSlash(strings.TrimSpace(filePath)),
			origPath:  origPath,
			untracked: code == "??",
		})
	}
	return entries
}
