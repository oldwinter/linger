package storage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
)

func TestSQLiteOpenAndMigrateIdempotent(t *testing.T) {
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

	var count int
	if err := db.QueryRow(ctx, `SELECT COUNT(*) FROM schema_migrations`).Scan(&count); err != nil {
		t.Fatalf("query schema_migrations: %v", err)
	}
	if count != 3 {
		t.Fatalf("applied migrations = %d, want 3", count)
	}
	for _, table := range []string{"peer_hosts", "peer_invites", "peer_envelopes", "peer_trust_blocks"} {
		var name string
		if err := db.QueryRow(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name=?`, table).Scan(&name); err != nil {
			t.Fatalf("expected table %s after migrate: %v", table, err)
		}
	}
}

func TestRebindQueryPostgres(t *testing.T) {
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

func TestS3BlobStoreSigV4(t *testing.T) {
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
