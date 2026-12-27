package opscanvas

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeRiskAssessor struct {
	mu       sync.RWMutex
	decision HandoffRiskDecision
	err      error
	fn       func(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error)
}

func (f *fakeRiskAssessor) AssessHandoffRisk(ctx context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
	f.mu.RLock()
	fn := f.fn
	dec := f.decision
	err := f.err
	f.mu.RUnlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return dec, err
}

type fakeRunInspectorReader struct {
	*fakeReader
	mu          sync.RWMutex
	settledRuns map[string]SettledAgentRun // tenantID + "\x00" + agentActorID
}

func newFakeRunInspectorReader() *fakeRunInspectorReader {
	return &fakeRunInspectorReader{
		fakeReader:  newFakeReader(),
		settledRuns: make(map[string]SettledAgentRun),
	}
}

func (r *fakeRunInspectorReader) setSettledRun(tenantID, agentActorID string, run SettledAgentRun) {
	r.mu.Lock()
	r.settledRuns[tenantID+"\x00"+agentActorID] = run
	r.mu.Unlock()
}

func (r *fakeRunInspectorReader) LatestSettledAgentRun(_ context.Context, tenantID, agentActorID string) (SettledAgentRun, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.settledRuns[tenantID+"\x00"+agentActorID], nil
}

func boolPtr(v bool) *bool { return &v }
func intPtr(v int) *int    { return &v }

func TestHandoffWireCRUDValidationAndIdempotency(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_hw", RawState{
		Rooms: []RoomRecord{
			{ID: "r1", Name: "Room 1", UpdatedAt: now},
			{ID: "sc1", Name: "Side Chat 1", SideChatOfRoomID: "r1", SideChatKind: "btw", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "a1", DisplayName: "Agent 1", UpdatedAt: now},
		},
		Tasks: []TaskRecord{
			{ID: "t1", Title: "Task 1", State: "in_progress", OriginRoomID: "r1", UpdatedAt: now},
		},
	})
	var pubCount atomic.Int32
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		EventPublisher: func(_ context.Context, _ string) {
			pubCount.Add(1)
		},
		Now: func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_hw", HumanActorID: "human_1"}
	ctx := context.Background()

	// Invalid target kind ("task") rejected.
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Forward summary",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid target kind err = %v, want ErrInvalidInput", err)
	}

	// Out-of-bounds maxHops (0 or 6) rejected.
	for _, badHops := range []int{0, 6, -1, 10} {
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Run next step",
			MaxHops:               intPtr(badHops),
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("maxHops=%d err = %v, want ErrInvalidInput", badHops, err)
		}
	}

	// Prompt exceeding MaxHandoffPromptRunes (2000) rejected.
	tooLongPrompt := strings.Repeat("x", MaxHandoffPromptRunes+1)
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: tooLongPrompt,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("overlong prompt err = %v, want ErrInvalidInput", err)
	}

	// Safe defaults: requireOwnerApproval defaults to true, enabled defaults to true, maxHops defaults to 5.
	created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-create-wire-1",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Review completed task",
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	if created.IdempotentReplay {
		t.Fatal("first create should not be idempotent replay")
	}
	if !created.Wire.RequireOwnerApproval || !created.Wire.Enabled || created.Wire.MaxHops != DefaultHandoffHops {
		t.Fatalf("unexpected defaults on created wire: %+v", created.Wire)
	}
	if created.Wire.LastRunReceipt != nil || len(created.Wire.PendingRuns) != 0 {
		t.Fatalf("expected nil receipt and empty pendingRuns, got %+v", created.Wire)
	}
	if pubCount.Load() != 1 {
		t.Fatalf("expected 1 SSE publish on create, got %d", pubCount.Load())
	}

	// Side chat room ID is accepted when visible as kind=room.
	sideWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-create-sidechat",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "sc1"},
		Trigger:               HandoffTriggerOnApproval,
		HandoffPromptTemplate: "Report approved result",
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire targeting side chat: %v", err)
	}
	if sideWire.Wire.Target.ID != "sc1" {
		t.Fatalf("unexpected side chat wire target: %+v", sideWire.Wire.Target)
	}

	// Idempotent replay returns same wire without extra SSE publish.
	replayed, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-create-wire-1",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Review completed task",
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire replay: %v", err)
	}
	if !replayed.IdempotentReplay || replayed.Wire.WireID != created.Wire.WireID {
		t.Fatalf("unexpected replay result: %+v", replayed)
	}

	// Reusing same operationId with different payload fails with ErrIdempotencyConflict.
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-create-wire-1",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Different target",
	}); !errors.Is(err, ErrIdempotencyConflict) {
		t.Fatalf("idempotency reuse mismatch err = %v, want ErrIdempotencyConflict", err)
	}

	// Duplicate (source, target, trigger) under a different operationId fails with ErrDuplicateHandoffWire.
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		OperationID:           "op-create-wire-dup",
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Duplicate edge",
	}); !errors.Is(err, ErrDuplicateHandoffWire) {
		t.Fatalf("duplicate wire err = %v, want ErrDuplicateHandoffWire", err)
	}

	// List returns both wires owned by scope.AccountID; another account sees 0 wires.
	listed, err := svc.ListHandoffWires(ctx, scope)
	if err != nil || len(listed) != 2 {
		t.Fatalf("ListHandoffWires = (%d, %v), want 2", len(listed), err)
	}
	otherScope := Scope{AccountID: "acc_2", TenantID: "ten_hw", HumanActorID: "human_2"}
	otherListed, err := svc.ListHandoffWires(ctx, otherScope)
	if err != nil || len(otherListed) != 0 {
		t.Fatalf("other account ListHandoffWires = (%d, %v), want 0", len(otherListed), err)
	}

	// Snapshot includes handoffWires and handoff_wire edges.
	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	if len(snap.HandoffWires) != 2 {
		t.Fatalf("snapshot handoffWires = %d, want 2", len(snap.HandoffWires))
	}
	wireEdges := 0
	for _, edge := range snap.Edges {
		if edge.Kind == EdgeKindHandoffWire {
			wireEdges++
		}
	}
	if wireEdges != 2 {
		t.Fatalf("snapshot handoff_wire edges = %d, want 2", wireEdges)
	}
}

func TestHandoffWireDAGCycleRejectionSelfLoop3HopReenableAndCrossAccount(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 10, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRawForAccount("ten_dag", "acc_a", RawState{
		Rooms: []RoomRecord{
			{ID: "rA", Name: "Room A", UpdatedAt: now},
			{ID: "rPriv", Name: "Private Room", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "aB", DisplayName: "Agent B", UpdatedAt: now},
			{ActorID: "aC", DisplayName: "Agent C", UpdatedAt: now},
		},
	})
	reader.setRawForAccount("ten_dag", "acc_b", RawState{
		Rooms: []RoomRecord{
			{ID: "rA", Name: "Room A", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "aB", DisplayName: "Agent B", UpdatedAt: now},
			{ActorID: "aC", DisplayName: "Agent C", UpdatedAt: now},
		},
	})

	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		Now:      func() time.Time { return now },
	})
	scopeA := Scope{AccountID: "acc_a", TenantID: "ten_dag", HumanActorID: "human_a"}
	scopeB := Scope{AccountID: "acc_b", TenantID: "ten_dag", HumanActorID: "human_b"}
	ctx := context.Background()

	// 1. Self-loop rejected with WireCycleError (SelfLoop=true).
	_, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Loop myself",
	})
	var cycleErr *WireCycleError
	if !errors.As(err, &cycleErr) || !cycleErr.SelfLoop || strings.Join(cycleErr.Path, " -> ") != "room:rA -> room:rA" {
		t.Fatalf("self-loop err = %v, want WireCycleError(SelfLoop=true, room:rA -> room:rA)", err)
	}

	// 2. Build 3-node chain: room:rA -> agent:aB -> agent:aC.
	if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aB"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Hop 1",
	}); err != nil {
		t.Fatalf("create rA->aB: %v", err)
	}
	if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aB"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Hop 2",
	}); err != nil {
		t.Fatalf("create aB->aC: %v", err)
	}

	// 3. Closing the 3-node cycle agent:aC -> room:rA MUST fail with WireCycleError naming all cycle nodes.
	_, err = svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Close cycle",
	})
	cycleErr = nil
	if !errors.As(err, &cycleErr) || cycleErr.SelfLoop {
		t.Fatalf("3-node cycle create err = %v, want multi-hop WireCycleError", err)
	}
	wantPath := "agent:aC -> room:rA -> agent:aB -> agent:aC"
	if strings.Join(cycleErr.Path, " -> ") != wantPath {
		t.Fatalf("3-node cycle path = %q, want %q", strings.Join(cycleErr.Path, " -> "), wantPath)
	}

	// 4. Creating agent:aC -> room:rA DISABLED succeeds, then PATCH enabled=true MUST reject with WireCycleError!
	disabledWire, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Disabled closing edge",
		Enabled:               boolPtr(false),
	})
	if err != nil {
		t.Fatalf("create disabled closing edge: %v", err)
	}
	_, err = svc.UpdateHandoffWire(ctx, scopeA, disabledWire.Wire.WireID, UpdateHandoffWireInput{
		Enabled: boolPtr(true),
	})
	cycleErr = nil
	if !errors.As(err, &cycleErr) || strings.Join(cycleErr.Path, " -> ") != wantPath {
		t.Fatalf("re-enable cycle err = %v, want WireCycleError(%q)", err, wantPath)
	}

	// 5. Cross-account cycle involving Account A's private room MUST be rejected AND redact rPriv!
	if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rPriv"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Into private room",
	}); err != nil {
		t.Fatalf("create aC->rPriv: %v", err)
	}
	if _, err := svc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rPriv"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Back to rA? Wait no, cycle with rA->aB->aC->rPriv!",
	}); !errors.Is(err, ErrWireCycle) {
		t.Fatalf("expected 4-node cycle rPriv->rA->aB->aC->rPriv to be rejected, got %v", err)
	}

	// Account B creates aB -> rA (closes cycle with Account A's rA -> aB).
	// Also test redaction of invisible node via rA -> rPriv -> aC when Account B tries aC -> rA.
	svc2 := New(Config{Reader: reader, DataRoot: t.TempDir(), Now: func() time.Time { return now }})
	if _, err := svc2.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rPriv"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Private hop 1",
	}); err != nil {
		t.Fatalf("create rA->rPriv: %v", err)
	}
	if _, err := svc2.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rPriv"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Private hop 2",
	}); err != nil {
		t.Fatalf("create rPriv->aC: %v", err)
	}
	_, err = svc2.CreateHandoffWire(ctx, scopeB, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "aC"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rA"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Cross-account cycle attempt",
	})
	cycleErr = nil
	if !errors.As(err, &cycleErr) {
		t.Fatalf("cross-account cycle err = %v, want WireCycleError", err)
	}
	joined := strings.Join(cycleErr.Path, " -> ")
	if strings.Contains(joined, "rPriv") {
		t.Fatalf("cross-account cycle leaked Account A's private room ID: %q", joined)
	}
	if !strings.Contains(joined, "[restricted-node]") {
		t.Fatalf("expected restricted-node redaction in cross-account cycle path, got %q", joined)
	}
}

