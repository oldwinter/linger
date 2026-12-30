//go:build formal_trace

package reminder

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type traceActorKey struct{}

func withTraceActor(ctx context.Context, actor string) context.Context {
	return context.WithValue(ctx, traceActorKey{}, actor)
}

func traceActorFromContext(ctx context.Context) string {
	if v, ok := ctx.Value(traceActorKey{}).(string); ok {
		return v
	}
	return ""
}

type tracedSQLEvent struct {
	Actor string
	SQL   string
	Err   error
}

type sqlPauseHook struct {
	actor   string
	match   string
	reached chan struct{}
	release chan struct{}
	once    sync.Once
}

type quietWakeSQLTracer struct {
	mu     sync.Mutex
	events []tracedSQLEvent
	hooks  []*sqlPauseHook
}

func (tr *quietWakeSQLTracer) Reset() {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.events = nil
	tr.hooks = nil
}

func (tr *quietWakeSQLTracer) Events() []tracedSQLEvent {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return slices.Clone(tr.events)
}

func (tr *quietWakeSQLTracer) DrainEvents() []tracedSQLEvent {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	out := slices.Clone(tr.events)
	tr.events = nil
	return out
}

func (tr *quietWakeSQLTracer) AddPauseAfter(actor, sqlSubstr string) *sqlPauseHook {
	h := &sqlPauseHook{
		actor:   actor,
		match:   sqlSubstr,
		reached: make(chan struct{}),
		release: make(chan struct{}),
	}
	tr.mu.Lock()
	tr.hooks = append(tr.hooks, h)
	tr.mu.Unlock()
	return h
}

func (tr *quietWakeSQLTracer) ClearHooks() {
	tr.mu.Lock()
	tr.hooks = nil
	tr.mu.Unlock()
}

type traceQueryCtxKey struct{}

type traceQueryStartData struct {
	actor string
	sql   string
}

func (tr *quietWakeSQLTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	return context.WithValue(ctx, traceQueryCtxKey{}, traceQueryStartData{
		actor: traceActorFromContext(ctx),
		sql:   data.SQL,
	})
}

func (tr *quietWakeSQLTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, data pgx.TraceQueryEndData) {
	start, ok := ctx.Value(traceQueryCtxKey{}).(traceQueryStartData)
	if !ok || start.actor == "" {
		return
	}
	var matched []*sqlPauseHook
	tr.mu.Lock()
	tr.events = append(tr.events, tracedSQLEvent{
		Actor: start.actor,
		SQL:   start.sql,
		Err:   data.Err,
	})
	for _, h := range tr.hooks {
		if h.actor == start.actor && strings.Contains(start.sql, h.match) {
			matched = append(matched, h)
		}
	}
	tr.mu.Unlock()

	for _, h := range matched {
		h.once.Do(func() {
			close(h.reached)
			select {
			case <-h.release:
			case <-ctx.Done():
			}
		})
	}
}

func findLocalPostgresBinDir() (string, error) {
	candidates := []string{}
	if envBin := strings.TrimSpace(os.Getenv("E2E_REAL_PG_BIN")); envBin != "" {
		candidates = append(candidates, envBin)
	}
	if p, err := exec.LookPath("initdb"); err == nil {
		candidates = append(candidates, filepath.Dir(p))
	}
	candidates = append(candidates,
		"/opt/homebrew/bin",
		"/opt/homebrew/opt/postgresql@17/bin",
		"/usr/local/bin",
		"/usr/lib/postgresql/17/bin",
		"/usr/lib/postgresql/16/bin",
	)
	for _, dir := range candidates {
		if dir == "" {
			continue
		}
		ok := true
		for _, tool := range []string{"initdb", "pg_ctl", "createdb", "postgres"} {
			if _, err := os.Stat(filepath.Join(dir, tool)); err != nil {
				ok = false
				break
			}
		}
		if ok {
			return dir, nil
		}
	}
	return "", errors.New("could not find local PostgreSQL binaries (initdb, pg_ctl, createdb, postgres); set TEST_DATABASE_URL or E2E_REAL_PG_BIN")
}

func pickFreeLocalPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen ephemeral port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	if err := ln.Close(); err != nil {
		t.Fatalf("close ephemeral listener: %v", err)
	}
	return port
}

