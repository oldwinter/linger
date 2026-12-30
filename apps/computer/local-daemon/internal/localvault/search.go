package localvault

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
)

const exactFilenameScore = 1.0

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
// or an ancestor with a symlink or junction before traversing the directory handle.
func (s *VaultStore) openVaultRoot(dir string) (*os.Root, error) {
	cleanDir := filepath.Clean(dir)
	if s.mountedRoot == "" {
		current, err := os.Lstat(cleanDir)
		if err != nil || isMountEntryLinkOrReparse(cleanDir, current) || !current.IsDir() {
			return nil, errors.New("vault directory is missing")
		}
		return os.OpenRoot(cleanDir)
	}
	linfo, lerr := os.Lstat(cleanDir)
	if lerr != nil || isMountEntryLinkOrReparse(cleanDir, linfo) || !linfo.IsDir() {
		return nil, errors.New("vault root changed")
	}
	canonical, err := filepath.EvalSymlinks(cleanDir)
	if err != nil || !sameHostPath(canonical, s.mountedRoot) {
		return nil, errors.New("vault root changed")
	}
	if finalPath, finalErr := resolveFinalMountRootPath(cleanDir); finalErr != nil {
		return nil, errors.New("vault root changed")
	} else if finalPath != "" && !sameHostPath(finalPath, s.mountedRoot) {
		return nil, errors.New("vault root changed")
	}
	current, err := os.Lstat(canonical)
	if err != nil || isMountEntryLinkOrReparse(canonical, current) || !current.IsDir() {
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

func (s *VaultStore) openLiveRoot(rootPath string) (*os.Root, error) {
	dir := rootPath
	if dir == "" {
		dir = s.mountedRoot
	}
	if dir == "" {
		return nil, nil
	}
	return s.openVaultRoot(dir)
}

func (s *VaultStore) verifyLiveNoteTarget(root *os.Root, rel string) error {
	if root == nil || s.searchable(root, rel) {
		return nil
	}
	if _, lerr := root.Lstat(rel); errors.Is(lerr, os.ErrNotExist) {
		return newVaultError(ErrCodeFileNotFound, "Vault note not found.", http.StatusNotFound)
	}
	return newVaultError(ErrCodeSymlinkEscape, "Vault note is not an accessible single-link regular file.", http.StatusForbidden)
}

func (s *VaultStore) liveNoteReadable(relPath string) bool {
	liveRoot, err := s.openLiveRoot("")
	if err != nil {
		return false
	}
	if liveRoot == nil {
		return true
	}
	defer liveRoot.Close()
	return s.searchable(liveRoot, relPath)
}

// Check indexed rows against the live mount too. A file or parent may
// have been replaced by a link or hardlink since the last successful index update.
func (s *VaultStore) searchable(root *os.Root, rel string) bool {
	if !validIndexPath(rel) || !IsMarkdownFile(rel) || excluded(rel, s.exclude) {
		return false
	}
	var prefix string
	for _, segment := range strings.Split(rel, "/") {
		prefix = path.Join(prefix, segment)
		info, err := root.Lstat(prefix)
		if err != nil || isFileInfoLinkOrReparse(info) {
			return false
		}
		if prefix == rel {
			if !info.Mode().IsRegular() || info.Size() > MaxNoteFileBytes {
				return false
			}
			return verifySingleLinkHandleInRoot(root, rel) == nil
		}
		if !info.IsDir() {
			return false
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
	var built, notes, chunks, indexed bool
	err := s.db.QueryRowContext(ctx, `
 SELECT EXISTS(SELECT 1 FROM vault_meta WHERE key='indexed_at' AND value!=''),
 EXISTS(SELECT note_id, rel_path, frontmatter_json FROM vault_notes),
 EXISTS(SELECT 1 FROM vault_chunks), EXISTS(SELECT 1 FROM vault_chunks_fts)`).Scan(&built, &notes, &chunks, &indexed)
	if err != nil || notes != chunks || chunks != indexed {
		return "unavailable"
	}
	if !built {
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

func (req SearchRequest) hasIndexFilters() bool {
	return len(req.Tags) > 0 || len(req.Frontmatter) > 0
}

func rankedHits(hits []SearchHit, limit int) []SearchHit {
	slices.SortFunc(hits, func(a, b SearchHit) int {
		return cmp.Or(cmp.Compare(b.Score, a.Score), cmp.Compare(a.VaultID, b.VaultID), cmp.Compare(a.RelPath, b.RelPath))
	})
	return hits[:min(len(hits), limit)]
}

// Search keeps the bounded hit-only interface for direct store callers.
func (s *VaultStore) Search(ctx context.Context, record VaultRecord, req SearchRequest, limit int) ([]SearchHit, error) {
	result := s.search(ctx, record, req, limit)
	return rankedHits(result.hits, limitOrDefault(limit)), result.err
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
	if req.Mode != "filename" || req.hasIndexFilters() {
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
	if req.hasIndexFilters() && result.index != "ready" {
		return result
	}
	needle := normalizeFilenameNeedle(req.Query)
	var filenames []SearchHit
	if req.Mode == "filename" || (req.Mode != "content" && needle != "") {
		filenames, err = s.filenameHits(ctx, root, record, req, needle, limit)
		if err != nil {
			if ctx.Err() != nil {
				return vaultSearchResult{err: ctx.Err()}
			}
			if req.hasIndexFilters() {
				return vaultSearchResult{index: "unavailable"}
			}
			return vaultSearchResult{err: err}
		}
	}
	if req.Mode == "filename" || result.index != "ready" {
		result.hits = filenames
		return result
	}
	result.hits, err = s.searchIndexedLocked(ctx, root, record, req, limit, filenames)
	if err != nil {
		if ctx.Err() != nil {
			return vaultSearchResult{err: ctx.Err()}
		}
		if req.hasIndexFilters() {
			filenames = nil
		}
		return vaultSearchResult{index: "unavailable", hits: filenames}
	}
	if req.Mode == "content" || needle == "" {
		return result
	}
	names := make(map[string]bool, len(result.hits))
	for i, hit := range result.hits {
		lower := strings.ToLower(hit.RelPath)
		if strings.Contains(lower, needle) {
			result.hits[i].MatchKind = "both"
			result.hits[i].Score += filenameScore(lower, needle)
			names[hit.RelPath] = true
		}
	}
	for _, hit := range filenames {
		if !names[hit.RelPath] {
			result.hits = append(result.hits, hit)
		}
	}
	return result
}

// normalizeFilenameNeedle canonicalizes a user query for POSIX relative path
// matching without altering literal content/FTS queries.
func normalizeFilenameNeedle(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return ""
	}
	s = strings.ReplaceAll(s, `\`, "/")
	for strings.Contains(s, "//") {
		s = strings.ReplaceAll(s, "//", "/")
	}
	if trimmed := strings.Trim(s, "/"); trimmed != "" {
		return trimmed
	}
	return s
}

// Exact paths, basenames and stems outrank any body-only match. Partial
// filenames are a fallback below indexed matches.
func filenameScore(lower, needle string) float64 {
	base := path.Base(lower)
	ext := path.Ext(base)
	if lower == needle || base == needle || strings.TrimSuffix(base, ext) == needle || strings.TrimSuffix(lower, ext) == needle {
		return exactFilenameScore
	}
	return 0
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
		if isRootDirEntryReparse(root, rel, d) {
			if d.IsDir() {
				return fs.SkipDir
			}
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
		if req.hasIndexFilters() {
			var id int64
			var fm string
			err := s.db.QueryRowContext(ctx, "SELECT note_id,frontmatter_json FROM vault_notes WHERE rel_path=?", rel).Scan(&id, &fm)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if !json.Valid([]byte(fm)) {
				return errors.New("invalid indexed frontmatter")
			}
			if !matchesFrontmatterFilter(fm, req.Frontmatter) {
				return nil
			}
			tags, err := s.loadNoteTagsLocked(ctx, id)
			if err != nil {
				return err
			}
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
			Score:           filenameScore(lower, needle),
		})
		// Keep memory bounded without losing a later exact filename.
		if len(hits) == 2*limit {
			hits = rankedHits(hits, limit)
		}
		return nil
	})
	return rankedHits(hits, limit), err
}
