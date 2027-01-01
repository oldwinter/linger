package privacy

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

const maxReadOnlyBodyConsecutiveEmptyReads = 100

// httpBoundaryResult captures the outcome of transport-level Airlock checks.
type httpBoundaryResult struct {
	inspected    *inspectedRequest
	rej          *airlockRejection
	bodyConsumed bool
	closeConn    bool
	ctxErr       error
	peekDone     <-chan struct{}
}

type onceReadCloser struct {
	io.Reader
	closeFn func() error
}

func (o *onceReadCloser) Close() error {
	return o.closeFn()
}

// detachedCloseBody guards an inbound net/http.Server request body passed into
// httputil.ReverseProxy so early-rejection Close calls in ReverseProxy or
// AirlockRoundTripper do not synchronously close net/http's server body and
// trigger transfer.go's 256 KiB drain before Connection: close is flushed.
// Reads after Close return http.ErrBodyReadAfterClose, while net/http.Server
// retains ownership of the underlying request body and closes it in
// finishRequest after writing the response.
type detachedCloseBody struct {
	rc     io.ReadCloser
	closed atomic.Bool
}

func (b *detachedCloseBody) Read(p []byte) (int, error) {
	if b.closed.Load() {
		return 0, http.ErrBodyReadAfterClose
	}
	return b.rc.Read(p)
}

func (b *detachedCloseBody) Close() error {
	b.closed.Store(true)
	return nil
}

// DetachServerProxyRequestBody returns a shallow clone of r whose non-empty
// request body is wrapped so httputil.ReverseProxy and http.RoundTripper
// early-rejection Close calls do not synchronously close net/http.Server's
// underlying request body before Connection: close is flushed. It is a no-op
// for nil, http.NoBody, zero-length unframed, or already-detached bodies.
func DetachServerProxyRequestBody(r *http.Request) *http.Request {
	if r == nil || r.Body == nil || r.Body == http.NoBody {
		return r
	}
	if r.ContentLength == 0 && len(r.TransferEncoding) == 0 {
		return r
	}
	if _, ok := r.Body.(*detachedCloseBody); ok {
		return r
	}
	cp := *r
	cp.Body = &detachedCloseBody{rc: r.Body}
	return &cp
}

// roundTripBodyGuard enforces Go's http.RoundTripper contract: caller req.Body
// is never mutated and is closed exactly once on every non-passthrough exit,
// except when wrapping a raw live net/http.Server body directly (where
// net/http.Server owns Close in finishRequest after flushing Connection: close).
type roundTripBodyGuard struct {
	orig            io.ReadCloser
	once            sync.Once
	handedToNxt     bool
	skipCloseOnExit bool
}

func newRoundTripBodyGuard(req *http.Request) *roundTripBodyGuard {
	if req == nil {
		return &roundTripBodyGuard{}
	}
	_, detached := req.Body.(*detachedCloseBody)
	return &roundTripBodyGuard{
		orig:            req.Body,
		skipCloseOnExit: !detached && req.Context().Value(http.ServerContextKey) != nil,
	}
}

func (g *roundTripBodyGuard) closeOnce() error {
	if g == nil || g.orig == nil || g.skipCloseOnExit {
		return nil
	}
	var err error
	g.once.Do(func() { err = g.orig.Close() })
	return err
}

func (g *roundTripBodyGuard) releaseIfOwned() {
	if g == nil || g.handedToNxt {
		return
	}
	_ = g.closeOnce()
}

func (g *roundTripBodyGuard) shallowRequestWithManagedBody(req *http.Request) *http.Request {
	if g == nil || g.orig == nil {
		return req
	}
	cp := *req
	cp.Body = &onceReadCloser{Reader: g.orig, closeFn: g.closeOnce}
	return &cp
}

func (g *roundTripBodyGuard) cloneForPassthrough(req *http.Request, bodyConsumed bool) *http.Request {
	outReq := clonePassthroughRequest(req, bodyConsumed)
	if bodyConsumed {
		_ = g.closeOnce()
		return outReq
	}
	g.handedToNxt = true
	return outReq
}

func (g *roundTripBodyGuard) abortPeek(boundary httpBoundaryResult) error {
	_ = g.closeOnce()
	if boundary.peekDone != nil {
		<-boundary.peekDone
	}
	return boundary.ctxErr
}

