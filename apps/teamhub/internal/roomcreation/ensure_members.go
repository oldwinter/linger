package roomcreation

import (
	"context"
	"slices"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// LockMembership serializes membership reads and writes with the Human Room API.
func LockMembership(ctx context.Context, queries *store.Queries, roomID string) error {
	if roomID == "" {
		return ErrInvalid
	}
	return queries.AcquireAdvisoryTransactionLock(ctx, "room-membership|"+roomID)
}

// LockMemberships acquires multiple Room membership locks in the single global
// canonical hierarchy order: top-level Rooms first, then child Side Chats, then
// child Threads, with ties broken by room ID ascending. Every transaction that
// can hold more than one room-membership advisory lock must use this helper so
// concurrent operations cannot invert parent -> child lock ordering.
func LockMemberships(ctx context.Context, queries *store.Queries, roomIDs ...string) error {
	unique := make([]string, 0, len(roomIDs))
	for _, roomID := range roomIDs {
		if roomID == "" {
			return ErrInvalid
		}
		unique = append(unique, roomID)
	}
	slices.Sort(unique)
	unique = slices.Compact(unique)
	if len(unique) == 0 {
		return nil
	}
	if len(unique) == 1 {
		return LockMembership(ctx, queries, unique[0])
	}
	ordered, err := queries.ListRoomIDsInCanonicalLockOrder(ctx, unique)
	if err != nil {
		return err
	}
	locked := make(map[string]struct{}, len(unique))
	for _, roomID := range ordered {
		if roomID == "" {
			continue
		}
		if _, seen := locked[roomID]; seen {
			continue
		}
		locked[roomID] = struct{}{}
		if err := LockMembership(ctx, queries, roomID); err != nil {
			return err
		}
	}
	// Preserve determinism for any requested ID absent from rooms (for example
	// nonexistent or purged IDs) after all persisted Rooms have been locked.
	for _, roomID := range unique {
		if _, seen := locked[roomID]; seen {
			continue
		}
		locked[roomID] = struct{}{}
		if err := LockMembership(ctx, queries, roomID); err != nil {
			return err
		}
	}
	return nil
}
