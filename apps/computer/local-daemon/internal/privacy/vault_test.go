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

	// Advance clock past TTL and verify eviction.
	now = now.Add(11 * time.Minute)
	evicted := vault.SweepExpired()
	if evicted != 1 {
		t.Fatalf("expected 1 evicted session, got %d", evicted)
	}
	if _, found := vault.Lookup("sess-a", "{{COMPANY_1}}"); found {
		t.Fatalf("expected expired placeholder lookup to fail")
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
