//go:build formal_trace

package reminder

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type deliverStateSnap struct {
	phase           string
	target          string
	targetIsRoutine bool
	wantItems       []string
	wantRebuild     bool
	wantRoutine     bool
	checkedItems    []string
	openItems       []string
	heldLocks       []string
	retries         int
}

type trackingStateSnap struct {
	phase         string
	op            string
	targets       []string
	checkedItems  []string
	expectedRevOK bool
	heldLocks     []string
}

type quietWakeTraceSession struct {
	t     *testing.T
	env   *quietWakeTraceEnv
	steps []map[string]any

	mu     sync.Mutex
	dState deliverStateSnap
	tState trackingStateSnap
}

func newQuietWakeTraceSession(t *testing.T, env *quietWakeTraceEnv) *quietWakeTraceSession {
	t.Helper()
	return &quietWakeTraceSession{
		t:   t,
		env: env,
		dState: deliverStateSnap{
			phase:        "idle",
			target:       "none",
			wantItems:    []string{},
			checkedItems: []string{},
			openItems:    []string{},
			heldLocks:    []string{},
		},
		tState: trackingStateSnap{
			phase:         "idle",
			op:            "none",
			targets:       []string{},
			checkedItems:  []string{},
			expectedRevOK: true,
			heldLocks:     []string{},
		},
	}
}

func sortedUnique(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	out := slices.Clone(in)
	slices.Sort(out)
	return slices.Compact(out)
}

func nonNilSlice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	return slices.Clone(in)
}

func (s *quietWakeTraceSession) emit(action string, extra map[string]any, lastAct, lastRes string, deliveredSeq, planItems []string) {
	s.t.Helper()
	s.emitWithDB(action, s.env.readLiveDBState(), extra, lastAct, lastRes, deliveredSeq, planItems)
}

func (s *quietWakeTraceSession) emitWithDB(action string, db liveDBState, extra map[string]any, lastAct, lastRes string, deliveredSeq, planItems []string) {
	s.t.Helper()
	s.mu.Lock()
	defer s.mu.Unlock()

	step := map[string]any{
		"action":                 action,
		"itemStateT1":            db.itemStateT1,
		"itemStateT2":            db.itemStateT2,
		"itemRevT1":              db.itemRevT1,
		"itemRevT2":              db.itemRevT2,
		"routineState":           db.routineState,
		"wakeStateW1":            db.wakeStateW1,
		"wakeStateW2":            db.wakeStateW2,
		"wakeKindW1":             db.wakeKindW1,
		"wakeKindW2":             db.wakeKindW2,
		"wakeRunStateW1":         db.wakeRunStateW1,
		"wakeRunStateW2":         db.wakeRunStateW2,
		"deliverCountW1":         db.deliverCountW1,
		"deliverCountW2":         db.deliverCountW2,
		"roomQuiet":              db.roomQuiet,
		"deferredDue":            db.deferredDue,
		"grantActive":            db.grantActive,
		"roomArchived":           db.roomArchived,
		"agentActive":            db.agentActive,
		"dPhase":                 s.dState.phase,
		"dTarget":                s.dState.target,
		"dTargetIsRoutine":       s.dState.targetIsRoutine,
		"dWantItems":             sortedUnique(s.dState.wantItems),
		"dWantRebuild":           s.dState.wantRebuild,
		"dWantRoutine":           s.dState.wantRoutine,
		"dCheckedItems":          sortedUnique(s.dState.checkedItems),
		"dOpenItems":             sortedUnique(s.dState.openItems),
		"dHeldLocks":             sortedUnique(s.dState.heldLocks),
		"dRetries":               s.dState.retries,
		"tPhase":                 s.tState.phase,
		"tOp":                    s.tState.op,
		"tTargets":               sortedUnique(s.tState.targets),
		"tCheckedItems":          sortedUnique(s.tState.checkedItems),
		"tExpectedRevOK":         s.tState.expectedRevOK,
		"tHeldLocks":             sortedUnique(s.tState.heldLocks),
		"lastAction":             lastAct,
		"lastResult":             lastRes,
		"lastDeliveredSeq":       nonNilSlice(deliveredSeq),
		"lastDeliveredPlanItems": sortedUnique(planItems),
	}
	for k, v := range extra {
		step[k] = v
	}
	s.steps = append(s.steps, step)
}

