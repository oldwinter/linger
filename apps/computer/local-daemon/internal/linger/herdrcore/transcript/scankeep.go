package transcript

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	checkpointHashWindowBytes = 4096 // 4 KiB head + 4 KiB tail SHA-256 verification
	defaultScanKeepMaxEntries = 512
	defaultPersistMinInterval = 2 * time.Second
	defaultScanKeepIdleTTL    = 5 * time.Minute
)

// FileCheckpoint stores durable SHA-256 incremental scan progress for one
// transcript file under $XDG_STATE_HOME/linger/herdr-core/scankeep.json.
type FileCheckpoint struct {
	Path          string            `json:"path"`
	Agent         string            `json:"agent"`
	SessionID     string            `json:"session_id,omitempty"`
	Size          int64             `json:"size"`
	Inode         uint64            `json:"inode,omitempty"`
	ModTimeNS     int64             `json:"mtime_ns"`
	HeadSHA256    string            `json:"head_sha256"`
	TailSHA256    string            `json:"tail_sha256"`
	ParsedOffset  int64             `json:"parsed_offset"`
	LineNum       int               `json:"line_num,omitempty"`
	LastAccessNS  int64             `json:"last_access_ns"`
	Todos         []TodoItem        `json:"todos,omitempty"`
	Queued        []QueuedMessage   `json:"queued,omitempty"`
	Settings      *SessionSettings  `json:"settings,omitempty"`
	Subagents     []PendingSubagent `json:"subagents,omitempty"`
	HasAskUser    bool              `json:"has_ask_user,omitempty"`
	AskUserPrompt string            `json:"ask_user_prompt,omitempty"`
	HasActiveGoal bool              `json:"has_active_goal,omitempty"`

	// In-memory last access timestamp and cached parsed items for fast
	// incremental steady-state reads.
	lastAccess    time.Time
	pendingAskID  string
	openLineBytes int64 // consumed bytes of the EOF row still awaiting its LF
	items         []Item
}

// ScanPlan describes the minimal byte range to read for a file after
// stat-before-read and 4 KiB head+tail SHA-256 verification.
type ScanPlan struct {
	ReadFrom    int64
	FileSize    int64
	Unchanged   bool
	Reset       bool
	Inode       uint64
	ModTimeNS   int64
	HeadSHA256  string
	TailSHA256  string
	PriorState  *FileCheckpoint
	BytesHashed int64
}

// ScanKeepOptions configures checkpoint persistence and LRU capacity.
type ScanKeepOptions struct {
	StateDir           string
	MaxEntries         int
	PersistMinInterval time.Duration
	Now                func() time.Time
}

// ScanKeep maintains incremental SHA-256 verified file scan checkpoints with
// single-entry LRU eviction and live-set pruning (never cliff-clearing).
type ScanKeep struct {
	mu                 sync.Mutex
	checkpointPath     string
	maxEntries         int
	persistMinInterval time.Duration
	now                func() time.Time
	lastPersist        time.Time
	dirty              bool
	entries            map[string]*FileCheckpoint
}

type persistedScanKeep struct {
	Version int                        `json:"version"`
	Entries map[string]*FileCheckpoint `json:"entries"`
}

// NewScanKeep loads any existing atomic checkpoint file from opts.StateDir.
func NewScanKeep(opts ScanKeepOptions) *ScanKeep {
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = defaultScanKeepMaxEntries
	}
	minInterval := opts.PersistMinInterval
	if minInterval <= 0 {
		minInterval = defaultPersistMinInterval
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	sk := &ScanKeep{
		maxEntries:         maxEntries,
		persistMinInterval: minInterval,
		now:                nowFn,
		entries:            make(map[string]*FileCheckpoint),
	}
	if opts.StateDir != "" {
		sk.checkpointPath = filepath.Join(filepath.Clean(opts.StateDir), "scankeep.json")
		sk.loadFromDisk()
	}
	return sk
}

