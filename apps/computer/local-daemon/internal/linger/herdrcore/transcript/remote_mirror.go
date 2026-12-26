package transcript

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	remoteMirrorMaxChunkBytes int64 = 4 << 20 // 4 MiB bounded chunk per pull
	remoteMirrorThrottle            = 800 * time.Millisecond
	remoteMirrorMaxEntries          = 256
)

// RemoteChunk is one incremental slice fetched from a remote machine's
// transcript file.
type RemoteChunk struct {
	Agent      string
	SessionID  string
	RemotePath string
	Offset     int64
	TotalSize  int64
	Data       []byte
	Reset      bool
}

// RemoteMirrorSource fetches bounded incremental chunks from a remote machine
// without running shell-writable mutations on the remote host.
type RemoteMirrorSource interface {
	FetchRemoteChunk(ctx context.Context, machine string, term TerminalContext, fromOffset int64, maxBytes int64) (RemoteChunk, error)
}

type remoteMirrorEntry struct {
	agent       string
	sessionID   string
	remotePath  string
	localPath   string
	localOffset int64
	lastSyncAt  time.Time
}

// RemoteMirror mirrors remote machine transcripts incrementally into LingerX's
// private state directory using 4 MiB bounded chunks and 800ms throttling.
type RemoteMirror struct {
	mu         sync.Mutex
	stateDir   string
	source     RemoteMirrorSource
	now        func() time.Time
	throttle   time.Duration
	maxChunk   int64
	maxEntries int
	entries    map[string]*remoteMirrorEntry
}

// NewRemoteMirror constructs a bounded RemoteMirror.
func NewRemoteMirror(stateDir string, source RemoteMirrorSource, now func() time.Time) *RemoteMirror {
	if now == nil {
		now = time.Now
	}
	return &RemoteMirror{
		stateDir:   filepath.Clean(stateDir),
		source:     source,
		now:        now,
		throttle:   remoteMirrorThrottle,
		maxChunk:   remoteMirrorMaxChunkBytes,
		maxEntries: remoteMirrorMaxEntries,
		entries:    make(map[string]*remoteMirrorEntry),
	}
}

// Sync refreshes (at most once per 800ms) the local mirror file for a remote
// terminal address (`machine/tN`) and returns its local SessionRef.
func (m *RemoteMirror) Sync(ctx context.Context, term TerminalContext) (*SessionRef, error) {
	if m == nil || m.source == nil || m.stateDir == "" {
		return nil, nil
	}
	machine, localAddr, ok := strings.Cut(term.Address, "/")
	if !ok || strings.TrimSpace(machine) == "" || strings.TrimSpace(localAddr) == "" {
		return nil, nil
	}
	key := term.Address
	now := m.now()

	m.mu.Lock()
	existing := m.entries[key]
	if existing != nil && now.Sub(existing.lastSyncAt) < m.throttle && existing.localPath != "" {
		ref := m.refFromEntry(machine, existing)
		m.mu.Unlock()
		return ref, nil
	}
	var fromOffset int64
	var fromPath string
	if existing != nil {
		fromOffset = existing.localOffset
		fromPath = existing.remotePath
	}
	m.mu.Unlock()

	chunk, err := m.source.FetchRemoteChunk(ctx, machine, term, fromOffset, m.maxChunk)
	// A different, longer session can satisfy the old offset. Its suffix
	// cannot be used as the beginning of a new mirror.
	if err == nil && chunk.Offset > 0 && fromPath != "" && chunk.RemotePath != "" && chunk.RemotePath != fromPath {
		chunk, err = m.source.FetchRemoteChunk(ctx, machine, term, 0, m.maxChunk)
	}
	if err != nil {
		// Return cached mirror on transient remote error when available.
		m.mu.Lock()
		if cur := m.entries[key]; cur != nil && cur.localPath != "" {
			ref := m.refFromEntry(machine, cur)
			m.mu.Unlock()
			return ref, nil
		}
		m.mu.Unlock()
		return nil, err
	}
	if chunk.Agent == "" || (len(chunk.Data) == 0 && existing == nil && chunk.TotalSize == 0) {
		return nil, nil
	}
	if int64(len(chunk.Data)) > m.maxChunk {
		chunk.Data = chunk.Data[:m.maxChunk]
	}

	mirrorRoot := m.mirrorRoot()
	if err := os.MkdirAll(mirrorRoot, 0700); err != nil {
		return nil, err
	}
	sum := sha256.Sum256([]byte(machine + "\x00" + term.Address + "\x00" + chunk.RemotePath))
	fileName := hex.EncodeToString(sum[:])[:24] + ".jsonl"
	localPath := filepath.Join(mirrorRoot, fileName)

	m.mu.Lock()
	defer m.mu.Unlock()
	entry := m.entries[key]
	// Another reader may have advanced or replaced the mirror during I/O.
	if entry != existing || (entry != nil && (entry.localOffset != fromOffset || entry.remotePath != fromPath)) {
		return m.refFromEntry(machine, entry), nil
	}
	sessionSwitched := entry != nil && chunk.RemotePath != "" && entry.remotePath != "" && entry.remotePath != chunk.RemotePath
	needReset := entry == nil || chunk.Reset || sessionSwitched || chunk.Offset == 0 || (chunk.TotalSize > 0 && chunk.TotalSize < entry.localOffset)

	if needReset {
		if err := WriteFileAtomic(localPath, chunk.Data); err != nil {
			return nil, err
		}
		oldLocalPath := ""
		if entry == nil {
			m.evictOneLRULocked()
			entry = &remoteMirrorEntry{}
			m.entries[key] = entry
		} else if entry.localPath != "" && filepath.Clean(entry.localPath) != filepath.Clean(localPath) {
			oldLocalPath = entry.localPath
		}
		entry.agent = normalizeAgentName(chunk.Agent)
		if entry.agent == "" {
			entry.agent = chunk.Agent
		}
		entry.sessionID = chunk.SessionID
		entry.remotePath = chunk.RemotePath
		entry.localPath = localPath
		entry.localOffset = int64(len(chunk.Data))
		entry.lastSyncAt = now
		if oldLocalPath != "" {
			m.removeMirrorFileLocked(oldLocalPath)
		}
		return m.refFromEntry(machine, entry), nil
	}

	if len(chunk.Data) > 0 {
		// Read existing mirror via safe root, append chunk atomically (0600).
		prev, _, readErr := ReadRegularBounded(mirrorRoot, fileName, 64<<20)
		if readErr != nil {
			return nil, readErr
		}
		combined := make([]byte, len(prev)+len(chunk.Data))
		copy(combined, prev)
		copy(combined[len(prev):], chunk.Data)
		if err := WriteFileAtomic(localPath, combined); err != nil {
			return nil, err
		}
		entry.localOffset = int64(len(combined))
	}
	if chunk.SessionID != "" {
		entry.sessionID = chunk.SessionID
	}
	if chunk.Agent != "" {
		if normalized := normalizeAgentName(chunk.Agent); normalized != "" {
			entry.agent = normalized
		}
	}
	entry.lastSyncAt = now
	return m.refFromEntry(machine, entry), nil
}