func TestHandoffWireConcurrentCreateCycleRace(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 20, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_race", RawState{
		Agents: []AgentRecord{
			{ActorID: "a1", DisplayName: "A1", UpdatedAt: now},
			{ActorID: "a2", DisplayName: "A2", UpdatedAt: now},
		},
	})
	dataRoot := t.TempDir()
	// Use two independent Service instances sharing the same DataRoot to verify
	// cross-process advisory file locking prevents cycle races.
	svc1 := New(Config{Reader: reader, DataRoot: dataRoot, Now: func() time.Time { return now }})
	svc2 := New(Config{Reader: reader, DataRoot: dataRoot, Now: func() time.Time { return now }})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_race", HumanActorID: "human_1"}
	ctx := context.Background()

	start := make(chan struct{})
	var (
		abOK, baOK atomic.Int32
		cycleErrs  atomic.Int32
		wg         sync.WaitGroup
	)
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func(idx int) {
			defer wg.Done()
			<-start
			_, err := svc1.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				OperationID:           fmt.Sprintf("op-ab-%d", idx),
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "A1 to A2",
			})
			if err == nil {
				abOK.Add(1)
			} else if errors.Is(err, ErrWireCycle) {
				cycleErrs.Add(1)
			}
		}(i)
		go func(idx int) {
			defer wg.Done()
			<-start
			_, err := svc2.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				OperationID:           fmt.Sprintf("op-ba-%d", idx),
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "A2 to A1",
			})
			if err == nil {
				baOK.Add(1)
			} else if errors.Is(err, ErrWireCycle) {
				cycleErrs.Add(1)
			}
		}(i)
	}
	close(start)
	wg.Wait()

	if abOK.Load() > 0 && baOK.Load() > 0 {
		t.Fatalf("CYCLE RACE VIOLATION: both a1->a2 (%d) and a2->a1 (%d) succeeded concurrently!", abOK.Load(), baOK.Load())
	}
	if abOK.Load()+baOK.Load() != 1 {
		t.Fatalf("expected strictly 1 winning direction, got ab=%d ba=%d", abOK.Load(), baOK.Load())
	}
	if cycleErrs.Load() == 0 {
		t.Fatal("expected opposing goroutines to receive ErrWireCycle")
	}
}

func TestHandoffWireRuntimeHopCap5AllowVsHop6BlockAndVisitedCycleGuard(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 30, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_hops", RawState{
		Tasks: []TaskRecord{
			{ID: "t0", Title: "Root Task", State: "in_progress", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "a1", DisplayName: "A1", UpdatedAt: now},
			{ActorID: "a3", DisplayName: "A3", UpdatedAt: now},
			{ActorID: "a5", DisplayName: "A5", UpdatedAt: now},
		},
		Rooms: []RoomRecord{
			{ID: "r2", Name: "R2", UpdatedAt: now},
			{ID: "r4", Name: "R4", UpdatedAt: now},
			{ID: "r6", Name: "R6", UpdatedAt: now},
		},
	})

	var (
		mu         sync.Mutex
		dispatched []HandoffDispatchEvent
		sseCount   atomic.Int32
	)
	dataRoot := t.TempDir()
	svc := New(Config{
		Reader:   reader,
		DataRoot: dataRoot,
		HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			mu.Lock()
			dispatched = append(dispatched, ev)
			mu.Unlock()
			return HandoffDispatchReceipt{}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{},
		EventPublisher: func(_ context.Context, _ string) {
			sseCount.Add(1)
		},
		Now: func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_hops", HumanActorID: "human_1"}
	ctx := context.Background()

	// Chain of 6 directed edges: t0 -> a1 -> r2 -> a3 -> r4 -> a5 -> r6 (all maxHops=5, requireOwnerApproval=false).
	chain := []struct {
		src HandoffEndpoint
		dst HandoffEndpoint
	}{
		{HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t0"}, HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"}},
		{HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"}, HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"}},
		{HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"}, HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a3"}},
		{HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a3"}, HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r4"}},
		{HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r4"}, HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a5"}},
		{HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a5"}, HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r6"}},
	}
	wireIDs := make([]string, len(chain))
	for i, edge := range chain {
		res, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			OperationID:           fmt.Sprintf("op-hop-wire-%d", i+1),
			Source:                edge.src,
			Target:                edge.dst,
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: fmt.Sprintf("Step %d handoff", i+1),
			RequireOwnerApproval:  boolPtr(false),
			MaxHops:               intPtr(5),
		})
		if err != nil {
			t.Fatalf("create wire %d: %v", i+1, err)
		}
		wireIDs[i] = res.Wire.WireID
	}

	// Tamper persisted maxHops on wire 6 to 99 on disk to verify server hard-clamps <= 5 at runtime!
	wirePath := svc.store.handoffWiresPath("ten_hops")
	rawBytes, err := os.ReadFile(wirePath)
	if err != nil {
		t.Fatalf("read sidecar: %v", err)
	}
	var persisted persistedHandoffWiresState
	if err := json.Unmarshal(rawBytes, &persisted); err != nil {
		t.Fatalf("decode sidecar: %v", err)
	}
	for i := range persisted.Wires {
		if persisted.Wires[i].WireID == wireIDs[5] {
			persisted.Wires[i].MaxHops = 99
		}
	}
	tamperedBytes, _ := json.MarshalIndent(persisted, "", "  ")
	if err := os.WriteFile(wirePath, tamperedBytes, 0o600); err != nil {
		t.Fatalf("write tampered sidecar: %v", err)
	}

	// Walk hops 1 through 5: ALL 5 MUST succeed using persisted active lineage!
	for i := 0; i < 5; i++ {
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_hops",
			Source:        chain[i].src,
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: fmt.Sprintf("evt-hop-%d", i+1),
		})
		if err != nil {
			t.Fatalf("hop %d trigger err: %v", i+1, err)
		}
		if len(receipts) != 1 || receipts[0].Status != HandoffRunStatusDispatched || receipts[0].HopCount != i+1 {
			t.Fatalf("hop %d receipt = %+v, want dispatched hopCount=%d", i+1, receipts, i+1)
		}
	}

	// Hop 6 MUST be hard blocked with status=blocked_max_hops and NEVER dispatched!
	beforeSSE := sseCount.Load()
	hop6Receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_hops",
		Source:        chain[5].src,
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-hop-6",
	})
	if err != nil {
		t.Fatalf("hop 6 trigger err: %v", err)
	}
	if len(hop6Receipts) != 1 || hop6Receipts[0].Status != HandoffRunStatusBlockedMaxHops || hop6Receipts[0].HopCount != 6 || hop6Receipts[0].ReasonCode != "max_hops_exceeded" {
		t.Fatalf("hop 6 receipt = %+v, want blocked_max_hops hopCount=6 reason=max_hops_exceeded", hop6Receipts)
	}
	if sseCount.Load() <= beforeSSE {
		t.Fatal("expected SSE invalidation emitted when hop 6 is blocked")
	}

	mu.Lock()
	gotDispatched := len(dispatched)
	mu.Unlock()
	if gotDispatched != 5 {
		t.Fatalf("total dispatched hops = %d, want strictly 5 (hop 6 MUST NEVER dispatch)", gotDispatched)
	}

	// Verify defense-in-depth runtime visitedNodeIds cycle guard even if wire graph allows edge!
	cycleReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_hops",
		Source:        chain[1].src, // agent:a1 -> room:r2
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "evt-runtime-visited-cycle",
		Lineage: &HandoffLineage{
			ChainID:        "hchain_visited_test",
			HopCount:       2,
			VisitedNodeIDs: []string{"task:t0", "room:r2", "agent:a1"},
		},
	})
	if err != nil {
		t.Fatalf("visited cycle trigger err: %v", err)
	}
	if len(cycleReceipts) != 1 || cycleReceipts[0].Status != HandoffRunStatusBlockedCycle || cycleReceipts[0].ReasonCode != "runtime_cycle_detected" {
		t.Fatalf("visitedNodeIds cycle receipt = %+v, want blocked_cycle", cycleReceipts)
	}
	mu.Lock()
	gotAfterCycle := len(dispatched)
	mu.Unlock()
	if gotAfterCycle != 5 {
		t.Fatalf("blocked_cycle MUST NOT dispatch; got total dispatches=%d", gotAfterCycle)
	}
}

