package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// OutboundBreaker enforces per-domain rate-limit windows and consecutive
// HTTP 429/403/503 backoff tripping for local browser calls (Track T07).
type OutboundBreaker interface {
	CheckOutboundDomain(rawTarget string, consume bool) (allowed bool, message string)
	RecordOutboundHTTPStatus(rawTarget string, statusCode int, retryAfter time.Duration)
}

var (
	browserHTTP429Re   = compileBrowserHTTPStatusRe("429", `too\s+many\s+requests`)
	browserHTTP401Re   = compileBrowserHTTPStatusRe("401", `unauthorized`)
	browserHTTP403Re   = compileBrowserHTTPStatusRe("403", `forbidden`)
	browserHTTP503Re   = compileBrowserHTTPStatusRe("503", `(?:service\s+)?unavailable`)
	browserHTTP5xxRe   = regexp.MustCompile(`(?i)^(?:http(?:/[0-9]+(?:\.[0-9]+)?)?\s+(?:status(?:\s+code)?\s+)?|(?:http[_-]?)?status(?:[\s_-]?code)?\s*(?:[:=]\s*|\s+)|(?:[a-z_][a-z0-9_.-]*=[^\s,;]+[,\s]+)+(?:http[_-]?)?status(?:[_-]?code)?=)(5[0-9]{2})\b`)
	retryAfterHeaderRe = regexp.MustCompile(`(?im)(?:^|[\r\n(,;])\s*"?Retry-After"?\s*[:=]\s*`)
)

// allowedBrowserErrorPrefixes is a strictly closed, wildcard-free set of
// normalized prefixes permitted to peel once before anchored HTTP status
// matching, complementing the authoritative browserTools (manager.go) and
// browserReadTools (browser.go) registries. Any unregistered prefix is denied.
var allowedBrowserErrorPrefixes = buildStringSet(
	// Internal Playwright browser tools referenced in localtools beyond browserTools.
	"browser_navigate_forward", "browser_evaluate", "browser_run_code",
	// Exact JS / Playwright / DOM error classes.
	"error", "typeerror", "rangeerror", "fetcherror", "networkerror",
	"httperror", "browsererror", "protocolerror", "timeouterror",
	"aborterror", "domexception",
	// Exact localtools / transport error codes (no BROWSER_* / HTTP_* / MCP_* wildcards).
	"browser_error", "browser_unavailable", "browser_failed", "browser_timeout",
	"browser_busy", "browser_disconnected", "browser_connection_failed",
	"browser_connection_timeout", "http_error", "network_error", "upstream_error",
	"relay_error", "proxy_error", "mcp_error", "playwright_error", "cdp_error",
	// Exact transport / browser failure phrases (no wildcard word spans).
	"live browser failed", "native browser call failed", "browser call failed",
	"browser navigation failed", "browser request failed", "browser error",
	"http request failed", "http request rejected", "http error",
	"request failed", "request rejected", "fetch failed", "navigation failed",
	"playwright error", "mcp call failed", "relay error", "relay failed",
)

func buildStringSet(items ...string) map[string]struct{} {
	set := make(map[string]struct{}, len(items))
	for _, item := range items {
		set[item] = struct{}{}
	}
	return set
}

func compileBrowserHTTPStatusRe(code, reasonPattern string) *regexp.Regexp {
	// Strictly anchor every HTTP status pattern to the start of an error-chain
	// segment (never unanchored substring scanning over mid-sentence prose):
	//   1. Protocol status prefix: "HTTP 429", "HTTP/1.1 429", "HTTP/2 429", "HTTP status 429"
	//   2. Anchored "<code > <canonical reason>": "429 Too Many Requests", "401 Unauthorized"
	//   3. Anchored status field: "status=429", "status: 401", "status_code=429", "statusCode: 429"
	//   4. Structured key=value metadata prefix ending in status=<code>: "method=GET status=429"
	return regexp.MustCompile(fmt.Sprintf(
		`(?i)^(?:http(?:/[0-9]+(?:\.[0-9]+)?)?\s+(?:status(?:\s+code)?\s+)?%[1]s\b|%[1]s\s+%[2]s\b|(?:http[_-]?)?status(?:[\s_-]?code)?\s*(?:[:=]\s*|\s+)%[1]s\b|(?:[a-z_][a-z0-9_.-]*=[^\s,;]+[,\s]+)+(?:http[_-]?)?status(?:[_-]?code)?=%[1]s\b)`,
		code,
		reasonPattern,
	))
}

