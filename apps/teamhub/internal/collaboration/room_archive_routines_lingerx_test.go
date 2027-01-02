package collaboration

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type sliceRows struct {
	pgx.Rows
	rows [][]any
	idx  int
	noop bool
}

func (r *sliceRows) Close()     {}
func (r *sliceRows) Err() error { return nil }
func (r *sliceRows) Next() bool {
	if r.idx >= len(r.rows) {
		return false
	}
	r.idx++
	return true
}

func (r *sliceRows) Scan(dest ...any) error {
	if r.noop {
		return nil
	}
	row := r.rows[r.idx-1]
	if len(dest) != len(row) {
		return fmt.Errorf("scan count mismatch: got %d want %d", len(dest), len(row))
	}
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = row[i].(string)
		case *bool:
			*d = row[i].(bool)
		case *int16:
			*d = row[i].(int16)
		case *int32:
			*d = row[i].(int32)
		case *int64:
			*d = row[i].(int64)
		case *[]byte:
			*d = row[i].([]byte)
		case *[]string:
			*d = row[i].([]string)
		case *time.Time:
			*d = row[i].(time.Time)
		case *pgtype.Text:
			*d = row[i].(pgtype.Text)
		case *pgtype.Int4:
			*d = row[i].(pgtype.Int4)
		case *pgtype.Timestamptz:
			*d = row[i].(pgtype.Timestamptz)
		default:
			return fmt.Errorf("unsupported scan dest %T", dstType(dest[i]))
		}
	}
	return nil
}

func dstType(v any) any { return v }

type fakeListenerRow struct {
	id, tenantID, roomID, routineID string
	pollNextAt                      pgtype.Timestamptz
}

type archiveRoutinesFakeDB struct {
	*roomLifecycleFakeDB
	reminders        map[string]*store.RoomReminder
	listeners        map[string]*fakeListenerRow
	enqueuedJobCount int
}

func newArchiveRoutinesFakeDB(archived bool) *archiveRoutinesFakeDB {
	base := newRoomLifecycleFakeDB()
	if archived {
		base.room.ArchivedAt = pgtype.Timestamptz{Time: time.Now().UTC().Add(-2 * time.Hour), Valid: true}
		base.room.ArchivedByActorID = pgtype.Text{String: "actor_owner", Valid: true}
	}
	return &archiveRoutinesFakeDB{
		roomLifecycleFakeDB: base,
		reminders:           make(map[string]*store.RoomReminder),
		listeners:           make(map[string]*fakeListenerRow),
	}
}

func (db *archiveRoutinesFakeDB) addReminder(r store.RoomReminder) {
	cp := r
	db.reminders[r.ID] = &cp
}

func (db *archiveRoutinesFakeDB) addListener(l fakeListenerRow) {
	cp := l
	db.listeners[l.id] = &cp
}

func reminderRowValues(r store.RoomReminder) []any {
	return []any{
		r.ID, r.TenantID, r.RoomID, r.CreatedByActorID, r.Instruction, r.MentionActorID,
		r.CadenceKind, r.Timezone, r.Hour, r.Minute, r.Enabled, r.NextRunAt, r.Revision,
		r.CreatedAt, r.UpdatedAt, r.Name, r.Weekdays, r.TemplateAgentActorID, r.TemplateRoutineKey,
		r.Trigger, r.RunAt, r.TrackingItemID, r.TrackingPurpose, r.IntervalMinutes, r.CronExpression,
		r.ModelOverride, r.PrecheckCommand, r.WaitEventSource, r.WaitEventKey, r.WaitEventKinds,
		r.LastFireStatus, r.LastFireAt, r.LastFireDetail, r.WorkItemID, r.ReasoningEffortOverride,
		r.MissedRunGraceMinutes, r.RunsInMode, r.ResultsToMode, r.EventRules, r.EventOwnerActorID,
		r.QuietWhenUnchanged, r.FailLoudOnMissingSource, r.LastQuietRunAt, r.EventUpgradeDismissedAt,
		r.EventUpgradeRollbackCadence, r.Rrule, r.RruleDtstart, r.RruleFireCount, r.ResultsToTarget,
		r.ResultsToOwnerActorID, r.ResultsToBindingSnapshot,
	}
}

