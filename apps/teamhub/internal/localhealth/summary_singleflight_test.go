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
	var enteredOnce sync.Once
	var mu sync.Mutex
	dispatchByComputer := map[string]int{}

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

	const peers = 6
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
