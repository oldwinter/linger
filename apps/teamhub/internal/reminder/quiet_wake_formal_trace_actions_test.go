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

func (s *quietWakeTraceSession) snapshotDeliveredBatchErr(beforeMsgIDs map[string]bool) ([]string, []string, error) {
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
		return nil, nil, fmt.Errorf("query delivered batch messages: %w", err)
	}
	defer rows.Close()

	seq := []string{}
	planSet := map[string]bool{}
	for rows.Next() {
		var msgID, wakeID, wakeSource string
		var planIDs []string
		if err := rows.Scan(&msgID, &wakeID, &wakeSource, &planIDs); err != nil {
			return nil, nil, fmt.Errorf("scan delivered batch row: %w", err)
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
		return nil, nil, fmt.Errorf("iterate delivered batch rows: %w", err)
	}
	planItems := make([]string, 0, len(planSet))
	for sym := range planSet {
		planItems = append(planItems, sym)
	}
	return seq, sortedUnique(planItems), nil
}

func (s *quietWakeTraceSession) existingDeliveredMessageIDsErr() (map[string]bool, error) {
	rows, err := s.env.obsPool.Query(s.t.Context(),
		`SELECT id FROM messages WHERE room_id=$1 AND message_kind='agent_runtime'`, s.env.roomID)
	if err != nil {
		return nil, fmt.Errorf("list existing delivered messages: %w", err)
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan existing message id: %w", err)
		}
		out[id] = true
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate existing delivered messages: %w", err)
	}
	return out, nil
}

// projectWakeLocksOrderedErr preserves exact slice order and duplicate multiplicity from deliveryLocks().
func (s *quietWakeTraceSession) projectWakeLocksOrderedErr(locks wakeLocks) ([]string, []string, bool, error) {
	ids := make([]string, 0, len(locks.items.Ids))
	for _, realID := range locks.items.Ids {
		if sym := s.env.itemSym(realID); sym != "" {
			ids = append(ids, sym)
		}
	}
	rebuildOwners := make([]string, 0, len(locks.items.RebuildOwners))
	for _, ownerActorID := range locks.items.RebuildOwners {
		if ownerActorID != s.env.humanID {
			return nil, nil, false, fmt.Errorf("unexpected rebuild owner actor ID %q (expected %q)", ownerActorID, s.env.humanID)
		}
		rebuildOwners = append(rebuildOwners, "owner")
	}
	routine := slices.Contains(locks.routines, s.env.r1ID)
	return ids, rebuildOwners, routine, nil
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
		_, liveT, err := s.env.observeLiveLocks(0, s.tPID)
		if err != nil {
			s.recordErrLocked(err)
			return
		}
		nextT, err := s.reconcileObservedLocksLocked("T", s.tPID, s.tObservedLocks, liveT)
		if err != nil {
			s.recordErrLocked(err)
			return
		}
		s.tObservedLocks = nextT
		s.peerTLocksAtDClose = nonNilSlice(s.tObservedLocks)
	}
	if actor == "T" && s.dPID != 0 {
		liveD, _, err := s.env.observeLiveLocks(s.dPID, 0)
		if err != nil {
			s.recordErrLocked(err)
			return
		}
		nextD, err := s.reconcileObservedLocksLocked("D", s.dPID, s.dObservedLocks, liveD)
		if err != nil {
			s.recordErrLocked(err)
			return
		}
		s.dObservedLocks = nextD
		s.peerDLocksAtTClose = nonNilSlice(s.dObservedLocks)
	}
}

func (s *quietWakeTraceSession) handleDeliverBegin(pid uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dPID = pid
	if s.dPendingStart == nil {
		return
	}
	p := s.dPendingStart
	s.dPendingStart = nil
	if !p.emitStart {
		return
	}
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
	_ = s.emitLocked("DeliverStart", map[string]any{"wake": p.slot}, "deliver_start", res, nil, nil)
}

