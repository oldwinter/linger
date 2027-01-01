package localvault

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	sqldb "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

const vaultIndexSchemaVersion = 1

const vaultIndexSchemaSQL = `
CREATE TABLE IF NOT EXISTS vault_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_notes (
	note_id INTEGER PRIMARY KEY AUTOINCREMENT,
	rel_path TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	aliases_json TEXT NOT NULL DEFAULT '[]',
	frontmatter_json TEXT NOT NULL DEFAULT '{}',
	size_bytes INTEGER NOT NULL,
	mtime_ns INTEGER NOT NULL,
	content_sha256 TEXT NOT NULL,
	line_count INTEGER NOT NULL,
	indexed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_chunks (
	chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
	note_id INTEGER NOT NULL REFERENCES vault_notes(note_id) ON DELETE CASCADE,
	heading_path TEXT NOT NULL DEFAULT '',
	heading_level INTEGER NOT NULL DEFAULT 0,
	start_line INTEGER NOT NULL,
	end_line INTEGER NOT NULL,
	raw_text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS vault_chunks_note_idx ON vault_chunks(note_id, start_line);

CREATE VIRTUAL TABLE IF NOT EXISTS vault_chunks_fts USING fts5(
	title_tok,
	headings_tok,
	tags_tok,
	body_tok,
	tokenize='unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS vault_tags (
	note_id INTEGER NOT NULL REFERENCES vault_notes(note_id) ON DELETE CASCADE,
	tag TEXT NOT NULL,
	PRIMARY KEY (note_id, tag)
);

CREATE INDEX IF NOT EXISTS vault_tags_tag_idx ON vault_tags(tag, note_id);

CREATE TABLE IF NOT EXISTS vault_links (
	link_id INTEGER PRIMARY KEY AUTOINCREMENT,
	source_note_id INTEGER NOT NULL REFERENCES vault_notes(note_id) ON DELETE CASCADE,
	raw_target TEXT NOT NULL,
	resolved_note_id INTEGER NULL REFERENCES vault_notes(note_id) ON DELETE SET NULL,
	heading TEXT NOT NULL DEFAULT '',
	alias TEXT NOT NULL DEFAULT '',
	line_no INTEGER NOT NULL,
	is_embed INTEGER NOT NULL DEFAULT 0,
	context_line TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS vault_links_source_idx ON vault_links(source_note_id);
CREATE INDEX IF NOT EXISTS vault_links_resolved_idx ON vault_links(resolved_note_id);
CREATE INDEX IF NOT EXISTS vault_links_target_idx ON vault_links(raw_target);
`

// VaultStore owns one vault's private SQLite FTS5 index inside LingerX's cache
// directory. It never writes inside the user's vault directory.
type VaultStore struct {
	mountedRoot         string
	mountedRootID       rootDirIdentity
	validation          *MountValidationOptions
	disableContentIndex bool
	exclude             []string
	syncMu              sync.Mutex
	mu                  sync.RWMutex
	db                  *sql.DB
	dbPath              string
	closed              bool
	lastSyncedAt        time.Time
	lastError           string
	counts              storeCounts
	countsValid         bool
	now                 func() time.Time
	readNoteFn          func(root *os.Root, relPath string, maxBytes int64) ([]byte, error)
	walkDirFn           func(fsys fs.FS, root string, fn fs.WalkDirFunc) error
}

func isUnderSkippedDir(relPath string, skipped map[string]bool) bool {
	if len(skipped) == 0 {
		return false
	}
	if skipped[""] {
		return true
	}
	for prefix := range skipped {
		if relPath == prefix || strings.HasPrefix(relPath, prefix+"/") {
			return true
		}
	}
	return false
}

var (
	errNoteNonRegular = errors.New("vault note is not a regular file")
	errNoteHardlink   = errors.New("vault note is hard-linked")
	errNoteTooLarge   = errors.New("vault note exceeds maximum size")
	errNoteBinary     = errors.New("vault note is binary or non-UTF-8")
)

func shouldEvictOnReadError(err error) bool {
	return errors.Is(err, errNoteBinary) ||
		errors.Is(err, errNoteTooLarge) ||
		errors.Is(err, errNoteNonRegular) ||
		errors.Is(err, errNoteHardlink) ||
		errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, os.ErrPermission)
}

