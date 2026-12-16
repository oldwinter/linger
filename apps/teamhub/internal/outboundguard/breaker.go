// Package outboundguard implements TeamHub's per-tenant, per-domain/service
// Outbound Rate-Limit Circuit Breaker for external connectors and web search
// calls (LingerX Track T07), preventing runaway agents from exhausting quotas
// or triggering upstream account bans.
package outboundguard

import (
	"fmt"
	"net"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/publicsuffix"
)

const (
	defaultMaxPerMinute     = 15
	defaultMaxPerHour       = 80
	defaultConsecutiveLimit = 3
	defaultBaseCooldownSecs = 900
	defaultMaxCooldownSecs  = 7200
	maxAllowedCooldownSecs  = 86400
	maxTargetsPerTenant     = 256
	minuteWindow            = time.Minute
	hourWindow              = time.Hour
)

// WebSearchTargetPrefix identifies search providers and per-host web opens. The individual
// caller gets Retry-After even before the entire tenant reaches its threshold.
const WebSearchTargetPrefix = "service:websearch:"

// MaxAllowedCooldownSeconds is the hard upper bound (24 hours) for circuit
// breaker cooldown durations, preventing int64 time.Duration overflow.
const MaxAllowedCooldownSeconds = maxAllowedCooldownSecs

// TripReason classifies why an outbound target's circuit opened.
type TripReason string

const (
	// TripReasonMinuteQuota reports exceeding per-minute request caps.
	TripReasonMinuteQuota TripReason = "minute_quota_exceeded"
	// TripReasonHourQuota reports exceeding per-hour request caps.
	TripReasonHourQuota TripReason = "hour_quota_exceeded"
	// TripReasonConsecutiveHTTP reports consecutive 429/403 upstream rejections.
	TripReasonConsecutiveHTTP TripReason = "consecutive_429_403"
	// TripReasonUpstreamRateLimit reports an explicit upstream rate-limit response.
	TripReasonUpstreamRateLimit TripReason = "upstream_rate_limited"
)

// Config controls per-tenant outbound rate-limit thresholds and backoff bounds.
type Config struct {
	Enabled                   bool `json:"enabled"`
	MaxRequestsPerMinute      int  `json:"max_requests_per_minute"`
	MaxRequestsPerHour        int  `json:"max_requests_per_hour"`
	ConsecutiveErrorThreshold int  `json:"consecutive_error_threshold"`
	BaseCooldownSeconds       int  `json:"base_cooldown_seconds"`
	MaxCooldownSeconds        int  `json:"max_cooldown_seconds"`
}

// DefaultConfig returns conservative thresholds that prevent account bans.
func DefaultConfig() Config {
	return Config{
		Enabled:                   true,
		MaxRequestsPerMinute:      defaultMaxPerMinute,
		MaxRequestsPerHour:        defaultMaxPerHour,
		ConsecutiveErrorThreshold: defaultConsecutiveLimit,
		BaseCooldownSeconds:       defaultBaseCooldownSecs,
		MaxCooldownSeconds:        defaultMaxCooldownSecs,
	}
}

// Alert is an operator-facing record emitted when a domain/service trips.
type Alert struct {
	Target            string     `json:"target"`
	Reason            TripReason `json:"reason"`
	RequestsLastMin   int        `json:"requests_last_minute"`
	RequestsLastHour  int        `json:"requests_last_hour"`
	LimitPerMin       int        `json:"limit_per_minute"`
	LimitPerHour      int        `json:"limit_per_hour"`
	ConsecutiveErrors int        `json:"consecutive_errors"`
	LastStatusCode    int        `json:"last_status_code,omitempty"`
	TrippedAt         string     `json:"tripped_at"`
	CooldownUntil     string     `json:"cooldown_until"`
	CanManualReset    bool       `json:"can_manual_reset"`
	Source            string     `json:"source,omitempty"`
}

