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
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
)

var compoundWriteVerbs = map[string]bool{
	"ADD":      true,
	"APPEND":   true,
	"ARCHIVE":  true,
	"ASSIGN":   true,
	"CLOSE":    true,
	"COMMIT":   true,
	"COPY":     true,
	"CREATE":   true,
	"DISPATCH": true,
	"EDIT":     true,
	"EXECUTE":  true,
	"FORK":     true,
	"INSERT":   true,
	"MODIFY":   true,
	"MOVE":     true,
	"PATCH":    true,
	"PUSH":     true,
	"PUT":      true,
	"REOPEN":   true,
	"RUN":      true,
	"SET":      true,
	"SUBMIT":   true,
	"SYNC":     true,
	"TRIGGER":  true,
	"UNASSIGN": true,
	"UPDATE":   true,
	"UPSERT":   true,
	"WRITE":    true,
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
	HTTPStatusCode() int
}

type legacyStructuredHTTPStatus interface {
	StatusCode() int
}

type structuredRetryAfter interface {
	RetryAfterDuration() time.Duration
}

type structuredRateLimitSignal interface {
	IsRateLimited() bool
}

// Compile-time assertions verifying real upstream error types satisfy our
// structured outbound-guard classification interfaces.
var (
	_ structuredHTTPStatus      = (*directgoogle.RPCError)(nil)
	_ structuredRetryAfter      = (*directgoogle.RPCError)(nil)
	_ structuredRateLimitSignal = (*directgoogle.RPCError)(nil)
	_ structuredHTTPStatus      = (*composio.RateLimitError)(nil)
	_ structuredRetryAfter      = (*composio.RateLimitError)(nil)
	_ structuredRateLimitSignal = (*composio.RateLimitError)(nil)
)

// connectorGuardTarget derives the operation-scoped outboundguard bucket
// ("connector:<app>:read|search|write") before fetching tool metadata so open
// circuits fail fast before checkConnectionActive.
func connectorGuardTarget(appKey, toolSlug string, arguments map[string]any) string {
	return connectorGuardTargetWithToolkit(appKey, appKey, toolSlug, arguments)
}

func connectorGuardTargetWithToolkit(appKey, toolkitSlug, toolSlug string, arguments map[string]any) string {
	return outboundguard.ConnectorTarget(appKey, classifyConnectorOperationForToolkit(toolkitSlug, nil, toolSlug, arguments))
}

// connectorGuardTargetPreCheck resolves the pre-flight outboundguard bucket
// before checkConnectionActive, consulting the in-memory pinned-tool cache
// (for authoritative ReadOnlyHint / DestructiveHint / classifyTool parity) and
// native toolkit classifiers without incurring extra network round trips.
func (s *Service) connectorGuardTargetPreCheck(
	connection externalsource.AgentToolConnection,
	selection NativeToolkitSelection,
	toolSlug, toolVersion string,
	arguments map[string]any,
) string {
	toolkitSlug := connection.ToolkitSlug
	if toolkitSlug == "" {
		toolkitSlug = connection.AppKey
	}
	if s != nil && toolSlug != "" && toolVersion != "" {
		key := toolSlug + "@" + toolVersion
		if cached, ok := s.pinnedTools.Load(key); ok {
			entry := cached.(fetchedTool)
			if time.Since(entry.fetched) < pinnedToolTTL &&
				entry.tool.Slug == toolSlug &&
				(toolkitSlug == "" || entry.tool.Toolkit.Slug == toolkitSlug) {
				tier := classifyTool(entry.tool, arguments)
				if selection != nil {
					if nativeTier := selection.ClassifyTool(entry.tool.Slug, arguments); nativeTier < tier {
						tier = nativeTier
					}
				}
				return connectorGuardTargetForTier(connection.AppKey, toolkitSlug, toolSlug, tier)
			}
		}
	}
	return outboundguard.ConnectorTarget(
		connection.AppKey,
		classifyConnectorOperationForToolkit(toolkitSlug, selection, toolSlug, arguments),
	)
}

