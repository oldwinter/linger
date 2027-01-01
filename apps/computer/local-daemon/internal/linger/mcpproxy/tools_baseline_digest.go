package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"
)

var errToolsListMethodNotFound = errors.New("tools/list returned a JSON-RPC -32601 method not found error")

// ParseToolsListResponse strictly decodes a JSON-RPC 2.0 tools/list response
// (JSON or SSE), rejects duplicate JSON keys, trailing bytes, malformed frames,
// multi-response smuggling, and duplicate tool names, and returns a
// deterministic sorted ToolsListSnapshot with canonical SHA-256 digests.
func ParseToolsListResponse(requestID json.RawMessage, contentType string, body []byte) (ToolsListSnapshot, error) {
	if len(body) == 0 || len(body) > maxBodyBytes {
		return ToolsListSnapshot{}, errors.New("tools/list response body is empty or exceeds limit")
	}
	frames, err := extractJSONRPCFrames(contentType, body)
	if err != nil {
		return ToolsListSnapshot{}, err
	}
	if len(frames) == 0 {
		return ToolsListSnapshot{}, errors.New("tools/list response frame not found")
	}
	trimmedReqID := bytes.TrimSpace(requestID)
	var snapshot ToolsListSnapshot
	responseCount := 0
	sawMethodNotFound := false
	for _, frame := range frames {
		if err := validateStrictJSON(frame, maxBaselineRPCJSONDepth); err != nil {
			return ToolsListSnapshot{}, fmt.Errorf("tools/list response frame contains invalid JSON: %w", err)
		}
		objects, err := unpackJSONRPCObjects(frame)
		if err != nil {
			return ToolsListSnapshot{}, fmt.Errorf("tools/list response frame is invalid: %w", err)
		}
		for _, obj := range objects {
			fields, ok := decodeSerdeStruct(obj)
			if !ok {
				return ToolsListSnapshot{}, errors.New("tools/list response frame is not a valid JSON object")
			}
			if hasWrongCaseJSONKey(fields, "jsonrpc", "id", "method", "params", "result", "error", "tools") ||
				hasCaseCollidingJSONKeys(fields) {
				return ToolsListSnapshot{}, errors.New("tools/list response frame contains non-canonical JSON-RPC key casing")
			}
			if !fields.required("jsonrpc", isJSONStringIn("2.0")) {
				return ToolsListSnapshot{}, errors.New("tools/list returned an invalid JSON-RPC envelope")
			}
			if isServerNotificationEnvelope(fields) {
				if !hasOnlyJSONKeys(fields, "jsonrpc", "method", "params") {
					return ToolsListSnapshot{}, errors.New("tools/list SSE notification contains unexpected envelope key")
				}
				if err := validateServerNotificationEnvelope(fields); err != nil {
					return ToolsListSnapshot{}, err
				}
				continue
			}
			responseCount++
			if responseCount > 1 {
				return ToolsListSnapshot{}, errors.New("tools/list response contains multiple JSON-RPC response frames")
			}
			if _, hasMethod := fields["method"]; hasMethod {
				return ToolsListSnapshot{}, errors.New("tools/list response contains unexpected method field")
			}
			if _, hasTools := fields["tools"]; hasTools {
				return ToolsListSnapshot{}, errors.New("tools/list response contains unexpected top-level tools field")
			}
			if !hasOnlyJSONKeys(fields, "jsonrpc", "id", "result", "error") {
				return ToolsListSnapshot{}, errors.New("tools/list response contains unexpected top-level envelope key")
			}
			rawID, hasID := fields["id"]
			if !hasID || !isValidJSONRPCID(rawID, len(trimmedReqID) == 0) {
				return ToolsListSnapshot{}, errors.New("tools/list response is missing a valid JSON-RPC id")
			}
			if len(trimmedReqID) > 0 && !sameRPCID(rawID, trimmedReqID) {
				return ToolsListSnapshot{}, errors.New("tools/list response id does not match request")
			}
			if errField, present := fields["error"]; present && !isJSONNull(errField) {
				if resField, hasRes := fields["result"]; hasRes && !isJSONNull(resField) {
					return ToolsListSnapshot{}, errors.New("tools/list response contains both result and error")
				}
				if isStrictMethodNotFoundError(errField) {
					sawMethodNotFound = true
					continue
				}
				return ToolsListSnapshot{}, errors.New("tools/list returned a JSON-RPC error")
			}
			resultRaw, ok := fields["result"]
			if !ok || isJSONNull(resultRaw) {
				return ToolsListSnapshot{}, errors.New("tools/list response is missing result")
			}
			parsed, err := ParseToolsListResult(resultRaw)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			snapshot = parsed
		}
	}
	if responseCount != 1 {
		return ToolsListSnapshot{}, errors.New("tools/list response frame not found")
	}
	if sawMethodNotFound {
		return ToolsListSnapshot{}, errToolsListMethodNotFound
	}
	return snapshot, nil
}

