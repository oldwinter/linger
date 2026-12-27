package provider

import (
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestRejectedModelsHideRefusedModelsForTheCurrentLogin(t *testing.T) {
	t.Parallel()
	auth := filepath.Join(t.TempDir(), "auth.json")
	if err := os.WriteFile(auth, []byte("login-a"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1000, 0)
	rejected := NewRejectedModels(map[string]string{"codex": auth})
	rejected.now = func() time.Time { return now }
	diagnostics := []RuntimeDiagnostic{
		{Type: "codex", Models: []RuntimeModel{{ID: "gpt-a"}, {ID: "gpt-b"}}},
		{Type: "claude", Models: []RuntimeModel{{ID: "gpt-a"}}},
	}
	ids := func(diagnostics []RuntimeDiagnostic) [][]string {
		var result [][]string
		for _, diagnostic := range diagnostics {
			var models []string
			for _, model := range diagnostic.Models {
				models = append(models, model.ID)
			}
			result = append(result, models)
		}
		return result
	}

	rejected.Reject("codex", "gpt-a")
	if got := ids(rejected.Filter(diagnostics)); len(got[0]) != 1 || got[0][0] != "gpt-b" || len(got[1]) != 1 {
		t.Fatalf("filtered = %v, want only codex gpt-a hidden", got)
	}
	if len(diagnostics[0].Models) != 2 {
		t.Fatal("Filter changed its input")
	}
	// Rejecting the final candidate must publish an empty catalog.
	rejected.Reject("codex", "gpt-b")
	if got := ids(rejected.Filter(diagnostics)); len(got[0]) != 0 {
		t.Fatalf("filtered = %v, want an empty catalog", got)
	}

	// A new login makes every model selectable again.
	if err := os.WriteFile(auth, []byte("login-b-longer"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !rejected.Expire() || rejected.Expire() {
		t.Fatal("a changed login must expire the refusals once")
	}
	rejected.Reject("codex", "gpt-a")
	now = now.Add(rejectedModelTTL)
	if !rejected.Expire() {
		t.Fatal("a refusal must expire after its time limit")
	}
	if got := ids(rejected.Filter(diagnostics)); len(got[0]) != 2 {
		t.Fatalf("filtered = %v after expiry", got)
	}
}

func TestRejectedModelsReconcileOfferedTimelineAndConcurrency(t *testing.T) {
	t.Parallel()
	now := time.Unix(10_000, 0).UTC()
	var clockMu sync.Mutex
	rejected := NewRejectedModels(nil)
	rejected.now = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	fullModels := []RuntimeModel{
		{ID: "gemini-4-neon"},
		{ID: "gemini-4-carbon"},
	}
	cachedDiagnostics := []RuntimeDiagnostic{
		{Type: "antigravity", Status: "ready", Models: fullModels},
	}

	// Rejecting neon at T=10000 hides it immediately; broadcasting cached diagnostics
	// via Filter must never clear the rejection.
	rejected.Reject("antigravity", "gemini-4-neon")
	for range 3 {
		filtered := rejected.Filter(cachedDiagnostics)
		if len(filtered[0].Models) != 1 || filtered[0].Models[0].ID != "gemini-4-carbon" {
			t.Fatalf("cached broadcast unexpectedly cleared rejection: %+v", filtered[0].Models)
		}
	}

	// Stale probe observations started before or at rejectedAt must not clear rejection.
	if cleared := rejected.ReconcileOffered("antigravity", now.Add(-time.Second), fullModels); len(cleared) != 0 {
		t.Fatalf("stale probe before rejectedAt cleared %v, want none", cleared)
	}
	if cleared := rejected.ReconcileOffered("antigravity", now, fullModels); len(cleared) != 0 {
		t.Fatalf("probe at exact rejectedAt cleared %v, want none", cleared)
	}
	if got := rejected.Filter(cachedDiagnostics)[0].Models; len(got) != 1 {
		t.Fatalf("models after stale probes = %+v, want gemini-4-neon still rejected", got)
	}

	// Fresh probe after rejectedAt that still omits gemini-4-neon must keep it rejected.
	if cleared := rejected.ReconcileOffered("antigravity", now.Add(time.Second), []RuntimeModel{{ID: "gemini-4-carbon"}}); len(cleared) != 0 {
		t.Fatalf("probe omitting model cleared %v, want none", cleared)
	}
	if got := rejected.Filter(cachedDiagnostics)[0].Models; len(got) != 1 {
		t.Fatalf("models after omitting probe = %+v, want gemini-4-neon still rejected", got)
	}

	// Fresh probe strictly after rejectedAt that offers gemini-4-neon again auto-heals it.
	cleared := rejected.ReconcileOffered("antigravity", now.Add(2*time.Second), fullModels)
	if !slices.Equal(cleared, []string{"gemini-4-neon"}) {
		t.Fatalf("reconciled = %v, want [gemini-4-neon]", cleared)
	}
	if got := rejected.Filter(cachedDiagnostics)[0].Models; len(got) != 2 {
		t.Fatalf("models after fresh reconciliation = %+v, want 2 models", got)
	}

	// TTL expiration continues to work normally when no fresh probe clears the model.
	clockMu.Lock()
	now = now.Add(10 * time.Second)
	clockMu.Unlock()
	rejected.Reject("antigravity", "gemini-4-neon")
	clockMu.Lock()
	now = now.Add(rejectedModelTTL)
	clockMu.Unlock()
	if !rejected.Expire() {
		t.Fatal("expected rejected model to expire after rejectedModelTTL")
	}
	if got := rejected.Filter(cachedDiagnostics)[0].Models; len(got) != 2 {
		t.Fatalf("models after TTL expiry = %+v, want 2 models", got)
	}

	// Exercise concurrent Reject / Filter / ReconcileOffered / Expire under -race.
	var wg sync.WaitGroup
	for worker := range 8 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for step := range 50 {
				clockMu.Lock()
				ts := now.Add(time.Duration(step+1) * time.Millisecond)
				now = ts
				clockMu.Unlock()
				if (id+step)%2 == 0 {
					rejected.Reject("antigravity", "gemini-4-neon")
				} else {
					rejected.ReconcileOffered("antigravity", ts.Add(time.Millisecond), fullModels)
				}
				_ = rejected.Filter(cachedDiagnostics)
				_ = rejected.Expire()
			}
		}(worker)
	}
	wg.Wait()
}
