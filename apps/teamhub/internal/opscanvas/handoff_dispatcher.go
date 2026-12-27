package opscanvas

import (
	"context"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

// DispatchHandoff delivers an authorized live handoff wire prompt to its target
// Room or Agent, reusing WakeDispatcher's live active_room_members,
// room_actor_participating, /btw ownership, and membership-before-room lock
// guarantees so revoked members can never hijack delayed handoff delivery.
// It returns the persisted MessageID alongside the concrete target room and
// agent actors so lineage tracking relies on trusted sidecar messageId bindings
// rather than parsing untrusted message prose.
func (d *WakeDispatcher) DispatchHandoff(ctx context.Context, event HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
	if d == nil {
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: wake dispatcher is nil", ErrUnavailable)
	}
	if d.backend == nil {
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: database pool is not configured for handoff dispatch", ErrUnavailable)
	}
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: missing human actor identity for handoff dispatch", ErrWakeUnauthorized)
	}

	target := event.Target.Normalize()
	if event.IsSendBack {
		if !target.ValidSource() {
			return HandoffDispatchReceipt{}, fmt.Errorf("%w: invalid send-back target %s", ErrInvalidInput, target.CanonicalNodeID())
		}
	} else if !target.ValidTarget() {
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: invalid handoff target %s", ErrInvalidInput, target.CanonicalNodeID())
	}

	switch target.Kind {
	case HandoffEndpointKindRoom:
		return d.dispatchHandoffToRoom(ctx, event, authorID, target.ID)
	case HandoffEndpointKindAgent:
		return d.dispatchHandoffToAgent(ctx, event, authorID, target.ID)
	case HandoffEndpointKindTask:
		if !event.IsSendBack {
			return HandoffDispatchReceipt{}, fmt.Errorf("%w: unsupported handoff target kind %q", ErrInvalidInput, target.Kind)
		}
		return d.dispatchSendBackToTask(ctx, event, authorID, target.ID)
	default:
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: unsupported handoff target kind %q", ErrInvalidInput, target.Kind)
	}
}

// LookupCommittedHandoffDispatch checks whether a handoff message for
// (tenantID, wireID, operationID) has already been committed in PostgreSQL so
// crash-window retries reconcile sidecar state without replaying a second wake.
func (d *WakeDispatcher) LookupCommittedHandoffDispatch(
	ctx context.Context,
	tenantID, wireID, operationID string,
) (HandoffDispatchReceipt, bool, error) {
	if d == nil {
		return HandoffDispatchReceipt{}, false, nil
	}
	msgID := opsCanvasHandoffMessageID(tenantID, wireID, operationID)
	if msgID == "" {
		return HandoffDispatchReceipt{}, false, nil
	}
	if d.pool != nil {
		return queryCommittedHandoffMessage(ctx, d.pool, tenantID, msgID)
	}
	if d.backend == nil {
		return HandoffDispatchReceipt{}, false, nil
	}
	var (
		receipt HandoffDispatchReceipt
		found   bool
	)
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
		var lookupErr error
		receipt, found, lookupErr = tx.LookupCommittedHandoffMessage(ctx, tenantID, msgID)
		return lookupErr
	})
	return receipt, found, err
}