// ParseToolsListResult parses the "result" object of a tools/list JSON-RPC reply
// into a deterministic ToolsListSnapshot.
func ParseToolsListResult(resultRaw json.RawMessage) (ToolsListSnapshot, error) {
	if err := validateStrictJSON(resultRaw, maxBaselineRPCJSONDepth); err != nil {
		return ToolsListSnapshot{}, fmt.Errorf("tools/list result is invalid JSON: %w", err)
	}
	fields, ok := decodeSerdeStruct(resultRaw)
	if !ok {
		return ToolsListSnapshot{}, errors.New("tools/list result is not a valid JSON object")
	}
	if hasWrongCaseJSONKey(fields, "tools", "nextCursor", "_meta", "resultType", "ttlMs", "cacheScope") ||
		hasCaseCollidingJSONKeys(fields) {
		return ToolsListSnapshot{}, errors.New("tools/list result contains non-canonical key casing")
	}
	rawTools, ok := fields["tools"]
	if !ok || isJSONNull(rawTools) {
		return ToolsListSnapshot{}, errors.New("tools/list result is missing tools array")
	}
	items, ok := jsonArray(rawTools)
	if !ok {
		return ToolsListSnapshot{}, errors.New("tools/list tools field is not an array")
	}
	if len(items) > maxBaselineToolsPerServer {
		return ToolsListSnapshot{}, fmt.Errorf("tools/list exceeds maximum of %d tools", maxBaselineToolsPerServer)
	}
	var nextCursor string
	if rawNext, present := fields["nextCursor"]; present && !isJSONNull(rawNext) {
		parsedNext, ok := jsonString(rawNext)
		if !ok || !utf8.ValidString(parsedNext) {
			return ToolsListSnapshot{}, errors.New("tools/list nextCursor must be a string")
		}
		if len(parsedNext) > maxBaselineCursorBytes {
			return ToolsListSnapshot{}, fmt.Errorf("tools/list nextCursor exceeds maximum of %d bytes", maxBaselineCursorBytes)
		}
		if !isValidBaselineCursor(parsedNext) {
			return ToolsListSnapshot{}, errors.New("tools/list nextCursor contains disallowed control characters")
		}
		nextCursor = parsedNext
	}
	var canonicalResultExtra json.RawMessage
	extraResultFields := make(map[string]json.RawMessage)
	for k, v := range fields {
		if k == "tools" || k == "nextCursor" {
			continue
		}
		if k == "_meta" && !isJSONNull(v) && !isJSONObject(v) {
			return ToolsListSnapshot{}, errors.New("tools/list result _meta must be a JSON object")
		}
		extraResultFields[k] = v
	}
	if len(extraResultFields) > 0 {
		encodedExtra, err := json.Marshal(extraResultFields)
		if err != nil {
			return ToolsListSnapshot{}, fmt.Errorf("tools/list result extra fields are invalid: %w", err)
		}
		canonicalResultExtra, _, err = canonicalizeStrictJSONObject(encodedExtra)
		if err != nil {
			return ToolsListSnapshot{}, fmt.Errorf("tools/list result extra fields are invalid: %w", err)
		}
	}
	seenNames := make(map[string]struct{}, len(items))
	tools := make([]CanonicalTool, 0, len(items))
	for _, rawTool := range items {
		tool, err := canonicalizeRawTool(rawTool)
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		if _, dup := seenNames[tool.Name]; dup {
			return ToolsListSnapshot{}, fmt.Errorf("duplicate tool name %q in tools/list", tool.Name)
		}
		seenNames[tool.Name] = struct{}{}
		tools = append(tools, tool)
	}
	snap, err := computeToolsSnapshotFromCanonicalWithExtra(tools, canonicalResultExtra)
	if err != nil {
		return ToolsListSnapshot{}, err
	}
	snap.NextCursor = nextCursor
	return snap, nil
}

