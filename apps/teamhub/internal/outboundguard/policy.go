package outboundguard

import (
	"strings"
	"time"
)

const (
	// ConnectorTargetPrefix identifies authenticated external connector buckets.
	ConnectorTargetPrefix = "connector:"

	// OperationRead classifies read-only connector tool executions.
	OperationRead = "read"
	// OperationSearch classifies search/query connector tool executions with stricter upstream quotas.
	OperationSearch = "search"
	// OperationWrite classifies mutating connector tool executions.
	OperationWrite = "write"

	connectorReadMaxPerMinute   = 120
	connectorReadMaxPerHour     = 3000
	connectorReadBaseCooldown   = 30
	connectorReadMaxCooldown    = 600
	connectorSearchMaxPerMinute = 30
	connectorSearchMaxPerHour   = 1200
	connectorSearchBaseCooldown = 60
	connectorSearchMaxCooldown  = 300
	connectorWriteMaxPerMinute  = 60
	connectorWriteMaxPerHour    = 600
	connectorWriteBaseCooldown  = 30
	connectorWriteMaxCooldown   = 600
	connectorBaseMaxPerMinute   = 60
	connectorBaseMaxPerHour     = 1500
	connectorBaseCooldown       = 30
	connectorMaxCooldown        = 600

	connectorDecayWindow = 5 * time.Minute
	defaultDecayWindow   = 15 * time.Minute
)

// ConnectorTarget builds the canonical bucket key for an authenticated
// connected app and operation class ("read", "search", or "write").
func ConnectorTarget(appKey, operation string) string {
	app := sanitizeKeySegment(appKey)
	if app == "" {
		return ""
	}
	op := normalizeConnectorOperation(operation)
	if op == "" {
		return ConnectorTargetPrefix + app
	}
	return ConnectorTargetPrefix + app + ":" + op
}

// DefaultConnectorConfig returns authenticated API quotas and gentle backoff
// bounds for connector buckets instead of unauthenticated anti-scrape caps.
func DefaultConnectorConfig(operation string) Config {
	switch normalizeConnectorOperation(operation) {
	case OperationRead:
		return normalizeConfig(Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      connectorReadMaxPerMinute,
			MaxRequestsPerHour:        connectorReadMaxPerHour,
			ConsecutiveErrorThreshold: defaultConsecutiveLimit,
			BaseCooldownSeconds:       connectorReadBaseCooldown,
			MaxCooldownSeconds:        connectorReadMaxCooldown,
		})
	case OperationSearch:
		return normalizeConfig(Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      connectorSearchMaxPerMinute,
			MaxRequestsPerHour:        connectorSearchMaxPerHour,
			ConsecutiveErrorThreshold: defaultConsecutiveLimit,
			BaseCooldownSeconds:       connectorSearchBaseCooldown,
			MaxCooldownSeconds:        connectorSearchMaxCooldown,
		})
	case OperationWrite:
		return normalizeConfig(Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      connectorWriteMaxPerMinute,
			MaxRequestsPerHour:        connectorWriteMaxPerHour,
			ConsecutiveErrorThreshold: defaultConsecutiveLimit,
			BaseCooldownSeconds:       connectorWriteBaseCooldown,
			MaxCooldownSeconds:        connectorWriteMaxCooldown,
		})
	default:
		return normalizeConfig(Config{
			Enabled:                   true,
			MaxRequestsPerMinute:      connectorBaseMaxPerMinute,
			MaxRequestsPerHour:        connectorBaseMaxPerHour,
			ConsecutiveErrorThreshold: defaultConsecutiveLimit,
			BaseCooldownSeconds:       connectorBaseCooldown,
			MaxCooldownSeconds:        connectorMaxCooldown,
		})
	}
}

func normalizeConnectorOperation(operation string) string {
	switch strings.ToLower(strings.TrimSpace(operation)) {
	case OperationRead:
		return OperationRead
	case OperationSearch:
		return OperationSearch
	case OperationWrite:
		return OperationWrite
	default:
		return ""
	}
}

func isConnectorTarget(target string) bool {
	return strings.HasPrefix(target, ConnectorTargetPrefix)
}

func connectorOperation(target string) string {
	if !isConnectorTarget(target) {
		return ""
	}
	rest := strings.TrimPrefix(target, ConnectorTargetPrefix)
	idx := strings.LastIndexByte(rest, ':')
	if idx < 0 {
		return ""
	}
	return normalizeConnectorOperation(rest[idx+1:])
}

func sanitizeKeySegment(raw string) string {
	trimmed := strings.ToLower(strings.TrimSpace(raw))
	if idx := strings.IndexAny(trimmed, "?# \t\r\n"); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	trimmed = strings.Trim(trimmed, ":")
	if strings.Contains(trimmed, ":") {
		trimmed = strings.SplitN(trimmed, ":", 2)[0]
	}
	return trimmed
}

func sanitizeLogBucket(target string) string {
	trimmed := strings.TrimSpace(target)
	if idx := strings.IndexAny(trimmed, "?#@\r\n\t "); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	if trimmed == "" {
		return "unknown"
	}
	return trimmed
}

func decayIntervalFor(target string, cfg Config) time.Duration {
	base := time.Duration(min(max(cfg.BaseCooldownSeconds, 1), maxAllowedCooldownSecs)) * time.Second
	if isConnectorTarget(target) {
		return max(connectorDecayWindow, base)
	}
	return max(defaultDecayWindow, base)
}
