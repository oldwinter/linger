package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/opscanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type opsCanvasService interface {
	GetSnapshot(ctx context.Context, scope opscanvas.Scope) (opscanvas.Snapshot, error)
	CreateQueueAfter(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateQueueAfterInput) (opscanvas.QueueAfterResult, error)
	CancelQueueAfter(ctx context.Context, scope opscanvas.Scope, ruleID string) (opscanvas.QueueRule, error)
	ListHandoffWires(ctx context.Context, scope opscanvas.Scope) ([]opscanvas.HandoffWire, error)
	CreateHandoffWire(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateHandoffWireInput) (opscanvas.HandoffWireCreateResult, error)
	UpdateHandoffWire(ctx context.Context, scope opscanvas.Scope, wireID string, input opscanvas.UpdateHandoffWireInput) (opscanvas.HandoffWireUpdateResult, error)
	DeleteHandoffWire(ctx context.Context, scope opscanvas.Scope, wireID string) (opscanvas.DeleteHandoffWireResult, error)
	ApproveHandoffWireRun(ctx context.Context, scope opscanvas.Scope, wireID, operationID string) (opscanvas.HandoffWireDecisionResult, error)
	RejectHandoffWireRun(ctx context.Context, scope opscanvas.Scope, wireID, operationID, reason string) (opscanvas.HandoffWireDecisionResult, error)
	SendBackHandoffWireRun(ctx context.Context, scope opscanvas.Scope, wireID string, input opscanvas.SendBackHandoffInput) (opscanvas.HandoffSendBackResult, error)
	ExportWorkflow(ctx context.Context, scope opscanvas.Scope) (opscanvas.WorkflowExportResult, error)
	ValidateWorkflow(ctx context.Context, rawYAML string) (opscanvas.WorkflowValidateResult, error)
	ImportWorkflow(ctx context.Context, scope opscanvas.Scope, input opscanvas.WorkflowImportInput) (opscanvas.WorkflowImportResult, error)
	DiffWorkflow(ctx context.Context, scope opscanvas.Scope, input opscanvas.WorkflowDiffInput) (opscanvas.WorkflowDiffResult, error)
	ListZones(ctx context.Context, scope opscanvas.Scope, includeArchived bool) ([]opscanvas.ProjectZone, error)
	CreateZone(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateProjectZoneInput) (opscanvas.ProjectZoneCreateResult, error)
	UpdateZone(ctx context.Context, scope opscanvas.Scope, zoneID string, input opscanvas.UpdateProjectZoneInput) (opscanvas.ProjectZone, error)
	DeleteZone(ctx context.Context, scope opscanvas.Scope, zoneID string) (opscanvas.DeleteProjectZoneResult, error)
	AddZoneMember(ctx context.Context, scope opscanvas.Scope, zoneID string, input opscanvas.ZoneMemberMutationInput) (opscanvas.ZoneMemberMutationResult, error)
	RemoveZoneMember(ctx context.Context, scope opscanvas.Scope, zoneID string, input opscanvas.ZoneMemberMutationInput) (opscanvas.ZoneMemberMutationResult, error)
	PauseZone(ctx context.Context, scope opscanvas.Scope, zoneID string) (opscanvas.ProjectZonePauseResult, error)
	ResumeZone(ctx context.Context, scope opscanvas.Scope, zoneID string) (opscanvas.ProjectZoneResumeResult, error)
	ArchiveZone(ctx context.Context, scope opscanvas.Scope, zoneID string) (opscanvas.ProjectZoneArchiveResult, error)
	GetMountedContext(ctx context.Context, scope opscanvas.Scope, kind opscanvas.ZoneMemberKind, targetID string) (opscanvas.MountedContextResult, error)
	GetMobileOutline(ctx context.Context, scope opscanvas.Scope) (opscanvas.MobileOutline, error)
	ResolveMountedZoneContextForAgent(ctx context.Context, tenantID, accountID, agentActorID string) ([]opscanvas.MountedContextSlot, error)
	IsRoutinePausedByZone(ctx context.Context, tenantID, ownerAccountID, roomID, agentActorID string) (bool, string)
	SaveLayout(ctx context.Context, scope opscanvas.Scope, input opscanvas.Layout) (opscanvas.Layout, error)
	ExportCanvas(ctx context.Context, scope opscanvas.Scope) (opscanvas.ObsidianCanvasDocument, error)
	OnAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error
	OnWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error
	OnRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error
	OnDecisionSettled(ctx context.Context, tenantID, decisionID, roomID, agentActorID, taskID, decision, status string) error
	HasWakeCallback() bool
	HasHandoffDispatchCallback() bool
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
		Pool:                     a.pool,
		NeedsYou:                 a.needsYouInbox,
		DataRoot:                 dataRoot,
		WakeCallback:             wakeDispatcher.Dispatch,
		HandoffDispatchCallback:  wakeDispatcher.DispatchHandoff,
		EnterpriseAutoReviewLock: a.opsCanvasEnterpriseAutoReviewLockChecker(),
		EventPublisher:           a.publishOpsCanvasInvalidation,
		Logger:                   a.logger,
	})

	if a.workItems != nil {
		a.workItems.OnWorkItemSettled(a.onOpsCanvasWorkItemSettled)
	}
	if a.taskExecutions != nil {
		a.taskExecutions.OnTaskSettled(a.onOpsCanvasTaskSettled)
	}
	if a.reminders != nil {
		a.reminders.OnRoutineRunSettled(a.onOpsCanvasRoutineRunSettled)
		a.reminders.SetRoutinePauseChecker(a.opsCanvas.IsRoutinePausedByZone)
	}
	if a.agents != nil {
		a.agents.SetZoneContextProvider(a.resolveOpsCanvasAgentZoneContext)
	}
	if a.typedCards != nil {
		a.typedCards.OnDecisionSettled(a.onOpsCanvasDecisionSettled)
	}
}

