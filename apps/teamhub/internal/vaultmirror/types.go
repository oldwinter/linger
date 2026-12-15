// Package vaultmirror implements LingerX's readable local Agent Vault Mirror
// and content-deduplicated Local Recovery time-machine snapshots without SQL
// migrations or background polling loops.
package vaultmirror

import (
	"errors"
	"time"
)

// Vault mirror and Local Recovery filenames, schema versions, and policy limits.
const (
	// ManifestSchemaVersion identifies the vault-mirror manifest.json layout.
	ManifestSchemaVersion = 1
	// SnapshotSchemaVersion identifies the local-recovery snapshot JSON layout.
	SnapshotSchemaVersion = 1

	ManifestFilename          = "manifest.json"
	ReadmeFilename            = "README.md"
	ConfigFilename            = "config.json"
	IndexFilename             = "index.jsonl"
	StyleProfileRelativePath  = "profile/style-profile.md"
	StyleProfileStoreFilename = "style-profile.md"
	MaxStyleProfileBytes      = 16000

	DefaultDebounce      = 1500 * time.Millisecond
	DefaultMaxWait       = 5000 * time.Millisecond
	MinDebounceMS        = 250
	MaxDebounceMS        = 15000
	DefaultRetentionDays = 30
	MinRetentionDays     = 7
	MaxRetentionDays     = 365
	DefaultMaxSnapshots  = 200
	MinMaxSnapshots      = 20
	MaxMaxSnapshots      = 2000
	DefaultMaxTotalBytes = int64(100 << 20) // 100 MiB
	MinMaxTotalBytes     = int64(10 << 20)  // 10 MiB
	MaxMaxTotalBytes     = int64(1 << 30)   // 1 GiB

	MaxSkillMirrorFileBytes = int64(512 << 10) // 512 KiB
	MaxMirrorFileReadBytes  = int64(2 << 20)   // 2 MiB
	MaxDiffLines            = 4000
	MaxNoteRunes            = 280
	DefaultHistoryLimit     = 30
	MaxHistoryLimit         = 100
	RuntimeCommitMinGap     = 5 * time.Minute
)

var (
	// ErrNotFound reports a missing tenant, actor, mirror file, or snapshot.
	ErrNotFound = errors.New("vault mirror or recovery resource was not found")
	// ErrForbidden reports an unauthorized owner or sponsor operation.
	ErrForbidden = errors.New("only the owner or sponsor can access this resource")
	// ErrInvalid reports malformed parameters, paths, or parsed edits.
	ErrInvalid = errors.New("vault mirror or recovery request is invalid")
	// ErrConflict reports an optimistic concurrency conflict between local edits and authority.
	ErrConflict = errors.New("local edit conflicts with newer authoritative state")
	// ErrReadOnly reports an attempt to apply back a read-only or redacted mirror file.
	ErrReadOnly = errors.New("this mirrored file is read-only and cannot be applied back")
	// ErrSecretBlocked reports that secret scanning blocked applying local edits.
	ErrSecretBlocked = errors.New("potential credentials or redaction placeholders were detected")
	// ErrUnavailable reports that the vault mirror or recovery store is unavailable.
	ErrUnavailable = errors.New("vault mirror or recovery service is unavailable")
)

// AssetKind classifies one mirrored or snapshotted asset file.
type AssetKind string

// Supported AssetKind values for mirrored and snapshotted files.
const (
	AssetKindReadme       AssetKind = "readme"
	AssetKindManifest     AssetKind = "manifest"
	AssetKindUserProfile  AssetKind = "user_profile"
	AssetKindStyleProfile AssetKind = "style_profile"
	AssetKindRules        AssetKind = "rules"
	AssetKindAgentSoul    AssetKind = "agent_soul"
	AssetKindAgentMemory  AssetKind = "agent_memory"
	AssetKindSummary      AssetKind = "agent_summary"
	AssetKindJournal      AssetKind = "agent_journal"
	AssetKindSession      AssetKind = "agent_session"
	AssetKindRoutines     AssetKind = "agent_routines"
	AssetKindLookAround   AssetKind = "agent_look_around"
	AssetKindMCPs         AssetKind = "agent_mcps"
	AssetKindConnectors   AssetKind = "agent_connectors"
	AssetKindSkillFile    AssetKind = "agent_skill_file"
)

