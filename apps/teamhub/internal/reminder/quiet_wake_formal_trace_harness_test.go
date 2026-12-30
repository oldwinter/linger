//go:build formal_trace

package reminder

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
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

type pendingDeliverStart struct {
	slot            string
	phase           string
	targetIsRoutine bool
	result          string
	emitStart       bool
}

type deliverStateSnap struct {
	phase             string
	target            string
	targetIsRoutine   bool
	wantIds           []string
	wantRebuildOwners []string
	wantRoutine       bool
	checkedItems      []string
	retries           int
}

type trackingStateSnap struct {
	phase                string
	op                   string
	targets              []string
	checkedItems         []string
	expectedRevOK        bool
	emittedStart         bool
	emittedRoutine       bool
	emittedRoom          bool
	routineLockSQLSource string
}

type quietWakeTraceSession struct {
	t     *testing.T
	env   *quietWakeTraceEnv
	steps []map[string]any

	mu                   sync.Mutex
	firstErr             error
	dPID                 uint32
	tPID                 uint32
	dObservedLocks       []string
	tObservedLocks       []string
	dPendingStart        *pendingDeliverStart
	dState               deliverStateSnap
	tState               trackingStateSnap
	dBeforeEmit          chan struct{}
	tBeforeEmit          chan struct{}
	peerTLocksAtDClose   []string
	peerDLocksAtTClose   []string
	lastRoutineLockSQL   string
	sawCloseIdleNoR1Lock bool
}

func newQuietWakeTraceSession(t *testing.T, env *quietWakeTraceEnv) *quietWakeTraceSession {
	t.Helper()
	s := &quietWakeTraceSession{
		t:   t,
		env: env,
		dState: deliverStateSnap{
			phase:             "idle",
			target:            "none",
			wantIds:           []string{},
			wantRebuildOwners: []string{},
			checkedItems:      []string{},
		},
		tState: trackingStateSnap{
			phase:         "idle",
			op:            "none",
			targets:       []string{},
			checkedItems:  []string{},
			expectedRevOK: true,
		},
	}
	env.tracer.SetHandlers(s.handleSQLStart, s.handleSQLCallback)
	return s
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

func openItemsFromLocks(dLocks []string) []string {
	out := []string{}
	for _, l := range dLocks {
		switch l {
		case "item_t1":
			out = append(out, "t1")
		case "item_t2":
			out = append(out, "t2")
		}
	}
	return out
}

func (s *quietWakeTraceSession) recordErrLocked(err error) {
	if err != nil && s.firstErr == nil {
		s.firstErr = err
	}
}

func (s *quietWakeTraceSession) sessionErr() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.firstErr
}

func (s *quietWakeTraceSession) setDBeforeEmit(ch chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dBeforeEmit = ch
}

func (s *quietWakeTraceSession) setTBeforeEmit(ch chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tBeforeEmit = ch
}

func (s *quietWakeTraceSession) getDBeforeEmit() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dBeforeEmit
}

func (s *quietWakeTraceSession) getTBeforeEmit() chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tBeforeEmit
}

// reconcileObservedLocksLocked builds the true chronological lock acquisition sequence across consecutive
// SQL callbacks without any rank sorting or silent deduplication:
//   - Returns an error if an inactive transaction (pid == 0) has any live OR prior held locks.
//   - Returns an error if PostgreSQL reports duplicate lock names or a previously acquired lock vanishes mid-tx.
//   - Appends newly acquired live pg_locks entries in exact callback arrival order.
func (s *quietWakeTraceSession) reconcileObservedLocksLocked(actor string, pid uint32, prev []string, live []string) ([]string, error) {
	if pid == 0 {
		if len(live) != 0 || len(prev) != 0 {
			return nil, fmt.Errorf("fail-closed: inactive %s (pid=0) has non-empty locks (prev=%v live=%v)", actor, prev, live)
		}
		return []string{}, nil
	}
	liveSet := make(map[string]bool, len(live))
	for _, l := range live {
		if liveSet[l] {
			return nil, fmt.Errorf("fail-closed: duplicate live lock %q for %s (pid=%d): %v", l, actor, pid, live)
		}
		liveSet[l] = true
	}
	prevSet := make(map[string]bool, len(prev))
	for _, l := range prev {
		if !liveSet[l] {
			return nil, fmt.Errorf("fail-closed: %s (pid=%d) lock %q disappeared mid-tx (prev=%v live=%v)", actor, pid, l, prev, live)
		}
		prevSet[l] = true
	}
	next := slices.Clone(prev)
	for _, l := range live {
		if !prevSet[l] {
			next = append(next, l)
		}
	}
	return nonNilSlice(next), nil
}

