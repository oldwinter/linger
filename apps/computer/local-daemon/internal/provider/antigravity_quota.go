package provider

import (
	"context"
	"encoding/json"
	"log/slog"
	"maps"
	"math"
	"os"
	"strings"
	"time"

	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	antigravityQuotaFreshness    = 5 * time.Minute
	antigravityQuotaTimeout      = 2 * time.Second
	antigravityCLIQuotaTimeout   = 8 * time.Second
	antigravityCLIMinCooldownAge = 15 * time.Second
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

type antigravityCLIUsageResponse struct {
	Status  string `json:"status"`
	Command *struct {
		Name string `json:"name"`
		Data *struct {
			Groups []struct {
				Name    string `json:"name"`
				Buckets []struct {
					ID                string   `json:"id"`
					Window            string   `json:"window"`
					RemainingFraction *float64 `json:"remaining_fraction"`
					ResetTime         string   `json:"reset_time"`
				} `json:"buckets"`
			} `json:"groups"`
		} `json:"data"`
	} `json:"command"`
}

func antigravityCLIWindowMinutes(window string) int {
	switch strings.ToLower(strings.TrimSpace(window)) {
	case "5h":
		return 300
	case "weekly":
		return 10080
	case "daily":
		return 1440
	default:
		return 0
	}
}

// parseAntigravityCLIUsage strictly validates `agy usage --json` output into
// the shared rate-limit snapshot representation used by quotaDeadline.
func parseAntigravityCLIUsage(raw []byte, now time.Time) (*orcaRateLimitSnapshot, bool) {
	var resp antigravityCLIUsageResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, false
	}
	if !strings.EqualFold(strings.TrimSpace(resp.Status), "SUCCESS") ||
		resp.Command == nil ||
		!strings.EqualFold(strings.TrimSpace(resp.Command.Name), "usage") ||
		resp.Command.Data == nil ||
		len(resp.Command.Data.Groups) == 0 {
		return nil, false
	}
	buckets := make([]orcaRateLimitBucket, 0, 4)
	for _, group := range resp.Command.Data.Groups {
		for _, item := range group.Buckets {
			id := strings.ToLower(strings.TrimSpace(item.ID))
			bucketGroup, windowFromID, found := strings.Cut(id, "-")
			if !found || windowFromID == "" || (bucketGroup != AntigravityQuotaBucketGemini && bucketGroup != AntigravityQuotaBucket3P) {
				return nil, false
			}
			window := strings.ToLower(strings.TrimSpace(item.Window))
			if window != "" && window != windowFromID {
				return nil, false
			}
			if window == "" {
				window = windowFromID
			}
			windowMinutes := antigravityCLIWindowMinutes(window)
			if item.RemainingFraction == nil {
				return nil, false
			}
			remaining := *item.RemainingFraction
			if math.IsNaN(remaining) || math.IsInf(remaining, 0) || remaining < 0 || remaining > 1 {
				return nil, false
			}
			var used float64
			switch {
			case remaining <= 0:
				used = 100
			case remaining >= 1:
				used = 0
			default:
				used = (1 - remaining) * 100
			}
			var resetsAt *int64
			if resetRaw := strings.TrimSpace(item.ResetTime); resetRaw != "" {
				parsed, err := time.Parse(time.RFC3339Nano, resetRaw)
				if err != nil {
					return nil, false
				}
				ms := parsed.UTC().UnixMilli()
				resetsAt = &ms
			}
			buckets = append(buckets, orcaRateLimitBucket{
				ID:            id,
				UsedPercent:   &used,
				WindowMinutes: windowMinutes,
				ResetsAt:      resetsAt,
			})
		}
	}
	if len(buckets) == 0 {
		return nil, false
	}
	return &orcaRateLimitSnapshot{
		Provider:  "antigravity",
		Status:    "ok",
		UpdatedAt: now.UTC().UnixMilli(),
		Buckets:   buckets,
	}, true
}

// A recent timestamp alone cannot establish that the cache has usable quota.
// Accounts may report only one family. Validate each family actually present.
func (r *orcaRateLimitSnapshot) hasCompleteQuotaWindows(now time.Time) bool {
	checked := make(map[string]bool)
	for _, b := range r.Buckets {
		group, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(b.ID)), "-")
		if !checked[group] {
			if _, ok := r.quotaDeadline(group, now); !ok {
				return false
			}
			checked[group] = true
		}
	}
	return len(checked) > 0
}

