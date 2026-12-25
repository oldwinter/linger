package collaboration

import (
	"context"
	"errors"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomMembersChanged requires another audience review before committing this message.
var ErrRoomMembersChanged = errors.New("room membership changed")

// Check after idempotency replay, under the Room membership lock. A rejoin
// changes joined_at even when the set of Actor IDs has stayed the same.
func checkReviewedMembership(ctx context.Context, queries *store.Queries, accountID, roomID string, request httpapi.MessageCreateRequest) error {
	if request.ExpectedMembership == nil {
		return nil
	}
	rows, err := queries.ListRoomMembersForAccount(ctx, store.ListRoomMembersForAccountParams{
		AccountID: accountID, RoomID: roomID, PageLimit: int32(len(*request.ExpectedMembership) + 1),
	})
	if err != nil {
		return err
	}
	if !matchesReviewedRoster(rows, request) {
		return ErrRoomMembersChanged
	}
	return nil
}

func matchesReviewedRoster(rows []store.ListRoomMembersForAccountRow, request httpapi.MessageCreateRequest) bool {
	expected := *request.ExpectedMembership
	if len(rows) == 0 || len(rows) != len(expected) {
		return false
	}
	current := make(map[string]store.ListRoomMembersForAccountRow, len(rows))
	for _, row := range rows {
		current[row.ActorID] = row
	}
	for _, member := range expected {
		row, ok := current[member.ActorId]
		if !ok || !row.JoinedAt.Time.Equal(member.JoinedAt) {
			return false
		}
		delete(current, member.ActorId)
	}
	return true
}
