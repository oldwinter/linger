//go:build formal_trace

package reminder

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func (s *quietWakeTraceSession) snapshotDeliveredBatch(beforeMsgIDs map[string]bool) ([]string, []string) {
	s.t.Helper()
	ctx := s.t.Context()
	e := s.env

	rows, err := e.obsPool.Query(ctx, `
		SELECT m.id, w.id, p.source, coalesce(w.plan_item_ids, ARRAY[]::text[])
		FROM messages m
		JOIN room_events ev ON ev.room_id=m.room_id AND ev.resource_id=m.id AND ev.event_type='message.created'
		JOIN proactive_pending_wakes w ON w.message_id=m.id
		JOIN public._formal_trace_wake_provenance p ON p.id=w.id
		WHERE m.room_id=$1 AND m.message_kind='agent_runtime'
		ORDER BY ev.room_seq ASC`, e.roomID)
	if err != nil {
		s.t.Fatalf("query delivered batch messages: %v", err)
	}
	defer rows.Close()

	seq := []string{}
	planSet := map[string]bool{}
	for rows.Next() {
		var msgID, wakeID, wakeSource string
		var planIDs []string
		if err := rows.Scan(&msgID, &wakeID, &wakeSource, &planIDs); err != nil {
			s.t.Fatalf("scan delivered batch row: %v", err)
		}
		if beforeMsgIDs[msgID] {
			continue
		}
		slot := e.wakeSymByID(wakeID)
		if slot != "" {
			seq = append(seq, slot)
			if wakeSource == SourcePlan {
				for _, realItemID := range planIDs {
					if sym := e.itemSym(realItemID); sym != "" {
						planSet[sym] = true
					}
				}
			}
		}
	}
	if err := rows.Err(); err != nil {
		s.t.Fatalf("iterate delivered batch rows: %v", err)
	}
	planItems := make([]string, 0, len(planSet))
	for sym := range planSet {
		planItems = append(planItems, sym)
	}
	return seq, sortedUnique(planItems)
}

func (s *quietWakeTraceSession) existingDeliveredMessageIDs() map[string]bool {
	s.t.Helper()
	rows, err := s.env.obsPool.Query(s.t.Context(),
		`SELECT id FROM messages WHERE room_id=$1 AND message_kind='agent_runtime'`, s.env.roomID)
	if err != nil {
		s.t.Fatalf("list existing delivered messages: %v", err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			s.t.Fatalf("scan existing message id: %v", err)
		}
		out[id] = true
	}
	return out
}

// projectWakeLocksOrdered preserves exact slice order and duplicate multiplicity from deliveryLocks().
func (s *quietWakeTraceSession) projectWakeLocksOrdered(locks wakeLocks) ([]string, []string, bool) {
	ids := make([]string, 0, len(locks.items.Ids))
	for _, realID := range locks.items.Ids {
		if sym := s.env.itemSym(realID); sym != "" {
			ids = append(ids, sym)
		}
	}
	rebuildOwners := make([]string, 0, len(locks.items.RebuildOwners))
	for _, ownerActorID := range locks.items.RebuildOwners {
		if ownerActorID != s.env.humanID {
			s.t.Fatalf("unexpected rebuild owner actor ID %q (expected %q)", ownerActorID, s.env.humanID)
		}
		rebuildOwners = append(rebuildOwners, "owner")
	}
	routine := slices.Contains(locks.routines, s.env.r1ID)
	return ids, rebuildOwners, routine
}

func (s *quietWakeTraceSession) deliverNeededItemsLocked() []string {
	if len(s.dState.wantRebuildOwners) > 0 {
		return []string{"t1", "t2"}
	}
	return sortedUnique(s.dState.wantIds)
}

