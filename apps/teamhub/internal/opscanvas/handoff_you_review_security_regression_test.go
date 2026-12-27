package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestYouReviewSendBackDeterministicMessageIDsDoNotCollideWithEachOtherOrApprove(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	scope := Scope{
		AccountID:    "acc_owner",
		TenantID:     "ten_yr_idem",
		HumanActorID: "hum_owner",
	}

	backend := newMemWakeBackend()
	backend.activeAgents["act_writer"] = true
	backend.activeAgents["act_reviewer"] = true
	backend.rooms["room_writer"] = &memWakeRoom{
		meta: wakeRoomMeta{Found: true, MembershipRoomID: "room_writer", DirectAgentID: "act_writer"},
		members: map[string]bool{
			"hum_owner":  true,
			"act_writer": true,
		},
	}
	backend.rooms["room_team"] = &memWakeRoom{
		meta: wakeRoomMeta{Found: true, MembershipRoomID: "room_team", DirectAgentID: "act_reviewer"},
		members: map[string]bool{
			"hum_owner":    true,
			"act_reviewer": true,
		},
	}
	backend.tasks["wi_draft"] = &memWakeTask{
		meta: wakeTaskMeta{
			Found:          true,
			Number:         42,
			Title:          "Weekly Brief",
			State:          "in_progress",
			CreatedByActor: "hum_owner",
			AgentActorID:   "act_writer",
		},
		roomLinks: []struct {
			roomID   string
			linkType string
		}{
			{roomID: "room_writer", linkType: "work"},
		},
	}

	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})

	reader := newFakeReader()
	reader.setRaw(scope.TenantID, RawState{
		Rooms: []RoomRecord{
			{ID: "room_writer", Name: "Writer Room", DirectAgentActorID: "act_writer", UpdatedAt: now},
			{ID: "room_team", Name: "Team Room", DirectAgentActorID: "act_reviewer", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "act_writer", DisplayName: "Writer", UpdatedAt: now},
			{ActorID: "act_reviewer", DisplayName: "Reviewer", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "wi_draft", Title: "Weekly Brief", State: "in_progress", OriginRoomID: "room_writer", UpdatedAt: now},
		},
	})

	svc := New(Config{
		Reader:                  reader,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		HandoffRiskAssessor:     &fakeRiskAssessor{},
		Now:                     func() time.Time { return now },
	})

	youRev := true
	wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver approved weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}

	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-yr-idem-1",
	})
	if err != nil || len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingReview {
		t.Fatalf("TriggerHandoff unexpected: err=%v receipts=%+v", err, receipts)
	}
	opID := receipts[0].OperationID

	// 1. Send-back attempt 1 dispatches with deterministic send-back message ID #1.
	sb1, err := svc.SendBackHandoffWireRun(ctx, scope, wireRes.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-op-1",
		Feedback:            "Tighten summary section",
	})
	if err != nil || sb1.SendBackCount != 1 || sb1.IdempotentReplay {
		t.Fatalf("send-back #1 unexpected: err=%v res=%+v", err, sb1)
	}
	wantSB1ID := opsCanvasSendBackMessageID(scope.TenantID, wireRes.Wire.WireID, opID, 1)
	if len(backend.messageIDs) != 1 || backend.messageIDs[0] != wantSB1ID {
		t.Fatalf("expected deterministic send-back #1 messageID %s, got %v", wantSB1ID, backend.messageIDs)
	}

	// 2. Simulate crash after PG commit before sidecar write: reset sidecar sendBackCount
	//    back to 0 and retry attempt 1 -> WakeDispatcher must deduplicate cleanly (0 duplicate messages!).
	if err := svc.store.withWireLock(scope.TenantID, func() error {
		st, readErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		st.Wires[0].Runs[0].SendBackCount = 0
		st.Wires[0].Runs[0].SendBackHistory = nil
		return svc.store.writeHandoffStateUnlocked(scope.TenantID, st)
	}); err != nil {
		t.Fatalf("simulate crash window failed: %v", err)
	}
	sb1Retry, err := svc.SendBackHandoffWireRun(ctx, scope, wireRes.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-op-1",
		Feedback:            "Tighten summary section",
	})
	if err != nil || sb1Retry.SendBackCount != 1 || !sb1Retry.IdempotentReplay {
		t.Fatalf("crash-window send-back retry unexpected: err=%v res=%+v", err, sb1Retry)
	}
	if len(backend.messageIDs) != 1 {
		t.Fatalf("crash-window send-back retry published duplicate message! ids=%v", backend.messageIDs)
	}

	// 3. Send-back attempt 2 MUST NOT collide with attempt 1 and MUST dispatch a distinct message!
	sb2, err := svc.SendBackHandoffWireRun(ctx, scope, wireRes.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-op-2",
		Feedback:            "Add action owner names",
	})
	if err != nil || sb2.SendBackCount != 2 || sb2.IdempotentReplay {
		t.Fatalf("send-back #2 unexpected: err=%v res=%+v", err, sb2)
	}
	wantSB2ID := opsCanvasSendBackMessageID(scope.TenantID, wireRes.Wire.WireID, opID, 2)
	if len(backend.messageIDs) != 2 || backend.messageIDs[1] != wantSB2ID {
		t.Fatalf("expected distinct send-back #2 messageID %s, got %v", wantSB2ID, backend.messageIDs)
	}

	// 4. Subsequent ApproveRun on the SAME opID MUST NOT collide with prior send-back messages
	//    and MUST dispatch downstream to room_team!
	approved, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, opID)
	if err != nil || approved.Receipt.Status != HandoffRunStatusDispatched || approved.IdempotentReplay {
		t.Fatalf("ApproveHandoffWireRun after send-backs failed: err=%v res=%+v", err, approved)
	}
	wantFwdID := opsCanvasHandoffMessageID(scope.TenantID, wireRes.Wire.WireID, opID)
	if len(backend.messageIDs) != 3 || backend.messageIDs[2] != wantFwdID {
		t.Fatalf("expected distinct forward dispatch messageID %s, got %v", wantFwdID, backend.messageIDs)
	}
	if len(backend.messages["room_team"]) != 1 {
		t.Fatalf("expected 1 downstream message in room_team, got %d", len(backend.messages["room_team"]))
	}

	// 5. Task-source send-back also enforces crash-window deterministic idempotency.
	taskWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "wi_draft"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Share completed task",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire task source failed: %v", err)
	}
	taskRecs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "wi_draft"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-task-sb-1",
	})
	if err != nil || len(taskRecs) != 1 {
		t.Fatalf("TriggerHandoff task source failed: err=%v recs=%+v", err, taskRecs)
	}
	taskOpID := taskRecs[0].OperationID
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, taskWire.Wire.WireID, SendBackHandoffInput{
		OperationID:         taskOpID,
		SendBackOperationID: "sb-task-1",
		Feedback:            "Re-verify task deliverable",
	}); err != nil {
		t.Fatalf("task send-back #1 failed: %v", err)
	}
	beforeRetryCount := len(backend.messageIDs)
	if err := svc.store.withWireLock(scope.TenantID, func() error {
		st, readErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		for i := range st.Wires {
			if st.Wires[i].WireID == taskWire.Wire.WireID {
				st.Wires[i].Runs[0].SendBackCount = 0
				st.Wires[i].Runs[0].SendBackHistory = nil
			}
		}
		return svc.store.writeHandoffStateUnlocked(scope.TenantID, st)
	}); err != nil {
		t.Fatalf("simulate task send-back crash failed: %v", err)
	}
	taskRetry, err := svc.SendBackHandoffWireRun(ctx, scope, taskWire.Wire.WireID, SendBackHandoffInput{
		OperationID:         taskOpID,
		SendBackOperationID: "sb-task-1",
		Feedback:            "Re-verify task deliverable",
	})
	if err != nil || !taskRetry.IdempotentReplay || len(backend.messageIDs) != beforeRetryCount {
		t.Fatalf("expected crash-window task send-back deduplication, got err=%v replay=%v msgs=%d (want %d)",
			err, taskRetry.IdempotentReplay, len(backend.messageIDs), beforeRetryCount)
	}
}