// connectorGuardTargetForTier refines the outboundguard bucket using the
// authoritative toolTier computed by classifyTool.
func connectorGuardTargetForTier(appKey, toolkitSlug, toolSlug string, tier toolTier) string {
	op := outboundguard.OperationWrite
	if tier == tierReadOnly {
		if isSearchToolSlug(toolkitSlug, toolSlug) {
			op = outboundguard.OperationSearch
		} else {
			op = outboundguard.OperationRead
		}
	}
	return outboundguard.ConnectorTarget(appKey, op)
}

func classifyConnectorOperationForToolkit(
	toolkitSlug string,
	selection NativeToolkitSelection,
	toolSlug string,
	arguments map[string]any,
) string {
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
	case slug == githubCommitMultipleFilesTool,
		slug == githubDeleteReferenceTool,
		slug == githubDeleteBranchTool,
		slug == githubCreateReferenceTool,
		slug == githubCreateOrUpdateFileTool,
		slug == githubCreateTreeTool,
		slug == githubSyncForkBranchTool,
		slug == googleCalendarBatchTool:
		return outboundguard.OperationWrite
	case readTools[slug]:
		if isSearchToolSlug(toolkitSlug, slug) {
			return outboundguard.OperationSearch
		}
		return outboundguard.OperationRead
	}

	stub := composio.Tool{Slug: slug}
	stub.Toolkit.Slug = toolkitSlug
	if hasDestructiveVerb(stub) {
		return outboundguard.OperationWrite
	}
	if selection != nil {
		if selection.ClassifyTool(slug, arguments) == tierReadOnly {
			if isSearchToolSlug(toolkitSlug, slug) {
				return outboundguard.OperationSearch
			}
			return outboundguard.OperationRead
		}
		return outboundguard.OperationWrite
	}

	tokens := actionTokens(stub)
	if len(tokens) == 0 {
		return outboundguard.OperationWrite
	}
	if hasCompoundWriteAction(tokens) {
		return outboundguard.OperationWrite
	}
	if isSearchTokens(tokens) {
		return outboundguard.OperationSearch
	}
	if readLeadTokens[tokens[0]] {
		return outboundguard.OperationRead
	}
	return outboundguard.OperationWrite
}

func hasCompoundWriteAction(tokens []string) bool {
	for i := 0; i+1 < len(tokens); i++ {
		if tokens[i] != "OR" && tokens[i] != "AND" {
			continue
		}
		next := tokens[i+1]
		if compoundWriteVerbs[next] || destructiveActionVerbs[next] {
			return true
		}
	}
	return false
}

func isSearchToolSlug(toolkitSlug, toolSlug string) bool {
	stub := composio.Tool{Slug: strings.ToUpper(strings.TrimSpace(toolSlug))}
	stub.Toolkit.Slug = toolkitSlug
	return isSearchTokens(actionTokens(stub))
}

