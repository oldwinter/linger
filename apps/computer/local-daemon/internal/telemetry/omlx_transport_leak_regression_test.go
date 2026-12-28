package telemetry

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func settleTelemetryGoroutines(rounds int) int {
	for range rounds {
		runtime.GC()
		runtime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	return runtime.NumGoroutine()
}

func waitForTelemetryGoroutines(t *testing.T, label string, baseline, maxDelta int, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		runtime.GC()
		runtime.Gosched()
		latest := runtime.NumGoroutine()
		if latest-baseline <= maxDelta {
			t.Logf("%s: baseline=%d after=%d delta=%+d", label, baseline, latest, latest-baseline)
			return latest - baseline
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: goroutine leak detected: baseline=%d after=%d delta=%+d (max allowed +%d)",
				label, baseline, latest, latest-baseline, maxDelta)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func newOMLXTelemetryLeakTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/health":
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/admin/api/activity":
			_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":1,"active_requests":1}`))
		case "/admin/api/stats":
			_, _ = w.Write([]byte(`{"cache_efficiency":0.85,"avg_prefill_tps":400.0,"avg_generation_tps":40.0,"loaded_models":1}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func seedOMLXDeployKeys(t *testing.T, stateDir, baseURL string, count int) []wire.LocalModel {
	t.Helper()
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatalf("mkdir models dir: %v", err)
	}
	models := make([]wire.LocalModel, 0, count)
	for i := range count {
		modelID := fmt.Sprintf("omlx-model-%02d", i)
		deployDir := filepath.Join(stateDir, "deploy", modelID)
		if err := os.MkdirAll(deployDir, 0o700); err != nil {
			t.Fatalf("mkdir deploy dir %s: %v", modelID, err)
		}
		keyVal := fmt.Sprintf("omlx-secret-key-%02d", i)
		if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte(keyVal+"\n"), 0o600); err != nil {
			t.Fatalf("write api-key %s: %v", modelID, err)
		}
		doc := fmt.Sprintf(`{"id":%q,"plan":{"endpoint":{"base_url":%q},"service":{"deploy_dir":%q}}}`, modelID, baseURL, deployDir)
		if err := os.WriteFile(filepath.Join(modelsDir, modelID+".json"), []byte(doc), 0o600); err != nil {
			t.Fatalf("write model json %s: %v", modelID, err)
		}
		models = append(models, wire.LocalModel{
			ID:       modelID,
			State:    "loaded",
			Engine:   "omlx",
			Endpoint: &wire.LocalModelEndpoint{BaseURL: baseURL + "/v1"},
		})
	}
	return models
}

func TestCollectorOMLXClientEvictionAndCloseDoNotLeakGoroutines(t *testing.T) {
	t.Run("eviction_closes_evicted_transports_and_close_cleans_remaining", func(t *testing.T) {
		const (
			totalDistinctKeys = 40
			maxDeltaAfterAll  = 8
			// After 40 keys with eviction at cap 16, only 8 cached clients remain
			// open (<= 3 goroutines each = 24), plus small runtime slack.
			maxDeltaWhileCached = 36
		)
		srv := newOMLXTelemetryLeakTestServer(t)
		stateDir := t.TempDir()
		models := seedOMLXDeployKeys(t, stateDir, srv.URL, totalDistinctKeys)

		collector := NewCollector(Options{
			LocalModelsStateDir: stateDir,
			HTTPClient:          srv.Client(),
		})
		defer func() { _ = collector.Close() }()

		baseline := settleTelemetryGoroutines(4)

		for _, model := range models {
			sample := collector.sampleOMLXModelTelemetry(context.Background(), model, nil)
			if sample == nil || !sample.HasCacheEfficiency {
				t.Fatalf("expected valid oMLX sample for %s, got %+v", model.ID, sample)
			}
		}

		// Evicted clients (32 of 40) must already have released their idle
		// keep-alive goroutines even before Collector.Close().
		waitForTelemetryGoroutines(t, "Collector oMLX post-eviction (before Close)", baseline, maxDeltaWhileCached, 2*time.Second)

		if err := collector.Close(); err != nil {
			t.Fatalf("collector.Close: %v", err)
		}

		collector.mu.Lock()
		remaining := len(collector.omlxClients)
		collector.mu.Unlock()
		if remaining != 0 {
			t.Fatalf("expected 0 cached omlxClients after Close, got %d", remaining)
		}

		// Remaining 8 cached clients must also release their idle goroutines on Close.
		waitForTelemetryGoroutines(t, "Collector oMLX after Close", baseline, maxDeltaAfterAll, 2*time.Second)
	})

	t.Run("close_closes_cached_transports_without_eviction", func(t *testing.T) {
		const (
			cachedKeys       = 12
			maxDeltaAfterAll = 8
		)
		srv := newOMLXTelemetryLeakTestServer(t)
		stateDir := t.TempDir()
		models := seedOMLXDeployKeys(t, stateDir, srv.URL, cachedKeys)

		collector := NewCollector(Options{
			LocalModelsStateDir: stateDir,
			HTTPClient:          srv.Client(),
		})
		defer func() { _ = collector.Close() }()

		baseline := settleTelemetryGoroutines(4)

		for _, model := range models {
			sample := collector.sampleOMLXModelTelemetry(context.Background(), model, nil)
			if sample == nil {
				t.Fatalf("expected valid oMLX sample for %s", model.ID)
			}
		}

		if err := collector.Close(); err != nil {
			t.Fatalf("collector.Close: %v", err)
		}

		waitForTelemetryGoroutines(t, "Collector.Close without eviction (12 cached clients)", baseline, maxDeltaAfterAll, 2*time.Second)
	})

	t.Run("concurrent_eviction_and_close_race_free_and_bounded", func(t *testing.T) {
		const (
			totalDistinctKeys = 40
			workers           = 8
			maxDeltaAfterAll  = 8
		)
		srv := newOMLXTelemetryLeakTestServer(t)
		stateDir := t.TempDir()
		models := seedOMLXDeployKeys(t, stateDir, srv.URL, totalDistinctKeys)

		collector := NewCollector(Options{
			LocalModelsStateDir: stateDir,
			HTTPClient:          srv.Client(),
		})
		defer func() { _ = collector.Close() }()

		baseline := settleTelemetryGoroutines(4)

		var wg sync.WaitGroup
		for w := range workers {
			wg.Add(1)
			go func(workerID int) {
				defer wg.Done()
				for i := range totalDistinctKeys {
					idx := (i + workerID*5) % totalDistinctKeys
					_ = collector.sampleOMLXModelTelemetry(context.Background(), models[idx], nil)
				}
			}(w)
		}
		time.Sleep(15 * time.Millisecond)
		if err := collector.Close(); err != nil {
			t.Fatalf("collector.Close during concurrent polls: %v", err)
		}
		wg.Wait()

		waitForTelemetryGoroutines(t, "Collector concurrent eviction+Close", baseline, maxDeltaAfterAll, 2*time.Second)
	})
}
