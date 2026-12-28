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

type memWakeRoom struct {
	meta    wakeRoomMeta
	members map[string]bool // actorID -> actively participating (left_at IS NULL)
}

type memWakeTask struct {
	meta      wakeTaskMeta
	roomLinks []struct {
		roomID   string
		linkType string
	}
}

type memCommittedHandoffMsg struct {
	receipt HandoffDispatchReceipt
}

type memWakeBackend struct {
	mu           sync.Mutex
	rooms        map[string]*memWakeRoom
	tasks        map[string]*memWakeTask
	activeAgents map[string]bool
	messages     map[string][]string
	messageIDs   []string
	committed    map[string]memCommittedHandoffMsg
	invalidated  []string
}

func newMemWakeBackend() *memWakeBackend {
	return &memWakeBackend{
		rooms:        make(map[string]*memWakeRoom),
		tasks:        make(map[string]*memWakeTask),
		activeAgents: make(map[string]bool),
		messages:     make(map[string][]string),
		committed:    make(map[string]memCommittedHandoffMsg),
	}
}

func (b *memWakeBackend) WithTx(_ context.Context, fn func(tx wakeTx) error) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return fn(&memWakeTx{b: b})
}

type memWakeTx struct {
	b *memWakeBackend
}

func (t *memWakeTx) LoadTaskMeta(_ context.Context, _, taskID string) (wakeTaskMeta, error) {
	tk, ok := t.b.tasks[taskID]
	if !ok {
		return wakeTaskMeta{}, nil
	}
	return tk.meta, nil
}

func (t *memWakeTx) roomAllows(roomID, actorID string) bool {
	rm, ok := t.b.rooms[roomID]
	if !ok || !rm.meta.Found || rm.meta.Archived {
		return false
	}
	if rm.meta.SideChatKind == "btw" && rm.meta.OwnerHumanID != actorID {
		return false
	}
	return rm.members[actorID]
}

func (t *memWakeTx) FindAuthorizedTaskRoom(_ context.Context, _, taskID, humanActorID, agentActorID string) (string, error) {
	tk, ok := t.b.tasks[taskID]
	if !ok {
		return "", nil
	}
	// Work link takes priority ONLY if BOTH human and agent actively participate.
	for _, preferred := range []string{"work", "origin"} {
		for _, link := range tk.roomLinks {
			if link.linkType != preferred {
				continue
			}
			if t.roomAllows(link.roomID, humanActorID) && t.roomAllows(link.roomID, agentActorID) {
				return link.roomID, nil
			}
		}
	}
	return "", nil
}

func (t *memWakeTx) HasAuthorizedTaskAccess(_ context.Context, _, taskID, humanActorID string) (bool, error) {
	tk, ok := t.b.tasks[taskID]
	if !ok {
		return false, nil
	}
	for _, link := range tk.roomLinks {
		if t.roomAllows(link.roomID, humanActorID) {
			return true, nil
		}
	}
	return false, nil
}

func (t *memWakeTx) IsAgentActive(_ context.Context, _, agentActorID string) (bool, error) {
	return t.b.activeAgents[agentActorID], nil
}

func (t *memWakeTx) LookupAuthorizedSharedRoom(_ context.Context, _, agentActorID, humanActorID string) (string, error) {
	for id, rm := range t.b.rooms {
		if !rm.meta.Found || rm.meta.Archived {
			continue
		}
		if t.roomAllows(id, humanActorID) && rm.members[agentActorID] {
			return id, nil
		}
	}
	return "", nil
}

func (t *memWakeTx) LoadRoomMeta(_ context.Context, _, roomID string) (wakeRoomMeta, error) {
	rm, ok := t.b.rooms[roomID]
	if !ok {
		return wakeRoomMeta{}, nil
	}
	return rm.meta, nil
}

func (t *memWakeTx) IsParticipatingMember(_ context.Context, _, roomID, actorID string) (bool, error) {
	return t.roomAllows(roomID, actorID), nil
}

func (t *memWakeTx) FindParticipatingRoomAgent(_ context.Context, _, roomID, directAgentID string) (string, error) {
	rm, ok := t.b.rooms[roomID]
	if !ok || !rm.meta.Found || rm.meta.Archived {
		return "", nil
	}
	if directAgentID != "" && rm.members[directAgentID] && t.b.activeAgents[directAgentID] {
		return directAgentID, nil
	}
	for actorID, participating := range rm.members {
		if participating && t.b.activeAgents[actorID] {
			return actorID, nil
		}
	}
	return "", nil
}