func (s *quietWakeTraceSession) writeJSONL(path string) {
	s.t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		s.t.Fatalf("mkdir %s: %v", path, err)
	}
	f, err := os.Create(path)
	if err != nil {
		s.t.Fatalf("create %s: %v", path, err)
	}
	defer func() { _ = f.Close() }()
	w := bufio.NewWriter(f)
	for _, step := range s.steps {
		raw, err := json.Marshal(step)
		if err != nil {
			s.t.Fatalf("marshal step: %v", err)
		}
		if _, err := w.Write(raw); err != nil {
			s.t.Fatalf("write step: %v", err)
		}
		if err := w.WriteByte('\n'); err != nil {
			s.t.Fatalf("write newline: %v", err)
		}
	}
	if err := w.Flush(); err != nil {
		s.t.Fatalf("flush %s: %v", path, err)
	}
}

func (s *quietWakeTraceSession) resetDeliverState() {
	s.dState = deliverStateSnap{
		phase:        "idle",
		target:       "none",
		wantItems:    []string{},
		checkedItems: []string{},
		openItems:    []string{},
		heldLocks:    []string{},
	}
}

func (s *quietWakeTraceSession) resetTrackingState() {
	s.tState = trackingStateSnap{
		phase:         "idle",
		op:            "none",
		targets:       []string{},
		checkedItems:  []string{},
		expectedRevOK: true,
		heldLocks:     []string{},
	}
}

func (s *quietWakeTraceSession) ensureItemTimestampsBeforeWakes() {
	s.t.Helper()
	ctx := s.t.Context()
	if _, err := s.env.obsPool.Exec(ctx,
		`UPDATE memory_index.tracking_items SET created_at=now()-interval '10 seconds' WHERE tenant_id=$1`,
		s.env.tenantID); err != nil {
		s.t.Fatalf("adjust item created_at: %v", err)
	}
}

// EnqueueWake drives real EnqueueTx or QueueTrackingPlanTx and records the persisted wake ID and River job args.
func (s *quietWakeTraceSession) EnqueueWake(slot, kind string) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	s.ensureItemTimestampsBeforeWakes()

	tx, err := e.mainPool.Begin(ctx)
	if err != nil {
		s.t.Fatalf("EnqueueWake begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	q := store.New(tx)

	var wake Wake
	var runID string
	switch kind {
	case "review":
		wake = Wake{
			Source: SourceReview, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive review] check room " + slot,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx review: %v", err)
		}
	case "event_urgent":
		grantCopy := e.grant
		wake = Wake{
			Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive event] urgent alert " + slot, Grant: &grantCopy, Urgent: true,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx event_urgent: %v", err)
		}
	case "event_deferred":
		grantCopy := e.grant
		deliverAt := e.deferredAt
		wake = Wake{
			Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive event] overnight note " + slot, Grant: &grantCopy, DeliverAt: &deliverAt,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx event_deferred: %v", err)
		}
	case "routine_t1":
		stored, err := q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: e.r1ID, RoomID: e.roomID, TenantID: e.tenantID})
		if err != nil {
			s.t.Fatalf("GetRoomReminder r1: %v", err)
		}
		run, err := recordRoutineRunTx(ctx, q, routineRunInsert{
			Record: stored, TriggerKind: RunTriggerScheduled, Status: RunStatusRunning, StartedAt: e.now,
		})
		if err != nil {
			s.t.Fatalf("recordRoutineRunTx: %v", err)
		}
		runID = run.ID
		grantCopy := e.grant
		wake = Wake{
			Source: SourceRoutine, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive routine] follow up t1 " + slot, TrackingItemID: e.t1ID,
			Grant: &grantCopy, FiredRoutine: firedRoutineOrigin(stored), RoutineRunID: run.ID,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx routine_t1: %v", err)
		}
	case "routine_legacy":
		stored, err := q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: e.r1ID, RoomID: e.roomID, TenantID: e.tenantID})
		if err != nil {
			s.t.Fatalf("GetRoomReminder r1 legacy: %v", err)
		}
		grantCopy := e.grant
		wake = Wake{
			Source: SourceRoutine, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive routine] legacy follow up t1 " + slot, TrackingItemID: e.t1ID,
			Grant: &grantCopy, FiredRoutine: firedRoutineOrigin(stored),
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx routine_legacy: %v", err)
		}
	case "tracking_t2":
		wake = Wake{
			Source: SourceRoutine, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive tracking] check t2 " + slot, TrackingItemID: e.t2ID,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx tracking_t2: %v", err)
		}
	case "plan_both":
		if err := QueueTrackingPlanTx(ctx, tx, e.owner, []string{e.t1ID, e.t2ID}); err != nil {
			s.t.Fatalf("QueueTrackingPlanTx plan_both: %v", err)
		}
	case "plan_legacy":
		if err := QueueTrackingPlanTx(ctx, tx, e.owner, []string{e.t1ID, e.t2ID}); err != nil {
			s.t.Fatalf("QueueTrackingPlanTx plan_legacy: %v", err)
		}
	default:
		s.t.Fatalf("unsupported wake kind %q", kind)
	}

	existingIDs := make([]string, 0, len(e.wakeIDs))
	for _, id := range e.wakeIDs {
		if id != "" {
			existingIDs = append(existingIDs, id)
		}
	}
	var newWakeID string
	if err := tx.QueryRow(ctx,
		`SELECT id FROM proactive_pending_wakes WHERE room_id=$1 AND NOT (id = ANY($2::text[])) ORDER BY created_at DESC, id DESC LIMIT 1`,
		e.roomID, existingIDs).Scan(&newWakeID); err != nil {
		s.t.Fatalf("locate newly enqueued wake (%s/%s): %v", slot, kind, err)
	}

	if kind == "plan_legacy" {
		if _, err := tx.Exec(ctx, `UPDATE proactive_pending_wakes SET plan_item_ids=NULL, body='Stale legacy plan' WHERE id=$1`, newWakeID); err != nil {
			s.t.Fatalf("convert plan_legacy: %v", err)
		}
	}
	offset := "2 seconds"
	if slot == "w2" {
		offset = "1 second"
	}
	if _, err := tx.Exec(ctx, `UPDATE proactive_pending_wakes SET created_at=now()-($2::interval) WHERE id=$1`, newWakeID, offset); err != nil {
		s.t.Fatalf("order wake created_at: %v", err)
	}

	var rawJob []byte
	if err := tx.QueryRow(ctx,
		`SELECT args FROM river_job WHERE kind='proactive.quiet_wake' AND args->>'wake_id'=$1 ORDER BY id DESC LIMIT 1`,
		newWakeID).Scan(&rawJob); err != nil {
		s.t.Fatalf("read river_job args for wake %s: %v", newWakeID, err)
	}
	var job deliverArgs
	if err := json.Unmarshal(rawJob, &job); err != nil {
		s.t.Fatalf("unmarshal deliverArgs: %v", err)
	}

	if err := tx.Commit(ctx); err != nil {
		s.t.Fatalf("EnqueueWake commit: %v", err)
	}

	e.wakeIDs[slot] = newWakeID
	e.wakeKinds[slot] = kind
	if runID != "" {
		e.wakeRunIDs[slot] = runID
	}
	e.wakeJobs[slot] = job

	s.emit("EnqueueWake", map[string]any{"wake": slot, "kind": kind}, "enqueue", "enqueued", nil, nil)
}

