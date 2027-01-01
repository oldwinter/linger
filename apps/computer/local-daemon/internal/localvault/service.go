package localvault

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	pfs "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	registrySchemaVersion = 1
	queryFreshnessTTL     = 1500 * time.Millisecond
)

type persistedRegistry struct {
	SchemaVersion int           `json:"schema_version"`
	Vaults        []VaultRecord `json:"vaults"`
}

type mountedVault struct {
	record  VaultRecord
	rootID  rootDirIdentity
	store   *VaultStore
	watcher *debouncedWatcher
}

// mountedVaultSnapshot holds a value copy of VaultRecord taken under Service.mu
// so concurrent UpdateAccess mutations never race with readers or background syncs.
type mountedVaultSnapshot struct {
	record  VaultRecord
	rootID  rootDirIdentity
	store   *VaultStore
	watcher *debouncedWatcher
}

func (mv *mountedVault) snapshotLocked() mountedVaultSnapshot {
	return mountedVaultSnapshot{
		record:  mv.record,
		rootID:  mv.rootID,
		store:   mv.store,
		watcher: mv.watcher,
	}
}

// ServiceOptions configures a host-side local vault Service.
type ServiceOptions struct {
	StateDirectory string
	Validation     MountValidationOptions
	Now            func() time.Time
	DisableWatcher bool
}

// Service owns all mounted Obsidian / Markdown vaults on this Local Computer,
// storing its registry and SQLite FTS5 indexes exclusively under StateDirectory.
type Service struct {
	mu             sync.RWMutex
	stateDir       string
	registryPath   string
	indexesDir     string
	validation     MountValidationOptions
	now            func() time.Time
	disableWatcher bool
	vaults         map[string]*mountedVault
	closed         bool
}

