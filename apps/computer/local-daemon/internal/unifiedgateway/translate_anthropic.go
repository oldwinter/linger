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
	"unicode"
	"unicode/utf8"
)

type anthropicRequest struct {
	Model         string           `json:"model"`
	System        json.RawMessage  `json:"system,omitempty"`
	Messages      []map[string]any `json:"messages"`
	MaxTokens     int              `json:"max_tokens,omitempty"`
	Temperature   *float64         `json:"temperature,omitempty"`
	TopP          *float64         `json:"top_p,omitempty"`
	StopSequences []string         `json:"stop_sequences,omitempty"`
	Stream        bool             `json:"stream,omitempty"`
	Tools         []map[string]any `json:"tools,omitempty"`
	ToolChoice    map[string]any   `json:"tool_choice,omitempty"`
	Thinking      *struct {
		Type         string `json:"type"`
		BudgetTokens int    `json:"budget_tokens,omitempty"`
	} `json:"thinking,omitempty"`
}

func (s *Service) handleAnthropicMessages(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONObjectBodyWithDeadline(w, r, maxInferenceBodyBytes, s.clientReadTimeout)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoAnthropic, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "messages", "invalid_request", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var req anthropicRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "messages", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	messages, hasImages, convErr := convertAnthropicMessagesToChat(req.System, req.Messages)
	if convErr != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_messages", convErr.Error())
		s.recordRequestMetric(started, "messages", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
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
		_, _ = cw.WriteString("event: ping\ndata: {\"type\":\"ping\"}\n\n")
		_ = cw.Flush()
	}

	prepared, prepErr := s.prepareModel(upCtx, req.Model, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(r.Context(), cw, protoAnthropic, sseHeadersSent, prepErr, started, "messages", boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()
	model := prepared.Model

	if hasImages && !model.Vision {
		msg := fmt.Sprintf("Local model %q does not support image inputs.", model.ID)
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		} else {
			writeSSEErrorEvent(cw, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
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
	if req.MaxTokens > 0 {
		chatPayload["max_tokens"] = req.MaxTokens
	}
	if req.Temperature != nil {
		chatPayload["temperature"] = *req.Temperature
	}
	if req.TopP != nil {
		chatPayload["top_p"] = *req.TopP
	}
	if len(req.StopSequences) > 0 {
		chatPayload["stop"] = req.StopSequences
	}
	if req.Thinking != nil {
		switch strings.ToLower(strings.TrimSpace(req.Thinking.Type)) {
		case "enabled", "adaptive":
			effort := "medium"
			if req.Thinking.BudgetTokens >= 12000 {
				effort = "high"
			} else if req.Thinking.BudgetTokens > 0 && req.Thinking.BudgetTokens <= 2048 {
				effort = "low"
			}
			applyThinkingCompatibility(chatPayload, model, effort, nil)
		case "disabled":
			disable := true
			applyThinkingCompatibility(chatPayload, model, "none", &disable)
		}
	}
	if len(req.Tools) > 0 {
		if converted := convertAnthropicTools(req.Tools); len(converted) > 0 {
			chatPayload["tools"] = converted
		}
	}
	if len(req.ToolChoice) > 0 {
		if tc := convertAnthropicToolChoice(req.ToolChoice); tc != nil {
			chatPayload["tool_choice"] = tc
		}
	}

	encoded, err := json.Marshal(chatPayload)
	if err != nil {
		msg := "Failed to encode upstream request."
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		} else {
			writeSSEErrorEvent(cw, protoAnthropic, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	resp, headerTimedOut, err := forwardUpstreamChatRequestWithTimeout(upCtx, cancelUpstream, s.httpClient, model, encoded, s.upstreamIdleTimeout)
	if err != nil {
		state := "failed"
		status := http.StatusBadGateway
		code := "upstream_unavailable"
		msg := "Local model backend is unreachable."
		clientCancelled := isClientCancelled(r.Context(), cw)
		if headerTimedOut || (!clientCancelled && isUpstreamTimeoutError(err)) {
			status = http.StatusGatewayTimeout
			code = "upstream_timeout"
			msg = "Local model backend timed out waiting for response headers."
		} else if clientCancelled {
			state = "cancelled"
			status = 499
		}
		if state != "cancelled" {
			if !sseHeadersSent {
				writeProtocolError(cw, protoAnthropic, status, "api_error", code, msg)
			} else {
				writeSSEErrorEvent(cw, protoAnthropic, status, "api_error", code, msg)
			}
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer func() { _ = resp.Body.Close() }()
	omlxAbort := newOMLXStreamAbort(upCtx, s.httpClient, model, resp)
	defer omlxAbort.Disarm()

	idleReader := newIdleTimeoutReader(resp.Body, s.upstreamIdleTimeout, cancelUpstream)
	defer idleReader.Stop()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg, readErr := readUpstreamErrorMessage(resp.StatusCode, idleReader)
		idleReader.Stop()
		if readErr == nil {
			omlxAbort.MarkCompleted()
		}
		if readErr != nil && !idleReader.TimedOut() && isClientCancelled(r.Context(), cw) {
			s.recordRequestMetric(started, "messages", model.ID, boundary, 499, 0, 0, 0, int64(len(rawBody)), cw.written, "cancelled")
			return
		}
		status := resp.StatusCode
		code := "upstream_error"
		if readErr != nil && (idleReader.TimedOut() || isUpstreamTimeoutError(readErr)) {
			status = http.StatusGatewayTimeout
			code = "upstream_timeout"
			errMsg = "Local model backend timed out while sending error details."
		}
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, status, "api_error", code, errMsg)
		} else {
			writeSSEErrorEvent(cw, protoAnthropic, status, "api_error", code, errMsg)
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !req.Stream {
		respBytes, readErr := readBoundedUpstreamBody(idleReader, maxInferenceBodyBytes)
		idleReader.Stop()
		if readErr != nil {
			if !idleReader.TimedOut() && isClientCancelled(r.Context(), cw) {
				s.recordRequestMetric(started, "messages", model.ID, boundary, 499, 0, 0, 0, int64(len(rawBody)), cw.written, "cancelled")
				return
			}
			status := http.StatusBadGateway
			code := "upstream_read_failed"
			msg := "Failed to read local model response."
			if idleReader.TimedOut() || isUpstreamTimeoutError(readErr) {
				status = http.StatusGatewayTimeout
				code = "upstream_timeout"
				msg = "Local model backend timed out while sending response."
			} else if errors.Is(readErr, errUpstreamPayloadTooLarge) {
				code = "upstream_response_too_large"
				msg = readErr.Error()
			}
			writeProtocolError(cw, protoAnthropic, status, "api_error", code, msg)
			s.recordRequestMetric(started, "messages", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		omlxAbort.MarkCompleted()
		trimmedResp := bytes.TrimSpace(respBytes)
		if len(trimmedResp) == 0 || trimmedResp[0] != '{' {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local model backend returned non-object JSON.")
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if strictErr := validateStrictUpstreamJSONObject(trimmedResp); strictErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "invalid_upstream_response", strictErr.Error())
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if uErr := extractUpstreamErrorFromPayload(trimmedResp); uErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "upstream_error", uErr.Message)
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outObj, promptTok, compTok, parseErr := buildNonStreamAnthropicMessage(trimmedResp, model.ID)
		if parseErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "invalid_upstream_response", parseErr.Error())
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		encoded, encErr := marshalJSONResponse(outObj)
		if encErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode Anthropic message response.")
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusInternalServerError, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, "failed")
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
		s.recordRequestMetric(started, "messages", model.ID, boundary, status, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, state)
		return
	}

	if !sseHeadersSent {
		cw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		cw.Header().Set("Cache-Control", "no-cache")
		cw.Header().Set("Connection", "keep-alive")
		cw.Header().Set("X-Accel-Buffering", "no")
		cw.WriteHeader(http.StatusOK)
	}
	s.streamAnthropicFromChatSSE(upCtx, r.Context(), idleReader, omlxAbort, cw, model.ID, started, boundary, int64(len(rawBody)))
}

func (s *Service) handleAnthropicCountTokens(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONObjectBodyWithDeadline(w, r, maxInferenceBodyBytes, s.clientReadTimeout)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoAnthropic, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "count_tokens", "invalid_request", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	var req anthropicRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "count_tokens", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	trimmedModel := strings.TrimSpace(req.Model)
	if trimmedModel == "" || len(trimmedModel) > maxModelIDBytes {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_model", "Field 'model' is required and must be within length limits.")
		s.recordRequestMetric(started, "count_tokens", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	metricTarget := "models"
	if s.catalog != nil {
		model, found, ambiguous := ResolveUniqueModel(s.listCatalogModels(r.Context()), trimmedModel)
		if ambiguous {
			writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "ambiguous_model", "Model identifier matches multiple installed models; use the canonical model ID.")
			s.recordRequestMetric(started, "count_tokens", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
			return
		}
		if !found || !model.Installed {
			writeProtocolError(w, protoAnthropic, http.StatusNotFound, "not_found_error", "model_not_found", "Requested local model is not installed.")
			s.recordRequestMetric(started, "count_tokens", "unknown", boundary, http.StatusNotFound, 0, 0, 0, int64(len(rawBody)), 0, "failed")
			return
		}
		if !s.Config().IsModelExposed(model.ID) {
			writeProtocolError(w, protoAnthropic, http.StatusNotFound, "not_found_error", "model_not_found", fmt.Sprintf("Local model %q is not exposed.", model.ID))
			s.recordRequestMetric(started, "count_tokens", "unexposed", boundary, http.StatusNotFound, 0, 0, 0, int64(len(rawBody)), 0, "failed")
			return
		}
		metricTarget = model.ID
	}
	messages, _, convErr := convertAnthropicMessagesToChat(req.System, req.Messages)
	if convErr != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_messages", convErr.Error())
		s.recordRequestMetric(started, "count_tokens", metricTarget, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}
	estimated := estimateAnthropicInputTokens(messages, req.Tools)
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)
	encoded, encErr := marshalJSONResponse(map[string]any{"input_tokens": estimated})
	if encErr != nil {
		writeProtocolError(cw, protoAnthropic, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode token count response.")
		s.recordRequestMetric(started, "count_tokens", metricTarget, boundary, http.StatusInternalServerError, s.now().Sub(started).Milliseconds(), 0, 0, int64(len(rawBody)), cw.written, "failed")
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
	s.recordRequestMetric(started, "count_tokens", metricTarget, boundary, status, s.now().Sub(started).Milliseconds(), 0, 0, int64(len(rawBody)), cw.written, state)
}

func estimateAnthropicInputTokens(messages []map[string]any, tools []map[string]any) int {
	var text strings.Builder
	for _, msg := range messages {
		switch c := msg["content"].(type) {
		case string:
			text.WriteString(c)
			text.WriteByte(' ')
		case []map[string]any:
			for _, p := range c {
				if t, ok := p["text"].(string); ok {
					text.WriteString(t)
					text.WriteByte(' ')
				} else if p["type"] == "image_url" {
					text.WriteString(strings.Repeat("x ", 512))
				}
			}
		}
		if tcs, ok := msg["tool_calls"].([]map[string]any); ok {
			b, _ := json.Marshal(tcs)
			text.Write(b)
		}
	}
	if len(tools) > 0 {
		b, _ := json.Marshal(tools)
		text.Write(b)
	}
	s := text.String()
	var cjkCount, asciiCount int
	for _, r := range s {
		if unicode.Is(unicode.Han, r) || unicode.Is(unicode.Hiragana, r) || unicode.Is(unicode.Katakana, r) || unicode.Is(unicode.Hangul, r) {
			cjkCount++
		} else {
			asciiCount++
		}
	}
	tokens := int(float64(cjkCount)*1.4) + (asciiCount+3)/4 + len(messages)*4
	if tokens < 1 && utf8.RuneCountInString(s) > 0 {
		return 1
	}
	return tokens
}

func convertAnthropicMessagesToChat(rawSystem json.RawMessage, rawMessages []map[string]any) ([]map[string]any, bool, error) {
	messages := make([]map[string]any, 0, len(rawMessages)+2)
	sysText, sysErr := extractAnthropicSystemText(rawSystem)
	if sysErr != nil {
		return nil, false, sysErr
	}
	if sysText != "" {
		messages = append(messages, map[string]any{
			"role":    "system",
			"content": sysText,
		})
	}
	if len(rawMessages) == 0 {
		return nil, false, errors.New("field 'messages' must contain at least one message")
	}
	hasImages := false
	for _, msg := range rawMessages {
		if msg == nil {
			return nil, hasImages, errors.New("each message must be a JSON object")
		}
		role, _ := msg["role"].(string)
		switch role {
		case "user":
			if strContent, ok := msg["content"].(string); ok {
				messages = append(messages, map[string]any{"role": "user", "content": strContent})
				continue
			}
			blocks, ok := msg["content"].([]any)
			if !ok {
				return nil, hasImages, errors.New("user message content must be a string or array of content blocks")
			}
			userParts := make([]map[string]any, 0, len(blocks))
			for _, rawBlock := range blocks {
				block, ok := rawBlock.(map[string]any)
				if !ok || block == nil {
					return nil, hasImages, errors.New("user content blocks must be JSON objects")
				}
				bt, _ := block["type"].(string)
				switch bt {
				case "tool_result":
					toolUseID, _ := block["tool_use_id"].(string)
					outContent, trErr := validateAnthropicToolResult(block["content"])
					if trErr != nil {
						return nil, hasImages, trErr
					}
					if isErr, _ := block["is_error"].(bool); isErr && outContent != "" {
						outContent = "[tool_error] " + outContent
					}
					messages = append(messages, map[string]any{
						"role":         "tool",
						"tool_call_id": toolUseID,
						"content":      outContent,
					})
				case "text":
					for k := range block {
						if k != "type" && k != "text" && k != "cache_control" && k != "citations" {
							return nil, hasImages, fmt.Errorf("unsupported field %q inside Anthropic user text block", k)
						}
					}
					text, ok := block["text"].(string)
					if !ok {
						return nil, hasImages, errors.New("user text content block must include string field 'text'")
					}
					userParts = append(userParts, map[string]any{"type": "text", "text": text})
				case "image":
					hasImages = true
					src, _ := block["source"].(map[string]any)
					srcType, _ := src["type"].(string)
					if srcType != "base64" {
						return nil, true, errors.New("remote image URLs are rejected by the local gateway; send base64 image blocks only")
					}
					mediaType, _ := src["media_type"].(string)
					dataStr, _ := src["data"].(string)
					normType, compact, imgErr := validateBase64Image(mediaType, dataStr)
					if imgErr != nil {
						return nil, true, imgErr
					}
					dataURI := fmt.Sprintf("data:%s;base64,%s", normType, compact)
					userParts = append(userParts, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": dataURI},
					})
				default:
					return nil, hasImages, fmt.Errorf("unsupported Anthropic user content block type %q", bt)
				}
			}
			if len(userParts) > 0 {
				if len(userParts) == 1 && userParts[0]["type"] == "text" {
					messages = append(messages, map[string]any{"role": "user", "content": userParts[0]["text"]})
				} else {
					messages = append(messages, map[string]any{"role": "user", "content": userParts})
				}
			}
		case "assistant":
			if strContent, ok := msg["content"].(string); ok {
				messages = append(messages, map[string]any{"role": "assistant", "content": strContent})
				continue
			}
			blocks, ok := msg["content"].([]any)
			if !ok {
				return nil, hasImages, errors.New("assistant message content must be a string or array of content blocks")
			}
			var textParts []string
			var toolCalls []map[string]any
			for _, rawBlock := range blocks {
				block, ok := rawBlock.(map[string]any)
				if !ok || block == nil {
					return nil, hasImages, errors.New("assistant content blocks must be JSON objects")
				}
				bt, _ := block["type"].(string)
				switch bt {
				case "text":
					for k := range block {
						if k != "type" && k != "text" && k != "cache_control" && k != "citations" {
							return nil, hasImages, fmt.Errorf("unsupported field %q inside Anthropic assistant text block", k)
						}
					}
					text, ok := block["text"].(string)
					if !ok {
						return nil, hasImages, errors.New("assistant text content block must include string field 'text'")
					}
					textParts = append(textParts, text)
				case "tool_use":
					id, _ := block["id"].(string)
					if id == "" {
						id = randomID("toolu_")
					}
					name, _ := block["name"].(string)
					inputBytes, _ := json.Marshal(block["input"])
					if len(inputBytes) == 0 || string(inputBytes) == "null" {
						inputBytes = []byte("{}")
					}
					toolCalls = append(toolCalls, map[string]any{
						"id":   id,
						"type": "function",
						"function": map[string]any{
							"name":      name,
							"arguments": string(inputBytes),
						},
					})
				case "thinking", "redacted_thinking":
					// Historical thinking blocks are excluded when sending back to OpenAI Chat.
				default:
					return nil, hasImages, fmt.Errorf("unsupported Anthropic assistant content block type %q", bt)
				}
			}
			outMsg := map[string]any{"role": "assistant"}
			if len(textParts) > 0 {
				outMsg["content"] = strings.Join(textParts, "\n")
			} else if len(toolCalls) > 0 {
				outMsg["content"] = nil
			} else {
				outMsg["content"] = ""
			}
			if len(toolCalls) > 0 {
				outMsg["tool_calls"] = toolCalls
			}
			messages = append(messages, outMsg)
		default:
			return nil, hasImages, fmt.Errorf("unsupported message role %q", role)
		}
	}
	return messages, hasImages, nil
}

// extractAnthropicSystemText strictly allows only a string or an array of
// text-only system blocks, rejecting document/image/unknown blocks fail-closed.
func extractAnthropicSystemText(raw json.RawMessage) (string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil
	}
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str, nil
	}
	var blocks []any
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return "", errors.New("field 'system' must be a string or array of text blocks")
	}
	parts := make([]string, 0, len(blocks))
	for _, rawBlock := range blocks {
		b, ok := rawBlock.(map[string]any)
		if !ok {
			return "", errors.New("system content blocks must be JSON objects")
		}
		bt, _ := b["type"].(string)
		if bt != "text" {
			return "", fmt.Errorf("unsupported Anthropic system block type %q; only text blocks are supported", bt)
		}
		text, ok := b["text"].(string)
		if !ok {
			return "", errors.New("system text block must include string field 'text'")
		}
		if text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n\n"), nil
}

// validateAnthropicToolResult accepts text tool_result payloads and rejects
// nested image/document/unknown blocks fail-closed instead of dropping them.
func validateAnthropicToolResult(raw any) (string, error) {
	switch v := raw.(type) {
	case string:
		return v, nil
	case nil:
		return "", nil
	case []any:
		parts := make([]string, 0, len(v))
		for _, item := range v {
			obj, ok := item.(map[string]any)
			if !ok {
				return "", errors.New("tool_result content entries must be JSON objects")
			}
			bt, _ := obj["type"].(string)
			if bt != "text" {
				return "", fmt.Errorf("unsupported tool_result content block type %q; only text blocks are supported", bt)
			}
			t, ok := obj["text"].(string)
			if !ok {
				return "", errors.New("tool_result text block must include string field 'text'")
			}
			parts = append(parts, t)
		}
		return strings.Join(parts, "\n"), nil
	default:
		return "", errors.New("tool_result content must be a string or array of text blocks")
	}
}

func convertAnthropicTools(tools []map[string]any) []map[string]any {
	out := make([]map[string]any, 0, len(tools))
	for _, t := range tools {
		name, _ := t["name"].(string)
		if strings.TrimSpace(name) == "" {
			continue
		}
		fn := map[string]any{"name": name}
		if desc, ok := t["description"].(string); ok && desc != "" {
			fn["description"] = desc
		}
		if schema, ok := t["input_schema"]; ok && schema != nil {
			fn["parameters"] = schema
		} else {
			fn["parameters"] = map[string]any{"type": "object", "properties": map[string]any{}}
		}
		out = append(out, map[string]any{"type": "function", "function": fn})
	}
	return out
}

func convertAnthropicToolChoice(tc map[string]any) any {
	tt, _ := tc["type"].(string)
	switch tt {
	case "auto":
		return "auto"
	case "any":
		return "required"
	case "none":
		return "none"
	case "tool":
		if name, _ := tc["name"].(string); name != "" {
			return map[string]any{
				"type":     "function",
				"function": map[string]any{"name": name},
			}
		}
	}
	return nil
}

func mapFinishReasonToAnthropic(reason string, hasTools bool) string {
	switch strings.ToLower(strings.TrimSpace(reason)) {
	case "tool_calls", "function_call":
		return "tool_use"
	case "length":
		return "max_tokens"
	case "stop":
		if hasTools {
			return "tool_use"
		}
		return "end_turn"
	default:
		if hasTools {
			return "tool_use"
		}
		return "end_turn"
	}
}

func parseToolArgumentsObject(raw string) map[string]any {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return map[string]any{}
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(trimmed), &obj); err == nil && obj != nil {
		return obj
	}
	return map[string]any{"raw": trimmed}
}

func buildNonStreamAnthropicMessage(raw []byte, modelID string) (map[string]any, int, int, error) {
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

	contentBlocks := make([]map[string]any, 0, 3)
	msg := parsed.Choices[0].Message
	finishReason := parsed.Choices[0].FinishReason
	isLengthTrunc := strings.EqualFold(strings.TrimSpace(finishReason), "length")
	reasoning := msg.ReasoningContent
	if reasoning == "" {
		reasoning = msg.Reasoning
	}
	text := msg.Content
	if reasoning == "" && text != "" {
		var sp thinkSplitter
		r1, c1 := sp.Push(text)
		r2, c2 := sp.Flush()
		reasoning = r1 + r2
		text = c1 + c2
	}
	if reasoning != "" {
		contentBlocks = append(contentBlocks, map[string]any{
			"type":     "thinking",
			"thinking": reasoning,
		})
	}
	if text != "" || len(msg.ToolCalls) == 0 {
		contentBlocks = append(contentBlocks, map[string]any{
			"type": "text",
			"text": text,
		})
	}
	for _, tc := range msg.ToolCalls {
		if !isLengthTrunc && !isCompleteToolArgsJSON(tc.Function.Arguments) {
			return nil, 0, 0, errUpstreamIncompleteToolArgs
		}
		id := tc.ID
		if id == "" {
			id = randomID("toolu_")
		}
		contentBlocks = append(contentBlocks, map[string]any{
			"type":  "tool_use",
			"id":    id,
			"name":  tc.Function.Name,
			"input": parseToolArgumentsObject(tc.Function.Arguments),
		})
	}
	stopReason := mapFinishReasonToAnthropic(finishReason, len(msg.ToolCalls) > 0)

	var promptTok, compTok int
	if parsed.Usage != nil {
		promptTok = parsed.Usage.PromptTokens
		compTok = parsed.Usage.CompletionTokens
	}
	cachedTok, hasCached := extractCachedTokensFromStructs(parsed.Usage, parsed.Timings)
	usageObj := buildAnthropicUsage(promptTok, compTok, cachedTok, hasCached)
	return map[string]any{
		"id":            randomID("msg_"),
		"type":          "message",
		"role":          "assistant",
		"model":         modelID,
		"content":       contentBlocks,
		"stop_reason":   stopReason,
		"stop_sequence": nil,
		"usage":         usageObj,
	}, promptTok, compTok, nil
}

type anthropicStreamTool struct {
	blockIndex  int
	id          string
	name        string
	started     bool
	closed      bool
	pendingArgs strings.Builder
	allArgs     strings.Builder
}

func (s *Service) streamAnthropicFromChatSSE(
	upCtx context.Context,
	clientCtx context.Context,
	idleReader *idleTimeoutReader,
	omlxAbort *omlxStreamAbort,
	cw *countingResponseWriter,
	modelID string,
	started time.Time,
	boundary string,
	reqBytes int64,
) {
	msgID := randomID("msg_")
	emit := func(eventName string, payload map[string]any) error {
		if cw.writeErr != nil {
			return cw.writeErr
		}
		payload["type"] = eventName
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		if _, err := cw.WriteString("event: " + eventName + "\ndata: "); err != nil {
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

	_ = emit("message_start", map[string]any{
		"message": map[string]any{
			"id":            msgID,
			"type":          "message",
			"role":          "assistant",
			"model":         modelID,
			"content":       []any{},
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage": map[string]any{
				"input_tokens":  0,
				"output_tokens": 0,
			},
		},
	})

	var (
		nextBlockIdx  int
		thinkingOpen  bool
		thinkingIdx   int
		textOpen      bool
		textIdx       int
		activeToolKey = -1
		toolsByIdx    = map[int]*anthropicStreamTool{}
		splitter      thinkSplitter
		firstTokenAt  time.Time
		promptTok     int
		compTok       int
		cachedTok     int
		hasCached     bool
		sawChoice     bool
		finishReason  string
	)

	closeActiveTool := func() error {
		if activeToolKey < 0 {
			return nil
		}
		entry := toolsByIdx[activeToolKey]
		activeToolKey = -1
		if entry != nil && entry.started && !entry.closed {
			entry.closed = true
			return emit("content_block_stop", map[string]any{"index": entry.blockIndex})
		}
		return nil
	}
	closeThinking := func() error {
		if !thinkingOpen {
			return nil
		}
		thinkingOpen = false
		return emit("content_block_stop", map[string]any{"index": thinkingIdx})
	}
	closeText := func() error {
		if !textOpen {
			return nil
		}
		textOpen = false
		return emit("content_block_stop", map[string]any{"index": textIdx})
	}

	openThinking := func() error {
		if thinkingOpen {
			return nil
		}
		if err := closeText(); err != nil {
			return err
		}
		if err := closeActiveTool(); err != nil {
			return err
		}
		thinkingOpen = true
		thinkingIdx = nextBlockIdx
		nextBlockIdx++
		return emit("content_block_start", map[string]any{
			"index":         thinkingIdx,
			"content_block": map[string]any{"type": "thinking", "thinking": ""},
		})
	}
	openText := func() error {
		if textOpen {
			return nil
		}
		if err := closeThinking(); err != nil {
			return err
		}
		if err := closeActiveTool(); err != nil {
			return err
		}
		textOpen = true
		textIdx = nextBlockIdx
		nextBlockIdx++
		return emit("content_block_start", map[string]any{
			"index":         textIdx,
			"content_block": map[string]any{"type": "text", "text": ""},
		})
	}

	startToolBlock := func(tcIdx int, entry *anthropicStreamTool) error {
		if entry.started {
			return nil
		}
		if entry.id == "" {
			entry.id = randomID("toolu_")
		}
		if err := closeThinking(); err != nil {
			return err
		}
		if err := closeText(); err != nil {
			return err
		}
		if err := closeActiveTool(); err != nil {
			return err
		}
		entry.blockIndex = nextBlockIdx
		nextBlockIdx++
		entry.started = true
		activeToolKey = tcIdx
		if err := emit("content_block_start", map[string]any{
			"index": entry.blockIndex,
			"content_block": map[string]any{
				"type":  "tool_use",
				"id":    entry.id,
				"name":  entry.name,
				"input": map[string]any{},
			},
		}); err != nil {
			return err
		}
		if entry.pendingArgs.Len() > 0 {
			buffered := entry.pendingArgs.String()
			entry.pendingArgs.Reset()
			return emit("content_block_delta", map[string]any{
				"index": entry.blockIndex,
				"delta": map[string]any{
					"type":         "input_json_delta",
					"partial_json": buffered,
				},
			})
		}
		return nil
	}

	emitThinking := func(t string) error {
		if t == "" {
			return nil
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		if err := openThinking(); err != nil {
			return err
		}
		return emit("content_block_delta", map[string]any{
			"index": thinkingIdx,
			"delta": map[string]any{"type": "thinking_delta", "thinking": t},
		})
	}
	emitText := func(t string) error {
		if t == "" {
			return nil
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		if err := openText(); err != nil {
			return err
		}
		return emit("content_block_delta", map[string]any{
			"index": textIdx,
			"delta": map[string]any{"type": "text_delta", "text": t},
		})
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
			if err := emitThinking(rField); err != nil {
				return err
			}
		}
		if d.Content != "" {
			if rField == "" {
				rPart, cPart := splitter.Push(d.Content)
				if err := emitThinking(rPart); err != nil {
					return err
				}
				if err := emitText(cPart); err != nil {
					return err
				}
			} else {
				if err := emitText(d.Content); err != nil {
					return err
				}
			}
		}
		for _, tc := range d.ToolCalls {
			if firstTokenAt.IsZero() {
				firstTokenAt = s.now()
			}
			entry, exists := toolsByIdx[tc.Index]
			if !exists {
				// Leave ID empty until real ID arrives (or final flush synthesizes once).
				entry = &anthropicStreamTool{
					id:   tc.ID,
					name: tc.Function.Name,
				}
				toolsByIdx[tc.Index] = entry
			} else {
				if entry.closed && (tc.Function.Arguments != "" || tc.Function.Name != "" || tc.ID != "") {
					// Anthropic SSE cannot legally reopen a stopped content block; fail
					// explicitly instead of dropping late tool arguments and reporting success.
					return errors.New("upstream emitted tool call fragments for an already closed tool block")
				}
				if tc.ID != "" && !entry.started && entry.id == "" {
					entry.id = tc.ID
				}
				if tc.Function.Name != "" && entry.name == "" {
					entry.name = tc.Function.Name
				}
			}
			if tc.Function.Arguments != "" {
				entry.allArgs.WriteString(tc.Function.Arguments)
			}

			// Enforce Anthropic's strict single-open-block invariant:
			// - Live-stream once BOTH real id and name are known and no other tool block is active.
			// - Buffer parallel interleaved tools or tools still awaiting real id/name.
			if entry.started && activeToolKey == tc.Index {
				if tc.Function.Arguments != "" {
					if err := emit("content_block_delta", map[string]any{
						"index": entry.blockIndex,
						"delta": map[string]any{
							"type":         "input_json_delta",
							"partial_json": tc.Function.Arguments,
						},
					}); err != nil {
						return err
					}
				}
			} else if !entry.started && !entry.closed && activeToolKey < 0 && entry.id != "" && entry.name != "" {
				if tc.Function.Arguments != "" {
					entry.pendingArgs.WriteString(tc.Function.Arguments)
				}
				if err := startToolBlock(tc.Index, entry); err != nil {
					return err
				}
			} else if tc.Function.Arguments != "" {
				entry.pendingArgs.WriteString(tc.Function.Arguments)
			}
		}
		return nil
	})
	idleReader.Stop()
	if streamErr == nil {
		omlxAbort.MarkCompleted()
	}

	if streamErr == nil {
		if !sawChoice {
			streamErr = errUpstreamEmptyStream
		} else if !strings.EqualFold(strings.TrimSpace(finishReason), "length") {
			for _, entry := range toolsByIdx {
				if !isCompleteToolArgsJSON(entry.allArgs.String()) {
					streamErr = errUpstreamIncompleteToolArgs
					break
				}
			}
		}
	}

	// Check streamErr BEFORE emitting completion blocks or closing partial tools!
	if streamErr != nil {
		state := "failed"
		status := http.StatusBadGateway
		errMsg := streamErr.Error()
		clientCancelled := isClientCancelled(clientCtx, cw)
		if idleReader.TimedOut() || (!clientCancelled && isUpstreamTimeoutError(streamErr)) {
			status = http.StatusGatewayTimeout
			errMsg = "Local model stream timed out waiting for data."
		} else if clientCancelled {
			state = "cancelled"
			status = 499
		}
		if state != "cancelled" {
			_ = emit("error", map[string]any{
				"error": map[string]any{
					"type":    "api_error",
					"message": errMsg,
				},
			})
		}
		var ttftMs int64
		if !firstTokenAt.IsZero() {
			ttftMs = firstTokenAt.Sub(started).Milliseconds()
		}
		s.recordRequestMetric(started, "messages", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
		return
	}

	// Clean [DONE] completion: flush <think>, close active block, emit any buffered
	// parallel tool blocks sequentially in index order, then message_delta + message_stop.
	rRem, cRem := splitter.Flush()
	_ = emitThinking(rRem)
	_ = emitText(cRem)
	_ = closeThinking()
	_ = closeText()
	_ = closeActiveTool()

	toolIndices := make([]int, 0, len(toolsByIdx))
	for idx := range toolsByIdx {
		toolIndices = append(toolIndices, idx)
	}
	sort.Ints(toolIndices)
	for _, idx := range toolIndices {
		entry := toolsByIdx[idx]
		if !entry.started {
			_ = startToolBlock(idx, entry)
			_ = closeActiveTool()
		} else if !entry.closed {
			entry.closed = true
			_ = emit("content_block_stop", map[string]any{"index": entry.blockIndex})
		}
	}

	deltaUsage := buildAnthropicUsage(promptTok, compTok, cachedTok, hasCached)
	_ = emit("message_delta", map[string]any{
		"delta": map[string]any{
			"stop_reason":   mapFinishReasonToAnthropic(finishReason, len(toolIndices) > 0),
			"stop_sequence": nil,
		},
		"usage": deltaUsage,
	})
	finalEmitErr := emit("message_stop", map[string]any{})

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
	s.recordRequestMetric(started, "messages", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
}
