package native

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// StructuredAPIError describes a structured provider API error object decoded
// from a JSON body or an embedded JSON payload inside an error string.
type StructuredAPIError struct {
	Code       string
	Type       string
	Message    string
	StatusCode *int
}

type apiErrorPayload struct {
	Code                 json.RawMessage `json:"code"`
	ErrorCode            json.RawMessage `json:"errorCode"`
	ErrorCodeSnake       json.RawMessage `json:"error_code"`
	Reason               string          `json:"reason"`
	Type                 string          `json:"type"`
	Status               json.RawMessage `json:"status"`
	StatusCode           json.RawMessage `json:"statusCode"`
	StatusCodeSnake      json.RawMessage `json:"status_code"`
	HTTPStatusShort      json.RawMessage `json:"httpStatus"`
	HTTPStatusShortSnake json.RawMessage `json:"http_status"`
	HTTPStatusCode       json.RawMessage `json:"httpStatusCode"`
	HTTPStatus           json.RawMessage `json:"http_status_code"`
	Message              string          `json:"message"`
	allStatuses          []int
}

func isHTTPErrorStatus(value int64) bool { return value >= 400 && value <= 599 }

var structuredHTTPStatusKeys = []string{"status", "statusCode", "status_code", "httpStatus", "http_status", "httpStatusCode", "http_status_code"}

func isStructuredHTTPStatusKeyCI(key string) bool {
	for _, candidate := range structuredHTTPStatusKeys {
		if strings.EqualFold(key, candidate) {
			return true
		}
	}
	return false
}

func lookupJSONFieldCI(fields map[string]json.RawMessage, exactKey string) (json.RawMessage, bool) {
	if raw, ok := fields[exactKey]; ok {
		return raw, true
	}
	var matches []string
	for k := range fields {
		if strings.EqualFold(k, exactKey) {
			matches = append(matches, k)
		}
	}
	if len(matches) == 0 {
		return nil, false
	}
	slices.Sort(matches)
	return fields[matches[0]], true
}

func collectAllStructuredHTTPStatusesFromFields(fields map[string]json.RawMessage, includeNumericCode bool) []int {
	if len(fields) == 0 {
		return nil
	}
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	var statuses []int
	for _, k := range keys {
		if !isStructuredHTTPStatusKeyCI(k) && (!includeNumericCode || !strings.EqualFold(k, "code")) {
			continue
		}
		if status, ok := integralNumber(fields[k]); ok && isHTTPErrorStatus(status) {
			statuses = append(statuses, int(status))
		}
	}
	return statuses
}

func collectNestedErrorFieldStatuses(fields map[string]json.RawMessage) []int {
	if len(fields) == 0 {
		return nil
	}
	var errKeys []string
	for k := range fields {
		if strings.EqualFold(k, "error") {
			errKeys = append(errKeys, k)
		}
	}
	if len(errKeys) == 0 {
		return nil
	}
	slices.Sort(errKeys)
	var statuses []int
	for _, k := range errKeys {
		statuses = append(statuses, extractAllAPIErrorDataStatuses(fields[k])...)
	}
	return statuses
}

func structuredHTTPErrorStatus(fields map[string]json.RawMessage) *int {
	for _, key := range structuredHTTPStatusKeys {
		raw, ok := lookupJSONFieldCI(fields, key)
		if !ok {
			continue
		}
		if status, ok := integralNumber(raw); ok && isHTTPErrorStatus(status) {
			return intPointer(int(status))
		}
	}
	return nil
}

func structuredDiagnosticCode(raw json.RawMessage) string {
	var code string
	if json.Unmarshal(raw, &code) == nil && diagnosticCodePattern.MatchString(code) {
		return code
	}
	return ""
}

func apiErrorPayloadHTTPStatus(payload apiErrorPayload) *int {
	for _, raw := range []json.RawMessage{
		payload.Status,
		payload.StatusCode,
		payload.StatusCodeSnake,
		payload.HTTPStatusShort,
		payload.HTTPStatusShortSnake,
		payload.HTTPStatusCode,
		payload.HTTPStatus,
		payload.Code,
	} {
		if status, ok := integralNumber(raw); ok && isHTTPErrorStatus(status) {
			return intPointer(int(status))
		}
	}
	if len(payload.allStatuses) > 0 {
		return intPointer(payload.allStatuses[0])
	}
	return nil
}