// SetOutboundBreaker attaches an OutboundBreaker to Manager.
func (m *Manager) SetOutboundBreaker(breaker OutboundBreaker) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.outboundBreaker = breaker
	m.mu.Unlock()
}

func (m *Manager) getOutboundBreaker() OutboundBreaker {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.outboundBreaker
}

// nativeBrowserCall enforces outbound per-domain rate limits and tracks HTTP
// 429/403/503 backoff before delegating to nativeBrowserCallUnchecked.
func (op *operation) nativeBrowserCall(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	requestedURL := requestedNavigateURL(name, args)
	breakerTarget, breakerErr := op.checkOutboundBreaker(name, args, requestedURL)
	if breakerErr != nil {
		return nil, breakerErr
	}
	res, err := op.nativeBrowserCallUnchecked(ctx, name, args)
	op.observeOutboundBrowserOutcome(breakerTarget, res, err)
	return res, err
}

// checkOutboundBreaker guards browser navigations and interactive mutations
// against per-domain rate-limit exhaustion before any browser call is sent.
func (op *operation) checkOutboundBreaker(name string, args json.RawMessage, requestedURL string) (string, error) {
	if op == nil || op.manager == nil {
		return "", nil
	}
	breaker := op.manager.getOutboundBreaker()
	if breaker == nil {
		return "", nil
	}
	target := strings.TrimSpace(requestedURL)
	if target == "" {
		target = extractBrowserArgsURL(args)
	}
	if target == "" {
		return "", nil
	}
	// Read-only snapshots do not count as outbound site mutations unless
	// explicitly navigating, while navigations and clicks consume the window.
	consume := !browserReadTools[name]
	allowed, msg := breaker.CheckOutboundDomain(target, consume)
	if !allowed {
		if strings.TrimSpace(msg) == "" {
			msg = "OUTBOUND_CIRCUIT_OPEN: external site access is paused due to rate limits"
		}
		return target, fmt.Errorf("%s: %w", msg, errNotSent)
	}
	return target, nil
}

// observeOutboundBrowserOutcome records HTTP 429 / 401 / 403 / 503 signals
// observed from actual browser tool errors so consecutive rejections trip
// exponential backoff without false positives on successful tool results.
//
// Localtools MCP contract: nativeBrowserCallUnchecked returns an MCP
// CallToolResult plus an optional Go error. Production browser tools never
// signal an outbound HTTP failure on a successful (callErr == nil and
// isError != true) result; failures are carried by callErr != nil or an MCP
// error envelope with "isError": true (matching toolResultError and failed).
func (op *operation) observeOutboundBrowserOutcome(targetURL string, result json.RawMessage, callErr error) {
	if op == nil || op.manager == nil || strings.TrimSpace(targetURL) == "" {
		return
	}
	breaker := op.manager.getOutboundBreaker()
	if breaker == nil {
		return
	}
	status, retryAfter, hasOutcome := extractBrowserOutboundOutcome(result, callErr, time.Now())
	if !hasOutcome {
		return
	}
	breaker.RecordOutboundHTTPStatus(targetURL, status, retryAfter)
}

const maxStructuredOutcomeDepth = 3

