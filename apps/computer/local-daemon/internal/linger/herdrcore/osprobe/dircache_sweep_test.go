package osprobe

import (
	"context"
	"sync"
	"testing"
	"time"
)

func TestDirCacheSweepIdleEvictsStaleAndKeepsFresh(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	cache := NewDirCache(DirCacheOptions{Now: clock})
	dirStale := t.TempDir()
	dirFresh := t.TempDir()

	if _, err := cache.List(context.Background(), dirStale); err != nil {
		t.Fatalf("list dirStale: %v", err)
	}
	advance(4 * time.Minute)
	if _, err := cache.List(context.Background(), dirFresh); err != nil {
		t.Fatalf("list dirFresh: %v", err)
	}
	if cache.Len() != 2 {
		t.Fatalf("expected 2 cached dirs, got %d", cache.Len())
	}

	// Advance 2m -> dirStale is 6m idle (>=5m), dirFresh is 2m idle (<5m).
	advance(2 * time.Minute)
	evicted := cache.SweepIdle(0)
	if evicted != 1 {
		t.Fatalf("expected 1 stale dir evicted, got %d", evicted)
	}
	if cache.Len() != 1 {
		t.Fatalf("expected 1 fresh dir remaining, got %d", cache.Len())
	}

	// Advance 5m -> dirFresh is now 7m idle (>=5m).
	advance(5 * time.Minute)
	evicted = cache.SweepIdle(5 * time.Minute)
	if evicted != 1 {
		t.Fatalf("expected 1 remaining dir evicted, got %d", evicted)
	}
	if cache.Len() != 0 {
		t.Fatalf("expected empty cache, got %d", cache.Len())
	}

	// Nil receiver safety.
	var nilCache *DirCache
	if got := nilCache.SweepIdle(time.Minute); got != 0 {
		t.Fatalf("expected nil DirCache SweepIdle to return 0, got %d", got)
	}
}
