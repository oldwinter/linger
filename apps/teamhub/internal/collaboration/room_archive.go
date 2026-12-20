package collaboration

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomattention"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomArchived reports a write against an archived Room (or a Thread of one).
var ErrRoomArchived = errors.New("restore this Room before sending messages")

// SetRoomArchive archives or restores a Room for its owner. Repeating the
// current archive state keeps the existing archived_at timestamp and returns
// the Room without emitting another event.
func (s *Service) SetRoomArchive(ctx context.Context, accountID, roomID string, archived bool) (httpapi.Room, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.Room{}, err
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return httpapi.Room{}, err
	}
	room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.Room{}, err
	}
	if room.DeletionStartedAt.Valid {
		return httpapi.Room{}, pgx.ErrNoRows
	}
	if isThread, err := queries.IsThreadRoom(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if isThread {
		return httpapi.Room{}, ErrThreadImmutable
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.Room{}, err
	}
	if authority.Role != string(httpapi.Owner) {
		return httpapi.Room{}, ErrRoomOwnerRequired
	}
	var (
		directPeer         *store.Actor
		directPeerActive   bool
		directPeerArchived bool
	)
	if isDirect, err := queries.IsDirectRoom(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if isDirect {
		// Mirror Room deletion policy: active and archived Direct Rooms, plus
		// Human-Human Direct Rooms, remain immutable; an owner may archive an
		// inactive Direct Room only after its peer Agent is permanently revoked.
		peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
		if peerErr != nil {
			return httpapi.Room{}, peerErr
		}
		if peerNotRevoked {
			return httpapi.Room{}, ErrDirectRoomImmutable
		}
		if room.SideChatOfRoomID.Valid {
			peer, peerErr := queries.GetSideChatDirectPeerForAccount(ctx, store.GetSideChatDirectPeerForAccountParams{
				RoomID: roomID, AccountID: accountID,
			})
			if peerErr != nil {
				return httpapi.Room{}, internal("resolve Side Chat peer", peerErr)
			}
			actor := store.Actor{
				ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind, DisplayName: peer.DisplayName,
				AccountID: peer.AccountID, Handle: peer.Handle, CreatedAt: peer.CreatedAt,
			}
			directPeer = &actor
			directPeerActive = peer.Active
			directPeerArchived = peer.Archived
		} else {
			peer, peerErr := queries.GetDirectRoomPeerForAccount(ctx, store.GetDirectRoomPeerForAccountParams{
				RoomID: roomID, AccountID: accountID,
			})
			if peerErr != nil {
				return httpapi.Room{}, internal("resolve Direct Room peer", peerErr)
			}
			actor := store.Actor{
				ID: peer.ID, TenantID: peer.TenantID, Kind: peer.Kind, DisplayName: peer.DisplayName,
				AccountID: peer.AccountID, Handle: peer.Handle, CreatedAt: peer.CreatedAt,
			}
			directPeer = &actor
			directPeerActive = peer.Active
			directPeerArchived = peer.Archived
		}
	} else if room.SideChatOfRoomID.Valid {
		// Group Side Chats and /btw cabins are archived via the Side Chat
		// endpoint rather than the top-level Room archive endpoint.
		return httpapi.Room{}, ErrDirectRoomImmutable
	} else if isChannel, err := queries.IsChannelRoom(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if isChannel {
		// Mirror Room deletion policy: active external Channel Rooms (e.g.
		// iMessage) cannot be archived while their peer Agent is not revoked.
		peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
		if peerErr != nil {
			return httpapi.Room{}, peerErr
		}
		if peerNotRevoked {
			return httpapi.Room{}, ErrDirectRoomImmutable
		}
	}
	if managed, err := queries.HasWorkRoomLink(ctx, roomID); err != nil {
		return httpapi.Room{}, err
	} else if managed {
		return httpapi.Room{}, ErrRoomIsWorkRoom
	}

	buildModel := func(current store.Room) (httpapi.Room, error) {
		creator, err := queries.GetActor(ctx, store.GetActorParams{ID: current.CreatedByActorID, TenantID: current.TenantID})
		if err != nil {
			return httpapi.Room{}, internal("resolve room creator", err)
		}
		if directPeer != nil {
			if current.SideChatOfRoomID.Valid {
				return sideChatRoomModel(current, creator, *directPeer, directPeerActive, directPeerArchived), nil
			}
			return directRoomModel(current, creator, *directPeer, directPeerActive, directPeerArchived), nil
		}
		return roomModel(current, creator), nil
	}

	snapshotRoomSeq := room.NextRoomSeq
	var model httpapi.Room
	if room.ArchivedAt.Valid == archived {
		model, err = buildModel(room)
		if err != nil {
			return httpapi.Room{}, err
		}
	} else {
		now := time.Now().UTC()
		if !archived {
			// Advance past-due recurring Routines and finish expired one-shot
			// Routines before clearing archived_at so scheduler workers never
			// observe stale past-due rows for the restored Room.
			if err := reminder.AdvancePastDueForRestoredRoomTx(ctx, tx, room.TenantID, roomID, now); err != nil {
				return httpapi.Room{}, err
			}
		}
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+roomID); err != nil {
			return httpapi.Room{}, err
		}
		var archivedAt pgtype.Timestamptz
		var archivedBy pgtype.Text
		if archived {
			if err := queries.DeleteRoomUndeliveredWakes(ctx, roomID); err != nil {
				return httpapi.Room{}, err
			}
			childSideChatIDs, childErr := queries.ListLiveChildSideChatIDsByParentRoom(ctx, roomID)
			if childErr != nil {
				return httpapi.Room{}, childErr
			}
			for _, childID := range childSideChatIDs {
				if err := queries.DeleteRoomUndeliveredWakes(ctx, childID); err != nil {
					return httpapi.Room{}, err
				}
			}
			archivedAt = pgtype.Timestamptz{Time: now, Valid: true}
			archivedBy = pgtype.Text{String: authority.CallerActorID, Valid: true}
		}
		room, err = queries.SetRoomArchive(ctx, store.SetRoomArchiveParams{
			ArchivedAt:        archivedAt,
			ArchivedByActorID: archivedBy,
			RoomID:            roomID,
		})
		if err != nil {
			return httpapi.Room{}, err
		}
		model, err = buildModel(room)
		if err != nil {
			return httpapi.Room{}, err
		}
		seq, err := roomevent.Append(ctx, queries, roomevent.Input{
			TenantID: room.TenantID, RoomID: roomID, EventType: "room.updated",
			ActorID: authority.CallerActorID, ResourceID: roomID,
			Payload: map[string]any{"kind": "room.updated", "room": model},
		})
		if err != nil {
			return httpapi.Room{}, err
		}
		if err := roomattention.AppendForTenantHumans(ctx, queries, roomattention.RoomSummaryUpdate{
			TenantID: room.TenantID, RoomID: roomID, RoomSeq: seq, Reason: "room.archive_changed",
		}); err != nil {
			return httpapi.Room{}, err
		}
		snapshotRoomSeq = seq
	}

	left, err := queries.GetRoomParticipationForAccount(ctx, store.GetRoomParticipationForAccountParams{
		ID: room.ID, AccountID: textValue(accountID),
	})
	if err != nil {
		return httpapi.Room{}, internal("get Room participation", err)
	}
	participation := httpapi.RoomParticipationStatus("joined")
	if left.Bool {
		participation = "left"
	}
	model.Participation = &participation
	model.SnapshotRoomSeq = &snapshotRoomSeq
	if err := tx.Commit(ctx); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}