// FileSyncStatus describes the relationship between authority, manifest baseline, and disk.
type FileSyncStatus string

// Supported FileSyncStatus values describing authority vs disk state.
const (
	SyncStatusSynced            FileSyncStatus = "synced"
	SyncStatusLocalModified     FileSyncStatus = "local_modified"
	SyncStatusConflict          FileSyncStatus = "conflict"
	SyncStatusReadOnlyModified  FileSyncStatus = "read_only_modified"
	SyncStatusRedactedReadOnly  FileSyncStatus = "redacted_readonly"
	SyncStatusOrphanedLocalEdit FileSyncStatus = "orphaned_local_edit"
	SyncStatusMissingOnDisk     FileSyncStatus = "missing_on_disk"
)

// SnapshotTrigger names the cause of a Local Recovery snapshot.
type SnapshotTrigger string

// Supported SnapshotTrigger values naming why a snapshot was created.
const (
	TriggerManual          SnapshotTrigger = "manual"
	TriggerPreSoulEdit     SnapshotTrigger = "pre_soul_edit"
	TriggerPreMemoryEdit   SnapshotTrigger = "pre_memory_edit"
	TriggerPreProfileEdit  SnapshotTrigger = "pre_profile_edit"
	TriggerPreStyleEdit    SnapshotTrigger = "pre_style_edit"
	TriggerPreRulesEdit    SnapshotTrigger = "pre_rules_edit"
	TriggerPreRoutinesEdit SnapshotTrigger = "pre_routines_edit"
	TriggerPreMCPEdit      SnapshotTrigger = "pre_mcp_edit"
	TriggerPreLookAround   SnapshotTrigger = "pre_look_around_edit"
	TriggerPreSkillChange  SnapshotTrigger = "pre_skill_change"
	TriggerPreAgentImport  SnapshotTrigger = "pre_agent_import"
	TriggerPreAgentArchive SnapshotTrigger = "pre_agent_archive"
	TriggerPreAgentDelete  SnapshotTrigger = "pre_agent_delete"
	TriggerPreMirrorApply  SnapshotTrigger = "pre_mirror_apply"
	TriggerPreRollback     SnapshotTrigger = "pre_rollback"
	TriggerNightlyDreaming SnapshotTrigger = "nightly_dreaming"
)

// SnapshotScope distinguishes full-workspace snapshots from single-asset snapshots.
type SnapshotScope string

// Supported SnapshotScope values for workspace-wide vs single-asset snapshots.
const (
	ScopeWorkspace SnapshotScope = "workspace"
	ScopeAsset     SnapshotScope = "asset"
)

// Policy controls mirror sync debounce and Local Recovery retention caps.
type Policy struct {
	AutoSync      bool  `json:"auto_sync"`
	DebounceMS    int   `json:"debounce_ms"`
	RetentionDays int   `json:"retention_days"`
	MaxSnapshots  int   `json:"max_snapshots"`
	MaxTotalBytes int64 `json:"max_total_bytes"`
}

// DefaultPolicy returns safe, bounded defaults for mirror sync and recovery retention.
func DefaultPolicy() Policy {
	return Policy{
		AutoSync:      true,
		DebounceMS:    int(DefaultDebounce / time.Millisecond),
		RetentionDays: DefaultRetentionDays,
		MaxSnapshots:  DefaultMaxSnapshots,
		MaxTotalBytes: DefaultMaxTotalBytes,
	}
}

// PolicyPatch holds optional policy updates.
type PolicyPatch struct {
	AutoSync      *bool
	DebounceMS    *int
	RetentionDays *int
	MaxSnapshots  *int
	MaxTotalBytes *int64
}

// RedactionFinding records a scrubbed credential location without echoing any secret bytes.
type RedactionFinding struct {
	File           string `json:"file"`
	Line           int    `json:"line"`
	Column         int    `json:"column"`
	Rule           string `json:"rule"`
	Severity       string `json:"severity"`
	MaskedLocation string `json:"masked_location"`
}

