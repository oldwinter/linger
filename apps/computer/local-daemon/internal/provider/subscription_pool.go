package provider

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

const (
	// SubscriptionAccountsFilename is the owner-only JSON store file name
	// persisted under the Computer Daemon's state directory.
	SubscriptionAccountsFilename = "subscription-accounts.json"

	maxSubscriptionProfilesPerPool = 64
	maxSubscriptionProfileLabel    = 120
	maxSubscriptionConfigRef       = 256
	maxSubscriptionHomeDir         = 1024
	maxSubscriptionPriority        = 1000
	maxSubscriptionStoreBytes      = 2 * 1024 * 1024
)

// Subscription account pool sentinel errors.
var (
	ErrSubscriptionProfileInvalid  = errors.New("subscription profile input is invalid")
	ErrSubscriptionProfileNotFound = errors.New("subscription profile was not found")
	ErrSubscriptionProfileConflict = errors.New("subscription profile conflicts with an existing profile")
	ErrSubscriptionPoolFull        = errors.New("subscription account pool has reached its capacity")
)

// SubscriptionProfileStatus represents the operational health state of one
// configured subscription profile.
type SubscriptionProfileStatus string

// Subscription profile lifecycle statuses.
const (
	SubscriptionProfileStatusReady       SubscriptionProfileStatus = "ready"
	SubscriptionProfileStatusRateLimited SubscriptionProfileStatus = "rate_limited"
	SubscriptionProfileStatusAuthExpired SubscriptionProfileStatus = "auth_expired"
	SubscriptionProfileStatusDisabled    SubscriptionProfileStatus = "disabled"
)

// SubscriptionUsageSnapshot tracks cumulative token/request telemetry and the
// latest observed quota reset window for one subscription profile.
type SubscriptionUsageSnapshot struct {
	InputTokens     int64      `json:"input_tokens"`
	OutputTokens    int64      `json:"output_tokens"`
	CacheReadTokens int64      `json:"cache_read_tokens,omitempty"`
	Requests        int64      `json:"requests"`
	WindowResetAt   *time.Time `json:"window_reset_at,omitempty"`
	UpdatedAt       *time.Time `json:"updated_at,omitempty"`
}

// SubscriptionProfile describes one named subscription account configuration
// for a subscription-backed runtime (claude, codex, antigravity, gemini,
// cursor, opencode, or hermes).
type SubscriptionProfile struct {
	ID              string                    `json:"id"`
	Runtime         string                    `json:"runtime"`
	Label           string                    `json:"label"`
	HomeDir         string                    `json:"home_dir,omitempty"`
	ConfigRef       string                    `json:"config_ref,omitempty"`
	Priority        int                       `json:"priority"`
	Enabled         bool                      `json:"enabled"`
	Status          SubscriptionProfileStatus `json:"status"`
	CooldownUntil   *time.Time                `json:"cooldown_until,omitempty"`
	BucketCooldowns map[string]time.Time      `json:"bucket_cooldowns,omitempty"`
	LastError       string                    `json:"last_error,omitempty"`
	Usage           SubscriptionUsageSnapshot `json:"usage"`
	CreatedAt       time.Time                 `json:"created_at"`
	UpdatedAt       time.Time                 `json:"updated_at"`
}

// AddSubscriptionProfileInput configures a new subscription profile in a pool.
type AddSubscriptionProfileInput struct {
	ID        string `json:"id,omitempty"`
	Runtime   string `json:"runtime"`
	Label     string `json:"label"`
	HomeDir   string `json:"home_dir,omitempty"`
	ConfigRef string `json:"config_ref,omitempty"`
	Priority  int    `json:"priority,omitempty"`
	Enabled   *bool  `json:"enabled,omitempty"`
}

// UpdateSubscriptionProfileInput patches mutable fields on an existing profile.
type UpdateSubscriptionProfileInput struct {
	Label     *string `json:"label,omitempty"`
	HomeDir   *string `json:"home_dir,omitempty"`
	ConfigRef *string `json:"config_ref,omitempty"`
	Priority  *int    `json:"priority,omitempty"`
	Enabled   *bool   `json:"enabled,omitempty"`
}

// SubscriptionUsageDelta reports token counts from one completed run.
type SubscriptionUsageDelta struct {
	InputTokens     int64
	OutputTokens    int64
	CacheReadTokens int64
	Requests        int64
}

// SubscriptionUsageSummary aggregates pool health and token telemetry across
// all matching profiles.
type SubscriptionUsageSummary struct {
	TotalProfiles       int        `json:"total_profiles"`
	ReadyProfiles       int        `json:"ready_profiles"`
	RateLimitedProfiles int        `json:"rate_limited_profiles"`
	AuthExpiredProfiles int        `json:"auth_expired_profiles"`
	DisabledProfiles    int        `json:"disabled_profiles"`
	TotalInputTokens    int64      `json:"total_input_tokens"`
	TotalOutputTokens   int64      `json:"total_output_tokens"`
	TotalCacheRead      int64      `json:"total_cache_read_tokens"`
	TotalRequests       int64      `json:"total_requests"`
	EarliestResetAt     *time.Time `json:"earliest_reset_at,omitempty"`
}

type persistedSubscriptionPool struct {
	Version  int                   `json:"version"`
	Profiles []SubscriptionProfile `json:"profiles"`
}

// SubscriptionProfileConfig is the authoritative profile configuration pushed
// from TeamHub during bidirectional pool sync.
type SubscriptionProfileConfig struct {
	ID        string `json:"id"`
	Runtime   string `json:"runtime"`
	Label     string `json:"label"`
	HomeDir   string `json:"home_dir,omitempty"`
	ConfigRef string `json:"config_ref,omitempty"`
	Priority  int    `json:"priority"`
	Enabled   bool   `json:"enabled"`
}

// SubscriptionPool manages multi-subscription account profiles, health
// tracking, cooldown auto-recovery, priority-ordered failover selection, and
// usage telemetry for subscription-backed Agent runtimes.
type SubscriptionPool struct {
	mu        sync.RWMutex
	storePath string
	now       func() time.Time
	profiles  []SubscriptionProfile
	onChange  func(snapshot []SubscriptionProfile)
}

