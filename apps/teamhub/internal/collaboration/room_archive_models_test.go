package collaboration

import (
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRoomModelsExposeArchivedAt(t *testing.T) {
	archivedAt := time.Date(2026, time.May, 1, 12, 30, 0, 0, time.UTC)
	creator := store.Actor{
		ID:          "actor_1",
		TenantID:    "tenant_1",
		Kind:        "user",
		DisplayName: "Alice",
	}

	archivedRoom := roomModel(store.Room{
		ID:               "room_1",
		TenantID:         "tenant_1",
		Name:             "Archived Room",
		CreatedByActorID: creator.ID,
		ArchivedAt:       pgtype.Timestamptz{Time: archivedAt, Valid: true},
	}, creator)
	if archivedRoom.ArchivedAt == nil || !archivedRoom.ArchivedAt.Equal(archivedAt) {
		t.Fatalf("roomModel archived_at=%v want=%v", archivedRoom.ArchivedAt, archivedAt)
	}

	activeRoom := roomModel(store.Room{
		ID:               "room_2",
		TenantID:         "tenant_1",
		Name:             "Active Room",
		CreatedByActorID: creator.ID,
	}, creator)
	if activeRoom.ArchivedAt != nil {
		t.Fatalf("active roomModel archived_at=%v want=nil", activeRoom.ArchivedAt)
	}

	listItem := roomListItemModel(store.ListRoomsForTenantAccountRow{
		ID:               "room_1",
		TenantID:         "tenant_1",
		Name:             "Archived Room",
		CreatedByActorID: creator.ID,
		ArchivedAt:       pgtype.Timestamptz{Time: archivedAt, Valid: true},
	}, creator)
	if listItem.ArchivedAt == nil || !listItem.ArchivedAt.Equal(archivedAt) {
		t.Fatalf("roomListItemModel archived_at=%v want=%v", listItem.ArchivedAt, archivedAt)
	}
}
