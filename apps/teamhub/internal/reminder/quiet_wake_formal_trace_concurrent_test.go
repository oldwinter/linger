//go:build formal_trace

package reminder

import (
	"errors"
	"fmt"
	"sync"
	"time"
)

func closeGateOnce(ch chan struct{}) func() {
	var once sync.Once
	return func() {
		once.Do(func() { close(ch) })
	}
}

func waitHookReached(hook *sqlPauseHook, peerDone <-chan struct{}, desc string) error {
	select {
	case <-hook.reached:
		return nil
	case <-peerDone:
		return fmt.Errorf("peer goroutine exited before reaching %s", desc)
	case <-time.After(15 * time.Second):
		return fmt.Errorf("timed out waiting for %s", desc)
	}
}

func (s *quietWakeTraceSession) failOnConcurrentErrors(errs ...error) {
	s.t.Helper()
	all := make([]error, 0, len(errs)+1)
	seen := make(map[string]struct{}, len(errs)+1)
	add := func(err error) {
		if err == nil {
			return
		}
		msg := err.Error()
		if _, ok := seen[msg]; ok {
			return
		}
		seen[msg] = struct{}{}
		all = append(all, err)
	}
	for _, err := range errs {
		add(err)
	}
	add(s.sessionErr())
	if len(all) > 0 {
		s.t.Fatalf("%v", errors.Join(all...))
	}
}

// RunConcurrentApplyBlocksDeliverExact runs real concurrent Apply({t1,t2}->done) vs RunDeliver(w1).
// Every trace step emits strictly inside live pgx.QueryTracer callbacks reading live pg_locks + xmax,
// NEVER ahead of a blocked PostgreSQL query. All peer errors propagate back to the test goroutine.
func (s *quietWakeTraceSession) RunConcurrentApplyBlocksDeliverExact(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()
	defer e.tracer.ClearHooks()

	pauseTAfterItems := e.tracer.AddPauseAfter("T", "ORDER BY id FOR NO KEY UPDATE")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "LockTrackingItemRoomRemindersForDelete")
	releaseItems := closeGateOnce(pauseTAfterItems.release)
	releaseRoutine := closeGateOnce(pauseTAfterRoutine.release)
	tCommitLogged := make(chan struct{})
	releaseTCommit := closeGateOnce(tCommitLogged)

	defer releaseItems()
	defer releaseRoutine()
	defer releaseTCommit()
	defer s.setDBeforeEmit(nil)

	applyDone := make(chan struct{})
	var applyErr error
	go func() {
		defer close(applyDone)
		applyErr = s.runTrackingApplyErr("apply_update_done", []string{"t1", "t2"}, true)
	}()

	var waitErr, delivErr error
	var delivDone chan struct{}
	if waitErr = waitHookReached(pauseTAfterItems, applyDone, "Apply FOR NO KEY UPDATE"); waitErr == nil {
		// Gate D's Pass 2 LockDeliveryTrackingItems emission until T's commit step is logged after T commits.
		s.setDBeforeEmit(tCommitLogged)

		delivDone = make(chan struct{})
		go func() {
			defer close(delivDone)
			delivErr = s.runDeliverErr(slot, nil)
		}()

		// Prove via live pg_blocking_pids(dPID) that D's Pass 2 is genuinely blocked by T's backend PID
		// (by this point D's Pass 1 DeliverLockRoom and DeliverRecheckLocksChanged already fired live!).
		waitErr = s.waitForBlockedByPIDErr("D", "T", "LockDeliveryTrackingItems", delivDone, applyDone)
	}
	releaseItems()
	if waitErr == nil {
		waitErr = waitHookReached(pauseTAfterRoutine, applyDone, "Apply routine lock")
	}
	releaseRoutine()
	<-applyDone
	releaseTCommit()
	if delivDone != nil {
		<-delivDone
	}

	s.failOnConcurrentErrors(applyErr, delivErr, waitErr)
}