// SetOnChange registers a callback invoked asynchronously outside the pool lock
// whenever runtime status, cooldown recovery, or usage telemetry changes.
func (p *SubscriptionPool) SetOnChange(fn func(snapshot []SubscriptionProfile)) {
	if p == nil {
		return
	}
	p.mu.Lock()
	p.onChange = fn
	p.mu.Unlock()
}

func (p *SubscriptionPool) snapshotLocked() []SubscriptionProfile {
	out := make([]SubscriptionProfile, 0, len(p.profiles))
	for _, profile := range p.profiles {
		out = append(out, cloneSubscriptionProfile(profile))
	}
	return out
}

func (p *SubscriptionPool) notifyChange(cb func(snapshot []SubscriptionProfile), snapshot []SubscriptionProfile) {
	if cb != nil {
		cb(snapshot)
	}
}

// IsSubscriptionRuntime reports whether runtime supports subscription account
// pooling.
func IsSubscriptionRuntime(runtime string) bool {
	switch strings.ToLower(strings.TrimSpace(runtime)) {
	case "claude", "codex", "antigravity", "gemini", "cursor", "opencode", "hermes":
		return true
	default:
		return false
	}
}

// NewSubscriptionPool initializes a SubscriptionPool backed by an optional
// owner-only JSON store file at storePath. Passing an empty storePath keeps
// the pool purely in memory.
func NewSubscriptionPool(storePath string, now func() time.Time) (*SubscriptionPool, error) {
	if now == nil {
		now = time.Now
	}
	pool := &SubscriptionPool{
		storePath: strings.TrimSpace(storePath),
		now:       now,
		profiles:  []SubscriptionProfile{},
	}
	if pool.storePath != "" {
		if err := pool.loadLocked(); err != nil {
			return nil, err
		}
	}
	return pool, nil
}

func (p *SubscriptionPool) currentTime() time.Time {
	if p != nil && p.now != nil {
		return p.now().UTC()
	}
	return time.Now().UTC()
}

func (p *SubscriptionPool) loadLocked() error {
	raw, err := privatefs.ReadFile(p.storePath, maxSubscriptionStoreBytes)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("read subscription accounts store: %w", err)
	}
	var persisted persistedSubscriptionPool
	if err := json.Unmarshal(raw, &persisted); err != nil {
		return fmt.Errorf("decode subscription accounts store: %w", err)
	}
	p.profiles = make([]SubscriptionProfile, 0, len(persisted.Profiles))
	for _, profile := range persisted.Profiles {
		if !IsSubscriptionRuntime(profile.Runtime) || strings.TrimSpace(profile.ID) == "" || strings.TrimSpace(profile.Label) == "" {
			continue
		}
		profile.Runtime = strings.ToLower(strings.TrimSpace(profile.Runtime))
		if profile.Runtime == "antigravity" && len(profile.BucketCooldowns) > 0 {
			normalized := make(map[string]time.Time, len(profile.BucketCooldowns))
			for bucket, until := range profile.BucketCooldowns {
				if !until.IsZero() {
					normalized[normalizeQuotaBucket(profile.Runtime, bucket)] = until.UTC()
				}
			}
			if len(normalized) == 0 {
				profile.BucketCooldowns = nil
			} else {
				profile.BucketCooldowns = normalized
			}
		} else {
			profile.BucketCooldowns = nil
		}
		p.profiles = append(p.profiles, cloneSubscriptionProfile(profile))
	}
	p.sortLocked()
	return nil
}

func (p *SubscriptionPool) saveLocked() error {
	if p.storePath == "" {
		return nil
	}
	encoded, err := json.MarshalIndent(persistedSubscriptionPool{
		Version:  1,
		Profiles: p.profiles,
	}, "", "  ")
	if err != nil {
		return fmt.Errorf("encode subscription accounts store: %w", err)
	}
	encoded = append(encoded, '\n')
	if err := privatefs.WriteFile(p.storePath, encoded, false); err != nil {
		return fmt.Errorf("write subscription accounts store: %w", err)
	}
	return nil
}

func (p *SubscriptionPool) sortLocked() {
	sort.Slice(p.profiles, func(i, j int) bool {
		left, right := p.profiles[i], p.profiles[j]
		if left.Runtime != right.Runtime {
			return left.Runtime < right.Runtime
		}
		if left.Priority != right.Priority {
			return left.Priority < right.Priority
		}
		if !left.CreatedAt.Equal(right.CreatedAt) {
			return left.CreatedAt.Before(right.CreatedAt)
		}
		return left.ID < right.ID
	})
}

