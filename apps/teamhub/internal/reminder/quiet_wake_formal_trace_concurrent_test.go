//go:build formal_trace

package reminder

import (
	"sync"
	"time"
)

// RunConcurrentApplyBlocksDeliverExact runs real concurrent Apply({t1,t2}->done) vs RunDeliver(w1).
// Every trace step emits strictly inside live pgx.QueryTracer callbacks reading live pg_locks + xmax,
// NEVER ahead of a blocked PostgreSQL query.
func (s *quietWakeTraceSession) RunConcurrentApplyBlocksDeliverExact(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()

	pauseTAfterItems := e.tracer.AddPauseAfter("T", "ORDER BY id FOR NO KEY UPDATE")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "LockTrackingItemRoomRemindersForDelete")

	applyDone := make(chan struct{})
	go func() {
		defer close(applyDone)
		s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true)
	}()

	select {
	case <-pauseTAfterItems.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Apply FOR NO KEY UPDATE")
	}

	// Gate D's Pass 2 LockDeliveryTrackingItems emission until T's commit step is logged after T commits.
	tCommitLogged := make(chan struct{})
	s.mu.Lock()
	s.dBeforeEmit = tCommitLogged
	s.mu.Unlock()

	delivDone := make(chan struct{})
	go func() {
		defer close(delivDone)
		s.RunDeliver(slot, nil)
	}()

	// Prove via live pg_blocking_pids(dPID) that D's Pass 2 is genuinely blocked by T's backend PID
	// (by this point D's Pass 1 DeliverLockRoom and DeliverRecheckLocksChanged already fired live!).
	s.waitForBlockedByPID("D", "T", "LockDeliveryTrackingItems")

	// Advance T to RoutineLock while still uncommitted, then release T to commit.
	close(pauseTAfterItems.release)
	select {
	case <-pauseTAfterRoutine.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Apply routine lock")
	}

	close(pauseTAfterRoutine.release)
	<-applyDone
	close(tCommitLogged)

	<-delivDone
	s.mu.Lock()
	s.dBeforeEmit = nil
	s.mu.Unlock()
	e.tracer.ClearHooks()
}

// RunConcurrentDoneBlocksRoutineDeliver executes real concurrent TrackingService.Done(t1) vs RunDeliver(routine_t1)
// with live pg_locks + pg_blocking_pids verification and zero pre-emission.
func (s *quietWakeTraceSession) RunConcurrentDoneBlocksRoutineDeliver(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()

	pauseTAfterItem := e.tracer.AddPauseAfter("T", "CompleteTrackingItem")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "LockTrackingItemRoomRemindersForDelete")
	pauseTAfterRoom := e.tracer.AddPauseAfter("T", "LockRoomPendingWakes")

	doneFinished := make(chan struct{})
	go func() {
		defer close(doneFinished)
		s.RunTrackingDone("t1", true)
	}()

	select {
	case <-pauseTAfterItem.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Done CompleteTrackingItem")
	}
	close(pauseTAfterItem.release)

	select {
	case <-pauseTAfterRoutine.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Done routine lock")
	}

	// Gate D's Pass 2 LockDeliveryTrackingItems emission until T logs TrackingCommit.
	tCommitLogged := make(chan struct{})
	s.mu.Lock()
	s.dBeforeEmit = tCommitLogged
	s.mu.Unlock()

	delivDone := make(chan struct{})
	go func() {
		defer close(delivDone)
		s.RunDeliver(slot, nil)
	}()

	// Prove D Pass 1 already completed and Pass 2 is now live-blocked by T on LockDeliveryTrackingItems.
	s.waitForBlockedByPID("D", "T", "LockDeliveryTrackingItems")

	// Advance Done to LockRoomPendingWakes, then commit; D Pass 2 unblocks in PostgreSQL only after Done commits.
	close(pauseTAfterRoutine.release)
	select {
	case <-pauseTAfterRoom.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Done LockRoomPendingWakes")
	}

	close(pauseTAfterRoom.release)
	<-doneFinished
	close(tCommitLogged)

	<-delivDone
	s.mu.Lock()
	s.dBeforeEmit = nil
	s.mu.Unlock()
	e.tracer.ClearHooks()
}

