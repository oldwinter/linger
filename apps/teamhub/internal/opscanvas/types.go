// Package opscanvas provides the Agent Operations Canvas topology projection,
// honest concurrent occupancy conflict radar, idempotent DAG queue-after
// orchestration, tenant-isolated 0600 local layout persistence, and redacted
// Obsidian JSON Canvas 1.0 (.canvas) export.
package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// NodeKind classifies a node on the Agent Operations Canvas.
type NodeKind string

const (
	// NodeKindRoom represents a collaboration Room.
	NodeKindRoom NodeKind = "room"
	// NodeKindSideChat represents a direct-room Side Chat or private /btw cabin.
	NodeKindSideChat NodeKind = "side_chat"
	// NodeKindAgent represents a visible Agent registration.
	NodeKindAgent NodeKind = "agent"
	// NodeKindTask represents a visible Work Item or delegated Task.
	NodeKindTask NodeKind = "task"
	// NodeKindAutomation represents a Room Routine / Automation.
	NodeKindAutomation NodeKind = "automation"
	// NodeKindApproval represents a pending human approval Decision.
	NodeKindApproval NodeKind = "approval"
)

// NodeStatus represents the real observable execution state of a topology node.
type NodeStatus string

const (
	// NodeStatusWorking means the node has active execution underway.
	NodeStatusWorking NodeStatus = "working"
	// NodeStatusNeedsYou means the node is blocked waiting for human action or approval.
	NodeStatusNeedsYou NodeStatus = "needs_you"
	// NodeStatusWaiting means the node is idle, scheduled, or waiting on another node.
	NodeStatusWaiting NodeStatus = "waiting"
	// NodeStatusDone means the node reached a terminal succeeded state.
	NodeStatusDone NodeStatus = "done"
	// NodeStatusError means the node's latest observable execution failed.
	NodeStatusError NodeStatus = "error"
)

// EdgeKind classifies a directed edge between two topology nodes.
type EdgeKind string

const (
	// EdgeKindContains connects a Room to a Task or Automation hosted inside it.
	EdgeKindContains EdgeKind = "contains"
	// EdgeKindSideChatOf connects a parent Room to one of its Side Chats.
	EdgeKindSideChatOf EdgeKind = "side_chat_of"
	// EdgeKindAssignedTo connects a Task or Room to an Agent assigned to it.
	EdgeKindAssignedTo EdgeKind = "assigned_to"
	// EdgeKindTriggers connects an Automation or source node to its target Room or Agent.
	EdgeKindTriggers EdgeKind = "triggers"
	// EdgeKindBlocks connects a blocking node (such as an Approval) to the blocked node.
	EdgeKindBlocks EdgeKind = "blocks"
	// EdgeKindQueuedAfter connects waitForNodeId to queuedNodeId for an active queue-after rule.
	EdgeKindQueuedAfter EdgeKind = "queued_after"
	// EdgeKindApprovalFor connects an Approval node to its target Task or Room.
	EdgeKindApprovalFor EdgeKind = "approval_for"
	// EdgeKindConflict connects two actively competing nodes detected by Conflict Radar.
	EdgeKindConflict EdgeKind = "conflict"
	// EdgeKindHandoffWire connects a directed Live Handoff Wire source to its target.
	EdgeKindHandoffWire EdgeKind = "handoff_wire"
)

// ConflictReasonKind classifies a real observable concurrent resource overlap.
type ConflictReasonKind string

const (
	// ConflictReasonWorkspaceOverlap means two active executions share a non-isolated workspace or overlapping directory path.
	ConflictReasonWorkspaceOverlap ConflictReasonKind = "workspace_overlap"
	// ConflictReasonWorktreeOverlap means two active executions target the same Git worktree reference.
	ConflictReasonWorktreeOverlap ConflictReasonKind = "worktree_overlap"
	// ConflictReasonBranchOverlap means two active executions target the same mutable Git branch.
	ConflictReasonBranchOverlap ConflictReasonKind = "branch_overlap"
	// ConflictReasonResourceLock means two active executions contend on the same explicit lock or terminal handle.
	ConflictReasonResourceLock ConflictReasonKind = "resource_lock"
)