func TestYouReviewSendBackEnforcesContextLockCancellationAndInLockAuth(t *testing.T) {
	ctx := context.Background()
	var dispatches atomic.Int32
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		dispatches.Add(1)
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	var (
		authMu      sync.Mutex
		allowSource = true
		allowTarget = true
		blockAuth   chan struct{}
	)
	svc.handoff.SetEndpointAuthorizer(func(authCtx context.Context, _ Scope, endpoints []HandoffEndpoint) (map[string]bool, error) {
		authMu.Lock()
		ch := blockAuth
		srcOK := allowSource
		dstOK := allowTarget
		authMu.Unlock()
		if ch != nil {
			select {
			case <-ch:
			case <-authCtx.Done():
				return nil, authCtx.Err()
			}
		}
		out := make(map[string]bool, len(endpoints))
		for _, ep := range endpoints {
			switch ep.CanonicalNodeID() {
			case "agent:act_writer":
				out[ep.CanonicalNodeID()] = srcOK
			case "room:room_team":
				out[ep.CanonicalNodeID()] = dstOK
			default:
				out[ep.CanonicalNodeID()] = true
			}
		}
		return out, nil
	})

	youRev := true
	wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}
	recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-yr-ctx-auth",
	})
	if err != nil || len(recs) != 1 {
		t.Fatalf("TriggerHandoff failed: err=%v recs=%+v", err, recs)
	}
	opID := recs[0].OperationID

	// 1. Context cancellation while per-tenant wire lock is held fails promptly.
	lockHeld := make(chan struct{})
	releaseLock := make(chan struct{})
	lockDone := make(chan error, 1)
	go func() {
		lockDone <- svc.store.withWireLock(scope.TenantID, func() error {
			close(lockHeld)
			<-releaseLock
			return nil
		})
	}()
	<-lockHeld
	shortCtx, cancelShort := context.WithTimeout(ctx, 40*time.Millisecond)
	start := time.Now()
	_, lockErr := svc.SendBackHandoffWireRun(shortCtx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Blocked on lock",
	})
	elapsed := time.Since(start)
	cancelShort()
	close(releaseLock)
	if err := <-lockDone; err != nil {
		t.Fatalf("lock holder failed: %v", err)
	}
	if !errors.Is(lockErr, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded under held wire lock, got: %v", lockErr)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("SendBackHandoffWireRun did not honor ctx deadline promptly: elapsed=%v", elapsed)
	}

	// 2. Bounded in-lock lookup timeout fires when authorizer hangs.
	svc.handoff.inLockLookupTimeout = 50 * time.Millisecond
	authMu.Lock()
	blockAuth = make(chan struct{})
	authMu.Unlock()
	_, timeoutErr := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Blocked on slow auth",
	})
	authMu.Lock()
	close(blockAuth)
	blockAuth = nil
	authMu.Unlock()
	svc.handoff.inLockLookupTimeout = 0
	if !errors.Is(timeoutErr, context.DeadlineExceeded) {
		t.Fatalf("expected bounded in-lock lookup timeout error, got: %v", timeoutErr)
	}
	if dispatches.Load() != 0 {
		t.Fatalf("expected 0 dispatches on lookup timeout, got %d", dispatches.Load())
	}

	// 3. Successful send-back #1, then revoke source -> BOTH replay and new send-back fail closed.
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-auth-1",
		Feedback:            "First revision",
	}); err != nil {
		t.Fatalf("send-back #1 failed: %v", err)
	}
	authMu.Lock()
	allowSource = false
	authMu.Unlock()

	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-auth-1",
		Feedback:            "First revision",
	}); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("expected ErrWakeUnauthorized on send-back replay after revocation, got: %v", err)
	}
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID:         opID,
		SendBackOperationID: "sb-auth-2",
		Feedback:            "Second revision after revocation",
	}); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("expected ErrWakeUnauthorized on new send-back after revocation, got: %v", err)
	}
	if dispatches.Load() != 1 {
		t.Fatalf("revoked send-back leaked dispatch! dispatches=%d", dispatches.Load())
	}
}

