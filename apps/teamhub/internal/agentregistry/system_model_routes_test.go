package agentregistry

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestProjectSystemModelRouteItem(t *testing.T) {
	computerName := "MacBook Studio"
	otherComputerName := "Linux Worker"
	baseModel := "gemini-4-neon"
	customModel := "gpt-5.4"
	baseEffort := httpapi.SystemModelReasoningEffortLow
	anotherMe := &httpapi.SystemModelRouteAnotherMeSummary{
		ComputerId:             "comp_main",
		ComputerName:           &computerName,
		LocalRuntimeType:       httpapi.LocalRuntimeTypeAntigravity,
		RuntimeModel:           &baseModel,
		RuntimeReasoningEffort: &baseEffort,
	}
	computers := map[string]store.RuntimeLocalComputer{
		"comp_main":   {ComputerID: "comp_main", DisplayName: computerName},
		"comp_worker": {ComputerID: "comp_worker", DisplayName: otherComputerName},
	}

	t.Run("inherits Another Me when unsaved", func(t *testing.T) {
		item := projectSystemModelRouteItem(httpapi.Wiki, store.ListOwnerSystemModelRoutesRow{}, false, anotherMe, computers)
		if item.Mode != httpapi.SystemModelRouteModeFollowAnotherMe || item.Configured != nil {
			t.Fatalf("unexpected mode/configured: %+v", item)
		}
		if item.Effective == nil || item.Effective.Source != httpapi.SystemModelRouteSourceAnotherMe ||
			item.Effective.ComputerId != "comp_main" || item.Effective.LocalRuntimeType != httpapi.LocalRuntimeTypeAntigravity ||
			item.Effective.RuntimeModel == nil || *item.Effective.RuntimeModel != baseModel {
			t.Fatalf("unexpected effective: %+v", item.Effective)
		}
	})

	t.Run("uses custom route when target computer is active", func(t *testing.T) {
		now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
		row := store.ListOwnerSystemModelRoutesRow{
			WorkloadKind:           "wiki",
			Mode:                   "custom",
			ComputerID:             "comp_worker",
			LocalRuntimeType:       "codex",
			RuntimeModel:           customModel,
			RuntimeReasoningEffort: "medium",
			UpdatedAt:              pgtype.Timestamptz{Time: now, Valid: true},
		}
		item := projectSystemModelRouteItem(httpapi.Wiki, row, true, anotherMe, computers)
		if item.Mode != httpapi.SystemModelRouteModeCustom || item.Configured == nil || item.Effective == nil {
			t.Fatalf("unexpected custom item: %+v", item)
		}
		if item.Effective.Source != httpapi.SystemModelRouteSourceCustom ||
			item.Effective.ComputerId != "comp_worker" ||
			item.Effective.ComputerName == nil || *item.Effective.ComputerName != otherComputerName ||
			item.Effective.LocalRuntimeType != httpapi.LocalRuntimeTypeCodex ||
			item.Effective.RuntimeModel == nil || *item.Effective.RuntimeModel != customModel ||
			item.Effective.RuntimeReasoningEffort == nil || *item.Effective.RuntimeReasoningEffort != httpapi.SystemModelReasoningEffortMedium {
			t.Fatalf("unexpected effective: %+v", item.Effective)
		}
	})

	t.Run("falls back to Another Me when custom computer was removed", func(t *testing.T) {
		row := store.ListOwnerSystemModelRoutesRow{
			WorkloadKind:     "wiki",
			Mode:             "custom",
			ComputerID:       "comp_deleted",
			LocalRuntimeType: "codex",
			RuntimeModel:     customModel,
		}
		item := projectSystemModelRouteItem(httpapi.Wiki, row, true, anotherMe, computers)
		if item.Effective == nil || item.Effective.Source != httpapi.SystemModelRouteSourceAnotherMeFallback ||
			item.Effective.FallbackReason == nil || *item.Effective.FallbackReason != httpapi.ComputerRemoved ||
			item.Effective.ComputerId != "comp_main" {
			t.Fatalf("expected fallback to Another Me, got %+v", item.Effective)
		}
	})
}
