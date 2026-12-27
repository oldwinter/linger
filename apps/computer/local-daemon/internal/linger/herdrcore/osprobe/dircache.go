package osprobe

import (
	"context"
	"hash/fnv"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

const (
	defaultDirCacheMaxEntries = 512
	defaultDirCacheIdleTTL    = 5 * time.Minute
	quietDirAgeThreshold      = 48 * time.Hour
	quietDirRecheckInterval   = 30 * time.Second
	quietDirRecheckSpan       = 15 * time.Second
)

var dateDirSuffixRe = regexp.MustCompile(`(?:^|[\\/])(\d{4})[\\/](\d{2})[\\/](\d{2})$`)

// DirCacheOptions tunes DirCache clock, capacity, and scanner hooks.
type DirCacheOptions struct {
	Now        func() time.Time
	MaxEntries int
	ReadDir    func(ctx context.Context, dir string) ([]DirEntry, error)
	StatDir    func(dir string) (os.FileInfo, error)
}

type dirCacheEntry struct {
	entries     []DirEntry
	dirModTime  time.Time
	nextCheckAt time.Time
	lastAccess  time.Time
	quiet       bool
}

// DirCache caches directory listings with mtime validation and staggered
// 30-45s re-scans for quiet date directories older than 48h. Cache eviction
// uses live-set pruning and single-entry LRU eviction (never cliff-clearing).
type DirCache struct {
	mu         sync.Mutex
	now        func() time.Time
	maxEntries int
	readDir    func(ctx context.Context, dir string) ([]DirEntry, error)
	statDir    func(dir string) (os.FileInfo, error)
	entries    map[string]*dirCacheEntry
}

// NewDirCache constructs a DirCache with bounded LRU capacity.
func NewDirCache(opts DirCacheOptions) *DirCache {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	maxEntries := opts.MaxEntries
	if maxEntries <= 0 {
		maxEntries = defaultDirCacheMaxEntries
	}
	readFn := opts.ReadDir
	if readFn == nil {
		readFn = ReadDirStats
	}
	statFn := opts.StatDir
	if statFn == nil {
		statFn = os.Lstat
	}
	return &DirCache{
		now:        nowFn,
		maxEntries: maxEntries,
		readDir:    readFn,
		statDir:    statFn,
		entries:    make(map[string]*dirCacheEntry),
	}
}

// List returns cached or refreshed DirEntry items for dir. Quiet directories
// older than 48h are staggered for 30-45s before re-checking; active
// directories perform a cheap Lstat and skip re-reading when mtime is unchanged.
func (c *DirCache) List(ctx context.Context, dir string) ([]DirEntry, error) {
	cleanDir := filepath.Clean(dir)
	now := c.now()

	c.mu.Lock()
	cached := c.entries[cleanDir]
	if cached != nil {
		cached.lastAccess = now
		if cached.quiet && now.Before(cached.nextCheckAt) {
			out := cloneDirEntries(cached.entries)
			c.mu.Unlock()
			return out, nil
		}
	}
	c.mu.Unlock()

	info, err := c.statDir(cleanDir)
	if err != nil {
		c.Remove(cleanDir)
		return nil, err
	}
	dirMtime := info.ModTime()
	quiet := isQuietDateDirectory(cleanDir, dirMtime, now)

	c.mu.Lock()
	cached = c.entries[cleanDir]
	if cached != nil && cached.dirModTime.Equal(dirMtime) {
		cached.lastAccess = now
		cached.quiet = quiet
		if quiet {
			cached.nextCheckAt = now.Add(quietRecheckDelay(cleanDir))
		}
		out := cloneDirEntries(cached.entries)
		c.mu.Unlock()
		return out, nil
	}
	c.mu.Unlock()

	fresh, err := c.readDir(ctx, cleanDir)
	if err != nil {
		return nil, err
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[cleanDir]; !exists {
		c.evictOneLRULocked()
	}
	entry := &dirCacheEntry{
		entries:    cloneDirEntries(fresh),
		dirModTime: dirMtime,
		lastAccess: now,
		quiet:      quiet,
	}
	if quiet {
		entry.nextCheckAt = now.Add(quietRecheckDelay(cleanDir))
	}
	c.entries[cleanDir] = entry
	return cloneDirEntries(fresh), nil
}

// Prune removes cached directories not present in liveDirs.
func (c *DirCache) Prune(liveDirs map[string]struct{}) {
	if c == nil {
		return
	}
	c.mu.Lock()
	for dir := range c.entries {
		if _, alive := liveDirs[dir]; !alive {
			delete(c.entries, dir)
		}
	}
	c.mu.Unlock()
}

// Remove evicts one directory from the cache.
func (c *DirCache) Remove(dir string) {
	if c == nil || dir == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, filepath.Clean(dir))
	c.mu.Unlock()
}

// Len returns the number of cached directories.
func (c *DirCache) Len() int {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// SweepIdle evicts cached directory snapshots that have been idle for at least
// maxIdle (defaulting to 5 minutes) and returns the count removed.
func (c *DirCache) SweepIdle(maxIdle time.Duration) int {
	if c == nil {
		return 0
	}
	if maxIdle <= 0 {
		maxIdle = defaultDirCacheIdleTTL
	}
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()
	evicted := 0
	for dir, entry := range c.entries {
		if entry == nil || now.Sub(entry.lastAccess) >= maxIdle {
			delete(c.entries, dir)
			evicted++
		}
	}
	return evicted
}

func (c *DirCache) evictOneLRULocked() {
	if len(c.entries) < c.maxEntries {
		return
	}
	var oldestKey string
	var oldestTime time.Time
	first := true
	for key, entry := range c.entries {
		if first || entry.lastAccess.Before(oldestTime) {
			oldestKey = key
			oldestTime = entry.lastAccess
			first = false
		}
	}
	if !first {
		delete(c.entries, oldestKey)
	}
}

func isQuietDateDirectory(dir string, mtime time.Time, now time.Time) bool {
	if now.Sub(mtime) >= quietDirAgeThreshold {
		return true
	}
	if match := dateDirSuffixRe.FindStringSubmatch(filepath.ToSlash(dir)); len(match) == 4 {
		parsed, err := time.Parse("2006-01-02", match[1]+"-"+match[2]+"-"+match[3])
		if err == nil && now.Sub(parsed) >= quietDirAgeThreshold {
			return true
		}
	}
	return false
}

// quietRecheckDelay deterministically spreads re-checks across 30..45s so
// large date directory trees never thundering-herd on the same tick.
func quietRecheckDelay(dir string) time.Duration {
	h := fnv.New32a()
	_, _ = h.Write([]byte(dir))
	jitter := time.Duration(h.Sum32()%uint32(quietDirRecheckSpan/time.Millisecond+1)) * time.Millisecond
	return quietDirRecheckInterval + jitter
}

func cloneDirEntries(src []DirEntry) []DirEntry {
	if len(src) == 0 {
		return nil
	}
	dst := make([]DirEntry, len(src))
	copy(dst, src)
	return dst
}
