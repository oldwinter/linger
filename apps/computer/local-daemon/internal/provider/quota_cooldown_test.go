package provider

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type fakeFailoverRuntime struct {
	onStart func(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error)
}

func (f fakeFailoverRuntime) Start(ctx context.Context, prompt string, spec native.RunSpec) (*native.Run, error) {
	return f.onStart(ctx, prompt, spec)
}

func TestAntigravityLoginQuotaAcrossRefresh(t *testing.T) {
	t.Parallel()
	now := time.Now()
	q := NewQuotaCooldownTracker(func() time.Time { return now })
	event := QuotaLimitEvent{Runtime: "antigravity", ModelBucket: "gemini", ResetsAt: now.Add(time.Hour)}
	spec := OperationSpec{Provider: event.Runtime, AntigravityLoginSource: ws.AntigravityStorageAPIKey, Environment: map[string]string{"GOOGLE_API_KEY": "fixture"}}
	key := quotaCooldownScopeKeyWithIdentity(spec, "", "", event.ModelBucket)
	generation := q.Generation(event.Runtime)
	q.InvalidateAntigravityOAuth()
	if _, _, applied := q.RecordIfGeneration(key, event, event.Runtime, generation); !applied {
		t.Fatal("catalog refresh discarded an in-flight key limit")
	}
	if q.ClearIfGeneration(key, event.Runtime, generation) {
		t.Fatal("a stale concurrent success erased the key limit")
	}
	q.ClearRuntimeExceptAccount(event.Runtime, "other")
	q.ClearRuntimeForCredentialSwitch(event.Runtime, "old", "new")
	if _, active := q.Active(key); !active {
		t.Fatal("an unrelated OAuth switch discarded the key limit")
	}
	q.ClearRuntime(event.Runtime)
	if _, _, applied := q.RecordIfGeneration(key, event, event.Runtime, generation); applied {
		t.Fatal("a stale completion undid an explicit runtime clear")
	}
}

func TestAntigravityLoginQuotaSurvivesConcurrentSuccess(t *testing.T) {
	t.Parallel()
	now := time.Now()
	q := NewQuotaCooldownTracker(func() time.Time { return now })
	spec := OperationSpec{Provider: "antigravity", OperationKind: "run.start", Model: "gemini-flash",
		AntigravityLoginSource: ws.AntigravityStorageAPIKey, Environment: map[string]string{"GEMINI_API_KEY": "fixture"}}
	pin := pinnedOperationIdentity{quotaGeneration: q.Generation(spec.Provider)}
	key := quotaCooldownScopeKeyWithIdentity(spec, "", "", "gemini")
	q.Record(key, QuotaLimitEvent{Runtime: spec.Provider, ModelBucket: "gemini", ResetsAt: now.Add(time.Hour)})
	applyCompletedOperationIdentityAndCooldown(Executor{QuotaCooldown: q}, spec, "", pin, &Result{Status: "completed"})
	if _, active := q.Active(key); !active {
		t.Fatal("an already running turn cleared a concurrent 429")
	}
}

