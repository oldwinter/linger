package telemetry

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestLoopbackAPIKeyCacheInvalidatesOnMtimeChange(t *testing.T) {
	t.Parallel()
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

func TestLoopbackAPIKeyCacheReadsRuntimeIndexAndNormalizesV1Suffix(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	keyPathA := filepath.Join(stateDir, "deploy-key-a")
	keyPathB := filepath.Join(stateDir, "deploy-key-b")
	if err := os.WriteFile(keyPathA, []byte("runtime-index-key-a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPathB, []byte("runtime-index-key-b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	indexJSON := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-x2.6-4b:Q4_K_M","pi_model":"localmodels-lib-spark/Spark-X2.6-4B","base_url":"http://127.0.0.1:18100/v1","api_key_file":%q},{"id":"qwen3-4b:Q4_K_M","gateway_model":"qwen3-4b-gw","base_url":"http://127.0.0.1:18100/v1","api_key_file":%q}]}`,
		keyPathA,
		keyPathB,
	)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(indexJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	cache := newLoopbackAPIKeyCache()
	// Exact model ID and known aliases (pi_model / gateway_model) resolve their own key
	// even when multiple records share the same normalized loopback endpoint.
	if got := cache.lookup(stateDir, "spark-x2.6-4b:Q4_K_M", "http://127.0.0.1:18100"); got != "runtime-index-key-a" {
		t.Fatalf("model A lookup (without /v1) = %q, want runtime-index-key-a", got)
	}
	if got := cache.lookup(stateDir, "localmodels-lib-spark/Spark-X2.6-4B", "http://127.0.0.1:18100/v1"); got != "runtime-index-key-a" {
		t.Fatalf("model A pi_model alias lookup = %q, want runtime-index-key-a", got)
	}
	if got := cache.lookup(stateDir, "qwen3-4b:Q4_K_M", "http://127.0.0.1:18100"); got != "runtime-index-key-b" {
		t.Fatalf("model B lookup on shared endpoint = %q, want runtime-index-key-b", got)
	}
	if got := cache.lookup(stateDir, "qwen3-4b-gw", "http://127.0.0.1:18100/v1"); got != "runtime-index-key-b" {
		t.Fatalf("model B gateway_model alias lookup = %q, want runtime-index-key-b", got)
	}
	// Unknown model ID on the same endpoint must NOT grab another model's key.
	if got := cache.lookup(stateDir, "different-id", "http://127.0.0.1:18100"); got != "" {
		t.Fatalf("unrelated model on same endpoint = %q, want empty", got)
	}
	// Distinct model IDs that collide under filename sanitization ("spark-x2.6-4b/Q4_K_M"
	// vs "spark-x2.6-4b:Q4_K_M") must NOT match each other's key.
	if got := cache.lookup(stateDir, "spark-x2.6-4b/Q4_K_M", "http://127.0.0.1:18100"); got != "" {
		t.Fatalf("sanitized-collision model lookup = %q, want empty", got)
	}
	// Same model ID redeployed on a different port must NOT hand out the new
	// port's API key to a stale caller querying the old port.
	if got := cache.lookup(stateDir, "spark-x2.6-4b:Q4_K_M", "http://127.0.0.1:18199"); got != "" {
		t.Fatalf("cross-port stale lookup = %q, want empty", got)
	}
}

func TestCollectorLlamaScrapeRefreshesRotatedKeyAndBacksOffPersistent401(t *testing.T) {
	t.Parallel()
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
	if err := os.WriteFile(keyPath, []byte("stale-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var expectedKey atomic.Value
	expectedKey.Store("rotated-key")
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		want := "Bearer " + expectedKey.Load().(string)
		if r.Header.Get("Authorization") != want {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
			return
		}
		_, _ = w.Write([]byte(`[{"id":0,"is_processing":false,"n_ctx":4096}]`))
	}))
	defer server.Close()

	modelJSON := fmt.Sprintf(`{"id":"spark-4b","plan":{"endpoint":{"base_url":%q},"service":{"deploy_dir":%q}}}`, server.URL+"/v1", deployDir)
	if err := os.WriteFile(filepath.Join(modelsDir, "spark-4b.json"), []byte(modelJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		LocalModelsStateDir: stateDir,
		Now:                 func() time.Time { return now },
		SampleCacheTTL:      1 * time.Millisecond,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			conc := uint64(2)
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:            "spark-4b",
						Name:          "Spark 4B",
						Engine:        "llama.cpp",
						State:         "loaded",
						ContextTokens: 4096,
						Concurrency:   &conc,
						Endpoint:      &wire.LocalModelEndpoint{BaseURL: server.URL + "/v1"},
					},
				},
			}
		},
	})
	defer func() { _ = collector.Close() }()
	collector.SetSyntheticUnifiedHost(24 << 30)

	// First sample sees 401 with stale-key (2 calls: /metrics + /slots) and enters backoff.
	_, _ = collector.Sample(context.Background())
	firstHits := hits.Load()
	if firstHits != 2 {
		t.Fatalf("first sample hits = %d, want 2", firstHits)
	}

	// Second sample 5s later with the same stale key must be backed off (0 additional hits!).
	now = now.Add(5 * time.Second)
	_, _ = collector.Sample(context.Background())
	if hits.Load() != firstHits {
		t.Fatalf("backed-off sample still hit server: hits=%d, want %d", hits.Load(), firstHits)
	}

	// Once api-key updates on disk, backoff clears immediately and scraping succeeds.
	if err := os.WriteFile(keyPath, []byte("rotated-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(4 * time.Second)
	if err := os.Chtimes(keyPath, future, future); err != nil {
		t.Fatal(err)
	}
	now = now.Add(5 * time.Second)
	snap, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("post-rotation sample error: %v", err)
	}
	if hits.Load() != firstHits+2 {
		t.Fatalf("post-rotation hits = %d, want %d", hits.Load(), firstHits+2)
	}
	if len(snap.Inference.Slots) != 1 {
		t.Fatalf("expected successful slot scrape after key rotation, got %+v", snap.Inference)
	}
}

