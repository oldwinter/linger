package opscanvas

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
)

const (
	handoffHeaderPrefix   = "[Ops Canvas handoff "
	maxHeaderVisitedNodes = 16
)

// DispatchHandoff delivers an authorized live handoff wire prompt to its target
// Room or Agent, reusing WakeDispatcher's live active_room_members,
// room_actor_participating, /btw ownership, and membership-before-room lock
// guarantees so revoked members can never hijack delayed handoff delivery.
// It returns the concrete room and agent actors that received the wake so the
// handoff engine can bind lineage across cross-kind room/agent execution aliases.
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
	if !target.ValidTarget() {
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: invalid handoff target %s", ErrInvalidInput, target.CanonicalNodeID())
	}

	switch target.Kind {
	case HandoffEndpointKindRoom:
		return d.dispatchHandoffToRoom(ctx, event, authorID, target.ID)
	case HandoffEndpointKindAgent:
		return d.dispatchHandoffToAgent(ctx, event, authorID, target.ID)
	default:
		return HandoffDispatchReceipt{}, fmt.Errorf("%w: unsupported handoff target kind %q", ErrInvalidInput, target.Kind)
	}
}

func (d *WakeDispatcher) dispatchHandoffToRoom(
	ctx context.Context,
	event HandoffDispatchEvent,
	authorID, roomID string,
) (HandoffDispatchReceipt, error) {
	var receipt HandoffDispatchReceipt
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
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

		body := formatHandoffMessage(event, []string{RoomNodeID(roomID), AgentNodeID(agentActorID)})
		if err := tx.PublishAuthorizedAgentWake(ctx, event.TenantID, roomID, authorID, agentActorID, body); err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on room handoff: %w", err)
		}
		receipt = HandoffDispatchReceipt{
			TargetRoomID:  roomID,
			TargetAgentID: agentActorID,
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
	err := d.backend.WithTx(ctx, func(tx wakeTx) error {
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

		body := formatHandoffMessage(event, []string{RoomNodeID(roomID), AgentNodeID(agentActorID)})
		if err := tx.PublishAuthorizedAgentWake(ctx, event.TenantID, roomID, authorID, agentActorID, body); err != nil {
			return err
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateAgents); err != nil {
			return fmt.Errorf("invalidate agents on agent handoff: %w", err)
		}
		if err := tx.Invalidate(ctx, event.TenantID, realtime.InvalidateOpsCanvas); err != nil {
			return fmt.Errorf("invalidate ops canvas on agent handoff: %w", err)
		}
		receipt = HandoffDispatchReceipt{
			TargetRoomID:  roomID,
			TargetAgentID: agentActorID,
		}
		return nil
	})
	return receipt, err
}

func formatHandoffMessage(event HandoffDispatchEvent, resolvedAliases []string) string {
	prompt := SanitizeMultiline(event.Prompt, MaxHandoffPromptRunes)
	visited := make([]string, 0, len(event.VisitedNodeIDs)+len(resolvedAliases)+2)
	appendVisited := func(raw string) {
		sv := SanitizeSingleLine(raw, MaxNodeIDLength)
		if sv == "" || strings.ContainsAny(sv, " ,[]") || len(visited) >= maxHeaderVisitedNodes {
			return
		}
		visited = appendUnique(visited, sv)
	}
	for _, nodeID := range event.VisitedNodeIDs {
		appendVisited(nodeID)
	}
	appendVisited(event.Source.CanonicalNodeID())
	appendVisited(event.Target.CanonicalNodeID())
	for _, alias := range resolvedAliases {
		appendVisited(alias)
	}
	return fmt.Sprintf(
		" %swire=%s chain=%s hop=%d/%d trigger=%s source=%s visited=%s] %s",
		handoffHeaderPrefix,
		SanitizeSingleLine(event.WireID, 64),
		SanitizeSingleLine(event.ChainID, 64),
		event.HopCount,
		clampHandoffHops(event.MaxHops),
		event.Trigger,
		SanitizeSingleLine(event.Source.CanonicalNodeID(), MaxNodeIDLength),
		strings.Join(visited, ","),
		prompt,
	)
}

// parseHandoffLineageFromMessage extracts durable handoff lineage metadata from
// an agent_runtime wake message formatted by formatHandoffMessage.
func parseHandoffLineageFromMessage(body string) (*HandoffLineage, bool) {
	start := strings.Index(body, handoffHeaderPrefix)
	if start < 0 {
		return nil, false
	}
	rest := body[start+len(handoffHeaderPrefix):]
	end := strings.IndexByte(rest, ']')
	if end <= 0 {
		return nil, false
	}
	header := rest[:end]
	var (
		chainID string
		hop     int
		source  string
		visited []string
	)
	for _, token := range strings.Fields(header) {
		k, v, ok := strings.Cut(token, "=")
		if !ok || v == "" {
			continue
		}
		switch k {
		case "chain":
			if validOpaqueID(v, 128) {
				chainID = v
			}
		case "hop":
			hopPart, _, _ := strings.Cut(v, "/")
			if parsed, err := strconv.Atoi(hopPart); err == nil && parsed > 0 {
				hop = parsed
			}
		case "source":
			if validOpaqueID(v, MaxNodeIDLength) {
				source = v
			}
		case "visited":
			for _, item := range strings.Split(v, ",") {
				item = strings.TrimSpace(item)
				if item != "" && validOpaqueID(item, MaxNodeIDLength) && len(visited) < maxHeaderVisitedNodes {
					visited = appendUnique(visited, item)
				}
			}
		}
	}
	if chainID == "" || hop <= 0 {
		return nil, false
	}
	if source != "" {
		visited = appendUnique(visited, source)
	}
	return &HandoffLineage{
		ChainID:        chainID,
		HopCount:       hop,
		VisitedNodeIDs: visited,
	}, true
}
