package state

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestEnforceCliActionDecisionGateFailClosed(t *testing.T) {
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	future := now.Add(5 * time.Minute)
	past := now.Add(-1 * time.Second)
	validPayload := json.RawMessage(`{"action_code":"privacy.policy.downgrade","domain":"privacy","risk_level":"critical","action_digest":"` + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" + `"}`)

	baseCard := func() *api.DecisionRequestedMessageCard {
		return &api.DecisionRequestedMessageCard{
			DecisionID:            "dec_cli_1",
			Kind:                  "cli_action_confirmation",
			Status:                "pending",
			DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
			ExpiresAt:             &future,
			CliActionConfirmation: validPayload,
		}
	}

	// Valid owner approval strips remember and approval_scope.
	got, err := enforceCliActionDecisionGate(baseCard(), "hu_owner", now, api.DecisionRequest{
		Decision:        "APPROVE",
		ExpectedVersion: 3,
		Remember:        true,
		ApprovalScope:   "always",
	})
	if err != nil {
		t.Fatalf("expected valid owner approve to pass, got err=%v", err)
	}
	if got.Decision != "approve" || got.Remember || got.ApprovalScope != "" {
		t.Fatalf("expected sanitized approve without remember/scope, got %+v", got)
	}

	// Non-owner or empty actor blocked fail-closed.
	for _, actor := range []string{"", "hu_other"} {
		if _, err := enforceCliActionDecisionGate(baseCard(), actor, now, api.DecisionRequest{Decision: "approve"}); err == nil {
			t.Fatalf("expected owner mismatch to fail for actor %q", actor)
		}
		if _, err := enforceCliActionDecisionGate(baseCard(), actor, now, api.DecisionRequest{Decision: "deny"}); err == nil {
			t.Fatalf("expected owner mismatch deny to fail for actor %q", actor)
		}
	}

	// Expired card blocked for both approve and deny.
	expCard := baseCard()
	expCard.ExpiresAt = &past
	if _, err := enforceCliActionDecisionGate(expCard, "hu_owner", now, api.DecisionRequest{Decision: "approve"}); err == nil {
		t.Fatalf("expected expired approve to fail")
	}
	if _, err := enforceCliActionDecisionGate(expCard, "hu_owner", now, api.DecisionRequest{Decision: "deny"}); err == nil {
		t.Fatalf("expected expired deny to fail")
	}

	// Malformed or missing payload blocks approve, allows verified owner deny.
	badPayloads := []json.RawMessage{
		nil,
		json.RawMessage(`null`),
		json.RawMessage(`"bad"`),
		json.RawMessage(`{"action_code":"","domain":"privacy","action_digest":"abc"}`),
		json.RawMessage(`{"action_code":"models.download","domain":"","action_digest":"abc"}`),
		json.RawMessage(`{"action_code":"models.download","domain":"models","action_digest":""}`),
	}
	for i, raw := range badPayloads {
		bad := baseCard()
		bad.CliActionConfirmation = raw
		if _, err := enforceCliActionDecisionGate(bad, "hu_owner", now, api.DecisionRequest{Decision: "approve"}); err == nil {
			t.Fatalf("case %d: expected malformed payload approve to fail", i)
		}
		gotDeny, err := enforceCliActionDecisionGate(bad, "hu_owner", now, api.DecisionRequest{
			Decision:      "deny",
			Remember:      true,
			ApprovalScope: "always",
		})
		if err != nil {
			t.Fatalf("case %d: expected verified owner deny to succeed, got %v", i, err)
		}
		if gotDeny.Remember || gotDeny.ApprovalScope != "" {
			t.Fatalf("case %d: expected deny to strip remember/scope, got %+v", i, gotDeny)
		}
	}

	// Unsupported verbs rejected.
	if _, err := enforceCliActionDecisionGate(baseCard(), "hu_owner", now, api.DecisionRequest{Decision: "submit"}); err == nil {
		t.Fatalf("expected unsupported verb submit to fail")
	}

	// Non-Tier-C cards preserve remember/approval_scope untouched.
	rtCard := &api.DecisionRequestedMessageCard{
		DecisionID: "dec_rt_1",
		Kind:       "runtime_permission",
		Status:     "pending",
	}
	rtReq := api.DecisionRequest{Decision: "approve", Remember: true, ApprovalScope: "always"}
	gotRT, err := enforceCliActionDecisionGate(rtCard, "", now, rtReq)
	if err != nil {
		t.Fatalf("unexpected error for runtime_permission: %v", err)
	}
	if !gotRT.Remember || gotRT.ApprovalScope != "always" {
		t.Fatalf("expected runtime_permission remember/scope preserved, got %+v", gotRT)
	}
}

func TestAppStoreDecideCardEnforcesCliActionGateBeforeHTTP(t *testing.T) {
	var hits atomic.Int32
	var lastReq api.DecisionRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if err := json.NewDecoder(r.Body).Decode(&lastReq); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(api.Message{
			ID:     "msg_1",
			RoomID: "room_1",
			Card: &api.DecisionRequestedMessageCard{
				DecisionID: "dec_cli_store",
				Kind:       "cli_action_confirmation",
				Status:     "approved",
			},
		})
	}))
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeDirect,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("api.NewClient: %v", err)
	}
	store := &AppStore{
		client:   client,
		tenantID: "ten_target",
		identity: &api.CurrentIdentity{
			Actors: []api.Actor{
				{ID: "hu_other_tenant", TenantID: "ten_other"},
			},
		},
		roomMessages: map[string][]api.Message{},
	}
	future := time.Now().Add(8 * time.Minute)
	store.needsYouDecisions = []PendingDecisionItem{
		{
			RoomID: "room_1",
			Card: api.DecisionRequestedMessageCard{
				DecisionID:            "dec_cli_store",
				Kind:                  "cli_action_confirmation",
				Status:                "pending",
				DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
				ExpiresAt:             &future,
				CliActionConfirmation: json.RawMessage(`{"action_code":"models.download","domain":"models","risk_level":"high","action_digest":"deadbeef"}`),
			},
		},
	}

	// Tenant mismatch fails closed (must not fall back to Actors[0]) with zero HTTP hits.
	if _, err := store.DecideCard(context.Background(), "room_1", "dec_cli_store", api.DecisionRequest{
		Decision: "approve",
	}); err == nil {
		t.Fatalf("expected tenant mismatch to fail closed")
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP requests on blocked decision, got %d", hits.Load())
	}

	// Once active tenant matches owner, approve proceeds with Remember & ApprovalScope stripped.
	store.mu.Lock()
	store.identity.Actors = append(store.identity.Actors, api.Actor{ID: "hu_owner", TenantID: "ten_target"})
	store.mu.Unlock()

	if _, err := store.DecideCard(context.Background(), "room_1", "dec_cli_store", api.DecisionRequest{
		Decision:        "approve",
		ExpectedVersion: 1,
		Remember:        true,
		ApprovalScope:   "always",
	}); err != nil {
		t.Fatalf("expected verified owner approve to succeed, got %v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("expected 1 HTTP request, got %d", hits.Load())
	}
	if lastReq.Remember || lastReq.ApprovalScope != "" {
		t.Fatalf("expected HTTP payload to strip remember/scope, got %+v", lastReq)
	}
}
