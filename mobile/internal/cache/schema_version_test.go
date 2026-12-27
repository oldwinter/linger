package cache

import (
	"context"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
)

var schemaMigrationInsertRe = regexp.MustCompile(`INSERT\s+OR\s+IGNORE\s+INTO\s+schema_migrations\s*\(\s*version\s*,\s*applied_at\s*\)\s*VALUES\s*\(\s*(\d+)\s*,`)

func TestLatestCacheSchemaVersionMatchesMigrations(t *testing.T) {
	t.Parallel()

	// 1. Static source check: every schema_migrations INSERT version in store.go
	// must be <= latestCacheSchemaVersion and the highest must equal it.
	raw, err := os.ReadFile("store.go")
	if err != nil {
		t.Fatalf("read store.go: %v", err)
	}
	matches := schemaMigrationInsertRe.FindAllSubmatch(raw, -1)
	if len(matches) == 0 {
		t.Fatal("found no schema_migrations INSERT statements in store.go")
	}
	var maxInSource int64
	seen := map[int64]bool{}
	for _, m := range matches {
		v, err := strconv.ParseInt(string(m[1]), 10, 64)
		if err != nil {
			t.Fatalf("parse version %q: %v", string(m[1]), err)
		}
		seen[v] = true
		if v > maxInSource {
			maxInSource = v
		}
	}
	if maxInSource != latestCacheSchemaVersion {
		t.Fatalf("latestCacheSchemaVersion = %d, want %d (update latestCacheSchemaVersion when adding a migration)", latestCacheSchemaVersion, maxInSource)
	}
	for v := int64(1); v <= latestCacheSchemaVersion; v++ {
		if !seen[v] {
			t.Fatalf("missing migration version %d in store.go", v)
		}
	}

	// 2. Runtime check: migrating a fresh SQLite DB applies every version
	// 1..latestCacheSchemaVersion and reopening via the fast path succeeds.
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "fresh.db")
	st, err := OpenWith(ctx, dbPath, builtinDefaultOpener)
	if err != nil {
		t.Fatalf("OpenWith fresh db: %v", err)
	}
	rows, err := st.db.Query(ctx, `SELECT COUNT(DISTINCT version), COALESCE(MAX(version), 0) FROM schema_migrations`)
	if err != nil {
		_ = st.Close()
		t.Fatalf("query schema_migrations: %v", err)
	}
	if len(rows.Values) != 1 || rows.Values[0][0].(int64) != latestCacheSchemaVersion || rows.Values[0][1].(int64) != latestCacheSchemaVersion {
		_ = st.Close()
		t.Fatalf("fresh migration versions = %+v, want count=%d max=%d", rows.Values, latestCacheSchemaVersion, latestCacheSchemaVersion)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("close fresh db: %v", err)
	}

	// Re-open exercises the already-migrated fast path.
	reopened, err := OpenWith(ctx, dbPath, builtinDefaultOpener)
	if err != nil {
		t.Fatalf("reopen migrated db: %v", err)
	}
	defer reopened.Close()
}
