package opscanvas

import (
	"context"
	"encoding/json"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestHandoffWireCrashWindowIdempotentDispatch verifies P1-1:
// when a process commits a handoff message via WakeDispatcher.DispatchHandoff
// and crashes BEFORE persisting status=dispatched to the sidecar store, a fresh
// engine retrying after lease expiry reconciles cleanly to status=dispatched
// with strictly 1 committed message (both via Phase 1 lookup reconciliation and
// via in-tx DispatchHandoff deduplication).
func TestHandoffWireCrashWindowIdempotentDispatch(t *testing.T) {
	for _, tc := range []struct {
		name              string
		wirePhase1Lookup  bool
		wantDispatchCalls int32
	}{
		{
			name:              "phase1_reconciles_committed_dispatch_without_replay",
			wirePhase1Lookup:  true,
			wantDispatchCalls: 1,
		},
		{
			name:              "dispatch_handoff_in_tx_dedup_prevents_second_message",
			wirePhase1Lookup:  false,
			wantDispatchCalls: 2, // second call hits in-tx dedup and commits 0 new messages
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var (
				clockMu sync.Mutex
				now     = time.Date(2026, 12, 27, 17, 0, 0, 0, time.UTC)
			)
			getNow := func() time.Time {
				clockMu.Lock()
				defer clockMu.Unlock()
				return now
			}
			advance := func(d time.Duration) {
				clockMu.Lock()
				now = now.Add(d)
				clockMu.Unlock()
			}

			tenantID := "ten_r7_crash_" + tc.name
			scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
			dataRoot := t.TempDir()

			reader := newWindowedAuthorizerReader()
			reader.setRaw(tenantID, RawState{
				Rooms: []RoomRecord{
					{ID: "room-src", Name: "Source", UpdatedAt: getNow()},
					{ID: "room-dst", Name: "Target", UpdatedAt: getNow()},
				},
			})
			reader.setAuthorized(scope, RoomNodeID("room-src"), true)
			reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

			backend := newMemWakeBackend()
			backend.activeAgents["agent_1"] = true
			backend.rooms["room-dst"] = &memWakeRoom{
				meta:    wakeRoomMeta{Found: true, MembershipRoomID: "room-dst"},
				members: map[string]bool{"human_1": true, "agent_1": true},
			}
			dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})

			var dispatchCalls atomic.Int32
			wrappedDispatch := func(ctx context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatchCalls.Add(1)
				return dispatcher.DispatchHandoff(ctx, ev)
			}

			svc1 := New(Config{
				Reader:                  reader,
				DataRoot:                dataRoot,
				HandoffDispatchCallback: wrappedDispatch,
				HandoffRiskAssessor:     &fakeRiskAssessor{},
				Now:                     getNow,
			})
			svc1.handoff.queuedRunLeaseTimeout = 5 * time.Second

			created, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Deliver crash-safe handoff",
				RequireOwnerApproval:  boolPtr(false),
			})
			if err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}

			ev := HandoffTriggerEvent{
				TenantID:      tenantID,
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-crash-after-commit",
			}
			opID := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, ev.SourceEventID, "")

			// Simulate Process 1: Phase 1 wrote the queued run, Phase 3 committed
			// the real message through WakeDispatcher.DispatchHandoff, and then
			// the process died BEFORE writing status=dispatched to sidecar.
			ts := getNow()
			exp := ts.Add(5 * time.Second)
			if err := svc1.store.withWireLock(tenantID, func() error {
				st, rErr := svc1.store.readHandoffStateUnlocked(tenantID)
				if rErr != nil {
					return rErr
				}
				idx := findWireIndexByID(st.Wires, created.Wire.WireID)
				run := persistedHandoffRun{
					OperationID:          opID,
					SourceEventID:        ev.SourceEventID,
					Status:               HandoffRunStatusQueued,
					ChainID:              "hchain_crash_1",
					HopCount:             1,
					VisitedNodeIDs:       []string{RoomNodeID("room-src")},
					WireConfigRevision:   1,
					SnapshotSource:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
					SnapshotTarget:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
					SnapshotTrigger:      HandoffTriggerOnComplete,
					PromptRendered:       "Deliver crash-safe handoff",
					CreatedAt:            ts,
					UpdatedAt:            ts,
					ClaimToken:           "hqatt_crashed_proc1",
					ClaimExpiresAt:       &exp,
					QueuedAttemptID:      "hqatt_crashed_proc1",
					QueuedLeaseExpiresAt: &exp,
				}
				rec := run.toReceipt()
				st.Wires[idx].Runs = append(st.Wires[idx].Runs, run)
				st.Wires[idx].LastRunReceipt = &rec
				return svc1.store.writeHandoffStateUnlocked(tenantID, st)
			}); err != nil {
				t.Fatalf("seed crashed queued state: %v", err)
			}

			firstReceipt, err := wrappedDispatch(context.Background(), HandoffDispatchEvent{
				TenantID:     tenantID,
				AccountID:    scope.AccountID,
				HumanActorID: scope.HumanActorID,
				WireID:       created.Wire.WireID,
				OperationID:  opID,
				Source:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
				Target:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
				Trigger:      HandoffTriggerOnComplete,
				Prompt:       "Deliver crash-safe handoff",
				ChainID:      "hchain_crash_1",
				HopCount:     1,
				MaxHops:      DefaultHandoffHops,
				TriggeredAt:  ts,
			})
			if err != nil {
				t.Fatalf("initial DispatchHandoff commit: %v", err)
			}
			if firstReceipt.AlreadyDispatched || firstReceipt.MessageID == "" {
				t.Fatalf("unexpected initial receipt: %+v", firstReceipt)
			}

			// 5.1s later, a fresh engine retries the exact same event.
			advance(5100 * time.Millisecond)
			svc2 := New(Config{
				Reader:                  reader,
				DataRoot:                dataRoot,
				HandoffDispatchCallback: wrappedDispatch,
				HandoffRiskAssessor:     &fakeRiskAssessor{},
				Now:                     getNow,
			})
			svc2.handoff.queuedRunLeaseTimeout = 5 * time.Second
			if tc.wirePhase1Lookup {
				svc2.handoff.SetCommittedDispatchLookup(dispatcher.LookupCommittedHandoffDispatch)
			}

			recs, err := svc2.TriggerHandoff(context.Background(), ev)
			if err != nil {
				t.Fatalf("fresh engine retry err = %v", err)
			}
			if len(recs) != 1 || recs[0].Status != HandoffRunStatusDispatched || recs[0].OperationID != opID {
				t.Fatalf("fresh engine retry receipts = %+v, want 1 dispatched for %s", recs, opID)
			}

			// Strictly 1 message committed in the target room!
			backend.mu.Lock()
			msgCount := len(backend.messages["room-dst"])
			msgIDCount := len(backend.messageIDs)
			backend.mu.Unlock()
			if msgCount != 1 || msgIDCount != 1 {
				t.Fatalf("duplicate dispatch after crash: room messages=%d total messageIDs=%d, want 1", msgCount, msgIDCount)
			}
			if got := dispatchCalls.Load(); got != tc.wantDispatchCalls {
				t.Fatalf("dispatchCalls = %d, want %d", got, tc.wantDispatchCalls)
			}

			// Sidecar MUST be reconciled cleanly to status=dispatched with the exact
			// original committed MessageID recorded in DispatchedMessages.
			if err := svc2.store.withWireLock(tenantID, func() error {
				st, rErr := svc2.store.readHandoffStateUnlocked(tenantID)
				if rErr != nil {
					return rErr
				}
				idx := findWireIndexByID(st.Wires, created.Wire.WireID)
				if idx < 0 || len(st.Wires[idx].Runs) != 1 || st.Wires[idx].Runs[0].Status != HandoffRunStatusDispatched {
					t.Fatalf("expected 1 reconciled dispatched run on disk, got %+v", st.Wires[idx].Runs)
				}
				foundMsg := false
				for _, dm := range st.DispatchedMessages {
					if dm.MessageID == firstReceipt.MessageID && dm.WireID == created.Wire.WireID {
						foundMsg = true
						break
					}
				}
				if !foundMsg {
					t.Fatalf("expected DispatchedMessages to record original committed MessageID %s, got %+v", firstReceipt.MessageID, st.DispatchedMessages)
				}
				return nil
			}); err != nil {
				t.Fatalf("inspect reconciled sidecar: %v", err)
			}

			// Subsequent retry MUST be a pure idempotent no-op.
			recs2, err2 := svc2.TriggerHandoff(context.Background(), ev)
			if err2 != nil || len(recs2) != 0 {
				t.Fatalf("second retry = (%+v, %v), want 0 receipts", recs2, err2)
			}
			backend.mu.Lock()
			finalMsgs := len(backend.messages["room-dst"])
			backend.mu.Unlock()
			if finalMsgs != 1 {
				t.Fatalf("final room messages = %d, want 1", finalMsgs)
			}
		})
	}

	t.Run("concurrent_dispatch_handoff_same_operation_commits_strictly_once", func(t *testing.T) {
		backend := newMemWakeBackend()
		backend.activeAgents["agent_1"] = true
		backend.rooms["room-dst"] = &memWakeRoom{
			meta:    wakeRoomMeta{Found: true, MembershipRoomID: "room-dst"},
			members: map[string]bool{"human_1": true, "agent_1": true},
		}
		dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})

		const workers = 8
		ev := HandoffDispatchEvent{
			TenantID:     "ten_r7_concurrent_dispatch",
			AccountID:    "acc_1",
			HumanActorID: "human_1",
			WireID:       "hwire_conc_1",
			OperationID:  "hwop_conc_1",
			Source:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:       HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:      HandoffTriggerOnComplete,
			Prompt:       "Concurrent dedup check",
			ChainID:      "hchain_conc",
			HopCount:     1,
			MaxHops:      DefaultHandoffHops,
		}

		var (
			wg        sync.WaitGroup
			startGate = make(chan struct{})
			receipts  = make([]HandoffDispatchReceipt, workers)
			errs      = make([]error, workers)
		)
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-startGate
				receipts[idx], errs[idx] = dispatcher.DispatchHandoff(context.Background(), ev)
			}(i)
		}
		close(startGate)
		wg.Wait()

		wantMsgID := opsCanvasHandoffMessageID(ev.TenantID, ev.WireID, ev.OperationID)
		freshCount := 0
		replayCount := 0
		for i := 0; i < workers; i++ {
			if errs[i] != nil {
				t.Fatalf("worker %d err = %v", i, errs[i])
			}
			if receipts[i].MessageID != wantMsgID {
				t.Fatalf("worker %d MessageID = %q, want %q", i, receipts[i].MessageID, wantMsgID)
			}
			if receipts[i].AlreadyDispatched {
				replayCount++
			} else {
				freshCount++
			}
		}
		if freshCount != 1 || replayCount != workers-1 {
			t.Fatalf("freshCount=%d replayCount=%d, want 1 fresh and %d replays", freshCount, replayCount, workers-1)
		}
		backend.mu.Lock()
		gotMsgs := len(backend.messages["room-dst"])
		backend.mu.Unlock()
		if gotMsgs != 1 {
			t.Fatalf("committed messages = %d, want 1", gotMsgs)
		}
	})
}

