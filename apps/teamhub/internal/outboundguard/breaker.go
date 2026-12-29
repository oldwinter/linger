// Package outboundguard implements TeamHub's per-tenant, per-domain/service
// Outbound Rate-Limit Circuit Breaker for external connectors and web search
// calls, preventing runaway agents from exhausting quotas or triggering
// upstream account bans.
package outboundguard

import (
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/publicsuffix"
)

const (
	defaultMaxPerMinute          = 15
	defaultMaxPerHour            = 80
	defaultConsecutiveLimit      = 3
	defaultBaseCooldownSecs      = 900
	defaultMaxCooldownSecs       = 7200
	maxAllowedCooldownSecs       = 86400
	maxTargetsPerTenant          = 256
	minuteWindow                 = time.Minute
	hourWindow                   = time.Hour
	halfOpenProbeTimeout         = 60 * time.Second
	halfOpenBusyRetryAfter       = 5 * time.Second
	healthyDecaySuccessThreshold = 5
)

// WebSearchTargetPrefix identifies search providers and per-host web opens. The individual
// caller gets Retry-After even before the entire tenant reaches its threshold.
const WebSearchTargetPrefix = "service:websearch:"

// MaxAllowedCooldownSeconds is the hard upper bound (24 hours) for circuit
// breaker cooldown durations, preventing int64 time.Duration overflow.
const MaxAllowedCooldownSeconds = maxAllowedCooldownSecs

// TripReason classifies why an outbound target's circuit opened or rejected a call.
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
	// TripReasonExplicitDenial requires a manual reset after a target refused access.
	TripReasonExplicitDenial TripReason = "explicit_denial"
	// TripReasonTransientLimit requires a manual reset after repeated transient failures.
	TripReasonTransientLimit TripReason = "transient_limit"
	// TripReasonConsecutiveUpstreamError reports consecutive upstream 5xx or timeout failures.
	TripReasonConsecutiveUpstreamError TripReason = "consecutive_upstream_error"
	// TripReasonHalfOpenProbe reports that a single-flight half-open probe is already running.
	TripReasonHalfOpenProbe TripReason = "half_open_probe_in_progress"
)

type circuitState string

const (
	stateClosed   circuitState = "closed"
	stateOpen     circuitState = "open"
	stateHalfOpen circuitState = "half_open"
)

type outcomeClass int

const (
	outcomeHealthy outcomeClass = iota
	outcomeRateLimit
	outcomeUpstreamFault
	outcomeBusinessClientError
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

// DefaultConfig returns conservative anti-scrape defaults for unauthenticated
// web hosts and web search targets.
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
	Target               string     `json:"target"`
	State                string     `json:"state"`
	Kind                 string     `json:"kind"`
	Reason               TripReason `json:"reason"`
	RequestsLastMin      int        `json:"requests_last_minute"`
	RequestsLastHour     int        `json:"requests_last_hour"`
	LimitPerMin          int        `json:"limit_per_minute"`
	LimitPerHour         int        `json:"limit_per_hour"`
	ConsecutiveErrors    int        `json:"consecutive_errors"`
	LastStatusCode       int        `json:"last_status_code,omitempty"`
	TrippedAt            string     `json:"tripped_at"`
	CooldownUntil        string     `json:"cooldown_until"`
	RetryAfterUntil      string     `json:"retry_after_until,omitempty"`
	ShouldNotify         bool       `json:"should_notify,omitempty"`
	CanManualReset       bool       `json:"can_manual_reset"`
	ManualResumeRequired bool       `json:"manual_resume_required"`
	Source               string     `json:"source,omitempty"`
}

// TargetState exposes live counters and circuit state for one external target.
type TargetState struct {
	Target            string     `json:"target"`
	State             string     `json:"state"` // "closed" | "open" | "half_open"
	RequestsLastMin   int        `json:"requests_last_minute"`
	RequestsLastHour  int        `json:"requests_last_hour"`
	ConsecutiveErrors int        `json:"consecutive_errors"`
	LastStatusCode    int        `json:"last_status_code,omitempty"`
	TripCount         int        `json:"trip_count"`
	TripReason        TripReason `json:"trip_reason,omitempty"`
	TrippedAt         string     `json:"tripped_at,omitempty"`
	CooldownUntil     string     `json:"cooldown_until,omitempty"`
	Halted            bool       `json:"halted,omitempty"`
	HaltedAt          string     `json:"halted_at,omitempty"`
	AlertEmitted      bool       `json:"alert_emitted,omitempty"`
	RetryAfterUntil   string     `json:"retry_after_until,omitempty"`
	LastRequestAt     string     `json:"last_request_at,omitempty"`
	Source            string     `json:"source,omitempty"`
}

// CheckResult reports whether an outbound request may proceed.
type CheckResult struct {
	Halted        bool
	Allowed       bool
	Target        string
	Reason        TripReason
	CooldownUntil time.Time
	RetryAfter    time.Duration
	Message       string
	Epoch         uint64
	HalfOpenProbe bool
}

// Outcome carries the structured result of a completed outbound request.
type Outcome struct {
	ExplicitDenial bool // Structured WAF or robots refusal, even without an HTTP status.
	StatusCode     int
	RetryAfter     time.Duration
	RateLimited    bool
	NetworkError   bool
	Epoch          uint64
	HasEpoch       bool
}

