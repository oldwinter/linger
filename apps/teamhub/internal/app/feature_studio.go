package app

import (
	"context"
	"crypto/subtle"
	"math"
	"net/http"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/studio"
)

const studioLocalSavingsTimeout = 1500 * time.Millisecond

// liveStudioService constructs the read-only Live Studio projection service
// from the composition root's database pool and Needs You inbox dependency.
func (a *App) liveStudioService() *studio.Service {
	return studio.New(a.pool, a.needsYouInbox, a.logger).
		WithLocalSavingsFetcher(a.fetchLiveStudioLocalSavingsUSD)
}

func (a *App) optionalLiveStudioService() *studio.Service {
	if a.pool == nil {
		return nil
	}
	return a.liveStudioService()
}

// fetchLiveStudioLocalSavingsUSD queries node-services' hybrid-router savings
// overview for the deployment host owner with a tight timeout, returning 0 when
// the caller is not the host owner or node-services is unavailable.
func (a *App) fetchLiveStudioLocalSavingsUSD(ctx context.Context, accountID string) (float64, error) {
	if a == nil || accountID == "" {
		return 0, nil
	}
	ownerAccountID, err := lookupLocalAiHostOwnerAccount(ctx, a)
	if err != nil {
		return 0, err
	}
	if ownerAccountID == "" {
		return 0, nil
	}
	if subtle.ConstantTimeCompare([]byte(accountID), []byte(ownerAccountID)) != 1 {
		return 0, nil
	}
	overview, err := a.fetchNodeServicesJSON(
		ctx,
		http.MethodGet,
		"/internal/v1/hybrid-router/overview",
		nil,
		studioLocalSavingsTimeout,
	)
	if err != nil {
		return 0, err
	}
	return extractHybridRouterMonthSavedUSD(overview), nil
}

func extractHybridRouterMonthSavedUSD(overview map[string]any) float64 {
	if overview == nil {
		return 0
	}
	savings, ok := overview["savings"].(map[string]any)
	if !ok || savings == nil {
		return 0
	}
	raw, exists := savings["month_saved_usd"]
	if !exists {
		return 0
	}
	value, ok := raw.(float64)
	if !ok || math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 {
		return 0
	}
	return value
}
