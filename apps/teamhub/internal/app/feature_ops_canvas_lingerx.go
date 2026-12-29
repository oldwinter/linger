package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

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

const (
	opsCanvasNotifyTimeout         = 5 * time.Second
	opsCanvasTaskVisibilityTTL     = 25 * time.Minute // safely below opscanvas loader's 30m resolved window
	opsCanvasMaxTrackedTenants     = 512
	opsCanvasMaxTrackedTasks       = 200 // matches opscanvas loader's maxLoadedTasks cap
	opsCanvasMaxTrackedArchived    = 512
	opsCanvasPublishDirectStatus   = "direct_status"
	opsCanvasPublishRetryReady     = "retry_ready"
	opsCanvasPublishLayoutMutating = "layout"
)

type opsCanvasVisibleTaskState struct {
	lastSeenAt  time.Time
	wasResolved bool
}

type opsCanvasTenantTracker struct {
	lastAccess            time.Time
	archivedWorkItems     map[string]struct{}
	visibleTasks          map[string]opsCanvasVisibleTaskState
	lastQueueTopologyHash string
}

// opsCanvasSettlementTracker holds per-App bounded topology/visibility state
// strictly owned by opsCanvasTrackedService (and registered hook closures) so
// destroyed *App instances are 100% GC-reclaimed with zero package-global maps.
type opsCanvasSettlementTracker struct {
	mu             sync.Mutex
	dataRoot       string
	now            func() time.Time
	tenants        map[string]*opsCanvasTenantTracker
	notifyObserver func(ctx context.Context, tenantID, resource string)
}

func newOpsCanvasSettlementTracker(dataRoot string, nowFn func() time.Time) *opsCanvasSettlementTracker {
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &opsCanvasSettlementTracker{
		dataRoot: strings.TrimSpace(dataRoot),
		now:      nowFn,
		tenants:  make(map[string]*opsCanvasTenantTracker),
	}
}

func (t *opsCanvasSettlementTracker) nowUTC() time.Time {
	if t == nil || t.now == nil {
		return time.Now().UTC()
	}
	return t.now().UTC()
}

func (t *opsCanvasSettlementTracker) tenantLocked(tenantID string, now time.Time) *opsCanvasTenantTracker {
	entry, ok := t.tenants[tenantID]
	if ok {
		entry.lastAccess = now
		return entry
	}
	if len(t.tenants) >= opsCanvasMaxTrackedTenants {
		var oldestID string
		var oldestAt time.Time
		for id, candidate := range t.tenants {
			if oldestID == "" || candidate.lastAccess.Before(oldestAt) {
				oldestID = id
				oldestAt = candidate.lastAccess
			}
		}
		if oldestID != "" {
			delete(t.tenants, oldestID)
		}
	}
	entry = &opsCanvasTenantTracker{
		lastAccess:        now,
		archivedWorkItems: make(map[string]struct{}),
		visibleTasks:      make(map[string]opsCanvasVisibleTaskState),
	}
	t.tenants[tenantID] = entry
	return entry
}

func (t *opsCanvasSettlementTracker) upsertVisibleTaskLocked(
	tenant *opsCanvasTenantTracker,
	workItemID string,
	wasResolved bool,
	now time.Time,
) {
	if _, exists := tenant.visibleTasks[workItemID]; !exists && len(tenant.visibleTasks) >= opsCanvasMaxTrackedTasks {
		var oldestID string
		var oldestAt time.Time
		for id, st := range tenant.visibleTasks {
			if oldestID == "" || st.lastSeenAt.Before(oldestAt) {
				oldestID = id
				oldestAt = st.lastSeenAt
			}
		}
		if oldestID != "" {
			delete(tenant.visibleTasks, oldestID)
		}
	}
	tenant.visibleTasks[workItemID] = opsCanvasVisibleTaskState{
		lastSeenAt:  now,
		wasResolved: wasResolved,
	}
}

