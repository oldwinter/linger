//go:build integration_migration_history

package integration_test

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/pressly/goose/v3"
)

// Migration 00936 creates memory_index.memory_chunk_embeddings with pgvector
// halfvec(1024) + HNSW indexing when pgvector is available and cleanly rolls
// back via goose Down.
func TestMemoryChunkEmbeddingsMigration(t *testing.T) {
	ctx := context.Background()
	databaseURL := newEmptyDatabase(t, "memory_chunk_embeddings")
	db := openMigrationTestDatabase(t, databaseURL)
	provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(teamHubMigrationDirectory(t)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 935); err != nil {
		t.Fatal(err)
	}
	if _, err := provider.UpTo(ctx, 936); err != nil {
		t.Fatal(err)
	}

	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	var tableExists bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('memory_index.memory_chunk_embeddings') IS NOT NULL`).Scan(&tableExists); err != nil {
		t.Fatalf("check memory_chunk_embeddings table: %v", err)
	}
	if !tableExists {
		t.Fatal("expected memory_index.memory_chunk_embeddings table to exist")
	}

	var scopeIdxExists bool
	if err := pool.QueryRow(ctx, `SELECT to_regclass('memory_index.memory_index_chunk_embeddings_scope_idx') IS NOT NULL`).Scan(&scopeIdxExists); err != nil {
		t.Fatalf("check scope index: %v", err)
	}
	if !scopeIdxExists {
		t.Fatal("expected memory_index_chunk_embeddings_scope_idx to exist")
	}

	var hasPgvector bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector')`).Scan(&hasPgvector); err != nil {
		t.Fatalf("check pgvector availability: %v", err)
	}
	if hasPgvector {
		var hnswIdxExists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('memory_index.memory_index_chunk_embeddings_hnsw_idx') IS NOT NULL`).Scan(&hnswIdxExists); err != nil {
			t.Fatalf("check HNSW index: %v", err)
		}
		if !hnswIdxExists {
			t.Fatal("expected memory_index_chunk_embeddings_hnsw_idx when pgvector is installed")
		}
	}

	// Verify Down cleanly removes the table and Up reapplies idempotently.
	if _, err := provider.DownTo(ctx, 935); err != nil {
		t.Fatalf("goose DownTo 935: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT to_regclass('memory_index.memory_chunk_embeddings') IS NOT NULL`).Scan(&tableExists); err != nil {
		t.Fatalf("check table after Down: %v", err)
	}
	if tableExists {
		t.Fatal("expected memory_index.memory_chunk_embeddings to be dropped after Down")
	}
	if _, err := provider.UpTo(ctx, 936); err != nil {
		t.Fatalf("reapply goose UpTo 936: %v", err)
	}
}
