package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

var (
	// modelPresetStoreRegistry shares one mutex-protected ModelPresetStore per
	// physical presets directory across HTTP handlers, Library, and Pi sync so
	// concurrent writes, immediate transactions, and rollbacks never race or
	// clobber each other even across symlinked or case-insensitive aliases.
	modelPresetStoreRegistryMu sync.Mutex
	modelPresetStoreRegistry   = make(map[string]*ModelPresetStore)
)

// ModelPresetsFilePath returns the canonical path for persisted model presets
// under stateDir.
func ModelPresetsFilePath(stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(filepath.Clean(trimmed), "local-models", modelPresetsFileName)
}

func resolveExistingAncestorSymlinks(dir string) string {
	cur := filepath.Clean(dir)
	var tail []string
	for {
		resolved, err := filepath.EvalSymlinks(cur)
		if err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, tail[i])
			}
			return filepath.Clean(resolved)
		}
		if !errors.Is(err, os.ErrNotExist) {
			return filepath.Clean(dir)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return filepath.Clean(dir)
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func resolveExistingAncestorIdentity(dir string) (ancestorInfo os.FileInfo, ancestorPath string, relTail string, dirExists bool) {
	canonicalDir := resolveExistingAncestorSymlinks(dir)
	cur := canonicalDir
	var tail []string
	for {
		info, err := os.Stat(cur)
		if err == nil {
			if len(tail) == 0 {
				return info, cur, "", true
			}
			slices.Reverse(tail)
			return info, cur, filepath.Join(tail...), false
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", "", false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return nil, "", "", false
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

// canonicalModelPresetsPath normalizes the parent directory through existing
// symlinks while keeping the leaf filename unresolved so symlinked stateDir
// aliases share one in-process lock/version store and a symlinked presets file
// itself is still rejected by os.Lstat.
func canonicalModelPresetsPath(path string) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return ""
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		abs = filepath.Clean(trimmed)
	}
	dir := filepath.Dir(abs)
	base := filepath.Base(abs)
	return filepath.Join(resolveExistingAncestorSymlinks(dir), base)
}

// modelPresetTxCoordinator serializes all immediate preset transactions
// (single-model apply_now=true PUT/DELETE, global immediate DELETE, and
// Daemon.ResetLocalModelDefaults) behind a single ctx-cancellable exclusive
// lock per physical state directory so concurrent immediate mutations can never
// race over the shared oMLX process, presets file, Pi models.json, or
// LocalHealth SQLite database. Deferred (apply_now=false) reads/writes do not
// acquire this coordinator and remain unblocked while reloads run.
type modelPresetTxCoordinator struct {
	mu      sync.Mutex
	held    bool
	changed chan struct{}
}

func (c *modelPresetTxCoordinator) broadcastLocked() {
	if c.changed != nil {
		close(c.changed)
		c.changed = nil
	}
}

func (c *modelPresetTxCoordinator) waitChanLocked() <-chan struct{} {
	if c.changed == nil {
		c.changed = make(chan struct{})
	}
	return c.changed
}

func (c *modelPresetTxCoordinator) acquire(ctx context.Context) (func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		c.mu.Lock()
		if !c.held {
			c.held = true
			c.mu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					c.mu.Lock()
					c.held = false
					c.broadcastLocked()
					c.mu.Unlock()
				})
			}, nil
		}
		ch := c.waitChanLocked()
		c.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// activePresetRollbackTx pins exact conflict-detection state for one in-flight
// rollback closure so pruning keySeq due to unrelated mutations can never cause
// a legitimate rollback to drop untouched records or silently return nil.
type activePresetRollbackTx struct {
	isGlobal     bool
	key          string
	keyMutated   bool
	capturedKeys map[string]struct{}
	touchedKeys  map[string]struct{}
	globalBroken bool
	evicted      bool
	closed       bool
}

// ModelPresetStore provides process-shared, mutex-serialized, 0600 atomic
// persistence of per-model runtime presets under
// <stateDir>/local-models/model-presets-lingerx.json.
type ModelPresetStore struct {
	stateDir         string
	path             string
	peer             *ModelPresetStore
	dirExisted       bool
	dirMerged        bool
	ancestorPath     string
	relTail          string
	mu               sync.Mutex
	now              func() time.Time
	keySeq           map[string]uint64
	seqCounter       uint64
	globalDeleteSeq  uint64
	maxKeySeqEntries int
	activeTxs        []*activePresetRollbackTx
	tx               modelPresetTxCoordinator
	// beforeWriteHook is an optional package-private test hook invoked under
	// s.mu immediately before writeLocked stages a new presets file.
	beforeWriteHook func(ModelPresetFile) error
}

func followStorePeerLocked(s *ModelPresetStore) *ModelPresetStore {
	for s != nil && s.peer != nil {
		s = s.peer
	}
	return s
}

// liveStoreDirIdentityLocked re-stats cand's directory or nearest ancestor LIVE
// from the filesystem so deleted directories whose inode numbers were later
// recycled by the OS (for example across sequential TempDir cleanups on Linux
// ext4/tmpfs) never falsely match a newly created unrelated state directory.
// It never sets dirMerged so every missing->existing transition still passes
// through mergePeersForExistingDirLocked under modelPresetStoreRegistryMu.
func liveStoreDirIdentityLocked(cand *ModelPresetStore) (liveInfo os.FileInfo, liveRelTail string, liveDirExists bool, dead bool) {
	if cand == nil || cand.path == "" {
		return nil, "", false, true
	}
	dir := filepath.Dir(cand.path)
	if info, err := os.Stat(dir); err == nil {
		return info, "", true, false
	}
	if cand.dirExisted {
		return nil, "", false, true
	}
	if cand.ancestorPath != "" {
		if info, err := os.Stat(cand.ancestorPath); err == nil {
			return info, cand.relTail, false, false
		}
		return nil, "", false, true
	}
	return nil, "", false, true
}