// RunConcurrentDoneBlocksRoutineDeliver executes real concurrent TrackingService.Done(t1) vs RunDeliver(routine_t1)
// with live pg_locks + pg_blocking_pids verification and zero pre-emission.
func (s *quietWakeTraceSession) RunConcurrentDoneBlocksRoutineDeliver(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()
	defer e.tracer.ClearHooks()

	pauseTAfterItem := e.tracer.AddPauseAfter("T", "CompleteTrackingItem")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "LockTrackingItemRoomRemindersForDelete")
	pauseTAfterRoom := e.tracer.AddPauseAfter("T", "LockRoomPendingWakes")
	releaseItem := closeGateOnce(pauseTAfterItem.release)
	releaseRoutine := closeGateOnce(pauseTAfterRoutine.release)
	releaseRoom := closeGateOnce(pauseTAfterRoom.release)
	tCommitLogged := make(chan struct{})
	releaseTCommit := closeGateOnce(tCommitLogged)

	defer releaseItem()
	defer releaseRoutine()
	defer releaseRoom()
	defer releaseTCommit()
	defer s.setDBeforeEmit(nil)

	doneFinished := make(chan struct{})
	var doneErr error
	go func() {
		defer close(doneFinished)
		doneErr = s.runTrackingDoneErr("t1", true)
	}()

	var waitErr, delivErr error
	var delivDone chan struct{}
	if waitErr = waitHookReached(pauseTAfterItem, doneFinished, "Done CompleteTrackingItem"); waitErr == nil {
		releaseItem()
		waitErr = waitHookReached(pauseTAfterRoutine, doneFinished, "Done routine lock")
	}
	if waitErr == nil {
		// Gate D's Pass 2 LockDeliveryTrackingItems emission until T logs TrackingCommit.
		s.setDBeforeEmit(tCommitLogged)

		delivDone = make(chan struct{})
		go func() {
			defer close(delivDone)
			delivErr = s.runDeliverErr(slot, nil)
		}()

		// Prove D Pass 1 already completed and Pass 2 is now live-blocked by T on LockDeliveryTrackingItems.
		waitErr = s.waitForBlockedByPIDErr("D", "T", "LockDeliveryTrackingItems", delivDone, doneFinished)
	}
	releaseItem()
	releaseRoutine()
	if waitErr == nil {
		waitErr = waitHookReached(pauseTAfterRoom, doneFinished, "Done LockRoomPendingWakes")
	}
	releaseRoom()
	<-doneFinished
	releaseTCommit()
	if delivDone != nil {
		<-delivDone
	}

	s.failOnConcurrentErrors(doneErr, delivErr, waitErr)
}

// RunConcurrentDeliverShareBlocksApply proves FOR SHARE held by Deliver blocks Apply's FOR NO KEY UPDATE cleanly.
func (s *quietWakeTraceSession) RunConcurrentDeliverShareBlocksApply(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()
	defer e.tracer.ClearHooks()

	pauseDAfterShare := e.tracer.AddPauseAfter("D", "LockDeliveryTrackingItems")
	releaseShare := closeGateOnce(pauseDAfterShare.release)
	dCommitLogged := make(chan struct{})
	releaseDCommit := closeGateOnce(dCommitLogged)

	defer releaseShare()
	defer releaseDCommit()
	defer s.setTBeforeEmit(nil)

	delivDone := make(chan struct{})
	var delivErr error
	go func() {
		defer close(delivDone)
		delivErr = s.runDeliverErr(slot, nil)
	}()

	var waitErr, applyErr error
	var applyDone chan struct{}
	if waitErr = waitHookReached(pauseDAfterShare, delivDone, "Deliver Pass 2 LockDeliveryTrackingItems"); waitErr == nil {
		// Gate T's post-unblock TrackingLockItems emission until D logs DeliverCommit.
		s.setTBeforeEmit(dCommitLogged)

		applyDone = make(chan struct{})
		go func() {
			defer close(applyDone)
			applyErr = s.runTrackingApplyErr("apply_update_done", []string{"t1", "t2"}, true)
		}()

		// Prove T acquired owner_adv (TrackingStartApply already fired live) and is now live-blocked by D on FOR NO KEY UPDATE.
		waitErr = s.waitForBlockedByPIDErr("T", "D", "FOR NO KEY UPDATE", applyDone, delivDone)
	}
	releaseShare()
	<-delivDone
	releaseDCommit()
	if applyDone != nil {
		<-applyDone
	}

	s.failOnConcurrentErrors(delivErr, applyErr, waitErr)
}

