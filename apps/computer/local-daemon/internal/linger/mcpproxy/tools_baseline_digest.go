package mcpproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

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
			if hasWrongCaseJSONKey(fields, "jsonrpc", "id", "method", "params", "result", "error", "tools") {
				return ToolsListSnapshot{}, errors.New("tools/list response frame contains non-canonical JSON-RPC key casing")
			}
			if !fields.required("jsonrpc", isJSONStringIn("2.0")) {
				return ToolsListSnapshot{}, errors.New("tools/list returned an invalid JSON-RPC envelope")
			}
			if isServerNotificationEnvelope(fields) {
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
			rawID, hasID := fields["id"]
			if !hasID || !isValidJSONRPCID(rawID, len(trimmedReqID) == 0) {
				return ToolsListSnapshot{}, errors.New("tools/list response is missing a valid JSON-RPC id")
			}
			if len(trimmedReqID) > 0 && !sameRPCID(rawID, trimmedReqID) {
				return ToolsListSnapshot{}, errors.New("tools/list response id does not match request")
			}
			if errField, present := fields["error"]; present && !isJSONNull(errField) {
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
	if hasWrongCaseJSONKey(fields, "tools", "nextCursor") {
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
		nextCursor = parsedNext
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
	snap, err := computeToolsSnapshotFromCanonical(tools)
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

// validateStrictJSON validates UTF-8 encoding, JSON syntax, bounded nesting
// depth, duplicate object keys at every depth, and rejects any trailing
// non-whitespace bytes after the root JSON value.
func validateStrictJSON(raw []byte, maxDepth int) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return errors.New("empty JSON payload")
	}
	if !utf8.Valid(trimmed) {
		return errors.New("invalid UTF-8 in JSON payload")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	if err := validateStrictJSONValue(dec, 0, maxDepth); err != nil {
		return err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing JSON content")
	}
	return nil
}

func validateStrictJSONValue(dec *json.Decoder, depth, maxDepth int) error {
	if depth > maxDepth {
		return errors.New("JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			seen := make(map[string]struct{})
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return err
				}
				key, ok := keyTok.(string)
				if !ok {
					return errors.New("JSON object key must be a string")
				}
				if _, dup := seen[key]; dup {
					return fmt.Errorf("duplicate JSON key %q", key)
				}
				seen[key] = struct{}{}
				if err := validateStrictJSONValue(dec, depth+1, maxDepth); err != nil {
					return err
				}
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				return errors.New("unterminated JSON object")
			}
			return nil
		case '[':
			for dec.More() {
				if err := validateStrictJSONValue(dec, depth+1, maxDepth); err != nil {
					return err
				}
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				return errors.New("unterminated JSON array")
			}
			return nil
		default:
			return errors.New("unexpected JSON delimiter")
		}
	case json.Number, string, bool, nil:
		return nil
	default:
		return errors.New("unsupported JSON token")
	}
}

func hasWrongCaseJSONKey(fields serdeFields, canonicalKeys ...string) bool {
	for k := range fields {
		for _, canonical := range canonicalKeys {
			if k != canonical && strings.EqualFold(k, canonical) {
				return true
			}
		}
	}
	return false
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

	hints := extractToolAnnotationsSummary(annotationsObj, metaObj)
	tool := CanonicalTool{
		Name:         name,
		Title:        title,
		Description:  description,
		InputSchema:  canonicalInputSchema,
		OutputSchema: canonicalOutputSchema,
		Annotations:  canonicalAnnotations,
		Meta:         canonicalMeta,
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
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return "sha256:" + hex.EncodeToString(sum[:]), nil
}

func computeToolsSnapshotFromCanonical(tools []CanonicalTool) (ToolsListSnapshot, error) {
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
		var annObj, metaObj map[string]any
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
		sorted[i].Description = normalizeUTF8Description(sorted[i].Description)
		sorted[i].Title = normalizeUTF8Description(sorted[i].Title)
		sorted[i].Hints = extractToolAnnotationsSummary(annObj, metaObj)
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
		})
	}
	catalogPayload := struct {
		Version int                        `json:"v"`
		Tools   []canonicalToolHashPayload `json:"tools"`
	}{
		Version: 1,
		Tools:   hashEntries,
	}
	encoded, err := json.Marshal(catalogPayload)
	if err != nil {
		return ToolsListSnapshot{}, err
	}
	sum := sha256.Sum256(encoded)
	return ToolsListSnapshot{
		Digest: "sha256:" + hex.EncodeToString(sum[:]),
		Tools:  sorted,
	}, nil
}