func (a *App) resolveOpsCanvasAgentZoneContext(ctx context.Context, tenantID, accountID, agentActorID string) ([]agentregistry.ZoneKnowledgeSource, error) {
	if a == nil || a.opsCanvas == nil || strings.TrimSpace(accountID) == "" {
		return nil, nil
	}
	slots, err := a.opsCanvas.ResolveMountedZoneContextForAgent(ctx, tenantID, accountID, agentActorID)
	if err != nil || len(slots) == 0 {
		return nil, err
	}
	out := make([]agentregistry.ZoneKnowledgeSource, 0, len(slots))
	for _, slot := range slots {
		out = append(out, agentregistry.ZoneKnowledgeSource{
			ID:              slot.SlotID,
			SourceKind:      string(slot.Kind),
			Title:           slot.Title,
			DocumentID:      slot.DocumentID,
			WikiPageKey:     slot.WikiPageKey,
			ProvenanceLabel: slot.ProvenanceLabel,
			Excerpt:         slot.Excerpt,
		})
	}
	return out, nil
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

type opsCanvasInvalidationScope string

const (
	opsCanvasInvalidationScopeLayout opsCanvasInvalidationScope = "layout"
	opsCanvasInvalidationScopeStatus opsCanvasInvalidationScope = "status"
)

type opsCanvasInvalidationScopeContextKey struct{}

const opsCanvasStatusHintSuffix = ":status"
const opsCanvasMaxNotificationFieldBytes = 512

func withOpsCanvasInvalidationScope(ctx context.Context, scope opsCanvasInvalidationScope) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, opsCanvasInvalidationScopeContextKey{}, scope)
}

func opsCanvasInvalidationScopeFromContext(ctx context.Context) opsCanvasInvalidationScope {
	if ctx == nil {
		return opsCanvasInvalidationScopeLayout
	}
	if scope, ok := ctx.Value(opsCanvasInvalidationScopeContextKey{}).(opsCanvasInvalidationScope); ok && scope == opsCanvasInvalidationScopeStatus {
		return opsCanvasInvalidationScopeStatus
	}
	return opsCanvasInvalidationScopeLayout
}

func opsCanvasInvalidationResourceID(tenantID string, scope opsCanvasInvalidationScope) string {
	if scope == opsCanvasInvalidationScopeStatus {
		scoped := tenantID + opsCanvasStatusHintSuffix
		if len(scoped) <= opsCanvasMaxNotificationFieldBytes {
			return scoped
		}
	}
	return tenantID
}

func (a *App) publishOpsCanvasInvalidation(ctx context.Context, tenantID string) {
	if a == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	resourceID := opsCanvasInvalidationResourceID(tenantID, opsCanvasInvalidationScopeFromContext(ctx))
	// Prefer PostgreSQL NOTIFY when the realtime listener is active so multi-replica
	// TeamHub instances broadcast uniformly; fall back to direct in-process Broker
	// publish when running without a database listener (or in unit tests).
	if a.realtimeListener != nil && a.queries != nil {
		if err := realtime.Invalidate(ctx, a.queries, realtime.Invalidation{
			TenantID: tenantID,
			Resource: realtime.InvalidateOpsCanvas,
			ID:       resourceID,
		}); err == nil {
			return
		}
	}
	if a.broker != nil {
		a.broker.Publish(realtime.Event{
			Topic:      realtime.TenantTopic(tenantID),
			Kind:       realtime.InvalidationKindPrefix + realtime.InvalidateOpsCanvas,
			ResourceID: resourceID,
		})
	}
}

func (a *App) onOpsCanvasAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnAgentWorkSettled(
		withOpsCanvasInvalidationScope(ctx, opsCanvasInvalidationScopeStatus),
		tenantID,
		agentActorID,
	)
}

func (a *App) onOpsCanvasWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	scope := opsCanvasInvalidationScopeStatus
	if archived {
		scope = opsCanvasInvalidationScopeLayout
	}
	return a.opsCanvas.OnWorkItemSettled(
		withOpsCanvasInvalidationScope(ctx, scope),
		tenantID,
		workItemID,
		state,
		resolution,
		archived,
	)
}

func (a *App) onOpsCanvasTaskSettled(ctx context.Context, tenantID, taskID, workItemState, resolution string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnWorkItemSettled(
		withOpsCanvasInvalidationScope(ctx, opsCanvasInvalidationScopeStatus),
		tenantID,
		taskID,
		workItemState,
		resolution,
		false,
	)
}

func (a *App) onOpsCanvasRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnRoutineRunSettled(
		withOpsCanvasInvalidationScope(ctx, opsCanvasInvalidationScopeStatus),
		tenantID,
		routineID,
		status,
	)
}

func (a *App) onOpsCanvasDecisionSettled(ctx context.Context, event typedcard.DecisionSettledEvent) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.opsCanvas.OnDecisionSettled(
		withOpsCanvasInvalidationScope(ctx, opsCanvasInvalidationScopeStatus),
		event.TenantID,
		event.DecisionID,
		event.RoomID,
		event.RequestedByActorID,
		event.AlterEgoTaskID,
		event.Decision,
		event.Status,
	)
}