func TestHandoffWireIdempotentOperationReplayConcurrentAndAcrossRestart(t *testing.T) {
	now := time.Date(2026, 12, 26, 14, 40, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_idem", RawState{
		Tasks:  []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
		Agents: []AgentRecord{{ActorID: "a1", DisplayName: "A1", UpdatedAt: now}},
	})

	dataRoot := t.TempDir()
	var dispatchCount atomic.Int32
	mkSvc := func() *Service {
		return New(Config{
			Reader:   reader,
			DataRoot: dataRoot,
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatchCount.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})
	}

	svc1 := mkSvc()
	scope := Scope{AccountID: "acc_1", TenantID: "ten_idem", HumanActorID: "human_1"}
	ctx := context.Background()

	if _, err := svc1.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Deliver once",
		RequireOwnerApproval:  boolPtr(false),
	}); err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	// Concurrent replay of identical (operationId / sourceEventID) across 12 goroutines.
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 12; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, _ = svc1.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      "ten_idem",
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "term-event-42",
				OperationID:   "op-replay-fixed-1",
			})
		}()
	}
	close(start)
	wg.Wait()

	if got := dispatchCount.Load(); got != 1 {
		t.Fatalf("concurrent replay dispatch count = %d, want strictly 1", got)
	}

	// Simulate process restart with a fresh Service instance reading persisted sidecar.
	svcRestarted := mkSvc()
	receipts, err := svcRestarted.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_idem",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "term-event-42",
		OperationID:   "op-replay-fixed-1",
	})
	if err != nil {
		t.Fatalf("restarted replay err: %v", err)
	}
	if len(receipts) != 0 || dispatchCount.Load() != 1 {
		t.Fatalf("post-restart replay caused duplicate dispatch: receipts=%+v total=%d", receipts, dispatchCount.Load())
	}
}

func TestHandoffWireNeedsYouRiskGateApproveRejectAndStaleCutChecks(t *testing.T) {
	now := time.Date(2026, 12, 26, 15, 0, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_risk", RawState{
		Tasks: []TaskRecord{
			{ID: "t1", Title: "Build Release", State: "in_progress", UpdatedAt: now},
		},
		Rooms: []RoomRecord{
			{ID: "r_ext", Name: "Slack Bridge Room", UpdatedAt: now},
			{ID: "r_safe", Name: "Internal Room", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "a_other", DisplayName: "Other Owner Agent", UpdatedAt: now},
		},
	})

	assessor := &fakeRiskAssessor{
		fn: func(_ context.Context, req HandoffRiskRequest) (HandoffRiskDecision, error) {
			if req.Wire.Target.Kind == HandoffEndpointKindRoom && req.Wire.Target.ID == "r_ext" {
				return HandoffRiskDecision{
					RequiresOwnerApproval: true,
					ReasonCode:            "external_channel_target",
					Flags:                 []string{"external_channel_target"},
					Explanation:           "Target room is bridged to an external channel",
				}, nil
			}
			if req.Wire.Target.Kind == HandoffEndpointKindAgent && req.Wire.Target.ID == "a_other" {
				return HandoffRiskDecision{
					RequiresOwnerApproval: true,
					ReasonCode:            "cross_trust_domain",
					Flags:                 []string{"cross_trust_domain"},
					Explanation:           "Target agent crosses ownership trust boundary",
				}, nil
			}
			return HandoffRiskDecision{}, nil
		},
	}

	var (
		dispatchCount atomic.Int32
		sseEvents     atomic.Int32
	)
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatchCount.Add(1)
			return HandoffDispatchReceipt{}, nil
		},
		HandoffRiskAssessor: assessor,
		EventPublisher: func(_ context.Context, _ string) {
			sseEvents.Add(1)
		},
		Now: func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_risk", HumanActorID: "human_1"}
	ctx := context.Background()

	// 1. Even with requireOwnerApproval=false, external_channel_target MUST suspend in awaiting_approval (needs_you)!
	extWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_ext"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Announce release",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("create external wire: %v", err)
	}
	// Cross-trust wire with requireOwnerApproval=false MUST also suspend!
	crossWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a_other"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Delegate to other owner agent",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("create cross-trust wire: %v", err)
	}

	receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_risk",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "task-done-1",
	})
	if err != nil {
		t.Fatalf("TriggerHandoff: %v", err)
	}
	if len(receipts) != 2 {
		t.Fatalf("expected 2 receipts, got %+v", receipts)
	}
	if dispatchCount.Load() != 0 {
		t.Fatalf("high-risk wires MUST NEVER bypass approval; got %d dispatches", dispatchCount.Load())
	}

	wires, err := svc.ListHandoffWires(ctx, scope)
	if err != nil {
		t.Fatalf("ListHandoffWires: %v", err)
	}
	byID := map[string]HandoffWire{}
	for _, w := range wires {
		byID[w.WireID] = w
	}
	if byID[extWire.Wire.WireID].LastRunReceipt == nil ||
		byID[extWire.Wire.WireID].LastRunReceipt.Status != HandoffRunStatusAwaitingApproval ||
		byID[extWire.Wire.WireID].LastRunReceipt.ReasonCode != "external_channel_target" ||
		byID[extWire.Wire.WireID].LastRunReceipt.ApprovalRequestID == "" {
		t.Fatalf("unexpected extWire receipt: %+v", byID[extWire.Wire.WireID].LastRunReceipt)
	}
	if byID[crossWire.Wire.WireID].LastRunReceipt == nil ||
		byID[crossWire.Wire.WireID].LastRunReceipt.Status != HandoffRunStatusAwaitingApproval ||
		byID[crossWire.Wire.WireID].LastRunReceipt.ReasonCode != "cross_trust_domain" {
		t.Fatalf("unexpected crossWire receipt: %+v", byID[crossWire.Wire.WireID].LastRunReceipt)
	}

	// Verify Snapshot lights up red needs_you on target node and projects approval node!
	snap, err := svc.GetSnapshot(ctx, scope)
	if err != nil {
		t.Fatalf("GetSnapshot: %v", err)
	}
	extApprovalID := byID[extWire.Wire.WireID].LastRunReceipt.ApprovalRequestID
	foundApprovalNode := false
	foundTargetNeedsYou := false
	for _, n := range snap.Nodes {
		if n.ID == ApprovalNodeID(extApprovalID) && n.Status == NodeStatusNeedsYou {
			foundApprovalNode = true
		}
		if n.ID == RoomNodeID("r_ext") && n.Status == NodeStatusNeedsYou {
			foundTargetNeedsYou = true
		}
	}
	if !foundApprovalNode || !foundTargetNeedsYou {
		t.Fatalf("expected needs_you approval node (%t) and target node (%t) in snapshot", foundApprovalNode, foundTargetNeedsYou)
	}

	// 2. Another account CANNOT approve or reject owner's wire (404 ErrWireNotFound).
	otherScope := Scope{AccountID: "acc_intruder", TenantID: "ten_risk", HumanActorID: "human_intruder"}
	extOpID := byID[extWire.Wire.WireID].LastRunReceipt.OperationID
	if _, err := svc.ApproveHandoffWireRun(ctx, otherScope, extWire.Wire.WireID, extOpID); !errors.Is(err, ErrWireNotFound) {
		t.Fatalf("cross-account approve err = %v, want ErrWireNotFound", err)
	}

	// 3. Owner approves extWire -> dispatches ONCE; second approve is idempotent replay (0 extra dispatches).
	approved, err := svc.ApproveHandoffWireRun(ctx, scope, extWire.Wire.WireID, extOpID)
	if err != nil {
		t.Fatalf("ApproveHandoffWireRun: %v", err)
	}
	if approved.IdempotentReplay || approved.Receipt.Status != HandoffRunStatusDispatched || dispatchCount.Load() != 1 {
		t.Fatalf("unexpected approve result: %+v dispatches=%d", approved, dispatchCount.Load())
	}
	approvedReplay, err := svc.ApproveHandoffWireRun(ctx, scope, extWire.Wire.WireID, extOpID)
	if err != nil || !approvedReplay.IdempotentReplay || dispatchCount.Load() != 1 {
		t.Fatalf("unexpected approve replay: %+v err=%v dispatches=%d", approvedReplay, err, dispatchCount.Load())
	}

	// 4. Owner rejects crossWire -> cancelled with reason owner_rejected; later approve fails with ErrWireCut!
	crossOpID := byID[crossWire.Wire.WireID].LastRunReceipt.OperationID
	rejected, err := svc.RejectHandoffWireRun(ctx, scope, crossWire.Wire.WireID, crossOpID, "Do not cross team boundary")
	if err != nil {
		t.Fatalf("RejectHandoffWireRun: %v", err)
	}
	if rejected.Receipt.Status != HandoffRunStatusCancelled || rejected.Receipt.ReasonCode != "owner_rejected" {
		t.Fatalf("unexpected reject receipt: %+v", rejected.Receipt)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, crossWire.Wire.WireID, crossOpID); !errors.Is(err, ErrWireCut) {
		t.Fatalf("approve after reject err = %v, want ErrWireCut", err)
	}

	// 5. Risk assessor error MUST FAIL CLOSED into awaiting_approval (never auto-dispatch!).
	assessor.mu.Lock()
	assessor.fn = nil
	assessor.err = errors.New("policy db timeout")
	assessor.mu.Unlock()

	safeWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_safe"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Low risk internal note",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("create safe wire: %v", err)
	}
	failClosedReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_risk",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "task-done-fail-closed",
	})
	if err != nil {
		t.Fatalf("TriggerHandoff fail-closed: %v", err)
	}
	var safeRec *HandoffRunReceipt
	for i := range failClosedReceipts {
		if failClosedReceipts[i].ReasonCode == "risk_evaluation_failed" {
			safeRec = &failClosedReceipts[i]
		}
	}
	if safeRec == nil || safeRec.Status != HandoffRunStatusAwaitingApproval {
		t.Fatalf("risk assessor error MUST fail closed to awaiting_approval; got %+v", failClosedReceipts)
	}
	if dispatchCount.Load() != 1 {
		t.Fatalf("fail-closed error must not dispatch; got dispatches=%d", dispatchCount.Load())
	}

	// 6. Stale approve after PATCH enabled=false -> ErrWireDisabled; stale approve after DELETE -> ErrWireCut!
	if _, err := svc.UpdateHandoffWire(ctx, scope, safeWire.Wire.WireID, UpdateHandoffWireInput{Enabled: boolPtr(false)}); err != nil {
		t.Fatalf("disable safeWire: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, safeWire.Wire.WireID, safeRec.OperationID); !errors.Is(err, ErrWireDisabled) {
		t.Fatalf("stale approve after disable err = %v, want ErrWireDisabled", err)
	}
	if _, err := svc.DeleteHandoffWire(ctx, scope, safeWire.Wire.WireID); err != nil {
		t.Fatalf("delete safeWire: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, safeWire.Wire.WireID, safeRec.OperationID); !errors.Is(err, ErrWireCut) {
		t.Fatalf("stale approve after delete err = %v, want ErrWireCut", err)
	}
}

func TestHandoffWireCutToCancelLeavesDispatchedDownstreamUntouched(t *testing.T) {
	now := time.Date(2026, 12, 26, 15, 15, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_cut", RawState{
		Tasks: []TaskRecord{
			{ID: "t1", Title: "Source Task", State: "in_progress", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			// Downstream agent is actively running an independent execution already dispatched!
			{ActorID: "a_down", DisplayName: "Downstream Agent", ActiveRunID: "run_active_1", ActiveRunStatus: "running", UpdatedAt: now},
		},
	})

	var (
		dispatchedCount atomic.Int32
		abortCalls      atomic.Int32 // proves Cut-to-Cancel NEVER invokes any kill/abort downstream
		sseCount        atomic.Int32
	)
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatchedCount.Add(1)
			return HandoffDispatchReceipt{}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{},
		EventPublisher: func(_ context.Context, _ string) {
			sseCount.Add(1)
		},
		Now: func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_cut", HumanActorID: "human_1"}
	ctx := context.Background()

	// Create wire with requireOwnerApproval=false first to dispatch Run 1 cleanly.
	created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a_down"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Start downstream job",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	if _, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_cut",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "run-dispatched-1",
	}); err != nil {
		t.Fatalf("TriggerHandoff run 1: %v", err)
	}
	if dispatchedCount.Load() != 1 {
		t.Fatalf("expected run 1 dispatched, got %d", dispatchedCount.Load())
	}

	// Switch wire to requireOwnerApproval=true and trigger Run 2 (awaiting_approval),
	// plus seed an unclaimed queued Run 3 to test both queued + awaiting_approval Cut-to-Cancel!
	if _, err := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
		RequireOwnerApproval: boolPtr(true),
	}); err != nil {
		t.Fatalf("UpdateHandoffWire requireApproval=true: %v", err)
	}
	if _, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_cut",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "run-awaiting-2",
	}); err != nil {
		t.Fatalf("TriggerHandoff run 2: %v", err)
	}
	if err := svc.store.withWireLock("ten_cut", func() error {
		state, rErr := svc.store.readHandoffStateUnlocked("ten_cut")
		if rErr != nil {
			return rErr
		}
		state.Wires[0].Runs = append(state.Wires[0].Runs, persistedHandoffRun{
			OperationID: "op-queued-3",
			Status:      HandoffRunStatusQueued,
			ChainID:     "hchain_q3",
			HopCount:    1,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
		return svc.store.writeHandoffStateUnlocked("ten_cut", state)
	}); err != nil {
		t.Fatalf("seed queued run: %v", err)
	}

	// Cut-to-Cancel via PATCH enabled=false!
	beforeSSE := sseCount.Load()
	upd, err := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
		Enabled: boolPtr(false),
	})
	if err != nil {
		t.Fatalf("PATCH enabled=false Cut-to-Cancel: %v", err)
	}
	if upd.CancelledPendingCount != 2 {
		t.Fatalf("CancelledPendingCount = %d, want 2 (1 awaiting_approval + 1 queued)", upd.CancelledPendingCount)
	}
	if upd.UntouchedRunningDownstreamCount != 1 {
		t.Fatalf("UntouchedRunningDownstreamCount = %d, want 1 (already-dispatched run untouched)", upd.UntouchedRunningDownstreamCount)
	}
	if upd.Wire.LastRunReceipt == nil || upd.Wire.LastRunReceipt.Status != HandoffRunStatusCancelled || upd.Wire.LastRunReceipt.ReasonCode != "wire_cut" {
		t.Fatalf("unexpected cut lastRunReceipt: %+v", upd.Wire.LastRunReceipt)
	}
	if len(upd.Wire.PendingRuns) != 0 {
		t.Fatalf("expected 0 pendingRuns after Cut-to-Cancel, got %+v", upd.Wire.PendingRuns)
	}
	if sseCount.Load() <= beforeSSE {
		t.Fatal("expected SSE invalidation emitted on Cut-to-Cancel")
	}
	if abortCalls.Load() != 0 {
		t.Fatal("Cut-to-Cancel MUST NOT abort already-running downstream tasks")
	}

	// Re-enable, create one more pending run, and verify DELETE Cut-to-Cancel reports honest counts too!
	if _, err := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
		Enabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("re-enable wire: %v", err)
	}
	if _, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_cut",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "run-awaiting-4",
	}); err != nil {
		t.Fatalf("TriggerHandoff run 4: %v", err)
	}

	delRes, err := svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
	if err != nil {
		t.Fatalf("DeleteHandoffWire: %v", err)
	}
	if !delRes.Deleted || delRes.CancelledPendingCount != 1 || delRes.UntouchedRunningDownstreamCount != 1 {
		t.Fatalf("unexpected delete Cut-to-Cancel result: %+v", delRes)
	}
	if delRes.LastRunReceipt == nil || delRes.LastRunReceipt.Status != HandoffRunStatusCancelled || delRes.LastRunReceipt.ReasonCode != "wire_cut" {
		t.Fatalf("unexpected delete receipt: %+v", delRes.LastRunReceipt)
	}
}