type browserOutcomeEnvelope struct {
	IsError           *bool           `json:"isError"`
	Status            json.RawMessage `json:"status"`
	StatusCode        json.RawMessage `json:"statusCode"`
	StatusCodeSnake   json.RawMessage `json:"status_code"`
	HTTPStatus        json.RawMessage `json:"httpStatus"`
	HTTPStatusSnake   json.RawMessage `json:"http_status"`
	HTTPStatusCode    json.RawMessage `json:"httpStatusCode"`
	HTTPStatusCodeSnk json.RawMessage `json:"http_status_code"`
	Headers           json.RawMessage `json:"headers"`
	ResponseHeaders   json.RawMessage `json:"responseHeaders"`
	ResponseHdrsSnake json.RawMessage `json:"response_headers"`
	RetryAfter        json.RawMessage `json:"retryAfter"`
	RetryAfterSnake   json.RawMessage `json:"retry_after"`
	RetryAfterHeader  json.RawMessage `json:"Retry-After"`
	RetryAfterSec     json.RawMessage `json:"retryAfterSeconds"`
	RetryAfterSecSnk  json.RawMessage `json:"retry_after_seconds"`
	Error             json.RawMessage `json:"error"`
	Message           json.RawMessage `json:"message"`
	StructuredContent json.RawMessage `json:"structuredContent"`
	Meta              json.RawMessage `json:"_meta"`
	Response          json.RawMessage `json:"response"`
	HTTP              json.RawMessage `json:"http"`
	HTTPResponse      json.RawMessage `json:"httpResponse"`
	HTTPResponseSnake json.RawMessage `json:"http_response"`
}

type structuredBrowserHTTPOutcome struct {
	statusCode int
	hasStatus  bool
	retryAfter time.Duration
	errorTexts []string
}

func isToolResultError(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var flag struct {
		IsError bool `json:"isError"`
	}
	return json.Unmarshal(trimmed, &flag) == nil && flag.IsError
}

func extractBrowserOutboundOutcome(result json.RawMessage, callErr error, now time.Time) (int, time.Duration, bool) {
	isToolErr := isToolResultError(result)
	if callErr == nil && !isToolErr {
		return http.StatusOK, 0, true
	}

	var meta structuredBrowserHTTPOutcome
	if isToolErr {
		meta, _ = inspectStructuredBrowserOutcome(result, now, 0)
		if meta.hasStatus {
			if isBreakerHTTPStatus(meta.statusCode) {
				retryAfter := time.Duration(0)
				if meta.statusCode == http.StatusTooManyRequests || meta.statusCode == http.StatusServiceUnavailable {
					retryAfter = meta.retryAfter
					if retryAfter == 0 && callErr != nil {
						retryAfter = parseRetryAfter(callErr.Error(), now)
					}
				}
				return meta.statusCode, retryAfter, true
			}
			if callErr == nil {
				return 0, 0, false
			}
		}
	}

	if callErr != nil {
		if status, retryAfter, ok := classifyBrowserCallError(callErr, meta.retryAfter, now); ok {
			return status, retryAfter, true
		}
	}
	if isToolErr && !meta.hasStatus {
		for _, errText := range meta.errorTexts {
			if status, retryAfter, ok := classifyBrowserErrorOutcome(errText, meta.retryAfter, now); ok {
				return status, retryAfter, true
			}
		}
	}

	return 0, 0, false
}

const (
	maxErrorUnwrapDepth = 16
	maxErrorUnwrapNodes = 64
)

type browserHTTPStatusCoder interface {
	HTTPStatusCode() int
}

type browserStatusCoder interface {
	StatusCode() int
}

