package agentconnectedapps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

var writeActionTokens = map[string]bool{
	"ADD":       true,
	"APPEND":    true,
	"ARCHIVE":   true,
	"ASSIGN":    true,
	"BROADCAST": true,
	"CANCEL":    true,
	"CHARGE":    true,
	"CLOSE":     true,
	"COMMIT":    true,
	"COPY":      true,
	"CREATE":    true,
	"DELETE":    true,
	"DESTROY":   true,
	"DISPATCH":  true,
	"EDIT":      true,
	"EXECUTE":   true,
	"FORK":      true,
	"FORWARD":   true,
	"GRANT":     true,
	"INSERT":    true,
	"INVITE":    true,
	"MERGE":     true,
	"MODIFY":    true,
	"MOVE":      true,
	"PATCH":     true,
	"PAY":       true,
	"POST":      true,
	"PUBLISH":   true,
	"PURCHASE":  true,
	"PURGE":     true,
	"PUSH":      true,
	"PUT":       true,
	"REMOVE":    true,
	"REOPEN":    true,
	"REPLY":     true,
	"REVOKE":    true,
	"RUN":       true,
	"SEND":      true,
	"SET":       true,
	"SHARE":     true,
	"SUBMIT":    true,
	"SYNC":      true,
	"TRASH":     true,
	"TRIGGER":   true,
	"TWEET":     true,
	"UNASSIGN":  true,
	"UPDATE":    true,
	"UPLOAD":    true,
	"WRITE":     true,
}

var readLeadTokens = map[string]bool{
	"CHECK":    true,
	"COMPARE":  true,
	"COUNT":    true,
	"DESCRIBE": true,
	"DIFF":     true,
	"DOWNLOAD": true,
	"EXPORT":   true,
	"FETCH":    true,
	"GET":      true,
	"INSPECT":  true,
	"LIST":     true,
	"READ":     true,
	"RETRIEVE": true,
	"SHOW":     true,
	"TEST":     true,
	"VALIDATE": true,
	"VIEW":     true,
	"WHO":      true,
}

type structuredHTTPStatus interface {
	StatusCode() int
}

type structuredRetryAfter interface {
	RetryAfterDuration() time.Duration
}

type structuredRateLimitSignal interface {
	IsRateLimited() bool
}

// connectorGuardTarget derives the operation-scoped outboundguard bucket
// ("connector:<app>:read|search|write") before fetching tool metadata so open
// circuits fail fast before checkConnectionActive.
func connectorGuardTarget(appKey, toolSlug string, arguments map[string]any) string {
	return outboundguard.ConnectorTarget(appKey, classifyConnectorOperation(toolSlug, arguments))
}

// connectorGuardTargetForTier refines the outboundguard bucket using the
// authoritative toolTier computed by classifyTool.
func connectorGuardTargetForTier(appKey, toolSlug string, tier toolTier) string {
	op := outboundguard.OperationWrite
	if tier == tierReadOnly {
		if isSearchToolSlug(toolSlug) {
			op = outboundguard.OperationSearch
		} else {
			op = outboundguard.OperationRead
		}
	}
	return outboundguard.ConnectorTarget(appKey, op)
}

func classifyConnectorOperation(toolSlug string, arguments map[string]any) string {
	slug := strings.ToUpper(strings.TrimSpace(toolSlug))
	switch {
	case slug == "":
		return outboundguard.OperationWrite
	case strictConfirmTools[slug], workspaceWriteTools[slug], directWriteTools[slug]:
		return outboundguard.OperationWrite
	case slug == githubGraphQLTool:
		if onlyQueries(arguments["query"]) {
			return outboundguard.OperationRead
		}
		return outboundguard.OperationWrite
	case slug == linearGraphQLTool:
		if onlyQueries(arguments["query_or_mutation"]) {
			return outboundguard.OperationRead
		}
		return outboundguard.OperationWrite
	case readTools[slug]:
		if isSearchToolSlug(slug) {
			return outboundguard.OperationSearch
		}
		return outboundguard.OperationRead
	}
	tokens := slugActionTokens(slug)
	if len(tokens) == 0 {
		return outboundguard.OperationWrite
	}
	for _, token := range tokens {
		if writeActionTokens[token] {
			return outboundguard.OperationWrite
		}
	}
	if hasSearchToken(tokens) {
		return outboundguard.OperationSearch
	}
	if readLeadTokens[tokens[0]] {
		return outboundguard.OperationRead
	}
	return outboundguard.OperationWrite
}

