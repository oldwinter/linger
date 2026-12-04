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
	ID            string                    `json:"id"`
	Runtime       string                    `json:"runtime"`
	Label         string                    `json:"label"`
	HomeDir       string                    `json:"home_dir,omitempty"`
	ConfigRef     string                    `json:"config_ref,omitempty"`
	Priority      int                       `json:"priority"`
	Enabled       bool                      `json:"enabled"`
	Status        SubscriptionProfileStatus `json:"status"`
	CooldownUntil *time.Time                `json:"cooldown_until,omitempty"`
	LastError     string                    `json:"last_error,omitempty"`
	Usage         SubscriptionUsageSnapshot `json:"usage"`
	CreatedAt     time.Time                 `json:"created_at"`
	UpdatedAt     time.Time                 `json:"updated_at"`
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

// SubscriptionPool manages multi-subscription account profiles, health
// tracking, cooldown auto-recovery, priority-ordered failover selection, and
// usage telemetry for subscription-backed Agent runtimes.
type SubscriptionPool struct {
	mu        sync.RWMutex
	storePath string
	now       func() time.Time
	profiles  []SubscriptionProfile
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
	defer p.mu.Unlock()
	now := p.currentTime()
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
	}
	filter := strings.ToLower(strings.TrimSpace(runtimeFilter))
	out := make([]SubscriptionProfile, 0, len(p.profiles))
	for _, profile := range p.profiles {
		if filter != "" && profile.Runtime != filter {
			continue
		}
		out = append(out, cloneSubscriptionProfile(profile))
	}
	return out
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
			if updated.CooldownUntil != nil && updated.CooldownUntil.After(now) {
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
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
	}
	return p.selectHealthyLocked(runtime, excludeIDs...)
}

func (p *SubscriptionPool) selectHealthyLocked(runtime string, excludeIDs ...string) (SubscriptionProfile, bool) {
	target := strings.ToLower(strings.TrimSpace(runtime))
	excluded := make(map[string]struct{}, len(excludeIDs))
	for _, id := range excludeIDs {
		excluded[strings.TrimSpace(id)] = struct{}{}
	}
	for _, profile := range p.profiles {
		if profile.Runtime != target || !profile.Enabled || profile.Status != SubscriptionProfileStatusReady {
			continue
		}
		if _, skip := excluded[profile.ID]; skip {
			continue
		}
		return cloneSubscriptionProfile(profile), true
	}
	return SubscriptionProfile{}, false
}

// MarkRateLimited transitions profile id to rate_limited until resetsAt and
// returns whether another healthy failover profile remains available for the
// same runtime.
func (p *SubscriptionPool) MarkRateLimited(id string, resetsAt time.Time, rawError string) (SubscriptionProfile, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)
	index := p.indexByIDLocked(id)
	if index < 0 {
		return SubscriptionProfile{}, false, ErrSubscriptionProfileNotFound
	}
	resetsUTC := clampQuotaReset(resetsAt, now)
	profile := &p.profiles[index]
	profile.Status = SubscriptionProfileStatusRateLimited
	profile.CooldownUntil = &resetsUTC
	profile.Usage.WindowResetAt = &resetsUTC
	profile.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	profile.UpdatedAt = now
	_, fallback := p.selectHealthyLocked(profile.Runtime, profile.ID)
	if err := p.saveLocked(); err != nil {
		return SubscriptionProfile{}, false, err
	}
	return cloneSubscriptionProfile(*profile), fallback, nil
}

// MarkAuthExpired marks profile id as auth_expired and returns whether another
// healthy failover profile remains available for the same runtime.
func (p *SubscriptionPool) MarkAuthExpired(id string, rawError string) (SubscriptionProfile, bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	p.clearExpiredCooldownsLocked(now)
	index := p.indexByIDLocked(id)
	if index < 0 {
		return SubscriptionProfile{}, false, ErrSubscriptionProfileNotFound
	}
	profile := &p.profiles[index]
	profile.Status = SubscriptionProfileStatusAuthExpired
	profile.CooldownUntil = nil
	profile.LastError = truncateFailureDetail(normalizeFailureDetailText(redactHomePaths(rawError)), maxFailureDetailRunes)
	profile.UpdatedAt = now
	_, fallback := p.selectHealthyLocked(profile.Runtime, profile.ID)
	if err := p.saveLocked(); err != nil {
		return SubscriptionProfile{}, false, err
	}
	return cloneSubscriptionProfile(*profile), fallback, nil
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
	defer p.mu.Unlock()
	index := p.indexByIDLocked(id)
	if index < 0 {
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
		return SubscriptionProfile{}, err
	}
	return cloneSubscriptionProfile(*profile), nil
}

// EarliestReset returns the soonest future cooldown reset time across all
// enabled rate-limited profiles for runtime.
func (p *SubscriptionPool) EarliestReset(runtime string) (*time.Time, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.currentTime()
	if p.clearExpiredCooldownsLocked(now) {
		_ = p.saveLocked()
	}
	target := strings.ToLower(strings.TrimSpace(runtime))
	var earliest *time.Time
	for _, profile := range p.profiles {
		if profile.Runtime != target || !profile.Enabled || profile.Status != SubscriptionProfileStatusRateLimited || profile.CooldownUntil == nil {
			continue
		}
		if earliest == nil || profile.CooldownUntil.Before(*earliest) {
			copied := profile.CooldownUntil.UTC()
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
	if !filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("%w: home_dir must be an absolute path", ErrSubscriptionProfileInvalid)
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
