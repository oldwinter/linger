package restartresume_test

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Compare the batched eligibility fields with both independent reads used by
// dispatch. An unattributed reply must stay inside its Run's time and Room.
func TestInterruptionSnapshotParity(t *testing.T) {
	f := liveClockFixture(t)
	ctx := t.Context()
	q := store.New(f.pool)
	var ids []string
	for i, id := range []string{"none", "continuing", "direct", "in-window", "outside"} {
		at := f.now.Add(time.Duration(i-6) * time.Minute)
		f.seedMetaRun(id, "msg-"+id, "failed", "foreground", "default", nil, at, at, at.Add(30*time.Second), "old")
		ids = append(ids, id)
		if i == 0 {
			continue
		}
		var attributed any
		if i == 1 || i == 2 {
			attributed = id
		}
		if i == 4 {
			at = at.Add(32 * time.Second)
		}
		f.mustExec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind,created_at,continues,local_run_id)
          VALUES($1,$2,$3,$4,'Reply','[{"type":"text","content":"Reply"}]','conversation',$5,$6,$7)`,
			"reply-"+id, f.tenantID, f.roomID, f.agentActorID, at, i == 1, attributed)
	}
	f.seedNonRoom("doc", "old", f.now.Add(-time.Minute), true)
	ids = append(ids, "rundoc")
	enabled := false
	if _, err := f.svc.UpdateSettings(ctx, f.tenantID, restartresume.SettingsUpdate{Enabled: &enabled}); err != nil {
		t.Fatal(err)
	}
	f.mustExec(`INSERT INTO agent_run_restart_recoveries(source_run_id,root_run_id,tenant_id,context_key,interrupted_cause,last_activity_at,attempt_number,recovery_state,recovery_origin,resumed_run_id)
        VALUES('none','none',$1,$2,'process_interrupted',clock_timestamp(),1,'resumed','auto_restart','continuing')`, f.tenantID, f.contextKey)
	rows, err := q.ListInterruptedRecoveryInputs(ctx, store.ListInterruptedRecoveryInputsParams{RunIds: ids, QuitLifetime: pgtype.Interval{Microseconds: restartresume.ManualQuitHintTTL.Microseconds(), Valid: true}})
	if err != nil || len(rows) != len(ids) {
		t.Fatalf("snapshot rows=%d err=%v", len(rows), err)
	}
	for _, r := range rows {
		snap, err := q.GetRestartResumeRunSnapshot(ctx, r.RunID)
		if err != nil {
			t.Fatal(err)
		}
		reply, err := q.GetAgentLocalRunReplyDelivered(ctx, store.GetAgentLocalRunReplyDeliveredParams{ContextKey: r.ContextKey, RunID: r.RunID})
		if err != nil || reply != r.Replied || reply != (r.RunID == "direct" || r.RunID == "in-window") {
			t.Fatalf("%s reply=%t bulk=%t err=%v", r.RunID, reply, r.Replied, err)
		}
		if r.Enabled || r.SettingsTenant != f.tenantID || (r.RunID == "continuing") != (r.PriorRoot == "none" && r.PriorAttempt == 1 && r.PriorOrigin == "auto_restart") {
			t.Fatalf("%s lost settings or prior recovery", r.RunID)
		}
		// Check the fields shared by both sqlc projections, including any
		// common eligibility flags added to the projections in the future.
		got, want := reflect.ValueOf(r), reflect.ValueOf(snap)
		for i := range got.NumField() {
			name := got.Type().Field(i).Name
			v := want.FieldByName(name)
			if v.IsValid() && !reflect.DeepEqual(got.Field(i).Interface(), v.Interface()) {
				t.Errorf("%s %s differs from dispatch snapshot", r.RunID, name)
			}
		}
	}
}

func TestInterruptionPreservesExistingDecisions(t *testing.T) {
	f := liveClockFixture(t)
	ctx := t.Context()
	q := store.New(f.pool)
	at := f.now.Add(-time.Minute)
	for i, tc := range []struct {
		state  string
		origin any
	}{
		{"scheduled", nil}, {"expired", nil}, {"cap_exhausted", nil}, {"excluded", nil},
		{"stale_manual_only", nil}, {"suppressed_manual_quit", nil}, {"suppressed_disabled", nil},
		{"resumed", "manual_resume"}, {"resumed", "auto_restart"}, {"resumed", nil},
	} {
		id := fmt.Sprintf("source-%d", i)
		f.seedMetaRun(id, "msg-"+id, "failed", "foreground", "default", nil, at, at, at, "old")
		var resumed any
		if tc.origin != nil {
			resumed = "replacement-" + id
			f.seedMetaRun("replacement-"+id, "resumed-"+id, "failed", "foreground", "default", nil, at, at, at, "old")
		}
		f.mustExec(`INSERT INTO agent_run_restart_recoveries(source_run_id,root_run_id,tenant_id,context_key,interrupted_cause,last_activity_at,attempt_number,recovery_state,recovery_origin,resumed_run_id)
           VALUES($1,$1,$2,$3,'process_interrupted',clock_timestamp(),1,$4,$5,$6)`, id, f.tenantID, f.contextKey, tc.state, tc.origin, resumed)
		before, err := q.GetRestartRecoveryBySourceRunID(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		result, err := f.svc.RecordInterruptedRun(ctx, restartresume.InterruptedRunObservation{RunID: id})
		if err != nil || result.Recorded {
			t.Fatalf("%s replay=%+v err=%v", id, result, err)
		}
		after, err := q.GetRestartRecoveryBySourceRunID(ctx, id)
		if err != nil || !reflect.DeepEqual(before, after) {
			t.Fatalf("%s changed %+v: %v", id, tc, err)
		}
	}
}
