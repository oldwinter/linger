package storagemanager

import "errors"

// CleanupCategory enumerates the strictly allowlisted Local Daemon cleanup
// targets accepted by POST /v1/storage/cleanup. Arbitrary paths are never accepted.
type CleanupCategory string

// Allowlisted Local Daemon storage cleanup categories.
// Note: legacy "stale_worktrees_and_caches" is intentionally retired and
// rejected so older daemons can never be invoked on the legacy worktrees path.
const (
	CategoryRuntimeHomesIdle  CleanupCategory = "runtime_homes_idle"
	CategoryOperationTmpStale CleanupCategory = "operation_tmp_stale"
	CategoryStaleToolCachesV2 CleanupCategory = "stale_tool_caches_v2"
)

// IsValidCleanupCategory reports whether value is an allowlisted cleanup category.
func IsValidCleanupCategory(value CleanupCategory) bool {
	switch value {
	case CategoryRuntimeHomesIdle, CategoryOperationTmpStale, CategoryStaleToolCachesV2:
		return true
	default:
		return false
	}
}

var (
	// ErrInvalidCategory indicates a cleanup request named a non-allowlisted category.
	ErrInvalidCategory = errors.New("invalid storage cleanup category")
	// ErrInvalidRequest indicates a malformed or empty storage cleanup request.
	ErrInvalidRequest = errors.New("invalid storage cleanup request")
	// ErrStateDirectoryMissing indicates StateDirectory was not configured.
	ErrStateDirectoryMissing = errors.New("storage manager state directory is not configured")
)

// ActiveOperation summarizes one in-flight Daemon Operation for active-state
// protection during storage scanning and cleanup.
type ActiveOperation struct {
	OperationID         string
	AgentID             string
	RuntimeType         string
	ExecutionContextKey string
	ContextViewRef      string
}

// LiveResident summarizes one resident runtime process that currently holds a
// runtime home or context directory.
type LiveResident struct {
	Provider    string
	AgentID     string
	ContextKey  string
	RuntimeHome string
	Parked      bool
}

// StorageDirectoryStat reports usage for one managed directory under StateDirectory.
type StorageDirectoryStat struct {
	Key              string `json:"key"`
	Bytes            int64  `json:"bytes"`
	ReclaimableBytes int64  `json:"reclaimable_bytes"`
	EntryCount       int    `json:"entry_count"`
	ActiveCount      int    `json:"active_count"`
	Exists           bool   `json:"exists"`
	Truncated        bool   `json:"truncated"`
	Path             string `json:"path"`
}

// ContextUsageItem summarizes one assistant/context/runtime directory under StateDirectory.
type ContextUsageItem struct {
	ID               string `json:"id"`
	Category         string `json:"category"`
	Label            string `json:"label"`
	Provider         string `json:"provider,omitempty"`
	Bytes            int64  `json:"bytes"`
	ReclaimableBytes int64  `json:"reclaimable_bytes"`
	Active           bool   `json:"active"`
	UpdatedAtMs      int64  `json:"updated_at_ms"`
}

// CleanupCategoryStatus classifies the outcome of one cleanup category.
type CleanupCategoryStatus string

// Category cleanup outcomes reported by POST /v1/storage/cleanup.
const (
	CleanupStatusSucceeded CleanupCategoryStatus = "succeeded"
	CleanupStatusPartial   CleanupCategoryStatus = "partial"
	CleanupStatusSkipped   CleanupCategoryStatus = "skipped"
	CleanupStatusFailed    CleanupCategoryStatus = "failed"
)

// StorageSummary is returned by GET /v1/storage/summary.
type StorageSummary struct {
	ScannedAtMs           int64                  `json:"scanned_at_ms"`
	Cached                bool                   `json:"cached"`
	Truncated             bool                   `json:"truncated"`
	Incomplete            bool                   `json:"incomplete"`
	StateDirectory        string                 `json:"state_directory"`
	TotalBytes            int64                  `json:"total_bytes"`
	ReclaimableBytes      int64                  `json:"reclaimable_bytes"`
	ActiveOperationsCount int                    `json:"active_operations_count"`
	Categories            []StorageDirectoryStat `json:"categories"`
	Contexts              []ContextUsageItem     `json:"contexts"`
}

// CleanupRequest configures POST /v1/storage/cleanup.
type CleanupRequest struct {
	Categories []CleanupCategory `json:"categories"`
}

// CleanupCategoryResult reports the exact outcome for one allowlisted category.
type CleanupCategoryResult struct {
	Category           CleanupCategory       `json:"category"`
	Status             CleanupCategoryStatus `json:"status"`
	BeforeBytes        int64                 `json:"before_bytes"`
	AfterBytes         int64                 `json:"after_bytes"`
	FreedBytes         int64                 `json:"freed_bytes"`
	CleanedItems       int                   `json:"cleaned_items"`
	SkippedItems       int                   `json:"skipped_items"`
	SkippedActiveItems int                   `json:"skipped_active_items"`
	Errors             []string              `json:"errors,omitempty"`
}

// CleanupResult is returned by POST /v1/storage/cleanup.
type CleanupResult struct {
	BeforeBytes        int64                   `json:"before_bytes"`
	AfterBytes         int64                   `json:"after_bytes"`
	FreedBytes         int64                   `json:"freed_bytes"`
	Incomplete         bool                    `json:"incomplete"`
	CleanedItems       int                     `json:"cleaned_items"`
	SkippedItems       int                     `json:"skipped_items"`
	SkippedActiveItems int                     `json:"skipped_active_items"`
	Errors             []string                `json:"errors"`
	Results            []CleanupCategoryResult `json:"results"`
	Summary            StorageSummary          `json:"summary"`
}
