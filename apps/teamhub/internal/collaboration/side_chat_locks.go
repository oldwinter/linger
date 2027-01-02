package collaboration

import (
	"context"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// lockSideChatParentRoom acquires the parent Room's membership advisory lock
// before any membership row read or Agent authority lock, serializing Side Chat
// creation with concurrent member removal, participation leave, and Room
// deletion under the canonical room-membership -> agent-authority -> row-lock
// hierarchy.
func lockSideChatParentRoom(ctx context.Context, queries *store.Queries, roomID string) error {
	if strings.TrimSpace(roomID) == "" {
		return pgx.ErrNoRows
	}
	return roomcreation.LockMembership(ctx, queries, roomID)
}

// lockSideChatParentAndChildRooms acquires room-membership advisory locks in
// strict parent -> verified-child order before any FOR KEY SHARE or FOR UPDATE
// membership row lock. Verifying the parent-child relationship via a lock-free
// rooms lookup prevents swapped or unrelated Room IDs from inverting the global
// parent -> child lock hierarchy.
func lockSideChatParentAndChildRooms(ctx context.Context, queries *store.Queries, parentRoomID, sideChatID string) error {
	if strings.TrimSpace(parentRoomID) == "" || strings.TrimSpace(sideChatID) == "" {
		return pgx.ErrNoRows
	}
	if err := roomcreation.LockMembership(ctx, queries, parentRoomID); err != nil {
		return err
	}
	child, err := queries.GetRoomByID(ctx, sideChatID)
	if err != nil {
		return err
	}
	if !child.SideChatOfRoomID.Valid || child.SideChatOfRoomID.String != parentRoomID || child.DeletionStartedAt.Valid {
		return pgx.ErrNoRows
	}
	return roomcreation.LockMembership(ctx, queries, sideChatID)
}

func isDirectParentRoom(room store.Room) bool {
	return room.DirectHumanActorID.Valid && room.DirectAgentActorID.Valid &&
		!room.ParentRoomID.Valid && !room.SideChatOfRoomID.Valid
}

func authorizeSideChatParentRoom(ctx context.Context, queries *store.Queries, accountID, roomID string) (store.Room, store.Actor, bool, error) {
	parent, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: roomID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, false, err
	}
	if parent.DeletionStartedAt.Valid {
		return store.Room{}, store.Actor{}, false, pgx.ErrNoRows
	}
	if parent.ParentRoomID.Valid || parent.SideChatOfRoomID.Valid {
		return store.Room{}, store.Actor{}, false, ErrSideChatParentNotDirect
	}
	human, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: parent.TenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, false, internal("load Side Chat caller", err)
	}
	return parent, human, isDirectParentRoom(parent), nil
}

// applyInheritedDepartedSideChatStates mirrors parent-Room departure into a
// newly created group standard Side Chat with left_room_seq=0 so departed
// Humans and their AnotherMe Agents cannot read, write, or wake on any message
// created in the Side Chat while absent, while keeping membership intact for
// a later parent rejoin.
func applyInheritedDepartedSideChatStates(
	ctx context.Context,
	queries *store.Queries,
	sideChatID string,
	departedParentLeftAt map[string]pgtype.Timestamptz,
) error {
	if len(departedParentLeftAt) == 0 {
		return nil
	}
	actorIDs := make([]string, 0, len(departedParentLeftAt))
	for actorID := range departedParentLeftAt {
		actorIDs = append(actorIDs, actorID)
	}
	slices.Sort(actorIDs)
	for _, actorID := range actorIDs {
		if err := queries.SetSideChatInheritedDepartedState(ctx, store.SetSideChatInheritedDepartedStateParams{
			LeftAt:  departedParentLeftAt[actorID],
			RoomID:  sideChatID,
			ActorID: actorID,
		}); err != nil {
			return err
		}
	}
	return nil
}