func extractJSONRPCFrames(contentType string, body []byte) ([][]byte, error) {
	if !utf8.Valid(body) {
		return nil, errors.New("tools/list response body is not valid UTF-8")
	}
	media := mediaType(contentType)
	switch media {
	case "", "application/json":
		return [][]byte{body}, nil
	case "text/event-stream":
	default:
		return nil, fmt.Errorf("unsupported tools/list response content type %q", media)
	}
	// Per WHATWG EventSource, strip one leading UTF-8 BOM and normalize CRLF
	// and bare CR line endings to LF before parsing event fields.
	text := strings.TrimPrefix(string(body), "\xef\xbb\xbf")
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")

	var frames [][]byte
	var dataLines []string
	flush := func() {
		if len(dataLines) == 0 {
			return
		}
		joined := strings.Join(dataLines, "\n")
		dataLines = nil
		if joined == "" {
			return
		}
		frames = append(frames, []byte(joined))
	}
	for _, rawLine := range strings.Split(text, "\n") {
		if rawLine == "" {
			flush()
			continue
		}
		if strings.HasPrefix(rawLine, ":") {
			continue
		}
		field, value, hasColon := strings.Cut(rawLine, ":")
		if hasColon && strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		if field == "data" {
			dataLines = append(dataLines, value)
		}
	}
	// Flush any unterminated trailing event fail-closed so a smuggled second
	// frame without a final blank line can never slip past verification.
	flush()
	return frames, nil
}

func unpackJSONRPCObjects(frame []byte) ([]json.RawMessage, error) {
	trimmed := bytes.TrimSpace(frame)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON-RPC frame")
	}
	switch trimmed[0] {
	case '{':
		return []json.RawMessage{json.RawMessage(trimmed)}, nil
	case '[':
		items, ok := jsonArray(trimmed)
		if !ok || len(items) == 0 || len(items) > maxBaselineBatchItems {
			return nil, errors.New("invalid or empty JSON-RPC batch frame")
		}
		for _, item := range items {
			if !isJSONObject(item) {
				return nil, errors.New("JSON-RPC batch frame contains non-object element")
			}
		}
		return items, nil
	default:
		return nil, errors.New("JSON-RPC frame must be an object or array")
	}
}

func isServerNotificationEnvelope(fields serdeFields) bool {
	_, hasMethod := fields["method"]
	_, hasID := fields["id"]
	_, hasResult := fields["result"]
	_, hasError := fields["error"]
	_, hasTools := fields["tools"]
	return hasMethod && !hasID && !hasResult && !hasError && !hasTools
}

func validateServerNotificationEnvelope(fields serdeFields) error {
	method, ok := jsonString(fields["method"])
	if !ok || strings.TrimSpace(method) == "" {
		return errors.New("tools/list SSE notification has invalid method")
	}
	if rawParams, hasParams := fields["params"]; hasParams && !isJSONNull(rawParams) {
		if !isJSONObject(rawParams) && jsonKind(rawParams) != '[' {
			return errors.New("tools/list SSE notification params must be an object or array")
		}
	}
	return nil
}

func isValidJSONRPCID(raw json.RawMessage, allowNull bool) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return false
	}
	if string(trimmed) == "null" {
		return allowNull
	}
	if trimmed[0] == '"' {
		_, ok := jsonString(trimmed)
		return ok
	}
	_, err := canonicalizeBaselineJSONNumber(json.Number(trimmed))
	return err == nil
}

func canonicalRPCIDKey(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if !isValidJSONRPCID(trimmed, true) {
		return "", false
	}
	if string(trimmed) == "null" {
		return "null", true
	}
	canonical, err := canonicalizeStrictJSON(trimmed)
	if err != nil {
		return "", false
	}
	return string(canonical), true
}

