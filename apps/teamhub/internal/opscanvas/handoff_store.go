package opscanvas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"
)

type persistedHandoffZoneBinding struct {
	ZoneID     string   `json:"zone_id"`
	RoomIDs    []string `json:"room_ids,omitempty"`
	AgentIDs   []string `json:"agent_ids,omitempty"`
	PauseEpoch uint64   `json:"pause_epoch,omitempty"`
}

type persistedHandoffRun struct {
	OperationID                  string                        `json:"operationId"`
	SourceEventID                string                        `json:"sourceEventId,omitempty"`
	Status                       HandoffRunStatus              `json:"status"`
	ChainID                      string                        `json:"chainId"`
	HopCount                     int                           `json:"hopCount"`
	VisitedNodeIDs               []string                      `json:"visitedNodeIds,omitempty"`
	ZoneAttributionRecorded      bool                          `json:"zone_attribution_recorded,omitempty"`
	ZoneBindings                 []persistedHandoffZoneBinding `json:"zone_bindings,omitempty"`
	ApprovalRequestID            string                        `json:"approvalRequestId,omitempty"`
	ReasonCode                   string                        `json:"reasonCode,omitempty"`
	Message                      string                        `json:"message,omitempty"`
	RiskFlags                    []string                      `json:"riskFlags,omitempty"`
	WireConfigRevision           uint64                        `json:"wireConfigRevision,omitempty"`
	SnapshotSource               HandoffEndpoint               `json:"snapshotSource,omitempty"`
	SnapshotTarget               HandoffEndpoint               `json:"snapshotTarget,omitempty"`
	SnapshotTrigger              HandoffTrigger                `json:"snapshotTrigger,omitempty"`
	SnapshotDigest               string                        `json:"snapshotDigest,omitempty"`
	PromptRendered               string                        `json:"promptRendered,omitempty"`
	SendBackCount                int                           `json:"sendBackCount,omitempty"`
	SendBackLimit                int                           `json:"sendBackLimit,omitempty"`
	CircuitBreakerTripped        bool                          `json:"circuitBreakerTripped,omitempty"`
	SendBackHistory              []HandoffSendBackRecord       `json:"sendBackHistory,omitempty"`
	CreatedAt                    time.Time                     `json:"createdAt"`
	UpdatedAt                    time.Time                     `json:"updatedAt"`
	DispatchedAt                 *time.Time                    `json:"dispatchedAt,omitempty"`
	CancelledAt                  *time.Time                    `json:"cancelledAt,omitempty"`
	ClaimToken                   string                        `json:"claimToken,omitempty"`
	ClaimOwner                   string                        `json:"claimOwner,omitempty"`
	ClaimExpiresAt               *time.Time                    `json:"claimExpiresAt,omitempty"`
	QueuedAttemptID              string                        `json:"queued_attempt_id,omitempty"`
	QueuedLeaseExpiresAt         *time.Time                    `json:"queued_lease_expires_at,omitempty"`
	QueuedConsumedActiveLineage  []persistedActiveLineage      `json:"queued_consumed_active_lineage,omitempty"`
	QueuedConsumedDispatchedMsgs []persistedDispatchedMessage  `json:"queued_consumed_dispatched_msgs,omitempty"`
}

