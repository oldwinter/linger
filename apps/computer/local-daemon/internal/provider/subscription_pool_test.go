package provider

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

func TestSubscriptionPoolLifecycleAndFailover(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	storePath := filepath.Join(root, SubscriptionAccountsFilename)
	homeA := filepath.Join(root, "claude-primary")
	homeB := filepath.Join(root, "claude-backup")

	pool, err := NewSubscriptionPool(storePath, clock)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}

	p1, err := pool.Add(AddSubscriptionProfileInput{
		Runtime:  "claude",
		Label:    "Primary Work",
		HomeDir:  homeA,
		Priority: 1,
	})
	if err != nil {
		t.Fatalf("Add primary: %v", err)
	}
	p2, err := pool.Add(AddSubscriptionProfileInput{
		Runtime:  "claude",
		Label:    "Backup Personal",
		HomeDir:  homeB,
		Priority: 2,
	})
	if err != nil {
		t.Fatalf("Add backup: %v", err)
	}

	selected, ok := pool.SelectHealthy("claude")
	if !ok || selected.ID != p1.ID {
		t.Fatalf("SelectHealthy = (%+v, %v), want %s", selected, ok, p1.ID)
	}

	// Rate-limiting primary reports failover available and selects backup next.
	reset1 := now.Add(2 * time.Hour)
	updated1, fallback, err := pool.MarkRateLimited(p1.ID, reset1, "5-hour limit reached")
	if err != nil {
		t.Fatalf("MarkRateLimited p1: %v", err)
	}
	if !fallback || updated1.Status != SubscriptionProfileStatusRateLimited {
		t.Fatalf("expected fallback=true and status=rate_limited, got fallback=%v status=%s", fallback, updated1.Status)
	}

	selected, ok = pool.SelectHealthy("claude")
	if !ok || selected.ID != p2.ID {
		t.Fatalf("SelectHealthy after p1 limit = (%+v, %v), want %s", selected, ok, p2.ID)
	}

	// Rate-limiting backup exhausts all profiles; EarliestReset picks the sooner one.
	reset2 := now.Add(1 * time.Hour)
	_, fallback, err = pool.MarkRateLimited(p2.ID, reset2, "usage limit reached")
	if err != nil {
		t.Fatalf("MarkRateLimited p2: %v", err)
	}
	if fallback {
		t.Fatalf("expected fallback=false when all profiles are rate-limited")
	}
	if _, ok := pool.SelectHealthy("claude"); ok {
		t.Fatalf("expected no healthy profile when all profiles are rate-limited")
	}
	earliest, ok := pool.EarliestReset("claude")
	if !ok || !earliest.Equal(reset2) {
		t.Fatalf("EarliestReset = (%v, %v), want %s", earliest, ok, reset2)
	}

	// Advancing clock past reset2 automatically recovers p2.
	now = reset2.Add(1 * time.Second)
	selected, ok = pool.SelectHealthy("claude")
	if !ok || selected.ID != p2.ID || selected.Status != SubscriptionProfileStatusReady {
		t.Fatalf("expected p2 auto-recovered after cooldown, got (%+v, %v)", selected, ok)
	}

	// Manual ResetCooldown recovers p1 immediately and restores priority order.
	recovered, err := pool.ResetCooldown(p1.ID)
	if err != nil {
		t.Fatalf("ResetCooldown p1: %v", err)
	}
	if recovered.Status != SubscriptionProfileStatusReady || recovered.CooldownUntil != nil {
		t.Fatalf("expected p1 ready with nil cooldown, got %+v", recovered)
	}
	selected, ok = pool.SelectHealthy("claude")
	if !ok || selected.ID != p1.ID {
		t.Fatalf("expected p1 highest priority again, got (%+v, %v)", selected, ok)
	}

	// Record usage and verify persistence across reload.
	_, err = pool.RecordUsage(p1.ID, map[string]native.TokenCount{
		"claude-sonnet": {Input: 1200, Output: 450, CacheRead: 300},
	})
	if err != nil {
		t.Fatalf("RecordUsage: %v", err)
	}

	reloaded, err := NewSubscriptionPool(storePath, clock)
	if err != nil {
		t.Fatalf("reload SubscriptionPool: %v", err)
	}
	summary := reloaded.UsageSummary("claude")
	if summary.TotalProfiles != 2 || summary.ReadyProfiles != 2 || summary.TotalInputTokens != 1200 || summary.TotalOutputTokens != 450 || summary.TotalRequests != 1 {
		t.Fatalf("unexpected reloaded summary: %+v", summary)
	}
}