func runCmdChecked(t *testing.T, bin string, args ...string) {
	t.Helper()
	cmd := exec.Command(bin, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %v failed: %v\n%s", bin, args, err, string(out))
	}
}

func openFormalTracePostgresPools(t *testing.T) (*pgxpool.Pool, *pgxpool.Pool, *quietWakeSQLTracer) {
	t.Helper()
	ctx := t.Context()

	var dbURL string
	if controlURL := strings.TrimSpace(os.Getenv("TEST_DATABASE_URL")); controlURL != "" {
		controlPool, err := pgxpool.New(ctx, controlURL)
		if err != nil {
			t.Fatalf("connect TEST_DATABASE_URL: %v", err)
		}
		t.Cleanup(controlPool.Close)

		var rnd [6]byte
		if _, err := rand.Read(rnd[:]); err != nil {
			t.Fatalf("rand db suffix: %v", err)
		}
		dbName := "qw_formal_" + hex.EncodeToString(rnd[:])
		if _, err := controlPool.Exec(ctx, "CREATE DATABASE "+pgx.Identifier{dbName}.Sanitize()); err != nil {
			t.Fatalf("create formal trace db %s: %v", dbName, err)
		}
		t.Cleanup(func() {
			dropCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			_, _ = controlPool.Exec(dropCtx, "DROP DATABASE IF EXISTS "+pgx.Identifier{dbName}.Sanitize()+" WITH (FORCE)")
		})
		parsed, err := url.Parse(controlURL)
		if err != nil {
			t.Fatalf("parse TEST_DATABASE_URL: %v", err)
		}
		parsed.Path = "/" + dbName
		dbURL = parsed.String()
	} else {
		binDir, err := findLocalPostgresBinDir()
		if err != nil {
			t.Fatalf("formal_trace requires a real PostgreSQL instance (no t.Skip): %v", err)
		}
		root := t.TempDir()
		dataDir := filepath.Join(root, "pgdata")
		logFile := filepath.Join(root, "postgres.log")
		port := pickFreeLocalPort(t)

		runCmdChecked(t, filepath.Join(binDir, "initdb"),
			"-D", dataDir, "-U", "teamhub", "-A", "trust", "--no-locale", "-E", "UTF8")
		runCmdChecked(t, filepath.Join(binDir, "pg_ctl"),
			"-D", dataDir, "-l", logFile, "-w",
			"-o", fmt.Sprintf("-h 127.0.0.1 -k '' -p %d -F -c max_connections=128", port),
			"start")
		t.Cleanup(func() {
			stopCmd := exec.Command(filepath.Join(binDir, "pg_ctl"), "-D", dataDir, "-m", "immediate", "-w", "stop")
			_ = stopCmd.Run()
		})
		runCmdChecked(t, filepath.Join(binDir, "createdb"),
			"-h", "127.0.0.1", "-p", fmt.Sprintf("%d", port), "-U", "teamhub", "teamhub_formal_trace")
		dbURL = fmt.Sprintf("postgres://teamhub@127.0.0.1:%d/teamhub_formal_trace?sslmode=disable", port)
	}

	if err := migrations.Up(ctx, dbURL); err != nil {
		t.Fatalf("migrations.Up: %v", err)
	}

	tracer := &quietWakeSQLTracer{}
	mainCfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		t.Fatalf("parse main pool config: %v", err)
	}
	mainCfg.MaxConns = 16
	mainCfg.ConnConfig.Tracer = tracer
	mainPool, err := pgxpool.NewWithConfig(ctx, mainCfg)
	if err != nil {
		t.Fatalf("create main pool: %v", err)
	}
	t.Cleanup(mainPool.Close)

	obsCfg, err := pgxpool.ParseConfig(dbURL)
	if err != nil {
		t.Fatalf("parse observer pool config: %v", err)
	}
	obsCfg.MaxConns = 8
	obsPool, err := pgxpool.NewWithConfig(ctx, obsCfg)
	if err != nil {
		t.Fatalf("create observer pool: %v", err)
	}
	t.Cleanup(obsPool.Close)

	return mainPool, obsPool, tracer
}

