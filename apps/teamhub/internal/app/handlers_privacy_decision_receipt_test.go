package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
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
					"choice":              "pseudonymize_and_send",
					"resolved":            true,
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
					"choice":              "pseudonymize_and_send",
					"resolved":            true,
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
					"choice":              "pseudonymize_and_send",
					"resolved":            true,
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
					"choice":              "pseudonymize_and_send",
					"resolved":            true,
					"in_flight":           true,
					"resumed_in_flight":   true,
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
				"resolved":            true,
				"in_flight":           false,
				"resumed_in_flight":   false,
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
					var receipt map[string]any
					if json.Unmarshal(rec.Body.Bytes(), &receipt) == nil && receipt["auto_resume_allowed"] == true {
						okCount.Add(1)
					}
				}
			}()
		}
		wg.Wait()
		if okCount.Load() != 8 {
			t.Fatalf("concurrent okCount=%d, want 8", okCount.Load())
		}
	})
}

func TestPrivacyDecisionReceiptStrictIdentityAndContractFailClosed(t *testing.T) {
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

	invalidCases := []struct {
		name           string
		requestChoice  string
		upstreamResult any
		envelope       map[string]any
	}{
		{
			name:          "missing decision_id even when claiming auto_resume_allowed and origin_verified",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
				"auto_resume_reason":  "verified_origin",
			},
		},
		{
			name:          "empty decision_id",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "decision_id with illegal path traversal characters",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "../dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "decision_id with control character",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1\x00",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "decision_id with leading and trailing whitespace",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         " dec-key-1 ",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "decision_id with internal space",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec key 1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "decision_id with newline",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1\n",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "missing choice",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "choice mismatch against requested pseudonymize_and_send",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "abort",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "choice padded with spaces",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              " pseudonymize_and_send ",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "choice mismatch when requested abort but upstream echoes pseudonymize_and_send",
			requestChoice: "abort",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "missing resolved flag",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "resolved=false unconfirmed state",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            false,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "rejected=true state",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"rejected":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
			},
		},
		{
			name:          "contradictory denied_or_aborted reason on pseudonymize_and_send",
			requestChoice: "pseudonymize_and_send",
			upstreamResult: map[string]any{
				"decision_id":         "dec-key-1",
				"choice":              "pseudonymize_and_send",
				"resolved":            true,
				"room_id":             "room-dm-codex",
				"run_id":              "run-dm-1",
				"session_id":          "session-dm-codex",
				"origin_verified":     true,
				"auto_resume_allowed": true,
				"auto_resume_reason":  "denied_or_aborted",
			},
		},
		{
			name:          "envelope ok=false fails closed",
			requestChoice: "pseudonymize_and_send",
			envelope: map[string]any{
				"ok": false,
				"result": map[string]any{
					"decision_id":         "dec-key-1",
					"choice":              "pseudonymize_and_send",
					"resolved":            true,
					"room_id":             "room-dm-codex",
					"run_id":              "run-dm-1",
					"session_id":          "session-dm-codex",
					"origin_verified":     true,
					"auto_resume_allowed": true,
				},
			},
		},
		{
			name:          "bare empty 200 JSON object fails closed as invalid_receipt",
			requestChoice: "pseudonymize_and_send",
			envelope:      map[string]any{},
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.envelope != nil {
				setUpstream(http.StatusOK, tc.envelope)
			} else {
				setUpstream(http.StatusOK, map[string]any{"ok": true, "result": tc.upstreamResult})
			}
			c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
				"choice": tc.requestChoice,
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
				receipt["origin_verified"] != false ||
				receipt["resolved"] != false ||
				receipt["auto_resume_reason"] != "invalid_receipt" ||
				receipt["decision_id"] != "dec-key-1" ||
				receipt["choice"] != tc.requestChoice {
				t.Fatalf("%s: expected strict invalid_receipt fail-closed, got %+v", tc.name, receipt)
			}
			for _, forbidden := range []string{"room_id", "run_id", "task_id", "session_id"} {
				if _, exists := receipt[forbidden]; exists {
					t.Fatalf("%s: invalid receipt leaked %q: %+v", tc.name, forbidden, receipt)
				}
			}
		})
	}

	t.Run("rejects whitespace in requested decision_id directly in normalizePrivacyDecisionReceipt", func(t *testing.T) {
		receipt := normalizePrivacyDecisionReceipt("dec key 1", "pseudonymize_and_send", map[string]any{
			"decision_id":         "dec key 1",
			"choice":              "pseudonymize_and_send",
			"resolved":            true,
			"room_id":             "room-dm-codex",
			"run_id":              "run-dm-1",
			"session_id":          "session-dm-codex",
			"origin_verified":     true,
			"auto_resume_allowed": true,
		})
		if receipt["auto_resume_allowed"] != false ||
			receipt["origin_verified"] != false ||
			receipt["auto_resume_reason"] != "invalid_receipt" ||
			receipt["decision_id"] != "" {
			t.Fatalf("expected sanitized invalid_receipt for spaced decision_id, got %+v", receipt)
		}
	})

	t.Run("accepts complete valid daemon 200 receipt with exact identity and provenance", func(t *testing.T) {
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
		var receipt map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
			t.Fatalf("decode receipt: %v", err)
		}
		if receipt["auto_resume_allowed"] != true ||
			receipt["origin_verified"] != true ||
			receipt["resolved"] != true ||
			receipt["auto_resume_reason"] != "verified_origin" ||
			receipt["decision_id"] != "dec-key-1" ||
			receipt["choice"] != "pseudonymize_and_send" ||
			receipt["room_id"] != "room-dm-codex" ||
			receipt["run_id"] != "run-dm-1" ||
			receipt["session_id"] != "session-dm-codex" {
			t.Fatalf("unexpected valid receipt: %+v", receipt)
		}
	})

	t.Run("legacy daemon 204 fails closed to legacy_no_receipt while other fetchNodeServicesJSON callers still treat 204 as error", func(t *testing.T) {
		setUpstream(http.StatusNoContent, nil)
		c, rec := localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-key-1", map[string]any{
			"choice": "pseudonymize_and_send",
		}, params)
		application.submitPrivacyRouterDecision(c)
		if rec.Code != http.StatusOK {
			t.Fatalf("decision 204 status=%d body=%s, want 200", rec.Code, rec.Body.String())
		}
		var receipt map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
			t.Fatalf("decode legacy receipt: %v", err)
		}
		if receipt["auto_resume_allowed"] != false ||
			receipt["origin_verified"] != false ||
			receipt["auto_resume_reason"] != "legacy_no_receipt" {
			t.Fatalf("legacy 204 receipt must fail closed: %+v", receipt)
		}

		// Generic fetchNodeServicesJSON must NOT silently turn 204 into an empty JSON object.
		if _, err := application.fetchNodeServicesJSON(context.Background(), http.MethodPut, "/internal/v1/hybrid-router/savings/reference-model", map[string]any{"model_id": "gpt-5"}, localAiControlTimeout); err == nil {
			t.Fatal("fetchNodeServicesJSON unexpectedly succeeded on HTTP 204")
		}
	})
}

