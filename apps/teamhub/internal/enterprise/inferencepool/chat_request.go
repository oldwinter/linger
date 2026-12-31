package inferencepool

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
)

// PreparedChatRequest holds the strictly validated model name, streaming flag,
// and canonical JSON body for a /v1/chat/completions proxy request.
type PreparedChatRequest struct {
	Model       string
	Stream      bool
	ForwardBody []byte
}

// PrepareChatRequest strictly validates and canonicalizes a /v1/chat/completions
// JSON request body. It requires a single top-level JSON object with no
// trailing tokens, rejects duplicate top-level keys and non-canonical casing on
// security-sensitive fields ("model", "stream", "stream_options"), validates
// "model" as a non-empty JSON string, and ensures the forwarded body carries
// the exact canonical "model" key and value (plus stream_options.include_usage
// for streaming requests) so authorization and upstream dispatch cannot diverge.
func PrepareChatRequest(rawBody []byte) (PreparedChatRequest, error) {
	payload, escapedSensitiveKey, err := parseStrictJSONObject(rawBody, "model", "stream", "stream_options")
	if err != nil {
		return PreparedChatRequest{}, err
	}

	rawModelJSON, hasModel := payload["model"]
	if !hasModel {
		return PreparedChatRequest{}, invalidChatRequestError("model field is required")
	}
	trimmedModelJSON := bytes.TrimSpace(rawModelJSON)
	if len(trimmedModelJSON) < 2 || trimmedModelJSON[0] != '"' {
		return PreparedChatRequest{}, invalidChatRequestError("model field must be a non-empty string")
	}
	var rawModel string
	if unmarshalErr := json.Unmarshal(trimmedModelJSON, &rawModel); unmarshalErr != nil {
		return PreparedChatRequest{}, invalidChatRequestError("model field must be a valid JSON string")
	}
	model := strings.TrimSpace(rawModel)
	if model == "" {
		return PreparedChatRequest{}, invalidChatRequestError("model field is required")
	}

	canonicalModelJSON, marshalErr := json.Marshal(model)
	if marshalErr != nil {
		return PreparedChatRequest{}, invalidChatRequestError(fmt.Sprintf("canonicalize model field: %v", marshalErr))
	}
	needsRewrite := escapedSensitiveKey || !bytes.Equal(trimmedModelJSON, canonicalModelJSON)
	if needsRewrite {
		payload["model"] = canonicalModelJSON
	}

	var stream bool
	if rawStreamJSON, exists := payload["stream"]; exists {
		trimmedStream := bytes.TrimSpace(rawStreamJSON)
		if !bytes.Equal(trimmedStream, []byte("null")) {
			if unmarshalErr := json.Unmarshal(trimmedStream, &stream); unmarshalErr != nil {
				return PreparedChatRequest{}, invalidChatRequestError("stream field must be a boolean")
			}
		}
	}
	if !stream {
		if !needsRewrite {
			return PreparedChatRequest{
				Model:       model,
				Stream:      false,
				ForwardBody: rawBody,
			}, nil
		}
		encoded, encErr := marshalRawJSONObject(payload)
		if encErr != nil {
			return PreparedChatRequest{}, invalidChatRequestError(fmt.Sprintf("re-encode chat request: %v", encErr))
		}
		return PreparedChatRequest{
			Model:       model,
			Stream:      false,
			ForwardBody: encoded,
		}, nil
	}

	// Ensure stream_options.include_usage is enabled so upstream servers emit
	// exact token usage in the final SSE chunk while preserving caller options
	// and forwarding heavy nested fields (messages, tools, attachments) as raw JSON.
	var (
		streamOpts        map[string]json.RawMessage
		hasCanonicalUsage bool
	)
	if optsJSON, exists := payload["stream_options"]; exists {
		trimmedOpts := bytes.TrimSpace(optsJSON)
		if !bytes.Equal(trimmedOpts, []byte("null")) {
			parsedOpts, escapedOptsKey, optsErr := parseStrictJSONObject(trimmedOpts, "include_usage")
			if optsErr != nil {
				return PreparedChatRequest{}, optsErr
			}
			streamOpts = parsedOpts
			if incJSON, ok := streamOpts["include_usage"]; ok {
				if !escapedOptsKey && bytes.Equal(bytes.TrimSpace(incJSON), []byte("true")) {
					hasCanonicalUsage = true
				}
			}
		}
	}
	if hasCanonicalUsage && !needsRewrite {
		return PreparedChatRequest{
			Model:       model,
			Stream:      true,
			ForwardBody: rawBody,
		}, nil
	}
	if streamOpts == nil {
		streamOpts = make(map[string]json.RawMessage, 1)
	}
	streamOpts["include_usage"] = json.RawMessage("true")
	encodedOpts, encOptsErr := marshalRawJSONObject(streamOpts)
	if encOptsErr != nil {
		return PreparedChatRequest{}, invalidChatRequestError(fmt.Sprintf("re-encode streaming request: %v", encOptsErr))
	}
	payload["stream_options"] = json.RawMessage(encodedOpts)

	encoded, encErr := marshalRawJSONObject(payload)
	if encErr != nil {
		return PreparedChatRequest{}, invalidChatRequestError(fmt.Sprintf("re-encode streaming request: %v", encErr))
	}
	return PreparedChatRequest{
		Model:       model,
		Stream:      true,
		ForwardBody: encoded,
	}, nil
}

