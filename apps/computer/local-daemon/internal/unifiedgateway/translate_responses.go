package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

type responsesRequest struct {
	Model              string           `json:"model"`
	Instructions       string           `json:"instructions,omitempty"`
	Input              json.RawMessage  `json:"input"`
	Tools              []map[string]any `json:"tools,omitempty"`
	ToolChoice         any              `json:"tool_choice,omitempty"`
	Stream             bool             `json:"stream,omitempty"`
	MaxOutputTokens    *int             `json:"max_output_tokens,omitempty"`
	Temperature        *float64         `json:"temperature,omitempty"`
	TopP               *float64         `json:"top_p,omitempty"`
	PreviousResponseID string           `json:"previous_response_id,omitempty"`
	Reasoning          *struct {
		Effort string `json:"effort,omitempty"`
	} `json:"reasoning,omitempty"`
	Text *struct {
		Format map[string]any `json:"format,omitempty"`
	} `json:"text,omitempty"`
}

func (s *Service) handleResponses(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONObjectBodyWithDeadline(w, r, maxInferenceBodyBytes, s.clientReadTimeout)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoOpenAIResponses, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "responses", "invalid_request", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var req responsesRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "responses", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	if strings.TrimSpace(req.PreviousResponseID) != "" {
		writeProtocolError(
			w,
			protoOpenAIResponses,
			http.StatusBadRequest,
			"invalid_request_error",
			"unsupported_parameter",
			"Stateful previous_response_id is not supported by the local unified gateway; pass full conversation history in input with store: false.",
		)
		s.recordRequestMetric(started, "responses", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	messages, hasImages, convErr := convertResponsesInputToMessages(req.Instructions, req.Input)
	if convErr != nil {
		writeProtocolError(w, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "invalid_input", convErr.Error())
		s.recordRequestMetric(started, "responses", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}

	upCtx, cancelUpstream := context.WithCancel(r.Context())
	defer cancelUpstream()

	cw := newCountingResponseWriter(w, s.clientWriteTimeout, cancelUpstream)
	var sseHeadersSent bool
	sendKeepalive := func() {
		if !req.Stream || cw.writeErr != nil {
			return
		}
		if !sseHeadersSent {
			cw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			cw.Header().Set("Cache-Control", "no-cache")
			cw.Header().Set("Connection", "keep-alive")
			cw.Header().Set("X-Accel-Buffering", "no")
			cw.WriteHeader(http.StatusOK)
			sseHeadersSent = true
		}
		_, _ = cw.WriteString(": keepalive\n\n")
		_ = cw.Flush()
	}

	prepared, prepErr := s.prepareModel(upCtx, req.Model, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(cw, protoOpenAIResponses, sseHeadersSent, prepErr, started, "responses", boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()
	model := prepared.Model

	if hasImages && !model.Vision {
		msg := fmt.Sprintf("Local model %q does not support image inputs.", model.ID)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	chatPayload := map[string]any{
		"model":    model.ServedModel,
		"messages": messages,
		"stream":   req.Stream,
	}
	if req.Stream {
		chatPayload["stream_options"] = map[string]any{"include_usage": true}
	}
	if req.MaxOutputTokens != nil && *req.MaxOutputTokens > 0 {
		chatPayload["max_tokens"] = *req.MaxOutputTokens
	}
	if req.Temperature != nil {
		chatPayload["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		chatPayload["top_p"] = *req.TopP
	}
	if req.Reasoning != nil && strings.TrimSpace(req.Reasoning.Effort) != "" {
		applyThinkingCompatibility(chatPayload, model, req.Reasoning.Effort, nil)
	}
	if len(req.Tools) > 0 {
		if converted := convertResponsesTools(req.Tools); len(converted) > 0 {
			chatPayload["tools"] = converted
		}
	}
	if req.ToolChoice != nil {
		chatPayload["tool_choice"] = convertResponsesToolChoice(req.ToolChoice)
	}
	if req.Text != nil && len(req.Text.Format) > 0 {
		if rf := convertResponsesTextFormat(req.Text.Format); rf != nil {
			chatPayload["response_format"] = rf
		}
	}

	encoded, err := json.Marshal(chatPayload)
	if err != nil {
		msg := "Failed to encode upstream request."
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIResponses, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	resp, headerTimedOut, err := forwardUpstreamChatRequestWithTimeout(upCtx, cancelUpstream, s.httpClient, model, encoded, s.upstreamIdleTimeout)
	if err != nil {
		state := "failed"
		status := http.StatusBadGateway
		code := "upstream_unavailable"
		msg := "Local model backend is unreachable."
		if headerTimedOut {
			status = http.StatusGatewayTimeout
			code = "upstream_timeout"
			msg = "Local model backend timed out waiting for response headers."
		} else if errors.Is(err, context.Canceled) || r.Context().Err() != nil || cw.writeErr != nil {
			state = "cancelled"
			status = 499
		}
		if state != "cancelled" {
			if !sseHeadersSent {
				writeProtocolError(cw, protoOpenAIResponses, status, "api_error", code, msg)
			} else {
				writeSSEErrorEvent(cw, protoOpenAIResponses, status, "api_error", code, msg)
			}
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer resp.Body.Close()

	idleReader := newIdleTimeoutReader(resp.Body, s.upstreamIdleTimeout, cancelUpstream)
	defer idleReader.Stop()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg, readErr := readUpstreamErrorMessage(resp.StatusCode, idleReader)
		status := resp.StatusCode
		code := "upstream_error"
		if readErr != nil && idleReader.TimedOut() {
			status = http.StatusGatewayTimeout
			code = "upstream_timeout"
			errMsg = "Local model backend timed out while sending error details."
		}
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, status, "api_error", code, errMsg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIResponses, status, "api_error", code, errMsg)
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !req.Stream {
		respBytes, readErr := readBoundedUpstreamBody(idleReader, maxInferenceBodyBytes)
		if readErr != nil {
			status := http.StatusBadGateway
			code := "upstream_read_failed"
			msg := "Failed to read local model response."
			if idleReader.TimedOut() {
				status = http.StatusGatewayTimeout
				code = "upstream_timeout"
				msg = "Local model backend timed out while sending response."
			} else if errors.Is(readErr, errUpstreamPayloadTooLarge) {
				code = "upstream_response_too_large"
				msg = readErr.Error()
			}
			writeProtocolError(cw, protoOpenAIResponses, status, "api_error", code, msg)
			s.recordRequestMetric(started, "responses", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		trimmedResp := bytes.TrimSpace(respBytes)
		if len(trimmedResp) == 0 || trimmedResp[0] != '{' {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local model backend returned non-object JSON.")
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if strictErr := validateStrictUpstreamJSONObject(trimmedResp); strictErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "invalid_upstream_response", strictErr.Error())
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if uErr := extractUpstreamErrorFromPayload(trimmedResp); uErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "upstream_error", uErr.Message)
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outObj, promptTok, compTok, parseErr := buildNonStreamResponsesObject(trimmedResp, model.ID, s.now().Unix())
		if parseErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "invalid_upstream_response", parseErr.Error())
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		encoded, encErr := marshalJSONResponse(outObj)
		if encErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode Responses API response.")
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusInternalServerError, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_, writeErr := cw.Write(encoded)
		status := http.StatusOK
		state := "complete"
		if writeErr != nil || cw.writeErr != nil {
			if r.Context().Err() != nil {
				status = 499
				state = "cancelled"
			} else {
				status = http.StatusInternalServerError
				state = "failed"
			}
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, status, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, state)
		return
	}

	if !sseHeadersSent {
		cw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		cw.Header().Set("Cache-Control", "no-cache")
		cw.Header().Set("Connection", "keep-alive")
		cw.Header().Set("X-Accel-Buffering", "no")
		cw.WriteHeader(http.StatusOK)
	}
	s.streamResponsesFromChatSSE(upCtx, r.Context(), idleReader, cw, model.ID, started, boundary, int64(len(rawBody)))
}

func convertResponsesInputToMessages(instructions string, rawInput json.RawMessage) ([]map[string]any, bool, error) {
	messages := make([]map[string]any, 0, 4)
	if trimmed := strings.TrimSpace(instructions); trimmed != "" {
		messages = append(messages, map[string]any{
			"role":    "system",
			"content": trimmed,
		})
	}
	trimmedInput := strings.TrimSpace(string(rawInput))
	if trimmedInput == "" || trimmedInput == "null" {
		if len(messages) == 0 {
			return nil, false, errors.New("field 'input' is required")
		}
		return messages, false, nil
	}
	var textInput string
	if json.Unmarshal(rawInput, &textInput) == nil {
		messages = append(messages, map[string]any{"role": "user", "content": textInput})
		return messages, false, nil
	}
	var rawItems []any
	if err := json.Unmarshal(rawInput, &rawItems); err != nil {
		return nil, false, errors.New("field 'input' must be a string or an array of input items")
	}
	hasImages := false
	for _, rawItem := range rawItems {
		item, ok := rawItem.(map[string]any)
		if !ok || item == nil {
			return nil, hasImages, errors.New("each item in 'input' must be a non-null JSON object")
		}
		itemType, _ := item["type"].(string)
		switch itemType {
		case "reasoning":
			continue
		case "function_call":
			callID, _ := item["call_id"].(string)
			if callID == "" {
				callID, _ = item["id"].(string)
			}
			if callID == "" {
				callID = randomID("call_")
			}
			name, _ := item["name"].(string)
			args, _ := item["arguments"].(string)
			tc := map[string]any{
				"id":   callID,
				"type": "function",
				"function": map[string]any{
					"name":      name,
					"arguments": args,
				},
			}
			if n := len(messages); n > 0 && messages[n-1]["role"] == "assistant" {
				if existing, ok := messages[n-1]["tool_calls"].([]map[string]any); ok {
					messages[n-1]["tool_calls"] = append(existing, tc)
					continue
				}
			}
			messages = append(messages, map[string]any{
				"role":       "assistant",
				"content":    nil,
				"tool_calls": []map[string]any{tc},
			})
		case "function_call_output":
			callID, _ := item["call_id"].(string)
			outText, outErr := validateResponsesToolOutput(item["output"])
			if outErr != nil {
				return nil, hasImages, outErr
			}
			messages = append(messages, map[string]any{
				"role":         "tool",
				"tool_call_id": callID,
				"content":      outText,
			})
		case "", "message":
			role, _ := item["role"].(string)
			if role == "" {
				role = "user"
			}
			normRole := strings.ToLower(strings.TrimSpace(role))
			if normRole == "developer" {
				normRole = "system"
			}
			contentVal, itemImages, err := convertResponsesContent(item["content"], normRole == "tool")
			if err != nil {
				return nil, itemImages, err
			}
			if itemImages {
				hasImages = true
			}
			messages = append(messages, map[string]any{
				"role":    normRole,
				"content": contentVal,
			})
		default:
			return nil, hasImages, fmt.Errorf("unsupported Responses input item type %q", itemType)
		}
	}
	if len(messages) == 0 {
		return nil, hasImages, errors.New("field 'input' must contain at least one message")
	}
	return messages, hasImages, nil
}

// validateResponsesToolOutput accepts text tool outputs and strictly rejects
// nested image/file/audio/object multimodal payloads fail-closed (never stringifying them).
func validateResponsesToolOutput(v any) (string, error) {
	switch val := v.(type) {
	case string:
		return val, nil
	case nil:
		return "", nil
	case []any:
		parts := make([]string, 0, len(val))
		for _, item := range val {
			obj, ok := item.(map[string]any)
			if !ok {
				return "", errors.New("function_call_output array entries must be JSON objects")
			}
			pt, _ := obj["type"].(string)
			switch pt {
			case "input_text", "output_text", "text":
				text, ok := obj["text"].(string)
				if !ok {
					return "", errors.New("function_call_output text item must include string field 'text'")
				}
				parts = append(parts, text)
			default:
				return "", fmt.Errorf("unsupported function_call_output item type %q; only text tool outputs are supported", pt)
			}
		}
		return strings.Join(parts, "\n"), nil
	case map[string]any:
		pt, _ := val["type"].(string)
		switch pt {
		case "input_text", "output_text", "text":
			text, ok := val["text"].(string)
			if !ok {
				return "", errors.New("function_call_output text item must include string field 'text'")
			}
			return text, nil
		default:
			return "", fmt.Errorf("unsupported function_call_output object type %q; only text tool outputs are supported", pt)
		}
	default:
		return "", errors.New("function_call_output must be a string or array of text items")
	}
}

func convertResponsesContent(raw any, forbidImages bool) (any, bool, error) {
	switch c := raw.(type) {
	case string:
		return c, false, nil
	case nil:
		return "", false, nil
	case []any:
		parts := make([]map[string]any, 0, len(c))
		hasImages := false
		for _, rawPart := range c {
			part, ok := rawPart.(map[string]any)
			if !ok {
				return nil, hasImages, errors.New("input content parts must be JSON objects")
			}
			pt, _ := part["type"].(string)
			switch pt {
			case "input_text", "output_text", "text":
				for k := range part {
					if k != "type" && k != "text" && k != "annotations" && k != "logprobs" {
						return nil, hasImages, fmt.Errorf("unsupported field %q inside Responses text part", k)
					}
				}
				text, ok := part["text"].(string)
				if !ok {
					return nil, hasImages, errors.New("Responses text content part must include string field 'text'")
				}
				parts = append(parts, map[string]any{"type": "text", "text": text})
			case "input_image":
				if forbidImages {
					return nil, true, errors.New("image content blocks inside tool messages are not supported by the local gateway")
				}
				for k := range part {
					if k != "type" && k != "image_url" && k != "detail" {
						return nil, true, fmt.Errorf("unsupported field %q inside Responses input_image part", k)
					}
				}
				hasImages = true
				imgURL, _ := part["image_url"].(string)
				if imgURL == "" {
					if nested, ok := part["image_url"].(map[string]any); ok {
						imgURL, _ = nested["url"].(string)
					}
				}
				normalizedURI, valErr := validateDataImageURL(imgURL)
				if valErr != nil {
					return nil, true, valErr
				}
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": normalizedURI},
				})
			default:
				return nil, hasImages, fmt.Errorf("unsupported Responses content type %q; local gateway allows text and inline base64 images only", pt)
			}
		}
		if !hasImages && len(parts) == 1 && parts[0]["type"] == "text" {
			return parts[0]["text"], false, nil
		}
		return parts, hasImages, nil
	default:
		return nil, false, errors.New("message content must be a string or array of content parts")
	}
}

func convertResponsesTools(tools []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		tt, _ := t["type"].(string)
		if tt != "function" {
			continue
		}
		if fnObj, ok := t["function"].(map[string]any); ok {
			out = append(out, map[string]any{"type": "function", "function": fnObj})
			continue
		}
		fn := map[string]any{}
		if name, ok := t["name"].(string); ok {
			fn["name"] = name
		}
		if desc, ok := t["description"].(string); ok && desc != "" {
			fn["description"] = desc
		}
		if params, ok := t["parameters"]; ok && params != nil {
			fn["parameters"] = params
		}
		if strict, ok := t["strict"]; ok {
			fn["strict"] = strict
		}
		out = append(out, map[string]any{"type": "function", "function": fn})
	}
	return out
}

func convertResponsesToolChoice(choice any) any {
	switch v := choice.(type) {
	case string:
		return v
	case map[string]any:
		if tt, _ := v["type"].(string); tt == "function" {
			if name, _ := v["name"].(string); name != "" {
				return map[string]any{
					"type":     "function",
					"function": map[string]any{"name": name},
				}
			}
		}
		return v
	default:
		return choice
	}
}

func convertResponsesTextFormat(format map[string]any) map[string]any {
	ft, _ := format["type"].(string)
	switch ft {
	case "json_object":
		return map[string]any{"type": "json_object"}
	case "json_schema":
		js := map[string]any{}
		for _, k := range []string{"name", "description", "schema", "strict"} {
			if val, exists := format[k]; exists {
				js[k] = val
			}
		}
		return map[string]any{"type": "json_schema", "json_schema": js}
	default:
		return nil
	}
}

func responsesTerminalStatus(finishReason string) (status string, incompleteDetails map[string]any) {
	if strings.EqualFold(strings.TrimSpace(finishReason), "length") {
		return "incomplete", map[string]any{"reason": "max_output_tokens"}
	}
	return "completed", nil
}

func buildNonStreamResponsesObject(raw []byte, modelID string, createdAt int64) (map[string]any, int, int, error) {
	if err := validateNonStreamChoices(raw); err != nil {
		return nil, 0, 0, err
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				Reasoning        string `json:"reasoning"`
				ToolCalls        []struct {
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
		Usage   *openAIUsage   `json:"usage"`
		Timings *openAITimings `json:"timings,omitempty"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, 0, 0, errors.New("upstream returned invalid JSON")
	}
	if len(parsed.Choices) == 0 {
		return nil, 0, 0, errors.New("upstream returned response with no choices")
	}

	output := make([]map[string]any, 0, 3)
	var outputText string
	var promptTok, compTok, reasonTok int
	if parsed.Usage != nil {
		promptTok = parsed.Usage.PromptTokens
		compTok = parsed.Usage.CompletionTokens
		if parsed.Usage.CompletionDetails != nil {
			reasonTok = parsed.Usage.CompletionDetails.ReasoningTokens
		}
	}

	finishReason := parsed.Choices[0].FinishReason
	isLengthTrunc := strings.EqualFold(strings.TrimSpace(finishReason), "length")
	itemStatus := "completed"
	if isLengthTrunc {
		itemStatus = "incomplete"
	}
	msg := parsed.Choices[0].Message
	reasoning := msg.ReasoningContent
	if reasoning == "" {
		reasoning = msg.Reasoning
	}
	content := msg.Content
	if reasoning == "" && content != "" {
		var sp thinkSplitter
		r1, c1 := sp.Push(content)
		r2, c2 := sp.Flush()
		reasoning = r1 + r2
		content = c1 + c2
	}
	if reasoning != "" {
		output = append(output, map[string]any{
			"id":      randomID("rs_"),
			"type":    "reasoning",
			"status":  itemStatus,
			"summary": []map[string]any{{"type": "summary_text", "text": reasoning}},
		})
	}
	if content != "" || len(msg.ToolCalls) == 0 {
		outputText = content
		output = append(output, map[string]any{
			"id":     randomID("msg_"),
			"type":   "message",
			"status": itemStatus,
			"role":   "assistant",
			"content": []map[string]any{{
				"type":        "output_text",
				"text":        content,
				"annotations": []any{},
			}},
		})
	}
	for i, tc := range msg.ToolCalls {
		argsValid := isCompleteToolArgsJSON(tc.Function.Arguments)
		if !isLengthTrunc && !argsValid {
			return nil, 0, 0, errUpstreamIncompleteToolArgs
		}
		fcStatus := "completed"
		if isLengthTrunc && (!argsValid || i == len(msg.ToolCalls)-1) {
			fcStatus = "incomplete"
		}
		callID := tc.ID
		if callID == "" {
			callID = randomID("call_")
		}
		output = append(output, map[string]any{
			"id":        randomID("fc_"),
			"type":      "function_call",
			"status":    fcStatus,
			"call_id":   callID,
			"name":      tc.Function.Name,
			"arguments": tc.Function.Arguments,
		})
	}

	respStatus, incompleteDetails := responsesTerminalStatus(finishReason)
	usageObj := map[string]any{
		"input_tokens":  promptTok,
		"output_tokens": compTok,
		"total_tokens":  promptTok + compTok,
		"output_tokens_details": map[string]any{
			"reasoning_tokens": reasonTok,
		},
	}
	if cachedTok, hasCached := extractCachedTokensFromStructs(parsed.Usage, parsed.Timings); hasCached {
		usageObj["input_tokens_details"] = map[string]any{
			"cached_tokens": cachedTok,
		}
	}
	respObj := map[string]any{
		"id":          randomID("resp_"),
		"object":      "response",
		"created_at":  createdAt,
		"status":      respStatus,
		"model":       modelID,
		"output":      output,
		"output_text": outputText,
		"usage":       usageObj,
	}
	if incompleteDetails != nil {
		respObj["incomplete_details"] = incompleteDetails
	}
	return respObj, promptTok, compTok, nil
}

type streamedToolCall struct {
	outputIndex int
	itemID      string
	callID      string
	name        string
	added       bool
	pendingArgs strings.Builder
	args        strings.Builder
}

type orderedOutputItem struct {
	outputIndex int
	item        map[string]any
}

func (s *Service) streamResponsesFromChatSSE(
	upCtx context.Context,
	clientCtx context.Context,
	idleReader *idleTimeoutReader,
	cw *countingResponseWriter,
	modelID string,
	started time.Time,
	boundary string,
	reqBytes int64,
) {
	respID := randomID("resp_")
	createdAt := s.now().Unix()
	seq := 0
	emit := func(eventType string, payload map[string]any) error {
		if cw.writeErr != nil {
			return cw.writeErr
		}
		payload["type"] = eventType
		payload["sequence_number"] = seq
		seq++
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		if _, err := cw.WriteString("event: " + eventType + "\ndata: "); err != nil {
			return err
		}
		if _, err := cw.Write(encoded); err != nil {
			return err
		}
		if _, err := cw.WriteString("\n\n"); err != nil {
			return err
		}
		return cw.Flush()
	}

	baseResp := func(status string, output []map[string]any, usage map[string]any, incompleteDetails map[string]any) map[string]any {
		r := map[string]any{
			"id":         respID,
			"object":     "response",
			"created_at": createdAt,
			"status":     status,
			"model":      modelID,
			"output":     output,
		}
		if usage != nil {
			r["usage"] = usage
		}
		if incompleteDetails != nil {
			r["incomplete_details"] = incompleteDetails
		}
		return r
	}

	_ = emit("response.created", map[string]any{"response": baseResp("in_progress", []map[string]any{}, nil, nil)})
	_ = emit("response.in_progress", map[string]any{"response": baseResp("in_progress", []map[string]any{}, nil, nil)})

	var (
		nextOutputIdx   int
		completedItems  []orderedOutputItem
		allOutputText   strings.Builder
		reasoningOpen   bool
		reasoningItemID string
		reasoningOutIdx int
		reasoningBuf    strings.Builder

		msgOpen   bool
		msgItemID string
		msgOutIdx int
		msgBuf    strings.Builder

		toolsByIdx   = map[int]*streamedToolCall{}
		splitter     thinkSplitter
		firstTokenAt time.Time
		promptTok    int
		compTok      int
		reasonTok    int
		cachedTok    int
		hasCached    bool
		sawChoice    bool
		finishReason string
	)

	openReasoning := func() error {
		if reasoningOpen {
			return nil
		}
		reasoningOpen = true
		reasoningOutIdx = nextOutputIdx
		nextOutputIdx++
		reasoningItemID = randomID("rs_")
		reasoningBuf.Reset()
		if err := emit("response.output_item.added", map[string]any{
			"output_index": reasoningOutIdx,
			"item": map[string]any{
				"id":      reasoningItemID,
				"type":    "reasoning",
				"status":  "in_progress",
				"summary": []any{},
			},
		}); err != nil {
			return err
		}
		return emit("response.reasoning_summary_part.added", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"part":          map[string]any{"type": "summary_text", "text": ""},
		})
	}
	closeReasoning := func(itemStatus string) error {
		if !reasoningOpen {
			return nil
		}
		reasoningOpen = false
		text := reasoningBuf.String()
		item := map[string]any{
			"id":      reasoningItemID,
			"type":    "reasoning",
			"status":  itemStatus,
			"summary": []map[string]any{{"type": "summary_text", "text": text}},
		}
		completedItems = append(completedItems, orderedOutputItem{outputIndex: reasoningOutIdx, item: item})
		if err := emit("response.reasoning_summary_text.done", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"text":          text,
		}); err != nil {
			return err
		}
		if err := emit("response.reasoning_summary_part.done", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"part":          map[string]any{"type": "summary_text", "text": text},
		}); err != nil {
			return err
		}
		return emit("response.output_item.done", map[string]any{
			"output_index": reasoningOutIdx,
			"item":         item,
		})
	}
	openMessage := func() error {
		if msgOpen {
			return nil
		}
		if err := closeReasoning("completed"); err != nil {
			return err
		}
		msgOpen = true
		msgOutIdx = nextOutputIdx
		nextOutputIdx++
		msgItemID = randomID("msg_")
		msgBuf.Reset()
		if err := emit("response.output_item.added", map[string]any{
			"output_index": msgOutIdx,
			"item": map[string]any{
				"id":      msgItemID,
				"type":    "message",
				"status":  "in_progress",
				"role":    "assistant",
				"content": []any{},
			},
		}); err != nil {
			return err
		}
		return emit("response.content_part.added", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"part":          map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
		})
	}
	closeMessage := func(itemStatus string) error {
		if !msgOpen {
			return nil
		}
		msgOpen = false
		text := msgBuf.String()
		allOutputText.WriteString(text)
		item := map[string]any{
			"id":     msgItemID,
			"type":   "message",
			"status": itemStatus,
			"role":   "assistant",
			"content": []map[string]any{{
				"type":        "output_text",
				"text":        text,
				"annotations": []any{},
			}},
		}
		completedItems = append(completedItems, orderedOutputItem{outputIndex: msgOutIdx, item: item})
		if err := emit("response.output_text.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"text":          text,
		}); err != nil {
			return err
		}
		if err := emit("response.content_part.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"part":          map[string]any{"type": "output_text", "text": text, "annotations": []any{}},
		}); err != nil {
			return err
		}
		return emit("response.output_item.done", map[string]any{
			"output_index": msgOutIdx,
			"item":         item,
		})
	}

	emitReasoningDelta := func(rText string) error {
		if rText == "" {
			return nil
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		if err := openReasoning(); err != nil {
			return err
		}
		reasoningBuf.WriteString(rText)
		return emit("response.reasoning_summary_text.delta", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"delta":         rText,
		})
	}
	emitContentDelta := func(cText string) error {
		if cText == "" {
			return nil
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		if err := openMessage(); err != nil {
			return err
		}
		msgBuf.WriteString(cText)
		return emit("response.output_text.delta", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"delta":         cText,
		})
	}

	ensureToolAdded := func(entry *streamedToolCall) error {
		if entry.added {
			return nil
		}
		if entry.callID == "" {
			entry.callID = randomID("call_")
		}
		// Assign output_index strictly at emission time so every
		// response.output_item.added fires contiguous indices (0, 1, 2, ...),
		// matching official openai-node ResponseAccumulator invariants even
		// when parallel tools receive IDs out of order.
		if entry.outputIndex < 0 {
			entry.outputIndex = nextOutputIdx
			nextOutputIdx++
		}
		entry.added = true
		if err := emit("response.output_item.added", map[string]any{
			"output_index": entry.outputIndex,
			"item": map[string]any{
				"id":        entry.itemID,
				"type":      "function_call",
				"status":    "in_progress",
				"call_id":   entry.callID,
				"name":      entry.name,
				"arguments": "",
			},
		}); err != nil {
			return err
		}
		if entry.pendingArgs.Len() > 0 {
			buffered := entry.pendingArgs.String()
			entry.pendingArgs.Reset()
			return emit("response.function_call_arguments.delta", map[string]any{
				"item_id":      entry.itemID,
				"output_index": entry.outputIndex,
				"delta":        buffered,
			})
		}
		return nil
	}

	streamErr := readOpenAISSE(upCtx, idleReader, func(data []byte) error {
		if cw.writeErr != nil {
			return cw.writeErr
		}
		chunkVal, valErr := validateStreamChunkChoicesRaw(data)
		if valErr != nil {
			return valErr
		}
		if chunkVal.firstChoiceDeltaProgress {
			sawChoice = true
		}
		var chunk openAIStreamChunk
		if err := json.Unmarshal(data, &chunk); err != nil {
			return fmt.Errorf("%w: %w", errUpstreamMalformedJSON, err)
		}
		if chunk.Usage != nil {
			promptTok = chunk.Usage.PromptTokens
			compTok = chunk.Usage.CompletionTokens
			if chunk.Usage.CompletionDetails != nil {
				reasonTok = chunk.Usage.CompletionDetails.ReasoningTokens
			}
		}
		if c, ok := extractCachedTokensFromStructs(chunk.Usage, chunk.Timings); ok {
			cachedTok = c
			hasCached = true
		}
		if len(chunk.Choices) == 0 {
			return nil
		}
		for _, c := range chunk.Choices {
			if c == nil {
				return errUpstreamMalformedJSON
			}
		}
		ch := chunk.Choices[0]
		if ch.FinishReason != nil && strings.TrimSpace(*ch.FinishReason) != "" {
			finishReason = *ch.FinishReason
			if !sawChoice {
				return errUpstreamEmptyStream
			}
		}
		if ch.Delta == nil {
			return nil
		}
		d := *ch.Delta
		rField := d.ReasoningContent
		if rField == "" {
			rField = d.Reasoning
		}
		if rField != "" {
			if err := emitReasoningDelta(rField); err != nil {
				return err
			}
		}
		if d.Content != "" {
			if rField == "" {
				rPart, cPart := splitter.Push(d.Content)
				if err := emitReasoningDelta(rPart); err != nil {
					return err
				}
				if err := emitContentDelta(cPart); err != nil {
					return err
				}
			} else {
				if err := emitContentDelta(d.Content); err != nil {
					return err
				}
			}
		}
		for _, tc := range d.ToolCalls {
			if firstTokenAt.IsZero() {
				firstTokenAt = s.now()
			}
			if err := closeReasoning("completed"); err != nil {
				return err
			}
			if err := closeMessage("completed"); err != nil {
				return err
			}
			entry, exists := toolsByIdx[tc.Index]
			if !exists {
				// Defer both callID synthesis and outputIndex assignment until
				// emission so late real IDs are preserved and emitted indices
				// remain strictly contiguous (0, 1, 2, ...).
				entry = &streamedToolCall{
					outputIndex: -1,
					itemID:      randomID("fc_"),
					callID:      tc.ID,
					name:        tc.Function.Name,
				}
				toolsByIdx[tc.Index] = entry
			} else {
				if tc.ID != "" && !entry.added && entry.callID == "" {
					entry.callID = tc.ID
				}
				if tc.Function.Name != "" && entry.name == "" {
					entry.name = tc.Function.Name
				}
			}
			if tc.Function.Arguments != "" {
				entry.args.WriteString(tc.Function.Arguments)
			}
			// Stream live once both real callID and name are known; otherwise buffer.
			if entry.name != "" && entry.callID != "" {
				if !entry.added {
					if tc.Function.Arguments != "" {
						entry.pendingArgs.WriteString(tc.Function.Arguments)
					}
					if err := ensureToolAdded(entry); err != nil {
						return err
					}
				} else if tc.Function.Arguments != "" {
					if err := emit("response.function_call_arguments.delta", map[string]any{
						"item_id":      entry.itemID,
						"output_index": entry.outputIndex,
						"delta":        tc.Function.Arguments,
					}); err != nil {
						return err
					}
				}
			} else if tc.Function.Arguments != "" {
				entry.pendingArgs.WriteString(tc.Function.Arguments)
			}
		}
		return nil
	})

	usageObj := map[string]any{
		"input_tokens":  promptTok,
		"output_tokens": compTok,
		"total_tokens":  promptTok + compTok,
		"output_tokens_details": map[string]any{
			"reasoning_tokens": reasonTok,
		},
	}
	if hasCached {
		usageObj["input_tokens_details"] = map[string]any{
			"cached_tokens": cachedTok,
		}
	}

	termStatus, incompleteDetails := responsesTerminalStatus(finishReason)
	isLengthTrunc := termStatus == "incomplete"

	if streamErr == nil {
		if !sawChoice {
			streamErr = errUpstreamEmptyStream
		} else if !isLengthTrunc {
			for _, entry := range toolsByIdx {
				if !isCompleteToolArgsJSON(entry.args.String()) {
					streamErr = errUpstreamIncompleteToolArgs
					break
				}
			}
		}
	}

	// Check failure BEFORE finalizing open/partial items so truncated tool calls
	// or mid-stream upstream errors are NEVER announced as completed!
	if streamErr != nil {
		state := "failed"
		status := http.StatusBadGateway
		errMsg := streamErr.Error()
		if idleReader.TimedOut() {
			status = http.StatusGatewayTimeout
			errMsg = "Local model stream timed out waiting for data."
		} else if errors.Is(streamErr, context.Canceled) || clientCtx.Err() != nil || cw.writeErr != nil {
			state = "cancelled"
			status = 499
		}
		if state != "cancelled" {
			sort.Slice(completedItems, func(i, j int) bool {
				return completedItems[i].outputIndex < completedItems[j].outputIndex
			})
			partialOutput := make([]map[string]any, 0, len(completedItems))
			for _, ci := range completedItems {
				partialOutput = append(partialOutput, ci.item)
			}
			failedResp := baseResp("failed", partialOutput, usageObj, nil)
			failedResp["error"] = map[string]any{
				"code":    "upstream_stream_error",
				"message": errMsg,
			}
			_ = emit("response.failed", map[string]any{"response": failedResp})
		}
		var ttftMs int64
		if !firstTokenAt.IsZero() {
			ttftMs = firstTokenAt.Sub(started).Milliseconds()
		}
		s.recordRequestMetric(started, "responses", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
		return
	}

	// Clean [DONE] completion: flush remaining <think> buffer & close open items.
	finalItemStatus := "completed"
	if isLengthTrunc {
		finalItemStatus = "incomplete"
	}
	rRem, cRem := splitter.Flush()
	_ = emitReasoningDelta(rRem)
	_ = emitContentDelta(cRem)
	_ = closeReasoning(finalItemStatus)
	_ = closeMessage(finalItemStatus)

	toolIndices := make([]int, 0, len(toolsByIdx))
	for idx := range toolsByIdx {
		toolIndices = append(toolIndices, idx)
	}
	sort.Ints(toolIndices)
	for pos, idx := range toolIndices {
		entry := toolsByIdx[idx]
		_ = ensureToolAdded(entry)
		finalArgs := entry.args.String()
		truncatedTool := isLengthTrunc && (!isCompleteToolArgsJSON(finalArgs) || pos == len(toolIndices)-1)
		fcStatus := "completed"
		if truncatedTool {
			fcStatus = "incomplete"
		}
		item := map[string]any{
			"id":        entry.itemID,
			"type":      "function_call",
			"status":    fcStatus,
			"call_id":   entry.callID,
			"name":      entry.name,
			"arguments": finalArgs,
		}
		completedItems = append(completedItems, orderedOutputItem{outputIndex: entry.outputIndex, item: item})
		// NEVER emit function_call_arguments.done on a length-truncated tool call!
		if !truncatedTool {
			_ = emit("response.function_call_arguments.done", map[string]any{
				"item_id":      entry.itemID,
				"output_index": entry.outputIndex,
				"arguments":    finalArgs,
			})
		}
		_ = emit("response.output_item.done", map[string]any{
			"output_index": entry.outputIndex,
			"item":         item,
		})
	}

	sort.Slice(completedItems, func(i, j int) bool {
		return completedItems[i].outputIndex < completedItems[j].outputIndex
	})
	finalOutput := make([]map[string]any, 0, len(completedItems))
	for _, ci := range completedItems {
		finalOutput = append(finalOutput, ci.item)
	}

	finalResp := baseResp(termStatus, finalOutput, usageObj, incompleteDetails)
	finalResp["output_text"] = allOutputText.String()
	var finalEmitErr error
	if isLengthTrunc {
		finalEmitErr = emit("response.incomplete", map[string]any{"response": finalResp})
	} else {
		finalEmitErr = emit("response.completed", map[string]any{"response": finalResp})
	}

	status := http.StatusOK
	state := "complete"
	if finalEmitErr != nil || cw.writeErr != nil {
		if clientCtx.Err() != nil {
			status = 499
			state = "cancelled"
		} else {
			status = http.StatusInternalServerError
			state = "failed"
		}
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "responses", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
}