// RenderedFile is one desired mirrored file produced from authoritative state.
type RenderedFile struct {
	RelativePath     string
	AssetKind        AssetKind
	AgentActorID     string
	AgentName        string
	Editable         bool
	ReadOnlyReason   string
	BaseRevision     string
	Content          []byte
	SHA256           string
	StructuredJSON   []byte
	StructuredSHA256 string
	Redactions       []RedactionFinding
	ApplyBackBlocked bool
	UpdatedAt        time.Time
}

// ManifestEntry records the last-synced baseline of one mirrored file.
type ManifestEntry struct {
	RelativePath     string    `json:"relative_path"`
	AssetKind        AssetKind `json:"asset_kind"`
	AgentActorID     string    `json:"agent_actor_id,omitempty"`
	AgentName        string    `json:"agent_name,omitempty"`
	Editable         bool      `json:"editable"`
	ReadOnlyReason   string    `json:"readonly_reason,omitempty"`
	BaseRevision     string    `json:"base_revision,omitempty"`
	SyncedSHA256     string    `json:"synced_sha256"`
	SizeBytes        int64     `json:"size_bytes"`
	RedactionCount   int       `json:"redaction_count"`
	ApplyBackBlocked bool      `json:"apply_back_blocked"`
	UpdatedAt        time.Time `json:"updated_at"`
}

// Manifest is stored at manifest.json inside each owner's mirror root.
type Manifest struct {
	SchemaVersion int                      `json:"schema_version"`
	TenantID      string                   `json:"tenant_id"`
	OwnerActorID  string                   `json:"owner_actor_id"`
	SyncedAt      time.Time                `json:"synced_at"`
	AgentDirs     map[string]string        `json:"agent_dirs"`
	Entries       map[string]ManifestEntry `json:"entries"`
	Redactions    []RedactionFinding       `json:"redactions"`
}

// TreeEntry is one mirrored file row returned to UI and CLI callers.
type TreeEntry struct {
	RelativePath     string         `json:"relative_path"`
	AssetKind        AssetKind      `json:"asset_kind"`
	AgentActorID     string         `json:"agent_actor_id,omitempty"`
	AgentName        string         `json:"agent_name,omitempty"`
	Editable         bool           `json:"editable"`
	ReadOnlyReason   string         `json:"readonly_reason,omitempty"`
	SyncStatus       FileSyncStatus `json:"sync_status"`
	SizeBytes        int64          `json:"size_bytes"`
	BaseRevision     string         `json:"base_revision,omitempty"`
	SyncedSHA256     string         `json:"synced_sha256,omitempty"`
	AuthoritySHA256  string         `json:"authority_sha256,omitempty"`
	DiskSHA256       string         `json:"disk_sha256,omitempty"`
	RedactionCount   int            `json:"redaction_count"`
	ApplyBackBlocked bool           `json:"apply_back_blocked"`
	UpdatedAt        time.Time      `json:"updated_at"`
}

// DiffLineKind marks one line inside a unified diff hunk.
type DiffLineKind string

// Supported DiffLineKind values for unified diff hunks.
const (
	DiffLineContext DiffLineKind = "context"
	DiffLineAdded   DiffLineKind = "added"
	DiffLineRemoved DiffLineKind = "removed"
)

// DiffLine is a single line inside a DiffHunk.
type DiffLine struct {
	Kind    DiffLineKind `json:"kind"`
	OldLine *int         `json:"old_line,omitempty"`
	NewLine *int         `json:"new_line,omitempty"`
	Text    string       `json:"text"`
}

// DiffHunk groups contiguous diff lines with surrounding context.
type DiffHunk struct {
	OldStart int        `json:"old_start"`
	OldCount int        `json:"old_count"`
	NewStart int        `json:"new_start"`
	NewCount int        `json:"new_count"`
	Lines    []DiffLine `json:"lines"`
}

