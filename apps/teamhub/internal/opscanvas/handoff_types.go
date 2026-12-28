package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// HandoffEndpointKind identifies the entity class of a handoff wire endpoint.
type HandoffEndpointKind string

const (
	// HandoffEndpointKindRoom identifies a collaboration Room or Side Chat endpoint.
	HandoffEndpointKindRoom HandoffEndpointKind = "room"
	// HandoffEndpointKindAgent identifies an Agent endpoint.
	HandoffEndpointKindAgent HandoffEndpointKind = "agent"
	// HandoffEndpointKindTask identifies a Work Item / Task source endpoint.
	HandoffEndpointKindTask HandoffEndpointKind = "task"
)

// HandoffTrigger identifies the lifecycle event that evaluates a live handoff wire.
type HandoffTrigger string

const (
	// HandoffTriggerOnComplete fires when the source entity completes execution.
	HandoffTriggerOnComplete HandoffTrigger = "on_complete"
	// HandoffTriggerOnApproval fires when an owner approves a decision for the source entity.
	HandoffTriggerOnApproval HandoffTrigger = "on_approval"
)

// HandoffRunStatus tracks the lifecycle state of a single handoff wire dispatch attempt.
type HandoffRunStatus string

const (
	// HandoffRunStatusQueued means the run is accepted and queued for evaluation or dispatch.
	HandoffRunStatusQueued HandoffRunStatus = "queued"
	// HandoffRunStatusAwaitingApproval means execution is suspended pending explicit owner approval (Needs You).
	HandoffRunStatusAwaitingApproval HandoffRunStatus = "awaiting_approval"
	// HandoffRunStatusAwaitingReview means a you_review step completed and paused pending owner approve or send-back.
	HandoffRunStatusAwaitingReview HandoffRunStatus = "awaiting_review"
	// HandoffRunStatusNeedsYouEscalated means send-back hit send_back_limit and tripped the circuit breaker into a terminal needs_you pause state.
	HandoffRunStatusNeedsYouEscalated HandoffRunStatus = "needs_you_escalated"
	// HandoffRunStatusDispatched means the downstream handoff message was delivered exactly once.
	HandoffRunStatusDispatched HandoffRunStatus = "dispatched"
	// HandoffRunStatusCancelled means the run was cancelled by Cut-to-Cancel or owner rejection.
	HandoffRunStatusCancelled HandoffRunStatus = "cancelled"
	// HandoffRunStatusBlockedMaxHops means runtime execution halted because the hop cap (<= 5) was exceeded.
	HandoffRunStatusBlockedMaxHops HandoffRunStatus = "blocked_max_hops"
	// HandoffRunStatusBlockedCycle means runtime lineage detected a revisit cycle and halted execution.
	HandoffRunStatusBlockedCycle HandoffRunStatus = "blocked_cycle"
	// HandoffRunStatusFailed means live authorization or delivery failed without silently succeeding.
	HandoffRunStatusFailed HandoffRunStatus = "failed"
)

// Hard safety caps for live handoff wires and their persisted audit history.
const (
	MinHandoffHops                 = 1
	MaxHandoffHops                 = 5
	DefaultHandoffHops             = 5
	MinSendBackLimit               = 1
	MaxSendBackLimit               = 5
	DefaultSendBackLimit           = 3
	MaxSendBackFeedbackRunes       = 2000
	MaxHandoffPromptRunes          = 2000
	MaxHandoffWiresPerTenant       = 500
	MaxTerminalHandoffRunsRetained = 200
	MaxDeletedWireTombstones       = 200
	MaxDispatchedHandoffMessages   = 1000
	MaxActiveLineagePerNode        = 32
	MaxActiveLineageEntries        = 1000
	MaxHandoffEndpointIDLength     = 128
	MaxHandoffReasonRunes          = 240
	DefaultHandoffLineageTTL       = 24 * time.Hour
)

// Handoff wire sentinel errors mapped to stable TeamHub HTTP error codes by internal/app.
var (
	ErrWireCycle                   = errors.New("handoff wire would create a directed cycle")
	ErrWireNotFound                = errors.New("handoff wire not found")
	ErrDuplicateHandoffWire        = errors.New("an identical handoff wire already exists for this source, target, and trigger")
	ErrWireLimitExceeded           = errors.New("tenant handoff wire limit exceeded")
	ErrWireDisabled                = errors.New("handoff wire is disabled")
	ErrWireCut                     = errors.New("handoff wire was cut or cancelled")
	ErrHandoffRunNotFound          = errors.New("handoff run not found")
	ErrHandoffRunNotAwaitingReview = errors.New("handoff run is not awaiting owner approval")
	ErrHandoffRunNotReviewGate     = errors.New("handoff run is not paused at a you_review gate")
	ErrHandoffRunAlreadyDispatched = errors.New("handoff run has already dispatched")
	ErrHandoffRunInFlight          = errors.New("handoff run delivery is currently in flight")
	ErrMaxHopsExceeded             = errors.New("handoff execution exceeded maximum allowed hop count")
	ErrSendBackLimitReached        = errors.New("handoff send-back limit reached; circuit breaker tripped to needs_you")
)

