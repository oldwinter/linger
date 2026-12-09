package state

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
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

func assertGateError(t *testing.T, err error, wantReason cliActionGateReason, i18nKey string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected gate error (%s), got nil", wantReason)
	}
	var gateErr *cliActionGateError
	if !errors.As(err, &gateErr) {
		t.Fatalf("expected *cliActionGateError (%s), got %T: %v", wantReason, err, err)
	}
	if gateErr.reason != wantReason {
		t.Fatalf("expected gate reason %q, got %q", wantReason, gateErr.reason)
	}
	if strings.Contains(err.Error(), "cli_action_confirmation:") {
		t.Fatalf("gate error leaked internal protocol prefix: %q", err.Error())
	}
	if want := i18n.T(i18nKey); err.Error() != want {
		t.Fatalf("gate error text mismatch for %s: got %q, want %q", i18nKey, err.Error(), want)
	}
}

func TestEnforceCliActionDecisionGateLocalizedErrors(t *testing.T) {
	prevPref := i18n.ActivePreference()
	t.Cleanup(func() {
		i18n.SetPreference(prevPref)
	})

	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	future := now.Add(5 * time.Minute)
	past := now.Add(-1 * time.Second)
	validPayload := json.RawMessage(`{"action_code":"privacy.policy.downgrade","domain":"privacy","risk_level":"critical","action_digest":"deadbeef"}`)

	makeCard := func() *api.DecisionRequestedMessageCard {
		return &api.DecisionRequestedMessageCard{
			DecisionID:            "dec_cli_loc",
			Kind:                  "cli_action_confirmation",
			Status:                "pending",
			Version:               1,
			DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner", Kind: "human", DisplayName: "Alex"},
			ExpiresAt:             &future,
			CliActionConfirmation: validPayload,
		}
	}

	type testCase struct {
		name    string
		mutate  func(*api.DecisionRequestedMessageCard)
		actorID string
		req     api.DecisionRequest
		reason  cliActionGateReason
		i18nKey string
	}
	cases := []testCase{
		{
			name:    "unsupported_verb",
			actorID: "hu_owner",
			req:     api.DecisionRequest{Decision: "submit"},
			reason:  cliActionGateUnsupportedVerb,
			i18nKey: "state.err.cli_action_unsupported_verb",
		},
		{
			name:    "owner_only",
			actorID: "hu_other",
			req:     api.DecisionRequest{Decision: "approve"},
			reason:  cliActionGateOwnerOnly,
			i18nKey: "state.err.cli_action_owner_only",
		},
		{
			name:    "not_pending",
			mutate:  func(c *api.DecisionRequestedMessageCard) { c.Status = "denied" },
			actorID: "hu_owner",
			req:     api.DecisionRequest{Decision: "approve"},
			reason:  cliActionGateNotPending,
			i18nKey: "state.err.cli_action_not_pending",
		},
		{
			name:    "expired",
			mutate:  func(c *api.DecisionRequestedMessageCard) { c.ExpiresAt = &past },
			actorID: "hu_owner",
			req:     api.DecisionRequest{Decision: "approve"},
			reason:  cliActionGateExpired,
			i18nKey: "state.err.cli_action_expired",
		},
		{
			name:    "invalid_payload",
			mutate:  func(c *api.DecisionRequestedMessageCard) { c.CliActionConfirmation = nil },
			actorID: "hu_owner",
			req:     api.DecisionRequest{Decision: "approve"},
			reason:  cliActionGateInvalidPayload,
			i18nKey: "state.err.cli_action_invalid_payload",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			i18n.SetPreference(config.LanguageEN)
			cEN := makeCard()
			if tc.mutate != nil {
				tc.mutate(cEN)
			}
			_, errEN := enforceCliActionDecisionGate(cEN, tc.actorID, now, tc.req)
			assertGateError(t, errEN, tc.reason, tc.i18nKey)

			i18n.SetPreference(config.LanguageZhHans)
			cZH := makeCard()
			if tc.mutate != nil {
				tc.mutate(cZH)
			}
			_, errZH := enforceCliActionDecisionGate(cZH, tc.actorID, now, tc.req)
			assertGateError(t, errZH, tc.reason, tc.i18nKey)
			if errZH.Error() == errEN.Error() {
				t.Fatalf("expected zh-Hans error to differ from en for %s, both were %q", tc.name, errZH.Error())
			}
		})
	}
}