func isSearchTokens(tokens []string) bool {
	if len(tokens) == 0 {
		return false
	}
	if tokens[0] == "SEARCH" || tokens[0] == "FIND" || tokens[0] == "QUERY" {
		return true
	}
	if readLeadTokens[tokens[0]] {
		for _, token := range tokens[1:] {
			if token == "SEARCH" {
				return true
			}
		}
	}
	return false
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

// recordConnectorPreFlightFailure records genuine upstream pressure or outage
// signals (429, rate-limited 403, 5xx, timeout/network, offline bridge) from
// pre-flight probes such as checkConnectionActive or pinnedTool. It returns
// true when an outcome was recorded against the breaker, or false when the
// caller should simply release any half-open probe on exit.
func (s *Service) recordConnectorPreFlightFailure(
	tenantID, target string,
	check outboundguard.CheckResult,
	err error,
) bool {
	if s == nil || s.outboundGuard == nil || target == "" || err == nil {
		return false
	}
	if errors.Is(err, context.Canceled) {
		return false
	}
	outcome, ok := classifyConnectorFailureOutcome(err, check.Epoch)
	if !ok {
		return false
	}
	if !outcome.RateLimited && !outcome.NetworkError && outcome.StatusCode != http.StatusTooManyRequests &&
		outcome.StatusCode < http.StatusInternalServerError {
		return false
	}
	s.outboundGuard.Record(tenantID, target, outcome)
	return true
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
			if structured, ok := parseStructuredExecutionOutcome(execution, check.Epoch, time.Now()); ok {
				s.outboundGuard.Record(tenantID, target, structured)
				return
			}
			// An unsuccessful execution without a structured HTTP status or
			// rate-limit header (for example a local refusal or opaque provider
			// error string) must never be recorded as 200 healthy.
			if check.HalfOpenProbe {
				s.outboundGuard.ReleaseProbe(tenantID, target, check.Epoch)
			}
			return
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
	if outcome, ok := classifyConnectorFailureOutcome(err, check.Epoch); ok {
		s.outboundGuard.Record(tenantID, target, outcome)
		return
	}
	// Pre-dispatch local/native rejections or unclassified non-HTTP errors must
	// not leave a half-open probe wedged or falsely trip the breaker.
	if check.HalfOpenProbe {
		s.outboundGuard.ReleaseProbe(tenantID, target, check.Epoch)
	}
}

func classifyConnectorFailureOutcome(err error, epoch uint64) (outboundguard.Outcome, bool) {
	if err == nil || errors.Is(err, context.Canceled) {
		return outboundguard.Outcome{}, false
	}
	var rateErr *composio.RateLimitError
	if errors.As(err, &rateErr) {
		return outboundguard.Outcome{
			StatusCode:  http.StatusTooManyRequests,
			RetryAfter:  rateErr.RetryAfter,
			RateLimited: true,
			Epoch:       epoch,
			HasEpoch:    true,
		}, true
	}
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, directgoogle.ErrRPCTimeout) || errors.As(err, &netErr) {
		return outboundguard.Outcome{
			StatusCode:   http.StatusGatewayTimeout,
			NetworkError: true,
			Epoch:        epoch,
			HasEpoch:     true,
		}, true
	}
	if status, ok := composio.ErrorStatus(err); ok {
		retryAfter, rateLimited := structuredRateLimitDetails(err, status)
		return outboundguard.Outcome{
			StatusCode:  status,
			RetryAfter:  retryAfter,
			RateLimited: rateLimited,
			Epoch:       epoch,
			HasEpoch:    true,
		}, true
	}
	var statusCarrier structuredHTTPStatus
	if errors.As(err, &statusCarrier) {
		status := statusCarrier.HTTPStatusCode()
		retryAfter, rateLimited := structuredRateLimitDetails(err, status)
		if status > 0 {
			return outboundguard.Outcome{
				StatusCode:  status,
				RetryAfter:  retryAfter,
				RateLimited: rateLimited,
				Epoch:       epoch,
				HasEpoch:    true,
			}, true
		}
		if rateLimited {
			return outboundguard.Outcome{
				StatusCode:  http.StatusTooManyRequests,
				RetryAfter:  retryAfter,
				RateLimited: true,
				Epoch:       epoch,
				HasEpoch:    true,
			}, true
		}
	}
	var legacyCarrier legacyStructuredHTTPStatus
	if errors.As(err, &legacyCarrier) {
		if status := legacyCarrier.StatusCode(); status > 0 {
			retryAfter, rateLimited := structuredRateLimitDetails(err, status)
			return outboundguard.Outcome{
				StatusCode:  status,
				RetryAfter:  retryAfter,
				RateLimited: rateLimited,
				Epoch:       epoch,
				HasEpoch:    true,
			}, true
		}
	}
	if errors.Is(err, directgoogle.ErrBridgeUnavailable) || errors.Is(err, directgoogle.ErrHostOffline) {
		return outboundguard.Outcome{
			StatusCode: http.StatusServiceUnavailable,
			Epoch:      epoch,
			HasEpoch:   true,
		}, true
	}
	return outboundguard.Outcome{}, false
}

func structuredRateLimitDetails(err error, status int) (time.Duration, bool) {
	var retryAfter time.Duration
	var rateLimited bool
	if ra, rl := composio.ErrorRateLimit(err); ra > 0 || rl {
		retryAfter = ra
		rateLimited = rl
	}
	var retryCarrier structuredRetryAfter
	if errors.As(err, &retryCarrier) {
		if d := retryCarrier.RetryAfterDuration(); d > 0 {
			retryAfter = d
		}
	}
	var limitCarrier structuredRateLimitSignal
	if errors.As(err, &limitCarrier) && limitCarrier.IsRateLimited() {
		rateLimited = true
	}
	if status == http.StatusTooManyRequests || (status == http.StatusForbidden && retryAfter > 0) {
		rateLimited = true
	}
	return retryAfter, rateLimited
}