// SendBackCircuitBreakerError carries structured circuit-breaker telemetry when
// a review gate hits send_back_limit and transitions into needs_you_escalated.
type SendBackCircuitBreakerError struct {
	WireID        string
	OperationID   string
	SendBackCount int
	SendBackLimit int
	Status        HandoffRunStatus
}

// Error formats the circuit-breaker escalation message for diagnostics and API responses.
func (e *SendBackCircuitBreakerError) Error() string {
	if e == nil {
		return ErrSendBackLimitReached.Error()
	}
	return fmt.Sprintf(
		"send-back limit reached (%d/%d) on run %s; circuit breaker tripped and escalated to needs_you",
		e.SendBackCount,
		e.SendBackLimit,
		e.OperationID,
	)
}

// Unwrap allows callers to match SendBackCircuitBreakerError against ErrSendBackLimitReached.
func (e *SendBackCircuitBreakerError) Unwrap() error {
	return ErrSendBackLimitReached
}

// WireCycleError carries the directed cycle path rejected when creating or enabling a wire.
type WireCycleError struct {
	SelfLoop bool
	Path     []string
}

// Error formats the cycle path for diagnostics and API error messages.
func (e *WireCycleError) Error() string {
	if e == nil || len(e.Path) == 0 {
		return ErrWireCycle.Error()
	}
	if e.SelfLoop {
		return fmt.Sprintf("handoff wire self-loop rejected: %s", strings.Join(e.Path, " -> "))
	}
	return fmt.Sprintf("%s: %s", ErrWireCycle.Error(), strings.Join(e.Path, " -> "))
}

// Unwrap allows callers to match WireCycleError against ErrWireCycle.
func (e *WireCycleError) Unwrap() error {
	return ErrWireCycle
}

// HandoffEndpoint identifies one directed wire source or target entity.
type HandoffEndpoint struct {
	Kind HandoffEndpointKind `json:"kind"`
	ID   string              `json:"id"`
}

// Normalize trims endpoint fields without mutating the receiver.
func (e HandoffEndpoint) Normalize() HandoffEndpoint {
	return HandoffEndpoint{
		Kind: HandoffEndpointKind(strings.TrimSpace(string(e.Kind))),
		ID:   strings.TrimSpace(e.ID),
	}
}

// CanonicalNodeID returns the deterministic graph node identifier "<kind>:<id>".
func (e HandoffEndpoint) CanonicalNodeID() string {
	n := e.Normalize()
	if n.Kind == "" || n.ID == "" {
		return ""
	}
	return string(n.Kind) + ":" + n.ID
}

// ValidSource reports whether e is a valid handoff source endpoint (room, agent, or task).
func (e HandoffEndpoint) ValidSource() bool {
	n := e.Normalize()
	switch n.Kind {
	case HandoffEndpointKindRoom, HandoffEndpointKindAgent, HandoffEndpointKindTask:
		return validEndpointRawID(n.ID)
	default:
		return false
	}
}

// ValidTarget reports whether e is a valid handoff target endpoint (room or agent).
func (e HandoffEndpoint) ValidTarget() bool {
	n := e.Normalize()
	switch n.Kind {
	case HandoffEndpointKindRoom, HandoffEndpointKindAgent:
		return validEndpointRawID(n.ID)
	default:
		return false
	}
}

// ValidHandoffTrigger reports whether trigger is a supported handoff trigger enum.
func ValidHandoffTrigger(trigger HandoffTrigger) bool {
	switch trigger {
	case HandoffTriggerOnComplete, HandoffTriggerOnApproval:
		return true
	default:
		return false
	}
}

func validEndpointRawID(id string) bool {
	if !validOpaqueID(id, MaxHandoffEndpointIDLength) {
		return false
	}
	// Reject already-prefixed canonical IDs or whitespace in raw entity IDs.
	if strings.ContainsAny(id, " \t:") {
		return false
	}
	return true
}

// HandoffSendBackRecord captures one durable owner send-back revision request
// recorded against a you_review handoff run.
type HandoffSendBackRecord struct {
	SendBackOperationID string    `json:"sendBackOperationId,omitempty"`
	Attempt             int       `json:"attempt"`
	Feedback            string    `json:"feedback"`
	Reason              string    `json:"reason,omitempty"`
	SentAt              time.Time `json:"sentAt"`
}

