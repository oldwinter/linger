package provider

import (
	"context"
	"strings"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravityQuotaFreshness = 5 * time.Minute
	antigravityQuotaTimeout   = 2 * time.Second
)

// Bind the public subject to the exact login key chosen for this connection.
// A discovered label, opaque grant or independent wrapper is insufficient.
func (p pinnedOperationIdentity) quotaSubject(login OperationSpec) string {
	if p.fileWrapper || p.independentWrapper || p.hostStoreUnknown || p.accountKeyHash == "" {
		return ""
	}
	switch login.AntigravityLoginSource {
	case ws.AntigravityStorageKeychain, ws.AntigravityStorageFileStore:
		if p.hasHostActiveIdentity && p.hostActiveIdentity.AccountKeyHash == p.accountKeyHash {
			return p.hostActiveIdentity.Subject
		}
	}
	return ""
}

// Only join explicit per-account readings. The settings projection may also
// show an unscoped fallback or a truncated list, neither of which is evidence.
func orcaQuotaReadings(accounts []orcaAntigravityAccount, limits *orcaRateLimitsSection) map[string]*orcaRateLimitSnapshot {
	if limits == nil {
		return nil
	}
	ids, subjects := map[string]int{}, map[string]int{}
	for _, account := range accounts {
		ids[strings.TrimSpace(account.ID)]++
		subjects[strings.TrimSpace(account.Subject)]++
	}
	byID := make(map[string]*orcaAntigravityRateLimit)
	for i := range limits.AntigravityAccounts {
		row := &limits.AntigravityAccounts[i]
		id := strings.TrimSpace(row.AccountID)
		if _, duplicate := byID[id]; duplicate {
			byID[id] = nil
		} else {
			byID[id] = row
		}
	}
	out := make(map[string]*orcaRateLimitSnapshot)
	for _, account := range accounts {
		row := byID[account.ID]
		if row == nil || row.RateLimits == nil || account.ID == "" || row.AccountID != account.ID || ids[account.ID] != 1 ||
			account.Subject == "" || subjects[account.Subject] != 1 ||
			row.Email != "" && account.Email != "" && !strings.EqualFold(row.Email, account.Email) {
			continue
		}
		r := row.RateLimits
		if r.Status != "ok" || r.UpdatedAt <= 0 || r.Provider != "" && r.Provider != "antigravity" ||
			len(r.Error) != 0 && string(r.Error) != "null" ||
			r.UsageMetadata.Account.ID != "" && r.UsageMetadata.Account.ID != account.ID {
			continue
		}
		out[account.Subject] = r
	}
	return out
}

// A zero deadline with ok=true means every window explicitly has headroom.
// If several are exhausted, the last reset is the first safe retry time.
func (r *orcaRateLimitSnapshot) quotaDeadline(bucket string, now time.Time) (deadline time.Time, ok bool) {
	var short, weekly bool
	seen := make(map[string]bool)
	for _, b := range r.Buckets {
		group, window, found := strings.Cut(b.ID, "-")
		if !found || window == "" || group != AntigravityQuotaBucketGemini && group != AntigravityQuotaBucket3P {
			return time.Time{}, false
		}
		if group != bucket {
			continue
		}
		if seen[b.ID] || b.WindowMinutes <= 0 || b.UsedPercent == nil || *b.UsedPercent < 0 || *b.UsedPercent > 100 {
			return time.Time{}, false
		}
		seen[b.ID] = true
		switch window {
		case "5h":
			short = b.WindowMinutes == 300
		case "weekly":
			weekly = b.WindowMinutes == 10080
		}
		if *b.UsedPercent == 100 {
			if b.ResetsAt == nil {
				return time.Time{}, false
			}
			reset := time.UnixMilli(*b.ResetsAt).UTC()
			if !reset.After(now) || reset.After(now.Add(MaxQuotaBackoff)) {
				return time.Time{}, false
			}
			if reset.After(deadline) {
				deadline = reset
			}
		}
	}
	return deadline, short && weekly
}

// Capture before I/O. Pointer identity also fences clear/recreate of a key.
type antigravityQuotaRead struct {
	key                 string
	entry               *quotaCooldownEntry
	version, generation uint64
}

func (t *QuotaCooldownTracker) quotaReadLocked(key string, entry *quotaCooldownEntry) antigravityQuotaRead {
	return antigravityQuotaRead{key, entry, entry.version, t.generations["antigravity"]}
}