func classifyBrowserCallError(callErr error, fallbackRetryAfter time.Duration, now time.Time) (int, time.Duration, bool) {
	if callErr == nil {
		return 0, 0, false
	}
	chain := collectUnwrappedErrors(callErr)
	rootMsg := callErr.Error()
	for _, err := range chain {
		if code, ok := extractTypedHTTPStatus(err); ok {
			if !isBreakerHTTPStatus(code) {
				return 0, 0, false
			}
			retryAfter := time.Duration(0)
			if code == http.StatusTooManyRequests || code == http.StatusServiceUnavailable {
				retryAfter = fallbackRetryAfter
				errMsg := err.Error()
				if retryAfter == 0 {
					retryAfter = parseRetryAfter(errMsg, now)
				}
				if retryAfter == 0 && errMsg != rootMsg {
					retryAfter = parseRetryAfter(rootMsg, now)
				}
			}
			return code, retryAfter, true
		}
	}
	for _, err := range chain {
		errMsg := err.Error()
		trimmed := strings.TrimSpace(errMsg)
		if trimmed == "" {
			continue
		}
		if status, retryAfter, ok := classifyBrowserErrorOutcome(trimmed, fallbackRetryAfter, now); ok {
			if retryAfter == 0 && errMsg != rootMsg && (status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable) {
				retryAfter = parseRetryAfter(rootMsg, now)
			}
			return status, retryAfter, true
		}
	}
	return 0, 0, false
}

// collectUnwrappedErrors returns errors from root's unwrap tree in post-order
// (deepest leaf errors first, ending with root), supporting both single
// Unwrap() error and joined Unwrap() []error chains under strict depth and node
// bounds.
func collectUnwrappedErrors(root error) []error {
	if root == nil {
		return nil
	}
	collected := make([]error, 0, 4)
	visited := 0
	var walk func(err error, depth int)
	walk = func(err error, depth int) {
		if err == nil || depth > maxErrorUnwrapDepth || visited >= maxErrorUnwrapNodes {
			return
		}
		visited++
		if multi, ok := err.(interface{ Unwrap() []error }); ok {
			for _, child := range multi.Unwrap() {
				walk(child, depth+1)
			}
		} else if child := errors.Unwrap(err); child != nil {
			walk(child, depth+1)
		}
		collected = append(collected, err)
	}
	walk(root, 0)
	return collected
}

func extractTypedHTTPStatus(err error) (int, bool) {
	if err == nil {
		return 0, false
	}
	if coded, ok := err.(browserHTTPStatusCoder); ok {
		if code := coded.HTTPStatusCode(); code >= 100 && code <= 599 {
			return code, true
		}
	}
	if coded, ok := err.(browserStatusCoder); ok {
		if code := coded.StatusCode(); code >= 100 && code <= 599 {
			return code, true
		}
	}
	return 0, false
}

