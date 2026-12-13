package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestMatrixC_MockOMLXSettingsAndRollback(t *testing.T) {
	var mu sync.Mutex
	var settingsHistory []map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut && strings.HasPrefix(r.URL.Path, "/admin/api/models/") && strings.HasSuffix(r.URL.Path, "/settings") {
			var body map[string]any
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			mu.Lock()
			settingsHistory = append(settingsHistory, body)
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	backend, err := NewOMLXBackend(OMLXConfig{
		BaseURL:          srv.URL,
		APIKey:           "test-key",
		MaxContextTokens: 65536,
		HTTPClient:       srv.Client(),
	})
	if err != nil {
		t.Fatalf("new omlx backend: %v", err)
	}

	// 1. Hot-update TTL and A8 prefill via PUT /admin/api/models/{id}/settings + rollback.
	if err := backend.ConfigureModelIdleTTL(context.Background(), "qwen3-8b", 20*time.Minute); err != nil {
		t.Fatalf("ConfigureModelIdleTTL: %v", err)
	}
	if err := backend.ConfigureModelA8Prefill(context.Background(), "qwen3-8b", true); err != nil {
		t.Fatalf("ConfigureModelA8Prefill(true): %v", err)
	}
	if err := backend.ConfigureModelIdleTTL(context.Background(), "qwen3-8b", 10*time.Minute); err != nil {
		t.Fatalf("rollback ConfigureModelIdleTTL: %v", err)
	}
	if err := backend.ConfigureModelA8Prefill(context.Background(), "qwen3-8b", false); err != nil {
		t.Fatalf("rollback ConfigureModelA8Prefill(false): %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(settingsHistory) != 4 {
		t.Fatalf("expected 4 PUT settings requests, got %d (%+v)", len(settingsHistory), settingsHistory)
	}
	if settingsHistory[0]["ttl_seconds"] != float64(1200) {
		t.Fatalf("expected ttl_seconds=1200, got %v", settingsHistory[0]["ttl_seconds"])
	}
	if settingsHistory[1]["a8_prefill_enabled"] != true {
		t.Fatalf("expected a8_prefill_enabled=true, got %v", settingsHistory[1]["a8_prefill_enabled"])
	}
	if settingsHistory[2]["ttl_seconds"] != float64(600) {
		t.Fatalf("expected rollback ttl_seconds=600, got %v", settingsHistory[2]["ttl_seconds"])
	}
	if settingsHistory[3]["a8_prefill_enabled"] != false {
		t.Fatalf("expected rollback a8_prefill_enabled=false, got %v", settingsHistory[3]["a8_prefill_enabled"])
	}

	// 2. Live MaxContextTokens hot-update without restart.
	backend.SetMaxContextTokens(32768)
	if got := backend.MaxContextTokens(); got != 32768 {
		t.Fatalf("expected MaxContextTokens=32768, got %d", got)
	}
}

func TestMatrixC_OMLXRestartDrainAndFailureRollback(t *testing.T) {
	backend, err := NewOMLXBackend(OMLXConfig{
		BinaryPath:            "/usr/local/bin/omlx-fake",
		Host:                  "127.0.0.1",
		Port:                  18080,
		MaxConcurrentRequests: 3,
		MemoryGuardGB:         15,
	})
	if err != nil {
		t.Fatalf("new backend: %v", err)
	}

	// 1. Drains active requests (2 -> 1 -> 0) before Stop -> Start.
	var activeSeq atomic.Int32
	activeSeq.Store(3)
	var events []string
	var startedConfigs []OMLXConfig
	nextConc := 1
	nextGuard := 12

	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MaxConcurrentRequests: &nextConc,
		MemoryGuardGB:         &nextGuard,
	}, OMLXRestartTuningOptions{
		DrainTimeout: 2 * time.Second,
		PollInterval: 5 * time.Millisecond,
		ActiveRequests: func(context.Context) (int, error) {
			v := int(activeSeq.Add(-1))
			if v < 0 {
				v = 0
			}
			return v, nil
		},
		StopFn: func(context.Context) error {
			if activeSeq.Load() > 0 {
				t.Error("StopFn invoked before active requests drained to 0")
			}
			events = append(events, "stop")
			return nil
		},
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			events = append(events, "start")
			startedConfigs = append(startedConfigs, cfg)
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	})
	if err != nil {
		t.Fatalf("expected clean restart tuning, got %v", err)
	}
	if len(events) != 2 || events[0] != "stop" || events[1] != "start" {
		t.Fatalf("expected [stop, start], got %v", events)
	}
	cur := backend.CurrentRestartTuning()
	if cur.MaxConcurrentRequests != 1 || cur.MemoryGuardGB != 12 {
		t.Fatalf("expected updated tuning conc=1 guard=12, got %+v", cur)
	}

	// 2. If Start fails under new config, immediately roll back and restart with previous config!
	badConc := 2
	badGuard := 8
	var rollbackStarts []OMLXConfig
	attempts := 0
	err = backend.ApplyRuntimeRestartTuning(context.Background(), nil, OMLXRestartTuningPatch{
		MaxConcurrentRequests: &badConc,
		MemoryGuardGB:         &badGuard,
	}, OMLXRestartTuningOptions{
		ActiveRequests: func(context.Context) (int, error) { return 0, nil },
		StopFn:         func(context.Context) error { return nil },
		StartFn: func(_ context.Context, cfg OMLXConfig, _ map[string]string) error {
			attempts++
			rollbackStarts = append(rollbackStarts, cfg)
			if attempts == 1 {
				return errors.New("omlx exited with OOM on new guard")
			}
			return nil
		},
		HealthFn: func(context.Context) bool { return true },
	})
	if err == nil {
		t.Fatal("expected error when new restart config fails")
	}
	if len(rollbackStarts) != 2 || rollbackStarts[0].MemoryGuardGB != 8 || rollbackStarts[1].MemoryGuardGB != 12 {
		t.Fatalf("expected failed start(8) followed by rollback start(12), got %+v", rollbackStarts)
	}
	afterRB := backend.CurrentRestartTuning()
	if afterRB.MaxConcurrentRequests != 1 || afterRB.MemoryGuardGB != 12 {
		t.Fatalf("expected previous config restored (conc=1, guard=12), got %+v", afterRB)
	}
}
