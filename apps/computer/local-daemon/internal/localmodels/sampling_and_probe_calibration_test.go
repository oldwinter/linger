package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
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

func newParallelProbeCompletion(t *testing.T) (*testClock, http.HandlerFunc) {
	t.Helper()
	const completionTime = 15 * time.Millisecond
	clock := newTestClock(time.Unix(0, 0))
	var completions atomic.Int32
	bothArrived := make(chan struct{})
	t.Cleanup(func() {
		if got := completions.Load(); got != 3 {
			t.Errorf("got %d chat requests, want one baseline and two concurrent requests", got)
		}
	})
	return clock, func(w http.ResponseWriter, r *http.Request) {
		// Charge one interval for the baseline and one for the overlapping pair.
		// Drain the body so the waiting handler observes client cancellation.
		_, _ = io.Copy(io.Discard, r.Body)
		switch completions.Add(1) {
		case 1:
			clock.Advance(completionTime)
		case 2:
			select {
			case <-bothArrived:
			case <-r.Context().Done():
				return
			}
		case 3:
			clock.Advance(completionTime)
			close(bothArrived)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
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

	clock, complete := newParallelProbeCompletion(t)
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
		complete(w, r)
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
	prober.now = clock.Now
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
			t.Parallel()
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

			// Verify zero further HTTP probes or refreshes occur across 50ms + explicit Refresh calls.
			hitsAfterSettle := serverHits.Load()
			time.Sleep(50 * time.Millisecond)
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

func TestConcurrencyProbePrimaryEmptyWithPinnedKeyReadableDoesNotLoopRefresh(t *testing.T) {
	t.Parallel()

	// P1-1: Dual-slot llama.cpp model with NO runtime-index copy, published
	// PiSpec pointing to deploy_dir/api-key (stably empty or missing), while
	// deploy_dir/.pinned-api-key IS readable. Primary/pinned pair equivalence
	// prevents drift misclassification & infinite Refresh loops — succeeding
	// cleanly to concurrency 2 when pinned key is valid and settling cleanly
	// into probeUnknown (0 loop refreshes) when pinned key gets 401.
	for _, tc := range []struct {
		name           string
		createEmptyKey bool
		serverAccepts  bool
		wantConc       uint64
	}{
		{name: "primary_empty_pinned_valid_measures_2", createEmptyKey: true, serverAccepts: true, wantConc: 2},
		{name: "primary_missing_pinned_401_settles_without_loop", createEmptyKey: false, serverAccepts: false, wantConc: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			fake := newFakeTool(t)
			deployDir := filepath.Join(fake.state, "deploy", "qwen")
			modelsDir := filepath.Join(fake.state, "library", "models")
			if err := os.MkdirAll(deployDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(modelsDir, 0o700); err != nil {
				t.Fatal(err)
			}
			primaryPath := filepath.Join(deployDir, "api-key")
			pinnedPath := filepath.Join(deployDir, ".pinned-api-key")
			if tc.createEmptyKey {
				if err := os.WriteFile(primaryPath, []byte(""), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(pinnedPath, []byte("pinned-secret\n"), 0o600); err != nil {
				t.Fatal(err)
			}

			var serverHits atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				serverHits.Add(1)
				if !tc.serverAccepts || r.Header.Get("Authorization") != "Bearer pinned-secret" {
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

			deployJSON := fmt.Sprintf(
				`{"id":%q,"plan":{"endpoint":{"base_url":%q,"model":"Qwen3-4B"},"service":{"deploy_dir":%q}}}`,
				testModel, srv.URL+"/v1", deployDir,
			)
			if err := os.WriteFile(filepath.Join(modelsDir, sanitizeModelFilename(testModel)+".json"), []byte(deployJSON), 0o600); err != nil {
				t.Fatal(err)
			}
			// Metadata check must treat primary api-key and sibling .pinned-api-key as one deploy pair.
			if !verifyProbeDiskBinding(fake.state, testModel, srv.URL+"/v1", primaryPath) {
				t.Fatal("verifyProbeDiskBinding rejected sibling primary/pinned deploy key pair")
			}

			row := loadedModelWithConcurrency(srv.URL, "llama.cpp", 2)
			row["pool"] = "unified"
			fake.write("status.json", status(row))
			record := &recorder{}
			lib := newProbeTestLibrary(t, fake, t.TempDir(), record)
			lib.progressInterval = time.Hour
			lib.prober.cfg.readinessPollInterval = 1 * time.Millisecond
			lib.prober.cfg.readinessTimeout = 50 * time.Millisecond
			// Pre-populate published PiSpec pointing to deploy_dir/api-key.
			lib.mu.Lock()
			lib.specs = []DirectPiModelSpec{{
				Provider:   "localmodels-lib-qwen3-4b-q4-k-m",
				Model:      "Qwen3-4B",
				PiModel:    "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B",
				BaseURL:    srv.URL + "/v1",
				APIKeyFile: primaryPath,
			}}
			lib.mu.Unlock()

			_ = lib.Refresh(context.Background())
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				snap := lib.Snapshot()
				if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].ConcurrencyProbing == nil {
					if tc.wantConc == 0 || (snap.Models[0].Concurrency != nil && *snap.Models[0].Concurrency == tc.wantConc) {
						break
					}
				}
				time.Sleep(10 * time.Millisecond)
			}
			settled := lib.Snapshot()
			if len(settled.Models) != 1 || settled.Models[0].State != "loaded" {
				t.Fatalf("settled snapshot = %+v, want loaded", settled.Models)
			}
			if tc.wantConc > 0 {
				if settled.Models[0].Concurrency == nil || *settled.Models[0].Concurrency != tc.wantConc {
					t.Fatalf("settled concurrency = %v, want %d", settled.Models[0].Concurrency, tc.wantConc)
				}
			} else {
				if settled.Models[0].Concurrency != nil {
					t.Fatalf("settled concurrency = %v, want nil", *settled.Models[0].Concurrency)
				}
				hitsAfterSettle := serverHits.Load()
				time.Sleep(50 * time.Millisecond)
				_ = lib.Refresh(context.Background())
				if serverHits.Load() != hitsAfterSettle {
					t.Fatalf("extra HTTP probes (%d) fired after settling — infinite Refresh loop regression", serverHits.Load()-hitsAfterSettle)
				}
			}
		})
	}
}

func TestAtomicSameLayerEndpointKeyBindingNeverCrossesEndpoints(t *testing.T) {
	t.Parallel()

	// P1-2: Top-level record declares endpointA + keyPathA while nested pi_spec
	// declares a DIFFERENT endpointB with NO api_key_file. None of toDirectPiSpec,
	// resolveEngineTelemetryTargets, or lookupRuntimeIndexAuthWithModelAndPath may
	// inherit keyPathA onto endpointB, while endpointA still resolves keyPathA.
	stateDir := t.TempDir()
	keyPathA := filepath.Join(stateDir, "key-for-endpoint-A")
	if err := os.WriteFile(keyPathA, []byte("secret-endpoint-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var seenModels []string
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-endpoint-A" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"spark-cross-layer"}]}`)
			return
		}
		var req probeChatRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		seenModels = append(seenModels, req.Model)
		mu.Unlock()
		time.Sleep(15 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer srvA.Close()

	endpointA := srvA.URL + "/v1"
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
					// api_key_file intentionally omitted on endpointB!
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

	if _, keyB, pathB := lookupRuntimeIndexAuthWithModelAndPath(stateDir, "spark-cross-layer", endpointB); keyB != "" || pathB != "" {
		t.Fatalf("lookupRuntimeIndexAuthWithModelAndPath(endpointB) = (%q, %q), want empty (no cross-endpoint inheritance)", keyB, pathB)
	}
	// P2-2: Nested endpointB aliases ("Spark-B" / "localmodels-lib-spark/Spark-B")
	// MUST NOT match endpointA, and endpointA MUST resolve its own request model
	// ("spark-cross-layer") rather than endpointB's "Spark-B".
	if _, keyCross, pathCross := lookupRuntimeIndexAuthWithModelAndPath(stateDir, "Spark-B", endpointA); keyCross != "" || pathCross != "" {
		t.Fatalf("lookupRuntimeIndexAuthWithModelAndPath(Spark-B on endpointA) = (%q, %q), want empty", keyCross, pathCross)
	}
	if _, keyCrossPi, pathCrossPi := lookupRuntimeIndexAuthWithModelAndPath(stateDir, "localmodels-lib-spark/Spark-B", endpointA); keyCrossPi != "" || pathCrossPi != "" {
		t.Fatalf("lookupRuntimeIndexAuthWithModelAndPath(pi_model Spark-B on endpointA) = (%q, %q), want empty", keyCrossPi, pathCrossPi)
	}
	reqModelA, keyA, pathA := lookupRuntimeIndexAuthWithModelAndPath(stateDir, "spark-cross-layer", endpointA)
	if reqModelA != "spark-cross-layer" || keyA != "secret-endpoint-A" || pathA != filepath.Clean(keyPathA) {
		t.Fatalf("lookupRuntimeIndexAuthWithModelAndPath(endpointA) = (%q, %q, %q), want (spark-cross-layer, secret-endpoint-A, %q)", reqModelA, keyA, pathA, filepath.Clean(keyPathA))
	}

	// Prove end-to-end HTTP probe against endpointA sends request body model="spark-cross-layer", never "Spark-B".
	prober := newConcurrencyProber(t.TempDir(), stateDir)
	prober.authLookupWithBinding = func(wire.LocalModel, string) (string, string, string, bool) {
		return "", "", "", false
	}
	prober.cfg.readinessPollInterval = 1 * time.Millisecond
	detected, measured, invalidated := prober.probeModelWithStatus(
		context.Background(),
		wire.LocalModel{ID: "spark-cross-layer", Engine: "llama.cpp", State: "loaded", Pool: "unified"},
		endpointA,
		2,
		16,
	)
	if !measured || detected != 2 || invalidated {
		t.Fatalf("probeModelWithStatus(endpointA) = (%d, %v, %v), want (2, true, false)", detected, measured, invalidated)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(seenModels) == 0 {
		t.Fatal("expected chat completions probes against endpointA")
	}
	for _, m := range seenModels {
		if m != "spark-cross-layer" {
			t.Fatalf("probe POST body sent cross-endpoint model %q to endpointA, want spark-cross-layer", m)
		}
	}
}

func TestConcurrencyProbeEmptyCallbackDoesNotShadowIndexAndInPlaceKeyWriteInvalidatesProbeUnknown(t *testing.T) {
	t.Parallel()

	// P2-1 Part A: Published PiSpec callback with empty key/keyPath must NOT
	// shadow a valid same-endpoint runtime-index key.
	stateDirA := t.TempDir()
	keyPathA := filepath.Join(stateDirA, "index-valid-key")
	if err := os.WriteFile(keyPathA, []byte("index-secret-ok\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	clockA, completeA := newParallelProbeCompletion(t)
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer index-secret-ok" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"Spark-Shadow"}]}`)
			return
		}
		completeA(w, r)
	}))
	defer srvA.Close()

	writeRuntimeIndex(t, stateDirA, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "spark-shadow",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     srvA.URL + "/v1",
				"api_key_file": keyPathA,
			},
		},
	})
	libA := &Library{
		stateDir: stateDirA,
		specs: []DirectPiModelSpec{{
			Provider: "localmodels-lib-spark",
			Model:    "Spark-Shadow",
			PiModel:  "localmodels-lib-spark/Spark-Shadow",
			BaseURL:  srvA.URL + "/v1",
			// APIKey & APIKeyFile intentionally empty!
		}},
	}
	proberA := newConcurrencyProber(t.TempDir(), stateDirA)
	proberA.now = clockA.Now
	proberA.authLookup = libA.lookupProbeAuth
	proberA.authLookupWithBinding = libA.lookupProbeAuthWithBinding
	proberA.cfg.readinessPollInterval = 1 * time.Millisecond
	detectedA, measuredA, invalidatedA := proberA.probeModelWithStatus(
		context.Background(),
		wire.LocalModel{ID: "spark-shadow", PiModel: "localmodels-lib-spark/Spark-Shadow", Engine: "llama.cpp", State: "loaded", Pool: "unified"},
		srvA.URL+"/v1",
		2,
		16,
	)
	if !measuredA || detectedA != 2 || invalidatedA {
		t.Fatalf("empty PiSpec callback shadowed index key: got (%d, %v, %v), want (2, true, false)", detectedA, measuredA, invalidatedA)
	}

	// P2-1 Part B: Empty key file gets 401 and settles in probeUnknown; writing
	// a valid key IN-PLACE to the exact same file path updates authKeyState,
	// automatically evicts probeUnknown, and re-probes cleanly to concurrency 2.
	fake := newFakeTool(t)
	keyPathB := filepath.Join(fake.state, "in-place-key")
	if err := os.WriteFile(keyPathB, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer written-in-place" {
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
	defer srvB.Close()

	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":       testModel,
				"state":    "loaded",
				"pool":     "unified",
				"engine":   "llama.cpp",
				"base_url": srvB.URL + "/v1",
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-qwen3-4b-q4-k-m",
					"model":        "Qwen3-4B",
					"pi_model":     "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B",
					"base_url":     srvB.URL + "/v1",
					"api_key_file": keyPathB,
				},
			},
		},
	})
	row := loadedModelWithConcurrency(srvB.URL, "llama.cpp", 2)
	row["pool"] = "unified"
	fake.write("status.json", status(row))
	record := &recorder{}
	libB := newProbeTestLibrary(t, fake, t.TempDir(), record)
	libB.progressInterval = time.Hour
	libB.prober.cfg.readinessPollInterval = 1 * time.Millisecond
	libB.prober.cfg.readinessTimeout = 50 * time.Millisecond

	_ = libB.Refresh(context.Background())
	deadline1 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline1) {
		snap := libB.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].ConcurrencyProbing == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	libB.mu.Lock()
	_, inUnknown := libB.probeUnknown[testModel]
	libB.mu.Unlock()
	if !inUnknown {
		t.Fatal("expected initial empty key file to settle in probeUnknown")
	}

	// Now write valid key IN-PLACE to the exact same keyPathB and Refresh.
	if err := os.WriteFile(keyPathB, []byte("written-in-place\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = libB.Refresh(context.Background())
	deadline2 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline2) {
		snap := libB.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].Concurrency != nil && *snap.Models[0].Concurrency == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	recovered := libB.Snapshot()
	if len(recovered.Models) != 1 || recovered.Models[0].Concurrency == nil || *recovered.Models[0].Concurrency != 2 {
		t.Fatalf("in-place key write failed to evict probeUnknown and re-probe to 2: %+v", recovered.Models)
	}
}

