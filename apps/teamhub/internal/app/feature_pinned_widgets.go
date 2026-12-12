package app

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
)

type pinnedWidgetService interface {
	List(ctx context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error)
	Create(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error)
	Update(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error)
	Delete(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error
	Outline(ctx context.Context, tenant, owner, id string, expected time.Time, preview *pinnedwidget.Briefing) ([]string, error)
}

func (a *App) registerPinnedWidgets() {
	a.pinnedWidgets = pinnedwidget.NewService(a.pool, a.logger)
}
