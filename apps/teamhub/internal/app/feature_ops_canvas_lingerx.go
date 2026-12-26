package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

type opsCanvasService interface {
	GetSnapshot(ctx context.Context, scope opscanvas.Scope) (opscanvas.Snapshot, error)
	CreateQueueAfter(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateQueueAfterInput) (opscanvas.QueueAfterResult, error)
	CancelQueueAfter(ctx context.Context, scope opscanvas.Scope, ruleID string) (opscanvas.QueueRule, error)
	SaveLayout(ctx context.Context, scope opscanvas.Scope, input opscanvas.Layout) (opscanvas.Layout, error)
	ExportCanvas(ctx context.Context, scope opscanvas.Scope) (opscanvas.ObsidianCanvasDocument, error)
	OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error
	OnWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error
	OnRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error
	HasWakeCallback() bool
}

func (a *App) registerOpsCanvas() {
	var baseDataDir string
	if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
		baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
	} else {
		baseDataDir = filepath.Join(os.TempDir(), "linger-ops-canvas-data")
	}
	dataRoot := filepath.Join(baseDataDir, "ops-canvas")

	wakeDispatcher := opscanvas.NewWakeDispatcher(opscanvas.WakeDispatcherConfig{
		Pool:           a.pool,
		RoutineRunner:  a.runOpsCanvasRoutineNow,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
	})

	a.opsCanvas = opscanvas.New(opscanvas.Config{
		Pool:           a.pool,
		NeedsYou:       a.needsYouInbox,
		DataRoot:       dataRoot,
		WakeCallback:   wakeDispatcher.Dispatch,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
	})

	if a.workItems != nil {
		a.workItems.OnWorkItemSettled(a.onOpsCanvasWorkItemSettled)
	}
	if a.taskExecutions != nil {
		a.taskExecutions.OnTaskSettled(a.onOpsCanvasTaskSettled)
	}
	if a.reminders != nil {
		a.reminders.OnRoutineRunSettled(a.onOpsCanvasRoutineRunSettled)
	}
}

func (a *App) runOpsCanvasRoutineNow(
	ctx context.Context,
	_, accountID, _, routineID, idempotencyKey string,
	requestHash []byte,
) error {
	if a == nil || a.reminders == nil {
		return opscanvas.ErrUnavailable
	}
	if strings.TrimSpace(accountID) == "" {
		return opscanvas.ErrInvalidInput
	}
	_, err := a.reminders.RunNow(ctx, reminder.IdempotentHumanCaller(accountID), routineID, idempotencyKey, requestHash)
	if errors.Is(err, reminder.ErrNotFound) || errors.Is(err, reminder.ErrRoomArchived) {
		return nil
	}
	return err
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

func (a *App) onOpsCanvasWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnWorkItemSettled(ctx, tenantID, workItemID, state, resolution, archived)
}

func (a *App) onOpsCanvasTaskSettled(ctx context.Context, tenantID, taskID, workItemState, resolution string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnWorkItemSettled(ctx, tenantID, taskID, workItemState, resolution, false)
}

func (a *App) onOpsCanvasRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnRoutineRunSettled(ctx, tenantID, routineID, status)
}
