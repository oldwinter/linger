package document

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type stubDocumentAccessRow struct {
	err error
}

func (r stubDocumentAccessRow) Scan(...any) error { return r.err }

type stubDocumentAccessDBTX struct {
	sql  string
	args []any
	row  pgx.Row
}

func (s *stubDocumentAccessDBTX) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	s.sql, s.args = sql, args
	return pgconn.CommandTag{}, errors.New("unexpected exec")
}

func (s *stubDocumentAccessDBTX) Query(_ context.Context, sql string, args ...any) (pgx.Rows, error) {
	s.sql, s.args = sql, args
	return nil, errors.New("unexpected query")
}

func (s *stubDocumentAccessDBTX) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	s.sql, s.args = sql, args
	return s.row
}

func TestHumanVisibleWorkItemGuard3300Invariants(t *testing.T) {
	t.Parallel()

	sqlPath := filepath.Join("..", "store", "queries", "document_work_item_access.sql")
	rawSQL, err := os.ReadFile(sqlPath)
	if err != nil {
		t.Fatalf("read %s: %v", sqlPath, err)
	}
	querySQL := string(rawSQL)

	for _, want := range []string{
		"-- name: LockActiveDocumentOwnerForBinding :one",
		"-- name: LockVisibleWorkItemForDocumentBinding :one",
		"-- name: LockVisibleWorkItemForDocumentUpload :one",
		"enterprise_memberships em",
		"em.status IN ('suspended', 'offboarded')",
		"item.kind <> 'task'",
		"task_room.deleted_at IS NULL",
		"task_room.deletion_started_at IS NULL",
		"task_access_room.id = COALESCE(task_room.parent_room_id, task_room.id)",
		"task_access_room.deleted_at IS NULL",
		"task_access_room.deletion_started_at IS NULL",
		"task_access_room.parent_room_id IS NULL",
		"room_actor_participating(task_access_room.id,",
		"COALESCE(task_registration.user_artifact_owner_actor_id, task_registration.represented_human_actor_id, task_registration.created_by_actor_id)",
		"FOR NO KEY UPDATE OF document",
		"FOR SHARE OF item",
		"FOR KEY SHARE OF item",
	} {
		if !strings.Contains(querySQL, want) {
			t.Fatalf("document_work_item_access.sql missing %q", want)
		}
	}

	for _, file := range []string{"bindings.go", "upload.go"} {
		src, err := os.ReadFile(file)
		if err != nil {
			t.Fatalf("read %s: %v", file, err)
		}
		text := string(src)
		for _, forbidden := range []string{"humanVisibleWorkItemSQL", "humanEnterpriseMembershipActiveSQL"} {
			if strings.Contains(text, forbidden) {
				t.Fatalf("%s must not contain handwritten SQL helper %q", file, forbidden)
			}
		}
	}

	spy := &stubDocumentAccessDBTX{row: stubDocumentAccessRow{err: pgx.ErrNoRows}}
	_, _, _, err = resolveUploadOwner(t.Context(), spy, "acct_1", nil, uploadDocumentTarget{
		Kind:      uploadDocumentContextTask,
		ContextID: "wi_1",
	})
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("resolveUploadOwner(task, ErrNoRows) err=%v, want ErrNotFound", err)
	}
	if !strings.Contains(spy.sql, "-- name: LockVisibleWorkItemForDocumentUpload :one") {
		t.Fatalf("resolveUploadOwner(task) did not execute sqlc LockVisibleWorkItemForDocumentUpload query:\n%s", spy.sql)
	}
}
