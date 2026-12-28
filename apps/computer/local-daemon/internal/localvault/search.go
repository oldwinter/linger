package localvault

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

type vaultSearchResult struct {
	hits  []SearchHit
	index string
	err   error
}

// Exclusions are root-relative path.Match patterns. A matched directory
// excludes all descendants, including rows left in a pre-existing index.
func excluded(rel string, patterns []string) bool {
	for _, pattern := range patterns {
		for p := rel; p != "." && p != "/"; p = path.Dir(p) {
			if match, err := path.Match(strings.ToLower(pattern), strings.ToLower(p)); err != nil || match {
				return true
			}
		}
	}
	return false
}

// A mount stores the canonical path. Reject replacement of the root itself
// or an ancestor with a symlink before traversing the directory handle.
func (s *VaultStore) openVaultRoot(dir string) (*os.Root, error) {
	if s.mountedRoot == "" {
		return os.OpenRoot(dir)
	}
	canonical, err := filepath.EvalSymlinks(dir)
	if err != nil || canonical != s.mountedRoot {
		return nil, errors.New("vault root changed")
	}
	current, err := os.Lstat(canonical)
	if err != nil || !current.IsDir() {
		return nil, errors.New("vault directory is missing")
	}
	root, err := os.OpenRoot(canonical)
	if err != nil {
		return nil, err
	}
	opened, openErr := root.Stat(".")
	if openErr != nil || !os.SameFile(current, opened) {
		_ = root.Close()
		return nil, errors.New("vault root changed")
	}
	return root, nil
}

// Check indexed rows against the live mount too. A file or parent may
// have been replaced by a link since the last successful index update.
func (s *VaultStore) searchable(root *os.Root, rel string) bool {
	if !validIndexPath(rel) || !IsMarkdownFile(rel) || excluded(rel, s.exclude) {
		return false
	}
	var prefix string
	for _, segment := range strings.Split(rel, "/") {
		prefix = path.Join(prefix, segment)
		info, err := root.Lstat(prefix)
		if err != nil || info.Mode()&fs.ModeSymlink != 0 {
			return false
		}
		if prefix == rel {
			return info.Mode().IsRegular() && info.Size() <= MaxNoteFileBytes
		}
	}
	return false
}

func (s *VaultStore) indexStateLocked(ctx context.Context) string {
	if s.disableContentIndex {
		return "disabled"
	}
	if _, err := os.Stat(s.dbPath); err != nil || s.lastError != "" {
		return "unavailable"
	}
	var built, chunks, indexed bool
	err := s.db.QueryRowContext(ctx, `
 SELECT EXISTS(SELECT 1 FROM vault_meta WHERE key='indexed_at' AND value!=''),
 EXISTS(SELECT 1 FROM vault_chunks), EXISTS(SELECT 1 FROM vault_chunks_fts)`).Scan(&built, &chunks, &indexed)
	if err != nil || chunks != indexed {
		return "unavailable"
	}
	if !built && (s.lastSyncedAt.IsZero() || chunks) {
		return "unindexed"
	}
	return "ready"
}

func limitOrDefault(limit int) int {
	if limit <= 0 {
		return DefaultSearchLimit
	}
	return min(limit, MaxSearchLimit)
}

// Search keeps the bounded hit-only interface for direct store callers.
func (s *VaultStore) Search(ctx context.Context, record VaultRecord, req SearchRequest, limit int) ([]SearchHit, error) {
	result := s.search(ctx, record, req, limit)
	return result.hits[:min(len(result.hits), limitOrDefault(limit))], result.err
}

