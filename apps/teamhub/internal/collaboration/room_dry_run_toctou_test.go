package collaboration

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type roomLifecycleFakeDB struct {
	pgx.Tx
	mu             sync.Mutex
	roomLock       sync.Mutex
	room           store.Room
	creator        store.Actor
	authorityRole  string
	authorityActor string
	isDirect       bool
	isSideChat     bool
	isChannel      bool
	isThread       bool
	peerNotRevoked bool
	directPeer     store.Actor
	directActive   bool
	directArchived bool
	hasWorkRoom    bool
	updateWrites   int
	archiveWrites  int
	eventWrites    int
	sqlLog         []string
	onAfterLock    func(db *roomLifecycleFakeDB)
}

func newRoomLifecycleFakeDB() *roomLifecycleFakeDB {
	now := time.Date(2026, 12, 14, 9, 0, 0, 0, time.UTC)
	return &roomLifecycleFakeDB{
		room: store.Room{
			ID:               "room_1",
			TenantID:         "tenant_1",
			Name:             "Platform Ops",
			Description:      pgtype.Text{String: "Core team room", Valid: true},
			CreatedByActorID: "actor_owner",
			NextRoomSeq:      10,
			CreatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
			UpdatedAt:        pgtype.Timestamptz{Time: now, Valid: true},
			SideChatKind:     "standard",
		},
		creator: store.Actor{
			ID:          "actor_owner",
			TenantID:    "tenant_1",
			Kind:        "human",
			DisplayName: "Alice",
			AccountID:   pgtype.Text{String: "account_owner", Valid: true},
			CreatedAt:   pgtype.Timestamptz{Time: now, Valid: true},
		},
		directPeer: store.Actor{
			ID:          "actor_revoked_agent",
			TenantID:    "tenant_1",
			Kind:        "agent",
			DisplayName: "Retired Bot",
			CreatedAt:   pgtype.Timestamptz{Time: now, Valid: true},
		},
		authorityRole:  string(httpapi.Owner),
		authorityActor: "actor_owner",
	}
}

func (db *roomLifecycleFakeDB) roomRowValues(r store.Room) []any {
	return []any{
		r.ID,
		r.TenantID,
		r.Name,
		r.Description,
		r.CreatedByActorID,
		r.NextRoomSeq,
		r.CreatedAt,
		r.UpdatedAt,
		r.DeletionStartedAt,
		r.DeletionStartedByActorID,
		r.DeletedAt,
		r.DeletedByActorID,
		r.DirectHumanActorID,
		r.DirectAgentActorID,
		r.ParentRoomID,
		r.RootMessageID,
		r.TeamMdRawMarkdown,
		r.TeamMdCollaboratePattern,
		r.TeamMdDocument,
		r.TeamMdRevision,
		r.TeamMdUpdatedAt,
		r.TeamMdUpdatedByActorID,
		r.SideChatOfRoomID,
		r.ForkedFromMessageID,
		r.ArchivedAt,
		r.AutoTitle,
		r.ArchivedByActorID,
		r.QuickAskEphemeral,
		r.ReasoningEffortOverride,
		r.SideChatKind,
		r.OwnerHumanActorID,
		r.MemoryExcluded,
		r.MuteNotifications,
		r.ChannelKind,
		r.ChannelHumanActorID,
		r.ChannelAgentActorID,
	}
}

func (db *roomLifecycleFakeDB) Exec(_ context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	switch {
	case strings.Contains(sql, "-- name: AcquireAdvisoryTransactionLock "):
		key := args[0].(string)
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "lock:"+key)
		hook := db.onAfterLock
		db.mu.Unlock()
		if hook != nil && strings.HasPrefix(key, "room-membership|") {
			hook(db)
		}
		return pgconn.NewCommandTag("SELECT 1"), nil
	case strings.Contains(sql, "-- name: DeleteRoomUndeliveredWakes "):
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "delete_wakes")
		db.mu.Unlock()
		return pgconn.NewCommandTag("DELETE 0"), nil
	case strings.Contains(sql, "-- name: PublishInvalidation "):
		db.mu.Lock()
		db.sqlLog = append(db.sqlLog, "publish_invalidation")
		db.mu.Unlock()
		return pgconn.NewCommandTag("SELECT 1"), nil
	default:
		return pgconn.CommandTag{}, fmt.Errorf("unexpected Exec SQL: %s", sql)
	}
}

