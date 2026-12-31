package storage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func TestSQLiteOpenAndMigrateIdempotent(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "nested", "companion.db")
	db, err := Open(ctx, "sqlite://"+dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	if db.Driver() != DriverSQLite {
		t.Fatalf("driver = %q, want sqlite", db.Driver())
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("first migrate: %v", err)
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("second migrate should be idempotent: %v", err)
	}
	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			errs[idx] = db.Migrate(ctx)
		}(i)
	}
	wg.Wait()
	for i, mErr := range errs {
		if mErr != nil {
			t.Fatalf("concurrent migrate[%d] should be idempotent: %v", i, mErr)
		}
	}

	var count int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM schema_migrations`).Scan(&count); err != nil {
		t.Fatalf("query schema_migrations: %v", err)
	}
	if count != 5 {
		t.Fatalf("applied migrations = %d, want 5", count)
	}
	for _, table := range []string{"peer_hosts", "peer_invites", "peer_envelopes", "peer_trust_blocks", "billing_revocation_tombstones"} {
		var name string
		if err := db.QueryRow(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&name); err != nil {
			t.Fatalf("expected table %s after migrate: %v", table, err)
		}
	}
}

func TestRebindQueryPostgres(t *testing.T) {
	t.Parallel()
	q := `SELECT * FROM users WHERE email = ? AND note = 'literal ? mark' AND status = ?`
	got := RebindQuery(DriverPostgres, q)
	want := `SELECT * FROM users WHERE email = $1 AND note = 'literal ? mark' AND status = $2`
	if got != want {
		t.Fatalf("RebindQuery postgres:\n got: %s\nwant: %s", got, want)
	}
	if gotSQLite := RebindQuery(DriverSQLite, q); gotSQLite != q {
		t.Fatalf("RebindQuery sqlite modified query: %s", gotSQLite)
	}
}

func TestLocalBlobStoreRoundTripAndTraversalGuard(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	store, err := NewLocalBlobStore(filepath.Join(t.TempDir(), "blobs"))
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	payload := []byte("opaque-ciphertext-bytes")
	if err := store.Put(ctx, "vault1/ab/abcdef01", payload); err != nil {
		t.Fatalf("put blob: %v", err)
	}

	ok, err := store.Exists(ctx, "vault1/ab/abcdef01")
	if err != nil || !ok {
		t.Fatalf("exists = %v, %v; want true", ok, err)
	}

	size, err := store.Stat(ctx, "vault1/ab/abcdef01")
	if err != nil || size != int64(len(payload)) {
		t.Fatalf("stat = %d, %v; want %d", size, err, len(payload))
	}

	got, err := store.Get(ctx, "vault1/ab/abcdef01")
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("get mismatch: %v", err)
	}

	if err := store.Delete(ctx, "vault1/ab/abcdef01"); err != nil {
		t.Fatalf("delete blob: %v", err)
	}
	if _, err := store.Get(ctx, "vault1/ab/abcdef01"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound after delete, got %v", err)
	}

	for _, bad := range []string{"", "../escape", "a/../b", "/absolute", `a\b`, "a/\x00b"} {
		if err := store.Put(ctx, bad, payload); err == nil {
			t.Fatalf("expected error for bad key %q", bad)
		}
	}
}

func TestLocalBlobStoreSymlinkRejectionAndExclusiveTempStaging(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "blobs")
	outsideDir := t.TempDir()
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("untouched-secret"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}

	store, err := NewLocalBlobStore(root)
	if err != nil {
		t.Fatalf("new local blob store: %v", err)
	}

	// 1. Symlink directory pointing outside root must be rejected on Put/Get/Stat/Delete.
	if err := os.Symlink(outsideDir, filepath.Join(root, "escape-dir")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := store.Put(ctx, "escape-dir/outside.txt", []byte("overwrite")); err == nil {
		t.Fatal("expected Put through symlink directory to fail")
	}
	if _, err := store.Get(ctx, "escape-dir/outside.txt"); err == nil {
		t.Fatal("expected Get through symlink directory to fail")
	}
	if _, err := store.Stat(ctx, "escape-dir/outside.txt"); err == nil {
		t.Fatal("expected Stat through symlink directory to fail")
	}
	if err := store.Delete(ctx, "escape-dir/outside.txt"); err == nil {
		t.Fatal("expected Delete through symlink directory to fail")
	}
	if got, err := os.ReadFile(outsideFile); err != nil || string(got) != "untouched-secret" {
		t.Fatalf("outside file modified via symlink dir: %q, %v", got, err)
	}

	// 2. Symlink leaf inside root must be rejected on Put/Get/Stat/Delete.
	if err := store.Put(ctx, "real/target", []byte("original-real")); err != nil {
		t.Fatalf("put real target: %v", err)
	}
	if err := os.Symlink(filepath.Join(root, "real", "target"), filepath.Join(root, "real", "link")); err != nil {
		t.Fatalf("create leaf symlink: %v", err)
	}
	if err := store.Put(ctx, "real/link", []byte("overwrite-via-link")); err == nil {
		t.Fatal("expected Put to symlink leaf to fail")
	}
	if _, err := store.Get(ctx, "real/link"); err == nil {
		t.Fatal("expected Get of symlink leaf to fail")
	}
	if _, err := store.Stat(ctx, "real/link"); err == nil {
		t.Fatal("expected Stat of symlink leaf to fail")
	}
	if err := store.Delete(ctx, "real/link"); err == nil {
		t.Fatal("expected Delete of symlink leaf to fail")
	}
	if got, err := store.Get(ctx, "real/target"); err != nil || string(got) != "original-real" {
		t.Fatalf("real target modified via symlink leaf: %q, %v", got, err)
	}

	// 3. Failed Put (target is an existing directory) cleans up its own exclusive temp file.
	if err := os.MkdirAll(filepath.Join(root, "dirclash", "leaf"), 0o750); err != nil {
		t.Fatalf("mkdir dirclash/leaf: %v", err)
	}
	if err := store.Put(ctx, "dirclash/leaf", []byte("will-fail")); err == nil {
		t.Fatal("expected Put onto existing directory to fail")
	}
	entries, err := os.ReadDir(filepath.Join(root, "dirclash"))
	if err != nil {
		t.Fatalf("readdir dirclash: %v", err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".blob-") {
			t.Fatalf("leaked temp file after failed Put: %s", e.Name())
		}
	}

	// 4. Concurrent Puts under -race use distinct exclusive temp files and leave no .blob-* leftovers.
	const workers = 16
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			key := filepath.ToSlash(filepath.Join("concurrent", "b", "obj_"+string(rune('a'+idx))))
			data := bytes.Repeat([]byte{byte('A' + idx)}, 256)
			if err := store.Put(ctx, key, data); err != nil {
				t.Errorf("concurrent put %d: %v", idx, err)
				return
			}
			got, err := store.Get(ctx, key)
			if err != nil || !bytes.Equal(got, data) {
				t.Errorf("concurrent get %d mismatch: len=%d err=%v", idx, len(got), err)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	concurrentEntries, err := os.ReadDir(filepath.Join(root, "concurrent", "b"))
	if err != nil {
		t.Fatalf("readdir concurrent/b: %v", err)
	}
	if len(concurrentEntries) != workers {
		t.Fatalf("expected %d files in concurrent/b, got %d", workers, len(concurrentEntries))
	}
	for _, e := range concurrentEntries {
		if strings.HasPrefix(e.Name(), ".blob-") {
			t.Fatalf("leaked temp file after concurrent Puts: %s", e.Name())
		}
	}
}

func TestS3BlobStoreSigV4(t *testing.T) {
	t.Parallel()
	var (
		mu      sync.Mutex
		objects = map[string][]byte{}
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 Credential=test-ak/") || !strings.Contains(auth, "Signature=") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.Header.Get("X-Amz-Date") == "" || r.Header.Get("X-Amz-Content-Sha256") == "" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		switch r.Method {
		case http.MethodPut:
			body, _ := io.ReadAll(r.Body)
			objects[r.URL.Path] = body
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			data, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		case http.MethodHead:
			data, ok := objects[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Length", "11")
			_ = data
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			delete(objects, r.URL.Path)
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	store, err := NewS3BlobStore(config.S3Config{
		Endpoint:        srv.URL,
		Region:          "auto",
		Bucket:          "companion-blobs",
		Prefix:          "v1",
		AccessKeyID:     "test-ak",
		SecretAccessKey: "test-sk",
		ForcePathStyle:  true,
	}, srv.Client())
	if err != nil {
		t.Fatalf("new s3 store: %v", err)
	}

	ctx := context.Background()
	data := []byte("hello-s3-r2")
	if err := store.Put(ctx, "vault/obj1", data); err != nil {
		t.Fatalf("s3 put: %v", err)
	}
	got, err := store.Get(ctx, "vault/obj1")
	if err != nil || !bytes.Equal(got, data) {
		t.Fatalf("s3 get: %q, %v", got, err)
	}
	sz, err := store.Stat(ctx, "vault/obj1")
	if err != nil || sz != int64(len(data)) {
		t.Fatalf("s3 stat: %d, %v", sz, err)
	}
	if err := store.Delete(ctx, "vault/obj1"); err != nil {
		t.Fatalf("s3 delete: %v", err)
	}
	if _, err := store.Get(ctx, "vault/obj1"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound after s3 delete, got %v", err)
	}
}

func TestMigration00004PerfIndexes(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "perf-idx.db")
	db, err := Open(ctx, "sqlite://"+dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	if err := db.Migrate(ctx); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	var dupCount int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_sync_commits_vault_seq'`).Scan(&dupCount); err != nil {
		t.Fatalf("check dropped index: %v", err)
	}
	if dupCount != 0 {
		t.Fatalf("expected duplicate idx_sync_commits_vault_seq to be dropped, found %d", dupCount)
	}

	for _, idxName := range []string{"idx_peer_envelopes_recipient_unacked", "idx_sync_snapshots_expires_at"} {
		var found string
		if err := db.QueryRow(ctx, `SELECT name FROM sqlite_master WHERE type='index' AND name=?`, idxName).Scan(&found); err != nil {
			t.Fatalf("expected index %s after migration 00004: %v", idxName, err)
		}
	}

	explainDetails := func(query string, args ...any) string {
		t.Helper()
		rows, err := db.Query(ctx, "EXPLAIN QUERY PLAN "+query, args...)
		if err != nil {
			t.Fatalf("explain %q: %v", query, err)
		}
		defer rows.Close()
		var sb strings.Builder
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatalf("scan explain: %v", err)
			}
			sb.WriteString(detail)
			sb.WriteByte('\n')
		}
		return sb.String()
	}

	depositPlan := explainDetails(
		`SELECT COUNT(*) FROM peer_envelopes
		 WHERE sender_host_id = ? AND recipient_host_id = ? AND acked_at IS NULL AND expires_at > ?`,
		"host-a", "host-b", "2026-12-15T00:00:00Z",
	)
	if !strings.Contains(depositPlan, "idx_peer_envelopes_recipient_unacked") {
		t.Fatalf("DepositEnvelope plan did not use idx_peer_envelopes_recipient_unacked:\n%s", depositPlan)
	}

	listPlan := explainDetails(
		`SELECT e.envelope_id FROM peer_envelopes e
		 WHERE e.recipient_host_id = ? AND e.acked_at IS NULL AND e.expires_at > ?`,
		"host-b", "2026-12-15T00:00:00Z",
	)
	if !strings.Contains(listPlan, "idx_peer_envelopes_recipient_unacked") {
		t.Fatalf("ListEnvelopes plan did not use idx_peer_envelopes_recipient_unacked:\n%s", listPlan)
	}

	prunePlan := explainDetails(
		`DELETE FROM sync_snapshots WHERE expires_at IS NOT NULL AND expires_at <= ?`,
		"2026-12-15T00:00:00Z",
	)
	if !strings.Contains(prunePlan, "idx_sync_snapshots_expires_at") {
		t.Fatalf("PruneExpiredSnapshots plan did not use idx_sync_snapshots_expires_at:\n%s", prunePlan)
	}
}

