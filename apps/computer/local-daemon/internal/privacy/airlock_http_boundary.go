package privacy

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/url"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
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

// roundTripBodyGuard enforces Go's http.RoundTripper contract: caller req.Body
// is never mutated and is closed exactly once on every non-passthrough exit.
type roundTripBodyGuard struct {
	orig        io.ReadCloser
	once        sync.Once
	handedToNxt bool
}

func newRoundTripBodyGuard(req *http.Request) *roundTripBodyGuard {
	if req == nil {
		return &roundTripBodyGuard{}
	}
	return &roundTripBodyGuard{orig: req.Body}
}

func (g *roundTripBodyGuard) closeOnce() error {
	if g == nil || g.orig == nil {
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
	if bodyConsumed {
		outReq.Body = http.NoBody
		outReq.ContentLength = 0
		outReq.GetBody = nil
	}
	return outReq
}

func cloneRewrittenRequest(r *http.Request, rewrittenBody []byte) *http.Request {
	outReq := r.Clone(r.Context())
	outReq.Header.Del(HeaderSessionID)
	outReq.Header.Del(HeaderDecisionChoice)
	outReq.Header.Del("Accept-Encoding")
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

// isReverseProxyNoopCloseBody reports whether body is net/http/httputil's
// unexported noopCloseReader wrapper. ReverseProxy wraps non-zero-length
// outbound bodies in noopCloseReader so RoundTrip cannot close the inbound
// body; calling Close therefore cannot interrupt a blocked peek Read.
func isReverseProxyNoopCloseBody(body io.ReadCloser) bool {
	if body == nil {
		return false
	}
	t := reflect.TypeOf(body)
	return t != nil && t.Kind() == reflect.Pointer &&
		t.Elem().PkgPath() == "net/http/httputil" &&
		t.Elem().Name() == "noopCloseReader"
}

// PrepareServerReadOnlyRequest enforces the Privacy Airlock read-only body
// boundary before an HTTP server handler forwards a GET, HEAD, or OPTIONS
// request into an httputil.ReverseProxy backed by t. Empty server requests
// (ContentLength == 0 and no Transfer-Encoding) are normalized on a shallow
// clone to http.NoBody without reading or mutating r. Framed or streaming
// read-only requests fail closed immediately with Connection: close and zero
// body reads using t's configured Airlock core (trusted session, target host
// classification, local/enterprise audit emission, reason headers, and
// structured error details) so ReverseProxy's noopCloseReader never reaches
// RoundTrip with a stalled read-only body.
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
	if r.ContentLength > 0 || len(r.TransferEncoding) > 0 || isReverseProxyNoopCloseBody(r.Body) {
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
	addPathVariant := func(s string) {
		if s == "" || slices.Contains(variants, s) {
			return
		}
		variants = append(variants, s)
		cur := s
		for range 2 {
			if !strings.Contains(cur, "%") {
				break
			}
			next, err := url.PathUnescape(cur)
			if err != nil || next == cur {
				break
			}
			if !slices.Contains(variants, next) {
				variants = append(variants, next)
			}
			cur = next
		}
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
	strictOpaque := false
	strictMode := c.policy.Config().Mode == PolicyModeStrict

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
			appendCompactTokenSubScans(seg, nil, &slots)
			appendStringEncodedInspectionSlots(seg, nil, &slots)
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

	for _, name := range keys {
		lowerName := strings.ToLower(name)
		protocolHeader := isStructuredOnlyProtocolHeader(lowerName)
		if !protocolHeader {
			totalBytes += int64(len(name))
			appendReadOnlyTextSlot(name, true, &slots)
			appendCompactTokenSubScans(name, nil, &slots)
		}
		for _, val := range r.Header[name] {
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
			if strictMode && (stringHasStrictOpaqueDataURI(trimmed) || exceedsStandaloneBase64InspectBudget(trimmed)) {
				strictOpaque = true
			}
			if protocolHeader {
				appendProtocolHeaderValueSlots(trimmed, &slots)
				continue
			}
			appendReadOnlyTextSlot(trimmed, false, &slots)
			appendCompactTokenSubScans(trimmed, nil, &slots)
			appendStringEncodedInspectionSlots(trimmed, nil, &slots)
			if unescaped, err := url.QueryUnescape(trimmed); err == nil && unescaped != trimmed {
				appendReadOnlyTextSlot(unescaped, false, &slots)
				appendStringEncodedInspectionSlots(unescaped, nil, &slots)
			}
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
	appendReadOnlyTextSlot(trimmed, true, slots)
	if !strings.Contains(trimmed, ",") {
		appendCompactTokenSubScans(trimmed, nil, slots)
		appendStandaloneBase64InspectionSlots(trimmed, nil, slots)
		return
	}
	if containsDataSchemeASCII(trimmed) {
		appendStringEncodedInspectionSlots(trimmed, nil, slots)
	}
	for _, part := range strings.Split(trimmed, ",") {
		item := strings.TrimSpace(part)
		if item == "" || item == trimmed {
			continue
		}
		appendReadOnlyTextSlot(item, true, slots)
		appendCompactTokenSubScans(item, nil, slots)
		appendStandaloneBase64InspectionSlots(item, nil, slots)
	}
}

func isSkippedAirlockRequestHeader(lowerName string) bool {
	switch lowerName {
	case "authorization", "proxy-authorization", "x-api-key", "x-goog-api-key", "api-key",
		"x-linger-privacy-session", "x-linger-privacy-decision",
		"host", "content-type", "content-length", "content-encoding",
		"accept", "accept-encoding", "accept-language", "connection", "keep-alive",
		"user-agent", "transfer-encoding", "te", "trailer", "upgrade", "date",
		"expect", "cache-control", "pragma", "if-none-match", "if-modified-since", "origin":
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