func (db *roomLifecycleFakeDB) Query(_ context.Context, sql string, _ ...any) (pgx.Rows, error) {
	switch {
	case strings.Contains(sql, "-- name: ListLiveChildSideChatIDsByParentRoom "):
		return &fakeRows{}, nil
	default:
		return nil, fmt.Errorf("unexpected Query SQL: %s", sql)
	}
}

func (db *roomLifecycleFakeDB) QueryRow(_ context.Context, sql string, args ...any) pgx.Row {
	db.mu.Lock()
	defer db.mu.Unlock()
	switch {
	case strings.Contains(sql, "-- name: GetRoomForAccount "):
		db.sqlLog = append(db.sqlLog, "get_room")
		if args[0].(string) != db.room.ID {
			return fakeRow{err: pgx.ErrNoRows}
		}
		return fakeRow{values: db.roomRowValues(db.room)}
	case strings.Contains(sql, "-- name: IsDirectRoom "):
		return fakeRow{values: []any{db.isDirect}}
	case strings.Contains(sql, "-- name: IsSideChatRoom "):
		return fakeRow{values: []any{db.isSideChat}}
	case strings.Contains(sql, "-- name: IsChannelRoom "):
		return fakeRow{values: []any{db.isChannel}}
	case strings.Contains(sql, "-- name: IsThreadRoom "):
		return fakeRow{values: []any{db.isThread}}
	case strings.Contains(sql, "-- name: DirectRoomPeerIsNotRevoked "):
		return fakeRow{values: []any{db.peerNotRevoked}}
	case strings.Contains(sql, "-- name: HasWorkRoomLink "):
		return fakeRow{values: []any{db.hasWorkRoom}}
	case strings.Contains(sql, "-- name: GetRoomOwnerAuthority "):
		return fakeRow{values: []any{db.room.TenantID, db.authorityActor, db.authorityRole}}
	case strings.Contains(sql, "-- name: GetActor "):
		return fakeRow{values: []any{
			db.creator.ID,
			db.creator.TenantID,
			db.creator.Kind,
			db.creator.DisplayName,
			db.creator.AccountID,
			db.creator.Handle,
			db.creator.CreatedAt,
		}}
	case strings.Contains(sql, "-- name: GetDirectRoomPeerForAccount "), strings.Contains(sql, "-- name: GetSideChatDirectPeerForAccount "):
		return fakeRow{values: []any{
			db.directPeer.ID,
			db.directPeer.TenantID,
			db.directPeer.Kind,
			db.directPeer.DisplayName,
			db.directPeer.AccountID,
			db.directPeer.Handle,
			db.directPeer.CreatedAt,
			db.directActive,
			db.directArchived,
		}}
	case strings.Contains(sql, "-- name: UpdateRoom "):
		db.updateWrites++
		db.sqlLog = append(db.sqlLog, "update_room")
		db.room.Name = args[1].(string)
		db.room.Description = args[2].(pgtype.Text)
		db.room.UpdatedAt = pgtype.Timestamptz{Time: db.room.UpdatedAt.Time.Add(time.Minute), Valid: true}
		return fakeRow{values: db.roomRowValues(db.room)}
	case strings.Contains(sql, "-- name: SetRoomArchive "):
		db.archiveWrites++
		db.sqlLog = append(db.sqlLog, "set_room_archive")
		db.room.ArchivedAt = args[0].(pgtype.Timestamptz)
		db.room.ArchivedByActorID = args[1].(pgtype.Text)
		db.room.UpdatedAt = pgtype.Timestamptz{Time: db.room.UpdatedAt.Time.Add(time.Minute), Valid: true}
		return fakeRow{values: db.roomRowValues(db.room)}
	case strings.Contains(sql, "-- name: AllocateRoomSeq "), strings.Contains(sql, "-- name: AllocateRoomLifecycleSeq "):
		db.room.NextRoomSeq++
		return fakeRow{values: []any{db.room.NextRoomSeq}}
	case strings.Contains(sql, "-- name: CreateRoomEvent "):
		db.eventWrites++
		db.sqlLog = append(db.sqlLog, "create_room_event")
		return fakeRow{values: []any{
			args[0].(string),
			args[1].(string),
			args[2].(string),
			args[3].(int64),
			args[4].(string),
			args[5].(string),
			args[6].(string),
			args[7].([]byte),
			pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true},
		}}
	case strings.Contains(sql, "-- name: GetRoomParticipationForAccount "):
		return fakeRow{values: []any{pgtype.Bool{Bool: false, Valid: true}}}
	default:
		return fakeRow{err: fmt.Errorf("unexpected QueryRow SQL: %s", sql)}
	}
}