func (s *VaultStore) search(ctx context.Context, record VaultRecord, req SearchRequest, limit int) (result vaultSearchResult) {
	switch req.Mode {
	case "", "all", "filename", "content":
	default:
		return vaultSearchResult{err: newVaultError(ErrCodeInvalidInput, "Invalid local vault search mode.", http.StatusBadRequest)}
	}
	limit = limitOrDefault(limit)
	root, err := s.openVaultRoot(record.RootPath)
	if err != nil {
		return vaultSearchResult{err: err}
	}
	defer root.Close()
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return vaultSearchResult{err: errors.New("vault store is closed")}
	}
	if req.Mode != "filename" {
		result.index = s.indexStateLocked(ctx)
		// Preserve incremental freshness for legacy callers, but never bootstrap
		// a missing index or a restored, unsynced store on a search request.
		if req.Mode == "" && result.index == "ready" && !s.lastSyncedAt.IsZero() && s.now().Sub(s.lastSyncedAt) > queryFreshnessTTL {
			s.mu.RUnlock()
			_, err = s.Sync(ctx, record.VaultID, record.VaultName, record.RootPath, false)
			s.mu.RLock()
			if s.closed {
				s.mu.RUnlock()
				return vaultSearchResult{err: errors.New("vault store is closed")}
			}
			if err != nil {
				result.index = "unavailable"
			}
		}
	}
	defer s.mu.RUnlock()
	if err := ctx.Err(); err != nil {
		return vaultSearchResult{err: err}
	}
	if result.index == "ready" {
		body := req
		body.Mode = "content"
		result.hits, err = s.searchIndexedLocked(ctx, root, record, body, limit)
		if err != nil {
			if ctx.Err() != nil {
				return vaultSearchResult{err: ctx.Err()}
			}
			result.index = "unavailable"
			result.hits = nil
		}
	}
	if req.Mode == "content" || (req.Mode != "filename" && strings.TrimSpace(req.Query) == "") {
		return result
	}
	needle := strings.ToLower(strings.TrimSpace(req.Query))
	names := make(map[string]bool, len(result.hits))
	for i, hit := range result.hits {
		if strings.Contains(strings.ToLower(hit.RelPath), needle) {
			result.hits[i].MatchKind = "both"
			names[hit.RelPath] = true
		}
	}
	filenames, err := s.filenameHits(ctx, root, record, req, needle, limit)
	if err != nil {
		return vaultSearchResult{err: err}
	}
	for _, hit := range filenames {
		if !names[hit.RelPath] {
			result.hits = append(result.hits, hit)
		}
	}
	// Legacy queries also discover frontmatter aliases and tags.
	if req.Mode == "" && result.index == "ready" && len(result.hits) == 0 {
		result.hits, result.err = s.searchIndexedLocked(ctx, root, record, req, limit)
	}
	return result
}

// Walk only directory metadata. No note is opened or parsed for a filename hit.
func (s *VaultStore) filenameHits(ctx context.Context, root *os.Root, record VaultRecord, req SearchRequest, needle string, limit int) ([]SearchHit, error) {
	prefix := strings.ToLower(strings.Trim(strings.TrimSpace(strings.ReplaceAll(req.PathPrefix, `\`, "/")), "/"))
	var hits []SearchHit
	err := fs.WalkDir(root.FS(), ".", func(rel string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			if rel == "." {
				return err
			}
			return nil
		}
		if rel == "." {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if d.IsDir() {
			if IsIgnoredDirName(d.Name()) || excluded(rel, s.exclude) {
				return fs.SkipDir
			}
			return nil
		}
		lower := strings.ToLower(rel)
		if !strings.Contains(lower, needle) || (prefix != "" && lower != prefix && !strings.HasPrefix(lower, prefix+"/")) || !s.searchable(root, rel) {
			return nil
		}
		if len(req.Tags) > 0 || len(req.Frontmatter) > 0 {
			var id int64
			var fm string
			err := s.db.QueryRowContext(ctx, "SELECT note_id,frontmatter_json FROM vault_notes WHERE rel_path=?", rel).Scan(&id, &fm)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if errors.Is(err, sql.ErrNoRows) || !matchesFrontmatterFilter(fm, req.Frontmatter) {
				return nil
			}
			tags := s.loadNoteTagsLocked(ctx, id)
			for _, raw := range req.Tags {
				tag := normalizeTag(raw)
				if tag != "" && !slices.ContainsFunc(tags, func(t string) bool { return t == tag || strings.HasPrefix(t, tag+"/") }) {
					return nil
				}
			}
		}
		hits = append(hits, SearchHit{
			MatchKind:       "filename",
			VaultID:         record.VaultID,
			VaultName:       record.VaultName,
			IsObsidianVault: record.IsObsidianVault,
			RelPath:         rel,
			Title:           path.Base(rel),
			StartLine:       1,
			EndLine:         1,
			Score:           0.01,
		})
		if len(hits) >= limit {
			return fs.SkipAll
		}
		return nil
	})
	return hits, err
}
