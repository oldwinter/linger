package localhealth

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

func TestGetTenantSummarySingleflightCoalescesIsolatesAndDetachesCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	release := make(chan struct{})
	allPeersJoined := make(chan struct{})
	var enteredOnce, joinedOnce sync.Once
	var mu sync.Mutex
	dispatchByComputer := map[string]int{}

	const peers = 6
	agents := &viewerScopedAgentStore{
		byActor: map[string][]ComputerInfo{
			"actor_alice": {{
				ComputerID: "comp_alice", DisplayName: "Alice Mac", TenantID: "tenant_1", OwnerActorID: "actor_alice", Online: true,
			}},
			"actor_bob": {{
				ComputerID: "comp_bob", DisplayName: "Bob Mac", TenantID: "tenant_1", OwnerActorID: "actor_bob", Online: true,
			}},
		},
	}
	daemon := &fakeDaemonClient{
		handler: func(ctx context.Context, computer ComputerInfo, action string, _ map[string]any) (map[string]any, error) {
			mu.Lock()
			dispatchByComputer[computer.ComputerID]++
			mu.Unlock()
			if computer.ComputerID == "comp_alice" {
				enteredOnce.Do(func() { close(entered) })
				<-release
				if ctx.Err() != nil {
					t.Errorf("detached singleflight context canceled: %v", ctx.Err())
				}
			}
			return map[string]any{
				"computer_id":              computer.ComputerID,
				"computer_name":            computer.DisplayName,
				"online":                   true,
				"supported":                true,
				"viewer_is_owner":          true,
				"writable":                 true,
				"engine_kind":              "omlx",
				"status":                   "advisory",
				"health_score":             82,
				"sample_turns":             30,
				"min_sample_turns":         20,
				"actionable_finding_count": 1,
				"active_report_id":         "rep_" + computer.ComputerID,
				"updated_at_ms":            time.Now().UnixMilli(),
			}, nil
		},
	}
	orch := NewOrchestrator(daemon, nil, agents, nil)
	orch.summaryFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "tenant_1\x00acct_alice\x00actor_alice" && waiters == 1+peers {
			joinedOnce.Do(func() { close(allPeersJoined) })
		}
	})

	alice := ViewerContext{AccountID: "acct_alice", ActorID: "actor_alice", TenantID: "tenant_1"}
	bob := ViewerContext{AccountID: "acct_bob", ActorID: "actor_bob", TenantID: "tenant_1"}

	firstCtx, cancelFirst := context.WithCancel(t.Context())
	defer cancelFirst()

	firstErr := make(chan error, 1)
	go func() {
		_, err := orch.GetTenantSummary(firstCtx, alice)
		firstErr <- err
	}()
	<-entered

	var wg sync.WaitGroup
	peerErrs := make(chan error, peers)
	for range peers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got, err := orch.GetTenantSummary(t.Context(), alice)
			if err != nil {
				peerErrs <- err
				return
			}
			if len(got.Computers) != 1 || got.Computers[0].ComputerId != "comp_alice" {
				peerErrs <- errors.New("unexpected alice computers")
				return
			}
			// Mutate returned slice and pointer to verify defensive copy isolation under -race.
			got.Computers[0].ComputerName = "mutated"
			if got.Computers[0].ActiveReportId != nil {
				*got.Computers[0].ActiveReportId = "mutated"
			}
		}()
	}

	// Deterministically confirm all peers joined before canceling or releasing.
	<-allPeersJoined

	// Different viewer must execute independently without blocking or leaking.
	bobResp, err := orch.GetTenantSummary(t.Context(), bob)
	if err != nil {
		t.Fatalf("bob GetTenantSummary failed: %v", err)
	}
	if len(bobResp.Computers) != 1 || bobResp.Computers[0].ComputerId != "comp_bob" {
		t.Fatalf("bob computers = %+v, want comp_bob", bobResp.Computers)
	}

	cancelFirst()
	if err := <-firstErr; !errors.Is(err, context.Canceled) {
		t.Fatalf("first caller err = %v, want context.Canceled", err)
	}

	close(release)
	wg.Wait()
	close(peerErrs)
	for err := range peerErrs {
		t.Fatal(err)
	}

	mu.Lock()
	aliceDispatches := dispatchByComputer["comp_alice"]
	bobDispatches := dispatchByComputer["comp_bob"]
	mu.Unlock()
	if aliceDispatches != 1 {
		t.Fatalf("expected alice concurrent burst to coalesce into 1 dispatch, got %d", aliceDispatches)
	}
	if bobDispatches != 1 {
		t.Fatalf("expected bob isolated dispatch count = 1, got %d", bobDispatches)
	}
}