// lockAndAuthorizeSideChatUpdate acquires parent -> verified-child membership
// advisory locks before authorizing caller membership, active participation,
// and archive preconditions for UpdateSideChat.
func lockAndAuthorizeSideChatUpdate(
	ctx context.Context,
	queries *store.Queries,
	accountID, roomID, sideChatID string,
	promote, setArchived, archivedValue bool,
) (store.Room, store.Actor, store.Room, error) {
	if err := lockSideChatParentAndChildRooms(ctx, queries, roomID, sideChatID); err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, err
	}
	parent, human, _, err := authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
	if err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, err
	}
	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != parent.ID || sideChat.DeletionStartedAt.Valid {
		return store.Room{}, store.Actor{}, store.Room{}, pgx.ErrNoRows
	}
	if sideChat.SideChatKind == string(httpapi.Btw) {
		if sideChat.OwnerHumanActorID.String != human.ID {
			return store.Room{}, store.Actor{}, store.Room{}, pgx.ErrNoRows
		}
		if promote {
			return store.Room{}, store.Actor{}, store.Room{}, ErrSideChatInvalidInput
		}
	} else if parent.ChannelKind.Valid {
		return store.Room{}, store.Actor{}, store.Room{}, ErrSideChatParentNotDirect
	}
	if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) || !roomParticipationAllowed(ctx, queries, accountID, sideChat.ID) {
		return store.Room{}, store.Actor{}, store.Room{}, ErrRoomParticipationLeft
	}
	if parent.ArchivedAt.Valid && ((setArchived && !archivedValue) || promote) {
		return store.Room{}, store.Actor{}, store.Room{}, ErrRoomArchived
	}
	return parent, human, sideChat, nil
}

// lockAndAuthorizeSideChatDelete acquires parent -> verified-child membership
// advisory locks before verifying ownership, active participation, and /btw
// mutability for DeleteSideChat.
func lockAndAuthorizeSideChatDelete(
	ctx context.Context,
	queries *store.Queries,
	accountID, roomID, sideChatID string,
) (store.Room, error) {
	if err := lockSideChatParentAndChildRooms(ctx, queries, roomID, sideChatID); err != nil {
		return store.Room{}, err
	}
	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != roomID || sideChat.DeletionStartedAt.Valid {
		return store.Room{}, pgx.ErrNoRows
	}
	human, err := queries.GetHumanActor(ctx, store.GetHumanActorParams{
		TenantID: sideChat.TenantID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, internal("load Side Chat deleter", err)
	}
	if sideChat.SideChatKind == string(httpapi.Btw) && sideChat.OwnerHumanActorID.String != human.ID {
		return store.Room{}, pgx.ErrNoRows
	}
	if !roomParticipationAllowed(ctx, queries, accountID, roomID) || !roomParticipationAllowed(ctx, queries, accountID, sideChat.ID) {
		return store.Room{}, ErrRoomParticipationLeft
	}
	if sideChat.SideChatKind != string(httpapi.Btw) {
		return store.Room{}, ErrDirectRoomImmutable
	}
	return sideChat, nil
}

// lockAndAuthorizeSideChatRecap acquires parent -> verified-child membership
// advisory locks before checking parent existence, active participation, and
// archived state so RecapSideChat serializes with DeleteRoom(parent) and
// SetRoomArchive(parent, true).
func lockAndAuthorizeSideChatRecap(
	ctx context.Context,
	queries *store.Queries,
	accountID, roomID, sideChatID string,
	wantSteer bool,
) (store.Room, store.Actor, store.Room, bool, bool, error) {
	if err := lockSideChatParentAndChildRooms(ctx, queries, roomID, sideChatID); err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, err
	}
	parent, human, isDirect, err := authorizeSideChatParentRoom(ctx, queries, accountID, roomID)
	if err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, err
	}
	if !roomParticipationAllowed(ctx, queries, accountID, parent.ID) {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, ErrRoomParticipationLeft
	}
	if parent.ArchivedAt.Valid {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, ErrRoomArchived
	}
	sideChat, err := queries.GetRoomForAccount(ctx, store.GetRoomForAccountParams{
		ID: sideChatID, AccountID: textValue(accountID),
	})
	if err != nil {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, err
	}
	if !sideChat.SideChatOfRoomID.Valid || sideChat.SideChatOfRoomID.String != parent.ID || sideChat.DeletionStartedAt.Valid {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, pgx.ErrNoRows
	}
	if !roomParticipationAllowed(ctx, queries, accountID, sideChat.ID) {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, ErrRoomParticipationLeft
	}
	isBtw := sideChat.SideChatKind == string(httpapi.Btw)
	if isBtw {
		if sideChat.OwnerHumanActorID.String != human.ID {
			return store.Room{}, store.Actor{}, store.Room{}, false, false, pgx.ErrNoRows
		}
	} else if parent.ChannelKind.Valid {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, ErrSideChatParentNotDirect
	}
	if !isBtw && !isDirect && wantSteer {
		return store.Room{}, store.Actor{}, store.Room{}, false, false, ErrSideChatInvalidInput
	}
	return parent, human, sideChat, isDirect, isBtw, nil
}
