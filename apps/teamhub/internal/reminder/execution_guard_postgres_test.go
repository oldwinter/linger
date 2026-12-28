package reminder

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (f *routineFixture) scheduled(t *testing.T, cmd *string) Reminder {
	t.Helper()
	minutes := 10
	res, err := f.svc.Create(t.Context(), HumanCaller(f.auth.ActorID), f.auth.RoomID, "", nil, CreateInput{
		Name: "Daily report", Instruction: "Post the report", PrecheckCommand: cmd,
		Cadence: Cadence{Kind: "every_n_minutes", Timezone: "UTC", IntervalMinutes: &minutes},
	})
	if err != nil {
		t.Fatal(err)
	}
	return res.Value
}

func (f *routineFixture) expectWrites(t *testing.T, want int) {
	t.Helper()
	var count int
	err := f.pool.QueryRow(t.Context(), "SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2", f.auth.TenantID, f.auth.RoomID).Scan(&count)
	if err != nil || count != want {
		t.Fatalf("writes=%d want=%d err=%v", count, want, err)
	}
}

func (f *routineFixture) expectSuspended(t *testing.T, original Reminder, reason string, wantRuns int) {
	t.Helper()
	r := f.read(t, original.ID)
	if r.Enabled || r.NextRunAt != nil || r.Instruction != original.Instruction || r.LastFireDetail != reason ||
		r.LastFireStatus == nil || *r.LastFireStatus != RunStatusSkippedInactive || r.Revision != original.Revision+1 {
		t.Fatalf("suspended routine: %+v", r)
	}
	runs, err := f.svc.ListRuns(t.Context(), f.auth, r.ID, "", 10)
	if err != nil || len(runs.Items) != wantRuns {
		t.Fatalf("runs=%+v err=%v", runs, err)
	}
	for _, run := range runs.Items {
		if run.Status != RunStatusSkippedInactive || run.Summary != reason || run.MessageID != nil || run.FinishedAt == nil {
			t.Fatalf("run=%+v", run)
		}
	}
	f.expectWrites(t, 0)
}

func (f *routineFixture) setArchive(t *testing.T, archived bool) {
	t.Helper()
	f.exec(t, `UPDATE rooms SET archived_at=CASE WHEN $2 THEN now() END,
       archived_by_actor_id=CASE WHEN $2 THEN created_by_actor_id END WHERE id=$1`, f.auth.RoomID, archived)
}

func TestScheduledPermissionRecheckPostgres(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		duringCheck  bool
	}{
		{"archived", roomReadOnly, false}, {"membership_revoked", permissionRevoked, false}, {"revoked_during_precheck", permissionRevoked, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRoutineFixture(t)
			ctx := t.Context()
			cmd := "test -f report.json"
			r := f.scheduled(t, &cmd)
			due := *r.NextRunAt
			changeAccess := func(block bool) {
				if tc.reason == roomReadOnly {
					f.setArchive(t, block)
					return
				}
				if err := store.New(f.pool).SetRoomParticipation(ctx, store.SetRoomParticipationParams{
					RoomID: r.RoomID, ActorID: f.auth.ActorID, HasLeft: block,
				}); err != nil {
					t.Fatal(err)
				}
			}
			checks := 0
			f.svc.SetPrecheckRunner(func(context.Context, Reminder) (PrecheckResult, error) {
				checks++
				if tc.duringCheck && checks == 1 {
					changeAccess(true)
				}
				return PrecheckResult{Passed: true}, nil
			})
			if !tc.duringCheck {
				changeAccess(true)
			}
			f.now = due
			tick := func(slot time.Time, want bool) {
				t.Helper()
				res, fired, err := f.svc.fireOccurrence(ctx, r.ID, slot)
				if err != nil || fired != want || (!want && res.MessageID != "") {
					t.Fatalf("slot=%s result=%+v fired=%v err=%v", slot, res, fired, err)
				}
			}
			tick(due, false)
			f.expectSuspended(t, r, tc.reason, 1)
			changeAccess(false)
			f.now = f.now.Add(40 * time.Minute)
			tick(due, false)
			tick(f.now, false)
			f.expectSuspended(t, r, tc.reason, 1)
			next := f.resume(t, r.ID)
			tick(due, false)
			f.expectWrites(t, 0)
			if (!tc.duringCheck && checks != 0) || (tc.duringCheck && checks != 1) {
				t.Fatalf("unexpected precheck count %d", checks)
			}
			f.now = next
			tick(next, true)
			f.expectWrites(t, 1)
			t.Logf("reason=%s writes=0 restored_auto_replay=0 stale_after_resume=0 future_writes=1", tc.reason)
		})
	}
}

