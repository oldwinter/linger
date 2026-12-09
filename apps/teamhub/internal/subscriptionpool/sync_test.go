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

func TestReconcileProfileTelemetryStateBucketRecoveryAndClockSkewConsistency(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)

	// 1. Single-bucket early clear (existing ready + active gemini bucket -> ready + empty buckets)
	// must signal recoveredToReady so waiting tasks wake immediately.
	futureGemini := now.Add(5 * time.Minute)
	existingSingleBucket := store.LocalComputerSubscriptionAccount{
		ID:              "sub_agy_1",
		Runtime:         "antigravity",
		Enabled:         true,
		Status:          StatusReady,
		BucketCooldowns: encodeBucketCooldownsJSON(map[string]time.Time{"gemini": futureGemini}),
		LastError:       "gemini quota reached",
		UpdatedAt:       pgtype.Timestamptz{Time: now.Add(-time.Minute), Valid: true},
	}
	clearedSingle := reconcileProfileTelemetryState(existingSingleBucket, ProfileRuntimeTelemetry{
		ID:         "sub_agy_1",
		Runtime:    "antigravity",
		Status:     StatusReady,
		ObservedAt: &now,
	}, &now, now)
	if !clearedSingle.changed || clearedSingle.status != StatusReady || !clearedSingle.recoveredToReady || string(clearedSingle.bucketCooldownsJSON) != "{}" {
		t.Fatalf("single-bucket early clear should wake tasks: %+v (buckets=%s)", clearedSingle, string(clearedSingle.bucketCooldownsJSON))
	}

	// 2. Single-bucket natural expiry (stored gemini timestamp <= now, cleared in telemetry)
	// must also mark changed=true, clear stored JSON, and signal recoveredToReady=true.
	expiredSingleExisting := existingSingleBucket
	expiredSingleExisting.BucketCooldowns = encodeBucketCooldownsJSON(map[string]time.Time{"gemini": now.Add(-2 * time.Second)})
	expiredSingle := reconcileProfileTelemetryState(expiredSingleExisting, ProfileRuntimeTelemetry{
		ID:         "sub_agy_1",
		Runtime:    "antigravity",
		Status:     StatusReady,
		ObservedAt: &now,
	}, &now, now)
	if !expiredSingle.changed || expiredSingle.status != StatusReady || !expiredSingle.recoveredToReady || string(expiredSingle.bucketCooldownsJSON) != "{}" {
		t.Fatalf("single-bucket natural expiry should persist clear and wake tasks: %+v (buckets=%s)", expiredSingle, string(expiredSingle.bucketCooldownsJSON))
	}

	// 3. Extending the same cooling bucket must NOT emit a spurious recovery wake.
	extendedSingle := reconcileProfileTelemetryState(existingSingleBucket, ProfileRuntimeTelemetry{
		ID:              "sub_agy_1",
		Runtime:         "antigravity",
		Status:          StatusReady,
		BucketCooldowns: map[string]time.Time{"gemini": now.Add(15 * time.Minute)},
		LastError:       "gemini still limited",
		ObservedAt:      &now,
	}, &now, now)
	if extendedSingle.recoveredToReady {
		t.Fatalf("extending cooling bucket unexpectedly set recoveredToReady=true: %+v", extendedSingle)
	}

	// 4. Escalating from single-bucket gemini cooldown to whole-account "all" cooldown
	// must NOT emit a recovery wake.
	escalatedAll := reconcileProfileTelemetryState(existingSingleBucket, ProfileRuntimeTelemetry{
		ID:              "sub_agy_1",
		Runtime:         "antigravity",
		Status:          StatusRateLimited,
		BucketCooldowns: map[string]time.Time{"all": now.Add(time.Hour)},
		LastError:       "all buckets limited",
		ObservedAt:      &now,
	}, &now, now)
	if escalatedAll.status != StatusRateLimited || !escalatedAll.cooldownUntil.Valid || escalatedAll.recoveredToReady {
		t.Fatalf("escalating to all bucket produced unexpected state: %+v", escalatedAll)
	}

	// 5. Clock skew: reported status=rate_limited with cooldown_until <= now, but
	// bucket_cooldowns still holds an active future "all" bucket -> must remain
	// rate_limited and align cooldown_until to the active "all" bucket deadline.
	pastCooldown := now.Add(-15 * time.Second)
	futureAll := now.Add(10 * time.Minute)
	skewAll := reconcileProfileTelemetryState(store.LocalComputerSubscriptionAccount{
		ID:        "sub_agy_skew",
		Runtime:   "antigravity",
		Enabled:   true,
		Status:    StatusReady,
		UpdatedAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}, ProfileRuntimeTelemetry{
		ID:              "sub_agy_skew",
		Runtime:         "antigravity",
		Status:          StatusRateLimited,
		CooldownUntil:   &pastCooldown,
		BucketCooldowns: map[string]time.Time{"all": futureAll},
		LastError:       "clock skewed all-bucket limit",
		ObservedAt:      &now,
	}, &now, now)
	if skewAll.status != StatusRateLimited || !skewAll.cooldownUntil.Valid || !skewAll.cooldownUntil.Time.UTC().Equal(futureAll) || skewAll.recoveredToReady {
		t.Fatalf("clock-skewed active all bucket downgraded to inconsistent state: %+v (buckets=%s)", skewAll, string(skewAll.bucketCooldownsJSON))
	}

	// 6. Clock skew with both gemini and 3p active in future -> remains rate_limited
	// with cooldown_until set to the earliest of the two active buckets.
	future3P := now.Add(20 * time.Minute)
	skewBoth := reconcileProfileTelemetryState(store.LocalComputerSubscriptionAccount{
		ID:        "sub_agy_skew_both",
		Runtime:   "antigravity",
		Enabled:   true,
		Status:    StatusReady,
		UpdatedAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}, ProfileRuntimeTelemetry{
		ID:            "sub_agy_skew_both",
		Runtime:       "antigravity",
		Status:        StatusRateLimited,
		CooldownUntil: &pastCooldown,
		BucketCooldowns: map[string]time.Time{
			"gemini": futureGemini,
			"3p":     future3P,
		},
		LastError:  "both buckets limited",
		ObservedAt: &now,
	}, &now, now)
	if skewBoth.status != StatusRateLimited || !skewBoth.cooldownUntil.Valid || !skewBoth.cooldownUntil.Time.UTC().Equal(futureGemini) || skewBoth.recoveredToReady {
		t.Fatalf("clock-skewed dual-bucket limit produced inconsistent state: %+v", skewBoth)
	}

	// 7. Contradictory ready + active future "all" bucket normalizes to rate_limited.
	readyWithAll := reconcileProfileTelemetryState(store.LocalComputerSubscriptionAccount{
		ID:        "sub_agy_ready_all",
		Runtime:   "antigravity",
		Enabled:   true,
		Status:    StatusReady,
		UpdatedAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}, ProfileRuntimeTelemetry{
		ID:              "sub_agy_ready_all",
		Runtime:         "antigravity",
		Status:          StatusReady,
		BucketCooldowns: map[string]time.Time{"all": futureAll},
		LastError:       "all bucket active",
		ObservedAt:      &now,
	}, &now, now)
	if readyWithAll.status != StatusRateLimited || !readyWithAll.cooldownUntil.Valid || !readyWithAll.cooldownUntil.Time.UTC().Equal(futureAll) {
		t.Fatalf("ready status with active all bucket was not normalized: %+v", readyWithAll)
	}

	// 8. When one of two buckets expires during clock skew (3p expired, gemini still active),
	// profile transitions to ready with nil cooldown_until, retains gemini bucket, and wakes tasks.
	partialRecovery := reconcileProfileTelemetryState(store.LocalComputerSubscriptionAccount{
		ID:            "sub_agy_partial",
		Runtime:       "antigravity",
		Enabled:       true,
		Status:        StatusRateLimited,
		CooldownUntil: pgtype.Timestamptz{Time: pastCooldown, Valid: true},
		BucketCooldowns: encodeBucketCooldownsJSON(map[string]time.Time{
			"gemini": futureGemini,
			"3p":     pastCooldown,
		}),
		UpdatedAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true},
	}, ProfileRuntimeTelemetry{
		ID:            "sub_agy_partial",
		Runtime:       "antigravity",
		Status:        StatusRateLimited,
		CooldownUntil: &pastCooldown,
		BucketCooldowns: map[string]time.Time{
			"gemini": futureGemini,
			"3p":     pastCooldown,
		},
		LastError:  "gemini still cooling",
		ObservedAt: &now,
	}, &now, now)
	if partialRecovery.status != StatusReady || partialRecovery.cooldownUntil.Valid || !partialRecovery.recoveredToReady {
		t.Fatalf("expected partial bucket recovery to transition to ready and wake tasks: %+v", partialRecovery)
	}
	parsedRemaining := parseActiveBucketCooldownsJSON(partialRecovery.bucketCooldownsJSON, now)
	if len(parsedRemaining) != 1 || !parsedRemaining["gemini"].Equal(futureGemini) {
		t.Fatalf("expected only gemini bucket remaining, got %+v", parsedRemaining)
	}
}