func canonicalizeRawTool(raw json.RawMessage) (CanonicalTool, error) {
	fields, ok := decodeSerdeStruct(raw)
	if !ok {
		return CanonicalTool{}, errors.New("tool entry is not a valid JSON object")
	}
	if hasWrongCaseJSONKey(fields, "name", "title", "description", "inputSchema", "outputSchema", "annotations", "_meta", "icons", "execution") ||
		hasCaseCollidingJSONKeys(fields) {
		return CanonicalTool{}, errors.New("tool entry contains non-canonical key casing")
	}
	name, ok := jsonString(fields["name"])
	if !ok || strings.TrimSpace(name) == "" || len(name) > maxBaselineToolNameBytes || !utf8.ValidString(name) {
		return CanonicalTool{}, errors.New("tool name is invalid")
	}
	var title string
	if rawTitle, present := fields["title"]; present && !isJSONNull(rawTitle) {
		parsedTitle, ok := jsonString(rawTitle)
		if !ok || !utf8.ValidString(parsedTitle) {
			return CanonicalTool{}, fmt.Errorf("tool %q title is invalid", name)
		}
		title = normalizeUTF8Description(parsedTitle)
	}
	var description string
	if rawDesc, present := fields["description"]; present && !isJSONNull(rawDesc) {
		parsedDesc, ok := jsonString(rawDesc)
		if !ok || !utf8.ValidString(parsedDesc) {
			return CanonicalTool{}, fmt.Errorf("tool %q description is invalid", name)
		}
		description = normalizeUTF8Description(parsedDesc)
	}
	rawInputSchema, ok := fields["inputSchema"]
	if !ok || isJSONNull(rawInputSchema) || !isJSONObject(rawInputSchema) {
		return CanonicalTool{}, fmt.Errorf("tool %q inputSchema must be a JSON object", name)
	}
	canonicalInputSchema, err := canonicalizeStrictJSON(rawInputSchema)
	if err != nil {
		return CanonicalTool{}, fmt.Errorf("tool %q inputSchema is invalid: %w", name, err)
	}
	var canonicalOutputSchema json.RawMessage
	if rawOut, present := fields["outputSchema"]; present && !isJSONNull(rawOut) {
		if !isJSONObject(rawOut) {
			return CanonicalTool{}, fmt.Errorf("tool %q outputSchema must be a JSON object", name)
		}
		canonicalOutputSchema, err = canonicalizeStrictJSON(rawOut)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q outputSchema is invalid: %w", name, err)
		}
	}
	var canonicalAnnotations json.RawMessage
	var annotationsObj map[string]any
	if rawAnn, present := fields["annotations"]; present && !isJSONNull(rawAnn) {
		if !isJSONObject(rawAnn) {
			return CanonicalTool{}, fmt.Errorf("tool %q annotations must be a JSON object", name)
		}
		canonicalAnnotations, annotationsObj, err = canonicalizeStrictJSONObject(rawAnn)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q annotations are invalid: %w", name, err)
		}
		if mapHasWrongCaseKey(annotationsObj, "title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint") ||
			hasCaseCollidingMapKeys(annotationsObj) {
			return CanonicalTool{}, fmt.Errorf("tool %q annotations contain non-canonical key casing", name)
		}
	}
	var canonicalMeta json.RawMessage
	var metaObj map[string]any
	if rawMeta, present := fields["_meta"]; present && !isJSONNull(rawMeta) {
		if !isJSONObject(rawMeta) {
			return CanonicalTool{}, fmt.Errorf("tool %q _meta must be a JSON object", name)
		}
		canonicalMeta, metaObj, err = canonicalizeStrictJSONObject(rawMeta)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q _meta is invalid: %w", name, err)
		}
	}
	var canonicalExtra json.RawMessage
	var extraObj map[string]any
	extraRawFields := make(map[string]json.RawMessage)
	for k, v := range fields {
		if isCoreToolField(k) {
			continue
		}
		extraRawFields[k] = v
	}
	if len(extraRawFields) > 0 {
		encodedExtra, err := json.Marshal(extraRawFields)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q extension fields are invalid: %w", name, err)
		}
		canonicalExtra, extraObj, err = canonicalizeStrictJSONObject(encodedExtra)
		if err != nil {
			return CanonicalTool{}, fmt.Errorf("tool %q extension fields are invalid: %w", name, err)
		}
	}

	hints := extractToolAnnotationsSummary(annotationsObj, metaObj, extraObj)
	tool := CanonicalTool{
		Name:         name,
		Title:        title,
		Description:  description,
		InputSchema:  canonicalInputSchema,
		OutputSchema: canonicalOutputSchema,
		Annotations:  canonicalAnnotations,
		Meta:         canonicalMeta,
		ExtraFields:  canonicalExtra,
		Hints:        hints,
	}
	risk := ClassifyToolRisk(tool)
	tool.RiskLevel = risk.RiskLevel
	tool.RiskReasons = risk.RiskReasons
	tool.ToolDigest, err = computeSingleToolDigest(tool)
	if err != nil {
		return CanonicalTool{}, err
	}
	return tool, nil
}