// TargetState exposes live counters and circuit state for one external target.
type TargetState struct {
	Target            string     `json:"target"`
	State             string     `json:"state"` // "closed" | "open"
	RequestsLastMin   int        `json:"requests_last_minute"`
	RequestsLastHour  int        `json:"requests_last_hour"`
	ConsecutiveErrors int        `json:"consecutive_errors"`
	LastStatusCode    int        `json:"last_status_code,omitempty"`
	TripCount         int        `json:"trip_count"`
	TripReason        TripReason `json:"trip_reason,omitempty"`
	TrippedAt         string     `json:"tripped_at,omitempty"`
	CooldownUntil     string     `json:"cooldown_until,omitempty"`
	LastRequestAt     string     `json:"last_request_at,omitempty"`
	Source            string     `json:"source,omitempty"`
}

// CheckResult reports whether an outbound request may proceed.
type CheckResult struct {
	Allowed       bool
	Target        string
	Reason        TripReason
	CooldownUntil time.Time
	RetryAfter    time.Duration
	Message       string
}

type bucket struct {
	target            string
	timestamps        []time.Time
	consecutiveErrors int
	lastStatusCode    int
	tripCount         int
	tripReason        TripReason
	trippedAt         time.Time
	cooldownUntil     time.Time
	lastRequestAt     time.Time
}

type tenantState struct {
	cfg     Config
	buckets map[string]*bucket
}

// Service tracks outbound rate-limit windows and circuit breakers per tenant.
type Service struct {
	mu      sync.Mutex
	now     func() time.Time
	tenants map[string]*tenantState
}

// New constructs a new OutboundGuard Service.
func New(nowFn func() time.Time) *Service {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &Service{
		now:     nowFn,
		tenants: map[string]*tenantState{},
	}
}

// NormalizeTarget normalizes URLs, hostnames, and service keys (connector:/service:).
func NormalizeTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "connector:") ||
		strings.HasPrefix(lower, "service:") {
		return lower
	}
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil {
			return ""
		}
		return canonicalHost(strings.ToLower(strings.TrimSuffix(parsed.Hostname(), ".")))
	}
	host := lower
	if idx := strings.IndexByte(host, '/'); idx >= 0 {
		host = host[:idx]
	}
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return canonicalHost(strings.Trim(host, "[] ."))
}

func canonicalHost(host string) string {
	if host == "" {
		return ""
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.String()
	}
	if host == "localhost" ||
		strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") {
		return host
	}
	etld, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err == nil && etld != "" {
		return etld
	}
	return host
}

func isLoopback(target string) bool {
	if target == "localhost" || target == "127.0.0.1" || target == "::1" {
		return true
	}
	return strings.HasSuffix(target, ".localhost")
}

// NormalizeConfig applies conservative defaults and hard safety bounds to cfg.
func NormalizeConfig(cfg Config) Config {
	return normalizeConfig(cfg)
}

func normalizeConfig(cfg Config) Config {
	def := DefaultConfig()
	if cfg.MaxRequestsPerMinute <= 0 {
		cfg.MaxRequestsPerMinute = def.MaxRequestsPerMinute
	}
	if cfg.MaxRequestsPerHour <= 0 {
		cfg.MaxRequestsPerHour = def.MaxRequestsPerHour
	}
	if cfg.MaxRequestsPerHour < cfg.MaxRequestsPerMinute {
		cfg.MaxRequestsPerHour = cfg.MaxRequestsPerMinute
	}
	if cfg.ConsecutiveErrorThreshold <= 0 {
		cfg.ConsecutiveErrorThreshold = def.ConsecutiveErrorThreshold
	}
	if cfg.BaseCooldownSeconds <= 0 {
		cfg.BaseCooldownSeconds = def.BaseCooldownSeconds
	}
	if cfg.BaseCooldownSeconds > maxAllowedCooldownSecs {
		cfg.BaseCooldownSeconds = maxAllowedCooldownSecs
	}
	if cfg.MaxCooldownSeconds < cfg.BaseCooldownSeconds {
		cfg.MaxCooldownSeconds = max(def.MaxCooldownSeconds, cfg.BaseCooldownSeconds)
	}
	if cfg.MaxCooldownSeconds > maxAllowedCooldownSecs {
		cfg.MaxCooldownSeconds = maxAllowedCooldownSecs
	}
	return cfg
}