func (s *quietWakeTraceSession) handleDeliverClose(pid uint32, verb string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	liveD, _, err := s.env.observeLiveLocks(pid, 0)
	if err != nil {
		s.recordErrLocked(err)
		return
	}
	if len(liveD) != 0 {
		s.recordErrLocked(fmt.Errorf("fail-closed: D pid=%d still holds pg_locks %v after %s", pid, liveD, verb))
		return
	}
	s.dPID = 0
	s.dObservedLocks = []string{}
}

func (s *quietWakeTraceSession) handleTrackingBegin(pid uint32) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tPID = pid
	if s.tState.op == "done_single" && !s.tState.emittedStart {
		s.tState.emittedStart = true
		_ = s.emitLocked("TrackingStartDone", map[string]any{
			"item":          s.tState.targets[0],
			"expectedRevOK": s.tState.expectedRevOK,
		}, "tracking_start", "started", nil, nil)
	}
}

func (s *quietWakeTraceSession) handleTrackingClose(pid uint32, verb string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, liveT, err := s.env.observeLiveLocks(0, pid)
	if err != nil {
		s.recordErrLocked(err)
		return
	}
	if len(liveT) != 0 {
		s.recordErrLocked(fmt.Errorf("fail-closed: T pid=%d still holds pg_locks %v after %s", pid, liveT, verb))
		return
	}
	s.tPID = 0
	s.tObservedLocks = []string{}
}

// handleSQLCallback executes synchronously inside pgx.TraceQueryEnd while the PostgreSQL transaction
// is still open, querying 100% unfiltered live pg_locks + xmax for the exact backend PID with strict
// 1-to-1 SQL callback -> trace step parity. Never calls t.Fatalf while holding s.mu or on peer goroutines.
func (s *quietWakeTraceSession) handleSQLCallback(ctx context.Context, actor string, pid uint32, sql string, qErr error) {
	if qErr != nil {
		return
	}
	trimmed := strings.TrimSpace(sql)

	switch actor {
	case "D":
		if strings.EqualFold(trimmed, "begin") {
			s.handleDeliverBegin(pid)
			return
		}
		if strings.EqualFold(trimmed, "commit") || strings.EqualFold(trimmed, "rollback") {
			s.handleDeliverClose(pid, trimmed)
			return
		}

		// If a concurrent scenario gates D's post-unblock emission until T's commit step is logged, wait first.
		if strings.Contains(sql, "LockDeliveryTrackingItems") || strings.Contains(sql, "LockRoomReminder") {
			if gate := s.getDBeforeEmit(); gate != nil {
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
			_ = s.emitLocked("DeliverLockItems", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "AcquireRoomMutationFence"):
			if s.dState.phase == "suspending_unavail" {
				s.dState.phase = "suspending_exec"
			} else {
				s.dState.phase = "exec_locked"
			}
			_ = s.emitLocked("DeliverLockExecRoom", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "LockRoomReminder"):
			if s.dState.phase == "suspending_exec" {
				s.dState.phase = "suspending_routine"
			} else {
				s.dState.phase = "routine_locked"
			}
			_ = s.emitLocked("DeliverLockRoutine", nil, "deliver_lock", "locked", nil, nil)
		case strings.Contains(sql, "LockRoomPendingWakes"):
			if s.dState.phase == "suspending_routine" {
				s.dState.phase = "suspending_room"
			} else {
				s.dState.phase = "room_locked"
			}
			_ = s.emitLocked("DeliverLockRoom", nil, "deliver_lock", "locked", nil, nil)
		}

	case "T":
		if strings.EqualFold(trimmed, "begin") {
			s.handleTrackingBegin(pid)
			return
		}
		if strings.EqualFold(trimmed, "commit") || strings.EqualFold(trimmed, "rollback") {
			s.handleTrackingClose(pid, trimmed)
			return
		}

		if strings.Contains(sql, "ORDER BY id FOR NO KEY UPDATE") || strings.Contains(sql, "CompleteTrackingItem") {
			if gate := s.getTBeforeEmit(); gate != nil {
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
					db, err := s.env.readLiveDBStateErr()
					if err != nil {
						s.recordErrLocked(err)
						return
					}
					s.tState.targets = pruneSelectedFromDB(db)
				}
				if len(s.tState.targets) == 0 {
					s.tState.phase = "items_locked"
				} else {
					s.tState.phase = "locking_items"
				}
				_ = s.emitLocked("TrackingStartApply", map[string]any{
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
				_ = s.emitLocked("TrackingLockItems", nil, "tracking_lock", "locked", nil, nil)
			}
		case strings.Contains(sql, "FOR UPDATE OF r") || strings.Contains(sql, "LockTrackingItemRoomRemindersForDelete"):
			if !s.tState.emittedRoutine {
				_, tLocks, err := s.env.observeLiveLocks(s.dPID, s.tPID)
				if err != nil {
					s.recordErrLocked(err)
					return
				}
				if slices.Contains(tLocks, "routine_r1") {
					s.tState.emittedRoutine = true
					if strings.Contains(sql, "LockTrackingItemRoomRemindersForDelete") {
						s.tState.routineLockSQLSource = "LockTrackingItemRoomRemindersForDelete"
					} else {
						s.tState.routineLockSQLSource = "FOR UPDATE OF r"
					}
					s.lastRoutineLockSQL = s.tState.routineLockSQLSource
					s.tState.phase = "routine_locked"
					_ = s.emitLocked("TrackingLockRoutine", nil, "tracking_lock", "locked", nil, nil)
				} else if strings.Contains(sql, "FOR UPDATE OF r") {
					s.sawCloseIdleNoR1Lock = true
				}
			}
		case strings.Contains(sql, "LockRoomPendingWakes"):
			if !s.tState.emittedRoom {
				_, tLocks, err := s.env.observeLiveLocks(s.dPID, s.tPID)
				if err != nil {
					s.recordErrLocked(err)
					return
				}
				if slices.Contains(tLocks, "room_wake_adv") {
					s.tState.emittedRoom = true
					s.tState.phase = "room_locked"
					_ = s.emitLocked("TrackingLockRoom", nil, "tracking_lock", "locked", nil, nil)
				}
			}
		}
	}
}

func (s *quietWakeTraceSession) armPendingDeliverStart(p *pendingDeliverStart) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dPendingStart = p
}

func (s *quietWakeTraceSession) checkPendingDeliverStartConsumed(missingMsg string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return s.firstErr
	}
	if s.dPendingStart != nil {
		err := errors.New(missingMsg)
		s.recordErrLocked(err)
		return err
	}
	return nil
}

