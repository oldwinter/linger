package app

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
)

type pinnedWidgetService interface {
	List(ctx context.Context, tenantID, ownerActorID string) (pinnedwidget.ListResult, error)
	Get(ctx context.Context, tenantID, ownerActorID, widgetID string) (pinnedwidget.Widget, error)
	Create(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.CreateInput) (pinnedwidget.Widget, error)
	GenerateLivePanel(ctx context.Context, tenantID, ownerActorID string, input pinnedwidget.GenerateInput, completer agentpackage.PreviewCompleter) (pinnedwidget.Widget, error)
	Update(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.UpdateInput) (pinnedwidget.Widget, error)
	Delete(ctx context.Context, tenantID, ownerActorID, widgetID string, expected *time.Time) error
	Outline(ctx context.Context, tenant, owner, id string, expected time.Time, preview *pinnedwidget.Briefing) ([]string, error)
	ReplyBlock(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.BlockReplyInput, completer agentpackage.PreviewCompleter) (pinnedwidget.Widget, pinnedwidget.LivePanelBlockReply, bool, error)
	MarkRefreshed(ctx context.Context, tenantID, ownerActorID, widgetID string, expectedUpdatedAt time.Time, status, errCode string, updatedSpec *pinnedwidget.LivePanelSpec) (pinnedwidget.Widget, error)
	CreateShare(ctx context.Context, tenantID, ownerActorID, widgetID string, input pinnedwidget.CreateShareInput) (pinnedwidget.PanelShare, error)
	ListShares(ctx context.Context, tenantID, ownerActorID, widgetID string) ([]pinnedwidget.PanelShare, error)
	RevokeShare(ctx context.Context, tenantID, ownerActorID, widgetID, shareID string) error
	ReadShareByToken(ctx context.Context, token string) (pinnedwidget.SharedPanelRecord, error)
}

func (a *App) registerPinnedWidgets() {
	a.pinnedWidgets = pinnedwidget.NewService(a.pool, a.logger)
}

func (a *App) livePanelCompleter() agentpackage.PreviewCompleter {
	if a.livePanelCompleterOverride != nil {
		return a.livePanelCompleterOverride
	}
	a.livePanelCompleterOnce.Do(func() {
		client, err := agentpackage.NewLoopbackCompleter(
			a.cfg.LocalInferenceURL,
			agentpackage.DefaultPreviewTimeout,
		)
		if err == nil {
			a.livePanelCompleterClient = client
		}
	})
	return a.livePanelCompleterClient
}
