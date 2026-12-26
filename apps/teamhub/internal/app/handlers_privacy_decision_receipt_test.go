package app

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
)

func TestSubmitPrivacyRouterDecisionStructuredReceiptAndLegacyFailClosed(t *testing.T) {
	var (
		mu             sync.Mutex
		upstreamStatus int
		upstreamBody   []byte
	)
	setUpstream := func(status int, body any) {
		mu.Lock()
		defer mu.Unlock()
		upstreamStatus = status
		if body == nil {
			upstreamBody = nil
			return
		}
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal upstream fixture: %v", err)
		}
		upstreamBody = encoded
	}

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		status := upstreamStatus
		body := append([]byte(nil), upstreamBody...)
		mu.Unlock()
		if status == http.StatusNoContent {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write(body)
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_online"},
		{Key: "decisionId", Value: "dec-key-1"},
	}

	t.Run("passes through verified structured 200 receipt from modern daemon", func(t *testing.T) {
		setUpstream(http.StatusOK, map[string]any{
			"ok": true,
			"result": map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"in_flight":           false,
				"resumed_in_flight":   false,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"task_id":             "op-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
				"auto_resume_reason":  "verified_origin",
			},
		})
		c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
			"choice": "pseudonymize_and_send",
		}, params)
		application.submitPrivacyRouterDecision(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control=%q, want no-store", cc)
		}
		var receipt map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
			t.Fatalf("decode receipt: %v", err)
		}
		if receipt["decision_id"] != "dec-key-1" ||
			receipt["choice"] != "pseudonymize_and_send" ||
			receipt["in_flight"] != false ||
			receipt["room_id"] != "room-dm-codex" ||
			receipt["run_id"] != "run-dm-1" ||
			receipt["task_id"] != "op-dm-1" ||
			receipt["session_id"] != "session-dm-codex" ||
			receipt["origin_verified"] != true ||
			receipt["auto_resume_allowed"] != true ||
			receipt["auto_resume_reason"] != "verified_origin" {
			t.Fatalf("unexpected verified receipt: %+v", receipt)
		}
	})

	t.Run("downgrades legacy 204 upstream response fail-closed to auto_resume_allowed=false", func(t *testing.T) {
		setUpstream(http.StatusNoContent, nil)
		c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
			"choice": "pseudonymize_and_send",
		}, params)
		application.submitPrivacyRouterDecision(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		var receipt map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
			t.Fatalf("decode receipt: %v", err)
		}
		if receipt["auto_resume_allowed"] != false ||
			receipt["auto_resume_reason"] != "legacy_no_receipt" ||
			receipt["origin_verified"] != false ||
			receipt["in_flight"] != false {
			t.Fatalf("legacy 204 must fail closed: %+v", receipt)
		}
	})

	t.Run("downgrades legacy daemon payload lacking auto_resume_allowed fail-closed", func(t *testing.T) {
		setUpstream(http.StatusOK, map[string]any{
			"ok": true,
			"result": map[string]any{
				"decision_id":       "dec-key-1",
				"choice":            "pseudonymize_and_send",
				"resolved":          true,
				"resumed_in_flight": false,
			},
		})
		c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
			"choice": "pseudonymize_and_send",
		}, params)
		application.submitPrivacyRouterDecision(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		var receipt map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &receipt)
		if receipt["auto_resume_allowed"] != false || receipt["auto_resume_reason"] != "legacy_no_receipt" {
			t.Fatalf("legacy payload must fail closed: %+v", receipt)
		}
	})

	t.Run("rejects incomplete or unsafe provenance fail-closed even if upstream claims auto_resume_allowed=true", func(t *testing.T) {
		cases := []struct {
			name   string
			result map[string]any
			reason string
		}{
			{
				name: "missing run_id",
				result: map[string]any{
					"decision_id":         "dec-key-1",
					"room_id":             "room-dm-codex",
					"session_id":          "session-dm-codex",
					"origin_verified":     true,
					"auto_resume_allowed": true,
					"auto_resume_reason":  "verified_origin",
				},
				reason: "missing_origin_context",
			},
			{
				name: "path traversal room_id",
				result: map[string]any{
					"decision_id":         "dec-key-1",
					"room_id":             "../room-all",
					"run_id":              "run-dm-1",
					"session_id":          "session-dm-codex",
					"origin_verified":     true,
					"auto_resume_allowed": true,
					"auto_resume_reason":  "verified_origin",
				},
				reason: "missing_origin_context",
			},
			{
				name: "decision_id mismatch",
				result: map[string]any{
					"decision_id":         "dec-other",
					"room_id":             "room-dm-codex",
					"run_id":              "run-dm-1",
					"session_id":          "session-dm-codex",
					"origin_verified":     true,
					"auto_resume_allowed": true,
					"auto_resume_reason":  "verified_origin",
				},
				reason: "invalid_receipt",
			},
			{
				name: "in-flight direct resume",
				result: map[string]any{
					"decision_id":         "dec-key-1",
					"in_flight":           true,
					"room_id":             "room-dm-codex",
					"run_id":              "run-dm-1",
					"session_id":          "session-dm-codex",
					"origin_verified":     true,
					"auto_resume_allowed": true,
					"auto_resume_reason":  "verified_origin",
				},
				reason: "in_flight_resumed_directly",
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				setUpstream(http.StatusOK, map[string]any{"ok": true, "result": tc.result})
				c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
					"choice": "pseudonymize_and_send",
				}, params)
				application.submitPrivacyRouterDecision(c)
				if rec.Code != http.StatusOK {
					t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
				}
				var receipt map[string]any
				_ = json.Unmarshal(rec.Body.Bytes(), &receipt)
				if receipt["auto_resume_allowed"] != false || receipt["auto_resume_reason"] != tc.reason {
					t.Fatalf("%s: got %+v, want auto_resume_allowed=false reason=%q", tc.name, receipt, tc.reason)
				}
			})
		}
	})

	t.Run("handles concurrent decision submissions cleanly under race detector", func(t *testing.T) {
		setUpstream(http.StatusOK, map[string]any{
			"ok": true,
			"result": map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"in_flight":           false,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
				"auto_resume_reason":  "verified_origin",
			},
		})
		var okCount atomic.Int32
		var wg sync.WaitGroup
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
					"choice": "pseudonymize_and_send",
				}, params)
				application.submitPrivacyRouterDecision(c)
				if rec.Code == http.StatusOK {
					okCount.Add(1)
				}
			}()
		}
		wg.Wait()
		if okCount.Load() != 8 {
			t.Fatalf("concurrent okCount=%d, want 8", okCount.Load())
		}
	})
}