func TestAppStoreDecideCardBlocksStaleInboxAfterSSECardChanged(t *testing.T) {
	prevPref := i18n.ActivePreference()
	i18n.SetPreference(config.LanguageZhHans)
	t.Cleanup(func() {
		i18n.SetPreference(prevPref)
	})

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Error(w, "unexpected HTTP call", http.StatusInternalServerError)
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

	future := time.Now().Add(8 * time.Minute)
	payload := json.RawMessage(`{"action_code":"privacy.policy.downgrade","domain":"privacy","risk_level":"critical","action_digest":"deadbeef"}`)

	store := &AppStore{
		client:   client,
		tenantID: "ten_1",
		identity: &api.CurrentIdentity{
			Actors: []api.Actor{{ID: "hu_owner", TenantID: "ten_1"}},
		},
		needsYouDecisions: []PendingDecisionItem{
			{
				RoomID: "room_1",
				Card: api.DecisionRequestedMessageCard{
					DecisionID:            "dec_cli_stale",
					Kind:                  "cli_action_confirmation",
					Status:                "pending",
					Version:               1,
					DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
					ExpiresAt:             &future,
					CliActionConfirmation: payload,
				},
			},
		},
		roomMessages: map[string][]api.Message{
			"room_1": {
				{
					ID:     "msg_1",
					RoomID: "room_1",
					Card: &api.DecisionRequestedMessageCard{
						DecisionID:            "dec_cli_stale",
						Kind:                  "cli_action_confirmation",
						Status:                "denied",
						Version:               2,
						DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
						ExpiresAt:             &future,
						CliActionConfirmation: payload,
					},
				},
			},
		},
	}

	// Simulate SSE card.changed -> LoadRoomMessages -> rebuildPendingDecisionsLocked.
	store.mu.Lock()
	store.rebuildPendingDecisionsLocked()
	pendingCount := len(store.pendingDecisions)
	store.mu.Unlock()
	if pendingCount != 0 {
		t.Fatalf("expected pendingDecisions=0 after rebuild, got %d", pendingCount)
	}

	_, err = store.DecideCard(context.Background(), "room_1", "dec_cli_stale", api.DecisionRequest{
		Decision:        "approve",
		ExpectedVersion: 1,
	})
	assertGateError(t, err, cliActionGateNotPending, "state.err.cli_action_not_pending")
	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP hits when roomMessages holds newer terminal card, got %d", hits.Load())
	}
	store.mu.RLock()
	transientErr := store.transientError
	store.mu.RUnlock()
	if transientErr != i18n.T("state.err.cli_action_not_pending") {
		t.Fatalf("expected localized transientError, got %q", transientErr)
	}
}