func (*archiveRoutinesFakeDB) Conn() *pgx.Conn { return nil }

func (db *archiveRoutinesFakeDB) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: PauseRoomRemindersForRestore "):
		tenantID, roomID, ids := args[0].(string), args[1].(string), args[2].([]string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "pause_reminders")
		var count int64
		for _, id := range ids {
			row, ok := db.reminders[id]
			if !ok || row.TenantID != tenantID || row.RoomID != roomID || !row.Enabled {
				continue
			}
			row.Enabled, row.NextRunAt = false, pgtype.Timestamptz{}
			row.Revision++
			count++
		}
		db.mu.Unlock()
		return pgconn.NewCommandTag(fmt.Sprintf("UPDATE %d", count)), nil
	case strings.Contains(sql, "-- name: PauseRoomRoutineListenersForRestore "):
		tenantID, roomID, ids := args[0].(string), args[1].(string), args[2].([]string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "pause_listeners")
		for _, l := range db.listeners {
			if l.tenantID == tenantID && l.roomID == roomID && slices.Contains(ids, l.routineID) {
				l.pollNextAt = pgtype.Timestamptz{}
			}
		}
		db.mu.Unlock()
		return pgconn.NewCommandTag("UPDATE 1"), nil
	case strings.Contains(sql, "-- name: ResumeArchivedRoomRoutineListeners "):
		roomID, tenantID := args[0].(string), args[1].(string)
		now := time.Now().UTC()
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "resume_listeners")
		for _, l := range db.listeners {
			if l.tenantID == tenantID && l.roomID == roomID && l.pollNextAt.Valid && l.pollNextAt.Time.Before(now) {
				l.pollNextAt = pgtype.Timestamptz{Time: now, Valid: true}
			}
		}
		db.mu.Unlock()
		return pgconn.NewCommandTag("UPDATE 1"), nil
	case strings.Contains(sql, "-- name: RecordRoomReminderFireOutcome "):
		status, firedAt, detail, id := args[0].(string), args[1].(pgtype.Timestamptz), args[2].(string), args[3].(string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "record_fire_outcome:"+id)
		if row, ok := db.reminders[id]; ok {
			row.LastFireStatus = pgtype.Text{String: status, Valid: true}
			row.LastFireAt = firedAt
			row.LastFireDetail = detail
		}
		db.mu.Unlock()
		return pgconn.NewCommandTag("UPDATE 1"), nil
	case strings.Contains(sql, "river_job") || strings.Contains(sql, "pg_advisory_xact_lock"):
		db.mu.Lock()
		db.enqueuedJobCount++
		db.mu.Unlock()
		return pgconn.NewCommandTag("INSERT 0 1"), nil
	default:
		return db.roomLifecycleFakeDB.Exec(ctx, sql, args...)
	}
}

func (db *archiveRoutinesFakeDB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListRoomReminderIDsBySelection "):
		tenantID, roomID, ids := args[0].(string), args[1].(string), args[2].([]string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "verify_selection")
		var rows [][]any
		for _, id := range ids {
			if row, ok := db.reminders[id]; ok && row.TenantID == tenantID && row.RoomID == roomID {
				rows = append(rows, []any{row.ID})
			}
		}
		db.mu.Unlock()
		return &sliceRows{rows: rows}, nil
	case strings.Contains(sql, "-- name: ListEnabledRoomRemindersForRestore "):
		roomID, tenantID := args[0].(string), args[1].(string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "list_enabled_for_restore")
		var ids []string
		for id, row := range db.reminders {
			if row.TenantID == tenantID && row.RoomID == roomID && row.Enabled {
				ids = append(ids, id)
			}
		}
		slices.Sort(ids)
		rows := make([][]any, 0, len(ids))
		for _, id := range ids {
			rows = append(rows, reminderRowValues(*db.reminders[id]))
		}
		db.mu.Unlock()
		return &sliceRows{rows: rows}, nil
	case strings.Contains(sql, "river_job"):
		db.mu.Lock()
		db.enqueuedJobCount++
		db.mu.Unlock()
		return &sliceRows{rows: [][]any{{}}, noop: true}, nil
	default:
		return db.roomLifecycleFakeDB.Query(ctx, sql, args...)
	}
}

