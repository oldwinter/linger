package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestScrapeEngineTelemetryRefreshesStaleNonEmptyKeyAndBacksOffOn401(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	deployDir := filepath.Join(stateDir, "deploy", "spark")
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	staleKeyFile := filepath.Join(stateDir, "stale-index-key")
	if err := os.WriteFile(staleKeyFile, []byte("stale-key-v1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("fresh-key-v2\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var expectedKey atomic.Value
	expectedKey.Store("fresh-key-v2")
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+expectedKey.Load().(string) {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = io.WriteString(w, "llamacpp:requests_processing 0\n")
			return
		}
		_, _ = io.WriteString(w, `[{"id":0,"is_processing":false,"n_ctx":4096}]`)
	}))
	defer server.Close()

	deployRecordJSON, err := json.Marshal(map[string]any{
		"id": "spark-x2.6-4b",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": server.URL + "/v1", "model": "Spark-X2.6-4B"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "spark-x2.6-4b.json"), deployRecordJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, stateDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "spark-x2.6-4b",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     server.URL + "/v1",
				"api_key_file": staleKeyFile,
			},
		},
	})

	// 1. Stale non-empty key in api_key_file gets 401, forces re-read from deployDir
	// (same endpoint), retries once with fresh-key-v2, and succeeds.
	now := time.Date(2026, 12, 22, 5, 0, 0, 0, time.UTC)
	lib := &Library{stateDirectory: stateDir, now: func() time.Time { return now }}
	snap, err := lib.ScrapeEngineTelemetry(context.Background())
	if err != nil {
		t.Fatalf("ScrapeEngineTelemetry error: %v", err)
	}
	if len(snap.Models) != 1 || !snap.Models[0].SlotsAvailable || !snap.Models[0].MetricsAvailable {
		t.Fatalf("expected refreshed scrape success, got %+v", snap.Models)
	}

	// 2. When server rotates to an unknown key, scrape enters auth backoff so the
	// immediate next scrape makes 0 HTTP requests.
	expectedKey.Store("unwritten-key-v3")
	if err := os.WriteFile(staleKeyFile, []byte("fresh-key-v2\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	snap2, _ := lib.ScrapeEngineTelemetry(context.Background())
	if len(snap2.Models) != 1 || snap2.Models[0].SlotsReason != "unauthorized" {
		t.Fatalf("expected unauthorized on v3, got %+v", snap2.Models)
	}
	hitsAfterFail := hits.Load()
	now = now.Add(5 * time.Second)
	snap3, _ := lib.ScrapeEngineTelemetry(context.Background())
	if hits.Load() != hitsAfterFail {
		t.Fatalf("expected 0 HTTP requests during auth backoff, got %d extra", hits.Load()-hitsAfterFail)
	}
	if len(snap3.Models) != 1 || snap3.Models[0].SlotsReason != "unauthorized" {
		t.Fatalf("expected backoff unauthorized reason, got %+v", snap3.Models)
	}

	// 3. Cross-port endpoint mismatch in lookupEndpointBoundDeployAuth must NOT return another port's key.
	if _, crossKey := lookupEndpointBoundDeployAuth(stateDir, "spark-x2.6-4b", "http://127.0.0.1:19999/v1"); crossKey != "" {
		t.Fatalf("cross-port lookupEndpointBoundDeployAuth = %q, want empty", crossKey)
	}
}

func TestResolveEngineTelemetryTargetsFallsBackToDeployAuthWhenAPIKeyFileMissing(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	deployDir := filepath.Join(stateDir, "deploy", "spark")
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("deploy-fallback-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	deployRecordJSON, err := json.Marshal(map[string]any{
		"id": "spark-x2.6-4b-q4km:Q4_K_M",
		"plan": map[string]any{
			"endpoint": map[string]any{
				"base_url": "http://127.0.0.1:18100/v1",
				"model":    "Spark-X2.6-4B-Q4_K_M",
			},
			"service": map[string]any{
				"deploy_dir": deployDir,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "spark-x2.6-4b-q4km_Q4_K_M.json"), deployRecordJSON, 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, stateDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       "spark-x2.6-4b-q4km:Q4_K_M",
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": "http://127.0.0.1:18100/v1",
				// api_key_file intentionally omitted to verify deploy-record fallback
			},
		},
	})

	targets := resolveEngineTelemetryTargets(stateDir)
	if len(targets) != 1 {
		t.Fatalf("len(targets) = %d, want 1", len(targets))
	}
	if targets[0].apiKey != "deploy-fallback-secret" {
		t.Fatalf("targets[0].apiKey = %q, want deploy-fallback-secret", targets[0].apiKey)
	}
}