func TestRoomUpdatePreflightAndApplyEnforceIdenticalPreconditions(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		tenantID string
		mutate   func(db *roomLifecycleFakeDB)
		wantErr  error
	}{
		{
			name:     "non_owner",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.authorityRole = string(httpapi.Member) },
			wantErr:  ErrRoomOwnerRequired,
		},
		{
			name:     "direct_room",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.isDirect = true },
			wantErr:  ErrDirectRoomImmutable,
		},
		{
			name:     "group_side_chat",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.isSideChat = true
				db.room.SideChatOfRoomID = pgtype.Text{String: "room_parent", Valid: true}
			},
			wantErr: ErrDirectRoomImmutable,
		},
		{
			name:     "channel_room",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.isChannel = true
				db.room.ChannelKind = pgtype.Text{String: "imessage", Valid: true}
			},
			wantErr: ErrDirectRoomImmutable,
		},
		{
			name:     "thread_room",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.isThread = true },
			wantErr:  ErrThreadImmutable,
		},
		{
			name:     "cross_tenant",
			tenantID: "tenant_other",
			mutate:   func(*roomLifecycleFakeDB) {},
			wantErr:  pgx.ErrNoRows,
		},
		{
			name:     "deleting_room",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.room.DeletionStartedAt = pgtype.Timestamptz{Time: time.Now().UTC(), Valid: true}
			},
			wantErr: pgx.ErrNoRows,
		},
	}

	nextName := "Renamed"
	svc := &Service{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db := newRoomLifecycleFakeDB()
			tc.mutate(db)

			_, preflightErr := preflightUpdateRoomWithQueries(context.Background(), store.New(db), "account_owner", tc.tenantID, "room_1")
			if !errors.Is(preflightErr, tc.wantErr) {
				t.Fatalf("preflight err=%v want %v", preflightErr, tc.wantErr)
			}

			_, applyErr := svc.updateRoomInTx(context.Background(), db, "account_owner", tc.tenantID, "room_1", httpapi.RoomUpdateRequest{Name: &nextName}, "")
			if !errors.Is(applyErr, tc.wantErr) {
				t.Fatalf("apply err=%v want %v", applyErr, tc.wantErr)
			}
			if db.updateWrites != 0 || db.eventWrites != 0 {
				t.Fatalf("rejected update wrote to DB: updates=%d events=%d", db.updateWrites, db.eventWrites)
			}
		})
	}
}

func TestRoomArchivePreflightAndApplyEnforceIdenticalPreconditions(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		tenantID string
		mutate   func(db *roomLifecycleFakeDB)
		wantErr  error
	}{
		{
			name:     "non_owner",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.authorityRole = string(httpapi.Member) },
			wantErr:  ErrRoomOwnerRequired,
		},
		{
			name:     "active_direct_room",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.isDirect = true
				db.peerNotRevoked = true
			},
			wantErr: ErrDirectRoomImmutable,
		},
		{
			name:     "group_side_chat",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.room.SideChatOfRoomID = pgtype.Text{String: "room_parent", Valid: true}
			},
			wantErr: ErrDirectRoomImmutable,
		},
		{
			name:     "active_channel_room",
			tenantID: "tenant_1",
			mutate: func(db *roomLifecycleFakeDB) {
				db.isChannel = true
				db.peerNotRevoked = true
				db.room.ChannelKind = pgtype.Text{String: "imessage", Valid: true}
			},
			wantErr: ErrDirectRoomImmutable,
		},
		{
			name:     "thread_room",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.isThread = true },
			wantErr:  ErrThreadImmutable,
		},
		{
			name:     "work_room",
			tenantID: "tenant_1",
			mutate:   func(db *roomLifecycleFakeDB) { db.hasWorkRoom = true },
			wantErr:  ErrRoomIsWorkRoom,
		},
		{
			name:     "cross_tenant",
			tenantID: "tenant_other",
			mutate:   func(*roomLifecycleFakeDB) {},
			wantErr:  pgx.ErrNoRows,
		},
	}

	svc := &Service{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			db := newRoomLifecycleFakeDB()
			tc.mutate(db)

			_, preflightErr := preflightSetRoomArchiveWithQueries(context.Background(), store.New(db), "account_owner", tc.tenantID, "room_1")
			if !errors.Is(preflightErr, tc.wantErr) {
				t.Fatalf("preflight err=%v want %v", preflightErr, tc.wantErr)
			}

			_, applyErr := svc.setRoomArchiveInTx(context.Background(), db, "account_owner", tc.tenantID, "room_1", true, false, "")
			if !errors.Is(applyErr, tc.wantErr) {
				t.Fatalf("apply err=%v want %v", applyErr, tc.wantErr)
			}
			if db.archiveWrites != 0 || db.eventWrites != 0 {
				t.Fatalf("rejected archive wrote to DB: archives=%d events=%d", db.archiveWrites, db.eventWrites)
			}
		})
	}
}

