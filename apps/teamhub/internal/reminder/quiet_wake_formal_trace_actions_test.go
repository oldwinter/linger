//go:build formal_trace

package reminder

import (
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
		SELECT m.id, w.id, coalesce(w.plan_item_ids, ARRAY[]::text[])
		FROM messages m
		JOIN room_events ev ON ev.room_id=m.room_id AND ev.resource_id=m.id AND ev.event_type='message.created'
		JOIN proactive_pending_wakes w ON w.message_id=m.id
		WHERE m.room_id=$1 AND m.message_kind='agent_runtime'
		ORDER BY ev.room_seq ASC`, e.roomID)
	if err != nil {
		s.t.Fatalf("query delivered batch messages: %v", err)
	}
	defer rows.Close()

	seq := []string{}
	planSet := map[string]bool{}
	for rows.Next() {
		var msgID, wakeID string
		var planIDs []string
		if err := rows.Scan(&msgID, &wakeID, &planIDs); err != nil {
			s.t.Fatalf("scan delivered batch row: %v", err)
		}
		if beforeMsgIDs[msgID] {
			continue
		}
		slot := e.wakeSymByID(wakeID)
		if slot != "" {
			e.wakeMsgIDs[slot] = msgID
			seq = append(seq, slot)
			if e.wakeKinds[slot] == "plan_both" || e.wakeKinds[slot] == "plan_legacy" {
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

func (s *quietWakeTraceSession) projectWakeLocks(locks wakeLocks) ([]string, bool, bool) {
	items := []string{}
	for _, realID := range locks.items.Ids {
		if sym := s.env.itemSym(realID); sym != "" {
			items = append(items, sym)
		}
	}
	rebuild := len(locks.items.RebuildOwners) > 0
	routine := slices.Contains(locks.routines, s.env.r1ID)
	return sortedUnique(items), rebuild, routine
}

func (s *quietWakeTraceSession) emitDeliverPassLocks(locks wakeLocks, preDB liveDBState, sqlEvents []tracedSQLEvent) {
	s.t.Helper()
	wantItems, wantRebuild, wantRoutine := s.projectWakeLocks(locks)
	needed := wantItems
	if wantRebuild {
		needed = []string{"t1", "t2"}
	}
	sawItemLockSQL := false
	sawRoutineLockSQL := false
	sawRoomLockSQL := false
	for _, ev := range sqlEvents {
		if ev.Actor != "D" {
			continue
		}
		if strings.Contains(ev.SQL, "LockDeliveryTrackingItems") {
			sawItemLockSQL = true
		}
		if strings.Contains(ev.SQL, "LockRoomReminder") {
			sawRoutineLockSQL = true
		}
		if strings.Contains(ev.SQL, "LockRoomPendingWakes") {
			sawRoomLockSQL = true
		}
	}

	if len(needed) > 0 {
		if !sawItemLockSQL {
			s.t.Fatalf("expected real LockDeliveryTrackingItems SQL when needed=%v", needed)
		}
		for _, ti := range needed {
			s.dState.checkedItems = sortedUnique(append(s.dState.checkedItems, ti))
			isOpen := (ti == "t1" && preDB.itemStateT1 == "open") || (ti == "t2" && preDB.itemStateT2 == "open")
			if isOpen {
				s.dState.openItems = sortedUnique(append(s.dState.openItems, ti))
				s.dState.heldLocks = sortedUnique(append(s.dState.heldLocks, "item_"+ti))
			}
			if len(s.dState.checkedItems) == len(needed) {
				s.dState.phase = "locks_ready"
			} else {
				s.dState.phase = "tx_begin"
			}
			s.emitWithDB("DeliverLockItem", preDB, map[string]any{"item": ti}, "deliver_lock", "locked", nil, nil)
		}
	}
	if wantRoutine {
		if !sawRoutineLockSQL {
			s.t.Fatalf("expected real LockRoomReminder SQL when wantRoutine=true")
		}
		s.dState.heldLocks = sortedUnique(append(s.dState.heldLocks, "exec_room", "routine_r1"))
		s.dState.phase = "locks_ready"
		s.emitWithDB("DeliverLockRoutine", preDB, nil, "deliver_lock", "locked", nil, nil)
	}
	if !sawRoomLockSQL {
		s.t.Fatalf("expected real LockRoomPendingWakes SQL inside deliverBatch")
	}
	s.dState.heldLocks = sortedUnique(append(s.dState.heldLocks, "room_wake_adv"))
	s.dState.phase = "room_locked"
	s.emitWithDB("DeliverLockRoom", preDB, nil, "deliver_lock", "locked", nil, nil)
}

// RunDeliver drives real GetPendingWakeRoom + deliverBatch loop + suspendUnavailableWake (exact deliverWake path).
// Optional betweenPasses callback fires after errDeliveryLocksChanged (before the next deliverBatch pass).
func (s *quietWakeTraceSession) RunDeliver(slot string, betweenPasses func(retry int)) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "D")
	e := s.env
	args, ok := e.wakeJobs[slot]
	if !ok || args.WakeID == "" {
		s.t.Fatalf("RunDeliver: slot %s has no enqueued wake", slot)
	}

	e.tracer.DrainEvents()
	wake, err := store.New(e.mainPool).GetPendingWakeRoom(ctx, args.WakeID)
	if errors.Is(err, pgx.ErrNoRows) && args.RoutineRunID != "" {
		db := e.readLiveDBState()
		runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
		if runRunning && db.routineState != "deleted" {
			s.dState = deliverStateSnap{
				phase:           "suspending_unavail",
				target:          slot,
				targetIsRoutine: true,
				wantItems:       []string{},
				checkedItems:    []string{},
				openItems:       []string{},
				heldLocks:       []string{},
			}
			s.emit("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "started", nil, nil)
			if err := suspendUnavailableWake(ctx, e.mainPool, args, e.now); err != nil {
				s.t.Fatalf("suspendUnavailableWake: %v", err)
			}
			s.resetDeliverState()
			s.emit("DeliverSuspendUnavailable", nil, "deliver_suspend_unavail", "suspended_unavail", nil, nil)
			return
		}
		if err := suspendUnavailableWake(ctx, e.mainPool, args, e.now); err != nil {
			s.t.Fatalf("suspendUnavailableWake noop: %v", err)
		}
		s.emit("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "noop_unavailable", nil, nil)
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

	s.dState = deliverStateSnap{
		phase:           "tx_begin",
		target:          slot,
		targetIsRoutine: args.RoutineRunID != "",
		wantItems:       []string{},
		checkedItems:    []string{},
		openItems:       []string{},
		heldLocks:       []string{},
	}
	s.emit("DeliverStart", map[string]any{"wake": slot}, "deliver_start", "started", nil, nil)

	var locks wakeLocks
	for {
		beforeMsgs := s.existingDeliveredMessageIDs()
		passLocks := wakeLocks{
			items: store.LockDeliveryTrackingItemsParams{
				Ids:           slices.Clone(locks.items.Ids),
				RebuildOwners: slices.Clone(locks.items.RebuildOwners),
			},
			routines: slices.Clone(locks.routines),
		}
		prePassDB := e.readLiveDBState()
		e.tracer.DrainEvents()
		wait, batchErr := deliverBatch(ctx, e.mainPool, wake.RoomID, args.WakeID, e.now, Window, &locks)
		sqlEvents := e.tracer.DrainEvents()

		s.emitDeliverPassLocks(passLocks, prePassDB, sqlEvents)

		if errors.Is(batchErr, errWakeUnavailable) {
			db := e.readLiveDBState()
			runRunning := (slot == "w1" && db.wakeRunStateW1 == "running") || (slot == "w2" && db.wakeRunStateW2 == "running")
			if args.RoutineRunID != "" && runRunning && db.routineState != "deleted" {
				s.dState = deliverStateSnap{
					phase:           "suspending_unavail",
					target:          slot,
					targetIsRoutine: true,
					wantItems:       []string{},
					checkedItems:    []string{},
					openItems:       []string{},
					heldLocks:       []string{},
				}
				s.emit("DeliverRecheckUnavailable", nil, "deliver_unavailable", "unavailable", nil, nil)
				if err := suspendUnavailableWake(ctx, e.mainPool, args, e.now); err != nil {
					s.t.Fatalf("suspendUnavailableWake after recheck: %v", err)
				}
				s.resetDeliverState()
				s.emit("DeliverSuspendUnavailable", nil, "deliver_suspend_unavail", "suspended_unavail", nil, nil)
				return
			}
			s.resetDeliverState()
			s.emit("DeliverRecheckUnavailable", nil, "deliver_unavailable", "unavailable", nil, nil)
			return
		}
		if errors.Is(batchErr, errDeliveryLocksChanged) {
			nextWantItems, nextWantRebuild, nextWantRoutine := s.projectWakeLocks(locks)
			s.dState.phase = "tx_begin"
			s.dState.wantItems = nextWantItems
			s.dState.wantRebuild = nextWantRebuild
			s.dState.wantRoutine = nextWantRoutine
			s.dState.checkedItems = []string{}
			s.dState.openItems = []string{}
			s.dState.heldLocks = []string{}
			s.dState.retries++
			s.emit("DeliverRecheckLocksChanged", nil, "deliver_locks_changed", "locks_changed", nil, nil)
			if betweenPasses != nil {
				betweenPasses(s.dState.retries)
			}
			continue
		}
		if batchErr != nil {
			s.t.Fatalf("deliverBatch unexpected error: %v", batchErr)
		}

		sawCommit := false
		for _, ev := range sqlEvents {
			if ev.Actor == "D" && strings.EqualFold(strings.TrimSpace(ev.SQL), "commit") {
				sawCommit = true
			}
		}
		if !sawCommit && wait > 0 {
			s.resetDeliverState()
			s.emit("DeliverRecheckSnooze", nil, "deliver_snooze", "snoozed", nil, nil)
			return
		}

		deliveredSeq, planItems := s.snapshotDeliveredBatch(beforeMsgs)
		result := "delivered_zero"
		if wait > 0 {
			result = "delivered_and_snoozed"
		} else if len(deliveredSeq) > 0 {
			result = "delivered"
		}
		s.resetDeliverState()
		s.emit("DeliverCommit", nil, "deliver_commit", result, deliveredSeq, planItems)
		return
	}
}

func (s *quietWakeTraceSession) emitTrackingSQLSteps(op string, targets []string, expectedRevOK bool, preDB liveDBState, sqlEvents []tracedSQLEvent) {
	s.t.Helper()
	sortedTargets := sortedUnique(targets)
	for _, ti := range sortedTargets {
		s.tState.checkedItems = sortedUnique(append(s.tState.checkedItems, ti))
		exists := (ti == "t1" && preDB.itemStateT1 != "deleted") || (ti == "t2" && preDB.itemStateT2 != "deleted")
		if exists {
			s.tState.heldLocks = sortedUnique(append(s.tState.heldLocks, "item_"+ti))
		}
		if len(s.tState.checkedItems) == len(sortedTargets) {
			s.tState.phase = "items_locked"
		} else {
			s.tState.phase = "locking_items"
		}
		s.emitWithDB("TrackingLockItem", preDB, map[string]any{"item": ti}, "tracking_lock", "locked", nil, nil)
	}

	allOpen := true
	for _, ti := range sortedTargets {
		if (ti == "t1" && preDB.itemStateT1 != "open") || (ti == "t2" && preDB.itemStateT2 != "open") {
			allOpen = false
		}
	}
	needsRoutine := preDB.routineState != "deleted" && slices.Contains(sortedTargets, "t1") &&
		((op == "apply_update_done" && expectedRevOK && allOpen) ||
			(op == "apply_close_idle" && preDB.itemStateT1 == "open") ||
			(op == "apply_delete") ||
			(op == "apply_prune" && preDB.itemStateT1 == "done") ||
			(op == "done_single" && expectedRevOK && preDB.itemStateT1 != "deleted"))
	if needsRoutine {
		sawRoutineSQL := false
		for _, ev := range sqlEvents {
			if ev.Actor == "T" && (strings.Contains(ev.SQL, "LockTrackingItemRoomRemindersForDelete") || strings.Contains(ev.SQL, "FOR UPDATE OF r")) {
				sawRoutineSQL = true
			}
		}
		if !sawRoutineSQL {
			s.t.Fatalf("expected real routine lock SQL for op=%s targets=%v", op, sortedTargets)
		}
		s.tState.heldLocks = sortedUnique(append(s.tState.heldLocks, "routine_r1"))
		s.tState.phase = "routine_locked"
		s.emitWithDB("TrackingLockRoutine", preDB, nil, "tracking_lock", "locked", nil, nil)
	}

	stopsRoutine := needsRoutine && (op != "apply_close_idle" || preDB.routineState == "suspended")
	hasPendingRoutineWake := (preDB.wakeStateW1 == "pending" && (preDB.wakeKindW1 == "routine_t1" || preDB.wakeKindW1 == "routine_legacy")) ||
		(preDB.wakeStateW2 == "pending" && (preDB.wakeKindW2 == "routine_t1" || preDB.wakeKindW2 == "routine_legacy"))
	if stopsRoutine && hasPendingRoutineWake {
		sawRoomSQL := false
		for _, ev := range sqlEvents {
			if ev.Actor == "T" && strings.Contains(ev.SQL, "LockRoomPendingWakes") {
				sawRoomSQL = true
			}
		}
		if !sawRoomSQL {
			s.t.Fatalf("expected real LockRoomPendingWakes SQL in cancelRoutineWakesTx for op=%s", op)
		}
		s.tState.heldLocks = sortedUnique(append(s.tState.heldLocks, "room_wake_adv"))
		s.tState.phase = "room_locked"
		s.emitWithDB("TrackingLockRoom", preDB, nil, "tracking_lock", "locked", nil, nil)
	}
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

// RunTrackingApply drives real TrackingService.Apply and projects live SQL lock & commit outcomes.
func (s *quietWakeTraceSession) RunTrackingApply(op string, targets []string, expectedRevOK bool) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB := e.readLiveDBState()

	effectiveTargets := sortedUnique(targets)
	if op == "apply_prune" {
		effectiveTargets = []string{}
		if preDB.itemStateT1 == "done" {
			effectiveTargets = append(effectiveTargets, "t1")
		}
		if preDB.itemStateT2 == "done" {
			effectiveTargets = append(effectiveTargets, "t2")
		}
		if len(effectiveTargets) > 0 {
			if _, err := e.obsPool.Exec(s.t.Context(),
				`UPDATE memory_index.tracking_items SET updated_at=now()-interval '4 months' WHERE tenant_id=$1 AND status='done'`,
				e.tenantID); err != nil {
				s.t.Fatalf("age done items for prune: %v", err)
			}
		}
	}

	phase := "locking_items"
	if len(effectiveTargets) == 0 {
		phase = "items_locked"
	}
	s.tState = trackingStateSnap{
		phase:         phase,
		op:            op,
		targets:       effectiveTargets,
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
		heldLocks:     []string{"owner_adv"},
	}
	argTargets := sortedUnique(targets)
	if op == "apply_prune" {
		argTargets = []string{}
	}
	s.emit("TrackingStartApply", map[string]any{
		"op":            op,
		"targets":       argTargets,
		"expectedRevOK": expectedRevOK,
	}, "tracking_start", "started", nil, nil)

	var changes TrackingChanges
	switch op {
	case "apply_update_open":
		for _, ti := range effectiveTargets {
			f := e.humanFields
			f.Content = fmt.Sprintf("Updated %s rev %d", ti, s.expectedRevFor(preDB, ti, true))
			changes.Update = append(changes.Update, TrackingUpdate{
				TrackingFields:  f,
				TrackingVersion: TrackingVersion{ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK)},
				Status:          "open",
			})
		}
	case "apply_update_done":
		for _, ti := range effectiveTargets {
			changes.Update = append(changes.Update, TrackingUpdate{
				TrackingFields:  e.humanFields,
				TrackingVersion: TrackingVersion{ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK)},
				Status:          "done",
			})
		}
	case "apply_close_idle":
		for _, ti := range effectiveTargets {
			changes.CloseIfIdle = append(changes.CloseIfIdle, TrackingVersion{
				ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, true),
			})
		}
	case "apply_delete":
		for _, ti := range effectiveTargets {
			changes.Delete = append(changes.Delete, TrackingVersion{
				ID: e.itemID(ti), ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK),
			})
		}
	case "apply_prune":
		changes.Prune = true
	default:
		s.t.Fatalf("unsupported tracking apply op %q", op)
	}

	e.tracer.DrainEvents()
	res, err := e.tracking.Apply(ctx, e.owner, changes)
	sqlEvents := e.tracer.DrainEvents()

	s.emitTrackingSQLSteps(op, effectiveTargets, expectedRevOK, preDB, sqlEvents)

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
	s.resetTrackingState()
	s.emit("TrackingCommit", nil, "tracking_commit", outcome, nil, nil)
}

// RunTrackingDone drives real TrackingService.Done (without OwnerAdvLock).
func (s *quietWakeTraceSession) RunTrackingDone(ti string, expectedRevOK bool) {
	s.t.Helper()
	ctx := withTraceActor(s.t.Context(), "T")
	e := s.env
	preDB := e.readLiveDBState()

	s.tState = trackingStateSnap{
		phase:         "locking_items",
		op:            "done_single",
		targets:       []string{ti},
		checkedItems:  []string{},
		expectedRevOK: expectedRevOK,
		heldLocks:     []string{},
	}
	s.emit("TrackingStartDone", map[string]any{
		"item":          ti,
		"expectedRevOK": expectedRevOK,
	}, "tracking_start", "started", nil, nil)

	e.tracer.DrainEvents()
	_, err := e.tracking.Done(ctx, e.owner, TrackingVersion{
		ID:               e.itemID(ti),
		ExpectedRevision: s.expectedRevFor(preDB, ti, expectedRevOK),
	})
	sqlEvents := e.tracer.DrainEvents()

	s.emitTrackingSQLSteps("done_single", []string{ti}, expectedRevOK, preDB, sqlEvents)

	outcome := "committed"
	if errors.Is(err, ErrTrackingConflict) {
		outcome = "conflict"
	} else if err != nil {
		s.t.Fatalf("TrackingService.Done(%s) unexpected error: %v", ti, err)
	}
	s.resetTrackingState()
	s.emit("TrackingCommit", nil, "tracking_commit", outcome, nil, nil)
}

func (s *quietWakeTraceSession) waitForBlockedQuery(queryFrag string) {
	s.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		var blocked bool
		err := s.env.obsPool.QueryRow(s.t.Context(), `
			SELECT EXISTS(
				SELECT 1 FROM pg_stat_activity
				WHERE datname=current_database()
				  AND pid <> pg_backend_pid()
				  AND cardinality(pg_blocking_pids(pid)) > 0
				  AND query LIKE $1
			)`, "%"+queryFrag+"%").Scan(&blocked)
		if err != nil {
			s.t.Fatalf("poll pg_blocking_pids(%s): %v", queryFrag, err)
		}
		if blocked {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	s.t.Fatalf("timed out waiting for blocked PostgreSQL query matching %q", queryFrag)
}