func TestQuotaCooldownTrackerLifecycleAndAutoRecovery(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	now := time.Date(2026, 12, 8, 3, 1, 26, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	tracker := NewQuotaCooldownTracker(clock)
	resetsAt := now.Add(122*time.Hour + 48*time.Minute + 56*time.Second)

	if _, active := tracker.Active("antigravity"); active {
		t.Fatalf("expected no active cooldown initially")
	}

	entered, cooldown := tracker.Record("antigravity", QuotaLimitEvent{
		Runtime:         "antigravity",
		ResetsAt:        resetsAt,
		ParsedResetTime: true,
	})
	if !entered || !cooldown.ResetsAt.Equal(resetsAt) {
		t.Fatalf("Record = (%v, %+v), want entered=true resetsAt=%s", entered, cooldown, resetsAt)
	}

	// Duplicate observation with same or earlier reset does not re-enter.
	entered2, _ := tracker.Record("antigravity", QuotaLimitEvent{
		Runtime:  "antigravity",
		ResetsAt: resetsAt.Add(-time.Hour),
	})
	if entered2 {
		t.Fatalf("expected earlier reset not to re-enter cooldown")
	}

	// Throttled blocked logging: first hit logs, immediate subsequent hits suppress.
	count1, log1 := tracker.NoteBlocked("antigravity")
	count2, log2 := tracker.NoteBlocked("antigravity")
	if count1 != 1 || !log1 || count2 != 2 || log2 {
		t.Fatalf("unexpected NoteBlocked results: (%d,%v) (%d,%v)", count1, log1, count2, log2)
	}
	advance(quotaCooldownLogThrottle + time.Second)
	count3, log3 := tracker.NoteBlocked("antigravity")
	if count3 != 3 || !log3 {
		t.Fatalf("expected throttled log after interval, got (%d,%v)", count3, log3)
	}

	// Advance past ResetsAt: cooldown auto-expires cleanly.
	advance(123 * time.Hour)
	if _, active := tracker.Active("antigravity"); active {
		t.Fatalf("expected cooldown to expire automatically past ResetsAt")
	}
}

func TestExecutorSingleAccountQuotaCooldownPreventsBurstStormAndAutoRecovers(t *testing.T) {
	t.Parallel()
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 8, 3, 1, 26, 0, time.UTC)
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		now = now.Add(d)
		clockMu.Unlock()
	}

	root := t.TempDir()
	var backendCalls atomic.Int32
	tracker := NewQuotaCooldownTracker(clock)

	executor := Executor{
		QuotaCooldown: tracker,
		Now:           clock,
		NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
			return fakeFailoverRuntime{
				onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
					call := backendCalls.Add(1)
					events := make(chan native.Event)
					outcome := make(chan native.Outcome, 1)
					close(events)
					if call == 1 {
						// Exact Antigravity failure from #556 with a generic PublicDetail
						// to verify Error is inspected even when PublicDetail is non-empty.
						outcome <- native.Outcome{
							Status:       "failed",
							Error:        "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 122h48m56s.",
							PublicDetail: "Antigravity could not complete the turn",
						}
					} else {
						outcome <- native.Outcome{
							Status: "completed",
							Output: "recovered after reset",
						}
					}
					close(outcome)
					return &native.Run{Events: events, Outcome: outcome}, nil
				},
			}, nil
		},
	}

	wantReset := now.Add(122*time.Hour + 48*time.Minute + 56*time.Second)

	// 1. First agent hits Antigravity quota and establishes provider cooldown.
	exec1, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/bin/fake-agy",
		WorkingDirectory: root,
		Prompt:           "continue work",
		TaskID:           "op_agent_1",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("first Start: %v", err)
	}
	res1 := <-exec1.Result
	if res1.Status != "failed" || res1.FailureCode != "rate_limited" || res1.CooldownBlocked {
		t.Fatalf("unexpected first result: %+v", res1)
	}
	if res1.QuotaLimit == nil || !res1.QuotaLimit.ResetsAt.Equal(wantReset) {
		t.Fatalf("first QuotaLimit = %+v, want ResetsAt %s", res1.QuotaLimit, wantReset)
	}

	// 2. Eight subsequent runs across 6 distinct agents during cooldown fast-fail
	// without spawning the provider backend again.
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			exec, startErr := executor.Start(context.Background(), OperationSpec{
				OperationKind:    "run.start",
				Provider:         "antigravity",
				ExecutablePath:   "/usr/bin/fake-agy",
				WorkingDirectory: root,
				Prompt:           "continue work",
				TaskID:           "op_burst_" + string(rune('a'+idx)),
			}, func(context.Context, protocol.Event) error { return nil })
			if startErr != nil {
				t.Errorf("burst[%d] Start error: %v", idx, startErr)
				return
			}
			res := <-exec.Result
			if res.Status != "failed" || res.FailureCode != "rate_limited" || !res.CooldownBlocked {
				t.Errorf("burst[%d] expected cooldown fast-fail, got %+v", idx, res)
				return
			}
			if res.QuotaLimit == nil || !res.QuotaLimit.ResetsAt.Equal(wantReset) {
				t.Errorf("burst[%d] QuotaLimit = %+v, want ResetsAt %s", idx, res.QuotaLimit, wantReset)
			}
		}(i)
	}
	wg.Wait()

	if got := backendCalls.Load(); got != 1 {
		t.Fatalf("backendCalls = %d during cooldown burst, want 1", got)
	}

	// 3. A distinct custom-home override does not collide with default host bucket.
	execIsolated, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/bin/fake-agy",
		WorkingDirectory: root,
		Environment:      map[string]string{"ANTIGRAVITY_HOME": "/tmp/custom-agy-home"},
		Prompt:           "isolated home",
		TaskID:           "op_isolated",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("isolated Start: %v", err)
	}
	resIsolated := <-execIsolated.Result
	if resIsolated.Status != "completed" {
		t.Fatalf("expected isolated ANTIGRAVITY_HOME run to succeed, got %+v", resIsolated)
	}
	if got := backendCalls.Load(); got != 2 {
		t.Fatalf("backendCalls = %d after isolated run, want 2", got)
	}

	// 4. Advance past quota reset: default bucket auto-recovers with zero manual reset.
	advance(123 * time.Hour)
	execRecovered, err := executor.Start(context.Background(), OperationSpec{
		OperationKind:    "run.start",
		Provider:         "antigravity",
		ExecutablePath:   "/usr/bin/fake-agy",
		WorkingDirectory: root,
		Prompt:           "resume after reset",
		TaskID:           "op_recovered",
	}, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("recovered Start: %v", err)
	}
	resRecovered := <-execRecovered.Result
	if resRecovered.Status != "completed" || resRecovered.Output != "recovered after reset" {
		t.Fatalf("expected automatic recovery after reset, got %+v", resRecovered)
	}
	if got := backendCalls.Load(); got != 3 {
		t.Fatalf("backendCalls = %d after recovery, want 3", got)
	}

	// Verify scope key never embeds raw home paths.
	key := quotaCooldownScopeKey(OperationSpec{
		Provider:    "antigravity",
		Environment: map[string]string{"ANTIGRAVITY_HOME": "/Users/secret-user/.agy"},
	})
	if strings.Contains(key, "secret-user") {
		t.Fatalf("quotaCooldownScopeKey leaked raw path: %q", key)
	}
}