// observeSnapshot seeds the tracker with the visible task nodes and active
// queue rules returned by GetSnapshot so live visible tasks can emit status-only
// updates without losing projection-boundary detection for aged-out or
// beyond-top-200 tasks.
func (t *opsCanvasSettlementTracker) observeSnapshot(tenantID string, snap opscanvas.Snapshot) {
	if t == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	now := t.nowUTC()
	queueHash, hasQueueHash := readOpsCanvasQueueTopologyHash(t.dataRoot, tenantID)
	if !hasQueueHash {
		queueHash = hashOpsCanvasQueueRules(snap.QueueRules)
	}

	t.mu.Lock()
	defer t.mu.Unlock()
	tenant := t.tenantLocked(tenantID, now)
	for _, node := range snap.Nodes {
		if node.Kind != opscanvas.NodeKindTask {
			continue
		}
		taskID := strings.TrimSpace(node.TaskID)
		if taskID == "" {
			taskID = strings.TrimPrefix(node.ID, "task:")
		}
		if taskID == "" {
			continue
		}
		delete(tenant.archivedWorkItems, taskID)
		t.upsertVisibleTaskLocked(tenant, taskID, node.Status == opscanvas.NodeStatusDone, now)
	}
	if queueHash != "" {
		tenant.lastQueueTopologyHash = queueHash
	}
}

// classifyWorkItemVisibility determines whether settling workItemID may add,
// remove, or restore a task node in the Ops Canvas projection (archive,
// unarchive, reopen into "open", aged-out >25m resolved task, or unseen/beyond
// top-200 task). Returns true conservatively whenever topology may have changed.
func (t *opsCanvasSettlementTracker) classifyWorkItemVisibility(
	tenantID, workItemID, state string,
	archived bool,
) bool {
	if t == nil || strings.TrimSpace(tenantID) == "" || strings.TrimSpace(workItemID) == "" {
		return true
	}
	now := t.nowUTC()
	normalizedState := strings.ToLower(strings.TrimSpace(state))
	isOpen := normalizedState == "open"
	isResolved := normalizedState == "resolved"
	viaSetArchived := opsCanvasCallerIncludes(".SetArchivedForHuman")

	t.mu.Lock()
	defer t.mu.Unlock()
	tenant := t.tenantLocked(tenantID, now)

	if archived {
		delete(tenant.visibleTasks, workItemID)
		if len(tenant.archivedWorkItems) >= opsCanvasMaxTrackedArchived {
			clear(tenant.archivedWorkItems)
		}
		tenant.archivedWorkItems[workItemID] = struct{}{}
		return true
	}

	if _, wasArchived := tenant.archivedWorkItems[workItemID]; wasArchived {
		delete(tenant.archivedWorkItems, workItemID)
		t.upsertVisibleTaskLocked(tenant, workItemID, isResolved, now)
		return true
	}
	if viaSetArchived {
		t.upsertVisibleTaskLocked(tenant, workItemID, isResolved, now)
		return true
	}

	// Any transition into "open" can reopen an aged-out (>30m) or beyond-top-200
	// resolved task, restoring its node to the canvas projection.
	if isOpen {
		t.upsertVisibleTaskLocked(tenant, workItemID, false, now)
		return true
	}

	prev, seen := tenant.visibleTasks[workItemID]
	if !seen || prev.wasResolved || now.Sub(prev.lastSeenAt) >= opsCanvasTaskVisibilityTTL {
		t.upsertVisibleTaskLocked(tenant, workItemID, isResolved, now)
		return true
	}

	tenant.visibleTasks[workItemID] = opsCanvasVisibleTaskState{
		lastSeenAt:  now,
		wasResolved: isResolved,
	}
	return false
}

func (t *opsCanvasSettlementTracker) refreshQueueTopologyHash(tenantID string) {
	if t == nil || strings.TrimSpace(tenantID) == "" || t.dataRoot == "" {
		return
	}
	hash, ok := readOpsCanvasQueueTopologyHash(t.dataRoot, tenantID)
	if !ok {
		return
	}
	now := t.nowUTC()
	t.mu.Lock()
	defer t.mu.Unlock()
	tenant := t.tenantLocked(tenantID, now)
	tenant.lastQueueTopologyHash = hash
}

func (t *opsCanvasSettlementTracker) clearQueueTopologyHash(tenantID string) {
	if t == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	now := t.nowUTC()
	t.mu.Lock()
	defer t.mu.Unlock()
	tenant := t.tenantLocked(tenantID, now)
	tenant.lastQueueTopologyHash = ""
}

