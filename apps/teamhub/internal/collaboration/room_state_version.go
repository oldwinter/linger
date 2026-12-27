package collaboration

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

// ErrRoomVersionConflict reports that a Room's live state drifted after the
// caller's dry-run plan state version was computed.
var ErrRoomVersionConflict = errors.New("room state changed since expected state version was computed")

// RoomUpdateStateVersion computes the deterministic state version token used by
// Room metadata updates (including Description, Name, UpdatedAt, and ArchivedAt).
func RoomUpdateStateVersion(room httpapi.Room) string {
	archivedAt := ""
	if room.ArchivedAt != nil {
		archivedAt = room.ArchivedAt.UTC().Format(time.RFC3339Nano)
	}
	description := ""
	if room.Description != nil {
		description = *room.Description
	}
	payload := strings.Join([]string{
		room.Id,
		room.TenantId,
		room.Name,
		description,
		room.UpdatedAt.UTC().Format(time.RFC3339Nano),
		archivedAt,
	}, "\x00")
	sum := sha256.Sum256([]byte(payload))
	return "roomupd1:" + hex.EncodeToString(sum[:16])
}

// RoomArchiveStateVersion computes the deterministic state version token used
// by Room archive and unarchive operations.
func RoomArchiveStateVersion(room httpapi.Room) string {
	archivedAt := ""
	if room.ArchivedAt != nil {
		archivedAt = room.ArchivedAt.UTC().Format(time.RFC3339Nano)
	}
	payload := strings.Join([]string{
		room.Id,
		room.TenantId,
		room.Name,
		room.UpdatedAt.UTC().Format(time.RFC3339Nano),
		archivedAt,
	}, "\x00")
	sum := sha256.Sum256([]byte(payload))
	return "roomarc1:" + hex.EncodeToString(sum[:16])
}

func matchesExpectedStateVersion(expected, current string) bool {
	if expected == "" {
		return true
	}
	return current != "" && subtle.ConstantTimeCompare([]byte(expected), []byte(current)) == 1
}
