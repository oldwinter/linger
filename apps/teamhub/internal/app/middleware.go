package app

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	"github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const principalKey = "teamhub.principal"

type principal struct {
	// Session carries the Account's single Human Actor, resolved once when the
	// session is loaded; its tenant_id is the deployment's Space.
	Session store.GetActiveSessionRow
	// Token holds the digest of the session token so established SSE connections can revalidate the session; the server never persists the raw token.
	Token []byte
	// OrgID, OrgRole, OrgDepartment, and MemberStatus are populated in enterprise mode only.
	OrgID         string
	OrgRole       string
	OrgDepartment string
	MemberStatus  string
}

// inSpace reports whether tenantID names the signed-in Human's Space. A valid
// session is the whole membership rule: the Human belongs to every part of it.
func (p principal) inSpace(tenantID string) bool {
	return tenantID != "" && tenantID == p.Session.HumanTenantID
}

// spaceHuman returns the signed-in Human's Actor ID when tenantID names its
// Space, and answers 404 otherwise.
func (a *App) spaceHuman(c *gin.Context, tenantID string) (string, bool) {
	if !a.requireSpace(c, tenantID) {
		return "", false
	}
	return currentPrincipal(c).Session.HumanActorID, true
}

// requireSpace answers 404 unless tenantID names the signed-in Human's Space,
// so a request cannot tell another Space ID from a missing one.
func (a *App) requireSpace(c *gin.Context, tenantID string) bool {
	if currentPrincipal(c).inSpace(tenantID) {
		return true
	}
	a.writeError(c, http.StatusNotFound, "NOT_FOUND", "resource was not found")
	return false
}

var traceparentPattern = regexp.MustCompile(`^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$`)

// clientAddressKey holds the request's client address in the gin context;
// request logs and the login failure count both use it.
const clientAddressKey = "client_address"

const maxXForwardedForBytes = 8192

// addrMatchesTrustedPrefix reports whether ip falls within prefix, matching
// IPv4-mapped IPv6 addresses against both IPv6 and IPv4 trusted proxy CIDRs
// and IPv4 addresses against IPv4-mapped IPv6 CIDRs.
func addrMatchesTrustedPrefix(ip netip.Addr, prefix netip.Prefix) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	if prefix.Contains(ip) {
		return true
	}
	if ip.Is4In6() {
		return prefix.Contains(ip.Unmap())
	}
	if ip.Is4() && prefix.Bits() >= 96 && prefix.Addr().Is4In6() {
		return prefix.Contains(netip.AddrFrom16(ip.As16()))
	}
	return false
}

func isTrustedProxyAddr(ip netip.Addr, trusted []netip.Prefix) bool {
	for _, prefix := range trusted {
		if addrMatchesTrustedPrefix(ip, prefix) {
			return true
		}
	}
	return false
}

// clientAddress returns the connecting peer and the client the request came
// from. X-Forwarded-For counts only when the peer is a trusted proxy, and the
// client is the nearest untrusted address in the chain.
func clientAddress(r *http.Request, trusted []netip.Prefix) (peer, client string) {
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		peer = r.RemoteAddr
	}
	peerIP, parseErr := netip.ParseAddr(strings.Trim(strings.TrimSpace(peer), "[]"))
	if parseErr == nil {
		peer = peerIP.Unmap().String()
	}
	client = peer
	forwardedLines := r.Header.Values("X-Forwarded-For")
	if !peerIP.IsValid() || !isTrustedProxyAddr(peerIP, trusted) || len(forwardedLines) == 0 {
		return peer, client
	}
	totalLen := 0
	for i, line := range forwardedLines {
		if i > 0 {
			totalLen += 2
		}
		totalLen += len(line)
		if totalLen > maxXForwardedForBytes {
			return peer, peer
		}
	}
	resolved := peer
	for lineIdx := len(forwardedLines) - 1; lineIdx >= 0; lineIdx-- {
		chain := strings.Split(forwardedLines[lineIdx], ",")
		for hopIdx := len(chain) - 1; hopIdx >= 0; hopIdx-- {
			hopIP, hopErr := netip.ParseAddr(strings.TrimSpace(chain[hopIdx]))
			if hopErr != nil || hopIP.Zone() != "" {
				return peer, peer
			}
			resolved = hopIP.Unmap().String()
			if !isTrustedProxyAddr(hopIP, trusted) {
				return peer, resolved
			}
		}
	}
	return peer, resolved
}

