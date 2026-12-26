package reminder

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRoutineEventUpgradePostgres(t *testing.T) {
	t.Parallel()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenant, room := "tenant_"+suffix, "room_"+suffix
	alice, bob, bot := "alice_"+suffix, "bob_"+suffix, "bot_"+suffix
	hook := "wh_" + suffix
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	defer func() {
		exec("DELETE FROM river_job WHERE args->>'reminder_id' IN (SELECT id FROM room_reminders WHERE tenant_id=$1)", tenant)
		for _, table := range []string{"routine_event_listener_receipts", "routine_runs", "room_reminders", "messages", "room_events", "webhook_endpoints", "room_members", "rooms", "agent_registrations", "actors"} {
			if _, err := pool.Exec(ctx, "DELETE FROM "+table+" WHERE tenant_id=$1", tenant); err != nil {
				t.Errorf("clean up %s: %v", table, err)
			}
		}
		exec("DELETE FROM command_replays WHERE scope=$1", "agent:"+alice)
		exec("DELETE FROM accounts WHERE id IN ($1,$2)", alice, bob)
	}()
	exec(`INSERT INTO accounts(id,email,password_hash) VALUES ($1,$1||'@example.com','x'),($2,$2||'@example.com','x')`, alice, bob)
	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
   ($1,$4,'human','Alice',$1,NULL),($2,$4,'human','Bob',$2,NULL),($3,$4,'agent','Bob helper',NULL,'helper-'||$3)`, alice, bob, bot, tenant)
	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id)
   VALUES($1,$2,$1,'active','Test','test-model',$3,'comp_test','codex','grant_test')`, bot, tenant, bob)
	exec("INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ($1,$2,'Shared',$3)", room, tenant, alice)
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
   ($1,$2,$3,'owner',$3),($1,$2,$4,'member',$3),($1,$2,$5,'member',$3)`, room, tenant, alice, bob, bot)
	exec(`INSERT INTO webhook_endpoints(id,tenant_id,owner_actor_id,name,adapter,secret_ciphertext,created_by_actor_id)
   VALUES($1,$2,$3,'Alice inbox','standard','fixture',$3)`, hook, tenant, alice)
	svc := New(pool)
	queries := store.New(pool)
	owner, other := HumanCaller(alice), HumanCaller(bob)
	auth := Authority{TenantID: tenant, RoomID: room, ActorID: alice}
	agent := Authority{TenantID: tenant, RoomID: room, ActorID: bot}
	if got := resolveAdvisorOwnerActorID(ctx, queries, tenant, bot); got != bob {
		t.Fatalf("sponsor = %q", got)
	}
	if got := resolveAdvisorOwnerActorID(ctx, queries, tenant, "unknown"); got != "" {
		t.Fatalf("unexpected fallback %q", got)
	}
	minutes := 10
	loud, paused := true, false
	precheck := "git status"
	input := CreateInput{Name: "Monitor", Instruction: "Check teamhub webhook", FailLoudOnMissingSource: &loud, PrecheckCommand: &precheck, Cadence: Cadence{Kind: "every_n_minutes", IntervalMinutes: &minutes, Timezone: "UTC"}}
	current, err := svc.Create(ctx, owner, room, "", nil, input)
	if err != nil {
		t.Fatal(err)
	}
	id := current.Value.ID
	if current.Value.EventUpgradeSuggestion == nil {
		t.Fatal("expected upgrade for Alice")
	}
	tainted := auth
	tainted.ExternalNonOwner = true
	for _, reader := range []Authority{tainted, agent} {
		got, err := svc.Get(ctx, reader, id)
		if err != nil || got.EventUpgradeSuggestion != nil {
			t.Fatalf("get suggestion = %+v, %v", got.EventUpgradeSuggestion, err)
		}
		page, err := svc.List(ctx, reader, "", 20)
		if err != nil || len(page.Items) != 1 || page.Items[0].EventUpgradeSuggestion != nil {
			t.Fatalf("unexpected list %+v, %v", page, err)
		}
	}
	agentInput := input
	agentInput.PrecheckCommand = nil
	createdByAgent, err := svc.Create(ctx, AgentCaller(agent), room, "", nil, agentInput)
	if err != nil || createdByAgent.Value.EventUpgradeSuggestion != nil {
		t.Fatalf("agent creation returned another owner's source: %+v %v", createdByAgent.Value.EventUpgradeSuggestion, err)
	}
	if _, err := svc.DismissEventUpgrade(ctx, owner, createdByAgent.Value.ID, createdByAgent.Value.Revision); !errors.Is(err, ErrForbidden) {
		t.Fatalf("foreign sponsor dismissal = %v", err)
	}
	for _, patch := range []UpdateInput{{QuietWhenUnchanged: &loud}, {FailLoudOnMissingSource: &paused}} {
		if _, err := svc.Update(ctx, other, id, "", nil, patch); !errors.Is(err, ErrForbidden) {
			t.Fatalf("protected patch = %v", err)
		}
	}
	for _, op := range []func(context.Context, Caller, string, int64) (Result, error){svc.ApplyEventUpgrade, svc.DismissEventUpgrade, svc.RollbackEventUpgrade} {
		if _, err := op(ctx, other, id, current.Value.Revision); !errors.Is(err, ErrForbidden) {
			t.Fatalf("foreign upgrade mutation = %v", err)
		}
	}
	current, err = svc.ApplyEventUpgrade(ctx, owner, id, current.Value.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if c := current.Value.Cadence; c.Kind != "event_listener" || len(c.EventRules) != 1 || c.EventRules[0].WebhookID != hook || current.Value.NextRunAt != nil || current.Value.PrecheckCommand != nil || !current.Value.EventUpgradeRollbackAvailable {
		t.Fatalf("upgrade = %+v", current.Value)
	}
	for _, eventID := range []string{"first\x00event", "second\xffevent", strings.Repeat("x", 520) + "1", strings.Repeat("x", 520) + "2"} {
		ev := EventListenerEvent{TenantID: tenant, OwnerActorID: alice, WebhookEndpointID: hook, Source: "webhook", Event: "call", EventID: eventID, Subject: "test", Summary: "Delivery"}
		if result, err := svc.TriggerEventListeners(ctx, ev); err != nil || len(result) != 1 {
			t.Fatalf("delivery = %+v %v", result, err)
		}
		if _, err := svc.TriggerEventListeners(ctx, ev); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM routine_event_listener_receipts WHERE routine_id=$1", id).Scan(&count); err != nil || count != 4 {
		t.Fatalf("receipts = %d, %v", count, err)
	}
	if got, err := svc.Get(ctx, auth, id); err != nil || !got.Enabled {
		t.Fatalf("listener stopped: %+v %v", got, err)
	}
	hash := sha256.Sum256([]byte("webhook failure"))
	if _, err := svc.ReportSourceFailure(ctx, agent, id, "webhook", "missing", "attempt", hash[:]); !errors.Is(err, ErrForbidden) {
		t.Fatalf("foreign report = %v", err)
	}
	current, err = svc.Update(ctx, owner, id, "", nil, UpdateInput{Enabled: &paused})
	if err != nil {
		t.Fatal(err)
	}
	current, err = svc.RollbackEventUpgrade(ctx, owner, id, current.Value.Revision)
	if err != nil || current.Value.Enabled || current.Value.NextRunAt != nil || current.Value.Cadence.Kind != "every_n_minutes" || current.Value.PrecheckCommand == nil || *current.Value.PrecheckCommand != precheck {
		t.Fatalf("paused rollback = %+v, %v", current.Value, err)
	}
	if _, err := svc.ReportSourceFailure(ctx, agent, id, "webhook", "missing", "attempt", hash[:]); !errors.Is(err, ErrForbidden) {
		t.Fatalf("unbound protected routine accepted foreign report: %v", err)
	}
	report := func(digest []byte) (RoutineRun, error) {
		return svc.ReportSourceFailure(ctx, auth, id, "webhook", "missing", "attempt", digest)
	}
	first, err := report(hash[:])
	if err != nil {
		t.Fatal(err)
	}
	replay, err := report(hash[:])
	if err != nil || first.ID == "" || first.ID != replay.ID {
		t.Fatalf("replay %q vs %q, %v", first.ID, replay.ID, err)
	}
	otherHash := sha256.Sum256([]byte("different"))
	if _, err := report(otherHash[:]); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("conflicting replay = %v", err)
	}
	current, err = svc.Update(ctx, owner, id, "", nil, UpdateInput{Enabled: &loud})
	if err != nil {
		t.Fatal(err)
	}
	current, err = svc.ApplyEventUpgrade(ctx, owner, id, current.Value.Revision)
	if err != nil {
		t.Fatal(err)
	}
	replacement := Cadence{Kind: "event_listener", Timezone: "UTC", EventRules: []EventRule{{Source: "webhook", Event: "call", WebhookID: hook, Contains: "deploy"}}}
	current, err = svc.Update(ctx, owner, id, "", nil, UpdateInput{ExpectedRevision: current.Value.Revision, Cadence: &replacement, Enabled: &paused})
	if err != nil || current.Value.EventUpgradeRollbackAvailable {
		t.Fatalf("replace = %+v, %v", current.Value, err)
	}
	for _, op := range []func(context.Context, Caller, string, int64) (Result, error){svc.DismissEventUpgrade, svc.RollbackEventUpgrade} {
		if _, err := op(ctx, other, id, current.Value.Revision); !errors.Is(err, ErrForbidden) {
			t.Fatalf("foreign listener mutation = %v", err)
		}
	}
	if _, err := svc.RollbackEventUpgrade(ctx, owner, id, current.Value.Revision); !errors.Is(err, ErrNoEventUpgradeRollback) {
		t.Fatalf("stale rollback = %v", err)
	}
	exec("DELETE FROM webhook_endpoints WHERE id=$1", hook)
	for _, pair := range [][2]string{{"webhook", "hook:deleted"}, {"channel", "slack"}, {"channel", "wechat"}, {"github", "owner/repo#42"}, {"linear", "eng-123"}} {
		record := store.RoomReminder{TenantID: tenant, RoomID: room, CreatedByActorID: alice, WaitEventSource: optionalNonEmptyText(pair[0]), WaitEventKey: optionalNonEmptyText(pair[1]), FailLoudOnMissingSource: true}
		issue, err := checkBoundSourceHealthTx(ctx, queries, record)
		if err != nil || issue == nil || issue.reason != "connected source was removed or disconnected" {
			t.Fatalf("missing %v = %+v, %v", pair, issue, err)
		}
	}
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	quota, err := svc.ScheduleQuotaWaitTx(ctx, tx, QuotaWaitScheduleRequest{TenantID: tenant, RoomID: room, CreatedByActorID: alice, TaskID: "task_" + suffix, ResumeAt: time.Now().Add(time.Hour)})
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ReportSourceFailure(ctx, agent, quota, "webhook", "missing", "quota", hash[:]); !errors.Is(err, ErrForbidden) {
		t.Fatalf("quota report = %v", err)
	}
	deadline := time.Now().UTC().Add(time.Hour).Truncate(time.Second)
	wait := CreateInput{Name: "Wait", Instruction: "Check source", FailLoudOnMissingSource: &loud, Cadence: Cadence{Kind: "once_wait", Timezone: "UTC", WaitEventSource: "webhook", WaitEventKey: "hook:removed", RunAt: &deadline}}
	scheduled, err := svc.Create(ctx, owner, room, "", nil, wait)
	if err != nil {
		t.Fatal(err)
	}
	svc.SetClock(func() time.Time { return deadline })
	result, delivered, err := svc.fireOccurrence(ctx, scheduled.Value.ID, deadline)
	if err != nil || delivered || result.FireStatus != RunStatusFailedMissingSource || result.MessageID == "" {
		t.Fatalf("scheduled missing source: %+v, %v", result, err)
	}
	manual, err := svc.RunNow(ctx, owner, id, "", nil)
	if err != nil || manual.Value.LastFireStatus == nil || *manual.Value.LastFireStatus != RunStatusFailedMissingSource {
		t.Fatalf("manual = %+v, %v", manual.Value, err)
	}
	t.Run("policy rejection fails history while business skips stay quiet", func(t *testing.T) {
		for _, rejected := range []bool{false, true} {
			check, err := svc.Create(ctx, owner, room, "", nil, input)
			if err != nil {
				t.Fatal(err)
			}
			svc.SetPrecheckRunner(func(context.Context, Reminder) (PrecheckResult, error) {
				return PrecheckResult{RejectedByPolicy: rejected, Detail: "same detail", ExitCode: 1}, nil
			})
			due := *check.Value.NextRunAt
			svc.SetClock(func() time.Time { return due })
			if _, delivered, err := svc.fireOccurrence(ctx, check.Value.ID, due); err != nil || delivered {
				t.Fatalf("precheck delivered = %t, %v", delivered, err)
			}
			want := RunStatusSkippedPrecheck
			if rejected {
				want = RunStatusFailed
			}
			var status string
			if err := pool.QueryRow(ctx, "SELECT status FROM routine_runs WHERE routine_id=$1", check.Value.ID).Scan(&status); err != nil || status != want {
				t.Fatalf("policy=%t: got %q, want %q, %v", rejected, status, want, err)
			}
		}
	})
}