func pruneSelectedFromDB(db liveDBState) []string {
	out := []string{}
	hasPendingFor := func(ti string) bool {
		for _, pair := range [][2]string{{db.wakeStateW1, db.wakeKindW1}, {db.wakeStateW2, db.wakeKindW2}} {
			if pair[0] != "pending" {
				continue
			}
			k := pair[1]
			if ti == "t1" && (k == "routine_t1" || k == "routine_legacy") {
				return true
			}
			if ti == "t2" && k == "tracking_t2" {
				return true
			}
		}
		return false
	}
	if db.itemStateT1 == "done_expired" || (db.itemStateT1 == "done_recent" && (db.routineState != "deleted" || hasPendingFor("t1"))) {
		out = append(out, "t1")
	}
	if db.itemStateT2 == "done_expired" || (db.itemStateT2 == "done_recent" && hasPendingFor("t2")) {
		out = append(out, "t2")
	}
	return out
}

// handleSQLStart captures live linearization-point peer pg_locks immediately before COMMIT/ROLLBACK
// releases locks and wakes a concurrent blocked peer in PostgreSQL.
func (s *quietWakeTraceSession) handleSQLStart(_ context.Context, actor string, _ uint32, sql string) {
	trimmed := strings.TrimSpace(sql)
	if !strings.EqualFold(trimmed, "commit") && !strings.EqualFold(trimmed, "rollback") {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if actor == "D" && s.tPID != 0 {
		_, liveT := s.env.observeLiveLocks(0, s.tPID)
		s.tObservedLocks = s.reconcileObservedLocksLocked("T", s.tPID, s.tObservedLocks, liveT)
		s.peerTLocksAtDClose = nonNilSlice(s.tObservedLocks)
	}
	if actor == "T" && s.dPID != 0 {
		liveD, _ := s.env.observeLiveLocks(s.dPID, 0)
		s.dObservedLocks = s.reconcileObservedLocksLocked("D", s.dPID, s.dObservedLocks, liveD)
		s.peerDLocksAtTClose = nonNilSlice(s.dObservedLocks)
	}
}

// handleSQLCallback executes synchronously inside pgx.TraceQueryEnd while the PostgreSQL transaction
// is still open, querying 100% unfiltered live pg_locks + xmax for the exact backend PID with strict
// 1-to-1 SQL callback -> trace step parity.
func (s *quietWakeTraceSession) handleSQLCallback(ctx context.Context, actor string, pid uint32, sql string, qErr error) {
	if qErr != nil {
		return
	}
	trimmed := strings.TrimSpace(sql)

	switch actor {
	case "D":
		if strings.EqualFold(trimmed, "begin") {
			s.mu.Lock()
			s.dPID = pid
			if s.dPendingStart != nil {
				p := s.dPendingStart
				s.dPendingStart = nil
				if p.emitStart {
					res := p.result
					if res == "" {
						res = "started"
					}
					if p.phase != "idle" {
						s.dState = deliverStateSnap{
							phase:             p.phase,
							target:            p.slot,
							targetIsRoutine:   p.targetIsRoutine,
							wantIds:           []string{},
							wantRebuildOwners: []string{},
							checkedItems:      []string{},
						}
					}
					s.emitLocked("DeliverStart", map[string]any{"wake": p.slot}, "deliver_start", res, nil, nil)
				}
			}
			s.mu.Unlock()
			return
		}
		if strings.EqualFold(trimmed, "commit") || strings.EqualFold(trimmed, "rollback") {
			s.mu.Lock()
			if liveD, _ := s.env.observeLiveLocks(pid, 0); len(liveD) != 0 {
				s.mu.Unlock()
				s.t.Fatalf("fail-closed: D pid=%d still holds pg_locks %v after %s", pid, liveD, trimmed)
			}
			s.dPID = 0
			s.dObservedLocks = []string{}
			s.mu.Unlock()
			return
		}

		// If a concurrent scenario gates D's post-unblock emission until T's commit step is logged, wait first.
		if strings.Contains(sql, "LockDeliveryTrackingItems") || strings.Contains(sql, "LockRoomReminder") {
			s.mu.Lock()
			gate := s.dBeforeEmit
			s.mu.Unlock()
			if gate != nil {
				select {
				case <-gate:
				case <-ctx.Done():
					return
				}
			}
		}

		s.mu.Lock()
		defer s.mu.Unlock()
		if s.dState.phase == "idle" {
			return
		}

		switch {
		case strings.Contains(sql, "LockDeliveryTrackingItems"):
			s.dState.checkedItems = s.deliverNeededItemsLocked()
			s.dState.phase = "locks_ready"
			s.emitLocked("DeliverLockItems", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "AcquireRoomMutationFence"):
			if s.dState.phase == "suspending_unavail" {
				s.dState.phase = "suspending_exec"
			} else {
				s.dState.phase = "exec_locked"
			}
			s.emitLocked("DeliverLockExecRoom", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "LockRoomReminder"):
			if s.dState.phase == "suspending_exec" {
				s.dState.phase = "suspending_routine"
			} else {
				s.dState.phase = "routine_locked"
			}
			s.emitLocked("DeliverLockRoutine", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "LockRoomPendingWakes"):
			if s.dState.phase == "suspending_routine" {
				s.dState.phase = "suspending_room"
			} else {
				s.dState.phase = "room_locked"
			}
			s.emitLocked("DeliverLockRoom", nil, "deliver_lock", "locked", nil, nil)
		}

	case "T":
		if strings.EqualFold(trimmed, "begin") {
			s.mu.Lock()
			s.tPID = pid
			if s.tState.op == "done_single" && !s.tState.emittedStart {
				s.tState.emittedStart = true
				s.emitLocked("TrackingStartDone", map[string]any{
					"item":          s.tState.targets[0],
					"expectedRevOK": s.tState.expectedRevOK,
				}, "tracking_start", "started", nil, nil)
			}
			s.mu.Unlock()
			return
		}
		if strings.EqualFold(trimmed, "commit") || strings.EqualFold(trimmed, "rollback") {
			s.mu.Lock()
			if _, liveT := s.env.observeLiveLocks(0, pid); len(liveT) != 0 {
				s.mu.Unlock()
				s.t.Fatalf("fail-closed: T pid=%d still holds pg_locks %v after %s", pid, liveT, trimmed)
			}
			s.tPID = 0
			s.tObservedLocks = []string{}
			s.mu.Unlock()
			return
		}

		if strings.Contains(sql, "ORDER BY id FOR NO KEY UPDATE") || strings.Contains(sql, "CompleteTrackingItem") {
			s.mu.Lock()
			gate := s.tBeforeEmit
			s.mu.Unlock()
			if gate != nil {
				select {
				case <-gate:
				case <-ctx.Done():
					return
				}
			}
		}

		s.mu.Lock()
		defer s.mu.Unlock()
		if s.tState.phase == "idle" {
			return
		}

		switch {
		case strings.Contains(sql, "pg_advisory_xact_lock") && strings.Contains(sql, "tracking_items:"):
			if s.tState.op != "done_single" && !s.tState.emittedStart {
				s.tState.emittedStart = true
				argTargets := sortedUnique(s.tState.targets)
				if s.tState.op == "apply_prune" {
					argTargets = []string{}
					s.tState.targets = pruneSelectedFromDB(s.env.readLiveDBState())
				}
				if len(s.tState.targets) == 0 {
					s.tState.phase = "items_locked"
				} else {
					s.tState.phase = "locking_items"
				}
				s.emitLocked("TrackingStartApply", map[string]any{
					"op":            s.tState.op,
					"targets":       argTargets,
					"expectedRevOK": s.tState.expectedRevOK,
				}, "tracking_start", "started", nil, nil)
			}
		case strings.Contains(sql, "ORDER BY id FOR NO KEY UPDATE") ||
			strings.Contains(sql, "ORDER BY i.id FOR NO KEY UPDATE") ||
			strings.Contains(sql, "CompleteTrackingItem"):
			if s.tState.phase == "locking_items" {
				s.tState.checkedItems = sortedUnique(s.tState.targets)
				s.tState.phase = "items_locked"
				s.emitLocked("TrackingLockItems", nil, "tracking_lock", "locked", nil, nil)
			}
		case strings.Contains(sql, "FOR UPDATE OF r") || strings.Contains(sql, "LockTrackingItemRoomRemindersForDelete"):
			if !s.tState.emittedRoutine {
				_, tLocks := s.env.observeLiveLocks(s.dPID, s.tPID)
				if slices.Contains(tLocks, "routine_r1") {
					s.tState.emittedRoutine = true
					if strings.Contains(sql, "LockTrackingItemRoomRemindersForDelete") {
						s.tState.routineLockSQLSource = "LockTrackingItemRoomRemindersForDelete"
					} else {
						s.tState.routineLockSQLSource = "FOR UPDATE OF r"
					}
					s.lastRoutineLockSQL = s.tState.routineLockSQLSource
					s.tState.phase = "routine_locked"
					s.emitLocked("TrackingLockRoutine", nil, "tracking_lock", "locked", nil, nil)
				} else if strings.Contains(sql, "FOR UPDATE OF r") {
					s.sawCloseIdleNoR1Lock = true
				}
			}
		case strings.Contains(sql, "LockRoomPendingWakes"):
			if !s.tState.emittedRoom {
				_, tLocks := s.env.observeLiveLocks(s.dPID, s.tPID)
				if slices.Contains(tLocks, "room_wake_adv") {
					s.tState.emittedRoom = true
					s.tState.phase = "room_locked"
					s.emitLocked("TrackingLockRoom", nil, "tracking_lock", "locked", nil, nil)
				}
			}
		}
	}
}

// RunDeliver drives real GetPendingWakeRoom + deliverBatch loop + suspendUnavailableWake (exact deliverWake path).
// DeliverStart emits strictly after real PostgreSQL BEGIN succeeds, and every lock step emits 1-to-1
// inside handleSQLCallback while the PostgreSQL tx holds unfiltered live pg_locks.
func (s *quietWakeTraceSession) RunDeliver(slot string, betweenPasses func(retry int)) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "D")
	e := s.env
	args, ok := e.getWakeJob(slot)
	if !ok || args.WakeID == "" {
		s.t.Fatalf("RunDeliver: slot %s has no enqueued wake", slot)
	}

	wake, err := store.New(e.mainPool).GetPendingWakeRoom(ctx, args.WakeID)
	if errors.Is(err, pgx.ErrNoRows) && args.RoutineRunID != "" {
		db := e.readLiveDBState()
		runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
		if runRunning && db.routineState != "deleted" {
			s.mu.Lock()
			s.dPendingStart = &pendingDeliverStart{
				slot:            slot,
				phase:           "suspending_unavail",
				targetIsRoutine: true,
				result:          "started",
				emitStart:       true,
			}
			s.mu.Unlock()

			if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
				s.t.Fatalf("suspendUnavailableWake: %v", err)
			}
			s.mu.Lock()
			if s.dPendingStart != nil {
				s.mu.Unlock()
				s.t.Fatalf("suspendUnavailableWake returned without PostgreSQL BEGIN emitting DeliverStart")
			}
			s.resetDeliverStateLocked()
			s.emitLocked("DeliverSuspendUnavailable", nil, "deliver_suspend_unavail", "suspended_unavail", nil, nil)
			s.mu.Unlock()
			return
		}
		s.mu.Lock()
		s.dPendingStart = &pendingDeliverStart{
			slot:            slot,
			phase:           "idle",
			targetIsRoutine: false,
			result:          "noop_unavailable",
			emitStart:       true,
		}
		s.mu.Unlock()

		if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
			s.t.Fatalf("suspendUnavailableWake noop: %v", err)
		}
		s.mu.Lock()
		if s.dPendingStart != nil {
			s.mu.Unlock()
			s.t.Fatalf("suspendUnavailableWake noop returned without PostgreSQL BEGIN emitting DeliverStart")
		}
		s.resetDeliverStateLocked()
		s.mu.Unlock()
		return
	}
	if errors.Is(err, pgx.ErrNoRows) {
		s.emit("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "noop_unavailable", nil, nil)
		return
	}
	if err != nil {
		s.t.Fatalf("GetPendingWakeRoom: %v", err)
	}
	if wake.DeliveredAt.Valid {
		s.emit("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "noop_already_delivered", nil, nil)
		return
	}

	s.mu.Lock()
	s.dPendingStart = &pendingDeliverStart{
		slot:            slot,
		phase:           "tx_begin",
		targetIsRoutine: args.RoutineRunID != "",
		result:          "started",
		emitStart:       true,
	}
	s.mu.Unlock()

	var locks wakeLocks
	for {
		beforeMsgs := s.existingDeliveredMessageIDs()
		prePassDB := e.readLiveDBState()
		wait, batchErr := deliverBatch(ctx, e.mainPool, wake.RoomID, args.WakeID, e.getNow(), Window, &locks)

		s.mu.Lock()
		pendingStartLeft := s.dPendingStart != nil
		s.mu.Unlock()
		if pendingStartLeft {
			s.t.Fatalf("deliverBatch returned without PostgreSQL BEGIN emitting DeliverStart (err=%v)", batchErr)
		}

		if errors.Is(batchErr, errWakeUnavailable) {
			db := e.readLiveDBState()
			runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
			if args.RoutineRunID != "" && runRunning && db.routineState != "deleted" {
				s.mu.Lock()
				s.dState = deliverStateSnap{
					phase:             "suspending_unavail",
					target:            slot,
					targetIsRoutine:   true,
					wantIds:           []string{},
					wantRebuildOwners: []string{},
					checkedItems:      []string{},
				}
				s.emitLocked("DeliverRecheckUnavailable", nil, "deliver_unavailable", "unavailable", nil, nil)
				s.dPendingStart = &pendingDeliverStart{
					slot:            slot,
					phase:           "suspending_unavail",
					targetIsRoutine: true,
					emitStart:       false,
				}
				s.mu.Unlock()

				if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
					s.t.Fatalf("suspendUnavailableWake after recheck: %v", err)
				}
				s.mu.Lock()
				if s.dPendingStart != nil {
					s.mu.Unlock()
					s.t.Fatalf("suspendUnavailableWake after recheck returned without PostgreSQL BEGIN callback")
				}
				s.resetDeliverStateLocked()
				s.emitLocked("DeliverSuspendUnavailable", nil, "deliver_suspend_unavail", "suspended_unavail", nil, nil)
				s.mu.Unlock()
				return
			}
			s.mu.Lock()
			s.resetDeliverStateLocked()
			s.emitLocked("DeliverRecheckUnavailable", nil, "deliver_unavailable", "unavailable", nil, nil)
			s.mu.Unlock()
			return
		}
		if errors.Is(batchErr, errDeliveryLocksChanged) {
			nextWantIds, nextWantRebuildOwners, nextWantRoutine := s.projectWakeLocksOrdered(locks)
			s.mu.Lock()
			s.dState.phase = "tx_begin"
			s.dState.wantIds = nextWantIds
			s.dState.wantRebuildOwners = nextWantRebuildOwners
			s.dState.wantRoutine = nextWantRoutine
			s.dState.checkedItems = []string{}
			s.dState.retries++
			retryNum := s.dState.retries
			s.emitLocked("DeliverRecheckLocksChanged", nil, "deliver_locks_changed", "locks_changed", nil, nil)
			s.mu.Unlock()
			if betweenPasses != nil {
				betweenPasses(retryNum)
			}
			continue
		}
		if batchErr != nil {
			s.t.Fatalf("deliverBatch unexpected error: %v", batchErr)
		}

		// Distinguish pure snooze rollback (no wake state changed, wait > 0) vs commit (delivered / delivered_zero / delivered_and_snoozed).
		deliveredSeq, planItems := s.snapshotDeliveredBatch(beforeMsgs)
		postPassDB := e.readLiveDBState()
		targetDeferred := (slot == "w1" && prePassDB.wakeKindW1 == "event_deferred" && !prePassDB.deferredDue) ||
			(slot == "w2" && prePassDB.wakeKindW2 == "event_deferred" && !prePassDB.deferredDue)
		queueChanged := postPassDB.wakeStateW1 != prePassDB.wakeStateW1 ||
			postPassDB.wakeStateW2 != prePassDB.wakeStateW2 ||
			postPassDB.routineState != prePassDB.routineState ||
			postPassDB.wakeRunStateW1 != prePassDB.wakeRunStateW1 ||
			postPassDB.wakeRunStateW2 != prePassDB.wakeRunStateW2
		if wait > 0 && len(deliveredSeq) == 0 && !queueChanged && (!targetDeferred || !prePassDB.roomQuiet || !hasOtherDueWake(prePassDB, slot)) {
			s.mu.Lock()
			s.resetDeliverStateLocked()
			s.emitLocked("DeliverRecheckSnooze", nil, "deliver_snooze", "snoozed", nil, nil)
			s.mu.Unlock()
			return
		}

		result := "delivered_zero"
		if wait > 0 {
			result = "delivered_and_snoozed"
		} else if len(deliveredSeq) > 0 {
			result = "delivered"
		}
		s.mu.Lock()
		s.resetDeliverStateLocked()
		s.emitLocked("DeliverCommit", nil, "deliver_commit", result, deliveredSeq, planItems)
		s.mu.Unlock()
		return
	}
}

