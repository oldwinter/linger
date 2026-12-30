//go:build formal_trace

package reminder

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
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

type sqlPauseHook struct {
	actor   string
	match   string
	reached chan struct{}
	release chan struct{}
	once    sync.Once
}

type sqlStartHandler func(ctx context.Context, actor string, pid uint32, sql string)
type sqlEndHandler func(ctx context.Context, actor string, pid uint32, sql string, err error)

type quietWakeSQLTracer struct {
	mu           sync.Mutex
	onQueryStart sqlStartHandler
	onQueryEnd   sqlEndHandler
	hooks        []*sqlPauseHook
	beforeHooks  []*sqlPauseHook
	actorLastPID map[string]uint32
}

func newQuietWakeSQLTracer() *quietWakeSQLTracer {
	return &quietWakeSQLTracer{actorLastPID: map[string]uint32{}}
}

func (tr *quietWakeSQLTracer) Reset() {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.onQueryStart = nil
	tr.onQueryEnd = nil
	tr.hooks = nil
	tr.beforeHooks = nil
	tr.actorLastPID = map[string]uint32{}
}

func (tr *quietWakeSQLTracer) SetHandlers(startFn sqlStartHandler, endFn sqlEndHandler) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.onQueryStart = startFn
	tr.onQueryEnd = endFn
}

func (tr *quietWakeSQLTracer) ActorPID(actor string) uint32 {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return tr.actorLastPID[actor]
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
	tr.beforeHooks = nil
	tr.mu.Unlock()
}

type traceQueryCtxKey struct{}

type traceQueryStartData struct {
	actor string
	sql   string
	pid   uint32
}