func (db *archiveRoutinesFakeDB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	switch {
	case strings.Contains(sql, "-- name: FinishRoomReminderSchedule "):
		id := args[0].(string)
		db.mu.Lock()
		defer db.mu.Unlock()
		db.sqlLog = append(db.sqlLog, "finish_schedule:"+id)
		row, ok := db.reminders[id]
		if !ok || !row.Enabled {
			return fakeRow{err: pgx.ErrNoRows}
		}
		row.Enabled, row.NextRunAt = false, pgtype.Timestamptz{}
		row.Revision++
		return fakeRow{values: reminderRowValues(*row)}
	case strings.Contains(sql, "-- name: AdvanceRoomReminderSchedule "):
		nextRunAt, id := args[0].(pgtype.Timestamptz), args[1].(string)
		db.mu.Lock()
		defer db.mu.Unlock()
		db.sqlLog = append(db.sqlLog, "advance_schedule:"+id)
		row, ok := db.reminders[id]
		if !ok || !row.Enabled {
			return fakeRow{err: pgx.ErrNoRows}
		}
		row.NextRunAt = nextRunAt
		return fakeRow{values: reminderRowValues(*row)}
	case strings.Contains(sql, "PGGetProductAndVersion") || strings.Contains(sql, "server_version_num"):
		return fakeRow{values: []any{"postgres", int32(170000), false}}
	case strings.Contains(sql, "river_job"):
		db.mu.Lock()
		db.enqueuedJobCount++
		db.mu.Unlock()
		now := time.Now().UTC()
		return fakeRow{values: []any{
			int64(1), []byte(`{}`), int16(0), time.Time{}, now, []byte(`[]`),
			"reminder.fire", int16(3), []byte(`{}`), int16(1), "default", now, "scheduled", []string{}, []byte(nil),
		}}
	default:
		return db.roomLifecycleFakeDB.QueryRow(ctx, sql, args...)
	}
}

func makeDailyReminder(id, roomID string, enabled bool, nextRunAt time.Time, rev int64) store.RoomReminder {
	r := store.RoomReminder{
		ID: id, TenantID: "tenant_1", RoomID: roomID, Name: id,
		CadenceKind: pgtype.Text{String: "daily", Valid: true}, Timezone: "UTC",
		Hour: pgtype.Int4{Int32: 9, Valid: true}, Minute: pgtype.Int4{Int32: 0, Valid: true},
		Enabled: enabled, Revision: rev,
	}
	if enabled {
		r.NextRunAt = pgtype.Timestamptz{Time: nextRunAt, Valid: true}
	}
	return r
}

func TestRoomArchivePreservesTwoBitRoutineState(t *testing.T) {
	t.Parallel()
	db := newArchiveRoutinesFakeDB(false)
	db.addReminder(makeDailyReminder("routine_active", "room_1", true, time.Now().UTC().Add(3*time.Hour), 1))
	db.addReminder(makeDailyReminder("routine_manual_paused", "room_1", false, time.Time{}, 3))

	svc := &Service{}
	model, err := svc.setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{Archived: true})
	if err != nil || model.ArchivedAt == nil {
		t.Fatalf("archive room failed: model=%+v err=%v", model, err)
	}
	if !db.reminders["routine_active"].Enabled || db.reminders["routine_active"].Revision != 1 {
		t.Fatalf("active routine state drifted on archive: %+v", db.reminders["routine_active"])
	}
	if db.reminders["routine_manual_paused"].Enabled || db.reminders["routine_manual_paused"].Revision != 3 {
		t.Fatalf("manually paused routine drifted on archive: %+v", db.reminders["routine_manual_paused"])
	}
}