func TestGetTenantSummarySingleflightCancelsBackendWhenAllWaitersCancel(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	secondJoined := make(chan struct{})
	backendCanceled := make(chan struct{})
	var enteredOnce, joinedOnce, cancelOnce sync.Once
	var mu sync.Mutex
	calls := 0

	agents := &viewerScopedAgentStore{
		byActor: map[string][]ComputerInfo{
			"actor_alice": {{
				ComputerID: "comp_alice", DisplayName: "Alice Mac", TenantID: "tenant_1", OwnerActorID: "actor_alice", Online: true,
			}},
		},
	}
	daemon := &fakeDaemonClient{
		handler: func(ctx context.Context, computer ComputerInfo, _ string, _ map[string]any) (map[string]any, error) {
			mu.Lock()
			calls++
			callNum := calls
			mu.Unlock()
			if callNum == 1 {
				enteredOnce.Do(func() { close(entered) })
				<-ctx.Done()
				cancelOnce.Do(func() { close(backendCanceled) })
				return nil, ctx.Err()
			}
			return map[string]any{
				"computer_id":      computer.ComputerID,
				"computer_name":    computer.DisplayName,
				"online":           true,
				"supported":        true,
				"viewer_is_owner":  true,
				"engine_kind":      "omlx",
				"status":           "healthy",
				"health_score":     95,
				"min_sample_turns": 20,
				"updated_at_ms":    time.Now().UnixMilli(),
			}, nil
		},
	}
	orch := NewOrchestrator(daemon, nil, agents, nil)
	orch.summaryFlight.SetOnJoinHook(func(key string, waiters int) {
		if key == "tenant_1\x00acct_alice\x00actor_alice" && waiters == 2 {
			joinedOnce.Do(func() { close(secondJoined) })
		}
	})

	alice := ViewerContext{AccountID: "acct_alice", ActorID: "actor_alice", TenantID: "tenant_1"}
	ctx1, cancel1 := context.WithCancel(t.Context())
	defer cancel1()
	ctx2, cancel2 := context.WithCancel(t.Context())
	defer cancel2()

	err1 := make(chan error, 1)
	err2 := make(chan error, 1)
	go func() {
		_, err := orch.GetTenantSummary(ctx1, alice)
		err1 <- err
	}()
	<-entered
	go func() {
		_, err := orch.GetTenantSummary(ctx2, alice)
		err2 <- err
	}()
	<-secondJoined

	cancel1()
	if err := <-err1; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 1 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		t.Fatal("backend canceled while caller 2 was still waiting")
	default:
	}

	cancelStart := time.Now()
	cancel2()
	if err := <-err2; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 2 err = %v, want context.Canceled", err)
	}
	select {
	case <-backendCanceled:
		if elapsed := time.Since(cancelStart); elapsed > 200*time.Millisecond {
			t.Fatalf("backend stayed active %v after all waiters canceled", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for backend cancellation after all waiters canceled")
	}

	fresh, err := orch.GetTenantSummary(t.Context(), alice)
	if err != nil {
		t.Fatalf("fresh summary after canceled flight failed: %v", err)
	}
	if len(fresh.Computers) != 1 || fresh.Computers[0].ComputerId != "comp_alice" {
		t.Fatalf("fresh computers = %+v, want comp_alice", fresh.Computers)
	}
}

type viewerScopedAgentStore struct {
	byActor map[string][]ComputerInfo
}

func (s *viewerScopedAgentStore) ListOwnedComputers(_ context.Context, _, ownerActorID string) ([]ComputerInfo, error) {
	items := s.byActor[ownerActorID]
	out := make([]ComputerInfo, len(items))
	copy(out, items)
	return out, nil
}

func (s *viewerScopedAgentStore) ListComputerAgents(_ context.Context, _, _, _ string) ([]ComputerAgentRecord, error) {
	return nil, nil
}

func (s *viewerScopedAgentStore) UpdateComputerAgentRuntime(_ context.Context, _, _, _ string, _ AgentRuntimeUpdate) (bool, error) {
	return false, nil
}
