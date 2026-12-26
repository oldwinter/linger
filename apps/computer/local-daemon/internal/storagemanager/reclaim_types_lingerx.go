package storagemanager

import "errors"

// ErrInvalidIdleDays indicates an explicit idle_days value outside {7, 14, 30}.
var ErrInvalidIdleDays = errors.New("idle_days must be 7, 14, or 30")

// Tier 2 controlled history reclaim category identifiers.
const (
	CategoryTaskWorkspacesStaleCaches CleanupCategory = "task_workspaces_stale_caches"
	CategoryTaskWorkspacesArchived    CleanupCategory = "task_workspaces_archived"
	CategoryContextViewsReclaimable   CleanupCategory = "context_views_reclaimable"
)

// HistoryReclaimMode selects recoverable Trash/quarantine vs permanent removal.
type HistoryReclaimMode string

// Supported history reclaim modes. Trash is always the default.
const (
	HistoryReclaimModeTrash     HistoryReclaimMode = "trash"
	HistoryReclaimModePermanent HistoryReclaimMode = "permanent"
)

// DefaultHistoryReclaimIdleDays is the default idle age threshold in days.
const DefaultHistoryReclaimIdleDays = 14

// IsValidHistoryReclaimIdleDays reports whether days is a supported threshold.
func IsValidHistoryReclaimIdleDays(days int) bool {
	return days == 7 || days == 14 || days == 30
}

// IsValidHistoryReclaimCategory reports whether category is a Tier 2 history reclaim category.
func IsValidHistoryReclaimCategory(category CleanupCategory) bool {
	switch category {
	case CategoryTaskWorkspacesStaleCaches, CategoryTaskWorkspacesArchived, CategoryContextViewsReclaimable:
		return true
	default:
		return false
	}
}

// UnlinkedSharedTaskLinksResult summarizes verified symlink unlinking and
// shared_task_links row pruning after removing one task workspace directory.
type UnlinkedSharedTaskLinksResult struct {
	UnlinkedSymlinks int
	PrunedRows       int64
	SkippedActive    int
	SkippedUnsafe    int
}

// HistoryReclaimAutoRunSummary records the last opt-in background stale-cache run.
type HistoryReclaimAutoRunSummary struct {
	RanAtMs               int64 `json:"ran_at_ms"`
	IdleDays              int   `json:"idle_days"`
	ReclaimedBytes        int64 `json:"reclaimed_bytes"`
	CleanedItems          int   `json:"cleaned_items"`
	SkippedDirtyWorktrees int   `json:"skipped_dirty_worktrees"`
	SkippedActiveItems    int   `json:"skipped_active_items"`
	UnlinkedSymlinks      int   `json:"unlinked_symlinks"`
}

// HistoryReclaimPolicy persists the opt-in automatic stale-cache hygiene setting.
// Enabled is strictly false by default; auto-hygiene ONLY ever runs
// task_workspaces_stale_caches and NEVER deletes archived tasks or context views.
type HistoryReclaimPolicy struct {
	Enabled     bool                          `json:"enabled"`
	IdleDays    int                           `json:"idle_days"`
	UpdatedAtMs int64                         `json:"updated_at_ms,omitempty"`
	LastAutoRun *HistoryReclaimAutoRunSummary `json:"last_auto_run,omitempty"`
}

// HistoryReclaimPolicyUpdateRequest configures PUT /v1/storage/history-reclaim/policy.
type HistoryReclaimPolicyUpdateRequest struct {
	Enabled  *bool `json:"enabled,omitempty"`
	IdleDays *int  `json:"idle_days,omitempty"`
}

// HistoryReclaimStaleCacheItem summarizes one disposable cache/worktree/empty-dir
// candidate inside an idle task workspace.
type HistoryReclaimStaleCacheItem struct {
	ID              string `json:"id"`
	TaskID          string `json:"task_id"`
	Kind            string `json:"kind"` // empty_dir | clean_worktree | dependency_cache
	Label           string `json:"label"`
	Bytes           int64  `json:"bytes"`
	IdleDays        int    `json:"idle_days"`
	UpdatedAtMs     int64  `json:"updated_at_ms"`
	ProtectedReason string `json:"protected_reason,omitempty"`
}