func inspectStructuredBrowserOutcome(raw json.RawMessage, now time.Time, depth int) (structuredBrowserHTTPOutcome, bool) {
	var out structuredBrowserHTTPOutcome
	if depth > maxStructuredOutcomeDepth {
		return out, false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return out, false
	}
	var env browserOutcomeEnvelope
	if json.Unmarshal(trimmed, &env) != nil {
		return out, false
	}
	explicitlyNotError := env.IsError != nil && !*env.IsError

	for _, candidate := range []json.RawMessage{
		env.Status,
		env.StatusCode,
		env.StatusCodeSnake,
		env.HTTPStatus,
		env.HTTPStatusSnake,
		env.HTTPStatusCode,
		env.HTTPStatusCodeSnk,
	} {
		if code, ok := parseStructuredHTTPStatus(candidate); ok {
			out.statusCode = code
			out.hasStatus = true
			break
		}
	}

	for _, hdrs := range []json.RawMessage{env.Headers, env.ResponseHeaders, env.ResponseHdrsSnake} {
		if retry := parseStructuredHeadersRetryAfter(hdrs, now); retry > 0 {
			out.retryAfter = retry
			break
		}
	}
	if out.retryAfter == 0 {
		for _, field := range []json.RawMessage{
			env.RetryAfterHeader,
			env.RetryAfter,
			env.RetryAfterSnake,
			env.RetryAfterSec,
			env.RetryAfterSecSnk,
		} {
			if retry := parseRetryAfterRawJSON(field, now); retry > 0 {
				out.retryAfter = retry
				break
			}
		}
	}

	if errField := bytes.TrimSpace(env.Error); len(errField) > 0 && !bytes.Equal(errField, []byte("null")) {
		switch errField[0] {
		case '{':
			if child, ok := inspectStructuredBrowserOutcome(errField, now, depth+1); ok {
				mergeStructuredBrowserOutcome(&out, child, !explicitlyNotError)
			}
		case '"':
			if !explicitlyNotError {
				var errStr string
				if json.Unmarshal(errField, &errStr) == nil {
					if errStr = strings.TrimSpace(errStr); errStr != "" {
						out.errorTexts = append(out.errorTexts, errStr)
					}
				}
			}
		}
	}

	if !explicitlyNotError {
		if msgField := bytes.TrimSpace(env.Message); len(msgField) > 0 && msgField[0] == '"' {
			var msgStr string
			if json.Unmarshal(msgField, &msgStr) == nil {
				if msgStr = strings.TrimSpace(msgStr); msgStr != "" {
					out.errorTexts = append(out.errorTexts, msgStr)
				}
			}
		}
	}

	for _, nested := range []json.RawMessage{
		env.StructuredContent,
		env.Meta,
		env.Response,
		env.HTTP,
		env.HTTPResponse,
		env.HTTPResponseSnake,
	} {
		childRaw := bytes.TrimSpace(nested)
		if len(childRaw) == 0 || childRaw[0] != '{' {
			continue
		}
		if child, ok := inspectStructuredBrowserOutcome(childRaw, now, depth+1); ok {
			mergeStructuredBrowserOutcome(&out, child, !explicitlyNotError)
		}
	}

	if depth == 0 && env.IsError != nil && *env.IsError {
		var contentEnvelope struct {
			Content []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(trimmed, &contentEnvelope) == nil {
			for _, item := range contentEnvelope.Content {
				if item.Type != "" && item.Type != "text" {
					continue
				}
				if errText := extractPlaywrightErrorText(item.Text); errText != "" {
					out.errorTexts = append(out.errorTexts, errText)
				}
			}
		}
	}

	return out, true
}

func mergeStructuredBrowserOutcome(dst *structuredBrowserHTTPOutcome, src structuredBrowserHTTPOutcome, includeErrors bool) {
	if !dst.hasStatus && src.hasStatus {
		dst.statusCode = src.statusCode
		dst.hasStatus = true
	}
	if dst.retryAfter == 0 && src.retryAfter > 0 {
		dst.retryAfter = src.retryAfter
	}
	if includeErrors && len(src.errorTexts) > 0 {
		dst.errorTexts = append(dst.errorTexts, src.errorTexts...)
	}
}

func classifyBrowserErrorOutcome(errText string, fallbackRetryAfter time.Duration, now time.Time) (int, time.Duration, bool) {
	trimmed := strings.TrimSpace(errText)
	if trimmed == "" {
		return 0, 0, false
	}
	if strings.HasPrefix(trimmed, "{") {
		if status, retryAfter, matched, isJSON := classifyBrowserJSONError(trimmed, fallbackRetryAfter, now); isJSON {
			return status, retryAfter, matched
		}
	}
	return classifyBrowserErrorText(trimmed, fallbackRetryAfter, now)
}

func classifyBrowserJSONError(raw string, fallbackRetryAfter time.Duration, now time.Time) (status int, retryAfter time.Duration, matched bool, isJSON bool) {
	errMeta, ok := inspectStructuredBrowserOutcome(json.RawMessage(raw), now, 0)
	if !ok {
		return 0, 0, false, false
	}
	if errMeta.hasStatus {
		if !isBreakerHTTPStatus(errMeta.statusCode) {
			return 0, 0, false, true
		}
		if errMeta.statusCode == http.StatusTooManyRequests || errMeta.statusCode == http.StatusServiceUnavailable {
			retryAfter = errMeta.retryAfter
			if retryAfter == 0 {
				retryAfter = fallbackRetryAfter
			}
		}
		return errMeta.statusCode, retryAfter, true, true
	}
	effectiveRetry := errMeta.retryAfter
	if effectiveRetry == 0 {
		effectiveRetry = fallbackRetryAfter
	}
	for _, nestedErr := range errMeta.errorTexts {
		if code, retry, ok := classifyBrowserErrorText(nestedErr, effectiveRetry, now); ok {
			return code, retry, true, true
		}
	}
	return 0, 0, false, true
}

func classifyBrowserErrorText(trimmed string, fallbackRetryAfter time.Duration, now time.Time) (int, time.Duration, bool) {
	retryFor := func() time.Duration {
		if fallbackRetryAfter > 0 {
			return fallbackRetryAfter
		}
		return parseRetryAfter(trimmed, now)
	}
	for _, segment := range splitBrowserErrorSegments(trimmed) {
		if strings.HasPrefix(segment, "{") {
			if status, retryAfter, matched, isJSON := classifyBrowserJSONError(segment, fallbackRetryAfter, now); isJSON {
				if matched {
					return status, retryAfter, true
				}
				continue
			}
		}
		if status, ok := matchBrowserErrorSegmentStatus(segment); ok {
			retryAfter := time.Duration(0)
			if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
				retryAfter = retryFor()
			}
			return status, retryAfter, true
		}
	}
	return 0, 0, false
}