func prepareChatRequest(rawBody []byte) (model string, stream bool, forwardBody []byte, err error) {
	prepared, err := PrepareChatRequest(rawBody)
	if err != nil {
		return "", false, nil, err
	}
	return prepared.Model, prepared.Stream, prepared.ForwardBody, nil
}

func parseStrictJSONObject(raw []byte, sensitiveLowerKeys ...string) (map[string]json.RawMessage, bool, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.Token()
	if err != nil {
		return nil, false, invalidChatRequestError(fmt.Sprintf("invalid JSON body: %v", err))
	}
	delim, ok := tok.(json.Delim)
	if !ok || delim != '{' {
		return nil, false, invalidChatRequestError("request body must be a JSON object")
	}

	fields := make(map[string]json.RawMessage)
	escapedSensitiveKey := false

	for dec.More() {
		keyStart := dec.InputOffset()
		keyTok, tokErr := dec.Token()
		if tokErr != nil {
			return nil, false, invalidChatRequestError(fmt.Sprintf("invalid JSON body: %v", tokErr))
		}
		key, isStr := keyTok.(string)
		if !isStr {
			return nil, false, invalidChatRequestError("invalid JSON object key")
		}
		keyEnd := dec.InputOffset()

		isSensitive := false
		for _, want := range sensitiveLowerKeys {
			if strings.EqualFold(key, want) {
				if key != want {
					return nil, false, invalidChatRequestError(fmt.Sprintf("non-canonical JSON key %q is not allowed", key))
				}
				isSensitive = true
				break
			}
		}

		if _, dup := fields[key]; dup {
			return nil, false, invalidChatRequestError(fmt.Sprintf("duplicate JSON key %q", key))
		}

		if isSensitive && !rawKeyMatchesLiteral(raw, keyStart, keyEnd, key) {
			escapedSensitiveKey = true
		}

		var rawVal json.RawMessage
		if decErr := dec.Decode(&rawVal); decErr != nil {
			return nil, false, invalidChatRequestError(fmt.Sprintf("invalid JSON body: %v", decErr))
		}
		fields[key] = rawVal
	}

	endTok, err := dec.Token()
	if err != nil {
		return nil, false, invalidChatRequestError(fmt.Sprintf("invalid JSON body: %v", err))
	}
	if endDelim, isDelim := endTok.(json.Delim); !isDelim || endDelim != '}' {
		return nil, false, invalidChatRequestError("invalid JSON body: expected closing brace")
	}

	if extraTok, extraErr := dec.Token(); extraErr != io.EOF {
		if extraErr != nil {
			return nil, false, invalidChatRequestError(fmt.Sprintf("invalid trailing JSON data: %v", extraErr))
		}
		return nil, false, invalidChatRequestError(fmt.Sprintf("unexpected trailing JSON token %v", extraTok))
	}

	return fields, escapedSensitiveKey, nil
}

func rawKeyMatchesLiteral(raw []byte, start, end int64, literal string) bool {
	if start < 0 || end <= start || end > int64(len(raw)) {
		return false
	}
	segment := bytes.TrimSpace(raw[start:end])
	if len(segment) > 0 && segment[0] == ',' {
		segment = bytes.TrimSpace(segment[1:])
	}
	if len(segment) != len(literal)+2 || segment[0] != '"' || segment[len(segment)-1] != '"' {
		return false
	}
	return string(segment[1:len(segment)-1]) == literal
}

func invalidChatRequestError(msg string) error {
	return &PoolError{
		Code:       ErrCodeInvalidRequest,
		Message:    msg,
		HTTPStatus: http.StatusBadRequest,
		Err:        ErrInvalidRequest,
	}
}

// marshalRawJSONObject encodes a map of already-validated json.RawMessage values
// into a single pre-sized buffer without re-parsing or compacting large nested
// values such as messages, tools, or base64 attachments.
func marshalRawJSONObject(payload map[string]json.RawMessage) ([]byte, error) {
	keys := make([]string, 0, len(payload))
	total := 2 // '{' and '}'
	for k, v := range payload {
		keys = append(keys, k)
		total += len(k) + len(v) + 4 // '"', '"', ':', ','
	}
	slices.Sort(keys)

	buf := make([]byte, 0, total)
	buf = append(buf, '{')
	for i, k := range keys {
		if i > 0 {
			buf = append(buf, ',')
		}
		var err error
		buf, err = appendJSONKey(buf, k)
		if err != nil {
			return nil, err
		}
		buf = append(buf, ':')
		buf = append(buf, payload[k]...)
	}
	buf = append(buf, '}')
	return buf, nil
}

func appendJSONKey(buf []byte, s string) ([]byte, error) {
	simple := true
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c >= 0x7f || c == '"' || c == '\\' || c == '<' || c == '>' || c == '&' {
			simple = false
			break
		}
	}
	if simple {
		buf = append(buf, '"')
		buf = append(buf, s...)
		buf = append(buf, '"')
		return buf, nil
	}
	encoded, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	return append(buf, encoded...), nil
}