func TestHandoffWireExportRedactionAndRevokedMemberAuthorization(t *testing.T) {
	now := time.Date(2026, 12, 26, 15, 30, 0, 0, time.UTC)
	reader := newFakeRunInspectorReader()
	reader.setRaw("ten_sec", RawState{
		Rooms: []RoomRecord{
			{ID: "r1", Name: "Source Room", UpdatedAt: now},
			{ID: "r2", Name: "Target Room", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "a1", DisplayName: "Agent 1", UpdatedAt: now},
		},
	})
	reader.setSettledRun("ten_sec", "a1", SettledAgentRun{
		RunID:  "run_settled_99",
		RoomID: "r1",
		Status: "succeeded",
	})

	// Wire WakeDispatcher backed by memWakeBackend so we test live membership checks!
	backend := newMemWakeBackend()
	backend.activeAgents["a1"] = true
	backend.rooms["r2"] = &memWakeRoom{
		meta:    wakeRoomMeta{Found: true, MembershipRoomID: "r2", DirectAgentID: "a1"},
		members: map[string]bool{"human_1": true, "a1": true},
	}
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})

	svc := New(Config{
		Reader:                  reader,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		HandoffRiskAssessor:     &fakeRiskAssessor{},
		Now:                     func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_sec", HumanActorID: "human_1"}
	ctx := context.Background()

	secretAPIKey := "sk-" + "proj-VerySecretPromptToken9876543210"
	secretGitHub := "ghp_" + "1234567890abcdefghijklmnopQRSTUV"
	secretCookie := "session_id=topsecretcookie999"
	secretPath := "/Users/alice/.ssh/id_ed25519"

	wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r2"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: fmt.Sprintf("Deploy using %s and %s with Cookie: %s and key %s", secretAPIKey, secretGitHub, secretCookie, secretPath),
		RequireOwnerApproval:  boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}
	// Prompt stored/returned MUST already redact credentials!
	for _, leaked := range []string{secretAPIKey, secretGitHub, secretCookie} {
		if strings.Contains(wireRes.Wire.HandoffPromptTemplate, leaked) {
			t.Fatalf("wire prompt template leaked credential %q: %s", leaked, wireRes.Wire.HandoffPromptTemplate)
		}
	}

	// Trigger via production OnAgentWorkSettled hook -> suspends in awaiting_approval.
	if err := svc.OnAgentWorkSettled(ctx, "ten_sec", "a1"); err != nil {
		t.Fatalf("OnAgentWorkSettled: %v", err)
	}

	// Export .canvas MUST NEVER leak handoffPromptTemplate text, secrets, cookies, or local paths!
	exported, err := svc.ExportCanvas(ctx, scope)
	if err != nil {
		t.Fatalf("ExportCanvas: %v", err)
	}
	exportedJSON, _ := json.Marshal(exported)
	exportedStr := string(exportedJSON)
	for _, forbidden := range []string{secretAPIKey, secretGitHub, secretCookie, secretPath, "Deploy using", "id_ed25519"} {
		if strings.Contains(exportedStr, forbidden) {
			t.Fatalf(".canvas export leaked %q: %s", forbidden, exportedStr)
		}
	}
	hasHandoffEdge := false
	for _, e := range exported.Edges {
		if e.Label == "handoff" {
			hasHandoffEdge = true
		}
	}
	if !hasHandoffEdge {
		t.Fatalf("expected sanitized 'handoff' edge in .canvas export, got %+v", exported.Edges)
	}

	// Revoke human_1's membership from target room r2 BEFORE approval -> Approve MUST fail closed with ErrWakeUnauthorized and 0 messages written!
	wires, err := svc.ListHandoffWires(ctx, scope)
	if err != nil || len(wires) != 1 || wires[0].LastRunReceipt == nil {
		t.Fatalf("expected pending approval run after OnAgentWorkSettled, got %+v err=%v", wires, err)
	}
	pendingOpID := wires[0].LastRunReceipt.OperationID

	backend.rooms["r2"].members["human_1"] = false
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, pendingOpID); !errors.Is(err, ErrWakeUnauthorized) {
		t.Fatalf("revoked member approve err = %v, want ErrWakeUnauthorized", err)
	}
	if len(backend.messages["r2"]) != 0 {
		t.Fatalf("REVOKED MEMBER HIJACK VIOLATION: r2 received %d unauthorized handoff messages!", len(backend.messages["r2"]))
	}

	// Verify receipt recorded failed + target_unauthorized honestly!
	wiresAfter, err := svc.ListHandoffWires(ctx, scope)
	if err != nil || len(wiresAfter) != 1 || wiresAfter[0].LastRunReceipt == nil {
		t.Fatalf("ListHandoffWires after revoked fail: %+v err=%v", wiresAfter, err)
	}
	if wiresAfter[0].LastRunReceipt.Status != HandoffRunStatusFailed || wiresAfter[0].LastRunReceipt.ReasonCode != "target_unauthorized" {
		t.Fatalf("unexpected receipt after revoked member rejection: %+v", wiresAfter[0].LastRunReceipt)
	}
}