func matchBrowserErrorSegmentStatus(segment string) (int, bool) {
	switch {
	case browserHTTP429Re.MatchString(segment):
		return http.StatusTooManyRequests, true
	case browserHTTP401Re.MatchString(segment):
		return http.StatusUnauthorized, true
	case browserHTTP403Re.MatchString(segment):
		return http.StatusForbidden, true
	case browserHTTP503Re.MatchString(segment):
		return http.StatusServiceUnavailable, true
	}
	if match := browserHTTP5xxRe.FindStringSubmatch(segment); len(match) == 2 {
		if code, err := strconv.Atoi(match[1]); err == nil && code >= 500 && code < 600 {
			return code, true
		}
	}
	return 0, false
}

// splitBrowserErrorSegments extracts candidate error segments from each
// non-empty trimmed line: always the full trimmed line, plus at most one
// stripped suffix after the first unquoted ": " boundary when the prefix
// matches the strict positive transport/error allowlist (never cascading
// across multiple ": " delimiters and denying all unknown tokens by default).
func splitBrowserErrorSegments(text string) []string {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	segments := make([]string, 0, len(lines)*2)
	for _, rawLine := range lines {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		segments = append(segments, line)
		colonIdx := findFirstUnquotedColonSpace(line)
		if colonIdx <= 0 {
			continue
		}
		prefix := strings.TrimSpace(line[:colonIdx])
		if !isBrowserTransportErrorPrefix(prefix) {
			continue
		}
		if suffix := strings.TrimSpace(line[colonIdx+2:]); suffix != "" {
			segments = append(segments, suffix)
		}
	}
	return segments
}

func findFirstUnquotedColonSpace(line string) int {
	var quote byte
	escaped := false
	for i := 0; i < len(line)-1; i++ {
		ch := line[i]
		if quote != 0 {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' && quote != '`' {
				escaped = true
				continue
			}
			if ch == quote {
				quote = 0
			}
			continue
		}
		switch ch {
		case '"', '`':
			quote = ch
		case '\'':
			// Ignore apostrophes inside contractions/possessives (e.g. "user's").
			if i == 0 || !isASCIIWordByte(line[i-1]) {
				quote = ch
			}
		case ':':
			if line[i+1] == ' ' || line[i+1] == '\t' {
				return i
			}
		}
	}
	return -1
}

func isBrowserTransportErrorPrefix(prefix string) bool {
	if prefix == "" || strings.Contains(prefix, ":") {
		return false
	}
	normalized := normalizeBrowserErrorPrefix(prefix)
	if normalized == "" {
		return false
	}
	if browserTools[normalized] || browserReadTools[normalized] {
		return true
	}
	_, ok := allowedBrowserErrorPrefixes[normalized]
	return ok
}

func normalizeBrowserErrorPrefix(prefix string) string {
	fields := strings.Fields(prefix)
	if len(fields) == 0 {
		return ""
	}
	return strings.ToLower(strings.Join(fields, " "))
}

func isASCIIWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func isBreakerHTTPStatus(statusCode int) bool {
	return statusCode == http.StatusTooManyRequests ||
		statusCode == http.StatusUnauthorized ||
		statusCode == http.StatusForbidden ||
		statusCode == http.StatusRequestTimeout ||
		(statusCode >= 500 && statusCode < 600)
}

// extractPlaywrightErrorText strips non-error Playwright MCP page/snapshot
// sections from an isError=true content item so webpage prose appended to a
// tool error cannot falsely trigger HTTP breaker statuses.
func extractPlaywrightErrorText(text string) string {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")
	hasSection := false
	inErrorSection := false
	inFence := false
	var errorLines []string
	var leadingLines []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") {
			inFence = !inFence
		}
		if !inFence && strings.HasPrefix(trimmed, "### ") {
			hasSection = true
			inErrorSection = strings.EqualFold(trimmed, "### Error")
			continue
		}
		if !hasSection {
			leadingLines = append(leadingLines, line)
		} else if inErrorSection {
			errorLines = append(errorLines, line)
		}
	}
	if len(errorLines) > 0 {
		return strings.TrimSpace(strings.Join(errorLines, "\n"))
	}
	if hasSection {
		return strings.TrimSpace(strings.Join(leadingLines, "\n"))
	}
	return strings.TrimSpace(normalized)
}

func parseStructuredHTTPStatus(raw json.RawMessage) (int, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, false
	}
	var token string
	if trimmed[0] == '"' {
		if json.Unmarshal(trimmed, &token) != nil {
			return 0, false
		}
		token = strings.TrimSpace(token)
	} else {
		token = string(trimmed)
	}
	if len(token) != 3 || !isDecimalRetryAfter(token) {
		return 0, false
	}
	code, err := strconv.Atoi(token)
	if err != nil || code < 100 || code > 599 {
		return 0, false
	}
	return code, true
}

func parseStructuredHeadersRetryAfter(raw json.RawMessage, now time.Time) time.Duration {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return 0
	}
	var headers map[string]json.RawMessage
	if json.Unmarshal(trimmed, &headers) != nil {
		return 0
	}
	var keys []string
	for key := range headers {
		if strings.EqualFold(strings.TrimSpace(key), "Retry-After") {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	for _, key := range keys {
		if retry := parseRetryAfterRawJSON(headers[key], now); retry > 0 {
			return retry
		}
	}
	return 0
}

func parseRetryAfterRawJSON(raw json.RawMessage, now time.Time) time.Duration {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0
	}
	switch trimmed[0] {
	case '"':
		var s string
		if json.Unmarshal(trimmed, &s) != nil {
			return 0
		}
		return parseRetryAfterValue(s, now)
	case '[':
		var items []json.RawMessage
		if json.Unmarshal(trimmed, &items) != nil {
			return 0
		}
		for _, item := range items {
			if retry := parseRetryAfterRawJSON(item, now); retry > 0 {
				return retry
			}
		}
		return 0
	default:
		return parseRetryAfterValue(string(trimmed), now)
	}
}

const maxBrowserRetryAfter = 24 * time.Hour

// parseRetryAfter extracts the standard Retry-After header from browser relay
// error metadata. Relay errors can be either JSON or a plain response
// transcript, so this accepts both quoted and unquoted header values.
func parseRetryAfter(text string, now time.Time) time.Duration {
	if decoded, ok := parseRetryAfterJSON(text, now); ok {
		return decoded
	}
	return parseRetryAfterText(text, now)
}

func parseRetryAfterJSON(text string, now time.Time) (time.Duration, bool) {
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return 0, false
	}
	return findRetryAfterJSONValue(value, now)
}