// OpenVaultStore opens or creates a private SQLite FTS5 index at dbPath.
func OpenVaultStore(dbPath string, now func() time.Time) (*VaultStore, error) {
	if now == nil {
		now = time.Now
	}
	db, err := sqldb.Open(dbPath)
	if err != nil {
		return nil, err
	}
	// Cap SQLite page cache to ~8 MiB per vault to keep resident memory bounded.
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(1)
	if _, err := db.Exec(`PRAGMA cache_size = -8000; PRAGMA temp_store = MEMORY;`); err != nil {
		_ = db.Close()
		return nil, err
	}
	if _, err := db.Exec(vaultIndexSchemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("initialize vault fts5 schema: %w", err)
	}
	if _, err := db.Exec(
		`INSERT INTO vault_meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		fmt.Sprintf("%d", vaultIndexSchemaVersion),
	); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &VaultStore{
		db:     db,
		dbPath: dbPath,
		now:    now,
	}, nil
}

// Older caches mixed relative paths into title_tok. Rebuild those indexes
// once, before serving results, without bootstrapping an unindexed mount.
func (s *VaultStore) refreshLegacyIndex(rec VaultRecord) {
	if s.disableContentIndex {
		return
	}
	ctx := context.Background()
	var legacy bool
	err := s.db.QueryRowContext(ctx, `SELECT
		EXISTS(SELECT 1 FROM vault_meta WHERE key='indexed_at' AND value!='')
		AND NOT EXISTS(SELECT 1 FROM vault_meta WHERE key='title_tokens')
		AND EXISTS(SELECT 1 FROM vault_notes)`).Scan(&legacy)
	if err == nil && legacy {
		_, err = s.Sync(ctx, rec.VaultID, rec.VaultName, rec.RootPath, true)
	}
	if err != nil {
		s.setLastError(err.Error())
	}
}

// Close releases the underlying SQLite connection handle.
func (s *VaultStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil
	}
	s.closed = true
	if s.db != nil {
		return s.db.Close()
	}
	return nil
}

type existingNoteStamp struct {
	noteID    int64
	sizeBytes int64
	mtimeNs   int64
	sha256    string
}

type indexedFileCandidate struct {
	relPath   string
	sizeBytes int64
	mtimeNs   int64
}

type pendingStampUpdate struct {
	noteID    int64
	sizeBytes int64
	mtimeNs   int64
}

type pendingNoteUpsert struct {
	cand   indexedFileCandidate
	shaHex string
	parsed ParsedNote
}

func (s *VaultStore) setLastError(msg string) {
	s.mu.Lock()
	s.lastError = msg
	s.mu.Unlock()
}

// Sync incrementally reconciles the SQLite FTS5 index with rootReal on disk.
// Unchanged files are skipped by (rel_path, size_bytes, mtime_ns). Filesystem
// walking, hashing, and Markdown parsing run outside s.mu so concurrent Search
// and Read queries never stall behind disk scans, and zero-change incremental
// syncs skip SQLite write transactions entirely.
func (s *VaultStore) Sync(ctx context.Context, vaultID, vaultName, rootReal string, forceFull bool) (ReindexResult, error) {
	if s.disableContentIndex {
		return ReindexResult{VaultID: vaultID, VaultName: vaultName}, nil
	}
	started := time.Now()
	s.syncMu.Lock()
	defer s.syncMu.Unlock()

	existing := map[string]existingNoteStamp{}
	s.mu.RLock()
	if s.closed {
		s.mu.RUnlock()
		return ReindexResult{}, errors.New("vault store is closed")
	}
	if !forceFull {
		rows, qerr := s.db.QueryContext(ctx, `SELECT note_id, rel_path, size_bytes, mtime_ns, content_sha256 FROM vault_notes`)
		if qerr != nil {
			s.mu.RUnlock()
			s.setLastError(qerr.Error())
			return ReindexResult{}, qerr
		}
		for rows.Next() {
			var rel string
			var st existingNoteStamp
			if err := rows.Scan(&st.noteID, &rel, &st.sizeBytes, &st.mtimeNs, &st.sha256); err != nil {
				_ = rows.Close()
				s.mu.RUnlock()
				return ReindexResult{}, err
			}
			existing[rel] = st
		}
		_ = rows.Close()
	}
	s.mu.RUnlock()

	root, err := s.openVaultRoot(rootReal)
	if err != nil {
		s.setLastError(err.Error())
		return ReindexResult{}, newVaultError(ErrCodeInvalidPath, "Mounted vault directory is missing or inaccessible.", http.StatusBadRequest)
	}
	defer root.Close()

	var candidates []indexedFileCandidate
	seen := map[string]bool{}
	skippedDirPrefixes := map[string]bool{}
	walkFn := s.walkDirFn
	if walkFn == nil {
		walkFn = fs.WalkDir
	}
	walkErr := walkFn(root.FS(), ".", func(rel string, d fs.DirEntry, werr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if werr != nil {
			// Preserve indexed notes under directories that hit transient read errors
			// (e.g. EIO, EMFILE, EBUSY); permanent missing/permission errors still evict.
			if !errors.Is(werr, os.ErrNotExist) && !errors.Is(werr, os.ErrPermission) {
				normDir := path.Clean(strings.ReplaceAll(rel, `\`, "/"))
				if normDir == "." {
					skippedDirPrefixes[""] = true
				} else {
					skippedDirPrefixes[normDir] = true
				}
			}
			return nil
		}
		if rel == "." {
			return nil
		}
		if excluded(rel, s.exclude) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		name := d.Name()
		// Never follow symlinks, junctions, or reparse points during indexing.
		if isRootDirEntryReparse(root, rel, d) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if IsIgnoredDirName(name) {
				return fs.SkipDir
			}
			return nil
		}
		if !IsMarkdownFile(name) {
			return nil
		}
		if !validIndexPath(rel) {
			return nil
		}
		normRel := rel
		info, ierr := d.Info()
		if ierr != nil || isFileInfoLinkOrReparse(info) || !info.Mode().IsRegular() || info.Size() > MaxNoteFileBytes {
			//nolint:nilerr // intentionally skip vanished, non-regular, or oversized entries
			return nil
		}
		if !isSingleLinkCandidateInRoot(root, normRel, info) {
			return nil
		}
		seen[normRel] = true
		candidates = append(candidates, indexedFileCandidate{
			relPath:   normRel,
			sizeBytes: info.Size(),
			mtimeNs:   info.ModTime().UnixNano(),
		})
		return nil
	})
	if walkErr != nil {
		s.setLastError(walkErr.Error())
		return ReindexResult{}, walkErr
	}

	nowStr := nowUTCString(s.now)
	res := ReindexResult{
		VaultID:      vaultID,
		VaultName:    vaultName,
		FilesScanned: len(candidates),
		IndexedAt:    nowStr,
	}

	var removedIDs []int64
	if !forceFull {
		for rel, st := range existing {
			if !seen[rel] && !isUnderSkippedDir(rel, skippedDirPrefixes) {
				removedIDs = append(removedIDs, st.noteID)
			}
		}
	}

	var stampUpdates []pendingStampUpdate
	var upserts []pendingNoteUpsert
	for _, cand := range candidates {
		if ctx.Err() != nil {
			return ReindexResult{}, ctx.Err()
		}
		if !forceFull {
			if st, ok := existing[cand.relPath]; ok && st.sizeBytes == cand.sizeBytes && st.mtimeNs == cand.mtimeNs {
				res.FilesSkipped++
				continue
			}
		}
		readFn := s.readNoteFn
		if readFn == nil {
			readFn = readRegularInsideRoot
		}
		data, rerr := readFn(root, cand.relPath, MaxNoteFileBytes)
		if rerr != nil {
			if ctx.Err() != nil {
				return ReindexResult{}, ctx.Err()
			}
			// Evict stale index rows only on deterministic permanent content/access errors;
			// preserve existing index entries across transient I/O failures (e.g. EMFILE, EIO).
			if !forceFull && shouldEvictOnReadError(rerr) {
				if st, ok := existing[cand.relPath]; ok {
					removedIDs = append(removedIDs, st.noteID)
				}
			}
			continue
		}
		sum := sha256.Sum256(data)
		shaHex := hex.EncodeToString(sum[:])
		if !forceFull {
			if st, ok := existing[cand.relPath]; ok && st.sha256 == shaHex {
				stampUpdates = append(stampUpdates, pendingStampUpdate{
					noteID:    st.noteID,
					sizeBytes: cand.sizeBytes,
					mtimeNs:   cand.mtimeNs,
				})
				res.FilesSkipped++
				continue
			}
		}
		parsed := ParseMarkdown(cand.relPath, string(data))
		upserts = append(upserts, pendingNoteUpsert{
			cand:   cand,
			shaHex: shaHex,
			parsed: parsed,
		})
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return ReindexResult{}, errors.New("vault store is closed")
	}

	// Zero-change incremental syncs skip opening a write transaction and reuse
	// cached aggregate counts so periodic polls do not fsync SQLite WAL.
	if !forceFull && len(removedIDs) == 0 && len(stampUpdates) == 0 && len(upserts) == 0 {
		// The first completed scan also records readiness for empty vaults.
		if !s.countsValid {
			counts, err := s.readCountsLocked(ctx)
			if err != nil {
				return ReindexResult{}, err
			}
			s.counts = counts
			s.countsValid = true
		} else if err := s.db.QueryRowContext(ctx, `SELECT COALESCE((SELECT value FROM vault_meta WHERE key='indexed_at'), '')`).Scan(&s.counts.indexedAt); err != nil {
			return ReindexResult{}, err
		}
		if s.counts.indexedAt != "" {
			res.NoteCount = s.counts.notes
			res.ChunkCount = s.counts.chunks
			res.LinkCount = s.counts.links
			res.IndexedAt = s.counts.indexedAt
			res.DurationMs = time.Since(started).Milliseconds()
			s.lastSyncedAt = s.now()
			s.lastError = ""
			return res, nil
		}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		s.lastError = err.Error()
		return ReindexResult{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if forceFull {
		for _, stmt := range []string{
			`DELETE FROM vault_chunks_fts`,
			`DELETE FROM vault_links`,
			`DELETE FROM vault_tags`,
			`DELETE FROM vault_chunks`,
			`DELETE FROM vault_notes`,
		} {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return ReindexResult{}, err
			}
		}
	} else {
		for _, noteID := range removedIDs {
			if err := deleteNoteInTx(ctx, tx, noteID); err != nil {
				return ReindexResult{}, err
			}
			res.FilesRemoved++
		}
	}

	for _, upd := range stampUpdates {
		if _, err := tx.ExecContext(ctx,
			`UPDATE vault_notes SET mtime_ns = ?, size_bytes = ?, indexed_at = ? WHERE note_id = ?`,
			upd.mtimeNs, upd.sizeBytes, nowStr, upd.noteID,
		); err != nil {
			return ReindexResult{}, err
		}
	}

	for _, up := range upserts {
		if err := upsertNoteInTx(ctx, tx, up.cand, up.shaHex, nowStr, up.parsed); err != nil {
			return ReindexResult{}, err
		}
		res.FilesIndexed++
	}

	changedAny := forceFull || res.FilesRemoved > 0 || res.FilesIndexed > 0
	if changedAny {
		if err := resolveAllLinksInTx(ctx, tx); err != nil {
			return ReindexResult{}, err
		}
	}

	if _, err := tx.ExecContext(ctx,
		`INSERT INTO vault_meta(key, value) VALUES ('indexed_at', ?), ('title_tokens', 'metadata') ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		nowStr,
	); err != nil {
		return ReindexResult{}, err
	}

	if err := tx.Commit(); err != nil {
		s.lastError = err.Error()
		return ReindexResult{}, err
	}

	stats, _ := s.readCountsLocked(ctx)
	s.counts = stats
	s.countsValid = true
	res.NoteCount = stats.notes
	res.ChunkCount = stats.chunks
	res.LinkCount = stats.links
	res.DurationMs = time.Since(started).Milliseconds()
	s.lastSyncedAt = s.now()
	s.lastError = ""
	return res, nil
}

