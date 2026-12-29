package localvault

import (
	"net/http"
	"regexp"
	"time"
)

// AccessMode controls whether a mounted local vault is strictly read-only or
// permits controlled note appends inside one user-authorized relative folder.
type AccessMode string

// Supported access modes for mounted local vaults.
const (
	AccessReadOnly    AccessMode = "read_only"
	AccessAppendInbox AccessMode = "append_inbox"
)

// Size and result-count limits enforced across vault indexing, reading, searching, and inbox appends.
const (
	MaxVaultPathLength  = 4096
	MaxNoteFileBytes    = 2 << 20 // 2 MiB per Markdown note
	MaxReadCharsDefault = 12_000
	MaxReadCharsCeiling = 16_000
	MaxSearchLimit      = 20
	DefaultSearchLimit  = 8
	MaxChunkRunes       = 1_500
	MaxAppendBytes      = 256 << 10 // 256 KiB per append_inbox write
)

// VaultIDPattern matches host-generated local vault identifiers.
var VaultIDPattern = regexp.MustCompile(`^lvlt_[A-Za-z0-9_-]{8,64}$`)

// Error codes returned by localvault operations, control HTTP routes, and MCP tools.
const (
	ErrCodeNotFound           = "VAULT_NOT_FOUND"
	ErrCodeInvalidPath        = "VAULT_INVALID_PATH"
	ErrCodeSensitivePath      = "VAULT_SENSITIVE_PATH"
	ErrCodeSymlinkEscape      = "VAULT_SYMLINK_ESCAPE"
	ErrCodeReadOnly           = "VAULT_READ_ONLY"
	ErrCodeWriteOutsideInbox  = "VAULT_WRITE_OUTSIDE_INBOX"
	ErrCodeFileNotFound       = "VAULT_FILE_NOT_FOUND"
	ErrCodeDuplicate          = "VAULT_DUPLICATE"
	ErrCodeInvalidInput       = "VAULT_INVALID_INPUT"
	ErrCodeBinaryFile         = "VAULT_BINARY_FILE"
	ErrCodeFileTooLarge       = "VAULT_FILE_TOO_LARGE"
	ErrCodeFileAlreadyExists  = "VAULT_FILE_ALREADY_EXISTS"
	ErrCodeAmbiguousReference = "VAULT_AMBIGUOUS_REFERENCE"
	ErrCodeInternal           = "INTERNAL_ERROR"
)

// VaultError carries a stable machine-readable code and HTTP status.
type VaultError struct {
	Code       string
	Message    string
	HTTPStatus int
}

func (e *VaultError) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	return e.Code
}

func newVaultError(code, message string, status int) *VaultError {
	if status == 0 {
		status = http.StatusBadRequest
	}
	return &VaultError{Code: code, Message: message, HTTPStatus: status}
}

// VaultRecord is the host-authoritative persisted configuration of one mounted vault.
type VaultRecord struct {
	DisableContentIndex bool       `json:"disable_content_index,omitempty"`
	Exclude             []string   `json:"exclude,omitempty"`
	VaultID             string     `json:"vault_id"`
	TenantID            string     `json:"tenant_id,omitempty"`
	OwnerActorID        string     `json:"owner_actor_id,omitempty"`
	RootPath            string     `json:"root_path"`
	Label               string     `json:"label"`
	VaultName           string     `json:"vault_name"`
	IsObsidianVault     bool       `json:"is_obsidian_vault"`
	AccessMode          AccessMode `json:"access_mode"`
	WritableSubpath     string     `json:"writable_subpath,omitempty"`
	CreatedAt           string     `json:"created_at"`
	UpdatedAt           string     `json:"updated_at"`
}

// MountRequest configures a local directory mount on the host machine.
type MountRequest struct {
	DisableContentIndex bool       `json:"disable_content_index,omitempty"`
	Exclude             []string   `json:"exclude,omitempty"`
	TenantID            string     `json:"tenant_id,omitempty"`
	OwnerActorID        string     `json:"owner_actor_id,omitempty"`
	RootPath            string     `json:"root_path"`
	Label               string     `json:"label,omitempty"`
	AccessMode          AccessMode `json:"access_mode,omitempty"`
	WritableSubpath     string     `json:"writable_subpath,omitempty"`
}

// AccessUpdateRequest updates the host-side access contract for an existing vault.
type AccessUpdateRequest struct {
	VaultID         string     `json:"vault_id"`
	AccessMode      AccessMode `json:"access_mode"`
	WritableSubpath string     `json:"writable_subpath,omitempty"`
	Label           string     `json:"label,omitempty"`
}