type bucket struct {
	target              string
	state               circuitState
	timestamps          []time.Time
	consecutiveErrors   int
	lastStatusCode      int
	tripCount           int
	tripReason          TripReason
	trippedAt           time.Time
	cooldownUntil       time.Time
	lastRequestAt       time.Time
	epoch               uint64
	halfOpenProbeActive bool
	halfOpenProbeSince  time.Time
	healthySuccesses    int
	lastDecayAt         time.Time
}

type tenantState struct {
	cfg       Config
	nextEpoch uint64
	buckets   map[string]*bucket
}

func (st *tenantState) allocateEpoch() uint64 {
	st.nextEpoch++
	return st.nextEpoch
}

type logEvent struct {
	level slog.Level
	msg   string
	attrs []slog.Attr
}

// Service tracks outbound rate-limit windows and circuit breakers per tenant.
type Service struct {
	mu             sync.Mutex
	now            func() time.Time
	logger         *slog.Logger
	bucketPolicies map[string]Config
	tenants        map[string]*tenantState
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

// SetLogger installs a structured logger for sanitized circuit-breaker events.
// When unset, Service logs through slog.Default().
func (s *Service) SetLogger(logger *slog.Logger) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.logger = logger
	s.mu.Unlock()
}

// SetBucketPolicy installs a normalized per-target or prefix policy override
// (for example "connector:github:search" or "connector:github:").
func (s *Service) SetBucketPolicy(targetOrPrefix string, cfg Config) {
	if s == nil {
		return
	}
	key := NormalizeTarget(targetOrPrefix)
	if key == "" {
		return
	}
	s.mu.Lock()
	if s.bucketPolicies == nil {
		s.bucketPolicies = map[string]Config{}
	}
	s.bucketPolicies[key] = normalizeConfig(cfg)
	s.mu.Unlock()
}