func validIndexPath(rel string) bool {
	_, err := ValidateRelativePath(rel)
	return err == nil
}

// SyncSingleFile reindexes one known relative file immediately (e.g. after append_inbox).
func (s *VaultStore) SyncSingleFile(ctx context.Context, rootReal, relPath string) error {
	if s.disableContentIndex || excluded(relPath, s.exclude) {
		return nil
	}
	s.syncMu.Lock()
	defer s.syncMu.Unlock()

	root, err := s.openVaultRoot(rootReal)
	if err != nil {
		return err
	}
	defer root.Close()
	if !s.searchable(root, relPath) {
		return errNoteNonRegular
	}
	info, err := root.Lstat(relPath)
	if err != nil {
		return err
	}
	data, err := readRegularInsideRoot(root, relPath, MaxNoteFileBytes)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	nowStr := nowUTCString(s.now)
	parsed := ParseMarkdown(relPath, string(data))
	cand := indexedFileCandidate{
		relPath:   relPath,
		sizeBytes: info.Size(),
		mtimeNs:   info.ModTime().UnixNano(),
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return errors.New("vault store is closed")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := upsertNoteInTx(ctx, tx, cand, hex.EncodeToString(sum[:]), nowStr, parsed); err != nil {
		return err
	}
	if err := resolveAllLinksInTx(ctx, tx); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO vault_meta(key, value) VALUES ('indexed_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		nowStr,
	); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.countsValid = false
	return nil
}

func readRegularInsideRoot(root *os.Root, relPath string, maxBytes int64) ([]byte, error) {
	f, err := root.Open(relPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errNoteNonRegular
	}
	if !singleLinkFile(f) {
		return nil, errNoteHardlink
	}
	if info.Size() > maxBytes {
		return nil, errNoteTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, errNoteTooLarge
	}
	if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return nil, errNoteBinary
	}
	return data, nil
}

func deleteNoteInTx(ctx context.Context, tx *sql.Tx, noteID int64) error {
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM vault_chunks_fts WHERE rowid IN (SELECT chunk_id FROM vault_chunks WHERE note_id = ?)`,
		noteID,
	); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM vault_notes WHERE note_id = ?`, noteID); err != nil {
		return err
	}
	return nil
}