func clonePassthroughRequest(r *http.Request, bodyConsumed bool) *http.Request {
	outReq := r.Clone(r.Context())
	outReq.Header.Del(HeaderSessionID)
	outReq.Header.Del(HeaderDecisionChoice)
	outReq.Header.Del("Trailer")
	outReq.Trailer = nil
	if bodyConsumed {
		outReq.Body = http.NoBody
		outReq.ContentLength = 0
		outReq.GetBody = nil
		outReq.TransferEncoding = nil
	} else if outReq.Body == nil || outReq.Body == http.NoBody {
		outReq.TransferEncoding = nil
	}
	return outReq
}

func cloneRewrittenRequest(r *http.Request, rewrittenBody []byte) *http.Request {
	outReq := r.Clone(r.Context())
	outReq.Header.Del(HeaderSessionID)
	outReq.Header.Del(HeaderDecisionChoice)
	outReq.Header.Del("Accept-Encoding")
	outReq.Header.Del("Trailer")
	outReq.Trailer = nil
	outReq.TransferEncoding = nil
	outReq.Body = io.NopCloser(bytes.NewReader(rewrittenBody))
	outReq.ContentLength = int64(len(rewrittenBody))
	outReq.Header.Set("Content-Length", strconv.Itoa(len(rewrittenBody)))
	return outReq
}

// hasNonEmptyContentEncoding inspects every Content-Encoding header value so
// multi-value headers with a blank first entry (e.g. "" followed by "identity")
// cannot bypass Airlock's compressed-body fail-closed gate.
func hasNonEmptyContentEncoding(hdr http.Header) bool {
	for _, val := range hdr.Values("Content-Encoding") {
		if strings.TrimSpace(val) != "" {
			return true
		}
	}
	return false
}

type readOnlyBodyPeekResult struct {
	n   int
	err error
}

// mayHaveUnreadRequestBody reports whether r may still carry unread body bytes
// on the wire so early HTTP rejections can set Connection: close before
// WriteHeader and skip net/http's pre-reply body drain loop.
func mayHaveUnreadRequestBody(r *http.Request) bool {
	return r != nil && (r.ContentLength != 0 || len(r.TransferEncoding) > 0 || (r.Body != nil && r.Body != http.NoBody))
}

// isInboundServerOrigin reports whether r carries exported net/http server-request
// markers (a live http.Server context or inbound RemoteAddr/RequestURI).
func isInboundServerOrigin(r *http.Request) bool {
	if r == nil {
		return false
	}
	return r.Context().Value(http.ServerContextKey) != nil || r.RemoteAddr != "" || r.RequestURI != ""
}

// isProxiedServerRequest reports whether an outbound RoundTrip request
// originated from an inbound server or httputil.ReverseProxy rather than an
// in-process HTTP client. It relies strictly on exported, Go-version-independent
// net/http request/context fields and our own detached body wrapper, with zero
// reflection on unexported stdlib types.
func isProxiedServerRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if isInboundServerOrigin(r) {
		return true
	}
	if _, ok := r.Body.(*detachedCloseBody); ok {
		return true
	}
	if trace := httptrace.ContextClientTrace(r.Context()); trace != nil && trace.Got1xxResponse != nil {
		return true
	}
	return false
}