func reconcileAntigravityProfileStatusLocked(profile *SubscriptionProfile, now time.Time) bool {
	changed := false
	if len(profile.BucketCooldowns) > 0 {
		for bucket, until := range profile.BucketCooldowns {
			if !until.After(now) {
				delete(profile.BucketCooldowns, bucket)
				changed = true
			}
		}
		if len(profile.BucketCooldowns) == 0 {
			profile.BucketCooldowns = nil
		}
	}
	if !profile.Enabled {
		if profile.Status != SubscriptionProfileStatusDisabled {
			profile.Status = SubscriptionProfileStatusDisabled
			changed = true
		}
		if profile.CooldownUntil != nil {
			profile.CooldownUntil = nil
			changed = true
		}
		return changed
	}
	if profile.Status == SubscriptionProfileStatusAuthExpired {
		return changed
	}

	var wantStatus SubscriptionProfileStatus
	var wantCooldown *time.Time

	allUntil, hasAll := profile.BucketCooldowns[AntigravityQuotaBucketAll]
	geminiUntil, hasGemini := profile.BucketCooldowns[AntigravityQuotaBucketGemini]
	threePUntil, has3P := profile.BucketCooldowns[AntigravityQuotaBucket3P]

	switch {
	case hasAll && allUntil.After(now):
		t := allUntil.UTC()
		wantStatus = SubscriptionProfileStatusRateLimited
		wantCooldown = &t
	case hasGemini && geminiUntil.After(now) && has3P && threePUntil.After(now):
		earliest := geminiUntil.UTC()
		if threePUntil.Before(earliest) {
			earliest = threePUntil.UTC()
		}
		wantStatus = SubscriptionProfileStatusRateLimited
		wantCooldown = &earliest
	case len(profile.BucketCooldowns) > 0:
		// Only one bucket is cooling down; the profile remains ready for other
		// model buckets.
		wantStatus = SubscriptionProfileStatusReady
		wantCooldown = nil
	case profile.Status == SubscriptionProfileStatusRateLimited && profile.CooldownUntil != nil && profile.CooldownUntil.After(now):
		// Preserve legacy whole-profile cooldowns that have no BucketCooldowns.
		t := profile.CooldownUntil.UTC()
		wantStatus = SubscriptionProfileStatusRateLimited
		wantCooldown = &t
	default:
		wantStatus = SubscriptionProfileStatusReady
		wantCooldown = nil
	}

	if profile.Status != wantStatus {
		profile.Status = wantStatus
		changed = true
	}
	if !sameOptionalTime(profile.CooldownUntil, wantCooldown) {
		profile.CooldownUntil = wantCooldown
		changed = true
	}
	if changed && len(profile.BucketCooldowns) == 0 && profile.Status == SubscriptionProfileStatusReady {
		profile.LastError = ""
	}
	return changed
}

func sameOptionalTime(left, right *time.Time) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return left.Equal(*right)
}

func profileBucketCooldown(profile SubscriptionProfile, bucket string, now time.Time) (*time.Time, bool) {
	if !profile.Enabled || profile.Status == SubscriptionProfileStatusDisabled || profile.Status == SubscriptionProfileStatusAuthExpired {
		return nil, false
	}
	if profile.Runtime != "antigravity" || strings.TrimSpace(bucket) == "" {
		if profile.Status == SubscriptionProfileStatusRateLimited && profile.CooldownUntil != nil && profile.CooldownUntil.After(now) {
			t := profile.CooldownUntil.UTC()
			return &t, true
		}
		return nil, false
	}
	norm := normalizeQuotaBucket(profile.Runtime, bucket)
	if allUntil, ok := profile.BucketCooldowns[AntigravityQuotaBucketAll]; ok && allUntil.After(now) {
		t := allUntil.UTC()
		return &t, true
	}
	if norm != AntigravityQuotaBucketAll {
		if bUntil, ok := profile.BucketCooldowns[norm]; ok && bUntil.After(now) {
			t := bUntil.UTC()
			return &t, true
		}
		if len(profile.BucketCooldowns) == 0 && profile.Status == SubscriptionProfileStatusRateLimited && profile.CooldownUntil != nil && profile.CooldownUntil.After(now) {
			t := profile.CooldownUntil.UTC()
			return &t, true
		}
		return nil, false
	}
	if len(profile.BucketCooldowns) == 0 && profile.Status == SubscriptionProfileStatusRateLimited && profile.CooldownUntil != nil && profile.CooldownUntil.After(now) {
		t := profile.CooldownUntil.UTC()
		return &t, true
	}
	gUntil, hasG := profile.BucketCooldowns[AntigravityQuotaBucketGemini]
	tpUntil, has3P := profile.BucketCooldowns[AntigravityQuotaBucket3P]
	if hasG && gUntil.After(now) && has3P && tpUntil.After(now) {
		earliest := gUntil.UTC()
		if tpUntil.Before(earliest) {
			earliest = tpUntil.UTC()
		}
		return &earliest, true
	}
	return nil, false
}

func (p *SubscriptionPool) clearExpiredCooldownsLocked(now time.Time) bool {
	changed := false
	for i := range p.profiles {
		profile := &p.profiles[i]
		if !profile.Enabled {
			if profile.Status != SubscriptionProfileStatusDisabled {
				profile.Status = SubscriptionProfileStatusDisabled
				changed = true
			}
			continue
		}
		if profile.Runtime == "antigravity" {
			if reconcileAntigravityProfileStatusLocked(profile, now) {
				profile.UpdatedAt = now
				changed = true
			}
			continue
		}
		if profile.Status == SubscriptionProfileStatusRateLimited &&
			profile.CooldownUntil != nil && !profile.CooldownUntil.After(now) {
			profile.Status = SubscriptionProfileStatusReady
			profile.CooldownUntil = nil
			profile.LastError = ""
			profile.UpdatedAt = now
			changed = true
		}
	}
	return changed
}

// List returns a priority-ordered snapshot of subscription profiles, optionally
// filtered by runtime. Expired cooldowns are cleared automatically.
func (p *SubscriptionPool) List(runtimeFilter string) []SubscriptionProfile {
	p.mu.Lock()
	now := p.currentTime()
	var cb func([]SubscriptionProfile)
	var changedSnap []SubscriptionProfile
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
		cb = p.onChange
		if cb != nil {
			changedSnap = p.snapshotLocked()
		}
	}
	filter := strings.ToLower(strings.TrimSpace(runtimeFilter))
	out := make([]SubscriptionProfile, 0, len(p.profiles))
	for _, profile := range p.profiles {
		if filter != "" && profile.Runtime != filter {
			continue
		}
		out = append(out, cloneSubscriptionProfile(profile))
	}
	p.mu.Unlock()
	p.notifyChange(cb, changedSnap)
	return out
}

// SweepExpiredCooldowns clears any expired rate-limit cooldowns, persists the
// updated pool, notifies onChange when at least one profile recovered, and
// reports whether any profile changed state.
func (p *SubscriptionPool) SweepExpiredCooldowns() bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	now := p.currentTime()
	changed := p.clearExpiredCooldownsLocked(now)
	var cb func([]SubscriptionProfile)
	var snapshot []SubscriptionProfile
	if changed {
		_ = p.saveLocked()
		cb = p.onChange
		if cb != nil {
			snapshot = p.snapshotLocked()
		}
	}
	p.mu.Unlock()
	if changed {
		p.notifyChange(cb, snapshot)
	}
	return changed
}