func evictStoreFromRegistryLocked(dead *ModelPresetStore) {
	for k, v := range modelPresetStoreRegistry {
		if v == dead || followStorePeerLocked(v) == dead {
			delete(modelPresetStoreRegistry, k)
		}
	}
}

func repointStorePeersLocked(loser, winner *ModelPresetStore) {
	if loser == nil || winner == nil || loser == winner {
		return
	}
	loser.peer = winner
	for k, v := range modelPresetStoreRegistry {
		if v == loser || followStorePeerLocked(v) == winner {
			modelPresetStoreRegistry[k] = winner
		}
	}
}

func preferMergeWinnerLocked(a, b *ModelPresetStore) *ModelPresetStore {
	if a == nil {
		return b
	}
	if b == nil || a == b {
		return a
	}
	if a.dirMerged != b.dirMerged {
		if a.dirMerged {
			return a
		}
		return b
	}
	a.mu.Lock()
	aActivity := a.seqCounter + a.globalDeleteSeq + uint64(len(a.activeTxs))
	a.mu.Unlock()
	b.mu.Lock()
	bActivity := b.seqCounter + b.globalDeleteSeq + uint64(len(b.activeTxs))
	b.mu.Unlock()
	if bActivity > aActivity {
		return b
	}
	return a
}

// mergePeersForExistingDirLocked unifies cur with EVERY live store in
// modelPresetStoreRegistry whose directory resolves to the same physical
// directory via os.SameFile, evicts dead entries, and only THEN marks the
// surviving canonical winner dirExisted=true and dirMerged=true.
// Caller MUST hold modelPresetStoreRegistryMu.
func mergePeersForExistingDirLocked(cur *ModelPresetStore, curInfo os.FileInfo) *ModelPresetStore {
	seen := make(map[*ModelPresetStore]struct{}, len(modelPresetStoreRegistry)+1)
	seen[cur] = struct{}{}
	var deadStores []*ModelPresetStore
	matches := []*ModelPresetStore{cur}
	for _, entry := range modelPresetStoreRegistry {
		other := followStorePeerLocked(entry)
		if other == nil {
			continue
		}
		if _, dup := seen[other]; dup {
			continue
		}
		seen[other] = struct{}{}
		otherInfo, _, otherDirExists, dead := liveStoreDirIdentityLocked(other)
		if dead {
			deadStores = append(deadStores, other)
			continue
		}
		if otherDirExists && otherInfo != nil && os.SameFile(curInfo, otherInfo) {
			matches = append(matches, other)
		}
	}
	for _, dead := range deadStores {
		evictStoreFromRegistryLocked(dead)
	}
	winner := cur
	for _, m := range matches {
		winner = preferMergeWinnerLocked(winner, m)
	}
	for _, m := range matches {
		if m != winner {
			repointStorePeersLocked(m, winner)
		}
	}
	winner.dirExisted = true
	winner.dirMerged = true
	winner.ancestorPath = filepath.Dir(winner.path)
	winner.relTail = ""
	modelPresetStoreRegistry[winner.path] = winner
	return winner
}

// resolveCanonicalStoreLocked validates live existence for cur and performs
// physical-directory peer merging whenever cur's directory has transitioned
// from missing to existing. Caller MUST hold modelPresetStoreRegistryMu.
func resolveCanonicalStoreLocked(s *ModelPresetStore) (resolved *ModelPresetStore, dead bool) {
	cur := followStorePeerLocked(s)
	if cur == nil || cur.path == "" {
		return cur, false
	}
	dir := filepath.Dir(cur.path)
	info, err := os.Stat(dir)
	if err == nil {
		if cur.dirMerged {
			return cur, false
		}
		return mergePeersForExistingDirLocked(cur, info), false
	}
	if cur.dirExisted {
		return nil, true
	}
	if cur.ancestorPath != "" {
		if _, ancErr := os.Stat(cur.ancestorPath); ancErr == nil {
			return cur, false
		}
		return nil, true
	}
	return nil, true
}

