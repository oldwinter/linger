package reminder

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
)

type routineFixture struct {
	pool *pgxpool.Pool
	svc  *Service
	auth Authority
	bot  string
	now  time.Time
}

func (f *routineFixture) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.pool.Exec(t.Context(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func newRoutineFixture(t *testing.T) *routineFixture {
	t.Helper()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	tenant, room, human, bot := ids.New("ten"), ids.New("room"), ids.New("human"), ids.New("bot")
	f := &routineFixture{pool: pool, svc: New(pool), bot: bot, auth: Authority{TenantID: tenant, RoomID: room, ActorID: human}, now: time.Date(2026, 12, 21, 8, 0, 0, 0, time.UTC)}
	f.svc.SetClock(func() time.Time { return f.now })
	t.Cleanup(func() {
		defer pool.Close()
		ctx := context.Background()
		clean := func(sql string, args ...any) {
			if _, err := pool.Exec(ctx, sql, args...); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		}
		clean("DELETE FROM river_job WHERE args->>'reminder_id' IN (SELECT id FROM room_reminders WHERE tenant_id=$1)", tenant)
		clean("DELETE FROM room_member_states WHERE room_id=$1", room)
		clean("DELETE FROM command_replays WHERE scope=$1", "agent:"+bot)
		for _, table := range []string{"proactive_pending_wakes", "routine_runs", "room_reminders", "memory_index.tracking_items", "messages", "room_events", "room_members", "rooms", "agent_registrations", "actors"} {
			clean("DELETE FROM "+table+" WHERE tenant_id=$1", tenant)
		}
		clean("DELETE FROM accounts WHERE id=$1", human)
	})
	f.exec(t, `INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x')`, human)
	f.exec(t, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
        ($1,$3,'human','Owner',$1,NULL),($2,$3,'agent','Assistant',NULL,'helper-'||$2)`, human, bot, tenant)
	f.exec(t, `INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
        agent_type,represented_human_actor_id,user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id)
        VALUES($1,$2,$1,'active','Test','test-model',$3,'anotherme',$3,$3,'comp_test','codex','grant_test')`, bot, tenant, human)
	f.exec(t, `INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Scheduled checks',$3)`, room, tenant, human)
	f.exec(t, `INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
        ($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3)`, room, tenant, human, bot)
	return f
}

func (f *routineFixture) read(t *testing.T, id string) Reminder {
	t.Helper()
	r, err := f.svc.Get(t.Context(), f.auth, id)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (f *routineFixture) resume(t *testing.T, id string) time.Time {
	t.Helper()
	enabled := true
	res, err := f.svc.Update(t.Context(), HumanCaller(f.auth.ActorID), id, "", nil, UpdateInput{Enabled: &enabled})
	if err != nil {
		t.Fatal(err)
	}
	next := res.Value.NextRunAt
	if !res.Value.Enabled || next == nil || !next.After(f.now) {
		t.Fatalf("resume: %+v", res.Value)
	}
	return *next
}

func TestTrackingGoalPausePostgres(t *testing.T) {
	f := newRoutineFixture(t)
	ctx := t.Context()
	item := ids.New("ti")
	f.exec(t, `INSERT INTO memory_index.tracking_items(id,tenant_id,owner_actor_id,kind,content,source_ref,source_timezone)
        VALUES ($1,$2,$3,'todo','Check release','reports/release.json','UTC')`, item, f.auth.TenantID, f.auth.ActorID)
	create := func(purpose string) Reminder {
		t.Helper()
		cmd := "test -f reports/release.json"
		minutes := 10
		a := f.auth
		a.ActorID = f.bot
		hash := sha256.Sum256([]byte(purpose))
		r, err := f.svc.Create(ctx, AgentCaller(a), a.RoomID, ids.New("key"), hash[:], CreateInput{
			Name: "Check release", Instruction: "Check for a release", TrackingItemID: item, TrackingPurpose: purpose,
			PrecheckCommand: &cmd, Cadence: Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
		})
		if err != nil {
			t.Fatal(err)
		}
		return r.Value
	}
	goal := create(`{"stop_when":"precheck_passed","source_ref":"reports/release.json"}`)
	ordinary := create("Check for releases")
	counts := map[string]int{}
	f.svc.SetPrecheckRunner(func(_ context.Context, r Reminder) (PrecheckResult, error) {
		counts[r.ID]++
		if counts[r.ID] == 3 {
			return PrecheckResult{Passed: true}, nil
		}
		return PrecheckResult{ExitCode: 1}, nil
	})
	start := *goal.NextRunAt
	for tick := 1; tick <= 4; tick++ {
		f.now = start.Add(time.Duration(tick-1) * 10 * time.Minute)
		for _, r := range []Reminder{goal, ordinary} {
			_, delivered, err := f.svc.fireOccurrence(ctx, r.ID, f.now)
			if err != nil || (r.ID == goal.ID && delivered) {
				t.Fatalf("tick %d: delivered=%v err=%v", tick, delivered, err)
			}
		}
		if counts[goal.ID] != min(tick, 3) || counts[ordinary.ID] != tick {
			t.Fatalf("tick %d: %v", tick, counts)
		}
		got := f.read(t, goal.ID)
		if got.Enabled != (tick < 3) || (got.NextRunAt != nil) != got.Enabled || !f.read(t, ordinary.ID).Enabled {
			t.Fatalf("tick %d: %+v", tick, got)
		}
	}
	paused := f.read(t, goal.ID)
	var receipt trackingReceipt
	if err := json.Unmarshal([]byte(paused.LastFireDetail), &receipt); err != nil || !receipt.GoalMet || receipt.SourceRef != "reports/release.json" || !receipt.MatchedAt.Equal(start.Add(20*time.Minute)) || receipt.Summary == "" {
		t.Fatalf("receipt=%q err=%v", paused.LastFireDetail, err)
	}
	runs, err := f.svc.ListRuns(ctx, f.auth, goal.ID, "", 10)
	if err != nil || len(runs.Items) != 3 || runs.Items[0].Status != RunStatusSucceeded || runs.Items[0].FinishedAt == nil || runs.Items[0].Summary != paused.LastFireDetail || runs.Items[0].MessageID != nil {
		t.Fatalf("runs=%+v err=%v", runs, err)
	}
	other := f.auth
	other.TenantID = ids.New("ten")
	if _, err := f.svc.ListRuns(ctx, other, goal.ID, "", 10); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant receipt read: %v", err)
	}
	if _, err := f.svc.Get(ctx, other, goal.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-tenant routine read: %v", err)
	}
	next := f.resume(t, goal.ID)
	t.Logf("checks=%d tick4_checks=0 default_checks=%d receipt=%s resumed_for=%s", counts[goal.ID], counts[ordinary.ID], paused.LastFireDetail, next)
	f.now = next
	if _, _, err := f.svc.fireOccurrence(ctx, goal.ID, next); err != nil || counts[goal.ID] != 4 {
		t.Fatalf("after resume: checks=%d err=%v", counts[goal.ID], err)
	}
}

func TestTrackingGoalRequiresExplicitReadOnlyCondition(t *testing.T) {
	cmd := "test -f reports/release.json"
	const goal = `{"stop_when":"precheck_passed","source_ref":"reports/release.json"}`
	if _, ok := parseTrackingGoal("pause when found"); ok {
		t.Fatal("prose enabled a stop condition")
	}
	for _, test := range []struct {
		purpose    string
		cmd        *string
		kind, mode string
	}{
		{goal, nil, "daily", ResultsToRoom},
		{`{"stop_when":"precheck_passed","source_ref":"` + strings.Repeat("&", 150) + `"}`, &cmd, "daily", ResultsToRoom},
		{goal, &cmd, "once", ResultsToRoom},
		{goal, &cmd, "daily", ResultsToExternalChannel},
		{`{"stop_when":"precheck_passed"}`, &cmd, "daily", ResultsToRoom},
		{`{"stop_when":"precheck_passed","source_ref":"https://example.com/a?token=secret"}`, &cmd, "daily", ResultsToRoom},
	} {
		if err := validateTrackingGoal(test.purpose, test.cmd, test.kind, test.mode); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid condition: %v", err)
		}
	}
}