func upsertNoteInTx(
	ctx context.Context,
	tx *sql.Tx,
	cand indexedFileCandidate,
	shaHex, nowStr string,
	parsed ParsedNote,
) error {
	var existingID int64
	err := tx.QueryRowContext(ctx, `SELECT note_id FROM vault_notes WHERE rel_path = ?`, cand.relPath).Scan(&existingID)
	if err == nil {
		if err := deleteNoteInTx(ctx, tx, existingID); err != nil {
			return err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}

	aliases := parsed.Aliases
	if aliases == nil {
		aliases = []string{}
	}
	aliasesJSON, _ := json.Marshal(aliases)
	fmJSON, _ := json.Marshal(parsed.Frontmatter)
	res, err := tx.ExecContext(ctx, `
		INSERT INTO vault_notes (
			rel_path, title, aliases_json, frontmatter_json,
			size_bytes, mtime_ns, content_sha256, line_count, indexed_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		cand.relPath, parsed.Title, string(aliasesJSON), string(fmJSON),
		cand.sizeBytes, cand.mtimeNs, shaHex, parsed.LineCount, nowStr,
	)
	if err != nil {
		return err
	}
	noteID, err := res.LastInsertId()
	if err != nil {
		return err
	}

	for _, tag := range parsed.Tags {
		if _, err := tx.ExecContext(ctx,
			`INSERT OR IGNORE INTO vault_tags(note_id, tag) VALUES (?, ?)`,
			noteID, tag,
		); err != nil {
			return err
		}
	}

	// The fallback display title is derived from the filename. Only index
	// authored metadata here. Markdown headings are already in the body.
	title, _ := parsed.Frontmatter["title"].(string)
	titleTok := TokenizeForIndex(title + " " + strings.Join(parsed.Aliases, " "))
	tagsTok := TokenizeForIndex(strings.Join(parsed.Tags, " "))
	for _, chunk := range parsed.Chunks {
		cres, err := tx.ExecContext(ctx, `
			INSERT INTO vault_chunks (note_id, heading_path, heading_level, start_line, end_line, raw_text)
			VALUES (?, ?, ?, ?, ?, ?)`,
			noteID, chunk.HeadingPath, chunk.HeadingLevel, chunk.StartLine, chunk.EndLine, chunk.RawText,
		)
		if err != nil {
			return err
		}
		chunkID, err := cres.LastInsertId()
		if err != nil {
			return err
		}
		headingsTok := TokenizeForIndex(chunk.HeadingPath)
		bodyTok := TokenizeForIndex(chunk.RawText)
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO vault_chunks_fts (rowid, title_tok, headings_tok, tags_tok, body_tok)
			VALUES (?, ?, ?, ?, ?)`,
			chunkID, titleTok, headingsTok, tagsTok, bodyTok,
		); err != nil {
			return err
		}
	}

	for _, link := range parsed.Links {
		isEmbed := 0
		if link.IsEmbed {
			isEmbed = 1
		}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO vault_links (source_note_id, raw_target, resolved_note_id, heading, alias, line_no, is_embed, context_line)
			VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
			noteID, link.RawTarget, link.Heading, link.Alias, link.LineNo, isEmbed, link.ContextLine,
		); err != nil {
			return err
		}
	}
	return nil
}