// TestHandoffWireDistinctEventNotDroppedWhenPhase2ExceedsLease verifies P2-1:
// when Event A legitimately stays in Phase 2 longer than the queued lease TTL
// on Engine 1 and Engine 2 delivers a DISTINCT Event B on the same wire,
// Event B MUST NOT reclaim Event A's queued run; BOTH Event A and Event B MUST
// be persisted and delivered with 0 silent drops.
func TestHandoffWireDistinctEventNotDroppedWhenPhase2ExceedsLease(t *testing.T) {
	const leaseTTL = 60 * time.Millisecond
	tenantID := "ten_r7_distinct_p2_slow"
	scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
	dataRoot := t.TempDir()
	now := time.Now().UTC()

	reader := newWindowedAuthorizerReader()
	reader.setRaw(tenantID, RawState{
		Rooms: []RoomRecord{
			{ID: "room-src", Name: "Source", UpdatedAt: now},
			{ID: "room-dst", Name: "Target", UpdatedAt: now},
		},
	})
	reader.setAuthorized(scope, RoomNodeID("room-src"), true)
	reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

	var (
		mu             sync.Mutex
		dispatchedOps  = make(map[string]int)
		eventAInP2     = make(chan struct{})
		releaseEventA  = make(chan struct{})
		dispatchedMsgs atomic.Int32
	)

	dispatchCB := func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
		dispatchedMsgs.Add(1)
		mu.Lock()
		dispatchedOps[ev.OperationID]++
		mu.Unlock()
		return HandoffDispatchReceipt{
			MessageID:    opsCanvasHandoffMessageID(ev.TenantID, ev.WireID, ev.OperationID),
			TargetRoomID: ev.Target.ID,
			DispatchedAt: time.Now().UTC(),
		}, nil
	}

	svc1 := New(Config{
		Reader:                  reader,
		DataRoot:                dataRoot,
		HandoffDispatchCallback: dispatchCB,
		HandoffRiskAssessor: &fakeRiskAssessor{
			fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
				close(eventAInP2)
				<-releaseEventA
				return HandoffRiskDecision{}, nil
			},
		},
	})
	svc1.handoff.queuedRunLeaseTimeout = leaseTTL

	svc2 := New(Config{
		Reader:                  reader,
		DataRoot:                dataRoot,
		HandoffDispatchCallback: dispatchCB,
		HandoffRiskAssessor:     &fakeRiskAssessor{},
	})
	svc2.handoff.queuedRunLeaseTimeout = leaseTTL

	created, err := svc1.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver every distinct event",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	eventA := HandoffTriggerEvent{
		TenantID:      tenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-distinct-a",
	}
	eventB := HandoffTriggerEvent{
		TenantID:      tenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-distinct-b",
	}
	opA := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, eventA.SourceEventID, "")
	opB := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, eventB.SourceEventID, "")

	type trigRes struct {
		recs []HandoffRunReceipt
		err  error
	}
	doneA := make(chan trigRes, 1)
	go func() {
		recs, tErr := svc1.TriggerHandoff(context.Background(), eventA)
		doneA <- trigRes{recs: recs, err: tErr}
	}()

	<-eventAInP2
	// Event A legitimately holds Phase 2 longer than leaseTTL.
	time.Sleep(leaseTTL + 35*time.Millisecond)

	// Engine 2 delivers DISTINCT Event B on the exact same wire while Event A's
	// lease has expired. Event B MUST leave Event A's queued run untouched!
	recsB, errB := svc2.TriggerHandoff(context.Background(), eventB)
	if errB != nil || len(recsB) != 1 || recsB[0].Status != HandoffRunStatusDispatched || recsB[0].OperationID != opB {
		t.Fatalf("Event B = (%+v, %v), want 1 dispatched (%s)", recsB, errB, opB)
	}

	// Now Event A finishes Phase 2 and enters Phase 3 -> MUST dispatch cleanly!
	close(releaseEventA)
	resA := <-doneA
	if resA.err != nil || len(resA.recs) != 1 || resA.recs[0].Status != HandoffRunStatusDispatched || resA.recs[0].OperationID != opA {
		t.Fatalf("Event A was dropped or failed: (%+v, %v), want 1 dispatched (%s)", resA.recs, resA.err, opA)
	}

	mu.Lock()
	countA := dispatchedOps[opA]
	countB := dispatchedOps[opB]
	mu.Unlock()
	if countA != 1 || countB != 1 || dispatchedMsgs.Load() != 2 {
		t.Fatalf("expected both Event A and Event B dispatched once (total=2), got A=%d B=%d total=%d", countA, countB, dispatchedMsgs.Load())
	}

	// Verify both runs are persisted as dispatched on disk.
	if err := svc1.store.withWireLock(tenantID, func() error {
		st, rErr := svc1.store.readHandoffStateUnlocked(tenantID)
		if rErr != nil {
			return rErr
		}
		idx := findWireIndexByID(st.Wires, created.Wire.WireID)
		if idx < 0 || len(st.Wires[idx].Runs) != 2 {
			t.Fatalf("expected 2 persisted dispatched runs, got %+v", st.Wires[idx].Runs)
		}
		for _, r := range st.Wires[idx].Runs {
			if r.Status != HandoffRunStatusDispatched {
				t.Fatalf("run %s status = %s, want dispatched", r.OperationID, r.Status)
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("inspect persisted runs: %v", err)
	}
}

// r5PersistedHandoffRun matches the exact JSON schema of an R5 (df77c98363)
// binary's persistedHandoffRun (omitting R6-only queued_* fields while
// preserving claimToken/claimExpiresAt).
type r5PersistedHandoffRun struct {
	OperationID             string                        `json:"operationId"`
	SourceEventID           string                        `json:"sourceEventId,omitempty"`
	Status                  HandoffRunStatus              `json:"status"`
	ChainID                 string                        `json:"chainId"`
	HopCount                int                           `json:"hopCount"`
	VisitedNodeIDs          []string                      `json:"visitedNodeIds,omitempty"`
	ZoneAttributionRecorded bool                          `json:"zone_attribution_recorded,omitempty"`
	ZoneBindings            []persistedHandoffZoneBinding `json:"zone_bindings,omitempty"`
	ApprovalRequestID       string                        `json:"approvalRequestId,omitempty"`
	ReasonCode              string                        `json:"reasonCode,omitempty"`
	Message                 string                        `json:"message,omitempty"`
	RiskFlags               []string                      `json:"riskFlags,omitempty"`
	WireConfigRevision      uint64                        `json:"wireConfigRevision,omitempty"`
	SnapshotSource          HandoffEndpoint               `json:"snapshotSource,omitempty"`
	SnapshotTarget          HandoffEndpoint               `json:"snapshotTarget,omitempty"`
	SnapshotTrigger         HandoffTrigger                `json:"snapshotTrigger,omitempty"`
	SnapshotDigest          string                        `json:"snapshotDigest,omitempty"`
	PromptRendered          string                        `json:"promptRendered,omitempty"`
	CreatedAt               time.Time                     `json:"createdAt"`
	UpdatedAt               time.Time                     `json:"updatedAt"`
	DispatchedAt            *time.Time                    `json:"dispatchedAt,omitempty"`
	CancelledAt             *time.Time                    `json:"cancelledAt,omitempty"`
	ClaimToken              string                        `json:"claimToken,omitempty"`
	ClaimOwner              string                        `json:"claimOwner,omitempty"`
	ClaimExpiresAt          *time.Time                    `json:"claimExpiresAt,omitempty"`
}

type r5PersistedHandoffWire struct {
	WireID                string                  `json:"wireId"`
	AccountID             string                  `json:"accountId"`
	HumanActorID          string                  `json:"humanActorId"`
	OperationID           string                  `json:"operationId,omitempty"`
	ConfigRevision        uint64                  `json:"configRevision,omitempty"`
	Source                HandoffEndpoint         `json:"source"`
	Target                HandoffEndpoint         `json:"target"`
	Trigger               HandoffTrigger          `json:"trigger"`
	HandoffPromptTemplate string                  `json:"handoffPromptTemplate"`
	RequireOwnerApproval  bool                    `json:"requireOwnerApproval"`
	Enabled               bool                    `json:"enabled"`
	MaxHops               int                     `json:"maxHops"`
	LastRunReceipt        *HandoffRunReceipt      `json:"lastRunReceipt,omitempty"`
	Runs                  []r5PersistedHandoffRun `json:"runs,omitempty"`
	CreatedAt             time.Time               `json:"createdAt"`
	UpdatedAt             time.Time               `json:"updatedAt"`
}

type r5PersistedHandoffWiresState struct {
	SchemaVersion      int                          `json:"schemaVersion"`
	TenantID           string                       `json:"tenantId"`
	Wires              []r5PersistedHandoffWire     `json:"wires"`
	ActiveLineage      []persistedActiveLineage     `json:"activeLineage,omitempty"`
	DispatchedMessages []persistedDispatchedMessage `json:"dispatchedMessages,omitempty"`
	DeletedTombstones  []persistedDeletedWire       `json:"deletedTombstones,omitempty"`
}

func readR5StateUnlocked(t *testing.T, path string) r5PersistedHandoffWiresState {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read R5 sidecar %s: %v", path, err)
	}
	var st r5PersistedHandoffWiresState
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("unmarshal R5 sidecar: %v", err)
	}
	return st
}

