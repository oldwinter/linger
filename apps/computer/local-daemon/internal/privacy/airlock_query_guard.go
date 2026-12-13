package privacy

import (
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

func (c *airlockCore) guardMethodAndQuery(r *http.Request) (*inspectedRequest, *airlockRejection) {
	if r == nil {
		return nil, nil
	}
	if r.Method != http.MethodPost && isKnownInferenceRequest(r) {
		return c.buildGuardRejection(
			r,
			ProtocolUnknown,
			http.StatusMethodNotAllowed,
			"PRIVACY_AIRLOCK_METHOD_NOT_ALLOWED",
			"Only POST requests are permitted on inference endpoints while Privacy Airlock is active.",
			"inference_method_not_allowed",
		)
	}
	if r.URL == nil || r.URL.RawQuery == "" {
		return nil, nil
	}
	return c.inspectQueryString(r)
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

	candidates, ok := collectQueryInspectionCandidates(rawQuery)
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

	orgLock := c.policy.orgLockSnapshot()
	allFindings := make([]Finding, 0)
	classifierUsed := false
	classifierDegraded := false
	for _, candidate := range candidates {
		res := c.detector.Detect(r.Context(), candidate)
		if res.ClassifierUsed {
			classifierUsed = true
		}
		if res.ClassifierDegraded {
			classifierDegraded = true
		}
		findings := res.Findings
		if orgLock != nil {
			if orgFindings := detectOrgSlotFindings(orgLock, candidate); len(orgFindings) > 0 {
				findings = mergeFindingsWithOrgPrecedence(findings, orgFindings, len(candidate))
			}
		}
		allFindings = append(allFindings, findings...)
	}

	decision := c.policy.Evaluate(allFindings)
	if decision.Action == ActionAllow {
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

func collectQueryInspectionCandidates(rawQuery string) ([]string, bool) {
	values, err := url.ParseQuery(rawQuery)
	if err != nil {
		return nil, false
	}
	pathUnescaped, err := url.PathUnescape(rawQuery)
	if err != nil {
		return nil, false
	}
	queryUnescaped, err := url.QueryUnescape(rawQuery)
	if err != nil {
		return nil, false
	}

	seen := make(map[string]struct{}, 4+len(values)*2)
	candidates := make([]string, 0, 4+len(values)*2)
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
	addWithNestedDecode := func(s string) {
		add(s)
		cur := s
		for range 2 {
			if !strings.Contains(cur, "%") {
				break
			}
			next, decErr := url.QueryUnescape(cur)
			if decErr != nil || next == cur {
				break
			}
			add(next)
			cur = next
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
	return candidates, true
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