func (s *quietWakeTraceSession) emitErr(action string, extra map[string]any, lastAct, lastRes string, deliveredSeq, planItems []string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.emitLocked(action, extra, lastAct, lastRes, deliveredSeq, planItems); err != nil {
		return err
	}
	return s.firstErr
}

func (s *quietWakeTraceSession) emit(action string, extra map[string]any, lastAct, lastRes string, deliveredSeq, planItems []string) {
	s.t.Helper()
	if err := s.emitErr(action, extra, lastAct, lastRes, deliveredSeq, planItems); err != nil {
		s.t.Fatalf("%v", err)
	}
}

func (s *quietWakeTraceSession) emitLocked(
	action string,
	extra map[string]any,
	lastAct, lastRes string,
	deliveredSeq, planItems []string,
) error {
	db, err := s.env.readLiveDBStateErr()
	if err != nil {
		s.recordErrLocked(err)
		return err
	}
	liveD, liveT, err := s.env.observeLiveLocks(s.dPID, s.tPID)
	if err != nil {
		s.recordErrLocked(err)
		return err
	}
	var dLocks, tLocks []string
	if s.peerDLocksAtTClose != nil {
		dLocks = s.peerDLocksAtTClose
		s.peerDLocksAtTClose = nil
	} else {
		nextD, err := s.reconcileObservedLocksLocked("D", s.dPID, s.dObservedLocks, liveD)
		if err != nil {
			s.recordErrLocked(err)
			return err
		}
		s.dObservedLocks = nextD
		dLocks = nonNilSlice(s.dObservedLocks)
	}
	if s.peerTLocksAtDClose != nil {
		tLocks = s.peerTLocksAtDClose
		s.peerTLocksAtDClose = nil
	} else {
		nextT, err := s.reconcileObservedLocksLocked("T", s.tPID, s.tObservedLocks, liveT)
		if err != nil {
			s.recordErrLocked(err)
			return err
		}
		s.tObservedLocks = nextT
		tLocks = nonNilSlice(s.tObservedLocks)
	}
	dOpen := openItemsFromLocks(dLocks)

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
		"pendingOrder":           nonNilSlice(db.pendingOrder),
		"roomQuiet":              db.roomQuiet,
		"deferredDue":            db.deferredDue,
		"grantAuth":              db.grantAuth,
		"computerActive":         db.computerActive,
		"webhookActive":          db.webhookActive,
		"roomState":              db.roomState,
		"agentActive":            db.agentActive,
		"dPhase":                 s.dState.phase,
		"dTarget":                s.dState.target,
		"dTargetIsRoutine":       s.dState.targetIsRoutine,
		"dWantIds":               nonNilSlice(s.dState.wantIds),
		"dWantRebuildOwners":     nonNilSlice(s.dState.wantRebuildOwners),
		"dWantRoutine":           s.dState.wantRoutine,
		"dCheckedItems":          sortedUnique(s.dState.checkedItems),
		"dOpenItems":             dOpen,
		"dHeldLocks":             dLocks,
		"dRetries":               s.dState.retries,
		"tPhase":                 s.tState.phase,
		"tOp":                    s.tState.op,
		"tTargets":               sortedUnique(s.tState.targets),
		"tCheckedItems":          sortedUnique(s.tState.checkedItems),
		"tExpectedRevOK":         s.tState.expectedRevOK,
		"tHeldLocks":             tLocks,
		"lastAction":             lastAct,
		"lastResult":             lastRes,
		"lastDeliveredSeq":       nonNilSlice(deliveredSeq),
		"lastDeliveredPlanItems": sortedUnique(planItems),
	}
	for k, v := range extra {
		step[k] = v
	}
	s.steps = append(s.steps, step)
	return nil
}