func TestQueuedPermissionRecheckPostgres(t *testing.T) {
	for _, reason := range []string{permissionRevoked, roomReadOnly, "authorized"} {
		t.Run(reason, func(t *testing.T) {
			f := newRoutineFixture(t)
			ctx := t.Context()
			r := f.scheduled(t, nil)
			grant := GrantReference{ID: ids.New("grant"), Revision: 1, ConnectionID: ids.New("conn"), AgentActorID: f.bot, TenantID: r.TenantID}
			f.exec(t, `INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,toolkit_slug)
                VALUES ($1,$2,'gmail',$1,'active','gmail')`, grant.ConnectionID, f.auth.ActorID)
			t.Cleanup(func() {
				if _, err := f.pool.Exec(context.Background(), "DELETE FROM external_connection_agent_grants WHERE id=$1", grant.ID); err != nil {
					t.Error(err)
				}
				if _, err := f.pool.Exec(context.Background(), "DELETE FROM external_connections WHERE id=$1", grant.ConnectionID); err != nil {
					t.Error(err)
				}
			})
			f.exec(t, `INSERT INTO external_connection_agent_grants(id,connection_id,tenant_id,agent_actor_id,represented_human_actor_id,status)
                VALUES ($1,$2,$3,$4,$5,'active')`, grant.ID, grant.ConnectionID, r.TenantID, f.bot, f.auth.ActorID)
			tx, err := f.pool.Begin(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = tx.Rollback(ctx) }()
			q := store.New(tx)
			if err := grant.CheckForOwner(ctx, q, f.auth.ActorID); err != nil {
				t.Fatal(err)
			}
			stored, err := q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: r.ID, RoomID: r.RoomID, TenantID: r.TenantID})
			if err != nil {
				t.Fatal(err)
			}
			wantRuns := 1
			if reason == permissionRevoked {
				wantRuns = 2
				// A second, independently authorized wake is already in the batch.
				sibling, err := recordRoutineRunTx(ctx, q, routineRunInsert{Record: stored, TriggerKind: RunTriggerScheduled, Status: RunStatusRunning, StartedAt: f.now.Add(-time.Minute)})
				if err != nil {
					t.Fatal(err)
				}
				err = EnqueueTx(ctx, tx, Wake{Source: SourceScheduled, TenantID: r.TenantID, RoomID: r.RoomID,
					Author: store.Actor{ID: f.auth.ActorID}, Agent: store.Actor{ID: f.bot}, Body: r.Instruction,
					FiredRoutine: firedRoutineOrigin(stored), RoutineRunID: sibling.ID})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if _, err := f.pool.Exec(context.Background(), `DELETE FROM river_job WHERE args->>'routine_run_id'=$1`, sibling.ID); err != nil {
						t.Error(err)
					}
				})
			}
			run, err := recordRoutineRunTx(ctx, q, routineRunInsert{Record: stored, TriggerKind: RunTriggerScheduled, Status: RunStatusRunning, StartedAt: f.now})
			if err != nil {
				t.Fatal(err)
			}
			err = EnqueueTx(ctx, tx, Wake{Source: SourceEvent, TenantID: r.TenantID, RoomID: r.RoomID,
				Author: store.Actor{ID: f.auth.ActorID}, Agent: store.Actor{ID: f.bot}, Body: r.Instruction,
				Grant: &grant, FiredRoutine: firedRoutineOrigin(stored), RoutineRunID: run.ID})
			if err != nil {
				t.Fatal(err)
			}
			if err := tx.Commit(ctx); err != nil {
				t.Fatal(err)
			}
			var raw []byte
			if err := f.pool.QueryRow(ctx, `SELECT args FROM river_job WHERE kind='proactive.quiet_wake' AND args->>'routine_run_id'=$1`, run.ID).Scan(&raw); err != nil {
				t.Fatal(err)
			}
			var job deliverArgs
			if err := json.Unmarshal(raw, &job); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if _, err := f.pool.Exec(context.Background(), `DELETE FROM river_job WHERE args->>'routine_run_id'=$1`, run.ID); err != nil {
					t.Error(err)
				}
			})
			if reason == "authorized" {
				for range 2 {
					if _, err := deliverWake(ctx, f.pool, job, f.now, 0); err != nil {
						t.Fatal(err)
					}
					f.expectWrites(t, 1)
				}
				if !f.read(t, r.ID).Enabled {
					t.Fatal("valid grant suspended")
				}
				return
			}
			if reason == roomReadOnly {
				f.setArchive(t, true)
			} else {
				f.exec(t, "UPDATE external_connection_agent_grants SET status='revoked',revoked_at=now() WHERE id=$1", grant.ID)
			}
			deliver := func() {
				t.Helper()
				if delay, err := deliverWake(ctx, f.pool, job, f.now, 0); err != nil || delay != 0 {
					t.Fatalf("delay=%v err=%v", delay, err)
				}
				f.expectWrites(t, 0)
			}
			deliver()
			f.expectSuspended(t, r, reason, wantRuns)
			if reason == roomReadOnly {
				f.setArchive(t, false)
			} else {
				f.exec(t, "UPDATE external_connection_agent_grants SET status='active',revoked_at=NULL WHERE id=$1", grant.ID)
			}
			deliver()
			f.expectSuspended(t, r, reason, wantRuns)
			var kept bool
			if err := f.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM proactive_pending_wakes WHERE id=$1 AND delivered_at IS NULL)`, job.WakeID).Scan(&kept); err != nil || !kept {
				t.Fatalf("suspended wake missing: %v", err)
			}
			f.now = f.now.Add(time.Hour)
			next := f.resume(t, r.ID)
			deliver()
			f.now = next
			if _, fired, err := f.svc.fireOccurrence(ctx, r.ID, next); err != nil || !fired {
				t.Fatalf("new slot: %v %v", fired, err)
			}
			f.expectWrites(t, 1)
			t.Logf("queued reason=%s writes=0 restored_auto_replay=0 preserved=true stale_after_resume=0 future_writes=1", reason)
		})
	}
}