// ReconcileConfig atomically applies TeamHub's authoritative profile configs
// (adding, updating, re-prioritizing, enabling/disabling, and removing profiles)
// while preserving Daemon-observed runtime health, cooldowns, and cumulative
// usage counters. Any profile listed in resetProfileIDs has its cooldown and
// last error cleared immediately. It never reads or modifies host credential
// files under home_dir.
func (p *SubscriptionPool) ReconcileConfig(configs []SubscriptionProfileConfig, resetProfileIDs []string) ([]SubscriptionProfile, error) {
	if p == nil {
		return nil, ErrSubscriptionProfileInvalid
	}
	if len(configs) > maxSubscriptionProfilesPerPool {
		return nil, ErrSubscriptionPoolFull
	}
	seenIDs := make(map[string]struct{}, len(configs))
	seenLabels := make(map[string]struct{}, len(configs))
	validated := make([]SubscriptionProfileConfig, 0, len(configs))
	for _, cfg := range configs {
		id := strings.TrimSpace(cfg.ID)
		if id == "" || len(id) > 128 || strings.ContainsAny(id, "\r\n\x00") {
			return nil, fmt.Errorf("%w: profile id is invalid", ErrSubscriptionProfileInvalid)
		}
		if _, dup := seenIDs[id]; dup {
			return nil, fmt.Errorf("%w: duplicate profile id %q", ErrSubscriptionProfileConflict, id)
		}
		seenIDs[id] = struct{}{}
		runtimeName := strings.ToLower(strings.TrimSpace(cfg.Runtime))
		if !IsSubscriptionRuntime(runtimeName) {
			return nil, fmt.Errorf("%w: unsupported subscription runtime %q", ErrSubscriptionProfileInvalid, cfg.Runtime)
		}
		label, err := validateProfileLabel(cfg.Label)
		if err != nil {
			return nil, err
		}
		labelKey := runtimeName + "\x00" + strings.ToLower(label)
		if _, dup := seenLabels[labelKey]; dup {
			return nil, fmt.Errorf("%w: duplicate label %q for %s", ErrSubscriptionProfileConflict, label, runtimeName)
		}
		seenLabels[labelKey] = struct{}{}
		homeDir, err := validateProfileHomeDir(cfg.HomeDir)
		if err != nil {
			return nil, err
		}
		configRef, err := validateProfileConfigRef(cfg.ConfigRef)
		if err != nil {
			return nil, err
		}
		if cfg.Priority < 1 || cfg.Priority > maxSubscriptionPriority {
			return nil, fmt.Errorf("%w: priority must be between 1 and %d", ErrSubscriptionProfileInvalid, maxSubscriptionPriority)
		}
		validated = append(validated, SubscriptionProfileConfig{
			ID:        id,
			Runtime:   runtimeName,
			Label:     label,
			HomeDir:   homeDir,
			ConfigRef: configRef,
			Priority:  cfg.Priority,
			Enabled:   cfg.Enabled,
		})
	}
	resetSet := make(map[string]struct{}, len(resetProfileIDs))
	for _, id := range resetProfileIDs {
		if trimmed := strings.TrimSpace(id); trimmed != "" {
			resetSet[trimmed] = struct{}{}
		}
	}

	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)

	existingByID := make(map[string]SubscriptionProfile, len(p.profiles))
	for _, existing := range p.profiles {
		existingByID[existing.ID] = existing
	}

	nextProfiles := make([]SubscriptionProfile, 0, len(validated))
	for _, cfg := range validated {
		if existing, found := existingByID[cfg.ID]; found {
			merged := cloneSubscriptionProfile(existing)
			merged.Runtime = cfg.Runtime
			merged.Label = cfg.Label
			merged.HomeDir = cfg.HomeDir
			merged.ConfigRef = cfg.ConfigRef
			merged.Priority = cfg.Priority
			merged.Enabled = cfg.Enabled
			if _, shouldReset := resetSet[cfg.ID]; shouldReset {
				merged.CooldownUntil = nil
				merged.BucketCooldowns = nil
				merged.LastError = ""
				if merged.Enabled {
					merged.Status = SubscriptionProfileStatusReady
				} else {
					merged.Status = SubscriptionProfileStatusDisabled
				}
			} else if !merged.Enabled {
				merged.Status = SubscriptionProfileStatusDisabled
				merged.CooldownUntil = nil
				merged.BucketCooldowns = nil
			} else if merged.Status == SubscriptionProfileStatusDisabled {
				if merged.Runtime == "antigravity" {
					merged.Status = SubscriptionProfileStatusReady
					reconcileAntigravityProfileStatusLocked(&merged, now)
				} else if merged.CooldownUntil != nil && merged.CooldownUntil.After(now) {
					merged.Status = SubscriptionProfileStatusRateLimited
				} else {
					merged.Status = SubscriptionProfileStatusReady
					merged.CooldownUntil = nil
				}
			}
			merged.UpdatedAt = now
			nextProfiles = append(nextProfiles, merged)
			continue
		}
		status := SubscriptionProfileStatusReady
		if !cfg.Enabled {
			status = SubscriptionProfileStatusDisabled
		}
		nextProfiles = append(nextProfiles, SubscriptionProfile{
			ID:        cfg.ID,
			Runtime:   cfg.Runtime,
			Label:     cfg.Label,
			HomeDir:   cfg.HomeDir,
			ConfigRef: cfg.ConfigRef,
			Priority:  cfg.Priority,
			Enabled:   cfg.Enabled,
			Status:    status,
			CreatedAt: now,
			UpdatedAt: now,
		})
	}
	previous := p.profiles
	p.profiles = nextProfiles
	p.sortLocked()
	if err := p.saveLocked(); err != nil {
		p.profiles = previous
		return nil, err
	}
	return p.snapshotLocked(), nil
}