// Plan validates f (already opened safely via OpenRegularUnderRoot) against
// any cached checkpoint using stat-before-read and 4 KiB head+tail SHA-256
// verification. Steady-state unchanged files read 0 bytes; monotonically grown
// files read only [prior.ParsedOffset, info.Size()).
func (sk *ScanKeep) Plan(path string, f *os.File, info os.FileInfo) (ScanPlan, error) {
	cleanPath := filepath.Clean(path)
	size := info.Size()
	mtimeNS := info.ModTime().UnixNano()
	inode := fileInode(info)
	now := sk.now()
	nowNS := now.UnixNano()

	sk.mu.Lock()
	existing := sk.entries[cleanPath]
	if existing != nil {
		existing.LastAccessNS = nowNS
		existing.lastAccess = now
		if existing.Size == size && existing.ModTimeNS == mtimeNS &&
			(existing.Inode == 0 || inode == 0 || existing.Inode == inode) &&
			existing.ParsedOffset <= size && existing.items != nil {
			cloned := cloneCheckpoint(existing)
			sk.mu.Unlock()
			return ScanPlan{
				ReadFrom:   size,
				FileSize:   size,
				Unchanged:  true,
				Inode:      inode,
				ModTimeNS:  mtimeNS,
				HeadSHA256: existing.HeadSHA256,
				TailSHA256: existing.TailSHA256,
				PriorState: cloned,
			}, nil
		}
	}
	var priorCopy *FileCheckpoint
	if existing != nil {
		priorCopy = cloneCheckpoint(existing)
	}
	sk.mu.Unlock()

	headHash, tailHash, hashedBytes, err := computeHeadTailSHA256(f, size)
	if err != nil {
		return ScanPlan{}, err
	}

	if priorCopy != nil && priorCopy.items != nil {
		sameInode := priorCopy.Inode == 0 || inode == 0 || priorCopy.Inode == inode
		// Exact match even if mtime drifted (e.g. backup/copy touch).
		if sameInode && priorCopy.Size == size && priorCopy.HeadSHA256 == headHash && priorCopy.TailSHA256 == tailHash && priorCopy.ParsedOffset <= size {
			sk.mu.Lock()
			if cur := sk.entries[cleanPath]; cur != nil {
				cur.ModTimeNS = mtimeNS
				cur.LastAccessNS = nowNS
				cur.lastAccess = now
			}
			sk.mu.Unlock()
			return ScanPlan{
				ReadFrom:    size,
				FileSize:    size,
				Unchanged:   true,
				Inode:       inode,
				ModTimeNS:   mtimeNS,
				HeadSHA256:  headHash,
				TailSHA256:  tailHash,
				PriorState:  priorCopy,
				BytesHashed: hashedBytes,
			}, nil
		}
		// Monotonic append: verify inode, non-shrinking size, 4 KiB head hash,
		// and previous tail hash at the prior EOF offset before reusing prior state!
		if sameInode && size > priorCopy.Size && priorCopy.ParsedOffset > 0 && priorCopy.ParsedOffset <= size {
			headMatches := priorCopy.Size < checkpointHashWindowBytes || priorCopy.HeadSHA256 == headHash
			if !headMatches {
				// File header was rewritten -> force full rescan.
				return ScanPlan{
					ReadFrom:    0,
					FileSize:    size,
					Reset:       true,
					Inode:       inode,
					ModTimeNS:   mtimeNS,
					HeadSHA256:  headHash,
					TailSHA256:  tailHash,
					BytesHashed: hashedBytes,
				}, nil
			}
			oldTailHash, tailErr := hashSliceSHA256(f, max(int64(0), priorCopy.Size-checkpointHashWindowBytes), priorCopy.Size)
			if tailErr == nil && oldTailHash == priorCopy.TailSHA256 {
				// Verified append-only growth! Read strictly grown bytes only.
				return ScanPlan{
					ReadFrom:    priorCopy.ParsedOffset,
					FileSize:    size,
					Reset:       false,
					Inode:       inode,
					ModTimeNS:   mtimeNS,
					HeadSHA256:  headHash,
					TailSHA256:  tailHash,
					PriorState:  priorCopy,
					BytesHashed: hashedBytes,
				}, nil
			}
		}
		// Truncation, rotation, or rewrite detected.
		return ScanPlan{
			ReadFrom:    0,
			FileSize:    size,
			Reset:       true,
			Inode:       inode,
			ModTimeNS:   mtimeNS,
			HeadSHA256:  headHash,
			TailSHA256:  tailHash,
			BytesHashed: hashedBytes,
		}, nil
	}

	return ScanPlan{
		ReadFrom:    0,
		FileSize:    size,
		Reset:       priorCopy != nil,
		Inode:       inode,
		ModTimeNS:   mtimeNS,
		HeadSHA256:  headHash,
		TailSHA256:  tailHash,
		BytesHashed: hashedBytes,
	}, nil
}