func writeR5StateUnlocked(t *testing.T, path string, st r5PersistedHandoffWiresState) {
	t.Helper()
	st.SchemaVersion = 1
	sort.Slice(st.Wires, func(i, j int) bool {
		if !st.Wires[i].CreatedAt.Equal(st.Wires[j].CreatedAt) {
			return st.Wires[i].CreatedAt.Before(st.Wires[j].CreatedAt)
		}
		return st.Wires[i].WireID < st.Wires[j].WireID
	})
	encoded, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		t.Fatalf("marshal R5 sidecar: %v", err)
	}
	encoded = append(encoded, '\n')
	if err := writeFileAtomic0600(path, encoded); err != nil {
		t.Fatalf("write R5 sidecar: %v", err)
	}
}

// simulateR5RollbackUnlocked executes the exact R5 (df77c98363) Phase 2 cancel
// rollback logic: find FIRST run by OperationID and delete it if status==queued.
func simulateR5RollbackUnlocked(t *testing.T, path, wireID, opID string, now time.Time) bool {
	t.Helper()
	st := readR5StateUnlocked(t, path)
	wireIdx := -1
	for i := range st.Wires {
		if st.Wires[i].WireID == wireID {
			wireIdx = i
			break
		}
	}
	if wireIdx < 0 {
		return false
	}
	w := &st.Wires[wireIdx]
	runIdx := -1
	for i := range w.Runs {
		if w.Runs[i].OperationID == opID {
			runIdx = i
			break
		}
	}
	if runIdx < 0 || w.Runs[runIdx].Status != HandoffRunStatusQueued {
		return false
	}
	w.Runs = append(w.Runs[:runIdx], w.Runs[runIdx+1:]...)
	w.LastRunReceipt = nil
	w.UpdatedAt = now
	writeR5StateUnlocked(t, path, st)
	return true
}