func isSearchToolSlug(toolSlug string) bool {
	return hasSearchToken(slugActionTokens(toolSlug))
}

func hasSearchToken(tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	if tokens[0] == "FIND" || tokens[0] == "QUERY" {
		return true
	}
	for _, token := range tokens {
		if token == "SEARCH" {
			return true
		}
	}
	return false
}

func slugActionTokens(toolSlug string) []string {
	slug := strings.ToUpper(strings.TrimSpace(toolSlug))
	if slug == "" {
		return nil
	}
	idx := strings.IndexByte(slug, '_')
	if idx < 0 || idx+1 >= len(slug) {
		return nil
	}
	raw := strings.Split(slug[idx+1:], "_")
	tokens := make([]string, 0, len(raw))
	for _, token := range raw {
		if token != "" {
			tokens = append(tokens, token)
		}
	}
	return tokens
}

func outboundCircuitOpenError(check outboundguard.CheckResult) *Error {
	retryAfter := check.RetryAfter
	if retryAfter <= 0 {
		retryAfter = time.Second
	}
	maxCooldown := time.Duration(outboundguard.MaxAllowedCooldownSeconds) * time.Second
	if retryAfter > maxCooldown {
		retryAfter = maxCooldown
	}
	retrySecs := max(1, int(math.Ceil(retryAfter.Seconds())))
	reason := string(check.Reason)
	if reason == "" {
		reason = "circuit_open"
	}
	target := outboundguard.NormalizeTarget(check.Target)
	if target == "" {
		target = "connector"
	}
	msg := fmt.Sprintf("Outbound calls to %s are temporarily paused by the circuit breaker (%s); retry after %ds", target, reason, retrySecs)
	return &Error{
		Code:       "outbound_circuit_open",
		Message:    msg,
		Retryable:  true,
		RetryAfter: retryAfter,
		Issues: []Issue{{
			Path:    "outbound_guard",
			Code:    "outbound_circuit_open",
			Message: msg,
		}},
	}
}

func (s *Service) recordConnectorOutboundStatus(
	tenantID, target string,
	check outboundguard.CheckResult,
	execution composio.ToolExecution,
	err error,
) {
	if s == nil || s.outboundGuard == nil || target == "" {
		return
	}
	if err == nil {
		if !execution.Successful {
			if structured, ok := parseStructuredExecutionError(execution.Error, check.Epoch); ok {
				s.outboundGuard.Record(tenantID, target, structured)
				return
			}
		}
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode: http.StatusOK,
			Epoch:      check.Epoch,
			HasEpoch:   true,
		})
		return
	}
	if errors.Is(err, context.Canceled) {
		if check.HalfOpenProbe {
			s.outboundGuard.ReleaseProbe(tenantID, target, check.Epoch)
		}
		return
	}
	var rateErr *composio.RateLimitError
	if errors.As(err, &rateErr) {
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode:  http.StatusTooManyRequests,
			RetryAfter:  rateErr.RetryAfter,
			RateLimited: true,
			Epoch:       check.Epoch,
			HasEpoch:    true,
		})
		return
	}
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, directgoogle.ErrRPCTimeout) || errors.As(err, &netErr) {
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode:   http.StatusGatewayTimeout,
			NetworkError: true,
			Epoch:        check.Epoch,
			HasEpoch:     true,
		})
		return
	}
	if status, ok := composio.ErrorStatus(err); ok {
		retryAfter, rateLimited := structuredRateLimitDetails(err)
		if status == http.StatusTooManyRequests {
			rateLimited = true
		}
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode:  status,
			RetryAfter:  retryAfter,
			RateLimited: rateLimited,
			Epoch:       check.Epoch,
			HasEpoch:    true,
		})
		return
	}
	var statusCarrier structuredHTTPStatus
	if errors.As(err, &statusCarrier) {
		status := statusCarrier.StatusCode()
		retryAfter, rateLimited := structuredRateLimitDetails(err)
		if status == http.StatusTooManyRequests {
			rateLimited = true
		}
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode:  status,
			RetryAfter:  retryAfter,
			RateLimited: rateLimited,
			Epoch:       check.Epoch,
			HasEpoch:    true,
		})
		return
	}
	if errors.Is(err, directgoogle.ErrBridgeUnavailable) || errors.Is(err, directgoogle.ErrHostOffline) {
		s.outboundGuard.Record(tenantID, target, outboundguard.Outcome{
			StatusCode: http.StatusServiceUnavailable,
			Epoch:      check.Epoch,
			HasEpoch:   true,
		})
		return
	}
	// Pre-dispatch local/native rejections or unclassified non-HTTP errors must
	// not leave a half-open probe wedged or falsely trip the breaker.
	if check.HalfOpenProbe {
		s.outboundGuard.ReleaseProbe(tenantID, target, check.Epoch)
	}
}