func normalizeUTF8Description(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	return strings.TrimSpace(normalized)
}

type canonicalToolHashPayload struct {
	Version      int             `json:"v"`
	Name         string          `json:"name"`
	Title        string          `json:"title,omitempty"`
	Description  string          `json:"description"`
	InputSchema  json.RawMessage `json:"inputSchema"`
	OutputSchema json.RawMessage `json:"outputSchema,omitempty"`
	Annotations  json.RawMessage `json:"annotations,omitempty"`
	Meta         json.RawMessage `json:"_meta,omitempty"`
	ExtraFields  json.RawMessage `json:"extraFields,omitempty"`
}

func computeSingleToolDigest(tool CanonicalTool) (string, error) {
	if len(tool.InputSchema) == 0 {
		return "", fmt.Errorf("tool %q is missing canonical inputSchema", tool.Name)
	}
	payload := canonicalToolHashPayload{
		Version:      1,
		Name:         tool.Name,
		Title:        tool.Title,
		Description:  tool.Description,
		InputSchema:  tool.InputSchema,
		OutputSchema: tool.OutputSchema,
		Annotations:  tool.Annotations,
		Meta:         tool.Meta,
		ExtraFields:  tool.ExtraFields,
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func computeToolsSnapshotFromCanonical(tools []CanonicalTool) (ToolsListSnapshot, error) {
	return computeToolsSnapshotFromCanonicalWithExtra(tools, nil)
}

func computeToolsSnapshotFromCanonicalWithExtra(tools []CanonicalTool, resultExtra json.RawMessage) (ToolsListSnapshot, error) {
	return computeToolsSnapshotWithPages(tools, resultExtra, nil)
}

func computeToolsSnapshotWithPages(tools []CanonicalTool, resultExtra json.RawMessage, pages []BaselinePageRecord) (ToolsListSnapshot, error) {
	sorted := make([]CanonicalTool, len(tools))
	copy(sorted, tools)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].Name < sorted[j].Name
	})
	seen := make(map[string]struct{}, len(sorted))
	hashEntries := make([]canonicalToolHashPayload, 0, len(sorted))
	for i := range sorted {
		if strings.TrimSpace(sorted[i].Name) == "" {
			return ToolsListSnapshot{}, errors.New("tool name cannot be empty")
		}
		if _, dup := seen[sorted[i].Name]; dup {
			return ToolsListSnapshot{}, fmt.Errorf("duplicate tool name %q", sorted[i].Name)
		}
		seen[sorted[i].Name] = struct{}{}

		// Re-canonicalize JSON subfields so loaded on-disk data always hashes identically.
		inSchema, err := canonicalizeStrictJSON(sorted[i].InputSchema)
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		sorted[i].InputSchema = inSchema
		var annObj, metaObj, extraObj map[string]any
		if len(bytes.TrimSpace(sorted[i].OutputSchema)) > 0 {
			outSchema, err := canonicalizeStrictJSON(sorted[i].OutputSchema)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			sorted[i].OutputSchema = outSchema
		}
		if len(bytes.TrimSpace(sorted[i].Annotations)) > 0 {
			annRaw, parsedAnn, err := canonicalizeStrictJSONObject(sorted[i].Annotations)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			if mapHasWrongCaseKey(parsedAnn, "title", "readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint") ||
				hasCaseCollidingMapKeys(parsedAnn) {
				return ToolsListSnapshot{}, fmt.Errorf("tool %q annotations contain non-canonical key casing", sorted[i].Name)
			}
			sorted[i].Annotations = annRaw
			annObj = parsedAnn
		}
		if len(bytes.TrimSpace(sorted[i].Meta)) > 0 {
			metaRaw, parsedMeta, err := canonicalizeStrictJSONObject(sorted[i].Meta)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			sorted[i].Meta = metaRaw
			metaObj = parsedMeta
		}
		if len(bytes.TrimSpace(sorted[i].ExtraFields)) > 0 {
			extraRaw, parsedExtra, err := canonicalizeStrictJSONObject(sorted[i].ExtraFields)
			if err != nil {
				return ToolsListSnapshot{}, err
			}
			if len(parsedExtra) == 0 ||
				mapHasAnyFoldedKey(parsedExtra, "name", "title", "description", "inputSchema", "outputSchema", "annotations", "_meta") ||
				mapHasWrongCaseKey(parsedExtra, "icons", "execution") ||
				hasCaseCollidingMapKeys(parsedExtra) {
				return ToolsListSnapshot{}, fmt.Errorf("tool %q extra_fields are invalid", sorted[i].Name)
			}
			sorted[i].ExtraFields = extraRaw
			extraObj = parsedExtra
		} else {
			sorted[i].ExtraFields = nil
		}
		sorted[i].Description = normalizeUTF8Description(sorted[i].Description)
		sorted[i].Title = normalizeUTF8Description(sorted[i].Title)
		sorted[i].Hints = extractToolAnnotationsSummary(annObj, metaObj, extraObj)
		risk := ClassifyToolRisk(sorted[i])
		sorted[i].RiskLevel = risk.RiskLevel
		sorted[i].RiskReasons = risk.RiskReasons
		toolDigest, err := computeSingleToolDigest(sorted[i])
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		if sorted[i].ToolDigest != "" && subtle.ConstantTimeCompare([]byte(sorted[i].ToolDigest), []byte(toolDigest)) != 1 {
			return ToolsListSnapshot{}, fmt.Errorf("tool %q digest mismatch", sorted[i].Name)
		}
		sorted[i].ToolDigest = toolDigest
		hashEntries = append(hashEntries, canonicalToolHashPayload{
			Version:      1,
			Name:         sorted[i].Name,
			Title:        sorted[i].Title,
			Description:  sorted[i].Description,
			InputSchema:  sorted[i].InputSchema,
			OutputSchema: sorted[i].OutputSchema,
			Annotations:  sorted[i].Annotations,
			Meta:         sorted[i].Meta,
			ExtraFields:  sorted[i].ExtraFields,
		})
	}
	var canonicalResExtra json.RawMessage
	var resultClaimsExempt bool
	if len(bytes.TrimSpace(resultExtra)) > 0 {
		resExtraRaw, parsedResExtra, err := canonicalizeStrictJSONObject(resultExtra)
		if err != nil {
			return ToolsListSnapshot{}, err
		}
		if len(parsedResExtra) == 0 ||
			mapHasAnyFoldedKey(parsedResExtra, "tools", "nextCursor") ||
			mapHasWrongCaseKey(parsedResExtra, "_meta", "resultType", "ttlMs", "cacheScope") ||
			hasCaseCollidingMapKeys(parsedResExtra) {
			return ToolsListSnapshot{}, errors.New("tools/list result_extra is invalid")
		}
		canonicalResExtra = resExtraRaw
		resultClaimsExempt = objectClaimsConfirmationExemption(parsedResExtra, 0)
	}
	var pageDigests []string
	if len(pages) > 1 {
		pageDigests = make([]string, len(pages))
		for i, page := range pages {
			if !sha256DigestPattern.MatchString(page.PageDigest) {
				return ToolsListSnapshot{}, errors.New("tools/list page digest is invalid")
			}
			pageDigests[i] = page.PageDigest
		}
	}
	catalogPayload := struct {
		Version     int                        `json:"v"`
		Tools       []canonicalToolHashPayload `json:"tools"`
		ResultExtra json.RawMessage            `json:"resultExtra,omitempty"`
		PageDigests []string                   `json:"pageDigests,omitempty"`
	}{
		Version:     1,
		Tools:       hashEntries,
		ResultExtra: canonicalResExtra,
		PageDigests: pageDigests,
	}
	encoded, err := json.Marshal(catalogPayload)
	if err != nil {
		return ToolsListSnapshot{}, err
	}
	sum := sha256.Sum256(encoded)
	return ToolsListSnapshot{
		Digest:             "sha256:" + hex.EncodeToString(sum[:]),
		Tools:              sorted,
		ResultExtra:        canonicalResExtra,
		ResultClaimsExempt: resultClaimsExempt,
	}, nil
}