type persistedHandoffWire struct {
	WireID                string                `json:"wireId"`
	AccountID             string                `json:"accountId"`
	HumanActorID          string                `json:"humanActorId"`
	OperationID           string                `json:"operationId,omitempty"`
	ConfigRevision        uint64                `json:"configRevision,omitempty"`
	Source                HandoffEndpoint       `json:"source"`
	Target                HandoffEndpoint       `json:"target"`
	Trigger               HandoffTrigger        `json:"trigger"`
	HandoffPromptTemplate string                `json:"handoffPromptTemplate"`
	RequireOwnerApproval  bool                  `json:"requireOwnerApproval"`
	YouReview             bool                  `json:"youReview,omitempty"`
	SendBackLimit         int                   `json:"sendBackLimit,omitempty"`
	WorkflowTemplateID    string                `json:"workflowTemplateId,omitempty"`
	SourceStepID          string                `json:"sourceStepId,omitempty"`
	TargetStepID          string                `json:"targetStepId,omitempty"`
	HandIn                string                `json:"handIn,omitempty"`
	Enabled               bool                  `json:"enabled"`
	MaxHops               int                   `json:"maxHops"`
	LastRunReceipt        *HandoffRunReceipt    `json:"lastRunReceipt,omitempty"`
	Runs                  []persistedHandoffRun `json:"runs,omitempty"`
	CreatedAt             time.Time             `json:"createdAt"`
	UpdatedAt             time.Time             `json:"updatedAt"`
}