// PrepareServerRequest enforces pre-proxy HTTP boundary invariants (protocol
// Upgrade rejection, HTTP/1.1 & HTTP/2 Trailer rejection, and framed read-only
// body blocking) before an HTTP server handler forwards a request into an
// httputil.ReverseProxy backed by t. It also binds a post-body inbound trailer
// observer on the returned request context so undeclared HTTP/2 trailing
// headers populated on origReq after ReverseProxy drains the body still fail
// closed inside AirlockRoundTripper, and detaches non-empty server request
// bodies so early rejections never trigger net/http's synchronous body drain.
func (t *AirlockRoundTripper) PrepareServerRequest(
	w http.ResponseWriter,
	origReq *http.Request,
	cleanReq *http.Request,
	target *url.URL,
) (*http.Request, bool) {
	if t == nil || t.core == nil || t.core.policy.Config().Mode == PolicyModeOff {
		return DetachServerProxyRequestBody(cleanReq), false
	}
	if w == nil || cleanReq == nil {
		return DetachServerProxyRequestBody(cleanReq), false
	}
	checkReq := origReq
	if checkReq == nil {
		checkReq = cleanReq
	}
	auditReq := auditRequestWithTarget(cleanReq, target)
	if len(checkReq.Header.Values("Upgrade")) > 0 || len(cleanReq.Header.Values("Upgrade")) > 0 {
		inspected, rej := t.core.buildGuardRejection(
			auditReq, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_UPGRADE_NOT_ALLOWED",
			"HTTP Upgrade requests are not permitted while Privacy Airlock is active.",
			"upgrade_not_allowed",
		)
		w.Header().Set("Connection", "close")
		t.core.writeRequestRejection(w, cleanReq, inspected, rej)
		return nil, true
	}
	if hasRequestTrailers(checkReq) || hasRequestTrailers(cleanReq) {
		inspected, rej := t.core.buildGuardRejection(
			auditReq, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED",
			"HTTP request trailers are not permitted while Privacy Airlock is active.",
			"trailer_not_allowed",
		)
		w.Header().Set("Connection", "close")
		t.core.writeRequestRejection(w, cleanReq, inspected, rej)
		return nil, true
	}
	if inspected, rej := t.core.inspectPreProxyBoundaryHeaders(checkReq, auditReq); rej != nil {
		w.Header().Set("Connection", "close")
		t.core.writeRequestRejection(w, cleanReq, inspected, rej)
		return nil, true
	}
	outReq, handled := t.PrepareServerReadOnlyRequest(w, cleanReq, target)
	if handled {
		return nil, true
	}
	if origReq != nil {
		ctx := withInboundTrailerCheck(outReq.Context(), func() bool {
			return len(origReq.Trailer) > 0
		})
		outReq = outReq.WithContext(ctx)
	}
	return DetachServerProxyRequestBody(outReq), false
}

func auditRequestWithTarget(r *http.Request, target *url.URL) *http.Request {
	if r == nil || target == nil || target.Host == "" {
		return r
	}
	cp := *r
	if r.URL != nil {
		u := *r.URL
		u.Scheme = target.Scheme
		u.Host = target.Host
		cp.URL = &u
	} else {
		u := *target
		cp.URL = &u
	}
	cp.Host = target.Host
	return &cp
}

// PrepareServerReadOnlyRequest enforces the Privacy Airlock read-only body
// boundary before an HTTP server handler forwards a GET, HEAD, or OPTIONS
// request into an httputil.ReverseProxy backed by t. Empty server requests
// (ContentLength == 0 and no Transfer-Encoding) are normalized on a shallow
// clone to http.NoBody without reading or mutating r. Framed or streaming
// read-only requests fail closed immediately with Connection: close and zero
// body reads using t's configured Airlock core (trusted session, target host
// classification, local/enterprise audit emission, reason headers, and
// structured error details) so a stalled read-only body never reaches
// ReverseProxy or RoundTrip.
func (t *AirlockRoundTripper) PrepareServerReadOnlyRequest(
	w http.ResponseWriter,
	r *http.Request,
	target *url.URL,
) (*http.Request, bool) {
	if t == nil || t.core == nil || t.core.policy.Config().Mode == PolicyModeOff {
		return r, false
	}
	if w == nil || r == nil || !isSafeReadOnlyMethod(r.Method) {
		return r, false
	}
	if r.ContentLength == 0 && len(r.TransferEncoding) == 0 {
		if r.Body != nil && r.Body != http.NoBody {
			cp := *r
			cp.Body = http.NoBody
			cp.ContentLength = 0
			cp.GetBody = nil
			return &cp, false
		}
		return r, false
	}
	if r.Context().Err() != nil {
		handleReadOnlyBodyTimeout(w, r, nil)
		return nil, true
	}
	auditReq := r
	if target != nil && target.Host != "" {
		cp := *r
		if r.URL != nil {
			u := *r.URL
			u.Scheme = target.Scheme
			u.Host = target.Host
			cp.URL = &u
		} else {
			u := *target
			cp.URL = &u
		}
		cp.Host = target.Host
		auditReq = &cp
	}
	inspected, rej := t.core.buildGuardRejection(
		auditReq, ProtocolUnknown, http.StatusForbidden,
		"PRIVACY_AIRLOCK_BODY_NOT_ALLOWED",
		"Read-only HTTP methods must not carry a request body while Privacy Airlock is active.",
		"readonly_method_body_not_allowed",
	)
	t.core.writeRequestRejection(w, r, inspected, rej)
	return nil, true
}