func (tr *quietWakeSQLTracer) TraceQueryStart(ctx context.Context, conn *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	actor := traceActorFromContext(ctx)
	var pid uint32
	if conn != nil && conn.PgConn() != nil {
		pid = conn.PgConn().PID()
	}
	if actor != "" && pid != 0 {
		tr.mu.Lock()
		tr.actorLastPID[actor] = pid
		startFn := tr.onQueryStart
		var matched []*sqlPauseHook
		for _, h := range tr.beforeHooks {
			if h.actor == actor && strings.Contains(data.SQL, h.match) {
				matched = append(matched, h)
			}
		}
		tr.mu.Unlock()
		if startFn != nil {
			startFn(ctx, actor, pid, data.SQL)
		}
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
	return context.WithValue(ctx, traceQueryCtxKey{}, traceQueryStartData{
		actor: actor,
		sql:   data.SQL,
		pid:   pid,
	})
}

func (tr *quietWakeSQLTracer) TraceQueryEnd(ctx context.Context, conn *pgx.Conn, data pgx.TraceQueryEndData) {
	start, ok := ctx.Value(traceQueryCtxKey{}).(traceQueryStartData)
	if !ok || start.actor == "" {
		return
	}
	pid := start.pid
	if pid == 0 && conn != nil && conn.PgConn() != nil {
		pid = conn.PgConn().PID()
	}
	tr.mu.Lock()
	handler := tr.onQueryEnd
	var matched []*sqlPauseHook
	for _, h := range tr.hooks {
		if h.actor == start.actor && strings.Contains(start.sql, h.match) {
			matched = append(matched, h)
		}
	}
	tr.mu.Unlock()

	if handler != nil {
		handler(ctx, start.actor, pid, start.sql, data.Err)
	}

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

var pgMajorVersionRe = regexp.MustCompile(`(\d+)(?:\.\d+)?`)

func postgresBinMajorVersion(binDir string) (int, error) {
	out, err := exec.Command(filepath.Join(binDir, "initdb"), "--version").CombinedOutput()
	if err != nil {
		return 0, fmt.Errorf("initdb --version in %s: %w (%s)", binDir, err, strings.TrimSpace(string(out)))
	}
	m := pgMajorVersionRe.FindStringSubmatch(string(out))
	if len(m) < 2 {
		return 0, fmt.Errorf("parse initdb --version %q", strings.TrimSpace(string(out)))
	}
	major, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, err
	}
	return major, nil
}

func findLocalPostgres17BinDir() (string, error) {
	candidates := []string{}
	if envBin := strings.TrimSpace(os.Getenv("E2E_REAL_PG_BIN")); envBin != "" {
		candidates = append(candidates, envBin)
	}
	candidates = append(candidates,
		"/opt/homebrew/opt/postgresql@17/bin",
		"/usr/lib/postgresql/17/bin",
		"/opt/homebrew/bin",
		"/usr/local/bin",
	)
	if p, err := exec.LookPath("initdb"); err == nil {
		candidates = append(candidates, filepath.Dir(p))
	}
	seen := map[string]bool{}
	var rejected []string
	for _, dir := range candidates {
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		ok := true
		for _, tool := range []string{"initdb", "pg_ctl", "createdb", "postgres"} {
			if _, err := os.Stat(filepath.Join(dir, tool)); err != nil {
				ok = false
				break
			}
		}
		if !ok {
			continue
		}
		major, err := postgresBinMajorVersion(dir)
		if err != nil {
			rejected = append(rejected, fmt.Sprintf("%s (%v)", dir, err))
			continue
		}
		if major < 17 {
			rejected = append(rejected, fmt.Sprintf("%s (PostgreSQL %d < 17)", dir, major))
			continue
		}
		return dir, nil
	}
	return "", fmt.Errorf("formal_trace requires PostgreSQL 17+ binaries (initdb, pg_ctl, createdb, postgres); rejected=%v; set TEST_DATABASE_URL or E2E_REAL_PG_BIN", rejected)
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
		binDir, err := findLocalPostgres17BinDir()
		if err != nil {
			t.Fatalf("formal_trace requires PostgreSQL 17+ (no t.Skip): %v", err)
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

	tracer := newQuietWakeSQLTracer()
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

	// Fail closed unless the live PostgreSQL server is major version 17+ (matching CI pgvector:0.8.6-pg17).
	var serverVerNum int
	var serverVerStr string
	if err := obsPool.QueryRow(ctx,
		`SELECT current_setting('server_version_num')::int, current_setting('server_version')`).
		Scan(&serverVerNum, &serverVerStr); err != nil {
		t.Fatalf("query server_version_num: %v", err)
	}
	if serverVerNum < 170000 {
		t.Fatalf("formal_trace requires PostgreSQL 17+ (matching CI), got %s (server_version_num=%d)", serverVerStr, serverVerNum)
	}

	// Test-only append-only wake provenance table + AFTER INSERT / BEFORE UPDATE / BEFORE DELETE triggers
	// on proactive_pending_wakes. Capturing initial columns on AFTER INSERT preserves immutable routine_run_id
	// even if a subsequent DELETE FROM routine_runs fires ON DELETE SET NULL on proactive_pending_wakes.
	if _, err := obsPool.Exec(ctx, `
		CREATE TABLE IF NOT EXISTS public._formal_trace_wake_provenance (
			id text PRIMARY KEY,
			room_id text NOT NULL,
			source text NOT NULL,
			urgent boolean NOT NULL,
			deliver_at timestamptz,
			local_computer_id text,
			webhook_endpoint_id text,
			fired_routine_id text,
			routine_run_id text,
			tracking_item_id text,
			plan_item_ids text[],
			created_at timestamptz NOT NULL,
			delivered_at timestamptz,
			message_id text
		);
		CREATE OR REPLACE FUNCTION public._formal_trace_capture_wake_insert() RETURNS trigger AS $$
		BEGIN
			INSERT INTO public._formal_trace_wake_provenance (
				id, room_id, source, urgent, deliver_at, local_computer_id, webhook_endpoint_id,
				fired_routine_id, routine_run_id, tracking_item_id, plan_item_ids, created_at,
				delivered_at, message_id
			) VALUES (
				NEW.id, NEW.room_id, NEW.source, NEW.urgent, NEW.deliver_at, NEW.local_computer_id, NEW.webhook_endpoint_id,
				NEW.fired_routine_id, NEW.routine_run_id, NEW.tracking_item_id, NEW.plan_item_ids, NEW.created_at,
				NEW.delivered_at, NEW.message_id
			)
			ON CONFLICT (id) DO NOTHING;
			RETURN NEW;
		END;
		$$ LANGUAGE plpgsql;
		DROP TRIGGER IF EXISTS _formal_trace_wake_after_insert ON public.proactive_pending_wakes;
		CREATE TRIGGER _formal_trace_wake_after_insert
			AFTER INSERT ON public.proactive_pending_wakes
			FOR EACH ROW
			EXECUTE FUNCTION public._formal_trace_capture_wake_insert();
		CREATE OR REPLACE FUNCTION public._formal_trace_capture_wake_update() RETURNS trigger AS $$
		BEGIN
			INSERT INTO public._formal_trace_wake_provenance (
				id, room_id, source, urgent, deliver_at, local_computer_id, webhook_endpoint_id,
				fired_routine_id, routine_run_id, tracking_item_id, plan_item_ids, created_at,
				delivered_at, message_id
			) VALUES (
				OLD.id, OLD.room_id, OLD.source, OLD.urgent, OLD.deliver_at, OLD.local_computer_id, OLD.webhook_endpoint_id,
				OLD.fired_routine_id, OLD.routine_run_id, OLD.tracking_item_id, OLD.plan_item_ids, OLD.created_at,
				NEW.delivered_at, NEW.message_id
			)
			ON CONFLICT (id) DO UPDATE SET
				delivered_at   = COALESCE(public._formal_trace_wake_provenance.delivered_at, EXCLUDED.delivered_at),
				message_id     = COALESCE(public._formal_trace_wake_provenance.message_id, EXCLUDED.message_id),
				routine_run_id = COALESCE(public._formal_trace_wake_provenance.routine_run_id, EXCLUDED.routine_run_id);
			RETURN NEW;
		END;
		$$ LANGUAGE plpgsql;
		DROP TRIGGER IF EXISTS _formal_trace_wake_before_deliver ON public.proactive_pending_wakes;
		CREATE TRIGGER _formal_trace_wake_before_deliver
			BEFORE UPDATE ON public.proactive_pending_wakes
			FOR EACH ROW
			WHEN (OLD.delivered_at IS NULL AND NEW.delivered_at IS NOT NULL)
			EXECUTE FUNCTION public._formal_trace_capture_wake_update();
		CREATE OR REPLACE FUNCTION public._formal_trace_capture_wake_delete() RETURNS trigger AS $$
		BEGIN
			INSERT INTO public._formal_trace_wake_provenance (
				id, room_id, source, urgent, deliver_at, local_computer_id, webhook_endpoint_id,
				fired_routine_id, routine_run_id, tracking_item_id, plan_item_ids, created_at,
				delivered_at, message_id
			) VALUES (
				OLD.id, OLD.room_id, OLD.source, OLD.urgent, OLD.deliver_at, OLD.local_computer_id, OLD.webhook_endpoint_id,
				OLD.fired_routine_id, OLD.routine_run_id, OLD.tracking_item_id, OLD.plan_item_ids, OLD.created_at,
				OLD.delivered_at, OLD.message_id
			)
			ON CONFLICT (id) DO UPDATE SET
				delivered_at   = COALESCE(public._formal_trace_wake_provenance.delivered_at, EXCLUDED.delivered_at),
				message_id     = COALESCE(public._formal_trace_wake_provenance.message_id, EXCLUDED.message_id),
				routine_run_id = COALESCE(public._formal_trace_wake_provenance.routine_run_id, EXCLUDED.routine_run_id);
			RETURN OLD;
		END;
		$$ LANGUAGE plpgsql;
		DROP TRIGGER IF EXISTS _formal_trace_wake_before_delete ON public.proactive_pending_wakes;
		CREATE TRIGGER _formal_trace_wake_before_delete
			BEFORE DELETE ON public.proactive_pending_wakes
			FOR EACH ROW
			EXECUTE FUNCTION public._formal_trace_capture_wake_delete();
	`); err != nil {
		t.Fatalf("install formal_trace wake provenance triggers: %v", err)
	}

	return mainPool, obsPool, tracer
}

type quietWakeTraceEnv struct {
	t        *testing.T
	mainPool *pgxpool.Pool
	obsPool  *pgxpool.Pool
	tracer   *quietWakeSQLTracer

	tenantID       string
	roomID         string
	humanID        string
	otherAccountID string
	agentID        string
	owner          TrackingOwner
	svc            *Service
	tracking       *TrackingService

	t1ID      string
	t2ID      string
	revBase   int64
	r1ID      string
	connID    string
	grant     GrantReference
	compID    string
	webhookID string

	baseNow     time.Time
	humanFields TrackingFields

	// mu synchronizes all mutable harness metadata across concurrent D/T goroutines.
	mu         sync.RWMutex
	now        time.Time
	morningAt  time.Time
	wakeIDs    map[string]string // "w1"/"w2" -> real DB wake ID
	wakeRunIDs map[string]string // "w1"/"w2" -> real DB routine_runs ID
	wakeJobs   map[string]deliverArgs
}

func newQuietWakeTraceEnv(t *testing.T, mainPool, obsPool *pgxpool.Pool, tracer *quietWakeSQLTracer) *quietWakeTraceEnv {
	t.Helper()
	ctx := t.Context()

	tenantID := ids.New("ten")
	roomID := ids.New("room")
	humanID := ids.New("human")
	otherAccountID := ids.New("acct")
	agentID := ids.New("bot")
	connID := ids.New("conn")
	grantID := ids.New("grant")
	compID := "comp_" + hex.EncodeToString([]byte(ids.New("c")[2:10]))
	webhookID := ids.New("wh")

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := obsPool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("fixture exec %q: %v", sql, err)
		}
	}

	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`,
		humanID, otherAccountID)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$3,'human','Owner',$1,NULL),($2,$3,'agent','AnotherMe',NULL,'anotherme-'||$2)`,
		humanID, agentID, tenantID)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
		agent_type,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id)
		VALUES($1,$2,$1,'active','Assist owner','test-model',$3,'anotherme',$3,$3,$4,'codex','grant_test')`,
		agentID, tenantID, humanID, compID)
	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,direct_human_actor_id,direct_agent_actor_id)
		VALUES ($1,$2,'AnotherMe Direct',$3,$3,$4)`, roomID, tenantID, humanID, agentID)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, roomID, tenantID, humanID, agentID)
	exec(`INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,toolkit_slug)
		VALUES ($1,$2,'gmail',$1,'active','gmail')`, connID, humanID)
	exec(`INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
		VALUES ($1,$2,$3,$4,$5,'active')`, grantID, connID, tenantID, agentID, humanID)
	exec(`INSERT INTO local_computers(computer_id,display_name,status,owner_tenant_id,owner_actor_id,last_seen_at)
		VALUES ($1,'Owner Mac','online',$2,$3,now())`, compID, tenantID, humanID)
	exec(`INSERT INTO webhook_endpoints(id,tenant_id,owner_actor_id,name,adapter,secret_ciphertext,created_by_actor_id,enabled,managed)
		VALUES ($1,$2,$3,'Alerts','standard','\x0102'::bytea,$3,true,false)`, webhookID, tenantID, humanID)

	owner := TrackingOwner{TenantID: tenantID, ActorID: humanID}
	fields := TrackingFields{
		Kind:           "todo",
		Content:        "Follow up item",
		SourceRef:      "message:origin",
		SourceDate:     "2026-12-22",
		SourceTimezone: "UTC",
	}

	// Order Create inputs by deterministic trackingStableID so PostgreSQL assigns revBase+1 to t1 and revBase+2 to t2.
	keyA, keyB := "item-alpha", "item-beta"
	if trackingStableID(owner, keyA) > trackingStableID(owner, keyB) {
		keyA, keyB = keyB, keyA
	}
	trackingSvc := NewTrackingService(mainPool)
	created, err := trackingSvc.Apply(ctx, owner, TrackingChanges{
		Create: []TrackingCreate{
			{TrackingFields: fields, IdempotencyKey: keyA},
			{TrackingFields: fields, IdempotencyKey: keyB},
		},
	})
	if err != nil || len(created.Items) != 2 {
		t.Fatalf("seed tracking items: items=%+v err=%v", created, err)
	}
	itemT1, itemT2 := created.Items[0], created.Items[1]
	if itemT1.ID >= itemT2.ID || itemT2.Revision != itemT1.Revision+1 {
		t.Fatalf("unexpected seeded tracking order/revs: t1=%+v t2=%+v", itemT1, itemT2)
	}
	revBase := itemT1.Revision - 1

	baseNow := time.Now().UTC().Add(time.Hour).Truncate(time.Second)
	morningAt := baseNow.Add(9*time.Hour + time.Minute)

	svc := New(mainPool)
	svc.SetClock(func() time.Time { return baseNow })
	minutes := 10
	agentAuth := Authority{TenantID: tenantID, RoomID: roomID, ActorID: agentID}
	createdRoutine, err := svc.Create(ctx, AgentCaller(agentAuth), roomID, ids.New("key"), make([]byte, 32), CreateInput{
		Name:            "Track t1",
		Instruction:     "Check t1 status",
		TrackingItemID:  itemT1.ID,
		TrackingPurpose: "monitor item t1",
		Cadence:         Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
	})
	if err != nil {
		t.Fatalf("seed routine r1: %v", err)
	}

	env := &quietWakeTraceEnv{
		t:              t,
		mainPool:       mainPool,
		obsPool:        obsPool,
		tracer:         tracer,
		tenantID:       tenantID,
		roomID:         roomID,
		humanID:        humanID,
		otherAccountID: otherAccountID,
		agentID:        agentID,
		owner:          owner,
		svc:            svc,
		tracking:       trackingSvc,
		t1ID:           itemT1.ID,
		t2ID:           itemT2.ID,
		revBase:        revBase,
		r1ID:           createdRoutine.Value.ID,
		connID:         connID,
		grant:          GrantReference{ID: grantID, Revision: 1, ConnectionID: connID, AgentActorID: agentID, TenantID: tenantID},
		compID:         compID,
		webhookID:      webhookID,
		baseNow:        baseNow,
		humanFields:    fields,
		now:            baseNow,
		morningAt:      morningAt,
		wakeIDs:        map[string]string{},
		wakeRunIDs:     map[string]string{},
		wakeJobs:       map[string]deliverArgs{},
	}
	svc.SetClock(func() time.Time { return env.getNow() })
	return env
}

