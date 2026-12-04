// Package worktree manages isolated Git worktrees, read-only workspace
// inspection, unified diff generation, and terminal metadata linkage for the
// Local Computer Daemon.
package worktree

import (
	"errors"
	"fmt"
	"time"
)

const (
	// MaxTreeEntries caps the number of directory or search entries returned by Tree.
	MaxTreeEntries = 300
	// MaxFileReadBytes caps the byte length returned by ReadFile.
	MaxFileReadBytes = 256 * 1024
	// MinFileReadBytes is the lower bound accepted for caller-specified file read limits.
	MinFileReadBytes = 1024
	// MaxDiffBytes caps the UTF-8 byte length of a unified diff response.
	MaxDiffBytes = 256 * 1024
	// maxDiffCaptureBytes bounds raw git diff output captured before sensitive-section filtering.
	maxDiffCaptureBytes = MaxDiffBytes * 2
	// maxSearchVisitedDirs bounds recursive directory search traversal.
	maxSearchVisitedDirs = 120
	// binarySniffBytes is the leading byte window scanned for NUL bytes.
	binarySniffBytes = 8 * 1024
	// DefaultBranchPrefix namespaces Linger-managed worktree branches.
	DefaultBranchPrefix = "linger/"
)

// Stable error codes carried by *Error so callers never match error prose.
const (
	CodeInvalidPath          = "invalid_path"
	CodeOutsideWorktree      = "path_outside_workspace"
	CodeForbiddenPath        = "forbidden_path"
	CodeSensitiveFileBlocked = "sensitive_file_blocked"
	CodeNotGitRepo           = "not_git_repo"
	CodeInvalidBranch        = "invalid_branch"
	CodeInvalidRef           = "invalid_ref"
	CodeWorktreeDirty        = "worktree_dirty"
	CodeMainWorktreeBlocked  = "main_worktree_protected"
	CodeNotFound             = "not_found"
	CodeNotDirectory         = "not_a_directory"
	CodeNotFile              = "not_a_file"
	CodeConflict             = "conflict"
	CodeGitFailed            = "git_failed"
)

// Sentinel errors returned wrapped inside *Error.
var (
	ErrInvalidPath          = errors.New(CodeInvalidPath)
	ErrOutsideWorktree      = errors.New(CodeOutsideWorktree)
	ErrForbiddenPath        = errors.New(CodeForbiddenPath)
	ErrSensitiveFileBlocked = errors.New(CodeSensitiveFileBlocked)
	ErrNotGitRepo           = errors.New(CodeNotGitRepo)
	ErrInvalidBranch        = errors.New(CodeInvalidBranch)
	ErrInvalidRef           = errors.New(CodeInvalidRef)
	ErrWorktreeDirty        = errors.New(CodeWorktreeDirty)
	ErrMainWorktreeBlocked  = errors.New(CodeMainWorktreeBlocked)
	ErrNotFound             = errors.New(CodeNotFound)
	ErrNotDirectory         = errors.New(CodeNotDirectory)
	ErrNotFile              = errors.New(CodeNotFile)
	ErrConflict             = errors.New(CodeConflict)
	ErrGitFailed            = errors.New(CodeGitFailed)
)

// Error is a structured worktree error carrying a stable machine code.
type Error struct {
	Code    string
	Message string
	Cause   error
}

// Error implements error.
func (e *Error) Error() string {
	if e == nil {
		return ""
	}
	if e.Message != "" {
		return e.Message
	}
	if e.Cause != nil {
		return e.Cause.Error()
	}
	return e.Code
}

// Unwrap exposes the underlying sentinel or cause for errors.Is / errors.As.
func (e *Error) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

func newError(code string, sentinel error, format string, args ...any) *Error {
	return &Error{
		Code:    code,
		Message: fmt.Sprintf(format, args...),
		Cause:   sentinel,
	}
}

// ErrorCode returns the stable Code if err wraps *Error, or empty string otherwise.
func ErrorCode(err error) string {
	var wtErr *Error
	if errors.As(err, &wtErr) {
		return wtErr.Code
	}
	return ""
}

// PRInfo describes a GitHub Pull Request associated with a worktree branch.
type PRInfo struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	URL         string `json:"url"`
	State       string `json:"state"`
	HeadRefName string `json:"head_ref_name,omitempty"`
	BaseRefName string `json:"base_ref_name,omitempty"`
	IsDraft     bool   `json:"is_draft"`
}