func TestEndpointBoundDeployAuthMatchesModelAndEndpointAndAbortsOnPortMove(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	deployA := filepath.Join(stateDir, "deploy", "model-a")
	deployB := filepath.Join(stateDir, "deploy", "model-b")
	modelsDir := filepath.Join(stateDir, "library", "models")
	for _, dir := range []string{deployA, deployB, modelsDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(deployA, "api-key"), []byte("secret-a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployB, "api-key"), []byte("secret-b\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	recA, _ := json.Marshal(map[string]any{
		"id": "model-a",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18200/v1", "model": "Model-A", "pi_model": "localmodels-lib-a/Model-A"},
			"service":  map[string]any{"deploy_dir": deployA},
		},
	})
	recB, _ := json.Marshal(map[string]any{
		"id": "model-b",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18200/v1", "model": "Model-B", "gateway_model": "gw-model-b"},
			"service":  map[string]any{"deploy_dir": deployB},
		},
	})
	if err := os.WriteFile(filepath.Join(modelsDir, "a.json"), recA, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(modelsDir, "b.json"), recB, 0o600); err != nil {
		t.Fatal(err)
	}

	// Multiple records sharing one endpoint must resolve strictly by model/alias + endpoint.
	if _, key := lookupEndpointBoundDeployAuth(stateDir, "localmodels-lib-a/Model-A", "http://127.0.0.1:18200/v1"); key != "secret-a" {
		t.Fatalf("model A key = %q, want secret-a", key)
	}
	if _, key := lookupEndpointBoundDeployAuth(stateDir, "gw-model-b", "http://127.0.0.1:18200/v1"); key != "secret-b" {
		t.Fatalf("model B key = %q, want secret-b", key)
	}
	if _, key := lookupEndpointBoundDeployAuth(stateDir, "unknown-model", "http://127.0.0.1:18200/v1"); key != "" {
		t.Fatalf("unknown model on shared endpoint = %q, want empty", key)
	}

	// Port-move + reused api_key_file: when a model moves to a new port while a scrape
	// against the old port encounters 401, the old port must NEVER receive the new port's key.
	moveDir := t.TempDir()
	sharedDeploy := filepath.Join(moveDir, "deploy", "spark")
	moveModelsDir := filepath.Join(moveDir, "library", "models")
	if err := os.MkdirAll(sharedDeploy, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(moveModelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	sharedKeyPath := filepath.Join(sharedDeploy, "api-key")
	if err := os.WriteFile(sharedKeyPath, []byte("old-port-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var leakedNewKey atomic.Bool
	var movedOnce sync.Once
	newServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `[]`)
	}))
	defer newServer.Close()

	oldServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer new-port-secret" {
			leakedNewKey.Store(true)
		}
		movedOnce.Do(func() {
			// Simulate redeployment moving the model to newServer while reusing sharedKeyPath.
			_ = os.WriteFile(sharedKeyPath, []byte("new-port-secret\n"), 0o600)
			movedRec, _ := json.Marshal(map[string]any{
				"id": "spark-move",
				"plan": map[string]any{
					"endpoint": map[string]any{"base_url": newServer.URL + "/v1", "model": "Spark-Move"},
					"service":  map[string]any{"deploy_dir": sharedDeploy},
				},
			})
			_ = os.WriteFile(filepath.Join(moveModelsDir, "spark-move.json"), movedRec, 0o600)
			writeRuntimeIndex(t, moveDir, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{
					map[string]any{
						"id":           "spark-move",
						"state":        "loaded",
						"pool":         "unified",
						"engine":       "llama.cpp",
						"base_url":     newServer.URL + "/v1",
						"api_key_file": sharedKeyPath,
					},
				},
			})
		})
		http.Error(w, "Invalid API Key", http.StatusUnauthorized)
	}))
	defer oldServer.Close()

	origRec, _ := json.Marshal(map[string]any{
		"id": "spark-move",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": oldServer.URL + "/v1", "model": "Spark-Move"},
			"service":  map[string]any{"deploy_dir": sharedDeploy},
		},
	})
	if err := os.WriteFile(filepath.Join(moveModelsDir, "spark-move.json"), origRec, 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, moveDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "spark-move",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     oldServer.URL + "/v1",
				"api_key_file": sharedKeyPath,
			},
		},
	})

	lib := &Library{stateDirectory: moveDir, now: time.Now}
	_, _ = lib.ScrapeEngineTelemetry(context.Background())
	if leakedNewKey.Load() {
		t.Fatal("old port received new-port-secret after model moved ports reusing api_key_file")
	}
}

