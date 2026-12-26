package app

import (
	"context"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

type opsCanvasService interface {
	GetSnapshot(ctx context.Context, scope opscanvas.Scope) (opscanvas.Snapshot, error)
	CreateQueueAfter(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateQueueAfterInput) (opscanvas.QueueAfterResult, error)
	CancelQueueAfter(ctx context.Context, scope opscanvas.Scope, ruleID string) (opscanvas.QueueRule, error)
	SaveLayout(ctx context.Context, scope opscanvas.Scope, input opscanvas.Layout) (opscanvas.Layout, error)
	ExportCanvas(ctx context.Context, scope opscanvas.Scope) (opscanvas.ObsidianCanvasDocument, error)
	OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error
}

func (a *App) registerOpsCanvas() {
	var baseDataDir string
	if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
		baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
	} else {
		baseDataDir = filepath.Join(os.TempDir(), "linger-ops-canvas-data")
	}
	dataRoot := filepath.Join(baseDataDir, "ops-canvas")

	a.opsCanvas = opscanvas.New(opscanvas.Config{
		Pool:           a.pool,
		NeedsYou:       a.needsYouInbox,
		DataRoot:       dataRoot,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
	})
}

func (a *App) publishOpsCanvasInvalidation(ctx context.Context, tenantID string) {
	if a == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	// Prefer PostgreSQL NOTIFY when the realtime listener is active so multi-replica
	// TeamHub instances broadcast uniformly; fall back to direct in-process Broker
	// publish when running without a database listener (or in unit tests).
	if a.realtimeListener != nil && a.queries != nil {
		if err := realtime.Invalidate(ctx, a.queries, realtime.Invalidation{
			TenantID: tenantID,
			Resource: realtime.InvalidateOpsCanvas,
			ID:       tenantID,
		}); err == nil {
			return
		}
	}
	if a.broker != nil {
		a.broker.Publish(realtime.Event{
			Topic:      realtime.TenantTopic(tenantID),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: tenantID,
		})
	}
}

func (a *App) onOpsCanvasAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnAgentWorkSettled(ctx, tenantID, agentActorID)
}
