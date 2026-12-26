package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestPrivacyAirlockDecisionOriginReceiptAndIsolation(t *testing.T) {
	t.Parallel()

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}]}`)
	}))
	t.Cleanup(upstream.Close)

	pemBody := "-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END " + "PRIVATE KEY-----"
	reqPayload, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"messages": []map[string]any{{"role": "user", "content": pemBody}},
	})

	t.Run("verified origin yields auto_resume_allowed receipt after timeout and isolates overrides by room", func(t *testing.T) {
		t.Parallel()
		ctrl := NewLocalAiController("comp-origin-verified")
		ctrl.SetDecisionWaitTimeout(0) // immediate block (not in-flight)

		rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
		client := &http.Client{Transport: rt}

		reqCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-dm-codex",
			RunID:    "run-dm-1",
			TaskID:   "op-dm-1",
			Verified: true,
		})
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
		req.Header.Set("Content-Type", "application/json")
		// Client spoof headers must never override verified runtime origin.
		req.Header.Set("X-Linger-Room-ID", "room-all")
		req.Header.Set("X-Linger-Run-ID", "run-forged")
		req.Header.Set("X-Linger-Task-ID", "op-forged")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("blocked request: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", resp.StatusCode)
		}

		status, err := ctrl.Execute("airlock_status", nil)
		if err != nil {
			t.Fatalf("airlock_status: %v", err)
		}
		pending := status["pending_decisions"].([]LocalAiPendingDecision)
		if len(pending) != 1 {
			t.Fatalf("pending len = %d, want 1", len(pending))
		}
		got := pending[0]
		if got.RoomID != "room-dm-codex" || got.RunID != "run-dm-1" || got.TaskID != "op-dm-1" || !got.OriginVerified {
			t.Fatalf("unexpected pending origin metadata: %+v", got)
		}

		receipt, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": got.DecisionID,
			"choice":      string(privacy.DecisionPseudonymizeAndSend),
		}))
		if err != nil {
			t.Fatalf("submit_decision: %v", err)
		}
		if receipt["decision_id"] != got.DecisionID ||
			receipt["choice"] != string(privacy.DecisionPseudonymizeAndSend) ||
			receipt["in_flight"] != false ||
			receipt["origin_verified"] != true ||
			receipt["room_id"] != "room-dm-codex" ||
			receipt["run_id"] != "run-dm-1" ||
			receipt["task_id"] != "op-dm-1" ||
			receipt["session_id"] != got.SessionID ||
			receipt["auto_resume_allowed"] != true ||
			receipt["auto_resume_reason"] != AutoResumeReasonVerifiedOrigin {
			t.Fatalf("unexpected verified receipt: %+v", receipt)
		}

		// Cross-room request from room-all MUST NOT consume room-dm-codex's approved override.
		otherRoomCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-all",
			RunID:    "run-all-99",
			TaskID:   "op-all-99",
			Verified: true,
		})
		reqOther, _ := http.NewRequestWithContext(otherRoomCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
		reqOther.Header.Set("Content-Type", "application/json")
		respOther, err := client.Do(reqOther)
		if err != nil {
			t.Fatalf("other room request: %v", err)
		}
		_ = respOther.Body.Close()
		if respOther.StatusCode != http.StatusForbidden {
			t.Fatalf("room-all consumed room-dm-codex override! status=%d, want 403", respOther.StatusCode)
		}

		// Original room request succeeds using the single-use override.
		reqSame, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
		reqSame.Header.Set("Content-Type", "application/json")
		respSame, err := client.Do(reqSame)
		if err != nil {
			t.Fatalf("same room retry: %v", err)
		}
		_ = respSame.Body.Close()
		if respSame.StatusCode != http.StatusOK {
			t.Fatalf("same room retry status=%d, want 200", respSame.StatusCode)
		}
	})

	t.Run("missing or unverified origin fails closed with auto_resume_allowed=false", func(t *testing.T) {
		t.Parallel()
		ctrl := NewLocalAiController("comp-origin-missing")
		ctrl.SetDecisionWaitTimeout(0)

		rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
		client := &http.Client{Transport: rt}

		// Unverified origin context and spoofed headers must be ignored.
		unverifiedCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-spoof",
			RunID:    "run-spoof",
			TaskID:   "op-spoof",
			Verified: false,
		})
		req, _ := http.NewRequestWithContext(unverifiedCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Linger-Room-ID", "room-spoof")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		_ = resp.Body.Close()

		status, _ := ctrl.Execute("airlock_status", nil)
		pending := status["pending_decisions"].([]LocalAiPendingDecision)
		if len(pending) != 1 {
			t.Fatalf("pending len=%d, want 1", len(pending))
		}
		if pending[0].OriginVerified || pending[0].RoomID != "" || pending[0].RunID != "" || pending[0].TaskID != "" {
			t.Fatalf("unverified origin leaked into pending decision: %+v", pending[0])
		}

		receipt, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": pending[0].DecisionID,
			"choice":      string(privacy.DecisionPseudonymizeAndSend),
		}))
		if err != nil {
			t.Fatalf("submit_decision: %v", err)
		}
		if receipt["auto_resume_allowed"] != false ||
			receipt["auto_resume_reason"] != AutoResumeReasonMissingOriginContext ||
			receipt["origin_verified"] != false {
			t.Fatalf("expected fail-closed missing_origin_context receipt, got %+v", receipt)
		}
		if _, hasRoom := receipt["room_id"]; hasRoom {
			t.Fatalf("unverified receipt must omit room_id: %+v", receipt)
		}
	})

	t.Run("denied or aborted choice sets auto_resume_allowed=false even with verified origin", func(t *testing.T) {
		t.Parallel()
		for _, choice := range []privacy.DecisionChoice{privacy.DecisionAbort, privacy.DecisionFallbackLocal} {
			ctrl := NewLocalAiController("comp-denied")
			ctrl.SetDecisionWaitTimeout(0)
			rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
			client := &http.Client{Transport: rt}

			reqCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
				RoomID:   "room-dm-codex",
				RunID:    "run-dm-2",
				TaskID:   "op-dm-2",
				Verified: true,
			})
			req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("request: %v", err)
			}
			_ = resp.Body.Close()

			status, _ := ctrl.Execute("airlock_status", nil)
			pending := status["pending_decisions"].([]LocalAiPendingDecision)
			receipt, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
				"decision_id": pending[0].DecisionID,
				"choice":      string(choice),
			}))
			if err != nil {
				t.Fatalf("submit_decision(%s): %v", choice, err)
			}
			if receipt["auto_resume_allowed"] != false || receipt["auto_resume_reason"] != AutoResumeReasonDeniedOrAborted {
				t.Fatalf("choice=%s got unexpected receipt: %+v", choice, receipt)
			}
		}
	})

	t.Run("in-flight approval resumes directly with auto_resume_allowed=false", func(t *testing.T) {
		t.Parallel()
		ctrl := NewLocalAiController("comp-inflight-receipt")
		ctrl.SetDecisionWaitTimeout(3 * time.Second)
		ctrl.SetHasActiveOperation(func() bool { return true })
		rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
		client := &http.Client{Transport: rt}

		reqCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-dm-codex",
			RunID:    "run-live-1",
			TaskID:   "op-live-1",
			Verified: true,
		})
		done := make(chan int, 1)
		go func() {
			req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
			req.Header.Set("Content-Type", "application/json")
			resp, err := client.Do(req)
			if err != nil {
				done <- 0
				return
			}
			_ = resp.Body.Close()
			done <- resp.StatusCode
		}()

		var pending LocalAiPendingDecision
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			status, _ := ctrl.Execute("airlock_status", nil)
			items := status["pending_decisions"].([]LocalAiPendingDecision)
			if len(items) == 1 && items[0].InFlight {
				pending = items[0]
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if pending.DecisionID == "" {
			t.Fatal("timed out waiting for in-flight pending decision")
		}

		receipt, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": pending.DecisionID,
			"choice":      string(privacy.DecisionPseudonymizeAndSend),
		}))
		if err != nil {
			t.Fatalf("submit_decision: %v", err)
		}
		if receipt["in_flight"] != true ||
			receipt["auto_resume_allowed"] != false ||
			receipt["auto_resume_reason"] != AutoResumeReasonInFlightResumedDirectly ||
			receipt["room_id"] != "room-dm-codex" ||
			receipt["run_id"] != "run-live-1" {
			t.Fatalf("unexpected in-flight receipt: %+v", receipt)
		}
		if statusCode := <-done; statusCode != http.StatusOK {
			t.Fatalf("in-flight resumed request status=%d, want 200", statusCode)
		}
	})

	t.Run("concurrent submit_decision resolves once and rejects duplicates under race detector", func(t *testing.T) {
		t.Parallel()
		ctrl := NewLocalAiController("comp-concurrent")
		ctrl.SetDecisionWaitTimeout(0)
		rt := privacy.NewAirlockRoundTripper(upstream.Client().Transport, *ctrl.AirlockConfig())
		client := &http.Client{Transport: rt}

		reqCtx := privacy.WithRequestOrigin(context.Background(), privacy.RequestOrigin{
			RoomID:   "room-dm-codex",
			RunID:    "run-race-1",
			TaskID:   "op-race-1",
			Verified: true,
		})
		req, _ := http.NewRequestWithContext(reqCtx, http.MethodPost, upstream.URL+"/v1/chat/completions", bytes.NewReader(reqPayload))
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		_ = resp.Body.Close()

		status, _ := ctrl.Execute("airlock_status", nil)
		decisionID := status["pending_decisions"].([]LocalAiPendingDecision)[0].DecisionID

		const workers = 12
		var wins atomic.Int32
		var errs atomic.Int32
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				res, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
					"decision_id": decisionID,
					"choice":      string(privacy.DecisionPseudonymizeAndSend),
				}))
				if err != nil {
					errs.Add(1)
					return
				}
				if res["auto_resume_allowed"] == true {
					wins.Add(1)
				}
			}()
		}
		wg.Wait()
		if wins.Load() != 1 || errs.Load() != workers-1 {
			t.Fatalf("concurrent submit_decision wins=%d errs=%d, want 1 and %d", wins.Load(), errs.Load(), workers-1)
		}
	})

	t.Run("ExternalGatewayProxy propagates server-bound lease origin to pending decision and ignores forged headers", func(t *testing.T) {
		t.Parallel()
		ctrl := NewLocalAiController("comp-extgw-origin")
		ctrl.SetDecisionWaitTimeout(0)

		proxy, err := localmodels.StartExternalGatewayProxy(localmodels.ExternalGatewayProxyOptions{
			UpstreamPort: 3425,
			Airlock:      ctrl,
			Transport:    upstream.Client().Transport,
		})
		if err != nil {
			t.Fatalf("StartExternalGatewayProxy: %v", err)
		}
		defer proxy.Close()

		lease, err := proxy.RegisterOperation(localmodels.ExternalGatewayOperationSpec{
			Activity:     networkactivity.Scope{Room: "room-dm-codex", Turn: "run-extgw-42"},
			TaskID:       "op-extgw-42",
			ShortAgentID: "codex",
		})
		if err != nil {
			t.Fatalf("RegisterOperation: %v", err)
		}
		defer lease.Revoke()

		req, _ := http.NewRequest(http.MethodPost, lease.OpenAIBaseURL()+"/chat/completions", bytes.NewReader(reqPayload))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Linger-Room-ID", "room-all")
		req.Header.Set("X-Linger-Run-ID", "run-evil")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("proxy request: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("proxy blocked status=%d, want 403", resp.StatusCode)
		}

		status, _ := ctrl.Execute("airlock_status", nil)
		pending := status["pending_decisions"].([]LocalAiPendingDecision)
		if len(pending) != 1 {
			t.Fatalf("pending len=%d, want 1", len(pending))
		}
		p := pending[0]
		if !p.OriginVerified || p.RoomID != "room-dm-codex" || p.RunID != "run-extgw-42" || p.TaskID != "op-extgw-42" || !strings.HasPrefix(p.SessionID, "extgw-op-") {
			t.Fatalf("unexpected proxy pending decision: %+v", p)
		}

		receipt, err := ctrl.Execute("submit_decision", mustJSON(map[string]any{
			"decision_id": p.DecisionID,
			"choice":      string(privacy.DecisionPseudonymizeAndSend),
		}))
		if err != nil {
			t.Fatalf("submit_decision: %v", err)
		}
		if receipt["auto_resume_allowed"] != true ||
			receipt["auto_resume_reason"] != AutoResumeReasonVerifiedOrigin ||
			receipt["room_id"] != "room-dm-codex" ||
			receipt["run_id"] != "run-extgw-42" ||
			receipt["task_id"] != "op-extgw-42" {
			t.Fatalf("unexpected proxy receipt: %+v", receipt)
		}
	})
}