// Info describes one Git worktree and its Linger metadata linkage.
type Info struct {
	ID              string            `json:"id"`
	RepoPath        string            `json:"repo_path"`
	Path            string            `json:"path"`
	Branch          string            `json:"branch"`
	BaseRef         string            `json:"base_ref,omitempty"`
	HeadSHA         string            `json:"head_sha,omitempty"`
	Slug            string            `json:"slug,omitempty"`
	TaskID          string            `json:"task_id,omitempty"`
	TerminalAddress string            `json:"terminal_address,omitempty"`
	PR              *PRInfo           `json:"pr,omitempty"`
	DirtyCount      int               `json:"dirty_count"`
	IsMain          bool              `json:"is_main"`
	Managed         bool              `json:"managed"`
	CreatedAt       string            `json:"created_at,omitempty"`
	Metadata        map[string]string `json:"metadata,omitempty"`
}

// FileChange describes one modified, staged, or untracked path in a worktree.
type FileChange struct {
	Path           string `json:"path"`
	OrigPath       string `json:"orig_path,omitempty"`
	IndexStatus    string `json:"index_status"`
	WorktreeStatus string `json:"worktree_status"`
	Staged         bool   `json:"staged"`
	Untracked      bool   `json:"untracked"`
	Additions      *int   `json:"additions,omitempty"`
	Deletions      *int   `json:"deletions,omitempty"`
}

// TreeEntry describes one directory or file returned by Tree.
type TreeEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Kind       string `json:"kind"`
	SizeBytes  int64  `json:"size_bytes"`
	ModifiedAt string `json:"modified_at"`
	Restricted bool   `json:"restricted"`
}

// TreeResult is the read-only listing or search result for a worktree directory.
type TreeResult struct {
	WorktreePath string      `json:"worktree_path"`
	Path         string      `json:"path"`
	ParentPath   string      `json:"parent_path"`
	Entries      []TreeEntry `json:"entries"`
	TotalEntries int         `json:"total_entries"`
	Truncated    bool        `json:"truncated"`
}

// FileResult is the read-only preview of one confined file in a worktree.
type FileResult struct {
	WorktreePath string `json:"worktree_path"`
	Path         string `json:"path"`
	Name         string `json:"name"`
	SizeBytes    int64  `json:"size_bytes"`
	LineCount    int    `json:"line_count"`
	Language     string `json:"language"`
	IsBinary     bool   `json:"is_binary"`
	Truncated    bool   `json:"truncated"`
	Content      string `json:"content"`
}

// StatusOptions configures a worktree Status / Diff query.
type StatusOptions struct {
	DiffPath  string
	Staged    bool
	IncludePR bool
}

// StatusResult returns branch state, changed files, unified diff, and optional PR info.
type StatusResult struct {
	Worktree      Info         `json:"worktree"`
	IsGit         bool         `json:"is_git"`
	Branch        string       `json:"branch"`
	HeadSHA       string       `json:"head_sha"`
	HeadSubject   string       `json:"head_subject"`
	Ahead         int          `json:"ahead"`
	Behind        int          `json:"behind"`
	DirtyCount    int          `json:"dirty_count"`
	Files         []FileChange `json:"files"`
	DiffPath      string       `json:"diff_path"`
	Staged        bool         `json:"staged"`
	Diff          string       `json:"diff"`
	DiffTruncated bool         `json:"diff_truncated"`
	PR            *PRInfo      `json:"pr,omitempty"`
}

// CreateOptions configures isolated Git worktree creation.
type CreateOptions struct {
	RepoPath        string
	BaseRef         string
	Branch          string
	Slug            string
	TaskID          string
	TerminalAddress string
	WorktreeRoot    string
	Metadata        map[string]string
}

// RemoveOptions configures removal of an isolated Git worktree.
type RemoveOptions struct {
	RepoPath     string
	Path         string
	Force        bool
	DeleteBranch bool
}

// PruneResult summarizes a git worktree prune and stale-ledger cleanup pass.
type PruneResult struct {
	PrunedRepos  []string `json:"pruned_repos"`
	RemovedPaths []string `json:"removed_paths"`
}

// Option customizes a Manager instance (primarily for testing).
type Option func(*Manager)

// WithPRDetector overrides the default gh-based pull request detector.
func WithPRDetector(fn func(ctxTimeout time.Duration, dirReal string) *PRInfo) Option {
	return func(m *Manager) {
		if fn != nil {
			m.prDetector = fn
			m.customPRDetector = true
		}
	}
}

// WithClock overrides the clock used for worktree creation timestamps.
func WithClock(now func() time.Time) Option {
	return func(m *Manager) {
		if now != nil {
			m.now = now
		}
	}
}
