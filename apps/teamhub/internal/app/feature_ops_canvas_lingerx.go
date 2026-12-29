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
	layoutLocks    [64]sync.Mutex
	dataRoot       string
	now            func() time.Time
	tenants        map[string]*opsCanvasTenantQueueState
	notifyObserver func(ctx context.Context, tenantID, resource string)
}

func (t *opsCanvasSettlementTracker) layoutLockFor(tenantID, accountID string) *sync.Mutex {
	if t == nil {
		return nil
	}
	sum := sha256.Sum256([]byte(tenantID + "\x00" + accountID))
	return &t.layoutLocks[int(sum[0])%len(t.layoutLocks)]
}

type opsCanvasLayoutConflictError struct {
	CurrentToken string
}

func (e *opsCanvasLayoutConflictError) Error() string {
	return "ops canvas snapshot changed before layout save"
}

func parseOpsCanvasConcurrencyToken(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) >= 2 && (strings.HasPrefix(s, "W/") || strings.HasPrefix(s, "w/")) {
		s = strings.TrimSpace(s[2:])
	}
	if len(s) >= 2 && strings.HasPrefix(s, "\"") && strings.HasSuffix(s, "\"") {
		s = s[1 : len(s)-1]
	}
	return strings.TrimSpace(s)
}

func formatOpsCanvasETag(token string) string {
	token = strings.TrimSpace(token)
	if token == "" {
		return ""
	}
	return `"` + token + `"`
}