func (t *memWakeTx) LockHandoffDispatch(_ context.Context, _, _, _ string) error {
	return nil
}

func (t *memWakeTx) LookupCommittedHandoffMessage(_ context.Context, _, messageID string) (HandoffDispatchReceipt, bool, error) {
	if messageID == "" {
		return HandoffDispatchReceipt{}, false, nil
	}
	entry, ok := t.b.committed[messageID]
	if !ok {
		return HandoffDispatchReceipt{}, false, nil
	}
	rec := entry.receipt
	rec.AlreadyDispatched = true
	return rec, true, nil
}

func (t *memWakeTx) PublishAuthorizedAgentWake(ctx context.Context, tenantID, roomID, humanActorID, agentActorID, text string) (string, error) {
	msgID, _, err := t.PublishAuthorizedAgentWakeWithID(ctx, tenantID, roomID, humanActorID, agentActorID, text, "")
	return msgID, err
}

func (t *memWakeTx) PublishAuthorizedAgentWakeWithID(_ context.Context, _, roomID, humanActorID, agentActorID, text, messageID string) (string, time.Time, error) {
	rm, ok := t.b.rooms[roomID]
	if !ok || !rm.meta.Found || rm.meta.Archived {
		return "", time.Time{}, fmt.Errorf("%w: room unavailable", ErrWakeUnauthorized)
	}
	if rm.meta.SideChatKind == "btw" && rm.meta.OwnerHumanID != humanActorID {
		return "", time.Time{}, fmt.Errorf("%w: /btw owner mismatch", ErrWakeUnauthorized)
	}
	if !rm.members[humanActorID] || !rm.members[agentActorID] {
		return "", time.Time{}, fmt.Errorf("%w: human or agent is not actively participating", ErrWakeUnauthorized)
	}
	msgID := messageID
	if msgID == "" {
		msgID = fmt.Sprintf("memmsg_%d", len(t.b.messageIDs)+1)
	}
	now := time.Now().UTC()
	t.b.messageIDs = append(t.b.messageIDs, msgID)
	t.b.messages[roomID] = append(t.b.messages[roomID], humanActorID+"->"+agentActorID+":"+text)
	if t.b.committed == nil {
		t.b.committed = make(map[string]memCommittedHandoffMsg)
	}
	t.b.committed[msgID] = memCommittedHandoffMsg{
		receipt: HandoffDispatchReceipt{
			MessageID:     msgID,
			TargetRoomID:  roomID,
			TargetAgentID: agentActorID,
			DispatchedAt:  now,
		},
	}
	return msgID, now, nil
}

func (t *memWakeTx) Invalidate(_ context.Context, _, resource string) error {
	t.b.invalidated = append(t.b.invalidated, resource)
	return nil
}

