package unifiedgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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
	rawBody, err := readBoundedJSONBody(r, maxInferenceBodyBytes)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoAnthropic, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "messages", "", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var req anthropicRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "messages", "", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	messages, hasImages, convErr := convertAnthropicMessagesToChat(req.System, req.Messages)
	if convErr != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_messages", convErr.Error())
		s.recordRequestMetric(started, "messages", req.Model, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}

	cw := &countingResponseWriter{ResponseWriter: w}
	var sseHeadersSent bool
	sendKeepalive := func() {
		if !req.Stream {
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
		_, _ = io.WriteString(cw, "event: ping\ndata: {\"type\":\"ping\"}\n\n")
		cw.Flush()
	}

	prepared, prepErr := s.prepareModel(r.Context(), req.Model, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(cw, protoAnthropic, sseHeadersSent, prepErr, started, "messages", req.Model, boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()
	model := prepared.Model

	if hasImages && !model.Vision {
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", fmt.Sprintf("Local model %q does not support image inputs.", model.ID))
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	servedModel := model.ServedModel
	if strings.TrimSpace(servedModel) == "" {
		servedModel = model.ID
	}
	chatPayload := map[string]any{
		"model":    servedModel,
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
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode upstream request.")
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	resp, err := forwardUpstreamChatRequest(r.Context(), s.httpClient, model, encoded)
	if err != nil {
		state := "failed"
		status := http.StatusBadGateway
		if errors.Is(err, context.Canceled) || r.Context().Err() != nil {
			state = "cancelled"
			status = 499
		}
		if !sseHeadersSent && state != "cancelled" {
			writeProtocolError(cw, protoAnthropic, status, "api_error", "upstream_unavailable", "Local model backend is unreachable.")
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := readUpstreamErrorMessage(resp)
		if !sseHeadersSent {
			writeProtocolError(cw, protoAnthropic, resp.StatusCode, "api_error", "upstream_error", errMsg)
		}
		s.recordRequestMetric(started, "messages", model.ID, boundary, resp.StatusCode, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !req.Stream {
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxInferenceBodyBytes))
		if readErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "upstream_read_failed", "Failed to read local model response.")
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outObj, promptTok, compTok, parseErr := buildNonStreamAnthropicMessage(respBytes, model.ID)
		if parseErr != nil {
			writeProtocolError(cw, protoAnthropic, http.StatusBadGateway, "api_error", "invalid_upstream_response", parseErr.Error())
			s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(cw).Encode(outObj)
		s.recordRequestMetric(started, "messages", model.ID, boundary, http.StatusOK, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, "complete")
		return
	}

	if !sseHeadersSent {
		cw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		cw.Header().Set("Cache-Control", "no-cache")
		cw.Header().Set("Connection", "keep-alive")
		cw.Header().Set("X-Accel-Buffering", "no")
		cw.WriteHeader(http.StatusOK)
	}
	s.streamAnthropicFromChatSSE(r.Context(), cw, resp.Body, model.ID, started, boundary, int64(len(rawBody)))
}

func (s *Service) handleAnthropicCountTokens(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONBody(r, maxInferenceBodyBytes)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoAnthropic, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "count_tokens", "", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	var req anthropicRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "count_tokens", "", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	if strings.TrimSpace(req.Model) == "" {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "missing_model", "Field 'model' is required.")
		s.recordRequestMetric(started, "count_tokens", "", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}
	if s.catalog != nil {
		model, found := s.catalog.ResolveModel(r.Context(), req.Model)
		if !found || !model.Installed || !s.Config().IsModelExposed(model.ID) {
			writeProtocolError(w, protoAnthropic, http.StatusNotFound, "not_found_error", "model_not_found", fmt.Sprintf("Local model %q is not exposed.", req.Model))
			s.recordRequestMetric(started, "count_tokens", req.Model, boundary, http.StatusNotFound, 0, 0, 0, int64(len(rawBody)), 0, "failed")
			return
		}
	}
	messages, _, convErr := convertAnthropicMessagesToChat(req.System, req.Messages)
	if convErr != nil {
		writeProtocolError(w, protoAnthropic, http.StatusBadRequest, "invalid_request_error", "invalid_messages", convErr.Error())
		s.recordRequestMetric(started, "count_tokens", req.Model, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}
	estimated := estimateAnthropicInputTokens(messages, req.Tools)
	cw := &countingResponseWriter{ResponseWriter: w}
	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(cw).Encode(map[string]any{"input_tokens": estimated})
	s.recordRequestMetric(started, "count_tokens", req.Model, boundary, http.StatusOK, s.now().Sub(started).Milliseconds(), estimated, 0, int64(len(rawBody)), cw.written, "complete")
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
					// Approximate visual patch tokens for inline image.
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
	if sysText := extractAnthropicSystemText(rawSystem); sysText != "" {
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
				if !ok {
					continue
				}
				bt, _ := block["type"].(string)
				switch bt {
				case "tool_result":
					toolUseID, _ := block["tool_use_id"].(string)
					outContent := flattenAnthropicToolResult(block["content"])
					if isErr, _ := block["is_error"].(bool); isErr && outContent != "" {
						outContent = "[tool_error] " + outContent
					}
					messages = append(messages, map[string]any{
						"role":         "tool",
						"tool_call_id": toolUseID,
						"content":      outContent,
					})
				case "text":
					text, _ := block["text"].(string)
					userParts = append(userParts, map[string]any{"type": "text", "text": text})
				case "image":
					hasImages = true
					src, _ := block["source"].(map[string]any)
					srcType, _ := src["type"].(string)
					if srcType != "base64" {
						return nil, true, errors.New("remote image URLs are rejected by the local gateway; send base64 image blocks only")
					}
					mediaType, _ := src["media_type"].(string)
					if !validateAnthropicImageMediaType(mediaType) {
						return nil, true, fmt.Errorf("unsupported image media_type %q", mediaType)
					}
					dataStr, _ := src["data"].(string)
					if strings.TrimSpace(dataStr) == "" {
						return nil, true, errors.New("base64 image data is empty")
					}
					dataURI := fmt.Sprintf("data:%s;base64,%s", strings.ToLower(strings.TrimSpace(mediaType)), strings.TrimSpace(dataStr))
					userParts = append(userParts, map[string]any{
						"type":      "image_url",
						"image_url": map[string]any{"url": dataURI},
					})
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
				messages = append(messages, map[string]any{"role": "assistant", "content": ""})
				continue
			}
			var textParts []string
			var toolCalls []map[string]any
			for _, rawBlock := range blocks {
				block, ok := rawBlock.(map[string]any)
				if !ok {
					continue
				}
				bt, _ := block["type"].(string)
				switch bt {
				case "text":
					if text, ok := block["text"].(string); ok {
						textParts = append(textParts, text)
					}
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
				case "thinking":
					// Historical thinking blocks are excluded when sending back to OpenAI Chat.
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

func extractAnthropicSystemText(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return ""
	}
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str
	}
	var blocks []map[string]any
	if json.Unmarshal(raw, &blocks) == nil {
		parts := make([]string, 0, len(blocks))
		for _, b := range blocks {
			if t, ok := b["text"].(string); ok && t != "" {
				parts = append(parts, t)
			}
		}
		return strings.Join(parts, "\n\n")
	}
	return ""
}

func flattenAnthropicToolResult(raw any) string {
	switch v := raw.(type) {
	case string:
		return v
	case []any:
		parts := make([]string, 0, len(v))
		for _, item := range v {
			if obj, ok := item.(map[string]any); ok {
				if t, ok := obj["text"].(string); ok {
					parts = append(parts, t)
				}
			}
		}
		return strings.Join(parts, "\n")
	case nil:
		return ""
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		return string(b)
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
		Usage *openAIUsage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, 0, 0, errors.New("upstream returned invalid JSON")
	}

	contentBlocks := make([]map[string]any, 0, 3)
	stopReason := "end_turn"
	if len(parsed.Choices) > 0 {
		msg := parsed.Choices[0].Message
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
		stopReason = mapFinishReasonToAnthropic(parsed.Choices[0].FinishReason, len(msg.ToolCalls) > 0)
	}

	var promptTok, compTok int
	if parsed.Usage != nil {
		promptTok = parsed.Usage.PromptTokens
		compTok = parsed.Usage.CompletionTokens
	}
	return map[string]any{
		"id":            randomID("msg_"),
		"type":          "message",
		"role":          "assistant",
		"model":         modelID,
		"content":       contentBlocks,
		"stop_reason":   stopReason,
		"stop_sequence": nil,
		"usage": map[string]any{
			"input_tokens":  promptTok,
			"output_tokens": compTok,
		},
	}, promptTok, compTok, nil
}

type anthropicStreamTool struct {
	blockIndex int
	id         string
	name       string
	started    bool
	closed     bool
}

func (s *Service) streamAnthropicFromChatSSE(
	ctx context.Context,
	cw *countingResponseWriter,
	body io.Reader,
	modelID string,
	started time.Time,
	boundary string,
	reqBytes int64,
) {
	msgID := randomID("msg_")
	emit := func(eventName string, payload map[string]any) {
		payload["type"] = eventName
		encoded, _ := json.Marshal(payload)
		_, _ = io.WriteString(cw, "event: "+eventName+"\ndata: ")
		_, _ = cw.Write(encoded)
		_, _ = io.WriteString(cw, "\n\n")
		cw.Flush()
	}

	emit("message_start", map[string]any{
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
		nextBlockIdx int
		thinkingOpen bool
		thinkingIdx  int
		textOpen     bool
		textIdx      int
		toolsByIdx   = map[int]*anthropicStreamTool{}
		splitter     thinkSplitter
		firstTokenAt time.Time
		promptTok    int
		compTok      int
		finishReason string
	)

	openThinking := func() {
		if thinkingOpen {
			return
		}
		thinkingOpen = true
		thinkingIdx = nextBlockIdx
		nextBlockIdx++
		emit("content_block_start", map[string]any{
			"index":         thinkingIdx,
			"content_block": map[string]any{"type": "thinking", "thinking": ""},
		})
	}
	closeThinking := func() {
		if !thinkingOpen {
			return
		}
		thinkingOpen = false
		emit("content_block_stop", map[string]any{"index": thinkingIdx})
	}
	openText := func() {
		if textOpen {
			return
		}
		closeThinking()
		textOpen = true
		textIdx = nextBlockIdx
		nextBlockIdx++
		emit("content_block_start", map[string]any{
			"index":         textIdx,
			"content_block": map[string]any{"type": "text", "text": ""},
		})
	}
	closeText := func() {
		if !textOpen {
			return
		}
		textOpen = false
		emit("content_block_stop", map[string]any{"index": textIdx})
	}

	emitThinking := func(t string) {
		if t == "" {
			return
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		openThinking()
		emit("content_block_delta", map[string]any{
			"index": thinkingIdx,
			"delta": map[string]any{"type": "thinking_delta", "thinking": t},
		})
	}
	emitText := func(t string) {
		if t == "" {
			return
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		openText()
		emit("content_block_delta", map[string]any{
			"index": textIdx,
			"delta": map[string]any{"type": "text_delta", "text": t},
		})
	}

	streamErr := readOpenAISSE(ctx, body, func(data []byte) error {
		var chunk openAIStreamChunk
		if err := json.Unmarshal(data, &chunk); err != nil {
			return nil
		}
		if chunk.Usage != nil {
			promptTok = chunk.Usage.PromptTokens
			compTok = chunk.Usage.CompletionTokens
		}
		if len(chunk.Choices) == 0 {
			return nil
		}
		ch := chunk.Choices[0]
		if ch.FinishReason != nil && *ch.FinishReason != "" {
			finishReason = *ch.FinishReason
		}
		d := ch.Delta
		rField := d.ReasoningContent
		if rField == "" {
			rField = d.Reasoning
		}
		if rField != "" {
			emitThinking(rField)
		}
		if d.Content != "" {
			if rField == "" {
				rPart, cPart := splitter.Push(d.Content)
				emitThinking(rPart)
				emitText(cPart)
			} else {
				emitText(d.Content)
			}
		}
		for _, tc := range d.ToolCalls {
			if firstTokenAt.IsZero() {
				firstTokenAt = s.now()
			}
			closeThinking()
			closeText()
			entry, exists := toolsByIdx[tc.Index]
			if !exists {
				id := tc.ID
				if id == "" {
					id = randomID("toolu_")
				}
				entry = &anthropicStreamTool{
					blockIndex: nextBlockIdx,
					id:         id,
					name:       tc.Function.Name,
					started:    true,
				}
				nextBlockIdx++
				toolsByIdx[tc.Index] = entry
				emit("content_block_start", map[string]any{
					"index": entry.blockIndex,
					"content_block": map[string]any{
						"type":  "tool_use",
						"id":    entry.id,
						"name":  entry.name,
						"input": map[string]any{},
					},
				})
			}
			if tc.Function.Arguments != "" {
				emit("content_block_delta", map[string]any{
					"index": entry.blockIndex,
					"delta": map[string]any{
						"type":         "input_json_delta",
						"partial_json": tc.Function.Arguments,
					},
				})
			}
		}
		return nil
	})

	rRem, cRem := splitter.Flush()
	emitThinking(rRem)
	emitText(cRem)

	closeThinking()
	closeText()

	toolIndices := make([]int, 0, len(toolsByIdx))
	for idx := range toolsByIdx {
		toolIndices = append(toolIndices, idx)
	}
	sort.Ints(toolIndices)
	for _, idx := range toolIndices {
		entry := toolsByIdx[idx]
		if entry.started && !entry.closed {
			entry.closed = true
			emit("content_block_stop", map[string]any{"index": entry.blockIndex})
		}
	}

	state := "complete"
	status := http.StatusOK
	if streamErr != nil {
		if errors.Is(streamErr, context.Canceled) || ctx.Err() != nil {
			state = "cancelled"
			status = 499
		} else {
			state = "failed"
			emit("error", map[string]any{
				"error": map[string]any{
					"type":    "api_error",
					"message": "Local model stream interrupted.",
				},
			})
		}
	} else {
		emit("message_delta", map[string]any{
			"delta": map[string]any{
				"stop_reason":   mapFinishReasonToAnthropic(finishReason, len(toolIndices) > 0),
				"stop_sequence": nil,
			},
			"usage": map[string]any{
				"input_tokens":  promptTok,
				"output_tokens": compTok,
			},
		})
		emit("message_stop", map[string]any{})
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "messages", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
}
