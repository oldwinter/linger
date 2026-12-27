package opscanvas

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestHandoffWireR8SupersededSentinelRetentionUnder200Cap verifies P2-1:
// while an R7 replacement run reclaimed from a lagging R5 writer remains in
// status=queued, adding 199 or 200+ (e.g. 205) newer terminal receipts in one
// batch or across separate calls MUST NOT evict the cancelled superseded
// sentinel under the 200-cap terminal retention policy. Once the replacement
// leaves status=queued, the sentinel is no longer exempt and is cleaned up /
// evicted normally so wire run history stays strictly bounded.
func TestHandoffWireR8SupersededSentinelRetentionUnder200Cap(t *testing.T) {
	t.Run("single_batch_199_and_205_newer_terminal_receipts_preserve_sentinel_while_queued", func(t *testing.T) {
		for _, newerTerminalCount := range []int{199, 205} {
			name := fmt.Sprintf("newer_%d", newerTerminalCount)
			t.Run(name, func(t *testing.T) {
				runR8SentinelRetentionEndToEndTest(t, name, newerTerminalCount, true)
			})
		}
	})

	t.Run("separate_calls_205_newer_terminal_receipts_preserve_sentinel_while_queued", func(t *testing.T) {
		runR8SentinelRetentionEndToEndTest(t, "separate_205", 205, false)
	})

	t.Run("sentinel_exemption_lifecycle_and_last_run_receipt_isolation", func(t *testing.T) {
		base := time.Date(2026, 12, 27, 20, 0, 0, 0, time.UTC)
		cancelledAt := base.Add(5 * time.Second)

		makeTerminalRuns := func(count int, startAt time.Time) []persistedHandoffRun {
			out := make([]persistedHandoffRun, 0, count)
			for i := 0; i < count; i++ {
				ts := startAt.Add(time.Duration(i+1) * time.Second)
				out = append(out, persistedHandoffRun{
					OperationID:   fmt.Sprintf("hwop_term_%03d", i),
					SourceEventID: fmt.Sprintf("evt_term_%03d", i),
					Status:        HandoffRunStatusDispatched,
					CreatedAt:     ts,
					UpdatedAt:     ts,
				})
			}
			return out
		}

		// 1. Active queued replacement matching by OperationID exempts sentinel
		// even with 205 newer terminal runs, and sorts sentinel ahead even on
		// equal CreatedAt.
		for _, tc := range []struct {
			name        string
			sentinelOp  string
			sentinelEvt string
			replaceOp   string
			replaceEvt  string
			replaceAt   time.Time
		}{
			{
				name:        "matched_by_operation_id",
				sentinelOp:  "hwop_target_a",
				sentinelEvt: "evt_target_a",
				replaceOp:   "hwop_target_a",
				replaceEvt:  "evt_target_a",
				replaceAt:   base.Add(5 * time.Second),
			},
			{
				name:        "matched_by_operation_id_equal_created_at_tiebreaker",
				sentinelOp:  "hwop_target_tie",
				sentinelEvt: "evt_target_tie",
				replaceOp:   "hwop_target_tie",
				replaceEvt:  "evt_target_tie",
				replaceAt:   base,
			},
			{
				name:        "matched_by_source_event_id_distinct_operation_id",
				sentinelOp:  "hwop_old_r5",
				sentinelEvt: "evt_shared_source",
				replaceOp:   "hwop_new_r7",
				replaceEvt:  "evt_shared_source",
				replaceAt:   base.Add(5 * time.Second),
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				sentinel := persistedHandoffRun{
					OperationID:   tc.sentinelOp,
					SourceEventID: tc.sentinelEvt,
					Status:        HandoffRunStatusCancelled,
					ReasonCode:    handoffReasonQueuedLeaseSuperseded,
					CreatedAt:     base,
					UpdatedAt:     base.Add(5 * time.Second),
					CancelledAt:   &cancelledAt,
				}
				replacement := persistedHandoffRun{
					OperationID:   tc.replaceOp,
					SourceEventID: tc.replaceEvt,
					Status:        HandoffRunStatusQueued,
					CreatedAt:     tc.replaceAt,
					UpdatedAt:     base.Add(5 * time.Second),
				}
				runs := append([]persistedHandoffRun{replacement, sentinel}, makeTerminalRuns(205, base.Add(10*time.Second))...)
				trimmed := trimPersistedHandoffRuns(runs, MaxTerminalHandoffRunsRetained)

				// Expect 200 terminal runs + 1 queued replacement + 1 protected sentinel.
				if len(trimmed) != MaxTerminalHandoffRunsRetained+2 {
					t.Fatalf("len(trimmed) = %d, want %d", len(trimmed), MaxTerminalHandoffRunsRetained+2)
				}
				sentinelIdx, replaceIdx := -1, -1
				for i, r := range trimmed {
					if isQueuedLeaseSupersededSentinel(r) && r.OperationID == tc.sentinelOp {
						sentinelIdx = i
					}
					if r.OperationID == tc.replaceOp && r.Status == HandoffRunStatusQueued {
						replaceIdx = i
					}
				}
				if sentinelIdx < 0 || replaceIdx < 0 {
					t.Fatalf("missing sentinel (%d) or replacement (%d) after trim", sentinelIdx, replaceIdx)
				}
				if sentinelIdx >= replaceIdx {
					t.Fatalf("expected sentinel (%d) strictly ahead of replacement (%d)", sentinelIdx, replaceIdx)
				}

				// recomputeWireLastRunReceipt must never pick the sentinel.
				w := &persistedHandoffWire{Runs: trimmed}
				recomputeWireLastRunReceipt(w)
				if w.LastRunReceipt == nil {
					t.Fatalf("expected non-nil LastRunReceipt")
				}
				if w.LastRunReceipt.ReasonCode == handoffReasonQueuedLeaseSuperseded {
					t.Fatalf("LastRunReceipt leaked superseded sentinel: %+v", w.LastRunReceipt)
				}
				if w.LastRunReceipt.OperationID != "hwop_term_204" {
					t.Fatalf("LastRunReceipt.OperationID = %q, want hwop_term_204", w.LastRunReceipt.OperationID)
				}
			})
		}

		// 2. If only a superseded sentinel remains, recomputeWireLastRunReceipt
		// returns nil (never leaks sentinel as LastRunReceipt).
		sentinelOnly := &persistedHandoffWire{
			Runs: []persistedHandoffRun{
				{
					OperationID:   "hwop_only_sentinel",
					SourceEventID: "evt_only_sentinel",
					Status:        HandoffRunStatusCancelled,
					ReasonCode:    handoffReasonQueuedLeaseSuperseded,
					CreatedAt:     base,
					UpdatedAt:     base.Add(5 * time.Second),
					CancelledAt:   &cancelledAt,
				},
			},
		}
		recomputeWireLastRunReceipt(sentinelOnly)
		if sentinelOnly.LastRunReceipt != nil {
			t.Fatalf("expected nil LastRunReceipt when only sentinel remains, got %+v", sentinelOnly.LastRunReceipt)
		}

		// 3. Once the replacement leaves status=queued (any non-queued status or
		// removed), the sentinel is no longer exempt and is evicted normally
		// under the 200-cap (zero unbounded growth).
		nonQueuedStatuses := []struct {
			name   string
			status HandoffRunStatus
			remove bool
		}{
			{name: "dispatched", status: HandoffRunStatusDispatched},
			{name: "awaiting_approval", status: HandoffRunStatusAwaitingApproval},
			{name: "cancelled", status: HandoffRunStatusCancelled},
			{name: "failed", status: HandoffRunStatusFailed},
			{name: "blocked_cycle", status: HandoffRunStatusBlockedCycle},
			{name: "blocked_max_hops", status: HandoffRunStatusBlockedMaxHops},
			{name: "removed", remove: true},
		}
		for _, tc := range nonQueuedStatuses {
			t.Run("evicted_when_"+tc.name, func(t *testing.T) {
				sentinel := persistedHandoffRun{
					OperationID:   "hwop_done_a",
					SourceEventID: "evt_done_a",
					Status:        HandoffRunStatusCancelled,
					ReasonCode:    handoffReasonQueuedLeaseSuperseded,
					CreatedAt:     base,
					UpdatedAt:     base.Add(5 * time.Second),
					CancelledAt:   &cancelledAt,
				}
				runs := []persistedHandoffRun{sentinel}
				if !tc.remove {
					runs = append(runs, persistedHandoffRun{
						OperationID:   "hwop_done_a",
						SourceEventID: "evt_done_a",
						Status:        tc.status,
						CreatedAt:     base.Add(5 * time.Second),
						UpdatedAt:     base.Add(6 * time.Second),
					})
				}
				runs = append(runs, makeTerminalRuns(200, base.Add(10*time.Second))...)
				trimmed := trimPersistedHandoffRuns(runs, MaxTerminalHandoffRunsRetained)
				for _, r := range trimmed {
					if isQueuedLeaseSupersededSentinel(r) {
						t.Fatalf("expected superseded sentinel evicted when replacement is %s, still present: %+v", tc.name, r)
					}
				}
				wantMax := MaxTerminalHandoffRunsRetained
				if tc.status == HandoffRunStatusAwaitingApproval {
					wantMax++
				}
				if len(trimmed) != wantMax {
					t.Fatalf("len(trimmed) = %d, want %d", len(trimmed), wantMax)
				}
			})
		}
	})
}