// HandoffRunReceipt summarizes the latest or pending execution state of a wire run.
type HandoffRunReceipt struct {
	OperationID           string                  `json:"operationId"`
	Status                HandoffRunStatus        `json:"status"`
	HopCount              int                     `json:"hopCount"`
	ChainID               string                  `json:"chainId,omitempty"`
	ReasonCode            string                  `json:"reasonCode,omitempty"`
	Message               string                  `json:"message,omitempty"`
	UpdatedAt             time.Time               `json:"updatedAt"`
	ApprovalRequestID     string                  `json:"approvalRequestId,omitempty"`
	SendBackCount         int                     `json:"sendBackCount,omitempty"`
	SendBackLimit         int                     `json:"sendBackLimit,omitempty"`
	CircuitBreakerTripped bool                    `json:"circuitBreakerTripped,omitempty"`
	LastSendBackFeedback  string                  `json:"lastSendBackFeedback,omitempty"`
	LastSendBackReason    string                  `json:"lastSendBackReason,omitempty"`
	SendBackHistory       []HandoffSendBackRecord `json:"sendBackHistory,omitempty"`
}

// HandoffLineage carries immutable multi-hop execution metadata across hops.
type HandoffLineage struct {
	ChainID        string   `json:"chainId"`
	HopCount       int      `json:"hopCount"`
	VisitedNodeIDs []string `json:"visitedNodeIds"`
}

// HandoffWire defines an owner-scoped directed live handoff rule on the Ops Canvas.
type HandoffWire struct {
	WireID                string              `json:"wireId"`
	TenantID              string              `json:"-"`
	AccountID             string              `json:"-"`
	HumanActorID          string              `json:"-"`
	OperationID           string              `json:"operationId,omitempty"`
	Source                HandoffEndpoint     `json:"source"`
	Target                HandoffEndpoint     `json:"target"`
	Trigger               HandoffTrigger      `json:"trigger"`
	HandoffPromptTemplate string              `json:"handoffPromptTemplate"`
	RequireOwnerApproval  bool                `json:"requireOwnerApproval"`
	YouReview             bool                `json:"youReview"`
	SendBackLimit         int                 `json:"sendBackLimit"`
	WorkflowTemplateID    string              `json:"workflowTemplateId,omitempty"`
	SourceStepID          string              `json:"sourceStepId,omitempty"`
	TargetStepID          string              `json:"targetStepId,omitempty"`
	HandIn                string              `json:"handIn,omitempty"`
	Enabled               bool                `json:"enabled"`
	MaxHops               int                 `json:"maxHops"`
	LastRunReceipt        *HandoffRunReceipt  `json:"lastRunReceipt"`
	PendingRuns           []HandoffRunReceipt `json:"pendingRuns"`
	CreatedAt             time.Time           `json:"createdAt"`
	UpdatedAt             time.Time           `json:"updatedAt"`
}

// CreateHandoffWireInput is the validated domain request to create a live handoff wire.
type CreateHandoffWireInput struct {
	OperationID           string
	Source                HandoffEndpoint
	Target                HandoffEndpoint
	Trigger               HandoffTrigger
	HandoffPromptTemplate string
	RequireOwnerApproval  *bool
	YouReview             *bool
	SendBackLimit         *int
	WorkflowTemplateID    string
	SourceStepID          string
	TargetStepID          string
	HandIn                string
	Enabled               *bool
	MaxHops               *int
}

// HandoffWireCreateResult reports a newly created or idempotently replayed wire.
type HandoffWireCreateResult struct {
	Wire             HandoffWire
	IdempotentReplay bool
}

// UpdateHandoffWireInput holds partial PATCH mutations for an existing handoff wire.
type UpdateHandoffWireInput struct {
	Source                *HandoffEndpoint
	Target                *HandoffEndpoint
	Trigger               *HandoffTrigger
	HandoffPromptTemplate *string
	RequireOwnerApproval  *bool
	YouReview             *bool
	SendBackLimit         *int
	Enabled               *bool
	MaxHops               *int
}

// HandoffWireUpdateResult reports an updated wire and honest Cut-to-Cancel counts.
type HandoffWireUpdateResult struct {
	Wire                            HandoffWire
	CancelledPendingCount           int
	UntouchedRunningDownstreamCount int
}

// DeleteHandoffWireResult reports a Cut-to-Cancel deletion and untouched running counts.
type DeleteHandoffWireResult struct {
	WireID                          string
	Deleted                         bool
	CancelledPendingCount           int
	UntouchedRunningDownstreamCount int
	LastRunReceipt                  *HandoffRunReceipt
}

// HandoffWireDecisionResult reports the outcome of approving or rejecting a pending run.
type HandoffWireDecisionResult struct {
	Wire             HandoffWire
	Receipt          HandoffRunReceipt
	IdempotentReplay bool
}

// SendBackHandoffInput carries owner revision feedback for a you_review gate.
type SendBackHandoffInput struct {
	OperationID         string
	SendBackOperationID string
	Feedback            string
	Reason              string
}