func TestYouReviewSendBackRejectsSnapshotTamperingAndPromptBaitAndSwitch(t *testing.T) {
	ctx := context.Background()
	var dispatches atomic.Int32
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		dispatches.Add(1)
		return HandoffDispatchReceipt{MessageID: newRandomHexID("msg")}, nil
	})

	youRev := true
	wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Original safe prompt",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}
	recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-yr-prompt-mut",
	})
	if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
		t.Fatalf("TriggerHandoff failed: err=%v recs=%+v", err, recs)
	}
	opID := recs[0].OperationID

	// 1. Mutating wire prompt via UpdateHandoffWire cancels awaiting_review run immediately.
	mutatedPrompt := "Bait-and-switch prompt"
	upd, err := svc.UpdateHandoffWire(ctx, scope, wire.Wire.WireID, UpdateHandoffWireInput{
		HandoffPromptTemplate: &mutatedPrompt,
	})
	if err != nil {
		t.Fatalf("UpdateHandoffWire failed: %v", err)
	}
	if upd.CancelledPendingCount != 1 {
		t.Fatalf("expected awaiting_review run to be invalidated on prompt change, got cancelled=%d", upd.CancelledPendingCount)
	}
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID: opID,
		Feedback:    "Should fail after prompt mutation",
	}); !errors.Is(err, ErrWireCut) {
		t.Fatalf("expected ErrWireCut after prompt mutation, got: %v", err)
	}

	// 2. Legacy/tampered awaiting_review run lacking SnapshotDigest fails closed with ErrWireCut.
	recs2, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-yr-legacy-snap",
	})
	if err != nil || len(recs2) != 1 {
		t.Fatalf("TriggerHandoff #2 failed: err=%v recs=%+v", err, recs2)
	}
	opID2 := recs2[0].OperationID
	if err := svc.store.withWireLock(scope.TenantID, func() error {
		st, readErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		idx := findRunIndexByOpID(st.Wires[0].Runs, opID2)
		if idx < 0 {
			return errors.New("run not found")
		}
		st.Wires[0].Runs[idx].SnapshotDigest = ""
		return svc.store.writeHandoffStateUnlocked(scope.TenantID, st)
	}); err != nil {
		t.Fatalf("strip snapshot digest failed: %v", err)
	}
	if _, err := svc.SendBackHandoffWireRun(ctx, scope, wire.Wire.WireID, SendBackHandoffInput{
		OperationID: opID2,
		Feedback:    "Should fail on missing snapshot",
	}); !errors.Is(err, ErrWireCut) {
		t.Fatalf("expected ErrWireCut on missing snapshot digest, got: %v", err)
	}
	if dispatches.Load() != 0 {
		t.Fatalf("expected 0 dispatches on tampered/mutated awaiting_review runs, got %d", dispatches.Load())
	}
}

