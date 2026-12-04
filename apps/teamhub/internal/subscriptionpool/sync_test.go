package subscriptionpool

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestHTTPPusherSendsAuthorizedSnapshotAndHandlesRollingUpgradeFallbacks(t *testing.T) {
	t.Parallel()

	var capturedAuth, capturedPath string
	var capturedBody nodeServicesSyncRequest
	mode := "ok"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedAuth = r.Header.Get("Authorization")
		capturedPath = r.URL.Path
		if err := json.NewDecoder(r.Body).Decode(&capturedBody); err != nil {
			t.Errorf("decode body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch mode {
		case "ok":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"profiles":[{"id":"sub_1","runtime":"claude","status":"ready","usage":{"input_tokens":500,"output_tokens":120,"cache_read_tokens":40,"requests":2},"updated_at":"2026-12-04T20:00:00Z"}]}`))
		case "offline":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"Local Computer is offline"}}`))
		case "unsupported":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"SUBSCRIPTION_POOL_SYNC_UNSUPPORTED","message":"Upgrade required"}}`))
		case "error":
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":{"code":"SUBSCRIPTION_POOL_SYNC_FAILED","message":"disk full"}}`))
		}
	}))
	t.Cleanup(server.Close)

	pusher := NewHTTPPusher(server.URL, "secret-token-123", server.Client(), nil)
	event := ConfigSyncEvent{
		TenantID:     "tenant_acme",
		OwnerActorID: "actor_alice",
		ComputerID:   "comp_1",
		Profiles: []ProfileConfigSnapshot{
			{ID: "sub_1", Runtime: "claude", Label: "Work", HomeDir: "~/.claude-work", Priority: 1, Enabled: true},
		},
		ResetProfileIDs: []string{"sub_1"},
	}

	reconciled, err := pusher(context.Background(), event)
	if err != nil {
		t.Fatalf("pusher ok: %v", err)
	}
	if capturedAuth != "Bearer secret-token-123" {
		t.Fatalf("Authorization = %q, want Bearer secret-token-123", capturedAuth)
	}
	if capturedPath != "/v1/tenants/tenant_acme/owners/actor_alice/local-computers/comp_1/subscription-accounts:sync" {
		t.Fatalf("path = %q", capturedPath)
	}
	if len(capturedBody.Profiles) != 1 || len(capturedBody.ResetProfileIDs) != 1 || capturedBody.ResetProfileIDs[0] != "sub_1" {
		t.Fatalf("unexpected sync payload: %+v", capturedBody)
	}
	if len(reconciled) != 1 || reconciled[0].InputTokens != 500 || reconciled[0].Requests != 2 {
		t.Fatalf("unexpected reconciled telemetry: %+v", reconciled)
	}

	mode = "offline"
	if reconciled, err := pusher(context.Background(), event); err != nil || reconciled != nil {
		t.Fatalf("expected clean nil fallback on offline, got reconciled=%+v err=%v", reconciled, err)
	}

	mode = "unsupported"
	if reconciled, err := pusher(context.Background(), event); err != nil || reconciled != nil {
		t.Fatalf("expected clean nil fallback on rolling-upgrade unsupported, got reconciled=%+v err=%v", reconciled, err)
	}

	mode = "error"
	if _, err := pusher(context.Background(), event); err == nil {
		t.Fatalf("expected error on HTTP 502")
	}
}

func TestReconcileProfileTelemetryStateConflictResolution(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 4, 20, 0, 0, 0, time.UTC)

	// 1. Disabled profile in TeamHub stays disabled despite Daemon reporting ready.
	disabledExisting := store.LocalComputerSubscriptionAccount{
		ID:            "sub_disabled",
		Runtime:       "claude",
		Enabled:       false,
		Status:        StatusDisabled,
		InputTokens:   100,
		RequestsCount: 2,
		UpdatedAt:     pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
	}
	mergedDisabled := reconcileProfileTelemetryState(disabledExisting, ProfileRuntimeTelemetry{
		ID:          "sub_disabled",
		Runtime:     "claude",
		Status:      StatusReady,
		InputTokens: 50, // lower counter must not regress existing 100
		Requests:    4,
	}, &now, now)
	if mergedDisabled.status != StatusDisabled || mergedDisabled.inputTokens != 100 || mergedDisabled.requestsCount != 4 || mergedDisabled.recoveredToReady {
		t.Fatalf("unexpected disabled merge: %+v", mergedDisabled)
	}

	// 2. Manual ResetCooldown in TeamHub newer than stale Daemon rate_limited observation is preserved.
	staleObserved := now.Add(-5 * time.Minute)
	futureCooldown := now.Add(time.Hour)
	resetExisting := store.LocalComputerSubscriptionAccount{
		ID:        "sub_reset",
		Runtime:   "claude",
		Enabled:   true,
		Status:    StatusReady,
		UpdatedAt: pgtype.Timestamptz{Time: now.Add(-1 * time.Minute), Valid: true},
	}
	mergedReset := reconcileProfileTelemetryState(resetExisting, ProfileRuntimeTelemetry{
		ID:            "sub_reset",
		Runtime:       "claude",
		Status:        StatusRateLimited,
		CooldownUntil: &futureCooldown,
		LastError:     "stale 429",
		ObservedAt:    &staleObserved,
	}, &staleObserved, now)
	if mergedReset.status != StatusReady || mergedReset.cooldownUntil.Valid || mergedReset.lastError != "" {
		t.Fatalf("expected manual reset preserved over stale rate_limited report, got %+v", mergedReset)
	}

	// 3. Expired rate_limited cooldown auto-normalizes to ready and signals recovery.
	pastCooldown := now.Add(-10 * time.Second)
	rateLimitedExisting := store.LocalComputerSubscriptionAccount{
		ID:            "sub_recover",
		Runtime:       "codex",
		Enabled:       true,
		Status:        StatusRateLimited,
		CooldownUntil: pgtype.Timestamptz{Time: pastCooldown, Valid: true},
		LastError:     "5h limit",
		UpdatedAt:     pgtype.Timestamptz{Time: now.Add(-2 * time.Hour), Valid: true},
	}
	mergedRecovered := reconcileProfileTelemetryState(rateLimitedExisting, ProfileRuntimeTelemetry{
		ID:            "sub_recover",
		Runtime:       "codex",
		Status:        StatusRateLimited,
		CooldownUntil: &pastCooldown,
		ObservedAt:    &now,
	}, &now, now)
	if mergedRecovered.status != StatusReady || mergedRecovered.cooldownUntil.Valid || !mergedRecovered.recoveredToReady {
		t.Fatalf("expected expired cooldown to recover to ready, got %+v", mergedRecovered)
	}
}