func TestS3BlobStoreMaxBlobBytesCapAndKeepAliveReuse(t *testing.T) {
	t.Parallel()
	const limit int64 = 1024
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			_, _ = io.Copy(io.Discard, r.Body)
			w.WriteHeader(http.StatusOK)
			// Return a small non-empty response body so undrained bodies break keep-alive reuse.
			_, _ = w.Write([]byte(`{"etag":"abc123","status":"ok"}`))
		case http.MethodGet:
			if strings.HasSuffix(r.URL.Path, "/exact") {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(bytes.Repeat([]byte("E"), int(limit)))
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(bytes.Repeat([]byte("X"), int(limit)+4096))
		case http.MethodHead:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}))
	defer srv.Close()

	store, err := NewS3BlobStore(config.S3Config{
		Endpoint:        srv.URL,
		Region:          "auto",
		Bucket:          "companion-blobs",
		AccessKeyID:     "test-ak",
		SecretAccessKey: "test-sk",
		ForcePathStyle:  true,
		MaxBlobBytes:    limit,
	}, srv.Client())
	if err != nil {
		t.Fatalf("new s3 store: %v", err)
	}

	ctx := context.Background()

	// 1. Exact boundary succeeds; oversized blob fails cleanly with ErrBlobTooLarge.
	exact, err := store.Get(ctx, "vault/exact")
	if err != nil || int64(len(exact)) != limit {
		t.Fatalf("exact boundary Get = len %d, err %v; want %d, nil", len(exact), err, limit)
	}
	if _, err := store.Get(ctx, "vault/oversized"); !errors.Is(err, ErrBlobTooLarge) {
		t.Fatalf("oversized Get err = %v, want ErrBlobTooLarge", err)
	}

	// 2. Consecutive Put calls with non-empty 200 response bodies reuse the TCP connection.
	var reused atomic.Int64
	traceCtx := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			if info.Reused {
				reused.Add(1)
			}
		},
	})
	for i := 0; i < 4; i++ {
		if err := store.Put(traceCtx, "vault/obj", []byte("payload")); err != nil {
			t.Fatalf("s3 put %d: %v", i, err)
		}
	}
	if reused.Load() < 2 {
		t.Fatalf("expected HTTP keep-alive reuse across consecutive S3 Puts, got reused=%d", reused.Load())
	}

	// 3. Non-200 Stat still returns error cleanly and drains body.
	if _, err := store.Stat(traceCtx, "vault/obj"); err == nil {
		t.Fatal("expected error from 503 Stat")
	}
}