// computeOpsCanvasConcurrencyToken computes a deterministic SHA-256 token over
// the authoritative snapshot's persisted layout, visible node topology, edges,
// queue rules, handoff wires, and zones. Volatile fields (node status, summary,
// runId, title, updatedAt, generatedAt, revision, conflicts) are excluded so
// pure status ticks on already-visible nodes keep the token stable, while any
// remote layout edit, zone/wire/queue mutation, or late task re-entry changes
// the token immediately.
func computeOpsCanvasConcurrencyToken(snap opscanvas.Snapshot) string {
	type triggerSig struct {
		Source         string `json:"source"`
		TargetRoomID   string `json:"targetRoomId"`
		TargetAgentID  string `json:"targetAgentId"`
		DeliveryTarget string `json:"deliveryTarget"`
	}
	type nodeSig struct {
		ID           string       `json:"id"`
		Kind         string       `json:"kind"`
		RoomID       string       `json:"roomId"`
		TaskID       string       `json:"taskId"`
		ApprovalID   string       `json:"approvalId"`
		AgentID      string       `json:"agentId"`
		ParentRoomID string       `json:"parentRoomId"`
		AutomationID string       `json:"automationId"`
		BlockedBy    []string     `json:"blockedBy"`
		Triggers     []triggerSig `json:"triggers"`
	}
	type edgeSig struct {
		ID         string `json:"id"`
		FromNodeID string `json:"fromNodeId"`
		ToNodeID   string `json:"toNodeId"`
		Kind       string `json:"kind"`
		Label      string `json:"label"`
	}
	type queueRuleSig struct {
		RuleID        string `json:"ruleId"`
		WaitForNodeID string `json:"waitForNodeId"`
		QueuedNodeID  string `json:"queuedNodeId"`
		Status        string `json:"status"`
	}
	type pendingRunSig struct {
		OperationID       string `json:"operationId"`
		ApprovalRequestID string `json:"approvalRequestId"`
		Status            string `json:"status"`
		HopCount          int    `json:"hopCount"`
	}
	type wireSig struct {
		WireID                string                    `json:"wireId"`
		OperationID           string                    `json:"operationId"`
		Source                opscanvas.HandoffEndpoint `json:"source"`
		Target                opscanvas.HandoffEndpoint `json:"target"`
		Trigger               string                    `json:"trigger"`
		HandoffPromptTemplate string                    `json:"handoffPromptTemplate"`
		RequireOwnerApproval  bool                      `json:"requireOwnerApproval"`
		YouReview             bool                      `json:"youReview"`
		SendBackLimit         int                       `json:"sendBackLimit"`
		WorkflowTemplateID    string                    `json:"workflowTemplateId"`
		SourceStepID          string                    `json:"sourceStepId"`
		TargetStepID          string                    `json:"targetStepId"`
		HandIn                string                    `json:"handIn"`
		Enabled               bool                      `json:"enabled"`
		MaxHops               int                       `json:"maxHops"`
		PendingRuns           []pendingRunSig           `json:"pendingRuns"`
	}
	type wikiRefSig struct {
		RefID       string `json:"refId"`
		Kind        string `json:"kind"`
		DocumentID  string `json:"documentId"`
		WikiPageKey string `json:"wikiPageKey"`
		Title       string `json:"title"`
		ReadOnly    bool   `json:"readOnly"`
	}
	type zoneSig struct {
		ZoneID           string       `json:"zoneId"`
		OperationID      string       `json:"operationId"`
		Title            string       `json:"title"`
		Color            string       `json:"color"`
		MemberRoomIDs    []string     `json:"memberRoomIds"`
		MemberAgentIDs   []string     `json:"memberAgentIds"`
		Paused           bool         `json:"paused"`
		PausedAt         string       `json:"pausedAt"`
		ArchivedAt       string       `json:"archivedAt"`
		MountedSlotCount int          `json:"mountedSlotCount"`
		SharedWikiRefs   []wikiRefSig `json:"sharedWikiRefs"`
	}
	type layoutNodeEntry struct {
		ID     string  `json:"id"`
		X      float64 `json:"x"`
		Y      float64 `json:"y"`
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	}
	type layoutGroupSig struct {
		ID      string   `json:"id"`
		Label   string   `json:"label"`
		X       float64  `json:"x"`
		Y       float64  `json:"y"`
		Width   float64  `json:"width"`
		Height  float64  `json:"height"`
		Color   string   `json:"color"`
		NodeIDs []string `json:"nodeIds"`
	}
	type layoutSig struct {
		Version  int                 `json:"version"`
		ViewMode string              `json:"viewMode"`
		Viewport *opscanvas.Viewport `json:"viewport"`
		Nodes    []layoutNodeEntry   `json:"nodes"`
		Groups   []layoutGroupSig    `json:"groups"`
	}

	nodes := make([]nodeSig, 0, len(snap.Nodes))
	for _, n := range snap.Nodes {
		blocked := append([]string(nil), n.BlockedBy...)
		sort.Strings(blocked)
		triggers := make([]triggerSig, 0, len(n.Triggers))
		for _, tr := range n.Triggers {
			triggers = append(triggers, triggerSig{
				Source:         tr.Source,
				TargetRoomID:   tr.TargetRoomID,
				TargetAgentID:  tr.TargetAgentID,
				DeliveryTarget: tr.DeliveryTarget,
			})
		}
		sort.Slice(triggers, func(i, j int) bool {
			if triggers[i].Source != triggers[j].Source {
				return triggers[i].Source < triggers[j].Source
			}
			if triggers[i].TargetRoomID != triggers[j].TargetRoomID {
				return triggers[i].TargetRoomID < triggers[j].TargetRoomID
			}
			if triggers[i].TargetAgentID != triggers[j].TargetAgentID {
				return triggers[i].TargetAgentID < triggers[j].TargetAgentID
			}
			return triggers[i].DeliveryTarget < triggers[j].DeliveryTarget
		})
		nodes = append(nodes, nodeSig{
			ID:           n.ID,
			Kind:         string(n.Kind),
			RoomID:       n.RoomID,
			TaskID:       n.TaskID,
			ApprovalID:   n.ApprovalID,
			AgentID:      n.AgentID,
			ParentRoomID: n.ParentRoomID,
			AutomationID: n.AutomationID,
			BlockedBy:    blocked,
			Triggers:     triggers,
		})
	}
	sort.Slice(nodes, func(i, j int) bool { return nodes[i].ID < nodes[j].ID })

	edges := make([]edgeSig, 0, len(snap.Edges))
	for _, e := range snap.Edges {
		edges = append(edges, edgeSig{
			ID:         e.ID,
			FromNodeID: e.FromNodeID,
			ToNodeID:   e.ToNodeID,
			Kind:       string(e.Kind),
			Label:      e.Label,
		})
	}
	sort.Slice(edges, func(i, j int) bool { return edges[i].ID < edges[j].ID })

	queueRules := make([]queueRuleSig, 0, len(snap.QueueRules))
	for _, r := range snap.QueueRules {
		queueRules = append(queueRules, queueRuleSig{
			RuleID:        r.RuleID,
			WaitForNodeID: r.WaitForNodeID,
			QueuedNodeID:  r.QueuedNodeID,
			Status:        string(r.Status),
		})
	}
	sort.Slice(queueRules, func(i, j int) bool { return queueRules[i].RuleID < queueRules[j].RuleID })

	wires := make([]wireSig, 0, len(snap.HandoffWires))
	for _, w := range snap.HandoffWires {
		pending := make([]pendingRunSig, 0, len(w.PendingRuns))
		for _, pr := range w.PendingRuns {
			pending = append(pending, pendingRunSig{
				OperationID:       pr.OperationID,
				ApprovalRequestID: pr.ApprovalRequestID,
				Status:            string(pr.Status),
				HopCount:          pr.HopCount,
			})
		}
		sort.Slice(pending, func(i, j int) bool { return pending[i].OperationID < pending[j].OperationID })
		wires = append(wires, wireSig{
			WireID:                w.WireID,
			OperationID:           w.OperationID,
			Source:                w.Source,
			Target:                w.Target,
			Trigger:               string(w.Trigger),
			HandoffPromptTemplate: w.HandoffPromptTemplate,
			RequireOwnerApproval:  w.RequireOwnerApproval,
			YouReview:             w.YouReview,
			SendBackLimit:         w.SendBackLimit,
			WorkflowTemplateID:    w.WorkflowTemplateID,
			SourceStepID:          w.SourceStepID,
			TargetStepID:          w.TargetStepID,
			HandIn:                w.HandIn,
			Enabled:               w.Enabled,
			MaxHops:               w.MaxHops,
			PendingRuns:           pending,
		})
	}
	sort.Slice(wires, func(i, j int) bool { return wires[i].WireID < wires[j].WireID })

	zones := make([]zoneSig, 0, len(snap.Zones))
	for _, z := range snap.Zones {
		rooms := append([]string(nil), z.MemberRoomIDs...)
		sort.Strings(rooms)
		agents := append([]string(nil), z.MemberAgentIDs...)
		sort.Strings(agents)
		refs := make([]wikiRefSig, 0, len(z.SharedWikiRefs))
		for _, ref := range z.SharedWikiRefs {
			refs = append(refs, wikiRefSig{
				RefID:       ref.RefID,
				Kind:        string(ref.Kind),
				DocumentID:  ref.DocumentID,
				WikiPageKey: ref.WikiPageKey,
				Title:       ref.Title,
				ReadOnly:    ref.ReadOnly,
			})
		}
		sort.Slice(refs, func(i, j int) bool {
			if refs[i].RefID != refs[j].RefID {
				return refs[i].RefID < refs[j].RefID
			}
			if refs[i].Kind != refs[j].Kind {
				return refs[i].Kind < refs[j].Kind
			}
			if refs[i].DocumentID != refs[j].DocumentID {
				return refs[i].DocumentID < refs[j].DocumentID
			}
			return refs[i].WikiPageKey < refs[j].WikiPageKey
		})
		pausedAt := ""
		if z.PausedAt != nil {
			pausedAt = z.PausedAt.UTC().Format(time.RFC3339Nano)
		}
		archivedAt := ""
		if z.ArchivedAt != nil {
			archivedAt = z.ArchivedAt.UTC().Format(time.RFC3339Nano)
		}
		zones = append(zones, zoneSig{
			ZoneID:           z.ZoneID,
			OperationID:      z.OperationID,
			Title:            z.Title,
			Color:            z.Color,
			MemberRoomIDs:    rooms,
			MemberAgentIDs:   agents,
			Paused:           z.Paused,
			PausedAt:         pausedAt,
			ArchivedAt:       archivedAt,
			MountedSlotCount: z.MountedSlotCount,
			SharedWikiRefs:   refs,
		})
	}
	sort.Slice(zones, func(i, j int) bool { return zones[i].ZoneID < zones[j].ZoneID })

	layoutNodes := make([]layoutNodeEntry, 0, len(snap.Layout.Nodes))
	for id, g := range snap.Layout.Nodes {
		layoutNodes = append(layoutNodes, layoutNodeEntry{
			ID:     id,
			X:      g.X,
			Y:      g.Y,
			Width:  g.Width,
			Height: g.Height,
		})
	}
	sort.Slice(layoutNodes, func(i, j int) bool { return layoutNodes[i].ID < layoutNodes[j].ID })

	layoutGroups := make([]layoutGroupSig, 0, len(snap.Layout.Groups))
	for _, g := range snap.Layout.Groups {
		nodeIDs := append([]string(nil), g.NodeIDs...)
		sort.Strings(nodeIDs)
		layoutGroups = append(layoutGroups, layoutGroupSig{
			ID:      g.ID,
			Label:   g.Label,
			X:       g.X,
			Y:       g.Y,
			Width:   g.Width,
			Height:  g.Height,
			Color:   g.Color,
			NodeIDs: nodeIDs,
		})
	}
	sort.Slice(layoutGroups, func(i, j int) bool { return layoutGroups[i].ID < layoutGroups[j].ID })

	payload := struct {
		Nodes        []nodeSig      `json:"nodes"`
		Edges        []edgeSig      `json:"edges"`
		QueueRules   []queueRuleSig `json:"queueRules"`
		HandoffWires []wireSig      `json:"handoffWires"`
		Zones        []zoneSig      `json:"zones"`
		Layout       layoutSig      `json:"layout"`
	}{
		Nodes:        nodes,
		Edges:        edges,
		QueueRules:   queueRules,
		HandoffWires: wires,
		Zones:        zones,
		Layout: layoutSig{
			Version:  snap.Layout.Version,
			ViewMode: string(snap.Layout.ViewMode),
			Viewport: snap.Layout.Viewport,
			Nodes:    layoutNodes,
			Groups:   layoutGroups,
		},
	}

	raw, _ := json.Marshal(payload)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (a *App) saveOpsCanvasLayoutConditional(
	ctx context.Context,
	scope opscanvas.Scope,
	input opscanvas.Layout,
	expectedToken string,
) (opscanvas.Layout, string, error) {
	if lock := a.opsCanvasTracker().layoutLockFor(scope.TenantID, scope.AccountID); lock != nil {
		lock.Lock()
		defer lock.Unlock()
	}

	if expectedToken != "" {
		currentSnap, err := a.opsCanvas.GetSnapshot(ctx, scope)
		if err != nil {
			return opscanvas.Layout{}, "", err
		}
		currentToken := computeOpsCanvasConcurrencyToken(currentSnap)
		if currentToken != expectedToken {
			return opscanvas.Layout{}, currentToken, &opsCanvasLayoutConflictError{
				CurrentToken: currentToken,
			}
		}
		saved, err := a.opsCanvas.SaveLayout(ctx, scope, input)
		if err != nil {
			return opscanvas.Layout{}, "", err
		}
		postSnap := currentSnap
		postSnap.Layout = saved
		return saved, computeOpsCanvasConcurrencyToken(postSnap), nil
	}

	saved, err := a.opsCanvas.SaveLayout(ctx, scope, input)
	if err != nil {
		return opscanvas.Layout{}, "", err
	}
	if postSnap, snapErr := a.opsCanvas.GetSnapshot(ctx, scope); snapErr == nil {
		return saved, computeOpsCanvasConcurrencyToken(postSnap), nil
	}
	return saved, "", nil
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