// NewModelPresetStore returns the shared singleton store rooted at stateDir so
// every caller in the process (including symlinked and case-insensitive volume
// aliases pointing to the same physical directory) coordinates through one
// write lock, immediate-transaction lock, and per-key version table.
func NewModelPresetStore(stateDir string, now func() time.Time) *ModelPresetStore {
	cleanDir := strings.TrimSpace(stateDir)
	rawPath := ModelPresetsFilePath(cleanDir)
	if rawPath == "" {
		if now == nil {
			now = time.Now
		}
		return &ModelPresetStore{
			stateDir:         cleanDir,
			now:              now,
			keySeq:           make(map[string]uint64),
			maxKeySeqEntries: defaultMaxModelPresetKeySeqCount,
		}
	}
	canonicalPath := canonicalModelPresetsPath(rawPath)
	dir := filepath.Dir(canonicalPath)
	ancInfo, ancPath, relTail, dirExists := resolveExistingAncestorIdentity(dir)

	modelPresetStoreRegistryMu.Lock()
	defer modelPresetStoreRegistryMu.Unlock()
	if existing, ok := modelPresetStoreRegistry[canonicalPath]; ok {
		resolved, dead := resolveCanonicalStoreLocked(existing)
		if !dead && resolved != nil {
			modelPresetStoreRegistry[canonicalPath] = resolved
			if now != nil {
				resolved.mu.Lock()
				resolved.now = now
				resolved.mu.Unlock()
			}
			return resolved
		}
		evictStoreFromRegistryLocked(followStorePeerLocked(existing))
	}

	if ancInfo != nil {
		seen := make(map[*ModelPresetStore]struct{}, len(modelPresetStoreRegistry))
		var deadStores []*ModelPresetStore
		var matches []*ModelPresetStore
		for _, entry := range modelPresetStoreRegistry {
			cand := followStorePeerLocked(entry)
			if cand == nil {
				continue
			}
			if _, dup := seen[cand]; dup {
				continue
			}
			seen[cand] = struct{}{}
			candInfo, candRelTail, candDirExists, dead := liveStoreDirIdentityLocked(cand)
			if dead {
				deadStores = append(deadStores, cand)
				continue
			}
			matched := false
			switch {
			case dirExists && candDirExists && candInfo != nil:
				matched = os.SameFile(ancInfo, candInfo)
			case !dirExists && !candDirExists && candInfo != nil:
				matched = os.SameFile(ancInfo, candInfo) && relTail == candRelTail
			}
			if matched {
				matches = append(matches, cand)
			}
		}
		for _, dead := range deadStores {
			evictStoreFromRegistryLocked(dead)
		}
		if len(matches) > 0 {
			winner := matches[0]
			for _, m := range matches[1:] {
				winner = preferMergeWinnerLocked(winner, m)
			}
			for _, m := range matches {
				if m != winner {
					repointStorePeersLocked(m, winner)
				}
			}
			if dirExists {
				winner.dirExisted = true
				winner.dirMerged = true
				winner.ancestorPath = filepath.Dir(winner.path)
				winner.relTail = ""
			}
			modelPresetStoreRegistry[canonicalPath] = winner
			if now != nil {
				winner.mu.Lock()
				winner.now = now
				winner.mu.Unlock()
			}
			return winner
		}
	}

	if now == nil {
		now = time.Now
	}
	store := &ModelPresetStore{
		stateDir:         filepath.Dir(dir),
		path:             canonicalPath,
		dirExisted:       dirExists,
		dirMerged:        dirExists,
		ancestorPath:     ancPath,
		relTail:          relTail,
		now:              now,
		keySeq:           make(map[string]uint64),
		maxKeySeqEntries: defaultMaxModelPresetKeySeqCount,
	}
	modelPresetStoreRegistry[canonicalPath] = store
	return store
}

func (s *ModelPresetStore) reconcileDirIdentity(createDir bool) *ModelPresetStore {
	if s == nil {
		return nil
	}
	if s.path == "" {
		return s
	}
	if createDir {
		_ = privatefs.EnsureDir(filepath.Dir(s.path))
	}
	modelPresetStoreRegistryMu.Lock()
	defer modelPresetStoreRegistryMu.Unlock()
	cur := followStorePeerLocked(s)
	if cur.dirMerged {
		return cur
	}
	info, err := os.Stat(filepath.Dir(cur.path))
	if err != nil {
		return cur
	}
	return mergePeersForExistingDirLocked(cur, info)
}

// AcquireImmediateTx serializes all immediate preset and default-reset
// transactions (apply_now=true PUT/DELETE, global immediate DELETE, and
// ResetLocalModelDefaults) for this physical state directory behind one
// ctx-cancellable exclusive lock while leaving deferred (apply_now=false)
// operations unblocked.
func (s *ModelPresetStore) AcquireImmediateTx(ctx context.Context) (func(), error) {
	if s == nil {
		return func() {}, nil
	}
	target := s.reconcileDirIdentity(true)
	return target.tx.acquire(ctx)
}

// AcquireModelImmediateTx acquires the shared immediate transaction lock for
// this physical state directory so concurrent immediate mutations cannot race
// over shared backend process limits, presets file, or Pi config.
func (s *ModelPresetStore) AcquireModelImmediateTx(ctx context.Context, _ string) (func(), error) {
	return s.AcquireImmediateTx(ctx)
}

// AcquireGlobalImmediateTx acquires the shared immediate transaction lock for
// global immediate preset resets on this physical state directory.
func (s *ModelPresetStore) AcquireGlobalImmediateTx(ctx context.Context) (func(), error) {
	return s.AcquireImmediateTx(ctx)
}

// Path returns the JSON file path managed by this store.
func (s *ModelPresetStore) Path() string {
	if s == nil {
		return ""
	}
	if s.path != "" {
		return s.path
	}
	return ModelPresetsFilePath(s.stateDir)
}