// FileDiff compares one mirrored or snapshotted file between two states.
type FileDiff struct {
	RelativePath string     `json:"relative_path"`
	AssetKind    AssetKind  `json:"asset_kind"`
	AgentActorID string     `json:"agent_actor_id,omitempty"`
	AgentName    string     `json:"agent_name,omitempty"`
	Status       string     `json:"status"` // added, removed, modified, unchanged
	AddedLines   int        `json:"added_lines"`
	RemovedLines int        `json:"removed_lines"`
	Truncated    bool       `json:"truncated"`
	Hunks        []DiffHunk `json:"hunks"`
}

// FileDetail returns authoritative content, optional disk content, and line diff for one path.
type FileDetail struct {
	Entry            TreeEntry          `json:"entry"`
	AuthorityContent string             `json:"authority_content"`
	DiskContent      *string            `json:"disk_content,omitempty"`
	DiffHunks        []DiffHunk         `json:"diff_hunks"`
	AddedLines       int                `json:"added_lines"`
	RemovedLines     int                `json:"removed_lines"`
	Redactions       []RedactionFinding `json:"redactions"`
}

// MirrorStatus summarizes mirror health, pending edits, and recovery storage metrics.
type MirrorStatus struct {
	TenantID             string     `json:"tenant_id"`
	OwnerActorID         string     `json:"owner_actor_id"`
	IsLocalInstallation  bool       `json:"is_local_installation"`
	LocalMirrorPath      string     `json:"local_mirror_path,omitempty"`
	LocalRecoveryPath    string     `json:"local_recovery_path,omitempty"`
	AutoSync             bool       `json:"auto_sync"`
	LastSyncedAt         *time.Time `json:"last_synced_at,omitempty"`
	FileCount            int        `json:"file_count"`
	TotalMirrorBytes     int64      `json:"total_mirror_bytes"`
	PendingExternalEdits int        `json:"pending_external_edits"`
	ConflictCount        int        `json:"conflict_count"`
	RedactionCount       int        `json:"redaction_count"`
	SnapshotCount        int        `json:"snapshot_count"`
	RecoveryTotalBytes   int64      `json:"recovery_total_bytes"`
	Policy               Policy     `json:"policy"`
}

// SyncResult reports the outcome of one incremental mirror sync pass.
type SyncResult struct {
	Status                 MirrorStatus       `json:"status"`
	WrittenFiles           []string           `json:"written_files"`
	UnchangedFiles         int                `json:"unchanged_files"`
	RemovedFiles           []string           `json:"removed_files"`
	PreservedExternalEdits []string           `json:"preserved_external_edits"`
	Redactions             []RedactionFinding `json:"redactions"`
}

// ApplyConflict reports a path whose authoritative state moved since last mirror sync.
type ApplyConflict struct {
	RelativePath string `json:"relative_path"`
	Reason       string `json:"reason"`
}

// ApplyResult reports the outcome of applying external disk edits back to authority.
type ApplyResult struct {
	SafetySnapshotID string             `json:"safety_snapshot_id,omitempty"`
	AppliedPaths     []string           `json:"applied_paths"`
	Conflicts        []ApplyConflict    `json:"conflicts"`
	BlockedSecrets   []RedactionFinding `json:"blocked_secrets"`
	Status           MirrorStatus       `json:"status"`
}

// DiscardResult reports the outcome of discarding local disk modifications.
type DiscardResult struct {
	RestoredPaths []string     `json:"restored_paths"`
	Status        MirrorStatus `json:"status"`
}

// SnapshotEntry records one asset stored in a Local Recovery snapshot.
type SnapshotEntry struct {
	RelativePath     string    `json:"relative_path"`
	AssetKind        AssetKind `json:"asset_kind"`
	AgentActorID     string    `json:"agent_actor_id,omitempty"`
	AgentName        string    `json:"agent_name,omitempty"`
	BaseRevision     string    `json:"base_revision,omitempty"`
	ContentSHA256    string    `json:"content_sha256"`
	StructuredSHA256 string    `json:"structured_sha256,omitempty"`
	SizeBytes        int64     `json:"size_bytes"`
	Restorable       bool      `json:"restorable"`
	ReadOnlyReason   string    `json:"readonly_reason,omitempty"`
}