func apiErrorPayloadAllHTTPStatuses(payload apiErrorPayload) []int {
	if len(payload.allStatuses) > 0 {
		return slices.Clone(payload.allStatuses)
	}
	var statuses []int
	for _, raw := range []json.RawMessage{
		payload.Status,
		payload.StatusCode,
		payload.StatusCodeSnake,
		payload.HTTPStatusShort,
		payload.HTTPStatusShortSnake,
		payload.HTTPStatusCode,
		payload.HTTPStatus,
		payload.Code,
	} {
		if status, ok := integralNumber(raw); ok && isHTTPErrorStatus(status) {
			statuses = append(statuses, int(status))
		}
	}
	return statuses
}

// resolveContradictoryOr413HTTPStatus applies one unified precedence rule across
// all collected explicit HTTP error statuses (400..599):
//  1. Any 413 wins unconditionally (HTTP 413 context-overflow precedence).
//  2. Any 503 paired with ANY explicit non-503 status returns the first
//     non-503 status so inconsistent status evidence never promotes 503 metal_oom.
//  3. Consistent 503-only evidence returns 503.
//  4. Otherwise returns (nil, false) so the caller keeps its baseline status.
func resolveContradictoryOr413HTTPStatus(statuses []int) (*int, bool) {
	has503 := false
	var firstNon503 *int
	for _, st := range statuses {
		if !isHTTPErrorStatus(int64(st)) {
			continue
		}
		if st == 413 {
			return intPointer(413), true
		}
		if st == 503 {
			has503 = true
		} else if firstNon503 == nil {
			firstNon503 = intPointer(st)
		}
	}
	if has503 {
		if firstNon503 != nil {
			return firstNon503, true
		}
		return intPointer(503), true
	}
	return nil, false
}

func decodeJSONStringField(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) < 2 || trimmed[0] != '"' {
		return ""
	}
	var text string
	if json.Unmarshal(trimmed, &text) != nil {
		return ""
	}
	return text
}

func apiErrorPayloadFromFields(fields map[string]json.RawMessage) apiErrorPayload {
	field := func(key string) json.RawMessage {
		raw, _ := lookupJSONFieldCI(fields, key)
		return raw
	}
	return apiErrorPayload{
		Code:                 field("code"),
		ErrorCode:            field("errorCode"),
		ErrorCodeSnake:       field("error_code"),
		Reason:               decodeJSONStringField(field("reason")),
		Type:                 decodeJSONStringField(field("type")),
		Status:               field("status"),
		StatusCode:           field("statusCode"),
		StatusCodeSnake:      field("status_code"),
		HTTPStatusShort:      field("httpStatus"),
		HTTPStatusShortSnake: field("http_status"),
		HTTPStatusCode:       field("httpStatusCode"),
		HTTPStatus:           field("http_status_code"),
		Message:              decodeJSONStringField(field("message")),
		allStatuses:          collectAllStructuredHTTPStatusesFromFields(fields, true),
	}
}

// parseAPIErrorPayload decodes a JSON object into apiErrorPayload via
// map[string]json.RawMessage with case-insensitive key matching so both
// non-string optional text fields (such as "message": []) and uppercase/mixed
// key casing (such as "StatusCode" or "STATUS") preserve every HTTP status
// and error-code field deterministically.
func parseAPIErrorPayload(raw json.RawMessage) (apiErrorPayload, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return apiErrorPayload{}, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(trimmed, &fields) != nil {
		return apiErrorPayload{}, false
	}
	return apiErrorPayloadFromFields(fields), true
}

func parseAPIErrorEnvelope(raw json.RawMessage) (apiErrorEnvelope, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return apiErrorEnvelope{}, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(trimmed, &fields) != nil {
		return apiErrorEnvelope{}, false
	}
	errField, _ := lookupJSONFieldCI(fields, "error")
	var extraErrors []json.RawMessage
	var errKeys []string
	for k := range fields {
		if strings.EqualFold(k, "error") {
			errKeys = append(errKeys, k)
		}
	}
	if len(errKeys) > 1 {
		slices.Sort(errKeys)
		for _, k := range errKeys {
			extraErrors = append(extraErrors, fields[k])
		}
	}
	return apiErrorEnvelope{
		apiErrorPayload: apiErrorPayloadFromFields(fields),
		Error:           errField,
		allErrorFields:  extraErrors,
	}, true
}