// ConflictSeverity classifies the urgency of a detected conflict.
type ConflictSeverity string

const (
	// ConflictSeverityWarning indicates a probable shared-resource contention risk.
	ConflictSeverityWarning ConflictSeverity = "warning"
	// ConflictSeverityCritical indicates direct overlap on a branch, worktree, or exclusive resource lock.
	ConflictSeverityCritical ConflictSeverity = "critical"
)

// QueueRuleStatus tracks the atomic lifecycle state of a queue-after rule.
type QueueRuleStatus string

const (
	// QueueRuleStatusQueued means the rule is armed and waiting for waitForNodeId to complete.
	QueueRuleStatusQueued QueueRuleStatus = "queued"
	// QueueRuleStatusReady means waitForNodeId completed and wake dispatch is pending.
	QueueRuleStatusReady QueueRuleStatus = "ready"
	// QueueRuleStatusDispatched means the wake callback was triggered exactly once.
	QueueRuleStatusDispatched QueueRuleStatus = "dispatched"
	// QueueRuleStatusCancelled means the rule was explicitly cancelled and will never fire.
	QueueRuleStatusCancelled QueueRuleStatus = "cancelled"
)

// ViewMode names the persisted canvas presentation layout preference.
type ViewMode string

const (
	// ViewModeTopology displays the freeform 2D node-and-edge topology graph.
	ViewModeTopology ViewMode = "topology"
	// ViewModeLanes arranges nodes by operational lane.
	ViewModeLanes ViewMode = "lanes"
	// ViewModeCompact renders condensed node cards.
	ViewModeCompact ViewMode = "compact"
	// ViewModeFocus highlights active, blocked, and conflicting paths.
	ViewModeFocus ViewMode = "focus"
)

// Hard safety limits protecting local storage and HTTP decoding from abuse.
const (
	MaxLayoutBodyBytes            = 512 * 1024 // 512 KiB
	MaxLayoutNodes                = 2000
	MaxLayoutGroups               = 200
	MaxGroupNodeIDs               = 500
	MaxQueueRulesPerTenant        = 1000
	MaxTerminalQueueRulesRetained = 200
	DefaultWakeClaimTTL           = 2 * time.Minute
	MaxNodeIDLength               = 200
	MaxOperationIDLength          = 128
	MaxNoteRunes                  = 500
	MaxTitleRunes                 = 200
	MaxSummaryRunes               = 240
	MaxLabelRunes                 = 160
	MaxResourceKeyRunes           = 240
	MinCoord                      = -1_000_000.0
	MaxCoord                      = 1_000_000.0
	MinNodeSize                   = 40.0
	MaxNodeSize                   = 10_000.0
	MinGroupSize                  = 80.0
	MaxGroupSize                  = 20_000.0
	MinZoom                       = 0.05
	MaxZoom                       = 8.0
)

// Domain sentinel errors mapped to stable HTTP error envelopes by internal/app.
var (
	ErrInvalidInput          = errors.New("invalid ops canvas input")
	ErrSelfDependency        = errors.New("a node cannot be queued after itself")
	ErrDependencyCycle       = errors.New("queue-after rule would create a dependency cycle")
	ErrDuplicateQueueRule    = errors.New("an active queue-after rule already exists for this node pair")
	ErrIdempotencyConflict   = errors.New("operationId was already used with different queue-after arguments")
	ErrNodeNotFound          = errors.New("referenced ops canvas node was not found in this tenant")
	ErrRuleNotFound          = errors.New("queue-after rule not found")
	ErrRuleAlreadyDispatched = errors.New("queue-after rule has already dispatched and cannot be cancelled")
	ErrQueueLimitExceeded    = errors.New("tenant active queue-after rule limit exceeded")
	ErrWakeUnauthorized      = errors.New("wake target room is not authorized for this actor")
	ErrWakeTargetUnavailable = errors.New("wake target has no reachable authorized room")
	ErrPayloadTooLarge       = errors.New("ops canvas payload exceeds maximum allowed size")
	ErrLayoutLimitExceeded   = errors.New("ops canvas layout exceeds configured node or group limits")
	ErrUnavailable           = errors.New("ops canvas service unavailable")
)

// CycleError carries the concrete cycle path detected when rejecting a cyclic queue-after rule.
type CycleError struct {
	Path []string
}