func (s *quietWakeTraceSession) snapshotStepsForWrite() ([]map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return nil, s.firstErr
	}
	return slices.Clone(s.steps), nil
}

func (s *quietWakeTraceSession) writeJSONL(path string) {
	s.t.Helper()
	steps, sessErr := s.snapshotStepsForWrite()
	if sessErr != nil {
		s.t.Fatalf("formal trace session error: %v", sessErr)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		s.t.Fatalf("mkdir %s: %v", path, err)
	}
	f, err := os.Create(path)
	if err != nil {
		s.t.Fatalf("create %s: %v", path, err)
	}
	defer func() { _ = f.Close() }()
	w := bufio.NewWriter(f)
	for _, step := range steps {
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

func (s *quietWakeTraceSession) resetDeliverStateLocked() error {
	if s.dPID != 0 || len(s.dObservedLocks) != 0 {
		err := fmt.Errorf("fail-closed: resetDeliverStateLocked called while D still active (pid=%d locks=%v)", s.dPID, s.dObservedLocks)
		s.recordErrLocked(err)
		return err
	}
	s.dPendingStart = nil
	s.dState = deliverStateSnap{
		phase:             "idle",
		target:            "none",
		wantIds:           []string{},
		wantRebuildOwners: []string{},
		checkedItems:      []string{},
	}
	return nil
}

func (s *quietWakeTraceSession) resetTrackingStateLocked() error {
	if s.tPID != 0 || len(s.tObservedLocks) != 0 {
		err := fmt.Errorf("fail-closed: resetTrackingStateLocked called while T still active (pid=%d locks=%v)", s.tPID, s.tObservedLocks)
		s.recordErrLocked(err)
		return err
	}
	s.tState = trackingStateSnap{
		phase:         "idle",
		op:            "none",
		targets:       []string{},
		checkedItems:  []string{},
		expectedRevOK: true,
	}
	return nil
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

// EnqueueWake drives real EnqueueTx or QueueTrackingPlanTx and records only DB wake/run/job IDs.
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
		now := e.getNow()
		deliverAt := e.getMorningAt().Add(-time.Minute)
		if !deliverAt.After(now) {
			deliverAt = now.Add(2 * time.Hour)
			e.setMorningAt(deliverAt.Add(time.Minute))
		}
		wake = Wake{
			Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive event] overnight note " + slot, Grant: &grantCopy, DeliverAt: &deliverAt,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx event_deferred: %v", err)
		}
	case "event_computer":
		wake = Wake{
			Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive computer] alert " + slot, ComputerID: e.compID,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx event_computer: %v", err)
		}
	case "event_webhook":
		wake = Wake{
			Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID,
			Author: store.Actor{ID: e.humanID}, Agent: store.Actor{ID: e.agentID},
			Body: "[Proactive webhook] alert " + slot, WebhookEndpointID: e.webhookID,
		}
		if err := EnqueueTx(ctx, tx, wake); err != nil {
			s.t.Fatalf("EnqueueTx event_webhook: %v", err)
		}
	case "routine_t1":
		stored, err := q.GetRoomReminder(ctx, store.GetRoomReminderParams{ID: e.r1ID, RoomID: e.roomID, TenantID: e.tenantID})
		if err != nil {
			s.t.Fatalf("GetRoomReminder r1: %v", err)
		}
		run, err := recordRoutineRunTx(ctx, q, routineRunInsert{
			Record: stored, TriggerKind: RunTriggerScheduled, Status: RunStatusRunning, StartedAt: e.getNow(),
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

	existingIDs := e.existingWakeIDs()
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
		if _, err := tx.Exec(ctx, `UPDATE public._formal_trace_wake_provenance SET plan_item_ids=NULL WHERE id=$1`, newWakeID); err != nil {
			s.t.Fatalf("sync plan_legacy provenance: %v", err)
		}
	}
	// Preserve true insertion-order (created_at, id) without forcing w1 older than w2:
	// strictly advance created_at past any prior wake in the room so clock resolution never ties.
	if _, err := tx.Exec(ctx, `
		UPDATE proactive_pending_wakes
		SET created_at = GREATEST(
			clock_timestamp(),
			COALESCE(
				(SELECT max(created_at) + interval '1 millisecond'
				 FROM proactive_pending_wakes WHERE room_id=$1 AND id <> $2),
				clock_timestamp()
			)
		)
		WHERE id=$2`, e.roomID, newWakeID); err != nil {
		s.t.Fatalf("order wake created_at by insertion sequence: %v", err)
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

	e.recordEnqueuedWake(slot, newWakeID, runID, job)

	s.emit("EnqueueWake", map[string]any{"wake": slot, "kind": kind}, "enqueue", "enqueued", nil, nil)
}

// EnqueueRejectInvalid opens a real PostgreSQL tx, invokes real EnqueueTx, verifies 0 rows written, and rolls back.
func (s *quietWakeTraceSession) EnqueueRejectInvalid(reason string) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	var bad Wake
	switch reason {
	case "event_no_authority":
		bad = Wake{Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID, Body: "unscoped event"}
	case "multiple_authorities":
		grantCopy := e.grant
		bad = Wake{Source: SourceEvent, TenantID: e.tenantID, RoomID: e.roomID, Body: "dual auth", Grant: &grantCopy, ComputerID: e.compID}
	case "unknown_source":
		bad = Wake{Source: "bogus_source", TenantID: e.tenantID, RoomID: e.roomID, Body: "unknown src"}
	default:
		s.t.Fatalf("unknown reject reason %q", reason)
	}

	var beforeCount int
	if err := e.obsPool.QueryRow(ctx, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1`, e.roomID).Scan(&beforeCount); err != nil {
		s.t.Fatalf("count wakes before EnqueueRejectInvalid: %v", err)
	}

	tx, err := e.mainPool.Begin(ctx)
	if err != nil {
		s.t.Fatalf("EnqueueRejectInvalid begin tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	err = EnqueueTx(ctx, tx, bad)
	if err == nil {
		s.t.Fatalf("EnqueueTx unexpectedly accepted invalid wake (%s)", reason)
	}

	var inTxCount int
	if qErr := tx.QueryRow(ctx, `SELECT count(*) FROM proactive_pending_wakes WHERE room_id=$1`, e.roomID).Scan(&inTxCount); qErr != nil {
		s.t.Fatalf("count wakes inside rejected tx: %v", qErr)
	}
	if inTxCount != beforeCount {
		s.t.Fatalf("rejected EnqueueTx mutated proactive_pending_wakes: before=%d after=%d", beforeCount, inTxCount)
	}
	if rbErr := tx.Rollback(ctx); rbErr != nil {
		s.t.Fatalf("rollback rejected EnqueueTx tx: %v", rbErr)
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

// ItemDueChange sets due_at to future (now()+1h) or NULL without touching tracking_items.revision.
func (s *quietWakeTraceSession) ItemDueChange(ti string, future bool) {
	s.t.Helper()
	ctx := s.t.Context()
	if future {
		if _, err := s.env.obsPool.Exec(ctx,
			`UPDATE memory_index.tracking_items SET due_at=now()+interval '1 hour' WHERE id=$1 AND tenant_id=$2`,
			s.env.itemID(ti), s.env.tenantID); err != nil {
			s.t.Fatalf("set future due_at on %s: %v", ti, err)
		}
	} else {
		if _, err := s.env.obsPool.Exec(ctx,
			`UPDATE memory_index.tracking_items SET due_at=NULL WHERE id=$1 AND tenant_id=$2`,
			s.env.itemID(ti), s.env.tenantID); err != nil {
			s.t.Fatalf("clear future due_at on %s: %v", ti, err)
		}
	}
	s.emit("ItemDueChange", map[string]any{"item": ti, "future": future}, "env_change", "env_updated", nil, nil)
}

// ItemExpire ages a done_recent item past the 3-month retention window without touching revision.
func (s *quietWakeTraceSession) ItemExpire(ti string) {
	s.t.Helper()
	ctx := s.t.Context()
	if _, err := s.env.obsPool.Exec(ctx,
		`UPDATE memory_index.tracking_items SET updated_at=now()-interval '4 months' WHERE id=$1 AND tenant_id=$2 AND status='done'`,
		s.env.itemID(ti), s.env.tenantID); err != nil {
		s.t.Fatalf("expire done item %s: %v", ti, err)
	}
	s.emit("ItemExpire", map[string]any{"item": ti}, "env_change", "env_updated", nil, nil)
}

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
		if _, err := e.obsPool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE id=$1`, created.Message.ID, e.getNow().Add(-time.Minute)); err != nil {
			s.t.Fatalf("set conversation message timestamp: %v", err)
		}
	} else {
		last, err := store.New(e.obsPool).GetRoomLastConversationAt(ctx, e.roomID)
		if err != nil {
			s.t.Fatalf("GetRoomLastConversationAt: %v", err)
		}
		curNow := e.getNow()
		if wait := Wait(last, curNow, Window); wait > 0 {
			nextNow := curNow.Add(wait + time.Second)
			var minDeliverAt time.Time
			var hasDeferred bool
			if err := e.obsPool.QueryRow(ctx,
				`SELECT min(deliver_at) IS NOT NULL, coalesce(min(deliver_at), now()) FROM proactive_pending_wakes WHERE room_id=$1 AND deliver_at IS NOT NULL`,
				e.roomID).Scan(&hasDeferred, &minDeliverAt); err != nil {
				s.t.Fatalf("read deferred deliver_at: %v", err)
			}
			if hasDeferred && !nextNow.Before(minDeliverAt) {
				shifted := nextNow.Add(time.Hour)
				e.setMorningAt(shifted.Add(time.Minute))
				if _, err := e.obsPool.Exec(ctx,
					`UPDATE proactive_pending_wakes SET deliver_at=$2 WHERE room_id=$1 AND deliver_at IS NOT NULL`,
					e.roomID, shifted); err != nil {
					s.t.Fatalf("preserve deferred deliver_at: %v", err)
				}
				if _, err := e.obsPool.Exec(ctx,
					`UPDATE public._formal_trace_wake_provenance SET deliver_at=$2 WHERE room_id=$1 AND deliver_at IS NOT NULL`,
					e.roomID, shifted); err != nil {
					s.t.Fatalf("sync deferred deliver_at provenance: %v", err)
				}
			}
			e.setNow(nextNow)
		}
	}
	s.emit("RoomQuietChange", map[string]any{"quiet": quiet}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) MorningArrives() {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	var target time.Time
	var hasDeferred bool
	if err := e.obsPool.QueryRow(ctx,
		`SELECT max(deliver_at) IS NOT NULL, coalesce(max(deliver_at), now()) FROM proactive_pending_wakes WHERE room_id=$1 AND deliver_at IS NOT NULL`,
		e.roomID).Scan(&hasDeferred, &target); err != nil {
		s.t.Fatalf("read deferred deliver_at for morning: %v", err)
	}
	curNow := e.getNow()
	if hasDeferred {
		next := target.Add(time.Minute)
		if curNow.Before(next) {
			e.setNow(next)
		}
	} else if morning := e.getMorningAt(); curNow.Before(morning) {
		e.setNow(morning)
	}
	s.emit("MorningArrives", nil, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) AuthorityChange(target, state string) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env
	switch target {
	case "grant":
		switch state {
		case "active":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connection_agent_grants SET status='active', revoked_at=NULL, revision=$2 WHERE id=$1`,
				e.grant.ID, e.grant.Revision); err != nil {
				s.t.Fatalf("restore grant active: %v", err)
			}
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connections SET account_id=$2 WHERE id=$1`, e.connID, e.humanID); err != nil {
				s.t.Fatalf("restore grant owner: %v", err)
			}
		case "revoked":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connection_agent_grants SET status='revoked', revoked_at=now(), revision=$2 WHERE id=$1`,
				e.grant.ID, e.grant.Revision); err != nil {
				s.t.Fatalf("revoke grant: %v", err)
			}
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connections SET account_id=$2 WHERE id=$1`, e.connID, e.humanID); err != nil {
				s.t.Fatalf("normalize grant owner on revoke: %v", err)
			}
		case "rev_mismatch":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connection_agent_grants SET status='active', revoked_at=NULL, revision=$2 WHERE id=$1`,
				e.grant.ID, e.grant.Revision+1); err != nil {
				s.t.Fatalf("rotate grant revision: %v", err)
			}
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connections SET account_id=$2 WHERE id=$1`, e.connID, e.humanID); err != nil {
				s.t.Fatalf("normalize grant owner on rev_mismatch: %v", err)
			}
		case "owner_mismatch":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connection_agent_grants SET status='active', revoked_at=NULL, revision=$2 WHERE id=$1`,
				e.grant.ID, e.grant.Revision); err != nil {
				s.t.Fatalf("normalize grant status on owner_mismatch: %v", err)
			}
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE external_connections SET account_id=$2 WHERE id=$1`, e.connID, e.otherAccountID); err != nil {
				s.t.Fatalf("set owner_mismatch on connection: %v", err)
			}
		default:
			s.t.Fatalf("unknown grant state %q", state)
		}
	case "computer":
		switch state {
		case "active":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE local_computers SET status='online', removed_at=NULL WHERE computer_id=$1`, e.compID); err != nil {
				s.t.Fatalf("restore computer: %v", err)
			}
		case "removed":
			if _, err := e.obsPool.Exec(ctx,
				`UPDATE local_computers SET status='removed', removed_at=now() WHERE computer_id=$1`, e.compID); err != nil {
				s.t.Fatalf("remove computer: %v", err)
			}
		default:
			s.t.Fatalf("unknown computer state %q", state)
		}
	case "webhook":
		enabled := state == "active"
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE webhook_endpoints SET enabled=$2 WHERE id=$1`, e.webhookID, enabled); err != nil {
			s.t.Fatalf("set webhook enabled=%v: %v", enabled, err)
		}
	default:
		s.t.Fatalf("unknown authority target %q", target)
	}
	s.emit("AuthorityChange", map[string]any{"target": target, "state": state}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) roomStateChangeErr(state string, clearWakes bool) error {
	ctx := s.t.Context()
	e := s.env
	switch state {
	case "active":
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE rooms SET archived_at=NULL, archived_by_actor_id=NULL WHERE id=$1`, e.roomID); err != nil {
			return fmt.Errorf("unarchive room: %w", err)
		}
	case "archived":
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE rooms SET archived_at=now(), archived_by_actor_id=created_by_actor_id WHERE id=$1`, e.roomID); err != nil {
			return fmt.Errorf("archive room: %w", err)
		}
	case "deleted":
		if _, err := e.obsPool.Exec(ctx,
			`UPDATE rooms SET deletion_started_at=now(), deletion_started_by_actor_id=created_by_actor_id, deleted_at=now(), deleted_by_actor_id=created_by_actor_id WHERE id=$1`, e.roomID); err != nil {
			return fmt.Errorf("soft-delete room: %w", err)
		}
	default:
		return fmt.Errorf("unknown room state %q", state)
	}
	if state != "active" && clearWakes {
		if err := store.New(e.mainPool).DeleteRoomUndeliveredWakes(ctx, e.roomID); err != nil {
			return fmt.Errorf("DeleteRoomUndeliveredWakes: %w", err)
		}
	}
	return s.emitErr("RoomStateChange", map[string]any{"state": state, "clearWakes": clearWakes}, "env_change", "env_updated", nil, nil)
}

func (s *quietWakeTraceSession) RoomStateChange(state string, clearWakes bool) {
	s.t.Helper()
	if err := s.roomStateChangeErr(state, clearWakes); err != nil {
		s.t.Fatalf("%v", err)
	}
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
