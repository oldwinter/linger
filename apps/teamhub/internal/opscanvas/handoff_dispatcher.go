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
func (d *WakeDispatcher) DispatchHandoff(ctx context.Context, event HandoffDispatchEvent) error {
	if d == nil {
		return fmt.Errorf("%w: wake dispatcher is nil", ErrUnavailable)
	}
	if d.backend == nil {
		return fmt.Errorf("%w: database pool is not configured for handoff dispatch", ErrUnavailable)
	}
	authorID := strings.TrimSpace(event.HumanActorID)
	if authorID == "" {
		return fmt.Errorf("%w: missing human actor identity for handoff dispatch", ErrWakeUnauthorized)
	}

	target := event.Target.Normalize()
	if !target.ValidTarget() {
		return fmt.Errorf("%w: invalid handoff target %s", ErrInvalidInput, target.CanonicalNodeID())
	}

	handoffBody := formatHandoffMessage(event)

	switch target.Kind {
	case HandoffEndpointKindRoom:
		return d.dispatchHandoffToRoom(ctx, event.TenantID, authorID, target.ID, handoffBody)
	case HandoffEndpointKindAgent:
		return d.dispatchHandoffToAgent(ctx, event.TenantID, authorID, target.ID, handoffBody)
	default:
		return fmt.Errorf("%w: unsupported handoff target kind %q", ErrInvalidInput, target.Kind)
	}
}

func (d *WakeDispatcher) dispatchHandoffToRoom(ctx context.Context, tenantID, authorID, roomID, body string) error {
	return d.backend.WithTx(ctx, func(tx wakeTx) error {
		meta, err := tx.LoadRoomMeta(ctx, tenantID, roomID)
		if err != nil {
			return fmt.Errorf("load handoff target room %s: %w", roomID, err)
		}
		if !meta.Found || meta.Archived {
			return fmt.Errorf("%w: room %s is unavailable or archived", ErrWakeTargetUnavailable, roomID)
		}
		if meta.SideChatKind == "btw" && meta.OwnerHumanID != authorID {
			return fmt.Errorf("%w: actor %s does not own /btw room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		participating, err := tx.IsParticipatingMember(ctx, tenantID, roomID, authorID)
		if err != nil {
			return fmt.Errorf("verify handoff room membership for %s: %w", roomID, err)
		}
		if !participating {
			return fmt.Errorf("%w: actor %s is no longer a participating member of room %s", ErrWakeUnauthorized, authorID, roomID)
		}

		agentActorID, err := tx.FindParticipatingRoomAgent(ctx, tenantID, roomID, meta.DirectAgentID)
		if err != nil {
			return fmt.Errorf("find participating agent in handoff room %s: %w", roomID, err)
		}
		if agentActorID == "" {
			return fmt.Errorf("%w: room %s has no active participating agent for handoff", ErrWakeTargetUnavailable, roomID)
		}

		if err := tx.PublishAuthorizedAgentWake(ctx, tenantID, roomID, authorID, agentActorID, body); err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, tenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on room handoff: %w", err)
		}
		return nil
	})
}

func (d *WakeDispatcher) dispatchHandoffToAgent(ctx context.Context, tenantID, authorID, agentActorID, body string) error {
	return d.backend.WithTx(ctx, func(tx wakeTx) error {
		active, err := tx.IsAgentActive(ctx, tenantID, agentActorID)
		if err != nil {
			return fmt.Errorf("load handoff target agent %s: %w", agentActorID, err)
		}
		if !active {
			return fmt.Errorf("%w: agent %s is not active", ErrWakeTargetUnavailable, agentActorID)
		}

		roomID, err := tx.LookupAuthorizedSharedRoom(ctx, tenantID, agentActorID, authorID)
		if err != nil {
			return fmt.Errorf("lookup authorized shared room for handoff agent %s: %w", agentActorID, err)
		}
		if roomID == "" {
			return fmt.Errorf("%w: actor %s has no authorized room with agent %s", ErrWakeUnauthorized, authorID, agentActorID)
		}

		if err := tx.PublishAuthorizedAgentWake(ctx, tenantID, roomID, authorID, agentActorID, body); err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, tenantID, realtime.InvalidateAgents); err != nil {
			return fmt.Errorf("invalidate agents on agent handoff: %w", err)
		}
		if err := tx.Invalidate(ctx, tenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on agent handoff: %w", err)
		}
		return nil
	})
}

func formatHandoffMessage(event HandoffDispatchEvent) string {
	prompt := SanitizeMultiline(event.Prompt, MaxHandoffPromptRunes)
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