func normalizeTenant(tenantID string) string {
	trimmed := strings.TrimSpace(tenantID)
	if trimmed == "" {
		return "_unscoped"
	}
	return trimmed
}

func isolatedTenantKey(tenantID string) (string, bool) {
	trimmed := strings.TrimSpace(tenantID)
	if trimmed == "" || strings.HasPrefix(trimmed, "_") {
		return "", false
	}
	return trimmed, true
}

func (s *Service) ensureTenantLocked(tenantID string) *tenantState {
	key := normalizeTenant(tenantID)
	st, ok := s.tenants[key]
	if !ok {
		st = &tenantState{
			cfg:     DefaultConfig(),
			buckets: map[string]*bucket{},
		}
		s.tenants[key] = st
	}
	return st
}

// GetTenantConfig returns the active normalized configuration for tenantID.
func (s *Service) GetTenantConfig(tenantID string) Config {
	if s == nil {
		return DefaultConfig()
	}
	tk, ok := isolatedTenantKey(tenantID)
	if !ok {
		return DefaultConfig()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, exists := s.tenants[tk]
	if !exists {
		return DefaultConfig()
	}
	return normalizeConfig(st.cfg)
}

// UpdateTenantConfig updates rate-limit settings for one tenant.
func (s *Service) UpdateTenantConfig(tenantID string, cfg Config) Config {
	if s == nil {
		return DefaultConfig()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.ensureTenantLocked(tenantID)
	st.cfg = normalizeConfig(cfg)
	return st.cfg
}

// CheckAndConsume verifies per-minute and per-hour windows and open cooldowns.
func (s *Service) CheckAndConsume(tenantID, rawTarget string) CheckResult {
	if s == nil {
		return CheckResult{Allowed: true}
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return CheckResult{Allowed: true, Target: target}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	st := s.ensureTenantLocked(tenantID)
	if !st.cfg.Enabled {
		return CheckResult{Allowed: true, Target: target}
	}

	now := s.now()
	b := s.ensureBucketLocked(st, target, now)
	pruneTimestamps(b, now)

	if b.cooldownUntil.After(now) {
		return blockedResult(target, b.tripReason, b.cooldownUntil, now)
	}

	reqMin, reqHour := countRequests(b.timestamps, now)
	if reqMin >= st.cfg.MaxRequestsPerMinute {
		tripBucket(b, st.cfg, TripReasonMinuteQuota, now, 0)
		return blockedResult(target, TripReasonMinuteQuota, b.cooldownUntil, now)
	}
	if reqHour >= st.cfg.MaxRequestsPerHour {
		tripBucket(b, st.cfg, TripReasonHourQuota, now, 0)
		return blockedResult(target, TripReasonHourQuota, b.cooldownUntil, now)
	}

	b.timestamps = append(b.timestamps, now)
	b.lastRequestAt = now
	return CheckResult{Allowed: true, Target: target}
}

// RecordOutcome records an upstream HTTP status code (especially 429 / 403).
func (s *Service) RecordOutcome(tenantID, rawTarget string, statusCode int, retryAfter time.Duration) *Alert {
	if s == nil {
		return nil
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return nil
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	st := s.ensureTenantLocked(tenantID)
	if !st.cfg.Enabled {
		return nil
	}
	now := s.now()
	b := s.ensureBucketLocked(st, target, now)
	pruneTimestamps(b, now)
	b.lastStatusCode = statusCode
	b.lastRequestAt = now

	if statusCode == 429 || statusCode == 403 {
		b.consecutiveErrors++
		reason := TripReasonConsecutiveHTTP
		if b.consecutiveErrors < st.cfg.ConsecutiveErrorThreshold {
			if statusCode != 429 || retryAfter <= 0 || strings.HasPrefix(target, WebSearchTargetPrefix) {
				return nil
			}
			reason = TripReasonUpstreamRateLimit
		}
		tripBucket(b, st.cfg, reason, now, retryAfter)
		alert := makeAlert(b, st.cfg, now)
		return &alert
	}
	if statusCode >= 200 && (statusCode < 400 || strings.HasPrefix(target, WebSearchTargetPrefix)) {
		b.consecutiveErrors = 0
	}
	return nil
}

// Reset manually recovers a single target or all targets (when rawTarget is "" or "*")
// strictly within tenantID's isolated state.
func (s *Service) Reset(tenantID, rawTarget string) int {
	if s == nil {
		return 0
	}
	tk, ok := isolatedTenantKey(tenantID)
	if !ok {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	st, exists := s.tenants[tk]
	if !exists {
		return 0
	}
	trimmed := strings.TrimSpace(rawTarget)
	cleared := 0
	if trimmed == "" || trimmed == "*" {
		for _, b := range st.buckets {
			if b.cooldownUntil.After(now) || b.consecutiveErrors > 0 || b.tripCount > 0 {
				cleared++
			}
			resetBucket(b)
		}
		return cleared
	}
	target := NormalizeTarget(trimmed)
	if b, found := st.buckets[target]; found {
		resetBucket(b)
		cleared++
	}
	return cleared
}

// ActiveAlerts returns all open circuit alerts strictly for tenantID.
func (s *Service) ActiveAlerts(tenantID string) []Alert {
	if s == nil {
		return nil
	}
	tk, ok := isolatedTenantKey(tenantID)
	if !ok {
		return []Alert{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	out := make([]Alert, 0)
	st, exists := s.tenants[tk]
	if !exists {
		return out
	}
	for _, b := range st.buckets {
		pruneTimestamps(b, now)
		if b.cooldownUntil.After(now) {
			out = append(out, makeAlert(b, st.cfg, now))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Target < out[j].Target
	})
	return out
}

// TargetStates returns tracked target metrics strictly for tenantID.
func (s *Service) TargetStates(tenantID string) []TargetState {
	if s == nil {
		return nil
	}
	tk, ok := isolatedTenantKey(tenantID)
	if !ok {
		return []TargetState{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	out := make([]TargetState, 0)
	st, exists := s.tenants[tk]
	if !exists {
		return out
	}
	for _, b := range st.buckets {
		pruneTimestamps(b, now)
		reqMin, reqHour := countRequests(b.timestamps, now)
		state := "closed"
		cooldownUntil := ""
		trippedAt := ""
		reason := TripReason("")
		if b.cooldownUntil.After(now) {
			state = "open"
			cooldownUntil = b.cooldownUntil.UTC().Format(time.RFC3339)
			if !b.trippedAt.IsZero() {
				trippedAt = b.trippedAt.UTC().Format(time.RFC3339)
			}
			reason = b.tripReason
		}
		lastReq := ""
		if !b.lastRequestAt.IsZero() {
			lastReq = b.lastRequestAt.UTC().Format(time.RFC3339)
		}
		out = append(out, TargetState{
			Target:            b.target,
			State:             state,
			RequestsLastMin:   reqMin,
			RequestsLastHour:  reqHour,
			ConsecutiveErrors: b.consecutiveErrors,
			LastStatusCode:    b.lastStatusCode,
			TripCount:         b.tripCount,
			TripReason:        reason,
			TrippedAt:         trippedAt,
			CooldownUntil:     cooldownUntil,
			LastRequestAt:     lastReq,
			Source:            "teamhub",
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].State != out[j].State {
			return out[i].State == "open"
		}
		return out[i].Target < out[j].Target
	})
	return out
}

func (s *Service) ensureBucketLocked(st *tenantState, target string, now time.Time) *bucket {
	if b, ok := st.buckets[target]; ok {
		return b
	}
	for len(st.buckets) >= maxTargetsPerTenant {
		var evictIdleKey string
		var evictIdleAt time.Time
		var evictOpenKey string
		var evictOpenUntil time.Time
		var evictOpenReqAt time.Time
		for k, v := range st.buckets {
			if !v.cooldownUntil.After(now) {
				if evictIdleKey == "" || v.lastRequestAt.Before(evictIdleAt) || (v.lastRequestAt.Equal(evictIdleAt) && k < evictIdleKey) {
					evictIdleKey = k
					evictIdleAt = v.lastRequestAt
				}
				continue
			}
			if evictOpenKey == "" ||
				v.cooldownUntil.Before(evictOpenUntil) ||
				(v.cooldownUntil.Equal(evictOpenUntil) && v.lastRequestAt.Before(evictOpenReqAt)) ||
				(v.cooldownUntil.Equal(evictOpenUntil) && v.lastRequestAt.Equal(evictOpenReqAt) && k < evictOpenKey) {
				evictOpenKey = k
				evictOpenUntil = v.cooldownUntil
				evictOpenReqAt = v.lastRequestAt
			}
		}
		if evictIdleKey != "" {
			delete(st.buckets, evictIdleKey)
		} else if evictOpenKey != "" {
			delete(st.buckets, evictOpenKey)
		} else {
			break
		}
	}
	b := &bucket{target: target}
	st.buckets[target] = b
	return b
}

func tripBucket(b *bucket, cfg Config, reason TripReason, now time.Time, retryAfter time.Duration) {
	cfg = normalizeConfig(cfg)
	b.tripCount++
	b.tripReason = reason
	b.trippedAt = now

	shift := min(b.tripCount-1, 4)
	baseSecs := min(cfg.BaseCooldownSeconds, maxAllowedCooldownSecs)
	maxSecs := min(cfg.MaxCooldownSeconds, maxAllowedCooldownSecs)
	cooldownSecs := min(int64(baseSecs)<<shift, int64(maxSecs))
	if cooldownSecs <= 0 {
		cooldownSecs = int64(maxSecs)
	}
	cooldown := time.Duration(cooldownSecs) * time.Second
	maxCooldown := time.Duration(maxSecs) * time.Second
	if retryAfter > cooldown || (retryAfter > 0 && strings.HasPrefix(b.target, WebSearchTargetPrefix)) {
		cooldown = min(retryAfter, maxCooldown)
	}
	b.cooldownUntil = now.Add(cooldown)
}

func resetBucket(b *bucket) {
	b.cooldownUntil = time.Time{}
	b.trippedAt = time.Time{}
	b.tripReason = ""
	b.consecutiveErrors = 0
	b.tripCount = 0
	b.timestamps = nil
}

func pruneTimestamps(b *bucket, now time.Time) {
	cutoff := now.Add(-hourWindow)
	b.timestamps = slices.DeleteFunc(b.timestamps, func(ts time.Time) bool {
		return ts.Before(cutoff)
	})
}

func countRequests(timestamps []time.Time, now time.Time) (lastMin, lastHour int) {
	minCutoff := now.Add(-minuteWindow)
	hourCutoff := now.Add(-hourWindow)
	for _, ts := range timestamps {
		if !ts.Before(hourCutoff) {
			lastHour++
			if !ts.Before(minCutoff) {
				lastMin++
			}
		}
	}
	return lastMin, lastHour
}

func makeAlert(b *bucket, cfg Config, now time.Time) Alert {
	reqMin, reqHour := countRequests(b.timestamps, now)
	return Alert{
		Target:            b.target,
		Reason:            b.tripReason,
		RequestsLastMin:   reqMin,
		RequestsLastHour:  reqHour,
		LimitPerMin:       cfg.MaxRequestsPerMinute,
		LimitPerHour:      cfg.MaxRequestsPerHour,
		ConsecutiveErrors: b.consecutiveErrors,
		LastStatusCode:    b.lastStatusCode,
		TrippedAt:         b.trippedAt.UTC().Format(time.RFC3339),
		CooldownUntil:     b.cooldownUntil.UTC().Format(time.RFC3339),
		CanManualReset:    true,
		Source:            "teamhub",
	}
}

func blockedResult(target string, reason TripReason, until, now time.Time) CheckResult {
	wait := max(until.Sub(now), time.Second)
	return CheckResult{
		Allowed:       false,
		Target:        target,
		Reason:        reason,
		CooldownUntil: until,
		RetryAfter:    wait,
		Message: fmt.Sprintf(
			"OUTBOUND_CIRCUIT_OPEN: outbound calls to %s are paused until %s (%s) to protect account standing; reset manually in Auto-review & Outbound Guard settings when ready.",
			target,
			until.UTC().Format(time.RFC3339),
			reason,
		),
	}
}