// checkReadOnlyBody checks whether a GET, HEAD, or OPTIONS request carries any
// non-empty request body bytes without mutating r.Body and while honoring
// r.Context() cancellation/deadlines on unknown-length streaming bodies.
// On a real net/http.Server (http.ServerContextKey != nil), empty read-only
// requests (ContentLength == 0 and no Transfer-Encoding, including HTTP/1.1
// headerless/CL=0, HTTP/2 END_STREAM, and middleware-wrapped CL=0 readers)
// pass immediately with consumedEOF=true so the downstream clone normalizes
// Body to http.NoBody without reading r.Body; any framed or chunked read-only
// body fails closed before peeking so ServeHTTP never spawns an uninterruptible
// Read goroutine, never mutates socket deadlines, and never triggers net/http's
// synchronous body.Close() drain loop.
func checkReadOnlyBody(isHandler bool, r *http.Request) (hasBody bool, consumedEOF bool, closeConn bool, peekDone <-chan struct{}, ctxErr error) {
	if r == nil || !isSafeReadOnlyMethod(r.Method) {
		return false, false, false, nil, nil
	}
	ctx := r.Context()
	isServer := isHandler && ctx.Value(http.ServerContextKey) != nil
	if isServer {
		if r.ContentLength == 0 && len(r.TransferEncoding) == 0 {
			return false, true, false, nil, nil
		}
		if err := ctx.Err(); err != nil {
			return false, false, true, nil, err
		}
		return true, false, true, nil, nil
	}
	if r.Body == nil || r.Body == http.NoBody {
		if r.ContentLength <= 0 && len(r.TransferEncoding) == 0 {
			return false, false, false, nil, nil
		}
		if err := ctx.Err(); err != nil {
			return false, false, false, nil, err
		}
		return true, false, false, nil, nil
	}
	if err := ctx.Err(); err != nil {
		return false, false, false, nil, err
	}
	if !isHandler {
		if isInboundServerOrigin(r) && r.ContentLength == 0 && len(r.TransferEncoding) == 0 {
			return false, true, false, nil, nil
		}
		if isProxiedServerRequest(r) {
			return true, false, true, nil, nil
		}
	}
	if r.ContentLength > 0 || len(r.TransferEncoding) > 0 {
		return true, false, false, nil, nil
	}
	body := r.Body
	resCh := make(chan readOnlyBodyPeekResult, 1)
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		var peek [1]byte
		for range maxReadOnlyBodyConsecutiveEmptyReads + 1 {
			if ctx.Err() != nil {
				resCh <- readOnlyBodyPeekResult{n: 0, err: ctx.Err()}
				return
			}
			n, err := body.Read(peek[:])
			if n > 0 || err != nil {
				resCh <- readOnlyBodyPeekResult{n: n, err: err}
				return
			}
		}
		resCh <- readOnlyBodyPeekResult{n: 0, err: io.ErrNoProgress}
	}()
	select {
	case res := <-resCh:
		<-doneCh
		if res.n > 0 {
			return true, false, false, nil, nil
		}
		if errors.Is(res.err, io.EOF) {
			return false, true, false, nil, nil
		}
		if err := ctx.Err(); err != nil {
			return false, false, false, nil, err
		}
		return true, false, false, nil, nil
	case <-ctx.Done():
		return false, false, false, doneCh, ctx.Err()
	}
}

// handleReadOnlyBodyTimeout aborts a stalled synthetic read-only body peek and
// returns HTTP 408 with Connection: close. Real net/http.Server requests never
// launch a peek goroutine (peekDone == nil), so r.Body.Close() is only ever
// called on non-server synthetic ResponseWriters, where it cancels the blocked
// Read and joins peekDone unconditionally before returning.
func handleReadOnlyBodyTimeout(w http.ResponseWriter, r *http.Request, peekDone <-chan struct{}) {
	w.Header().Set("Connection", "close")
	if peekDone != nil {
		if r != nil && r.Body != nil {
			_ = r.Body.Close()
		}
		<-peekDone
	}
	http.Error(w, "request canceled while inspecting payload", http.StatusRequestTimeout)
}