func TestCollectorLlamaScrapeAborts401RetryOnKeyPathDrift(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	keyPathOld := filepath.Join(stateDir, "index-key-old")
	keyPathNew := filepath.Join(stateDir, "index-key-new")
	if err := os.WriteFile(keyPathOld, []byte("stale-old-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPathNew, []byte("shifted-path-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var sawShiftedSecret atomic.Bool
	var srvURL atomic.Value
	var shifted atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer shifted-path-secret" {
			sawShiftedSecret.Store(true)
		}
		if shifted.CompareAndSwap(false, true) {
			u := srvURL.Load().(string)
			updatedIndex := fmt.Sprintf(
				`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"api_key_file":%q}]}`,
				u+"/v1",
				keyPathNew,
			)
			_ = os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(updatedIndex), 0o600)
			future := time.Now().Add(3 * time.Second)
			_ = os.Chtimes(filepath.Join(stateDir, "runtime-index.json"), future, future)
		}
		http.Error(w, "Invalid API Key", http.StatusUnauthorized)
	}))
	defer server.Close()
	srvURL.Store(server.URL)

	initialIndex := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"api_key_file":%q}]}`,
		server.URL+"/v1",
		keyPathOld,
	)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(initialIndex), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		LocalModelsStateDir: stateDir,
		Now:                 func() time.Time { return now },
		SampleCacheTTL:      1 * time.Millisecond,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			conc := uint64(2)
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:            "spark-4b",
						Name:          "Spark 4B",
						Engine:        "llama.cpp",
						State:         "loaded",
						ContextTokens: 4096,
						Concurrency:   &conc,
						Endpoint:      &wire.LocalModelEndpoint{BaseURL: server.URL + "/v1"},
					},
				},
			}
		},
	})
	defer func() { _ = collector.Close() }()
	collector.SetSyntheticUnifiedHost(24 << 30)

	_, _ = collector.Sample(context.Background())
	if sawShiftedSecret.Load() {
		t.Fatal("collector retried 401 scrape using a key from a shifted api_key_file path")
	}
}

func TestCollectorLlamaDualSourceBackoffAndDeployOnlyRotation(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	modelsDir := filepath.Join(stateDir, "library", "models")
	deployDir := filepath.Join(stateDir, "deploy", "spark")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	indexKeyPath := filepath.Join(stateDir, "index-key")
	deployKeyPath := filepath.Join(deployDir, "api-key")
	if err := os.WriteFile(indexKeyPath, []byte("stale-key-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(deployKeyPath, []byte("stale-key-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var hits atomic.Int32
	var staleIndexHits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") == "Bearer stale-key-A" {
			staleIndexHits.Add(1)
		}
		if r.Header.Get("Authorization") != "Bearer valid-deploy-C" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
			return
		}
		_, _ = w.Write([]byte(`[{"id":0,"is_processing":false,"n_ctx":4096}]`))
	}))
	defer server.Close()

	modelJSON := fmt.Sprintf(`{"id":"spark-4b","plan":{"endpoint":{"base_url":%q},"service":{"deploy_dir":%q}}}`, server.URL+"/v1", deployDir)
	if err := os.WriteFile(filepath.Join(modelsDir, "spark-4b.json"), []byte(modelJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	indexJSON := fmt.Sprintf(`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"api_key_file":%q}]}`, server.URL+"/v1", indexKeyPath)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(indexJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		LocalModelsStateDir: stateDir,
		Now:                 func() time.Time { return now },
		SampleCacheTTL:      1 * time.Millisecond,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			conc := uint64(2)
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:            "spark-4b",
						Name:          "Spark 4B",
						Engine:        "llama.cpp",
						State:         "loaded",
						ContextTokens: 4096,
						Concurrency:   &conc,
						Endpoint:      &wire.LocalModelEndpoint{BaseURL: server.URL + "/v1"},
					},
				},
			}
		},
	})
	defer func() { _ = collector.Close() }()
	collector.SetSyntheticUnifiedHost(24 << 30)

	// Round 1 fails 401 on stale-key-A, retries deploy stale-key-B (also 401),
	// and records BOTH sources in backoff.
	_, _ = collector.Sample(context.Background())
	hitsAfterRound1 := hits.Load()
	if hitsAfterRound1 != 4 {
		t.Fatalf("round 1 hits = %d, want 4 (initial 2 + deploy retry 2)", hitsAfterRound1)
	}

	// Round 2 (5s later): BOTH stale-key-A and stale-key-B remain backed off -> 0 new hits!
	now = now.Add(5 * time.Second)
	_, _ = collector.Sample(context.Background())
	if hits.Load() != hitsAfterRound1 {
		t.Fatalf("round 2 broke dual-source backoff: extra hits=%d", hits.Load()-hitsAfterRound1)
	}

	// Rotate ONLY deploy/api-key to valid-deploy-C while leaving index-key stale at stale-key-A.
	if err := os.WriteFile(deployKeyPath, []byte("valid-deploy-C\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(4 * time.Second)
	if err := os.Chtimes(deployKeyPath, future, future); err != nil {
		t.Fatal(err)
	}

	// Round 3 lifts backoff immediately and succeeds with deploy key (2 hits, 0 stale-key-A hits).
	staleBeforeRound3 := staleIndexHits.Load()
	now = now.Add(5 * time.Second)
	snap3, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("round 3 error: %v", err)
	}
	if len(snap3.Inference.Slots) != 1 {
		t.Fatalf("round 3 expected successful slot scrape on deploy-only rotation, got %+v", snap3.Inference)
	}
	if hits.Load() != hitsAfterRound1+2 {
		t.Fatalf("round 3 hits = %d, want %d", hits.Load(), hitsAfterRound1+2)
	}
	if staleIndexHits.Load() != staleBeforeRound3 {
		t.Fatalf("round 3 unexpectedly hit stale index key before rotated deploy key")
	}

	// Round 4 reuses remembered preferred deploy source directly (2 hits, zero 401s on stale-key-A).
	hitsAfterRound3 := hits.Load()
	now = now.Add(5 * time.Second)
	snap4, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("round 4 error: %v", err)
	}
	if len(snap4.Inference.Slots) != 1 {
		t.Fatalf("round 4 expected preferred deploy source success, got %+v", snap4.Inference)
	}
	if hits.Load() != hitsAfterRound3+2 {
		t.Fatalf("round 4 hits = %d, want %d (preferred deploy source without retrying stale index)", hits.Load(), hitsAfterRound3+2)
	}
	if staleIndexHits.Load() != staleBeforeRound3 {
		t.Fatalf("round 4 unexpectedly retried stale index key instead of preferred deploy source")
	}
}

func TestCollectorLlamaScrapeAborts401RetryWhenEmptyKeyFilePathShifts(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	keyPathA := filepath.Join(stateDir, "index-key-empty-A")
	keyPathB := filepath.Join(stateDir, "index-key-B")
	// Key file A exists on disk initially but is temporarily empty (0 bytes).
	if err := os.WriteFile(keyPathA, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPathB, []byte("shifted-secret-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var round atomic.Int32
	round.Store(1)
	var sawSecretBInRound1 atomic.Bool
	var srvURL atomic.Value
	var shifted atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if round.Load() == 1 && auth == "Bearer shifted-secret-B" {
			sawSecretBInRound1.Store(true)
		}
		if shifted.CompareAndSwap(false, true) {
			u := srvURL.Load().(string)
			updatedIndex := fmt.Sprintf(
				`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"api_key_file":%q}]}`,
				u+"/v1",
				keyPathB,
			)
			_ = os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(updatedIndex), 0o600)
			future := time.Now().Add(3 * time.Second)
			_ = os.Chtimes(filepath.Join(stateDir, "runtime-index.json"), future, future)
		}
		if auth != "Bearer shifted-secret-B" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
			return
		}
		_, _ = w.Write([]byte(`[{"id":0,"is_processing":false,"n_ctx":4096}]`))
	}))
	defer server.Close()
	srvURL.Store(server.URL)

	initialIndex := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"api_key_file":%q}]}`,
		server.URL+"/v1",
		keyPathA,
	)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(initialIndex), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		LocalModelsStateDir: stateDir,
		Now:                 func() time.Time { return now },
		SampleCacheTTL:      1 * time.Millisecond,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			conc := uint64(2)
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:            "spark-4b",
						Name:          "Spark 4B",
						Engine:        "llama.cpp",
						State:         "loaded",
						ContextTokens: 4096,
						Concurrency:   &conc,
						Endpoint:      &wire.LocalModelEndpoint{BaseURL: server.URL + "/v1"},
					},
				},
			}
		},
	})
	defer func() { _ = collector.Close() }()
	collector.SetSyntheticUnifiedHost(24 << 30)

	// Round 1 starts with configured path A (empty file). On 401, runtime-index
	// shifts to path B — path-drift detection MUST still trigger and abort retry.
	_, _ = collector.Sample(context.Background())
	if sawSecretBInRound1.Load() {
		t.Fatal("collector bypassed path-drift check because initial key file A was empty and retried with shifted path B")
	}

	// Round 2 cleanly re-binds to path B and succeeds.
	round.Store(2)
	now = now.Add(5 * time.Second)
	snap2, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("round 2 sample error: %v", err)
	}
	if len(snap2.Inference.Slots) != 1 {
		t.Fatalf("round 2 expected re-bound scrape with keyPathB to succeed, got %+v", snap2.Inference)
	}
}

