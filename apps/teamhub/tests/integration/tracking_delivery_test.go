package integration_test

import (
	"context"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/app"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func waitForTrackingLock(t *testing.T, env *testEnv, tx pgx.Tx) {
	t.Helper()
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); {
		var waiting bool
		if err := env.pool.QueryRow(t.Context(), "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid)))", tx.Conn().PgConn().PID()).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("transaction never reached the expected lock")
}

func TestTrackingItemsDeliveryLockOrder(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil)
	ctx := t.Context()
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	room := anotherMeRoomID(t, pool, owner.ActorID)
	agent := anotherMeActorID(t, env, acmeTenant, owner.ActorID)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	svc := reminder.NewTrackingService(pool)
	fields := reminder.TrackingFields{Kind: "todo", Content: "Check status", SourceRef: "message:initial", SourceDate: "2026-12-22", SourceTimezone: "UTC"}
	result, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{
		{TrackingFields: fields, IdempotencyKey: "flight"}, {TrackingFields: fields, IdempotencyKey: "train"},
		{TrackingFields: fields, IdempotencyKey: "hotel"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	a, b := result.Items[0], result.Items[1]
	if a.ID > b.ID {
		a, b = b, a
	}

	exec(`INSERT INTO proactive_pending_wakes
 (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source,tracking_item_id,plan_item_ids,created_at)
 VALUES ('wake_b',$1,$2,$3,$4,'Check train','routine',$5,NULL,now()-interval '1 second'),
 ('wake_a',$1,$2,$3,$4,'Plan flight','plan',NULL,ARRAY[$6]::text[],now())`, acmeTenant, room, owner.ActorID, agent, b.ID, a.ID)

	// Hold A as a Memory writer would. The worker cannot hold B while
	// waiting for A, even though B is the first delivery in its queue.
	{
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if _, err := tx.Exec(ctx, "SELECT id FROM memory_index.tracking_items WHERE id=$1 FOR NO KEY UPDATE", a.ID); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			_, err := reminder.Deliver(ctx, pool, "wake_b", time.Now().Add(reminder.Window+time.Minute), reminder.Window)
			done <- err
		}()
		waitForTrackingLock(t, env, tx)
		if _, err := tx.Exec(ctx, "SELECT id FROM memory_index.tracking_items WHERE id=$1 FOR NO KEY UPDATE NOWAIT", b.ID); err != nil {
			t.Fatalf("worker held B while waiting for A: %v", err)
		}
		// A new item joined the queue while delivery waited. The worker
		// must include it in the locked batch, not mistake it for closed.
		exec(`INSERT INTO proactive_pending_wakes
 (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source,tracking_item_id)
 VALUES ('wake_c',$1,$2,$3,$4,'Check hotel','routine',$5)`, acmeTenant, room, owner.ActorID, agent, result.Items[2].ID)
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id IN ('wake_a','wake_b','wake_c') AND delivered_at IS NOT NULL") != 3 {
			t.Fatal("delivery missed an item after waiting for the batch")
		}
	}
	// Pause a scheduled fire between its Routine lock and its FK insert.
	// Memory must wait for the Routine without blocking that insert.
	due := pgtype.Timestamptz{Time: time.Now().UTC().Add(-time.Minute).Truncate(time.Microsecond), Valid: true}
	exec(`INSERT INTO room_reminders
 (id,tenant_id,room_id,created_by_actor_id,name,instruction,mention_actor_id,cadence_kind,timezone,run_at,enabled,next_run_at,tracking_item_id,tracking_purpose)
 VALUES ('firing',$1,$2,$3,'Flight','Check flight',$3,'once','UTC',$4,true,$4,$5,'check again')`, acmeTenant, room, agent, due, a.ID)
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	q := store.New(tx)
	if _, err := q.LockDueRoomReminderOccurrence(ctx, store.LockDueRoomReminderOccurrenceParams{ID: "firing", DueAt: due}); err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	go func() {
		_, err := svc.Apply(ctx, owner, reminder.TrackingChanges{Update: []reminder.TrackingUpdate{{
			TrackingVersion: reminder.TrackingVersion{ID: a.ID, ExpectedRevision: a.Revision}, TrackingFields: a.TrackingFields, Status: "done",
		}}})
		closed <- err
	}()
	waitForTrackingLock(t, env, tx)
	if _, err := q.FinishRoomReminderSchedule(ctx, store.FinishRoomReminderScheduleParams{ID: "firing", ExpectedNextRunAt: due}); err != nil {
		t.Fatal(err)
	}
	if err := reminder.EnqueueTx(ctx, tx, reminder.Wake{TenantID: acmeTenant, RoomID: room, Author: store.Actor{ID: owner.ActorID}, Agent: store.Actor{ID: agent}, Source: reminder.SourceRoutine, Body: "Check flight", TrackingItemID: a.ID}); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE tracking_item_id=$1 AND delivered_at IS NULL", a.ID) != 0 ||
		countRows(t, env, "SELECT count(*) FROM room_reminders WHERE id='firing'") != 0 {
		t.Fatal("the scheduled fire survived closure")
	}
}