func apiErrorEnvelopeAllStatuses(body apiErrorEnvelope) []int {
	statuses := apiErrorPayloadAllHTTPStatuses(body.apiErrorPayload)
	if len(body.allErrorFields) > 0 {
		for _, rawErr := range body.allErrorFields {
			if nestedPayload, ok := parseAPIErrorPayload(rawErr); ok {
				statuses = append(statuses, apiErrorPayloadAllHTTPStatuses(nestedPayload)...)
			}
		}
		return statuses
	}
	if nestedPayload, ok := parseAPIErrorPayload(body.Error); ok {
		statuses = append(statuses, apiErrorPayloadAllHTTPStatuses(nestedPayload)...)
	}
	return statuses
}

func extractAllAPIErrorDataStatuses(raw json.RawMessage) []int {
	body, ok := parseAPIErrorEnvelope(raw)
	if !ok {
		return nil
	}
	return apiErrorEnvelopeAllStatuses(body)
}

func extractAllStructuredHTTPStatuses(text string) []int {
	rest := strings.TrimSpace(text)
	if rest == "" {
		return nil
	}
	var statuses []int
	if prefixStatus := parseStructuredHTTPStatus(rest); prefixStatus != nil {
		statuses = append(statuses, *prefixStatus)
	}
	scanAPIErrorEnvelopes(rest, func(body apiErrorEnvelope) bool {
		statuses = append(statuses, apiErrorEnvelopeAllStatuses(body)...)
		return false
	})
	return statuses
}

var structuredHTTPStatusPatterns = []*regexp.Regexp{
	regexp.MustCompile(`^([45][0-9]{2}):\s`),
	regexp.MustCompile(`^[A-Za-z][A-Za-z0-9._ -]{0,63}\(([45][0-9]{2})\):\s`),
	regexp.MustCompile(`^([45][0-9]{2})\s+status code \(no body\)$`),
	regexp.MustCompile(`^([45][0-9]{2})\s+\{`),
}

func parseStructuredHTTPStatus(text string) *int {
	trimmed := strings.TrimSpace(text)
	for _, pattern := range structuredHTTPStatusPatterns {
		if match := pattern.FindStringSubmatch(trimmed); len(match) == 2 {
			if status, err := strconv.Atoi(match[1]); err == nil && status >= 400 && status <= 599 {
				return intPointer(status)
			}
		}
	}
	return nil
}

func apiErrorPayloadHasHTTPStatus(payload apiErrorPayload, target int64) bool {
	return slices.Contains(apiErrorPayloadAllHTTPStatuses(payload), int(target))
}

type apiErrorEnvelope struct {
	apiErrorPayload
	Error          json.RawMessage `json:"error"`
	allErrorFields []json.RawMessage
}

func scanAPIErrorEnvelopes(text string, visit func(apiErrorEnvelope) bool) {
	rest := strings.TrimSpace(text)
	for len(rest) > 0 {
		idx := strings.IndexByte(rest, '{')
		if idx < 0 {
			break
		}
		rest = rest[idx:]
		var rawObj json.RawMessage
		dec := json.NewDecoder(strings.NewReader(rest))
		if dec.Decode(&rawObj) == nil {
			if body, ok := parseAPIErrorEnvelope(rawObj); ok {
				if visit(body) {
					return
				}
			}
			// Unconditionally consume the entire syntactically valid top-level
			// JSON object as one unit so arbitrary nested metadata objects
			// (such as previousAttempt, history, or details) are never
			// re-scanned as standalone envelopes even when optional fields like
			// message have non-string JSON types.
			if advance := int(dec.InputOffset()); advance > 0 && advance <= len(rest) {
				rest = rest[advance:]
				continue
			}
		}
		rest = rest[1:]
	}
}

// structuredErrorMessageIndicatesHTTP413 reports whether a provider error
// string carries a structured HTTP 413 status in its anchored prefix or in any
// embedded outer or nested JSON error object, even alongside other error codes
// or competing HTTP statuses (matching JS lengthIndicatesContextOverflow parity).
func structuredErrorMessageIndicatesHTTP413(text string) bool {
	if status := parseStructuredHTTPStatus(strings.TrimSpace(text)); status != nil && *status == 413 {
		return true
	}
	found := false
	scanAPIErrorEnvelopes(text, func(body apiErrorEnvelope) bool {
		if slices.Contains(apiErrorEnvelopeAllStatuses(body), 413) {
			found = true
			return true
		}
		return false
	})
	return found
}