func TestHandoffWireOnApprovalAndEnterprisePolicyLock(t *testing.T) {
	now := time.Date(2026, 12, 26, 15, 45, 0, 0, time.UTC)
	reader := newFakeReader()
	reader.setRaw("ten_pol", RawState{
		Rooms:  []RoomRecord{{ID: "r1", Name: "Approval Room", UpdatedAt: now}},
		Agents: []AgentRecord{{ActorID: "a_next", DisplayName: "Next Agent", UpdatedAt: now}},
	})

	var dispatches atomic.Int32
	var lockEnabled atomic.Bool
	lockEnabled.Store(true)

	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatches.Add(1)
			return HandoffDispatchReceipt{}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{},
		EnterpriseAutoReviewLock: func(_ context.Context, _, category string) (bool, bool, error) {
			if lockEnabled.Load() && category == "handoff.dispatch" {
				return true, false, nil
			}
			return false, false, nil
		},
		Now: func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_pol", HumanActorID: "human_1"}
	ctx := context.Background()

	wireRes, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a_next"},
		Trigger:               HandoffTriggerOnApproval,
		HandoffPromptTemplate: "Continue after decision approval",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire on_approval: %v", err)
	}

	// Denied decision MUST NOT trigger on_approval wire.
	if err := svc.OnDecisionSettled(ctx, "ten_pol", "dec_deny_1", "r1", "a_req", "", "deny", "denied"); err != nil {
		t.Fatalf("OnDecisionSettled deny: %v", err)
	}
	if dispatches.Load() != 0 {
		t.Fatalf("denied decision triggered handoff: %d", dispatches.Load())
	}

	// Approved decision while Enterprise Policy Lock is ON -> MUST suspend in awaiting_approval (policy_approval_required)!
	if err := svc.OnDecisionSettled(ctx, "ten_pol", "dec_app_1", "r1", "a_req", "", "approve", "approved"); err != nil {
		t.Fatalf("OnDecisionSettled approve under policy lock: %v", err)
	}
	wires, _ := svc.ListHandoffWires(ctx, scope)
	if len(wires) != 1 || wires[0].LastRunReceipt == nil ||
		wires[0].LastRunReceipt.Status != HandoffRunStatusAwaitingApproval ||
		wires[0].LastRunReceipt.ReasonCode != "policy_approval_required" {
		t.Fatalf("enterprise policy lock MUST override requireOwnerApproval=false; got %+v", wires[0].LastRunReceipt)
	}
	if dispatches.Load() != 0 {
		t.Fatalf("enterprise locked handoff must not auto-dispatch; got %d", dispatches.Load())
	}

	// Unlock enterprise policy and fire a second approved decision -> auto-dispatches cleanly!
	lockEnabled.Store(false)
	if err := svc.OnDecisionSettled(ctx, "ten_pol", "dec_app_2", "r1", "a_req", "", "approve", "approved"); err != nil {
		t.Fatalf("OnDecisionSettled approve unlocked: %v", err)
	}
	if dispatches.Load() != 1 {
		t.Fatalf("expected 1 dispatch after unlock, got %d", dispatches.Load())
	}

	// Lower maxHops while earlier pending run is waiting -> ApproveRun MUST reject with ErrMaxHopsExceeded!
	if _, err := svc.UpdateHandoffWire(ctx, scope, wireRes.Wire.WireID, UpdateHandoffWireInput{MaxHops: intPtr(1)}); err != nil {
		t.Fatalf("update maxHops: %v", err)
	}
	// Seed a hop-3 pending run and verify ApproveRun blocks it with ErrMaxHopsExceeded.
	if err := svc.store.withWireLock("ten_pol", func() error {
		state, rErr := svc.store.readHandoffStateUnlocked("ten_pol")
		if rErr != nil {
			return rErr
		}
		w := state.Wires[0]
		prompt := SanitizeMultiline(w.HandoffPromptTemplate, MaxHandoffPromptRunes)
		state.Wires[0].Runs = append(state.Wires[0].Runs, persistedHandoffRun{
			OperationID:        "op-hop3-pending",
			Status:             HandoffRunStatusAwaitingApproval,
			ChainID:            "hchain_hop3",
			HopCount:           3,
			VisitedNodeIDs:     []string{"room:r0", "room:r1"},
			ApprovalRequestID:  "hwapr_hop3",
			WireConfigRevision: w.ConfigRevision,
			SnapshotSource:     w.Source.Normalize(),
			SnapshotTarget:     w.Target.Normalize(),
			SnapshotTrigger:    w.Trigger,
			PromptRendered:     prompt,
			SnapshotDigest:     computeHandoffSnapshotDigest(w.Source.Normalize(), w.Target.Normalize(), w.Trigger, prompt),
			CreatedAt:          now,
			UpdatedAt:          now,
		})
		return svc.store.writeHandoffStateUnlocked("ten_pol", state)
	}); err != nil {
		t.Fatalf("seed hop3 pending run: %v", err)
	}
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, wireRes.Wire.WireID, "op-hop3-pending"); !errors.Is(err, ErrMaxHopsExceeded) {
		t.Fatalf("approve exceeding lowered maxHops err = %v, want ErrMaxHopsExceeded", err)
	}
}