// NormalizeTarget normalizes URLs, hostnames, and service keys (connector:/service:).
func NormalizeTarget(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, ConnectorTargetPrefix) ||
		strings.HasPrefix(lower, "service:") {
		if idx := strings.IndexAny(lower, "?#@ \t\r\n"); idx >= 0 {
			lower = lower[:idx]
		}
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
	if idx := strings.IndexAny(host, "/?#"); idx >= 0 {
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

func (s *Service) effectiveConfigLocked(st *tenantState, target string) Config {
	var cfg Config
	if isConnectorTarget(target) {
		// Tenant-level circuit_breaker settings govern unauthenticated web/search
		// anti-scrape caps and the global Enabled kill switch; authenticated
		// connector buckets retain their higher defaults unless explicitly
		// overridden via SetBucketPolicy.
		cfg = DefaultConnectorConfig(connectorOperation(target))
	} else {
		cfg = normalizeConfig(st.cfg)
	}
	if len(s.bucketPolicies) > 0 {
		if exact, ok := s.bucketPolicies[target]; ok {
			cfg = normalizeConfig(exact)
		} else {
			bestPrefix := ""
			var bestCfg Config
			for prefix, policy := range s.bucketPolicies {
				if strings.HasSuffix(prefix, ":") && strings.HasPrefix(target, prefix) && len(prefix) > len(bestPrefix) {
					bestPrefix = prefix
					bestCfg = policy
				}
			}
			if bestPrefix != "" {
				cfg = normalizeConfig(bestCfg)
			}
		}
	}
	cfg.Enabled = st.cfg.Enabled && cfg.Enabled
	return cfg
}

func (s *Service) emitLogs(logger *slog.Logger, events []logEvent) {
	if len(events) == 0 {
		return
	}
	if logger == nil {
		logger = slog.Default()
	}
	for _, ev := range events {
		args := make([]any, 0, len(ev.attrs))
		for _, attr := range ev.attrs {
			args = append(args, attr)
		}
		switch ev.level {
		case slog.LevelWarn:
			logger.Warn(ev.msg, args...)
		case slog.LevelError:
			logger.Error(ev.msg, args...)
		default:
			logger.Info(ev.msg, args...)
		}
	}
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

// Peek checks whether rawTarget is currently blocked (open cooldown or active
// half-open probe in flight) without consuming request quota or claiming the
// single-flight probe slot.
func (s *Service) Peek(tenantID, rawTarget string) CheckResult {
	if s == nil {
		return CheckResult{Allowed: true}
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return CheckResult{Allowed: true, Target: target}
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	st, exists := s.tenants[normalizeTenant(tenantID)]
	if !exists || !st.cfg.Enabled {
		return CheckResult{Allowed: true, Target: target}
	}
	cfg := s.effectiveConfigLocked(st, target)
	if !cfg.Enabled {
		return CheckResult{Allowed: true, Target: target}
	}
	b, found := st.buckets[target]
	if !found {
		if len(st.buckets) >= maxTargetsPerTenant && !hasEvictableTarget(st) {
			return haltedResult(target, "target_capacity")
		}
		return CheckResult{Allowed: true, Target: target}
	}
	if b.halted() {
		return haltedResult(target, b.tripReason)
	}

	now := s.now()
	switch bucketState(b) {
	case stateOpen:
		if b.cooldownUntil.After(now) {
			return blockedResult(target, b.tripReason, b.cooldownUntil, now, b.epoch)
		}
	case stateHalfOpen:
		if b.halfOpenProbeActive && now.Sub(b.halfOpenProbeSince) < halfOpenProbeTimeout {
			return halfOpenBusyResult(target, b.halfOpenProbeSince, now, b.epoch)
		}
	}
	return CheckResult{Allowed: true, Target: target, Epoch: b.epoch}
}

// CheckAndConsume verifies open cooldowns, single-flight half-open probes, and
// per-minute/per-hour windows before admitting one outbound request.
func (s *Service) CheckAndConsume(tenantID, rawTarget string) CheckResult {
	if s == nil {
		return CheckResult{Allowed: true}
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return CheckResult{Allowed: true, Target: target}
	}

	var events []logEvent
	s.mu.Lock()
	logger := s.logger
	res := s.checkAndConsumeLocked(tenantID, target, &events)
	s.mu.Unlock()
	s.emitLogs(logger, events)
	return res
}

func (s *Service) checkAndConsumeLocked(tenantID, target string, events *[]logEvent) CheckResult {
	st := s.ensureTenantLocked(tenantID)
	if !st.cfg.Enabled {
		return CheckResult{Allowed: true, Target: target}
	}
	cfg := s.effectiveConfigLocked(st, target)
	if !cfg.Enabled {
		return CheckResult{Allowed: true, Target: target}
	}

	now := s.now()
	b := s.ensureBucketLocked(st, target, now)
	if b == nil {
		return haltedResult(target, "target_capacity")
	}
	if b.halted() {
		return haltedResult(target, b.tripReason)
	}
	pruneTimestamps(b, now)

	switch bucketState(b) {
	case stateOpen:
		if b.cooldownUntil.After(now) {
			return blockedResult(target, b.tripReason, b.cooldownUntil, now, b.epoch)
		}
		// Cooldown elapsed: transition open -> half_open and admit one probe.
		b.state = stateHalfOpen
		b.halfOpenProbeActive = true
		b.halfOpenProbeSince = now
		b.timestamps = append(b.timestamps, now)
		b.lastRequestAt = now
		*events = append(*events, transitionLogEvent(
			slog.LevelInfo, b.target, stateOpen, stateHalfOpen, "cooldown_elapsed",
			b.tripCount, 0, b.lastStatusCode, b.consecutiveErrors,
		))
		return CheckResult{
			Allowed:       true,
			Target:        target,
			Epoch:         b.epoch,
			HalfOpenProbe: true,
		}

	case stateHalfOpen:
		if b.halfOpenProbeActive && now.Sub(b.halfOpenProbeSince) < halfOpenProbeTimeout {
			return halfOpenBusyResult(target, b.halfOpenProbeSince, now, b.epoch)
		}
		// Previous probe lease expired or was released; admit one fresh probe.
		b.halfOpenProbeActive = true
		b.halfOpenProbeSince = now
		b.timestamps = append(b.timestamps, now)
		b.lastRequestAt = now
		return CheckResult{
			Allowed:       true,
			Target:        target,
			Epoch:         b.epoch,
			HalfOpenProbe: true,
		}
	}

	applyTimeDecayLocked(b, cfg, now, events)

	reqMin, reqHour := countRequests(b.timestamps, now)
	if reqMin >= cfg.MaxRequestsPerMinute {
		cooldown := tripBucket(st, b, cfg, TripReasonMinuteQuota, now, 0)
		*events = append(*events, transitionLogEvent(
			slog.LevelWarn, b.target, stateClosed, stateOpen, string(TripReasonMinuteQuota),
			b.tripCount, cooldownSeconds(cooldown), b.lastStatusCode, b.consecutiveErrors,
			slog.Int("requests_last_minute", reqMin),
			slog.Int("requests_last_hour", reqHour),
		))
		return blockedResult(target, TripReasonMinuteQuota, b.cooldownUntil, now, b.epoch)
	}
	if reqHour >= cfg.MaxRequestsPerHour {
		cooldown := tripBucket(st, b, cfg, TripReasonHourQuota, now, 0)
		*events = append(*events, transitionLogEvent(
			slog.LevelWarn, b.target, stateClosed, stateOpen, string(TripReasonHourQuota),
			b.tripCount, cooldownSeconds(cooldown), b.lastStatusCode, b.consecutiveErrors,
			slog.Int("requests_last_minute", reqMin),
			slog.Int("requests_last_hour", reqHour),
		))
		return blockedResult(target, TripReasonHourQuota, b.cooldownUntil, now, b.epoch)
	}

	b.timestamps = append(b.timestamps, now)
	b.lastRequestAt = now
	return CheckResult{Allowed: true, Target: target, Epoch: b.epoch}
}

// ReleaseProbe clears an active single-flight half-open probe reservation when
// a caller aborts before sending the upstream request.
func (s *Service) ReleaseProbe(tenantID, rawTarget string, epoch uint64) {
	if s == nil {
		return
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	st, exists := s.tenants[normalizeTenant(tenantID)]
	if !exists {
		return
	}
	b, found := st.buckets[target]
	if !found || bucketState(b) != stateHalfOpen || !b.halfOpenProbeActive {
		return
	}
	if epoch != 0 && epoch != b.epoch {
		return
	}
	b.halfOpenProbeActive = false
	b.halfOpenProbeSince = time.Time{}
}

// RecordOutcome records an upstream HTTP status code (such as 200, 429, 403, or 5xx).
// For authenticated connector buckets, a plain 403 without Retry-After is
// treated as a permission/business error rather than a rate limit; use Record
// with Outcome{StatusCode: 403, RateLimited: true} when upstream signals rate limiting.
func (s *Service) RecordOutcome(tenantID, rawTarget string, statusCode int, retryAfter time.Duration) *Alert {
	return s.Record(tenantID, rawTarget, Outcome{
		StatusCode: statusCode,
		RetryAfter: retryAfter,
	})
}

// Record updates circuit state from a structured outbound request Outcome.
func (s *Service) Record(tenantID, rawTarget string, outcome Outcome) *Alert {
	if s == nil {
		return nil
	}
	target := NormalizeTarget(rawTarget)
	if target == "" || isLoopback(target) {
		return nil
	}

	var events []logEvent
	s.mu.Lock()
	logger := s.logger
	alert := s.recordLocked(tenantID, target, outcome, &events)
	s.mu.Unlock()
	s.emitLogs(logger, events)
	return alert
}

func (s *Service) recordLocked(tenantID, target string, outcome Outcome, events *[]logEvent) *Alert {
	st := s.ensureTenantLocked(tenantID)
	if !st.cfg.Enabled {
		return nil
	}
	cfg := s.effectiveConfigLocked(st, target)
	if !cfg.Enabled {
		return nil
	}
	now := s.now()
	b := s.ensureBucketLocked(st, target, now)
	if b == nil || b.halted() {
		return nil
	}
	pruneTimestamps(b, now)

	state := bucketState(b)
	class := classifyOutcome(target, outcome)

	// Stale or mismatched-epoch outcomes (including in-flight responses from a
	// bucket evicted and later recreated) never amplify trips or corrupt the
	// current circuit instance.
	if outcome.HasEpoch && outcome.Epoch != b.epoch {
		if class == outcomeRateLimit || class == outcomeUpstreamFault {
			*events = append(*events, upstreamFailureLogEvent(
				b.target, state, "stale_epoch", outcome.StatusCode,
				b.consecutiveErrors, b.tripCount, remainingCooldownSeconds(b, now), true,
			))
		}
		return nil
	}

	// A web open names a site for denials and faults, but its rate limits
	// come from the search provider and use the search threshold per host.
	site := isSiteTarget(target)
	siteRateLimit := class == outcomeRateLimit && !strings.HasPrefix(target, WebSearchTargetPrefix)
	denied := outcome.ExplicitDenial || (site && !outcome.RateLimited &&
		(outcome.StatusCode == http.StatusForbidden || outcome.StatusCode == http.StatusUnauthorized))
	b.lastStatusCode = outcome.StatusCode
	b.lastRequestAt = now

	if denied || (site && (siteRateLimit || class == outcomeUpstreamFault)) {
		if !denied && state == stateOpen && b.cooldownUntil.After(now) {
			return s.recordFailureLocked(st, b, cfg, state, class, outcome, now, events)
		}
		b.consecutiveErrors++
		reason := TripReasonUpstreamRateLimit
		if class == outcomeUpstreamFault {
			reason = "upstream_error"
		}
		if denied {
			reason = TripReasonExplicitDenial
		} else if b.consecutiveErrors >= cfg.ConsecutiveErrorThreshold {
			reason = TripReasonTransientLimit
		}
		cooldown := tripBucket(st, b, cfg, reason, now, outcome.RetryAfter)
		*events = append(*events, transitionLogEvent(slog.LevelWarn, b.target, state, stateOpen, string(reason),
			b.tripCount, cooldownSeconds(cooldown), outcome.StatusCode, b.consecutiveErrors))
		if !b.halted() {
			return nil
		}
		alert := makeAlert(b, cfg, now)
		alert.ShouldNotify = true
		return &alert
	}
	switch class {
	case outcomeRateLimit, outcomeUpstreamFault:
		return s.recordFailureLocked(st, b, cfg, state, class, outcome, now, events)
	case outcomeHealthy:
		s.recordHealthyLocked(b, cfg, state, outcome.StatusCode, now, events)
		return nil
	default:
		// Ordinary 4xx business errors (400/401/404/422/non-rate-limit 403) prove
		// the upstream is reachable and not rate-limiting: never trip the circuit
		// breaker, reset any transient/rate-limit error streak, and do not
		// advance healthySuccesses.
		b.consecutiveErrors = 0
		if state == stateHalfOpen {
			// A business 4xx proves the upstream API is reachable and not rate-limiting.
			b.state = stateClosed
			b.halfOpenProbeActive = false
			b.halfOpenProbeSince = time.Time{}
			b.consecutiveErrors = 0
			applyQuietDecayLocked(b, cfg, now, events)
			b.cooldownUntil = time.Time{}
			b.tripReason = ""
			b.lastDecayAt = now
			*events = append(*events, transitionLogEvent(
				slog.LevelInfo, b.target, stateHalfOpen, stateClosed, "probe_reachable_client_error",
				b.tripCount, 0, outcome.StatusCode, 0,
			))
		}
		return nil
	}
}

func (s *Service) recordFailureLocked(
	st *tenantState,
	b *bucket,
	cfg Config,
	state circuitState,
	class outcomeClass,
	outcome Outcome,
	now time.Time,
	events *[]logEvent,
) *Alert {
	// Concurrent in-flight failures arriving while the circuit is already open
	// must not amplify tripCount or emit duplicate trip alerts.
	if state == stateOpen && b.cooldownUntil.After(now) {
		if outcome.RetryAfter > 0 {
			maxCooldown := time.Duration(min(cfg.MaxCooldownSeconds, maxAllowedCooldownSecs)) * time.Second
			candidateUntil := now.Add(min(outcome.RetryAfter, maxCooldown))
			if candidateUntil.After(b.cooldownUntil) {
				b.cooldownUntil = candidateUntil
			}
		}
		*events = append(*events, upstreamFailureLogEvent(
			b.target, stateOpen, "already_open_inflight", outcome.StatusCode,
			b.consecutiveErrors, b.tripCount, remainingCooldownSeconds(b, now), true,
		))
		return nil
	}

	if state == stateHalfOpen {
		b.consecutiveErrors++
		reason := failureTripReason(b.target, class, outcome, true)
		cooldown := tripBucket(st, b, cfg, reason, now, outcome.RetryAfter)
		*events = append(*events, transitionLogEvent(
			slog.LevelWarn, b.target, stateHalfOpen, stateOpen, string(reason),
			b.tripCount, cooldownSeconds(cooldown), outcome.StatusCode, b.consecutiveErrors,
		))
		alert := makeAlert(b, cfg, now)
		return &alert
	}

	if state == stateClosed {
		applyTimeDecayLocked(b, cfg, now, events)
	}

	b.healthySuccesses = 0
	b.consecutiveErrors++

	immediateRateLimit := class == outcomeRateLimit &&
		outcome.RetryAfter > 0 &&
		!strings.HasPrefix(b.target, WebSearchTargetPrefix) &&
		(outcome.StatusCode == http.StatusTooManyRequests || (outcome.StatusCode == http.StatusForbidden && isConnectorTarget(b.target)))

	if b.consecutiveErrors < cfg.ConsecutiveErrorThreshold && !immediateRateLimit {
		*events = append(*events, upstreamFailureLogEvent(
			b.target, state, failureReasonLabel(class), outcome.StatusCode,
			b.consecutiveErrors, b.tripCount, 0, false,
		))
		return nil
	}

	reason := failureTripReason(b.target, class, outcome, immediateRateLimit)
	cooldown := tripBucket(st, b, cfg, reason, now, outcome.RetryAfter)
	*events = append(*events, transitionLogEvent(
		slog.LevelWarn, b.target, state, stateOpen, string(reason),
		b.tripCount, cooldownSeconds(cooldown), outcome.StatusCode, b.consecutiveErrors,
	))
	alert := makeAlert(b, cfg, now)
	return &alert
}

func (s *Service) recordHealthyLocked(
	b *bucket,
	cfg Config,
	state circuitState,
	statusCode int,
	now time.Time,
	events *[]logEvent,
) {
	b.consecutiveErrors = 0

	switch state {
	case stateHalfOpen:
		b.state = stateClosed
		b.halfOpenProbeActive = false
		b.halfOpenProbeSince = time.Time{}
		applyQuietDecayLocked(b, cfg, now, events)
		b.cooldownUntil = time.Time{}
		b.tripReason = ""
		b.lastDecayAt = now
		b.healthySuccesses = 1
		*events = append(*events, transitionLogEvent(
			slog.LevelInfo, b.target, stateHalfOpen, stateClosed, "probe_succeeded",
			b.tripCount, 0, statusCode, 0,
		))

	case stateOpen:
		if b.cooldownUntil.After(now) {
			return
		}
		b.state = stateClosed
		b.halfOpenProbeActive = false
		b.halfOpenProbeSince = time.Time{}
		applyQuietDecayLocked(b, cfg, now, events)
		b.cooldownUntil = time.Time{}
		b.tripReason = ""
		b.lastDecayAt = now
		b.healthySuccesses = 1
		*events = append(*events, transitionLogEvent(
			slog.LevelInfo, b.target, stateOpen, stateClosed, "cooldown_elapsed_healthy",
			b.tripCount, 0, statusCode, 0,
		))

	case stateClosed:
		applyTimeDecayLocked(b, cfg, now, events)
		if b.tripCount > 0 {
			b.healthySuccesses++
			if b.healthySuccesses >= healthyDecaySuccessThreshold {
				prev := b.tripCount
				b.tripCount--
				b.healthySuccesses = 0
				b.lastDecayAt = now
				*events = append(*events, decayLogEvent(b.target, "healthy_traffic", prev, b.tripCount))
			}
		}
	}
}

func isSiteTarget(target string) bool {
	return !isConnectorTarget(target) && (!strings.HasPrefix(target, WebSearchTargetPrefix) ||
		strings.HasPrefix(target, WebSearchTargetPrefix+"open:"))
}

func classifyOutcome(target string, outcome Outcome) outcomeClass {
	if outcome.RateLimited || outcome.StatusCode == http.StatusTooManyRequests {
		return outcomeRateLimit
	}
	if outcome.StatusCode == http.StatusForbidden && outcome.RetryAfter > 0 {
		return outcomeRateLimit
	}
	if outcome.NetworkError || outcome.StatusCode == http.StatusRequestTimeout {
		return outcomeUpstreamFault
	}
	if outcome.StatusCode >= 500 && outcome.StatusCode <= 599 {
		if strings.HasPrefix(target, WebSearchTargetPrefix) && !strings.HasPrefix(target, WebSearchTargetPrefix+"open:") {
			return outcomeBusinessClientError
		}
		return outcomeUpstreamFault
	}
	if outcome.StatusCode >= 200 && outcome.StatusCode < 400 {
		return outcomeHealthy
	}
	return outcomeBusinessClientError
}

func failureTripReason(target string, class outcomeClass, outcome Outcome, immediateRateLimit bool) TripReason {
	if class == outcomeUpstreamFault {
		return TripReasonConsecutiveUpstreamError
	}
	if immediateRateLimit && !strings.HasPrefix(target, WebSearchTargetPrefix) {
		return TripReasonUpstreamRateLimit
	}
	return TripReasonConsecutiveHTTP
}

func failureReasonLabel(class outcomeClass) string {
	if class == outcomeUpstreamFault {
		return "upstream_error"
	}
	return "upstream_rate_limit"
}

// Reset manually recovers a single target (including sub-buckets when rawTarget
// names a parent connector such as "connector:github") or all targets (when
// rawTarget is "" or "*") strictly within tenantID's isolated state.
func (s *Service) Reset(tenantID, rawTarget string) int {
	if s == nil {
		return 0
	}
	tk, ok := isolatedTenantKey(tenantID)
	if !ok {
		return 0
	}

	var events []logEvent
	s.mu.Lock()
	logger := s.logger
	now := s.now()
	st, exists := s.tenants[tk]
	if !exists {
		s.mu.Unlock()
		return 0
	}
	trimmed := strings.TrimSpace(rawTarget)
	cleared := 0
	if trimmed == "" || trimmed == "*" {
		for _, b := range st.buckets {
			state := bucketState(b)
			if state == stateOpen || state == stateHalfOpen || b.cooldownUntil.After(now) || b.consecutiveErrors > 0 || b.tripCount > 0 {
				cleared++
				if state == stateOpen || state == stateHalfOpen {
					events = append(events, transitionLogEvent(
						slog.LevelInfo, b.target, state, stateClosed, "manual_reset", 0, 0, b.lastStatusCode, 0,
					))
				}
			}
			resetBucket(st, b)
		}
		s.mu.Unlock()
		s.emitLogs(logger, events)
		return cleared
	}
	target := NormalizeTarget(trimmed)
	subPrefix := ""
	if isConnectorTarget(target) && connectorOperation(target) == "" {
		subPrefix = target + ":"
	}
	for key, b := range st.buckets {
		if key != target && (subPrefix == "" || !strings.HasPrefix(key, subPrefix)) {
			continue
		}
		state := bucketState(b)
		if state == stateOpen || state == stateHalfOpen {
			events = append(events, transitionLogEvent(
				slog.LevelInfo, b.target, state, stateClosed, "manual_reset", 0, 0, b.lastStatusCode, 0,
			))
		}
		resetBucket(st, b)
		cleared++
	}
	s.mu.Unlock()
	s.emitLogs(logger, events)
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
		// Rate-limit cooldowns remain visible without emitting a halt notification.
		if b.halted() || (b.tripReason != "upstream_error" && bucketState(b) == stateOpen && b.cooldownUntil.After(now)) {
			out = append(out, makeAlert(b, s.effectiveConfigLocked(st, b.target), now))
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
		state := string(stateClosed)
		haltedAt := ""
		cooldownUntil := ""
		trippedAt := ""
		reason := TripReason("")
		switch bucketState(b) {
		case stateOpen:
			if b.halted() {
				state = string(stateOpen)
				haltedAt = b.trippedAt.UTC().Format(time.RFC3339Nano)
				trippedAt = haltedAt
				reason = b.tripReason
			} else if b.cooldownUntil.After(now) {
				state = string(stateOpen)
				cooldownUntil = b.cooldownUntil.UTC().Format(time.RFC3339)
				if !b.trippedAt.IsZero() {
					trippedAt = b.trippedAt.UTC().Format(time.RFC3339)
				}
				reason = b.tripReason
			}
		case stateHalfOpen:
			state = string(stateHalfOpen)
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
			Halted:            b.halted(),
			HaltedAt:          haltedAt,
			AlertEmitted:      b.halted(),
			RetryAfterUntil:   cooldownUntil,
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
		ri, rj := stateSortRank(out[i].State), stateSortRank(out[j].State)
		if ri != rj {
			return ri < rj
		}
		return out[i].Target < out[j].Target
	})
	return out
}

func stateSortRank(state string) int {
	switch state {
	case string(stateOpen):
		return 0
	case string(stateHalfOpen):
		return 1
	default:
		return 2
	}
}

func hasEvictableTarget(st *tenantState) bool {
	for _, b := range st.buckets {
		if !b.halted() {
			return true
		}
	}
	return false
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
			if v.halted() {
				continue
			}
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
			return nil
		}
	}
	b := &bucket{target: target, state: stateClosed, epoch: st.allocateEpoch()}
	st.buckets[target] = b
	return b
}

// The halt reason is also the latch. Only Reset clears it, never elapsed time.
func (b *bucket) halted() bool {
	return b.tripReason == TripReasonExplicitDenial || b.tripReason == TripReasonTransientLimit
}

func haltedResult(target string, reason TripReason) CheckResult {
	return CheckResult{Target: target, Reason: reason,
		Halted:  true,
		Message: fmt.Sprintf("OUTBOUND_CIRCUIT_OPEN: %s requires manual resume (%s)", sanitizeLogBucket(target), reason)}
}

func bucketState(b *bucket) circuitState {
	if b == nil || b.state == "" {
		return stateClosed
	}
	return b.state
}

func applyTimeDecayLocked(b *bucket, cfg Config, now time.Time, events *[]logEvent) {
	if b.tripCount <= 0 || bucketState(b) != stateClosed || b.cooldownUntil.After(now) {
		return
	}
	if b.lastDecayAt.IsZero() {
		switch {
		case !b.cooldownUntil.IsZero() && !now.Before(b.cooldownUntil):
			b.lastDecayAt = b.cooldownUntil
		case !b.trippedAt.IsZero() && !now.Before(b.trippedAt):
			b.lastDecayAt = b.trippedAt
		default:
			b.lastDecayAt = now
		}
	}
	interval := decayIntervalFor(b.target, cfg)
	elapsed := now.Sub(b.lastDecayAt)
	if elapsed < interval {
		return
	}
	steps := int(elapsed / interval)
	prev := b.tripCount
	b.tripCount = max(0, b.tripCount-steps)
	if b.tripCount == 0 {
		b.lastDecayAt = now
		b.healthySuccesses = 0
	} else {
		b.lastDecayAt = b.lastDecayAt.Add(time.Duration(steps) * interval)
	}
	*events = append(*events, decayLogEvent(b.target, "stability_window", prev, b.tripCount))
}

func applyQuietDecayLocked(b *bucket, cfg Config, now time.Time, events *[]logEvent) {
	if b.tripCount <= 0 || b.cooldownUntil.IsZero() || !now.After(b.cooldownUntil) {
		return
	}
	interval := decayIntervalFor(b.target, cfg)
	elapsed := now.Sub(b.cooldownUntil)
	if elapsed < interval {
		return
	}
	steps := int(elapsed / interval)
	prev := b.tripCount
	b.tripCount = max(0, b.tripCount-steps)
	*events = append(*events, decayLogEvent(b.target, "stability_window", prev, b.tripCount))
}

func tripBucket(st *tenantState, b *bucket, cfg Config, reason TripReason, now time.Time, retryAfter time.Duration) time.Duration {
	cfg = normalizeConfig(cfg)
	b.state = stateOpen
	b.halfOpenProbeActive = false
	b.halfOpenProbeSince = time.Time{}
	b.healthySuccesses = 0
	b.tripCount++
	b.epoch = st.allocateEpoch()
	b.tripReason = reason
	b.trippedAt = now
	b.lastDecayAt = time.Time{}

	shift := min(b.tripCount-1, 4)
	baseSecs := min(cfg.BaseCooldownSeconds, maxAllowedCooldownSecs)
	maxSecs := min(cfg.MaxCooldownSeconds, maxAllowedCooldownSecs)
	cooldownSecs := min(int64(baseSecs)<<shift, int64(maxSecs))
	if cooldownSecs <= 0 {
		cooldownSecs = int64(maxSecs)
	}
	cooldown := time.Duration(cooldownSecs) * time.Second
	maxCooldown := time.Duration(maxSecs) * time.Second
	// Search quota probes keep honoring the provider's Retry-After on every trip.
	searchLimit := reason == TripReasonConsecutiveHTTP && strings.HasPrefix(b.target, WebSearchTargetPrefix)
	if retryAfter > cooldown || (retryAfter > 0 && (searchLimit || !isSiteTarget(b.target) || b.tripCount == 1)) {
		cooldown = min(max(retryAfter, time.Second), maxCooldown)
	}
	b.cooldownUntil = now.Add(cooldown)
	return cooldown
}

func resetBucket(st *tenantState, b *bucket) {
	b.state = stateClosed
	b.halfOpenProbeActive = false
	b.halfOpenProbeSince = time.Time{}
	b.healthySuccesses = 0
	b.lastDecayAt = time.Time{}
	b.cooldownUntil = time.Time{}
	b.trippedAt = time.Time{}
	b.tripReason = ""
	b.lastStatusCode = 0
	b.consecutiveErrors = 0
	b.tripCount = 0
	b.epoch = st.allocateEpoch()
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
	state := "cooldown"
	if b.halted() {
		state = "halted"
	}
	retryAfterUntil := b.cooldownUntil.UTC().Format(time.RFC3339)
	if b.halted() {
		retryAfterUntil = ""
	}
	return Alert{
		Target:               b.target,
		State:                state,
		Kind:                 alertKind(b.tripReason),
		Reason:               b.tripReason,
		RequestsLastMin:      reqMin,
		RequestsLastHour:     reqHour,
		LimitPerMin:          cfg.MaxRequestsPerMinute,
		LimitPerHour:         cfg.MaxRequestsPerHour,
		ConsecutiveErrors:    b.consecutiveErrors,
		LastStatusCode:       b.lastStatusCode,
		TrippedAt:            b.trippedAt.UTC().Format(time.RFC3339),
		CooldownUntil:        b.cooldownUntil.UTC().Format(time.RFC3339),
		RetryAfterUntil:      retryAfterUntil,
		CanManualReset:       true,
		ManualResumeRequired: b.halted(),
		Source:               "teamhub",
	}
}

func alertKind(reason TripReason) string {
	switch reason {
	case TripReasonExplicitDenial:
		return "explicit_denial"
	case TripReasonTransientLimit:
		return "transient_halt"
	default:
		return "rate_limit_cooldown"
	}
}

func blockedResult(target string, reason TripReason, until, now time.Time, epoch uint64) CheckResult {
	wait := max(until.Sub(now), time.Second)
	safeTarget := sanitizeLogBucket(target)
	return CheckResult{
		Allowed:       false,
		Target:        safeTarget,
		Reason:        reason,
		CooldownUntil: until,
		RetryAfter:    wait,
		Epoch:         epoch,
		Message: fmt.Sprintf(
			"OUTBOUND_CIRCUIT_OPEN: outbound calls to %s are paused until %s (%s) to protect account standing; reset manually in Auto-review & Outbound Guard settings when ready.",
			safeTarget,
			until.UTC().Format(time.RFC3339),
			reason,
		),
	}
}

func halfOpenBusyResult(target string, probeSince, now time.Time, epoch uint64) CheckResult {
	remaining := halfOpenProbeTimeout - now.Sub(probeSince)
	wait := min(max(remaining, time.Second), halfOpenBusyRetryAfter)
	until := now.Add(wait)
	safeTarget := sanitizeLogBucket(target)
	return CheckResult{
		Allowed:       false,
		Target:        safeTarget,
		Reason:        TripReasonHalfOpenProbe,
		CooldownUntil: until,
		RetryAfter:    wait,
		Epoch:         epoch,
		Message: fmt.Sprintf(
			"OUTBOUND_CIRCUIT_OPEN: recovery probe for %s is in progress; retry after %ds.",
			safeTarget,
			cooldownSeconds(wait),
		),
	}
}

func cooldownSeconds(d time.Duration) int {
	if d <= 0 {
		return 0
	}
	return max(1, int(math.Ceil(d.Seconds())))
}

func remainingCooldownSeconds(b *bucket, now time.Time) int {
	if !b.cooldownUntil.After(now) {
		return 0
	}
	return cooldownSeconds(b.cooldownUntil.Sub(now))
}

func transitionLogEvent(
	level slog.Level,
	target string,
	fromState, toState circuitState,
	reason string,
	tripCount, cooldownSecs, statusCode, consecutiveErrors int,
	extra ...slog.Attr,
) logEvent {
	attrs := []slog.Attr{
		slog.String("bucket", sanitizeLogBucket(target)),
		slog.String("from_state", string(fromState)),
		slog.String("to_state", string(toState)),
		slog.String("reason", reason),
		slog.Int("trip_count", tripCount),
		slog.Int("cooldown_seconds", cooldownSecs),
		slog.Int("status_code", statusCode),
		slog.Int("consecutive_errors", consecutiveErrors),
	}
	attrs = append(attrs, extra...)
	return logEvent{
		level: level,
		msg:   "outboundguard.state_transition",
		attrs: attrs,
	}
}

func upstreamFailureLogEvent(
	target string,
	state circuitState,
	reason string,
	statusCode, consecutiveErrors, tripCount, cooldownSecs int,
	suppressed bool,
) logEvent {
	return logEvent{
		level: slog.LevelWarn,
		msg:   "outboundguard.upstream_failure",
		attrs: []slog.Attr{
			slog.String("bucket", sanitizeLogBucket(target)),
			slog.String("state", string(state)),
			slog.String("reason", reason),
			slog.Int("status_code", statusCode),
			slog.Int("consecutive_errors", consecutiveErrors),
			slog.Int("trip_count", tripCount),
			slog.Int("cooldown_seconds", cooldownSecs),
			slog.Bool("suppressed", suppressed),
		},
	}
}

func decayLogEvent(target, reason string, previousTripCount, tripCount int) logEvent {
	return logEvent{
		level: slog.LevelInfo,
		msg:   "outboundguard.trip_count_decayed",
		attrs: []slog.Attr{
			slog.String("bucket", sanitizeLogBucket(target)),
			slog.String("state", string(stateClosed)),
			slog.String("reason", reason),
			slog.Int("previous_trip_count", previousTripCount),
			slog.Int("trip_count", tripCount),
		},
	}
}