// ParseStructuredAPIError extracts a structured provider API error object
// (`{"error":{"code":...,"type":...}}` or top-level `{"code":...,"type":...}`)
// or an anchored HTTP error status prefix from a provider error string.
func ParseStructuredAPIError(text string) (StructuredAPIError, bool) {
	rest := strings.TrimSpace(text)
	statusCode := parseStructuredHTTPStatus(rest)
	var parsed StructuredAPIError
	matched := false
	scanAPIErrorEnvelopes(rest, func(body apiErrorEnvelope) bool {
		outerBodyStatus := apiErrorPayloadHTTPStatus(body.apiErrorPayload)
		var allStatuses []int
		if statusCode != nil {
			allStatuses = append(allStatuses, *statusCode)
		}
		allStatuses = append(allStatuses, apiErrorEnvelopeAllStatuses(body)...)
		unifiedStatus, unifiedDecided := resolveContradictoryOr413HTTPStatus(allStatuses)

		if nested, ok := decodeAPIErrorObject(body.Error); ok {
			if unifiedDecided {
				nested.StatusCode = unifiedStatus
			} else if statusCode != nil {
				nested.StatusCode = intPointer(*statusCode)
			} else if outerBodyStatus != nil && (*outerBodyStatus >= 500 || allowlistedOMLXMetalOOMCode(nested.Code, nested.Type) != "") {
				nested.StatusCode = intPointer(*outerBodyStatus)
			}
			parsed = nested
			matched = true
			return true
		}
		if errCode := decodeAllowlistedMetalOOMString(body.Error); errCode != "" {
			effStatus := statusCode
			if unifiedDecided {
				effStatus = unifiedStatus
			} else if effStatus == nil && outerBodyStatus != nil {
				effStatus = intPointer(*outerBodyStatus)
			}
			parsed = StructuredAPIError{Code: errCode, StatusCode: effStatus}
			matched = true
			return true
		}
		if top, ok := structuredAPIErrorFromPayload(body.apiErrorPayload); ok {
			if unifiedDecided {
				top.StatusCode = unifiedStatus
			} else if statusCode != nil {
				top.StatusCode = intPointer(*statusCode)
			} else if outerBodyStatus != nil && (*outerBodyStatus >= 500 || allowlistedOMLXMetalOOMCode(top.Code, top.Type) != "") {
				top.StatusCode = intPointer(*outerBodyStatus)
			}
			parsed = top
			matched = true
			return true
		}
		if unifiedDecided {
			parsed = StructuredAPIError{StatusCode: unifiedStatus}
			matched = true
			return true
		}
		if bodyStatus := apiErrorPayloadHTTPStatus(body.apiErrorPayload); bodyStatus != nil {
			if statusCode != nil {
				parsed = StructuredAPIError{StatusCode: statusCode}
			} else {
				parsed = StructuredAPIError{StatusCode: bodyStatus}
			}
			matched = true
			return true
		}
		return false
	})
	if matched {
		return parsed, true
	}
	if statusCode != nil {
		return StructuredAPIError{StatusCode: statusCode}, true
	}
	return StructuredAPIError{}, false
}

