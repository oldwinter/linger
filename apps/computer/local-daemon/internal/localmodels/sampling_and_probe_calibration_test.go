package localmodels

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestClassifyLlamaPropsPrefersEnableThinkingForDualTemplates(t *testing.T) {
	t.Parallel()

	sparkTemplate := `{%- set enable_thinking = enable_thinking | default(true) -%}{%- if enable_thinking is true -%}{%- set resolved_reasoning_effort = reasoning_effort|default('high') -%}{%- if resolved_reasoning_effort not in ('high', 'low') -%}{{- raise_exception('Unexpected reasoning effort') -}}{%- endif -%}{%- endif -%}`
	got := classifyLlamaPropsThinkingControl(map[string]any{
		"chat_template": sparkTemplate,
	})
	if got != piThinkingControlQwenChatTemplate {
		t.Fatalf("classifyLlamaPropsThinkingControl(Spark dual template) = %q, want %q", got, piThinkingControlQwenChatTemplate)
	}

	pureEffort := `{%- set eff = reasoning_effort if reasoning_effort is defined else 'medium' -%}`
	if got := classifyLlamaPropsThinkingControl(map[string]any{"chat_template": pureEffort}); got != piThinkingControlReasoningEffortNone {
		t.Fatalf("classifyLlamaPropsThinkingControl(pure reasoning_effort) = %q, want %q", got, piThinkingControlReasoningEffortNone)
	}
}

