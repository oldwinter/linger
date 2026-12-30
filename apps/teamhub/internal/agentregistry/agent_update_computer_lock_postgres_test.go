package agentregistry

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	testdb "github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func TestPostgres17AgentComputerMoveAndTargetLockSerialize(t *testing.T) {
	controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL"))
	if controlURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}
	ctx := t.Context()
	controlPool, err := pgxpool.New(ctx, controlURL)
	if err != nil {
		t.Fatal(err)
	}
	defer controlPool.Close()
	var suffix [5]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal(err)
	}
	databaseName := "agent_move_lock_" + hex.EncodeToString(suffix[:])
	_, _ = controlPool.Exec(ctx, "DROP DATABASE IF EXISTS "+databaseName+" WITH (FORCE)")
	if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+databaseName); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_, _ = controlPool.Exec(context.Background(), "DROP DATABASE IF EXISTS "+databaseName+" WITH (FORCE)")
	}()
	databaseURL, err := testdb.WithDatabase(controlURL, databaseName)
	if err != nil {
		t.Fatal(err)
	}
	if err := migrations.Up(ctx, databaseURL); err != nil {
		t.Fatal(err)
	}
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	if _, err := pool.Exec(ctx, `INSERT INTO actors(id, tenant_id, kind, display_name, handle)
VALUES ('owner-lock', 'tenant-lock', 'agent', 'Owner', 'owner_lock')`); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"comp_a", "comp_b"} {
		if _, err := pool.Exec(ctx, `INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, platform)
VALUES ($1, 'MacBook Pro', 'offline', 'tenant-lock', 'owner-lock', 'darwin')`, id); err != nil {
			t.Fatal(err)
		}
	}
	tx1, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx1.Rollback(ctx)
	if err := lockAgentPlacementComputers(ctx, store.New(tx1), "comp_b", "comp_a"); err != nil {
		t.Fatal(err)
	}
	tx2, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx2.Rollback(ctx)
	var tx2PID int32
	if err := tx2.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&tx2PID); err != nil {
		t.Fatal(err)
	}
	locked := make(chan error, 1)
	started := make(chan struct{})
	go func() {
		lockCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		close(started)
		_, lockErr := store.New(tx2).LockAgentRuntimeLocalComputer(lockCtx, "comp_b")
		locked <- lockErr
	}()
	<-started
	deadline := time.Now().Add(3 * time.Second)
	for {
		var waiting bool
		if err := pool.QueryRow(ctx, `
SELECT EXISTS (
  SELECT 1
  FROM pg_locks
  WHERE pid=$1 AND NOT granted
)`, tx2PID).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("target transaction did not reach the row-lock barrier")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := tx1.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-locked; err != nil {
		t.Fatalf("target computer lock did not serialize after migration commit: %v", err)
	}
}