// Get looks up one profile by ID after clearing expired cooldowns.
func (p *SubscriptionPool) Get(id string) (SubscriptionProfile, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
	}
	target := strings.TrimSpace(id)
	for _, profile := range p.profiles {
		if profile.ID == target {
			return cloneSubscriptionProfile(profile), true
		}
	}
	return SubscriptionProfile{}, false
}

// HasProfiles reports whether at least one enabled profile is configured for
// runtime.
func (p *SubscriptionPool) HasProfiles(runtime string) bool {
	p.mu.RLock()
	defer p.mu.RUnlock()
	target := strings.ToLower(strings.TrimSpace(runtime))
	for _, profile := range p.profiles {
		if profile.Runtime == target && profile.Enabled {
			return true
		}
	}
	return false
}

// Add validates and persists a new subscription profile in the pool.
func (p *SubscriptionPool) Add(input AddSubscriptionProfileInput) (SubscriptionProfile, error) {
	runtime := strings.ToLower(strings.TrimSpace(input.Runtime))
	if !IsSubscriptionRuntime(runtime) {
		return SubscriptionProfile{}, fmt.Errorf("%w: unsupported subscription runtime %q", ErrSubscriptionProfileInvalid, input.Runtime)
	}
	label, err := validateProfileLabel(input.Label)
	if err != nil {
		return SubscriptionProfile{}, err
	}
	homeDir, err := validateProfileHomeDir(input.HomeDir)
	if err != nil {
		return SubscriptionProfile{}, err
	}
	configRef, err := validateProfileConfigRef(input.ConfigRef)
	if err != nil {
		return SubscriptionProfile{}, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.profiles) >= maxSubscriptionProfilesPerPool {
		return SubscriptionProfile{}, ErrSubscriptionPoolFull
	}
	id := strings.TrimSpace(input.ID)
	if id == "" {
		generated, genErr := newSubscriptionProfileID()
		if genErr != nil {
			return SubscriptionProfile{}, genErr
		}
		id = generated
	}
	maxPriority := 0
	for _, existing := range p.profiles {
		if existing.ID == id {
			return SubscriptionProfile{}, ErrSubscriptionProfileConflict
		}
		if existing.Runtime == runtime {
			if strings.EqualFold(existing.Label, label) {
				return SubscriptionProfile{}, fmt.Errorf("%w: duplicate label %q for %s", ErrSubscriptionProfileConflict, label, runtime)
			}
			if existing.Priority > maxPriority {
				maxPriority = existing.Priority
			}
		}
	}
	priority := input.Priority
	if priority == 0 {
		priority = maxPriority + 1
		if priority > maxSubscriptionPriority {
			priority = maxSubscriptionPriority
		}
	}
	if priority < 1 || priority > maxSubscriptionPriority {
		return SubscriptionProfile{}, fmt.Errorf("%w: priority must be between 1 and %d", ErrSubscriptionProfileInvalid, maxSubscriptionPriority)
	}
	enabled := input.Enabled == nil || *input.Enabled
	status := SubscriptionProfileStatusReady
	if !enabled {
		status = SubscriptionProfileStatusDisabled
	}
	now := p.currentTime()
	profile := SubscriptionProfile{
		ID:        id,
		Runtime:   runtime,
		Label:     label,
		HomeDir:   homeDir,
		ConfigRef: configRef,
		Priority:  priority,
		Enabled:   enabled,
		Status:    status,
		CreatedAt: now,
		UpdatedAt: now,
	}
	p.profiles = append(p.profiles, profile)
	p.sortLocked()
	if err := p.saveLocked(); err != nil {
		return SubscriptionProfile{}, err
	}
	return cloneSubscriptionProfile(profile), nil
}

// Update modifies mutable attributes on an existing subscription profile.
func (p *SubscriptionPool) Update(id string, patch UpdateSubscriptionProfileInput) (SubscriptionProfile, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)
	index := p.indexByIDLocked(id)
	if index < 0 {
		return SubscriptionProfile{}, ErrSubscriptionProfileNotFound
	}
	updated := cloneSubscriptionProfile(p.profiles[index])
	if patch.Label != nil {
		label, err := validateProfileLabel(*patch.Label)
		if err != nil {
			return SubscriptionProfile{}, err
		}
		for i, existing := range p.profiles {
			if i != index && existing.Runtime == updated.Runtime && strings.EqualFold(existing.Label, label) {
				return SubscriptionProfile{}, fmt.Errorf("%w: duplicate label %q for %s", ErrSubscriptionProfileConflict, label, updated.Runtime)
			}
		}
		updated.Label = label
	}
	if patch.HomeDir != nil {
		homeDir, err := validateProfileHomeDir(*patch.HomeDir)
		if err != nil {
			return SubscriptionProfile{}, err
		}
		updated.HomeDir = homeDir
	}
	if patch.ConfigRef != nil {
		configRef, err := validateProfileConfigRef(*patch.ConfigRef)
		if err != nil {
			return SubscriptionProfile{}, err
		}
		updated.ConfigRef = configRef
	}
	if patch.Priority != nil {
		if *patch.Priority < 1 || *patch.Priority > maxSubscriptionPriority {
			return SubscriptionProfile{}, fmt.Errorf("%w: priority must be between 1 and %d", ErrSubscriptionProfileInvalid, maxSubscriptionPriority)
		}
		updated.Priority = *patch.Priority
	}
	if patch.Enabled != nil {
		updated.Enabled = *patch.Enabled
		if !updated.Enabled {
			updated.Status = SubscriptionProfileStatusDisabled
		} else if updated.Status == SubscriptionProfileStatusDisabled {
			if updated.Runtime == "antigravity" {
				updated.Status = SubscriptionProfileStatusReady
				reconcileAntigravityProfileStatusLocked(&updated, now)
			} else if updated.CooldownUntil != nil && updated.CooldownUntil.After(now) {
				updated.Status = SubscriptionProfileStatusRateLimited
			} else {
				updated.Status = SubscriptionProfileStatusReady
				updated.CooldownUntil = nil
			}
		}
	}
	updated.UpdatedAt = now
	p.profiles[index] = updated
	p.sortLocked()
	if err := p.saveLocked(); err != nil {
		return SubscriptionProfile{}, err
	}
	return cloneSubscriptionProfile(updated), nil
}

