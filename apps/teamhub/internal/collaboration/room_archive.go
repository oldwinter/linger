package collaboration

import (
	"context"
	"errors"
	"slices"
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

// ErrSideChatMembershipRequired prevents detaching a Room the caller cannot own.
var ErrSideChatMembershipRequired = errors.New("cannot keep a Side Chat without an existing membership")

type roomArchiveTarget struct {
	room               store.Room
	authority          store.GetRoomOwnerAuthorityRow
	directPeer         *store.Actor
	directPeerActive   bool
	directPeerArchived bool
}

// PreflightSetRoomArchive verifies without mutating state that accountID owns
// roomID inside tenantID and that roomID satisfies every Room archive
// precondition (allowing inactive revoked-peer Direct and Channel Rooms while
// rejecting Threads, active Direct/Channel Rooms, Group Side Chats, and Work
// Rooms).
func (s *Service) PreflightSetRoomArchive(ctx context.Context, accountID, tenantID, roomID string) (httpapi.Room, error) {
	return preflightSetRoomArchiveWithQueries(ctx, s.queries, accountID, tenantID, roomID)
}

func preflightSetRoomArchiveWithQueries(ctx context.Context, queries *store.Queries, accountID, tenantID, roomID string) (httpapi.Room, error) {
	target, err := checkRoomArchivePreconditions(ctx, queries, accountID, tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	return buildRoomArchiveModel(ctx, queries, target.room, target.directPeer, target.directPeerActive, target.directPeerArchived)
}

// SetRoomArchive archives or restores a Room for its owner. Repeating the
// current archive state keeps the existing archived_at timestamp and returns
// the Room without emitting another event.
func (s *Service) SetRoomArchive(ctx context.Context, accountID, roomID string, archived, keepChildSideChats bool) (httpapi.Room, error) {
	return s.SetRoomArchiveWithOptions(ctx, accountID, "", roomID, SetRoomArchiveOptions{
		Archived: archived, KeepChildSideChats: keepChildSideChats,
	})
}

// SetRoomArchiveWithExpectedVersion archives or restores a Room for its owner,
// optionally scoping by tenantID and enforcing expectedStateVersion atomically
// inside the locked write transaction.
func (s *Service) SetRoomArchiveWithExpectedVersion(
	ctx context.Context,
	accountID, tenantID, roomID string,
	archived, keepChildSideChats bool,
	expectedStateVersion string,
) (httpapi.Room, error) {
	return s.SetRoomArchiveWithOptions(ctx, accountID, tenantID, roomID, SetRoomArchiveOptions{
		Archived: archived, KeepChildSideChats: keepChildSideChats, ExpectedStateVersion: expectedStateVersion,
	})
}

// SetRoomArchiveWithOptions archives or restores a Room with optional version
// guard and restore-time atomic Routine pausing inside the same transaction.
func (s *Service) SetRoomArchiveWithOptions(
	ctx context.Context,
	accountID, tenantID, roomID string,
	opts SetRoomArchiveOptions,
) (httpapi.Room, error) {
	opts, err := validateArchiveOptions(opts)
	if err != nil {
		return httpapi.Room{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return httpapi.Room{}, err
	}
	defer tx.Rollback(ctx)
	model, err := s.setRoomArchiveWithOptionsInTx(ctx, tx, accountID, tenantID, roomID, opts)
	if err != nil {
		return httpapi.Room{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return httpapi.Room{}, err
	}
	return model, nil
}

func (s *Service) setRoomArchiveInTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, roomID string,
	archived, keepChildSideChats bool,
	expectedStateVersion string,
) (httpapi.Room, error) {
	return s.setRoomArchiveWithOptionsInTx(ctx, tx, accountID, tenantID, roomID, SetRoomArchiveOptions{
		Archived: archived, KeepChildSideChats: keepChildSideChats, ExpectedStateVersion: expectedStateVersion,
	})
}

func (s *Service) setRoomArchiveWithOptionsInTx(
	ctx context.Context,
	tx pgx.Tx,
	accountID, tenantID, roomID string,
	opts SetRoomArchiveOptions,
) (httpapi.Room, error) {
	opts, err := validateArchiveOptions(opts)
	if err != nil {
		return httpapi.Room{}, err
	}
	archived, keepChildSideChats, expectedStateVersion := opts.Archived, opts.KeepChildSideChats, opts.ExpectedStateVersion
	queries := store.New(tx)
	if s != nil && s.queries != nil {
		queries = s.queries.WithTx(tx)
	}
	if err := roomcreation.LockMembership(ctx, queries, roomID); err != nil {
		return httpapi.Room{}, err
	}
	target, err := checkRoomArchivePreconditions(ctx, queries, accountID, tenantID, roomID)
	if err != nil {
		return httpapi.Room{}, err
	}
	room := target.room
	authority := target.authority
	if expectedStateVersion != "" {
		currentVersion := RoomArchiveStateVersion(roomModel(room, store.Actor{}))
		if !matchesExpectedStateVersion(expectedStateVersion, currentVersion) {
			return httpapi.Room{}, ErrRoomVersionConflict
		}
	}
	if !archived {
		if err := verifyRoomPauseRoutineIDsTx(ctx, queries, room.TenantID, roomID, opts.PauseRoutineIDs); err != nil {
			return httpapi.Room{}, err
		}
	}

	snapshotRoomSeq := room.NextRoomSeq
	var model httpapi.Room
	if room.ArchivedAt.Valid == archived {
		model, err = buildRoomArchiveModel(ctx, queries, room, target.directPeer, target.directPeerActive, target.directPeerArchived)
		if err != nil {
			return httpapi.Room{}, err
		}
	} else {
		now := time.Now().UTC()
		if !archived {
			if err := pauseSelectedRoutinesForRestoreTx(ctx, queries, room.TenantID, roomID, opts.PauseRoutineIDs, opts.KeepRoutinesPaused, now); err != nil {
				return httpapi.Room{}, err
			}
			// Advance past-due recurring Routines and finish expired one-shot
			// Routines before clearing archived_at so scheduler workers never
			// observe stale past-due rows for the restored Room.
			if err := reminder.AdvancePastDueForRestoredRoomTx(ctx, tx, room.TenantID, roomID, now); err != nil {
				return httpapi.Room{}, err
			}
		}
		// Group Side Chat creation and membership mirroring also take the
		// parent membership lock before acquiring the sorted child locks.
		if archived && keepChildSideChats && target.directPeer == nil && !room.ChannelKind.Valid {
			if err := detachGroupSideChats(ctx, queries, room, authority.CallerActorID); err != nil {
				return httpapi.Room{}, err
			}
		} else if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+roomID); err != nil {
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
		model, err = buildRoomArchiveModel(ctx, queries, room, target.directPeer, target.directPeerActive, target.directPeerArchived)
		if err != nil {
			return httpapi.Room{}, err
		}
		seq, err := appendArchiveUpdate(ctx, queries, model, authority.CallerActorID)
		if err != nil {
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
	return model, nil
}

func checkRoomArchivePreconditions(
	ctx context.Context,
	queries *store.Queries,
	accountID, tenantID, roomID string,
) (roomArchiveTarget, error) {
	room, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return roomArchiveTarget{}, err
	}
	if room.DeletionStartedAt.Valid || (tenantID != "" && room.TenantID != tenantID) {
		return roomArchiveTarget{}, pgx.ErrNoRows
	}
	if isThread, err := queries.IsThreadRoom(ctx, roomID); err != nil {
		return roomArchiveTarget{}, err
	} else if isThread {
		return roomArchiveTarget{}, ErrThreadImmutable
	}
	authority, err := queries.GetRoomOwnerAuthority(ctx, store.GetRoomOwnerAuthorityParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return roomArchiveTarget{}, err
	}
	if authority.Role != string(httpapi.Owner) {
		return roomArchiveTarget{}, ErrRoomOwnerRequired
	}
	var (
		directPeer         *store.Actor
		directPeerActive   bool
		directPeerArchived bool
	)
	if isDirect, err := queries.IsDirectRoom(ctx, roomID); err != nil {
		return roomArchiveTarget{}, err
	} else if isDirect {
		// Mirror Room deletion policy: active and archived Direct Rooms, plus
		// Human-Human Direct Rooms, remain immutable; an owner may archive an
		// inactive Direct Room only after its peer Agent is permanently revoked.
		peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
		if peerErr != nil {
			return roomArchiveTarget{}, peerErr
		}
		if peerNotRevoked {
			return roomArchiveTarget{}, ErrDirectRoomImmutable
		}
		if room.SideChatOfRoomID.Valid {
			peer, peerErr := queries.GetSideChatDirectPeerForAccount(ctx, store.GetSideChatDirectPeerForAccountParams{
				RoomID: roomID, AccountID: accountID,
			})
			if peerErr != nil {
				return roomArchiveTarget{}, internal("resolve Side Chat peer", peerErr)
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
				return roomArchiveTarget{}, internal("resolve Direct Room peer", peerErr)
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
		return roomArchiveTarget{}, ErrDirectRoomImmutable
	} else if isChannel, err := queries.IsChannelRoom(ctx, roomID); err != nil {
		return roomArchiveTarget{}, err
	} else if isChannel {
		// Mirror Room deletion policy: active external Channel Rooms (e.g.
		// iMessage) cannot be archived while their peer Agent is not revoked.
		peerNotRevoked, peerErr := queries.DirectRoomPeerIsNotRevoked(ctx, roomID)
		if peerErr != nil {
			return roomArchiveTarget{}, peerErr
		}
		if peerNotRevoked {
			return roomArchiveTarget{}, ErrDirectRoomImmutable
		}
	}
	if managed, err := queries.HasWorkRoomLink(ctx, roomID); err != nil {
		return roomArchiveTarget{}, err
	} else if managed {
		return roomArchiveTarget{}, ErrRoomIsWorkRoom
	}
	return roomArchiveTarget{
		room:               room,
		authority:          authority,
		directPeer:         directPeer,
		directPeerActive:   directPeerActive,
		directPeerArchived: directPeerArchived,
	}, nil
}

func buildRoomArchiveModel(
	ctx context.Context,
	queries *store.Queries,
	current store.Room,
	directPeer *store.Actor,
	directPeerActive, directPeerArchived bool,
) (httpapi.Room, error) {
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

// Detach before enumerating inherited archives so pending wakes stay with
// independent Rooms. Never copy parent membership or recreate a missing epoch.
func detachGroupSideChats(ctx context.Context, queries *store.Queries, parent store.Room, actorID string) error {
	ids, err := queries.ListDetachableGroupSideChatIDs(ctx, store.ListDetachableGroupSideChatIDsParams{
		ParentRoomID: parent.ID, TenantID: parent.TenantID,
	})
	if err != nil {
		return err
	}
	if err := roomcreation.LockMemberships(ctx, queries, ids...); err != nil {
		return err
	}
	// Only the archiving Human's existing membership can change. Lock those
	// rows before any rooms row, in the order returned by the candidate query.
	promote := make(map[string]bool, len(ids))
	for _, id := range ids {
		member, err := queries.GetRoomMemberForUpdate(ctx, store.GetRoomMemberForUpdateParams{
			RoomID: id, ActorID: actorID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrSideChatMembershipRequired
		}
		if err != nil {
			return err
		}
		promote[id] = member.Role != string(httpapi.Owner)
	}
	// Match Room deletion and recap: acquire the mutation fences and then
	// all sequence rows in canonical order before writing any child or parent.
	roomIDs := append(slices.Clone(ids), parent.ID)
	slices.Sort(roomIDs)
	for _, id := range roomIDs {
		if err := queries.AcquireAdvisoryTransactionLock(ctx, "room-mutation|"+id); err != nil {
			return err
		}
	}
	if len(ids) == 0 {
		return nil
	}
	if err := queries.LockTenantDeliveryRooms(ctx, store.LockTenantDeliveryRoomsParams{
		TenantID: parent.TenantID, RoomIds: roomIDs,
	}); err != nil {
		return err
	}
	children, err := queries.DetachActiveGroupSideChats(ctx, store.DetachActiveGroupSideChatsParams{
		ParentRoomID: parent.ID, TenantID: parent.TenantID, ChildIds: ids,
	})
	if err != nil {
		return err
	}
	for _, child := range children {
		if promote[child.ID] {
			if _, err := queries.UpdateRoomMemberRole(ctx, store.UpdateRoomMemberRoleParams{
				RoomID: child.ID, ActorID: actorID, Role: string(httpapi.Owner),
			}); err != nil {
				return err
			}
		}
		creator, err := queries.GetActor(ctx, store.GetActorParams{ID: child.CreatedByActorID, TenantID: child.TenantID})
		if err != nil {
			return err
		}
		if _, err := appendArchiveUpdate(ctx, queries, roomModel(child, creator), actorID); err != nil {
			return err
		}
	}
	return nil
}

func appendArchiveUpdate(ctx context.Context, queries *store.Queries, model httpapi.Room, actorID string) (int64, error) {
	seq, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID: model.TenantId, RoomID: model.Id, EventType: "room.updated",
		ActorID: actorID, ResourceID: model.Id,
		Payload: map[string]any{"kind": "room.updated", "room": model},
	})
	if err != nil {
		return 0, err
	}
	return seq, roomattention.AppendForTenantHumans(ctx, queries, roomattention.RoomSummaryUpdate{
		TenantID: model.TenantId, RoomID: model.Id, RoomSeq: seq, Reason: "room.archive_changed",
	})
}