func hasOtherDueWake(db liveDBState, targetSlot string) bool {
	otherState, otherKind := db.wakeStateW2, db.wakeKindW2
	if targetSlot == "w2" {
		otherState, otherKind = db.wakeStateW1, db.wakeKindW1
	}
	if otherState != "pending" {
		return false
	}
	if otherKind == "event_deferred" {
		return db.deferredDue
	}
	return otherKind != "none"
}

func (s *quietWakeTraceSession) expectedRevFor(preDB liveDBState, ti string, ok bool) int64 {
	actual := preDB.rawRevT1
	if ti == "t2" {
		actual = preDB.rawRevT2
	}
	if actual < 1 {
		actual = 1
	}
	if !ok {
		return actual + 99
	}
	return actual
}

// RunTrackingApply drives real TrackingService.Apply; all lock steps emit live inside handleSQLCallback.
func (s *quietWakeTraceSession) RunTrackingApply(op string, targets []string, expectedRevOK bool) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB := e.readLiveDBState()
	sortedTargets := sortedUnique(targets)

	var changes TrackingChanges
	switch op {
	case "apply_update_open":
		for _, ti := range sortedTargets {
			f := e.humanFields
			f.Content = fmt.Sprintf("Updated %s rev %d", ti, s.expectedRevFor(preDB, ti, true))
			var dueAt *time.Time
			if err := e.obsPool.QueryRow(s.t.Context(),
				`SELECT due_at FROM memory_index.tracking_items WHERE id=$1 AND tenant_id=$2`,
				e.itemID(ti), e.tenantID).Scan(&dueAt); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				s.t.Fatalf("read due_at for %s: %v", ti, err)
			}
			f.DueAt = dueAt
			changes.Update = append(changes.Update, TrackingUpdate{
				TrackingFields:  f,
				TrackingVersion: TrackingVersion{ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK)},
				Status:          "open",
			})
		}
	case "apply_update_done":
		for _, ti := range sortedTargets {
			changes.Update = append(changes.Update, TrackingUpdate{
				TrackingFields:  e.humanFields,
				TrackingVersion: TrackingVersion{ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK)},
				Status:          "done",
			})
		}
	case "apply_close_idle":
		for _, ti := range sortedTargets {
			changes.CloseIfIdle = append(changes.CloseIfIdle, TrackingVersion{
				ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, true),
			})
		}
	case "apply_delete":
		for _, ti := range sortedTargets {
			changes.Delete = append(changes.Delete, TrackingVersion{
				ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK),
			})
		}
	case "apply_prune":
		changes.Prune = true
	default:
		s.t.Fatalf("unsupported tracking apply op %q", op)
	}

	s.mu.Lock()
	s.tState = trackingStateSnap{
		phase:         "locking_items",
		op:            op,
		targets:       sortedTargets,
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
	}
	s.mu.Unlock()

	res, err := e.tracking.Apply(ctx, e.owner, changes)

	var outcome string
	switch {
	case errors.Is(err, ErrTrackingConflict):
		outcome = "conflict"
	case err != nil:
		s.t.Fatalf("TrackingService.Apply(%s) unexpected error: %v", op, err)
	case op == "apply_close_idle" && len(res.Items) == 0:
		outcome = "idle_blocked"
	default:
		outcome = "committed"
	}

	s.mu.Lock()
	s.resetTrackingStateLocked()
	s.emitLocked("TrackingCommit", nil, "tracking_commit", outcome, nil, nil)
	s.mu.Unlock()
}

