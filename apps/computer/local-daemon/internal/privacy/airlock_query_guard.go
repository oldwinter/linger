package privacy

import (
	"context"
	"net/http"
	"net/url"
	"path"
	"sort"
	"strings"
)

func isKnownInferencePath(rawPath string) bool {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return false
	}
	if !strings.HasPrefix(trimmed, "/") {
		trimmed = "/" + trimmed
	}
	cleaned := strings.TrimRight(strings.ToLower(path.Clean(trimmed)), "/")
	if detectWireProtocol(cleaned) != ProtocolUnknown {
		return true
	}
	return strings.HasSuffix(cleaned, "/completions") ||
		strings.HasSuffix(cleaned, "/embeddings")
}

func isKnownInferenceRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if _, ok := WireProtocolFromContext(r.Context()); ok {
		return true
	}
	if ep, ok := AuditEndpointFromContext(r.Context()); ok && isKnownInferencePath(ep) {
		return true
	}
	return r.URL != nil && isKnownInferencePath(r.URL.Path)
}

func (c *airlockCore) evaluateReadOnlySlots(ctx context.Context, slots []textSlot) (PolicyDecision, bool, bool) {
	orgLock := c.policy.orgLockSnapshot()
	allFindings := make([]Finding, 0)
	classifierUsed := false
	classifierDegraded := false
	for _, slot := range slots {
		text := slot.get()
		if text == "" {
			continue
		}
		var findings []Finding
		if slot.structuredOnly {
			findings = c.detector.detectStructuredOnly(text)
		} else {
			res := c.detector.Detect(ctx, text)
			if res.ClassifierUsed {
				classifierUsed = true
			}
			if res.ClassifierDegraded {
				classifierDegraded = true
			}
			findings = res.Findings
		}
		if orgLock != nil {
			if orgFindings := detectOrgSlotFindings(orgLock, text); len(orgFindings) > 0 {
				findings = mergeFindingsWithOrgPrecedence(findings, orgFindings, len(text))
			}
		}
		allFindings = append(allFindings, findings...)
	}
	return c.policy.Evaluate(allFindings), classifierUsed, classifierDegraded
}

func (c *airlockCore) inspectQueryString(r *http.Request) (*inspectedRequest, *airlockRejection) {
	rawQuery := r.URL.RawQuery
	proto := c.resolveWireProtocol(r)
	if int64(len(rawQuery)) > c.maxPayloadBytes {
		return c.buildGuardRejection(
			r,
			proto,
			http.StatusRequestEntityTooLarge,
			"PRIVACY_AIRLOCK_PAYLOAD_TOO_LARGE",
			"Request query string exceeds the Privacy Airlock inspection limit.",
			"query_too_large",
		)
	}

	candidates, depthExceeded, ok := collectQueryInspectionCandidates(rawQuery)
	if !ok {
		return c.buildGuardRejection(
			r,
			proto,
			http.StatusBadRequest,
			"PRIVACY_AIRLOCK_INVALID_QUERY",
			"Request query string could not be safely decoded while Privacy Airlock is active.",
			"invalid_query_encoding",
		)
	}

	strictMode := c.policy.Config().Mode == PolicyModeStrict
	strictOpaque := strictMode && depthExceeded
	var strictTracker opaqueTokenChecker
	if strictMode {
		strictTracker = newStrictOpaqueTracker(&strictOpaque)
	}
	slots := make([]textSlot, 0, len(candidates))
	for _, candidate := range candidates {
		if strictMode && (stringHasStrictOpaqueDataURI(candidate) ||
			hasStrictMalformedQueryDataURI(candidate) ||
			exceedsStandaloneBase64InspectBudget(candidate)) {
			strictOpaque = true
		}
		text := candidate
		slots = append(slots, textSlot{get: func() string { return text }})
		appendCompactTokenSubScans(candidate, strictTracker, &slots)
		appendStringEncodedInspectionSlots(candidate, strictTracker, &slots)
	}
	decision, classifierUsed, classifierDegraded := c.evaluateReadOnlySlots(r.Context(), slots)
	if !strictOpaque && decision.Action == ActionAllow {
		return nil, nil
	}

	inspected, rej := c.buildGuardRejection(
		r,
		proto,
		http.StatusForbidden,
		"PRIVACY_AIRLOCK_QUERY_BLOCKED",
		"Request query string contains restricted sensitive data and was blocked by Privacy Airlock.",
		"sensitive_query_string",
	)
	inspected.decision = decision
	inspected.classifierUsed = classifierUsed
	inspected.classifierDegraded = classifierDegraded
	return inspected, rej
}