func TestScrapeEngineTelemetryBacksOffAllFailedKeysAcrossSources(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	deployDir := filepath.Join(stateDir, "deploy", "spark")
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	indexKeyFile := filepath.Join(stateDir, "index-key")
	// Index has stale key A; deploy record has distinct stale key B.
	if err := os.WriteFile(indexKeyFile, []byte("stale-key-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("stale-key-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var expectedKey atomic.Value
	expectedKey.Store("valid-key-C")
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.Header.Get("Authorization") != "Bearer "+expectedKey.Load().(string) {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/metrics" {
			_, _ = io.WriteString(w, "llamacpp:requests_processing 0\n")
			return
		}
		_, _ = io.WriteString(w, `[{"id":0,"is_processing":false,"n_ctx":4096}]`)
	}))
	defer server.Close()

	deployRec, _ := json.Marshal(map[string]any{
		"id": "spark-both-stale",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": server.URL + "/v1", "model": "Spark-Both"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	if err := os.WriteFile(filepath.Join(modelsDir, "spark-both.json"), deployRec, 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, stateDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "spark-both-stale",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     server.URL + "/v1",
				"api_key_file": indexKeyFile,
			},
		},
	})

	now := time.Date(2026, 12, 22, 6, 0, 0, 0, time.UTC)
	lib := &Library{stateDirectory: stateDir, now: func() time.Time { return now }}
	snap1, _ := lib.ScrapeEngineTelemetry(context.Background())
	if len(snap1.Models) != 1 || snap1.Models[0].SlotsReason != "unauthorized" {
		t.Fatalf("round 1 expected unauthorized, got %+v", snap1.Models)
	}
	hitsAfterRound1 := hits.Load()

	// Round 2 reads stale-key-A again: BOTH A and B must remain backed off (0 new HTTP hits!).
	now = now.Add(5 * time.Second)
	snap2, _ := lib.ScrapeEngineTelemetry(context.Background())
	if hits.Load() != hitsAfterRound1 {
		t.Fatalf("round 2 broke backoff on stale-key-A after stale-key-B failed: extra hits=%d", hits.Load()-hitsAfterRound1)
	}
	if len(snap2.Models) != 1 || snap2.Models[0].SlotsReason != "unauthorized" {
		t.Fatalf("round 2 expected unauthorized, got %+v", snap2.Models)
	}

	// Once ONLY the deploy api-key rotates to valid-key-C (leaving indexKeyFile stale
	// at stale-key-A!), backoff lifts immediately, round 3 succeeds with valid-key-C,
	// and round 4 reuses the preferred deploy source directly without hitting stale-key-A.
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("valid-key-C\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	now = now.Add(5 * time.Second)
	snap3, _ := lib.ScrapeEngineTelemetry(context.Background())
	if len(snap3.Models) != 1 || !snap3.Models[0].SlotsAvailable || !snap3.Models[0].MetricsAvailable {
		t.Fatalf("round 3 expected immediate refreshed success on deploy-only rotation, got %+v", snap3.Models)
	}
	hitsAfterRound3 := hits.Load()
	now = now.Add(5 * time.Second)
	snap4, _ := lib.ScrapeEngineTelemetry(context.Background())
	if len(snap4.Models) != 1 || !snap4.Models[0].SlotsAvailable || !snap4.Models[0].MetricsAvailable {
		t.Fatalf("round 4 expected preferred deploy source success, got %+v", snap4.Models)
	}
	// Exactly 2 requests (/slots + /metrics) with valid-key-C — zero wasted 401 on stale-key-A!
	if gotExtra := hits.Load() - hitsAfterRound3; gotExtra != 2 {
		t.Fatalf("round 4 hits = %d, want 2 (preferred deploy key without retrying stale index key)", gotExtra)
	}
}