func decodeAPIErrorData(raw json.RawMessage) (StructuredAPIError, bool) {
	body, ok := parseAPIErrorEnvelope(raw)
	if !ok {
		return StructuredAPIError{}, false
	}
	top, _ := structuredAPIErrorFromPayload(body.apiErrorPayload)
	if apiErrorPayloadHasHTTPStatus(body.apiErrorPayload, 413) {
		top.StatusCode = intPointer(413)
	} else {
		top.StatusCode = apiErrorPayloadHTTPStatus(body.apiErrorPayload)
	}

	allStatuses := apiErrorEnvelopeAllStatuses(body)
	var out StructuredAPIError
	if nestedPayload, ok := parseAPIErrorPayload(body.Error); ok {
		out, _ = structuredAPIErrorFromPayload(nestedPayload)
		if apiErrorPayloadHasHTTPStatus(nestedPayload, 413) {
			out.StatusCode = intPointer(413)
		} else {
			out.StatusCode = apiErrorPayloadHTTPStatus(nestedPayload)
		}
	} else if errCode := decodeAllowlistedMetalOOMString(body.Error); errCode != "" {
		out.Code = errCode
	}
	if out.Code == "" {
		out.Code = top.Code
	}
	if out.Type == "" {
		out.Type = top.Type
	}
	if out.Message == "" {
		out.Message = top.Message
	}
	if unifiedStatus, unifiedDecided := resolveContradictoryOr413HTTPStatus(allStatuses); unifiedDecided {
		out.StatusCode = unifiedStatus
	} else if out.StatusCode == nil {
		out.StatusCode = top.StatusCode
	}
	if out.Code == "" && out.Type == "" && out.StatusCode == nil {
		return StructuredAPIError{}, false
	}
	return out, true
}

func decodeAPIErrorObject(raw json.RawMessage) (StructuredAPIError, bool) {
	payload, ok := parseAPIErrorPayload(raw)
	if !ok {
		return StructuredAPIError{}, false
	}
	out, ok := structuredAPIErrorFromPayload(payload)
	if apiErrorPayloadHasHTTPStatus(payload, 413) {
		out.StatusCode = intPointer(413)
		ok = true
	} else if ok && allowlistedOMLXMetalOOMCode(out.Code, out.Type) != "" {
		if status := apiErrorPayloadHTTPStatus(payload); status != nil {
			out.StatusCode = status
		}
	} else if !ok {
		if status := apiErrorPayloadHTTPStatus(payload); status != nil {
			out.StatusCode = status
			ok = true
		}
	}
	return out, ok
}

func structuredAPIErrorFromPayload(payload apiErrorPayload) (StructuredAPIError, bool) {
	code := decodeStructuredErrorCode(payload.Code)
	if code == "" {
		code = decodeStructuredErrorCode(payload.ErrorCode)
	}
	if code == "" {
		code = decodeStructuredErrorCode(payload.ErrorCodeSnake)
	}
	if code == "" {
		code = strings.TrimSpace(payload.Reason)
	}
	errType := strings.TrimSpace(payload.Type)
	if errType == "" {
		var status string
		if trimmed := bytes.TrimSpace(payload.Status); len(trimmed) > 0 && json.Unmarshal(trimmed, &status) == nil {
			errType = strings.TrimSpace(status)
		}
	}
	if code == "" && errType == "" {
		return StructuredAPIError{}, false
	}
	return StructuredAPIError{
		Code:    code,
		Type:    errType,
		Message: strings.TrimSpace(payload.Message),
	}, true
}

func decodeStructuredErrorCode(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var text string
	if json.Unmarshal(trimmed, &text) == nil {
		return strings.TrimSpace(text)
	}
	if trimmed[0] == '-' || (trimmed[0] >= '0' && trimmed[0] <= '9') {
		var number json.Number
		if json.Unmarshal(trimmed, &number) == nil {
			return strings.TrimSpace(number.String())
		}
	}
	return ""
}

// ClassifyStructuredAPIError maps a structured provider API error's code or
// type to a public failure code and runtime failure diagnostics, preserving any
// valid HTTP error status code (400..599) on diagnostics.
func ClassifyStructuredAPIError(apiErr StructuredAPIError) (string, RuntimeFailureDiagnostics) {
	var statusCode *int
	if apiErr.StatusCode != nil && isHTTPErrorStatus(int64(*apiErr.StatusCode)) {
		statusCode = intPointer(*apiErr.StatusCode)
	}
	if statusCode != nil && *statusCode == 413 {
		return "context_too_long", RuntimeFailureDiagnostics{Code: "contextWindowExceeded", StatusCode: statusCode}
	}
	// Preserve strictly allowlisted structured Metal OOM codes on HTTP 503 so
	// downstream local-daemon oMLX provenance classification receives both the
	// 503 status and structured OOM evidence without ever leaking raw prose.
	if statusCode != nil && *statusCode == 503 {
		if oomCode := allowlistedOMLXMetalOOMCode(apiErr.Code, apiErr.Type); oomCode != "" {
			return "model_service_error", RuntimeFailureDiagnostics{Code: oomCode, StatusCode: statusCode}
		}
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Code); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	if code, diag := classifyStructuredErrorToken(apiErr.Type); code != "" {
		diag.StatusCode = statusCode
		return code, diag
	}
	if statusCode == nil {
		if code, diag := classifyStructuredTransportToken(apiErr.Code); code != "" {
			return code, diag
		}
		if code, diag := classifyStructuredTransportToken(apiErr.Type); code != "" {
			return code, diag
		}
	}
	return "", RuntimeFailureDiagnostics{StatusCode: statusCode}
}