func (c *airlockCore) writeBoundaryRejection(w http.ResponseWriter, r *http.Request, boundary httpBoundaryResult) {
	if boundary.closeConn || (!boundary.bodyConsumed && mayHaveUnreadRequestBody(r)) {
		w.Header().Set("Connection", "close")
	}
	c.writeRejection(w, boundary.inspected, boundary.rej)
}

func (c *airlockCore) writeRequestRejection(w http.ResponseWriter, r *http.Request, inspected *inspectedRequest, rej *airlockRejection) {
	if mayHaveUnreadRequestBody(r) {
		w.Header().Set("Connection", "close")
	}
	c.writeRejection(w, inspected, rej)
}

func writeBadPayloadRejection(w http.ResponseWriter, r *http.Request) {
	if mayHaveUnreadRequestBody(r) {
		w.Header().Set("Connection", "close")
	}
	http.Error(w, "invalid privacy airlock payload", http.StatusBadRequest)
}

// guardHTTPBoundary enforces transport-level Privacy Airlock invariants across
// both AirlockHandler and AirlockRoundTripper: URL path segments, inference
// HTTP method rules, empty bodies on GET/HEAD/OPTIONS, query parameters, and
// non-credential HTTP request headers. It never mutates or closes r.Body.
func (c *airlockCore) guardHTTPBoundary(w http.ResponseWriter, r *http.Request) httpBoundaryResult {
	if r == nil {
		return httpBoundaryResult{}
	}
	if len(r.Header.Values("Upgrade")) > 0 {
		inspected, rej := c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_UPGRADE_NOT_ALLOWED",
			"HTTP Upgrade requests are not permitted while Privacy Airlock is active.",
			"upgrade_not_allowed",
		)
		return httpBoundaryResult{inspected: inspected, rej: rej, closeConn: true}
	}
	if hasRequestTrailers(r) {
		inspected, rej := c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_TRAILER_NOT_ALLOWED",
			"HTTP request trailers are not permitted while Privacy Airlock is active.",
			"trailer_not_allowed",
		)
		return httpBoundaryResult{inspected: inspected, rej: rej, closeConn: true}
	}
	if inspected, rej := c.inspectRequestPath(r); rej != nil {
		return httpBoundaryResult{inspected: inspected, rej: rej}
	}
	if r.Method != http.MethodPost && isKnownInferenceRequest(r) {
		inspected, rej := c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusMethodNotAllowed,
			"PRIVACY_AIRLOCK_METHOD_NOT_ALLOWED",
			"Only POST requests are permitted on inference endpoints while Privacy Airlock is active.",
			"inference_method_not_allowed",
		)
		return httpBoundaryResult{inspected: inspected, rej: rej}
	}
	hasBody, bodyConsumed, closeConn, peekDone, ctxErr := checkReadOnlyBody(w != nil, r)
	if ctxErr != nil {
		return httpBoundaryResult{ctxErr: ctxErr, peekDone: peekDone}
	}
	if hasBody {
		inspected, rej := c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_BODY_NOT_ALLOWED",
			"Read-only HTTP methods must not carry a request body while Privacy Airlock is active.",
			"readonly_method_body_not_allowed",
		)
		return httpBoundaryResult{inspected: inspected, rej: rej, closeConn: closeConn}
	}
	if isSafeReadOnlyMethod(r.Method) && hasNonEmptyContentEncoding(r.Header) {
		inspected, rej := c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusUnsupportedMediaType,
			"PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
			"Compressed request payloads cannot be inspected while Privacy Airlock is active.",
			"unsupported_content_encoding",
		)
		return httpBoundaryResult{inspected: inspected, rej: rej, bodyConsumed: bodyConsumed}
	}
	if r.URL != nil && r.URL.RawQuery != "" {
		if inspected, rej := c.inspectQueryString(r); rej != nil {
			return httpBoundaryResult{inspected: inspected, rej: rej, bodyConsumed: bodyConsumed}
		}
	}
	if inspected, rej := c.inspectRequestHeaders(r); rej != nil {
		return httpBoundaryResult{inspected: inspected, rej: rej, bodyConsumed: bodyConsumed}
	}
	return httpBoundaryResult{bodyConsumed: bodyConsumed}
}