func collectQueryInspectionCandidates(rawQuery string) ([]string, bool, bool) {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return nil, false, false
	}
	pathUnescaped, err := url.PathUnescape(rawQuery)
	if err != nil {
		return nil, false, false
	}
	queryUnescaped, err := url.QueryUnescape(rawQuery)
	if err != nil {
		return nil, false, false
	}

	seen := make(map[string]struct{}, 4+len(values)*2)
	candidates := make([]string, 0, 4+len(values)*2)
	depthExceeded := false
	add := func(s string) {
		if s == "" {
			return
		}
		if _, exists := seen[s]; exists {
			return
		}
		seen[s] = struct{}{}
		candidates = append(candidates, s)
	}
	var addEncoded func(s string, depth int)
	addEncoded = func(s string, depth int) {
		if s == "" {
			return
		}
		if depth > maxBase64DecodeDepth {
			depthExceeded = true
			return
		}
		add(s)
		if unescaped, changed := unescapeJSONUnicodeEscapes(s); changed {
			addEncoded(unescaped, depth+1)
		}
		if containsDataSchemeASCII(s) {
			for _, cand := range findInspectionDataURICandidates(s) {
				if _, dec, ok := decodeDataURI(cand.raw); ok && isValidAuditableTextBytes(dec) {
					addEncoded(string(dec), depth+1)
				}
			}
		}
		if looksLikeStandaloneBase64(s) {
			if decoded, ok := decodeBoundedBase64(s); ok {
				if isValidAuditableTextBytes(decoded) {
					addEncoded(string(decoded), depth+1)
				} else {
					for _, run := range extractPrintableTextRuns(decoded) {
						addEncoded(run, depth+1)
					}
				}
			}
		}
	}
	addWithNestedDecode := func(s string) {
		addEncoded(s, 0)
		cur := s
		for range 2 {
			if !strings.Contains(cur, "%") {
				return
			}
			next, decErr := url.QueryUnescape(cur)
			if decErr != nil {
				next, decErr = url.PathUnescape(cur)
			}
			if decErr != nil || next == cur {
				return
			}
			addEncoded(next, 0)
			cur = next
		}
		// Layer 1 occurred in url.ParseQuery/QueryUnescape/PathUnescape and 2
		// iterations above cover layers 2 and 3. If decoding still mutates cur
		// on a 4th layer, fail closed in Strict mode.
		if strings.Contains(cur, "%") {
			if next, decErr := url.QueryUnescape(cur); decErr == nil && next != cur {
				depthExceeded = true
				return
			}
			if next, decErr := url.PathUnescape(cur); decErr == nil && next != cur {
				depthExceeded = true
			}
		}
	}

	add(rawQuery)
	addWithNestedDecode(pathUnescaped)
	addWithNestedDecode(queryUnescaped)

	keys := make([]string, 0, len(values))
	for k := range values {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		addWithNestedDecode(k)
		for _, v := range values[k] {
			addWithNestedDecode(v)
		}
	}
	return candidates, depthExceeded, true
}

func (c *airlockCore) buildGuardRejection(
	r *http.Request,
	proto WireProtocol,
	status int,
	code string,
	msg string,
	reason string,
) (*inspectedRequest, *airlockRejection) {
	sessionID := c.resolveSessionID(r)
	endpoint := c.resolveAuditEndpoint(r)
	targetHost, domainClass := ClassifyTargetHost(r)
	inspected := &inspectedRequest{
		sessionID:   sessionID,
		protocol:    proto,
		endpoint:    endpoint,
		targetHost:  targetHost,
		domainClass: domainClass,
		action:      ActionBlock,
		resolved: ResolvedDecision{
			Action:  ActionBlock,
			Aborted: true,
			Reason:  reason,
		},
	}
	rej := &airlockRejection{
		status: status,
		code:   code,
		msg:    msg,
		reason: reason,
	}
	return inspected, rej
}

func (c *airlockCore) writeRejection(w http.ResponseWriter, inspected *inspectedRequest, rej *airlockRejection) {
	c.emitAudit(inspected, 0, 0)
	status, body, headers := c.buildRejectionResponse(inspected, rej)
	for k, v := range headers {
		w.Header().Set(k, v)
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (c *airlockCore) syntheticRejectionResponse(req *http.Request, inspected *inspectedRequest, rej *airlockRejection) *http.Response {
	c.emitAudit(inspected, 0, 0)
	status, body, headers := c.buildRejectionResponse(inspected, rej)
	return buildSyntheticResponse(req, status, body, headers)
}