// retryDiagnostics keeps only classified provider codes and HTTP error status.
func retryDiagnostics(apiErr StructuredAPIError) *RuntimeFailureDiagnostics {
	code, diag := ClassifyStructuredAPIError(apiErr)
	if code == "" && (RuntimeFailureDiagnostics{Code: apiErr.Code}).FailureCode() != "" {
		diag.Code = apiErr.Code
	}
	switch code {
	case "rate_limited":
		diag.Code = "rateLimitExceeded"
	case "model_service_error":
		if canonicalAllowlistedOMLXMetalOOMCode(diag.Code) == "" {
			diag.Code = "internalServerError"
		}
	case "network_error":
		diag.Code = "httpConnectionFailed"
	}
	return diag.Sanitized()
}

func canonicalAllowlistedOMLXMetalOOMCode(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	switch normalized {
	case "omlx_metal_oom",
		"metal_oom",
		"metal_out_of_memory",
		"metal_memory_pressure",
		"metal_memory_limit",
		"out_of_memory",
		"oom",
		"memory_limit_exceeded",
		"insufficient_memory",
		"gpu_memory_exhausted",
		"kv_cache_oom",
		"memory_guard_rejected",
		"memory_pressure":
		return normalized
	default:
		return ""
	}
}

func allowlistedOMLXMetalOOMCode(code, errType string) string {
	if matched := canonicalAllowlistedOMLXMetalOOMCode(code); matched != "" {
		return matched
	}
	return canonicalAllowlistedOMLXMetalOOMCode(errType)
}

func decodeAllowlistedMetalOOMString(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) < 2 || trimmed[0] != '"' {
		return ""
	}
	var text string
	if json.Unmarshal(trimmed, &text) != nil {
		return ""
	}
	return canonicalAllowlistedOMLXMetalOOMCode(text)
}

func classifyStructuredErrorToken(token string) (string, RuntimeFailureDiagnostics) {
	switch token {
	case "exceed_context_size_error", "context_length_exceeded", "context_window_exceeded", "contextWindowExceeded", "prompt_too_long", "request_too_large":
		return "context_too_long", RuntimeFailureDiagnostics{Code: "contextWindowExceeded"}
	case "invalid_api_key", "authentication_error", "authentication_failed", "unauthorized", "UNAUTHENTICATED", "PERMISSION_DENIED":
		return "authentication_required", RuntimeFailureDiagnostics{}
	case "rate_limit_exceeded", "rate_limit", "rate_limit_error", "too_many_requests", "RESOURCE_EXHAUSTED":
		return "rate_limited", RuntimeFailureDiagnostics{}
	case "model_not_found":
		return "model_unavailable", RuntimeFailureDiagnostics{}
	case "server_error", "overloaded_error", "service_unavailable", "unavailable_error", "model_not_loaded", "UNAVAILABLE", "INTERNAL":
		return "model_service_error", RuntimeFailureDiagnostics{}
	}
	return "", RuntimeFailureDiagnostics{}
}

func classifyStructuredTransportToken(token string) (string, RuntimeFailureDiagnostics) {
	switch token {
	case "provider_transport_failure",
		"ECONNRESET",
		"ECONNREFUSED",
		"ETIMEDOUT",
		"ENOTFOUND",
		"EAI_AGAIN",
		"EPIPE",
		"EHOSTUNREACH",
		"ENETUNREACH",
		"UND_ERR_CONNECT_TIMEOUT",
		"UND_ERR_SOCKET",
		"UND_ERR_HEADERS_TIMEOUT",
		"UND_ERR_BODY_TIMEOUT":
		return "network_error", RuntimeFailureDiagnostics{Code: token}
	}
	return "", RuntimeFailureDiagnostics{}
}
