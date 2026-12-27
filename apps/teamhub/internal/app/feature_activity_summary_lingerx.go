package app

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/activitysummary"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type activitySummaryService interface {
	Batch(ctx context.Context, input activitysummary.BatchInput) (activitysummary.BatchOutput, error)
	Close()
}

func (a *App) registerActivitySummaryLingerX(cfg config.Config) {
	generator, err := activitysummary.NewHTTPGenerator(cfg.NodeServicesURL, cfg.NodeServicesInternalToken, nil)
	if err != nil {
		a.logger.Warn("activitysummary.generator_init_failed", "error", err)
		generator = nil
	}
	var gen activitysummary.Generator
	if generator != nil {
		gen = generator
	}
	a.activitySummaries = activitysummary.New(activitysummary.Options{
		Store:                  activitysummary.NewPostgresStore(a.pool),
		Generator:              gen,
		Logger:                 a.logger,
		AirgapEnabled:          airgap.Enabled,
		EnterpriseCloudBlocked: a.ephemeralChatEnterpriseCloudBlocked,
		ResolveLocalPlacement:  a.resolveLoadedLocalPlacementForOwner,
	})
}

func (a *App) resolveLoadedLocalPlacementForOwner(ctx context.Context, tenantID, ownerActorID string) (activitysummary.LocalPlacement, bool) {
	if a == nil || a.agents == nil || a.agentRuntimeState == nil || tenantID == "" || ownerActorID == "" {
		return activitysummary.LocalPlacement{}, false
	}
	list, err := a.agents.AnotherMePlacements(ctx, store.ListAnotherMePlacementsParams{
		TenantID:     tenantID,
		OwnerActorID: ownerActorID,
	})
	if err != nil || len(list.Items) != 1 {
		return activitysummary.LocalPlacement{}, false
	}
	target := list.Items[0]
	if target.TenantId != tenantID || target.OwnerActorId != ownerActorID || target.Status != "active" || target.ComputerId == "" || target.AgentId == "" {
		return activitysummary.LocalPlacement{}, false
	}
	record, err := a.agentRuntimeState.LocalModels(ctx, tenantID, ownerActorID, target.ComputerId)
	if err != nil || len(record.Snapshot) == 0 {
		return activitysummary.LocalPlacement{}, false
	}
	if !snapshotHasLoadedLocalPiModel(record.Snapshot) {
		return activitysummary.LocalPlacement{}, false
	}
	return activitysummary.LocalPlacement{
		ComputerID: target.ComputerId,
		AgentID:    target.AgentId,
	}, true
}

func snapshotHasLoadedLocalPiModel(raw json.RawMessage) bool {
	var snap struct {
		Available bool `json:"available"`
		Models    []struct {
			State   string `json:"state"`
			PiModel string `json:"pi_model"`
		} `json:"models"`
	}
	if err := json.Unmarshal(raw, &snap); err != nil || !snap.Available {
		return false
	}
	for _, m := range snap.Models {
		if m.State == "loaded" && strings.TrimSpace(m.PiModel) != "" {
			return true
		}
	}
	return false
}
