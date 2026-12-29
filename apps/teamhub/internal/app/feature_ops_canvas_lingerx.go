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
	CurrentLayoutConcurrencyToken(ctx context.Context, scope opscanvas.Scope) (string, error)
	SaveLayoutConditional(ctx context.Context, scope opscanvas.Scope, input opscanvas.Layout, opts opscanvas.SaveLayoutConditionalOptions) (opscanvas.Layout, string, error)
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
	opsCanvasMaxTrackedTenants     = 512
	opsCanvasPublishDirectStatus   = "direct_status"
	opsCanvasPublishRetryReady     = "retry_ready"
	opsCanvasPublishLayoutMutating = "layout"
)

type opsCanvasTenantQueueState struct {
	lastAccess            time.Time
	lastQueueTopologyHash string
}

// opsCanvasSettlementTracker holds per-App bounded tenant-wide queue-rule hash
// state strictly owned by opsCanvasTrackedService (and registered hook closures)
// so destroyed *App instances are 100% GC-reclaimed with zero package-global maps.
//
// Read-only GetSnapshot calls NEVER mutate this tracker (preventing cross-audience
// or stale-snapshot visibility drift). All Work Item / Task lifecycle transitions
// conservatively emit `ops-canvas` because mutating `work_items.state`,
// `archived_at`, or `updated_at` can add, remove, restore (e.g. >30m aged-out
// resolved/failed reopen), or top-200-displace task nodes for any human audience
// or replica. Pure agent-run and routine-run settlements emit `work-items` when
// no handoff/queue-rule topology changed (including repeated failed RetryReadyRules
// cycles whose active `queued`/`ready` queue-rule hash is unchanged).
type opsCanvasSettlementTracker struct {
	mu             sync.Mutex
	dataRoot       string
	now            func() time.Time
	tenants        map[string]*opsCanvasTenantQueueState
	notifyObserver func(ctx context.Context, tenantID, resource string)
}

func isValidOpsCanvasConcurrencyDigest(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func formatOpsCanvasETag(token string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return ""
	}
	return `"` + token + `"`
}

// parseOpsCanvasIfMatchHeader strictly parses an HTTP If-Match header while
// distinguishing genuine omission from empty, malformed, wildcard, list, weak
// (`W/"<64-hex>"` with zero interior whitespace), and valid strong 64-hex
// entity-tag values (RFC 9110 §13.1.1). Returns the parsed 64-hex digest even
// for syntactically valid weak validators so dual-input disagreement checks can
// take precedence over 412 weak-validator rejection.
func parseOpsCanvasIfMatchHeader(values []string, present bool) (digest string, weakValid bool, invalid bool) {
	if !present {
		return "", false, false
	}
	if len(values) != 1 {
		return "", false, true
	}
	val := strings.TrimSpace(values[0])
	if val == "" || val == "*" || strings.Contains(val, ",") {
		return "", false, true
	}
	if strings.HasPrefix(val, "W/") {
		if len(val) == 68 && val[2] == '"' && val[67] == '"' && isValidOpsCanvasConcurrencyDigest(val[3:67]) {
			return val[3:67], true, false
		}
		return "", false, true
	}
	if len(val) == 66 && val[0] == '"' && val[65] == '"' && isValidOpsCanvasConcurrencyDigest(val[1:65]) {
		return val[1:65], false, false
	}
	return "", false, true
}

// parseOpsCanvasOptionalStringList strictly parses an optional JSON string
// array field (used for knownNodeIds / knownGroupIds), distinguishing omission
// from null, non-array, null/non-string array elements (e.g. [null], [123]),
// empty/whitespace elements, or oversized lists ([R20 P3-01]).
func parseOpsCanvasOptionalStringList(raw json.RawMessage, present bool, maxItems int) ([]string, bool, bool) {
	if !present {
		return nil, false, false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, false, true
	}
	var rawItems []json.RawMessage
	if err := json.Unmarshal(raw, &rawItems); err != nil {
		return nil, false, true
	}
	if maxItems > 0 && len(rawItems) > maxItems {
		return nil, false, true
	}
	items := make([]string, 0, len(rawItems))
	for _, el := range rawItems {
		elTrimmed := strings.TrimSpace(string(el))
		if len(elTrimmed) < 2 || elTrimmed[0] != '"' {
			return nil, false, true
		}
		var s string
		if err := json.Unmarshal(el, &s); err != nil {
			return nil, false, true
		}
		s = strings.TrimSpace(s)
		if s == "" {
			return nil, false, true
		}
		items = append(items, s)
	}
	return items, true, false
}

// parseOpsCanvasJSONConcurrencyToken strictly parses an explicit
// expectedConcurrencyToken JSON field, rejecting null, empty/whitespace,
// non-string, and non-64-hex values whenever the key is present.
func parseOpsCanvasJSONConcurrencyToken(raw json.RawMessage, present bool) (digest string, invalid bool) {
	if !present {
		return "", false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", true
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", true
	}
	if !isValidOpsCanvasConcurrencyDigest(s) {
		return "", true
	}
	return s, false
}

func newOpsCanvasSettlementTracker(dataRoot string, nowFn func() time.Time) *opsCanvasSettlementTracker {
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	return &opsCanvasSettlementTracker{
		dataRoot: strings.TrimSpace(dataRoot),
		now:      nowFn,
		tenants:  make(map[string]*opsCanvasTenantQueueState),
	}
}

func (t *opsCanvasSettlementTracker) nowUTC() time.Time {
	if t == nil || t.now == nil {
		return time.Now().UTC()
	}
	return t.now().UTC()
}

func (t *opsCanvasSettlementTracker) tenantLocked(tenantID string, now time.Time) *opsCanvasTenantQueueState {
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
	entry = &opsCanvasTenantQueueState{
		lastAccess: now,
	}
	t.tenants[tenantID] = entry
	return entry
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
// the tenant-wide active `queued`/`ready` queue-rule hash matches the previously
// observed baseline (preventing persistent wake delivery failures from repeatedly
// re-arming layout invalidations on unrelated agent/routine status traffic).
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
	if strings.HasSuffix(immediate, "/opscanvas.(*Service).OnAgentWorkSettled") ||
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
	// Work Item lifecycle commits mutate `work_items.state`, `archived_at`,
	// and/or `updated_at`, which directly govern canvas node presence (archive,
	// unarchive to any state, >30m aged-out resolved/failed task reopen, and
	// per-viewer top-200 `ORDER BY updated_at DESC` membership across replicas).
	// Always classify conservatively as layout-critical `ops-canvas`.
	return a.runOpsCanvasSettlement(ctx, tracker, tenantID, true, func(sCtx context.Context) error {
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
	return a.runOpsCanvasSettlement(ctx, tracker, tenantID, true, func(sCtx context.Context) error {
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
