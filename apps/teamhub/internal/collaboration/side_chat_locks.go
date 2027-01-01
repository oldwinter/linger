package collaboration

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomcreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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
