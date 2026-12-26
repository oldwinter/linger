package privacy

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestVaultDeterministicSessionScopingAndTTL(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 2, 12, 0, 0, 0, time.UTC)
	vault := NewVault(VaultConfig{
		SessionTTL: 10 * time.Minute,
		Clock:      func() time.Time { return now },
	})

	p1 := vault.GetOrCreatePlaceholder("sess-a", CategoryCompany, "Acme Corp")
	p1Again := vault.GetOrCreatePlaceholder("sess-a", CategoryCompany, "Acme Corp")
	p2 := vault.GetOrCreatePlaceholder("sess-a", CategoryCompany, "Beta Labs")
	pOtherSess := vault.GetOrCreatePlaceholder("sess-b", CategoryCompany, "Acme Corp")

	if p1 != "{{COMPANY_1}}" || p1Again != "{{COMPANY_1}}" {
		t.Fatalf("expected deterministic {{COMPANY_1}}, got %q / %q", p1, p1Again)
	}
	if p2 != "{{COMPANY_2}}" {
		t.Fatalf("expected {{COMPANY_2}}, got %q", p2)
	}
	if pOtherSess != "{{COMPANY_1}}" {
		t.Fatalf("expected isolated counter in sess-b, got %q", pOtherSess)
	}

	// Ensure stats never expose raw values.
	stats, ok := vault.SessionStats("sess-a")
	if !ok || stats.TotalEntries != 2 || stats.CategoryCounts["COMPANY"] != 2 {
		t.Fatalf("unexpected stats: %+v (ok=%v)", stats, ok)
	}
	statsJSON, _ := json.Marshal(stats)
	if strings.Contains(string(statsJSON), "Acme Corp") || strings.Contains(string(statsJSON), "Beta Labs") {
		t.Fatalf("vault stats leaked raw secrets: %s", statsJSON)
	}

	// Explicit Purge clears only target session.
	vault.Purge("sess-b")
	if vault.HasSession("sess-b") {
		t.Fatalf("expected sess-b purged")
	}
	if !vault.HasSession("sess-a") {
		t.Fatalf("expected sess-a intact after purging sess-b")
	}

	// Verify eviction zeroes session maps and drops SessionCount to 0 without new requests.
	now = now.Add(11 * time.Minute)
	evicted := vault.SweepExpired()
	if evicted != 1 {
		t.Fatalf("expected 1 evicted session, got %d", evicted)
	}
	if vault.SessionCount() != 0 {
		t.Fatalf("expected SessionCount() == 0 after SweepExpired, got %d", vault.SessionCount())
	}
	if _, found := vault.Lookup("sess-a", "{{COMPANY_1}}"); found {
		t.Fatalf("expected expired placeholder lookup to fail")
	}
}

func TestVaultSweepExpiredDefault30MinZeroInboundRequests(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	vault := NewVault(VaultConfig{
		Clock: func() time.Time { return now },
	})

	for i := 0; i < 8; i++ {
		sessID := fmt.Sprintf("idle-sess-%d", i)
		vault.GetOrCreatePlaceholder(sessID, CategoryAPIKey, fmt.Sprintf("sk-secret-value-%d", i))
	}
	if vault.SessionCount() != 8 {
		t.Fatalf("expected 8 retained sessions, got %d", vault.SessionCount())
	}

	// Still active at 29m.
	now = now.Add(29 * time.Minute)
	if evicted := vault.SweepExpired(); evicted != 0 || vault.SessionCount() != 8 {
		t.Fatalf("expected 0 evicted at 29m, got evicted=%d count=%d", evicted, vault.SessionCount())
	}

	// Past default 30m TTL with zero new inbound requests -> deterministically zeroed & deleted.
	now = now.Add(2 * time.Minute)
	evicted := vault.SweepExpired()
	if evicted != 8 {
		t.Fatalf("expected 8 expired sessions evicted, got %d", evicted)
	}
	if vault.SessionCount() != 0 {
		t.Fatalf("expected SessionCount() == 0 after SweepExpired, got %d", vault.SessionCount())
	}

	// Nil receiver safety.
	var nilVault *Vault
	if nilVault.SweepExpired() != 0 || nilVault.SessionCount() != 0 {
		t.Fatalf("expected nil Vault SweepExpired/SessionCount to return 0")
	}
}