func TestRoomArchiveAllowsInactiveRevokedPeerDirectAndChannelRooms(t *testing.T) {
	t.Parallel()

	t.Run("revoked_peer_direct_room", func(t *testing.T) {
		t.Parallel()
		db := newRoomLifecycleFakeDB()
		db.isDirect = true
		db.peerNotRevoked = false
		db.directActive = false
		db.directArchived = false

		preflightRoom, err := preflightSetRoomArchiveWithQueries(context.Background(), store.New(db), "account_owner", "tenant_1", "room_1")
		if err != nil {
			t.Fatalf("preflight revoked-peer direct room err=%v", err)
		}
		if preflightRoom.Kind != httpapi.RoomKindDirect || preflightRoom.DirectPeer == nil || preflightRoom.DirectPeer.Id != "actor_revoked_agent" {
			t.Fatalf("unexpected preflight room: %+v", preflightRoom)
		}
		ver := RoomArchiveStateVersion(preflightRoom)
		if !strings.HasPrefix(ver, "roomarc1:") {
			t.Fatalf("expected roomarc1: version prefix, got %q", ver)
		}

		svc := &Service{}
		archivedRoom, err := svc.setRoomArchiveInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", true, false, ver)
		if err != nil {
			t.Fatalf("archive revoked-peer direct room err=%v", err)
		}
		if archivedRoom.ArchivedAt == nil || archivedRoom.Kind != httpapi.RoomKindDirect || db.archiveWrites != 1 {
			t.Fatalf("unexpected archived room=%+v writes=%d", archivedRoom, db.archiveWrites)
		}
	})

	t.Run("revoked_peer_channel_room", func(t *testing.T) {
		t.Parallel()
		db := newRoomLifecycleFakeDB()
		db.isChannel = true
		db.peerNotRevoked = false
		db.room.ChannelKind = pgtype.Text{String: "imessage", Valid: true}

		preflightRoom, err := preflightSetRoomArchiveWithQueries(context.Background(), store.New(db), "account_owner", "tenant_1", "room_1")
		if err != nil {
			t.Fatalf("preflight revoked-peer channel room err=%v", err)
		}
		ver := RoomArchiveStateVersion(preflightRoom)
		svc := &Service{}
		archivedRoom, err := svc.setRoomArchiveInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", true, false, ver)
		if err != nil {
			t.Fatalf("archive revoked-peer channel room err=%v", err)
		}
		if archivedRoom.ArchivedAt == nil || db.archiveWrites != 1 {
			t.Fatalf("unexpected archived channel room=%+v writes=%d", archivedRoom, db.archiveWrites)
		}
	})
}