// RunConcurrentCloseIdleBlocksSuspendUnavailable proves CloseIfIdle holding routine_r1 blocks
// suspendUnavailableWake cleanly on LockRoomReminder without deadlocking.
func (s *quietWakeTraceSession) RunConcurrentCloseIdleBlocksSuspendUnavailable(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()
	defer e.tracer.ClearHooks()

	pauseTAfterItem := e.tracer.AddPauseAfter("T", "ORDER BY id FOR NO KEY UPDATE")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "FOR UPDATE OF r")
	releaseItem := closeGateOnce(pauseTAfterItem.release)
	releaseRoutine := closeGateOnce(pauseTAfterRoutine.release)
	tCommitLogged := make(chan struct{})
	releaseTCommit := closeGateOnce(tCommitLogged)

	defer releaseItem()
	defer releaseRoutine()
	defer releaseTCommit()
	defer s.setDBeforeEmit(nil)

	applyDone := make(chan struct{})
	var applyErr error
	var delivDone chan struct{}
	go func() {
		defer close(applyDone)
		applyErr = s.runTrackingApplyErr("apply_close_idle", []string{"t1"}, true)
	}()
	defer func() {
		releaseItem()
		releaseRoutine()
		<-applyDone
		releaseTCommit()
		if delivDone != nil {
			<-delivDone
		}
	}()

	var waitErr, roomStateErr, delivErr error
	if waitErr = waitHookReached(pauseTAfterItem, applyDone, "CloseIfIdle item lock"); waitErr == nil {
		releaseItem()
		waitErr = waitHookReached(pauseTAfterRoutine, applyDone, "CloseIfIdle routine lock")
	}
	if waitErr == nil {
		// Archive room while T holds routine_r1, then start Deliver -> suspendUnavailableWake blocks on LockRoomReminder.
		roomStateErr = s.roomStateChangeErr("archived", false)
	}
	if waitErr == nil && roomStateErr == nil {
		s.setDBeforeEmit(tCommitLogged)

		delivDone = make(chan struct{})
		go func() {
			defer close(delivDone)
			delivErr = s.runDeliverErr(slot, nil)
		}()

		waitErr = s.waitForBlockedByPIDErr("D", "T", "LockRoomReminder", delivDone, applyDone)
	}
	releaseItem()
	releaseRoutine()
	<-applyDone
	releaseTCommit()
	if delivDone != nil {
		<-delivDone
	}

	s.failOnConcurrentErrors(roomStateErr, applyErr, delivErr, waitErr)
}

// RunConcurrentDoubleDeliverAtMostOnce launches two concurrent top-level Deliver goroutines on the same wake
// and proves LockRoomPendingWakes delivers strictly once in PostgreSQL.
func (s *quietWakeTraceSession) RunConcurrentDoubleDeliverAtMostOnce(slot string) {
	s.t.Helper()
	e := s.env
	wakeID := e.getWakeID(slot)
	now := e.getNow()
	beforeMsgs, err := s.existingDeliveredMessageIDsErr()
	if err != nil {
		s.t.Fatalf("%v", err)
	}

	var wg sync.WaitGroup
	errs := make([]error, 2)
	for idx := range 2 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, err := Deliver(s.t.Context(), e.mainPool, wakeID, now, Window)
			errs[i] = err
		}(idx)
	}
	wg.Wait()
	var deliverErrs []error
	for i, err := range errs {
		if err != nil {
			deliverErrs = append(deliverErrs, fmt.Errorf("concurrent Deliver[%d] failed: %w", i, err))
		}
	}
	if len(deliverErrs) > 0 {
		s.t.Fatalf("%v", errors.Join(deliverErrs...))
	}

	deliveredSeq, _, err := s.snapshotDeliveredBatchErr(beforeMsgs)
	if err != nil {
		s.t.Fatalf("%v", err)
	}
	if len(deliveredSeq) != 1 || deliveredSeq[0] != slot {
		s.t.Fatalf("concurrent double Deliver violated at-most-once: delivered=%v", deliveredSeq)
	}
	var msgCount int
	if err := e.obsPool.QueryRow(s.t.Context(),
		`SELECT count(*) FROM messages WHERE room_id=$1 AND message_kind='agent_runtime'`, e.roomID).Scan(&msgCount); err != nil {
		s.t.Fatalf("count room runtime messages: %v", err)
	}
	if msgCount != 1 {
		s.t.Fatalf("expected 1 agent_runtime message after concurrent Deliver, got %d", msgCount)
	}
}