func TestVaultConcurrentAccess(t *testing.T) {
	t.Parallel()

	vault := NewVault(VaultConfig{SessionTTL: time.Hour})
	var wg sync.WaitGroup
	for g := 0; g < 16; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			session := fmt.Sprintf("sess-%d", id%4)
			for i := 0; i < 50; i++ {
				raw := fmt.Sprintf("10.0.%d.%d", id%4, i%10)
				ph := vault.GetOrCreatePlaceholder(session, CategoryInternalIP, raw)
				got, ok := vault.Lookup(session, ph)
				if !ok || got != raw {
					t.Errorf("concurrent lookup mismatch for %s -> %s (got %q, ok=%v)", ph, raw, got, ok)
				}
			}
		}(g)
	}
	wg.Wait()
}

func TestVaultEnforcesBoundedSessionsAndEntriesPerSessionLRU(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	vault := NewVault(VaultConfig{
		SessionTTL:           time.Hour,
		MaxSessions:          3,
		MaxEntriesPerSession: 3,
		Clock:                func() time.Time { return now },
	})

	// 1. Session cap with LRU eviction.
	pA := vault.GetOrCreatePlaceholder("sess-1", CategoryEmail, "a@example.com")
	vault.GetOrCreatePlaceholder("sess-2", CategoryEmail, "b@example.com")
	vault.GetOrCreatePlaceholder("sess-3", CategoryEmail, "c@example.com")

	// Touch sess-1 via Lookup so sess-2 becomes the LRU session.
	if raw, ok := vault.Lookup("sess-1", pA); !ok || raw != "a@example.com" {
		t.Fatalf("expected sess-1 lookup to succeed, got (%q, %v)", raw, ok)
	}

	// Adding sess-4 must evict sess-2 while keeping sess-1, sess-3, and sess-4.
	vault.GetOrCreatePlaceholder("sess-4", CategoryEmail, "d@example.com")
	if vault.HasSession("sess-2") {
		t.Fatal("expected LRU session sess-2 to be evicted")
	}
	for _, kept := range []string{"sess-1", "sess-3", "sess-4"} {
		if !vault.HasSession(kept) {
			t.Fatalf("expected session %s to remain after LRU eviction", kept)
		}
	}

	// 2. Per-session entry cap with LRU eviction and monotonic placeholder IDs.
	e1 := vault.GetOrCreatePlaceholder("sess-cap", CategoryEmail, "one@example.com")
	e2 := vault.GetOrCreatePlaceholder("sess-cap", CategoryEmail, "two@example.com")
	e3 := vault.GetOrCreatePlaceholder("sess-cap", CategoryEmail, "three@example.com")

	// Touch e1 so e2 becomes the oldest entry in sess-cap.
	if got := vault.GetOrCreatePlaceholder("sess-cap", CategoryEmail, "one@example.com"); got != e1 {
		t.Fatalf("expected deterministic reuse of %s, got %s", e1, got)
	}

	// Adding a 4th entry must evict e2 and allocate {{EMAIL_4}} (never reusing {{EMAIL_2}}).
	e4 := vault.GetOrCreatePlaceholder("sess-cap", CategoryEmail, "four@example.com")
	if e4 != "{{EMAIL_4}}" {
		t.Fatalf("expected monotonic placeholder {{EMAIL_4}}, got %q", e4)
	}
	if _, ok := vault.Lookup("sess-cap", e2); ok {
		t.Fatalf("expected LRU entry %s to be evicted", e2)
	}
	for placeholder, wantRaw := range map[string]string{
		e1: "one@example.com",
		e3: "three@example.com",
		e4: "four@example.com",
	} {
		if raw, ok := vault.Lookup("sess-cap", placeholder); !ok || raw != wantRaw {
			t.Fatalf("Lookup(%s) = (%q, %v), want (%q, true)", placeholder, raw, ok, wantRaw)
		}
	}
	stats, ok := vault.SessionStats("sess-cap")
	if !ok || stats.TotalEntries != 3 {
		t.Fatalf("expected TotalEntries=3 under cap, got %+v (ok=%v)", stats, ok)
	}

	// Verify default caps are configured when zero.
	defVault := NewVault(VaultConfig{})
	if defVault.maxSessions != DefaultMaxSessions || defVault.maxEntriesPerSession != DefaultMaxEntriesPerSession {
		t.Fatalf("unexpected default caps: sessions=%d entries=%d", defVault.maxSessions, defVault.maxEntriesPerSession)
	}
}