// didQueueTopologyChangeOnRetry returns false ONLY when RetryReadyRules ran and
// we can positively prove active queued/ready edges did not change (preventing
// persistent wake delivery failures from repeatedly re-arming layout invalidations).
func (t *opsCanvasSettlementTracker) didQueueTopologyChangeOnRetry(
	tenantID string,
	directStatusPublished bool,
	wakeFailed bool,
) bool {
	if t == nil || strings.TrimSpace(tenantID) == "" {
		return true
	}
	if t.dataRoot != "" {
		curHash, ok := readOpsCanvasQueueTopologyHash(t.dataRoot, tenantID)
		if !ok {
			return true
		}
		now := t.nowUTC()
		t.mu.Lock()
		defer t.mu.Unlock()
		tenant := t.tenantLocked(tenantID, now)
		if tenant.lastQueueTopologyHash == "" || tenant.lastQueueTopologyHash != curHash {
			tenant.lastQueueTopologyHash = curHash
			return true
		}
		return false
	}
	return !(directStatusPublished && wakeFailed)
}

type opsCanvasPersistedQueueRuleView struct {
	RuleID        string                    `json:"ruleId"`
	WaitForNodeID string                    `json:"waitForNodeId"`
	QueuedNodeID  string                    `json:"queuedNodeId"`
	Status        opscanvas.QueueRuleStatus `json:"status"`
}

type opsCanvasPersistedQueueRulesEnvelope struct {
	Rules []opsCanvasPersistedQueueRuleView `json:"rules"`
}

func readOpsCanvasQueueTopologyHash(dataRoot, tenantID string) (string, bool) {
	if strings.TrimSpace(dataRoot) == "" || strings.TrimSpace(tenantID) == "" {
		return "", false
	}
	sum := sha256.Sum256([]byte("queue-rules\x00" + tenantID))
	path := filepath.Join(dataRoot, "queue-rules", hex.EncodeToString(sum[:])+".json")
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "empty", true
	}
	if err != nil {
		return "", false
	}
	var env opsCanvasPersistedQueueRulesEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return "", false
	}
	active := make([]string, 0, len(env.Rules))
	for _, r := range env.Rules {
		if r.Status == opscanvas.QueueRuleStatusQueued || r.Status == opscanvas.QueueRuleStatusReady {
			active = append(active, r.RuleID+"\x00"+string(r.Status)+"\x00"+r.WaitForNodeID+"\x00"+r.QueuedNodeID)
		}
	}
	sort.Strings(active)
	h := sha256.Sum256([]byte(strings.Join(active, "\n")))
	return hex.EncodeToString(h[:]), true
}

func hashOpsCanvasQueueRules(rules []opscanvas.QueueRule) string {
	active := make([]string, 0, len(rules))
	for _, r := range rules {
		if r.Status == opscanvas.QueueRuleStatusQueued || r.Status == opscanvas.QueueRuleStatusReady {
			active = append(active, r.RuleID+"\x00"+string(r.Status)+"\x00"+r.WaitForNodeID+"\x00"+r.QueuedNodeID)
		}
	}
	sort.Strings(active)
	h := sha256.Sum256([]byte(strings.Join(active, "\n")))
	return hex.EncodeToString(h[:])
}

type opsCanvasTrackedService struct {
	opsCanvasService
	tracker *opsCanvasSettlementTracker
}

func newOpsCanvasTrackedService(base opsCanvasService, tracker *opsCanvasSettlementTracker) *opsCanvasTrackedService {
	return &opsCanvasTrackedService{
		opsCanvasService: base,
		tracker:          tracker,
	}
}

func (s *opsCanvasTrackedService) GetSnapshot(ctx context.Context, scope opscanvas.Scope) (opscanvas.Snapshot, error) {
	snap, err := s.opsCanvasService.GetSnapshot(ctx, scope)
	if err == nil && s.tracker != nil {
		s.tracker.observeSnapshot(scope.TenantID, snap)
	}
	return snap, err
}

func (s *opsCanvasTrackedService) CreateQueueAfter(ctx context.Context, scope opscanvas.Scope, input opscanvas.CreateQueueAfterInput) (opscanvas.QueueAfterResult, error) {
	res, err := s.opsCanvasService.CreateQueueAfter(ctx, scope, input)
	if err == nil && s.tracker != nil {
		s.tracker.refreshQueueTopologyHash(scope.TenantID)
	}
	return res, err
}

func (s *opsCanvasTrackedService) CancelQueueAfter(ctx context.Context, scope opscanvas.Scope, ruleID string) (opscanvas.QueueRule, error) {
	res, err := s.opsCanvasService.CancelQueueAfter(ctx, scope, ruleID)
	if err == nil && s.tracker != nil {
		s.tracker.refreshQueueTopologyHash(scope.TenantID)
	}
	return res, err
}

