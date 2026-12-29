package app

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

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

type opsCanvasSettlementCapture struct {
	mu            sync.Mutex
	published     bool
	layoutMutated bool
}

type opsCanvasSettlementCaptureContextKey struct{}

type opsCanvasArchivedWorkItemTracker struct {
	mu    sync.Mutex
	items map[string]struct{}
}

const maxTrackedArchivedWorkItems = 4096

var opsCanvasArchivedWorkItemsByApp sync.Map // map[*App]*opsCanvasArchivedWorkItemTracker

func withOpsCanvasSettlementCapture(ctx context.Context, capture *opsCanvasSettlementCapture) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, opsCanvasSettlementCaptureContextKey{}, capture)
}

func opsCanvasSettlementCaptureFromContext(ctx context.Context) *opsCanvasSettlementCapture {
	if ctx == nil {
		return nil
	}
	capture, _ := ctx.Value(opsCanvasSettlementCaptureContextKey{}).(*opsCanvasSettlementCapture)
	return capture
}

func (a *App) trackOpsCanvasArchivedWorkItem(tenantID, workItemID string, archived bool) bool {
	if a == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(workItemID) == "" {
		return archived
	}
	key := tenantID + "\x00" + workItemID
	raw, _ := opsCanvasArchivedWorkItemsByApp.LoadOrStore(a, &opsCanvasArchivedWorkItemTracker{
		items: make(map[string]struct{}),
	})
	tracker := raw.(*opsCanvasArchivedWorkItemTracker)
	tracker.mu.Lock()
	defer tracker.mu.Unlock()
	if archived {
		if len(tracker.items) >= maxTrackedArchivedWorkItems {
			clear(tracker.items)
		}
		tracker.items[key] = struct{}{}
		return true
	}
	if _, wasArchived := tracker.items[key]; wasArchived {
		delete(tracker.items, key)
		return true
	}
	return false
}

func opsCanvasCallerIncludes(symbolSubstring string) bool {
	var pcs [16]uintptr
	n := runtime.Callers(2, pcs[:])
	if n == 0 {
		return false
	}
	frames := runtime.CallersFrames(pcs[:n])
	for {
		frame, more := frames.Next()
		if strings.Contains(frame.Function, symbolSubstring) {
			return true
		}
		if !more {
			break
		}
	}
	return false
}

// isDirectOpsCanvasStatusPublishCaller returns true ONLY when
// publishOpsCanvasInvalidation was invoked directly by one of opscanvas.Service's
// no-trigger status-refresh fallback branches (NOT by queueAfterEngine,
// handoffWireEngine, WakeDispatcher, projectZoneEngine, or layout mutations).
func isDirectOpsCanvasStatusPublishCaller() bool {
	var pcs [8]uintptr
	n := runtime.Callers(2, pcs[:])
	if n == 0 {
		return false
	}
	frames := runtime.CallersFrames(pcs[:n])
	for {
		frame, more := frames.Next()
		fn := frame.Function
		if strings.HasSuffix(fn, ".publishOpsCanvasInvalidation") ||
			strings.HasSuffix(fn, ".isDirectOpsCanvasStatusPublishCaller") {
			if !more {
				break
			}
			continue
		}
		return strings.HasSuffix(fn, "/opscanvas.(*Service).OnWorkItemSettled") ||
			strings.HasSuffix(fn, "/opscanvas.(*Service).OnAgentWorkSettled") ||
			strings.HasSuffix(fn, "/opscanvas.(*Service).OnRoutineRunSettled")
	}
	return false
}

func (a *App) emitOpsCanvasInvalidation(ctx context.Context, tenantID, resource string) {
	if a == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	// Preserve the strict tenant-scoped ID wire contract (`id === tenantID`)
	// with registered realtime resources only (`ops-canvas` for layout/topology
	// changes; `work-items` for positively proven non-layout status refreshes).
	if a.realtimeListener != nil && a.queries != nil {
		if err := realtime.Invalidate(ctx, a.queries, realtime.Invalidation{
			TenantID: tenantID,
			Resource: resource,
			ID:       tenantID,
		}); err == nil {
			return
		}
	}
	if a.broker != nil {
		a.broker.Publish(realtime.Event{
			Topic:      realtime.TenantTopic(tenantID),
			Kind:       realtime.InvalidationKindPrefix + resource,
			ResourceID: tenantID,
		})
	}
}

