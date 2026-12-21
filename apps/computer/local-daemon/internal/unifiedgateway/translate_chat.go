package unifiedgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
)

func (s *Service) handleChatCompletions(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONObjectBody(r, maxInferenceBodyBytes)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, errPayloadTooLarge) {
			status = http.StatusRequestEntityTooLarge
		}
		writeProtocolError(w, protoOpenAIChat, status, "invalid_request_error", "invalid_body", err.Error())
		s.recordRequestMetric(started, "chat", "invalid_request", boundary, status, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	var payload map[string]any
	if err := json.Unmarshal(rawBody, &payload); err != nil || payload == nil {
		writeProtocolError(w, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "chat", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "failed")
		return
	}

	requestedModel, _ := payload["model"].(string)
	stream, _ := payload["stream"].(bool)

	hasImages, imgErr := normalizeChatMessages(payload)
	if imgErr != nil {
		writeProtocolError(w, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_content", imgErr.Error())
		s.recordRequestMetric(started, "chat", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), 0, "blocked")
		return
	}

	upCtx, cancelUpstream := context.WithCancel(r.Context())
	defer cancelUpstream()

	cw := &countingResponseWriter{
		ResponseWriter: w,
		onWriteError:   cancelUpstream,
	}
	var sseHeadersSent bool
	sendKeepalive := func() {
		if !stream || cw.writeErr != nil {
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
		cw.Flush()
	}

	prepared, prepErr := s.prepareModel(upCtx, requestedModel, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(cw, protoOpenAIChat, sseHeadersSent, prepErr, started, "chat", boundary, int64(len(rawBody)))
		return
	}
	defer prepared.Release()

	model := prepared.Model
	if hasImages && !model.Vision {
		msg := fmt.Sprintf("Local model %q does not support image inputs.", model.ID)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "vision_not_supported", msg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	payload["model"] = model.ServedModel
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
		msg := "Failed to encode upstream request."
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", msg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	resp, err := forwardUpstreamChatRequest(upCtx, s.httpClient, model, encoded)
	if err != nil {
		state := "failed"
		status := http.StatusBadGateway
		if errors.Is(err, context.Canceled) || r.Context().Err() != nil || cw.writeErr != nil {
			state = "cancelled"
			status = 499
		}
		if state != "cancelled" {
			if !sseHeadersSent {
				writeProtocolError(cw, protoOpenAIChat, status, "api_error", "upstream_unavailable", "Local model backend is unreachable.")
			} else {
				writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", "upstream_unavailable", "Local model backend is unreachable.")
			}
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		errMsg := readUpstreamErrorMessage(resp)
		if !sseHeadersSent {
			writeProtocolError(cw, protoOpenAIChat, resp.StatusCode, "api_error", "upstream_error", errMsg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIChat, resp.StatusCode, "api_error", "upstream_error", errMsg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, resp.StatusCode, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	idleReader := newIdleTimeoutReader(resp.Body, s.upstreamIdleTimeout, cancelUpstream)
	defer idleReader.Stop()

	if !stream {
		respBytes, readErr := readBoundedUpstreamBody(idleReader, maxInferenceBodyBytes)
		if readErr != nil {
			status := http.StatusBadGateway
			code := "upstream_read_failed"
			msg := "Failed to read local model response."
			if errors.Is(readErr, errUpstreamPayloadTooLarge) {
				code = "upstream_response_too_large"
				msg = readErr.Error()
			}
			writeProtocolError(cw, protoOpenAIChat, status, "api_error", code, msg)
			s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if uErr := extractUpstreamErrorFromPayload(respBytes); uErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_error", uErr.Message)
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outBytes, promptTok, compTok, normErr := normalizeNonStreamChatResponse(respBytes, model.ID)
		if normErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", normErr.Error())
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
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
		toolCallIDs  = map[int]string{}
	)
	streamErr := readOpenAISSE(upCtx, idleReader, func(data []byte) error {
		if cw.writeErr != nil {
			return cw.writeErr
		}
		var chunk map[string]any
		if jsonErr := json.Unmarshal(data, &chunk); jsonErr != nil || chunk == nil {
			if jsonErr != nil {
				return fmt.Errorf("%w: %w", errUpstreamMalformedJSON, jsonErr)
			}
			return errUpstreamMalformedJSON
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
					// Ensure tool_calls carry stable per-index IDs across fragments.
					if tcs, ok := delta["tool_calls"].([]any); ok {
						for _, rawTC := range tcs {
							tc, ok := rawTC.(map[string]any)
							if !ok {
								continue
							}
							tcIdx, _ := jsonNumberInt(tc["index"])
							if id, ok := tc["id"].(string); ok && id != "" {
								toolCallIDs[tcIdx] = id
							} else if existing, ok := toolCallIDs[tcIdx]; ok {
								if fn, ok := tc["function"].(map[string]any); ok && hasNonEmptyString(fn["name"]) {
									tc["id"] = existing
								}
							} else {
								synthID := randomID("call_")
								toolCallIDs[tcIdx] = synthID
								tc["id"] = synthID
							}
						}
					}
				}
			}
		}
		reEncoded, err := json.Marshal(chunk)
		if err != nil {
			return err
		}
		if _, err := cw.WriteString("data: "); err != nil {
			return err
		}
		if _, err := cw.Write(reEncoded); err != nil {
			return err
		}
		if _, err := cw.WriteString("\n\n"); err != nil {
			return err
		}
		cw.Flush()
		return nil
	})

	state := "complete"
	status := http.StatusOK
	if streamErr != nil {
		if idleReader.TimedOut() {
			state = "failed"
			status = http.StatusGatewayTimeout
			writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", "upstream_timeout", "Local model stream timed out waiting for data.")
		} else if errors.Is(streamErr, context.Canceled) || r.Context().Err() != nil || cw.writeErr != nil {
			state = "cancelled"
			status = 499
		} else {
			state = "failed"
			status = http.StatusBadGateway
			writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", "upstream_stream_error", streamErr.Error())
		}
	} else {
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
			_, _ = cw.WriteString("data: ")
			_, _ = cw.Write(flushChunk)
			_, _ = cw.WriteString("\n\n")
			cw.Flush()
		}
		_, _ = cw.WriteString("data: [DONE]\n\n")
		cw.Flush()
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "chat", model.ID, boundary, status, ttftMs, promptTok, compTok, int64(len(rawBody)), cw.written, state)
}

// normalizeChatMessages rewrites developer -> system roles (per pi_profile.go)
// and strictly enforces the unified multimodal whitelist (only text and valid
// inline base64 data:image/{png,jpeg,webp,gif} image_url blocks).
func normalizeChatMessages(payload map[string]any) (hasImages bool, err error) {
	rawMsgs, ok := payload["messages"].([]any)
	if !ok {
		return false, nil
	}
	for _, rawMsg := range rawMsgs {
		msg, ok := rawMsg.(map[string]any)
		if !ok {
			return hasImages, errors.New("each item in 'messages' must be a JSON object")
		}
		role, _ := msg["role"].(string)
		normRole := strings.ToLower(strings.TrimSpace(role))
		if normRole == "developer" {
			msg["role"] = "system"
			normRole = "system"
		}
		parts, ok := msg["content"].([]any)
		if !ok {
			continue
		}
		for _, rawPart := range parts {
			part, ok := rawPart.(map[string]any)
			if !ok {
				return hasImages, errors.New("message content parts must be JSON objects")
			}
			partType, _ := part["type"].(string)
			switch partType {
			case "text":
				if _, ok := part["text"].(string); !ok {
					return hasImages, errors.New("text content part must include string field 'text'")
				}
			case "image_url":
				if normRole == "tool" {
					return true, errors.New("image content blocks inside tool messages are not supported by the local gateway")
				}
				hasImages = true
				imgObj, ok := part["image_url"].(map[string]any)
				if !ok {
					return true, errors.New("image_url content part must be an object with a base64 data URI")
				}
				urlStr, _ := imgObj["url"].(string)
				normalizedURI, valErr := validateDataImageURL(urlStr)
				if valErr != nil {
					return true, valErr
				}
				imgObj["url"] = normalizedURI
			default:
				return hasImages, fmt.Errorf("unsupported content block type %q; local gateway allows text and inline base64 images only", partType)
			}
		}
	}
	return hasImages, nil
}

func normalizeNonStreamChatResponse(raw []byte, exposedModelID string) ([]byte, int, int, error) {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return nil, 0, 0, errors.New("upstream returned invalid JSON")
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
		return nil, promptTok, compTok, err
	}
	return out, promptTok, compTok, nil
}

func (s *Service) writePrepError(cw *countingResponseWriter, proto apiProtocol, sseHeadersSent bool, err error, started time.Time, kind, boundary string, reqBytes int64) {
	var resErr *resolutionError
	status := http.StatusInternalServerError
	errType := "api_error"
	code := "internal_error"
	msg := err.Error()
	state := "failed"
	metricTarget := "unknown"
	if errors.As(err, &resErr) {
		status = resErr.Status
		errType = resErr.ErrType
		code = resErr.Code
		msg = resErr.Message
		if resErr.MetricTarget != "" {
			metricTarget = resErr.MetricTarget
		}
	} else if errors.Is(err, context.Canceled) {
		status = 499
		state = "cancelled"
	}
	if state != "cancelled" {
		if !sseHeadersSent {
			writeProtocolError(cw, proto, status, errType, code, msg)
		} else {
			writeSSEErrorEvent(cw, proto, status, errType, code, msg)
		}
	}
	s.recordRequestMetric(started, kind, metricTarget, boundary, status, 0, 0, 0, reqBytes, cw.written, state)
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
