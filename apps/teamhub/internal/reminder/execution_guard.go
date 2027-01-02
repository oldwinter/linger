package reminder

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	roomReadOnly      = "room_read_only"
	permissionRevoked = "permission_revoked"
)

// GetDueRoomReminderOccurrence excludes archived Rooms. Distinguish these
// from a stale job so an archive cannot silently consume a due occurrence.
func peekOccurrence(ctx context.Context, q *store.Queries, id string, due time.Time) (store.RoomReminder, error) {
	r, err := q.GetDueRoomReminderOccurrence(ctx, store.GetDueRoomReminderOccurrenceParams{ID: id, DueAt: requiredTimestamptz(due)})
	if !errors.Is(err, pgx.ErrNoRows) {
		return r, err
	}
	roomID, err := q.GetRoomReminderRoomID(ctx, id)
	if err != nil {
		return r, err
	}
	room, err := q.GetRoomByID(ctx, roomID)
	if err != nil {
		return r, err
	}
	if !room.ArchivedAt.Valid {
		return r, pgx.ErrNoRows
	}
	r, err = q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: id, RoomID: roomID, TenantID: room.TenantID})
	if err == nil && !occurrenceMatches(r, due) {
		return r, pgx.ErrNoRows
	}
	return r, err
}

func occurrenceMatches(r store.RoomReminder, due time.Time) bool {
	return r.Enabled && r.NextRunAt.Valid && r.NextRunAt.Time.Equal(due)
}

// Match the Room writer lock order before locking the Routine. Threads and
// Side Chats inherit membership and effective archive state from their parent,
// and LockMemberships enforces the global parent -> child lock hierarchy.
func lockExecutionRoom(ctx context.Context, q *store.Queries, roomID string) error {
	room, err := q.GetRoomByID(ctx, roomID)
	if err != nil {
		return err
	}
	lockIDs := make([]string, 0, 3)
	if room.ParentRoomID.Valid && room.ParentRoomID.String != "" {
		parentRoom, parentErr := q.GetRoomByID(ctx, room.ParentRoomID.String)
		if parentErr != nil {
			return parentErr
		}
		if parentRoom.SideChatOfRoomID.Valid && parentRoom.SideChatOfRoomID.String != "" {
			lockIDs = append(lockIDs, parentRoom.SideChatOfRoomID.String)
		}
		lockIDs = append(lockIDs, parentRoom.ID)
	} else if room.SideChatOfRoomID.Valid && room.SideChatOfRoomID.String != "" {
		lockIDs = append(lockIDs, room.SideChatOfRoomID.String)
	}
	lockIDs = append(lockIDs, roomID)
	if err := roomcreation.LockMemberships(ctx, q, lockIDs...); err != nil {
		return err
	}
	return q.AcquireRoomMutationFence(ctx, roomID)
}

func checkExecutionActor(ctx context.Context, q *store.Queries, tenant, roomID, actorID string) error {
	a, err := q.GetRoomActorMember(ctx, store.GetRoomActorMemberParams{RoomID: roomID, ActorID: actorID})
	if err != nil {
		return err
	}
	if a.TenantID != tenant {
		return ErrForbidden
	}
	if a.Kind == "human" {
		current, err := q.ResolveReminderHumanRoomAuthority(ctx, store.ResolveReminderHumanRoomAuthorityParams{RoomID: roomID, AccountID: a.AccountID.String})
		if err != nil {
			return err
		}
		if current.ActorID != actorID {
			return ErrForbidden
		}
		return nil
	}
	reg, err := q.GetActiveAgentRegistrationForAdmission(ctx, store.GetActiveAgentRegistrationForAdmissionParams{ActorID: actorID, TenantID: tenant})
	if err != nil {
		return err
	}
	_, err = q.ResolveReminderAgentRoomAuthority(ctx, store.ResolveReminderAgentRoomAuthorityParams{
		ActorID: actorID, AgentManagementID: reg.AgentManagementID.String, RoomID: roomID,
	})
	return err
}

// Re-resolve authority from the persisted target, never from job arguments.
// Storage errors propagate for retry; only affirmative denials suspend.
func executionBlock(ctx context.Context, q *store.Queries, r store.RoomReminder, additionalActors ...string) (string, error) {
	room, err := q.GetRoomByID(ctx, r.RoomID)
	if err != nil {
		return "", err
	}
	if room.TenantID != r.TenantID {
		return permissionRevoked, nil
	}
	archived, err := q.GetEffectiveRoomArchivedAt(ctx, r.RoomID)
	if err != nil {
		return "", err
	}
	if archived.Valid || room.DeletionStartedAt.Valid {
		return roomReadOnly, nil
	}
	// A readable direct, channel or side Room stops accepting messages
	// when its peer is inactive, even if the creator still participates.
	if room.DirectAgentActorID.Valid || room.ChannelAgentActorID.Valid || room.SideChatOfRoomID.Valid {
		active, err := q.DirectRoomPeerIsActive(ctx, r.RoomID)
		if err != nil {
			return "", err
		}
		if !active {
			return roomReadOnly, nil
		}
	}
	membershipRoom := r.RoomID
	if room.ParentRoomID.Valid {
		membershipRoom = room.ParentRoomID.String
	}
	actors := []string{r.CreatedByActorID, r.MentionActorID.String, r.EventOwnerActorID.String}
	seen := make(map[string]bool)
	for _, id := range append(actors, additionalActors...) {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		err := checkExecutionActor(ctx, q, r.TenantID, membershipRoom, id)
		if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, ErrForbidden) {
			return permissionRevoked, nil
		}
		if err != nil {
			return "", err
		}
	}
	if IsExternalResultsToMode(r.ResultsToMode) {
		snap, err := parseBindingSnapshot(r.ResultsToBindingSnapshot)
		if err == nil {
			_, err = VerifyBoundExternalDeliveryRouteTx(ctx, q, r.TenantID, r.ResultsToOwnerActorID.String, r.ResultsToMode, r.ResultsToTarget.String, snap)
		}
		if errors.Is(err, ErrExternalDeliveryForbidden) {
			return permissionRevoked, nil
		}
		if err != nil {
			return "", err
		}
	}
	// Only a pinned endpoint identifies an exact permission. A symbolic
	// source name still uses the separate missing-source health check.
	if r.WaitEventSource.String == "webhook" && strings.HasPrefix(r.WaitEventKey.String, "id:") {
		err := CheckWebhookEndpointLocked(ctx, q, r.TenantID, r.EventOwnerActorID.String, strings.TrimPrefix(r.WaitEventKey.String, "id:"))
		if errors.Is(err, ErrWebhookRevoked) {
			return permissionRevoked, nil
		}
		if err != nil {
			return "", err
		}
	}
	return "", nil
}

func suspendOccurrenceTx(ctx context.Context, q *store.Queries, r store.RoomReminder, now time.Time, reason string) error {
	if err := pauseScheduledTx(ctx, q, r, now, RunStatusSkippedInactive, reason); err != nil {
		return err
	}
	_, err := recordRoutineRunTx(ctx, q, routineRunInsert{
		Record: r, TriggerKind: scheduledTriggerKind(r), Status: RunStatusSkippedInactive,
		StartedAt: now, FinishedAt: &now, Summary: reason,
		TriggerPayloadSummary: r.NextRunAt.Time.UTC().Format(time.RFC3339Nano),
	})
	return err
}
