package voice

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
)

type fakeHideMeetingRow struct {
	found bool
	err   error
}

func (r fakeHideMeetingRow) Scan(dest ...any) error {
	if r.err != nil {
		return r.err
	}
	*(dest[0].(*bool)) = r.found
	return nil
}

type fakeHideMeetingTx struct {
	pgx.Tx
	events []string
}

func (tx *fakeHideMeetingTx) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	if strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock ") {
		tx.events = append(tx.events, "lock:"+args[0].(string))
		return pgconn.NewCommandTag("SELECT 1"), nil
	}
	return pgconn.NewCommandTag(""), fmt.Errorf("unexpected Exec SQL: %s", sql)
}

func (tx *fakeHideMeetingTx) QueryRow(_ context.Context, sql string, _ ...any) pgx.Row {
	if strings.Contains(sql, "-- name: HideMeeting ") {
		tx.events = append(tx.events, "hide_meeting")
		return fakeHideMeetingRow{found: true}
	}
	return fakeHideMeetingRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
}

func TestHideMeetingAcquiresSharedMeetingWorkspaceLock(t *testing.T) {
	t.Parallel()

	tx := &fakeHideMeetingTx{}
	svc := &Service{
		hideMeetingTx: func(_ context.Context, fn func(pgx.Tx) error) error {
			return fn(tx)
		},
	}

	found, err := svc.HideMeeting(context.Background(), "tenant_1", "actor_1", "cap_1")
	if err != nil || !found {
		t.Fatalf("HideMeeting = (%v, %v), want (true, nil)", found, err)
	}
	want := []string{
		"lock:" + meetingworkspace.MutationLockKey("tenant_1", "actor_1", "cap_1"),
		"hide_meeting",
	}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("HideMeeting event order = %v, want %v", tx.events, want)
	}
}