// resolveAllLinksInTx maps every [[wikilink]] raw_target to its target note_id
// following Obsidian's resolution precedence: exact path -> path without .md ->
// unique basename -> title -> alias.
func resolveAllLinksInTx(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT note_id, rel_path, title, aliases_json FROM vault_notes ORDER BY rel_path ASC`)
	if err != nil {
		return err
	}
	byRelPath := map[string]int64{}
	byNoExt := map[string]int64{}
	byBase := map[string][]int64{}
	byTitle := map[string][]int64{}
	byAlias := map[string][]int64{}

	for rows.Next() {
		var id int64
		var rel, title, aliasesRaw string
		if err := rows.Scan(&id, &rel, &title, &aliasesRaw); err != nil {
			_ = rows.Close()
			return err
		}
		lrel := strings.ToLower(rel)
		byRelPath[lrel] = id
		noExt := strings.TrimSuffix(strings.TrimSuffix(lrel, ".md"), ".markdown")
		byNoExt[noExt] = id
		base := path.Base(noExt)
		byBase[base] = append(byBase[base], id)
		if lt := strings.ToLower(strings.TrimSpace(title)); lt != "" {
			byTitle[lt] = append(byTitle[lt], id)
		}
		if aliasesRaw != "" && aliasesRaw != "[]" && aliasesRaw != "null" {
			var aliases []string
			if json.Unmarshal([]byte(aliasesRaw), &aliases) == nil {
				for _, a := range aliases {
					if la := strings.ToLower(strings.TrimSpace(a)); la != "" {
						byAlias[la] = append(byAlias[la], id)
					}
				}
			}
		}
	}
	_ = rows.Close()

	resolveTarget := func(rawTarget string) (int64, bool) {
		norm := strings.ToLower(strings.TrimSpace(strings.ReplaceAll(rawTarget, `\`, "/")))
		norm = strings.TrimPrefix(norm, "./")
		norm = strings.TrimPrefix(norm, "/")
		if norm == "" {
			return 0, false
		}
		if id, ok := byRelPath[norm]; ok {
			return id, true
		}
		noExt := strings.TrimSuffix(strings.TrimSuffix(norm, ".md"), ".markdown")
		if id, ok := byNoExt[noExt]; ok {
			return id, true
		}
		if ids := byBase[noExt]; len(ids) >= 1 {
			return ids[0], true
		}
		if ids := byTitle[noExt]; len(ids) >= 1 {
			return ids[0], true
		}
		if ids := byAlias[noExt]; len(ids) >= 1 {
			return ids[0], true
		}
		return 0, false
	}

	linkRows, err := tx.QueryContext(ctx, `SELECT link_id, raw_target, resolved_note_id FROM vault_links`)
	if err != nil {
		return err
	}
	type linkUpdate struct {
		linkID     int64
		resolvedID sql.NullInt64
	}
	var updates []linkUpdate
	for linkRows.Next() {
		var linkID int64
		var rawTarget string
		var cur sql.NullInt64
		if err := linkRows.Scan(&linkID, &rawTarget, &cur); err != nil {
			_ = linkRows.Close()
			return err
		}
		var next sql.NullInt64
		if id, ok := resolveTarget(rawTarget); ok {
			next = sql.NullInt64{Int64: id, Valid: true}
		}
		if cur != next {
			updates = append(updates, linkUpdate{linkID: linkID, resolvedID: next})
		}
	}
	_ = linkRows.Close()

	for _, u := range updates {
		if _, err := tx.ExecContext(ctx,
			`UPDATE vault_links SET resolved_note_id = ? WHERE link_id = ?`,
			u.resolvedID, u.linkID,
		); err != nil {
			return err
		}
	}
	return nil
}

type storeCounts struct {
	notes     int
	chunks    int
	links     int
	tags      int
	indexedAt string
}

func (s *VaultStore) readCountsLocked(ctx context.Context) (storeCounts, error) {
	var c storeCounts
	err := s.db.QueryRowContext(ctx, `
		SELECT
			(SELECT COUNT(*) FROM vault_notes),
			(SELECT COUNT(*) FROM vault_chunks),
			(SELECT COUNT(*) FROM vault_links),
			(SELECT COUNT(DISTINCT tag) FROM vault_tags),
			COALESCE((SELECT value FROM vault_meta WHERE key = 'indexed_at'), '')
	`).Scan(&c.notes, &c.chunks, &c.links, &c.tags, &c.indexedAt)
	return c, err
}

// Stats returns counts, index size, and last sync timestamp.
func (s *VaultStore) Stats(ctx context.Context) (notes, chunks, links, tags int, indexBytes int64, indexedAt, lastErr string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return 0, 0, 0, 0, 0, "", "closed"
	}
	var c storeCounts
	if s.countsValid {
		c = s.counts
	} else {
		c, _ = s.readCountsLocked(ctx)
	}
	if info, err := os.Stat(s.dbPath); err == nil {
		indexBytes += info.Size()
	}
	if walInfo, err := os.Stat(s.dbPath + "-wal"); err == nil {
		indexBytes += walInfo.Size()
	}
	return c.notes, c.chunks, c.links, c.tags, indexBytes, c.indexedAt, s.lastError
}

// Stale reports whether the store has not synced within ttl.
func (s *VaultStore) Stale(ttl time.Duration) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.lastSyncedAt.IsZero() {
		return true
	}
	return s.now().Sub(s.lastSyncedAt) > ttl
}

// searchIndexedLocked materializes and closes the SQL cursor before loading tags.
func (s *VaultStore) searchIndexedLocked(ctx context.Context, root *os.Root, record VaultRecord, req SearchRequest, limit int, filenames []SearchHit) ([]SearchHit, error) {
	ftsQuery := BuildFTSQuery(req.Query)
	if strings.TrimSpace(req.Query) != "" && ftsQuery == "" {
		return []SearchHit{}, nil
	}
	normTags := make([]string, 0, len(req.Tags))
	for _, t := range req.Tags {
		if nt := normalizeTag(t); nt != "" {
			normTags = append(normTags, nt)
		}
	}
	pathPrefix := strings.Trim(strings.TrimSpace(strings.ReplaceAll(req.PathPrefix, `\`, "/")), "/")

	var (
		whereClauses []string
		args         []any
	)
	if ftsQuery != "" {
		whereClauses = append(whereClauses, `vault_chunks_fts MATCH ?`)
		if req.Mode == "content" {
			ftsQuery = "body_tok : (" + ftsQuery + ")"
		}
		args = append(args, ftsQuery)
	}
	if pathPrefix != "" {
		lowerPrefix := strings.ToLower(pathPrefix)
		whereClauses = append(whereClauses, `(LOWER(n.rel_path) = ? OR LOWER(n.rel_path) LIKE ? ESCAPE '\')`)
		args = append(args, lowerPrefix, escapeLikePattern(lowerPrefix)+"/%")
	}
	for _, tag := range normTags {
		whereClauses = append(whereClauses, `EXISTS (SELECT 1 FROM vault_tags vt WHERE vt.note_id = n.note_id AND (vt.tag = ? OR vt.tag LIKE ? ESCAPE '\'))`)
		args = append(args, tag, escapeLikePattern(tag)+"/%")
	}
	whereSQL := ""
	if len(whereClauses) > 0 {
		whereSQL = "WHERE " + strings.Join(whereClauses, " AND ")
	}

	var querySQL string
	if ftsQuery != "" {
		// Stream ranked FTS chunks and stop once limit distinct searchable notes
		// are collected so excluded, symlinked, or multi-chunk rows never starve hits.
		querySQL = `
			SELECT n.note_id, n.rel_path, n.title, n.frontmatter_json,
			       c.heading_path, c.start_line, c.end_line, c.raw_text,
			       bm25(vault_chunks_fts, 8.0, 4.0, 3.0, 1.0) AS rank_score
			FROM vault_chunks_fts
			JOIN vault_chunks c ON c.chunk_id = vault_chunks_fts.rowid
			JOIN vault_notes n ON n.note_id = c.note_id
			` + whereSQL + `
			ORDER BY `
		// Bring exact filenames ahead of lower-ranked body chunks so their
		// indexed matches retain the snippet and "both" classification.
		var exact []string
		for _, hit := range filenames {
			if hit.Score == exactFilenameScore {
				exact = append(exact, hit.RelPath)
			}
		}
		if len(exact) > 0 {
			paths, err := json.Marshal(exact)
			if err != nil {
				return nil, err
			}
			querySQL += `n.rel_path IN (SELECT value FROM json_each(?)) DESC, `
			args = append(args, string(paths))
		}
		querySQL += `rank_score ASC, n.rel_path ASC, c.start_line ASC`
	} else {
		// Metadata-only filter search (tags / frontmatter / path_prefix without query text).
		// Do not apply a premature SQL LIMIT before Go-side searchable/exclusion/frontmatter
		// filtering; the cursor stops immediately once limit valid hits are collected.
		querySQL = `
			SELECT n.note_id, n.rel_path, n.title, n.frontmatter_json,
			       c.heading_path, c.start_line, c.end_line, c.raw_text,
			       0.0 AS rank_score
			FROM vault_notes n
			JOIN vault_chunks c ON c.note_id = n.note_id
			` + whereSQL + `
			GROUP BY n.note_id
			ORDER BY n.mtime_ns DESC, n.rel_path ASC`
	}

	rows, err := s.db.QueryContext(ctx, querySQL, args...)
	if err != nil {
		return nil, err
	}

	type rawSearchRow struct {
		noteID      int64
		relPath     string
		title       string
		headingPath string
		startLine   int
		endLine     int
		rawText     string
		rankScore   float64
	}
	matched := make([]rawSearchRow, 0, limit)
	noteIDs := make([]int64, 0, limit)
	seenNotes := map[int64]bool{}
	for rows.Next() {
		var (
			r     rawSearchRow
			fmRaw string
		)
		if scanErr := rows.Scan(&r.noteID, &r.relPath, &r.title, &fmRaw, &r.headingPath, &r.startLine, &r.endLine, &r.rawText, &r.rankScore); scanErr != nil {
			_ = rows.Close()
			return nil, scanErr
		}
		// Keep the highest-ranked matching chunk per note so multi-section notes
		// do not crowd out distinct matching notes in bounded Agent/UI snippets.
		if seenNotes[r.noteID] || !s.searchable(root, r.relPath) {
			continue
		}
		if len(req.Frontmatter) > 0 && !matchesFrontmatterFilter(fmRaw, req.Frontmatter) {
			continue
		}
		seenNotes[r.noteID] = true
		matched = append(matched, r)
		noteIDs = append(noteIDs, r.noteID)
		if len(matched) >= limit {
			break
		}
	}
	rowsErr := rows.Err()
	_ = rows.Close()
	if rowsErr != nil {
		return nil, rowsErr
	}

	tagsByNote := s.loadTagsForNotesLocked(ctx, noteIDs)
	hits := make([]SearchHit, 0, len(matched))
	for _, r := range matched {
		// Convert negative BM25 score (smaller = better) to positive relevance score.
		score := -r.rankScore
		if score <= 0 {
			score = 0.01
		}
		// Preserve BM25 order in (0, 1), reserving 1 for exact filenames.
		score /= 1 + score
		hits = append(hits, SearchHit{
			MatchKind:       "content",
			VaultID:         record.VaultID,
			VaultName:       record.VaultName,
			IsObsidianVault: record.IsObsidianVault,
			RelPath:         r.relPath,
			Title:           r.title,
			HeadingPath:     r.headingPath,
			StartLine:       r.startLine,
			EndLine:         r.endLine,
			Snippet:         BuildCleanSnippet(r.rawText, req.Query, 280),
			Tags:            tagsByNote[r.noteID],
			Score:           score,
		})
	}
	return hits, nil
}