// Error formats the cycle path for diagnostics and client display.
func (e *CycleError) Error() string {
	if e == nil || len(e.Path) == 0 {
		return ErrDependencyCycle.Error()
	}
	return fmt.Sprintf("%s: %s", ErrDependencyCycle.Error(), strings.Join(e.Path, " -> "))
}

// Unwrap allows callers to match CycleError against ErrDependencyCycle.
func (e *CycleError) Unwrap() error {
	return ErrDependencyCycle
}

// Scope identifies the authenticated Human caller and Tenant boundary.
type Scope struct {
	AccountID    string
	TenantID     string
	HumanActorID string
}

// Trigger describes an observable automation or handoff trigger link on a node.
type Trigger struct {
	Source         string `json:"source"`
	TargetRoomID   string `json:"targetRoomId,omitempty"`
	TargetAgentID  string `json:"targetAgentId,omitempty"`
	DeliveryTarget string `json:"deliveryTarget,omitempty"`
}

// Node represents one entity projected onto the Agent Operations Canvas.
type Node struct {
	ID           string     `json:"id"`
	Kind         NodeKind   `json:"kind"`
	Title        string     `json:"title"`
	Status       NodeStatus `json:"status"`
	Summary      string     `json:"summary"`
	RoomID       string     `json:"roomId,omitempty"`
	TaskID       string     `json:"taskId,omitempty"`
	ApprovalID   string     `json:"approvalId,omitempty"`
	AgentID      string     `json:"agentId,omitempty"`
	ParentRoomID string     `json:"parentRoomId,omitempty"`
	RunID        string     `json:"runId,omitempty"`
	AutomationID string     `json:"automationId,omitempty"`
	BlockedBy    []string   `json:"blockedBy"`
	Triggers     []Trigger  `json:"triggers"`
	UpdatedAt    time.Time  `json:"updatedAt"`
}

// Edge represents a directed relationship connecting two topology nodes.
type Edge struct {
	ID         string   `json:"id"`
	FromNodeID string   `json:"fromNodeId"`
	ToNodeID   string   `json:"toNodeId"`
	Kind       EdgeKind `json:"kind"`
	Label      string   `json:"label,omitempty"`
}

// Conflict describes a real observable resource overlap between two active nodes.
type Conflict struct {
	ConflictID  string             `json:"conflictId"`
	NodeA       string             `json:"nodeA"`
	NodeB       string             `json:"nodeB"`
	ReasonKind  ConflictReasonKind `json:"reasonKind"`
	ResourceKey string             `json:"resourceKey"`
	Severity    ConflictSeverity   `json:"severity"`
}

// QueueRule persists an idempotent A -> B queue-after orchestration rule scoped
// to its creating account inside a tenant. Internal ownership and cross-process
// wake claim fields are persisted by sidecarStore and never exposed on wire JSON.
type QueueRule struct {
	RuleID         string          `json:"ruleId"`
	TenantID       string          `json:"-"`
	AccountID      string          `json:"-"`
	HumanActorID   string          `json:"-"`
	OperationID    string          `json:"operationId"`
	WaitForNodeID  string          `json:"waitForNodeId"`
	QueuedNodeID   string          `json:"queuedNodeId"`
	Status         QueueRuleStatus `json:"status"`
	Note           string          `json:"note,omitempty"`
	CreatedAt      time.Time       `json:"createdAt"`
	UpdatedAt      time.Time       `json:"updatedAt"`
	TriggeredAt    *time.Time      `json:"triggeredAt,omitempty"`
	CancelledAt    *time.Time      `json:"cancelledAt,omitempty"`
	ClaimToken     string          `json:"-"`
	ClaimOwner     string          `json:"-"`
	ClaimExpiresAt *time.Time      `json:"-"`
}

// NodeGeometry stores a persisted 2D bounding box for a single canvas node.
type NodeGeometry struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

// GroupGeometry stores a persisted 2D group frame on the canvas.
type GroupGeometry struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	X       float64  `json:"x"`
	Y       float64  `json:"y"`
	Width   float64  `json:"width"`
	Height  float64  `json:"height"`
	Color   string   `json:"color,omitempty"`
	NodeIDs []string `json:"nodeIds,omitempty"`
}