func (s *quietWakeTraceSession) finishDeliverStep(
	requirePendingStart bool,
	startMissingMsg string,
	emitAction string,
	lastAct, lastRes string,
	deliveredSeq, planItems []string,
) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return s.firstErr
	}
	if requirePendingStart && s.dPendingStart != nil {
		err := errors.New(startMissingMsg)
		s.recordErrLocked(err)
		return err
	}
	if err := s.resetDeliverStateLocked(); err != nil {
		return err
	}
	if emitAction != "" {
		return s.emitLocked(emitAction, nil, lastAct, lastRes, deliveredSeq, planItems)
	}
	return nil
}

func (s *quietWakeTraceSession) beginSuspendAfterRecheck(slot string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return s.firstErr
	}
	s.dState = deliverStateSnap{
		phase:             "suspending_unavail",
		target:            slot,
		targetIsRoutine:   true,
		wantIds:           []string{},
		wantRebuildOwners: []string{},
		checkedItems:      []string{},
	}
	if err := s.emitLocked("DeliverRecheckUnavailable", nil, "deliver_unavailable", "unavailable", nil, nil); err != nil {
		return err
	}
	s.dPendingStart = &pendingDeliverStart{
		slot:            slot,
		phase:           "suspending_unavail",
		targetIsRoutine: true,
		emitStart:       false,
	}
	return nil
}