// Remove deletes one subscription profile by ID.
func (p *SubscriptionPool) Remove(id string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	index := p.indexByIDLocked(id)
	if index < 0 {
		return ErrSubscriptionProfileNotFound
	}
	p.profiles = append(p.profiles[:index], p.profiles[index+1:]...)
	return p.saveLocked()
}

// ResetCooldown clears rate-limit or auth-expired status on a profile so it
// can immediately serve new runs again.
func (p *SubscriptionPool) ResetCooldown(id string) (SubscriptionProfile, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	index := p.indexByIDLocked(id)
	if index < 0 {
		return SubscriptionProfile{}, ErrSubscriptionProfileNotFound
	}
	now := p.currentTime()
	profile := &p.profiles[index]
	profile.CooldownUntil = nil
	profile.BucketCooldowns = nil
	profile.LastError = ""
	if profile.Enabled {
		profile.Status = SubscriptionProfileStatusReady
	} else {
		profile.Status = SubscriptionProfileStatusDisabled
	}
	profile.UpdatedAt = now
	if err := p.saveLocked(); err != nil {
		return SubscriptionProfile{}, err
	}
	return cloneSubscriptionProfile(*profile), nil
}

// SelectHealthy picks the highest-priority enabled ready profile for runtime,
// skipping any profile IDs listed in excludeIDs. Expired cooldowns are
// automatically cleared before selection.
func (p *SubscriptionPool) SelectHealthy(runtime string, excludeIDs ...string) (SubscriptionProfile, bool) {
	return p.SelectHealthyForBucket(runtime, "", excludeIDs...)
}

// SelectHealthyForModel picks the highest-priority enabled profile for runtime
// that is healthy for the quota bucket of model (for Antigravity: `gemini`,
// `3p`, or `all`), skipping any profile IDs listed in excludeIDs.
func (p *SubscriptionPool) SelectHealthyForModel(runtime, model string, excludeIDs ...string) (SubscriptionProfile, bool) {
	return p.SelectHealthyForBucket(runtime, QuotaModelBucket(runtime, model), excludeIDs...)
}

// SelectHealthyForBucket picks the highest-priority enabled profile for runtime
// that is not cooling down on bucket, skipping any profile IDs listed in
// excludeIDs. Expired cooldowns are automatically cleared before selection.
func (p *SubscriptionPool) SelectHealthyForBucket(runtime, bucket string, excludeIDs ...string) (SubscriptionProfile, bool) {
	p.mu.Lock()
	now := p.currentTime()
	var cb func([]SubscriptionProfile)
	var changedSnap []SubscriptionProfile
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
		cb = p.onChange
		if cb != nil {
			changedSnap = p.snapshotLocked()
		}
	}
	selected, ok := p.selectHealthyForBucketLocked(runtime, bucket, now, excludeIDs...)
	p.mu.Unlock()
	p.notifyChange(cb, changedSnap)
	return selected, ok
}

func (p *SubscriptionPool) selectHealthyForBucketLocked(runtime, bucket string, now time.Time, excludeIDs ...string) (SubscriptionProfile, bool) {
	target := strings.ToLower(strings.TrimSpace(runtime))
	excluded := make(map[string]struct{}, len(excludeIDs))
	for _, id := range excludeIDs {
		excluded[strings.TrimSpace(id)] = struct{}{}
	}
	for _, profile := range p.profiles {
		if profile.Runtime != target || !profile.Enabled || profile.Status == SubscriptionProfileStatusDisabled || profile.Status == SubscriptionProfileStatusAuthExpired {
			continue
		}
		if _, skip := excluded[profile.ID]; skip {
			continue
		}
		if _, cooling := profileBucketCooldown(profile, bucket, now); cooling {
			continue
		}
		return cloneSubscriptionProfile(profile), true
	}
	return SubscriptionProfile{}, false
}

// MarkRateLimited transitions profile id to rate_limited until resetsAt (or the
// `all` bucket for Antigravity) and returns whether another healthy failover
// profile remains available for the same runtime.
func (p *SubscriptionPool) MarkRateLimited(id string, resetsAt time.Time, rawError string) (SubscriptionProfile, bool, error) {
	return p.MarkRateLimitedForBucket(id, AntigravityQuotaBucketAll, resetsAt, rawError)
}

// MarkRateLimitedForModel records a quota cooldown on profile id for the model
// bucket corresponding to model and returns whether another healthy failover
// profile remains available for that bucket.
func (p *SubscriptionPool) MarkRateLimitedForModel(id, model string, resetsAt time.Time, rawError string) (SubscriptionProfile, bool, error) {
	return p.MarkRateLimitedForBucket(id, AntigravityModelBucket(model), resetsAt, rawError)
}

