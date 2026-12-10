package antigravityaccounts

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestNewHTTPCallerRoundTripAndErrors(t *testing.T) {
	t.Parallel()

	resetAt := time.Now().UTC().Add(3 * time.Hour).Truncate(time.Second)

	var seenPath string
	var seenAuth string
	var seenBody nodeServicesRequest
	var failNext bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.Path
		seenAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&seenBody); err != nil {
			t.Errorf("decode body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if failNext {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"Local Computer is offline","retryable":true}}`))
			return
		}
		selected := true
		resp := nodeServicesResponse{
			Action: "list",
			Snapshot: wireSnapshot{
				Source:        "orca",
				OrcaInstalled: true,
				StorageMode:   "orca",
				CurrentAccount: wireCurrentAccount{
					Present:     true,
					AccountID:   "acct-1",
					Email:       "owner@example.com",
					DisplayName: "Owner",
					StorageMode: "orca",
				},
				Accounts: []wireAccount{
					{
						ID:          "acct-1",
						Email:       "owner@example.com",
						DisplayName: "Owner",
						IsActive:    true,
						IsSelected:  &selected,
						QuotaBuckets: []wireQuotaBucket{
							{
								ID:          "gemini-5h",
								Bucket:      "gemini",
								Window:      "5h",
								UsedPercent: 40,
								ResetsAt:    resetAt.Format(time.RFC3339),
							},
							{
								ID:          "3p-weekly",
								Bucket:      "3p",
								Window:      "weekly",
								UsedPercent: 120,
							},
						},
						CreatedAt: "2026-12-01T00:00:00Z",
						UpdatedAt: "2026-12-09T00:00:00Z",
					},
				},
			},
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(resp)
	}))
	t.Cleanup(srv.Close)

	caller := NewHTTPCaller(srv.URL, "secret-internal-token", srv.Client(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	snap, err := caller(context.Background(), Request{
		TenantID:     "ten_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
	})
	if err != nil {
		t.Fatalf("caller(list): %v", err)
	}
	if seenPath != "/v1/tenants/ten_1/owners/actor_1/local-computers/comp_1/antigravity-vault:execute" {
		t.Fatalf("path = %q", seenPath)
	}
	if seenAuth != "Bearer secret-internal-token" {
		t.Fatalf("auth = %q", seenAuth)
	}
	if seenBody.Action != "list" {
		t.Fatalf("sent action = %q, want list", seenBody.Action)
	}
	if snap.Source != "orca" || !snap.OrcaInstalled || snap.StorageMode != "orca" || len(snap.Accounts) != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	acct := snap.Accounts[0]
	if !acct.IsActive || acct.IsSelected == nil || !*acct.IsSelected || len(acct.QuotaBuckets) != 2 {
		t.Fatalf("unexpected account: %+v", acct)
	}
	if acct.QuotaBuckets[0].Bucket != "gemini" || acct.QuotaBuckets[0].UsedPercent != 40 || acct.QuotaBuckets[0].ResetsAt == nil || !acct.QuotaBuckets[0].ResetsAt.Equal(resetAt) {
		t.Fatalf("bucket[0] = %+v", acct.QuotaBuckets[0])
	}
	if acct.QuotaBuckets[1].UsedPercent != 100 {
		t.Fatalf("bucket[1] used_percent = %d, want clamped 100", acct.QuotaBuckets[1].UsedPercent)
	}

	failNext = true
	_, err = caller(context.Background(), Request{
		TenantID:     "ten_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
	})
	var upstreamErr *Error
	if !errors.As(err, &upstreamErr) {
		t.Fatalf("expected *Error, got %v", err)
	}
	if upstreamErr.StatusCode != http.StatusServiceUnavailable || upstreamErr.Code != "LOCAL_COMPUTER_OFFLINE" || !upstreamErr.Retryable {
		t.Fatalf("unexpected error: %+v", upstreamErr)
	}

	// Missing parameters return ErrInvalid; missing bridge returns ErrUnavailable.
	if _, err := caller(context.Background(), Request{}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty req err = %v, want ErrInvalid", err)
	}
	unconfigured := NewHTTPCaller("", "", nil, nil)
	if _, err := unconfigured(context.Background(), Request{TenantID: "ten_1", OwnerActorID: "actor_1", ComputerID: "comp_1"}); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("unconfigured err = %v, want ErrUnavailable", err)
	}
}