// NewService opens the local vault registry and restores any previously mounted vaults.
func NewService(opts ServiceOptions) (*Service, error) {
	if !filepath.IsAbs(opts.StateDirectory) {
		return nil, errors.New("local vault service requires an absolute state directory")
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	baseDir := filepath.Join(opts.StateDirectory, "local-vaults")
	indexesDir := filepath.Join(baseDir, "indexes")
	if err := pfs.EnsureDir(baseDir); err != nil {
		return nil, err
	}
	if err := pfs.EnsureDir(indexesDir); err != nil {
		return nil, err
	}
	svc := &Service{
		stateDir:       baseDir,
		registryPath:   filepath.Join(baseDir, "registry.json"),
		indexesDir:     indexesDir,
		validation:     opts.Validation,
		now:            now,
		disableWatcher: opts.DisableWatcher,
		vaults:         map[string]*mountedVault{},
	}
	if err := svc.loadRegistry(); err != nil {
		slog.Warn("localvault.load_registry_failed", "error", sanitizeLogError(err, "Failed to load local vault registry"))
	}
	return svc, nil
}

// Close cleanly stops all watchers and closes all SQLite index handles.
func (s *Service) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	items := make([]*mountedVault, 0, len(s.vaults))
	for _, v := range s.vaults {
		items = append(items, v)
	}
	s.vaults = map[string]*mountedVault{}
	s.mu.Unlock()

	var errs []error
	for _, v := range items {
		if v.watcher != nil {
			v.watcher.Stop()
		}
		if v.store != nil {
			if err := v.store.Close(); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

func (s *Service) loadRegistry() error {
	raw, err := os.ReadFile(s.registryPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var reg persistedRegistry
	if err := json.Unmarshal(raw, &reg); err != nil {
		return err
	}
	for _, rec := range reg.Vaults {
		if !VaultIDPattern.MatchString(rec.VaultID) || rec.RootPath == "" {
			continue
		}
		if rec.AccessMode != AccessReadOnly && rec.AccessMode != AccessAppendInbox {
			rec.AccessMode = AccessReadOnly
			rec.WritableSubpath = ""
		}
		mv, err := s.openMountedVault(rec, rootDirIdentity{})
		if err != nil {
			slog.Warn("localvault.open_persisted_failed", "vault_id", rec.VaultID, "error", sanitizeLogError(err, "Failed to open persisted local vault index"))
			continue
		}
		s.vaults[rec.VaultID] = mv
	}
	return nil
}

func sanitizeLogError(err error, fallback string) string {
	if err == nil {
		return ""
	}
	var ve *VaultError
	if errors.As(err, &ve) {
		if ve.Code != "" {
			return ve.Code + ": " + ve.Message
		}
		return ve.Message
	}
	return describeSafeFSError(err, fallback)
}

func sanitizeServiceError(err error, fallback string) error {
	if err == nil {
		return nil
	}
	var ve *VaultError
	if errors.As(err, &ve) {
		return err
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return newVaultError(ErrCodeInternal, describeSafeFSError(err, fallback), http.StatusInternalServerError)
}

func (s *Service) saveRegistryLocked() error {
	records := make([]VaultRecord, 0, len(s.vaults))
	for _, v := range s.vaults {
		records = append(records, v.record)
	}
	sort.Slice(records, func(i, j int) bool {
		if records[i].CreatedAt != records[j].CreatedAt {
			return records[i].CreatedAt < records[j].CreatedAt
		}
		return records[i].VaultID < records[j].VaultID
	})
	encoded, err := json.MarshalIndent(persistedRegistry{
		SchemaVersion: registrySchemaVersion,
		Vaults:        records,
	}, "", "  ")
	if err != nil {
		return newVaultError(ErrCodeInternal, "Failed to encode local vault registry.", http.StatusInternalServerError)
	}
	encoded = append(encoded, '\n')
	if err := pfs.WriteFile(s.registryPath, encoded, false); err != nil {
		slog.Warn("localvault.save_registry_failed", "error", sanitizeLogError(err, "Failed to persist local vault registry"))
		return newVaultError(ErrCodeInternal, describeSafeFSError(err, "Failed to persist local vault registry"), http.StatusInternalServerError)
	}
	return nil
}

func (s *Service) indexPath(vaultID string) string {
	return filepath.Join(s.indexesDir, vaultID+".sqlite")
}

func (s *Service) openMountedVault(rec VaultRecord, rootID rootDirIdentity) (*mountedVault, error) {
	store, err := OpenVaultStore(s.indexPath(rec.VaultID), s.now)
	if err != nil {
		return nil, err
	}
	if !rootID.valid {
		if captured, capErr := captureVerifiedRootIdentity(rec.RootPath, s.validation); capErr == nil {
			rootID = captured
		}
	}
	valCopy := s.validation
	store.mountedRoot = rec.RootPath
	store.mountedRootID = rootID
	store.validation = &valCopy
	store.disableContentIndex = rec.DisableContentIndex
	store.exclude = rec.Exclude
	store.refreshLegacyIndex(rec)
	mv := &mountedVault{
		record: rec,
		rootID: rootID,
		store:  store,
	}
	if !s.disableWatcher && !rec.DisableContentIndex {
		vaultID := rec.VaultID
		mv.watcher = newDebouncedWatcher(func(ctx context.Context) {
			s.syncMountedQuietly(ctx, vaultID)
		}, s.now)
	}
	return mv, nil
}

func (s *Service) syncMountedQuietly(ctx context.Context, vaultID string) {
	s.mu.RLock()
	mv := s.vaults[vaultID]
	var snap mountedVaultSnapshot
	if mv != nil {
		snap = mv.snapshotLocked()
	}
	s.mu.RUnlock()
	if snap.store == nil {
		return
	}
	_, _ = snap.store.Sync(ctx, snap.record.VaultID, snap.record.VaultName, snap.record.RootPath, false)
}

// Mount validates a host directory, creates or reuses its mount record, and
// runs an initial zero-copy index build into LingerX's private cache directory.
func (s *Service) Mount(ctx context.Context, req MountRequest) (VaultStatus, error) {
	realRoot, err := ValidateMountRoot(req.RootPath, s.validation)
	if err != nil {
		return VaultStatus{}, err
	}
	rootID, err := captureVerifiedRootIdentity(realRoot, s.validation)
	if err != nil {
		return VaultStatus{}, err
	}
	mode := req.AccessMode
	if mode == "" {
		mode = AccessReadOnly
	}
	if mode != AccessReadOnly && mode != AccessAppendInbox {
		return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "access_mode must be read_only or append_inbox.", http.StatusBadRequest)
	}
	writableSubpath := ""
	if mode == AccessAppendInbox {
		writableSubpath, err = ValidateWritableSubpath(realRoot, req.WritableSubpath)
		if err != nil {
			return VaultStatus{}, err
		}
	} else if strings.TrimSpace(req.WritableSubpath) != "" {
		return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "writable_subpath is only allowed when access_mode is append_inbox.", http.StatusBadRequest)
	}

	for _, pattern := range req.Exclude {
		if _, err := path.Match(pattern, ""); err != nil || !fs.ValidPath(pattern) || pattern == "." || strings.Contains(pattern, `\`) {
			return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "Invalid vault exclusion pattern.", http.StatusBadRequest)
		}
	}
	isObsidian, vaultName := DetectObsidianVault(realRoot)
	label := strings.TrimSpace(req.Label)
	if label == "" {
		label = vaultName
	}
	if len(label) > 120 || hasControlChars(label) {
		return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "label must be within 120 printable characters.", http.StatusBadRequest)
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return VaultStatus{}, newVaultError(ErrCodeInternal, "Local vault service is closed.", http.StatusServiceUnavailable)
	}
	for _, existing := range s.vaults {
		if sameHostPath(existing.record.RootPath, realRoot) {
			if existing.rootID.valid && existing.rootID != rootID {
				s.mu.Unlock()
				return VaultStatus{}, newVaultError(ErrCodeSymlinkEscape, "Mounted vault root identity changed; unmount before remounting.", http.StatusForbidden)
			}
			if req.DisableContentIndex != existing.record.DisableContentIndex || len(req.Exclude) > 0 && !slices.Equal(req.Exclude, existing.record.Exclude) {
				s.mu.Unlock()
				return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "Unmount before changing vault indexing or exclusions.", http.StatusBadRequest)
			}
			// Idempotently return existing mount after refreshing metadata/index.
			snap := existing.snapshotLocked()
			s.mu.Unlock()
			_, _ = snap.store.Sync(ctx, snap.record.VaultID, snap.record.VaultName, snap.record.RootPath, false)
			return s.statusFor(ctx, snap, true), nil
		}
	}

	nowStr := nowUTCString(s.now)
	rec := VaultRecord{
		DisableContentIndex: req.DisableContentIndex,
		Exclude:             slices.Clone(req.Exclude),
		VaultID:             "lvlt_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:20],
		TenantID:            strings.TrimSpace(req.TenantID),
		OwnerActorID:        strings.TrimSpace(req.OwnerActorID),
		RootPath:            realRoot,
		Label:               label,
		VaultName:           vaultName,
		IsObsidianVault:     isObsidian,
		AccessMode:          mode,
		WritableSubpath:     writableSubpath,
		CreatedAt:           nowStr,
		UpdatedAt:           nowStr,
	}
	mv, err := s.openMountedVault(rec, rootID)
	if err != nil {
		s.mu.Unlock()
		slog.Warn("localvault.open_store_failed", "vault_id", rec.VaultID, "error", sanitizeLogError(err, "Failed to initialize local vault index"))
		return VaultStatus{}, sanitizeServiceError(err, "Failed to initialize local vault index")
	}
	s.vaults[rec.VaultID] = mv
	if err := s.saveRegistryLocked(); err != nil {
		delete(s.vaults, rec.VaultID)
		s.mu.Unlock()
		if mv.watcher != nil {
			mv.watcher.Stop()
		}
		_ = mv.store.Close()
		return VaultStatus{}, err
	}
	snap := mv.snapshotLocked()
	s.mu.Unlock()

	if _, err := snap.store.Sync(ctx, snap.record.VaultID, snap.record.VaultName, snap.record.RootPath, false); err != nil {
		slog.Warn("localvault.initial_sync_failed", "vault_id", snap.record.VaultID, "error", sanitizeLogError(err, "Initial local vault sync failed"))
	}
	return s.statusFor(ctx, snap, true), nil
}

// Unmount stops the watcher, closes and removes LingerX's private SQLite index
// files, and removes the registry entry without ever touching the user's vault.
func (s *Service) Unmount(selector string) error {
	s.mu.Lock()
	mv, err := s.resolveMountedLocked(selector, nil)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	vaultID := mv.record.VaultID
	delete(s.vaults, vaultID)
	if saveErr := s.saveRegistryLocked(); saveErr != nil {
		s.vaults[vaultID] = mv
		s.mu.Unlock()
		return saveErr
	}
	s.mu.Unlock()

	if mv.watcher != nil {
		mv.watcher.Stop()
	}
	closeErr := mv.store.Close()
	// Clean up LingerX's private SQLite index files (never touching the user's vault).
	idxBase := s.indexPath(vaultID)
	for _, suffix := range []string{"", "-wal", "-shm"} {
		_ = os.Remove(idxBase + suffix)
	}
	if closeErr != nil {
		slog.Warn("localvault.unmount_close_failed", "vault_id", vaultID, "error", sanitizeLogError(closeErr, "Failed to close local vault index"))
		return sanitizeServiceError(closeErr, "Failed to close local vault index")
	}
	return nil
}

// UpdateAccess updates the host-authoritative access_mode and writable_subpath.
func (s *Service) UpdateAccess(ctx context.Context, req AccessUpdateRequest) (VaultStatus, error) {
	if req.AccessMode != AccessReadOnly && req.AccessMode != AccessAppendInbox {
		return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "access_mode must be read_only or append_inbox.", http.StatusBadRequest)
	}
	s.mu.Lock()
	mv, err := s.resolveMountedLocked(req.VaultID, nil)
	if err != nil {
		s.mu.Unlock()
		return VaultStatus{}, err
	}
	writableSubpath := ""
	if req.AccessMode == AccessAppendInbox {
		verifiedRoot, _, _, verr := openVerifiedVaultRoot(mv.record.RootPath, rootVerifyConfig{
			expectedCanonical: mv.record.RootPath,
			expectedID:        mv.rootID,
			policyOpt:         &s.validation,
		})
		if verr != nil {
			s.mu.Unlock()
			return VaultStatus{}, verr
		}
		_ = verifiedRoot.Close()
		writableSubpath, err = ValidateWritableSubpath(mv.record.RootPath, req.WritableSubpath)
		if err != nil {
			s.mu.Unlock()
			return VaultStatus{}, err
		}
	} else if strings.TrimSpace(req.WritableSubpath) != "" {
		s.mu.Unlock()
		return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "writable_subpath must be empty for read_only mode.", http.StatusBadRequest)
	}
	prevRecord := mv.record
	nextRecord := prevRecord
	nextRecord.AccessMode = req.AccessMode
	nextRecord.WritableSubpath = writableSubpath
	if label := strings.TrimSpace(req.Label); label != "" {
		if len(label) > 120 || hasControlChars(label) {
			s.mu.Unlock()
			return VaultStatus{}, newVaultError(ErrCodeInvalidInput, "label must be within 120 printable characters.", http.StatusBadRequest)
		}
		nextRecord.Label = label
	}
	nextRecord.UpdatedAt = nowUTCString(s.now)
	mv.record = nextRecord
	if err := s.saveRegistryLocked(); err != nil {
		mv.record = prevRecord
		s.mu.Unlock()
		return VaultStatus{}, err
	}
	snap := mv.snapshotLocked()
	s.mu.Unlock()
	return s.statusFor(ctx, snap, true), nil
}

// List returns live status snapshots of all mounted vaults.
func (s *Service) List(ctx context.Context, includeRootPath bool) []VaultStatus {
	s.mu.RLock()
	items := make([]mountedVaultSnapshot, 0, len(s.vaults))
	for _, v := range s.vaults {
		items = append(items, v.snapshotLocked())
	}
	s.mu.RUnlock()

	out := make([]VaultStatus, 0, len(items))
	for _, snap := range items {
		out = append(out, s.statusFor(ctx, snap, includeRootPath))
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].VaultID < out[j].VaultID
	})
	return out
}

// Status returns detailed status for one vault matched by ID or name.
func (s *Service) Status(ctx context.Context, selector string, includeRootPath bool) (VaultStatus, error) {
	s.mu.RLock()
	mv, err := s.resolveMountedLocked(selector, nil)
	var snap mountedVaultSnapshot
	if err == nil {
		snap = mv.snapshotLocked()
	}
	s.mu.RUnlock()
	if err != nil {
		return VaultStatus{}, err
	}
	return s.statusFor(ctx, snap, includeRootPath), nil
}

// Reindex forces an index reconciliation for one vault or all mounted vaults.
func (s *Service) Reindex(ctx context.Context, selector string, full bool) ([]ReindexResult, error) {
	targets, err := s.selectVaults(selector, nil)
	if err != nil {
		return nil, err
	}
	results := make([]ReindexResult, 0, len(targets))
	for _, snap := range targets {
		res, serr := snap.store.Sync(ctx, snap.record.VaultID, snap.record.VaultName, snap.record.RootPath, full)
		if serr != nil {
			return nil, sanitizeServiceError(serr, "Failed to reindex local vault")
		}
		results = append(results, res)
	}
	return results, nil
}

// Search combines authorized filename and indexed note matches across mounted vaults.
func (s *Service) Search(ctx context.Context, req SearchRequest, allowedIDs []string) (SearchResponse, error) {
	started := time.Now()
	if strings.TrimSpace(req.Query) == "" && len(req.Tags) == 0 && len(req.Frontmatter) == 0 && strings.TrimSpace(req.PathPrefix) == "" {
		return SearchResponse{}, newVaultError(ErrCodeInvalidInput, "Search requires a query, tag, frontmatter filter, or path_prefix.", http.StatusBadRequest)
	}
	limit := limitOrDefault(req.Limit)
	targets, err := s.selectVaults(req.Vault, allowedIDs)
	if err != nil {
		return SearchResponse{}, err
	}
	if req.Caller != nil {
		targets = slices.DeleteFunc(targets, func(v mountedVaultSnapshot) bool {
			return v.record.TenantID != "" && v.record.TenantID != req.Caller.TenantID ||
				v.record.OwnerActorID != "" && v.record.OwnerActorID != req.Caller.OwnerActorID
		})
		if len(targets) == 0 {
			return SearchResponse{}, newVaultError(ErrCodeNotFound, "No mounted local vaults are available.", http.StatusNotFound)
		}
	}
	results := make([]vaultSearchResult, len(targets))
	sem := make(chan struct{}, min(len(targets), 4))
	var wg sync.WaitGroup
	for i, mv := range targets {
		wg.Go(func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			if mv.watcher != nil {
				mv.watcher.MarkActive()
			}
			results[i] = mv.store.search(ctx, mv.record, req, limit)
		})
	}
	wg.Wait()
	allHits := make([]SearchHit, 0, limit)
	response := SearchResponse{Query: req.Query, SearchedScope: "filename_only"}
	ready := 0
	for _, result := range results {
		if result.err != nil {
			return SearchResponse{}, sanitizeServiceError(result.err, "Local vault search failed")
		}
		allHits = append(allHits, result.hits...)
		switch result.index {
		case "ready":
			ready++
		case "":
		default:
			response.Degraded = true
			if response.ContentIndexState != "" && response.ContentIndexState != result.index {
				response.ContentIndexState = "unavailable"
			} else {
				response.ContentIndexState = result.index
			}
		}
	}
	if response.Degraded {
		response.DegradedReason = "content_index_" + response.ContentIndexState
	}
	switch {
	case ready == len(targets):
		response.ContentIndexState = "ready"
		switch req.Mode {
		case "content":
			response.SearchedScope = "content"
		case "filename":
			response.SearchedScope = "filename_only"
		default:
			response.SearchedScope = "all"
		}
	case ready > 0:
		response.SearchedScope = "partial"
	case req.Mode == "content" || req.hasIndexFilters():
		response.SearchedScope = "none"
	}
	allHits = rankedHits(allHits, limit)
	response.TotalHits = len(allHits)
	response.DurationMs = time.Since(started).Milliseconds()
	response.Hits = allHits
	return response, nil
}

// Read reads a bounded section or line range of a vault note by rel_path or wikilink.
func (s *Service) Read(ctx context.Context, req ReadRequest, allowedIDs []string) (ReadResponse, error) {
	mv, err := s.resolveSingleVaultForOperation(req.Vault, allowedIDs)
	if err != nil {
		return ReadResponse{}, err
	}
	if mv.watcher != nil {
		mv.watcher.MarkActive()
	}
	if mv.store.Stale(queryFreshnessTTL) {
		_, _ = mv.store.Sync(ctx, mv.record.VaultID, mv.record.VaultName, mv.record.RootPath, false)
	}

	effectiveHeading := strings.TrimSpace(req.Heading)
	var normRel string
	if strings.TrimSpace(req.Path) != "" {
		normRel, err = ValidateRelativePath(req.Path)
		if err != nil {
			return ReadResponse{}, err
		}
	} else if strings.TrimSpace(req.Wikilink) != "" {
		_, normRel, _, err = mv.store.ResolveNoteTarget(ctx, "", req.Wikilink)
		if err != nil {
			return ReadResponse{}, sanitizeServiceError(err, "Failed to resolve vault note target")
		}
		if effectiveHeading == "" {
			_, wlHeading, _ := splitWikilinkInner(stripWikilinkBrackets(req.Wikilink))
			effectiveHeading = wlHeading
		}
	} else {
		return ReadResponse{}, newVaultError(ErrCodeInvalidInput, "vault_read requires path or wikilink.", http.StatusBadRequest)
	}

	if excluded(normRel, mv.record.Exclude) {
		return ReadResponse{}, excludedPathError()
	}
	data, verifiedRel, err := safeReadFileVerified(mv.record.RootPath, mv.rootID, &s.validation, normRel, MaxNoteFileBytes, mv.record.Exclude...)
	if err != nil {
		return ReadResponse{}, sanitizeServiceError(err, "Failed to read local vault note")
	}
	if excluded(verifiedRel, mv.record.Exclude) {
		return ReadResponse{}, excludedPathError()
	}
	content := strings.TrimPrefix(string(data), "\ufeff")
	content = strings.ReplaceAll(strings.ReplaceAll(content, "\r\n", "\n"), "\r", "\n")
	lines := strings.Split(content, "\n")
	if len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	totalLines := len(lines)

	startLine := req.StartLine
	endLine := req.EndLine
	if effectiveHeading != "" {
		hs, he, found := findHeadingLineRange(lines, effectiveHeading)
		if found {
			startLine = hs
			endLine = he
		}
	}
	if startLine <= 0 {
		startLine = 1
	}
	if startLine > totalLines && totalLines > 0 {
		startLine = totalLines
	}
	if endLine <= 0 || endLine > totalLines {
		endLine = totalLines
	}
	if endLine < startLine {
		endLine = startLine
	}

	maxChars := req.MaxChars
	if maxChars <= 0 {
		maxChars = MaxReadCharsDefault
	}
	if maxChars > MaxReadCharsCeiling {
		maxChars = MaxReadCharsCeiling
	}

	var sliceLines []string
	if totalLines > 0 {
		sliceLines = lines[startLine-1 : endLine]
	}
	joined := strings.Join(sliceLines, "\n")
	truncated := false
	if len([]rune(joined)) > maxChars {
		runes := []rune(joined)
		joined = string(runes[:maxChars])
		truncated = true
		// Adjust endLine to match truncated content accurately.
		endLine = startLine + strings.Count(joined, "\n")
	} else if endLine < totalLines {
		truncated = true
	}

	title, tags, aliases, fm := mv.store.NoteMetadata(ctx, verifiedRel)
	return ReadResponse{
		VaultID:         mv.record.VaultID,
		VaultName:       mv.record.VaultName,
		IsObsidianVault: mv.record.IsObsidianVault,
		RelPath:         verifiedRel,
		Title:           title,
		Heading:         effectiveHeading,
		StartLine:       startLine,
		EndLine:         endLine,
		TotalLines:      totalLines,
		Truncated:       truncated,
		Tags:            tags,
		Aliases:         aliases,
		Frontmatter:     fm,
		Content:         joined,
	}, nil
}

// Backlinks returns incoming and optional outgoing wikilinks for a note.
func (s *Service) Backlinks(ctx context.Context, req BacklinksRequest, allowedIDs []string) (BacklinksResponse, error) {
	mv, err := s.resolveSingleVaultForOperation(req.Vault, allowedIDs)
	if err != nil {
		return BacklinksResponse{}, err
	}
	if mv.watcher != nil {
		mv.watcher.MarkActive()
	}
	if mv.store.Stale(queryFreshnessTTL) {
		_, _ = mv.store.Sync(ctx, mv.record.VaultID, mv.record.VaultName, mv.record.RootPath, false)
	}
	noteID, relPath, title, err := mv.store.ResolveNoteTarget(ctx, req.Path, req.Wikilink)
	if err != nil {
		return BacklinksResponse{}, sanitizeServiceError(err, "Failed to resolve vault note target")
	}
	res, err := mv.store.Backlinks(ctx, mv.record, noteID, relPath, title, req.IncludeOutgoing)
	if err != nil {
		return BacklinksResponse{}, sanitizeServiceError(err, "Failed to query local vault backlinks")
	}
	return res, nil
}

// Outline returns folder, tag, and recent-note structure for a vault.
func (s *Service) Outline(ctx context.Context, req OutlineRequest, allowedIDs []string) (OutlineResponse, error) {
	mv, err := s.resolveSingleVaultForOperation(req.Vault, allowedIDs)
	if err != nil {
		return OutlineResponse{}, err
	}
	if mv.watcher != nil {
		mv.watcher.MarkActive()
	}
	if mv.store.Stale(queryFreshnessTTL) {
		_, _ = mv.store.Sync(ctx, mv.record.VaultID, mv.record.VaultName, mv.record.RootPath, false)
	}
	res, err := mv.store.Outline(ctx, mv.record, req)
	if err != nil {
		return OutlineResponse{}, sanitizeServiceError(err, "Failed to build local vault outline")
	}
	return res, nil
}

// AppendInbox performs a controlled note creation or append inside a vault's
// explicitly authorized writable_subpath. Always refuses read_only vaults.
func (s *Service) AppendInbox(ctx context.Context, req AppendInboxRequest, allowedIDs []string) (AppendInboxResponse, error) {
	snap, err := s.resolveSingleVaultForOperation(req.Vault, allowedIDs)
	if err != nil {
		return AppendInboxResponse{}, err
	}
	rec := snap.record
	if rec.AccessMode != AccessAppendInbox || strings.TrimSpace(rec.WritableSubpath) == "" {
		return AppendInboxResponse{}, newVaultError(
			ErrCodeReadOnly,
			fmt.Sprintf("Vault %q is mounted read_only; writing is disabled by the host trust policy.", rec.VaultName),
			http.StatusForbidden,
		)
	}
	finalRel, written, created, err := safeAppendInboxFileVerified(
		rec.RootPath, snap.rootID, &s.validation, false, rec.WritableSubpath, req.RelativePath, req.Content, req.Mode, req.Heading, rec.Exclude...,
	)
	if err != nil {
		return AppendInboxResponse{}, err
	}
	_ = snap.store.SyncSingleFile(ctx, rec.RootPath, finalRel)
	if snap.watcher != nil {
		snap.watcher.NotifyChanged()
	}
	return AppendInboxResponse{
		VaultID:         rec.VaultID,
		VaultName:       rec.VaultName,
		IsObsidianVault: rec.IsObsidianVault,
		RelPath:         finalRel,
		Created:         created,
		BytesWritten:    written,
	}, nil
}

// ResolveFile validates a (vaultSelector, relPath) pair against host mounts and
// returns its canonical realpath + Obsidian metadata. Used by deep-link guards,
// CLI --file validation, and Desktop openInObsidian/revealFile IPC.
func (s *Service) ResolveFile(ctx context.Context, vaultSelector, relPath string) (ResolvedFileResult, error) {
	s.mu.RLock()
	mv, err := s.resolveMountedLocked(vaultSelector, nil)
	var snap mountedVaultSnapshot
	if err == nil {
		snap = mv.snapshotLocked()
	}
	s.mu.RUnlock()
	if err != nil {
		return ResolvedFileResult{}, err
	}
	normRel, realTarget, err := safeResolveFileVerified(snap.record.RootPath, snap.rootID, &s.validation, relPath, snap.record.Exclude...)
	if err != nil {
		return ResolvedFileResult{}, err
	}
	title, _, _, _ := snap.store.NoteMetadata(ctx, normRel)
	return ResolvedFileResult{
		VaultID:         snap.record.VaultID,
		VaultName:       snap.record.VaultName,
		Label:           snap.record.Label,
		IsObsidianVault: snap.record.IsObsidianVault,
		RelPath:         normRel,
		RealPath:        realTarget,
		Title:           title,
	}, nil
}

// IntersectAuthorizedVaults filters requested vault IDs against host-mounted
// vaults owned by (tenantID, ownerActorID) — or all host mounts if tenant/owner
// metadata was left unscoped on local CLI mounts.
func (s *Service) IntersectAuthorizedVaults(tenantID, ownerActorID string, requestedIDs []string) []VaultRecord {
	if len(requestedIDs) == 0 {
		return nil
	}
	allowedSet := map[string]bool{}
	for _, id := range requestedIDs {
		trimmed := strings.TrimSpace(id)
		if VaultIDPattern.MatchString(trimmed) {
			allowedSet[trimmed] = true
		}
	}
	if len(allowedSet) == 0 {
		return nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	callerTenant := strings.TrimSpace(tenantID)
	callerOwner := strings.TrimSpace(ownerActorID)
	out := make([]VaultRecord, 0, len(allowedSet))
	for id := range allowedSet {
		mv, ok := s.vaults[id]
		if !ok {
			continue
		}
		if mv.record.TenantID != "" && mv.record.TenantID != callerTenant {
			continue
		}
		if mv.record.OwnerActorID != "" && mv.record.OwnerActorID != callerOwner {
			continue
		}
		out = append(out, mv.record)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].VaultID < out[j].VaultID })
	return out
}

// SanitizePublicStatus strips host-local filesystem paths from a VaultStatus
// before returning it to remote TeamHub/Web callers.
func SanitizePublicStatus(st *VaultStatus) {
	if st == nil {
		return
	}
	rootPath := st.RootPath
	st.RootPath = ""
	if st.LastError != "" {
		st.LastError = sanitizeVaultPublicError(st.LastError, rootPath)
	}
}

func sanitizeVaultPublicError(rawErr, rootPath string) string {
	trimmed := strings.TrimSpace(rawErr)
	if trimmed == "" {
		return ""
	}
	if rootPath != "" && strings.Contains(trimmed, rootPath) {
		return "Mounted vault directory is missing or inaccessible on this Computer."
	}
	if strings.Contains(trimmed, string(filepath.Separator)) || strings.Contains(trimmed, "/") || strings.Contains(trimmed, `\`) {
		return "Vault indexing failed; check the mounted directory on this Computer."
	}
	return trimmed
}

func (s *Service) statusFor(ctx context.Context, snap mountedVaultSnapshot, includeRootPath bool) VaultStatus {
	rec := snap.record
	notes, chunks, links, tags, idxBytes, indexedAt, lastErr := snap.store.Stats(ctx)
	status := "ready"
	if root, _, _, serr := openVerifiedVaultRoot(rec.RootPath, rootVerifyConfig{
		expectedCanonical: rec.RootPath,
		expectedID:        snap.rootID,
		policyOpt:         &s.validation,
	}); serr != nil {
		status = "missing"
		if includeRootPath {
			lastErr = serr.Error()
		} else {
			lastErr = "Mounted vault directory is missing or inaccessible on this Computer."
		}
	} else {
		_ = root.Close()
		if lastErr != "" {
			status = "error"
			if !includeRootPath {
				lastErr = sanitizeVaultPublicError(lastErr, rec.RootPath)
			}
		}
	}
	watcherMode := "adaptive_stat"
	if rec.DisableContentIndex {
		watcherMode = "disabled"
	} else if s.disableWatcher {
		watcherMode = "manual"
	}
	st := VaultStatus{
		VaultID:         rec.VaultID,
		TenantID:        rec.TenantID,
		OwnerActorID:    rec.OwnerActorID,
		Label:           rec.Label,
		VaultName:       rec.VaultName,
		IsObsidianVault: rec.IsObsidianVault,
		AccessMode:      rec.AccessMode,
		WritableSubpath: rec.WritableSubpath,
		Status:          status,
		NoteCount:       notes,
		ChunkCount:      chunks,
		LinkCount:       links,
		TagCount:        tags,
		IndexSizeBytes:  idxBytes,
		IndexedAt:       indexedAt,
		LastError:       lastErr,
		WatcherMode:     watcherMode,
		CreatedAt:       rec.CreatedAt,
		UpdatedAt:       rec.UpdatedAt,
	}
	if includeRootPath {
		st.RootPath = rec.RootPath
	}
	return st
}

func (s *Service) selectVaults(selector string, allowedIDs []string) ([]mountedVaultSnapshot, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if strings.TrimSpace(selector) != "" {
		mv, err := s.resolveMountedLocked(selector, allowedIDs)
		if err != nil {
			return nil, err
		}
		return []mountedVaultSnapshot{mv.snapshotLocked()}, nil
	}
	allowedSet := makeAllowedSet(allowedIDs)
	out := make([]mountedVaultSnapshot, 0, len(s.vaults))
	for id, mv := range s.vaults {
		if allowedSet != nil && !allowedSet[id] {
			continue
		}
		out = append(out, mv.snapshotLocked())
	}
	if len(out) == 0 {
		return nil, newVaultError(ErrCodeNotFound, "No mounted local vaults are available.", http.StatusNotFound)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].record.VaultID < out[j].record.VaultID })
	return out, nil
}

func (s *Service) resolveSingleVaultForOperation(selector string, allowedIDs []string) (mountedVaultSnapshot, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if strings.TrimSpace(selector) != "" {
		mv, err := s.resolveMountedLocked(selector, allowedIDs)
		if err != nil {
			return mountedVaultSnapshot{}, err
		}
		return mv.snapshotLocked(), nil
	}
	allowedSet := makeAllowedSet(allowedIDs)
	var candidates []mountedVaultSnapshot
	for id, mv := range s.vaults {
		if allowedSet != nil && !allowedSet[id] {
			continue
		}
		candidates = append(candidates, mv.snapshotLocked())
	}
	if len(candidates) == 0 {
		return mountedVaultSnapshot{}, newVaultError(ErrCodeNotFound, "No mounted local vault is available.", http.StatusNotFound)
	}
	if len(candidates) == 1 {
		return candidates[0], nil
	}
	names := make([]string, len(candidates))
	for i, c := range candidates {
		names[i] = fmt.Sprintf("%s (%s)", c.record.Label, c.record.VaultID)
	}
	slices.Sort(names)
	return mountedVaultSnapshot{}, newVaultError(
		ErrCodeAmbiguousReference,
		fmt.Sprintf("Multiple vaults are attached; specify vault explicitly: %s", strings.Join(names, ", ")),
		http.StatusBadRequest,
	)
}

func (s *Service) resolveMountedLocked(selector string, allowedIDs []string) (*mountedVault, error) {
	trimmed := strings.TrimSpace(selector)
	if trimmed == "" {
		return nil, newVaultError(ErrCodeInvalidInput, "Vault selector must not be empty.", http.StatusBadRequest)
	}
	allowedSet := makeAllowedSet(allowedIDs)
	if mv, ok := s.vaults[trimmed]; ok {
		if allowedSet != nil && !allowedSet[mv.record.VaultID] {
			return nil, newVaultError(ErrCodeNotFound, fmt.Sprintf("Vault %q is not authorized for this Helper.", trimmed), http.StatusNotFound)
		}
		return mv, nil
	}
	var matches []*mountedVault
	for id, mv := range s.vaults {
		if allowedSet != nil && !allowedSet[id] {
			continue
		}
		if strings.EqualFold(mv.record.VaultName, trimmed) || strings.EqualFold(mv.record.Label, trimmed) {
			matches = append(matches, mv)
		}
	}
	if len(matches) == 1 {
		return matches[0], nil
	}
	if len(matches) > 1 {
		return nil, newVaultError(ErrCodeAmbiguousReference, fmt.Sprintf("Multiple mounted vaults match %q; specify the vault_id.", trimmed), http.StatusConflict)
	}
	return nil, newVaultError(ErrCodeNotFound, fmt.Sprintf("Mounted vault not found: %s", trimmed), http.StatusNotFound)
}

func makeAllowedSet(ids []string) map[string]bool {
	if ids == nil {
		return nil
	}
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set
}

func findHeadingLineRange(lines []string, queryHeading string) (startLine, endLine int, found bool) {
	want := strings.ToLower(strings.TrimSpace(strings.TrimLeft(queryHeading, "# ")))
	if want == "" {
		return 0, 0, false
	}
	blockState := newMarkdownBlockState()
	matchLevel := 0
	for i, line := range lines {
		content, isCode := blockState.step(line)
		if isCode || content == "" {
			continue
		}
		m := atxHeadingRe.FindStringSubmatch(content)
		if m == nil {
			continue
		}
		level := len(m[1])
		text := strings.ToLower(strings.TrimSpace(m[2]))
		if !found {
			if text == want || strings.Contains(text, want) {
				found = true
				startLine = i + 1
				matchLevel = level
			}
		} else if level <= matchLevel {
			return startLine, i, true
		}
	}
	if found {
		return startLine, len(lines), true
	}
	return 0, 0, false
}