// MarkRateLimitedForBucket records a quota cooldown on profile id for bucket
// (`gemini`, `3p`, or `all` for Antigravity; whole-profile for other runtimes)
// and returns whether another healthy failover profile remains available for
// that same bucket.
func (p *SubscriptionPool) MarkRateLimitedForBucket(id, bucket string, resetsAt time.Time, rawError string) (SubscriptionProfile, bool, error) {
	p.mu.Lock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)
	index := p.indexByIDLocked(id)
	if index < 0 {
		p.mu.Unlock()
		return SubscriptionProfile{}, false, ErrSubscriptionProfileNotFound
	}
	resetsUTC := clampQuotaReset(resetsAt, now)
	profile := &p.profiles[index]
	profile.Usage.WindowResetAt = &resetsUTC
	profile.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	profile.UpdatedAt = now

	effectiveBucket := ""
	if profile.Runtime == "antigravity" {
		effectiveBucket = normalizeQuotaBucket(profile.Runtime, bucket)
		if profile.BucketCooldowns == nil {
			profile.BucketCooldowns = make(map[string]time.Time, 2)
		}
		if existing, ok := profile.BucketCooldowns[effectiveBucket]; !ok || resetsUTC.After(existing) {
			profile.BucketCooldowns[effectiveBucket] = resetsUTC
		}
		reconcileAntigravityProfileStatusLocked(profile, now)
	} else {
		profile.Status = SubscriptionProfileStatusRateLimited
		profile.CooldownUntil = &resetsUTC
	}

	_, fallback := p.selectHealthyForBucketLocked(profile.Runtime, effectiveBucket, now, profile.ID)
	if err := p.saveLocked(); err != nil {
		p.mu.Unlock()
		return SubscriptionProfile{}, false, err
	}
	updated := cloneSubscriptionProfile(*profile)
	cb := p.onChange
	var snap []SubscriptionProfile
	if cb != nil {
		snap = p.snapshotLocked()
	}
	p.mu.Unlock()
	p.notifyChange(cb, snap)
	return updated, fallback, nil
}

// MarkAuthExpired marks profile id as auth_expired and returns whether another
// healthy failover profile remains available for the same runtime.
func (p *SubscriptionPool) MarkAuthExpired(id string, rawError string) (SubscriptionProfile, bool, error) {
	p.mu.Lock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)
	index := p.indexByIDLocked(id)
	if index < 0 {
		p.mu.Unlock()
		return SubscriptionProfile{}, false, ErrSubscriptionProfileNotFound
	}
	profile := &p.profiles[index]
	profile.Status = SubscriptionProfileStatusAuthExpired
	profile.CooldownUntil = nil
	profile.BucketCooldowns = nil
	profile.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	profile.UpdatedAt = now
	_, fallback := p.selectHealthyForBucketLocked(profile.Runtime, "", now, profile.ID)
	if err := p.saveLocked(); err != nil {
		p.mu.Unlock()
		return SubscriptionProfile{}, false, err
	}
	updated := cloneSubscriptionProfile(*profile)
	cb := p.onChange
	var snap []SubscriptionProfile
	if cb != nil {
		snap = p.snapshotLocked()
	}
	p.mu.Unlock()
	p.notifyChange(cb, snap)
	return updated, fallback, nil
}

// RecordUsage adds model token counts from one completed run to profile id.
func (p *SubscriptionPool) RecordUsage(id string, usageByModel map[string]native.TokenCount) (SubscriptionProfile, error) {
	var delta SubscriptionUsageDelta
	delta.Requests = 1
	for _, counts := range usageByModel {
		if counts.Input > 0 {
			delta.InputTokens += counts.Input
		}
		if counts.Output > 0 {
			delta.OutputTokens += counts.Output
		}
		if counts.CacheRead > 0 {
			delta.CacheReadTokens += counts.CacheRead
		}
	}
	return p.RecordUsageDelta(id, delta)
}

// RecordUsageDelta applies an explicit token and request usage delta to
// profile id.
func (p *SubscriptionPool) RecordUsageDelta(id string, delta SubscriptionUsageDelta) (SubscriptionProfile, error) {
	p.mu.Lock()
	index := p.indexByIDLocked(id)
	if index < 0 {
		p.mu.Unlock()
		return SubscriptionProfile{}, ErrSubscriptionProfileNotFound
	}
	now := p.currentTime()
	profile := &p.profiles[index]
	if delta.InputTokens > 0 {
		profile.Usage.InputTokens += delta.InputTokens
	}
	if delta.OutputTokens > 0 {
		profile.Usage.OutputTokens += delta.OutputTokens
	}
	if delta.CacheReadTokens > 0 {
		profile.Usage.CacheReadTokens += delta.CacheReadTokens
	}
	if delta.Requests > 0 {
		profile.Usage.Requests += delta.Requests
	}
	profile.Usage.UpdatedAt = &now
	profile.UpdatedAt = now
	if err := p.saveLocked(); err != nil {
		p.mu.Unlock()
		return SubscriptionProfile{}, err
	}
	updated := cloneSubscriptionProfile(*profile)
	cb := p.onChange
	var snap []SubscriptionProfile
	if cb != nil {
		snap = p.snapshotLocked()
	}
	p.mu.Unlock()
	p.notifyChange(cb, snap)
	return updated, nil
}

// EarliestReset returns the soonest future cooldown reset time across all
// enabled rate-limited profiles for runtime.
func (p *SubscriptionPool) EarliestReset(runtime string) (*time.Time, bool) {
	return p.EarliestResetForBucket(runtime, "")
}

// EarliestResetForModel returns the soonest future cooldown reset time across
// all enabled profiles for runtime that are cooling down for model's bucket.
func (p *SubscriptionPool) EarliestResetForModel(runtime, model string) (*time.Time, bool) {
	return p.EarliestResetForBucket(runtime, QuotaModelBucket(runtime, model))
}

// EarliestResetForBucket returns the soonest future cooldown reset time across
// all enabled profiles for runtime that are cooling down on bucket.
func (p *SubscriptionPool) EarliestResetForBucket(runtime, bucket string) (*time.Time, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	var earliest *time.Time
	for _, profile := range p.profiles {
		if profile.Runtime != target || !profile.Enabled {
			continue
		}
		resetAt, cooling := profileBucketCooldown(profile, bucket, now)
		if !cooling || resetAt == nil {
			continue
		}
		if earliest == nil || resetAt.Before(*earliest) {
			copied := resetAt.UTC()
			earliest = &copied
		}
	}
	return earliest, earliest != nil
}