// SnapshotManifest is stored at local-recovery/<tenant>/<owner>/snapshots/<id>.json.
type SnapshotManifest struct {
	SchemaVersion          int                `json:"schema_version"`
	ID                     string             `json:"id"`
	TenantID               string             `json:"tenant_id"`
	OwnerActorID           string             `json:"owner_actor_id"`
	CreatedAt              time.Time          `json:"created_at"`
	Trigger                SnapshotTrigger    `json:"trigger"`
	Scope                  SnapshotScope      `json:"scope"`
	TargetAgentActorID     string             `json:"target_agent_actor_id,omitempty"`
	TargetAgentName        string             `json:"target_agent_name,omitempty"`
	Note                   string             `json:"note"`
	Pinned                 bool               `json:"pinned"`
	RestoredFromSnapshotID string             `json:"restored_from_snapshot_id,omitempty"`
	CompositeSHA256        string             `json:"composite_sha256"`
	AssetCount             int                `json:"asset_count"`
	TotalBytes             int64              `json:"total_bytes"`
	AssetsSummary          []string           `json:"assets_summary"`
	Redactions             []RedactionFinding `json:"redactions"`
	Entries                []SnapshotEntry    `json:"entries"`
}

// SnapshotSummary is the lightweight list representation persisted in index.jsonl.
type SnapshotSummary struct {
	ID                     string          `json:"id"`
	CreatedAt              time.Time       `json:"created_at"`
	Trigger                SnapshotTrigger `json:"trigger"`
	Scope                  SnapshotScope   `json:"scope"`
	TargetAgentActorID     string          `json:"target_agent_actor_id,omitempty"`
	TargetAgentName        string          `json:"target_agent_name,omitempty"`
	Note                   string          `json:"note"`
	Pinned                 bool            `json:"pinned"`
	RestoredFromSnapshotID string          `json:"restored_from_snapshot_id,omitempty"`
	CompositeSHA256        string          `json:"composite_sha256"`
	AssetCount             int             `json:"asset_count"`
	TotalBytes             int64           `json:"total_bytes"`
	AssetsSummary          []string        `json:"assets_summary"`
	RedactionCount         int             `json:"redaction_count"`
}

// SnapshotListPage returns cursor-paginated recovery snapshots newest first.
type SnapshotListPage struct {
	Items      []SnapshotSummary `json:"items"`
	HasMore    bool              `json:"has_more"`
	NextCursor string            `json:"next_cursor,omitempty"`
	TotalCount int               `json:"total_count"`
	TotalBytes int64             `json:"total_bytes"`
}

// SnapshotDetail returns full manifest metadata plus per-entry info.
type SnapshotDetail struct {
	Summary SnapshotSummary `json:"summary"`
	Entries []SnapshotEntry `json:"entries"`
}

// SnapshotDiffResult compares a snapshot against current live authority or another snapshot.
type SnapshotDiffResult struct {
	SnapshotID   string     `json:"snapshot_id"`
	CompareTo    string     `json:"compare_to"`
	Files        []FileDiff `json:"files"`
	AddedTotal   int        `json:"added_total"`
	RemovedTotal int        `json:"removed_total"`
}

// RestoreSkippedItem explains why one asset in a snapshot was not restored.
type RestoreSkippedItem struct {
	RelativePath string `json:"relative_path"`
	Reason       string `json:"reason"`
}

// RestoreResult reports the outcome of a reversible Time Machine rollback.
type RestoreResult struct {
	SafetySnapshotID       string               `json:"safety_snapshot_id"`
	RestoredFromSnapshotID string               `json:"restored_from_snapshot_id"`
	AppliedPaths           []string             `json:"applied_paths"`
	SkippedItems           []RestoreSkippedItem `json:"skipped_items"`
	MirrorSyncedAt         time.Time            `json:"mirror_synced_at"`
	Status                 MirrorStatus         `json:"status"`
}

// StyleProfileRecord describes the owner's local editable personal writing style profile.
type StyleProfileRecord struct {
	Exists     bool       `json:"exists"`
	Markdown   string     `json:"markdown"`
	MirrorPath string     `json:"mirror_path"`
	UpdatedAt  *time.Time `json:"updated_at,omitempty"`
}