// TestWakeDispatcherAuthorizationEnforcesLiveRoomParticipation covers P1-1 & P3-3:
//  1. Non-sponsor Human H in group room R1 queuing Task T (with private work room R2)
//     MUST NEVER write to R2; messages in R2 remain strictly 0.
//  2. Removing H from target room R1 after rule creation rejects dispatchRoom with
//     ErrWakeUnauthorized and leaves 0 messages written.
//  3. dispatchAgent with no authorized shared room returns ErrWakeTargetUnavailable
//     (never silently returning nil to mark the rule dispatched).
func TestWakeDispatcherAuthorizationEnforcesLiveRoomParticipation(t *testing.T) {
	ctx := context.Background()

	// Scenario 1: Task T has origin room R1 (H + Agent A) and private work room R2 (Sponsor S + Agent A).
	backend := newMemWakeBackend()
	backend.activeAgents["agent_a"] = true
	backend.rooms["R1"] = &memWakeRoom{
		meta:    wakeRoomMeta{Found: true, MembershipRoomID: "R1"},
		members: map[string]bool{"human_h": true, "human_s": true, "agent_a": true},
	}
	backend.rooms["R2"] = &memWakeRoom{
		meta:    wakeRoomMeta{Found: true, MembershipRoomID: "R2"},
		members: map[string]bool{"human_s": true, "agent_a": true}, // human_h is NOT a member!
	}
	backend.tasks["task_t"] = &memWakeTask{
		meta: wakeTaskMeta{
			Found:          true,
			Number:         42,
			Title:          "Private work-room task",
			State:          "waiting",
			CreatedByActor: "human_s",
			AgentActorID:   "agent_a",
		},
		roomLinks: []struct {
			roomID   string
			linkType string
		}{
			{roomID: "R2", linkType: "work"},
			{roomID: "R1", linkType: "origin"},
		},
	}

	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:      "ten_1",
		AccountID:     "acc_h",
		HumanActorID:  "human_h",
		RuleID:        "qrule_1",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  "task:task_t",
	}); err != nil {
		t.Fatalf("dispatchTask for authorized origin room R1 failed: %v", err)
	}
	if len(backend.messages["R2"]) != 0 {
		t.Fatalf("P1-1 VIOLATION: private work room R2 received unauthorized messages: %v", backend.messages["R2"])
	}
	if len(backend.messages["R1"]) != 1 {
		t.Fatalf("expected authorized origin room R1 to receive 1 wake message, got %d", len(backend.messages["R1"]))
	}

	// If H is removed from R1 (losing access to task_t), even if H still has an
	// unrelated DM R_dm with agent_a, dispatchTask MUST fail with ErrWakeUnauthorized
	// and write 0 messages to R2, R1, or R_dm (no task title leak into R_dm!).
	backend.rooms["R1"].members["human_h"] = false
	backend.rooms["R_dm"] = &memWakeRoom{
		meta:    wakeRoomMeta{Found: true, MembershipRoomID: "R_dm", DirectAgentID: "agent_a"},
		members: map[string]bool{"human_h": true, "agent_a": true},
	}
	if err := dispatcher.Dispatch(ctx, WakeEvent{
		TenantID:      "ten_1",
		AccountID:     "acc_h",
		HumanActorID:  "human_h",
		RuleID:        "qrule_2",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  "task:task_t",
	}); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("expected ErrWakeUnauthorized when H lost access to task_t, got %v", err)
	}
	if len(backend.messages["R2"]) != 0 || len(backend.messages["R1"]) != 1 || len(backend.messages["R_dm"]) != 0 {
		t.Fatalf("unauthorized task wake wrote messages: R1=%d R2=%d R_dm=%d", len(backend.messages["R1"]), len(backend.messages["R2"]), len(backend.messages["R_dm"]))
	}

	// Scenario 2: Rule targeting room:R_target created while H is a member, then H is removed before wake fires.
	backend2 := newMemWakeBackend()
	backend2.activeAgents["agent_a"] = true
	backend2.rooms["R_target"] = &memWakeRoom{
		meta:    wakeRoomMeta{Found: true, MembershipRoomID: "R_target", DirectAgentID: "agent_a"},
		members: map[string]bool{"human_h": false, "agent_a": true}, // H departed / removed!
	}
	dispatcher2 := NewWakeDispatcher(WakeDispatcherConfig{backend: backend2})
	if err := dispatcher2.Dispatch(ctx, WakeEvent{
		TenantID:      "ten_1",
		AccountID:     "acc_h",
		HumanActorID:  "human_h",
		RuleID:        "qrule_3",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  "room:R_target",
	}); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("expected ErrWakeUnauthorized after H removed from room, got %v", err)
	}
	if len(backend2.messages["R_target"]) != 0 {
		t.Fatalf("P1-1 VIOLATION: departed human injected wake message into R_target: %v", backend2.messages["R_target"])
	}

	// Scenario 3 (P3-3): dispatchAgent when no shared/direct room exists MUST return ErrWakeTargetUnavailable (never nil).
	backend3 := newMemWakeBackend()
	backend3.activeAgents["agent_orphan"] = true
	dispatcher3 := NewWakeDispatcher(WakeDispatcherConfig{backend: backend3})
	if err := dispatcher3.Dispatch(ctx, WakeEvent{
		TenantID:      "ten_1",
		AccountID:     "acc_h",
		HumanActorID:  "human_h",
		RuleID:        "qrule_4",
		WaitForNodeID: "task:upstream",
		QueuedNodeID:  "agent:agent_orphan",
	}); !errors.Is(err, ErrWakeTargetUnavailable) {
		t.Fatalf("P3-3: dispatchAgent with no reachable room err = %v, want ErrWakeTargetUnavailable", err)
	}
}