func (c *airlockCore) inspectRequestPath(r *http.Request) (*inspectedRequest, *airlockRejection) {
	if r == nil || r.URL == nil {
		return nil, nil
	}
	rawPath, pathStr := r.URL.RawPath, r.URL.Path
	proto := c.resolveWireProtocol(r)
	if int64(len(rawPath)) > c.maxPayloadBytes || int64(len(pathStr)) > c.maxPayloadBytes {
		inspected, rej := c.buildGuardRejection(
			r, proto, http.StatusRequestEntityTooLarge,
			"PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
			"Request URL path exceeds the Privacy Airlock inspection limit.",
			"path_too_large",
		)
		redactUntrustedAuditEndpoint(r, inspected)
		return inspected, rej
	}

	variants := make([]string, 0, 4)
	pathDepthExceeded := false
	addPathVariant := func(s string) {
		if s == "" || slices.Contains(variants, s) {
			return
		}
		variants = append(variants, s)
		appendNestedPathPercentDecodes(s, func(next string) {
			if !slices.Contains(variants, next) {
				variants = append(variants, next)
			}
		}, &pathDepthExceeded)
	}
	addPathVariant(pathStr)
	if rawPath != "" {
		unescaped, err := url.PathUnescape(rawPath)
		if err != nil {
			inspected, rej := c.buildGuardRejection(
				r, proto, http.StatusBadRequest,
				"PRIVACY_AIRLOCK_INVALID_PATH",
				"Request URL path could not be safely decoded while Privacy Airlock is active.",
				"invalid_path_encoding",
			)
			redactUntrustedAuditEndpoint(r, inspected)
			return inspected, rej
		}
		addPathVariant(unescaped)
	}

	seen := make(map[string]struct{}, 8)
	var slots []textSlot
	strictMode := c.policy.Config().Mode == PolicyModeStrict
	strictOpaque := strictMode && pathDepthExceeded
	var strictTracker opaqueTokenChecker
	if strictMode {
		strictTracker = newStrictOpaqueTracker(&strictOpaque)
	}

	for _, variant := range variants {
		for _, seg := range strings.Split(variant, "/") {
			if seg == "" || isBenignRoutingPathSegment(seg) {
				continue
			}
			if _, dup := seen[seg]; dup {
				continue
			}
			seen[seg] = struct{}{}
			if strictMode && (stringHasStrictOpaqueDataURI(seg) || exceedsStandaloneBase64InspectBudget(seg)) {
				strictOpaque = true
			}
			structuredOnly := isKnownProviderIDPrefixToken(seg) || isUUIDShape(seg) || isBenignModelPathSegment(seg)
			appendReadOnlyTextSlot(seg, structuredOnly, &slots)
			appendCompactTokenSubScans(seg, strictTracker, &slots)
			appendStringEncodedInspectionSlots(seg, strictTracker, &slots)
		}
	}
	if !strictOpaque && len(slots) == 0 {
		return nil, nil
	}

	decision, classifierUsed, classifierDegraded := c.evaluateReadOnlySlots(r.Context(), slots)
	if !strictOpaque && decision.Action == ActionAllow {
		return nil, nil
	}

	inspected, rej := c.buildGuardRejection(
		r, proto, http.StatusForbidden,
		"PRIVACY_AIRLOCK_PATH_BLOCKED",
		"Request URL path contains restricted sensitive data and was blocked by Privacy Airlock.",
		"sensitive_request_path",
	)
	redactUntrustedAuditEndpoint(r, inspected)
	inspected.decision = decision
	inspected.classifierUsed = classifierUsed
	inspected.classifierDegraded = classifierDegraded
	return inspected, rej
}

func redactUntrustedAuditEndpoint(r *http.Request, inspected *inspectedRequest) {
	if inspected == nil {
		return
	}
	if _, trusted := AuditEndpointFromContext(r.Context()); !trusted {
		inspected.endpoint = "[REDACTED_PATH]"
	}
}