type persistedActiveLineage struct {
	AccountID      string    `json:"accountId"`
	NodeKey        string    `json:"nodeKey"`
	ChainID        string    `json:"chainId"`
	HopCount       int       `json:"hopCount"`
	VisitedNodeIDs []string  `json:"visitedNodeIds"`
	SourceWireID   string    `json:"sourceWireId,omitempty"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

// persistedDispatchedMessage binds the exact persisted TeamHub message ID
// emitted by WakeDispatcher.DispatchHandoff to its authoritative handoff
// lineage, eliminating any prose-based lineage parsing from message bodies.
type persistedDispatchedMessage struct {
	AccountID      string    `json:"accountId"`
	MessageID      string    `json:"messageId"`
	WireID         string    `json:"wireId"`
	ChainID        string    `json:"chainId"`
	HopCount       int       `json:"hopCount"`
	VisitedNodeIDs []string  `json:"visitedNodeIds"`
	TargetRoomID   string    `json:"targetRoomId,omitempty"`
	TargetAgentID  string    `json:"targetAgentId,omitempty"`
	CreatedAt      time.Time `json:"createdAt"`
}

type persistedDeletedWire struct {
	WireID         string             `json:"wireId"`
	AccountID      string             `json:"accountId"`
	DeletedAt      time.Time          `json:"deletedAt"`
	LastRunReceipt *HandoffRunReceipt `json:"lastRunReceipt,omitempty"`
}

type persistedHandoffWiresState struct {
	SchemaVersion      int                          `json:"schemaVersion"`
	TenantID           string                       `json:"tenantId"`
	Wires              []persistedHandoffWire       `json:"wires"`
	ActiveLineage      []persistedActiveLineage     `json:"activeLineage,omitempty"`
	DispatchedMessages []persistedDispatchedMessage `json:"dispatchedMessages,omitempty"`
	DeletedTombstones  []persistedDeletedWire       `json:"deletedTombstones,omitempty"`
}

func (s *sidecarStore) handoffWiresPath(tenantID string) string {
	sum := sha256.Sum256([]byte("handoff-wires\x00" + tenantID))
	return filepath.Join(s.root, "handoff-wires", hex.EncodeToString(sum[:])+".json")
}

func (s *sidecarStore) wireLockChan(tenantID string) chan struct{} {
	key := "handoff-wires:" + tenantID
	s.wireLocksMu.Lock()
	defer s.wireLocksMu.Unlock()
	if s.wireLocks == nil {
		s.wireLocks = make(map[string]chan struct{})
	}
	ch, ok := s.wireLocks[key]
	if !ok {
		ch = make(chan struct{}, 1)
		s.wireLocks[key] = ch
	}
	return ch
}

// withWireLockCtx serializes both concurrent goroutines in this process and
// concurrent TeamHub processes accessing tenantID's handoff-wire sidecar file
// while honoring ctx cancellation and deadlines across both in-process and OS
// file lock acquisition.
func (s *sidecarStore) withWireLockCtx(ctx context.Context, tenantID string, fn func() error) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil {
		return fn()
	}
	lockCh := s.wireLockChan(tenantID)
	select {
	case lockCh <- struct{}{}:
		defer func() { <-lockCh }()
	case <-ctx.Done():
		return ctx.Err()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if s.root == "" {
		return fn()
	}
	return withExclusiveFileLockCtx(ctx, s.handoffWiresPath(tenantID), func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return fn()
	})
}

// withWireLock serializes both concurrent goroutines in this process and
// concurrent TeamHub processes accessing tenantID's handoff-wire sidecar file.
func (s *sidecarStore) withWireLock(tenantID string, fn func() error) error {
	return s.withWireLockCtx(context.Background(), tenantID, fn)
}

func (s *sidecarStore) readHandoffStateUnlocked(tenantID string) (persistedHandoffWiresState, error) {
	empty := persistedHandoffWiresState{
		SchemaVersion: 1,
		TenantID:      tenantID,
		Wires:         []persistedHandoffWire{},
	}
	if s == nil || s.root == "" {
		return empty, nil
	}
	raw, err := os.ReadFile(s.handoffWiresPath(tenantID))
	if errors.Is(err, os.ErrNotExist) {
		return empty, nil
	}
	if err != nil {
		return persistedHandoffWiresState{}, fmt.Errorf("read ops canvas handoff wires: %w", err)
	}
	var env persistedHandoffWiresState
	if err := json.Unmarshal(raw, &env); err != nil {
		return persistedHandoffWiresState{}, fmt.Errorf("decode ops canvas handoff wires: %w", err)
	}
	if env.TenantID != tenantID {
		return empty, nil
	}
	if env.Wires == nil {
		env.Wires = []persistedHandoffWire{}
	}
	return env, nil
}

func (s *sidecarStore) writeHandoffStateUnlocked(tenantID string, state persistedHandoffWiresState) error {
	if s == nil || s.root == "" {
		return nil
	}
	state.SchemaVersion = 1
	state.TenantID = tenantID
	if state.Wires == nil {
		state.Wires = []persistedHandoffWire{}
	}
	sort.Slice(state.Wires, func(i, j int) bool {
		if !state.Wires[i].CreatedAt.Equal(state.Wires[j].CreatedAt) {
			return state.Wires[i].CreatedAt.Before(state.Wires[j].CreatedAt)
		}
		return state.Wires[i].WireID < state.Wires[j].WireID
	})
	if len(state.DispatchedMessages) > MaxDispatchedHandoffMessages {
		sort.Slice(state.DispatchedMessages, func(i, j int) bool {
			if !state.DispatchedMessages[i].CreatedAt.Equal(state.DispatchedMessages[j].CreatedAt) {
				return state.DispatchedMessages[i].CreatedAt.After(state.DispatchedMessages[j].CreatedAt)
			}
			return state.DispatchedMessages[i].MessageID > state.DispatchedMessages[j].MessageID
		})
		state.DispatchedMessages = state.DispatchedMessages[:MaxDispatchedHandoffMessages]
	}
	if len(state.DeletedTombstones) > MaxDeletedWireTombstones {
		sort.Slice(state.DeletedTombstones, func(i, j int) bool {
			if !state.DeletedTombstones[i].DeletedAt.Equal(state.DeletedTombstones[j].DeletedAt) {
				return state.DeletedTombstones[i].DeletedAt.After(state.DeletedTombstones[j].DeletedAt)
			}
			return state.DeletedTombstones[i].WireID > state.DeletedTombstones[j].WireID
		})
		state.DeletedTombstones = state.DeletedTombstones[:MaxDeletedWireTombstones]
	}
	encoded, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode ops canvas handoff wires: %w", err)
	}
	encoded = append(encoded, '\n')
	return writeFileAtomic0600(s.handoffWiresPath(tenantID), encoded)
}

func (r persistedHandoffRun) toReceipt() HandoffRunReceipt {
	var lastFeedback, lastReason string
	var history []HandoffSendBackRecord
	if len(r.SendBackHistory) > 0 {
		history = make([]HandoffSendBackRecord, len(r.SendBackHistory))
		for i, item := range r.SendBackHistory {
			history[i] = HandoffSendBackRecord{
				SendBackOperationID: item.SendBackOperationID,
				Attempt:             item.Attempt,
				Feedback:            SanitizeMultiline(item.Feedback, MaxSendBackFeedbackRunes),
				Reason:              SanitizeSingleLine(item.Reason, MaxHandoffReasonRunes),
				SentAt:              item.SentAt.UTC(),
			}
		}
		last := history[len(history)-1]
		lastFeedback = last.Feedback
		lastReason = last.Reason
	}
	return HandoffRunReceipt{
		OperationID:           r.OperationID,
		Status:                r.Status,
		HopCount:              r.HopCount,
		ChainID:               r.ChainID,
		ReasonCode:            SanitizeSingleLine(r.ReasonCode, 80),
		Message:               SanitizeSingleLine(r.Message, MaxSummaryRunes),
		UpdatedAt:             r.UpdatedAt.UTC(),
		ApprovalRequestID:     r.ApprovalRequestID,
		SendBackCount:         r.SendBackCount,
		SendBackLimit:         r.SendBackLimit,
		CircuitBreakerTripped: r.CircuitBreakerTripped,
		LastSendBackFeedback:  lastFeedback,
		LastSendBackReason:    lastReason,
		SendBackHistory:       history,
	}
}

func cloneHandoffRunReceipt(in *HandoffRunReceipt) *HandoffRunReceipt {
	if in == nil {
		return nil
	}
	copied := *in
	copied.ReasonCode = SanitizeSingleLine(copied.ReasonCode, 80)
	copied.Message = SanitizeSingleLine(copied.Message, MaxSummaryRunes)
	copied.LastSendBackFeedback = SanitizeMultiline(copied.LastSendBackFeedback, MaxSendBackFeedbackRunes)
	copied.LastSendBackReason = SanitizeSingleLine(copied.LastSendBackReason, MaxHandoffReasonRunes)
	if len(in.SendBackHistory) > 0 {
		copied.SendBackHistory = make([]HandoffSendBackRecord, len(in.SendBackHistory))
		for i, item := range in.SendBackHistory {
			item.SentAt = item.SentAt.UTC()
			copied.SendBackHistory[i] = item
		}
	} else {
		copied.SendBackHistory = nil
	}
	copied.UpdatedAt = copied.UpdatedAt.UTC()
	return &copied
}

func isPendingHandoffRunStatus(status HandoffRunStatus) bool {
	switch status {
	case HandoffRunStatusQueued,
		HandoffRunStatusAwaitingApproval,
		HandoffRunStatusAwaitingReview,
		HandoffRunStatusNeedsYouEscalated:
		return true
	default:
		return false
	}
}

func (w persistedHandoffWire) toDomain(tenantID string) HandoffWire {
	pending := make([]HandoffRunReceipt, 0)
	for _, run := range w.Runs {
		if isPendingHandoffRunStatus(run.Status) {
			pending = append(pending, run.toReceipt())
		}
	}
	sort.Slice(pending, func(i, j int) bool {
		if !pending[i].UpdatedAt.Equal(pending[j].UpdatedAt) {
			return pending[i].UpdatedAt.Before(pending[j].UpdatedAt)
		}
		return pending[i].OperationID < pending[j].OperationID
	})
	return HandoffWire{
		WireID:                w.WireID,
		TenantID:              tenantID,
		AccountID:             w.AccountID,
		HumanActorID:          w.HumanActorID,
		OperationID:           w.OperationID,
		Source:                w.Source.Normalize(),
		Target:                w.Target.Normalize(),
		Trigger:               w.Trigger,
		HandoffPromptTemplate: SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes),
		RequireOwnerApproval:  w.RequireOwnerApproval,
		YouReview:             w.YouReview,
		SendBackLimit:         clampSendBackLimit(w.SendBackLimit),
		WorkflowTemplateID:    w.WorkflowTemplateID,
		SourceStepID:          w.SourceStepID,
		TargetStepID:          w.TargetStepID,
		HandIn:                w.HandIn,
		Enabled:               w.Enabled,
		MaxHops:               clampHandoffHops(w.MaxHops),
		LastRunReceipt:        cloneHandoffRunReceipt(w.LastRunReceipt),
		PendingRuns:           pending,
		CreatedAt:             w.CreatedAt.UTC(),
		UpdatedAt:             w.UpdatedAt.UTC(),
	}
}

func cloneHandoffWire(in HandoffWire) HandoffWire {
	out := in
	out.Source = in.Source.Normalize()
	out.Target = in.Target.Normalize()
	out.SendBackLimit = clampSendBackLimit(in.SendBackLimit)
	out.LastRunReceipt = cloneHandoffRunReceipt(in.LastRunReceipt)
	out.PendingRuns = make([]HandoffRunReceipt, len(in.PendingRuns))
	for i := range in.PendingRuns {
		r := cloneHandoffRunReceipt(&in.PendingRuns[i])
		out.PendingRuns[i] = *r
	}
	out.CreatedAt = in.CreatedAt.UTC()
	out.UpdatedAt = in.UpdatedAt.UTC()
	return out
}

func clampHandoffHops(v int) int {
	if v < MinHandoffHops {
		return DefaultHandoffHops
	}
	if v > MaxHandoffHops {
		return MaxHandoffHops
	}
	return v
}

func clampSendBackLimit(v int) int {
	if v < MinSendBackLimit {
		return DefaultSendBackLimit
	}
	if v > MaxSendBackLimit {
		return MaxSendBackLimit
	}
	return v
}

func trimPersistedHandoffRuns(runs []persistedHandoffRun, maxTerminal int) []persistedHandoffRun {
	if maxTerminal < 0 {
		maxTerminal = 0
	}
	activeQueuedOps := make(map[string]struct{})
	activeQueuedSourceEvents := make(map[string]struct{})
	for _, r := range runs {
		if r.Status == HandoffRunStatusQueued {
			if r.OperationID != "" {
				activeQueuedOps[r.OperationID] = struct{}{}
			}
			if r.SourceEventID != "" {
				activeQueuedSourceEvents[r.SourceEventID] = struct{}{}
			}
		}
	}

	active := make([]persistedHandoffRun, 0, len(runs))
	terminal := make([]persistedHandoffRun, 0)
	for _, r := range runs {
		if isPendingHandoffRunStatus(r.Status) ||
			isProtectedQueuedLeaseSupersededSentinel(r, activeQueuedOps, activeQueuedSourceEvents) {
			active = append(active, r)
		} else {
			terminal = append(terminal, r)
		}
	}
	if len(terminal) > maxTerminal {
		sort.Slice(terminal, func(i, j int) bool {
			if !terminal[i].UpdatedAt.Equal(terminal[j].UpdatedAt) {
				return terminal[i].UpdatedAt.After(terminal[j].UpdatedAt)
			}
			return terminal[i].OperationID > terminal[j].OperationID
		})
		terminal = terminal[:maxTerminal]
	}
	out := make([]persistedHandoffRun, 0, len(active)+len(terminal))
	out = append(out, active...)
	out = append(out, terminal...)
	sort.Slice(out, func(i, j int) bool {
		if !out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].CreatedAt.Before(out[j].CreatedAt)
		}
		if out[i].OperationID != out[j].OperationID {
			return out[i].OperationID < out[j].OperationID
		}
		iSentinel := isQueuedLeaseSupersededSentinel(out[i])
		jSentinel := isQueuedLeaseSupersededSentinel(out[j])
		if iSentinel != jSentinel {
			return iSentinel
		}
		return false
	})
	return out
}