// VaultStatus combines authoritative mount metadata with live index statistics.
type VaultStatus struct {
	VaultID         string     `json:"vault_id"`
	TenantID        string     `json:"tenant_id,omitempty"`
	OwnerActorID    string     `json:"owner_actor_id,omitempty"`
	RootPath        string     `json:"root_path,omitempty"`
	Label           string     `json:"label"`
	VaultName       string     `json:"vault_name"`
	IsObsidianVault bool       `json:"is_obsidian_vault"`
	AccessMode      AccessMode `json:"access_mode"`
	WritableSubpath string     `json:"writable_subpath,omitempty"`
	Status          string     `json:"status"` // ready | indexing | missing | error
	NoteCount       int        `json:"note_count"`
	ChunkCount      int        `json:"chunk_count"`
	LinkCount       int        `json:"link_count"`
	TagCount        int        `json:"tag_count"`
	IndexSizeBytes  int64      `json:"index_size_bytes"`
	IndexedAt       string     `json:"indexed_at,omitempty"`
	LastError       string     `json:"last_error,omitempty"`
	WatcherMode     string     `json:"watcher_mode"`
	CreatedAt       string     `json:"created_at"`
	UpdatedAt       string     `json:"updated_at"`
}

// ReindexResult summarizes an incremental or full index pass.
type ReindexResult struct {
	VaultID      string `json:"vault_id"`
	VaultName    string `json:"vault_name"`
	FilesScanned int    `json:"files_scanned"`
	FilesIndexed int    `json:"files_indexed"`
	FilesSkipped int    `json:"files_skipped"`
	FilesRemoved int    `json:"files_removed"`
	NoteCount    int    `json:"note_count"`
	ChunkCount   int    `json:"chunk_count"`
	LinkCount    int    `json:"link_count"`
	DurationMs   int64  `json:"duration_ms"`
	IndexedAt    string `json:"indexed_at"`
}

// SearchCaller binds owner-facing searches to the authenticated enrollment.
// Private host callers may omit it. MCP always supplies its own ID allowlist.
type SearchCaller struct {
	TenantID     string `json:"tenant_id"`
	OwnerActorID string `json:"owner_actor_id"`
}

// SearchRequest queries one or more authorized vaults.
type SearchRequest struct {
	Mode        string            `json:"mode,omitempty"`
	Caller      *SearchCaller     `json:"caller,omitempty"`
	Query       string            `json:"query"`
	Vault       string            `json:"vault,omitempty"`
	Tags        []string          `json:"tags,omitempty"`
	Frontmatter map[string]string `json:"frontmatter,omitempty"`
	PathPrefix  string            `json:"path_prefix,omitempty"`
	Limit       int               `json:"limit,omitempty"`
}

// SearchHit is one bounded excerpt returned by vault_search.
type SearchHit struct {
	MatchKind       string   `json:"matchKind,omitempty"`
	VaultID         string   `json:"vault_id"`
	VaultName       string   `json:"vault_name"`
	IsObsidianVault bool     `json:"is_obsidian_vault"`
	RelPath         string   `json:"rel_path"`
	Title           string   `json:"title"`
	HeadingPath     string   `json:"heading_path,omitempty"`
	StartLine       int      `json:"start_line"`
	EndLine         int      `json:"end_line"`
	Snippet         string   `json:"snippet"`
	Tags            []string `json:"tags,omitempty"`
	Score           float64  `json:"score"`
}

// SearchResponse returns ranked snippets across authorized vaults.
type SearchResponse struct {
	ContentIndexState string      `json:"contentIndexState,omitempty"`
	DegradedReason    string      `json:"degradedReason,omitempty"`
	Degraded          bool        `json:"degraded"`
	SearchedScope     string      `json:"searchedScope"`
	Query             string      `json:"query"`
	TotalHits         int         `json:"total_hits"`
	DurationMs        int64       `json:"duration_ms"`
	Hits              []SearchHit `json:"hits"`
}

// ReadRequest retrieves a bounded slice of one note by relative path or wikilink.
type ReadRequest struct {
	Vault     string `json:"vault,omitempty"`
	Path      string `json:"path,omitempty"`
	Wikilink  string `json:"wikilink,omitempty"`
	Heading   string `json:"heading,omitempty"`
	StartLine int    `json:"start_line,omitempty"`
	EndLine   int    `json:"end_line,omitempty"`
	MaxChars  int    `json:"max_chars,omitempty"`
}

// ReadResponse returns a traceable, line-numbered excerpt of a vault note.
type ReadResponse struct {
	VaultID         string         `json:"vault_id"`
	VaultName       string         `json:"vault_name"`
	IsObsidianVault bool           `json:"is_obsidian_vault"`
	RelPath         string         `json:"rel_path"`
	Title           string         `json:"title"`
	Heading         string         `json:"heading,omitempty"`
	StartLine       int            `json:"start_line"`
	EndLine         int            `json:"end_line"`
	TotalLines      int            `json:"total_lines"`
	Truncated       bool           `json:"truncated"`
	Tags            []string       `json:"tags,omitempty"`
	Aliases         []string       `json:"aliases,omitempty"`
	Frontmatter     map[string]any `json:"frontmatter,omitempty"`
	Content         string         `json:"content"`
}