func TestConcurrencyProbeRuntimeIndexStrictPathNoCrossModelSecretLeak(t *testing.T) {
	t.Parallel()

	// Round 8 P1-1: Without a deploy record, runtime-index assigns Model A to
	// D/api-key and Model B to D/.pinned-api-key in the SAME directory D.
	// A stale callback for Model B pointing to D/api-key (which now holds
	// Model A's secret) MUST fail strict disk binding verification with zero
	// requests sent to Model B's server, and Refresh must recover cleanly using
	// Model B's D/.pinned-api-key.
	fake := newFakeTool(t)
	sharedDir := filepath.Join(fake.state, "shared-keys")
	if err := os.MkdirAll(sharedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	keyPathA := filepath.Join(sharedDir, "api-key")
	keyPathB := filepath.Join(sharedDir, ".pinned-api-key")
	if err := os.WriteFile(keyPathA, []byte("secret-model-A\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPathB, []byte("secret-model-B\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var sawModelASecretOnB atomic.Bool
	var hitsOnB atomic.Int32
	srvB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hitsOnB.Add(1)
		auth := r.Header.Get("Authorization")
		if auth == "Bearer secret-model-A" {
			sawModelASecretOnB.Store(true)
			http.Error(w, "Cross-model secret leak!", http.StatusUnauthorized)
			return
		}
		if auth != "Bearer secret-model-B" {
			http.Error(w, "Invalid API Key", http.StatusUnauthorized)
			return
		}
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"data":[{"id":"Model-B"}]}`)
			return
		}
		time.Sleep(15 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	defer srvB.Close()

	writeRuntimeIndex(t, fake.state, map[string]any{
		"schema": runtimeIndexSchemaV1,
		"models": []any{
			map[string]any{
				"id":           "model-a",
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     "http://127.0.0.1:18601/v1",
				"api_key_file": keyPathA,
			},
			map[string]any{
				"id":           testModel,
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     srvB.URL + "/v1",
				"api_key_file": keyPathB,
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-qwen3-4b-q4-k-m",
					"model":        "Model-B",
					"pi_model":     "localmodels-lib-qwen3-4b-q4-k-m/Model-B",
					"base_url":     srvB.URL + "/v1",
					"api_key_file": keyPathB,
				},
			},
		},
	})

	// Explicit runtime-index path D/.pinned-api-key MUST reject D/api-key when no deploy record exists.
	if verifyProbeDiskBinding(fake.state, testModel, srvB.URL+"/v1", keyPathA) {
		t.Fatal("verifyProbeDiskBinding relaxed explicit runtime-index path D/.pinned-api-key to sibling D/api-key without a deploy record")
	}
	if !verifyProbeDiskBinding(fake.state, testModel, srvB.URL+"/v1", keyPathB) {
		t.Fatal("verifyProbeDiskBinding rejected exact matching runtime-index path D/.pinned-api-key")
	}

	// Direct probe with stale l.specs pointing Model B to D/api-key MUST abort before sending ANY HTTP request.
	staleLib := &Library{
		stateDir: fake.state,
		specs: []DirectPiModelSpec{{
			Provider:   "localmodels-lib-qwen3-4b-q4-k-m",
			Model:      "Model-B",
			PiModel:    "localmodels-lib-qwen3-4b-q4-k-m/Model-B",
			BaseURL:    srvB.URL + "/v1",
			APIKeyFile: keyPathA,
		}},
	}
	directProber := newConcurrencyProber(t.TempDir(), fake.state)
	directProber.authLookup = staleLib.lookupProbeAuth
	directProber.authLookupWithBinding = staleLib.lookupProbeAuthWithBinding
	directProber.cfg.readinessPollInterval = 1 * time.Millisecond
	detected, measured, bindingInvalidated := directProber.probeModelWithStatus(
		context.Background(),
		wire.LocalModel{ID: testModel, PiModel: "localmodels-lib-qwen3-4b-q4-k-m/Model-B", Engine: "llama.cpp", State: "loaded", Pool: "unified"},
		srvB.URL+"/v1",
		2,
		16,
	)
	if measured || detected != 0 || !bindingInvalidated {
		t.Fatalf("stale Model B callback using Model A's D/api-key = (%d, %v, %v), want (0, false, true)", detected, measured, bindingInvalidated)
	}
	if hitsOnB.Load() != 0 || sawModelASecretOnB.Load() {
		t.Fatalf("stale callback leaked HTTP requests (%d) or Model A secret (%v) to Model B", hitsOnB.Load(), sawModelASecretOnB.Load())
	}

	// Full Library.Refresh starting with stale l.specs MUST recover cleanly via D/.pinned-api-key with zero Model A secret leaks.
	row := loadedModelWithConcurrency(srvB.URL, "llama.cpp", 2)
	row["pool"] = "unified"
	row["pi_model"] = "localmodels-lib-qwen3-4b-q4-k-m/Model-B"
	fake.write("status.json", status(row))
	record := &recorder{}
	lib := newProbeTestLibrary(t, fake, t.TempDir(), record)
	lib.progressInterval = time.Hour
	lib.prober.cfg.readinessPollInterval = 1 * time.Millisecond
	lib.mu.Lock()
	lib.specs = []DirectPiModelSpec{{
		Provider:   "localmodels-lib-qwen3-4b-q4-k-m",
		Model:      "Model-B",
		PiModel:    "localmodels-lib-qwen3-4b-q4-k-m/Model-B",
		BaseURL:    srvB.URL + "/v1",
		APIKeyFile: keyPathA,
	}}
	lib.mu.Unlock()

	_ = lib.Refresh(context.Background())
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		snap := lib.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].Concurrency != nil && *snap.Models[0].Concurrency == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if sawModelASecretOnB.Load() {
		t.Fatal("Library.Refresh leaked Model A's secret from D/api-key to Model B")
	}
	finalSnap := lib.Snapshot()
	if len(finalSnap.Models) != 1 || finalSnap.Models[0].Concurrency == nil || *finalSnap.Models[0].Concurrency != 2 {
		t.Fatalf("Library.Refresh failed to recover Model B with D/.pinned-api-key: %+v", finalSnap.Models)
	}
}

func TestConcurrencyProbeExplicitPinnedKeyRotationInvalidatesProbeUnknownEvenWhenPrimaryKeyNonEmpty(t *testing.T) {
	t.Parallel()

	// Round 8 P2-1: runtime-index explicitly selects D/.pinned-api-key while
	// sibling D/api-key is ALSO present and non-empty. authKeyState MUST hash
	// the actually selected D/.pinned-api-key (never D/api-key), so fixing
	// D/.pinned-api-key in-place after an initial 401 evicts probeUnknown and
	// re-probes cleanly to concurrency 2 without touching D/api-key.
	fake := newFakeTool(t)
	sharedDir := filepath.Join(fake.state, "dual-key-dir")
	if err := os.MkdirAll(sharedDir, 0o700); err != nil {
		t.Fatal(err)
	}
	primaryPath := filepath.Join(sharedDir, "api-key")
	pinnedPath := filepath.Join(sharedDir, ".pinned-api-key")
	if err := os.WriteFile(primaryPath, []byte("unrelated-non-empty-primary\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pinnedPath, []byte("wrong-pinned-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer valid-pinned-key" {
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
				"id":           testModel,
				"state":        "loaded",
				"pool":         "unified",
				"engine":       "llama.cpp",
				"base_url":     srv.URL + "/v1",
				"api_key_file": pinnedPath,
				"pi_spec": map[string]any{
					"provider":     "localmodels-lib-qwen3-4b-q4-k-m",
					"model":        "Qwen3-4B",
					"pi_model":     "localmodels-lib-qwen3-4b-q4-k-m/Qwen3-4B",
					"base_url":     srv.URL + "/v1",
					"api_key_file": pinnedPath,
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
	lib.prober.cfg.readinessTimeout = 50 * time.Millisecond

	_ = lib.Refresh(context.Background())
	deadline1 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline1) {
		snap := lib.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].ConcurrencyProbing == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	lib.mu.Lock()
	unknownTarget, inUnknown := lib.probeUnknown[testModel]
	lib.mu.Unlock()
	if !inUnknown {
		t.Fatal("expected initial wrong .pinned-api-key to settle in probeUnknown")
	}
	if unknownTarget.authKeyPath != filepath.Clean(pinnedPath) {
		t.Fatalf("probeUnknown.authKeyPath = %q, want raw selected path %q", unknownTarget.authKeyPath, filepath.Clean(pinnedPath))
	}
	if unknownTarget.authKeyState != hashProbeAPIKey("wrong-pinned-key") {
		t.Fatalf("probeUnknown.authKeyState = %q, want hash of .pinned-api-key (%q), not primary api-key", unknownTarget.authKeyState, hashProbeAPIKey("wrong-pinned-key"))
	}

	// Rotate ONLY .pinned-api-key in-place while leaving primary api-key completely untouched.
	if err := os.WriteFile(pinnedPath, []byte("valid-pinned-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = lib.Refresh(context.Background())
	deadline2 := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline2) {
		snap := lib.Snapshot()
		if len(snap.Models) == 1 && snap.Models[0].State == "loaded" && snap.Models[0].Concurrency != nil && *snap.Models[0].Concurrency == 2 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	recovered := lib.Snapshot()
	if len(recovered.Models) != 1 || recovered.Models[0].Concurrency == nil || *recovered.Models[0].Concurrency != 2 {
		t.Fatalf("in-place .pinned-api-key rotation failed to evict probeUnknown while primary api-key was non-empty: %+v", recovered.Models)
	}
}