func TestSubscriptionPoolValidationAndUpdate(t *testing.T) {
	pool, err := NewSubscriptionPool("", nil)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}

	if _, err := pool.Add(AddSubscriptionProfileInput{Runtime: "pi", Label: "Local"}); !errors.Is(err, ErrSubscriptionProfileInvalid) {
		t.Fatalf("expected invalid error for pi runtime, got %v", err)
	}
	if _, err := pool.Add(AddSubscriptionProfileInput{Runtime: "codex", Label: "Bad Home", HomeDir: "relative/path"}); !errors.Is(err, ErrSubscriptionProfileInvalid) {
		t.Fatalf("expected invalid error for relative home_dir, got %v", err)
	}

	profile, err := pool.Add(AddSubscriptionProfileInput{
		Runtime: "codex",
		Label:   "Codex Team",
		HomeDir: filepath.Join(t.TempDir(), "codex-a"),
	})
	if err != nil {
		t.Fatalf("Add codex profile: %v", err)
	}
	if _, err := pool.Add(AddSubscriptionProfileInput{Runtime: "codex", Label: "codex team"}); !errors.Is(err, ErrSubscriptionProfileConflict) {
		t.Fatalf("expected conflict for duplicate label, got %v", err)
	}

	disabled := false
	prio := 5
	updated, err := pool.Update(profile.ID, UpdateSubscriptionProfileInput{Enabled: &disabled, Priority: &prio})
	if err != nil {
		t.Fatalf("Update disable: %v", err)
	}
	if updated.Enabled || updated.Status != SubscriptionProfileStatusDisabled || updated.Priority != 5 {
		t.Fatalf("unexpected disabled profile: %+v", updated)
	}

	if err := pool.Remove(profile.ID); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if _, ok := pool.Get(profile.ID); ok {
		t.Fatalf("expected profile removed")
	}
}

func TestApplyProfileEnvironmentIsolatesByRuntime(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile-home")
	base := map[string]string{"HOME": "/tmp/orig", "PATH": "/usr/bin"}

	for runtimeName, wantKey := range map[string]string{
		"claude":      "CLAUDE_CONFIG_DIR",
		"codex":       "CODEX_HOME",
		"gemini":      "GEMINI_CLI_HOME",
		"cursor":      "CURSOR_CONFIG_DIR",
		"opencode":    "OPENCODE_CONFIG_DIR",
		"hermes":      "HERMES_HOME",
		"antigravity": "ANTIGRAVITY_HOME",
	} {
		applied := ApplyProfileEnvironment(runtimeName, SubscriptionProfile{Runtime: runtimeName, HomeDir: dir}, base)
		if applied[wantKey] != dir {
			t.Fatalf("ApplyProfileEnvironment(%q)[%q] = %q, want %q", runtimeName, wantKey, applied[wantKey], dir)
		}
		if _, leaked := base[wantKey]; leaked {
			t.Fatalf("base environment map was mutated with key %q", wantKey)
		}
	}
}