func (a *App) publishOpsCanvasInvalidation(ctx context.Context, tenantID string) {
	if a == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	if capture := opsCanvasSettlementCaptureFromContext(ctx); capture != nil {
		isPureStatus := isDirectOpsCanvasStatusPublishCaller()
		capture.mu.Lock()
		capture.published = true
		if !isPureStatus {
			capture.layoutMutated = true
		}
		capture.mu.Unlock()
		return
	}
	a.emitOpsCanvasInvalidation(ctx, tenantID, realtime.InvalidateOpsCanvas)
}

func (a *App) runOpsCanvasSettlement(
	ctx context.Context,
	tenantID string,
	forceLayout bool,
	fn func(context.Context) error,
) error {
	capture := &opsCanvasSettlementCapture{layoutMutated: forceLayout}
	err := fn(withOpsCanvasSettlementCapture(ctx, capture))
	capture.mu.Lock()
	published := capture.published
	layoutMutated := capture.layoutMutated
	capture.mu.Unlock()
	if err != nil {
		if published || layoutMutated {
			a.emitOpsCanvasInvalidation(ctx, tenantID, realtime.InvalidateOpsCanvas)
		}
		return err
	}
	if published {
		if layoutMutated {
			a.emitOpsCanvasInvalidation(ctx, tenantID, realtime.InvalidateOpsCanvas)
		} else {
			a.emitOpsCanvasInvalidation(ctx, tenantID, realtime.InvalidateWorkItems)
		}
	}
	return nil
}

func (a *App) onOpsCanvasAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.runOpsCanvasSettlement(ctx, tenantID, false, func(sCtx context.Context) error {
		return a.opsCanvas.OnAgentWorkSettled(sCtx, tenantID, agentActorID)
	})
}

func (a *App) onOpsCanvasWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	// Both archiving AND unarchiving add/remove task nodes on the canvas graph
	// and MUST emit layout-critical `ops-canvas` invalidations. Detecting
	// unarchive via BOTH tracked archive state AND the `SetArchivedForHuman`
	// call stack ensures unarchive remains layout-critical even after restarts.
	archivalChanged := a.trackOpsCanvasArchivedWorkItem(tenantID, workItemID, archived)
	forceLayout := archived || archivalChanged || opsCanvasCallerIncludes(".SetArchivedForHuman")
	return a.runOpsCanvasSettlement(ctx, tenantID, forceLayout, func(sCtx context.Context) error {
		return a.opsCanvas.OnWorkItemSettled(sCtx, tenantID, workItemID, state, resolution, archived)
	})
}

func (a *App) onOpsCanvasTaskSettled(ctx context.Context, tenantID, taskID, workItemState, resolution string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.runOpsCanvasSettlement(ctx, tenantID, false, func(sCtx context.Context) error {
		return a.opsCanvas.OnWorkItemSettled(sCtx, tenantID, taskID, workItemState, resolution, false)
	})
}

func (a *App) onOpsCanvasRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.runOpsCanvasSettlement(ctx, tenantID, false, func(sCtx context.Context) error {
		return a.opsCanvas.OnRoutineRunSettled(sCtx, tenantID, routineID, status)
	})
}

func (a *App) onOpsCanvasDecisionSettled(ctx context.Context, event typedcard.DecisionSettledEvent) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	// Settling a human decision removes a pending `approval` node + its edges
	// from the canvas graph and may also trigger `on_approval` handoff wires.
	return a.runOpsCanvasSettlement(ctx, event.TenantID, true, func(sCtx context.Context) error {
		return a.opsCanvas.OnDecisionSettled(
			sCtx,
			event.TenantID,
			event.DecisionID,
			event.RoomID,
			event.RequestedByActorID,
			event.AlterEgoTaskID,
			event.Decision,
			event.Status,
		)
	})
}