func TestConcurrencyProbeV3CalibratedThresholdPromotesPrefillContendedParallelAndRejectsSerialized(t *testing.T) {
	t.Parallel()

	runWithRatio := func(t *testing.T, baseline, parallel time.Duration) (uint64, bool) {
		t.Helper()
		clock := newTestClock(time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC))
		var completions atomic.Int32
		bothArrived := make(chan struct{})
		var closeBarrier sync.Once
		releaseBarrier := func() { closeBarrier.Do(func() { close(bothArrived) }) }
		clockAdvanced := make(chan struct{})
		var advanceOnce sync.Once

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/v1/models":
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, `{"data":[]}`)
			case "/v1/chat/completions":
				_, _ = io.Copy(io.Discard, r.Body)
				n := completions.Add(1)
				if n == 1 {
					clock.Advance(baseline)
				} else {
					if n == 3 {
						releaseBarrier()
					}
					select {
					case <-bothArrived:
					case <-r.Context().Done():
						return
					}
					advanceOnce.Do(func() {
						clock.Advance(parallel)
						close(clockAdvanced)
					})
					<-clockAdvanced
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"OK"}}]}`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer server.Close()
		defer server.CloseClientConnections()
		defer releaseBarrier()

		prober := newConcurrencyProber("", "")
		prober.now = clock.Now
		prober.cfg.promptWords = unifiedLightProbePromptWords
		prober.cfg.minOverheadMargin = 2 * time.Second
		return prober.probe(context.Background(), testModel, server.URL+"/v1", 2)
	}

	// Observed Apple Silicon llama-server -np 4 ratio (1476ms / 1044ms = 1.41x)
	// reflects true 2-slot decode batching with shared prefill compute and must promote to 2.
	if detected, measured := runWithRatio(t, 1000*time.Millisecond, 1410*time.Millisecond); detected != 2 || !measured {
		t.Fatalf("1.41x parallel probe = (%d, %v), want (2, true)", detected, measured)
	}

	// Truly serialized single-slot execution (~1.95x) must stay at 1.
	if detected, measured := runWithRatio(t, 1000*time.Millisecond, 1950*time.Millisecond); detected != 1 || !measured {
		t.Fatalf("1.95x serialized probe = (%d, %v), want (1, true)", detected, measured)
	}

	// Small baselines (9ms, 10ms, 20ms) with strictly serialized 2.0x must NOT
	// falsely promote to 2: relative noise cap applies uniformly without a 10ms cliff.
	for _, baseMs := range []int{9, 10, 20} {
		base := time.Duration(baseMs) * time.Millisecond
		if detected, measured := runWithRatio(t, base, 2*base); detected != 1 || !measured {
			t.Fatalf("%dms serialized 2.0x probe = (%d, %v), want (1, true)", baseMs, detected, measured)
		}
	}
}

func TestApplyCachedThinkingControlsPreservesNoneEffortAcrossRefreshes(t *testing.T) {
	t.Parallel()

	lib := &Library{
		thinkingControls: map[string]string{},
	}
	spec := DirectPiModelSpec{
		Provider:      "localmodels-lib-spark",
		Model:         "Spark-X2.6-4B-Q4_K_M",
		PiModel:       "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
		Name:          "Spark-X2.6 4B (Q4_K_M)",
		BaseURL:       "http://127.0.0.1:18100/v1",
		Efforts:       []string{"low", "medium", "high"},
		DefaultEffort: "low",
	}
	lib.thinkingControls[localThinkingControlKey(spec)] = piThinkingControlQwenChatTemplate

	// Simulate secondary refresh where thinkingControls is already cached.
	enriched := lib.applyCachedThinkingControls([]DirectPiModelSpec{spec})
	if len(enriched) != 1 {
		t.Fatalf("len(enriched) = %d, want 1", len(enriched))
	}
	if enriched[0].ThinkingControl != piThinkingControlQwenChatTemplate {
		t.Fatalf("ThinkingControl = %q, want %q", enriched[0].ThinkingControl, piThinkingControlQwenChatTemplate)
	}
	if !specAllowsThinkingLevel(enriched[0].Efforts, "off") {
		t.Fatalf("secondary refresh dropped none/off from Efforts: %v", enriched[0].Efforts)
	}
}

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
	lib := &Library{stateDir: stateDir, now: func() time.Time { return now }}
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

	lib := &Library{stateDir: moveDir, now: time.Now}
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
	lib := &Library{stateDir: stateDir, now: func() time.Time { return now }}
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
	shiftLib := &Library{stateDir: shiftDir, now: time.Now}
	_, _ = shiftLib.ScrapeEngineTelemetry(context.Background())
	if sawShiftedKey.Load() {
		t.Fatal("engine_telemetry retried old scrape using a shifted api_key_file path")
	}
}

func TestConcurrencyProbeVersion5InvalidatesV4Cache(t *testing.T) {
	t.Parallel()

	if concurrencyProbeVersion < 5 {
		t.Fatalf("concurrencyProbeVersion = %d, want >= 5", concurrencyProbeVersion)
	}
	cache := newProbeCache(t.TempDir())
	v4FP := probeFingerprint{
		ModelID:               "spark-v4",
		ConfiguredConcurrency: 2,
		ProbeVersion:          4,
	}
	cache.put(v4FP, 2, time.Now().UTC())
	v5FP := v4FP
	v5FP.ProbeVersion = concurrencyProbeVersion
	if _, ok := cache.get(v5FP); ok {
		t.Fatal("stale ProbeVersion=4 cache entry must miss under concurrencyProbeVersion >= 5")
	}
}

func TestProbeAuthCallbackKeyPathDriftAndEmptyBaseHostTelemetryMismatch(t *testing.T) {
	t.Parallel()

	// 1. P1-4: Library.lookupProbeAuthWithBinding returns non-empty cleaned keyPath
	//    from spec.APIKeyFile, and concurrencyProber.probeModel aborts when keyPath
	//    drifts mid-probe (instead of treating callback bindings as always valid).
	dir := t.TempDir()
	keyOld := filepath.Join(dir, "key-old")
	keyNew := filepath.Join(dir, "key-new")
	if err := os.WriteFile(keyOld, []byte("secret-old\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyNew, []byte("secret-new\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var lib *Library
	var driftOnce sync.Once
	var chatCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			driftOnce.Do(func() {
				lib.mu.Lock()
				lib.specs[0].APIKeyFile = keyNew
				lib.mu.Unlock()
			})
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"Spark-X2.6-4B"}]}`)
			return
		}
		chatCalls.Add(1)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer srv.Close()

	lib = &Library{
		specs: []DirectPiModelSpec{{
			Provider:   "localmodels-lib-spark",
			Model:      "Spark-X2.6-4B",
			PiModel:    "localmodels-lib-spark/Spark-X2.6-4B",
			BaseURL:    srv.URL + "/v1",
			APIKeyFile: keyOld,
		}},
	}
	reqModel, apiKey, keyPath, ok := lib.lookupProbeAuthWithBinding(
		wire.LocalModel{ID: "Spark-X2.6-4B", PiModel: "localmodels-lib-spark/Spark-X2.6-4B"},
		srv.URL+"/v1",
	)
	if !ok || reqModel != "Spark-X2.6-4B" || apiKey != "secret-old" || keyPath != filepath.Clean(keyOld) {
		t.Fatalf("lookupProbeAuthWithBinding = (%q, %q, %q, %v), want non-empty cleaned keyPath", reqModel, apiKey, keyPath, ok)
	}

	prober := newConcurrencyProber(t.TempDir(), "")
	prober.authLookup = lib.lookupProbeAuth
	prober.authLookupWithBinding = lib.lookupProbeAuthWithBinding
	prober.cfg.readinessPollInterval = 1 * time.Millisecond
	detected, measured := prober.probeModel(
		context.Background(),
		wire.LocalModel{ID: "Spark-X2.6-4B", PiModel: "localmodels-lib-spark/Spark-X2.6-4B"},
		srv.URL+"/v1",
		2,
		16,
	)
	if measured || detected != 0 {
		t.Fatalf("probeModel with drifting callback keyPath = (%d, %v), want (0, false)", detected, measured)
	}
	if chatCalls.Load() != 0 {
		t.Fatalf("probeModel issued %d chat requests after callback keyPath drifted, want 0", chatCalls.Load())
	}

	// 2. P1-4: Empty baseURL with cross-port absolute slots/metrics URLs must reject
	//    with host_mismatch and NEVER attach credentials across ports.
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

