package localtools

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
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
	browserHTTP429Re   = regexp.MustCompile(`(?i)\b(?:status[:\s=]+429|http(?:/[0-9.]+)?\s+429|too\s+many\s+requests)\b`)
	browserHTTP401Re   = regexp.MustCompile(`(?im)(?:^|[\r\n])\s*(?:status[:\s=]+401|http(?:/[0-9.]+)?\s+401|401\s+unauthorized)\b`)
	browserHTTP403Re   = regexp.MustCompile(`(?i)\b(?:status[:\s=]+403|http(?:/[0-9.]+)?\s+403|403\s+forbidden)\b`)
	browserHTTP503Re   = regexp.MustCompile(`(?i)\b(?:status[:\s=]+503|http(?:/[0-9.]+)?\s+503|503\s+(?:service\s+)?unavailable)\b`)
	retryAfterHeaderRe = regexp.MustCompile(`(?im)(?:^|[\r\n])\s*"?Retry-After"?\s*[:=]\s*`)
)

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

// observeOutboundBrowserOutcome records HTTP 429 / 403 / 503 signals observed from a
// browser tool response so consecutive rejections trip exponential backoff.
func (op *operation) observeOutboundBrowserOutcome(targetURL string, result json.RawMessage, callErr error) {
	if op == nil || op.manager == nil || strings.TrimSpace(targetURL) == "" {
		return
	}
	breaker := op.manager.getOutboundBreaker()
	if breaker == nil {
		return
	}
	var corpus strings.Builder
	if callErr != nil {
		corpus.WriteString(callErr.Error())
		corpus.WriteByte('\n')
	}
	if len(result) > 0 {
		// Inspect up to 8 KiB of response metadata for HTTP 429/403 status markers.
		limit := min(len(result), 8192)
		corpus.Write(result[:limit])
		appendBrowserOutcomeStrings(&corpus, result[:limit])
	}
	text := corpus.String()
	switch {
	case browserHTTP429Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 429, parseRetryAfter(text, time.Now()))
	case browserHTTP401Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 401, 0)
	case browserHTTP403Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 403, 0)
	case browserHTTP503Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 503, parseRetryAfter(text, time.Now()))
	case callErr == nil:
		breaker.RecordOutboundHTTPStatus(targetURL, 200, 0)
	}
}

func appendBrowserOutcomeStrings(corpus *strings.Builder, raw []byte) {
	var decoded any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return
	}
	var appendValue func(any)
	appendValue = func(value any) {
		switch typed := value.(type) {
		case string:
			corpus.WriteByte('\n')
			corpus.WriteString(typed)
		case map[string]any:
			for _, nested := range typed {
				appendValue(nested)
			}
		case []any:
			for _, nested := range typed {
				appendValue(nested)
			}
		}
	}
	appendValue(decoded)
}

const maxBrowserRetryAfter = 24 * time.Hour

// parseRetryAfter extracts the standard Retry-After header from browser relay
// metadata. Relay errors can be either JSON or a plain response transcript, so
// this intentionally accepts both quoted and unquoted header values.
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
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if value[0] == '"' || value[0] == '\'' {
			quote := value[0]
			value = value[1:]
			if end := strings.IndexByte(value, quote); end >= 0 {
				value = value[:end]
			}
		}
		if retry := parseRetryAfterValue(value, now); retry > 0 {
			return retry
		}
	}
	return 0
}

func parseRetryAfterValue(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	value = strings.Trim(value, " \t,;]}\"'")
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		if seconds <= 0 {
			return 0
		}
		if seconds > int64(maxBrowserRetryAfter/time.Second) {
			return maxBrowserRetryAfter
		}
		return min(time.Duration(seconds)*time.Second, maxBrowserRetryAfter)
	}
	if isDecimalRetryAfter(value) {
		if strings.HasPrefix(value, "-") {
			return 0
		}
		return maxBrowserRetryAfter
	}
	when, err := http.ParseTime(value)
	if err != nil || !when.After(now) {
		return 0
	}
	return min(when.Sub(now), maxBrowserRetryAfter)
}

func isDecimalRetryAfter(value string) bool {
	if value == "" {
		return false
	}
	if value[0] == '-' {
		value = value[1:]
	}
	if value == "" {
		return false
	}
	for _, r := range value {
		if r < '0' || r > '9' {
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