func (s *ModelPresetStore) nowUTC() time.Time {
	if s != nil && s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

func (s *ModelPresetStore) notifyKeyMutatedLocked(key string) {
	s.notifyKeyMutatedExceptLocked(key, nil)
}

func (s *ModelPresetStore) notifyKeyMutatedExceptLocked(key string, except *activePresetRollbackTx) {
	for _, tx := range s.activeTxs {
		if tx == nil || tx.closed || tx == except {
			continue
		}
		if tx.isGlobal {
			if _, inCaptured := tx.capturedKeys[key]; inCaptured {
				if tx.touchedKeys == nil {
					tx.touchedKeys = make(map[string]struct{})
				}
				tx.touchedKeys[key] = struct{}{}
			}
			continue
		}
		if tx.key == key {
			tx.keyMutated = true
		}
	}
}

func (s *ModelPresetStore) notifyGlobalClearLocked() {
	for _, tx := range s.activeTxs {
		if tx == nil || tx.closed {
			continue
		}
		tx.globalBroken = true
	}
}

func (s *ModelPresetStore) registerRollbackTxLocked(tx *activePresetRollbackTx) {
	s.activeTxs = append(s.activeTxs, tx)
	for len(s.activeTxs) > maxActivePresetRollbackTxs {
		oldest := s.activeTxs[0]
		s.activeTxs = s.activeTxs[1:]
		if oldest != nil {
			oldest.evicted = true
			oldest.closed = true
		}
	}
}

func (s *ModelPresetStore) closeRollbackTxLocked(tx *activePresetRollbackTx) {
	if tx == nil || tx.closed {
		return
	}
	tx.closed = true
	for i, cand := range s.activeTxs {
		if cand == tx {
			s.activeTxs = append(s.activeTxs[:i], s.activeTxs[i+1:]...)
			return
		}
	}
}

func (s *ModelPresetStore) bumpKeySeqLocked(key string) uint64 {
	return s.bumpKeySeqExceptLocked(key, nil)
}

func (s *ModelPresetStore) bumpKeySeqExceptLocked(key string, except *activePresetRollbackTx) uint64 {
	if s.keySeq == nil {
		s.keySeq = make(map[string]uint64)
	}
	s.seqCounter++
	seq := s.seqCounter
	s.keySeq[key] = seq
	s.notifyKeyMutatedExceptLocked(key, except)
	s.pruneKeySeqLocked()
	return seq
}

func (s *ModelPresetStore) pruneKeySeqLocked() {
	limit := s.maxKeySeqEntries
	if limit <= 0 {
		limit = defaultMaxModelPresetKeySeqCount
	}
	if len(s.keySeq) <= limit {
		return
	}
	keep := max(1, limit/2)
	seqs := make([]uint64, 0, len(s.keySeq))
	for _, seq := range s.keySeq {
		seqs = append(seqs, seq)
	}
	slices.Sort(seqs)
	cutoff := seqs[len(seqs)-keep-1]
	for k, seq := range s.keySeq {
		if seq <= cutoff {
			delete(s.keySeq, k)
		}
	}
}

func (s *ModelPresetStore) readLocked() (ModelPresetFile, error) {
	doc := ModelPresetFile{
		Version: ModelPresetsSchemaVersion,
		Presets: map[string]ModelPreset{},
	}
	path := s.Path()
	if path == "" {
		return doc, nil
	}
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return doc, nil
		}
		return doc, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return doc, fmt.Errorf("refusing symlink model presets file %s", path)
	}
	if !info.Mode().IsRegular() {
		return doc, fmt.Errorf("model presets path %s is not a regular file", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return doc, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxModelPresetsFileBytes+1))
	if err != nil {
		return doc, err
	}
	if len(raw) > maxModelPresetsFileBytes {
		return doc, errors.New("model presets file exceeds maximum allowed size")
	}
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) == 0 {
		return doc, fmt.Errorf("model presets file %s is empty or truncated", path)
	}
	if trimmed[0] != '{' {
		return doc, fmt.Errorf("model presets file %s must contain a JSON object", path)
	}
	var parsed ModelPresetFile
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return doc, err
	}
	if parsed.Presets == nil {
		parsed.Presets = map[string]ModelPreset{}
	}
	if parsed.Version <= 0 {
		parsed.Version = ModelPresetsSchemaVersion
	}
	return parsed, nil
}

func (s *ModelPresetStore) writeLocked(doc ModelPresetFile) error {
	path := s.Path()
	if path == "" {
		return errors.New("model presets store state directory is empty")
	}
	dir := filepath.Dir(path)
	if err := privatefs.EnsureDir(dir); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("refusing to overwrite symlink %s", path)
		}
	}
	doc.Version = ModelPresetsSchemaVersion
	if doc.Presets == nil {
		doc.Presets = map[string]ModelPreset{}
	}
	doc.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	if len(encoded) > maxModelPresetsFileBytes {
		return ErrModelPresetsTooLarge
	}
	if s.beforeWriteHook != nil {
		if hookErr := s.beforeWriteHook(doc); hookErr != nil {
			return hookErr
		}
	}

	tmp, err := os.CreateTemp(dir, ".model-presets-lingerx-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	var renameErr error
	for attempt := 0; attempt < modelPresetRenameRetries; attempt++ {
		renameErr = os.Rename(tmpPath, path)
		if renameErr == nil {
			break
		}
		if runtime.GOOS != "windows" {
			break
		}
		time.Sleep(modelPresetRenameRetryDelay)
	}
	if renameErr != nil {
		return renameErr
	}
	cleanup = false
	if runtime.GOOS != "windows" {
		_ = os.Chmod(path, 0o600)
	}
	return nil
}

