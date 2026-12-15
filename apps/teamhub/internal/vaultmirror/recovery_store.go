package vaultmirror

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

var (
	validSnapshotIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{4,80}$`)
	validSHA256Pattern     = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

// WriteSnapshotInput supplies the rendered assets and metadata for one Local Recovery snapshot.
type WriteSnapshotInput struct {
	TenantID               string
	OwnerActorID           string
	Trigger                SnapshotTrigger
	Scope                  SnapshotScope
	TargetAgentActorID     string
	TargetAgentName        string
	Note                   string
	RestoredFromSnapshotID string
	Files                  []RenderedFile
	Redactions             []RedactionFinding
	Now                    time.Time
}

// SnapshotListFilter filters and paginates Local Recovery snapshots.
type SnapshotListFilter struct {
	AgentActorID string
	Trigger      string
	Cursor       string
	Limit        int
}

type snapshotCursor struct {
	CreatedAt time.Time `json:"created_at"`
	ID        string    `json:"id"`
}

// ValidatePolicy clamps and validates a Policy against safe storage bounds.
func ValidatePolicy(p Policy) (Policy, error) {
	if p.DebounceMS < MinDebounceMS || p.DebounceMS > MaxDebounceMS {
		return Policy{}, fmt.Errorf("%w: debounce_ms must be between %d and %d", ErrInvalid, MinDebounceMS, MaxDebounceMS)
	}
	if p.RetentionDays < MinRetentionDays || p.RetentionDays > MaxRetentionDays {
		return Policy{}, fmt.Errorf("%w: retention_days must be between %d and %d", ErrInvalid, MinRetentionDays, MaxRetentionDays)
	}
	if p.MaxSnapshots < MinMaxSnapshots || p.MaxSnapshots > MaxMaxSnapshots {
		return Policy{}, fmt.Errorf("%w: max_snapshots must be between %d and %d", ErrInvalid, MinMaxSnapshots, MaxMaxSnapshots)
	}
	if p.MaxTotalBytes < MinMaxTotalBytes || p.MaxTotalBytes > MaxMaxTotalBytes {
		return Policy{}, fmt.Errorf("%w: max_total_bytes must be between %d and %d", ErrInvalid, MinMaxTotalBytes, MaxMaxTotalBytes)
	}
	return p, nil
}

// LoadPolicy loads persisted Policy from recoveryDir/config.json, falling back to DefaultPolicy.
func LoadPolicy(recoveryDir string) (Policy, error) {
	raw, err := readContainedFile(recoveryDir, ConfigFilename, 64<<10)
	if errors.Is(err, os.ErrNotExist) {
		return DefaultPolicy(), nil
	}
	if err != nil {
		return Policy{}, err
	}
	p := DefaultPolicy()
	if err := json.Unmarshal(raw, &p); err != nil {
		return DefaultPolicy(), nil //nolint:nilerr // Corrupt local config falls back to safe default retention policy.
	}
	validated, err := ValidatePolicy(p)
	if err != nil {
		return DefaultPolicy(), nil //nolint:nilerr // Out-of-bounds local config falls back to safe default retention policy.
	}
	return validated, nil
}

// SavePolicy validates and atomically writes Policy to recoveryDir/config.json.
func SavePolicy(recoveryDir string, p Policy) (Policy, error) {
	validated, err := ValidatePolicy(p)
	if err != nil {
		return Policy{}, err
	}
	if err := ensureRegularDirectory(recoveryDir, 0o700); err != nil {
		return Policy{}, err
	}
	encoded, err := marshalPrettyJSON(validated)
	if err != nil {
		return Policy{}, err
	}
	if err := atomicWriteContainedFile(recoveryDir, ConfigFilename, encoded, 0o600); err != nil {
		return Policy{}, err
	}
	return validated, nil
}

// WriteSnapshot persists a content-deduplicated snapshot into recoveryDir and runs
// lazy retention pruning and unreferenced blob GC. Returns (manifest, deduplicated, error).
func WriteSnapshot(recoveryDir string, input WriteSnapshotInput, policy Policy) (SnapshotManifest, bool, error) {
	if err := ensureRegularDirectory(recoveryDir, 0o700); err != nil {
		return SnapshotManifest{}, false, err
	}
	now := input.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	note := strings.TrimSpace(input.Note)
	if !utf8.ValidString(note) || utf8.RuneCountInString(note) > MaxNoteRunes {
		return SnapshotManifest{}, false, fmt.Errorf("%w: snapshot note exceeds %d characters", ErrInvalid, MaxNoteRunes)
	}

	sortedFiles := slices.Clone(input.Files)
	slices.SortFunc(sortedFiles, func(a, b RenderedFile) int {
		return strings.Compare(a.RelativePath, b.RelativePath)
	})

	entries := make([]SnapshotEntry, 0, len(sortedFiles))
	assetSummary := make([]string, 0, min(len(sortedFiles), 12))
	var totalBytes int64
	compHash := sha256.New()

	for _, file := range sortedFiles {
		if file.RelativePath == ManifestFilename || file.RelativePath == ReadmeFilename {
			continue
		}
		contentHash := file.SHA256
		if contentHash == "" {
			contentHash = sha256Hex(file.Content)
		}
		structHash := file.StructuredSHA256
		if len(file.StructuredJSON) > 0 && structHash == "" {
			structHash = sha256Hex(file.StructuredJSON)
		}
		restorable := isRestorableAsset(file)
		entry := SnapshotEntry{
			RelativePath:     file.RelativePath,
			AssetKind:        file.AssetKind,
			AgentActorID:     file.AgentActorID,
			AgentName:        file.AgentName,
			BaseRevision:     file.BaseRevision,
			ContentSHA256:    contentHash,
			StructuredSHA256: structHash,
			SizeBytes:        int64(len(file.Content)),
			Restorable:       restorable,
			ReadOnlyReason:   file.ReadOnlyReason,
		}
		entries = append(entries, entry)
		if len(assetSummary) < 12 {
			assetSummary = append(assetSummary, file.RelativePath)
		}
		totalBytes += int64(len(file.Content)) + int64(len(file.StructuredJSON))
		if _, err := fmt.Fprintf(compHash, "%s|%s|%s|%s\n", file.RelativePath, file.AssetKind, contentHash, structHash); err != nil {
			return SnapshotManifest{}, false, err
		}
	}
	compositeSHA := hex.EncodeToString(compHash.Sum(nil))

	existingSummaries, err := readSnapshotIndex(recoveryDir)
	if err != nil {
		return SnapshotManifest{}, false, err
	}

	// Short-circuit duplicate automatic snapshots whose content matches the newest
	// snapshot of the same scope/target. Manual and pre_rollback snapshots are
	// ALWAYS persisted so user intent and rollback safety guarantees never skip.
	if input.Trigger != TriggerManual && input.Trigger != TriggerPreRollback && len(existingSummaries) > 0 {
		latest := existingSummaries[0]
		if latest.CompositeSHA256 == compositeSHA &&
			latest.Scope == input.Scope &&
			latest.TargetAgentActorID == input.TargetAgentActorID {
			if existing, getErr := GetSnapshot(recoveryDir, latest.ID); getErr == nil {
				return existing, true, nil
			}
		}
	}

	// Persist all content-addressed blobs (deduplicated by SHA-256).
	for _, file := range sortedFiles {
		if file.RelativePath == ManifestFilename || file.RelativePath == ReadmeFilename {
			continue
		}
		contentHash := file.SHA256
		if contentHash == "" {
			contentHash = sha256Hex(file.Content)
		}
		if err := writeBlobIfAbsent(recoveryDir, contentHash, file.Content); err != nil {
			return SnapshotManifest{}, false, err
		}
		if len(file.StructuredJSON) > 0 {
			structHash := file.StructuredSHA256
			if structHash == "" {
				structHash = sha256Hex(file.StructuredJSON)
			}
			if err := writeBlobIfAbsent(recoveryDir, structHash, file.StructuredJSON); err != nil {
				return SnapshotManifest{}, false, err
			}
		}
	}

	redactions := input.Redactions
	if redactions == nil {
		redactions = []RedactionFinding{}
	}
	snapID := idgen.New("snap")
	manifest := SnapshotManifest{
		SchemaVersion:          SnapshotSchemaVersion,
		ID:                     snapID,
		TenantID:               input.TenantID,
		OwnerActorID:           input.OwnerActorID,
		CreatedAt:              now,
		Trigger:                input.Trigger,
		Scope:                  input.Scope,
		TargetAgentActorID:     input.TargetAgentActorID,
		TargetAgentName:        input.TargetAgentName,
		Note:                   note,
		Pinned:                 false,
		RestoredFromSnapshotID: input.RestoredFromSnapshotID,
		CompositeSHA256:        compositeSHA,
		AssetCount:             len(entries),
		TotalBytes:             totalBytes,
		AssetsSummary:          assetSummary,
		Redactions:             redactions,
		Entries:                entries,
	}

	encoded, err := marshalPrettyJSON(manifest)
	if err != nil {
		return SnapshotManifest{}, false, err
	}
	if err := atomicWriteContainedFile(recoveryDir, snapshotRelPath(snapID), encoded, 0o600); err != nil {
		return SnapshotManifest{}, false, err
	}

	summary := summaryFromManifest(manifest)
	nextSummaries := make([]SnapshotSummary, 0, len(existingSummaries)+1)
	nextSummaries = append(nextSummaries, summary)
	nextSummaries = append(nextSummaries, existingSummaries...)
	sortSummariesNewestFirst(nextSummaries)

	if err := writeSnapshotIndex(recoveryDir, nextSummaries); err != nil {
		return SnapshotManifest{}, false, err
	}

	// Prune old/excess snapshots and GC unreferenced blobs (never deleting the
	// snapshot we just wrote, any snapshot being restored from, or pinned snapshots).
	protectIDs := map[string]struct{}{snapID: {}}
	if input.RestoredFromSnapshotID != "" {
		protectIDs[input.RestoredFromSnapshotID] = struct{}{}
	}
	_, _ = pruneSnapshotsAndGC(recoveryDir, policy, now, protectIDs)
	return manifest, false, nil
}

// GetSnapshot loads one SnapshotManifest by ID from recoveryDir.
func GetSnapshot(recoveryDir, snapshotID string) (SnapshotManifest, error) {
	if !validSnapshotIDPattern.MatchString(snapshotID) {
		return SnapshotManifest{}, fmt.Errorf("%w: invalid snapshot id", ErrNotFound)
	}
	raw, err := readContainedFile(recoveryDir, snapshotRelPath(snapshotID), 8<<20)
	if errors.Is(err, os.ErrNotExist) {
		return SnapshotManifest{}, ErrNotFound
	}
	if err != nil {
		return SnapshotManifest{}, err
	}
	var m SnapshotManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return SnapshotManifest{}, fmt.Errorf("decode recovery snapshot: %w", err)
	}
	if m.AssetsSummary == nil {
		m.AssetsSummary = []string{}
	}
	if m.Redactions == nil {
		m.Redactions = []RedactionFinding{}
	}
	if m.Entries == nil {
		m.Entries = []SnapshotEntry{}
	}
	return m, nil
}

// ReadBlob reads a content-addressed blob and verifies its SHA-256 digest.
func ReadBlob(recoveryDir, hash string) ([]byte, error) {
	if !validSHA256Pattern.MatchString(hash) {
		return nil, fmt.Errorf("%w: invalid blob digest", ErrInvalid)
	}
	data, err := readContainedFile(recoveryDir, blobRelPath(hash), MaxMirrorFileReadBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if sha256Hex(data) != hash {
		return nil, fmt.Errorf("%w: recovery blob digest mismatch for %s", ErrUnavailable, hash[:12])
	}
	return data, nil
}

// ListSnapshots returns cursor-paginated snapshots newest first plus storage metrics.
func ListSnapshots(recoveryDir string, filter SnapshotListFilter) (SnapshotListPage, error) {
	all, err := readSnapshotIndex(recoveryDir)
	if err != nil {
		return SnapshotListPage{}, err
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = DefaultHistoryLimit
	}
	if limit > MaxHistoryLimit {
		limit = MaxHistoryLimit
	}
	var cursor *snapshotCursor
	if strings.TrimSpace(filter.Cursor) != "" {
		c, decErr := decodeSnapshotCursor(filter.Cursor)
		if decErr != nil {
			return SnapshotListPage{}, decErr
		}
		cursor = &c
	}

	filtered := make([]SnapshotSummary, 0, len(all))
	for _, item := range all {
		if filter.Trigger != "" && string(item.Trigger) != filter.Trigger {
			continue
		}
		if filter.AgentActorID != "" {
			if item.TargetAgentActorID != "" && item.TargetAgentActorID != filter.AgentActorID {
				// Single-agent snapshot for another agent: skip.
				continue
			}
			if item.TargetAgentActorID == "" && item.Scope == ScopeWorkspace {
				// Check whether this workspace snapshot actually includes the agent.
				if !snapshotMentionsAgent(recoveryDir, item.ID, filter.AgentActorID) {
					continue
				}
			}
		}
		filtered = append(filtered, item)
	}

	pageItems := make([]SnapshotSummary, 0, limit)
	var hasMore bool
	for _, item := range filtered {
		if cursor != nil && !isOlderThanCursor(item, *cursor) {
			continue
		}
		if len(pageItems) == limit {
			hasMore = true
			break
		}
		pageItems = append(pageItems, item)
	}

	nextCursor := ""
	if hasMore && len(pageItems) > 0 {
		last := pageItems[len(pageItems)-1]
		nextCursor = encodeSnapshotCursor(last.CreatedAt, last.ID)
	}

	_, diskBytes, _ := StorageStats(recoveryDir)
	return SnapshotListPage{
		Items:      pageItems,
		HasMore:    hasMore,
		NextCursor: nextCursor,
		TotalCount: len(all),
		TotalBytes: diskBytes,
	}, nil
}

// UpdateSnapshotMeta updates the note and/or pinned flag of an existing snapshot.
func UpdateSnapshotMeta(recoveryDir, snapshotID string, note *string, pinned *bool) (SnapshotManifest, error) {
	manifest, err := GetSnapshot(recoveryDir, snapshotID)
	if err != nil {
		return SnapshotManifest{}, err
	}
	if note != nil {
		trimmed := strings.TrimSpace(*note)
		if !utf8.ValidString(trimmed) || utf8.RuneCountInString(trimmed) > MaxNoteRunes {
			return SnapshotManifest{}, fmt.Errorf("%w: snapshot note exceeds %d characters", ErrInvalid, MaxNoteRunes)
		}
		manifest.Note = trimmed
	}
	if pinned != nil {
		manifest.Pinned = *pinned
	}
	encoded, err := marshalPrettyJSON(manifest)
	if err != nil {
		return SnapshotManifest{}, err
	}
	if err := atomicWriteContainedFile(recoveryDir, snapshotRelPath(snapshotID), encoded, 0o600); err != nil {
		return SnapshotManifest{}, err
	}
	summaries, err := readSnapshotIndex(recoveryDir)
	if err != nil {
		return SnapshotManifest{}, err
	}
	updated := summaryFromManifest(manifest)
	replaced := false
	for i := range summaries {
		if summaries[i].ID == snapshotID {
			summaries[i] = updated
			replaced = true
			break
		}
	}
	if !replaced {
		summaries = append(summaries, updated)
	}
	sortSummariesNewestFirst(summaries)
	if err := writeSnapshotIndex(recoveryDir, summaries); err != nil {
		return SnapshotManifest{}, err
	}
	return manifest, nil
}

// DeleteSnapshot deletes a snapshot manifest, updates index.jsonl, and sweeps unreferenced blobs.
func DeleteSnapshot(recoveryDir, snapshotID string) error {
	if !validSnapshotIDPattern.MatchString(snapshotID) {
		return ErrNotFound
	}
	if _, err := GetSnapshot(recoveryDir, snapshotID); err != nil {
		return err
	}
	if err := removeContainedFileAndPruneEmptyParents(recoveryDir, snapshotRelPath(snapshotID)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	summaries, err := readSnapshotIndex(recoveryDir)
	if err != nil {
		return err
	}
	remaining := make([]SnapshotSummary, 0, len(summaries))
	for _, s := range summaries {
		if s.ID != snapshotID {
			remaining = append(remaining, s)
		}
	}
	if err := writeSnapshotIndex(recoveryDir, remaining); err != nil {
		return err
	}
	_, _ = sweepUnreferencedBlobs(recoveryDir, remaining)
	return nil
}

// StorageStats returns the snapshot count and physical on-disk byte size of recoveryDir.
func StorageStats(recoveryDir string) (int, int64, error) {
	summaries, err := readSnapshotIndex(recoveryDir)
	if err != nil {
		return 0, 0, err
	}
	var totalBytes int64
	_ = filepath.WalkDir(recoveryDir, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return nil //nolint:nilerr // Best-effort storage stats skips unreadable or concurrently removed entries.
		}
		if info, statErr := d.Info(); statErr == nil {
			totalBytes += info.Size()
		}
		return nil
	})
	return len(summaries), totalBytes, nil
}

// PruneSnapshots enforces retention policy immediately and sweeps unreferenced blobs.
func PruneSnapshots(recoveryDir string, policy Policy, now time.Time) (int, error) {
	return pruneSnapshotsAndGC(recoveryDir, policy, now, nil)
}

func pruneSnapshotsAndGC(recoveryDir string, policy Policy, now time.Time, protectIDs map[string]struct{}) (int, error) {
	summaries, err := readSnapshotIndex(recoveryDir)
	if err != nil || len(summaries) == 0 {
		return 0, err
	}
	sortSummariesNewestFirst(summaries)
	cutoff := now.UTC().AddDate(0, 0, -policy.RetentionDays)

	keep := make([]SnapshotSummary, 0, len(summaries))
	removedIDs := make([]string, 0)

	// Pass 1: age limit (never prune pinned, protected IDs, or the single newest snapshot).
	for i, s := range summaries {
		if i == 0 || s.Pinned || isProtectedSnapshot(s.ID, protectIDs) {
			keep = append(keep, s)
			continue
		}
		if policy.RetentionDays > 0 && s.CreatedAt.Before(cutoff) {
			removedIDs = append(removedIDs, s.ID)
			continue
		}
		keep = append(keep, s)
	}

	// Pass 2: max snapshot count (prune oldest unpinned first).
	for len(keep) > policy.MaxSnapshots {
		victimIdx := oldestUnpinnedIndex(keep, protectIDs)
		if victimIdx < 0 {
			break
		}
		removedIDs = append(removedIDs, keep[victimIdx].ID)
		keep = append(keep[:victimIdx], keep[victimIdx+1:]...)
	}

	// Pass 3: max total byte budget (prune oldest unpinned while over cap).
	if policy.MaxTotalBytes > 0 {
		for estimateStorageBytes(recoveryDir, keep) > policy.MaxTotalBytes {
			victimIdx := oldestUnpinnedIndex(keep, protectIDs)
			if victimIdx < 0 {
				break
			}
			removedIDs = append(removedIDs, keep[victimIdx].ID)
			keep = append(keep[:victimIdx], keep[victimIdx+1:]...)
		}
	}

	if len(removedIDs) == 0 {
		return 0, nil
	}
	for _, id := range removedIDs {
		_ = removeContainedFileAndPruneEmptyParents(recoveryDir, snapshotRelPath(id))
	}
	if err := writeSnapshotIndex(recoveryDir, keep); err != nil {
		return len(removedIDs), err
	}
	_, _ = sweepUnreferencedBlobs(recoveryDir, keep)
	return len(removedIDs), nil
}

func isProtectedSnapshot(id string, protectIDs map[string]struct{}) bool {
	if len(protectIDs) == 0 {
		return false
	}
	_, ok := protectIDs[id]
	return ok
}

func oldestUnpinnedIndex(summaries []SnapshotSummary, protectIDs map[string]struct{}) int {
	for i := len(summaries) - 1; i >= 1; i-- {
		if !summaries[i].Pinned && !isProtectedSnapshot(summaries[i].ID, protectIDs) {
			return i
		}
	}
	return -1
}

func estimateStorageBytes(recoveryDir string, keep []SnapshotSummary) int64 {
	root, err := os.OpenRoot(recoveryDir)
	if err != nil {
		return 0
	}
	defer func() { _ = root.Close() }()

	seenBlobs := make(map[string]int64)
	var manifestBytes int64
	for _, s := range keep {
		if !validSnapshotIDPattern.MatchString(s.ID) {
			continue
		}
		m, err := GetSnapshot(recoveryDir, s.ID)
		if err != nil {
			continue
		}
		if info, statErr := root.Stat(snapshotRelPath(s.ID)); statErr == nil {
			manifestBytes += info.Size()
		}
		for _, entry := range m.Entries {
			for _, hash := range []string{entry.ContentSHA256, entry.StructuredSHA256} {
				if hash == "" || !validSHA256Pattern.MatchString(hash) {
					continue
				}
				if _, ok := seenBlobs[hash]; ok {
					continue
				}
				if info, statErr := root.Stat(blobRelPath(hash)); statErr == nil {
					seenBlobs[hash] = info.Size()
				}
			}
		}
	}
	total := manifestBytes
	for _, sz := range seenBlobs {
		total += sz
	}
	return total
}

func sweepUnreferencedBlobs(recoveryDir string, remaining []SnapshotSummary) (int, error) {
	referenced := make(map[string]struct{})
	for _, s := range remaining {
		m, err := GetSnapshot(recoveryDir, s.ID)
		if err != nil {
			// Fail-Closed: if any surviving snapshot manifest cannot be read,
			// abort blob GC immediately so live CAS blobs are never deleted.
			return 0, fmt.Errorf("abort blob gc: read snapshot %s: %w", s.ID, err)
		}
		for _, entry := range m.Entries {
			if entry.ContentSHA256 != "" {
				referenced[entry.ContentSHA256] = struct{}{}
			}
			if entry.StructuredSHA256 != "" {
				referenced[entry.StructuredSHA256] = struct{}{}
			}
		}
	}
	blobsRoot := filepath.Join(recoveryDir, "blobs")
	if _, err := os.Stat(blobsRoot); errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	removed := 0
	_ = filepath.WalkDir(blobsRoot, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d.IsDir() {
			return nil //nolint:nilerr // Best-effort blob GC skips unreadable or concurrently removed entries.
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".blob") {
			return nil
		}
		hash := strings.TrimSuffix(name, ".blob")
		if _, ok := referenced[hash]; ok {
			return nil
		}
		rel, relErr := filepath.Rel(recoveryDir, p)
		if relErr != nil {
			return nil //nolint:nilerr // Skip entries whose relative path cannot be computed safely.
		}
		if err := removeContainedFileAndPruneEmptyParents(recoveryDir, filepath.ToSlash(rel)); err == nil {
			removed++
		}
		return nil
	})
	return removed, nil
}

func writeBlobIfAbsent(recoveryDir, hash string, data []byte) error {
	rel := blobRelPath(hash)
	if _, err := readContainedFile(recoveryDir, rel, MaxMirrorFileReadBytes); err == nil {
		return nil
	}
	return atomicWriteContainedFile(recoveryDir, rel, data, 0o600)
}

func readSnapshotIndex(recoveryDir string) ([]SnapshotSummary, error) {
	raw, err := readContainedFile(recoveryDir, IndexFilename, 16<<20)
	if errors.Is(err, os.ErrNotExist) {
		return []SnapshotSummary{}, nil
	}
	if err != nil {
		return nil, err
	}
	summaries := make([]SnapshotSummary, 0)
	seen := make(map[string]struct{})
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	scanner.Buffer(make([]byte, 64<<10), 4<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var item SnapshotSummary
		if unmarshalErr := json.Unmarshal([]byte(line), &item); unmarshalErr != nil {
			continue
		}
		if item.ID == "" {
			continue
		}
		if _, dup := seen[item.ID]; dup {
			continue
		}
		seen[item.ID] = struct{}{}
		if item.AssetsSummary == nil {
			item.AssetsSummary = []string{}
		}
		summaries = append(summaries, item)
	}
	sortSummariesNewestFirst(summaries)
	return summaries, nil
}

func writeSnapshotIndex(recoveryDir string, summaries []SnapshotSummary) error {
	sortSummariesNewestFirst(summaries)
	var buf bytes.Buffer
	for _, s := range summaries {
		line, err := json.Marshal(s)
		if err != nil {
			return err
		}
		buf.Write(line)
		buf.WriteByte('\n')
	}
	return atomicWriteContainedFile(recoveryDir, IndexFilename, buf.Bytes(), 0o600)
}

func sortSummariesNewestFirst(items []SnapshotSummary) {
	slices.SortFunc(items, func(a, b SnapshotSummary) int {
		if !a.CreatedAt.Equal(b.CreatedAt) {
			if a.CreatedAt.After(b.CreatedAt) {
				return -1
			}
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})
}

func summaryFromManifest(m SnapshotManifest) SnapshotSummary {
	assets := m.AssetsSummary
	if assets == nil {
		assets = []string{}
	}
	return SnapshotSummary{
		ID:                     m.ID,
		CreatedAt:              m.CreatedAt.UTC(),
		Trigger:                m.Trigger,
		Scope:                  m.Scope,
		TargetAgentActorID:     m.TargetAgentActorID,
		TargetAgentName:        m.TargetAgentName,
		Note:                   m.Note,
		Pinned:                 m.Pinned,
		RestoredFromSnapshotID: m.RestoredFromSnapshotID,
		CompositeSHA256:        m.CompositeSHA256,
		AssetCount:             m.AssetCount,
		TotalBytes:             m.TotalBytes,
		AssetsSummary:          assets,
		RedactionCount:         len(m.Redactions),
	}
}

func snapshotRelPath(snapshotID string) string {
	return "snapshots/" + snapshotID + ".json"
}

func blobRelPath(hash string) string {
	return "blobs/" + hash[:2] + "/" + hash + ".blob"
}

func isRestorableAsset(file RenderedFile) bool {
	if file.AssetKind == AssetKindMCPs {
		// MCP mirror files are always read-only on disk and may contain sanitized
		// URLs or command args, while Time Machine restores only non-secret fields
		// (inherit_shared_mcps, name, enabled, allowed_tools).
		return true
	}
	if file.ApplyBackBlocked {
		return false
	}
	switch file.AssetKind {
	case AssetKindUserProfile, AssetKindStyleProfile, AssetKindRules, AssetKindAgentMemory,
		AssetKindLookAround, AssetKindRoutines:
		return true
	case AssetKindAgentSoul:
		return file.Editable
	default:
		return false
	}
}

func snapshotMentionsAgent(recoveryDir, snapshotID, agentActorID string) bool {
	m, err := GetSnapshot(recoveryDir, snapshotID)
	if err != nil {
		return false
	}
	for _, entry := range m.Entries {
		if entry.AgentActorID == agentActorID {
			return true
		}
	}
	return false
}

func encodeSnapshotCursor(createdAt time.Time, id string) string {
	raw, _ := json.Marshal(snapshotCursor{CreatedAt: createdAt.UTC(), ID: id})
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeSnapshotCursor(raw string) (snapshotCursor, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(raw))
	if err != nil {
		return snapshotCursor{}, fmt.Errorf("%w: invalid cursor", ErrInvalid)
	}
	var c snapshotCursor
	if err := json.Unmarshal(decoded, &c); err != nil || c.ID == "" || c.CreatedAt.IsZero() {
		return snapshotCursor{}, fmt.Errorf("%w: invalid cursor", ErrInvalid)
	}
	return c, nil
}

func isOlderThanCursor(item SnapshotSummary, c snapshotCursor) bool {
	if item.CreatedAt.Before(c.CreatedAt) {
		return true
	}
	if item.CreatedAt.Equal(c.CreatedAt) && item.ID < c.ID {
		return true
	}
	return false
}
