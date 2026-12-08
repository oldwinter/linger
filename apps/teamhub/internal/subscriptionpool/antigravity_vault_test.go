package subscriptionpool

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNewHTTPAntigravityVaultCallerRoundTripAndErrors(t *testing.T) {
	t.Parallel()

	futureGemini := time.Now().UTC().Add(30 * time.Minute).Truncate(time.Second)
	future3P := time.Now().UTC().Add(2 * time.Hour).Truncate(time.Second)

	var seenPath string
	var seenAuth string
	var seenBody nodeServicesAntigravityVaultRequest

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&seenBody); err != nil {
			t.Errorf("decode body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch seenBody.Action {
		case "remove":
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":{"code":"ANTIGRAVITY_ACCOUNT_ACTIVE","message":"Switch away before removing.","retryable":false}}`))
			return
		case "select":
			changed := true
			invalidated := true
			resp := nodeServicesAntigravityVaultResponse{
				Action: "select",
				Snapshot: wireAntigravityVaultSnapshot{
					StorageMode: "keychain",
					Revision:    "rev-after",
					CurrentAccount: AntigravityVaultCurrentAccount{
						Present:     true,
						Saved:       true,
						AccountID:   "agvacct_0123456789abcdef",
						Email:       "work@example.com",
						DisplayName: "Work Pro",
						StorageMode: "keychain",
						Revision:    "rev-after",
					},
					Accounts: []wireAntigravityVaultAccount{
						{
							ID:             "agvacct_0123456789abcdef",
							Email:          "work@example.com",
							DisplayName:    "Work Pro",
							Subject:        "sub-work",
							AccountKeyHash: "hash-work",
							IsActive:       true,
							StorageMode:    "keychain",
							Priority:       1,
							Enabled:        true,
							Status:         "rate_limited",
							CooldownUntil:  futureGemini.Format(time.RFC3339),
							BucketCooldowns: map[string]string{
								"gemini": futureGemini.Format(time.RFC3339),
								"3p":     future3P.Format(time.RFC3339),
							},
							Usage: wireProfileUsage{
								InputTokens:  1200,
								OutputTokens: 450,
								Requests:     7,
							},
							CreatedAt: "2026-12-01T00:00:00Z",
							UpdatedAt: "2026-12-09T00:00:00Z",
						},
					},
					Changed:         &changed,
					TargetAccountID: "agvacct_0123456789abcdef",
					InvalidatedOK:   &invalidated,
				},
			}
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(resp)
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	t.Cleanup(srv.Close)

	caller := NewHTTPAntigravityVaultCaller(srv.URL, "secret-internal-token", srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	snap, err := caller(context.Background(), AntigravityVaultRequest{
		TenantID:         "ten_1",
		OwnerActorID:     "actor_1",
		ComputerID:       "comp_1",
		Action:           "select",
		AccountID:        "agvacct_0123456789abcdef",
		ExpectedRevision: "rev-before",
	})
	if err != nil {
		t.Fatalf("caller(select): %v", err)
	}
	if seenPath != "/v1/tenants/ten_1/owners/actor_1/local-computers/comp_1/antigravity-vault:execute" {
		t.Fatalf("path = %q", seenPath)
	}
	if seenAuth != "Bearer secret-internal-token" {
		t.Fatalf("auth = %q", seenAuth)
	}
	if seenBody.AccountID != "agvacct_0123456789abcdef" || seenBody.ExpectedRevision != "rev-before" {
		t.Fatalf("sent body = %+v", seenBody)
	}
	if snap.StorageMode != "keychain" || snap.Revision != "rev-after" || len(snap.Accounts) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	acct := snap.Accounts[0]
	if !acct.IsActive || acct.Email != "work@example.com" || len(acct.BucketCooldowns) != 2 {
		t.Fatalf("unexpected account: %+v", acct)
	}
	if !acct.BucketCooldowns["gemini"].Equal(futureGemini) || !acct.BucketCooldowns["3p"].Equal(future3P) {
		t.Fatalf("bucket_cooldowns = %+v", acct.BucketCooldowns)
	}
	if snap.Changed == nil || !*snap.Changed || snap.InvalidatedOK == nil || !*snap.InvalidatedOK {
		t.Fatalf("expected changed & invalidated_ok flags: %+v", snap)
	}

	_, err = caller(context.Background(), AntigravityVaultRequest{
		TenantID:     "ten_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
		Action:       "remove",
		AccountID:    "agvacct_0123456789abcdef",
	})
	var vaultErr *AntigravityVaultError
	if !errors.As(err, &vaultErr) {
		t.Fatalf("expected AntigravityVaultError, got %v", err)
	}
	if vaultErr.StatusCode != http.StatusConflict || vaultErr.Code != "ANTIGRAVITY_ACCOUNT_ACTIVE" || vaultErr.Retryable {
		t.Fatalf("unexpected vault error: %+v", vaultErr)
	}
}

func TestExecuteAntigravityVaultNotifiesReadyOnlyOnRecoveryActions(t *testing.T) {
	t.Parallel()

	svc := New(nil)
	svc.SetLogger(slog.New(slog.NewTextHandler(io.Discard, nil)))
	svc.SetAntigravityVaultCaller(func(_ context.Context, _ AntigravityVaultRequest) (AntigravityVaultSnapshot, error) {
		return AntigravityVaultSnapshot{StorageMode: "keychain"}, nil
	})

	var mu sync.Mutex
	var woken []string
	svc.SetOnAccountReady(func(_ context.Context, tenantID, runtime string) {
		mu.Lock()
		woken = append(woken, tenantID+":"+runtime)
		mu.Unlock()
	})

	for _, action := range []string{"list", "update", "reorder", "remove", "save_current", "select", "reset_cooldown"} {
		if _, err := svc.ExecuteAntigravityVault(context.Background(), AntigravityVaultRequest{
			TenantID:     "ten_wake",
			OwnerActorID: "actor_owner",
			ComputerID:   "comp_wake",
			Action:       action,
		}); err != nil {
			t.Fatalf("ExecuteAntigravityVault(%s): %v", action, err)
		}
	}

	mu.Lock()
	defer mu.Unlock()
	if len(woken) != 3 {
		t.Fatalf("woken = %v, want 3 notifications (save_current, select, reset_cooldown)", woken)
	}
	for _, entry := range woken {
		if entry != "ten_wake:antigravity" {
			t.Fatalf("unexpected wakeup entry %q", entry)
		}
	}
}

func TestAccountFromRowBucketCooldownsAndOwnerRedaction(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	future := now.Add(45 * time.Minute)
	past := now.Add(-10 * time.Minute)
	rawBuckets, err := json.Marshal(map[string]string{
		"gemini": future.Format(time.RFC3339),
		"3p":     past.Format(time.RFC3339),
		"   ":    future.Format(time.RFC3339),
		"badts":  "not-a-timestamp",
	})
	if err != nil {
		t.Fatalf("marshal buckets: %v", err)
	}

	row := store.LocalComputerSubscriptionAccount{
		ID:              "subacct_1",
		ComputerID:      "comp_1",
		Runtime:         "antigravity",
		Label:           "Work",
		HomeDir:         "/Users/alice/.agy",
		ConfigRef:       "work",
		Priority:        1,
		Enabled:         true,
		Status:          "rate_limited",
		BucketCooldowns: rawBuckets,
		AccountEmail:    "alice@example.com",
		AccountSubject:  "sub-alice-123",
		IsNativeActive:  true,
		StorageMode:     "keychain",
		CreatedAt:       pgtype.Timestamptz{Time: now, Valid: true},
		UpdatedAt:       pgtype.Timestamptz{Time: now, Valid: true},
	}

	ownerView := accountFromRow(row, true, now)
	if ownerView.AccountEmail != "alice@example.com" || ownerView.AccountSubject != "sub-alice-123" {
		t.Fatalf("owner view missing email/subject: %+v", ownerView)
	}
	if !ownerView.IsNativeActive || ownerView.StorageMode != "keychain" {
		t.Fatalf("owner view missing native flags: %+v", ownerView)
	}
	if len(ownerView.BucketCooldowns) != 1 || !ownerView.BucketCooldowns["gemini"].Equal(future) {
		t.Fatalf("expected only active gemini bucket, got %+v", ownerView.BucketCooldowns)
	}

	memberView := accountFromRow(row, false, now)
	if memberView.AccountEmail != "" || memberView.AccountSubject != "" || memberView.HomeDir != "" {
		t.Fatalf("non-owner view must redact private fields: %+v", memberView)
	}
	if memberView.StorageMode != "keychain" || len(memberView.BucketCooldowns) != 1 {
		t.Fatalf("non-owner view should retain non-secret storage_mode and active bucket_cooldowns: %+v", memberView)
	}

	// Ensure marshaled owner view never contains token keys.
	encoded, err := json.Marshal(ownerView)
	if err != nil {
		t.Fatalf("marshal ownerView: %v", err)
	}
	lower := strings.ToLower(string(encoded))
	for _, forbidden := range []string{"access_token", "refresh_token", "id_token"} {
		if strings.Contains(lower, forbidden) {
			t.Fatalf("unexpected secret field %q in %s", forbidden, encoded)
		}
	}
}

func TestReconcileProfileTelemetryStateBucketCooldowns(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC().Truncate(time.Second)
	futureGemini := now.Add(20 * time.Minute)
	future3P := now.Add(90 * time.Minute)
	expired := now.Add(-5 * time.Minute)

	existing := store.LocalComputerSubscriptionAccount{
		ID:      "subacct_agv",
		Runtime: "antigravity",
		Enabled: true,
		Status:  "ready",
	}
	merged := reconcileProfileTelemetryState(existing, ProfileRuntimeTelemetry{
		ID:            "subacct_agv",
		Runtime:       "antigravity",
		Status:        "rate_limited",
		CooldownUntil: &futureGemini,
		BucketCooldowns: map[string]time.Time{
			"gemini": futureGemini,
			"3p":     future3P,
			"all":    expired,
		},
	}, &now, now)

	if !merged.changed || merged.status != "rate_limited" || !merged.cooldownUntil.Valid || !merged.cooldownUntil.Time.Equal(futureGemini) {
		t.Fatalf("merged = %+v", merged)
	}
	parsed := parseActiveBucketCooldownsJSON(merged.bucketCooldownsJSON, now)
	if len(parsed) != 2 || !parsed["gemini"].Equal(futureGemini) || !parsed["3p"].Equal(future3P) {
		t.Fatalf("reconciled buckets = %+v", parsed)
	}

	// When telemetry reports ready with no active cooldowns, buckets clear.
	existing.Status = "rate_limited"
	existing.BucketCooldowns = merged.bucketCooldownsJSON
	later := now.Add(time.Minute)
	cleared := reconcileProfileTelemetryState(existing, ProfileRuntimeTelemetry{
		ID:      "subacct_agv",
		Runtime: "antigravity",
		Status:  "ready",
	}, &later, later)
	if !cleared.changed || cleared.status != "ready" || cleared.cooldownUntil.Valid || len(parseActiveBucketCooldownsJSON(cleared.bucketCooldownsJSON, later)) != 0 {
		t.Fatalf("expected cleared state, got %+v", cleared)
	}
}