// RunConcurrentDeliverShareBlocksApply proves FOR SHARE held by Deliver blocks Apply's FOR NO KEY UPDATE cleanly.
func (s *quietWakeTraceSession) RunConcurrentDeliverShareBlocksApply(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()

	pauseDAfterShare := e.tracer.AddPauseAfter("D", "LockDeliveryTrackingItems")

	delivDone := make(chan struct{})
	go func() {
		defer close(delivDone)
		s.RunDeliver(slot, nil)
	}()

	select {
	case <-pauseDAfterShare.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for Deliver Pass 2 LockDeliveryTrackingItems")
	}

	// Gate T's post-unblock TrackingLockItem emission until D logs DeliverCommit.
	dCommitLogged := make(chan struct{})
	s.mu.Lock()
	s.tBeforeEmit = dCommitLogged
	s.mu.Unlock()

	applyDone := make(chan struct{})
	go func() {
		defer close(applyDone)
		s.RunTrackingApply("apply_update_done", []string{"t1", "t2"}, true)
	}()

	// Prove T acquired owner_adv (TrackingStartApply already fired live) and is now live-blocked by D on FOR NO KEY UPDATE.
	s.waitForBlockedByPID("T", "D", "FOR NO KEY UPDATE")

	// Release D to lock room and commit; T unblocks in PostgreSQL only after D commits.
	close(pauseDAfterShare.release)
	<-delivDone
	close(dCommitLogged)

	<-applyDone
	s.mu.Lock()
	s.tBeforeEmit = nil
	s.mu.Unlock()
	e.tracer.ClearHooks()
}

// RunConcurrentCloseIdleBlocksSuspendUnavailable proves CloseIfIdle holding routine_r1 blocks
// suspendUnavailableWake cleanly on LockRoomReminder without deadlocking.
func (s *quietWakeTraceSession) RunConcurrentCloseIdleBlocksSuspendUnavailable(slot string) {
	s.t.Helper()
	e := s.env
	e.tracer.ClearHooks()

	pauseTAfterItem := e.tracer.AddPauseAfter("T", "ORDER BY id FOR NO KEY UPDATE")
	pauseTAfterRoutine := e.tracer.AddPauseAfter("T", "FOR UPDATE OF r")

	applyDone := make(chan struct{})
	go func() {
		defer close(applyDone)
		s.RunTrackingApply("apply_close_idle", []string{"t1"}, true)
	}()

	select {
	case <-pauseTAfterItem.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for CloseIfIdle item lock")
	}
	close(pauseTAfterItem.release)

	select {
	case <-pauseTAfterRoutine.reached:
	case <-time.After(15 * time.Second):
		s.t.Fatal("timed out waiting for CloseIfIdle routine lock")
	}

	// Archive room while T holds routine_r1, then start Deliver -> suspendUnavailableWake blocks on LockRoomReminder.
	s.RoomStateChange("archived", false)

	tCommitLogged := make(chan struct{})
	s.mu.Lock()
	s.dBeforeEmit = tCommitLogged
	s.mu.Unlock()

	delivDone := make(chan struct{})
	go func() {
		defer close(delivDone)
		s.RunDeliver(slot, nil)
	}()

	s.waitForBlockedByPID("D", "T", "LockRoomReminder")

	// Release CloseIfIdle: blocked by enabled r1 -> idle_blocked, commits, unblocking suspendUnavailableWake.
	close(pauseTAfterRoutine.release)
	<-applyDone
	close(tCommitLogged)

	<-delivDone
	s.mu.Lock()
	s.dBeforeEmit = nil
	s.mu.Unlock()
	e.tracer.ClearHooks()
}

// RunConcurrentDoubleDeliverAtMostOnce launches two concurrent top-level Deliver goroutines on the same wake
// and proves LockRoomPendingWakes delivers strictly once in PostgreSQL.
func (s *quietWakeTraceSession) RunConcurrentDoubleDeliverAtMostOnce(slot string) {
	s.t.Helper()
	e := s.env
	wakeID := e.getWakeID(slot)
	now := e.getNow()
	beforeMsgs := s.existingDeliveredMessageIDs()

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
	for i, err := range errs {
		if err != nil {
			s.t.Fatalf("concurrent Deliver[%d] failed: %v", i, err)
		}
	}

	deliveredSeq, _ := s.snapshotDeliveredBatch(beforeMsgs)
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