func (a *App) opsCanvasTracker() *opsCanvasSettlementTracker {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	if tracked, ok := a.opsCanvas.(*opsCanvasTrackedService); ok {
		return tracked.tracker
	}
	return nil
}

func (a *App) attachOpsCanvasTracker(dataRoot string, nowFn func() time.Time) *opsCanvasSettlementTracker {
	tracker := newOpsCanvasSettlementTracker(dataRoot, nowFn)
	if a != nil && a.opsCanvas != nil {
		if tracked, ok := a.opsCanvas.(*opsCanvasTrackedService); ok {
			tracked.tracker = tracker
		} else {
			a.opsCanvas = newOpsCanvasTrackedService(a.opsCanvas, tracker)
		}
	}
	return tracker
}

func wrapOpsCanvasWakeCallback(base opscanvas.WakeCallback) opscanvas.WakeCallback {
	if base == nil {
		return nil
	}
	return func(ctx context.Context, ev opscanvas.WakeEvent) error {
		err := base(ctx, ev)
		if capture := opsCanvasSettlementCaptureFromContext(ctx); capture != nil {
			capture.mu.Lock()
			if err == nil {
				capture.wakeSucceeded = true
			} else {
				capture.wakeFailed = true
			}
			capture.mu.Unlock()
		}
		return err
	}
}