func TestTrackingItemsDoneDuringQuietDelivery(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, pool := newConnectedAnotherMeEnv(t, nil, skipping(app.JobQueue, app.SkillPackageProbe))
	owner := reminder.TrackingOwner{TenantID: acmeTenant, ActorID: "actor_acme_alice"}
	room := anotherMeRoomID(t, pool, owner.ActorID)
	agent := anotherMeActorID(t, env, acmeTenant, owner.ActorID)
	svc := reminder.NewTrackingService(pool)
	result, err := svc.Apply(t.Context(), owner, reminder.TrackingChanges{Create: []reminder.TrackingCreate{{
		TrackingFields: reminder.TrackingFields{Kind: "todo", Content: "Check flight", SourceRef: "message:flight", SourceDate: "2026-12-22", SourceTimezone: "UTC"},
		IdempotencyKey: "flight",
	}}})
	if err != nil {
		t.Fatal(err)
	}
	item := result.Items[0]
	routine := insertDueAgentRoutine(t, env, room, agent, agent, "Flight")
	if _, err := pool.Exec(t.Context(), "UPDATE room_reminders SET tracking_item_id=$2,tracking_purpose='check' WHERE id=$1", routine, item.ID); err != nil {
		t.Fatal(err)
	}
	fireDueRoutine(t, env, routine)
	var wake string
	if err := pool.QueryRow(t.Context(), "SELECT id FROM proactive_pending_wakes WHERE fired_routine_id=$1 AND tracking_item_id=$2 AND delivered_at IS NULL", routine, item.ID).Scan(&wake); err != nil {
		t.Fatal(err)
	}

	// Stop Done after it locks the item, before it can cancel the Routine's
	// wake. Delivery must wait for the item without holding the Room lock.
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err := tx.Exec(ctx, "SELECT id FROM room_reminders WHERE id=$1 FOR UPDATE", routine); err != nil {
		t.Fatal(err)
	}
	closed := make(chan error, 1)
	go func() {
		_, err := svc.Done(ctx, owner, reminder.TrackingVersion{ID: item.ID, ExpectedRevision: item.Revision})
		closed <- err
	}()
	waitForTrackingLock(t, env, tx)
	now := time.Now().Add(reminder.Window + time.Minute)
	type delivery struct {
		wait time.Duration
		err  error
	}
	delivered := make(chan delivery, 2)
	deliver := func(id string) {
		wait, err := reminder.Deliver(ctx, pool, id, now, reminder.Window)
		delivered <- delivery{wait, err}
	}
	go deliver(wake)
	waitForBlockedQuery(t, env, "LockDeliveryTrackingItems")
	if _, err := pool.Exec(ctx, `INSERT INTO proactive_pending_wakes
 (id,tenant_id,room_id,author_actor_id,agent_actor_id,body,source)
 VALUES ('review',$1,$2,$3,$4,'Check the gate','review')`, acmeTenant, room, owner.ActorID, agent); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	closeErr, sent := <-closed, <-delivered
	if closeErr != nil || sent.err != nil || sent.wait != 0 {
		t.Fatalf("Done: %v, Deliver: %v, wait: %s", closeErr, sent.err, sent.wait)
	}
	if wait, err := reminder.Deliver(ctx, pool, wake, now, reminder.Window); err != nil || wait != 0 {
		t.Fatalf("retry after cancellation: %s %v", wait, err)
	}
	if countRows(t, env, "SELECT count(*) FROM memory_index.tracking_items WHERE id=$1 AND status='done'", item.ID) != 1 ||
		countRows(t, env, "SELECT count(*) FROM room_reminders WHERE id=$1", routine) != 0 ||
		countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id=$1", wake) != 0 ||
		countRows(t, env, "SELECT count(*) FROM messages WHERE fired_routine_id=$1", routine) != 0 {
		t.Fatal("completion did not cancel the linked Routine and its wake before delivery")
	}
	if countRows(t, env, "SELECT count(*) FROM proactive_pending_wakes WHERE id='review' AND delivered_at IS NULL") != 1 {
		t.Fatal("a cancelled job flushed an unrelated wake")
	}
	// Concurrent attempts of the surviving job still deliver exactly once.
	go deliver("review")
	go deliver("review")
	for range 2 {
		if sent := <-delivered; sent.err != nil || sent.wait != 0 {
			t.Fatalf("review: %s %v", sent.wait, sent.err)
		}
	}
	if countRows(t, env, "SELECT count(*) FROM messages WHERE room_id=$1 AND message_kind='agent_runtime' AND body LIKE '%Check the gate%'", room) != 1 {
		t.Fatal("expected one review message")
	}
}
