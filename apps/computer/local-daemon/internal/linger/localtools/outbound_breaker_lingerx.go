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
	browserHTTP403Re   = regexp.MustCompile(`(?i)\b(?:status[:\s=]+403|http(?:/[0-9.]+)?\s+403|403\s+forbidden)\b`)
	browserHTTP503Re   = regexp.MustCompile(`(?i)\b(?:status[:\s=]+503|http(?:/[0-9.]+)?\s+503|503\s+(?:service\s+)?unavailable)\b`)
	retryAfterHeaderRe = regexp.MustCompile(`(?i)retry-after`)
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
	}
	text := corpus.String()
	switch {
	case browserHTTP429Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 429, parseRetryAfter(text, time.Now()))
	case browserHTTP403Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 403, 0)
	case browserHTTP503Re.MatchString(text):
		breaker.RecordOutboundHTTPStatus(targetURL, 503, parseRetryAfter(text, time.Now()))
	case callErr == nil:
		breaker.RecordOutboundHTTPStatus(targetURL, 200, 0)
	}
}

const maxBrowserRetryAfter = 24 * time.Hour

// parseRetryAfter extracts the standard Retry-After header from browser relay
// metadata. Relay errors can be either JSON or a plain response transcript, so
// this intentionally accepts both quoted and unquoted header values.
func parseRetryAfter(text string, now time.Time) time.Duration {
	match := retryAfterHeaderRe.FindStringIndex(text)
	if match == nil {
		return 0
	}
	value := strings.TrimSpace(text[match[1]:])
	if separator := strings.IndexAny(value, ":="); separator >= 0 && separator <= 2 {
		value = value[separator+1:]
	}
	value = strings.TrimSpace(value)
	if value == "" {
		return 0
	}
	if value[0] == '"' || value[0] == '\'' {
		quote := value[0]
		value = value[1:]
		if end := strings.IndexByte(value, quote); end >= 0 {
			value = value[:end]
		}
	} else if end := strings.IndexAny(value, "\r\n}]"); end >= 0 {
		value = value[:end]
	}
	value = strings.Trim(value, " \t,]}\"'")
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