// A zero deadline with ok=true means every window explicitly has headroom.
// If several are exhausted, the last reset is the first safe retry time.
func (r *orcaRateLimitSnapshot) quotaDeadline(bucket string, now time.Time) (deadline time.Time, ok bool) {
	var short, weekly bool
	seen := make(map[string]bool)
	for _, b := range r.Buckets {
		id := strings.ToLower(strings.TrimSpace(b.ID))
		group, window, found := strings.Cut(id, "-")
		if !found || window == "" || group != AntigravityQuotaBucketGemini && group != AntigravityQuotaBucket3P {
			return time.Time{}, false
		}
		if group != bucket {
			continue
		}
		if seen[id] || b.WindowMinutes <= 0 || b.UsedPercent == nil || *b.UsedPercent < 0 || *b.UsedPercent > 100 {
			return time.Time{}, false
		}
		seen[id] = true
		switch window {
		case "5h":
			short = b.WindowMinutes == 300
		case "weekly":
			weekly = b.WindowMinutes == 10080
		case "daily":
			if b.WindowMinutes != 1440 {
				return time.Time{}, false
			}
		default:
			// Fail closed on unmodeled windows in the target family so an
			// unrecognized quota window can never falsely clear a cooldown.
			return time.Time{}, false
		}
		if *b.UsedPercent >= 100 {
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

func (t *QuotaCooldownTracker) applyAntigravityQuota(read antigravityQuotaRead, snapshot AntigravityStatusSnapshot) bool {
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	entry := t.entries[read.key]
	if entry != read.entry || entry.version != read.version || t.generations["antigravity"] != read.generation ||
		!entry.resetsAt.After(now) || snapshot.IdentityInconclusive {
		return false
	}
	r := snapshot.quotaBySubject[entry.antigravitySubject]
	if r == nil {
		return false
	}
	at := time.UnixMilli(r.UpdatedAt)
	if !at.After(entry.limitedAt) || !at.After(entry.verifiedAt) || at.After(now) || now.Sub(at) >= antigravityQuotaFreshness {
		return false
	}
	reset, ok := r.quotaDeadline(entry.modelBucket, now)
	if !ok {
		return false
	}
	if reset.IsZero() {
		delete(t.entries, read.key)
		return true
	}
	entry.version++
	entry.resetsAt, entry.parsedResetTime = reset, true
	entry.verifiedAt, entry.probeBackoff, entry.probeAfter = at, 0, time.Time{}
	return true
}

func (t *QuotaCooldownTracker) applyAntigravityLiveReading(read antigravityQuotaRead, reading *orcaRateLimitSnapshot) bool {
	if reading == nil {
		return false
	}
	now := t.currentTime()
	t.mu.Lock()
	defer t.mu.Unlock()
	entry := t.entries[read.key]
	if entry != read.entry || entry.version != read.version || t.generations["antigravity"] != read.generation ||
		!entry.resetsAt.After(now) {
		return false
	}
	reset, ok := reading.quotaDeadline(entry.modelBucket, now)
	if !ok {
		return false
	}
	if reset.IsZero() {
		delete(t.entries, read.key)
		slog.Info("runner.quota_cooldown.cleared_by_live_refresh",
			"provider", "antigravity",
			"model_bucket", entry.modelBucket,
			"source", "agy_usage",
		)
		return true
	}
	entry.version++
	entry.resetsAt, entry.parsedResetTime = reset, true
	entry.verifiedAt, entry.probeBackoff, entry.probeAfter = now, 0, time.Time{}
	return true
}

type antigravityCLIQuotaProbe struct {
	executable         string
	loginSource        ws.AntigravityCredentialStorageMode
	verifyStillCurrent func() bool
}

func hasExplicitAntigravityAppDataOverride(env map[string]string) bool {
	return strings.TrimSpace(ws.EnvLookup(env, "ANTIGRAVITY_APP_DATA_DIR")) != "" ||
		strings.TrimSpace(ws.EnvLookup(env, "ANTIGRAVITY_HOME")) != ""
}

func buildAntigravityCLIUsageEnv(baseEnv map[string]string, loginSource ws.AntigravityCredentialStorageMode) map[string]string {
	var env map[string]string
	if len(baseEnv) > 0 {
		env = maps.Clone(baseEnv)
	} else {
		raw := os.Environ()
		env = make(map[string]string, len(raw)+1)
		for _, entry := range raw {
			if idx := strings.IndexByte(entry, '='); idx > 0 {
				env[entry[:idx]] = entry[idx+1:]
			}
		}
	}
	removeAntigravityAPIKeys(env)
	maps.DeleteFunc(env, func(name, _ string) bool {
		return strings.EqualFold(name, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
	})
	if loginSource == ws.AntigravityStorageFileStore {
		env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "1"
	}
	return env
}

func buildAntigravityCLIQuotaProbe(e Executor, login OperationSpec, pinned pinnedOperationIdentity) *antigravityCLIQuotaProbe {
	if airgap.Enabled() || e.AntigravityQuotaInspector == nil {
		return nil
	}
	if pinned.fileWrapper || pinned.independentWrapper || pinned.hostStoreUnknown {
		return nil
	}
	if login.AntigravityLoginSource != ws.AntigravityStorageKeychain &&
		login.AntigravityLoginSource != ws.AntigravityStorageFileStore {
		return nil
	}
	if login.AntigravityLoginSource == ws.AntigravityStorageKeychain && !pinned.hostKeychainActive {
		return nil
	}
	if pinned.hasHostActiveIdentity && pinned.hostActiveIdentity.AccountKeyHash != pinned.accountKeyHash {
		return nil
	}
	executable := strings.TrimSpace(login.ExecutablePath)
	if executable == "" || ws.IsCustomAntigravityWrapperPath(executable, login.ExecutableOverride) {
		return nil
	}
	// `agy usage --json` always resolves `$HOME/.gemini/antigravity-cli` or the
	// host Keychain and ignores custom ANTIGRAVITY_APP_DATA_DIR / ANTIGRAVITY_HOME.
	if hasExplicitAntigravityAppDataOverride(login.Environment) ||
		hasExplicitAntigravityAppDataOverride(e.AntigravityQuotaInspector.effectiveEnv(nil)) {
		return nil
	}
	credFingerprintFn := e.antigravityCredentialFingerprint()
	expectedFingerprint := pinned.credFingerprint
	loginEnv := login.Environment
	return &antigravityCLIQuotaProbe{
		executable:  executable,
		loginSource: login.AntigravityLoginSource,
		verifyStillCurrent: func() bool {
			return strings.TrimSpace(credFingerprintFn(loginEnv)) == expectedFingerprint
		},
	}
}

func (e Executor) checkLoginQuota(ctx context.Context, login OperationSpec, pinned pinnedOperationIdentity) (string, QuotaCooldown, bool) {
	t := e.QuotaCooldown
	key, active, cooling := activeQuotaCooldownForSpecWithIdentity(t, login, pinned.credFingerprint, pinned.accountKeyHash)
	if !cooling || e.AntigravityQuotaInspector == nil || active.Runtime != "antigravity" ||
		active.ModelBucket == AntigravityQuotaBucketAll {
		return key, active, cooling
	}
	subject := pinned.quotaSubject(login)
	allowSubjectlessKeychain := subject == "" &&
		!pinned.fileWrapper &&
		!pinned.independentWrapper &&
		!pinned.hostStoreUnknown &&
		!pinned.hasHostActiveIdentity &&
		pinned.hostKeychainActive &&
		login.AntigravityLoginSource == ws.AntigravityStorageKeychain
	if subject == "" && !allowSubjectlessKeychain {
		return key, active, cooling
	}
	cliProbe := buildAntigravityCLIQuotaProbe(e, login, pinned)
	if subject == "" && cliProbe == nil {
		return key, active, cooling
	}
	t.verifyAntigravityQuotaWithCLI(ctx, key, subject, e.AntigravityQuotaInspector, cliProbe)
	// Recheck both keys after the unlocked read, including a concurrent
	// account-wide limit or a new write to the same bucket.
	return activeQuotaCooldownForSpecWithIdentity(t, login, pinned.credFingerprint, pinned.accountKeyHash)
}

func (t *QuotaCooldownTracker) verifyAntigravityQuota(ctx context.Context, key, subject string, inspector *AntigravityAccountInspector) {
	t.verifyAntigravityQuotaWithCLI(ctx, key, subject, inspector, nil)
}

func (t *QuotaCooldownTracker) verifyAntigravityQuotaWithCLI(
	ctx context.Context,
	key, subject string,
	inspector *AntigravityAccountInspector,
	cliProbe *antigravityCLIQuotaProbe,
) {
	if ctx == nil {
		ctx = context.Background()
	}
	now := t.currentTime()
	waitTimeout := antigravityQuotaTimeout
	if cliProbe != nil {
		waitTimeout = antigravityQuotaTimeout + antigravityCLIQuotaTimeout
	}

	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	entry := t.entries[key]
	if entry == nil || entry.antigravitySubject != subject || !entry.resetsAt.After(now) ||
		!entry.verifiedAt.IsZero() && !entry.verifiedAt.Before(entry.limitedAt) && now.Sub(entry.verifiedAt) < antigravityQuotaFreshness {
		t.mu.Unlock()
		return
	}
	if done := entry.probeDone; done != nil {
		t.mu.Unlock()
		waitCtx, cancelWait := context.WithTimeout(ctx, waitTimeout)
		defer cancelWait()
		select {
		case <-done:
		case <-waitCtx.Done():
		}
		return
	}
	if now.Before(entry.probeAfter) || ctx.Err() != nil {
		t.mu.Unlock()
		return
	}
	cooldownAge := now.Sub(entry.limitedAt)
	if subject == "" && cooldownAge < antigravityCLIMinCooldownAge {
		// Defer the initial live CLI probe past the burst-429 floor without
		// escalating backoff so the first retry after 15s checks immediately.
		earliest := entry.limitedAt.Add(antigravityCLIMinCooldownAge)
		if entry.probeAfter.IsZero() || earliest.Before(entry.probeAfter) {
			entry.probeAfter = earliest
		}
		t.mu.Unlock()
		return
	}
	read := t.quotaReadLocked(key, entry)
	done := make(chan struct{})
	entry.probeDone = done
	entry.probeBackoff = min(max(15*time.Second, 2*entry.probeBackoff), antigravityQuotaFreshness)
	entry.probeAfter = now.Add(entry.probeBackoff)
	// Detach the shared singleflight probe from the initiating caller's
	// cancellation so canceling Caller A never aborts the refresh for Caller B,
	// while still bounding the probe via timeouts and tracker Close().
	probeCtx, probeCancel := context.WithCancel(context.WithoutCancel(ctx))
	if t.activeProbes == nil {
		t.activeProbes = make(map[uint64]context.CancelFunc)
	}
	t.nextProbeID++
	probeID := t.nextProbeID
	t.activeProbes[probeID] = probeCancel
	t.probeWG.Add(1)
	t.mu.Unlock()

	go func() {
		defer func() {
			probeCancel()
			t.mu.Lock()
			delete(t.activeProbes, probeID)
			if entry.probeDone == done {
				entry.probeDone = nil
			}
			close(done)
			t.mu.Unlock()
			t.probeWG.Done()
		}()
		t.runAntigravityQuotaProbe(probeCtx, key, subject, entry, read, cooldownAge, inspector, cliProbe)
	}()

	waitCtx, cancelWait := context.WithTimeout(ctx, waitTimeout)
	defer cancelWait()
	select {
	case <-done:
	case <-waitCtx.Done():
	}
}

func (t *QuotaCooldownTracker) runAntigravityQuotaProbe(
	probeCtx context.Context,
	key, subject string,
	entry *quotaCooldownEntry,
	read antigravityQuotaRead,
	cooldownAge time.Duration,
	inspector *AntigravityAccountInspector,
	cliProbe *antigravityCLIQuotaProbe,
) {
	applied := false
	if subject != "" && inspector != nil {
		// Use the daemon's trusted inspector environment, never a Run's PATH.
		orcaCtx, cancelOrca := context.WithTimeout(probeCtx, antigravityQuotaTimeout)
		snapshot, err := inspector.inspect(orcaCtx, nil, true)
		cancelOrca()
		if err == nil && probeCtx.Err() == nil {
			applied = t.applyAntigravityQuota(read, snapshot)
		}
	}
	if applied || cliProbe == nil || inspector == nil || probeCtx.Err() != nil || airgap.Enabled() {
		return
	}
	if cooldownAge < antigravityCLIMinCooldownAge {
		// Orca did not have a post-429 reading yet; schedule the first live CLI
		// refresh right at the 15s floor instead of waiting a longer backoff.
		t.mu.Lock()
		if cur := t.entries[key]; cur == entry {
			earliest := cur.limitedAt.Add(antigravityCLIMinCooldownAge)
			if earliest.Before(cur.probeAfter) {
				cur.probeAfter = earliest
			}
			cur.probeBackoff = 0
		}
		t.mu.Unlock()
		return
	}
	if cliProbe.verifyStillCurrent != nil && !cliProbe.verifyStillCurrent() {
		return
	}
	probeEnv := buildAntigravityCLIUsageEnv(inspector.effectiveEnv(nil), cliProbe.loginSource)
	raw, err := inspector.runCLIQuota(probeCtx, cliProbe.executable, probeEnv)
	if err != nil || probeCtx.Err() != nil {
		return
	}
	if cliProbe.verifyStillCurrent != nil && !cliProbe.verifyStillCurrent() {
		return
	}
	reading, ok := parseAntigravityCLIUsage(raw, t.currentTime())
	if !ok {
		return
	}
	t.applyAntigravityLiveReading(read, reading)
}
