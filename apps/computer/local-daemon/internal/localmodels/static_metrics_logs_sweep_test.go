package localmodels

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestStaticLogCacheSingleEntryLRUAndIdleTTL(t *testing.T) {
	// Mutates package-level staticLogCache and staticLogCacheNow; do not run parallel.
	now := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
	prevNow := staticLogCacheNow
	staticLogCacheMu.Lock()
	staticLogCache = map[string]cachedRawLogEntry{}
	staticLogCacheNow = func() time.Time { return now }
	staticLogCacheMu.Unlock()
	t.Cleanup(func() {
		staticLogCacheMu.Lock()
		staticLogCache = map[string]cachedRawLogEntry{}
		staticLogCacheNow = prevNow
		staticLogCacheMu.Unlock()
	})

	dir := t.TempDir()
	sampleLine := "strata serve: prompt 120 tokens = 0 reused + 120 read in 20.0 ms (6000.0 tok/s), 40 generated in 400.0 ms (100.0 tok/s)\n"
	paths := make([]string, staticLogCacheMaxEntries+2)
	for i := range paths {
		p := filepath.Join(dir, fmt.Sprintf("engine-%03d.log", i))
		if err := os.WriteFile(p, []byte(sampleLine), 0600); err != nil {
			t.Fatalf("write log %d: %v", i, err)
		}
		paths[i] = p
	}

	// Fill cache to exact capacity (128 entries) with distinct timestamps.
	for i := 0; i < staticLogCacheMaxEntries; i++ {
		now = now.Add(time.Second)
		sessions := readCachedRawSessions("strata-engine", paths[i], parseStrataEngineRawSessions)
		if len(sessions) == 0 {
			t.Fatalf("expected parsed sessions for entry %d", i)
		}
	}
	staticLogCacheMu.Lock()
	initialLen := len(staticLogCache)
	staticLogCacheMu.Unlock()
	if initialLen != staticLogCacheMaxEntries {
		t.Fatalf("expected %d cached entries, got %d", staticLogCacheMaxEntries, initialLen)
	}

	// Touch entry 0 so entry 1 becomes the least-recently-used key.
	now = now.Add(time.Second)
	_ = readCachedRawSessions("strata-engine", paths[0], parseStrataEngineRawSessions)

	// Insert entry 128 -> must evict ONLY entry 1 (single-entry LRU, NEVER cliff-clear!).
	now = now.Add(time.Second)
	_ = readCachedRawSessions("strata-engine", paths[staticLogCacheMaxEntries], parseStrataEngineRawSessions)

	staticLogCacheMu.Lock()
	afterInsertLen := len(staticLogCache)
	_, hasZero := staticLogCache["strata-engine::"+paths[0]]
	_, hasOne := staticLogCache["strata-engine::"+paths[1]]
	_, hasNew := staticLogCache["strata-engine::"+paths[staticLogCacheMaxEntries]]
	staticLogCacheMu.Unlock()

	if afterInsertLen != staticLogCacheMaxEntries {
		t.Fatalf("single-entry LRU violated (cliff-cleared?): expected len=%d, got %d", staticLogCacheMaxEntries, afterInsertLen)
	}
	if !hasZero {
		t.Fatalf("expected recently touched entry 0 to survive LRU eviction")
	}
	if hasOne {
		t.Fatalf("expected least-recently-used entry 1 to be evicted")
	}
	if !hasNew {
		t.Fatalf("expected newly inserted entry to be present")
	}

	// Advance 11 minutes -> SweepStaticLogCacheIdle(10m) must evict all stale entries.
	now = now.Add(11 * time.Minute)
	// Touch entry 0 right before sweep so it remains fresh.
	_ = readCachedRawSessions("strata-engine", paths[0], parseStrataEngineRawSessions)
	evicted := SweepStaticLogCacheIdle(10 * time.Minute)
	if evicted != staticLogCacheMaxEntries-1 {
		t.Fatalf("expected %d idle entries evicted, got %d", staticLogCacheMaxEntries-1, evicted)
	}
	staticLogCacheMu.Lock()
	remaining := len(staticLogCache)
	staticLogCacheMu.Unlock()
	if remaining != 1 {
		t.Fatalf("expected 1 fresh entry remaining, got %d", remaining)
	}

	// Advance another 10 minutes -> final entry expires as well.
	now = now.Add(10 * time.Minute)
	if evicted := SweepStaticLogCacheIdle(0); evicted != 1 {
		t.Fatalf("expected final entry evicted with default 10m TTL, got %d", evicted)
	}
}