func requestOriginFields(r *http.Request, peer, client string) []any {
	ua := r.UserAgent()
	if len(ua) > 512 {
		ua = strings.ToValidUTF8(ua[:512], "")
	}
	ua = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, ua)
	trace := r.Header.Get("Traceparent")
	match := traceparentPattern.FindStringSubmatch(trace)
	if match == nil || match[1] == strings.Repeat("0", 32) || match[2] == strings.Repeat("0", 16) {
		trace = ""
	}
	return []any{"user_agent", ua, "peer_ip", peer, "client_ip", client, "traceparent", trace}
}

const maxRequestIDLength = 128

// isValidRequestID enforces the OpenAPI AgentApiError.request_id contract
// (^[A-Za-z0-9._:-]{1,128}$), rejecting path separators, whitespace, control
// characters, and oversized caller-supplied correlation IDs.
func isValidRequestID(value string) bool {
	if len(value) == 0 || len(value) > maxRequestIDLength {
		return false
	}
	for i := 0; i < len(value); i++ {
		b := value[i]
		isAlphaNum := (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
		if !isAlphaNum && b != '.' && b != '_' && b != ':' && b != '-' {
			return false
		}
	}
	return true
}

func (a *App) requestContext() gin.HandlerFunc {
	trusted := make([]netip.Prefix, 0, len(a.cfg.TrustedProxies))
	for _, value := range a.cfg.TrustedProxies {
		prefix, err := netip.ParsePrefix(strings.TrimSpace(value))
		if err != nil {
			panic("invalid http.trusted_proxies CIDR")
		}
		trusted = append(trusted, prefix)
	}
	return func(c *gin.Context) {
		requestID := c.GetHeader("X-Request-ID")
		if !isValidRequestID(requestID) {
			requestID = idgen.New("request")
		}
		c.Set("request_id", requestID)
		c.Header("X-Request-ID", requestID)
		peer, client := clientAddress(c.Request, trusted)
		c.Set(clientAddressKey, client)
		started := time.Now()
		c.Next()
		duration := time.Since(started)
		fields := []any{"request_id", requestID, "method", c.Request.Method, "path", c.Request.URL.Path,
			"duration_ms", duration.Milliseconds()}
		fields = append(fields, requestOriginFields(c.Request, peer, client)...)
		if timings, ok := c.Get("message_read"); ok {
			fields = append(fields, "message_read", timings)
		}
		if c.GetBool("request_canceled") && !c.Writer.Written() {
			a.logger.Info("http request", append(fields, "outcome", "request_canceled")...)
			return
		}
		status := c.Writer.Status()
		if level, ok := httpRequestLogLevel(c.Request.Method, c.Request.URL.Path, status, duration); ok {
			a.logger.Log(c.Request.Context(), level, "http request", append(fields, "status", status)...)
		}
	}
}

func hasURLNULOrInvalidUTF8(s string) bool {
	return strings.ContainsRune(s, 0) || !utf8.ValidString(s)
}

func requestURLHasNULOrInvalidUTF8(u *url.URL, params gin.Params) bool {
	if u != nil {
		if hasURLNULOrInvalidUTF8(u.Path) || hasURLNULOrInvalidUTF8(u.RawPath) || hasURLNULOrInvalidUTF8(u.Fragment) {
			return true
		}
		if u.RawQuery != "" {
			if hasURLNULOrInvalidUTF8(u.RawQuery) {
				return true
			}
			if strings.ContainsRune(u.RawQuery, '%') {
				values, _ := url.ParseQuery(u.RawQuery)
				for k, vs := range values {
					if hasURLNULOrInvalidUTF8(k) {
						return true
					}
					for _, v := range vs {
						if hasURLNULOrInvalidUTF8(v) {
							return true
						}
					}
				}
			}
		}
	}
	for _, p := range params {
		if hasURLNULOrInvalidUTF8(p.Value) {
			return true
		}
	}
	return false
}

// rejectURLNULMiddleware rejects requests whose URL path, route params, or
// decoded query parameters contain NUL bytes or invalid UTF-8 before handlers
// pass them to PostgreSQL (SQLSTATE 22021).
func (a *App) rejectURLNULMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if !requestURLHasNULOrInvalidUTF8(c.Request.URL, c.Params) {
			c.Next()
			return
		}
		if _, exists := c.Get("request_id"); !exists {
			c.Set("request_id", "")
		}
		path := ""
		if c.Request.URL != nil {
			path = c.Request.URL.Path
		}
		switch {
		case strings.HasPrefix(path, "/api/agent/"):
			a.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Request URL contains invalid characters")
		case strings.HasPrefix(path, "/internal/mcp/"):
			a.writeMcpContextError(c, http.StatusBadRequest, teamhubinternal.McpContextErrorCodeInvalidRequest, "Request URL contains invalid characters")
		case strings.HasPrefix(path, "/internal/voice/"):
			c.JSON(http.StatusBadRequest, teamhubinternal.VoiceError{Code: "INVALID_REQUEST", Message: "Request URL contains invalid characters"})
		default:
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Request URL contains invalid characters")
		}
		c.Abort()
	}
}

