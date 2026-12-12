package cache

import (
	"path/filepath"
	"testing"
	"time"
)

func TestSQLiteCloseWaitsForActiveWriter(t *testing.T) {
	db, err := builtinDefaultOpener(t.Context(), filepath.Join(t.TempDir(), "host.sqlite"), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	pool := db.(sqliteDB).DB
	tx, err := pool.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec("CREATE TABLE pending (id INTEGER)"); err != nil {
		t.Fatal(err)
	}

	closed := make(chan error, 1)
	go func() { closed <- db.Close() }()
	for pool.Stats().WaitCount == 0 {
		select {
		case err := <-closed:
			t.Fatalf("close returned with an active writer: %v", err)
		case <-t.Context().Done():
			t.Fatal("close did not wait for the active writer")
		case <-time.After(time.Millisecond):
		}
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
}