// BeginAntigravityQuotaRefresh snapshots only existing eligible limits for
// the owner-authorized vault read. A subsequent 429 always wins.
func (t *QuotaCooldownTracker) BeginAntigravityQuotaRefresh() func(AntigravityStatusSnapshot) {
	var reads []antigravityQuotaRead
	if t != nil {
		now := t.currentTime()
		t.mu.Lock()
		for key, entry := range t.entries {
			if entry.antigravitySubject != "" && entry.resetsAt.After(now) {
				reads = append(reads, t.quotaReadLocked(key, entry))
			}
		}
		t.mu.Unlock()
	}
	return func(snapshot AntigravityStatusSnapshot) {
		for _, read := range reads {
			t.applyAntigravityQuota(read, snapshot)
		}
	}
}

func (t *QuotaCooldownTracker) applyAntigravityQuota(read antigravityQuotaRead, snapshot AntigravityStatusSnapshot) {
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	entry := t.entries[read.key]
	if entry != read.entry || entry.version != read.version || t.generations["antigravity"] != read.generation ||
		!entry.resetsAt.After(now) || snapshot.IdentityInconclusive {
		return
	}
	r := snapshot.quotaBySubject[entry.antigravitySubject]
	if r == nil {
		return
	}
	at := time.UnixMilli(r.UpdatedAt)
	if !at.After(entry.limitedAt) || !at.After(entry.verifiedAt) || at.After(now) || now.Sub(at) >= antigravityQuotaFreshness {
		return
	}
	reset, ok := r.quotaDeadline(entry.modelBucket, now)
	if !ok {
		return
	}
	if reset.IsZero() {
		delete(t.entries, read.key)
		return
	}
	entry.version++
	entry.resetsAt, entry.parsedResetTime = reset, true
	entry.verifiedAt, entry.probeBackoff, entry.probeAfter = at, 0, time.Time{}
}

func (e Executor) checkLoginQuota(ctx context.Context, login OperationSpec, pinned pinnedOperationIdentity) (string, QuotaCooldown, bool) {
	t := e.QuotaCooldown
	key, active, cooling := activeQuotaCooldownForSpecWithIdentity(t, login, pinned.credFingerprint, pinned.accountKeyHash)
	if !cooling || e.AntigravityQuotaInspector == nil || active.Runtime != "antigravity" ||
		active.ModelBucket == AntigravityQuotaBucketAll {
		return key, active, cooling
	}
	if subject := pinned.quotaSubject(login); subject != "" {
		t.verifyAntigravityQuota(ctx, key, subject, e.AntigravityQuotaInspector)
		// Recheck both keys after the unlocked read, including a concurrent
		// account-wide limit or a new write to the same bucket.
		return activeQuotaCooldownForSpecWithIdentity(t, login, pinned.credFingerprint, pinned.accountKeyHash)
	}
	return key, active, cooling
}

func (t *QuotaCooldownTracker) verifyAntigravityQuota(ctx context.Context, key, subject string, inspector *AntigravityAccountInspector) {
	now := t.currentTime()
	t.mu.Lock()
	entry := t.entries[key]
	if entry == nil || entry.antigravitySubject != subject || !entry.resetsAt.After(now) ||
		entry.verifiedAt.After(entry.limitedAt) && now.Sub(entry.verifiedAt) < antigravityQuotaFreshness {
		t.mu.Unlock()
		return
	}
	ctx, cancel := context.WithTimeout(ctx, antigravityQuotaTimeout)
	defer cancel()
	if done := entry.probeDone; done != nil {
		t.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
		}
		return
	}
	if now.Before(entry.probeAfter) || ctx.Err() != nil {
		t.mu.Unlock()
		return
	}
	read := t.quotaReadLocked(key, entry)
	entry.probeDone = make(chan struct{})
	entry.probeBackoff = min(max(15*time.Second, 2*entry.probeBackoff), antigravityQuotaFreshness)
	entry.probeAfter = now.Add(entry.probeBackoff)
	t.mu.Unlock()

	// Use the daemon's trusted inspector environment, never a Run's PATH.
	snapshot, err := inspector.inspect(ctx, nil, true)
	if err == nil && ctx.Err() == nil {
		t.applyAntigravityQuota(read, snapshot)
	}
	t.mu.Lock()
	close(entry.probeDone)
	entry.probeDone = nil
	t.mu.Unlock()
}
