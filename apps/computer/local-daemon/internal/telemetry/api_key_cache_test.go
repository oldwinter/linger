package telemetry

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoopbackAPIKeyCacheInvalidatesOnMtimeChange(t *testing.T) {
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	deployDir := filepath.Join(stateDir, "deploy", "m1")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(deployDir, "api-key")
	if err := os.WriteFile(keyPath, []byte("secret-key-v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	modelJSON := fmt.Sprintf(`{"id":"model-1","plan":{"endpoint":{"base_url":"http://127.0.0.1:8080"},"service":{"deploy_dir":%q}}}`, deployDir)
	modelPath := filepath.Join(modelsDir, "model-1.json")
	if err := os.WriteFile(modelPath, []byte(modelJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	cache := newLoopbackAPIKeyCache()
	if got := cache.lookup(stateDir, "model-1", "http://127.0.0.1:8080"); got != "secret-key-v1" {
		t.Fatalf("initial lookup = %q, want secret-key-v1", got)
	}
	// Second lookup hits cache with identical key.
	if got := cache.lookup(stateDir, "model-1", "http://127.0.0.1:8080"); got != "secret-key-v1" {
		t.Fatalf("cached lookup = %q, want secret-key-v1", got)
	}

	// Rotate API key and advance mtime to verify invalidation.
	if err := os.WriteFile(keyPath, []byte("secret-key-v2-rotated\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(keyPath, future, future); err != nil {
		t.Fatal(err)
	}
	if got := cache.lookup(stateDir, "model-1", "http://127.0.0.1:8080"); got != "secret-key-v2-rotated" {
		t.Fatalf("rotated lookup = %q, want secret-key-v2-rotated", got)
	}

	// Add a second model descriptor file and verify directory mtime invalidates cache.
	deployDir2 := filepath.Join(stateDir, "deploy", "m2")
	if err := os.MkdirAll(deployDir2, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir2, "api-key"), []byte("secret-key-m2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	modelJSON2 := fmt.Sprintf(`{"id":"model-2","plan":{"endpoint":{"base_url":"http://127.0.0.1:8081"},"service":{"deploy_dir":%q}}}`, deployDir2)
	if err := os.WriteFile(filepath.Join(modelsDir, "model-2.json"), []byte(modelJSON2), 0o600); err != nil {
		t.Fatal(err)
	}
	futureDir := future.Add(2 * time.Second)
	if err := os.Chtimes(modelsDir, futureDir, futureDir); err != nil {
		t.Fatal(err)
	}
	if got := cache.lookup(stateDir, "model-2", "http://127.0.0.1:8081"); got != "secret-key-m2" {
		t.Fatalf("new model lookup = %q, want secret-key-m2", got)
	}
}