// parseStructuredExecutionOutcome inspects structured JSON fields (numeric HTTP
// status, retry_after, and rate-limit response headers) across both execution.Data
// and execution.Error of a failed tool execution envelope without matching
// natural-language prose.
func parseStructuredExecutionOutcome(execution composio.ToolExecution, epoch uint64, now time.Time) (outboundguard.Outcome, bool) {
	var candidates []map[string]any
	candidates = appendStructuredMaps(candidates, execution.Data, 0)
	candidates = appendStructuredMaps(candidates, execution.Error, 0)
	if len(candidates) == 0 {
		return outboundguard.Outcome{}, false
	}

	var status int
	var retryAfter time.Duration
	var remainingZero bool
	var resetHeader string

	for _, payload := range candidates {
		if status == 0 {
			status = extractStructuredHTTPStatus(payload, "status_code", "status", "http_status")
		}
		if retryAfter == 0 {
			if secs := extractStructuredPositiveSeconds(payload, "retry_after", "retry_after_seconds"); secs > 0 {
				retryAfter = time.Duration(secs) * time.Second
			}
		}
		if rawHeaders, exists := payload["headers"]; exists && rawHeaders != nil {
			hRetryAfter, hRemainingZero, hReset := parseStructuredHeaders(rawHeaders, now)
			if hRetryAfter > 0 && retryAfter == 0 {
				retryAfter = hRetryAfter
			}
			if hRemainingZero {
				remainingZero = true
			}
			if hReset != "" && resetHeader == "" {
				resetHeader = hReset
			}
		}
	}

	rateLimited := status == http.StatusTooManyRequests ||
		remainingZero ||
		(status == http.StatusForbidden && retryAfter > 0) ||
		(status == 0 && retryAfter > 0)

	if rateLimited && retryAfter == 0 && resetHeader != "" {
		retryAfter = parseStructuredRateLimitReset(now, resetHeader)
	}
	if status == 0 && !rateLimited {
		return outboundguard.Outcome{}, false
	}
	if status == 0 && rateLimited {
		status = http.StatusTooManyRequests
	}
	maxCooldown := time.Duration(outboundguard.MaxAllowedCooldownSeconds) * time.Second
	if retryAfter > maxCooldown {
		retryAfter = maxCooldown
	}
	return outboundguard.Outcome{
		StatusCode:  status,
		RetryAfter:  retryAfter,
		RateLimited: rateLimited,
		Epoch:       epoch,
		HasEpoch:    true,
	}, true
}

func appendStructuredMaps(dst []map[string]any, raw any, depth int) []map[string]any {
	if raw == nil || depth > 2 {
		return dst
	}
	var payload map[string]any
	switch typed := raw.(type) {
	case map[string]any:
		payload = typed
	case json.RawMessage:
		trimmed := strings.TrimSpace(string(typed))
		if !strings.HasPrefix(trimmed, "{") {
			return dst
		}
		if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
			return dst
		}
	case []byte:
		trimmed := strings.TrimSpace(string(typed))
		if !strings.HasPrefix(trimmed, "{") {
			return dst
		}
		if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
			return dst
		}
	case string:
		trimmed := strings.TrimSpace(typed)
		if !strings.HasPrefix(trimmed, "{") {
			return dst
		}
		if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
			return dst
		}
	default:
		return dst
	}
	if len(payload) == 0 {
		return dst
	}
	dst = append(dst, payload)
	for _, nestedKey := range []string{"data", "response", "response_data", "error"} {
		if nested, ok := payload[nestedKey]; ok && nested != nil {
			dst = appendStructuredMaps(dst, nested, depth+1)
		}
	}
	return dst
}