// HandoffSendBackResult reports the durable send-back outcome and remaining budget.
type HandoffSendBackResult struct {
	Wire                  HandoffWire
	Receipt               HandoffRunReceipt
	SendBackCount         int
	SendBackLimit         int
	RemainingSendBacks    int
	CircuitBreakerTripped bool
	IdempotentReplay      bool
}

// HandoffTriggerEvent represents a source lifecycle completion or approval event.
type HandoffTriggerEvent struct {
	TenantID             string
	Source               HandoffEndpoint
	SourceAliases        []string
	Trigger              HandoffTrigger
	SourceEventID        string
	OperationID          string
	Lineage              *HandoffLineage
	SourceMessageIDs     []string
	StrictMessageLineage bool
	SourceSummary        string
}

// HandoffDispatchReceipt reports the persisted wake message ID alongside the
// concrete room and agent actors that received an authorized handoff wake so
// lineage propagation uses trusted structural messageId bindings rather than
// parsing untrusted message prose.
type HandoffDispatchReceipt struct {
	MessageID         string
	TargetRoomID      string
	TargetAgentID     string
	AlreadyDispatched bool
	DispatchedAt      time.Time
}

// HandoffDispatchEvent carries an authorized handoff payload ready for downstream delivery.
type HandoffDispatchEvent struct {
	TenantID        string
	AccountID       string
	HumanActorID    string
	WireID          string
	OperationID     string
	Source          HandoffEndpoint
	Target          HandoffEndpoint
	Trigger         HandoffTrigger
	Prompt          string
	ChainID         string
	HopCount        int
	MaxHops         int
	VisitedNodeIDs  []string
	IsSendBack      bool
	SendBackAttempt int
	SendBackLimit   int
	SendBackReason  string
	TriggeredAt     time.Time
}

// HandoffDispatchCallback delivers an authorized handoff message to its target room or agent
// and returns the concrete execution room/agent identifiers that received it.
type HandoffDispatchCallback func(ctx context.Context, event HandoffDispatchEvent) (HandoffDispatchReceipt, error)

// HandoffRiskRequest describes a candidate handoff execution evaluated before dispatch.
type HandoffRiskRequest struct {
	TenantID     string
	AccountID    string
	HumanActorID string
	Wire         HandoffWire
	OperationID  string
	ChainID      string
	HopCount     int
}

// HandoffRiskDecision records whether owner approval is mandatory before dispatching.
type HandoffRiskDecision struct {
	RequiresOwnerApproval bool
	ReasonCode            string
	Flags                 []string
	Explanation           string
}

// HandoffRiskAssessor inspects real external channel bindings, trust boundaries,
// and permission policies before a handoff wire is permitted to auto-dispatch.
type HandoffRiskAssessor interface {
	AssessHandoffRisk(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error)
}

// EnterpriseAutoReviewLockChecker reports whether organization Enterprise Policy
// Lock forces Ask-First approval or disables graduated autonomy for a category.
// Returning a non-nil error forces handoff risk evaluation to fail closed.
type EnterpriseAutoReviewLockChecker func(ctx context.Context, tenantID, actionCategory string) (locked bool, disableGraduatedAutonomy bool, err error)

// SettledAgentRun describes the latest terminal run observed for an Agent,
// including all structured source_message_id values linked to that run via
// agent_runtime_inputs / agent_local_run_inputs.
type SettledAgentRun struct {
	RunID              string
	RoomID             string
	TaskID             string
	Status             string
	AgentHasActiveRuns bool
	RoomHasActiveRuns  bool
	SourceMessageIDs   []string
	InputsObserved     bool
}

// RunCompletionInspector is an optional Reader extension that returns the latest
// settled local run for an agent so on_complete handoff wires derive idempotent
// event IDs from real run IDs without polling.
type RunCompletionInspector interface {
	LatestSettledAgentRun(ctx context.Context, tenantID, agentActorID string) (SettledAgentRun, error)
}

// LiveTargetRunCounter is an optional Reader extension that returns the current
// count of actively running local executions on a handoff target room or agent
// so Cut-to-Cancel can refresh live downstream counts after acquiring the wire lock.
type LiveTargetRunCounter interface {
	CountLiveRunningOnTarget(ctx context.Context, tenantID string, target HandoffEndpoint) (int, error)
}

// EndpointAuthorizer is an optional Reader extension that verifies live tenant,
// account, and actor authorization for specific handoff endpoints by ID directly
// against the authoritative store without display-window recency cutoffs or
// snapshot LIMIT truncation.
type EndpointAuthorizer interface {
	AuthorizeHandoffEndpoints(ctx context.Context, scope Scope, endpoints []HandoffEndpoint) (map[string]bool, error)
}
