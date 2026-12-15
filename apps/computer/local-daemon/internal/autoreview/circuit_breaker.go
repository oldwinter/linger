package autoreview

import (
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	maxTrackedBreakerTargets  = 256
	maxAllowedCooldownSeconds = 86400
	breakerMinuteWindow       = time.Minute
	breakerHourWindow         = time.Hour
)

type targetBucket struct {
	Target            string            `json:"target"`
	Timestamps        []time.Time       `json:"timestamps,omitempty"`
	ConsecutiveErrors int               `json:"consecutive_errors"`
	LastStatusCode    int               `json:"last_status_code,omitempty"`
	TripCount         int               `json:"trip_count"`
	TripReason        BreakerTripReason `json:"trip_reason,omitempty"`
	TrippedAt         time.Time         `json:"tripped_at,omitempty"`
	CooldownUntil     time.Time         `json:"cooldown_until,omitempty"`
	LastRequestAt     time.Time         `json:"last_request_at,omitempty"`
}

// CircuitBreakerSnapshot is the persisted JSON shape for OutboundCircuitBreaker.
type CircuitBreakerSnapshot struct {
	Targets map[string]*targetBucket `json:"targets,omitempty"`
}

// CircuitCheckResult reports whether an outbound request to target is allowed.
type CircuitCheckResult struct {
	Allowed       bool
	Target        string
	Reason        BreakerTripReason
	CooldownUntil time.Time
	Alert         *BreakerAlert
	Message       string
}

// OutboundCircuitBreaker enforces per-domain and per-service hard rate-limit
// windows (requests/minute and requests/hour) plus consecutive 429/403
// exponential-backoff tripping so automated agents cannot get user accounts banned.
type OutboundCircuitBreaker struct {
	mu      sync.Mutex
	cfg     CircuitBreakerConfig
	now     func() time.Time
	targets map[string]*targetBucket
}

// NewOutboundCircuitBreaker creates a breaker initialized with conservative defaults.
func NewOutboundCircuitBreaker(cfg CircuitBreakerConfig, nowFn func() time.Time) *OutboundCircuitBreaker {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &OutboundCircuitBreaker{
		cfg:     normalizeCircuitBreakerConfig(cfg),
		now:     nowFn,
		targets: map[string]*targetBucket{},
	}
}

func normalizeCircuitBreakerConfig(cfg CircuitBreakerConfig) CircuitBreakerConfig {
	def := DefaultCircuitBreakerConfig()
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
	if cfg.BaseCooldownSeconds > maxAllowedCooldownSeconds {
		cfg.BaseCooldownSeconds = maxAllowedCooldownSeconds
	}
	if cfg.MaxCooldownSeconds < cfg.BaseCooldownSeconds {
		cfg.MaxCooldownSeconds = max(def.MaxCooldownSeconds, cfg.BaseCooldownSeconds)
	}
	if cfg.MaxCooldownSeconds > maxAllowedCooldownSeconds {
		cfg.MaxCooldownSeconds = maxAllowedCooldownSeconds
	}
	return cfg
}

// Config returns the active CircuitBreakerConfig.
func (b *OutboundCircuitBreaker) Config() CircuitBreakerConfig {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.cfg
}

// UpdateConfig replaces the active CircuitBreakerConfig.
func (b *OutboundCircuitBreaker) UpdateConfig(cfg CircuitBreakerConfig) {
	b.mu.Lock()
	b.cfg = normalizeCircuitBreakerConfig(cfg)
	b.mu.Unlock()
}