func TestSetSavingsReferenceModelFallsBackToDefaultSnapshotOnUpstreamNoContent(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/hybrid-router/savings/reference-model" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	c, rec := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/savings/reference-model", map[string]any{
		"model_id": "gpt-5",
	}, prParams)
	application.setSavingsReferenceModel(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s, want 200", rec.Code, rec.Body.String())
	}
	if strings.TrimSpace(rec.Body.String()) == "{}" {
		t.Fatalf("setSavingsReferenceModel returned empty JSON {} on upstream 204 instead of defaultSavingsSnapshot")
	}

	var snapshot map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &snapshot); err != nil {
		t.Fatalf("decode savings snapshot: %v", err)
	}
	if snapshot["referenceModelId"] != "gpt-5" {
		t.Fatalf("referenceModelId=%v, want gpt-5 (snapshot=%+v)", snapshot["referenceModelId"], snapshot)
	}
	for _, requiredKey := range []string{"monthKey", "month_saved_usd", "total_saved_tokens", "local_offload_ratio_pct", "per_task", "updated_at"} {
		if _, exists := snapshot[requiredKey]; !exists {
			t.Fatalf("default savings snapshot missing required field %q: %+v", requiredKey, snapshot)
		}
	}

	cfg, err := application.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_space", "comp_1")
	if err != nil {
		t.Fatalf("read saved config: %v", err)
	}
	if cfg.ReferenceModelID != "gpt-5" {
		t.Fatalf("persisted ReferenceModelID=%q, want gpt-5", cfg.ReferenceModelID)
	}
}