func TestRoomUpdateAndArchiveAtomicInTxTOCTOU(t *testing.T) {
	t.Parallel()

	t.Run("update_rejects_interleaved_change_after_lock_with_zero_writes", func(t *testing.T) {
		t.Parallel()
		db := newRoomLifecycleFakeDB()
		initial, err := preflightUpdateRoomWithQueries(context.Background(), store.New(db), "account_owner", "tenant_1", "room_1")
		if err != nil {
			t.Fatalf("preflight: %v", err)
		}
		initialVer := RoomUpdateStateVersion(initial)
		db.sqlLog = nil

		// Simulate a concurrent writer committing right before this tx's lock acquisition completes.
		db.onAfterLock = func(d *roomLifecycleFakeDB) {
			d.mu.Lock()
			d.room.Description = pgtype.Text{String: "Edited concurrently", Valid: true}
			d.room.UpdatedAt = pgtype.Timestamptz{Time: d.room.UpdatedAt.Time.Add(2 * time.Minute), Valid: true}
			d.mu.Unlock()
		}

		nextName := "My Update"
		svc := &Service{}
		_, err = svc.updateRoomInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", httpapi.RoomUpdateRequest{Name: &nextName}, initialVer)
		if !errors.Is(err, ErrRoomVersionConflict) {
			t.Fatalf("err=%v want ErrRoomVersionConflict", err)
		}
		if db.updateWrites != 0 || db.eventWrites != 0 {
			t.Fatalf("version conflict still wrote to DB: updates=%d events=%d", db.updateWrites, db.eventWrites)
		}
		if len(db.sqlLog) < 2 || db.sqlLog[0] != "lock:room-membership|room_1" || db.sqlLog[1] != "get_room" {
			t.Fatalf("expected membership lock before read/check, log=%v", db.sqlLog)
		}
	})

	t.Run("archive_rejects_interleaved_change_after_lock_with_zero_writes", func(t *testing.T) {
		t.Parallel()
		db := newRoomLifecycleFakeDB()
		initial, err := preflightSetRoomArchiveWithQueries(context.Background(), store.New(db), "account_owner", "tenant_1", "room_1")
		if err != nil {
			t.Fatalf("preflight: %v", err)
		}
		initialVer := RoomArchiveStateVersion(initial)
		db.sqlLog = nil

		db.onAfterLock = func(d *roomLifecycleFakeDB) {
			d.mu.Lock()
			d.room.Name = "Renamed concurrently"
			d.room.UpdatedAt = pgtype.Timestamptz{Time: d.room.UpdatedAt.Time.Add(2 * time.Minute), Valid: true}
			d.mu.Unlock()
		}

		svc := &Service{}
		_, err = svc.setRoomArchiveInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", true, false, initialVer)
		if !errors.Is(err, ErrRoomVersionConflict) {
			t.Fatalf("err=%v want ErrRoomVersionConflict", err)
		}
		if db.archiveWrites != 0 || db.eventWrites != 0 {
			t.Fatalf("version conflict still wrote to DB: archives=%d events=%d", db.archiveWrites, db.eventWrites)
		}
		if len(db.sqlLog) < 2 || db.sqlLog[0] != "lock:room-membership|room_1" || db.sqlLog[1] != "get_room" {
			t.Fatalf("expected membership lock before read/check, log=%v", db.sqlLog)
		}
	})

	t.Run("concurrent_racers_serialized_exactly_one_wins", func(t *testing.T) {
		t.Parallel()
		db := newRoomLifecycleFakeDB()
		initial, err := preflightUpdateRoomWithQueries(context.Background(), store.New(db), "account_owner", "tenant_1", "room_1")
		if err != nil {
			t.Fatalf("preflight: %v", err)
		}
		initialVer := RoomUpdateStateVersion(initial)

		svc := &Service{}
		start := make(chan struct{})
		results := make(chan error, 2)
		var wg sync.WaitGroup
		for _, candidate := range []string{"Winner A", "Winner B"} {
			wg.Add(1)
			go func(name string) {
				defer wg.Done()
				<-start
				// Serialize transaction critical section like pg_advisory_xact_lock.
				db.roomLock.Lock()
				defer db.roomLock.Unlock()
				n := name
				_, callErr := svc.updateRoomInTx(context.Background(), db, "account_owner", "tenant_1", "room_1", httpapi.RoomUpdateRequest{Name: &n}, initialVer)
				results <- callErr
			}(candidate)
		}
		close(start)
		wg.Wait()
		close(results)

		var succeeded, conflicts int
		for err := range results {
			switch {
			case err == nil:
				succeeded++
			case errors.Is(err, ErrRoomVersionConflict):
				conflicts++
			default:
				t.Fatalf("unexpected concurrent error: %v", err)
			}
		}
		if succeeded != 1 || conflicts != 1 || db.updateWrites != 1 {
			t.Fatalf("expected 1 success + 1 conflict + 1 DB write, got succeeded=%d conflicts=%d writes=%d", succeeded, conflicts, db.updateWrites)
		}
	})
}