func (d *WakeDispatcher) dispatchSendBackToTask(
	ctx context.Context,
	event HandoffDispatchEvent,
	authorID, taskID string,
) (HandoffDispatchReceipt, error) {
	var receipt HandoffDispatchReceipt
	lockOpKey, deterministicMsgID := handoffDispatchIdempotencyKeys(event)
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
		if deterministicMsgID != "" {
			if err := tx.LockHandoffDispatch(ctx, event.TenantID, event.WireID, lockOpKey); err != nil {
				return fmt.Errorf("lock send-back dispatch %s/%s: %w", event.WireID, lockOpKey, err)
			}
			existing, found, err := tx.LookupCommittedHandoffMessage(ctx, event.TenantID, deterministicMsgID)
			if err != nil {
				return err
			}
			if found {
				receipt = existing
				return nil
			}
		}

		meta, err := tx.LoadTaskMeta(ctx, event.TenantID, taskID)
		if err != nil {
			return fmt.Errorf("load send-back target task %s: %w", taskID, err)
		}
		if !meta.Found || meta.Archived {
			return fmt.Errorf("%w: task %s is unavailable or archived", ErrWakeTargetUnavailable, taskID)
		}
		if meta.AgentActorID == "" {
			return fmt.Errorf("%w: task %s has no assigned active agent for send-back", ErrWakeTargetUnavailable, taskID)
		}
		roomID, err := tx.FindAuthorizedTaskRoom(ctx, event.TenantID, taskID, authorID, meta.AgentActorID)
		if err != nil {
			return fmt.Errorf("resolve authorized room for send-back task %s: %w", taskID, err)
		}
		if roomID == "" {
			allowed, err := tx.HasAuthorizedTaskAccess(ctx, event.TenantID, taskID, authorID)
			if err != nil {
				return fmt.Errorf("verify send-back task access %s: %w", taskID, err)
			}
			if !allowed && meta.CreatedByActor != authorID {
				return fmt.Errorf("%w: actor %s is not authorized for task %s", ErrWakeUnauthorized, authorID, taskID)
			}
			roomID, err = tx.LookupAuthorizedSharedRoom(ctx, event.TenantID, meta.AgentActorID, authorID)
			if err != nil {
				return fmt.Errorf("resolve shared room for send-back task %s: %w", taskID, err)
			}
		}
		if roomID == "" {
			return fmt.Errorf("%w: actor %s has no authorized room with agent %s for task %s", ErrWakeUnauthorized, authorID, meta.AgentActorID, taskID)
		}

		body := formatHandoffMessage(event)
		messageID, createdAt, err := tx.PublishAuthorizedAgentWakeWithID(ctx, event.TenantID, roomID, authorID, meta.AgentActorID, body, deterministicMsgID)
		if err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateWorkItems); err != nil {
			return fmt.Errorf("invalidate work items on task send-back: %w", err)
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on task send-back: %w", err)
		}
		receipt = HandoffDispatchReceipt{
			MessageID:     messageID,
			TargetRoomID:  roomID,
			TargetAgentID: meta.AgentActorID,
			DispatchedAt:  createdAt,
		}
		return nil
	})
	return receipt, err
}