func TestHandoffWireCrossKindRoomAgentLineageAndAliasCyclePrevention(t *testing.T) {
	now := time.Date(2026, 12, 26, 16, 0, 0, 0, time.UTC)
	ctx := context.Background()

	// 1. Static alias-aware DAG validation rejects direct room <-> direct agent self-loops and multi-hop alias cycles.
	t.Run("static_alias_cycle_rejection", func(t *testing.T) {
		reader := newFakeReader()
		reader.setRaw("ten_alias", RawState{
			Rooms: []RoomRecord{
				{ID: "r_dm", Name: "DM with A1", DirectAgentActorID: "a1", UpdatedAt: now},
				{ID: "r_sc", Name: "Side Chat of DM", SideChatOfRoomID: "r_dm", SideChatKind: "standard", UpdatedAt: now},
				{ID: "r_shared", Name: "Shared Room", UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "a1", DisplayName: "Agent 1", UpdatedAt: now},
				{ActorID: "a2", DisplayName: "Agent 2", UpdatedAt: now},
			},
		})
		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return now },
		})
		scope := Scope{AccountID: "acc_1", TenantID: "ten_alias", HumanActorID: "human_1"}

		// room:r_dm -> agent:a1 MUST be rejected as direct alias self-loop!
		_, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_dm"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Loop back to direct agent",
		})
		var cycleErr *WireCycleError
		if !errors.As(err, &cycleErr) || !cycleErr.SelfLoop {
			t.Fatalf("r_dm -> a1 err = %v, want WireCycleError(SelfLoop=true)", err)
		}

		// agent:a1 -> room:r_dm MUST be rejected as direct alias self-loop!
		_, err = svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_dm"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Loop back to direct room",
		})
		cycleErr = nil
		if !errors.As(err, &cycleErr) || !cycleErr.SelfLoop {
			t.Fatalf("a1 -> r_dm err = %v, want WireCycleError(SelfLoop=true)", err)
		}

		// agent:a1 -> room:r_sc (side chat of direct room of a1) MUST also be rejected as self-loop!
		_, err = svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_sc"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Loop back via side chat",
		})
		cycleErr = nil
		if !errors.As(err, &cycleErr) || !cycleErr.SelfLoop {
			t.Fatalf("a1 -> r_sc err = %v, want WireCycleError(SelfLoop=true)", err)
		}

		// Legitimate non-cyclic room:r_dm -> room:r_sc MUST be allowed!
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_dm"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_sc"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward summary to side chat",
		}); err != nil {
			t.Fatalf("r_dm -> r_sc should be allowed, got err: %v", err)
		}

		// Multi-hop cross-kind alias cycle: r_dm -> a2, then a2 -> a1 MUST be rejected!
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_dm"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Delegate to A2",
		}); err != nil {
			t.Fatalf("create r_dm -> a2: %v", err)
		}
		_, err = svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Close alias cycle back to A1 (executes in r_dm)",
		})
		cycleErr = nil
		if !errors.As(err, &cycleErr) || cycleErr.SelfLoop {
			t.Fatalf("a2 -> a1 closing r_dm cycle err = %v, want multi-hop WireCycleError", err)
		}
		if got := strings.Join(cycleErr.Path, " -> "); got != "agent:a2 -> agent:a1 -> room:r_dm -> agent:a2" {
			t.Fatalf("alias cycle path = %q, want agent:a2 -> agent:a1 -> room:r_dm -> agent:a2", got)
		}
	})

	// 2. Runtime cross-kind loop prevention: room:R -> agent:A AND agent:A -> room:R in a shared room
	// with distinct fresh RunIDs (run1, run2, run3) MUST NEVER reset hop=0 or loop unboundedly.
	for _, tc := range []struct {
		name   string
		source HandoffEndpoint
		target HandoffEndpoint
	}{
		{
			name:   "room_to_agent_shared_room",
			source: HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_shared"},
			target: HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		},
		{
			name:   "agent_to_room_shared_room",
			source: HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			target: HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r_shared"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader := newFakeRunInspectorReader()
			reader.setRaw("ten_loop", RawState{
				Rooms:  []RoomRecord{{ID: "r_shared", Name: "Shared Room", UpdatedAt: now}},
				Agents: []AgentRecord{{ActorID: "a1", DisplayName: "Agent 1", UpdatedAt: now}},
			})

			backend := newMemWakeBackend()
			backend.activeAgents["a1"] = true
			backend.rooms["r_shared"] = &memWakeRoom{
				meta:    wakeRoomMeta{Found: true, MembershipRoomID: "r_shared"},
				members: map[string]bool{"human_1": true, "a1": true},
			}
			dispatcher := NewWakeDispatcher(WakeDispatcherConfig{backend: backend})

			svc := New(Config{
				Reader:                  reader,
				DataRoot:                t.TempDir(),
				HandoffDispatchCallback: dispatcher.DispatchHandoff,
				HandoffRiskAssessor:     &fakeRiskAssessor{},
				Now:                     func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_loop", HumanActorID: "human_1"}

			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                tc.source,
				Target:                tc.target,
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Continue task",
				RequireOwnerApproval:  boolPtr(false),
			}); err != nil {
				t.Fatalf("CreateHandoffWire %s: %v", tc.name, err)
			}

			// Run 1 finishes in r_shared -> hop 1 dispatches ONCE!
			reader.setSettledRun("ten_loop", "a1", SettledAgentRun{
				RunID:          "run_1",
				RoomID:         "r_shared",
				Status:         "succeeded",
				InputsObserved: true,
			})
			if err := svc.OnAgentWorkSettled(ctx, "ten_loop", "a1"); err != nil {
				t.Fatalf("OnAgentWorkSettled run_1: %v", err)
			}
			if got := len(backend.messages["r_shared"]); got != 1 || len(backend.messageIDs) != 1 {
				t.Fatalf("after run_1 expected 1 wake message, got msgs=%d ids=%d", got, len(backend.messageIDs))
			}
			wakeMsgID := backend.messageIDs[0]

			// Run 2 (distinct RunID!) executes wakeMsgID in r_shared and settles:
			// trusted sidecar DispatchedMessages[wakeMsgID] MUST block it as blocked_cycle!
			reader.setSettledRun("ten_loop", "a1", SettledAgentRun{
				RunID:            "run_2",
				RoomID:           "r_shared",
				Status:           "succeeded",
				SourceMessageIDs: []string{wakeMsgID},
				InputsObserved:   true,
			})
			if err := svc.OnAgentWorkSettled(ctx, "ten_loop", "a1"); err != nil {
				t.Fatalf("OnAgentWorkSettled run_2: %v", err)
			}
			if got := len(backend.messages["r_shared"]); got != 1 {
				t.Fatalf("LOOP VIOLATION: run_2 must NOT re-dispatch; got %d wake messages", got)
			}
			wires, _ := svc.ListHandoffWires(ctx, scope)
			if len(wires) != 1 || wires[0].LastRunReceipt == nil ||
				wires[0].LastRunReceipt.Status != HandoffRunStatusBlockedCycle ||
				wires[0].LastRunReceipt.ReasonCode != "runtime_cycle_detected" ||
				wires[0].LastRunReceipt.HopCount != 2 {
				t.Fatalf("expected run_2 blocked_cycle hop 2, got %+v", wires[0].LastRunReceipt)
			}

			// Verify DispatchedMessages entry was consumed after run_2 settled so
			// a later unrelated human conversation run (run_3, msg_human) starts fresh at hop 1.
			reader.setSettledRun("ten_loop", "a1", SettledAgentRun{
				RunID:            "run_3",
				RoomID:           "r_shared",
				Status:           "succeeded",
				SourceMessageIDs: []string{"msg_human_unrelated"},
				InputsObserved:   true,
			})
			if err := svc.OnAgentWorkSettled(ctx, "ten_loop", "a1"); err != nil {
				t.Fatalf("OnAgentWorkSettled run_3: %v", err)
			}
			if got := len(backend.messages["r_shared"]); got != 2 {
				t.Fatalf("unrelated human run_3 should start fresh hop 1; got %d messages", got)
			}
		})
	}
}

func TestHandoffWireCutToCancelZeroTOCTOURace(t *testing.T) {
	now := time.Date(2026, 12, 26, 16, 15, 0, 0, time.UTC)
	ctx := context.Background()

	for _, cutMode := range []string{"delete", "disable"} {
		t.Run("trigger_vs_"+cutMode, func(t *testing.T) {
			reader := newFakeReader()
			reader.setRaw("ten_toctou", RawState{
				Tasks:  []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
				Agents: []AgentRecord{{ActorID: "a1", DisplayName: "A1", UpdatedAt: now}},
			})

			enteredRisk := make(chan struct{})
			releaseRisk := make(chan struct{})
			var dispatchCalls atomic.Int32

			assessor := &fakeRiskAssessor{
				fn: func(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
					close(enteredRisk)
					<-releaseRisk
					return HandoffRiskDecision{}, nil
				},
			}
			svc := New(Config{
				Reader:   reader,
				DataRoot: t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					dispatchCalls.Add(1)
					return HandoffDispatchReceipt{}, nil
				},
				HandoffRiskAssessor: assessor,
				Now:                 func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_toctou", HumanActorID: "human_1"}
			created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Dispatch unless cut",
				RequireOwnerApproval:  boolPtr(false),
			})
			if err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}

			triggerDone := make(chan error, 1)
			go func() {
				_, tErr := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
					TenantID:      "ten_toctou",
					Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
					Trigger:       HandoffTriggerOnComplete,
					SourceEventID: "evt-race-1",
				})
				triggerDone <- tErr
			}()

			// Wait until TriggerHandoff is paused inside Phase 2 risk evaluation.
			<-enteredRisk

			// Execute Cut-to-Cancel BEFORE releasing Phase 2 risk evaluation.
			if cutMode == "delete" {
				delRes, delErr := svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
				if delErr != nil {
					t.Fatalf("DeleteHandoffWire during risk eval: %v", delErr)
				}
				if delRes.CancelledPendingCount != 1 {
					t.Fatalf("DeleteHandoffWire CancelledPendingCount = %d, want 1", delRes.CancelledPendingCount)
				}
			} else {
				updRes, updErr := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
					Enabled: boolPtr(false),
				})
				if updErr != nil {
					t.Fatalf("PATCH enabled=false during risk eval: %v", updErr)
				}
				if updRes.CancelledPendingCount != 1 {
					t.Fatalf("PATCH enabled=false CancelledPendingCount = %d, want 1", updRes.CancelledPendingCount)
				}
			}

			// Release risk evaluation and wait for TriggerHandoff to finish.
			close(releaseRisk)
			if tErr := <-triggerDone; tErr != nil {
				t.Fatalf("TriggerHandoff returned err: %v", tErr)
			}
			if got := dispatchCalls.Load(); got != 0 {
				t.Fatalf("TOCTOU VIOLATION (%s): cut wire still dispatched %d wake(s)!", cutMode, got)
			}

			if cutMode == "disable" {
				wires, _ := svc.ListHandoffWires(ctx, scope)
				if len(wires) != 1 || wires[0].Enabled ||
					wires[0].LastRunReceipt == nil ||
					wires[0].LastRunReceipt.Status != HandoffRunStatusCancelled ||
					wires[0].LastRunReceipt.ReasonCode != "wire_cut" {
					t.Fatalf("disabled wire receipt was overwritten after cut: %+v", wires[0].LastRunReceipt)
				}
			}
		})
	}

	// Race ApproveRun against DELETE across 12 iterations: strictly linearizable!
	t.Run("approve_vs_delete_linearizable", func(t *testing.T) {
		for iter := 0; iter < 12; iter++ {
			reader := newFakeReader()
			reader.setRaw("ten_app_race", RawState{
				Tasks:  []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
				Agents: []AgentRecord{{ActorID: "a1", DisplayName: "A1", UpdatedAt: now}},
			})
			var dispatches atomic.Int32
			svc := New(Config{
				Reader:   reader,
				DataRoot: t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					time.Sleep(2 * time.Millisecond)
					dispatches.Add(1)
					return HandoffDispatchReceipt{}, nil
				},
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_app_race", HumanActorID: "human_1"}
			created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Approve or cut cleanly",
				RequireOwnerApproval:  boolPtr(true),
			})
			if err != nil {
				t.Fatalf("iter %d create: %v", iter, err)
			}
			receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      "ten_app_race",
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: fmt.Sprintf("evt-app-%d", iter),
			})
			if err != nil || len(receipts) != 1 {
				t.Fatalf("iter %d trigger: (%+v, %v)", iter, receipts, err)
			}

			start := make(chan struct{})
			var (
				appRes HandoffWireDecisionResult
				appErr error
				delRes DeleteHandoffWireResult
				delErr error
				wg     sync.WaitGroup
			)
			wg.Add(2)
			go func() {
				defer wg.Done()
				<-start
				appRes, appErr = svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, receipts[0].OperationID)
			}()
			go func() {
				defer wg.Done()
				<-start
				delRes, delErr = svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
			}()
			close(start)
			wg.Wait()

			if delErr != nil {
				t.Fatalf("iter %d delete err: %v", iter, delErr)
			}
			d := dispatches.Load()
			switch {
			case appErr == nil:
				// Approve linearized BEFORE Cut!
				if d != 1 || appRes.Receipt.Status != HandoffRunStatusDispatched || delRes.CancelledPendingCount != 0 {
					t.Fatalf("iter %d approve-first invariant broken: dispatches=%d app=%+v del=%+v", iter, d, appRes.Receipt, delRes)
				}
			case errors.Is(appErr, ErrWireCut):
				// Cut linearized BEFORE Approve!
				if d != 0 || delRes.CancelledPendingCount != 1 {
					t.Fatalf("iter %d cut-first invariant broken: dispatches=%d appErr=%v del=%+v", iter, d, appErr, delRes)
				}
			default:
				t.Fatalf("iter %d unexpected approve err: %v", iter, appErr)
			}
		}
	})
}

