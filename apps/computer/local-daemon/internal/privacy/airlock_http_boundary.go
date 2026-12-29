package privacy

import (
	"bytes"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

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

// hasNonEmptyReadOnlyBody reports whether a read-only request (GET, HEAD, or
// OPTIONS) carries any non-empty request body bytes, including chunked or
// unknown-length streams.
func hasNonEmptyReadOnlyBody(r *http.Request) bool {
	if r == nil || !isSafeReadOnlyMethod(r.Method) {
		return false
	}
	if r.ContentLength > 0 {
		return true
	}
	if r.Body == nil || r.Body == http.NoBody {
		return false
	}
	var peek [1]byte
	n, err := r.Body.Read(peek[:])
	if n > 0 {
		r.Body = &multiReadCloser{
			Reader: io.MultiReader(bytes.NewReader(peek[:n]), r.Body),
			closer: r.Body,
		}
		return true
	}
	return err != nil && err != io.EOF
}

// guardHTTPBoundary enforces transport-level Privacy Airlock invariants across
// both AirlockHandler and AirlockRoundTripper: URL path segments, inference
// HTTP method rules, empty bodies on GET/HEAD/OPTIONS, query parameters, and
// non-credential HTTP request headers.
func (c *airlockCore) guardHTTPBoundary(r *http.Request) (*inspectedRequest, *airlockRejection) {
	if r == nil {
		return nil, nil
	}
	if inspected, rej := c.inspectRequestPath(r); rej != nil {
		return inspected, rej
	}
	if r.Method != http.MethodPost && isKnownInferenceRequest(r) {
		return c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusMethodNotAllowed,
			"PRIVACY_AIRLOCK_METHOD_NOT_ALLOWED",
			"Only POST requests are permitted on inference endpoints while Privacy Airlock is active.",
			"inference_method_not_allowed",
		)
	}
	if hasNonEmptyReadOnlyBody(r) {
		if r.Body != nil {
			_ = r.Body.Close()
		}
		return c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusForbidden,
			"PRIVACY_AIRLOCK_BODY_NOT_ALLOWED",
			"Read-only HTTP methods must not carry a request body while Privacy Airlock is active.",
			"readonly_method_body_not_allowed",
		)
	}
	if isSafeReadOnlyMethod(r.Method) && hasNonEmptyContentEncoding(r.Header) {
		return c.buildGuardRejection(
			r, ProtocolUnknown, http.StatusUnsupportedMediaType,
			"PRIVACY_AIRLOCK_UNSUPPORTED_ENCODING",
			"Compressed request payloads cannot be inspected while Privacy Airlock is active.",
			"unsupported_content_encoding",
		)
	}
	if r.URL != nil && r.URL.RawQuery != "" {
		if inspected, rej := c.inspectQueryString(r); rej != nil {
			return inspected, rej
		}
	}
	return c.inspectRequestHeaders(r)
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
			structuredOnly := isKnownProviderIDPrefixToken(seg) || isUUIDShape(seg)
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
	appendCompactTokenSubScans(trimmed, nil, slots)
	appendStandaloneBase64InspectionSlots(trimmed, nil, slots)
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