// Viewport stores the persisted canvas camera position and zoom factor.
type Viewport struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

// Layout stores the tenant-and-account isolated persisted canvas geometry.
type Layout struct {
	Version   int                     `json:"version"`
	ViewMode  ViewMode                `json:"viewMode"`
	Nodes     map[string]NodeGeometry `json:"nodes"`
	Groups    []GroupGeometry         `json:"groups"`
	Viewport  *Viewport               `json:"viewport,omitempty"`
	UpdatedAt time.Time               `json:"updatedAt"`
}

// Snapshot is the complete unified topology payload returned to canvas clients.
type Snapshot struct {
	GeneratedAt  time.Time     `json:"generatedAt"`
	Revision     string        `json:"revision"`
	Nodes        []Node        `json:"nodes"`
	Edges        []Edge        `json:"edges"`
	Conflicts    []Conflict    `json:"conflicts"`
	QueueRules   []QueueRule   `json:"queueRules"`
	HandoffWires []HandoffWire `json:"handoffWires"`
	Zones        []ProjectZone `json:"zones"`
	Layout       Layout        `json:"layout"`
}

// CreateQueueAfterInput is the validated domain request to create a queue-after rule.
type CreateQueueAfterInput struct {
	OperationID   string
	WaitForNodeID string
	QueuedNodeID  string
	Note          string
}

// QueueAfterResult reports the created or replayed rule.
type QueueAfterResult struct {
	Rule             QueueRule
	IdempotentReplay bool
}

// WakeEvent is emitted when a queue-after predecessor transitions to done.
type WakeEvent struct {
	TenantID      string
	AccountID     string
	HumanActorID  string
	RuleID        string
	OperationID   string
	WaitForNodeID string
	QueuedNodeID  string
	Note          string
	TriggeredAt   time.Time
}

// WakeCallback delivers a downstream wake when a queued node becomes ready.
// Returning a non-nil error leaves the rule in QueueRuleStatusReady instead of
// consuming it as dispatched, enabling observable failure handling and retries.
type WakeCallback func(ctx context.Context, event WakeEvent) error

// EventPublisher broadcasts lightweight ops-canvas invalidation hints over realtime.
type EventPublisher func(ctx context.Context, tenantID string)

// OccupancySignal records real observable workspace, worktree, branch, or lock
// usage for a single node so Conflict Radar never invents synthetic conflicts.
type OccupancySignal struct {
	NodeID           string
	NodeKind         NodeKind
	Active           bool
	RunID            string
	TaskID           string
	AgentID          string
	RoomID           string
	ComputerID       string
	WorkspaceGrantID string
	WorkspacePath    string
	WorktreeIsolated bool
	WorktreeRef      string
	BranchRef        string
	ResourceLocks    []string
}

// RoomRecord holds authorized Room or Side Chat state loaded for topology projection.
type RoomRecord struct {
	ID                 string
	Name               string
	SideChatOfRoomID   string
	SideChatKind       string
	DirectAgentActorID string
	BoundWorkItemID    string
	Archived           bool
	ActiveRunCount     int
	FailedRunCount     int
	ActiveRunID        string
	ActiveRunTitle     string
	PendingApprovalIDs []string
	UpdatedAt          time.Time
}

// AgentRecord holds authorized Agent registration and runtime placement metadata.
type AgentRecord struct {
	ActorID          string
	DisplayName      string
	AgentType        string
	Description      string
	ComputerID       string
	ComputerName     string
	ComputerOnline   bool
	WorkspaceGrantID string
	WorkspacePath    string
	WorkspaceLabel   string
	LocalRuntimeType string
	RuntimeModel     string
	ActiveRunID      string
	ActiveRunRoomID  string
	ActiveRunTaskID  string
	ActiveRunStatus  string
	ActiveRunTitle   string
	LastError        string
	UpdatedAt        time.Time
}