func (a *App) registerOpsCanvas() {
	var baseDataDir string
	if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
		baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
	} else {
		baseDataDir = filepath.Join(os.TempDir(), "linger-ops-canvas-data")
	}
	dataRoot := filepath.Join(baseDataDir, "ops-canvas")

	tracker := newOpsCanvasSettlementTracker(dataRoot, nil)

	wakeDispatcher := opscanvas.NewWakeDispatcher(opscanvas.WakeDispatcherConfig{
		Pool:           a.pool,
		RoutineRunner:  a.runOpsCanvasRoutineNow,
		EventPublisher: a.publishOpsCanvasInvalidation,
		Logger:         a.logger,
	})

	svc := opscanvas.New(opscanvas.Config{
		Pool:                     a.pool,
		NeedsYou:                 a.needsYouInbox,
		DataRoot:                 dataRoot,
		WakeCallback:             wrapOpsCanvasWakeCallback(wakeDispatcher.Dispatch),
		HandoffDispatchCallback:  wakeDispatcher.DispatchHandoff,
		EnterpriseAutoReviewLock: a.opsCanvasEnterpriseAutoReviewLockChecker(),
		EventPublisher:           a.publishOpsCanvasInvalidation,
		Logger:                   a.logger,
	})
	a.opsCanvas = newOpsCanvasTrackedService(svc, tracker)

	if a.workItems != nil {
		a.workItems.OnWorkItemSettled(func(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error {
			return a.onOpsCanvasWorkItemSettledWithTracker(ctx, tracker, tenantID, workItemID, state, resolution, archived)
		})
	}
	if a.taskExecutions != nil {
		a.taskExecutions.OnTaskSettled(func(ctx context.Context, tenantID, taskID, workItemState, resolution string) error {
			return a.onOpsCanvasTaskSettledWithTracker(ctx, tracker, tenantID, taskID, workItemState, resolution)
		})
	}
	if a.reminders != nil {
		a.reminders.OnRoutineRunSettled(func(ctx context.Context, tenantID, routineID, status string) error {
			return a.onOpsCanvasRoutineRunSettledWithTracker(ctx, tracker, tenantID, routineID, status)
		})
		a.reminders.SetRoutinePauseChecker(a.opsCanvas.IsRoutinePausedByZone)
	}
	if a.agents != nil {
		a.agents.SetZoneContextProvider(a.resolveOpsCanvasAgentZoneContext)
	}
	if a.typedCards != nil {
		a.typedCards.OnDecisionSettled(func(ctx context.Context, event typedcard.DecisionSettledEvent) error {
			return a.onOpsCanvasDecisionSettledWithTracker(ctx, tracker, event)
		})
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
	mu                      sync.Mutex
	published               bool
	directStatusPublished   bool
	retryReadyPublished     bool
	nonRetryLayoutPublished bool
	wakeSucceeded           bool
	wakeFailed              bool
	layoutMutated           bool
}

type opsCanvasSettlementCaptureContextKey struct{}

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

func detachedOpsCanvasNotifyContext(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithTimeout(context.WithoutCancel(ctx), opsCanvasNotifyTimeout)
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

// classifyOpsCanvasPublishCaller distinguishes:
//   - direct no-trigger fallback publishes from opscanvas.Service settlement hooks,
//   - RetryReadyRules publishes from queueAfterEngine (checked against queue topology delta),
//   - all other publishes (ObserveNodeState, TriggerHandoff, WakeDispatcher, zones, layout).
func classifyOpsCanvasPublishCaller() string {
	var pcs [16]uintptr
	n := runtime.Callers(2, pcs[:])
	if n == 0 {
		return opsCanvasPublishLayoutMutating
	}
	frames := runtime.CallersFrames(pcs[:n])
	immediate := ""
	hasRetryReady := false
	for {
		frame, more := frames.Next()
		fn := frame.Function
		if strings.HasSuffix(fn, ".publishOpsCanvasInvalidation") ||
			strings.HasSuffix(fn, ".classifyOpsCanvasPublishCaller") {
			if !more {
				break
			}
			continue
		}
		if immediate == "" {
			immediate = fn
		}
		if strings.HasSuffix(fn, "/opscanvas.(*queueAfterEngine).RetryReadyRules") {
			hasRetryReady = true
		}
		if !more {
			break
		}
	}
	if strings.HasSuffix(immediate, "/opscanvas.(*Service).OnWorkItemSettled") ||
		strings.HasSuffix(immediate, "/opscanvas.(*Service).OnAgentWorkSettled") ||
		strings.HasSuffix(immediate, "/opscanvas.(*Service).OnRoutineRunSettled") {
		return opsCanvasPublishDirectStatus
	}
	if hasRetryReady && strings.HasSuffix(immediate, "/opscanvas.(*queueAfterEngine).publishUpdate") {
		return opsCanvasPublishRetryReady
	}
	return opsCanvasPublishLayoutMutating
}

func (a *App) emitOpsCanvasInvalidation(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	tenantID, resource string,
) {
	if a == nil || strings.TrimSpace(tenantID) == "" {
		return
	}
	if tracker != nil && tracker.notifyObserver != nil {
		tracker.notifyObserver(ctx, tenantID, resource)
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
		kind := classifyOpsCanvasPublishCaller()
		capture.mu.Lock()
		capture.published = true
		switch kind {
		case opsCanvasPublishDirectStatus:
			capture.directStatusPublished = true
		case opsCanvasPublishRetryReady:
			capture.retryReadyPublished = true
		default:
			capture.nonRetryLayoutPublished = true
		}
		capture.mu.Unlock()
		return
	}
	tracker := a.opsCanvasTracker()
	if tracker != nil {
		tracker.clearQueueTopologyHash(tenantID)
	}
	flushCtx := ctx
	var cancel context.CancelFunc
	if flushCtx == nil || flushCtx.Err() != nil {
		flushCtx, cancel = detachedOpsCanvasNotifyContext(ctx)
		defer cancel()
	}
	a.emitOpsCanvasInvalidation(flushCtx, tracker, tenantID, realtime.InvalidateOpsCanvas)
}

func (a *App) runOpsCanvasSettlement(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	tenantID string,
	forceLayout bool,
	fn func(context.Context) error,
) error {
	capture := &opsCanvasSettlementCapture{layoutMutated: forceLayout}
	err := fn(withOpsCanvasSettlementCapture(ctx, capture))

	capture.mu.Lock()
	published := capture.published
	directStatusPublished := capture.directStatusPublished
	retryReadyPublished := capture.retryReadyPublished
	nonRetryLayoutPublished := capture.nonRetryLayoutPublished
	wakeSucceeded := capture.wakeSucceeded
	wakeFailed := capture.wakeFailed
	layoutMutated := capture.layoutMutated || nonRetryLayoutPublished || wakeSucceeded
	capture.mu.Unlock()

	if !layoutMutated && retryReadyPublished {
		if tracker == nil || tracker.didQueueTopologyChangeOnRetry(tenantID, directStatusPublished, wakeFailed) {
			layoutMutated = true
		}
	}

	// Preserve cancellation-detached delivery for committed notifications
	// (matching handoff_engine.go's bounded WithoutCancel timeout) so a canceled
	// request context never drops committed PostgreSQL NOTIFY / broker wakes.
	if err != nil {
		if published || layoutMutated {
			if tracker != nil {
				tracker.refreshQueueTopologyHash(tenantID)
			}
			flushCtx, cancel := detachedOpsCanvasNotifyContext(ctx)
			defer cancel()
			a.emitOpsCanvasInvalidation(flushCtx, tracker, tenantID, realtime.InvalidateOpsCanvas)
		}
		return err
	}
	if published {
		flushCtx, cancel := detachedOpsCanvasNotifyContext(ctx)
		defer cancel()
		if layoutMutated {
			if tracker != nil {
				tracker.refreshQueueTopologyHash(tenantID)
			}
			a.emitOpsCanvasInvalidation(flushCtx, tracker, tenantID, realtime.InvalidateOpsCanvas)
		} else {
			a.emitOpsCanvasInvalidation(flushCtx, tracker, tenantID, realtime.InvalidateWorkItems)
		}
	}
	return nil
}

func (a *App) onOpsCanvasAgentWorkSettled(ctx context.Context, tenantID, agentActorID string) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.runOpsCanvasSettlement(ctx, a.opsCanvasTracker(), tenantID, false, func(sCtx context.Context) error {
		return a.opsCanvas.OnAgentWorkSettled(sCtx, tenantID, agentActorID)
	})
}

func (a *App) onOpsCanvasWorkItemSettled(ctx context.Context, tenantID, workItemID, state, resolution string, archived bool) error {
	return a.onOpsCanvasWorkItemSettledWithTracker(ctx, a.opsCanvasTracker(), tenantID, workItemID, state, resolution, archived)
}

func (a *App) onOpsCanvasWorkItemSettledWithTracker(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	tenantID, workItemID, state, resolution string,
	archived bool,
) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	forceLayout := archived || tracker == nil || tracker.classifyWorkItemVisibility(tenantID, workItemID, state, archived)
	return a.runOpsCanvasSettlement(ctx, tracker, tenantID, forceLayout, func(sCtx context.Context) error {
		return a.opsCanvas.OnWorkItemSettled(sCtx, tenantID, workItemID, state, resolution, archived)
	})
}