// HistoryReclaimStaleCachesPreview aggregates disposable task workspace caches.
type HistoryReclaimStaleCachesPreview struct {
	ReclaimableBytes          int64                          `json:"reclaimable_bytes"`
	EmptyDirCount             int                            `json:"empty_dir_count"`
	CleanWorktreeCount        int                            `json:"clean_worktree_count"`
	CacheDirCount             int                            `json:"cache_dir_count"`
	SkippedDirtyWorktreeCount int                            `json:"skipped_dirty_worktree_count"`
	SkippedActiveCount        int                            `json:"skipped_active_count"`
	Items                     []HistoryReclaimStaleCacheItem `json:"items"`
}

// HistoryReclaimArchivedTaskItem summarizes one idle historical task directory.
type HistoryReclaimArchivedTaskItem struct {
	ID                 string `json:"id"`
	TaskID             string `json:"task_id"`
	Label              string `json:"label"`
	AgentID            string `json:"agent_id,omitempty"`
	RoomKey            string `json:"room_key,omitempty"`
	Bytes              int64  `json:"bytes"`
	IdleDays           int    `json:"idle_days"`
	UpdatedAtMs        int64  `json:"updated_at_ms"`
	LockedOrActive     bool   `json:"locked_or_active"`
	HasDirtyWorktree   bool   `json:"has_dirty_worktree"`
	DirtyWorktreeCount int    `json:"dirty_worktree_count"`
	HasBoundLink       bool   `json:"has_bound_link"`
	Eligible           bool   `json:"eligible"`
	ProtectedReason    string `json:"protected_reason,omitempty"`
}

// HistoryReclaimArchivedTasksPreview aggregates idle archived task directories.
type HistoryReclaimArchivedTasksPreview struct {
	TotalBytes       int64                            `json:"total_bytes"`
	ReclaimableBytes int64                            `json:"reclaimable_bytes"`
	EligibleCount    int                              `json:"eligible_count"`
	ProtectedCount   int                              `json:"protected_count"`
	Items            []HistoryReclaimArchivedTaskItem `json:"items"`
}

// HistoryReclaimContextViewItem summarizes one reclaimable context-view target.
type HistoryReclaimContextViewItem struct {
	ID                        string `json:"id"`
	Kind                      string `json:"kind"` // projection_caches | migrated_legacy_playground | unmigrated_legacy_playground | protected_legacy_artifact
	ViewHash                  string `json:"view_hash"`
	Label                     string `json:"label"`
	AgentID                   string `json:"agent_id,omitempty"`
	Bytes                     int64  `json:"bytes"`
	IdleDays                  int    `json:"idle_days"`
	UpdatedAtMs               int64  `json:"updated_at_ms"`
	LockedOrActive            bool   `json:"locked_or_active"`
	Migrated                  bool   `json:"migrated"`
	DefaultSuggested          bool   `json:"default_suggested"`
	RequiresExplicitSelection bool   `json:"requires_explicit_selection"`
	Eligible                  bool   `json:"eligible"`
	ProtectedReason           string `json:"protected_reason,omitempty"`
}

// HistoryReclaimContextViewsPreview aggregates reclaimable context-view targets.
type HistoryReclaimContextViewsPreview struct {
	TotalBytes            int64                           `json:"total_bytes"`
	ReclaimableBytes      int64                           `json:"reclaimable_bytes"`
	ProjectionCacheBytes  int64                           `json:"projection_cache_bytes"`
	MigratedLegacyBytes   int64                           `json:"migrated_legacy_bytes"`
	UnmigratedLegacyBytes int64                           `json:"unmigrated_legacy_bytes"`
	EligibleCount         int                             `json:"eligible_count"`
	ProtectedCount        int                             `json:"protected_count"`
	Items                 []HistoryReclaimContextViewItem `json:"items"`
}

