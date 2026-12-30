package collaboration

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RoomCompactionTarget is resolved entirely from current membership and
// placement. Never accept Computer IDs or execution context keys from a client.
type RoomCompactionTarget struct {
	RoomID, AgentID, Runtime, TenantID, SponsorID, ComputerID, Model string
	Window                                                           int64
}

// RoomCompactionTarget resolves the runtime shown in the room gauge only for
// the active agent's sponsor, after checking the caller's room access.
func (s *Service) RoomCompactionTarget(ctx context.Context, accountID, roomID, actorID string) (RoomCompactionTarget, error) {
	var target RoomCompactionTarget
	room, err := s.AuthorizedRoom(ctx, accountID, roomID)
	if err != nil {
		return target, err
	}
	archivedAt, err := s.queries.GetEffectiveRoomArchivedAt(ctx, room.ID)
	if err != nil {
		return target, err
	}
	if archivedAt.Valid {
		return target, ErrRoomArchived
	}
	human, err := s.queries.GetHumanActor(ctx, store.GetHumanActorParams{TenantID: room.TenantID, AccountID: textValue(accountID)})
	if err != nil {
		return target, err
	}
	reg, err := s.queries.GetAgentRegistration(ctx, store.GetAgentRegistrationParams{ActorID: actorID, TenantID: room.TenantID})
	if err != nil {
		return target, err
	}
	if reg.Status != "active" ||
		store.EffectiveRegistrationOwner(reg.UserArtifactOwnerActorID, reg.RepresentedHumanActorID, reg.CreatedByActorID) != human.ID ||
		reg.AgentManagementID.String == "" {
		return target, pgx.ErrNoRows
	}
	// Use the same model resolution as the gauge, including the latest
	// recorded model for a Runtime configured with a default alias.
	telemetry, err := s.RoomContextTelemetry(ctx, accountID, roomID, "")
	if err != nil {
		return target, err
	}
	for _, entry := range telemetry.Items {
		if entry.AgentActorId != actorID || entry.RuntimeType == nil || string(*entry.RuntimeType) != reg.LocalRuntimeType.String {
			continue
		}
		if entry.CanManageCompaction == nil || !*entry.CanManageCompaction {
			return target, pgx.ErrNoRows
		}
		target = RoomCompactionTarget{RoomID: compactionRoomID(room), AgentID: reg.AgentManagementID.String, Runtime: string(*entry.RuntimeType), TenantID: room.TenantID, SponsorID: human.ID, ComputerID: reg.ComputerID.String}
		if entry.Model != nil {
			target.Model = *entry.Model
		}
		if entry.ContextWindow != nil {
			target.Window = *entry.ContextWindow
		}
		return target, nil
	}
	return target, pgx.ErrNoRows
}

// Threads share the parent meta context. Side Chats have their own membership.
func compactionRoomID(room store.Room) string {
	if room.ParentRoomID.Valid {
		return room.ParentRoomID.String
	}
	return room.ID
}
