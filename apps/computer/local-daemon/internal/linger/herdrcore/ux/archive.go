// Package ux implements Wave B3 herdr-core collaboration, archive, read-only
// past-session discovery, shadow Git checkpoints/rewind/branch, reliable
// submission, prompt verification, search, mutes/pins, schedulers, models,
// recap/replies, and zero-write landed branch detection.
package ux

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

const (
	// MaxArchiveEntries bounds persisted internal archive records.
	MaxArchiveEntries = 512
	// DefaultArchiveConversationLimit is the default item page size for archive previews.
	DefaultArchiveConversationLimit = 60
	// MaxArchiveConversationLimit caps archive conversation preview pages.
	MaxArchiveConversationLimit = 200
)

var (
	// ErrArchiveNotFound indicates an archive or past-session record does not exist.
	ErrArchiveNotFound = errors.New("archive entry not found")
	// ErrExternalSessionReadOnly indicates an attempt to delete an external
	// read-only past session on disk, which is forbidden (Owner Decision #3).
	ErrExternalSessionReadOnly = errors.New("external past sessions are read-only and cannot be deleted")
	// ErrInvalidReopenCwd indicates the reopen directory is invalid or missing.
	ErrInvalidReopenCwd = errors.New("invalid reopen working directory")
	// ErrUnsafeResumeSpec indicates a session_id or resume command failed strict
	// shell-injection and allowlist validation.
	ErrUnsafeResumeSpec = errors.New("unsafe session_id or resume command")

	validArchiveIDRe     = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
	validSafeSessionIDRe = regexp.MustCompile(`^[A-Za-z0-9._:@/-]{1,128}$`)
)

// IsValidSafeSessionID enforces a strict character allowlist for session IDs
// so untrusted session files can never inject shell metacharacters or traversal.
func IsValidSafeSessionID(sid string) bool {
	if sid == "" || strings.Contains(sid, "..") || strings.ContainsAny(sid, "\x00\r\n") {
		return false
	}
	return validSafeSessionIDRe.MatchString(sid)
}

