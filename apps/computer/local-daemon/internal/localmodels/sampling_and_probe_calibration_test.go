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

	// Small baseline (20ms) with strictly serialized 20ms/40ms (2.0x) must NOT
	// falsely promote to 2 because fixed noise allowance is capped relative to baseline.
	if detected, measured := runWithRatio(t, 20*time.Millisecond, 40*time.Millisecond); detected != 1 || !measured {
		t.Fatalf("20ms serialized 2.0x probe = (%d, %v), want (1, true)", detected, measured)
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