const slowPollingRequestThreshold = 500 * time.Millisecond

func isHighFrequencyPollPath(path string) bool {
	if path == "/v0/local/network-activity" {
		return true
	}
	rest, ok := strings.CutPrefix(path, "/v0/tenants/")
	if !ok {
		return false
	}
	tenantID, tail, ok := strings.Cut(rest, "/")
	if !ok || tenantID == "" {
		return false
	}
	switch tail {
	case "room-activity", "agent-availability", "side-chats", "inbox/needs-you":
		return true
	default:
		return false
	}
}

func httpRequestLogLevel(method, path string, status int, duration time.Duration) (slog.Level, bool) {
	if !shouldLogHTTPRequest(path, status) {
		return 0, false
	}
	if method == http.MethodGet &&
		isHighFrequencyPollPath(path) &&
		status >= http.StatusOK && status < http.StatusMultipleChoices &&
		duration < slowPollingRequestThreshold {
		return slog.LevelDebug, true
	}
	return slog.LevelInfo, true
}

func shouldLogHTTPRequest(path string, status int) bool {
	if strings.HasPrefix(path, "/v0/document-previews/") {
		return false
	}
	switch path {
	case "/v0/task-execution-claims":
		return status != http.StatusNoContent
	default:
		return true
	}
}

func (a *App) requireSession() gin.HandlerFunc {
	return func(c *gin.Context) {
		resolved, ok, err := a.optionalPrincipal(c)
		if err != nil {
			a.internalError(c, "load session", err)
			c.Abort()
			return
		}
		if !ok {
			a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "authentication is invalid or expired")
			c.Abort()
			return
		}
		if a.cfg.Enterprise.Mode && a.enterprise != nil {
			pm, err := a.enterprise.ResolvePrincipalMembership(c.Request.Context(), resolved.Session.HumanTenantID, resolved.Session.AccountID)
			if err != nil {
				a.writeEnterpriseError(c, "resolve enterprise membership", err)
				c.Abort()
				return
			}
			resolved.OrgID = pm.OrgID
			resolved.OrgRole = pm.Role
			resolved.OrgDepartment = pm.Department
			resolved.MemberStatus = pm.Status
		}
		c.Set(principalKey, resolved)
		if a.cfg.Enterprise.Mode && a.enterprise != nil {
			if !a.enforceEnterprisePublicRouteAccess(c, resolved) {
				return
			}
		}
		c.Request = c.Request.WithContext(a.activity.context(c.Request.Context(), networkactivity.Scope{Owner: resolved.Session.AccountID}))
		c.Next()
	}
}

// requireLocalControlOrSession guards loopback-only local control endpoints
// (/v0/local/airgap, /v0/local/runtime-modules). It refuses non-loopback or
// forwarded traffic with 403, then accepts either Desktop's derived
// TeamHubInternalToken bearer credential or an active browser session cookie.
func (a *App) requireLocalControlOrSession() gin.HandlerFunc {
	sessionCheck := a.requireSession()
	return func(c *gin.Context) {
		if !localDisplay(c.Request) {
			a.writeError(c, http.StatusForbidden, "FORBIDDEN", "Local runtime controls are available on this computer only")
			c.Abort()
			return
		}
		if a.cfg.TeamHubInternalToken != "" {
			if token, ok := strictAgentBearer(c); ok &&
				subtle.ConstantTimeCompare([]byte(token), []byte(a.cfg.TeamHubInternalToken)) == 1 {
				c.Next()
				return
			}
		}
		sessionCheck(c)
	}
}