type quietWakeTraceEnv struct {
	t        *testing.T
	mainPool *pgxpool.Pool
	obsPool  *pgxpool.Pool
	tracer   *quietWakeSQLTracer

	tenantID string
	roomID   string
	humanID  string
	agentID  string
	owner    TrackingOwner
	svc      *Service
	tracking *TrackingService

	t1ID       string
	t2ID       string
	t1SeenRevs []int64
	t2SeenRevs []int64
	r1ID       string
	connID     string
	grant      GrantReference

	baseNow    time.Time
	now        time.Time
	morningAt  time.Time
	deferredAt time.Time

	wakeIDs     map[string]string // "w1"/"w2" -> real DB wake ID
	wakeKinds   map[string]string // "w1"/"w2" -> model wakeKind
	wakeRunIDs  map[string]string // "w1"/"w2" -> real DB routine_runs ID (only for routine_t1)
	wakeMsgIDs  map[string]string // "w1"/"w2" -> delivered messages.id (captured live from DB)
	wakeJobs    map[string]deliverArgs
	humanFields TrackingFields
}

func newQuietWakeTraceEnv(t *testing.T, mainPool, obsPool *pgxpool.Pool, tracer *quietWakeSQLTracer) *quietWakeTraceEnv {
	t.Helper()
	ctx := t.Context()

	tenantID := ids.New("ten")
	roomID := ids.New("room")
	humanID := ids.New("human")
	agentID := ids.New("bot")
	connID := ids.New("conn")
	grantID := ids.New("grant")

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := obsPool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("fixture exec %q: %v", sql, err)
		}
	}

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, humanID)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Owner',$1,NULL),($2,$3,'agent','AnotherMe',NULL,'anotherme-'||$2)`,
		humanID, agentID, tenantID)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		agent_type,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES($1,$2,$1,'active','Assist owner','test-model',$3,'anotherme',$3,$3,'comp_test','codex','grant_test')`,
		agentID, tenantID, humanID)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES ($1,$2,'AnotherMe Direct',$3,$3,$4)`, roomID, tenantID, humanID, agentID)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomID, tenantID, humanID, agentID)
	exec(`INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,toolkit_slug)
		VALUES ($1,$2,'gmail',$1,'active','gmail')`, connID, humanID)
	exec(`INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
		VALUES ($1,$2,$3,$4,$5,'active')`, grantID, connID, tenantID, agentID, humanID)

	owner := TrackingOwner{TenantID: tenantID, ActorID: humanID}
	fields := TrackingFields{
		Kind:           "todo",
		Content:        "Follow up item",
		SourceRef:      "message:origin",
		SourceDate:     "2026-12-22",
		SourceTimezone: "UTC",
	}
	trackingSvc := NewTrackingService(mainPool)
	created, err := trackingSvc.Apply(ctx, owner, TrackingChanges{
		Create: []TrackingCreate{
			{TrackingFields: fields, IdempotencyKey: "item-alpha"},
			{TrackingFields: fields, IdempotencyKey: "item-beta"},
		},
	})
	if err != nil || len(created.Items) != 2 {
		t.Fatalf("seed tracking items: items=%+v err=%v", created, err)
	}
	itemA, itemB := created.Items[0], created.Items[1]
	if itemA.ID > itemB.ID {
		itemA, itemB = itemB, itemA
	}
	idA, idB := itemA.ID, itemB.ID

	baseNow := time.Date(2026, 12, 22, 23, 0, 0, 0, time.UTC)
	deferredAt := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	morningAt := deferredAt.Add(time.Minute)

	svc := New(mainPool)
	svc.SetClock(func() time.Time { return baseNow })
	minutes := 10
	agentAuth := Authority{TenantID: tenantID, RoomID: roomID, ActorID: agentID}
	createdRoutine, err := svc.Create(ctx, AgentCaller(agentAuth), roomID, ids.New("key"), make([]byte, 32), CreateInput{
		Name:            "Track t1",
		Instruction:     "Check t1 status",
		TrackingItemID:  idA,
		TrackingPurpose: "monitor item t1",
		Cadence:         Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
	})
	if err != nil {
		t.Fatalf("seed routine r1: %v", err)
	}

	env := &quietWakeTraceEnv{
		t:           t,
		mainPool:    mainPool,
		obsPool:     obsPool,
		tracer:      tracer,
		tenantID:    tenantID,
		roomID:      roomID,
		humanID:     humanID,
		agentID:     agentID,
		owner:       owner,
		svc:         svc,
		tracking:    trackingSvc,
		t1ID:        idA,
		t2ID:        idB,
		t1SeenRevs:  []int64{itemA.Revision},
		t2SeenRevs:  []int64{itemB.Revision},
		r1ID:        createdRoutine.Value.ID,
		connID:      connID,
		grant:       GrantReference{ID: grantID, Revision: 1, ConnectionID: connID, AgentActorID: agentID, TenantID: tenantID},
		baseNow:     baseNow,
		now:         baseNow,
		morningAt:   morningAt,
		deferredAt:  deferredAt,
		wakeIDs:     map[string]string{},
		wakeKinds:   map[string]string{"w1": "none", "w2": "none"},
		wakeRunIDs:  map[string]string{},
		wakeMsgIDs:  map[string]string{},
		wakeJobs:    map[string]deliverArgs{},
		humanFields: fields,
	}
	svc.SetClock(func() time.Time { return env.now })
	return env
}