func TestStrictTripleMatchingAcrossProbeLookupOMLXAndTelemetryKeyPath(t *testing.T) {
	t.Parallel()

	// 1. Sanitized-filename collision ("foo:bar" vs "foo/bar") must NOT match in lookupDeployAuth.
	stateDir := t.TempDir()
	deployDir := filepath.Join(stateDir, "deploy", "foo")
	modelsDir := filepath.Join(stateDir, "library", "models")
	if err := os.MkdirAll(deployDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(modelsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(deployDir, "api-key"), []byte("foo-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rec, _ := json.Marshal(map[string]any{
		"id": "foo:bar",
		"plan": map[string]any{
			"endpoint": map[string]any{"base_url": "http://127.0.0.1:18300/v1", "model": "Foo-Bar"},
			"service":  map[string]any{"deploy_dir": deployDir},
		},
	})
	if err := os.WriteFile(filepath.Join(modelsDir, "foo_bar.json"), rec, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, key := lookupDeployAuth(stateDir, "foo:bar", "http://127.0.0.1:18300/v1"); key != "foo-secret" {
		t.Fatalf("exact id+url lookup = %q, want foo-secret", key)
	}
	if _, key := lookupDeployAuth(stateDir, "foo/bar", "http://127.0.0.1:18300/v1"); key != "" {
		t.Fatalf("sanitized-collision id lookup = %q, want empty", key)
	}
	if _, key := lookupDeployAuth(stateDir, "foo:bar", "http://127.0.0.1:18399/v1"); key != "" {
		t.Fatalf("mismatched port lookup = %q, want empty", key)
	}

	// 2. Library.lookupProbeAuth and OMLXBackend.LookupProbeAuth require BOTH endpoint AND model.
	lib := &Library{
		specs: []DirectPiModelSpec{{
			Provider: "localmodels-lib-spark",
			Model:    "Spark-X2.6-4B",
			PiModel:  "localmodels-lib-spark/Spark-X2.6-4B",
			BaseURL:  "http://127.0.0.1:18301/v1",
			APIKey:   "spec-secret",
		}},
	}
	if _, _, ok := lib.lookupProbeAuth(wire.LocalModel{ID: "other", PiModel: "localmodels-lib-other/Other"}, "http://127.0.0.1:18301/v1"); ok {
		t.Fatal("Library.lookupProbeAuth must not match unrelated model sharing endpoint URL")
	}
	if _, _, ok := lib.lookupProbeAuth(wire.LocalModel{ID: "Spark-X2.6-4B", PiModel: "localmodels-lib-spark/Spark-X2.6-4B"}, "http://127.0.0.1:18399/v1"); ok {
		t.Fatal("Library.lookupProbeAuth must not match known model on different endpoint URL")
	}
	if _, key, ok := lib.lookupProbeAuth(wire.LocalModel{ID: "Spark-X2.6-4B", PiModel: "localmodels-lib-spark/Spark-X2.6-4B"}, "http://127.0.0.1:18301/v1"); !ok || key != "spec-secret" {
		t.Fatalf("Library.lookupProbeAuth exact match = (%q, %v), want (spec-secret, true)", key, ok)
	}

	omlx := &OMLXBackend{
		baseURL:      "http://127.0.0.1:18302",
		apiKey:       "omlx-secret",
		servedModels: map[string]string{"qwen3-9b": "mlx-community/Qwen3.5-9B"},
	}
	if _, _, ok := omlx.LookupProbeAuth(wire.LocalModel{ID: "unrelated-model"}, "http://127.0.0.1:18302/v1"); ok {
		t.Fatal("OMLXBackend.LookupProbeAuth must not match unknown model sharing URL")
	}
	if _, _, ok := omlx.LookupProbeAuth(wire.LocalModel{ID: "qwen3-9b"}, "http://127.0.0.1:18399/v1"); ok {
		t.Fatal("OMLXBackend.LookupProbeAuth must not match known model on wrong port")
	}
	if served, key, ok := omlx.LookupProbeAuth(wire.LocalModel{ID: "qwen3-9b"}, "http://127.0.0.1:18302/v1"); !ok || key != "omlx-secret" || served != "mlx-community/Qwen3.5-9B" {
		t.Fatalf("OMLXBackend.LookupProbeAuth exact match = (%q, %q, %v)", served, key, ok)
	}

	// 3. engine_telemetry 401 refresh aborts immediately when api_key_file path shifts on disk.
	shiftDir := t.TempDir()
	keyPathOld := filepath.Join(shiftDir, "key-old")
	keyPathNew := filepath.Join(shiftDir, "key-new")
	if err := os.WriteFile(keyPathOld, []byte("old-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPathNew, []byte("new-path-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var sawShiftedKey atomic.Bool
	var shiftOnce sync.Once
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer new-path-secret" {
			sawShiftedKey.Store(true)
		}
		shiftOnce.Do(func() {
			writeRuntimeIndex(t, shiftDir, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{map[string]any{
					"id":           "spark-shift",
					"state":        "loaded",
					"pool":         "unified",
					"engine":       "llama.cpp",
					"base_url":     srvURL + "/v1",
					"api_key_file": keyPathNew,
				}},
			})
		})
		http.Error(w, "Invalid API Key", http.StatusUnauthorized)
	}))
	defer srv.Close()
	srvURL = srv.URL
	writeRuntimeIndex(t, shiftDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{map[string]any{
			"id":           "spark-shift",
			"state":        "loaded",
			"pool":         "unified",
			"engine":       "llama.cpp",
			"base_url":     srv.URL + "/v1",
			"api_key_file": keyPathOld,
		}},
	})
	shiftLib := &Library{stateDirectory: shiftDir, now: time.Now}
	_, _ = shiftLib.ScrapeEngineTelemetry(context.Background())
	if sawShiftedKey.Load() {
		t.Fatal("engine_telemetry retried old scrape using a shifted api_key_file path")
	}
}

