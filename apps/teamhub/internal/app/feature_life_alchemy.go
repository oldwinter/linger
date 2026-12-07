package app

import (
	"context"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/lifealchemy"
)

type lifeAlchemyService interface {
	GetOverview(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.OverviewInput) (lifealchemy.OverviewResult, error)
	GenerateTicket(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.GenerateTicketInput) (lifealchemy.Ticket, error)
	UpdateTicket(ctx context.Context, tenantID, ownerActorID, ticketID string, input lifealchemy.UpdateTicketInput) (lifealchemy.Ticket, error)
	RecordFlashbackAction(ctx context.Context, tenantID, ownerActorID string, input lifealchemy.FlashbackActionInput) (lifealchemy.FlashbackActionResult, error)
	ApplyUndercurrentAction(ctx context.Context, tenantID, ownerActorID, experimentID string, input lifealchemy.UndercurrentActionInput) (lifealchemy.UndercurrentExperiment, error)
}

func (a *App) registerLifeAlchemy() {
	var memReader lifealchemy.MemoryReader
	if a.memory != nil {
		memReader = a.memory
	}
	a.lifeAlchemy = lifealchemy.NewService(a.pool, memReader, a.logger)
}
