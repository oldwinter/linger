package lingercontext

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func TestPublishProjectionBatchesSyncDirectoryPerUniqueDir(t *testing.T) {
	const dirCount = 5
	const filesPerDir = 40
	content := []byte("batched sync payload\n")
	sum := sha256.Sum256(content)
	digest := hex.EncodeToString(sum[:])

	baseDir := t.TempDir()
	store, err := OpenViewStore(filepath.Join(baseDir, "views.db"), filepath.Join(baseDir, "views"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()

	var syncCalls atomic.Int32
	store.projectionSyncDir = func(root *os.Root, rel string) error {
		syncCalls.Add(1)
		return syncDirectory(root, rel)
	}

	files := make([]FileInput, 0, dirCount*filesPerDir)
	for d := 0; d < dirCount; d++ {
		for f := 0; f < filesPerDir; f++ {
			files = append(files, FileInput{
				RelativePath: fmt.Sprintf("dir-%02d/file-%03d.md", d, f),
				SHA256:       digest,
				SizeBytes:    int64(len(content)),
			})
		}
	}
	mappings := []Mapping{{
		Kind:       "skills",
		TargetPath: ".agents/skills",
		Access:     "read_only",
		Files:      files,
	}}
	workspace := filepath.Join(store.root, "ws-batch")
	staged := filepath.Join(store.root, "staged-batch")
	t.Cleanup(func() {
		_ = removeGeneration(workspace)
		_ = removeGeneration(staged)
	})
	for _, f := range files {
		p := filepath.Join(staged, ".agents/skills", f.RelativePath)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.publishProjection(context.Background(), workspace, staged, projectionOwnership{}, nil, mappings); err != nil {
		t.Fatal(err)
	}
	// 5 unique leaf directories + 1 final workspace directory sync = 6 (instead of 201).
	if got := syncCalls.Load(); got != dirCount+1 {
		t.Fatalf("syncDirectory calls = %d, want %d", got, dirCount+1)
	}
}

func BenchmarkViewStorePublishProjection(b *testing.B) {
	const dirCount = 5
	const filesPerDir = 40 // 200 files total across 5 directories
	content := []byte("benchmark projection file payload\n")
	sum := sha256.Sum256(content)
	digest := hex.EncodeToString(sum[:])

	baseDir := b.TempDir()
	store, err := OpenViewStore(filepath.Join(baseDir, "views.db"), filepath.Join(baseDir, "views"), nil)
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()

	files := make([]FileInput, 0, dirCount*filesPerDir)
	for d := 0; d < dirCount; d++ {
		for f := 0; f < filesPerDir; f++ {
			files = append(files, FileInput{
				RelativePath: fmt.Sprintf("dir-%02d/file-%03d.md", d, f),
				SHA256:       digest,
				SizeBytes:    int64(len(content)),
			})
		}
	}
	mappings := []Mapping{{
		Kind:       "skills",
		TargetPath: ".agents/skills",
		Access:     "read_only",
		Files:      files,
	}}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		workspace := filepath.Join(store.root, fmt.Sprintf("ws-%d", i))
		staged := filepath.Join(store.root, fmt.Sprintf("staged-%d", i))
		for _, f := range files {
			p := filepath.Join(staged, ".agents/skills", f.RelativePath)
			if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
				b.Fatal(err)
			}
			if err := os.WriteFile(p, content, 0o600); err != nil {
				b.Fatal(err)
			}
		}
		b.StartTimer()
		if err := store.publishProjection(context.Background(), workspace, staged, projectionOwnership{}, nil, mappings); err != nil {
			b.Fatal(err)
		}
		b.StopTimer()
		_ = removeGeneration(workspace)
		_ = removeGeneration(staged)
	}
}
