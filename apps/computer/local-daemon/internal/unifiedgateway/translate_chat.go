package unifiedgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

func (s *Service) handleChatCompletions(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONBody(r, maxInferenceBodyBytes)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoOpenAIChat, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "chat", "", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var payload map[string]any
	if err := json.Unmarshal(rawBody, &payload); err != nil || payload == nil {
		writeProtocolError(w, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "chat", "", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	requestedModel, _ := payload["model"].(string)
	stream, _ := payload["stream"].(bool)

	hasImages, imgErr := normalizeChatMessages(payload)
	if imgErr != nil {
		writeProtocolError(w, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_image_url", imgErr.Error())
		s.recordRequestMetric(started, "chat", requestedModel, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}

	cw := &countingResponseWriter{ResponseWriter: w}
	var sseHeadersSent bool
	sendKeepalive := func() {
		if !stream {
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

	prepared, prepErr := s.prepareModel(r.Context(), requestedModel, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(cw, protoOpenAIChat, sseHeadersSent, prepErr, started, "chat", requestedModel, boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()

	model := prepared.Model
	if hasImages && !model.Vision {
		msg := fmt.Sprintf("Local model %q does not support image inputs.", model.ID)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	// Rewrite model selector to upstream served name and apply local-engine compatibility.
	servedModel := model.ServedModel
	if strings.TrimSpace(servedModel) == "" {
		servedModel = model.ID
	}
	payload["model"] = servedModel
	if effort, _ := payload["reasoning_effort"].(string); effort != "" {
		applyThinkingCompatibility(payload, model, effort, nil)
	}
	if stream {
		if _, exists := payload["stream_options"]; !exists {
			payload["stream_options"] = map[string]any{"include_usage": true}
		}
	}

	encoded, err := json.Marshal(payload)
	if err != nil {
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode upstream request.")
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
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
			writeProtocolError(cw, protoOpenAIChat, status, "api_error", "upstream_unavailable", "Local model backend is unreachable.")
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := readUpstreamErrorMessage(resp)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, resp.StatusCode, "api_error", "upstream_error", errMsg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, resp.StatusCode, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !stream {
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxInferenceBodyBytes))
		if readErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_read_failed", "Failed to read local model response.")
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outBytes, promptTok, compTok := normalizeNonStreamChatResponse(respBytes, model.ID)
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_, _ = cw.Write(outBytes)
		ttftMs := s.now().Sub(started).Milliseconds()
		s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusOK, ttftMs, promptTok, compTok, int64(len(rawBody)), cw.written, "complete")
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

	var (
		firstTokenAt time.Time
		promptTok    int
		compTok      int
		splitter     thinkSplitter
	)
	streamErr := readOpenAISSE(r.Context(), resp.Body, func(data []byte) error {
		var chunk map[string]any
		if jsonErr := json.Unmarshal(data, &chunk); jsonErr != nil {
			// Forward raw chunk untouched if non-standard JSON.
			_, _ = io.WriteString(cw, "data: ")
			_, _ = cw.Write(data)
			_, _ = io.WriteString(cw, "\n\n")
			cw.Flush()
			return nil
		}
		chunk["model"] = model.ID
		if usageMap, ok := chunk["usage"].(map[string]any); ok {
			if pt, ok := jsonNumberInt(usageMap["prompt_tokens"]); ok {
				promptTok = pt
			}
			if ct, ok := jsonNumberInt(usageMap["completion_tokens"]); ok {
				compTok = ct
			}
		}
		if choices, ok := chunk["choices"].([]any); ok && len(choices) > 0 {
			if first, ok := choices[0].(map[string]any); ok {
				if delta, ok := first["delta"].(map[string]any); ok {
					// Normalize inline <think> tags when backend didn't separate reasoning_content.
					if content, ok := delta["content"].(string); ok && content != "" {
						if _, hasRC := delta["reasoning_content"]; !hasRC {
							rDelta, cDelta := splitter.Push(content)
							if rDelta != "" {
								delta["reasoning_content"] = rDelta
							}
							delta["content"] = cDelta
						}
					}
					if firstTokenAt.IsZero() && (hasNonEmptyString(delta["content"]) || hasNonEmptyString(delta["reasoning_content"]) || delta["tool_calls"] != nil) {
						firstTokenAt = s.now()
					}
					// Ensure tool_calls carry stable IDs.
					if tcs, ok := delta["tool_calls"].([]any); ok {
						for _, rawTC := range tcs {
							if tc, ok := rawTC.(map[string]any); ok {
								if fn, ok := tc["function"].(map[string]any); ok && hasNonEmptyString(fn["name"]) && !hasNonEmptyString(tc["id"]) {
									tc["id"] = randomID("call_")
								}
							}
						}
					}
				}
			}
		}
		reEncoded, _ := json.Marshal(chunk)
		_, _ = io.WriteString(cw, "data: ")
		_, _ = cw.Write(reEncoded)
		_, _ = io.WriteString(cw, "\n\n")
		cw.Flush()
		return nil
	})
	if rFlush, cFlush := splitter.Flush(); rFlush != "" || cFlush != "" {
		flushDelta := map[string]any{}
		if rFlush != "" {
			flushDelta["reasoning_content"] = rFlush
		}
		if cFlush != "" {
			flushDelta["content"] = cFlush
		}
		flushChunk, _ := json.Marshal(map[string]any{
			"id":      randomID("chatcmpl-"),
			"object":  "chat.completion.chunk",
			"created": s.now().Unix(),
			"model":   model.ID,
			"choices": []map[string]any{{"index": 0, "delta": flushDelta, "finish_reason": nil}},
		})
		_, _ = io.WriteString(cw, "data: ")
		_, _ = cw.Write(flushChunk)
		_, _ = io.WriteString(cw, "\n\n")
		cw.Flush()
	}

	state := "complete"
	status := http.StatusOK
	if streamErr != nil {
		if errors.Is(streamErr, context.Canceled) || r.Context().Err() != nil {
			state = "cancelled"
			status = 499
		} else {
			state = "failed"
		}
	} else {
		_, _ = io.WriteString(cw, "data: [DONE]\n\n")
		cw.Flush()
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "chat", model.ID, boundary, status, ttftMs, promptTok, compTok, int64(len(rawBody)), cw.written, state)
}

// normalizeChatMessages rewrites developer -> system roles (per pi_profile.go)
// and validates every image_url entry is an inline base64 data URI.
func normalizeChatMessages(payload map[string]any) (hasImages bool, err error) {
	rawMsgs, ok := payload["messages"].([]any)
	if !ok {
		return false, nil
	}
	for _, rawMsg := range rawMsgs {
		msg, ok := rawMsg.(map[string]any)
		if !ok {
			continue
		}
		if role, _ := msg["role"].(string); strings.EqualFold(strings.TrimSpace(role), "developer") {
			msg["role"] = "system"
		}
		parts, ok := msg["content"].([]any)
		if !ok {
			continue
		}
		for _, rawPart := range parts {
			part, ok := rawPart.(map[string]any)
			if !ok {
				continue
			}
			partType, _ := part["type"].(string)
			if partType == "image_url" {
				hasImages = true
				imgObj, _ := part["image_url"].(map[string]any)
				urlStr, _ := imgObj["url"].(string)
				if err := validateDataImageURL(urlStr); err != nil {
					return true, err
				}
			}
		}
	}
	return hasImages, nil
}

func normalizeNonStreamChatResponse(raw []byte, exposedModelID string) ([]byte, int, int) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return raw, 0, 0
	}
	doc["model"] = exposedModelID
	var promptTok, compTok int
	if usage, ok := doc["usage"].(map[string]any); ok {
		promptTok, _ = jsonNumberInt(usage["prompt_tokens"])
		compTok, _ = jsonNumberInt(usage["completion_tokens"])
	}
	if choices, ok := doc["choices"].([]any); ok {
		for _, rawChoice := range choices {
			choice, ok := rawChoice.(map[string]any)
			if !ok {
				continue
			}
			msg, ok := choice["message"].(map[string]any)
			if !ok {
				continue
			}
			// Split inline <think> tags if reasoning_content wasn't already extracted.
			if content, ok := msg["content"].(string); ok && content != "" {
				if !hasNonEmptyString(msg["reasoning_content"]) && !hasNonEmptyString(msg["reasoning"]) {
					var sp thinkSplitter
					r1, c1 := sp.Push(content)
					r2, c2 := sp.Flush()
					if r := r1 + r2; r != "" {
						msg["reasoning_content"] = r
						msg["content"] = c1 + c2
					}
				}
			}
			if tcs, ok := msg["tool_calls"].([]any); ok {
				for _, rawTC := range tcs {
					if tc, ok := rawTC.(map[string]any); ok && !hasNonEmptyString(tc["id"]) {
						tc["id"] = randomID("call_")
					}
				}
			}
		}
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return raw, promptTok, compTok
	}
	return out, promptTok, compTok
}

func (s *Service) writePrepError(cw *countingResponseWriter, proto apiProtocol, sseHeadersSent bool, err error, started time.Time, kind, modelID, boundary string, reqBytes int64) {
	var resErr *resolutionError
	status := http.StatusInternalServerError
	errType := "api_error"
	code := "internal_error"
	msg := err.Error()
	state := "failed"
	if errors.As(err, &resErr) {
		status = resErr.Status
		errType = resErr.ErrType
		code = resErr.Code
		msg = resErr.Message
	} else if errors.Is(err, context.Canceled) {
		status = 499
		state = "cancelled"
	}
	if !sseHeadersSent && state != "cancelled" {
		writeProtocolError(cw, proto, status, errType, code, msg)
	}
	s.recordRequestMetric(started, kind, modelID, boundary, status, 0, 0, 0, reqBytes, cw.written, state)
}

func hasNonEmptyString(v any) bool {
	s, ok := v.(string)
	return ok && s != ""
}

func jsonNumberInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	case json.Number:
		iv, err := n.Int64()
		return int(iv), err == nil
	default:
		return 0, false
	}
}