// requireSessionOrLocalControl accepts Desktop's derived TeamHubInternalToken
// bearer credential on loopback local-display calls, and otherwise requires a
// standard human session.
func (a *App) requireSessionOrLocalControl() gin.HandlerFunc {
	sessionCheck := a.requireSession()
	return func(c *gin.Context) {
		if a.cfg.TeamHubInternalToken != "" && localDisplay(c.Request) {
			if token, ok := strictAgentBearer(c); ok &&
				subtle.ConstantTimeCompare([]byte(token), []byte(a.cfg.TeamHubInternalToken)) == 1 {
				c.Next()
				return
			}
		}
		sessionCheck(c)
	}
}

func (a *App) enforceEnterpriseSessionLifetime(
	ctx context.Context,
	digest []byte,
	session store.GetActiveSessionRow,
	persistClamp bool,
) (store.GetActiveSessionRow, bool, error) {
	maxLifetime, capped, err := a.enterpriseSessionMaxLifetimeForTenant(ctx, session.AccountID, session.HumanTenantID)
	if err != nil {
		return store.GetActiveSessionRow{}, false, err
	}
	if !capped {
		return session, true, nil
	}
	if maxLifetime <= 0 {
		return store.GetActiveSessionRow{}, false, errors.New("enterprise session lifetime cap must be positive")
	}
	if !session.CreatedAt.Valid {
		return store.GetActiveSessionRow{}, false, nil
	}
	now := a.enterprise.Now()
	createdAt := session.CreatedAt.Time.UTC()
	effectiveCap := createdAt.Add(maxLifetime)
	if nowCap := now.Add(maxLifetime); nowCap.Before(effectiveCap) && nowCap.After(createdAt) {
		effectiveCap = nowCap
	}
	if persistClamp && a.sessions != nil && a.sessions.Configured() && len(digest) > 0 &&
		(!session.ExpiresAt.Valid || session.ExpiresAt.Time.UTC().After(effectiveCap)) {
		clampedAt, updated, clampErr := a.sessions.ClampExpiry(ctx, digest, maxLifetime)
		if clampErr != nil {
			return store.GetActiveSessionRow{}, false, clampErr
		}
		if updated {
			session.ExpiresAt = pgtype.Timestamptz{Time: clampedAt, Valid: true}
		}
	}
	if !effectiveCap.After(now) {
		return store.GetActiveSessionRow{}, false, nil
	}
	if !session.ExpiresAt.Valid || session.ExpiresAt.Time.UTC().After(effectiveCap) {
		session.ExpiresAt = pgtype.Timestamptz{Time: effectiveCap, Valid: true}
	}
	if !session.ExpiresAt.Time.UTC().After(now) {
		return store.GetActiveSessionRow{}, false, nil
	}
	return session, true, nil
}

func (a *App) validateStreamSession(ctx context.Context, digest []byte) (store.GetActiveSessionRow, string, error) {
	sess, err := a.activeStreamSession(ctx, digest)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return store.GetActiveSessionRow{}, "SESSION_EXPIRED", nil
		}
		return store.GetActiveSessionRow{}, "", err
	}
	if a.cfg.Enterprise.Mode && a.enterprise != nil && strings.TrimSpace(sess.AccountID) != "" {
		if _, mErr := a.enterprise.ResolvePrincipalMembership(ctx, sess.HumanTenantID, sess.AccountID); mErr != nil {
			if errors.Is(mErr, ent.ErrMemberOffboarded) || errors.Is(mErr, ent.ErrMemberSuspended) {
				return store.GetActiveSessionRow{}, "SESSION_EXPIRED", nil
			}
			return store.GetActiveSessionRow{}, "", mErr
		}
	}
	return sess, "", nil
}

func (a *App) streamSessionInvalidationCode(ctx context.Context, digest []byte) (string, error) {
	_, code, err := a.validateStreamSession(ctx, digest)
	return code, err
}

func (a *App) optionalPrincipal(c *gin.Context) (principal, bool, error) {
	if digest, ok := mobilegateway.PhoneSession(c.Request.Context()); ok {
		return a.principalForDigest(c, digest)
	}
	value, err := c.Cookie(a.cfg.CookieName)
	if err != nil {
		return principal{}, false, nil //nolint:nilerr // an unreadable or malformed session cookie means an anonymous request
	}
	token, err := hex.DecodeString(value)
	if err != nil || len(token) != 32 {
		return principal{}, false, nil //nolint:nilerr // an unreadable or malformed session cookie means an anonymous request
	}
	return a.principalForDigest(c, tokenDigest(token))
}

