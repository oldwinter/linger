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
// (JSON or SSE), rejects duplicate JSON keys and duplicate tool names, and
// returns a deterministic sorted ToolsListSnapshot with canonical SHA-256 digests.
func ParseToolsListResponse(requestID json.RawMessage, contentType string, body []byte) (ToolsListSnapshot, error) {
	if len(body) == 0 || len(body) > maxBodyBytes {
		return ToolsListSnapshot{}, errors.New("tools/list response body is empty or exceeds limit")
	}
	frames := extractJSONRPCFrames(contentType, body)
	for _, frame := range frames {
		fields, ok := decodeSerdeStruct(frame)
		if !ok {
			continue
		}
		if len(bytes.TrimSpace(requestID)) > 0 && !sameRPCID(fields["id"], requestID) {
			continue
		}
		if errField := fields["error"]; errField != nil && !isJSONNull(errField) {
			return ToolsListSnapshot{}, errors.New("tools/list returned a JSON-RPC error")
		}
		if !fields.required("jsonrpc", isJSONStringIn("2.0")) {
			return ToolsListSnapshot{}, errors.New("tools/list returned an invalid JSON-RPC envelope")
		}
		resultRaw, ok := fields["result"]
		if !ok || isJSONNull(resultRaw) {
			return ToolsListSnapshot{}, errors.New("tools/list response is missing result")
		}
		return ParseToolsListResult(resultRaw)
	}
	return ToolsListSnapshot{}, errors.New("tools/list response frame not found")
}

// ParseToolsListResult parses the "result" object of a tools/list JSON-RPC reply
// into a deterministic ToolsListSnapshot.
func ParseToolsListResult(resultRaw json.RawMessage) (ToolsListSnapshot, error) {
	fields, ok := decodeSerdeStruct(resultRaw)
	if !ok {
		return ToolsListSnapshot{}, errors.New("tools/list result is not a valid JSON object")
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
	return computeToolsSnapshotFromCanonical(tools)
}

func extractJSONRPCFrames(contentType string, body []byte) [][]byte {
	if mediaType(contentType) != "text/event-stream" {
		return [][]byte{body}
	}
	var frames [][]byte
	var current []string
	flush := func() {
		if len(current) == 0 {
			return
		}
		joined := strings.TrimSpace(strings.Join(current, "\n"))
		if joined != "" {
			frames = append(frames, []byte(joined))
		}
		current = nil
	}
	for _, rawLine := range strings.Split(strings.ReplaceAll(string(body), "\r\n", "\n"), "\n") {
		if rawLine == "" {
			flush()
			continue
		}
		if data, ok := strings.CutPrefix(rawLine, "data:"); ok {
			current = append(current, strings.TrimSpace(data))
		}
	}
	flush()
	return frames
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