// EnqueueRejectInvalid drives real EnqueueTx validation errors with zero DB writes.
func (s *quietWakeTraceSession) EnqueueRejectInvalid(reason string) {
	s.t.Helper()
	e := s.env
	var bad Wake
	switch reason {
	case "event_no_authority":
		bad = Wake{Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID, Body: "unscoped event"}
	case "multiple_authorities":
		grantCopy := e.grant
		bad = Wake{Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID, Body: "dual auth", Grant: &grantCopy, ComputerID: "comp_1"}
	case "unknown_source":
		bad = Wake{Source: "bogus_source", TenantID: e.tenantID, RoomID: e.roomID, Body: "unknown src"}
	default:
		s.t.Fatalf("unknown reject reason %q", reason)
	}
	err := EnqueueTx(s.t.Context(), nil, bad)
	if err == nil {
		s.t.Fatalf("EnqueueTx unexpectedly accepted invalid wake (%s)", reason)
	}
	var res string
	switch {
	case errors.Is(err, ErrGrantRevoked):
		res = "rejected_no_auth"
	case strings.Contains(err.Error(), "multiple authorities"):
		res = "rejected_multi_auth"
	case strings.Contains(err.Error(), "source is unknown"):
		res = "rejected_unknown_src"
	default:
		s.t.Fatalf("unexpected EnqueueTx rejection error for %s: %v", reason, err)
	}
	s.emit("EnqueueRejectInvalid", map[string]any{"reason": reason}, "enqueue_rejected", res, nil, nil)
}