func (s *quietWakeTraceSession) recordDeliverLocksChanged(nextWantIds, nextWantRebuildOwners []string, nextWantRoutine bool) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return 0, s.firstErr
	}
	s.dState.phase = "tx_begin"
	s.dState.wantIds = nextWantIds
	s.dState.wantRebuildOwners = nextWantRebuildOwners
	s.dState.wantRoutine = nextWantRoutine
	s.dState.checkedItems = []string{}
	s.dState.retries++
	retryNum := s.dState.retries
	if err := s.emitLocked("DeliverRecheckLocksChanged", nil, "deliver_locks_changed", "locks_changed", nil, nil); err != nil {
		return 0, err
	}
	return retryNum, nil
}

// RunDeliver drives real GetPendingWakeRoom + deliverBatch loop + suspendUnavailableWake on the owning test goroutine.
func (s *quietWakeTraceSession) RunDeliver(slot string, betweenPasses func(retry int)) {
	s.t.Helper()
	if err := s.runDeliverErr(slot, betweenPasses); err != nil {
		s.t.Fatalf("%v", err)
	}
}

// runDeliverErr is safe to execute on peer goroutines: every mutex critical section uses defer Unlock()
// and every failure is returned as an error instead of calling t.Fatalf.
func (s *quietWakeTraceSession) runDeliverErr(slot string, betweenPasses func(retry int)) error {
	ctx := withTraceActor(s.t.Context(), "D")
	e := s.env
	args, ok := e.getWakeJob(slot)
	if !ok || args.WakeID == "" {
		return fmt.Errorf("RunDeliver: slot %s has no enqueued wake", slot)
	}

	wake, err := store.New(e.mainPool).GetPendingWakeRoom(ctx, args.WakeID)
	if errors.Is(err, pgx.ErrNoRows) && args.RoutineRunID != "" {
		db, dbErr := e.readLiveDBStateErr()
		if dbErr != nil {
			return dbErr
		}
		runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
		if runRunning && db.routineState != "deleted" {
			s.armPendingDeliverStart(&pendingDeliverStart{
				slot:            slot,
				phase:           "suspending_unavail",
				targetIsRoutine: true,
				result:          "started",
				emitStart:       true,
			})
			if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
				return fmt.Errorf("suspendUnavailableWake: %w", err)
			}
			return s.finishDeliverStep(
				true,
				"suspendUnavailableWake returned without PostgreSQL BEGIN emitting DeliverStart",
				"DeliverSuspendUnavailable",
				"deliver_suspend_unavail",
				"suspended_unavail",
				nil,
				nil,
			)
		}
		s.armPendingDeliverStart(&pendingDeliverStart{
			slot:            slot,
			phase:           "idle",
			targetIsRoutine: false,
			result:          "noop_unavailable",
			emitStart:       true,
		})
		if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
			return fmt.Errorf("suspendUnavailableWake noop: %w", err)
		}
		return s.finishDeliverStep(
			true,
			"suspendUnavailableWake noop returned without PostgreSQL BEGIN emitting DeliverStart",
			"",
			"",
			"",
			nil,
			nil,
		)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return s.emitErr("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "noop_unavailable", nil, nil)
	}
	if err != nil {
		return fmt.Errorf("GetPendingWakeRoom: %w", err)
	}
	if wake.DeliveredAt.Valid {
		return s.emitErr("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "noop_already_delivered", nil, nil)
	}

	s.armPendingDeliverStart(&pendingDeliverStart{
		slot:            slot,
		phase:           "tx_begin",
		targetIsRoutine: args.RoutineRunID != "",
		result:          "started",
		emitStart:       true,
	})

	var locks wakeLocks
	for {
		beforeMsgs, err := s.existingDeliveredMessageIDsErr()
		if err != nil {
			return err
		}
		prePassDB, err := e.readLiveDBStateErr()
		if err != nil {
			return err
		}
		wait, batchErr := deliverBatch(ctx, e.mainPool, wake.RoomID, args.WakeID, e.getNow(), Window, &locks)

		if err := s.checkPendingDeliverStartConsumed(fmt.Sprintf("deliverBatch returned without PostgreSQL BEGIN emitting DeliverStart (err=%v)", batchErr)); err != nil {
			return err
		}

		if errors.Is(batchErr, errWakeUnavailable) {
			db, dbErr := e.readLiveDBStateErr()
			if dbErr != nil {
				return dbErr
			}
			runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
			if args.RoutineRunID != "" && runRunning && db.routineState != "deleted" {
				if err := s.beginSuspendAfterRecheck(slot); err != nil {
					return err
				}
				if err := suspendUnavailableWake(ctx, e.mainPool, args, e.getNow()); err != nil {
					return fmt.Errorf("suspendUnavailableWake after recheck: %w", err)
				}
				return s.finishDeliverStep(
					true,
					"suspendUnavailableWake after recheck returned without PostgreSQL BEGIN callback",
					"DeliverSuspendUnavailable",
					"deliver_suspend_unavail",
					"suspended_unavail",
					nil,
					nil,
				)
			}
			return s.finishDeliverStep(false, "", "DeliverRecheckUnavailable", "deliver_unavailable", "unavailable", nil, nil)
		}
		if errors.Is(batchErr, errDeliveryLocksChanged) {
			nextWantIds, nextWantRebuildOwners, nextWantRoutine, projErr := s.projectWakeLocksOrderedErr(locks)
			if projErr != nil {
				return projErr
			}
			retryNum, recErr := s.recordDeliverLocksChanged(nextWantIds, nextWantRebuildOwners, nextWantRoutine)
			if recErr != nil {
				return recErr
			}
			if betweenPasses != nil {
				betweenPasses(retryNum)
			}
			continue
		}
		if batchErr != nil {
			return fmt.Errorf("deliverBatch unexpected error: %w", batchErr)
		}

		// Distinguish pure snooze rollback (no wake state changed, wait > 0) vs commit (delivered / delivered_zero / delivered_and_snoozed).
		deliveredSeq, planItems, err := s.snapshotDeliveredBatchErr(beforeMsgs)
		if err != nil {
			return err
		}
		postPassDB, err := e.readLiveDBStateErr()
		if err != nil {
			return err
		}
		targetDeferred := (slot == "w1" && prePassDB.wakeKindW1 == "event_deferred" && !prePassDB.deferredDue) ||
			(slot == "w2" && prePassDB.wakeKindW2 == "event_deferred" && !prePassDB.deferredDue)
		queueChanged := postPassDB.wakeStateW1 != prePassDB.wakeStateW1 ||
			postPassDB.wakeStateW2 != prePassDB.wakeStateW2 ||
			postPassDB.routineState != prePassDB.routineState ||
			postPassDB.wakeRunStateW1 != prePassDB.wakeRunStateW1 ||
			postPassDB.wakeRunStateW2 != prePassDB.wakeRunStateW2
		if wait > 0 && len(deliveredSeq) == 0 && !queueChanged && (!targetDeferred || !prePassDB.roomQuiet || !hasOtherDueWake(prePassDB, slot)) {
			return s.finishDeliverStep(false, "", "DeliverRecheckSnooze", "deliver_snooze", "snoozed", nil, nil)
		}

		result := "delivered_zero"
		if wait > 0 {
			result = "delivered_and_snoozed"
		} else if len(deliveredSeq) > 0 {
			result = "delivered"
		}
		return s.finishDeliverStep(false, "", "DeliverCommit", "deliver_commit", result, deliveredSeq, planItems)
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

func (s *quietWakeTraceSession) setTrackingState(snap trackingStateSnap) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.tState = snap
}

func (s *quietWakeTraceSession) finishTrackingCommit(outcome string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.firstErr != nil {
		return s.firstErr
	}
	if err := s.resetTrackingStateLocked(); err != nil {
		return err
	}
	return s.emitLocked("TrackingCommit", nil, "tracking_commit", outcome, nil, nil)
}

// RunTrackingApply drives real TrackingService.Apply on the owning test goroutine.
func (s *quietWakeTraceSession) RunTrackingApply(op string, targets []string, expectedRevOK bool) {
	s.t.Helper()
	if err := s.runTrackingApplyErr(op, targets, expectedRevOK); err != nil {
		s.t.Fatalf("%v", err)
	}
}

// runTrackingApplyErr is safe to execute on peer goroutines: every mutex critical section uses defer Unlock()
// and every failure is returned as an error instead of calling t.Fatalf.
func (s *quietWakeTraceSession) runTrackingApplyErr(op string, targets []string, expectedRevOK bool) error {
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB, err := e.readLiveDBStateErr()
	if err != nil {
		return err
	}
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
				return fmt.Errorf("read due_at for %s: %w", ti, err)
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
				ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK)},
			)
		}
	case "apply_prune":
		changes.Prune = true
	default:
		return fmt.Errorf("unsupported tracking apply op %q", op)
	}

	s.setTrackingState(trackingStateSnap{
		phase:         "locking_items",
		op:            op,
		targets:       sortedTargets,
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
	})

	res, err := e.tracking.Apply(ctx, e.owner, changes)

	var outcome string
	switch {
	case errors.Is(err, ErrTrackingConflict):
		outcome = "conflict"
	case err != nil:
		return fmt.Errorf("TrackingService.Apply(%s) unexpected error: %w", op, err)
	case op == "apply_close_idle" && len(res.Items) == 0:
		outcome = "idle_blocked"
	default:
		outcome = "committed"
	}

	return s.finishTrackingCommit(outcome)
}