// Prune evicts remote mirror entries for addresses no longer live and removes
// their backing local mirror files.
func (m *RemoteMirror) Prune(liveAddresses map[string]struct{}) {
	if m == nil {
		return
	}
	m.mu.Lock()
	for addr, entry := range m.entries {
		if _, alive := liveAddresses[addr]; !alive {
			delete(m.entries, addr)
			if entry != nil {
				m.removeMirrorFileLocked(entry.localPath)
			}
		}
	}
	m.mu.Unlock()
}

// LivePaths returns a snapshot of all active local mirror file paths.
func (m *RemoteMirror) LivePaths() []string {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.entries))
	for _, entry := range m.entries {
		if entry != nil && entry.localPath != "" {
			out = append(out, filepath.Clean(entry.localPath))
		}
	}
	return out
}

func (m *RemoteMirror) mirrorRoot() string {
	return filepath.Join(m.stateDir, "remote-mirror")
}

func (m *RemoteMirror) removeMirrorFileLocked(localPath string) {
	if localPath == "" || m.stateDir == "" {
		return
	}
	cleanRoot := filepath.Clean(m.mirrorRoot())
	cleanPath := filepath.Clean(localPath)
	rel, err := filepath.Rel(cleanRoot, cleanPath)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return
	}
	for _, entry := range m.entries {
		if entry != nil && entry.localPath != "" && filepath.Clean(entry.localPath) == cleanPath {
			return
		}
	}
	root, err := os.OpenRoot(cleanRoot)
	if err != nil {
		return
	}
	defer root.Close()
	_ = root.Remove(rel)
}

func (m *RemoteMirror) refFromEntry(machine string, entry *remoteMirrorEntry) *SessionRef {
	if entry == nil || entry.localPath == "" {
		return nil
	}
	return &SessionRef{
		Agent:     entry.agent,
		SessionID: entry.sessionID,
		RootDir:   filepath.Dir(entry.localPath),
		RelPath:   filepath.Base(entry.localPath),
		FullPath:  entry.localPath,
		Remote:    true,
		Machine:   machine,
	}
}

func (m *RemoteMirror) evictOneLRULocked() {
	if len(m.entries) < m.maxEntries {
		return
	}
	var oldestKey string
	var oldestTime time.Time
	first := true
	for k, e := range m.entries {
		if first || e.lastSyncAt.Before(oldestTime) {
			oldestKey = k
			oldestTime = e.lastSyncAt
			first = false
		}
	}
	if !first {
		evicted := m.entries[oldestKey]
		delete(m.entries, oldestKey)
		if evicted != nil {
			m.removeMirrorFileLocked(evicted.localPath)
		}
	}
}