// POSIXSingleQuote escapes s for POSIX /bin/sh single-quoted transport.
func POSIXSingleQuote(s string) (string, bool) {
	if s == "" || strings.ContainsAny(s, "\x00\r\n") {
		return "", false
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'", true
}

// BuildResumeArgv returns a safe direct-exec argv slice for resuming a known
// agent session, returning (nil, false) when agent or sessionID fails validation.
func BuildResumeArgv(agent, sessionID string) ([]string, bool) {
	sid := strings.TrimSpace(sessionID)
	if !IsValidSafeSessionID(sid) {
		return nil, false
	}
	switch strings.ToLower(strings.TrimSpace(agent)) {
	case "claude":
		return []string{"claude", "--resume", sid}, true
	case "codex":
		return []string{"codex", "resume", sid}, true
	case "pi":
		return []string{"pi", "--resume", sid}, true
	default:
		return nil, false
	}
}

// FormatSafeResumeCommand renders an allowlisted argv as a POSIX-single-quoted
// display string (reopen paths execute argv directly rather than via a shell).
func FormatSafeResumeCommand(argv []string) string {
	if len(argv) == 0 {
		return ""
	}
	parts := make([]string, 0, len(argv))
	for i, arg := range argv {
		if i == 0 || (i == 1 && (arg == "--resume" || arg == "resume")) {
			parts = append(parts, arg)
			continue
		}
		quoted, ok := POSIXSingleQuote(arg)
		if !ok {
			return ""
		}
		parts = append(parts, quoted)
	}
	return strings.Join(parts, " ")
}

// ResolveReopenArgv validates entry's session_id / resume_cmd and returns a
// direct-exec argv slice for terminal.run (or nil, nil for a plain shell reopen).
// Any unsafe session_id or arbitrary shell resume_cmd returns ErrUnsafeResumeSpec.
func ResolveReopenArgv(entry ArchiveEntry) ([]string, error) {
	sid := strings.TrimSpace(entry.SessionID)
	if sid != "" {
		if !IsValidSafeSessionID(sid) {
			return nil, ErrUnsafeResumeSpec
		}
		if argv, ok := BuildResumeArgv(entry.Agent, sid); ok {
			return argv, nil
		}
		return nil, nil
	}
	rawCmd := strings.TrimSpace(entry.ResumeCmd)
	if rawCmd == "" {
		return nil, nil
	}
	if strings.ContainsAny(rawCmd, "\x00\r\n;|&$`<>\\") {
		return nil, ErrUnsafeResumeSpec
	}
	fields := strings.Fields(rawCmd)
	if len(fields) != 3 {
		return nil, ErrUnsafeResumeSpec
	}
	unquotedSID := strings.Trim(fields[2], "'")
	if !IsValidSafeSessionID(unquotedSID) {
		return nil, ErrUnsafeResumeSpec
	}
	switch {
	case fields[0] == "claude" && fields[1] == "--resume":
		return []string{"claude", "--resume", unquotedSID}, nil
	case fields[0] == "codex" && fields[1] == "resume":
		return []string{"codex", "resume", unquotedSID}, nil
	case fields[0] == "pi" && fields[1] == "--resume":
		return []string{"pi", "--resume", unquotedSID}, nil
	default:
		return nil, ErrUnsafeResumeSpec
	}
}

// ArchiveEntry represents either an internal archived terminal record or a
// read-only discovered external past session.
type ArchiveEntry struct {
	ID            string            `json:"id"`
	Source        string            `json:"source"` // "archive" | "past_session"
	Address       string            `json:"address,omitempty"`
	Name          string            `json:"name,omitempty"`
	Title         string            `json:"title,omitempty"`
	Preview       string            `json:"preview,omitempty"`
	Agent         string            `json:"agent,omitempty"`
	SessionID     string            `json:"session_id,omitempty"`
	Cwd           string            `json:"cwd,omitempty"`
	ResumeCmd     string            `json:"resume_cmd,omitempty"`
	ArchivedAt    string            `json:"archived_at"`
	UpdatedAt     string            `json:"updated_at,omitempty"`
	ReadOnly      bool              `json:"read_only"`
	Labels        map[string]string `json:"labels,omitempty"`
	SourcePath    string            `json:"-"`
	SourceRootDir string            `json:"-"`
	SourceRelPath string            `json:"-"`
}

// ArchiveCreateInput holds sanitized terminal metadata captured when explicitly
// archiving a terminal.
type ArchiveCreateInput struct {
	Address    string            `json:"address"`
	Name       string            `json:"name,omitempty"`
	Title      string            `json:"title,omitempty"`
	Preview    string            `json:"preview,omitempty"`
	Agent      string            `json:"agent,omitempty"`
	SessionID  string            `json:"session_id,omitempty"`
	Cwd        string            `json:"cwd,omitempty"`
	ResumeCmd  string            `json:"resume_cmd,omitempty"`
	Labels     map[string]string `json:"labels,omitempty"`
	SourcePath string            `json:"-"`
}

// ArchiveStoreOptions configures ArchiveStore persistence and read-only scanning.
type ArchiveStoreOptions struct {
	StateDir     string
	HomeDir      string
	AgyHomeDir   string
	Transcript   *transcript.Engine
	PastSessions *PastSessionsScanner
	Now          func() time.Time
}

// ArchiveStore manages LingerX's internal archive records (persisted atomically
// at $XDG_STATE_HOME/linger/herdr-core/archive.json) and merges them with
// strictly read-only external past sessions.
type ArchiveStore struct {
	mu           sync.Mutex
	stateDir     string
	filePath     string
	transcript   *transcript.Engine
	pastSessions *PastSessionsScanner
	now          func() time.Time
	entries      map[string]ArchiveEntry
}

// NewArchiveStore constructs an ArchiveStore and loads existing internal archive
// records from archive.json if present.
func NewArchiveStore(opts ArchiveStoreOptions) *ArchiveStore {
	clock := opts.Now
	if clock == nil {
		clock = time.Now
	}
	filePath := ""
	if strings.TrimSpace(opts.StateDir) != "" {
		filePath = filepath.Join(opts.StateDir, "archive.json")
	}
	scanner := opts.PastSessions
	if scanner == nil && strings.TrimSpace(opts.HomeDir) != "" {
		scanner = NewPastSessionsScanner(PastSessionsOptions{
			HomeDir:    opts.HomeDir,
			AgyHomeDir: opts.AgyHomeDir,
			Now:        clock,
		})
	}
	s := &ArchiveStore{
		stateDir:     opts.StateDir,
		filePath:     filePath,
		transcript:   opts.Transcript,
		pastSessions: scanner,
		now:          clock,
		entries:      make(map[string]ArchiveEntry),
	}
	s.loadLocked()
	return s
}

// Keep transcript locations in private state only. ArchiveEntry is also sent over the wire.
type storedArchiveEntry struct {
	ArchiveEntry
	Path string `json:"source_path,omitempty"`
}

func (s *ArchiveStore) loadLocked() {
	if s.filePath == "" {
		return
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		return
	}
	var list []storedArchiveEntry
	if json.Unmarshal(raw, &list) != nil {
		return
	}
	for _, record := range list {
		entry := record.ArchiveEntry
		if filepath.IsAbs(record.Path) {
			entry.SourcePath = record.Path
			entry.SourceRootDir = filepath.Dir(record.Path)
			entry.SourceRelPath = filepath.Base(record.Path)
		}
		if !validArchiveIDRe.MatchString(entry.ID) || entry.Source != "archive" {
			continue
		}
		entry.ReadOnly = false
		s.entries[entry.ID] = entry
	}
}

func (s *ArchiveStore) saveLocked() error {
	if s.filePath == "" {
		return nil
	}
	list := make([]storedArchiveEntry, 0, len(s.entries))
	for _, entry := range s.entries {
		list = append(list, storedArchiveEntry{ArchiveEntry: entry, Path: entry.SourcePath})
	}
	sort.Slice(list, func(i, j int) bool {
		return list[i].ArchivedAt > list[j].ArchivedAt
	})
	encoded, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	return transcript.WriteFileAtomic(s.filePath, append(encoded, '\n'))
}

// Archive stores a new internal archive record atomically in archive.json.
func (s *ArchiveStore) Archive(input ArchiveCreateInput) (ArchiveEntry, error) {
	if s == nil {
		return ArchiveEntry{}, errors.New("archive store is nil")
	}
	now := s.now().UTC()
	seed := fmt.Sprintf("%s|%s|%d", strings.TrimSpace(input.Address), strings.TrimSpace(input.SessionID), now.UnixNano())
	sum := sha256.Sum256([]byte(seed))
	id := "arc-" + hex.EncodeToString(sum[:8])

	labels := make(map[string]string, len(input.Labels))
	for k, v := range input.Labels {
		k = strings.TrimSpace(k)
		if k != "" {
			labels[k] = redact.Text(v)
		}
	}

	sid := strings.TrimSpace(input.SessionID)
	if sid != "" && !IsValidSafeSessionID(sid) {
		return ArchiveEntry{}, ErrUnsafeResumeSpec
	}
	resumeCmd := strings.TrimSpace(input.ResumeCmd)
	if resumeCmd != "" {
		probe := ArchiveEntry{Agent: strings.TrimSpace(input.Agent), SessionID: sid, ResumeCmd: resumeCmd}
		argv, err := ResolveReopenArgv(probe)
		if err != nil {
			return ArchiveEntry{}, err
		}
		resumeCmd = FormatSafeResumeCommand(argv)
	} else if argv, ok := BuildResumeArgv(input.Agent, sid); ok {
		resumeCmd = FormatSafeResumeCommand(argv)
	}

	entry := ArchiveEntry{
		ID:         id,
		Source:     "archive",
		Address:    strings.TrimSpace(input.Address),
		Name:       redact.Text(strings.TrimSpace(input.Name)),
		Title:      redact.Text(strings.TrimSpace(input.Title)),
		Preview:    clipRunes(redact.Text(strings.TrimSpace(input.Preview)), 280),
		Agent:      strings.TrimSpace(input.Agent),
		SessionID:  sid,
		Cwd:        strings.TrimSpace(input.Cwd),
		ResumeCmd:  resumeCmd,
		ArchivedAt: now.Format(time.RFC3339),
		UpdatedAt:  now.Format(time.RFC3339),
		ReadOnly:   false,
		Labels:     labels,
		SourcePath: strings.TrimSpace(input.SourcePath),
	}
	if entry.SourcePath != "" && filepath.IsAbs(entry.SourcePath) {
		entry.SourceRootDir = filepath.Dir(entry.SourcePath)
		entry.SourceRelPath = filepath.Base(entry.SourcePath)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	previous := s.entries
	s.entries = maps.Clone(previous)
	if _, exists := s.entries[id]; !exists && len(s.entries) >= MaxArchiveEntries {
		// Evict the single oldest archive record (no cliff-clear).
		oldestID := ""
		oldestTS := ""
		for existingID, existing := range s.entries {
			if oldestID == "" || existing.ArchivedAt < oldestTS {
				oldestID = existingID
				oldestTS = existing.ArchivedAt
			}
		}
		if oldestID != "" {
			delete(s.entries, oldestID)
		}
	}
	s.entries[id] = entry
	if err := s.saveLocked(); err != nil {
		s.entries = previous
		return ArchiveEntry{}, err
	}
	return entry, nil
}

// List returns internal archived records combined with strictly read-only
// external past sessions, sorted newest-first.
func (s *ArchiveStore) List(ctx context.Context) []ArchiveEntry {
	if s == nil {
		return []ArchiveEntry{}
	}
	out := s.Saved()
	if scanner := s.pastSessions; scanner != nil {
		out = append(out, scanner.Scan(ctx)...)
	}
	sortArchives(out)
	return out
}

// Saved snapshots internal records without scanning external agent directories.
func (s *ArchiveStore) Saved() []ArchiveEntry {
	s.mu.Lock()
	out := make([]ArchiveEntry, 0, len(s.entries)+32)
	for _, entry := range s.entries {
		out = append(out, entry)
	}
	s.mu.Unlock()
	sortArchives(out)
	return out
}
func sortArchives(out []ArchiveEntry) {
	sort.Slice(out, func(i, j int) bool {
		ti := out[i].UpdatedAt
		if ti == "" {
			ti = out[i].ArchivedAt
		}
		tj := out[j].UpdatedAt
		if tj == "" {
			tj = out[j].ArchivedAt
		}
		if ti != tj {
			return ti > tj
		}
		return out[i].ID < out[j].ID
	})
}

// Get locates an internal archive record or a read-only external past session.
func (s *ArchiveStore) Get(ctx context.Context, id string) (ArchiveEntry, bool) {
	if s == nil {
		return ArchiveEntry{}, false
	}
	id = strings.TrimSpace(id)
	if !validArchiveIDRe.MatchString(id) {
		return ArchiveEntry{}, false
	}
	s.mu.Lock()
	if entry, ok := s.entries[id]; ok {
		s.mu.Unlock()
		return entry, true
	}
	scanner := s.pastSessions
	s.mu.Unlock()

	if scanner != nil {
		return scanner.Lookup(ctx, id)
	}
	return ArchiveEntry{}, false
}

// Delete removes ONLY LingerX's internal archive record from archive.json.
// External past sessions are strictly read-only and NEVER deleted from disk
// (Owner Decision #3).
func (s *ArchiveStore) Delete(id string) error {
	if s == nil {
		return ErrArchiveNotFound
	}
	id = strings.TrimSpace(id)
	if !validArchiveIDRe.MatchString(id) {
		return ErrArchiveNotFound
	}
	if strings.HasPrefix(id, "ps-") {
		return ErrExternalSessionReadOnly
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[id]
	if !ok {
		return ErrArchiveNotFound
	}
	delete(s.entries, id)
	if err := s.saveLocked(); err != nil {
		s.entries[id] = entry
		return err
	}
	return nil
}

// ReadConversation returns a zero-terminal read-only transcript preview for an
// archived tab or discovered past session, passing every item and nested map
// through recursive redact.InputMap + redact.Text so zero secrets leak.
func (s *ArchiveStore) ReadConversation(
	ctx context.Context,
	id string,
	before *int64,
	limit int,
	imageURLBase string,
) (transcript.ConversationPage, error) {
	entry, ok := s.Get(ctx, id)
	if !ok {
		return transcript.ConversationPage{Supported: false, Items: []transcript.Item{}}, ErrArchiveNotFound
	}
	if limit <= 0 {
		limit = DefaultArchiveConversationLimit
	}
	if limit > MaxArchiveConversationLimit {
		limit = MaxArchiveConversationLimit
	}

	if s.transcript != nil && entry.SourceRootDir != "" && entry.SourceRelPath != "" && entry.Agent != "" {
		ref := transcript.SessionRef{
			Agent:     entry.Agent,
			SessionID: entry.SessionID,
			RootDir:   entry.SourceRootDir,
			RelPath:   entry.SourceRelPath,
			FullPath:  filepath.Join(entry.SourceRootDir, entry.SourceRelPath),
		}
		page, err := s.transcript.ReadSessionFile(ctx, ref, entry.Cwd, transcript.PageOptions{
			Before:       before,
			Limit:        limit,
			ImageURLBase: imageURLBase,
		})
		if err == nil && page.Supported {
			return RedactConversationPage(page), nil
		}
	}

	// Fallback preview from captured archive snapshot when no backing transcript file exists.
	items := []transcript.Item{}
	if entry.Preview != "" {
		items = append(items, transcript.Item{
			ID:   "snapshot.0",
			Kind: transcript.KindAssistant,
			Time: entry.ArchivedAt,
			Text: redact.Text(entry.Preview),
		})
	}
	return RedactConversationPage(transcript.ConversationPage{
		Supported: len(items) > 0,
		Agent:     entry.Agent,
		SessionID: entry.SessionID,
		Start:     0,
		End:       int64(len(items)),
		HasMore:   false,
		Items:     items,
	}), nil
}

// RedactConversationPage applies recursive redact.InputMap and redact.Text
// across every user-visible field of a ConversationPage.
func RedactConversationPage(page transcript.ConversationPage) transcript.ConversationPage {
	if len(page.Items) > 0 {
		clean := make([]transcript.Item, len(page.Items))
		for i, item := range page.Items {
			item.Text = redact.Text(item.Text)
			if item.Tool != nil {
				toolCopy := *item.Tool
				toolCopy.Summary = redact.Text(toolCopy.Summary)
				toolCopy.Result = redact.Text(toolCopy.Result)
				toolCopy.Diff = redact.Text(toolCopy.Diff)
				if toolCopy.Input != nil {
					toolCopy.Input = redact.InputMap(toolCopy.Input)
				}
				item.Tool = &toolCopy
			}
			clean[i] = item
		}
		page.Items = clean
	}
	if len(page.Todos) > 0 {
		todos := make([]transcript.TodoItem, len(page.Todos))
		for i, todo := range page.Todos {
			todo.Content = redact.Text(todo.Content)
			todo.ActiveForm = redact.Text(todo.ActiveForm)
			todos[i] = todo
		}
		page.Todos = todos
	}
	if len(page.Queued) > 0 {
		queued := make([]transcript.QueuedMessage, len(page.Queued))
		for i, q := range page.Queued {
			q.Text = redact.Text(q.Text)
			queued[i] = q
		}
		page.Queued = queued
	}
	page.AskUserQuestion = redact.Text(page.AskUserQuestion)
	return page
}

// ValidateReopenCwd verifies that cwd is an absolute, existing real directory
// (not a file, broken symlink, or relative traversal) before reopening a session.
func ValidateReopenCwd(cwd string) (string, error) {
	trimmed := strings.TrimSpace(cwd)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return "", ErrInvalidReopenCwd
	}
	clean := filepath.Clean(trimmed)
	info, err := os.Lstat(clean)
	if err != nil {
		return "", ErrInvalidReopenCwd
	}
	if info.Mode()&os.ModeSymlink != 0 {
		resolved, err := filepath.EvalSymlinks(clean)
		if err != nil {
			return "", ErrInvalidReopenCwd
		}
		clean = filepath.Clean(resolved)
		info, err = os.Stat(clean)
		if err != nil {
			return "", ErrInvalidReopenCwd
		}
	}
	if !info.IsDir() {
		return "", ErrInvalidReopenCwd
	}
	return clean, nil
}

func clipRunes(raw string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(raw)
	if len(runes) <= maxRunes {
		return raw
	}
	return string(runes[:maxRunes])
}