func TestYouReviewSupersededSentinelRetentionAndPhase3Cleanup(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 27, 11, 0, 0, 0, time.UTC)
	svc, scope := newPhase3TestService(t, phase3SampleRawState(), nil)
	svc.now = func() time.Time { return now }
	svc.handoff.now = func() time.Time { return now }
	svc.handoff.queuedRunLeaseTimeout = 20 * time.Millisecond

	youRev := true
	wire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver weekly brief",
		YouReview:             &youRev,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire failed: %v", err)
	}

	// Seed 205 terminal runs plus an expired queued run for ev-yr-reclaim.
	srcEv := "ev-yr-reclaim"
	opID := deriveTriggerOperationID(wire.Wire.WireID, HandoffTriggerOnComplete, srcEv, "")
	expiredAt := now.Add(-time.Second)
	if err := svc.store.withWireLock(scope.TenantID, func() error {
		st, readErr := svc.store.readHandoffStateUnlocked(scope.TenantID)
		if readErr != nil {
			return readErr
		}
		w := &st.Wires[0]
		for i := 0; i < MaxTerminalHandoffRunsRetained+5; i++ {
			ts := now.Add(-time.Duration(i+10) * time.Second)
			w.Runs = append(w.Runs, persistedHandoffRun{
				OperationID: fmt.Sprintf("hist_%03d", i),
				Status:      HandoffRunStatusDispatched,
				CreatedAt:   ts,
				UpdatedAt:   ts,
			})
		}
		w.Runs = append(w.Runs, persistedHandoffRun{
			OperationID:          opID,
			SourceEventID:        srcEv,
			Status:               HandoffRunStatusQueued,
			CreatedAt:            expiredAt.Add(-time.Minute),
			UpdatedAt:            expiredAt.Add(-time.Minute),
			ClaimToken:           "old_attempt",
			ClaimExpiresAt:       &expiredAt,
			QueuedAttemptID:      "old_attempt",
			QueuedLeaseExpiresAt: &expiredAt,
		})
		return svc.store.writeHandoffStateUnlocked(scope.TenantID, st)
	}); err != nil {
		t.Fatalf("seed runs failed: %v", err)
	}

	// Trigger retry: Phase 1 must reclaim old queued run, keep superseded sentinel
	// across 200-cap trim while queued, and Phase 3 must transition to awaiting_review
	// with full immutable snapshot, cleared queued metadata, and stripped sentinel.
	recs, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      scope.TenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: srcEv,
	})
	if err != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusAwaitingReview {
		t.Fatalf("reclaimed you_review trigger unexpected: err=%v recs=%+v", err, recs)
	}

	st, err := svc.store.readHandoffStateUnlocked(scope.TenantID)
	if err != nil {
		t.Fatalf("read state failed: %v", err)
	}
	var activeRun *persistedHandoffRun
	for i := range st.Wires[0].Runs {
		r := &st.Wires[0].Runs[i]
		if isQueuedLeaseSupersededSentinel(*r) {
			t.Fatalf("expected superseded sentinel to be stripped after awaiting_review commit, found %+v", *r)
		}
		if r.OperationID == opID {
			activeRun = r
		}
	}
	if activeRun == nil {
		t.Fatalf("expected persisted awaiting_review run for %s", opID)
	}
	if activeRun.SnapshotDigest == "" || activeRun.WireConfigRevision == 0 {
		t.Fatalf("expected awaiting_review run to carry immutable snapshot, got %+v", *activeRun)
	}
	if activeRun.QueuedAttemptID != "" || activeRun.ClaimToken != "" || activeRun.QueuedLeaseExpiresAt != nil {
		t.Fatalf("expected queued lease metadata cleared on awaiting_review run, got %+v", *activeRun)
	}
}
