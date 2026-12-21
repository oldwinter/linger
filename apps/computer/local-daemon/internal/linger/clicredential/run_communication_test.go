package clicredential

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRunCommunicationRequiresNegotiatedDaemonGrant(t *testing.T) {
	for _, tc := range []struct {
		name, version, agent string
		count                int
		available            bool
	}{
		{"matching", "v1", "agent", 1, true},
		{"review", "v1", "agent", 1, true},
		{"unbound", "v1", "agent", 1, false},
		{"legacy", "", "agent", 0, false},
		{"missing grant", "v1", "agent", 0, false},
		{"duplicate grant", "v1", "agent", 2, false},
		{"incompatible", "v2", "agent", 1, false},
		{"missing identity", "v1", "", 1, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			grant := "standard.private-daemon-grant"
			if tc.name == "review" {
				grant = "review.private-daemon-grant"
			}
			if tc.name == "unbound" {
				grant = "private-daemon-grant"
			}
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("X-TeamHub-Run-Communication") != "v1" {
					t.Error("missing capability request")
				}
				if tc.version != "" {
					w.Header().Set("X-TeamHub-Run-Communication", tc.version)
				}
				for range tc.count {
					w.Header().Add("X-TeamHub-Run-Grant", grant)
				}
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"access_token": testRunTokenA, "run_id": "run", "tenant_id": "tenant", "agent_id": tc.agent,
					"context_kind": "room", "context_id": "room", "policy_mode": "default", "expires_at": time.Now().Add(time.Minute),
				})
			}))
			defer s.Close()
			got, err := exchangeRunTokenHTTP(t.Context(), s.Client(), Profile{TenantID: "tenant", AgentID: "agent", URL: s.URL}, "synthetic", RunTokenRequest{TenantID: "tenant", AgentID: "agent", RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default"})
			if err != nil || (got.CommunicationGrant == grant) != tc.available || got.CommunicationStandard != (tc.name == "matching") {
				t.Fatal("unexpected capability negotiation result")
			}
			raw, err := json.Marshal(got)
			if err != nil || bytes.Contains(raw, []byte(grant)) {
				t.Fatal("private grant exposed through JSON")
			}
		})
	}
}