// List returns a copy of all saved presets.
func (s *ModelPresetStore) List() (ModelPresetFile, error) {
	if s == nil {
		return ModelPresetFile{Version: ModelPresetsSchemaVersion, Presets: map[string]ModelPreset{}}, nil
	}
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPresetFile{Version: ModelPresetsSchemaVersion, Presets: map[string]ModelPreset{}}, err
	}
	cloned := make(map[string]ModelPreset, len(doc.Presets))
	for k, v := range doc.Presets {
		cloned[k] = cloneModelPreset(v)
	}
	doc.Presets = cloned
	return doc, nil
}

// Get returns the saved preset for modelID when present.
func (s *ModelPresetStore) Get(modelID string) (ModelPreset, bool, error) {
	preset, ok, _, err := s.GetWithSeq(modelID)
	return preset, ok, err
}

// GetWithSeq returns the saved preset for modelID together with the store's
// monotonic per-key mutation sequence number captured under the shared store
// lock, enabling revision-guarded updates such as late 422 field stripping.
func (s *ModelPresetStore) GetWithSeq(modelID string) (ModelPreset, bool, uint64, error) {
	id := strings.TrimSpace(modelID)
	if s == nil || id == "" {
		return ModelPreset{}, false, 0, nil
	}
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, false, 0, err
	}
	seq := s.keySeq[id]
	preset, ok := doc.Presets[id]
	if !ok {
		return ModelPreset{}, false, seq, nil
	}
	return cloneModelPreset(preset), true, seq, nil
}

// Set validates/clamps preset against caps and atomically persists it for
// modelID. If the normalized preset is empty, any existing entry is removed.
func (s *ModelPresetStore) Set(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, error) {
	saved, clamped, _, _, err := s.setInternal(modelID, preset, caps, false)
	return saved, clamped, err
}

// SetWithTx validates/clamps preset, persists only modelID under the shared
// store lock, and returns a superseded-aware per-key rollback closure plus a
// finish callback that releases active transaction tracking when settled.
func (s *ModelPresetStore) SetWithTx(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
) (ModelPreset, []string, func() (superseded bool, err error), func(), error) {
	return s.setInternal(modelID, preset, caps, true)
}

// ModelPresetPatchTx holds the committed preset, prior saved snapshot, clamped
// fields, and active transaction controls returned by PatchWithTx.
type ModelPresetPatchTx struct {
	Saved     ModelPreset
	PrevSaved *ModelPreset
	Clamped   []string
	// Update atomically rewrites the committed entry under the same active
	// transaction (for example to persist a degraded stripped preset) without
	// invalidating Rollback if a subsequent reload or sync step fails.
	Update   func(next ModelPreset) (ModelPreset, error)
	Rollback func() (superseded bool, err error)
	Finish   func()
}

// PatchWithTx atomically loads the existing persisted preset for modelID under
// the shared store lock, validates managed-oMLX gating on ALL presence bits
// (including explicit clear values ""/null) before touching persistence, merges
// only fields explicitly marked in presence, validates/clamps the merged
// preset, persists it, and returns an active ModelPresetPatchTx.
func (s *ModelPresetStore) PatchWithTx(
	modelID string,
	incoming ModelPreset,
	presence ModelPresetFieldPresence,
	caps ModelPresetCapabilities,
) (ModelPresetPatchTx, error) {
	noopTx := ModelPresetPatchTx{
		Update:   func(ModelPreset) (ModelPreset, error) { return ModelPreset{}, ErrModelPresetRollbackExpired },
		Rollback: func() (bool, error) { return false, nil },
		Finish:   func() {},
	}
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return noopTx, errors.New("invalid local model identifier")
	}
	if err := validateOMLXV2FieldPresence(presence, caps); err != nil {
		return noopTx, err
	}
	if caps.ReadOnly {
		return noopTx, ErrReadOnlyEngine
	}
	if s == nil {
		return noopTx, errors.New("model preset store is nil")
	}
	s = s.reconcileDirIdentity(true)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return noopTx, err
	}
	prevVal, hadPrev := doc.Presets[id]
	var prevPtr *ModelPreset
	if hadPrev {
		prevVal = cloneModelPreset(prevVal)
		if !prevVal.IsEmpty() {
			copied := cloneModelPreset(prevVal)
			prevPtr = &copied
		}
	}
	merged := mergeModelPresetPatch(prevVal, incoming, presence)
	normalized, clamped, err := ClampAndValidateModelPreset(merged, caps)
	if err != nil {
		return noopTx, err
	}
	if normalized.IsEmpty() {
		delete(doc.Presets, id)
	} else {
		normalized.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
		doc.Presets[id] = normalized
	}
	if err := s.writeLocked(doc); err != nil {
		return noopTx, err
	}
	s.bumpKeySeqLocked(id)
	update, rollback, finish := s.makePerKeyTxLocked(id, prevVal, hadPrev, caps)
	return ModelPresetPatchTx{
		Saved:     cloneModelPreset(normalized),
		PrevSaved: prevPtr,
		Clamped:   clamped,
		Update:    update,
		Rollback:  rollback,
		Finish:    finish,
	}, nil
}