func TestLookupDecisionCardLockedPrecedence(t *testing.T) {
	future := time.Now().Add(5 * time.Minute)
	payload := json.RawMessage(`{"action_code":"models.download","domain":"models","risk_level":"high","action_digest":"abc123"}`)

	t.Run("same_version_terminal_beats_pending_across_inbox_and_snoozed", func(t *testing.T) {
		store := &AppStore{
			needsYouDecisions: []PendingDecisionItem{
				{
					RoomID: "room_1",
					Card: api.DecisionRequestedMessageCard{
						DecisionID:            "dec_tie",
						Kind:                  "cli_action_confirmation",
						Status:                "pending",
						Version:               1,
						DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
						ExpiresAt:             &future,
						CliActionConfirmation: payload,
					},
				},
			},
			snoozedDecisions: []PendingDecisionItem{
				{
					RoomID: "room_1",
					Card: api.DecisionRequestedMessageCard{
						DecisionID:            "dec_tie",
						Kind:                  "cli_action_confirmation",
						Status:                "pending",
						Version:               1,
						DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
						ExpiresAt:             &future,
						CliActionConfirmation: payload,
					},
				},
			},
			roomMessages: map[string][]api.Message{
				"room_1": {
					{
						ID:     "msg_1",
						RoomID: "room_1",
						Card: &api.DecisionRequestedMessageCard{
							DecisionID:            "dec_tie",
							Kind:                  "cli_action_confirmation",
							Status:                "expired",
							Version:               1,
							DecisionOwner:         api.MessageCardActorRef{ID: "hu_owner"},
							ExpiresAt:             &future,
							CliActionConfirmation: payload,
						},
					},
				},
			},
		}
		store.mu.RLock()
		got := store.lookupDecisionCardLocked("room_1", "dec_tie")
		store.mu.RUnlock()
		if got == nil || got.Status != "expired" {
			t.Fatalf("expected terminal expired card to beat same-version pending, got %+v", got)
		}
	})

	t.Run("higher_version_wins_regardless_of_cache_bucket", func(t *testing.T) {
		store := &AppStore{
			needsYouDecisions: []PendingDecisionItem{
				{
					RoomID: "room_1",
					Card: api.DecisionRequestedMessageCard{
						DecisionID: "dec_ver",
						Kind:       "cli_action_confirmation",
						Status:     "pending",
						Version:    3,
						Title:      "fresh_inbox",
					},
				},
			},
			roomMessages: map[string][]api.Message{
				"room_1": {
					{
						ID:     "msg_1",
						RoomID: "room_1",
						Card: &api.DecisionRequestedMessageCard{
							DecisionID: "dec_ver",
							Kind:       "cli_action_confirmation",
							Status:     "pending",
							Version:    2,
							Title:      "stale_room",
						},
					},
				},
			},
		}
		store.mu.RLock()
		got := store.lookupDecisionCardLocked("room_1", "dec_ver")
		store.mu.RUnlock()
		if got == nil || got.Version != 3 || got.Title != "fresh_inbox" {
			t.Fatalf("expected version 3 card to win, got %+v", got)
		}
	})

	t.Run("target_room_message_preferred_on_equal_version_and_status", func(t *testing.T) {
		store := &AppStore{
			needsYouDecisions: []PendingDecisionItem{
				{
					RoomID: "room_target",
					Card: api.DecisionRequestedMessageCard{
						DecisionID: "dec_room",
						Kind:       "cli_action_confirmation",
						Status:     "pending",
						Version:    2,
						Title:      "inbox_copy",
					},
				},
			},
			roomMessages: map[string][]api.Message{
				"room_other": {
					{
						ID:     "msg_other",
						RoomID: "room_other",
						Card: &api.DecisionRequestedMessageCard{
							DecisionID: "dec_room",
							Kind:       "cli_action_confirmation",
							Status:     "pending",
							Version:    2,
							Title:      "other_room_copy",
						},
					},
				},
				"room_target": {
					{
						ID:     "msg_target",
						RoomID: "room_target",
						Card: &api.DecisionRequestedMessageCard{
							DecisionID: "dec_room",
							Kind:       "cli_action_confirmation",
							Status:     "pending",
							Version:    2,
							Title:      "target_room_copy",
						},
					},
				},
			},
		}
		store.mu.RLock()
		got := store.lookupDecisionCardLocked("room_target", "dec_room")
		store.mu.RUnlock()
		if got == nil || got.Title != "target_room_copy" {
			t.Fatalf("expected target room message to win tie, got %+v", got)
		}
	})
}