func escapeLikePattern(raw string) string {
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(raw)
}

func (s *VaultStore) loadTagsForNotesLocked(ctx context.Context, noteIDs []int64) map[int64][]string {
	out := make(map[int64][]string, len(noteIDs))
	if len(noteIDs) == 0 {
		return out
	}
	const batchSize = 200
	for start := 0; start < len(noteIDs); start += batchSize {
		end := start + batchSize
		if end > len(noteIDs) {
			end = len(noteIDs)
		}
		encodedIDs, merr := json.Marshal(noteIDs[start:end])
		if merr != nil {
			return out
		}
		rows, err := s.db.QueryContext(
			ctx,
			`SELECT note_id, tag FROM vault_tags WHERE note_id IN (SELECT value FROM json_each(?)) ORDER BY note_id ASC, tag ASC`,
			string(encodedIDs),
		)
		if err != nil {
			return out
		}
		for rows.Next() {
			var noteID int64
			var tag string
			if rows.Scan(&noteID, &tag) == nil {
				out[noteID] = append(out[noteID], tag)
			}
		}
		_ = rows.Close()
	}
	return out
}

func (s *VaultStore) loadNoteTagsLocked(ctx context.Context, noteID int64) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT tag FROM vault_tags WHERE note_id = ? ORDER BY tag ASC`, noteID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var tags []string
	for rows.Next() {
		var t string
		if err := rows.Scan(&t); err != nil {
			return nil, err
		}
		tags = append(tags, t)
	}
	return tags, rows.Err()
}

func matchesFrontmatterFilter(fmRaw string, filter map[string]string) bool {
	if len(filter) == 0 {
		return true
	}
	var fm map[string]any
	if err := json.Unmarshal([]byte(fmRaw), &fm); err != nil || fm == nil {
		return false
	}
	for k, want := range filter {
		lk := strings.ToLower(strings.TrimSpace(k))
		lwant := strings.ToLower(strings.TrimSpace(want))
		val, ok := fm[lk]
		if !ok {
			return false
		}
		switch typed := val.(type) {
		case string:
			if strings.ToLower(strings.TrimSpace(typed)) != lwant {
				return false
			}
		case []any:
			matched := false
			for _, item := range typed {
				if strings.ToLower(strings.TrimSpace(fmt.Sprint(item))) == lwant {
					matched = true
					break
				}
			}
			if !matched {
				return false
			}
		default:
			if strings.ToLower(strings.TrimSpace(fmt.Sprint(typed))) != lwant {
				return false
			}
		}
	}
	return true
}

// ResolveNoteTarget maps either an explicit relative path or an Obsidian
// [[wikilink]] / note title / alias to an indexed note's rel_path and note_id.
func (s *VaultStore) ResolveNoteTarget(ctx context.Context, relPath, wikilink string) (noteID int64, resolvedRel, title string, err error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return 0, "", "", errors.New("vault store is closed")
	}
	liveRoot, rerr := s.openLiveRoot("")
	if rerr != nil {
		return 0, "", "", rerr
	}
	if liveRoot != nil {
		defer liveRoot.Close()
	}
	if strings.TrimSpace(relPath) != "" {
		norm, verr := ValidateRelativePath(relPath)
		if verr != nil {
			return 0, "", "", verr
		}
		if excluded(norm, s.exclude) {
			return 0, "", "", excludedPathError()
		}
		err = s.db.QueryRowContext(ctx, `SELECT note_id, rel_path, title FROM vault_notes WHERE rel_path = ?`, norm).Scan(&noteID, &resolvedRel, &title)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, "", "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Vault note not found: %s", norm), http.StatusNotFound)
		}
		if err != nil {
			return 0, "", "", err
		}
		if verr := s.verifyLiveNoteTarget(liveRoot, resolvedRel); verr != nil {
			return 0, "", "", verr
		}
		return noteID, resolvedRel, title, nil
	}

	target, _, _ := splitWikilinkInner(stripWikilinkBrackets(wikilink))
	if target == "" {
		return 0, "", "", newVaultError(ErrCodeInvalidInput, "Either path or wikilink is required.", http.StatusBadRequest)
	}
	lt := strings.ToLower(strings.ReplaceAll(target, `\`, "/"))
	if excluded(lt, s.exclude) {
		return 0, "", "", excludedPathError()
	}
	ltNoExt := strings.TrimSuffix(strings.TrimSuffix(lt, ".md"), ".markdown")

	rows, qerr := s.db.QueryContext(ctx, `SELECT note_id, rel_path, title, aliases_json FROM vault_notes ORDER BY rel_path ASC`)
	if qerr != nil {
		return 0, "", "", qerr
	}
	defer rows.Close()
	type match struct {
		id       int64
		rel      string
		title    string
		priority int
	}
	var best *match
	for rows.Next() {
		var id int64
		var rel, t, aliasesRaw string
		if rows.Scan(&id, &rel, &t, &aliasesRaw) != nil || excluded(rel, s.exclude) || (liveRoot != nil && !s.searchable(liveRoot, rel)) {
			continue
		}
		lrel := strings.ToLower(rel)
		noExt := strings.TrimSuffix(strings.TrimSuffix(lrel, ".md"), ".markdown")
		prio := 0
		switch {
		case lrel == lt || noExt == ltNoExt:
			prio = 4
		case path.Base(noExt) == ltNoExt:
			prio = 3
		case strings.ToLower(strings.TrimSpace(t)) == ltNoExt:
			prio = 2
		default:
			var aliases []string
			if json.Unmarshal([]byte(aliasesRaw), &aliases) == nil {
				for _, a := range aliases {
					if strings.ToLower(strings.TrimSpace(a)) == ltNoExt {
						prio = 1
						break
					}
				}
			}
		}
		if prio > 0 && (best == nil || prio > best.priority) {
			best = &match{id: id, rel: rel, title: t, priority: prio}
		}
	}
	if best == nil {
		return 0, "", "", newVaultError(ErrCodeFileNotFound, fmt.Sprintf("Could not resolve wikilink %q in vault.", wikilink), http.StatusNotFound)
	}
	return best.id, best.rel, best.title, nil
}

// Backlinks returns incoming (and optionally outgoing) wikilinks for one note.
func (s *VaultStore) Backlinks(ctx context.Context, record VaultRecord, noteID int64, relPath, title string, includeOutgoing bool) (BacklinksResponse, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return BacklinksResponse{}, errors.New("vault store is closed")
	}
	if excluded(relPath, record.Exclude) {
		return BacklinksResponse{}, excludedPathError()
	}
	liveRoot, rerr := s.openLiveRoot(record.RootPath)
	if rerr != nil {
		return BacklinksResponse{}, rerr
	}
	if liveRoot != nil {
		defer liveRoot.Close()
		if verr := s.verifyLiveNoteTarget(liveRoot, relPath); verr != nil {
			return BacklinksResponse{}, verr
		}
	}
	resp := BacklinksResponse{
		VaultID:         record.VaultID,
		VaultName:       record.VaultName,
		IsObsidianVault: record.IsObsidianVault,
		RelPath:         relPath,
		Title:           title,
		Incoming:        []BacklinkEntry{},
	}

	inRows, err := s.db.QueryContext(ctx, `
		SELECT src.rel_path, src.title, l.raw_target, l.heading, l.alias, l.line_no, l.is_embed, l.context_line
		FROM vault_links l
		JOIN vault_notes src ON src.note_id = l.source_note_id
		WHERE l.resolved_note_id = ?
		ORDER BY src.rel_path ASC, l.line_no ASC
		LIMIT 100`, noteID)
	if err != nil {
		return BacklinksResponse{}, err
	}
	for inRows.Next() {
		var entry BacklinkEntry
		var isEmbed int
		if inRows.Scan(&entry.SourceRelPath, &entry.SourceTitle, &entry.TargetRaw, &entry.Heading, &entry.Alias, &entry.LineNo, &isEmbed, &entry.ContextLine) == nil {
			if excluded(entry.SourceRelPath, record.Exclude) || (liveRoot != nil && !s.searchable(liveRoot, entry.SourceRelPath)) {
				continue
			}
			entry.IsEmbed = isEmbed == 1
			entry.TargetRelPath = relPath
			resp.Incoming = append(resp.Incoming, entry)
		}
	}
	_ = inRows.Close()

	if includeOutgoing {
		resp.Outgoing = []BacklinkEntry{}
		outRows, oerr := s.db.QueryContext(ctx, `
			SELECT l.raw_target, COALESCE(dst.rel_path, ''), l.heading, l.alias, l.line_no, l.is_embed, l.context_line
			FROM vault_links l
			LEFT JOIN vault_notes dst ON dst.note_id = l.resolved_note_id
			WHERE l.source_note_id = ?
			ORDER BY l.line_no ASC
			LIMIT 100`, noteID)
		if oerr != nil {
			return BacklinksResponse{}, oerr
		}
		for outRows.Next() {
			var entry BacklinkEntry
			var isEmbed int
			if outRows.Scan(&entry.TargetRaw, &entry.TargetRelPath, &entry.Heading, &entry.Alias, &entry.LineNo, &isEmbed, &entry.ContextLine) == nil {
				if excluded(entry.TargetRelPath, record.Exclude) || excluded(entry.TargetRaw, record.Exclude) || (liveRoot != nil && entry.TargetRelPath != "" && !s.searchable(liveRoot, entry.TargetRelPath)) {
					continue
				}
				entry.SourceRelPath = relPath
				entry.SourceTitle = title
				entry.IsEmbed = isEmbed == 1
				resp.Outgoing = append(resp.Outgoing, entry)
			}
		}
		_ = outRows.Close()
	}
	return resp, nil
}

// Outline builds a compact folder, tag, and recent-note overview.
func (s *VaultStore) Outline(ctx context.Context, record VaultRecord, req OutlineRequest) (OutlineResponse, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed {
		return OutlineResponse{}, errors.New("vault store is closed")
	}
	liveRoot, rerr := s.openLiveRoot(record.RootPath)
	if rerr != nil {
		return OutlineResponse{}, rerr
	}
	if liveRoot != nil {
		defer liveRoot.Close()
	}
	maxDepth := req.MaxDepth
	if maxDepth <= 0 {
		maxDepth = 2
	}
	if maxDepth > 5 {
		maxDepth = 5
	}
	pathPrefix := strings.Trim(strings.TrimSpace(strings.ReplaceAll(req.PathPrefix, `\`, "/")), "/")

	// A directory covered by "dir/*" cannot expose any of its children.
	if pathPrefix != "" && (excluded(pathPrefix, record.Exclude) || excluded(pathPrefix+"/", record.Exclude)) {
		return OutlineResponse{}, excludedPathError()
	}
	resp := OutlineResponse{
		VaultID:         record.VaultID,
		VaultName:       record.VaultName,
		IsObsidianVault: record.IsObsidianVault,
		AccessMode:      record.AccessMode,
		WritableSubpath: record.WritableSubpath,
		Folders:         []FolderSummary{},
		TopTags:         []TagCount{},
		RecentNotes:     []NoteSummary{},
	}

	var (
		noteQuery string
		noteArgs  []any
	)
	if pathPrefix != "" {
		lowerPrefix := strings.ToLower(pathPrefix)
		noteQuery = `
			SELECT note_id, rel_path, title, line_count, indexed_at
			FROM vault_notes
			WHERE LOWER(rel_path) = ? OR LOWER(rel_path) LIKE ? ESCAPE '\'
			ORDER BY mtime_ns DESC, rel_path ASC`
		noteArgs = append(noteArgs, lowerPrefix, escapeLikePattern(lowerPrefix)+"/%")
	} else {
		noteQuery = `
			SELECT note_id, rel_path, title, line_count, indexed_at
			FROM vault_notes
			ORDER BY mtime_ns DESC, rel_path ASC`
	}

	rows, err := s.db.QueryContext(ctx, noteQuery, noteArgs...)
	if err != nil {
		return OutlineResponse{}, err
	}

	type recentNoteRow struct {
		noteID    int64
		relPath   string
		title     string
		lineCount int
		indexedAt string
	}
	folderCounts := map[string]int{}
	var hiddenIDs []int64
	recentRows := make([]recentNoteRow, 0, 12)
	recentIDs := make([]int64, 0, 12)
	for rows.Next() {
		var r recentNoteRow
		if rows.Scan(&r.noteID, &r.relPath, &r.title, &r.lineCount, &r.indexedAt) != nil {
			continue
		}
		if excluded(r.relPath, record.Exclude) || (liveRoot != nil && !s.searchable(liveRoot, r.relPath)) {
			hiddenIDs = append(hiddenIDs, r.noteID)
			continue
		}
		resp.NoteCount++
		dir := path.Dir(r.relPath)
		if dir == "." {
			folderCounts["/"]++
		} else {
			parts := strings.Split(dir, "/")
			if len(parts) > maxDepth {
				parts = parts[:maxDepth]
			}
			folderCounts[strings.Join(parts, "/")]++
		}
		if len(recentRows) < 12 {
			recentRows = append(recentRows, r)
			recentIDs = append(recentIDs, r.noteID)
		}
	}
	rowsErr := rows.Err()
	_ = rows.Close()
	if rowsErr != nil {
		return OutlineResponse{}, rowsErr
	}

	// Query top tags in one aggregate SQL query after closing the outer note cursor.
	tagQuery := `SELECT tag, COUNT(*) AS cnt FROM vault_tags JOIN vault_notes USING(note_id) WHERE 1=1`
	tagArgs := noteArgs
	if pathPrefix != "" {
		tagQuery += ` AND (LOWER(rel_path) = ? OR LOWER(rel_path) LIKE ? ESCAPE '\')`
	}
	if len(hiddenIDs) > 0 {
		hidden, err := json.Marshal(hiddenIDs)
		if err != nil {
			return OutlineResponse{}, err
		}
		tagQuery += ` AND note_id NOT IN (SELECT value FROM json_each(?))`
		tagArgs = append(tagArgs, string(hidden))
	}
	tagQuery += ` GROUP BY tag ORDER BY cnt DESC, tag ASC LIMIT 30`
	tagRows, terr := s.db.QueryContext(ctx, tagQuery, tagArgs...)
	if terr != nil {
		return OutlineResponse{}, terr
	}
	for tagRows.Next() {
		var tc TagCount
		if tagRows.Scan(&tc.Tag, &tc.Count) == nil {
			resp.TopTags = append(resp.TopTags, tc)
		}
	}
	_ = tagRows.Close()

	recentTags := s.loadTagsForNotesLocked(ctx, recentIDs)
	for _, r := range recentRows {
		resp.RecentNotes = append(resp.RecentNotes, NoteSummary{
			RelPath:   r.relPath,
			Title:     r.title,
			Tags:      recentTags[r.noteID],
			LineCount: r.lineCount,
			IndexedAt: r.indexedAt,
		})
	}

	for folder, count := range folderCounts {
		resp.Folders = append(resp.Folders, FolderSummary{Path: folder, NoteCount: count})
	}
	sort.Slice(resp.Folders, func(i, j int) bool {
		if resp.Folders[i].NoteCount != resp.Folders[j].NoteCount {
			return resp.Folders[i].NoteCount > resp.Folders[j].NoteCount
		}
		return resp.Folders[i].Path < resp.Folders[j].Path
	})
	if len(resp.Folders) > 40 {
		resp.Folders = resp.Folders[:40]
	}
	return resp, nil
}

// NoteMetadata returns the indexed title, tags, aliases, and frontmatter for relPath.
func (s *VaultStore) NoteMetadata(ctx context.Context, relPath string) (title string, tags, aliases []string, fm map[string]any) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.closed || excluded(relPath, s.exclude) || !s.liveNoteReadable(relPath) {
		return defaultNoteTitle(relPath), nil, nil, nil
	}
	var noteID int64
	var aliasesRaw, fmRaw string
	if err := s.db.QueryRowContext(ctx,
		`SELECT note_id, title, aliases_json, frontmatter_json FROM vault_notes WHERE rel_path = ?`,
		relPath,
	).Scan(&noteID, &title, &aliasesRaw, &fmRaw); err != nil {
		return defaultNoteTitle(relPath), nil, nil, nil
	}
	tags, _ = s.loadNoteTagsLocked(ctx, noteID)
	_ = json.Unmarshal([]byte(aliasesRaw), &aliases)
	_ = json.Unmarshal([]byte(fmRaw), &fm)
	slices.Sort(tags)
	return title, tags, aliases, fm
}