// principalForDigest loads the live Session a token digest names: a browser
// cookie's digest, or a Paired Phone's device Session the Mobile Gateway
// attached in process.
func (a *App) principalForDigest(c *gin.Context, digest []byte) (principal, bool, error) {
	ctx := c.Request.Context()
	if a.sessionLoaderOverride != nil {
		session, err := a.sessionLoaderOverride(ctx, digest)
		if errors.Is(err, pgx.ErrNoRows) {
			return principal{}, false, nil
		}
		if err != nil {
			return principal{}, false, err
		}
		session, alive, err := a.enforceEnterpriseSessionLifetime(ctx, digest, session, false)
		if err != nil {
			return principal{}, false, err
		}
		if !alive {
			return principal{}, false, nil
		}
		return principal{Session: session, Token: digest}, true, nil
	}
	if a.sessions == nil {
		return principal{}, false, nil
	}
	session, err := a.sessions.Active(ctx, digest)
	if errors.Is(err, pgx.ErrNoRows) {
		return principal{}, false, nil
	}
	if err != nil {
		return principal{}, false, err
	}
	session, alive, err := a.enforceEnterpriseSessionLifetime(ctx, digest, session, true)
	if err != nil {
		return principal{}, false, err
	}
	if !alive {
		return principal{}, false, nil
	}
	return principal{Session: session, Token: digest}, true, nil
}

func (a *App) requireAgentService() gin.HandlerFunc {
	return a.requireInternalBearer(
		"AGENT_API_UNAVAILABLE",
		"Agent service authentication is not configured",
		"Agent service authentication is invalid",
	)
}

func (a *App) requireMemoryService() gin.HandlerFunc {
	return a.requireInternalBearer(
		"MEMORY_API_UNAVAILABLE",
		"Memory service authentication is not configured",
		"Memory service authentication is invalid",
	)
}

func (a *App) requireInternalBearer(unconfiguredCode, unconfiguredMessage, invalidMessage string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if a.cfg.TeamHubInternalToken == "" {
			a.writeError(c, http.StatusServiceUnavailable, unconfiguredCode, unconfiguredMessage)
			c.Abort()
			return
		}
		token, ok := strictAgentBearer(c)
		if !ok || subtle.ConstantTimeCompare([]byte(token), []byte(a.cfg.TeamHubInternalToken)) != 1 {
			a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", invalidMessage)
			c.Abort()
			return
		}
		c.Next()
	}
}

func currentPrincipal(c *gin.Context) principal {
	value, _ := c.Get(principalKey)
	return value.(principal)
}

func (a *App) log() *slog.Logger {
	if a.logger != nil {
		return a.logger
	}
	return slog.New(slog.DiscardHandler)
}

func (a *App) writeError(c *gin.Context, status int, code, message string) {
	// Both the health probe and DB-dependent handlers use this envelope.
	// Only consult the local supervisor after an actual database failure.
	if status == http.StatusServiceUnavailable && (code == "DATABASE_DISK_FULL" ||
		(code == "DATABASE_UNAVAILABLE" && a.postgresDiskFull())) {
		code = "DATABASE_DISK_FULL"
		message = "The disk is full. Free up disk space on the computer running LingerX, then restart the local service."
	}
	a.writeErrorWithDetails(c, status, code, message, nil)
}

func (a *App) writeErrorWithDetails(c *gin.Context, status int, code, message string, details []httpapi.ErrorDetail) {
	requestID, _ := c.Get("request_id")
	requestIDText, _ := requestID.(string)
	c.JSON(status, httpapi.ErrorResponse{Error: httpapi.Error{
		Code: code, Message: message, RequestId: requestIDText,
		Details: func() *[]httpapi.ErrorDetail {
			if len(details) == 0 {
				return nil
			}
			return &details
		}(),
	}})
}

func (a *App) writeRetryableError(c *gin.Context, status int, code, message string) {
	requestID, _ := c.Get("request_id")
	retryable := true
	c.JSON(status, httpapi.ErrorResponse{Error: httpapi.Error{
		Code: code, Message: message, RequestId: requestID.(string), Retryable: &retryable,
	}})
}

func parsePage(c *gin.Context) (cursor string, limit int32, ok bool) {
	cursor = c.Query("cursor")
	if len(cursor) > 1024 {
		return "", 0, false
	}
	limit = 50
	if raw := c.Query("limit"); raw != "" {
		value, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || value < 1 || value > 200 {
			return "", 0, false
		}
		limit = int32(value)
	}
	return cursor, limit, true
}

func tokenDigest(token []byte) []byte {
	digest := sha256.Sum256(token)
	return digest[:]
}