func (e *quietWakeTraceEnv) getNow() time.Time {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.now
}

func (e *quietWakeTraceEnv) setNow(ts time.Time) {
	e.mu.Lock()
	e.now = ts
	e.mu.Unlock()
}

func (e *quietWakeTraceEnv) getMorningAt() time.Time {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.morningAt
}

func (e *quietWakeTraceEnv) setMorningAt(ts time.Time) {
	e.mu.Lock()
	e.morningAt = ts
	e.mu.Unlock()
}

func (e *quietWakeTraceEnv) recordEnqueuedWake(slot, wakeID, runID string, job deliverArgs) {
	e.mu.Lock()
	e.wakeIDs[slot] = wakeID
	if runID != "" {
		e.wakeRunIDs[slot] = runID
	}
	e.wakeJobs[slot] = job
	e.mu.Unlock()
}

func (e *quietWakeTraceEnv) existingWakeIDs() []string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	out := make([]string, 0, len(e.wakeIDs))
	for _, id := range e.wakeIDs {
		if id != "" {
			out = append(out, id)
		}
	}
	return out
}

func (e *quietWakeTraceEnv) getWakeID(slot string) string {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.wakeIDs[slot]
}

func (e *quietWakeTraceEnv) getWakeJob(slot string) (deliverArgs, bool) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	j, ok := e.wakeJobs[slot]
	return j, ok
}

func (e *quietWakeTraceEnv) snapshotWakeMeta() (time.Time, map[string]string, map[string]string) {
	e.mu.RLock()
	defer e.mu.RUnlock()
	wIDs := make(map[string]string, len(e.wakeIDs))
	for k, v := range e.wakeIDs {
		wIDs[k] = v
	}
	rIDs := make(map[string]string, len(e.wakeRunIDs))
	for k, v := range e.wakeRunIDs {
		rIDs[k] = v
	}
	return e.now, wIDs, rIDs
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
	e.mu.RLock()
	defer e.mu.RUnlock()
	for _, slot := range []string{"w1", "w2"} {
		if e.wakeIDs[slot] == realID {
			return slot
		}
	}
	return ""
}