// UsageSummary returns aggregate health counts and cumulative usage totals
// across all profiles (or those matching runtimeFilter).
func (p *SubscriptionPool) UsageSummary(runtimeFilter string) SubscriptionUsageSummary {
	profiles := p.List(runtimeFilter)
	var summary SubscriptionUsageSummary
	summary.TotalProfiles = len(profiles)
	for _, profile := range profiles {
		switch profile.Status {
		case SubscriptionProfileStatusReady:
			summary.ReadyProfiles++
		case SubscriptionProfileStatusRateLimited:
			summary.RateLimitedProfiles++
			if profile.CooldownUntil != nil && (summary.EarliestResetAt == nil || profile.CooldownUntil.Before(*summary.EarliestResetAt)) {
				copied := profile.CooldownUntil.UTC()
				summary.EarliestResetAt = &copied
			}
		case SubscriptionProfileStatusAuthExpired:
			summary.AuthExpiredProfiles++
		case SubscriptionProfileStatusDisabled:
			summary.DisabledProfiles++
		}
		summary.TotalInputTokens += profile.Usage.InputTokens
		summary.TotalOutputTokens += profile.Usage.OutputTokens
		summary.TotalCacheRead += profile.Usage.CacheReadTokens
		summary.TotalRequests += profile.Usage.Requests
	}
	return summary
}

// ApplyProfileEnvironment returns a cloned environment map wired to isolate
// the selected subscription profile's configuration/home directory for runtime.
func ApplyProfileEnvironment(runtime string, profile SubscriptionProfile, env map[string]string) map[string]string {
	cloned := maps.Clone(env)
	if cloned == nil {
		cloned = make(map[string]string)
	}
	homeDir := strings.TrimSpace(profile.HomeDir)
	if homeDir == "" {
		return cloned
	}
	if strings.HasPrefix(homeDir, "~/") || strings.HasPrefix(homeDir, `~\`) {
		if userHome, err := os.UserHomeDir(); err == nil && strings.TrimSpace(userHome) != "" {
			homeDir = filepath.Join(userHome, homeDir[2:])
		}
	}
	switch strings.ToLower(strings.TrimSpace(runtime)) {
	case "claude":
		cloned["CLAUDE_CONFIG_DIR"] = homeDir
	case "codex":
		cloned["CODEX_HOME"] = homeDir
	case "gemini":
		cloned["GEMINI_CLI_HOME"] = homeDir
	case "cursor":
		cloned["CURSOR_CONFIG_DIR"] = homeDir
	case "opencode":
		cloned["OPENCODE_CONFIG_DIR"] = homeDir
	case "hermes":
		cloned["HERMES_HOME"] = homeDir
	case "antigravity":
		cloned["ANTIGRAVITY_HOME"] = homeDir
	}
	return cloned
}

func (p *SubscriptionPool) indexByIDLocked(id string) int {
	target := strings.TrimSpace(id)
	for i, profile := range p.profiles {
		if profile.ID == target {
			return i
		}
	}
	return -1
}

func validateProfileLabel(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > maxSubscriptionProfileLabel {
		return "", fmt.Errorf("%w: label must be 1-%d characters", ErrSubscriptionProfileInvalid, maxSubscriptionProfileLabel)
	}
	if strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: label must be single-line", ErrSubscriptionProfileInvalid)
	}
	return trimmed, nil
}

func validateProfileHomeDir(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if len(trimmed) > maxSubscriptionHomeDir || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: home_dir is invalid", ErrSubscriptionProfileInvalid)
	}
	normalizedSlashes := strings.ReplaceAll(trimmed, "\\", "/")
	for _, seg := range strings.Split(normalizedSlashes, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: home_dir must not contain parent traversal", ErrSubscriptionProfileInvalid)
		}
	}
	if strings.HasPrefix(trimmed, "~/") || strings.HasPrefix(trimmed, `~\`) {
		rest := strings.Trim(trimmed[2:], "/\\")
		if rest == "" {
			return "", fmt.Errorf("%w: home_dir cannot be bare home directory", ErrSubscriptionProfileInvalid)
		}
		return "~/" + filepath.ToSlash(filepath.Clean(rest)), nil
	}
	if !filepath.IsAbs(trimmed) {
		// Allow Windows drive-letter paths even when validated on non-Windows hosts during sync.
		if len(trimmed) >= 3 &&
			((trimmed[0] >= 'A' && trimmed[0] <= 'Z') || (trimmed[0] >= 'a' && trimmed[0] <= 'z')) &&
			trimmed[1] == ':' && (trimmed[2] == '\\' || trimmed[2] == '/') {
			if strings.Trim(trimmed[3:], `\/`) == "" {
				return "", fmt.Errorf("%w: home_dir cannot be drive root", ErrSubscriptionProfileInvalid)
			}
			return trimmed, nil
		}
		return "", fmt.Errorf("%w: home_dir must be an absolute or ~/ path", ErrSubscriptionProfileInvalid)
	}
	cleaned := filepath.Clean(trimmed)
	if cleaned == "/" || cleaned == `\` {
		return "", fmt.Errorf("%w: home_dir cannot be filesystem root", ErrSubscriptionProfileInvalid)
	}
	return cleaned, nil
}

func validateProfileConfigRef(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) > maxSubscriptionConfigRef || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", fmt.Errorf("%w: config_ref is invalid", ErrSubscriptionProfileInvalid)
	}
	return trimmed, nil
}

func newSubscriptionProfileID() (string, error) {
	var raw [12]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return "subacct_" + hex.EncodeToString(raw[:]), nil
}

func cloneSubscriptionProfile(src SubscriptionProfile) SubscriptionProfile {
	dst := src
	if src.CooldownUntil != nil {
		t := src.CooldownUntil.UTC()
		dst.CooldownUntil = &t
	}
	if len(src.BucketCooldowns) > 0 {
		dst.BucketCooldowns = make(map[string]time.Time, len(src.BucketCooldowns))
		for bucket, until := range src.BucketCooldowns {
			dst.BucketCooldowns[bucket] = until.UTC()
		}
	}
	if src.Usage.WindowResetAt != nil {
		t := src.Usage.WindowResetAt.UTC()
		dst.Usage.WindowResetAt = &t
	}
	if src.Usage.UpdatedAt != nil {
		t := src.Usage.UpdatedAt.UTC()
		dst.Usage.UpdatedAt = &t
	}
	return dst
}
