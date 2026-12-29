package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestAirlockLiveLocalFallbackInFlightAndOverrideEndToEnd(t *testing.T) {
	t.Parallel()

	var cloudCalls atomic.Int32
	cloudServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"leaked to cloud"}}]}`)
	}))
	defer cloudServer.Close()

	const (
		cloudSecretBearer = "sk-cloud-byok-super-secret-key-9999"
		localBearer       = "omlx-local-loopback-token-7777"
		localServedModel  = "Qwen3.5-9B-oQ4e"
	)

	var localCalls atomic.Int32
	localOMLX := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localCalls.Add(1)
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("local oMLX path = %q, want /v1/chat/completions", r.URL.Path)
		}
		if gotAuth := r.Header.Get("Authorization"); gotAuth != "Bearer "+localBearer {
			t.Errorf("local oMLX Authorization = %q, want Bearer local token", gotAuth)
		}
		if strings.Contains(r.Header.Get("Authorization"), cloudSecretBearer) || r.Header.Get("x-api-key") != "" {
			t.Errorf("cloud credential leaked to local oMLX headers: %v", r.Header)
		}
		rawBody, _ := io.ReadAll(r.Body)
		var reqDoc struct {
			Model  string `json:"model"`
			Stream bool   `json:"stream"`
		}
		if err := json.Unmarshal(rawBody, &reqDoc); err != nil {
			t.Errorf("unmarshal local request body: %v", err)
		}
		if reqDoc.Model != localServedModel {
			t.Errorf("local oMLX model = %q, want %q", reqDoc.Model, localServedModel)
		}
		if reqDoc.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			for _, frame := range []string{
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Handled \"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"locally on oMLX.\"}}]}\n\n",
				"data: [DONE]\n\n",
			} {
				_, _ = io.WriteString(w, frame)
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-local-1","model":"Qwen3.5-9B-oQ4e","choices":[{"index":0,"message":{"role":"assistant","content":"Audited locally on oMLX."}}]}`)
	}))
	defer localOMLX.Close()

	ctrl := NewLocalAiController("comp-live-local-fallback")
	ctrl.SetDecisionWaitTimeout(3 * time.Second)
	ctrl.SetHasActiveOperation(func() bool { return true })
	ctrl.SetLocalModelsSnapshotter(func() *wire.LocalModelsSnapshot {
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:           "qwen35--Qwen3.5-9B-oQ4e",
					Name:         localServedModel,
					PiModel:      "localmodels-lib-omlx-qwen/" + localServedModel,
					Engine:       localmodels.EngineOMLX,
					State:        "loaded",
					Capabilities: []string{"chat"},
					Endpoint: &wire.LocalModelEndpoint{
						BaseURL: localOMLX.URL + "/v1",
					},
				},
			},
		}
	})
	ctrl.SetLocalModelAuthResolver(func(_ wire.LocalModel, _ string) (string, string, bool) {
		return localServedModel, localBearer, true
	})

	var leaseAllowed atomic.Bool
	leaseAllowed.Store(true)
	var activeLeases atomic.Int32
	ctrl.SetLocalModelLeaseAcquirer(func(piModel string) (string, func(), bool) {
		if !leaseAllowed.Load() {
			return "", func() {}, false
		}
		activeLeases.Add(1)
		return piModel, func() { activeLeases.Add(-1) }, true
	})

	rt := privacy.NewAirlockRoundTripper(cloudServer.Client().Transport, *ctrl.AirlockConfig())
	defer rt.CloseIdleConnections()
	client := &http.Client{Transport: rt}

	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"LOCALFALLBACKTESTKEYMATERIAL123456",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")
	reqBody, _ := json.Marshal(map[string]any{
		"model": "gpt-5",
		"messages": []map[string]any{
			{"role": "user", "content": "Inspect this key locally:\n" + pemKey},
		},
	})

	// 1. In-flight approval with fallback_local seamlessly routes to loopback oMLX.
	type roundTripOutcome struct {
		status      int
		fallbackHdr string
		actionHdr   string
		body        string
		err         error
	}
	resCh := make(chan roundTripOutcome, 1)
	go func() {
		reqCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-airlock-local",
			RunID:    "run-airlock-1",
			TaskID:   "op-airlock-1",
			Verified: true,
		})
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(reqBody))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+cloudSecretBearer)
		req.Header.Set("x-api-key", cloudSecretBearer)
		resp, err := client.Do(req)
		if err != nil {
			resCh <- roundTripOutcome{err: err}
			return
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		resCh <- roundTripOutcome{
			status:      resp.StatusCode,
			fallbackHdr: resp.Header.Get(privacy.HeaderAirlockFallback),
			actionHdr:   resp.Header.Get(privacy.HeaderAirlockAction),
			body:        string(raw),
		}
	}()

	var decisionID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		status, _ := ctrl.Execute("airlock_status", nil)
		items := status["pending_decisions"].([]LocalAiPendingDecision)
		if len(items) == 1 && items[0].InFlight {
			decisionID = items[0].DecisionID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if decisionID == "" {
		t.Fatal("timed out waiting for in-flight pending decision")
	}

	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": decisionID,
		"choice":      string(privacy.DecisionFallbackLocal),
	})); err != nil {
		t.Fatalf("submit_decision(fallback_local): %v", err)
	}

	got := <-resCh
	if got.err != nil {
		t.Fatalf("fallback request error: %v", got.err)
	}
	if cloudCalls.Load() != 0 {
		t.Fatalf("cloud server received %d calls, want 0", cloudCalls.Load())
	}
	if got.status != http.StatusOK {
		t.Fatalf("fallback status = %d, want 200 (body=%s)", got.status, got.body)
	}
	if got.fallbackHdr != privacy.AirlockFallbackValueLocal {
		t.Fatalf("%s = %q, want %q", privacy.HeaderAirlockFallback, got.fallbackHdr, privacy.AirlockFallbackValueLocal)
	}
	if got.actionHdr != string(privacy.DecisionFallbackLocal) {
		t.Fatalf("%s = %q, want %q", privacy.HeaderAirlockAction, got.actionHdr, privacy.DecisionFallbackLocal)
	}
	if localCalls.Load() != 1 || activeLeases.Load() != 0 {
		t.Fatalf("localCalls=%d activeLeases=%d, want 1/0", localCalls.Load(), activeLeases.Load())
	}
	if !strings.Contains(got.body, "Audited locally on oMLX.") {
		t.Fatalf("unexpected fallback response body: %s", got.body)
	}

	// 2. Non-waiting single-use override flow (streaming SSE) + subsequent consume verification.
	ctrl.SetDecisionWaitTimeout(0)
	originCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
		RoomID:   "room-airlock-local",
		RunID:    "run-airlock-2",
		TaskID:   "op-airlock-2",
		Verified: true,
	})
	sseReqBody, _ := json.Marshal(map[string]any{
		"model":  "gpt-5",
		"stream": true,
		"messages": []map[string]any{
			{"role": "user", "content": "Stream locally:\n" + pemKey},
		},
	})
	reqBlocked, _ := http.NewRequestWithContext(originCtx, http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(sseReqBody))
	reqBlocked.Header.Set("Content-Type", "application/json")
	reqBlocked.Header.Set("Authorization", "Bearer "+cloudSecretBearer)
	respBlocked, err := client.Do(reqBlocked)
	if err != nil {
		t.Fatalf("initial non-waiting request: %v", err)
	}
	_ = respBlocked.Body.Close()
	if respBlocked.StatusCode != http.StatusForbidden {
		t.Fatalf("initial status = %d, want 403", respBlocked.StatusCode)
	}

	statusSnap, _ := ctrl.Execute("airlock_status", nil)
	pending := statusSnap["pending_decisions"].([]LocalAiPendingDecision)
	if len(pending) != 1 {
		t.Fatalf("pending len = %d, want 1", len(pending))
	}
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": pending[0].DecisionID,
		"choice":      string(privacy.DecisionFallbackLocal),
	})); err != nil {
		t.Fatalf("submit_decision override: %v", err)
	}

	reqRetry, _ := http.NewRequestWithContext(originCtx, http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(sseReqBody))
	reqRetry.Header.Set("Content-Type", "application/json")
	reqRetry.Header.Set("Authorization", "Bearer "+cloudSecretBearer)
	respRetry, err := client.Do(reqRetry)
	if err != nil {
		t.Fatalf("retry fallback SSE request: %v", err)
	}
	rawRetry, _ := io.ReadAll(respRetry.Body)
	_ = respRetry.Body.Close()
	if respRetry.StatusCode != http.StatusOK || cloudCalls.Load() != 0 || localCalls.Load() != 2 {
		t.Fatalf("retry SSE status=%d cloud=%d local=%d body=%s", respRetry.StatusCode, cloudCalls.Load(), localCalls.Load(), string(rawRetry))
	}
	if !strings.Contains(string(rawRetry), "Handled ") || !strings.Contains(string(rawRetry), "locally on oMLX.") {
		t.Fatalf("unexpected SSE stream body: %s", string(rawRetry))
	}

	// Single-use override is now consumed: next unapproved blocked request must block 403 again.
	reqAfter, _ := http.NewRequestWithContext(originCtx, http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(sseReqBody))
	reqAfter.Header.Set("Content-Type", "application/json")
	respAfter, err := client.Do(reqAfter)
	if err != nil {
		t.Fatalf("post-consume request: %v", err)
	}
	_ = respAfter.Body.Close()
	if respAfter.StatusCode != http.StatusForbidden {
		t.Fatalf("post-consume status = %d, want 403", respAfter.StatusCode)
	}

	// 3. Checked lease refusal (MemoryArbiter / unload contention) fails closed with 503 and 0 cloud/local calls.
	statusSnap2, _ := ctrl.Execute("airlock_status", nil)
	pending2 := statusSnap2["pending_decisions"].([]LocalAiPendingDecision)
	if _, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
		"decision_id": pending2[0].DecisionID,
		"choice":      string(privacy.DecisionFallbackLocal),
	})); err != nil {
		t.Fatalf("submit_decision before lease denial: %v", err)
	}
	leaseAllowed.Store(false)
	reqLeaseDenied, _ := http.NewRequestWithContext(originCtx, http.MethodPost, cloudServer.URL+"/v1/chat/completions", bytes.NewReader(reqBody))
	reqLeaseDenied.Header.Set("Content-Type", "application/json")
	respLeaseDenied, err := client.Do(reqLeaseDenied)
	if err != nil {
		t.Fatalf("lease-denied fallback request: %v", err)
	}
	rawDenied, _ := io.ReadAll(respLeaseDenied.Body)
	_ = respLeaseDenied.Body.Close()
	if respLeaseDenied.StatusCode != http.StatusServiceUnavailable || cloudCalls.Load() != 0 || localCalls.Load() != 2 {
		t.Fatalf("lease-denied status=%d cloud=%d local=%d body=%s", respLeaseDenied.StatusCode, cloudCalls.Load(), localCalls.Load(), string(rawDenied))
	}
	if !strings.Contains(string(rawDenied), privacy.CodeAirlockFallbackLocalUnavailable) {
		t.Fatalf("lease-denied body = %s, want %s", string(rawDenied), privacy.CodeAirlockFallbackLocalUnavailable)
	}

	// 4. Verify recent_events telemetry records route_from="local", route_to="local" without leaking secrets.
	finalStatus, err := ctrl.Execute("airlock_status", nil)
	if err != nil {
		t.Fatalf("final airlock_status: %v", err)
	}
	statusBytes, _ := json.Marshal(finalStatus)
	if strings.Contains(string(statusBytes), cloudSecretBearer) ||
		strings.Contains(string(statusBytes), localBearer) ||
		strings.Contains(string(statusBytes), "LOCALFALLBACKTESTKEYMATERIAL123456") {
		t.Fatalf("airlock_status leaked secrets: %s", string(statusBytes))
	}
	if !strings.Contains(string(statusBytes), `"route_to":"local"`) {
		t.Fatalf("expected route_to=local in airlock_status recent_events: %s", string(statusBytes))
	}
}