// RoomQuietChange either posts a real conversation message (making room busy) or advances clock past Window.
func (s *quietWakeTraceSession) RoomQuietChange(quiet bool) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	if !quiet {
		q := store.New(e.mainPool)
		author, err := q.GetActor(ctx, store.GetActorParams{ID: e.humanID, TenantID: e.tenantID})
		if err != nil {
			s.t.Fatalf("GetActor human: %v", err)
		}
		content, err := messagecreation.Normalize([]messagecreation.Segment{{Type: "text", Content: "active chat turn"}})
		if err != nil {
			s.t.Fatalf("Normalize message: %v", err)
		}
		created, err := messagecreation.Create(ctx, q, messagecreation.Draft{
			TenantID: e.tenantID, RoomID: e.roomID, Author: author, Content: content,
		})
		if err != nil {
			s.t.Fatalf("Create conversation message: %v", err)
		}
		if _, err := e.obsPool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE id=$1`, created.Message.ID, e.now.Add(-time.Minute)); err != nil {
			s.t.Fatalf("set conversation message timestamp: %v", err)
		}
	} else {
		last, err := store.New(e.obsPool).GetRoomLastConversationAt(ctx, e.roomID)
		if err != nil {
			s.t.Fatalf("GetRoomLastConversationAt: %v", err)
		}
		if wait := Wait(last, e.now, Window); wait > 0 {
			nextNow := e.now.Add(wait + time.Second)
			if !nextNow.Before(e.deferredAt) {
				// Keep deferredAt strictly in the future until MorningArrives runs.
				shift := nextNow.Sub(e.deferredAt) + time.Hour
				e.deferredAt = e.deferredAt.Add(shift)
				e.morningAt = e.deferredAt.Add(time.Minute)
				if _, err := e.obsPool.Exec(ctx,
					`UPDATE proactive_pending_wakes SET deliver_at=$2 WHERE room_id=$1 AND deliver_at IS NOT NULL`,
					e.roomID, e.deferredAt); err != nil {
					s.t.Fatalf("preserve deferred deliver_at: %v", err)
				}
			}
			e.now = nextNow
		}
	}
	s.emit("RoomQuietChange", map[string]any{"quiet": quiet}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) MorningArrives() {
	s.t.Helper()
	e := s.env
	if e.now.Before(e.morningAt) {
		e.now = e.morningAt
	}
	s.emit("MorningArrives", nil, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) AuthorityChange(active bool) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	if active {
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE external_connection_agent_grants SET status='active', revoked_at=NULL WHERE id=$1`,
			e.grant.ID); err != nil {
			s.t.Fatalf("restore grant: %v", err)
		}
	} else {
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE external_connection_agent_grants SET status='revoked', revoked_at=now() WHERE id=$1`,
			e.grant.ID); err != nil {
			s.t.Fatalf("revoke grant: %v", err)
		}
	}
	s.emit("AuthorityChange", map[string]any{"active": active}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) RoomArchiveChange(archived, clearWakes bool) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	if _, err := e.obsPool.Exec(ctx,
		`UPDATE rooms SET archived_at=CASE WHEN $2 THEN now() END, archived_by_actor_id=CASE WHEN $2 THEN created_by_actor_id END WHERE id=$1`,
		e.roomID, archived); err != nil {
		s.t.Fatalf("set room archived=%v: %v", archived, err)
	}
	if archived && clearWakes {
		if err := store.New(e.mainPool).DeleteRoomUndeliveredWakes(ctx, e.roomID); err != nil {
			s.t.Fatalf("DeleteRoomUndeliveredWakes: %v", err)
		}
	}
	s.emit("RoomArchiveChange", map[string]any{"archived": archived, "clearWakes": clearWakes}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) AgentStatusChange(active bool) {
	s.t.Helper()
	ctx := s.t.Context()
	status := "revoked"
	if active {
		status = "active"
	}
	if _, err := s.env.obsPool.Exec(ctx,
		`UPDATE agent_registrations SET status=$2 WHERE actor_id=$1`,
		s.env.agentID, status); err != nil {
		s.t.Fatalf("set agent status=%s: %v", status, err)
	}
	s.emit("AgentStatusChange", map[string]any{"active": active}, "env_change", "env_updated", nil, nil)
}

// ResumeRoutine drives real Service.Update (which runs retireUndispatchedTx inside service.go).
func (s *quietWakeTraceSession) ResumeRoutine() {
	s.t.Helper()
	enabled := true
	if _, err := s.env.svc.Update(s.t.Context(), HumanCaller(s.env.humanID), s.env.r1ID, "", nil, UpdateInput{Enabled: &enabled}); err != nil {
		s.t.Fatalf("ResumeRoutine Update: %v", err)
	}
	s.emit("ResumeRoutine", nil, "resume_routine", "resumed", nil, nil)
}

func (s *quietWakeTraceSession) Quiescent() {
	s.t.Helper()
	s.emit("Quiescent", nil, "quiescent", "quiescent", nil, nil)
}