// Save updates the in-memory checkpoint (using single-entry LRU eviction when
// full — NEVER cliff-clearing) and atomically persists checkpoints to disk.
func (sk *ScanKeep) Save(cp *FileCheckpoint, forcePersist bool) {
	if sk == nil || cp == nil || cp.Path == "" {
		return
	}
	cleanPath := filepath.Clean(cp.Path)
	now := sk.now()
	cp.Path = cleanPath
	cp.LastAccessNS = now.UnixNano()
	cp.lastAccess = now

	var snapshot []byte
	shouldWrite := false

	sk.mu.Lock()
	if _, exists := sk.entries[cleanPath]; !exists {
		sk.evictOneLRULocked()
	}
	sk.entries[cleanPath] = cloneCheckpoint(cp)
	sk.dirty = true

	if sk.checkpointPath != "" && (forcePersist || sk.lastPersist.IsZero() || now.Sub(sk.lastPersist) >= sk.persistMinInterval) {
		if encoded, err := sk.marshalLocked(); err == nil {
			snapshot = encoded
			sk.lastPersist = now
			sk.dirty = false
			shouldWrite = true
		}
	}
	sk.mu.Unlock()

	if shouldWrite {
		_ = WriteFileAtomic(sk.checkpointPath, snapshot)
	}
}

// Flush forces an atomic checkpoint write when dirty.
func (sk *ScanKeep) Flush() error {
	if sk == nil || sk.checkpointPath == "" {
		return nil
	}
	sk.mu.Lock()
	if !sk.dirty {
		sk.mu.Unlock()
		return nil
	}
	encoded, err := sk.marshalLocked()
	if err != nil {
		sk.mu.Unlock()
		return err
	}
	sk.lastPersist = sk.now()
	sk.dirty = false
	sk.mu.Unlock()
	return WriteFileAtomic(sk.checkpointPath, encoded)
}

// Prune removes checkpoints whose paths are no longer in livePaths.
func (sk *ScanKeep) Prune(livePaths map[string]struct{}) {
	if sk == nil {
		return
	}
	sk.mu.Lock()
	for p := range sk.entries {
		if _, alive := livePaths[p]; !alive {
			delete(sk.entries, p)
			sk.dirty = true
		}
	}
	sk.mu.Unlock()
}

// Len returns the number of cached checkpoints.
func (sk *ScanKeep) Len() int {
	if sk == nil {
		return 0
	}
	sk.mu.Lock()
	defer sk.mu.Unlock()
	return len(sk.entries)
}

// SweepIdle releases in-memory parsed items for checkpoints idle for at least
// maxIdle (defaulting to 5 minutes) while preserving durable offset, size, and
// hash metadata (Invariant I4).
func (sk *ScanKeep) SweepIdle(maxIdle time.Duration) int {
	if sk == nil {
		return 0
	}
	return sk.sweepIdleAt(sk.now(), maxIdle)
}

func (sk *ScanKeep) sweepIdleAt(now time.Time, maxIdle time.Duration) int {
	if sk == nil {
		return 0
	}
	if maxIdle <= 0 {
		maxIdle = defaultScanKeepIdleTTL
	}
	sk.mu.Lock()
	defer sk.mu.Unlock()
	evicted := 0
	for _, entry := range sk.entries {
		if entry == nil || entry.items == nil {
			continue
		}
		last := entry.lastAccess
		if last.IsZero() && entry.LastAccessNS > 0 {
			last = time.Unix(0, entry.LastAccessNS)
		}
		if last.IsZero() || now.Sub(last) >= maxIdle {
			entry.items = nil
			evicted++
		}
	}
	return evicted
}

// CachedItemsCount returns the total number of parsed items currently retained
// in memory across all checkpoints.
func (sk *ScanKeep) CachedItemsCount() int {
	if sk == nil {
		return 0
	}
	sk.mu.Lock()
	defer sk.mu.Unlock()
	total := 0
	for _, entry := range sk.entries {
		if entry != nil {
			total += len(entry.items)
		}
	}
	return total
}

func (sk *ScanKeep) liveSubagentPaths(parentPaths map[string]struct{}) []string {
	if sk == nil || len(parentPaths) == 0 {
		return nil
	}
	sk.mu.Lock()
	defer sk.mu.Unlock()
	var extra []string
	for p := range parentPaths {
		entry := sk.entries[filepath.Clean(p)]
		if entry == nil {
			continue
		}
		for _, sa := range entry.Subagents {
			if sa.TranscriptPath != "" {
				extra = append(extra, filepath.Clean(sa.TranscriptPath))
			}
		}
	}
	return extra
}