func TestConcurrencyProbeReusesPiSpecAPIKeyFileAndReprobesAfterBindingChange(t *testing.T) {
	t.Parallel()

	// 1. P2-2: Multi-slot loaded model whose key path is ONLY registered under
	//    runtime-index `pi_spec.api_key_file` (no top-level `api_key_file` and no
	//    deploy-record copy) MUST pass verifyProbeDiskBinding and probe cleanly to 2.
	stateDir := t.TempDir()
	keyPath := filepath.Join(stateDir, "pi-spec-only-key")
	if err := os.WriteFile(keyPath, []byte("pi-spec-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer pi-spec-secret" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"Spark-PiSpec"}]}`)
			return
		}
		time.Sleep(15 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer srv.Close()

	writeRuntimeIndex(t, stateDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       "spark-pispec-only",
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": srv.URL + "/v1",
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-spark",
					"model":        "Spark-PiSpec",
					"pi_model":     "localmodels-lib-spark/Spark-PiSpec",
					"base_url":     srv.URL + "/v1",
					"api_key_file": keyPath,
				},
			},
		},
	})

	key, resolvedPath := lookupRuntimeIndexAuthWithPath(stateDir, "spark-pispec-only", srv.URL+"/v1")
	if key != "pi-spec-secret" || resolvedPath != filepath.Clean(keyPath) {
		t.Fatalf("lookupRuntimeIndexAuthWithPath(pi_spec only) = (%q, %q), want (pi-spec-secret, %q)", key, resolvedPath, filepath.Clean(keyPath))
	}
	if !verifyProbeDiskBinding(stateDir, "spark-pispec-only", srv.URL+"/v1", keyPath) {
		t.Fatal("verifyProbeDiskBinding rejected valid pi_spec.api_key_file entry")
	}

	lib := &Library{
		stateDir: stateDir,
		specs: []DirectPiModelSpec{{
			Provider:   "localmodels-lib-spark",
			Model:      "Spark-PiSpec",
			PiModel:    "localmodels-lib-spark/Spark-PiSpec",
			BaseURL:    srv.URL + "/v1",
			APIKeyFile: keyPath,
		}},
		probes:       make(map[string]*activeProbe),
		probeUnknown: make(map[string]probeTarget),
		now:          time.Now,
	}
	prober := newConcurrencyProber(t.TempDir(), stateDir)
	prober.authLookup = lib.lookupProbeAuth
	prober.authLookupWithBinding = lib.lookupProbeAuthWithBinding
	prober.cfg.readinessPollInterval = 1 * time.Millisecond
	lib.prober = prober

	model := wire.LocalModel{
		ID:      "spark-pispec-only",
		PiModel: "localmodels-lib-spark/Spark-PiSpec",
		Engine:  "llama.cpp",
		State:   "loaded",
		Pool:    "unified",
	}
	detected, measured, bindingInvalidated := prober.probeModelWithStatus(context.Background(), model, srv.URL+"/v1", 2, 16)
	if !measured || detected != 2 || bindingInvalidated {
		t.Fatalf("probeModelWithStatus(pi_spec only) = (%d, %v, %v), want (2, true, false)", detected, measured, bindingInvalidated)
	}

	// 2. P2-2: Changing authKeyPath on the same probeFingerprint evicts stale
	//    probeUnknown entries so the model is re-probed cleanly instead of staying unknown.
	keyPathNew := filepath.Join(stateDir, "pi-spec-key-rotated")
	if err := os.WriteFile(keyPathNew, []byte("pi-spec-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	conc := uint64(2)
	model.Concurrency = &conc
	model.Endpoint = &wire.LocalModelEndpoint{BaseURL: srv.URL + "/v1"}
	fp := probeFingerprintFor("1.0.0", model)
	lib.probeUnknown[model.ID] = probeTarget{
		fp:          fp,
		baseURL:     srv.URL + "/v1",
		authKeyPath: filepath.Clean(keyPath),
	}
	lib.specs[0].APIKeyFile = keyPathNew
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	lib.ctx = ctx
	snap := wire.LocalModelsSnapshot{
		Available:   true,
		ToolVersion: "1.0.0",
		Models:      []wire.LocalModel{model},
	}
	lib.reconcileProbes(ctx, &snap)
	lib.mu.Lock()
	_, stillUnknown := lib.probeUnknown[model.ID]
	_, probeStarted := lib.probes[model.ID]
	lib.mu.Unlock()
	cancel()
	lib.wg.Wait()
	if stillUnknown {
		t.Fatal("stale probeUnknown entry was not evicted after authKeyPath changed on same fingerprint")
	}
	if !probeStarted {
		t.Fatal("expected concurrency probe to re-start after authKeyPath changed")
	}
}

func TestConcurrencyProbeStableEmptyOrMissingKeyFileDoesNotLoopRefresh(t *testing.T) {
	t.Parallel()

	// P1-1: Dual-slot llama.cpp model with bound PiSpec whose runtime-index key
	// file is stably empty (or missing) and has no deploy-record copy must NOT
	// misclassify the stable empty file as binding drift or enter an infinite
	// probeUnknown -> Refresh loop.
	for _, tc := range []struct {
		name        string
		createEmpty bool
	}{
		{name: "stable_empty_key_file", createEmpty: true},
		{name: "stable_missing_key_file", createEmpty: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			keyPath := filepath.Join(fake.state, "empty-or-missing-key")
			if tc.createEmpty {
				if err := os.WriteFile(keyPath, []byte(""), 0o600); err != nil {
					t.Fatal(err)
				}
			}

			var serverHits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				serverHits.Add(1)
				http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			}))
			defer srv.Close()

			writeRuntimeIndex(t, fake.state, map[string]any{
				"schema": runtimeIndexSchemaV1,
				"models": []any{
					map[string]any{
						"id":       testModel,
						"state":    "loaded",
						"pool":     "unified",
						"engine":   "llama.cpp",
						"base_url": srv.URL + "/v1",
						"pi_spec": map[string]any{
							"provider":     "localmodels-lib-qwen3-4b-q4-k-m",
							"model":        "Qwen3-4B",
							"pi_model":     "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B",
							"base_url":     srv.URL + "/v1",
							"api_key_file": keyPath,
						},
					},
				},
			})

			// Metadata path check must recognize the stable empty/missing path as valid.
			if !verifyProbeDiskBinding(fake.state, testModel, srv.URL+"/v1", keyPath) {
				t.Fatalf("verifyProbeDiskBinding(%s) = false, want true (path metadata unchanged)", tc.name)
			}

			row := loadedModelWithConcurrency(srv.URL, "llama.cpp", 2)
			row["pool"] = "unified"
			fake.write("status.json", status(row))
			record := &recorder{}
			lib := newProbeTestLibrary(t, fake, t.TempDir(), record)
			lib.progressInterval = time.Hour
			lib.prober.cfg.readinessPollInterval = 1 * time.Millisecond
			lib.prober.cfg.readinessTimeout = 50 * time.Millisecond

			// First Refresh starts one probe; once it sees 401 with unchanged metadata
			// path, it records probeUnknown and runs one final Refresh that settles to
			// State="loaded", Concurrency=nil (never looping Refresh).
			_ = lib.Refresh(context.Background())
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				snap := lib.Snapshot()
				if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].ConcurrencyProbing == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			settled := lib.Snapshot()
			if len(settled.Models) != 1 || settled.Models[0].State != "loaded" || settled.Models[0].Concurrency != nil {
				t.Fatalf("settled snapshot = %+v, want single loaded model with nil concurrency", settled.Models)
			}
			lib.mu.Lock()
			_, markedUnknown := lib.probeUnknown[testModel]
			activeCount := len(lib.probes)
			lib.mu.Unlock()
			if !markedUnknown {
				t.Fatalf("expected %s to be recorded in probeUnknown instead of treated as binding drift", tc.name)
			}
			if activeCount != 0 {
				t.Fatalf("active probes = %d, want 0 after settling", activeCount)
			}

			// Verify zero further HTTP probes or refreshes occur across 150ms + explicit Refresh calls.
			hitsAfterSettle := serverHits.Load()
			time.Sleep(150 * time.Millisecond)
			for i := 0; i < 2; i++ {
				snapNext := lib.Refresh(context.Background())
				if len(snapNext.Models) != 1 || snapNext.Models[0].State != "loaded" || snapNext.Models[0].Concurrency != nil {
					t.Fatalf("refresh %d snapshot = %+v, want stable loaded with nil concurrency", i, snapNext.Models)
				}
			}
			if serverHits.Load() != hitsAfterSettle {
				t.Fatalf("extra HTTP probes (%d) fired after settling for stable %s", serverHits.Load()-hitsAfterSettle, tc.name)
			}
		})
	}
}

func TestConcurrencyProbeFirstLoadPiSpecOnlyWithoutPrepopulatedSpecs(t *testing.T) {
	t.Parallel()

	// P2-1: On first load, reconcileProbes runs BEFORE l.specs is populated.
	// With runtime-index containing ONLY pi_spec.api_key_file (no deploy copy
	// and fresh Library with l.specs == nil), the probe MUST resolve the valid
	// key directly from runtime-index, measure detected=2, and leave probeUnknown empty.
	fake := newFakeTool(t)
	keyPath := filepath.Join(fake.state, "first-load-pispec-key")
	if err := os.WriteFile(keyPath, []byte("first-load-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer first-load-secret" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"Qwen3-4B"}]}`)
			return
		}
		time.Sleep(15 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer srv.Close()

	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       testModel,
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": srv.URL + "/v1",
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-qwen3-4b-q4-k-m",
					"model":        "Qwen3-4B",
					"pi_model":     "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B",
					"base_url":     srv.URL + "/v1",
					"api_key_file": keyPath,
				},
			},
		},
	})

	row := loadedModelWithConcurrency(srv.URL, "llama.cpp", 2)
	row["pool"] = "unified"
	fake.write("status.json", status(row))
	record := &recorder{}
	lib := newProbeTestLibrary(t, fake, t.TempDir(), record)
	lib.progressInterval = time.Hour
	lib.prober.cfg.readinessPollInterval = 1 * time.Millisecond

	// Confirm lib.specs starts completely empty before first Refresh.
	lib.mu.Lock()
	initialSpecsLen := len(lib.specs)
	lib.mu.Unlock()
	if initialSpecsLen != 0 {
		t.Fatalf("expected empty lib.specs before first load, got %d", initialSpecsLen)
	}

	_ = lib.Refresh(context.Background())
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		snap := lib.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].Concurrency != nil && *snap.Models[0].Concurrency == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	finalSnap := lib.Snapshot()
	if len(finalSnap.Models) != 1 || finalSnap.Models[0].State != "loaded" || finalSnap.Models[0].Concurrency == nil || *finalSnap.Models[0].Concurrency != 2 {
		t.Fatalf("first-load pi_spec-only snapshot = %+v, want loaded with concurrency=2", finalSnap.Models)
	}
	lib.mu.Lock()
	_, markedUnknown := lib.probeUnknown[testModel]
	lib.mu.Unlock()
	if markedUnknown {
		t.Fatal("first-load probe without pre-populated l.specs falsely failed into probeUnknown")
	}

	// P2-3: engine_telemetry resolves nested pi_spec.api_key_file and aborts
	// refresh if a nested empty key path shifts to a different path mid-401.
	targets := resolveEngineTelemetryTargets(fake.state)
	if len(targets) != 1 || targets[0].apiKey != "first-load-secret" || targets[0].apiKeyFile != filepath.Clean(keyPath) {
		t.Fatalf("resolveEngineTelemetryTargets(nested pi_spec) = %+v, want apiKey=first-load-secret and apiKeyFile=%q", targets, filepath.Clean(keyPath))
	}

	driftDir := t.TempDir()
	emptyNestedA := filepath.Join(driftDir, "nested-empty-A")
	nestedB := filepath.Join(driftDir, "nested-secret-B")
	if err := os.WriteFile(emptyNestedA, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(nestedB, []byte("nested-secret-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeRuntimeIndex(t, driftDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       "spark-nested-drift",
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": srv.URL + "/v1",
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-spark",
					"model":        "Spark-Drift",
					"pi_model":     "localmodels-lib-spark/Spark-Drift",
					"base_url":     srv.URL + "/v1",
					"api_key_file": emptyNestedA,
				},
			},
		},
	})
	initialTargets := resolveEngineTelemetryTargets(driftDir)
	if len(initialTargets) != 1 || initialTargets[0].apiKeyFile != filepath.Clean(emptyNestedA) {
		t.Fatalf("initial empty nested target = %+v, want apiKeyFile=%q", initialTargets, filepath.Clean(emptyNestedA))
	}
	writeRuntimeIndex(t, driftDir, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       "spark-nested-drift",
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": srv.URL + "/v1",
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-spark",
					"model":        "Spark-Drift",
					"pi_model":     "localmodels-lib-spark/Spark-Drift",
					"base_url":     srv.URL + "/v1",
					"api_key_file": nestedB,
				},
			},
		},
	})
	if refreshedKey, _, _ := refreshEngineTargetAPIKey(initialTargets[0]); refreshedKey != "" {
		t.Fatalf("refreshEngineTargetAPIKey must abort when empty nested pi_spec.api_key_file shifted A->B, got %q", refreshedKey)
	}
}