func isBenignRoutingPathSegment(seg string) bool {
	switch strings.ToLower(seg) {
	case "v1", "v1beta", "v2", "chat", "completions", "responses",
		"messages", "count_tokens", "models", "openai", "embeddings":
		return true
	default:
		return false
	}
}

// isBenignModelPathSegment recognizes lowercase versioned/dated LLM model slugs
// (e.g. "claude-3-7-sonnet-20250219", "gpt-4o-2024-11-20",
// "gemini-2.5-pro-preview-05-06:generateContent") so they skip high-entropy
// false positives while still receiving structured secret and base64 scans.
func isBenignModelPathSegment(seg string) bool {
	if len(seg) < 6 || len(seg) > 96 {
		return false
	}
	base := seg
	if idx := strings.IndexByte(seg, ':'); idx > 0 {
		switch seg[idx+1:] {
		case "generateContent", "streamGenerateContent", "countTokens", "embedContent", "batchEmbedContents":
			base = seg[:idx]
		default:
			return false
		}
	}
	if len(base) < 4 || !strings.ContainsAny(base, "-.") || base[0] < 'a' || base[0] > 'z' {
		return false
	}
	alphaWords, mixedParts, partCount, partStart := 0, 0, 0, 0
	for i := 0; i <= len(base); i++ {
		if i < len(base) {
			c := base[i]
			if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') {
				continue
			}
			if c != '-' && c != '.' && c != '_' {
				return false
			}
		}
		part := base[partStart:i]
		if part == "" {
			return false
		}
		partCount++
		if partCount > 8 {
			return false
		}
		var hasAlpha, hasDigit bool
		for j := 0; j < len(part); j++ {
			if part[j] >= 'a' && part[j] <= 'z' {
				hasAlpha = true
			} else {
				hasDigit = true
			}
		}
		switch {
		case hasAlpha && !hasDigit:
			if len(part) >= 2 {
				alphaWords++
			}
		case hasAlpha && hasDigit:
			if len(part) > 10 {
				return false
			}
			mixedParts++
			if mixedParts > 2 {
				return false
			}
		case len(part) > 8:
			return false
		}
		partStart = i + 1
	}
	return alphaWords >= 1
}