// TaskRecord holds authorized Work Item / Task state and real occupancy metadata.
type TaskRecord struct {
	ID                  string
	Number              int64
	Title               string
	State               string // open, in_progress, waiting, resolved
	Resolution          string
	WaitReason          string
	OriginRoomID        string
	WorkRoomID          string
	AssigneeActorIDs    []string
	ExecutionStatus     string
	ExecutionReasonCode string
	ActiveRunID         string
	ActiveRunAgentID    string
	ActiveRunStatus     string
	WorktreeEnabled     bool
	WorktreeRef         string
	BranchRef           string
	ResourceLocks       []string
	PendingApprovalIDs  []string
	UpdatedAt           time.Time
}

// ApprovalRecord holds an authorized open human decision blocking execution.
type ApprovalRecord struct {
	DecisionID   string
	DecisionKind string
	Title        string
	Summary      string
	RoomID       string
	TaskID       string
	AgentID      string
	CreatedAt    time.Time
}

// AutomationRecord holds an authorized Room Routine and its latest execution run.
type AutomationRecord struct {
	ID               string
	Name             string
	RoomID           string
	OwnerAccountID   string
	Enabled          bool
	CadenceKind      string
	WaitEventSource  string
	MentionAgentID   string
	TemplateAgentID  string
	WorkItemID       string
	ResultsToMode    string
	ResultsToTarget  string
	LatestRunStatus  string
	LatestRunSummary string
	LatestRunError   string
	UpdatedAt        time.Time
}

// TerminalAlertRecord holds a real herdr-core terminal alert for occupancy & needs-you projection.
type TerminalAlertRecord struct {
	ID          string
	ComputerID  string
	Address     string
	Cwd         string
	Title       string
	RoomID      string
	WorkItemID  string
	BlockReason string
	UpdatedAt   time.Time
}

// RawState aggregates all authorized real state sources for one tenant snapshot.
type RawState struct {
	Rooms       []RoomRecord
	Agents      []AgentRecord
	Tasks       []TaskRecord
	Approvals   []ApprovalRecord
	Automations []AutomationRecord
	Terminals   []TerminalAlertRecord
	// ExtraOccupancy allows callers or tests to supply additional real
	// occupancy signals (such as daemon-reported workspace locks).
	ExtraOccupancy []OccupancySignal
}

// Reader loads authorized tenant state from PostgreSQL (or a test double).
type Reader interface {
	LoadRawState(ctx context.Context, scope Scope, now time.Time) (RawState, error)
	// NodeSucceeded reports whether a canonical nodeID inside tenantID is
	// currently in terminal succeeded ("done") state for event-driven queue-after wakes.
	NodeSucceeded(ctx context.Context, tenantID, nodeID string) (bool, error)
}

// Canonical node ID constructors keep IDs deterministic across API, DAG, layout, and .canvas export.

// RoomNodeID formats the canonical node ID for a Room.
func RoomNodeID(roomID string) string { return "room:" + strings.TrimSpace(roomID) }

// SideChatNodeID formats the canonical node ID for a Side Chat.
func SideChatNodeID(roomID string) string { return "side_chat:" + strings.TrimSpace(roomID) }

// AgentNodeID formats the canonical node ID for an Agent.
func AgentNodeID(actorID string) string { return "agent:" + strings.TrimSpace(actorID) }

// TaskNodeID formats the canonical node ID for a Task / Work Item.
func TaskNodeID(taskID string) string { return "task:" + strings.TrimSpace(taskID) }

// AutomationNodeID formats the canonical node ID for a Routine / Automation.
func AutomationNodeID(routineID string) string { return "automation:" + strings.TrimSpace(routineID) }

// ApprovalNodeID formats the canonical node ID for an Approval Decision.
func ApprovalNodeID(decisionID string) string { return "approval:" + strings.TrimSpace(decisionID) }

// ValidViewMode reports whether mode is a recognized canvas view mode.
func ValidViewMode(mode ViewMode) bool {
	switch mode {
	case ViewModeTopology, ViewModeLanes, ViewModeCompact, ViewModeFocus:
		return true
	default:
		return false
	}
}

// IsCompletableWaitNodeKind reports whether a node of kind can enter terminal
// done state and therefore act as waitForNodeId in a queue-after rule.
func IsCompletableWaitNodeKind(kind NodeKind) bool {
	switch kind {
	case NodeKindTask, NodeKindAgent, NodeKindAutomation:
		return true
	default:
		return false
	}
}