func equalIntPtr(a, b *int) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func equalBoolPtr(a, b *bool) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func presetUnsupportedFieldMatchesAttempted(existing, attempted ModelPreset, field string) bool {
	switch strings.TrimSpace(field) {
	case "kv_cache_compression":
		return existing.KVCacheCompression == attempted.KVCacheCompression
	case "skip_vision_encoder":
		return equalBoolPtr(existing.SkipVisionEncoder, attempted.SkipVisionEncoder)
	case "gpu_power_limit_w":
		return equalIntPtr(existing.GPUPowerLimitW, attempted.GPUPowerLimitW)
	case "thinking_budget_tokens":
		return equalIntPtr(existing.ThinkingBudgetTokens, attempted.ThinkingBudgetTokens)
	case "speculative_decoding":
		return existing.SpeculativeDecoding == attempted.SpeculativeDecoding &&
			existing.SpeculativeDrafter == attempted.SpeculativeDrafter
	case "speculative_drafter":
		return existing.SpeculativeDrafter == attempted.SpeculativeDrafter
	case "lora_adapter":
		return existing.LoRAAdapter == attempted.LoRAAdapter
	case "moe_offload_enabled":
		return equalBoolPtr(existing.MoEOffloadEnabled, attempted.MoEOffloadEnabled)
	case "idle_ttl_seconds":
		return equalInt64Ptr(existing.IdleTTLSeconds, attempted.IdleTTLSeconds)
	case "additional_aliases":
		return equalStringSlices(existing.AdditionalAliases, attempted.AdditionalAliases)
	default:
		return false
	}
}

// StripUnsupportedFieldsForModel atomically removes unsupportedFields from the
// persisted preset for modelID under the shared store lock so subsequent loads
// do not re-send fields rejected by an older oMLX server.
func (s *ModelPresetStore) StripUnsupportedFieldsForModel(
	modelID string,
	unsupportedFields []string,
	caps ModelPresetCapabilities,
) (ModelPreset, bool, error) {
	return s.stripUnsupportedFieldsLocked(modelID, ModelPreset{}, false, 0, false, unsupportedFields, caps)
}

// StripUnsupportedFieldsForModelIfUnchanged atomically strips unsupportedFields
// from disk ONLY when the persisted entry under the store lock still matches
// the attempted preset revision (when hasExpectedSeq is true) and every
// unsupported field group still matches attempted. A late HTTP 422 from an
// older load therefore can never clobber a newer deferred preset written in
// the meantime.
func (s *ModelPresetStore) StripUnsupportedFieldsForModelIfUnchanged(
	modelID string,
	attempted ModelPreset,
	expectedSeq uint64,
	hasExpectedSeq bool,
	unsupportedFields []string,
	caps ModelPresetCapabilities,
) (ModelPreset, bool, error) {
	return s.stripUnsupportedFieldsLocked(modelID, attempted, true, expectedSeq, hasExpectedSeq, unsupportedFields, caps)
}

func (s *ModelPresetStore) stripUnsupportedFieldsLocked(
	modelID string,
	attempted ModelPreset,
	checkAttempted bool,
	expectedSeq uint64,
	hasExpectedSeq bool,
	unsupportedFields []string,
	caps ModelPresetCapabilities,
) (ModelPreset, bool, error) {
	id := strings.TrimSpace(modelID)
	if s == nil || !ValidModelID(id) || len(unsupportedFields) == 0 {
		return ModelPreset{}, false, nil
	}
	if caps.ReadOnly {
		return ModelPreset{}, false, ErrReadOnlyEngine
	}
	s = s.reconcileDirIdentity(true)
	s.mu.Lock()
	defer s.mu.Unlock()
	if hasExpectedSeq && s.keySeq[id] != expectedSeq {
		doc, err := s.readLocked()
		if err != nil {
			return ModelPreset{}, false, err
		}
		if existing, found := doc.Presets[id]; found {
			return cloneModelPreset(existing), false, nil
		}
		return ModelPreset{}, false, nil
	}
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, false, err
	}
	existing, found := doc.Presets[id]
	if !found {
		return ModelPreset{}, false, nil
	}
	if checkAttempted {
		if attempted.UpdatedAt != "" && existing.UpdatedAt != attempted.UpdatedAt {
			return cloneModelPreset(existing), false, nil
		}
		for _, field := range unsupportedFields {
			if !presetUnsupportedFieldMatchesAttempted(existing, attempted, field) {
				return cloneModelPreset(existing), false, nil
			}
		}
	}
	stripped := StripUnsupportedPresetFields(existing, nil, unsupportedFields)
	normalized, _, err := ClampAndValidateModelPreset(stripped, caps)
	if err != nil {
		return ModelPreset{}, false, err
	}
	if normalized.IsEmpty() {
		delete(doc.Presets, id)
	} else {
		normalized.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
		doc.Presets[id] = normalized
	}
	if err := s.writeLocked(doc); err != nil {
		return ModelPreset{}, false, err
	}
	s.bumpKeySeqLocked(id)
	return cloneModelPreset(normalized), !normalized.IsEmpty(), nil
}

func (s *ModelPresetStore) makePerKeyRollbackLocked(
	id string,
	prevVal ModelPreset,
	hadPrev bool,
) (func() (bool, error), func()) {
	_, rollback, finish := s.makePerKeyTxLocked(id, prevVal, hadPrev, ModelPresetCapabilities{})
	return rollback, finish
}