// HistoryReclaimPreview is returned by GET /v1/storage/history-reclaim/preview.
type HistoryReclaimPreview struct {
	ScannedAtMs   int64                              `json:"scanned_at_ms"`
	IdleDays      int                                `json:"idle_days"`
	Incomplete    bool                               `json:"incomplete"`
	Policy        HistoryReclaimPolicy               `json:"policy"`
	StaleCaches   HistoryReclaimStaleCachesPreview   `json:"stale_caches"`
	ArchivedTasks HistoryReclaimArchivedTasksPreview `json:"archived_tasks"`
	ContextViews  HistoryReclaimContextViewsPreview  `json:"context_views"`
}

// HistoryReclaimExecuteRequest configures POST /v1/storage/history-reclaim/execute.
type HistoryReclaimExecuteRequest struct {
	Categories       []CleanupCategory  `json:"categories"`
	IdleDays         int                `json:"idle_days,omitempty"`
	Mode             HistoryReclaimMode `json:"mode,omitempty"`
	ConfirmPermanent bool               `json:"confirm_permanent,omitempty"`
	SelectedItemIDs  []string           `json:"selected_item_ids,omitempty"`
	ExplicitItemIDs  []string           `json:"explicit_item_ids,omitempty"`
}

// HistoryReclaimCategoryResult reports the exact outcome for one Tier 2 category.
type HistoryReclaimCategoryResult struct {
	Category              CleanupCategory       `json:"category"`
	Status                CleanupCategoryStatus `json:"status"`
	Mode                  HistoryReclaimMode    `json:"mode"`
	FreedBytes            int64                 `json:"freed_bytes"`
	TrashedBytes          int64                 `json:"trashed_bytes"`
	QuarantinedBytes      int64                 `json:"quarantined_bytes"`
	CleanedItems          int                   `json:"cleaned_items"`
	TrashedItems          int                   `json:"trashed_items"`
	QuarantinedItems      int                   `json:"quarantined_items"`
	SkippedItems          int                   `json:"skipped_items"`
	SkippedActiveItems    int                   `json:"skipped_active_items"`
	SkippedDirtyWorktrees int                   `json:"skipped_dirty_worktrees"`
	UnlinkedSymlinks      int                   `json:"unlinked_symlinks"`
	PrunedLinkRows        int64                 `json:"pruned_link_rows"`
	Errors                []string              `json:"errors,omitempty"`
}

// HistoryReclaimExecuteResult is returned by POST /v1/storage/history-reclaim/execute.
type HistoryReclaimExecuteResult struct {
	Mode                  HistoryReclaimMode             `json:"mode"`
	IdleDays              int                            `json:"idle_days"`
	FreedBytes            int64                          `json:"freed_bytes"`
	TrashedBytes          int64                          `json:"trashed_bytes"`
	QuarantinedBytes      int64                          `json:"quarantined_bytes"`
	CleanedItems          int                            `json:"cleaned_items"`
	TrashedItems          int                            `json:"trashed_items"`
	QuarantinedItems      int                            `json:"quarantined_items"`
	SkippedItems          int                            `json:"skipped_items"`
	SkippedActiveItems    int                            `json:"skipped_active_items"`
	SkippedDirtyWorktrees int                            `json:"skipped_dirty_worktrees"`
	UnlinkedSymlinks      int                            `json:"unlinked_symlinks"`
	PrunedLinkRows        int64                          `json:"pruned_link_rows"`
	Incomplete            bool                           `json:"incomplete"`
	Errors                []string                       `json:"errors"`
	Results               []HistoryReclaimCategoryResult `json:"results"`
	Preview               HistoryReclaimPreview          `json:"preview"`
	Policy                HistoryReclaimPolicy           `json:"policy"`
}