func TestSubscriptionPoolConcurrentAccess(t *testing.T) {
	pool, err := NewSubscriptionPool("", nil)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}
	p, err := pool.Add(AddSubscriptionProfileInput{Runtime: "claude", Label: "Concurrent"})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 20 {
				_, _ = pool.SelectHealthy("claude")
				_, _ = pool.RecordUsageDelta(p.ID, SubscriptionUsageDelta{InputTokens: 10, OutputTokens: 5, Requests: 1})
				_ = pool.UsageSummary("claude")
			}
		}()
	}
	wg.Wait()
	got, ok := pool.Get(p.ID)
	if !ok || got.Usage.Requests != 320 || got.Usage.InputTokens != 3200 {
		t.Fatalf("unexpected concurrent usage totals: %+v", got.Usage)
	}
}

func TestSubscriptionPoolReconcileConfigAndCallbacks(t *testing.T) {
	now := time.Date(2026, 12, 4, 18, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	root := t.TempDir()
	storePath := filepath.Join(root, SubscriptionAccountsFilename)
	homeA := filepath.Join(root, "claude-work")
	if err := os.MkdirAll(homeA, 0o700); err != nil {
		t.Fatalf("mkdir homeA: %v", err)
	}
	credFile := filepath.Join(homeA, "credentials.json")
	if err := os.WriteFile(credFile, []byte(`{"secret":"keep-me"}`), 0o600); err != nil {
		t.Fatalf("write credFile: %v", err)
	}

	pool, err := NewSubscriptionPool(storePath, clock)
	if err != nil {
		t.Fatalf("NewSubscriptionPool: %v", err)
	}

	var mu sync.Mutex
	var snapshots [][]SubscriptionProfile
	pool.SetOnChange(func(snapshot []SubscriptionProfile) {
		mu.Lock()
		defer mu.Unlock()
		snapshots = append(snapshots, snapshot)
	})

	// Initial push from TeamHub creates two profiles including a tilde home dir.
	reconciled, err := pool.ReconcileConfig([]SubscriptionProfileConfig{
		{ID: "sub-a", Runtime: "claude", Label: "Work", HomeDir: homeA, Priority: 1, Enabled: true},
		{ID: "sub-b", Runtime: "claude", Label: "Personal", HomeDir: "~/.claude-personal", Priority: 2, Enabled: true},
	}, nil)
	if err != nil {
		t.Fatalf("ReconcileConfig initial: %v", err)
	}
	if len(reconciled) != 2 || reconciled[0].ID != "sub-a" || reconciled[1].ID != "sub-b" {
		t.Fatalf("unexpected reconciled profiles: %+v", reconciled)
	}

	// Verify tilde home_dir expands when applying runtime environment.
	env := ApplyProfileEnvironment("claude", reconciled[1], map[string]string{"PATH": "/usr/bin"})
	if strings.HasPrefix(env["CLAUDE_CONFIG_DIR"], "~/") || !strings.HasSuffix(env["CLAUDE_CONFIG_DIR"], ".claude-personal") {
		t.Fatalf("expected expanded CLAUDE_CONFIG_DIR, got %q", env["CLAUDE_CONFIG_DIR"])
	}

	// Daemon observes rate limit and usage on sub-a, and auth_expired on sub-b.
	cooldown := now.Add(30 * time.Minute)
	if _, _, err := pool.MarkRateLimited("sub-a", cooldown, "5h quota"); err != nil {
		t.Fatalf("MarkRateLimited: %v", err)
	}
	if _, err := pool.RecordUsageDelta("sub-a", SubscriptionUsageDelta{InputTokens: 500, OutputTokens: 200, CacheReadTokens: 100, Requests: 3}); err != nil {
		t.Fatalf("RecordUsageDelta: %v", err)
	}
	if _, _, err := pool.MarkAuthExpired("sub-b", "token expired"); err != nil {
		t.Fatalf("MarkAuthExpired: %v", err)
	}

	mu.Lock()
	observedCalls := len(snapshots)
	mu.Unlock()
	if observedCalls != 3 {
		t.Fatalf("expected 3 onChange callbacks (rate_limited, usage, auth_expired), got %d", observedCalls)
	}

	// Subsequent config reconcile re-prioritizes sub-b, keeps Daemon runtime state on sub-a,
	// resets cooldown/error on sub-b, and disables a new profile.
	reconciled, err = pool.ReconcileConfig([]SubscriptionProfileConfig{
		{ID: "sub-a", Runtime: "claude", Label: "Work Renamed", HomeDir: homeA, Priority: 2, Enabled: true},
		{ID: "sub-b", Runtime: "claude", Label: "Personal", HomeDir: "~/.claude-personal", Priority: 1, Enabled: true},
		{ID: "sub-c", Runtime: "codex", Label: "Disabled Codex", Priority: 1, Enabled: false},
	}, []string{"sub-b"})
	if err != nil {
		t.Fatalf("ReconcileConfig update: %v", err)
	}
	byID := map[string]SubscriptionProfile{}
	for _, p := range reconciled {
		byID[p.ID] = p
	}
	if byID["sub-a"].Status != SubscriptionProfileStatusRateLimited || byID["sub-a"].Usage.InputTokens != 500 || byID["sub-a"].Label != "Work Renamed" {
		t.Fatalf("expected sub-a runtime state preserved across config sync, got %+v", byID["sub-a"])
	}
	if byID["sub-b"].Status != SubscriptionProfileStatusReady || byID["sub-b"].LastError != "" || byID["sub-b"].Priority != 1 {
		t.Fatalf("expected sub-b reset to ready, got %+v", byID["sub-b"])
	}
	if byID["sub-c"].Status != SubscriptionProfileStatusDisabled || byID["sub-c"].Enabled {
		t.Fatalf("expected sub-c disabled, got %+v", byID["sub-c"])
	}

	// Advancing clock past cooldown triggers SweepExpiredCooldowns and fires onChange.
	now = cooldown.Add(time.Second)
	if !pool.SweepExpiredCooldowns() {
		t.Fatalf("expected SweepExpiredCooldowns to recover sub-a")
	}
	gotA, ok := pool.Get("sub-a")
	if !ok || gotA.Status != SubscriptionProfileStatusReady || gotA.CooldownUntil != nil {
		t.Fatalf("expected sub-a recovered to ready, got %+v", gotA)
	}
	mu.Lock()
	afterSweepCalls := len(snapshots)
	mu.Unlock()
	if afterSweepCalls != 4 {
		t.Fatalf("expected onChange callback after cooldown sweep, got %d", afterSweepCalls)
	}

	// Deleting sub-a via ReconcileConfig removes it from the pool without touching host credentials.
	if _, err := pool.ReconcileConfig([]SubscriptionProfileConfig{
		{ID: "sub-b", Runtime: "claude", Label: "Personal", HomeDir: "~/.claude-personal", Priority: 1, Enabled: true},
	}, nil); err != nil {
		t.Fatalf("ReconcileConfig delete: %v", err)
	}
	if _, exists := pool.Get("sub-a"); exists {
		t.Fatalf("expected sub-a removed from pool")
	}
	credBytes, err := os.ReadFile(credFile)
	if err != nil || string(credBytes) != `{"secret":"keep-me"}` {
		t.Fatalf("expected host credentials untouched, got err=%v content=%q", err, string(credBytes))
	}

	// Path traversal in tilde home_dir must be rejected without mutating current pool.
	if _, err := pool.ReconcileConfig([]SubscriptionProfileConfig{
		{ID: "sub-bad", Runtime: "claude", Label: "Bad", HomeDir: "~/../etc", Priority: 1, Enabled: true},
	}, nil); !errors.Is(err, ErrSubscriptionProfileInvalid) {
		t.Fatalf("expected ErrSubscriptionProfileInvalid for traversal path, got %v", err)
	}
	if _, exists := pool.Get("sub-b"); !exists {
		t.Fatalf("expected failed ReconcileConfig not to mutate existing profiles")
	}
}