func (s *ModelPresetStore) makePerKeyTxLocked(
	id string,
	prevVal ModelPreset,
	hadPrev bool,
	caps ModelPresetCapabilities,
) (func(ModelPreset) (ModelPreset, error), func() (bool, error), func()) {
	tx := &activePresetRollbackTx{
		key: id,
	}
	s.registerRollbackTxLocked(tx)
	rolledBack := false
	update := func(next ModelPreset) (ModelPreset, error) {
		normalizedNext, _, valErr := ClampAndValidateModelPreset(next, caps)
		if valErr != nil {
			return ModelPreset{}, valErr
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if rolledBack || tx.closed || tx.evicted {
			return ModelPreset{}, ErrModelPresetRollbackExpired
		}
		if tx.globalBroken || tx.keyMutated {
			return ModelPreset{}, errors.New("model preset transaction was superseded before degraded preset persistence")
		}
		cur, readErr := s.readLocked()
		if readErr != nil {
			return ModelPreset{}, readErr
		}
		if normalizedNext.IsEmpty() {
			delete(cur.Presets, id)
		} else {
			normalizedNext.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
			cur.Presets[id] = normalizedNext
		}
		if writeErr := s.writeLocked(cur); writeErr != nil {
			return ModelPreset{}, writeErr
		}
		s.bumpKeySeqExceptLocked(id, tx)
		return cloneModelPreset(normalizedNext), nil
	}
	rollback := func() (bool, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if rolledBack {
			return false, nil
		}
		rolledBack = true
		defer s.closeRollbackTxLocked(tx)
		if tx.evicted {
			return false, ErrModelPresetRollbackExpired
		}
		if tx.globalBroken || tx.keyMutated {
			return true, nil
		}
		cur, readErr := s.readLocked()
		if readErr != nil {
			return false, readErr
		}
		if hadPrev {
			cur.Presets[id] = cloneModelPreset(prevVal)
		} else {
			delete(cur.Presets, id)
		}
		if writeErr := s.writeLocked(cur); writeErr != nil {
			return false, writeErr
		}
		s.bumpKeySeqLocked(id)
		return false, nil
	}
	finish := func() {
		s.mu.Lock()
		s.closeRollbackTxLocked(tx)
		s.mu.Unlock()
	}
	return update, rollback, finish
}

func (s *ModelPresetStore) setInternal(
	modelID string,
	preset ModelPreset,
	caps ModelPresetCapabilities,
	trackRollback bool,
) (ModelPreset, []string, func() (bool, error), func(), error) {
	noopRollback := func() (bool, error) { return false, nil }
	noopFinish := func() {}
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return ModelPreset{}, nil, noopRollback, noopFinish, errors.New("invalid local model identifier")
	}
	normalized, clamped, err := ClampAndValidateModelPreset(preset, caps)
	if err != nil {
		return ModelPreset{}, nil, noopRollback, noopFinish, err
	}
	if s == nil {
		return normalized, clamped, noopRollback, noopFinish, errors.New("model preset store is nil")
	}
	s = s.reconcileDirIdentity(true)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return ModelPreset{}, nil, noopRollback, noopFinish, err
	}
	prevVal, hadPrev := doc.Presets[id]
	if hadPrev {
		prevVal = cloneModelPreset(prevVal)
	}
	if normalized.IsEmpty() {
		delete(doc.Presets, id)
	} else {
		normalized.UpdatedAt = s.nowUTC().Format(time.RFC3339Nano)
		doc.Presets[id] = normalized
	}
	if err := s.writeLocked(doc); err != nil {
		return ModelPreset{}, nil, noopRollback, noopFinish, err
	}
	s.bumpKeySeqLocked(id)
	if !trackRollback {
		return cloneModelPreset(normalized), clamped, noopRollback, noopFinish, nil
	}
	rollback, finish := s.makePerKeyRollbackLocked(id, prevVal, hadPrev)
	return cloneModelPreset(normalized), clamped, rollback, finish, nil
}

// Delete removes one model preset (or all presets when modelID is empty) and
// reports whether anything was removed.
func (s *ModelPresetStore) Delete(modelID string) (bool, error) {
	clearedIDs, _, _, err := s.deleteInternal(modelID, false)
	return len(clearedIDs) > 0, err
}

// DeleteWithTx removes one model preset (or all presets when modelID is empty),
// returning the sorted removed model IDs, a superseded-aware rollback closure
// backed by an active conflict set (immune to unrelated keySeq pruning), and a
// finish callback to release active transaction tracking once the operation
// settles.
func (s *ModelPresetStore) DeleteWithTx(modelID string) ([]string, func() (superseded bool, err error), func(), error) {
	return s.deleteInternal(modelID, true)
}

