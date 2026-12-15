package app

import (
	"context"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/wrappedlingerx"
)

type wrappedLingerXService interface {
	GetSummary(ctx context.Context, input wrappedlingerx.QueryInput) (wrappedlingerx.Summary, error)
}

func (a *App) registerWrappedLingerX() {
	a.wrappedLingerX = wrappedlingerx.New(a.pool, a.logger)
}