// TestCrossProcessWakeClaimLeaseSingleShotAndCancelProtection covers P2-1 & P3-4:
// Two independent Service instances share the same DataRoot (separate memory).
// While instance 1 is mid-delivery inside WakeCallback, instance 2's
// ObserveNodeState / RetryReadyRules MUST skip the claimed rule, and instance 2's
// CancelQueueAfter MUST return ErrRuleAlreadyDispatched rather than cancelling
// an in-flight wake. Also covers P3-4 invalidation publish on immediate create wake.
func TestCrossProcessWakeClaimLeaseSingleShotAndCancelProtection(t *testing.T) {
	now := time.Date(2026, 12, 26, 13, 15, 0, 0, time.UTC)
	dataRoot := t.TempDir()
	reader := newFakeReader()
	reader.setRaw("ten_lease", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "A", State: "in_progress", UpdatedAt: now},
			{ID: "b", Title: "B", State: "waiting", UpdatedAt: now},
			{ID: "done_now", Title: "Already Done", State: "resolved", Resolution: "completed", UpdatedAt: now},
		},
	})

	entered := make(chan struct{})
	release := make(chan struct{})
	var totalCallbacks atomic.Int32

	svc1 := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, _ WakeEvent) error {
			if totalCallbacks.Add(1) == 1 {
				close(entered)
				<-release
			}
			return nil
		},
		Now: func() time.Time { return now },
	})
	svc2 := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		WakeCallback: func(_ context.Context, _ WakeEvent) error {
			totalCallbacks.Add(1)
			return nil
		},
		Now: func() time.Time { return now },
	})

	scope := Scope{AccountID: "acc_1", TenantID: "ten_lease", HumanActorID: "human_1"}
	ctx := context.Background()

	res, err := svc1.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-lease-1",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "task:b",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter: %v", err)
	}

	// Start delivery on instance 1 and wait until it enters WakeCallback (holding persisted disk claim).
	done1 := make(chan error, 1)
	go func() {
		_, obsErr := svc1.ObserveNodeState(ctx, "ten_lease", "task:a", NodeStatusDone)
		done1 <- obsErr
	}()
	<-entered

	// While instance 1 is in-flight in Phase 2, instance 2 (independent process model):
	// 1. ObserveNodeState & RetryReadyRules MUST NOT invoke WakeCallback a second time.
	if wakes2, err := svc2.ObserveNodeState(ctx, "ten_lease", "task:a", NodeStatusDone); err != nil || len(wakes2) != 0 {
		t.Fatalf("instance 2 ObserveNodeState during active claim = (%+v, %v), want 0 wakes", wakes2, err)
	}
	if wakesRetry, err := svc2.RetryReadyRules(ctx, "ten_lease"); err != nil || len(wakesRetry) != 0 {
		t.Fatalf("instance 2 RetryReadyRules during active claim = (%+v, %v), want 0 wakes", wakesRetry, err)
	}

	// 2. Cancel from instance 2 MUST be rejected with ErrRuleAlreadyDispatched!
	if _, err := svc2.CancelQueueAfter(ctx, scope, res.Rule.RuleID); !errors.Is(err, ErrRuleAlreadyDispatched) {
		t.Fatalf("P2-1 VIOLATION: instance 2 Cancel during in-flight wake err = %v, want ErrRuleAlreadyDispatched", err)
	}

	// Release instance 1 and confirm Phase 3 commits dispatched with strictly 1 callback total.
	close(release)
	if err := <-done1; err != nil {
		t.Fatalf("instance 1 ObserveNodeState failed: %v", err)
	}
	if got := totalCallbacks.Load(); got != 1 {
		t.Fatalf("total WakeCallback calls across both instances = %d, want strictly 1", got)
	}

	snap, err := svc2.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	if len(snap.QueueRules) != 1 || snap.QueueRules[0].Status != QueueRuleStatusDispatched || snap.QueueRules[0].ClaimToken != "" {
		t.Fatalf("unexpected final rule state: %+v", snap.QueueRules)
	}

	// P3-4: Immediate wake on already-done node MUST publish an invalidation even when WakeCallback fails.
	var pubCount atomic.Int32
	svcPub := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		WakeCallback: func(_ context.Context, _ WakeEvent) error {
			return errors.New("delivery error")
		},
		EventPublisher: func(_ context.Context, _ string) {
			pubCount.Add(1)
		},
		Now: func() time.Time { return now },
	})
	if _, err := svcPub.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-imm-pub",
		WaitForNodeID: "task:done_now",
		QueuedNodeID:  "task:b",
	}); err != nil {
		t.Fatalf("CreateQueueAfter already-done: %v", err)
	}
	if pubCount.Load() == 0 {
		t.Fatal("P3-4: expected publishUpdate to fire when immediate-wake Create persists a rule")
	}
}

