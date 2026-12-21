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
