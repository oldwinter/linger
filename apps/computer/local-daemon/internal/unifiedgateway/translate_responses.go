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
	rawBody, err := readBoundedJSONBody(r, maxInferenceBodyBytes)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoOpenAIResponses, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "responses", "", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var req responsesRequest
	if err := json.Unmarshal(rawBody, &req); err != nil {
		writeProtocolError(w, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "responses", "", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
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
		s.recordRequestMetric(started, "responses", req.Model, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	messages, hasImages, convErr := convertResponsesInputToMessages(req.Instructions, req.Input)
	if convErr != nil {
		writeProtocolError(w, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "invalid_input", convErr.Error())
		s.recordRequestMetric(started, "responses", req.Model, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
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
		_, _ = io.WriteString(cw, ": keepalive\n\n")
		cw.Flush()
	}

	prepared, prepErr := s.prepareModel(r.Context(), req.Model, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(cw, protoOpenAIResponses, sseHeadersSent, prepErr, started, "responses", req.Model, boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()
	model := prepared.Model

	if hasImages && !model.Vision {
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", fmt.Sprintf("Local model %q does not support image inputs.", model.ID))
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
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
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode upstream request.")
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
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
			writeProtocolError(cw, protoOpenAIResponses, status, "api_error", "upstream_unavailable", "Local model backend is unreachable.")
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := readUpstreamErrorMessage(resp)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIResponses, resp.StatusCode, "api_error", "upstream_error", errMsg)
		}
		s.recordRequestMetric(started, "responses", model.ID, boundary, resp.StatusCode, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !req.Stream {
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxInferenceBodyBytes))
		if readErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "upstream_read_failed", "Failed to read local model response.")
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outObj, promptTok, compTok, parseErr := buildNonStreamResponsesObject(respBytes, model.ID, s.now().Unix())
		if parseErr != nil {
			writeProtocolError(cw, protoOpenAIResponses, http.StatusBadGateway, "api_error", "invalid_upstream_response", parseErr.Error())
			s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(cw).Encode(outObj)
		s.recordRequestMetric(started, "responses", model.ID, boundary, http.StatusOK, s.now().Sub(started).Milliseconds(), promptTok, compTok, int64(len(rawBody)), cw.written, "complete")
		return
	}

	if !sseHeadersSent {
		cw.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		cw.Header().Set("Cache-Control", "no-cache")
		cw.Header().Set("Connection", "keep-alive")
		cw.Header().Set("X-Accel-Buffering", "no")
		cw.WriteHeader(http.StatusOK)
	}
	s.streamResponsesFromChatSSE(r.Context(), cw, resp.Body, model.ID, started, boundary, int64(len(rawBody)))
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
	// String shorthand input.
	var textInput string
	if json.Unmarshal(rawInput, &textInput) == nil {
		messages = append(messages, map[string]any{"role": "user", "content": textInput})
		return messages, false, nil
	}
	// Array of structured Responses input items.
	var items []map[string]any
	if err := json.Unmarshal(rawInput, &items); err != nil {
		return nil, false, errors.New("field 'input' must be a string or an array of input items")
	}
	hasImages := false
	for _, item := range items {
		itemType, _ := item["type"].(string)
		switch itemType {
		case "reasoning":
			// Prior reasoning summary items are omitted when forwarding to Chat.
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
			// Coalesce adjacent assistant tool_calls into one assistant message.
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
			outText := stringifyResponsesOutput(item["output"])
			messages = append(messages, map[string]any{
				"role":         "tool",
				"tool_call_id": callID,
				"content":      outText,
			})
		default:
			role, _ := item["role"].(string)
			if role == "" {
				role = "user"
			}
			if strings.EqualFold(role, "developer") {
				role = "system"
			}
			contentVal, itemImages, err := convertResponsesContent(item["content"])
			if err != nil {
				return nil, itemImages, err
			}
			if itemImages {
				hasImages = true
			}
			messages = append(messages, map[string]any{
				"role":    role,
				"content": contentVal,
			})
		}
	}
	if len(messages) == 0 {
		return nil, hasImages, errors.New("field 'input' must contain at least one message")
	}
	return messages, hasImages, nil
}

func stringifyResponsesOutput(v any) string {
	switch val := v.(type) {
	case string:
		return val
	case nil:
		return ""
	default:
		b, err := json.Marshal(val)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

func convertResponsesContent(raw any) (any, bool, error) {
	switch c := raw.(type) {
	case string:
		return c, false, nil
	case []any:
		parts := make([]map[string]any, 0, len(c))
		hasImages := false
		for _, rawPart := range c {
			part, ok := rawPart.(map[string]any)
			if !ok {
				continue
			}
			pt, _ := part["type"].(string)
			switch pt {
			case "input_text", "output_text", "text":
				text, _ := part["text"].(string)
				parts = append(parts, map[string]any{"type": "text", "text": text})
			case "input_image":
				hasImages = true
				imgURL, _ := part["image_url"].(string)
				if imgURL == "" {
					if nested, ok := part["image_url"].(map[string]any); ok {
						imgURL, _ = nested["url"].(string)
					}
				}
				if err := validateDataImageURL(imgURL); err != nil {
					return nil, true, err
				}
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": imgURL},
				})
			}
		}
		if !hasImages && len(parts) == 1 && parts[0]["type"] == "text" {
			return parts[0]["text"], false, nil
		}
		return parts, hasImages, nil
	default:
		return "", false, nil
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

func buildNonStreamResponsesObject(raw []byte, modelID string, createdAt int64) (map[string]any, int, int, error) {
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
		Usage *openAIUsage `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil, 0, 0, errors.New("upstream returned invalid JSON")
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
	if len(parsed.Choices) > 0 {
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
				"status":  "completed",
				"summary": []map[string]any{{"type": "summary_text", "text": reasoning}},
			})
		}
		if content != "" || len(msg.ToolCalls) == 0 {
			outputText = content
			output = append(output, map[string]any{
				"id":     randomID("msg_"),
				"type":   "message",
				"status": "completed",
				"role":   "assistant",
				"content": []map[string]any{{
					"type":        "output_text",
					"text":        content,
					"annotations": []any{},
				}},
			})
		}
		for _, tc := range msg.ToolCalls {
			callID := tc.ID
			if callID == "" {
				callID = randomID("call_")
			}
			output = append(output, map[string]any{
				"id":        randomID("fc_"),
				"type":      "function_call",
				"status":    "completed",
				"call_id":   callID,
				"name":      tc.Function.Name,
				"arguments": tc.Function.Arguments,
			})
		}
	}

	respObj := map[string]any{
		"id":          randomID("resp_"),
		"object":      "response",
		"created_at":  createdAt,
		"status":      "completed",
		"model":       modelID,
		"output":      output,
		"output_text": outputText,
		"usage": map[string]any{
			"input_tokens":  promptTok,
			"output_tokens": compTok,
			"total_tokens":  promptTok + compTok,
			"output_tokens_details": map[string]any{
				"reasoning_tokens": reasonTok,
			},
		},
	}
	return respObj, promptTok, compTok, nil
}

type streamedToolCall struct {
	outputIndex int
	itemID      string
	callID      string
	name        string
	args        strings.Builder
}

func (s *Service) streamResponsesFromChatSSE(
	ctx context.Context,
	cw *countingResponseWriter,
	body io.Reader,
	modelID string,
	started time.Time,
	boundary string,
	reqBytes int64,
) {
	respID := randomID("resp_")
	createdAt := s.now().Unix()
	seq := 0
	emit := func(eventType string, payload map[string]any) {
		payload["type"] = eventType
		payload["sequence_number"] = seq
		seq++
		encoded, _ := json.Marshal(payload)
		_, _ = io.WriteString(cw, "event: "+eventType+"\ndata: ")
		_, _ = cw.Write(encoded)
		_, _ = io.WriteString(cw, "\n\n")
		cw.Flush()
	}

	baseResp := func(status string, output []map[string]any, usage map[string]any) map[string]any {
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
		return r
	}

	emit("response.created", map[string]any{"response": baseResp("in_progress", []map[string]any{}, nil)})
	emit("response.in_progress", map[string]any{"response": baseResp("in_progress", []map[string]any{}, nil)})

	var (
		nextOutputIdx   int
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
	)

	openReasoning := func() {
		if reasoningOpen {
			return
		}
		reasoningOpen = true
		reasoningOutIdx = nextOutputIdx
		nextOutputIdx++
		reasoningItemID = randomID("rs_")
		emit("response.output_item.added", map[string]any{
			"output_index": reasoningOutIdx,
			"item": map[string]any{
				"id":      reasoningItemID,
				"type":    "reasoning",
				"status":  "in_progress",
				"summary": []any{},
			},
		})
		emit("response.reasoning_summary_part.added", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"part":          map[string]any{"type": "summary_text", "text": ""},
		})
	}
	closeReasoning := func() {
		if !reasoningOpen {
			return
		}
		reasoningOpen = false
		text := reasoningBuf.String()
		emit("response.reasoning_summary_text.done", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"text":          text,
		})
		emit("response.reasoning_summary_part.done", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"part":          map[string]any{"type": "summary_text", "text": text},
		})
		emit("response.output_item.done", map[string]any{
			"output_index": reasoningOutIdx,
			"item": map[string]any{
				"id":      reasoningItemID,
				"type":    "reasoning",
				"status":  "completed",
				"summary": []map[string]any{{"type": "summary_text", "text": text}},
			},
		})
	}
	openMessage := func() {
		if msgOpen {
			return
		}
		closeReasoning()
		msgOpen = true
		msgOutIdx = nextOutputIdx
		nextOutputIdx++
		msgItemID = randomID("msg_")
		emit("response.output_item.added", map[string]any{
			"output_index": msgOutIdx,
			"item": map[string]any{
				"id":      msgItemID,
				"type":    "message",
				"status":  "in_progress",
				"role":    "assistant",
				"content": []any{},
			},
		})
		emit("response.content_part.added", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"part":          map[string]any{"type": "output_text", "text": "", "annotations": []any{}},
		})
	}
	closeMessage := func() {
		if !msgOpen {
			return
		}
		msgOpen = false
		text := msgBuf.String()
		emit("response.output_text.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"text":          text,
		})
		emit("response.content_part.done", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"part":          map[string]any{"type": "output_text", "text": text, "annotations": []any{}},
		})
		emit("response.output_item.done", map[string]any{
			"output_index": msgOutIdx,
			"item": map[string]any{
				"id":     msgItemID,
				"type":   "message",
				"status": "completed",
				"role":   "assistant",
				"content": []map[string]any{{
					"type":        "output_text",
					"text":        text,
					"annotations": []any{},
				}},
			},
		})
	}

	emitReasoningDelta := func(rText string) {
		if rText == "" {
			return
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		openReasoning()
		reasoningBuf.WriteString(rText)
		emit("response.reasoning_summary_text.delta", map[string]any{
			"item_id":       reasoningItemID,
			"output_index":  reasoningOutIdx,
			"summary_index": 0,
			"delta":         rText,
		})
	}
	emitContentDelta := func(cText string) {
		if cText == "" {
			return
		}
		if firstTokenAt.IsZero() {
			firstTokenAt = s.now()
		}
		openMessage()
		msgBuf.WriteString(cText)
		emit("response.output_text.delta", map[string]any{
			"item_id":       msgItemID,
			"output_index":  msgOutIdx,
			"content_index": 0,
			"delta":         cText,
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
			if chunk.Usage.CompletionDetails != nil {
				reasonTok = chunk.Usage.CompletionDetails.ReasoningTokens
			}
		}
		if len(chunk.Choices) == 0 {
			return nil
		}
		d := chunk.Choices[0].Delta
		rField := d.ReasoningContent
		if rField == "" {
			rField = d.Reasoning
		}
		if rField != "" {
			emitReasoningDelta(rField)
		}
		if d.Content != "" {
			if rField == "" {
				rPart, cPart := splitter.Push(d.Content)
				emitReasoningDelta(rPart)
				emitContentDelta(cPart)
			} else {
				emitContentDelta(d.Content)
			}
		}
		for _, tc := range d.ToolCalls {
			if firstTokenAt.IsZero() {
				firstTokenAt = s.now()
			}
			closeReasoning()
			closeMessage()
			entry, exists := toolsByIdx[tc.Index]
			if !exists {
				callID := tc.ID
				if callID == "" {
					callID = randomID("call_")
				}
				entry = &streamedToolCall{
					outputIndex: nextOutputIdx,
					itemID:      randomID("fc_"),
					callID:      callID,
					name:        tc.Function.Name,
				}
				nextOutputIdx++
				toolsByIdx[tc.Index] = entry
				emit("response.output_item.added", map[string]any{
					"output_index": entry.outputIndex,
					"item": map[string]any{
						"id":        entry.itemID,
						"type":      "function_call",
						"status":    "in_progress",
						"call_id":   entry.callID,
						"name":      entry.name,
						"arguments": "",
					},
				})
			} else {
				if tc.ID != "" && entry.callID == "" {
					entry.callID = tc.ID
				}
				if tc.Function.Name != "" && entry.name == "" {
					entry.name = tc.Function.Name
				}
			}
			if tc.Function.Arguments != "" {
				entry.args.WriteString(tc.Function.Arguments)
				emit("response.function_call_arguments.delta", map[string]any{
					"item_id":      entry.itemID,
					"output_index": entry.outputIndex,
					"delta":        tc.Function.Arguments,
				})
			}
		}
		return nil
	})

	rRem, cRem := splitter.Flush()
	emitReasoningDelta(rRem)
	emitContentDelta(cRem)

	closeReasoning()
	closeMessage()

	// Finalize streamed function calls in deterministic index order.
	toolIndices := make([]int, 0, len(toolsByIdx))
	for idx := range toolsByIdx {
		toolIndices = append(toolIndices, idx)
	}
	sort.Ints(toolIndices)
	for _, idx := range toolIndices {
		entry := toolsByIdx[idx]
		finalArgs := entry.args.String()
		emit("response.function_call_arguments.done", map[string]any{
			"item_id":      entry.itemID,
			"output_index": entry.outputIndex,
			"arguments":    finalArgs,
		})
		emit("response.output_item.done", map[string]any{
			"output_index": entry.outputIndex,
			"item": map[string]any{
				"id":        entry.itemID,
				"type":      "function_call",
				"status":    "completed",
				"call_id":   entry.callID,
				"name":      entry.name,
				"arguments": finalArgs,
			},
		})
	}

	finalOutput := make([]map[string]any, 0, 1+len(toolIndices))
	if reasoningItemID != "" {
		finalOutput = append(finalOutput, map[string]any{
			"id":      reasoningItemID,
			"type":    "reasoning",
			"status":  "completed",
			"summary": []map[string]any{{"type": "summary_text", "text": reasoningBuf.String()}},
		})
	}
	if msgItemID != "" {
		finalOutput = append(finalOutput, map[string]any{
			"id":     msgItemID,
			"type":   "message",
			"status": "completed",
			"role":   "assistant",
			"content": []map[string]any{{
				"type":        "output_text",
				"text":        msgBuf.String(),
				"annotations": []any{},
			}},
		})
	}
	for _, idx := range toolIndices {
		entry := toolsByIdx[idx]
		finalOutput = append(finalOutput, map[string]any{
			"id":        entry.itemID,
			"type":      "function_call",
			"status":    "completed",
			"call_id":   entry.callID,
			"name":      entry.name,
			"arguments": entry.args.String(),
		})
	}
	usageObj := map[string]any{
		"input_tokens":  promptTok,
		"output_tokens": compTok,
		"total_tokens":  promptTok + compTok,
		"output_tokens_details": map[string]any{
			"reasoning_tokens": reasonTok,
		},
	}

	state := "complete"
	status := http.StatusOK
	if streamErr != nil {
		if errors.Is(streamErr, context.Canceled) || ctx.Err() != nil {
			state = "cancelled"
			status = 499
		} else {
			state = "failed"
			emit("response.failed", map[string]any{"response": baseResp("failed", finalOutput, usageObj)})
		}
	} else {
		completed := baseResp("completed", finalOutput, usageObj)
		completed["output_text"] = msgBuf.String()
		emit("response.completed", map[string]any{"response": completed})
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "responses", modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, state)
}