func (e *quietWakeTraceEnv) itemID(sym string) string {
	if sym == "t1" {
		return e.t1ID
	}
	return e.t2ID
}

func (e *quietWakeTraceEnv) itemSym(realID string) string {
	switch realID {
	case e.t1ID:
		return "t1"
	case e.t2ID:
		return "t2"
	default:
		return ""
	}
}

func (e *quietWakeTraceEnv) wakeSymByID(realID string) string {
	for _, slot := range []string{"w1", "w2"} {
		if e.wakeIDs[slot] == realID {
			return slot
		}
	}
	return ""
}

type liveDBState struct {
	itemStateT1    string
	itemStateT2    string
	itemRevT1      int
	itemRevT2      int
	rawRevT1       int64
	rawRevT2       int64
	routineState   string
	wakeStateW1    string
	wakeStateW2    string
	wakeKindW1     string
	wakeKindW2     string
	wakeRunStateW1 string
	wakeRunStateW2 string
	deliverCountW1 int
	deliverCountW2 int
	roomQuiet      bool
	deferredDue    bool
	grantActive    bool
	roomArchived   bool
	agentActive    bool
}

func (e *quietWakeTraceEnv) readLiveDBState() liveDBState {
	e.t.Helper()
	ctx := e.t.Context()
	q := store.New(e.obsPool)

	readItem := func(id string, seenRevs *[]int64) (string, int, int64) {
		var status string
		var rev int64
		err := e.obsPool.QueryRow(ctx,
			`SELECT status, revision FROM memory_index.tracking_items WHERE id=$1 AND tenant_id=$2`,
			id, e.tenantID).Scan(&status, &rev)
		if errors.Is(err, pgx.ErrNoRows) {
			return "deleted", 0, 0
		}
		if err != nil {
			e.t.Fatalf("read tracking item %s: %v", id, err)
		}
		if len(*seenRevs) == 0 || rev > (*seenRevs)[len(*seenRevs)-1] {
			*seenRevs = append(*seenRevs, rev)
		} else if rev < (*seenRevs)[len(*seenRevs)-1] {
			e.t.Fatalf("non-monotonic tracking item revision for %s: got %d < last %d", id, rev, (*seenRevs)[len(*seenRevs)-1])
		}
		return status, len(*seenRevs), rev
	}
	st1, rev1, rawRev1 := readItem(e.t1ID, &e.t1SeenRevs)
	st2, rev2, rawRev2 := readItem(e.t2ID, &e.t2SeenRevs)

	routineState := "deleted"
	{
		var enabled bool
		var lastStatus pgtype.Text
		var lastDetail string
		err := e.obsPool.QueryRow(ctx,
			`SELECT enabled, last_fire_status, coalesce(last_fire_detail,'') FROM room_reminders WHERE id=$1 AND tenant_id=$2`,
			e.r1ID, e.tenantID).Scan(&enabled, &lastStatus, &lastDetail)
		if err == nil {
			rec := store.RoomReminder{Enabled: enabled, LastFireStatus: lastStatus, LastFireDetail: lastDetail}
			if suspendedForAccess(rec) {
				routineState = "suspended"
			} else if enabled {
				routineState = "enabled"
			} else {
				routineState = "suspended"
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			e.t.Fatalf("read routine %s: %v", e.r1ID, err)
		}
	}

	readWake := func(slot string) (string, string, int) {
		wID := e.wakeIDs[slot]
		if wID == "" {
			return "absent", "none", 0
		}
		var deliveredAt pgtype.Timestamptz
		var msgID pgtype.Text
		err := e.obsPool.QueryRow(ctx,
			`SELECT delivered_at, message_id FROM proactive_pending_wakes WHERE id=$1`, wID).
			Scan(&deliveredAt, &msgID)
		wState := "deleted"
		if err == nil {
			if deliveredAt.Valid {
				wState = "delivered"
				if msgID.Valid && msgID.String != "" {
					e.wakeMsgIDs[slot] = msgID.String
				}
			} else {
				wState = "pending"
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			e.t.Fatalf("read wake %s: %v", wID, err)
		}

		rState := "none"
		if runID := e.wakeRunIDs[slot]; runID != "" {
			var status string
			var runMsgID pgtype.Text
			err := e.obsPool.QueryRow(ctx,
				`SELECT status, message_id FROM routine_runs WHERE id=$1 AND tenant_id=$2`,
				runID, e.tenantID).Scan(&status, &runMsgID)
			if errors.Is(err, pgx.ErrNoRows) {
				rState = "deleted"
			} else if err != nil {
				e.t.Fatalf("read routine_run %s: %v", runID, err)
			} else if status == RunStatusRunning && runMsgID.Valid && runMsgID.String != "" {
				rState = "delivered"
			} else {
				rState = status
			}
		}

		dCount := 0
		if recordedMsgID := e.wakeMsgIDs[slot]; recordedMsgID != "" {
			var cnt int
			if err := e.obsPool.QueryRow(ctx,
				`SELECT count(*) FROM messages WHERE id=$1 AND tenant_id=$2`,
				recordedMsgID, e.tenantID).Scan(&cnt); err != nil {
				e.t.Fatalf("count delivered messages for %s: %v", slot, err)
			}
			dCount = cnt
		}
		return wState, rState, dCount
	}
	ws1, rs1, dc1 := readWake("w1")
	ws2, rs2, dc2 := readWake("w2")

	var archivedAt pgtype.Timestamptz
	if err := e.obsPool.QueryRow(ctx, `SELECT archived_at FROM rooms WHERE id=$1`, e.roomID).Scan(&archivedAt); err != nil {
		e.t.Fatalf("read room archived_at: %v", err)
	}
	var agentStatus string
	if err := e.obsPool.QueryRow(ctx, `SELECT status FROM agent_registrations WHERE actor_id=$1`, e.agentID).Scan(&agentStatus); err != nil {
		e.t.Fatalf("read agent status: %v", err)
	}
	var grantStatus string
	if err := e.obsPool.QueryRow(ctx, `SELECT status FROM external_connection_agent_grants WHERE id=$1`, e.grant.ID).Scan(&grantStatus); err != nil {
		e.t.Fatalf("read grant status: %v", err)
	}
	lastConv, err := q.GetRoomLastConversationAt(ctx, e.roomID)
	if err != nil {
		e.t.Fatalf("GetRoomLastConversationAt: %v", err)
	}
	roomQuiet := Wait(lastConv, e.now, Window) == 0

	return liveDBState{
		itemStateT1:    st1,
		itemStateT2:    st2,
		itemRevT1:      rev1,
		itemRevT2:      rev2,
		rawRevT1:       rawRev1,
		rawRevT2:       rawRev2,
		routineState:   routineState,
		wakeStateW1:    ws1,
		wakeStateW2:    ws2,
		wakeKindW1:     e.wakeKinds["w1"],
		wakeKindW2:     e.wakeKinds["w2"],
		wakeRunStateW1: rs1,
		wakeRunStateW2: rs2,
		deliverCountW1: dc1,
		deliverCountW2: dc2,
		roomQuiet:      roomQuiet,
		deferredDue:    !e.deferredAt.After(e.now),
		grantActive:    grantStatus == "active",
		roomArchived:   archivedAt.Valid,
		agentActive:    agentStatus == "active",
	}
}
