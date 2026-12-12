package daemon

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
)

// serviceFeatureAgentTaskWorktree in runner.welcome's service_features advertises
// that Agent Service accepts RunResult.worktree_summary on completed Operations.
const serviceFeatureAgentTaskWorktree = "agent_task_worktree"

const worktreeOperationTimeout = 10 * time.Second

// NewSharedWorktreeManager creates the shared Daemon worktree.Manager rooted
// under stateDirectory/worktrees, or returns nil when stateDirectory is empty.
func NewSharedWorktreeManager(stateDirectory string) *worktree.Manager {
	trimmed := strings.TrimSpace(stateDirectory)
	if trimmed == "" {
		return nil
	}
	return worktree.NewManager(filepath.Join(trimmed, "worktrees"))
}

// resolveWorktreeManager returns the shared Daemon worktree.Manager used by
// both Herdr Core terminals and native Agent Task (AlterEgo) worktree isolation.
func resolveWorktreeManager(override *worktree.Manager, stateDirectory string) *worktree.Manager {
	if override != nil {
		return override
	}
	return NewSharedWorktreeManager(stateDirectory)
}

func (d *Daemon) worktreeManager() (*worktree.Manager, map[string]any) {
	if d.worktrees != nil {
		return d.worktrees, nil
	}
	return nil, map[string]any{
		"status": "unavailable",
		"detail": "Worktree manager is not configured on this Computer",
	}
}

func (d *Daemon) captureTaskWorktreeSummary(ctx context.Context, spec provider.OperationSpec) *worktree.TaskSummary {
	if d == nil || d.worktrees == nil || spec.WorktreeIsolation == nil || spec.WorktreeIsolation.Path == "" {
		return nil
	}
	summaryCtx, cancel := context.WithTimeout(ctx, worktreeOperationTimeout)
	defer cancel()
	summary, err := d.worktrees.SummarizeTaskWorktree(summaryCtx, spec.WorktreeIsolation.Path)
	if err != nil {
		slog.Warn("runner.worktree.summary_failed", "task_id", spec.WorktreeIsolation.TaskID, "error", err)
		return nil
	}
	if summary.Branch == "" || summary.HeadSHA == "" {
		return nil
	}
	return &summary
}

func (d *Daemon) releaseTaskWorktreeOnCancel(ctx context.Context, spec provider.OperationSpec) {
	if d == nil || d.worktrees == nil || spec.WorktreeIsolation == nil || spec.WorktreeIsolation.TaskID == "" {
		return
	}
	releaseCtx, cancel := context.WithTimeout(ctx, worktreeOperationTimeout)
	defer cancel()
	res, err := d.worktrees.ReleaseForAgentTask(releaseCtx, spec.WorktreeIsolation.TaskID, false)
	if err != nil {
		slog.Warn("runner.worktree.release_failed", "task_id", spec.WorktreeIsolation.TaskID, "error", err)
		return
	}
	slog.Info("runner.worktree.released",
		"task_id", spec.WorktreeIsolation.TaskID,
		"removed", res.Removed,
		"preserved", res.Preserved,
		"reclaimable", res.Reclaimable,
		"reason", res.Reason,
	)
}
