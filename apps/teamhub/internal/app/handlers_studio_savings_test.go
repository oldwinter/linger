package app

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

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
)

func TestFetchLiveStudioLocalSavingsUSDAndFallback(t *testing.T) {
	prevOwnerLookup := lookupLocalAiHostOwnerAccount
	t.Cleanup(func() {
		lookupLocalAiHostOwnerAccount = prevOwnerLookup
	})
	lookupLocalAiHostOwnerAccount = func(_ context.Context, _ *App) (string, error) {
		return "acc_owner", nil
	}

	var authHeader string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/v1/hybrid-router/overview" {
			http.NotFound(w, r)
			return
		}
		authHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"savings": map[string]any{
				"month_saved_usd": 14.75,
			},
		})
	}))
	defer server.Close()

	a := &App{
		cfg: config.Config{
			NodeServicesURL:           server.URL,
			NodeServicesInternalToken: "secret-token",
		},
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}

	// Host owner gets real savings from node-services.
	saved, err := a.fetchLiveStudioLocalSavingsUSD(context.Background(), "acc_owner")
	if err != nil {
		t.Fatalf("fetchLiveStudioLocalSavingsUSD owner err = %v", err)
	}
	if saved != 14.75 {
		t.Fatalf("saved = %v, want 14.75", saved)
	}
	if authHeader != "Bearer secret-token" {
		t.Fatalf("Authorization = %q, want Bearer secret-token", authHeader)
	}

	// Non-owner receives 0 without exposing host-wide savings.
	nonOwnerSaved, err := a.fetchLiveStudioLocalSavingsUSD(context.Background(), "acc_other")
	if err != nil || nonOwnerSaved != 0 {
		t.Fatalf("non-owner saved = (%v, %v), want (0, nil)", nonOwnerSaved, err)
	}

	// Upstream error gracefully falls back to 0 in studio.Service.
	svc := studio.New(nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil))).
		WithLocalSavingsFetcher(func(context.Context, string) (float64, error) {
			return 0, errors.New("upstream unavailable")
		})
	now := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)
	resp, err := svc.Timelapse(context.Background(), "acc_owner", "ten_1", "actor_1", now.Add(-time.Hour), now, true)
	if err != nil {
		t.Fatalf("Timelapse fallback err = %v", err)
	}
	if resp.Summary.LocalSavingsUsd != nil && *resp.Summary.LocalSavingsUsd != 0 {
		t.Fatalf("fallback LocalSavingsUsd = %v, want nil or 0", resp.Summary.LocalSavingsUsd)
	}
}