// canonicalizeStrictJSON recursively decodes raw JSON while rejecting duplicate
// object keys at every nesting level, normalizing JSON numbers, and emitting
// compact deterministic JSON with lexicographically sorted keys.
func canonicalizeStrictJSON(raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty JSON value")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, errors.New("unexpected trailing JSON content")
	}
	encoded, err := json.Marshal(val)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(encoded), nil
}

func canonicalizeStrictJSONObject(raw json.RawMessage) (json.RawMessage, map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil, errors.New("empty JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	val, err := decodeStrictCanonicalValue(dec, 0)
	if err != nil {
		return nil, nil, err
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return nil, nil, errors.New("unexpected trailing JSON content")
	}
	obj, ok := val.(map[string]any)
	if !ok {
		return nil, nil, errors.New("expected JSON object")
	}
	encoded, err := json.Marshal(obj)
	if err != nil {
		return nil, nil, err
	}
	return json.RawMessage(encoded), obj, nil
}

func decodeStrictCanonicalValue(dec *json.Decoder, depth int) (any, error) {
	if depth > maxCanonicalJSONDepth {
		return nil, errors.New("JSON nesting depth exceeded")
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch v := tok.(type) {
	case json.Delim:
		switch v {
		case '{':
			obj := make(map[string]any)
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, errors.New("JSON object key must be a string")
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("duplicate JSON key %q", key)
				}
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				obj[key] = elem
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim('}') {
				return nil, errors.New("unterminated JSON object")
			}
			return obj, nil
		case '[':
			arr := make([]any, 0)
			for dec.More() {
				elem, err := decodeStrictCanonicalValue(dec, depth+1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, elem)
			}
			end, err := dec.Token()
			if err != nil || end != json.Delim(']') {
				return nil, errors.New("unterminated JSON array")
			}
			return arr, nil
		default:
			return nil, errors.New("unexpected JSON delimiter")
		}
	case json.Number:
		return canonicalizeBaselineJSONNumber(v)
	case string, bool, nil:
		return v, nil
	default:
		return nil, errors.New("unsupported JSON token")
	}
}

func canonicalizeBaselineJSONNumber(raw json.Number) (json.Number, error) {
	s := strings.TrimSpace(string(raw))
	matches := canonicalJSONNumberPattern.FindStringSubmatch(s)
	if matches == nil {
		return "", errors.New("invalid JSON number")
	}
	neg := matches[1] == "-"
	intPart := matches[2]
	fracPart := matches[3]
	expPart := matches[4]

	var exp int64
	if expPart != "" {
		parsed, err := strconv.ParseInt(expPart, 10, 64)
		if err != nil || parsed < -maxBaselineJSONNumberExp || parsed > maxBaselineJSONNumberExp {
			return "", errors.New("JSON number exponent out of bounds")
		}
		exp = parsed
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return json.Number("0"), nil
	}
	scale := int64(len(fracPart)) - exp
	for len(digits) > 0 && digits[len(digits)-1] == '0' {
		digits = digits[:len(digits)-1]
		scale--
	}
	sign := ""
	if neg {
		sign = "-"
	}
	if scale <= 0 {
		trailingZeros := int(-scale)
		if len(digits)+trailingZeros > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		return json.Number(sign + digits + strings.Repeat("0", trailingZeros)), nil
	}
	if int64(len(digits)) > scale {
		if len(digits) > maxBaselineJSONDigits {
			return "", errors.New("JSON number exceeds digit budget")
		}
		split := len(digits) - int(scale)
		return json.Number(sign + digits[:split] + "." + digits[split:]), nil
	}
	leadingZeros := int(scale) - len(digits)
	if leadingZeros+len(digits) > maxBaselineJSONDigits {
		return "", errors.New("JSON number exceeds digit budget")
	}
	return json.Number(sign + "0." + strings.Repeat("0", leadingZeros) + digits), nil
}