func TestProbeAuthCallbackKeyPathBindingAndEmptyBaseHostTelemetryMismatch(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	keyOld := filepath.Join(dir, "key-old")
	if err := os.WriteFile(keyOld, []byte("secret-old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	lib := &Library{
		specs: []DirectPiModelSpec{{
			Provider:   "localmodels-lib-spark",
			Model:      "Spark-X2.6-4B",
			PiModel:    "localmodels-lib-spark/Spark-X2.6-4B",
			BaseURL:    "http://127.0.0.1:18399/v1",
			APIKeyFile: keyOld,
		}},
	}
	reqModel, apiKey, keyPath, ok := lib.lookupProbeAuthWithBinding(
		wire.LocalModel{ID: "Spark-X2.6-4B", PiModel: "localmodels-lib-spark/Spark-X2.6-4B"},
		"http://127.0.0.1:18399/v1",
	)
	if !ok || reqModel != "Spark-X2.6-4B" || apiKey != "secret-old" || keyPath != filepath.Clean(keyOld) {
		t.Fatalf("lookupProbeAuthWithBinding = (%q, %q, %q, %v), want non-empty cleaned keyPath", reqModel, apiKey, keyPath, ok)
	}

	// Empty baseURL with cross-port absolute slots/metrics URLs must reject
	// with host_mismatch and NEVER attach credentials across ports.
	target := buildEngineTelemetryTarget(
		"spark-cross-port",
		"llama.cpp",
		"unified",
		EngineTelemetryBasisRuntimeIndex,
		"",
		"",
		"http://127.0.0.1:18001/slots",
		"http://127.0.0.1:18002/metrics",
		keyOld,
	)
	if target.skipReason != "host_mismatch" {
		t.Fatalf("cross-port empty-baseURL skipReason = %q, want host_mismatch", target.skipReason)
	}
	if target.apiKey != "" {
		t.Fatalf("cross-port host_mismatch target must not attach apiKey, got %q", target.apiKey)
	}
	if loopbackSameHost("http://127.0.0.1:18002/metrics", "") {
		t.Fatal("loopbackSameHost with empty baseHost must return false")
	}
}

func TestAtomicSameLayerEndpointKeyBindingNeverCrossesEndpoints(t *testing.T) {
	t.Parallel()

	stateDir := t.TempDir()
	keyPathA := filepath.Join(stateDir, "key-for-endpoint-A")
	if err := os.WriteFile(keyPathA, []byte("secret-endpoint-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	const endpointA = "http://127.0.0.1:18401/v1"
	const endpointB = "http://127.0.0.1:18402/v1"
	writeRuntimeIndex(t, stateDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "spark-cross-layer",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     endpointA,
				"api_key_file": keyPathA,
				"pi_spec": map[string]any{
					"provider": "localmodels-lib-spark",
					"model":    "Spark-B",
					"pi_model": "localmodels-lib-spark/Spark-B",
					"base_url": endpointB,
				},
			},
		},
	})

	scan := readDiskModelRecords(stateDir)
	if len(scan.records) != 1 {
		t.Fatalf("readDiskModelRecords = %d, want 1", len(scan.records))
	}
	spec, ok := scan.records[0].toDirectPiSpec()
	if !ok {
		t.Fatal("toDirectPiSpec failed")
	}
	if spec.BaseURL != endpointB {
		t.Fatalf("spec.BaseURL = %q, want %q", spec.BaseURL, endpointB)
	}
	if spec.APIKeyFile != "" {
		t.Fatalf("toDirectPiSpec inherited endpointA key %q onto different endpointB", spec.APIKeyFile)
	}

	targets := resolveEngineTelemetryTargets(stateDir)
	if len(targets) != 1 {
		t.Fatalf("resolveEngineTelemetryTargets = %d, want 1", len(targets))
	}
	if !sameEndpointRoot(targets[0].baseURL, endpointB) {
		t.Fatalf("targets[0].baseURL = %q, want %q", targets[0].baseURL, endpointB)
	}
	if targets[0].apiKeyFile != "" || targets[0].apiKey != "" {
		t.Fatalf("engine_telemetry inherited endpointA key onto endpointB: file=%q key=%q", targets[0].apiKeyFile, targets[0].apiKey)
	}

	bindings := scan.records[0].resolveEndpointKeyBindings()
	if len(bindings) != 2 {
		t.Fatalf("resolveEndpointKeyBindings = %d bindings, want 2: %+v", len(bindings), bindings)
	}
	bBinding, aBinding := bindings[0], bindings[1]
	if !sameEndpointRoot(bBinding.baseURL, endpointB) || bBinding.apiKeyFile != "" || bBinding.requestModel != "Spark-B" {
		t.Fatalf("endpointB binding = %+v, want baseURL=%q empty apiKeyFile requestModel=Spark-B", bBinding, endpointB)
	}
	if !sameEndpointRoot(aBinding.baseURL, endpointA) || aBinding.apiKeyFile != filepath.Clean(keyPathA) || aBinding.requestModel != "spark-cross-layer" {
		t.Fatalf("endpointA binding = %+v, want baseURL=%q apiKeyFile=%q requestModel=spark-cross-layer", aBinding, endpointA, filepath.Clean(keyPathA))
	}
	if slices.Contains(aBinding.aliases, "Spark-B") || slices.Contains(aBinding.aliases, "localmodels-lib-spark/Spark-B") {
		t.Fatalf("endpointA binding inherited endpointB aliases: %+v", aBinding.aliases)
	}
}