// simulateR5Phase3MatchesUnlocked checks whether an active R5 writer waking up
// into Phase 3 would treat opID as its own queued run and dispatch it.
func simulateR5Phase3MatchesUnlocked(t *testing.T, path, wireID, opID string) bool {
	t.Helper()
	st := readR5StateUnlocked(t, path)
	for _, w := range st.Wires {
		if w.WireID != wireID {
			continue
		}
		for _, r := range w.Runs {
			if r.OperationID == opID {
				return r.Status == HandoffRunStatusQueued
			}
		}
	}
	return false
}

// TestHandoffWireMixedVersionR5WriterRollingUpgrade verifies P2-2 Sub-bug A & B
// against exact R5 (df77c98363) writer semantics during a rolling upgrade.
func TestHandoffWireMixedVersionR5WriterRollingUpgrade(t *testing.T) {
	t.Run("sub_bug_a_r5_cancel_and_zombie_phase3_cannot_delete_or_hijack_r7_replacement", func(t *testing.T) {
		var (
			clockMu sync.Mutex
			now     = time.Date(2026, 12, 27, 18, 0, 0, 0, time.UTC)
		)
		getNow := func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return now
		}
		advance := func(d time.Duration) {
			clockMu.Lock()
			now = now.Add(d)
			clockMu.Unlock()
		}

		tenantID := "ten_r7_mixed_sub_a"
		scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
		dataRoot := t.TempDir()

		reader := newWindowedAuthorizerReader()
		reader.setRaw(tenantID, RawState{
			Rooms: []RoomRecord{
				{ID: "room-src", Name: "Source", UpdatedAt: getNow()},
				{ID: "room-dst", Name: "Target", UpdatedAt: getNow()},
			},
		})
		reader.setAuthorized(scope, RoomNodeID("room-src"), true)
		reader.setAuthorized(scope, RoomNodeID("room-dst"), true)

		var (
			dispatches  atomic.Int32
			r7EnteredP2 = make(chan struct{})
			r7ReleaseP2 = make(chan struct{})
			r7Phase2Hit atomic.Int32
		)

		svc := New(Config{
			Reader:   reader,
			DataRoot: dataRoot,
			HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{
					MessageID:    opsCanvasHandoffMessageID(ev.TenantID, ev.WireID, ev.OperationID),
					TargetRoomID: ev.Target.ID,
				}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{
				fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					if r7Phase2Hit.Add(1) == 1 {
						close(r7EnteredP2)
						<-r7ReleaseP2
					}
					return HandoffRiskDecision{}, nil
				},
			},
			Now: getNow,
		})
		svc.handoff.queuedRunLeaseTimeout = 5 * time.Second

		created, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-dst"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Mixed-version Sub-bug A test",
			RequireOwnerApproval:  boolPtr(false),
		})
		if err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}

		ev := HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-r5-stalled",
		}
		opID := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, ev.SourceEventID, "")
		storePath := svc.store.handoffWiresPath(tenantID)

		// Step 1: R5 writer persists a queued run at t=0 (no ClaimToken / QueuedAttemptID)
		// and stalls in Phase 2 past 5.1s.
		t0 := getNow()
		if err := svc.store.withWireLock(tenantID, func() error {
			st := readR5StateUnlocked(t, storePath)
			st.Wires[0].Runs = append(st.Wires[0].Runs, r5PersistedHandoffRun{
				OperationID:        opID,
				SourceEventID:      ev.SourceEventID,
				Status:             HandoffRunStatusQueued,
				ChainID:            "hchain_r5_orig",
				HopCount:           1,
				VisitedNodeIDs:     []string{RoomNodeID("room-src")},
				WireConfigRevision: 1,
				CreatedAt:          t0,
				UpdatedAt:          t0,
			})
			writeR5StateUnlocked(t, storePath, st)
			return nil
		}); err != nil {
			t.Fatalf("seed R5 queued run: %v", err)
		}

		// Step 2: At t=5.1s, R7 reclaims R5's expired queued run and enters Phase 2.
		advance(5100 * time.Millisecond)
		type trigRes struct {
			recs []HandoffRunReceipt
			err  error
		}
		doneR7 := make(chan trigRes, 1)
		go func() {
			recs, tErr := svc.TriggerHandoff(context.Background(), ev)
			doneR7 <- trigRes{recs: recs, err: tErr}
		}()
		<-r7EnteredP2

		// Step 3: While R7 is in Phase 2, the active R5 writer wakes up and tries
		// BOTH R5 Phase 3 matching AND R5 cancel rollback by OperationID alone!
		if err := svc.store.withWireLock(tenantID, func() error {
			if simulateR5Phase3MatchesUnlocked(t, storePath, created.Wire.WireID, opID) {
				t.Fatalf("R5 zombie Phase 3 falsely matched R7 replacement run for %s", opID)
			}
			if deleted := simulateR5RollbackUnlocked(t, storePath, created.Wire.WireID, opID, getNow()); deleted {
				t.Fatalf("R5 cancel rollback deleted R7 replacement run for %s", opID)
			}
			return nil
		}); err != nil {
			t.Fatalf("simulate R5 interference: %v", err)
		}

		// Step 4: Release R7 Phase 2 -> R7 replacement run MUST deliver cleanly once
		// and remove the temporary superseded sentinel!
		close(r7ReleaseP2)
		resR7 := <-doneR7
		if resR7.err != nil || len(resR7.recs) != 1 || resR7.recs[0].Status != HandoffRunStatusDispatched {
			t.Fatalf("R7 replacement delivery = (%+v, %v), want 1 dispatched", resR7.recs, resR7.err)
		}
		if got := dispatches.Load(); got != 1 {
			t.Fatalf("dispatches = %d, want 1", got)
		}

		if err := svc.store.withWireLock(tenantID, func() error {
			st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
			if rErr != nil {
				return rErr
			}
			if len(st.Wires[0].Runs) != 1 || st.Wires[0].Runs[0].Status != HandoffRunStatusDispatched {
				t.Fatalf("expected strictly 1 clean dispatched run after Phase 3, got %+v", st.Wires[0].Runs)
			}
			return nil
		}); err != nil {
			t.Fatalf("inspect post-Phase-3 state: %v", err)
		}
	})

	t.Run("sub_bug_b_r5_unrelated_wire_rewrite_does_not_strand_inflight_queued_run", func(t *testing.T) {
		for _, stripClaimFieldsToo := range []bool{false, true} {
			name := "r5_strips_r6_only_fields"
			if stripClaimFieldsToo {
				name = "legacy_strips_all_attempt_fields"
			}
			t.Run(name, func(t *testing.T) {
				now := time.Date(2026, 12, 27, 18, 30, 0, 0, time.UTC)
				tenantID := "ten_r7_mixed_sub_b_" + name
				scope := Scope{AccountID: "acc_1", TenantID: tenantID, HumanActorID: "human_1"}
				dataRoot := t.TempDir()

				reader := newWindowedAuthorizerReader()
				reader.setRaw(tenantID, RawState{
					Rooms: []RoomRecord{
						{ID: "room-a-src", Name: "A Src", UpdatedAt: now},
						{ID: "room-a-dst", Name: "A Dst", UpdatedAt: now},
						{ID: "room-b-src", Name: "B Src", UpdatedAt: now},
						{ID: "room-b-dst", Name: "B Dst", UpdatedAt: now},
					},
				})
				for _, rid := range []string{"room-a-src", "room-a-dst", "room-b-src", "room-b-dst"} {
					reader.setAuthorized(scope, RoomNodeID(rid), true)
				}

				var (
					dispatchesA atomic.Int32
					enteredP2A  = make(chan struct{})
					releaseP2A  = make(chan struct{})
				)
				svc := New(Config{
					Reader:   reader,
					DataRoot: dataRoot,
					HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
						dispatchesA.Add(1)
						return HandoffDispatchReceipt{
							MessageID:    opsCanvasHandoffMessageID(ev.TenantID, ev.WireID, ev.OperationID),
							TargetRoomID: ev.Target.ID,
						}, nil
					},
					HandoffRiskAssessor: &fakeRiskAssessor{
						fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
							close(enteredP2A)
							<-releaseP2A
							return HandoffRiskDecision{}, nil
						},
					},
					Now: func() time.Time { return now },
				})

				wireA, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Wire A in-flight during R5 Wire B write",
					RequireOwnerApproval:  boolPtr(false),
				})
				if err != nil {
					t.Fatalf("create wireA: %v", err)
				}
				wireB, err := svc.CreateHandoffWire(context.Background(), scope, CreateHandoffWireInput{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b-src"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-b-dst"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Wire B mutated by R5",
					RequireOwnerApproval:  boolPtr(false),
				})
				if err != nil {
					t.Fatalf("create wireB: %v", err)
				}

				type trigRes struct {
					recs []HandoffRunReceipt
					err  error
				}
				doneA := make(chan trigRes, 1)
				go func() {
					recs, tErr := svc.TriggerHandoff(context.Background(), HandoffTriggerEvent{
						TenantID:      tenantID,
						Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-a-src"},
						Trigger:       HandoffTriggerOnComplete,
						SourceEventID: "evt-wire-a-inflight",
					})
					doneA <- trigRes{recs: recs, err: tErr}
				}()
				<-enteredP2A

				// Simulate R5 reading the store into R5's struct (dropping all R6-only
				// queued_* JSON fields), mutating unrelated Wire B, and saving back!
				storePath := svc.store.handoffWiresPath(tenantID)
				if err := svc.store.withWireLock(tenantID, func() error {
					st := readR5StateUnlocked(t, storePath)
					for i := range st.Wires {
						if st.Wires[i].WireID == wireB.Wire.WireID {
							st.Wires[i].HandoffPromptTemplate = "Wire B updated by R5"
							st.Wires[i].UpdatedAt = now.Add(time.Second)
						}
						if stripClaimFieldsToo && st.Wires[i].WireID == wireA.Wire.WireID {
							for j := range st.Wires[i].Runs {
								st.Wires[i].Runs[j].ClaimToken = ""
								st.Wires[i].Runs[j].ClaimExpiresAt = nil
							}
						}
					}
					writeR5StateUnlocked(t, storePath, st)
					return nil
				}); err != nil {
					t.Fatalf("simulate R5 unrelated rewrite: %v", err)
				}

				// Confirm R6-only fields were genuinely stripped on disk before Phase 3!
				if err := svc.store.withWireLock(tenantID, func() error {
					st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
					if rErr != nil {
						return rErr
					}
					idx := findWireIndexByID(st.Wires, wireA.Wire.WireID)
					if idx < 0 || len(st.Wires[idx].Runs) != 1 {
						t.Fatalf("expected 1 queued run on wireA, got %+v", st.Wires[idx].Runs)
					}
					if st.Wires[idx].Runs[0].QueuedAttemptID != "" || st.Wires[idx].Runs[0].QueuedLeaseExpiresAt != nil {
						t.Fatalf("expected R5 rewrite to strip R6-only queued_* fields, got %+v", st.Wires[idx].Runs[0])
					}
					if !stripClaimFieldsToo && (st.Wires[idx].Runs[0].ClaimToken == "" || st.Wires[idx].Runs[0].ClaimExpiresAt == nil) {
						t.Fatalf("expected R5 rewrite to preserve R5-compatible claimToken/claimExpiresAt, got %+v", st.Wires[idx].Runs[0])
					}
					return nil
				}); err != nil {
					t.Fatalf("verify stripped fields: %v", err)
				}

				// Unblock Wire A Phase 2 -> MUST NOT be stranded and MUST deliver cleanly!
				close(releaseP2A)
				resA := <-doneA
				if resA.err != nil || len(resA.recs) != 1 || resA.recs[0].Status != HandoffRunStatusDispatched {
					t.Fatalf("Wire A stranded after R5 rewrite: (%+v, %v), want 1 dispatched", resA.recs, resA.err)
				}
				if got := dispatchesA.Load(); got != 1 {
					t.Fatalf("dispatchesA = %d, want 1", got)
				}
			})
		}
	})
}