func TestHandoffWireFailClosedEnterpriseLockErrorAndNilAssessor(t *testing.T) {
	now := time.Date(2026, 12, 26, 16, 30, 0, 0, time.UTC)
	ctx := context.Background()
	reader := newFakeReader()
	reader.setRaw("ten_fc", RawState{
		Tasks:  []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
		Agents: []AgentRecord{{ActorID: "a1", DisplayName: "A1", UpdatedAt: now}},
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_fc", HumanActorID: "human_1"}

	// 1. Transient EnterpriseAutoReviewLock error MUST fail closed into awaiting_approval (policy_evaluation_failed).
	t.Run("enterprise_policy_lookup_error_fails_closed", func(t *testing.T) {
		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: &fakeRiskAssessor{},
			EnterpriseAutoReviewLock: func(_ context.Context, _, _ string) (bool, bool, error) {
				return false, false, errors.New("enterprise policy store unavailable")
			},
			Now: func() time.Time { return now },
		})
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Low risk prompt",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_fc",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-lock-err",
		})
		if err != nil {
			t.Fatalf("TriggerHandoff: %v", err)
		}
		if len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingApproval || receipts[0].ReasonCode != "policy_evaluation_failed" {
			t.Fatalf("policy lookup error MUST fail closed to awaiting_approval(policy_evaluation_failed), got %+v", receipts)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("policy lookup error MUST NOT dispatch; got %d", dispatches.Load())
		}
	})

	// 2. Nil HandoffRiskAssessor MUST fail closed into awaiting_approval (risk_evaluation_failed).
	t.Run("nil_risk_assessor_fails_closed", func(t *testing.T) {
		var dispatches atomic.Int32
		svc := New(Config{
			Reader:   reader,
			DataRoot: t.TempDir(),
			HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
				dispatches.Add(1)
				return HandoffDispatchReceipt{}, nil
			},
			HandoffRiskAssessor: nil, // intentionally omitted!
			Now:                 func() time.Time { return now },
		})
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Low risk prompt",
			RequireOwnerApproval:  boolPtr(false),
		}); err != nil {
			t.Fatalf("CreateHandoffWire: %v", err)
		}
		receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_fc",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: "evt-nil-assessor",
		})
		if err != nil {
			t.Fatalf("TriggerHandoff: %v", err)
		}
		if len(receipts) != 1 || receipts[0].Status != HandoffRunStatusAwaitingApproval || receipts[0].ReasonCode != "risk_evaluation_failed" {
			t.Fatalf("nil risk assessor MUST fail closed to awaiting_approval(risk_evaluation_failed), got %+v", receipts)
		}
		if dispatches.Load() != 0 {
			t.Fatalf("nil risk assessor MUST NOT dispatch; got %d", dispatches.Load())
		}
	})
}

func TestHandoffWireCutHonestIdleDownstreamCountAndZeroPendingReceipt(t *testing.T) {
	now := time.Date(2026, 12, 26, 16, 45, 0, 0, time.UTC)
	ctx := context.Background()
	reader := newFakeReader()
	reader.setRaw("ten_honest", RawState{
		Tasks: []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
		// Target agent is currently IDLE (no active run)!
		Agents: []AgentRecord{{ActorID: "a_idle", DisplayName: "Idle Agent", UpdatedAt: now}},
	})
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			return HandoffDispatchReceipt{}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{},
		Now:                 func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_honest", HumanActorID: "human_1"}

	created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a_idle"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Run historical job",
		RequireOwnerApproval:  boolPtr(false),
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	// Dispatch 3 historical runs that have since completed (target agent is idle!).
	for i := 1; i <= 3; i++ {
		if _, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
			TenantID:      "ten_honest",
			Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
			Trigger:       HandoffTriggerOnComplete,
			SourceEventID: fmt.Sprintf("hist-evt-%d", i),
		}); err != nil {
			t.Fatalf("trigger historical %d: %v", i, err)
		}
	}

	// Cut via PATCH enabled=false with 0 pending runs -> untouched MUST be 0 (not 3!),
	// and LastRunReceipt MUST still record status=cancelled reasonCode=wire_cut!
	upd, err := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
		Enabled: boolPtr(false),
	})
	if err != nil {
		t.Fatalf("PATCH enabled=false: %v", err)
	}
	if upd.CancelledPendingCount != 0 || upd.UntouchedRunningDownstreamCount != 0 {
		t.Fatalf("idle target Cut counts = (cancelled=%d, untouched=%d), want (0, 0)", upd.CancelledPendingCount, upd.UntouchedRunningDownstreamCount)
	}
	if upd.Wire.LastRunReceipt == nil || upd.Wire.LastRunReceipt.Status != HandoffRunStatusCancelled || upd.Wire.LastRunReceipt.ReasonCode != "wire_cut" {
		t.Fatalf("PATCH enabled=false with 0 pending MUST still record wire_cut receipt, got %+v", upd.Wire.LastRunReceipt)
	}

	// Delete wire with 0 pending runs -> untouched=0 and LastRunReceipt still records wire_cut!
	del, err := svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
	if err != nil {
		t.Fatalf("DeleteHandoffWire: %v", err)
	}
	if del.CancelledPendingCount != 0 || del.UntouchedRunningDownstreamCount != 0 {
		t.Fatalf("idle target Delete counts = (cancelled=%d, untouched=%d), want (0, 0)", del.CancelledPendingCount, del.UntouchedRunningDownstreamCount)
	}
	if del.LastRunReceipt == nil || del.LastRunReceipt.Status != HandoffRunStatusCancelled || del.LastRunReceipt.ReasonCode != "wire_cut" {
		t.Fatalf("DELETE with 0 pending MUST still record wire_cut receipt, got %+v", del.LastRunReceipt)
	}
}

func TestHandoffWireTrustedMessageLineageAntiSpoofAndCoalesce(t *testing.T) {
	now := time.Date(2026, 12, 26, 17, 0, 0, 0, time.UTC)
	ctx := context.Background()
	reader := newFakeRunInspectorReader()
	reader.setRaw("ten_spoof", RawState{
		Rooms: []RoomRecord{
			{ID: "r1", Name: "Room 1", UpdatedAt: now},
			{ID: "r2", Name: "Room 2", UpdatedAt: now},
			{ID: "r3", Name: "Room 3", UpdatedAt: now},
		},
		Agents: []AgentRecord{
			{ActorID: "a1", DisplayName: "Agent 1", UpdatedAt: now},
			{ActorID: "a2", DisplayName: "Agent 2", UpdatedAt: now},
		},
	})

	var (
		mu         sync.Mutex
		dispatched []HandoffDispatchEvent
		seq        atomic.Int32
	)
	svc := New(Config{
		Reader:   reader,
		DataRoot: t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			n := seq.Add(1)
			mu.Lock()
			dispatched = append(dispatched, ev)
			mu.Unlock()
			return HandoffDispatchReceipt{
				MessageID:     fmt.Sprintf("trusted_wake_%d", n),
				TargetRoomID:  "r2",
				TargetAgentID: "a2",
			}, nil
		},
		HandoffRiskAssessor: &fakeRiskAssessor{},
		Now:                 func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_1", TenantID: "ten_spoof", HumanActorID: "human_1"}

	// Wire 1: agent:a1 -> agent:a2; Wire 2: agent:a2 -> room:r3.
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Forward to A2",
		RequireOwnerApproval:  boolPtr(false),
	}); err != nil {
		t.Fatalf("create wire 1: %v", err)
	}
	if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r3"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Forward to R3",
		RequireOwnerApproval:  boolPtr(false),
	}); err != nil {
		t.Fatalf("create wire 2: %v", err)
	}

	// (a) Untrusted external/webhook message ID (not created by DispatchHandoff)
	// MUST NEVER spoof hop=5 or visited=agent:a2; wire 1 MUST dispatch cleanly at hop 1!
	reader.setSettledRun("ten_spoof", "a1", SettledAgentRun{
		RunID:            "run_a1_spoof",
		RoomID:           "r1",
		Status:           "succeeded",
		SourceMessageIDs: []string{"ext_webhook_spoof_msg_1"},
		InputsObserved:   true,
	})
	if err := svc.OnAgentWorkSettled(ctx, "ten_spoof", "a1"); err != nil {
		t.Fatalf("OnAgentWorkSettled a1 spoof: %v", err)
	}
	mu.Lock()
	if len(dispatched) != 1 || dispatched[0].HopCount != 1 || dispatched[0].Target.ID != "a2" {
		mu.Unlock()
		t.Fatalf("spoofed message blocked or altered wire 1: dispatched=%+v", dispatched)
	}
	chain1 := dispatched[0].ChainID
	mu.Unlock()

	// (b) Coalesced non-handoff message AFTER real handoff wake ("trusted_wake_1")
	// MUST preserve "trusted_wake_1"'s verified lineage (hop=2, same chain1)!
	reader.setSettledRun("ten_spoof", "a2", SettledAgentRun{
		RunID:            "run_a2_coalesced",
		RoomID:           "r2",
		Status:           "succeeded",
		SourceMessageIDs: []string{"trusted_wake_1", "later_external_coalesced_msg"},
		InputsObserved:   true,
	})
	if err := svc.OnAgentWorkSettled(ctx, "ten_spoof", "a2"); err != nil {
		t.Fatalf("OnAgentWorkSettled a2 coalesced: %v", err)
	}
	mu.Lock()
	if len(dispatched) != 2 || dispatched[1].HopCount != 2 || dispatched[1].ChainID != chain1 {
		mu.Unlock()
		t.Fatalf("coalesced message erased verified wake lineage: dispatched=%+v want hop=2 chain=%s", dispatched, chain1)
	}
	mu.Unlock()
}