func findRetryAfterJSONValue(value any, now time.Time) (time.Duration, bool) {
	switch typed := value.(type) {
	case map[string]any:
		for key, nested := range typed {
			if strings.EqualFold(strings.TrimSpace(key), "Retry-After") {
				if retry, ok := parseRetryAfterJSONScalar(nested, now); ok {
					return retry, true
				}
			}
		}
		for _, nested := range typed {
			if retry, ok := findRetryAfterJSONValue(nested, now); ok {
				return retry, true
			}
		}
	case []any:
		for _, nested := range typed {
			if retry, ok := findRetryAfterJSONValue(nested, now); ok {
				return retry, true
			}
		}
	case string:
		if retry := parseRetryAfterText(typed, now); retry > 0 {
			return retry, true
		}
	}
	return 0, false
}

func parseRetryAfterJSONScalar(value any, now time.Time) (time.Duration, bool) {
	switch typed := value.(type) {
	case json.Number:
		retry := parseRetryAfterValue(typed.String(), now)
		return retry, retry > 0
	case string:
		retry := parseRetryAfterValue(strings.TrimSpace(typed), now)
		return retry, retry > 0
	case []any:
		for _, item := range typed {
			if retry, ok := parseRetryAfterJSONScalar(item, now); ok {
				return retry, true
			}
		}
		return 0, false
	default:
		return 0, false
	}
}

func parseRetryAfterText(text string, now time.Time) time.Duration {
	text = strings.ReplaceAll(text, `\r\n`, "\n")
	text = strings.ReplaceAll(text, `\n`, "\n")
	text = strings.ReplaceAll(text, `\r`, "\r")
	for _, match := range retryAfterHeaderRe.FindAllStringIndex(text, -1) {
		value := text[match[1]:]
		if end := strings.IndexAny(value, "\r\n"); end >= 0 {
			value = value[:end]
		}
		if match[0] < len(text) && text[match[0]] == '(' {
			if closeParen := strings.IndexByte(value, ')'); closeParen >= 0 {
				value = value[:closeParen]
			}
		}
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		quoted := false
		if value[0] == '"' || value[0] == '\'' {
			quoted = true
			quote := value[0]
			value = value[1:]
			if end := strings.IndexByte(value, quote); end >= 0 {
				value = value[:end]
			}
		} else if semi := strings.IndexByte(value, ';'); semi >= 0 {
			value = value[:semi]
		}
		if retry := parseRetryAfterValue(value, now); retry > 0 {
			return retry
		}
		if !quoted {
			if comma := strings.IndexByte(value, ','); comma >= 0 {
				if retry := parseRetryAfterValue(value[:comma], now); retry > 0 {
					return retry
				}
			}
		}
	}
	return 0
}

func parseRetryAfterValue(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	value = strings.TrimRight(value, " \t,;)]}\"'")
	value = strings.TrimLeft(value, " \t\"'")
	if value == "" {
		return 0
	}
	if isDecimalRetryAfter(value) {
		seconds, err := strconv.ParseUint(value, 10, 64)
		if err != nil {
			return maxBrowserRetryAfter
		}
		if seconds == 0 {
			return 0
		}
		maxSeconds := uint64(maxBrowserRetryAfter / time.Second)
		if seconds >= maxSeconds {
			return maxBrowserRetryAfter
		}
		return time.Duration(seconds) * time.Second
	}
	when, err := http.ParseTime(value)
	if err != nil || !when.After(now) {
		return 0
	}
	return min(when.Sub(now), maxBrowserRetryAfter)
}

// isDecimalRetryAfter enforces RFC 9110 delay-seconds (1*DIGIT): strictly
// non-empty unsigned ASCII decimal digits without leading '+' or '-'.
func isDecimalRetryAfter(value string) bool {
	if value == "" {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < '0' || value[i] > '9' {
			return false
		}
	}
	return true
}

func extractBrowserArgsURL(args json.RawMessage) string {
	if len(args) == 0 {
		return ""
	}
	var fields map[string]any
	if json.Unmarshal(args, &fields) != nil {
		return ""
	}
	for _, key := range []string{"url", "target_url", "href"} {
		if v, ok := fields[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