func TestRoomRestoreSelectivePauseIsAtomicAndOrderedBeforeAdvance(t *testing.T) {
	t.Parallel()
	db := newArchiveRoutinesFakeDB(true)
	now := time.Now().UTC()
	past, future := now.Add(-30*time.Minute), now.Add(2*time.Hour)

	db.addReminder(makeDailyReminder("routine_resume", "room_1", true, past, 1))
	db.addReminder(makeDailyReminder("routine_pause", "room_1", true, future, 2))
	db.addReminder(makeDailyReminder("routine_manual_paused", "room_1", false, time.Time{}, 4))
	db.addReminder(store.RoomReminder{
		ID: "routine_expired_once", TenantID: "tenant_1", RoomID: "room_1", Name: "Expired Once",
		CadenceKind: pgtype.Text{String: "once", Valid: true}, Timezone: "UTC",
		RunAt: pgtype.Timestamptz{Time: past, Valid: true}, Enabled: true,
		NextRunAt: pgtype.Timestamptz{Time: past, Valid: true}, Revision: 1,
	})
	db.addListener(fakeListenerRow{id: "lstr_pause", tenantID: "tenant_1", roomID: "room_1", routineID: "routine_pause", pollNextAt: pgtype.Timestamptz{Time: past, Valid: true}})
	db.addListener(fakeListenerRow{id: "lstr_resume", tenantID: "tenant_1", roomID: "room_1", routineID: "routine_resume", pollNextAt: pgtype.Timestamptz{Time: past, Valid: true}})

	svc := &Service{}
	model, err := svc.setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{
		Archived:        false,
		PauseRoutineIDs: []string{"routine_pause", "routine_pause"},
	})
	if err != nil || model.ArchivedAt != nil {
		t.Fatalf("selective restore failed: model=%+v err=%v", model, err)
	}
	if p := db.reminders["routine_pause"]; p.Enabled || p.NextRunAt.Valid || p.Revision != 3 {
		t.Fatalf("routine_pause not paused cleanly: %+v", p)
	}
	if db.listeners["lstr_pause"].pollNextAt.Valid {
		t.Fatalf("paused routine listener stayed armed: %+v", db.listeners["lstr_pause"])
	}
	if r := db.reminders["routine_resume"]; !r.Enabled || !r.NextRunAt.Valid || !r.NextRunAt.Time.After(now) {
		t.Fatalf("routine_resume did not advance cleanly: %+v", r)
	}
	if !db.listeners["lstr_resume"].pollNextAt.Valid {
		t.Fatalf("resumed routine listener was not re-armed")
	}
	if e := db.reminders["routine_expired_once"]; e.Enabled || e.NextRunAt.Valid || e.LastFireStatus.String != "skipped_closed" {
		t.Fatalf("expired once routine not closed cleanly: %+v", e)
	}
	if m := db.reminders["routine_manual_paused"]; m.Enabled || m.Revision != 4 {
		t.Fatalf("manual paused routine modified: %+v", m)
	}

	pauseIdx := slices.Index(db.sqlLog, "pause_reminders")
	listIdx := slices.Index(db.sqlLog, "list_enabled_for_restore")
	archiveIdx := slices.Index(db.sqlLog, "set_room_archive")
	if pauseIdx < 0 || listIdx < 0 || archiveIdx < 0 || !(pauseIdx < listIdx && listIdx < archiveIdx) {
		t.Fatalf("expected pause < list_enabled_for_restore < set_room_archive, got %v", db.sqlLog)
	}
}

