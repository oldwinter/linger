package app

import (
	"errors"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func previewLinkTTL(cfg config.Config) time.Duration {
	if cfg.IsLocalInstallation() {
		return document.LocalPreviewLinkTTL
	}
	return document.PreviewLinkTTL
}

const documentPreviewCSP = "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline' https: data: blob:; style-src 'self' 'unsafe-inline' https:; img-src 'self' data: blob: https:; font-src 'self' data: https:; media-src 'self' blob: https:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'"

const isolatedDocumentPreviewCSPPrefix = "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors "

const documentPreviewPermissionsPolicy = "camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=(), bluetooth=(), interest-cohort=()"

func documentPreviewFrameAncestors(cfg config.Config, isolated bool) string {
	blockedPreviewOrigin := ""
	if cfg.HasDistinctDocumentPreviewOrigin() {
		if parsed, err := config.ParseOrigin(cfg.DocumentPreviewPublicOrigin); err == nil {
			blockedPreviewOrigin = parsed
		}
	}
	seen := make(map[string]struct{}, 2+len(cfg.CORSAllowedOrigins))
	ancestors := make([]string, 0, 2+len(cfg.CORSAllowedOrigins))
	if !isolated {
		// Non-isolated previews run inside `sandbox allow-scripts` (opaque
		// origin, no allow-same-origin) on TeamHub's main listener or behind a
		// same-origin reverse proxy. Including 'self' allows same-origin web
		// framing even when PublicWebURL/CORSAllowedOrigins are unset or
		// reached via a local proxy host, while still blocking third-party
		// clickjacking and sandboxed-to-sandboxed framing. Isolated preview
		// origins host unsandboxed documents across rooms/tenants and MUST
		// NEVER include 'self'.
		ancestors = append(ancestors, "'self'")
	}
	add := func(origin string) {
		if origin == "" || origin == blockedPreviewOrigin {
			return
		}
		if _, exists := seen[origin]; exists {
			return
		}
		seen[origin] = struct{}{}
		ancestors = append(ancestors, origin)
	}
	if webOrigin, err := config.ParseOrigin(cfg.PublicWebURL); err == nil {
		add(webOrigin)
	}
	for _, rawEntry := range cfg.CORSAllowedOrigins {
		parsedOrigins, err := config.ParseCORSAllowedOrigins(rawEntry)
		if err != nil {
			continue
		}
		for _, origin := range parsedOrigins {
			add(origin)
		}
	}
	if len(ancestors) == 0 {
		return "'none'"
	}
	return strings.Join(ancestors, " ")
}

func documentPreviewCSPForConfig(cfg config.Config, isolated bool) string {
	frameAncestors := documentPreviewFrameAncestors(cfg, isolated)
	if isolated {
		return isolatedDocumentPreviewCSPPrefix + frameAncestors
	}
	return documentPreviewCSP + "; frame-ancestors " + frameAncestors
}

func (a *App) createDocumentPreviewSession(c *gin.Context) {
	principal := currentPrincipal(c)
	link, err := a.documentPreviews.Create(
		c.Request.Context(), principal.Session.AccountID, principal.Session.ID, c.Param("documentVersionId"),
	)
	switch {
	case errors.Is(err, document.ErrPreviewNotFound):
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Document Version was not found")
		return
	case errors.Is(err, document.ErrInvalidPath):
		a.writeError(c, http.StatusConflict, "DOCUMENT_PREVIEW_INVALID_PATH", "Document preview file name is an unsupported path")
		return
	case err != nil:
		a.internalError(c, "create Document preview link", err)
		return
	}
	c.JSON(http.StatusCreated, httpapi.DocumentPreviewSession{
		PreviewUrl: link.PreviewURL, ExpiresAt: link.ExpiresAt,
	})
}

func (a *App) serveDocumentPreview(c *gin.Context) {
	// The main HTTP listener always serves previews inside an opaque sandbox.
	// Reverse proxies (including apps/web/static-host.mjs) forward /v0 and
	// rewrite Host to the upstream TeamHub host, so relaxing headers on the
	// main listener would risk serving unsandboxed HTML on the authenticated
	// Web origin. Only the dedicated preview listener relaxes sandbox headers.
	a.serveDocumentPreviewWithIsolation(c, false)
}

func (a *App) headDocumentPreview(c *gin.Context) {
	a.headDocumentPreviewWithIsolation(c, false)
}

func (a *App) serveIsolatedDocumentPreview(c *gin.Context) {
	a.serveDocumentPreviewWithIsolation(c, a.dedicatedListenerServesIsolatedPreview(c.Request))
}

func (a *App) headIsolatedDocumentPreview(c *gin.Context) {
	a.headDocumentPreviewWithIsolation(c, a.dedicatedListenerServesIsolatedPreview(c.Request))
}

const documentPreviewTokenDomain = "teamhub/document-preview/v1"

type documentPreviewTokenClaims struct {
	AccountID string `json:"a"`
	SessionID string `json:"s"`
	VersionID string `json:"v"`
	ExpiresAt int64  `json:"e"`
}

func (a *App) ensureDocumentPreviewSessionAllowed(c *gin.Context, token string) bool {
	if a == nil || !a.cfg.Enterprise.Mode {
		return true
	}
	if a.enterprise == nil {
		a.internalError(c, "resolve Document preview", errors.New("enterprise service is not configured"))
		return false
	}
	if !a.enterprise.ModeEnabled() {
		return true
	}
	if len(a.signingKey) == 0 {
		c.Status(http.StatusNotFound)
		return false
	}
	var signed documentPreviewTokenClaims
	now := a.enterprise.Now()
	if !secretbox.Verify(a.signingKey, documentPreviewTokenDomain, token, &signed) ||
		signed.AccountID == "" || signed.SessionID == "" || signed.VersionID == "" ||
		now.Unix() >= signed.ExpiresAt {
		c.Status(http.StatusNotFound)
		return false
	}
	ctx := c.Request.Context()
	maxLifetime, capped, err := a.enterpriseSessionMaxLifetime(ctx, signed.AccountID)
	if err != nil {
		if !a.writeDatabaseFailure(c, "resolve Document preview", err) {
			a.internalError(c, "resolve Document preview", err)
		}
		return false
	}
	if !capped {
		return true
	}
	if maxLifetime <= 0 || a.sessions == nil || !a.sessions.Configured() {
		c.Status(http.StatusNotFound)
		return false
	}
	createdAt, expiresAt, revoked, err := a.sessions.BoundsByID(ctx, signed.SessionID, signed.AccountID)
	if errors.Is(err, pgx.ErrNoRows) {
		c.Status(http.StatusNotFound)
		return false
	}
	if err != nil {
		if !a.writeDatabaseFailure(c, "resolve Document preview", err) {
			a.internalError(c, "resolve Document preview", err)
		}
		return false
	}
	if revoked || !expiresAt.After(now) {
		c.Status(http.StatusNotFound)
		return false
	}
	effectiveCap := createdAt.Add(maxLifetime)
	if nowCap := now.Add(maxLifetime); nowCap.Before(effectiveCap) && nowCap.After(createdAt) {
		effectiveCap = nowCap
	}
	if !effectiveCap.After(now) {
		c.Status(http.StatusNotFound)
		return false
	}
	return true
}

func (a *App) serveDocumentPreviewWithIsolation(c *gin.Context, isolated bool) {
	if !a.ensureDocumentPreviewSessionAllowed(c, c.Param("token")) {
		return
	}
	file, err := a.documentPreviews.Resolve(c.Request.Context(), c.Param("token"), c.Param("previewPath"))
	if err != nil {
		if !a.writeDatabaseFailure(c, "resolve Document preview", err) {
			c.Status(http.StatusNotFound)
		}
		return
	}
	headerWriter := a.writeDocumentPreviewHeaders
	if isolated {
		headerWriter = a.writeIsolatedDocumentPreviewHeaders
	}
	a.writeImmutableObjectContentWithHeaders(c, immutableObjectContent{
		filename: file.Filename, mediaType: file.MediaType, objectKey: file.ObjectKey,
		sha256: file.SHA256, sizeBytes: file.SizeBytes,
	}, headerWriter)
}

func (a *App) headDocumentPreviewWithIsolation(c *gin.Context, isolated bool) {
	if !a.ensureDocumentPreviewSessionAllowed(c, c.Param("token")) {
		return
	}
	file, err := a.documentPreviews.Resolve(c.Request.Context(), c.Param("token"), c.Param("previewPath"))
	if err != nil {
		if !a.writeDatabaseFailure(c, "resolve Document preview", err) {
			c.Status(http.StatusNotFound)
		}
		return
	}
	a.writeDocumentPreviewHeadersForMode(c, immutableObjectContent{
		filename: file.Filename, mediaType: file.MediaType, objectKey: file.ObjectKey,
		sha256: file.SHA256, sizeBytes: file.SizeBytes,
	}, isolated)
	c.Status(http.StatusOK)
}

// dedicatedListenerServesIsolatedPreview returns true only when an isolated
// preview origin is configured AND the incoming request Host matches that
// configured preview authority. Requests reaching the dedicated socket through
// another hostname alias (for example `localhost:<preview-port>` when the
// configured preview origin is `http://127.0.0.1:<preview-port>`) fail closed
// and retain the opaque sandbox headers.
func (a *App) dedicatedListenerServesIsolatedPreview(r *http.Request) bool {
	if !a.cfg.DocumentPreviewOriginIsIsolated() {
		return false
	}
	return requestHostMatchesOrigin(r, a.cfg.DocumentPreviewPublicOrigin)
}

func requestHostMatchesOrigin(r *http.Request, origin string) bool {
	if r == nil || r.Host == "" {
		return false
	}
	parsedOrigin, err := url.Parse(origin)
	if err != nil || parsedOrigin.Host == "" {
		return false
	}
	reqHost, reqPort, hasPort, ok := splitRequestHostPort(r.Host)
	if !ok {
		return false
	}
	// Reject trailing DNS root dots on incoming Host headers so the dedicated
	// preview listener never relaxes sandbox CSP for trailing-dot host aliases
	// and same-origin Host matching stays fail-closed.
	if strings.HasSuffix(reqHost, ".") {
		return false
	}
	originHost := config.NormalizeHostname(parsedOrigin.Hostname())
	reqHost = config.NormalizeHostname(reqHost)
	if reqHost == "" || originHost == "" || reqHost != originHost {
		return false
	}
	defaultPort := "80"
	if strings.EqualFold(parsedOrigin.Scheme, "https") {
		defaultPort = "443"
	}
	effectiveOriginPort := parsedOrigin.Port()
	if effectiveOriginPort != "" {
		strictOriginPort, portOK := config.ParseStrictPort(effectiveOriginPort)
		if !portOK {
			return false
		}
		effectiveOriginPort = strictOriginPort
	} else {
		effectiveOriginPort = defaultPort
	}
	effectiveReqPort := defaultPort
	if hasPort {
		effectiveReqPort = reqPort
	}
	return effectiveReqPort == effectiveOriginPort
}

func splitRequestHostPort(rawHost string) (host, port string, hasPort, ok bool) {
	if rawHost == "" || strings.ContainsFunc(rawHost, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
		return "", "", false, false
	}
	if h, p, err := net.SplitHostPort(rawHost); err == nil {
		strictPort, portOK := config.ParseStrictPort(p)
		if !portOK {
			return "", "", false, false
		}
		if strings.HasPrefix(rawHost, "[") {
			if strings.ContainsAny(h, "[]") {
				return "", "", false, false
			}
			addr, addrErr := netip.ParseAddr(h)
			if addrErr != nil || !addr.Is6() || addr.Zone() != "" || addr.Is4In6() {
				return "", "", false, false
			}
		}
		return h, strictPort, true, true
	}
	if strings.HasPrefix(rawHost, "[") || strings.HasSuffix(rawHost, "]") {
		if !strings.HasPrefix(rawHost, "[") || !strings.HasSuffix(rawHost, "]") {
			return "", "", false, false
		}
		inner := rawHost[1 : len(rawHost)-1]
		addr, addrErr := netip.ParseAddr(inner)
		if addrErr != nil || !addr.Is6() || addr.Zone() != "" || addr.Is4In6() {
			return "", "", false, false
		}
		return inner, "", false, true
	}
	if strings.Contains(rawHost, ":") {
		// Unbracketed colon that failed SplitHostPort is malformed.
		return "", "", false, false
	}
	return rawHost, "", false, true
}

func (a *App) writeDocumentPreviewHeaders(c *gin.Context, content immutableObjectContent) {
	a.writeDocumentPreviewHeadersForMode(c, content, false)
}

func (a *App) writeIsolatedDocumentPreviewHeaders(c *gin.Context, content immutableObjectContent) {
	a.writeDocumentPreviewHeadersForMode(c, content, true)
}

func (a *App) writeDocumentPreviewHeadersForMode(c *gin.Context, content immutableObjectContent, isolated bool) {
	var cfg config.Config
	if a != nil {
		cfg = a.cfg
	}
	writeDocumentPreviewHeadersWithConfig(c, content, cfg, isolated)
}

func writeDocumentPreviewHeaders(c *gin.Context, content immutableObjectContent) {
	writeDocumentPreviewHeadersWithConfig(c, content, config.Config{}, false)
}

func writeIsolatedDocumentPreviewHeaders(c *gin.Context, content immutableObjectContent) {
	writeDocumentPreviewHeadersWithConfig(c, content, config.Config{}, true)
}

func writeDocumentPreviewHeadersForMode(c *gin.Context, content immutableObjectContent, isolated bool) {
	writeDocumentPreviewHeadersWithConfig(c, content, config.Config{}, isolated)
}

func writeDocumentPreviewHeadersWithConfig(c *gin.Context, content immutableObjectContent, cfg config.Config, isolated bool) {
	disposition := mime.FormatMediaType("inline", map[string]string{"filename": content.filename})
	if disposition == "" {
		disposition = "inline"
	}
	sendAsStored(c)
	c.Header("Accept-Ranges", "bytes")
	c.Header("ETag", `"`+content.sha256+`"`)
	previewMediaType := content.mediaType
	if mediaType, params, err := mime.ParseMediaType(previewMediaType); err == nil {
		// Match the Web preview policy for generic HTML uploads without changing downloads.
		extension := strings.ToLower(path.Ext(content.filename))
		if mediaType == "application/octet-stream" && (extension == ".html" || extension == ".htm") {
			mediaType = "text/html"
		}
		if mediaType == "text/html" {
			// HTML fragments may have neither a BOM nor an encoding declaration.
			if params["charset"] == "" {
				params["charset"] = "utf-8"
			}
			previewMediaType = mime.FormatMediaType(mediaType, params)
		}
	}
	c.Header("Content-Type", previewMediaType)
	c.Header("Content-Disposition", disposition)
	c.Header("Content-Length", strconv.FormatInt(content.sizeBytes, 10))
	c.Header("Cache-Control", "private, no-store")
	// Keep Access-Control-Allow-Origin: null (without credentials) so sandboxed
	// iframe previews can load ES module siblings, and keep cross-origin CORP so
	// Markdown previews on the main Web origin can embed sibling images. Always
	// enforce COOP, Referrer-Policy, nosniff, Permissions-Policy, and a
	// defense-in-depth Content-Security-Policy (including frame-ancestors) even
	// when serving from a dedicated isolated preview origin.
	c.Writer.Header().Del("Access-Control-Allow-Credentials")
	c.Header("Access-Control-Allow-Origin", "null")
	c.Header("Cross-Origin-Opener-Policy", "same-origin")
	c.Header("Cross-Origin-Resource-Policy", "cross-origin")
	c.Header("Referrer-Policy", "no-referrer")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Permissions-Policy", documentPreviewPermissionsPolicy)
	c.Header("Content-Security-Policy", documentPreviewCSPForConfig(cfg, isolated))
}