// evictOneLRULocked removes ONLY the single least-recently-used entry.
// Strict Invariant I4: NEVER cliff-clear the checkpoint cache.
func (sk *ScanKeep) evictOneLRULocked() {
	if len(sk.entries) < sk.maxEntries {
		return
	}
	var oldestKey string
	var oldestAccess int64
	first := true
	for key, entry := range sk.entries {
		if first || entry.LastAccessNS < oldestAccess {
			oldestKey = key
			oldestAccess = entry.LastAccessNS
			first = false
		}
	}
	if !first {
		delete(sk.entries, oldestKey)
	}
}

func (sk *ScanKeep) marshalLocked() ([]byte, error) {
	persisted := persistedScanKeep{
		Version: 1,
		Entries: make(map[string]*FileCheckpoint, len(sk.entries)),
	}
	for k, v := range sk.entries {
		cp := *v
		cp.items = nil // Items are reconstructed/cached in memory; metadata persists.
		persisted.Entries[k] = &cp
	}
	return json.Marshal(persisted)
}

func (sk *ScanKeep) loadFromDisk() {
	if sk.checkpointPath == "" {
		return
	}
	data, _, err := ReadRegularBounded(filepath.Dir(sk.checkpointPath), filepath.Base(sk.checkpointPath), 16<<20)
	if err != nil {
		return
	}
	var persisted persistedScanKeep
	if json.Unmarshal(data, &persisted) != nil || persisted.Version != 1 {
		return
	}
	for k, v := range persisted.Entries {
		if v == nil || k == "" {
			continue
		}
		if len(sk.entries) >= sk.maxEntries {
			break
		}
		if v.LastAccessNS > 0 {
			v.lastAccess = time.Unix(0, v.LastAccessNS)
		}
		sk.entries[filepath.Clean(k)] = v
	}
}

func computeHeadTailSHA256(f *os.File, size int64) (headHex, tailHex string, readBytes int64, err error) {
	if size <= 0 {
		empty := sha256.Sum256(nil)
		h := hex.EncodeToString(empty[:])
		return h, h, 0, nil
	}
	headLen := min(size, int64(checkpointHashWindowBytes))
	headBuf := make([]byte, headLen)
	n, err := f.ReadAt(headBuf, 0)
	if err != nil && n < int(headLen) {
		return "", "", int64(n), err
	}
	readBytes += int64(n)
	headSum := sha256.Sum256(headBuf[:n])
	headHex = hex.EncodeToString(headSum[:])

	if size <= checkpointHashWindowBytes {
		return headHex, headHex, readBytes, nil
	}
	tailStart := size - checkpointHashWindowBytes
	tailBuf := make([]byte, checkpointHashWindowBytes)
	m, err := f.ReadAt(tailBuf, tailStart)
	if err != nil && m < checkpointHashWindowBytes {
		return "", "", readBytes + int64(m), err
	}
	readBytes += int64(m)
	tailSum := sha256.Sum256(tailBuf[:m])
	return headHex, hex.EncodeToString(tailSum[:]), readBytes, nil
}

func hashSliceSHA256(f *os.File, start, end int64) (string, error) {
	if end <= start {
		empty := sha256.Sum256(nil)
		return hex.EncodeToString(empty[:]), nil
	}
	buf := make([]byte, end-start)
	n, err := f.ReadAt(buf, start)
	if err != nil && n < len(buf) {
		return "", err
	}
	sum := sha256.Sum256(buf[:n])
	return hex.EncodeToString(sum[:]), nil
}

func cloneCheckpoint(src *FileCheckpoint) *FileCheckpoint {
	if src == nil {
		return nil
	}
	cp := *src
	if len(src.Todos) > 0 {
		cp.Todos = append([]TodoItem(nil), src.Todos...)
	}
	if len(src.Queued) > 0 {
		cp.Queued = append([]QueuedMessage(nil), src.Queued...)
	}
	if src.Settings != nil {
		s := *src.Settings
		cp.Settings = &s
	}
	if len(src.Subagents) > 0 {
		cp.Subagents = append([]PendingSubagent(nil), src.Subagents...)
	}
	if len(src.items) > 0 {
		cp.items = make([]Item, len(src.items))
		copy(cp.items, src.items)
	}
	return &cp
}