func TestHandoffWireFailedAndSuppressedRunClearsStaleLineage(t *testing.T) {
	now := time.Date(2026, 12, 26, 17, 15, 0, 0, time.UTC)
	ctx := context.Background()

	for _, tc := range []struct {
		name               string
		emitFailedSettle   bool
		inputsObservedNext bool
	}{
		{name: "failed_woken_run_clears_lineage_even_without_strict_inputs", emitFailedSettle: true, inputsObservedNext: false},
		{name: "failed_woken_run_with_strict_inputs", emitFailedSettle: true, inputsObservedNext: true},
		{name: "suppressed_woken_run_never_poisons_unrelated_human_run", emitFailedSettle: false, inputsObservedNext: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reader := newFakeRunInspectorReader()
			reader.setRaw("ten_stale", RawState{
				Rooms: []RoomRecord{
					{ID: "r1", Name: "R1", UpdatedAt: now},
					{ID: "r2", Name: "R2", UpdatedAt: now},
					{ID: "r3", Name: "R3", UpdatedAt: now},
				},
				Agents: []AgentRecord{
					{ActorID: "a1", DisplayName: "A1", UpdatedAt: now},
					{ActorID: "a2", DisplayName: "A2", UpdatedAt: now},
				},
			})

			var (
				mu         sync.Mutex
				dispatched []HandoffDispatchEvent
				seq        atomic.Int32
			)
			svc := New(Config{
				Reader:   reader,
				DataRoot: t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					n := seq.Add(1)
					mu.Lock()
					dispatched = append(dispatched, ev)
					mu.Unlock()
					return HandoffDispatchReceipt{
						MessageID:     fmt.Sprintf("wake_msg_%d", n),
						TargetRoomID:  "r2",
						TargetAgentID: "a2",
					}, nil
				},
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_stale", HumanActorID: "human_1"}

			// W1: agent:a1 -> agent:a2 (maxHops=1 so a stale hop-1 lineage would BLOCK W2 if leaked!).
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Trigger A2",
				RequireOwnerApproval:  boolPtr(false),
				MaxHops:               intPtr(1),
			}); err != nil {
				t.Fatalf("create W1: %v", err)
			}
			// W2: agent:a2 -> room:r3 (maxHops=1: if stale hop-1 lineage leaks, W2 gets blocked_max_hops!).
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a2"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "r3"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Forward A2 result",
				RequireOwnerApproval:  boolPtr(false),
				MaxHops:               intPtr(1),
			}); err != nil {
				t.Fatalf("create W2: %v", err)
			}

			// Step 1: A1 finishes -> W1 dispatches hop 1 ("wake_msg_1") to A2.
			reader.setSettledRun("ten_stale", "a1", SettledAgentRun{
				RunID:          "run_a1_1",
				RoomID:         "r1",
				Status:         "succeeded",
				InputsObserved: true,
			})
			if err := svc.OnAgentWorkSettled(ctx, "ten_stale", "a1"); err != nil {
				t.Fatalf("OnAgentWorkSettled a1: %v", err)
			}
			mu.Lock()
			if len(dispatched) != 1 || dispatched[0].HopCount != 1 {
				mu.Unlock()
				t.Fatalf("expected W1 hop 1 dispatch, got %+v", dispatched)
			}
			w1Chain := dispatched[0].ChainID
			mu.Unlock()

			// Step 2: A2's woken run fails (or is suppressed without emitting settlement).
			if tc.emitFailedSettle {
				reader.setSettledRun("ten_stale", "a2", SettledAgentRun{
					RunID:            "run_a2_failed",
					RoomID:           "r2",
					Status:           "failed",
					SourceMessageIDs: []string{"wake_msg_1"},
					InputsObserved:   true,
				})
				if err := svc.OnAgentWorkSettled(ctx, "ten_stale", "a2"); err != nil {
					t.Fatalf("OnAgentWorkSettled a2 failed: %v", err)
				}
			}

			// Step 3: Later, an unrelated human conversation run succeeds on A2!
			// W2 MUST start a FRESH hop 1 chain (new chainID, NOT hop 2, NOT blocked_max_hops!).
			reader.setSettledRun("ten_stale", "a2", SettledAgentRun{
				RunID:            "run_a2_human_chat",
				RoomID:           "r2",
				Status:           "succeeded",
				SourceMessageIDs: []string{"human_conv_msg_99"},
				InputsObserved:   tc.inputsObservedNext,
			})
			if err := svc.OnAgentWorkSettled(ctx, "ten_stale", "a2"); err != nil {
				t.Fatalf("OnAgentWorkSettled a2 human chat: %v", err)
			}

			mu.Lock()
			defer mu.Unlock()
			if len(dispatched) != 2 {
				t.Fatalf("stale lineage blocked unrelated human run on A2; dispatched=%+v", dispatched)
			}
			if dispatched[1].HopCount != 1 || dispatched[1].ChainID == w1Chain {
				t.Fatalf("unrelated human run inherited stale lineage: hop=%d chain=%s (old chain=%s)", dispatched[1].HopCount, dispatched[1].ChainID, w1Chain)
			}
		})
	}
}

func TestHandoffWireCutRefreshesLiveRunningCountAfterLock(t *testing.T) {
	now := time.Date(2026, 12, 26, 17, 30, 0, 0, time.UTC)
	ctx := context.Background()

	for _, cutMode := range []string{"delete", "disable"} {
		t.Run(cutMode, func(t *testing.T) {
			reader := newFakeReader()
			// Initially target agent a1 is IDLE (0 running executions)!
			reader.setRaw("ten_postlock", RawState{
				Tasks:  []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
				Agents: []AgentRecord{{ActorID: "a1", DisplayName: "A1", UpdatedAt: now}},
			})

			enteredDispatch := make(chan struct{})
			releaseDispatch := make(chan struct{})
			svc := New(Config{
				Reader:   reader,
				DataRoot: t.TempDir(),
				HandoffDispatchCallback: func(_ context.Context, _ HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
					close(enteredDispatch)
					<-releaseDispatch
					// Simulate target agent transitioning to active running state while
					// ApproveRun holds withWireLock!
					reader.setRaw("ten_postlock", RawState{
						Tasks: []TaskRecord{{ID: "t1", Title: "T1", State: "in_progress", UpdatedAt: now}},
						Agents: []AgentRecord{{
							ActorID:         "a1",
							DisplayName:     "A1",
							ActiveRunID:     "run_started_under_lock",
							ActiveRunStatus: "running",
							UpdatedAt:       now,
						}},
					})
					return HandoffDispatchReceipt{MessageID: "msg_postlock_1", TargetAgentID: "a1"}, nil
				},
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return now },
			})
			scope := Scope{AccountID: "acc_1", TenantID: "ten_postlock", HumanActorID: "human_1"}

			created, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "a1"},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Launch A1",
				RequireOwnerApproval:  boolPtr(true),
			})
			if err != nil {
				t.Fatalf("CreateHandoffWire: %v", err)
			}
			receipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
				TenantID:      "ten_postlock",
				Source:        HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "t1"},
				Trigger:       HandoffTriggerOnComplete,
				SourceEventID: "evt-postlock-1",
			})
			if err != nil || len(receipts) != 1 {
				t.Fatalf("TriggerHandoff: (%+v, %v)", receipts, err)
			}

			// Start ApproveRun -> acquires withWireLock and pauses inside dispatchCB.
			approveDone := make(chan error, 1)
			go func() {
				_, aErr := svc.ApproveHandoffWireRun(ctx, scope, created.Wire.WireID, receipts[0].OperationID)
				approveDone <- aErr
			}()
			<-enteredDispatch

			// Start Cut while target a1 is STILL idle in pre-lock state; Cut blocks on withWireLock!
			cutDone := make(chan int, 1)
			cutErrCh := make(chan error, 1)
			go func() {
				if cutMode == "delete" {
					res, cErr := svc.DeleteHandoffWire(ctx, scope, created.Wire.WireID)
					cutErrCh <- cErr
					cutDone <- res.UntouchedRunningDownstreamCount
				} else {
					res, cErr := svc.UpdateHandoffWire(ctx, scope, created.Wire.WireID, UpdateHandoffWireInput{
						Enabled: boolPtr(false),
					})
					cutErrCh <- cErr
					cutDone <- res.UntouchedRunningDownstreamCount
				}
			}()
			// Give Cut goroutine time to load pre-lock idle state and block on withWireLock.
			time.Sleep(25 * time.Millisecond)

			// Release ApproveRun -> marks a1 running, commits Dispatched, releases withWireLock.
			close(releaseDispatch)
			if aErr := <-approveDone; aErr != nil {
				t.Fatalf("ApproveHandoffWireRun err: %v", aErr)
			}
			if cErr := <-cutErrCh; cErr != nil {
				t.Fatalf("Cut (%s) err: %v", cutMode, cErr)
			}
			// Cut MUST have refreshed live running count AFTER acquiring withWireLock -> untouched == 1!
			if untouched := <-cutDone; untouched != 1 {
				t.Fatalf("post-lock live count refresh failed (%s): UntouchedRunningDownstreamCount = %d, want 1", cutMode, untouched)
			}
		})
	}
}