func (c *airlockCore) inspectRequestHeaders(r *http.Request) (*inspectedRequest, *airlockRejection) {
	if r == nil || len(r.Header) == 0 {
		return nil, nil
	}
	proto := c.resolveWireProtocol(r)
	keys := make([]string, 0, len(r.Header))
	for k := range r.Header {
		if !isSkippedAirlockRequestHeader(strings.ToLower(k)) {
			keys = append(keys, k)
		}
	}
	if len(keys) == 0 {
		return nil, nil
	}
	slices.Sort(keys)

	var totalBytes int64
	var slots []textSlot
	strictOpaque := false
	strictMode := c.policy.Config().Mode == PolicyModeStrict
	var strictTracker opaqueTokenChecker
	if strictMode {
		strictTracker = newStrictOpaqueTracker(&strictOpaque)
	}
	expectedAuth := expectedProxyAuthHeaderFromContext(r.Context())
	authHeaderCount := countDistinctAuthHeaders(r.Header)
	hasAuthorizationHeader := len(r.Header.Values("Authorization")) > 0

	for _, name := range keys {
		lowerName := strings.ToLower(name)
		vals := r.Header[name]
		protocolHeader := isStructuredOnlyProtocolHeader(lowerName)
		isContentType := lowerName == "content-type"
		isAuth := isAuthRequestHeader(lowerName)
		isHopOrExpect := isHopByHopOrExpectHeader(lowerName)
		if isContentType && strictMode && len(vals) > 1 && isSafeReadOnlyMethod(r.Method) {
			strictOpaque = true
		}
		if isAuth && len(vals) > 1 && strictMode {
			strictOpaque = true
		}
		if !protocolHeader && !isContentType && !isAuth && !isHopOrExpect && lowerName != "proxy-authorization" {
			totalBytes += int64(len(name))
			appendReadOnlyTextSlot(name, true, &slots)
			appendCompactTokenSubScans(name, strictTracker, &slots)
			appendCompactShiftedBase64Slots3378(name, strictTracker, &slots)
		}
		for idx, val := range vals {
			trimmed := strings.TrimSpace(val)
			if trimmed == "" {
				continue
			}
			totalBytes += int64(len(trimmed))
			if totalBytes > c.maxPayloadBytes {
				return c.buildGuardRejection(
					r, proto, http.StatusRequestEntityTooLarge,
					"PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
					"Request headers exceed the Privacy Airlock inspection limit.",
					"headers_too_large",
				)
			}
			if lowerName == "proxy-authorization" && strictMode {
				strictOpaque = true
			}
			if isHopOrExpect {
				if isBenignHopByHopOrExpectHeaderValue(lowerName, trimmed) {
					continue
				}
				if lowerName == "expect" && strictMode {
					strictOpaque = true
				}
			}
			if isAuth {
				multiDistinctAuth := authHeaderCount > 1
				unusedExtraAuth := multiDistinctAuth && (expectedAuth == "" || lowerName != expectedAuth)
				unusedAPIKeyWithAuth := lowerName == "api-key" && hasAuthorizationHeader
				if (unusedExtraAuth || unusedAPIKeyWithAuth) && strictMode {
					strictOpaque = true
				}
				if len(vals) == 1 && idx == 0 && !(unusedExtraAuth && strictMode) && !unusedAPIKeyWithAuth {
					benign, forceStrictBlock := classifySingleAuthHeaderValue(lowerName, trimmed)
					if benign {
						continue
					}
					if forceStrictBlock && strictMode {
						strictOpaque = true
					}
				}
			}
			if isContentType {
				if isAllowedRequestJSONContentType(trimmed) {
					continue
				}
				if strictMode && hasDisallowedHeaderContentTypeParams(trimmed) {
					strictOpaque = true
				}
				if strings.Contains(trimmed, ";") {
					collectMediaTypeParametersResilient(trimmed, strictTracker, &slots)
				}
			}
			if strictMode && (stringHasStrictOpaqueDataURI(trimmed) || exceedsStandaloneBase64InspectBudget(trimmed)) {
				strictOpaque = true
			}
			if protocolHeader {
				appendProtocolHeaderValueSlotsWithTracker(trimmed, strictTracker, &slots)
				continue
			}
			structuredOnly := lowerName == "if-none-match" && isBenignETagValue(trimmed)
			appendReadOnlyTextSlot(trimmed, structuredOnly, &slots)
			appendCompactTokenSubScans(trimmed, strictTracker, &slots)
			appendCompactShiftedBase64Slots3378(trimmed, strictTracker, &slots)
			appendStringEncodedInspectionSlots(trimmed, strictTracker, &slots)
			appendBoundedPercentDecodedSlots(trimmed, structuredOnly, strictTracker, &slots)
		}
	}
	if !strictOpaque && len(slots) == 0 {
		return nil, nil
	}

	decision, classifierUsed, classifierDegraded := c.evaluateReadOnlySlots(r.Context(), slots)
	if !strictOpaque && decision.Action == ActionAllow {
		return nil, nil
	}

	inspected, rej := c.buildGuardRejection(
		r, proto, http.StatusForbidden,
		"PRIVACY_AIRLOCK_HEADER_BLOCKED",
		"Request header contains restricted sensitive data and was blocked by Privacy Airlock.",
		"sensitive_request_header",
	)
	inspected.decision = decision
	inspected.classifierUsed = classifierUsed
	inspected.classifierDegraded = classifierDegraded
	return inspected, rej
}

func appendProtocolHeaderValueSlots(trimmed string, slots *[]textSlot) {
	appendProtocolHeaderValueSlotsWithTracker(trimmed, nil, slots)
}

func isSkippedAirlockRequestHeader(lowerName string) bool {
	switch lowerName {
	case "x-linger-privacy-session", "x-linger-privacy-decision",
		"host", "content-length", "content-encoding", "transfer-encoding":
		return true
	default:
		return false
	}
}

func isStructuredOnlyProtocolHeader(lowerName string) bool {
	if strings.HasPrefix(lowerName, "x-stainless-") {
		return true
	}
	switch lowerName {
	case "openai-organization", "openai-project", "anthropic-beta", "anthropic-version",
		"x-request-id", "x-correlation-id", "x-client-request-id", "x-magpie-session",
		"traceparent", "tracestate", "idempotency-key":
		return true
	default:
		return false
	}
}