// BacklinksRequest queries incoming (and optionally outgoing) wikilinks for a note.
type BacklinksRequest struct {
	Vault           string `json:"vault,omitempty"`
	Path            string `json:"path,omitempty"`
	Wikilink        string `json:"wikilink,omitempty"`
	IncludeOutgoing bool   `json:"include_outgoing,omitempty"`
}

// BacklinkEntry describes one wikilink edge between notes.
type BacklinkEntry struct {
	SourceRelPath string `json:"source_rel_path"`
	SourceTitle   string `json:"source_title"`
	TargetRaw     string `json:"target_raw"`
	TargetRelPath string `json:"target_rel_path,omitempty"`
	Heading       string `json:"heading,omitempty"`
	Alias         string `json:"alias,omitempty"`
	LineNo        int    `json:"line_no"`
	IsEmbed       bool   `json:"is_embed"`
	ContextLine   string `json:"context_line,omitempty"`
}

// BacklinksResponse reports bidirectional wikilink edges for one note.
type BacklinksResponse struct {
	VaultID         string          `json:"vault_id"`
	VaultName       string          `json:"vault_name"`
	IsObsidianVault bool            `json:"is_obsidian_vault"`
	RelPath         string          `json:"rel_path"`
	Title           string          `json:"title"`
	Incoming        []BacklinkEntry `json:"incoming"`
	Outgoing        []BacklinkEntry `json:"outgoing,omitempty"`
}

// OutlineRequest summarizes folders, tags, and recent notes for token-efficient orientation.
type OutlineRequest struct {
	Vault      string `json:"vault,omitempty"`
	PathPrefix string `json:"path_prefix,omitempty"`
	MaxDepth   int    `json:"max_depth,omitempty"`
}

// FolderSummary counts Markdown notes inside one relative folder.
type FolderSummary struct {
	Path      string `json:"path"`
	NoteCount int    `json:"note_count"`
}

// TagCount reports how many notes carry one normalized tag.
type TagCount struct {
	Tag   string `json:"tag"`
	Count int    `json:"count"`
}

// NoteSummary provides a compact reference to a vault note.
type NoteSummary struct {
	RelPath   string   `json:"rel_path"`
	Title     string   `json:"title"`
	Tags      []string `json:"tags,omitempty"`
	LineCount int      `json:"line_count"`
	IndexedAt string   `json:"indexed_at"`
}

// OutlineResponse provides a compact structural overview of a vault.
type OutlineResponse struct {
	VaultID         string          `json:"vault_id"`
	VaultName       string          `json:"vault_name"`
	IsObsidianVault bool            `json:"is_obsidian_vault"`
	AccessMode      AccessMode      `json:"access_mode"`
	WritableSubpath string          `json:"writable_subpath,omitempty"`
	NoteCount       int             `json:"note_count"`
	Folders         []FolderSummary `json:"folders"`
	TopTags         []TagCount      `json:"top_tags"`
	RecentNotes     []NoteSummary   `json:"recent_notes"`
}

// AppendInboxRequest creates or appends a Markdown note inside the vault's
// explicitly authorized writable_subpath.
type AppendInboxRequest struct {
	Vault        string `json:"vault"`
	RelativePath string `json:"relative_path"`
	Content      string `json:"content"`
	Mode         string `json:"mode,omitempty"` // "append" (default) | "create_only"
	Heading      string `json:"heading,omitempty"`
}

// AppendInboxResponse confirms a bounded write inside the authorized inbox subpath.
type AppendInboxResponse struct {
	VaultID         string `json:"vault_id"`
	VaultName       string `json:"vault_name"`
	IsObsidianVault bool   `json:"is_obsidian_vault"`
	RelPath         string `json:"rel_path"`
	Created         bool   `json:"created"`
	BytesWritten    int    `json:"bytes_written"`
}

// ResolvedFileResult describes a host-validated file inside a mounted vault.
type ResolvedFileResult struct {
	VaultID         string `json:"vault_id"`
	VaultName       string `json:"vault_name"`
	Label           string `json:"label"`
	IsObsidianVault bool   `json:"is_obsidian_vault"`
	RelPath         string `json:"rel_path"`
	RealPath        string `json:"real_path"`
	Title           string `json:"title,omitempty"`
}

func nowUTCString(now func() time.Time) string {
	if now == nil {
		return time.Now().UTC().Format(time.RFC3339Nano)
	}
	return now().UTC().Format(time.RFC3339Nano)
}