// CheckAndConsume verifies whether target is within its per-minute and per-hour
// budgets and not in an open cooldown. When consume is true and the request is
// permitted, it records the timestamp against both sliding windows.
func (b *OutboundCircuitBreaker) CheckAndConsume(rawTarget string, consume bool) CircuitCheckResult {
	target := NormalizeDomain(rawTarget)
	if target == "" || isLoopbackTarget(target) {
		return CircuitCheckResult{Allowed: true, Target: target}
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	if !b.cfg.Enabled {
		return CircuitCheckResult{Allowed: true, Target: target}
	}

	now := b.now()
	bucket := b.ensureBucketLocked(target)
	pruneBucketTimestamps(bucket, now)

	if bucket.CooldownUntil.After(now) {
		alert := b.alertFromBucketLocked(bucket, now)
		return CircuitCheckResult{
			Allowed:       false,
			Target:        target,
			Reason:        bucket.TripReason,
			CooldownUntil: bucket.CooldownUntil,
			Alert:         &alert,
			Message:       formatBreakerBlockMessage(target, bucket.TripReason, bucket.CooldownUntil),
		}
	}

	reqMin, reqHour := countWindowRequests(bucket.Timestamps, now)
	if reqMin >= b.cfg.MaxRequestsPerMinute {
		b.tripLocked(bucket, TripReasonMinuteQuota, now, 0)
		alert := b.alertFromBucketLocked(bucket, now)
		return CircuitCheckResult{
			Allowed:       false,
			Target:        target,
			Reason:        TripReasonMinuteQuota,
			CooldownUntil: bucket.CooldownUntil,
			Alert:         &alert,
			Message:       formatBreakerBlockMessage(target, TripReasonMinuteQuota, bucket.CooldownUntil),
		}
	}
	if reqHour >= b.cfg.MaxRequestsPerHour {
		b.tripLocked(bucket, TripReasonHourQuota, now, 0)
		alert := b.alertFromBucketLocked(bucket, now)
		return CircuitCheckResult{
			Allowed:       false,
			Target:        target,
			Reason:        TripReasonHourQuota,
			CooldownUntil: bucket.CooldownUntil,
			Alert:         &alert,
			Message:       formatBreakerBlockMessage(target, TripReasonHourQuota, bucket.CooldownUntil),
		}
	}

	if consume {
		bucket.Timestamps = append(bucket.Timestamps, now)
		bucket.LastRequestAt = now
	}
	return CircuitCheckResult{Allowed: true, Target: target}
}

// RecordOutcome updates consecutive 429/403 error tracking for target. A 2xx/3xx
// response clears the consecutive error counter; 429 or 403 increments it and
// trips the breaker with exponential backoff once ConsecutiveErrorThreshold is met
// (or immediately when retryAfter > 0 on HTTP 429).
func (b *OutboundCircuitBreaker) RecordOutcome(rawTarget string, statusCode int, retryAfter time.Duration) *BreakerAlert {
	target := NormalizeDomain(rawTarget)
	if target == "" || isLoopbackTarget(target) {
		return nil
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	if !b.cfg.Enabled {
		return nil
	}

	now := b.now()
	bucket := b.ensureBucketLocked(target)
	pruneBucketTimestamps(bucket, now)
	bucket.LastStatusCode = statusCode
	bucket.LastRequestAt = now

	if statusCode == 429 || statusCode == 403 {
		bucket.ConsecutiveErrors++
		if bucket.ConsecutiveErrors >= b.cfg.ConsecutiveErrorThreshold || (statusCode == 429 && retryAfter > 0) {
			reason := TripReasonConsecutiveHTTP
			if statusCode == 429 && retryAfter > 0 && bucket.ConsecutiveErrors < b.cfg.ConsecutiveErrorThreshold {
				reason = TripReasonUpstreamRateLimit
			}
			b.tripLocked(bucket, reason, now, retryAfter)
			alert := b.alertFromBucketLocked(bucket, now)
			return &alert
		}
		return nil
	}

	if statusCode >= 200 && statusCode < 400 {
		bucket.ConsecutiveErrors = 0
	}
	return nil
}

// ResetTarget manually clears a tripped breaker for a single domain/service
// (or all targets when rawTarget is empty or "*"). Returns the count cleared.
func (b *OutboundCircuitBreaker) ResetTarget(rawTarget string) int {
	b.mu.Lock()
	defer b.mu.Unlock()

	trimmed := strings.TrimSpace(rawTarget)
	if trimmed == "" || trimmed == "*" {
		cleared := 0
		for _, bucket := range b.targets {
			if bucket.CooldownUntil.After(b.now()) || bucket.ConsecutiveErrors > 0 || bucket.TripCount > 0 {
				cleared++
			}
			bucket.CooldownUntil = time.Time{}
			bucket.TrippedAt = time.Time{}
			bucket.TripReason = ""
			bucket.ConsecutiveErrors = 0
			bucket.TripCount = 0
			bucket.Timestamps = nil
		}
		return cleared
	}

	target := NormalizeDomain(trimmed)
	bucket, ok := b.targets[target]
	if !ok {
		return 0
	}
	bucket.CooldownUntil = time.Time{}
	bucket.TrippedAt = time.Time{}
	bucket.TripReason = ""
	bucket.ConsecutiveErrors = 0
	bucket.TripCount = 0
	bucket.Timestamps = nil
	return 1
}

// ActiveAlerts returns every target whose circuit breaker is currently open.
func (b *OutboundCircuitBreaker) ActiveAlerts() []BreakerAlert {
	b.mu.Lock()
	defer b.mu.Unlock()

	now := b.now()
	alerts := make([]BreakerAlert, 0)
	for _, bucket := range b.targets {
		pruneBucketTimestamps(bucket, now)
		if bucket.CooldownUntil.After(now) {
			alerts = append(alerts, b.alertFromBucketLocked(bucket, now))
		}
	}
	sort.Slice(alerts, func(i, j int) bool {
		return alerts[i].Target < alerts[j].Target
	})
	return alerts
}

// TargetStates returns live metrics for all tracked external domains/services.
func (b *OutboundCircuitBreaker) TargetStates() []BreakerTargetState {
	b.mu.Lock()
	defer b.mu.Unlock()

	now := b.now()
	states := make([]BreakerTargetState, 0, len(b.targets))
	for _, bucket := range b.targets {
		pruneBucketTimestamps(bucket, now)
		reqMin, reqHour := countWindowRequests(bucket.Timestamps, now)
		state := "closed"
		cooldownUntil := ""
		trippedAt := ""
		reason := BreakerTripReason("")
		if bucket.CooldownUntil.After(now) {
			state = "open"
			cooldownUntil = bucket.CooldownUntil.UTC().Format(time.RFC3339)
			if !bucket.TrippedAt.IsZero() {
				trippedAt = bucket.TrippedAt.UTC().Format(time.RFC3339)
			}
			reason = bucket.TripReason
		}
		lastReq := ""
		if !bucket.LastRequestAt.IsZero() {
			lastReq = bucket.LastRequestAt.UTC().Format(time.RFC3339)
		}
		states = append(states, BreakerTargetState{
			Target:            bucket.Target,
			State:             state,
			RequestsLastMin:   reqMin,
			RequestsLastHour:  reqHour,
			ConsecutiveErrors: bucket.ConsecutiveErrors,
			LastStatusCode:    bucket.LastStatusCode,
			TripCount:         bucket.TripCount,
			TripReason:        reason,
			TrippedAt:         trippedAt,
			CooldownUntil:     cooldownUntil,
			LastRequestAt:     lastReq,
		})
	}
	sort.Slice(states, func(i, j int) bool {
		if states[i].State != states[j].State {
			return states[i].State == "open"
		}
		return states[i].Target < states[j].Target
	})
	return states
}

// ExportSnapshot returns a deep copy suitable for atomic persistence.
func (b *OutboundCircuitBreaker) ExportSnapshot() CircuitBreakerSnapshot {
	b.mu.Lock()
	defer b.mu.Unlock()

	now := b.now()
	snap := CircuitBreakerSnapshot{
		Targets: make(map[string]*targetBucket, len(b.targets)),
	}
	for k, v := range b.targets {
		pruneBucketTimestamps(v, now)
		if len(v.Timestamps) == 0 && !v.CooldownUntil.After(now) && v.ConsecutiveErrors == 0 {
			continue
		}
		cp := *v
		cp.Timestamps = slices.Clone(v.Timestamps)
		snap.Targets[k] = &cp
	}
	return snap
}

// ImportSnapshot restores persisted rate-limit windows and open cooldowns.
func (b *OutboundCircuitBreaker) ImportSnapshot(snap CircuitBreakerSnapshot) {
	b.mu.Lock()
	defer b.mu.Unlock()

	now := b.now()
	b.targets = map[string]*targetBucket{}
	for rawKey, bucket := range snap.Targets {
		if bucket == nil {
			continue
		}
		target := NormalizeDomain(rawKey)
		if target == "" {
			target = NormalizeDomain(bucket.Target)
		}
		if target == "" {
			continue
		}
		cp := *bucket
		cp.Target = target
		cp.Timestamps = slices.Clone(bucket.Timestamps)
		pruneBucketTimestamps(&cp, now)
		if _, exists := b.targets[target]; !exists && len(b.targets) >= maxTrackedBreakerTargets {
			b.evictOneLocked()
		}
		b.targets[target] = &cp
	}
}

func (b *OutboundCircuitBreaker) ensureBucketLocked(target string) *targetBucket {
	if bucket, ok := b.targets[target]; ok {
		return bucket
	}
	for len(b.targets) >= maxTrackedBreakerTargets {
		if !b.evictOneLocked() {
			break
		}
	}
	bucket := &targetBucket{Target: target}
	b.targets[target] = bucket
	return bucket
}

func (b *OutboundCircuitBreaker) evictOneLocked() bool {
	now := b.now()
	var evictIdleKey string
	var evictIdleAt time.Time
	var evictOpenKey string
	var evictOpenUntil time.Time
	var evictOpenReqAt time.Time
	for k, v := range b.targets {
		if !v.CooldownUntil.After(now) {
			if evictIdleKey == "" || v.LastRequestAt.Before(evictIdleAt) || (v.LastRequestAt.Equal(evictIdleAt) && k < evictIdleKey) {
				evictIdleKey = k
				evictIdleAt = v.LastRequestAt
			}
			continue
		}
		if evictOpenKey == "" ||
			v.CooldownUntil.Before(evictOpenUntil) ||
			(v.CooldownUntil.Equal(evictOpenUntil) && v.LastRequestAt.Before(evictOpenReqAt)) ||
			(v.CooldownUntil.Equal(evictOpenUntil) && v.LastRequestAt.Equal(evictOpenReqAt) && k < evictOpenKey) {
			evictOpenKey = k
			evictOpenUntil = v.CooldownUntil
			evictOpenReqAt = v.LastRequestAt
		}
	}
	if evictIdleKey != "" {
		delete(b.targets, evictIdleKey)
		return true
	}
	if evictOpenKey != "" {
		delete(b.targets, evictOpenKey)
		return true
	}
	return false
}

func (b *OutboundCircuitBreaker) tripLocked(bucket *targetBucket, reason BreakerTripReason, now time.Time, retryAfter time.Duration) {
	cfg := normalizeCircuitBreakerConfig(b.cfg)
	bucket.TripCount++
	bucket.TripReason = reason
	bucket.TrippedAt = now

	shift := min(bucket.TripCount-1, 4)
	baseSecs := min(cfg.BaseCooldownSeconds, maxAllowedCooldownSeconds)
	maxSecs := min(cfg.MaxCooldownSeconds, maxAllowedCooldownSeconds)
	cooldownSecs := min(int64(baseSecs)<<shift, int64(maxSecs))
	if cooldownSecs <= 0 {
		cooldownSecs = int64(maxSecs)
	}
	cooldown := time.Duration(cooldownSecs) * time.Second
	maxCooldown := time.Duration(maxSecs) * time.Second
	if retryAfter > cooldown {
		cooldown = min(retryAfter, maxCooldown)
	}
	bucket.CooldownUntil = now.Add(cooldown)
}

func (b *OutboundCircuitBreaker) alertFromBucketLocked(bucket *targetBucket, now time.Time) BreakerAlert {
	reqMin, reqHour := countWindowRequests(bucket.Timestamps, now)
	return BreakerAlert{
		Target:            bucket.Target,
		Reason:            bucket.TripReason,
		RequestsLastMin:   reqMin,
		RequestsLastHour:  reqHour,
		LimitPerMin:       b.cfg.MaxRequestsPerMinute,
		LimitPerHour:      b.cfg.MaxRequestsPerHour,
		ConsecutiveErrors: bucket.ConsecutiveErrors,
		LastStatusCode:    bucket.LastStatusCode,
		TrippedAt:         bucket.TrippedAt.UTC().Format(time.RFC3339),
		CooldownUntil:     bucket.CooldownUntil.UTC().Format(time.RFC3339),
		CanManualReset:    true,
	}
}

func pruneBucketTimestamps(bucket *targetBucket, now time.Time) {
	cutoff := now.Add(-breakerHourWindow)
	bucket.Timestamps = slices.DeleteFunc(bucket.Timestamps, func(ts time.Time) bool {
		return ts.Before(cutoff)
	})
}

func countWindowRequests(timestamps []time.Time, now time.Time) (lastMin, lastHour int) {
	minCutoff := now.Add(-breakerMinuteWindow)
	hourCutoff := now.Add(-breakerHourWindow)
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

func isLoopbackTarget(target string) bool {
	return target == "localhost" || target == "127.0.0.1" || target == "::1" || strings.HasSuffix(target, ".localhost")
}

func formatBreakerBlockMessage(target string, reason BreakerTripReason, cooldownUntil time.Time) string {
	return fmt.Sprintf(
		"OUTBOUND_CIRCUIT_OPEN: outbound requests to %s are paused until %s (%s) to protect account standing; reset manually in Auto-review & Outbound Guard settings when ready.",
		target,
		cooldownUntil.UTC().Format(time.RFC3339),
		reason,
	)
}