// RunTrackingDone drives real TrackingService.Done; all lock steps emit live inside handleSQLCallback.
func (s *quietWakeTraceSession) RunTrackingDone(ti string, expectedRevOK bool) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB := e.readLiveDBState()

	s.mu.Lock()
	s.tState = trackingStateSnap{
		phase:         "locking_items",
		op:            "done_single",
		targets:       []string{ti},
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
	}
	s.mu.Unlock()

	_, err := e.tracking.Done(ctx, e.owner, TrackingVersion{
		ID:               e.itemID(ti),
		ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK),
	})

	outcome := "committed"
	if errors.Is(err, ErrTrackingConflict) {
		outcome = "conflict"
	} else if err != nil {
		s.t.Fatalf("TrackingService.Done(%s) unexpected error: %v", ti, err)
	}

	s.mu.Lock()
	s.resetTrackingStateLocked()
	s.emitLocked("TrackingCommit", nil, "tracking_commit", outcome, nil, nil)
	s.mu.Unlock()
}

// waitForBlockedByPID proves via live pg_stat_activity + pg_blocking_pids(blockedPID) that
// exact backend PID blockedPID is currently waiting on exact blockerPID on the expected SQL query.
func (s *quietWakeTraceSession) waitForBlockedByPID(blockedActor, blockerActor, queryFrag string) {
	s.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		blockedPID := s.env.tracer.ActorPID(blockedActor)
		blockerPID := s.env.tracer.ActorPID(blockerActor)
		if blockedPID == 0 || blockerPID == 0 {
			time.Sleep(5 * time.Millisecond)
			continue
		}
		var blocked bool
		err := s.env.obsPool.QueryRow(s.t.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM pg_stat_activity
				WHERE datname = current_database()
				  AND pid = $1
				  AND $2 = ANY(pg_blocking_pids(pid))
				  AND query LIKE $3
			)`, int32(blockedPID), int32(blockerPID), "%"+queryFrag+"%").Scan(&blocked)
		if err != nil {
			s.t.Fatalf("poll pg_blocking_pids(%s->%s, %s): %v", blockedActor, blockerActor, queryFrag, err)
		}
		if blocked {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("timed out waiting for %s (pid=%d) blocked by %s (pid=%d) on query %q",
		blockedActor, s.env.tracer.ActorPID(blockedActor), blockerActor, s.env.tracer.ActorPID(blockerActor), queryFrag)
}