func (s *ModelPresetStore) deleteInternal(modelID string, trackRollback bool) ([]string, func() (bool, error), func(), error) {
	noopRollback := func() (bool, error) { return false, nil }
	noopFinish := func() {}
	if s == nil {
		return nil, noopRollback, noopFinish, nil
	}
	id := strings.TrimSpace(modelID)
	s = s.reconcileDirIdentity(false)
	s.mu.Lock()
	defer s.mu.Unlock()
	doc, err := s.readLocked()
	if err != nil {
		return nil, noopRollback, noopFinish, err
	}
	if id == "" {
		if len(doc.Presets) == 0 {
			// Always notify active transactions and advance globalDeleteSeq so
			// an overlapping earlier rollback cannot resurrect cleared presets.
			s.notifyGlobalClearLocked()
			s.globalDeleteSeq++
			return nil, noopRollback, noopFinish, nil
		}
		captured := make(map[string]ModelPreset, len(doc.Presets))
		capturedKeys := make(map[string]struct{}, len(doc.Presets))
		clearedIDs := make([]string, 0, len(doc.Presets))
		for k, v := range doc.Presets {
			captured[k] = cloneModelPreset(v)
			capturedKeys[k] = struct{}{}
			clearedIDs = append(clearedIDs, k)
		}
		doc.Presets = map[string]ModelPreset{}
		if err := s.writeLocked(doc); err != nil {
			return nil, noopRollback, noopFinish, err
		}
		s.notifyGlobalClearLocked()
		s.globalDeleteSeq++
		s.seqCounter++
		slices.Sort(clearedIDs)
		if !trackRollback {
			return clearedIDs, noopRollback, noopFinish, nil
		}
		tx := &activePresetRollbackTx{
			isGlobal:     true,
			capturedKeys: capturedKeys,
		}
		s.registerRollbackTxLocked(tx)
		rolledBack := false
		rollback := func() (bool, error) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if rolledBack {
				return false, nil
			}
			rolledBack = true
			defer s.closeRollbackTxLocked(tx)
			if tx.evicted {
				return false, ErrModelPresetRollbackExpired
			}
			if tx.globalBroken {
				return true, nil
			}
			cur, readErr := s.readLocked()
			if readErr != nil {
				return false, readErr
			}
			changed := false
			supersededAny := false
			var restoredKeys []string
			for k, preset := range captured {
				if _, touched := tx.touchedKeys[k]; touched {
					supersededAny = true
					continue
				}
				cur.Presets[k] = cloneModelPreset(preset)
				restoredKeys = append(restoredKeys, k)
				changed = true
			}
			if !changed {
				return supersededAny, nil
			}
			if writeErr := s.writeLocked(cur); writeErr != nil {
				return supersededAny, writeErr
			}
			for _, k := range restoredKeys {
				s.notifyKeyMutatedLocked(k)
			}
			return supersededAny, nil
		}
		finish := func() {
			s.mu.Lock()
			s.closeRollbackTxLocked(tx)
			s.mu.Unlock()
		}
		return clearedIDs, rollback, finish, nil
	}

	prev, exists := doc.Presets[id]
	if !exists {
		// Advance the per-key sequence even on a no-op delete so a racing
		// earlier DELETE whose reload fails cannot resurrect this key.
		s.bumpKeySeqLocked(id)
		return nil, noopRollback, noopFinish, nil
	}
	prevCopy := cloneModelPreset(prev)
	delete(doc.Presets, id)
	if err := s.writeLocked(doc); err != nil {
		return nil, noopRollback, noopFinish, err
	}
	s.bumpKeySeqLocked(id)
	if !trackRollback {
		return []string{id}, noopRollback, noopFinish, nil
	}
	tx := &activePresetRollbackTx{
		key: id,
	}
	s.registerRollbackTxLocked(tx)
	rolledBack := false
	rollback := func() (bool, error) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if rolledBack {
			return false, nil
		}
		rolledBack = true
		defer s.closeRollbackTxLocked(tx)
		if tx.evicted {
			return false, ErrModelPresetRollbackExpired
		}
		if tx.globalBroken || tx.keyMutated {
			return true, nil
		}
		cur, readErr := s.readLocked()
		if readErr != nil {
			return false, readErr
		}
		cur.Presets[id] = cloneModelPreset(prevCopy)
		if writeErr := s.writeLocked(cur); writeErr != nil {
			return false, writeErr
		}
		s.bumpKeySeqLocked(id)
		return false, nil
	}
	finish := func() {
		s.mu.Lock()
		s.closeRollbackTxLocked(tx)
		s.mu.Unlock()
	}
	return []string{id}, rollback, finish, nil
}

// SnapshotAndClearWithTx removes one model preset (or all presets when modelID
// is empty), returning the removed model IDs, a rollback callback reporting
// whether any key was superseded, and a finish callback releasing active tx
// tracking.
func (s *ModelPresetStore) SnapshotAndClearWithTx(modelID string) (clearedIDs []string, restore func() (superseded bool, err error), finish func(), err error) {
	return s.DeleteWithTx(modelID)
}

// loadModelPresetsMapStrict reads the persisted presets file for stateDir and
// returns (nil, nil) only when the file does not exist; corrupt, symlinked, or
// oversized files return an explicit error instead of being silently ignored.
func loadModelPresetsMapStrict(stateDir string) (map[string]ModelPreset, error) {
	if strings.TrimSpace(stateDir) == "" {
		return nil, nil
	}
	doc, err := NewModelPresetStore(stateDir, nil).List()
	if err != nil {
		return nil, err
	}
	if len(doc.Presets) == 0 {
		return nil, nil
	}
	return doc.Presets, nil
}

// A served name can also be a different model's catalog ID. Only legacy
// specs without a catalog ID need the served name and Pi selector aliases.
func (spec DirectPiModelSpec) presetModelID() string {
	if id := strings.TrimSpace(spec.ModelID); id != "" {
		return id
	}
	return strings.TrimSpace(spec.Model)
}

func presetKeysForSpec(spec DirectPiModelSpec) []string {
	keys := []string{spec.presetModelID()}
	if strings.TrimSpace(spec.ModelID) == "" {
		keys = append(keys, NormalizeLocalPiModel(canonicalSpecPiModel(spec)))
	}
	return keys
}

func lookupPresetForSpec[T ModelPreset | *ModelPreset](presets map[string]T, spec DirectPiModelSpec) (T, bool) {
	for _, key := range presetKeysForSpec(spec) {
		if key == "" {
			continue
		}
		if preset, ok := presets[key]; ok {
			return preset, true
		}
	}
	var zero T
	return zero, false
}