func parseStructuredHeaders(raw any, now time.Time) (retryAfter time.Duration, remainingZero bool, resetRaw string) {
	inspect := func(name string, values []string) {
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "x-ratelimit-remaining":
			for _, v := range values {
				if strings.TrimSpace(v) == "0" {
					remainingZero = true
					break
				}
			}
		case "retry-after":
			if retryAfter == 0 {
				for _, v := range values {
					if d := parseStructuredRetryAfterValue(now, v); d > 0 {
						retryAfter = d
						break
					}
				}
			}
		case "x-ratelimit-reset":
			if resetRaw == "" {
				for _, v := range values {
					if trimmed := strings.TrimSpace(v); trimmed != "" {
						resetRaw = trimmed
						break
					}
				}
			}
		}
	}

	switch typed := raw.(type) {
	case http.Header:
		for k, vals := range typed {
			inspect(k, vals)
		}
	case map[string][]string:
		for k, vals := range typed {
			inspect(k, vals)
		}
	case map[string]string:
		for k, v := range typed {
			inspect(k, []string{v})
		}
	case map[string]any:
		for k, v := range typed {
			inspect(k, headerValueStrings(v))
		}
	}
	return retryAfter, remainingZero, resetRaw
}

func headerValueStrings(raw any) []string {
	switch typed := raw.(type) {
	case nil:
		return nil
	case string:
		return []string{typed}
	case []string:
		return typed
	case []any:
		out := make([]string, 0, len(typed))
		for _, elem := range typed {
			if elem == nil {
				continue
			}
			out = append(out, strings.TrimSpace(fmt.Sprint(elem)))
		}
		return out
	case json.Number:
		return []string{typed.String()}
	case float64:
		if math.Trunc(typed) == typed {
			return []string{strconv.FormatInt(int64(typed), 10)}
		}
		return []string{strconv.FormatFloat(typed, 'f', -1, 64)}
	case int:
		return []string{strconv.Itoa(typed)}
	case int64:
		return []string{strconv.FormatInt(typed, 10)}
	default:
		return []string{strings.TrimSpace(fmt.Sprint(typed))}
	}
}

func parseStructuredRetryAfterValue(now time.Time, raw string) time.Duration {
	value := strings.TrimSpace(raw)
	if value == "" {
		return 0
	}
	maxDur := time.Duration(outboundguard.MaxAllowedCooldownSeconds) * time.Second
	if secs, err := strconv.Atoi(value); err == nil {
		if secs <= 0 {
			return 0
		}
		return time.Duration(min(secs, outboundguard.MaxAllowedCooldownSeconds)) * time.Second
	}
	if retryAt, err := http.ParseTime(value); err == nil && retryAt.After(now) {
		return min(retryAt.Sub(now), maxDur)
	}
	return 0
}

func parseStructuredRateLimitReset(now time.Time, raw string) time.Duration {
	value := strings.TrimSpace(raw)
	if value == "" {
		return 0
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		return 0
	}
	maxDur := time.Duration(outboundguard.MaxAllowedCooldownSeconds) * time.Second
	if parsed > now.Unix() {
		delta := time.Unix(parsed, 0).Sub(now)
		return min(max(delta, time.Second), maxDur)
	}
	if parsed <= int64(outboundguard.MaxAllowedCooldownSeconds) {
		return time.Duration(parsed) * time.Second
	}
	return 0
}

func extractStructuredHTTPStatus(m map[string]any, keys ...string) int {
	for _, key := range keys {
		if n, ok := parseStructuredInt64(m[key]); ok && n >= 100 && n <= 599 {
			return int(n)
		}
	}
	return 0
}

func extractStructuredPositiveSeconds(m map[string]any, keys ...string) int {
	for _, key := range keys {
		if n, ok := parseStructuredInt64(m[key]); ok && n > 0 {
			if n > int64(outboundguard.MaxAllowedCooldownSeconds) {
				return outboundguard.MaxAllowedCooldownSeconds
			}
			return int(n)
		}
	}
	return 0
}

func parseStructuredInt64(raw any) (int64, bool) {
	if raw == nil {
		return 0, false
	}
	switch typed := raw.(type) {
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) || math.Trunc(typed) != typed {
			return 0, false
		}
		return int64(typed), true
	case int:
		return int64(typed), true
	case int64:
		return typed, true
	case json.Number:
		n, err := typed.Int64()
		if err != nil {
			return 0, false
		}
		return n, true
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(typed), 10, 64)
		if err != nil {
			return 0, false
		}
		return n, true
	default:
		return 0, false
	}
}
