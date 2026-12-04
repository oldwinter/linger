package provider

import (
	"errors"
	"path/filepath"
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