// TestWakeClaimExpiryReclaimAndAutomationIdempotentRetryKey covers:
//   - P2-1: An expired claim left by a crashed process is reclaimed by another
//     process cleanly, and stale ClaimToken commits cannot overwrite it.
//   - P2-2: Retrying an automation wake produces the exact same deterministic
//     (idempotencyKey, requestHash) so reminder.IdempotentHumanCaller deduplicates.
func TestWakeClaimExpiryReclaimAndAutomationIdempotentRetryKey(t *testing.T) {
	baseNow := time.Date(2026, 12, 26, 13, 30, 0, 0, time.UTC)
	var clockMu sync.Mutex
	curNow := baseNow
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curNow
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		curNow = curNow.Add(d)
		clockMu.Unlock()
	}

	dataRoot := t.TempDir()
	reader := newFakeReader()
	reader.setRaw("ten_exp", RawState{
		Tasks: []TaskRecord{
			{ID: "a", Title: "A", State: "in_progress", UpdatedAt: baseNow},
			{ID: "b", Title: "B", State: "waiting", UpdatedAt: baseNow},
		},
		Automations: []AutomationRecord{
			{ID: "rtn_target", Name: "Target Routine", RoomID: "r1", Enabled: true, UpdatedAt: baseNow},
		},
	})

	// Seed a rule with an active claim from a crashed process that expires after 1s.
	svc1 := New(Config{
		Reader:       reader,
		DataRoot:     dataRoot,
		WakeClaimTTL: time.Second,
		WakeCallback: func(_ context.Context, _ WakeEvent) error { return nil },
		Now:          nowFn,
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_exp", HumanActorID: "human_1"}
	ctx := context.Background()
	res, err := svc1.CreateQueueAfter(ctx, scope, CreateQueueAfterInput{
		OperationID:   "op-exp-1",
		WaitForNodeID: "task:a",
		QueuedNodeID:  "automation:rtn_target",
	})
	if err != nil {
		t.Fatalf("CreateQueueAfter: %v", err)
	}

	// Simulate crashed process leaving persisted claim on disk.
	expAt := baseNow.Add(time.Second)
	if err := svc1.store.withQueueLock("ten_exp", func() error {
		rules, rErr := svc1.store.readQueueRulesUnlocked("ten_exp")
		if rErr != nil {
			return rErr
		}
		rules[0].Status = QueueRuleStatusReady
		rules[0].ClaimToken = "wclaim_crashed_owner"
		rules[0].ClaimOwner = "ocinst_crashed"
		rules[0].ClaimExpiresAt = &expAt
		return svc1.store.writeQueueRulesUnlocked("ten_exp", rules)
	}); err != nil {
		t.Fatalf("seed crashed claim: %v", err)
	}

	// Before expiry, process 2 MUST skip the active claim.
	var runnerCalls atomic.Int32
	seenKeys := make(map[string]int)
	var seenMu sync.Mutex
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{
		RoutineRunner: func(_ context.Context, _, _, _, routineID, idempotencyKey string, reqHash []byte) error {
			runnerCalls.Add(1)
			seenMu.Lock()
			seenKeys[routineID+"|"+idempotencyKey+"|"+fmt.Sprintf("%x", reqHash)]++
			seenMu.Unlock()
			return nil
		},
	})
	svc2 := New(Config{
		Reader:       reader,
		DataRoot:     dataRoot,
		WakeClaimTTL: time.Second,
		WakeCallback: dispatcher.Dispatch,
		Now:          nowFn,
	})
	if wakes, err := svc2.RetryReadyRules(ctx, "ten_exp"); err != nil || len(wakes) != 0 {
		t.Fatalf("unexpired claim should not be reclaimed: wakes=%+v err=%v", wakes, err)
	}

	// Advance past TTL -> process 2 reclaims and dispatches cleanly!
	advance(2 * time.Second)
	wakes, err := svc2.RetryReadyRules(ctx, "ten_exp")
	if err != nil || len(wakes) != 1 || wakes[0].RuleID != res.Rule.RuleID {
		t.Fatalf("expired claim reclaim = (%+v, %v), want 1 wake for %s", wakes, err, res.Rule.RuleID)
	}

	// Also prove deterministic key+hash across repeated automation Dispatch calls (P2-2).
	if err := dispatcher.Dispatch(ctx, wakes[0]); err != nil {
		t.Fatalf("repeat automation dispatch: %v", err)
	}
	seenMu.Lock()
	defer seenMu.Unlock()
	if runnerCalls.Load() != 2 || len(seenKeys) != 1 {
		t.Fatalf("P2-2: expected identical (routineID, idempotencyKey, requestHash) across retries, got calls=%d uniqueKeys=%d (%v)",
			runnerCalls.Load(), len(seenKeys), seenKeys)
	}
}