func TestCollectorLlamaScrapeSupportsNestedPiSpecAPIKeyFileAndEmptyPathDrift(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	nestedKeyA := filepath.Join(stateDir, "pispec-key-A")
	nestedKeyB := filepath.Join(stateDir, "pispec-key-B")
	if err := os.WriteFile(nestedKeyA, []byte("nested-valid-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nestedKeyB, []byte("nested-shifted-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var expectedAuth atomic.Value
	expectedAuth.Store("Bearer nested-valid-A")
	var sawShiftedBInDriftRound atomic.Bool
	var inDriftRound atomic.Bool
	var shiftOnce atomic.Bool
	var srvURL atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if inDriftRound.Load() && auth == "Bearer nested-shifted-B" {
			sawShiftedBInDriftRound.Store(true)
		}
		if shiftOnce.CompareAndSwap(true, false) {
			u := srvURL.Load().(string)
			shiftedIndex := fmt.Sprintf(
				`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"pi_spec":{"model":"Spark-4B","pi_model":"localmodels-lib-spark/Spark-4B","base_url":%q,"api_key_file":%q}}]}`,
				u+"/v1", u+"/v1", nestedKeyB,
			)
			_ = os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(shiftedIndex), 0o600)
			future := time.Now().Add(6 * time.Second)
			_ = os.Chtimes(filepath.Join(stateDir, "runtime-index.json"), future, future)
		}
		if auth != expectedAuth.Load().(string) {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = w.Write([]byte("llamacpp:requests_processing 0\n"))
			return
		}
		_, _ = w.Write([]byte(`[{"id":0,"is_processing":false,"n_ctx":4096}]`))
	}))
	defer server.Close()
	srvURL.Store(server.URL)

	// 1. Valid key registered ONLY under nested pi_spec.api_key_file (no top-level api_key_file, no deploy copy).
	initialIndex := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-4b","base_url":%q,"pi_spec":{"model":"Spark-4B","pi_model":"localmodels-lib-spark/Spark-4B","base_url":%q,"api_key_file":%q}}]}`,
		server.URL+"/v1", server.URL+"/v1", nestedKeyA,
	)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(initialIndex), 0o600); err != nil {
		t.Fatal(err)
	}

	now := time.Date(2026, 12, 22, 11, 0, 0, 0, time.UTC)
	collector := NewCollector(Options{
		LocalModelsStateDir: stateDir,
		Now:                 func() time.Time { return now },
		SampleCacheTTL:      1 * time.Millisecond,
		SnapshotLocalModels: func() *wire.LocalModelsSnapshot {
			conc := uint64(2)
			return &wire.LocalModelsSnapshot{
				Available: true,
				Models: []wire.LocalModel{
					{
						ID:            "spark-4b",
						PiModel:       "localmodels-lib-spark/Spark-4B",
						Name:          "Spark 4B",
						Engine:        "llama.cpp",
						State:         "loaded",
						ContextTokens: 4096,
						Concurrency:   &conc,
						Endpoint:      &wire.LocalModelEndpoint{BaseURL: server.URL + "/v1"},
					},
				},
			}
		},
	})
	defer func() { _ = collector.Close() }()
	collector.SetSyntheticUnifiedHost(24 << 30)

	snap1, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("nested pi_spec initial sample error: %v", err)
	}
	if len(snap1.Inference.Slots) != 1 {
		t.Fatalf("expected nested pi_spec.api_key_file scrape to succeed, got %+v", snap1.Inference)
	}

	// 2. Empty nested pi_spec.api_key_file A shifting to nested path B mid-401
	//    must preserve path A and abort the retry without sending B's secret.
	if err := os.WriteFile(nestedKeyA, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	futureA := time.Now().Add(3 * time.Second)
	if err := os.Chtimes(nestedKeyA, futureA, futureA); err != nil {
		t.Fatal(err)
	}
	expectedAuth.Store("Bearer nested-shifted-B")
	inDriftRound.Store(true)
	shiftOnce.Store(true)
	now = now.Add(5 * time.Second)
	_, _ = collector.Sample(context.Background())
	inDriftRound.Store(false)
	if sawShiftedBInDriftRound.Load() {
		t.Fatal("collector retried 401 with shifted nested pi_spec.api_key_file B after empty path A")
	}

	// 3. Next poll cleanly re-binds to nested path B and succeeds.
	now = now.Add(5 * time.Second)
	snap3, err := collector.Sample(context.Background())
	if err != nil {
		t.Fatalf("re-bound nested path B sample error: %v", err)
	}
	if len(snap3.Inference.Slots) != 1 {
		t.Fatalf("expected re-bound nested path B scrape to succeed, got %+v", snap3.Inference)
	}

	// 4. P1-2: Atomic same-layer binding in api_key_cache: top-level endpoint A
	//    with keyPathA and nested pi_spec endpoint B with NO api_key_file must
	//    NEVER inherit keyPathA onto endpoint B, while endpoint A still resolves it.
	crossDir := t.TempDir()
	keyPathA := filepath.Join(crossDir, "key-endpoint-A")
	if err := os.WriteFile(keyPathA, []byte("secret-for-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	crossIndex := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-cross","base_url":"http://127.0.0.1:18501/v1","api_key_file":%q,"pi_spec":{"model":"Spark-B","pi_model":"localmodels-lib-spark/Spark-B","base_url":"http://127.0.0.1:18502/v1"}}]}`,
		keyPathA,
	)
	if err := os.WriteFile(filepath.Join(crossDir, "runtime-index.json"), []byte(crossIndex), 0o600); err != nil {
		t.Fatal(err)
	}
	crossCache := newLoopbackAPIKeyCache()
	srcB := crossCache.lookupSources(crossDir, "spark-cross", "localmodels-lib-spark/Spark-B", "http://127.0.0.1:18502/v1")
	if srcB.indexKey != "" || srcB.indexKeyPath != "" {
		t.Fatalf("api_key_cache inherited endpointA key onto endpointB: %+v", srcB)
	}
	srcA := crossCache.lookupSources(crossDir, "spark-cross", "", "http://127.0.0.1:18501/v1")
	if srcA.indexKey != "secret-for-A" || srcA.indexKeyPath != filepath.Clean(keyPathA) {
		t.Fatalf("api_key_cache(endpointA) = %+v, want secret-for-A at %q", srcA, filepath.Clean(keyPathA))
	}
	// Round 8 P2-2: Nested endpointB aliases MUST NOT leak onto top-level endpointA.
	if leakByModel := crossCache.lookupSources(crossDir, "Spark-B", "", "http://127.0.0.1:18501/v1"); leakByModel.indexKey != "" || leakByModel.indexKeyPath != "" {
		t.Fatalf("api_key_cache leaked nested endpointB model alias Spark-B onto endpointA: %+v", leakByModel)
	}
	if leakByPi := crossCache.lookupSources(crossDir, "", "localmodels-lib-spark/Spark-B", "http://127.0.0.1:18501/v1"); leakByPi.indexKey != "" || leakByPi.indexKeyPath != "" {
		t.Fatalf("api_key_cache leaked nested endpointB pi_model onto endpointA: %+v", leakByPi)
	}
}

func TestLoopbackAPIKeyCachePreservesURLPathCase(t *testing.T) {
	t.Parallel()
	// Round 8 P2-3: Scheme and host are normalized case-insensitively while URL
	// path case is preserved so /Alpha/v1 and /alpha/v1 are treated as distinct
	// endpoints matching concurrency_probe.go.
	if got := normalizeLoopbackKeyURL("HTTP://LOCALHOST:18501/Alpha/v1/"); got != "http://localhost:18501/Alpha" {
		t.Fatalf("normalizeLoopbackKeyURL(Alpha) = %q, want http://localhost:18501/Alpha", got)
	}
	if got := normalizeLoopbackKeyURL("http://localhost:18501/alpha/v1"); got != "http://localhost:18501/alpha" {
		t.Fatalf("normalizeLoopbackKeyURL(alpha) = %q, want http://localhost:18501/alpha", got)
	}

	stateDir := t.TempDir()
	keyPathAlpha := filepath.Join(stateDir, "key-Alpha")
	if err := os.WriteFile(keyPathAlpha, []byte("secret-Alpha\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	indexJSON := fmt.Sprintf(
		`{"schema":"linger.local-models-runtime-index/v1","models":[{"id":"spark-case","base_url":"http://127.0.0.1:18501/Alpha/v1","api_key_file":%q,"pi_spec":{"model":"Spark-Lower","pi_model":"localmodels-lib-spark/Spark-Lower","base_url":"http://127.0.0.1:18501/alpha/v1"}}]}`,
		keyPathAlpha,
	)
	if err := os.WriteFile(filepath.Join(stateDir, "runtime-index.json"), []byte(indexJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	cache := newLoopbackAPIKeyCache()
	upper := cache.lookupSources(stateDir, "spark-case", "", "HTTP://127.0.0.1:18501/Alpha/v1/")
	if upper.indexKey != "secret-Alpha" || upper.indexKeyPath != filepath.Clean(keyPathAlpha) {
		t.Fatalf("lookupSources(/Alpha/v1) = %+v, want secret-Alpha at %q", upper, filepath.Clean(keyPathAlpha))
	}
	lower := cache.lookupSources(stateDir, "spark-case", "localmodels-lib-spark/Spark-Lower", "http://127.0.0.1:18501/alpha/v1")
	if lower.indexKey != "" || lower.indexKeyPath != "" {
		t.Fatalf("lookupSources(/alpha/v1) erroneously inherited /Alpha/v1 key due to path case folding: %+v", lower)
	}
}