func structuredRateLimitDetails(err error) (time.Duration, bool) {
	var retryAfter time.Duration
	var rateLimited bool
	var retryCarrier structuredRetryAfter
	if errors.As(err, &retryCarrier) {
		retryAfter = retryCarrier.RetryAfterDuration()
		if retryAfter > 0 {
			rateLimited = true
		}
	}
	var limitCarrier structuredRateLimitSignal
	if errors.As(err, &limitCarrier) && limitCarrier.IsRateLimited() {
		rateLimited = true
	}
	return retryAfter, rateLimited
}

// parseStructuredExecutionError inspects structured JSON fields (numeric HTTP
// status, retry_after, and rate-limit response headers) in a failed tool
// execution envelope without matching natural-language prose.
func parseStructuredExecutionError(raw json.RawMessage, epoch uint64) (outboundguard.Outcome, bool) {
	if len(raw) == 0 {
		return outboundguard.Outcome{}, false
	}
	var payload map[string]any
	if err := json.Unmarshal(raw, &payload); err != nil || len(payload) == 0 {
		return outboundguard.Outcome{}, false
	}
	status := extractStructuredInt(payload, "status", "status_code", "http_status")
	retrySecs := extractStructuredInt(payload, "retry_after", "retry_after_seconds")
	rateLimited := status == http.StatusTooManyRequests
	if headers, ok := payload["headers"].(map[string]any); ok {
		for k, v := range headers {
			switch strings.ToLower(strings.TrimSpace(k)) {
			case "x-ratelimit-remaining":
				if strings.TrimSpace(fmt.Sprint(v)) == "0" {
					rateLimited = true
				}
			case "retry-after":
				if secs, err := strconv.Atoi(strings.TrimSpace(fmt.Sprint(v))); err == nil && secs > 0 {
					retrySecs = secs
					rateLimited = true
				}
			}
		}
	}
	if status == 0 && !rateLimited {
		return outboundguard.Outcome{}, false
	}
	var retryAfter time.Duration
	if retrySecs > 0 {
		retryAfter = time.Duration(min(retrySecs, outboundguard.MaxAllowedCooldownSeconds)) * time.Second
	}
	return outboundguard.Outcome{
		StatusCode:  status,
		RetryAfter:  retryAfter,
		RateLimited: rateLimited,
		Epoch:       epoch,
		HasEpoch:    true,
	}, true
}

func extractStructuredInt(m map[string]any, keys ...string) int {
	for _, key := range keys {
		raw, exists := m[key]
		if !exists || raw == nil {
			continue
		}
		switch typed := raw.(type) {
		case float64:
			if math.Trunc(typed) == typed && typed > 0 && typed <= float64(outboundguard.MaxAllowedCooldownSeconds) {
				return int(typed)
			}
		case int:
			if typed > 0 {
				return typed
			}
		case string:
			if parsed, err := strconv.Atoi(strings.TrimSpace(typed)); err == nil && parsed > 0 {
				return parsed
			}
		}
	}
	return 0
}