func (a *App) onOpsCanvasTaskSettled(ctx context.Context, tenantID, taskID, workItemState, resolution string) error {
	return a.onOpsCanvasTaskSettledWithTracker(ctx, a.opsCanvasTracker(), tenantID, taskID, workItemState, resolution)
}

func (a *App) onOpsCanvasTaskSettledWithTracker(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	tenantID, taskID, workItemState, resolution string,
) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	forceLayout := tracker == nil || tracker.classifyWorkItemVisibility(tenantID, taskID, workItemState, false)
	return a.runOpsCanvasSettlement(ctx, tracker, tenantID, forceLayout, func(sCtx context.Context) error {
		return a.opsCanvas.OnWorkItemSettled(sCtx, tenantID, taskID, workItemState, resolution, false)
	})
}

func (a *App) onOpsCanvasRoutineRunSettled(ctx context.Context, tenantID, routineID, status string) error {
	return a.onOpsCanvasRoutineRunSettledWithTracker(ctx, a.opsCanvasTracker(), tenantID, routineID, status)
}

func (a *App) onOpsCanvasRoutineRunSettledWithTracker(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	tenantID, routineID, status string,
) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	return a.runOpsCanvasSettlement(ctx, tracker, tenantID, false, func(sCtx context.Context) error {
		return a.opsCanvas.OnRoutineRunSettled(sCtx, tenantID, routineID, status)
	})
}

func (a *App) onOpsCanvasDecisionSettled(ctx context.Context, event typedcard.DecisionSettledEvent) error {
	return a.onOpsCanvasDecisionSettledWithTracker(ctx, a.opsCanvasTracker(), event)
}

func (a *App) onOpsCanvasDecisionSettledWithTracker(
	ctx context.Context,
	tracker *opsCanvasSettlementTracker,
	event typedcard.DecisionSettledEvent,
) error {
	if a == nil || a.opsCanvas == nil {
		return nil
	}
	// Settling a human decision removes a pending `approval` node + its edges
	// from the canvas graph and may also trigger `on_approval` handoff wires.
	return a.runOpsCanvasSettlement(ctx, tracker, event.TenantID, true, func(sCtx context.Context) error {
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
