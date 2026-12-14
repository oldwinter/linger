package agentruntimestate

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestMemoryTidyCoordinatorCooldownAndConcurrency(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	started := make(chan struct{})
	release := make(chan struct{})
	var calls atomic.Int32

	coord := NewMemoryTidyCoordinator(func(ctx context.Context, agentMgmtID string) (MemoryTidyTriggerResult, error) {
		n := calls.Add(1)
		if n == 1 {
			close(started)
			<-release
		}
		return MemoryTidyTriggerResult{
			Status:  MemoryTidyStatusStarted,
			Message: "Memory tidy started.",
		}, nil
	}, 60*time.Second)
	coord.SetClock(func() time.Time { return now })

	target := MemoryTidyTarget{
		TenantID:          "tenant_1",
		AgentActorID:      "actor_agent_1",
		AgentManagementID: "mgmt_agent_1",
	}

	firstDone := make(chan MemoryTidyResult, 1)
	go func() {
		res, err := coord.Tidy(context.Background(), target)
		if err != nil {
			t.Errorf("first Tidy returned error: %v", err)
		}
		firstDone <- res
	}()

	<-started

	// Concurrent trigger must return already_running without invoking downstream again.
	concurrentRes, err := coord.Tidy(context.Background(), target)
	if err != nil {
		t.Fatalf("concurrent Tidy returned unexpected error: %v", err)
	}
	if concurrentRes.Status != MemoryTidyStatusAlreadyRunning {
		t.Fatalf("concurrent status = %q, want already_running", concurrentRes.Status)
	}

	close(release)
	firstRes := <-firstDone
	if firstRes.Status != MemoryTidyStatusStarted {
		t.Fatalf("first status = %q, want started", firstRes.Status)
	}

	// Immediate repeat within cooldown must return ErrMemoryTidyRateLimited.
	now = now.Add(15 * time.Second)
	rlRes, err := coord.Tidy(context.Background(), target)
	if !errors.Is(err, ErrMemoryTidyRateLimited) {
		t.Fatalf("repeat within cooldown err = %v, want ErrMemoryTidyRateLimited", err)
	}
	if rlRes.Status != MemoryTidyStatusRateLimited || rlRes.RetryAfterSeconds != 45 {
		t.Fatalf("rate limit result = %+v, want retry_after=45", rlRes)
	}

	// After cooldown expires, tidy succeeds again.
	now = now.Add(46 * time.Second)
	afterRes, err := coord.Tidy(context.Background(), target)
	if err != nil {
		t.Fatalf("Tidy after cooldown returned error: %v", err)
	}
	if afterRes.Status != MemoryTidyStatusStarted {
		t.Fatalf("after cooldown status = %q, want started", afterRes.Status)
	}
	if calls.Load() != 2 {
		t.Fatalf("downstream calls = %d, want 2", calls.Load())
	}
}

func TestHTTPMemoryTidyTrigger(t *testing.T) {
	t.Parallel()

	var authHeader string
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"already_running","message":"consolidation already active"}`))
	}))
	defer srv.Close()

	trigger := NewHTTPMemoryTidyTrigger(srv.URL, "secret-token", srv.Client())
	res, err := trigger(context.Background(), "agent_mgmt_42")
	if err != nil {
		t.Fatalf("HTTPMemoryTidyTrigger err: %v", err)
	}
	if authHeader != "Bearer secret-token" {
		t.Fatalf("Authorization = %q, want Bearer secret-token", authHeader)
	}
	if gotPath != "/v1/agents/agent_mgmt_42/memory:tidy" {
		t.Fatalf("path = %q, want /v1/agents/agent_mgmt_42/memory:tidy", gotPath)
	}
	if res.Status != MemoryTidyStatusAlreadyRunning {
		t.Fatalf("status = %q, want already_running", res.Status)
	}
}