// RunTrackingDone drives real TrackingService.Done on the owning test goroutine.
func (s *quietWakeTraceSession) RunTrackingDone(ti string, expectedRevOK bool) {
	s.t.Helper()
	if err := s.runTrackingDoneErr(ti, expectedRevOK); err != nil {
		s.t.Fatalf("%v", err)
	}
}

// runTrackingDoneErr is safe to execute on peer goroutines: every mutex critical section uses defer Unlock()
// and every failure is returned as an error instead of calling t.Fatalf.
func (s *quietWakeTraceSession) runTrackingDoneErr(ti string, expectedRevOK bool) error {
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB, err := e.readLiveDBStateErr()
	if err != nil {
		return err
	}

	s.setTrackingState(trackingStateSnap{
		phase:         "locking_items",
		op:            "done_single",
		targets:       []string{ti},
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
	})

	_, err = e.tracking.Done(ctx, e.owner, TrackingVersion{
		ID:               e.itemID(ti),
		ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK),
	})

	outcome := "committed"
	if errors.Is(err, ErrTrackingConflict) {
		outcome = "conflict"
	} else if err != nil {
		return fmt.Errorf("TrackingService.Done(%s) unexpected error: %w", ti, err)
	}

	return s.finishTrackingCommit(outcome)
}

// waitForBlockedByPIDErr proves via live pg_stat_activity + pg_blocking_pids(blockedPID) that
// exact backend PID blockedPID is currently waiting on exact blockerPID on the expected SQL query.
// Returns early if either peer goroutine finishes unexpectedly so callers can release barriers cleanly.
func (s *quietWakeTraceSession) waitForBlockedByPIDErr(blockedActor, blockerActor, queryFrag string, blockedDone, blockerDone <-chan struct{}) error {
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-blockedDone:
			return fmt.Errorf("%s finished before blocking on %s query %q", blockedActor, blockerActor, queryFrag)
		case <-blockerDone:
			return fmt.Errorf("%s finished before blocking %s on query %q", blockerActor, blockedActor, queryFrag)
		default:
		}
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
			return fmt.Errorf("poll pg_blocking_pids(%s->%s, %s): %w", blockedActor, blockerActor, queryFrag, err)
		}
		if blocked {
			return nil
		}
		time.Sleep(10 * time.Millisecond)
	}
	return fmt.Errorf("timed out waiting for %s (pid=%d) blocked by %s (pid=%d) on query %q",
		blockedActor, s.env.tracer.ActorPID(blockedActor), blockerActor, s.env.tracer.ActorPID(blockerActor), queryFrag)
}
