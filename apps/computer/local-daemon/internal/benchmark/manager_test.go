package benchmark

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type stubTelemetrySampler struct {
	snap wire.SystemTelemetrySnapshot
}

func (s stubTelemetrySampler) Sample(_ context.Context) (wire.SystemTelemetrySnapshot, error) {
	return s.snap, nil
}

func newFakeBenchmarkLoopbackServer(t *testing.T, delay time.Duration) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		var req chatCompletionRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		resp := map[string]any{
			"choices": []map[string]any{
				{
					"message": map[string]any{
						"role":    "assistant",
						"content": `{"status":"ok","items":["alpha"],"total":1}`,
					},
					"finish_reason": "stop",
				},
			},
			"usage": map[string]any{
				"prompt_tokens":     160,
				"completion_tokens": 48,
				"total_tokens":      208,
			},
			"timings": map[string]any{
				"prompt_n":             160,
				"prompt_ms":            200.0,
				"prompt_per_second":    800.0,
				"predicted_n":          48,
				"predicted_ms":         1000.0,
				"predicted_per_second": 48.0,
			},
		}
		if len(req.Tools) > 0 {
			toolName := req.Tools[0].Function.Name
			resp["choices"] = []map[string]any{
				{
					"message": map[string]any{
						"role":    "assistant",
						"content": "",
						"tool_calls": []map[string]any{
							{
								"id":   "call_1",
								"type": "function",
								"function": map[string]any{
									"name":      toolName,
									"arguments": `{"query":"status","limit":5}`,
								},
							},
						},
					},
					"finish_reason": "tool_calls",
				},
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	}))
}

func TestManagerSingleFlightGuardAndCompletion(t *testing.T) {
	t.Parallel()
	srv := newFakeBenchmarkLoopbackServer(t, 35*time.Millisecond)
	defer srv.Close()

	pkgW := 24.0
	bw := 200.0
	runner := NewRunner(RunnerOptions{
		Telemetry: stubTelemetrySampler{
			snap: wire.SystemTelemetrySnapshot{
				Hardware: wire.SystemTelemetryHardware{
					Architecture: "uma",
					Platform:     "darwin",
					Arch:         "arm64",
					ChipName:     "Apple M4 Pro",
					GpuName:      "Apple M4 Pro",
					Memory: wire.SystemTelemetryMemory{
						SystemRamTotalBytes: 24 << 30,
						TotalBytes:          24 << 30,
						ModelWeightsBytes:   4 << 30,
					},
					Bandwidth: wire.SystemTelemetryBandwidth{TheoreticalGbS: &bw},
					Power:     wire.SystemTelemetryPower{PackageW: &pkgW},
				},
			},
		},
	})
	mgr := NewManager(runner, nil)
	defer mgr.Close()

	status, err := mgr.Start(StartRequest{
		ModelName:       "Qwen3 8B",
		OptInSubmission: true,
		RunConfig: RunConfig{
			EndpointURL:             srv.URL,
			ModelID:                 "qwen3-8b-mlx",
			Quant:                   "MLX-4bit",
			Engine:                  "omlx",
			ContextWindow:           32768,
			Slots:                   2,
			SpeedPromptWords:        24,
			SpeedMaxTokens:          32,
			EnduranceWindows:        2,
			LongContextPaddingWords: 64,
		},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if status.State != RunStateRunning || status.RunID == "" {
		t.Fatalf("expected running status, got %+v", status)
	}

	// Second concurrent start must be rejected with single-flight guard.
	_, err = mgr.Start(StartRequest{
		RunConfig: RunConfig{
			EndpointURL: srv.URL,
			ModelID:     "qwen3-8b-mlx",
		},
	})
	var mgrErr *ManagerError
	if !errors.As(err, &mgrErr) || mgrErr.Code != ErrorCodeAlreadyRunning {
		t.Fatalf("expected %s, got %v", ErrorCodeAlreadyRunning, err)
	}

	// Wait for completion.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		cur := mgr.Status()
		if cur.State == RunStateCompleted {
			if cur.Report == nil || cur.Report.Speed.DecodeTokS <= 0 {
				t.Fatalf("expected populated report, got %+v", cur.Report)
			}
			if cur.SubmissionPayload == nil || !cur.SubmissionPayload.OptIn {
				t.Fatalf("expected pre-built opt-in submission payload, got %+v", cur.SubmissionPayload)
			}
			return
		}
		if cur.State == RunStateFailed {
			t.Fatalf("benchmark failed unexpectedly: %s %s", cur.ErrorCode, cur.ErrorMessage)
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for benchmark completion; last status: %+v", mgr.Status())
}

func TestManagerCancelActiveRun(t *testing.T) {
	t.Parallel()
	srv := newFakeBenchmarkLoopbackServer(t, 400*time.Millisecond)
	defer srv.Close()

	mgr := NewManager(NewRunner(RunnerOptions{}), nil)
	defer mgr.Close()

	started, err := mgr.Start(StartRequest{
		RunConfig: RunConfig{
			EndpointURL:             srv.URL,
			ModelID:                 "slow-model",
			EnduranceWindows:        3,
			SpeedPromptWords:        16,
			SpeedMaxTokens:          16,
			LongContextPaddingWords: 32,
		},
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	cancelled, err := mgr.Cancel(started.RunID)
	if err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	if cancelled.State != RunStateCancelled {
		t.Fatalf("expected cancelled state, got %+v", cancelled)
	}
}