func TestRoomRestoreKeepRoutinesPausedAndValidationGuards(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()

	t.Run("keep_routines_paused_pauses_non_expired_and_closes_expired_once", func(t *testing.T) {
		t.Parallel()
		db := newArchiveRoutinesFakeDB(true)
		db.addReminder(makeDailyReminder("routine_daily", "room_1", true, now.Add(time.Hour), 1))
		db.addReminder(store.RoomReminder{
			ID: "routine_past_once", TenantID: "tenant_1", RoomID: "room_1", Name: "Past Once",
			CadenceKind: pgtype.Text{String: "once_wait", Valid: true}, Timezone: "UTC",
			RunAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true}, Enabled: true,
			NextRunAt: pgtype.Timestamptz{Time: now.Add(-time.Hour), Valid: true}, Revision: 1,
		})
		if _, err := (&Service{}).setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{
			Archived: false, KeepRoutinesPaused: true,
		}); err != nil {
			t.Fatalf("keep_routines_paused restore: %v", err)
		}
		if db.reminders["routine_daily"].Enabled || db.reminders["routine_daily"].NextRunAt.Valid {
			t.Fatalf("routine_daily should be paused: %+v", db.reminders["routine_daily"])
		}
		if db.reminders["routine_past_once"].Enabled || db.reminders["routine_past_once"].LastFireStatus.String != "skipped_closed" {
			t.Fatalf("routine_past_once should be skipped_closed: %+v", db.reminders["routine_past_once"])
		}
	})

	t.Run("rejects_cross_room_archive_conflict_and_invalid_ids", func(t *testing.T) {
		t.Parallel()
		db := newArchiveRoutinesFakeDB(true)
		db.addReminder(makeDailyReminder("routine_other", "room_2", true, now.Add(time.Hour), 1))
		svc := &Service{}
		if _, err := svc.setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{
			Archived: false, PauseRoutineIDs: []string{"routine_other"},
		}); !errors.Is(err, ErrInvalidPauseRoutineIDs) {
			t.Fatalf("want ErrInvalidPauseRoutineIDs for cross-room ID, got %v", err)
		}
		if !db.reminders["routine_other"].Enabled || db.archiveWrites != 0 {
			t.Fatalf("expected zero mutation on cross-room rejection")
		}
		if _, err := svc.setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{
			Archived: true, PauseRoutineIDs: []string{"routine_1"},
		}); !errors.Is(err, ErrPauseRoutinesOnArchive) {
			t.Fatalf("want ErrPauseRoutinesOnArchive, got %v", err)
		}
		if _, err := svc.setRoomArchiveWithOptionsInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", SetRoomArchiveOptions{
			Archived: false, PauseRoutineIDs: []string{"routine_1"}, KeepRoutinesPaused: true,
		}); !errors.Is(err, ErrInvalidPauseRoutineIDs) {
			t.Fatalf("want ErrInvalidPauseRoutineIDs on conflicting options, got %v", err)
		}
		overCap := make([]string, MaxPauseRoutineIDs+1)
		for i := range overCap {
			overCap[i] = fmt.Sprintf("routine_%d", i)
		}
		if _, err := NormalizePauseRoutineIDs(overCap); !errors.Is(err, ErrInvalidPauseRoutineIDs) {
			t.Fatalf("want ErrInvalidPauseRoutineIDs over cap, got %v", err)
		}
		if _, err := NormalizePauseRoutineIDs([]string{"bad id"}); !errors.Is(err, ErrInvalidPauseRoutineIDs) {
			t.Fatalf("want ErrInvalidPauseRoutineIDs for malformed id, got %v", err)
		}
	})

	t.Run("default_omitted_pause_ids_is_backward_compatible", func(t *testing.T) {
		t.Parallel()
		db := newArchiveRoutinesFakeDB(true)
		db.addReminder(makeDailyReminder("routine_keep_running", "room_1", true, now.Add(-10*time.Minute), 1))
		model, err := (&Service{}).setRoomArchiveInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", false, false, "")
		if err != nil || model.ArchivedAt != nil || !db.reminders["routine_keep_running"].Enabled {
			t.Fatalf("legacy restore regressed: model=%+v rem=%+v err=%v", model, db.reminders["routine_keep_running"], err)
		}
	})
}