func runR8SentinelRetentionEndToEndTest(t *testing.T, suffix string, newerTerminalCount int, singleBatch bool) {
	t.Helper()

	var (
		clockMu sync.Mutex
		now     = time.Date(2026, 12, 27, 21, 0, 0, 0, time.UTC)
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

	tenantID := "ten_r8_sentinel_" + suffix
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
		dispatchesA     atomic.Int32
		totalMsgs       atomic.Int32
		r7EnteredP2     = make(chan struct{})
		r7ReleaseP2     = make(chan struct{})
		r7ReleaseP2Once sync.Once
		targetOpID      string
		targetOpMu      sync.Mutex
	)
	releaseR7Phase2 := func() {
		r7ReleaseP2Once.Do(func() {
			close(r7ReleaseP2)
		})
	}

	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			totalMsgs.Add(1)
			targetOpMu.Lock()
			isTarget := ev.OperationID == targetOpID
			targetOpMu.Unlock()
			if isTarget {
				dispatchesA.Add(1)
			}
			return HandoffDispatchReceipt{
				MessageID:    opsCanvasHandoffMessageID(ev.TenantID, ev.WireID, ev.OperationID),
				TargetRoomID: ev.Target.ID,
			}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{
			fn: func(_ context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
				targetOpMu.Lock()
				isTarget := req.OperationID == targetOpID
				targetOpMu.Unlock()
				if isTarget {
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
		HandoffPromptTemplate: "R8 sentinel retention test",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	evA := HandoffTriggerEvent{
		TenantID:      tenantID,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-r8-target-a",
	}
	opA := deriveTriggerOperationID(created.Wire.WireID, HandoffTriggerOnComplete, evA.SourceEventID, "")
	targetOpMu.Lock()
	targetOpID = opA
	targetOpMu.Unlock()
	storePath := svc.store.handoffWiresPath(tenantID)

	// Step 1: Simulated R5 writer persists a queued run for A at t=0 and stalls >5s.
	t0 := getNow()
	if err := svc.store.withWireLock(tenantID, func() error {
		st := readR5StateUnlocked(t, storePath)
		st.Wires[0].Runs = append(st.Wires[0].Runs, r5PersistedHandoffRun{
			OperationID:        opA,
			SourceEventID:      evA.SourceEventID,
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

	// Step 2: At t=+5.1s, R7 reclaims R5's expired queued run (writing the
	// superseded sentinel + queued replacement A) and pauses in Phase 2.
	advance(5100 * time.Millisecond)
	type trigRes struct {
		recs []HandoffRunReceipt
		err  error
	}
	doneA := make(chan trigRes, 1)
	go func() {
		recs, tErr := svc.TriggerHandoff(context.Background(), evA)
		doneA <- trigRes{recs: recs, err: tErr}
	}()
	defer func() {
		releaseR7Phase2()
	}()
	<-r7EnteredP2

	// Step 3: While replacement A remains status=queued, record newerTerminalCount
	// newer terminal receipts on the SAME wire (blocked_max_hops terminal receipts
	// in Phase 1, advancing clock by 1ms each so they are strictly newer than the
	// sentinel while keeping replacement A within its 5s lease!).
	// Note: 205 * 1ms = 205ms << 5s lease TTL.
	makeNewerTerminalEvent := func(idx int) HandoffTriggerEvent {
		return HandoffTriggerEvent{
			TenantID:      tenantID,
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room-src"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: fmt.Sprintf("evt-r8-term-%03d", idx),
			Lineage: &HandoffLineage{
				ChainID:        fmt.Sprintf("hchain_term_%03d", idx),
				HopCount:       DefaultHandoffHops,
				VisitedNodeIDs: []string{RoomNodeID("room-src")},
			},
		}
	}

	if singleBatch {
		advance(10 * time.Millisecond)
		batch := make([]HandoffTriggerEvent, newerTerminalCount)
		for i := 0; i < newerTerminalCount; i++ {
			batch[i] = makeNewerTerminalEvent(i)
		}
		recs, batchErr := svc.handoff.TriggerHandoffEvents(context.Background(), batch)
		if batchErr != nil || len(recs) != newerTerminalCount {
			t.Fatalf("TriggerHandoffEvents(%d) = (len=%d, %v), want %d receipts", newerTerminalCount, len(recs), batchErr, newerTerminalCount)
		}
	} else {
		for i := 0; i < newerTerminalCount; i++ {
			advance(time.Millisecond)
			recs, callErr := svc.TriggerHandoff(context.Background(), makeNewerTerminalEvent(i))
			if callErr != nil || len(recs) != 1 || recs[0].Status != HandoffRunStatusBlockedMaxHops {
				t.Fatalf("separate call %d = (%+v, %v), want 1 blocked_max_hops", i, recs, callErr)
			}
			if i == 198 {
				assertSentinelProtectsQueuedRun(t, svc, tenantID, created.Wire.WireID, opA)
			}
		}
	}

	// Step 4: Verify the superseded sentinel is STILL intact ahead of replacement A,
	// LastRunReceipt never leaked the sentinel, and lagging R5 cannot match or delete A!
	assertSentinelProtectsQueuedRun(t, svc, tenantID, created.Wire.WireID, opA)

	if err := svc.store.withWireLock(tenantID, func() error {
		if simulateR5Phase3MatchesUnlocked(t, storePath, created.Wire.WireID, opA) {
			t.Fatalf("R5 zombie Phase 3 falsely matched queued replacement %s after %d terminal receipts", opA, newerTerminalCount)
		}
		if deleted := simulateR5RollbackUnlocked(t, storePath, created.Wire.WireID, opA, getNow()); deleted {
			t.Fatalf("R5 lagging cancellation deleted R7 queued replacement %s after %d terminal receipts", opA, newerTerminalCount)
		}
		return nil
	}); err != nil {
		t.Fatalf("simulate R5 interference: %v", err)
	}

	// Step 5: Release R7 Phase 2 -> replacement A MUST deliver cleanly once,
	// and the superseded sentinel MUST be removed afterwards.
	releaseR7Phase2()
	resA := <-doneA
	if resA.err != nil || len(resA.recs) != 1 || resA.recs[0].Status != HandoffRunStatusDispatched {
		t.Fatalf("R7 replacement delivery = (%+v, %v), want 1 dispatched", resA.recs, resA.err)
	}
	if got := dispatchesA.Load(); got != 1 {
		t.Fatalf("replacement A dispatches = %d, want 1", got)
	}
	if got := totalMsgs.Load(); got != 1 {
		t.Fatalf("total dispatches = %d, want 1", got)
	}

	if err := svc.store.withWireLock(tenantID, func() error {
		st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
		if rErr != nil {
			return rErr
		}
		wire := st.Wires[0]
		for _, r := range wire.Runs {
			if isQueuedLeaseSupersededSentinel(r) {
				t.Fatalf("expected superseded sentinel removed after replacement A dispatched, found %+v", r)
			}
		}
		if len(wire.Runs) > MaxTerminalHandoffRunsRetained {
			t.Fatalf("post-dispatch runs = %d, exceeds cap %d", len(wire.Runs), MaxTerminalHandoffRunsRetained)
		}
		if wire.LastRunReceipt == nil || wire.LastRunReceipt.OperationID != opA || wire.LastRunReceipt.Status != HandoffRunStatusDispatched {
			t.Fatalf("post-dispatch LastRunReceipt = %+v, want dispatched %s", wire.LastRunReceipt, opA)
		}
		return nil
	}); err != nil {
		t.Fatalf("inspect post-dispatch state: %v", err)
	}
}

func assertSentinelProtectsQueuedRun(t *testing.T, svc *Service, tenantID, wireID, opID string) {
	t.Helper()
	if err := svc.store.withWireLock(tenantID, func() error {
		st, rErr := svc.store.readHandoffStateUnlocked(tenantID)
		if rErr != nil {
			return rErr
		}
		idx := findWireIndexByID(st.Wires, wireID)
		if idx < 0 {
			t.Fatalf("wire %s not found", wireID)
		}
		w := st.Wires[idx]
		sentinelIdx, queuedIdx := -1, -1
		for i, r := range w.Runs {
			if r.OperationID != opID {
				continue
			}
			if isQueuedLeaseSupersededSentinel(r) && sentinelIdx < 0 {
				sentinelIdx = i
			}
			if r.Status == HandoffRunStatusQueued && queuedIdx < 0 {
				queuedIdx = i
			}
		}
		if sentinelIdx < 0 {
			t.Fatalf("superseded sentinel for %s was evicted while replacement is still queued (total runs=%d)", opID, len(w.Runs))
		}
		if queuedIdx < 0 {
			t.Fatalf("queued replacement for %s disappeared unexpectedly", opID)
		}
		if sentinelIdx >= queuedIdx {
			t.Fatalf("expected sentinel (%d) strictly ahead of queued replacement (%d)", sentinelIdx, queuedIdx)
		}
		if w.LastRunReceipt != nil && w.LastRunReceipt.ReasonCode == handoffReasonQueuedLeaseSuperseded {
			t.Fatalf("LastRunReceipt leaked superseded sentinel: %+v", w.LastRunReceipt)
		}
		return nil
	}); err != nil {
		t.Fatalf("inspect sentinel state: %v", err)
	}
}