func (d *WakeDispatcher) dispatchHandoffToRoom(
	ctx context.Context,
	event HandoffDispatchEvent,
	authorID, roomID string,
) (HandoffDispatchReceipt, error) {
	var receipt HandoffDispatchReceipt
	lockOpKey, deterministicMsgID := handoffDispatchIdempotencyKeys(event)
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
		if deterministicMsgID != "" {
			if err := tx.LockHandoffDispatch(ctx, event.TenantID, event.WireID, lockOpKey); err != nil {
				return fmt.Errorf("lock handoff dispatch %s/%s: %w", event.WireID, lockOpKey, err)
			}
			existing, found, err := tx.LookupCommittedHandoffMessage(ctx, event.TenantID, deterministicMsgID)
			if err != nil {
				return err
			}
			if found {
				receipt = existing
				return nil
			}
		}

		meta, err := tx.LoadRoomMeta(ctx, event.TenantID, roomID)
		if err != nil {
			return fmt.Errorf("load handoff target room %s: %w", roomID, err)
		}
		if !meta.Found || meta.Archived {
			return fmt.Errorf("%w: room %s is unavailable or archived", ErrWakeTargetUnavailable, roomID)
		}
		if meta.SideChatKind == "btw" && meta.OwnerHumanID != authorID {
			return fmt.Errorf("%w: actor %s does not own /btw room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		participating, err := tx.IsParticipatingMember(ctx, event.TenantID, roomID, authorID)
		if err != nil {
			return fmt.Errorf("verify handoff room membership for %s: %w", roomID, err)
		}
		if !participating {
			return fmt.Errorf("%w: actor %s is no longer a participating member of room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		agentActorID, err := tx.FindParticipatingRoomAgent(ctx, event.TenantID, roomID, meta.DirectAgentID)
		if err != nil {
			return fmt.Errorf("find participating agent in handoff room %s: %w", roomID, err)
		}
		if agentActorID == "" {
			return fmt.Errorf("%w: room %s has no active participating agent for handoff", ErrWakeTargetUnavailable, roomID)
		}

		body := formatHandoffMessage(event)
		messageID, createdAt, err := tx.PublishAuthorizedAgentWakeWithID(ctx, event.TenantID, roomID, authorID, agentActorID, body, deterministicMsgID)
		if err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on room handoff: %w", err)
		}
		receipt = HandoffDispatchReceipt{
			MessageID:     messageID,
			TargetRoomID:  roomID,
			TargetAgentID: agentActorID,
			DispatchedAt:  createdAt,
		}
		return nil
	})
	return receipt, err
}

func (d *WakeDispatcher) dispatchHandoffToAgent(
	ctx context.Context,
	event HandoffDispatchEvent,
	authorID, agentActorID string,
) (HandoffDispatchReceipt, error) {
	var receipt HandoffDispatchReceipt
	lockOpKey, deterministicMsgID := handoffDispatchIdempotencyKeys(event)
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
		if deterministicMsgID != "" {
			if err := tx.LockHandoffDispatch(ctx, event.TenantID, event.WireID, lockOpKey); err != nil {
				return fmt.Errorf("lock handoff dispatch %s/%s: %w", event.WireID, lockOpKey, err)
			}
			existing, found, err := tx.LookupCommittedHandoffMessage(ctx, event.TenantID, deterministicMsgID)
			if err != nil {
				return err
			}
			if found {
				receipt = existing
				return nil
			}
		}

		active, err := tx.IsAgentActive(ctx, event.TenantID, agentActorID)
		if err != nil {
			return fmt.Errorf("load handoff target agent %s: %w", agentActorID, err)
		}
		if !active {
			return fmt.Errorf("%w: agent %s is not active", ErrWakeTargetUnavailable, agentActorID)
		}

		roomID, err := tx.LookupAuthorizedSharedRoom(ctx, event.TenantID, agentActorID, authorID)
		if err != nil {
			return fmt.Errorf("lookup authorized shared room for handoff agent %s: %w", agentActorID, err)
		}
		if roomID == "" {
			return fmt.Errorf("%w: actor %s has no authorized room with agent %s", ErrWakeUnauthorized, authorID, agentActorID)
		}

		body := formatHandoffMessage(event)
		messageID, createdAt, err := tx.PublishAuthorizedAgentWakeWithID(ctx, event.TenantID, roomID, authorID, agentActorID, body, deterministicMsgID)
		if err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateAgents); err != nil {
			return fmt.Errorf("invalidate agents on agent handoff: %w", err)
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on agent handoff: %w", err)
		}
		receipt = HandoffDispatchReceipt{
			MessageID:     messageID,
			TargetRoomID:  roomID,
			TargetAgentID: agentActorID,
			DispatchedAt:  createdAt,
		}
		return nil
	})
	return receipt, err
}

func formatHandoffMessage(event HandoffDispatchEvent) string {
	prompt := SanitizeMultiline(event.Prompt, MaxHandoffPromptRunes)
	if event.IsSendBack {
		base := fmt.Sprintf(
			" [Ops Canvas review send-back wire=%s chain=%s attempt=%d/%d] Revision requested: %s",
			SanitizeSingleLine(event.WireID, 64),
			SanitizeSingleLine(event.ChainID, 64),
			max(1, event.SendBackAttempt),
			clampSendBackLimit(event.SendBackLimit),
			prompt,
		)
		if reason := SanitizeSingleLine(event.SendBackReason, MaxHandoffReasonRunes); reason != "" {
			base += " (Reason: " + reason + ")"
		}
		return base
	}
	return fmt.Sprintf(
		" [Ops Canvas handoff wire=%s chain=%s hop=%d/%d trigger=%s source=%s] %s",
		SanitizeSingleLine(event.WireID, 64),
		SanitizeSingleLine(event.ChainID, 64),
		event.HopCount,
		clampHandoffHops(event.MaxHops),
		event.Trigger,
		SanitizeSingleLine(event.Source.CanonicalNodeID(), MaxNodeIDLength),
		prompt,
	)
}
