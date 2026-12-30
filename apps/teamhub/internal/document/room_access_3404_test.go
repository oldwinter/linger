package document

import (
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestRoomDocumentAccess3404UsesSQLCQueries(t *testing.T) {
	t.Parallel()

	uploadSpy := &stubDocumentAccessDBTX{row: stubDocumentAccessRow{err: pgx.ErrNoRows}}
	if _, _, _, err := resolveUploadOwner(t.Context(), uploadSpy, "acct_1", nil, uploadDocumentTarget{
		Kind:      uploadDocumentContextRoom,
		ContextID: "room_1",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("resolveUploadOwner(room, ErrNoRows) err=%v want ErrNotFound", err)
	}
	if !strings.Contains(uploadSpy.sql, "-- name: LockParticipatingRoomForDocumentUpload :one") {
		t.Fatalf("resolveUploadOwner(room) did not execute LockParticipatingRoomForDocumentUpload:\n%s", uploadSpy.sql)
	}

	createSpy := &stubDocumentAccessDBTX{row: stubDocumentAccessRow{err: pgx.ErrNoRows}}
	if _, _, err := resolveCreateOwner(t.Context(), createSpy, "acct_1", "tenant_1", nil, "room_1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("resolveCreateOwner(room, ErrNoRows) err=%v want ErrNotFound", err)
	}
	if !strings.Contains(createSpy.sql, "-- name: GetParticipatingRoomForDocumentCreate :one") {
		t.Fatalf("resolveCreateOwner(room) did not execute GetParticipatingRoomForDocumentCreate:\n%s", createSpy.sql)
	}
}
