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

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

type chatStreamTool struct {
	id          string
	name        string
	typ         string
	emitted     bool
	pendingArgs strings.Builder
	allArgs     strings.Builder
}

func (s *Service) handleChatCompletions(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	rawBody, err := readBoundedJSONObjectBodyWithDeadline(w, r, maxInferenceBodyBytes, s.clientReadTimeout)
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

	cw := newCountingResponseWriter(w, s.clientWriteTimeout, cancelUpstream)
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
		_ = cw.Flush()
	}

	prepared, prepErr := s.prepareModel(upCtx, requestedModel, sendKeepalive)
	if prepErr != nil {
		s.writePrepError(r.Context(), cw, protoOpenAIChat, sseHeadersSent, prepErr, started, "chat", boundary, int64(len(rawBody)))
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
				writeProtocolError(cw, protoOpenAIChat, status, "api_error", code, msg)
			} else {
				writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", code, msg)
			}
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, state)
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
			s.recordRequestMetric(started, "chat", model.ID, boundary, 499, 0, 0, 0, int64(len(rawBody)), cw.written, "cancelled")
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
			writeProtocolError(cw, protoOpenAIChat, status, "api_error", code, errMsg)
		} else {
			writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", code, errMsg)
		}
		s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}

	if !stream {
		respBytes, readErr := readBoundedUpstreamBody(idleReader, maxInferenceBodyBytes)
		idleReader.Stop()
		if readErr != nil {
			if !idleReader.TimedOut() && isClientCancelled(r.Context(), cw) {
				s.recordRequestMetric(started, "chat", model.ID, boundary, 499, 0, 0, 0, int64(len(rawBody)), cw.written, "cancelled")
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
			writeProtocolError(cw, protoOpenAIChat, status, "api_error", code, msg)
			s.recordRequestMetric(started, "chat", model.ID, boundary, status, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		omlxAbort.MarkCompleted()
		trimmedResp := bytes.TrimSpace(respBytes)
		if len(trimmedResp) == 0 || trimmedResp[0] != '{' {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", "Local model backend returned non-object JSON.")
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if strictErr := validateStrictUpstreamJSONObject(trimmedResp); strictErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", strictErr.Error())
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		if uErr := extractUpstreamErrorFromPayload(trimmedResp); uErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_error", uErr.Message)
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		outBytes, promptTok, compTok, normErr := normalizeNonStreamChatResponse(trimmedResp, model.ID)
		if normErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_upstream_response", normErr.Error())
			s.recordRequestMetric(started, "chat", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_, writeErr := cw.Write(outBytes)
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
		ttftMs := s.now().Sub(started).Milliseconds()
		s.recordRequestMetric(started, "chat", model.ID, boundary, status, ttftMs, promptTok, compTok, int64(len(rawBody)), cw.written, state)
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
		streamCacheN = -1
		sawChoice    bool
		finishReason string
		lastChunkID  string
		splitter     thinkSplitter
		toolsByIdx   = map[int]*chatStreamTool{}
	)

	writeChatChunk := func(chunk map[string]any) error {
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
		return cw.Flush()
	}

	flushBufferedTools := func(synthesizeMissingID bool) error {
		indices := make([]int, 0, len(toolsByIdx))
		for idx, st := range toolsByIdx {
			if !st.emitted {
				indices = append(indices, idx)
			}
		}
		if len(indices) == 0 {
			return nil
		}
		sort.Ints(indices)
		tcs := make([]map[string]any, 0, len(indices))
		for _, idx := range indices {
			st := toolsByIdx[idx]
			if st.id == "" {
				if !synthesizeMissingID {
					continue
				}
				st.id = randomID("call_")
			}
			st.emitted = true
			typ := st.typ
			if typ == "" {
				typ = "function"
			}
			fn := map[string]any{
				"arguments": st.pendingArgs.String(),
			}
			if st.name != "" {
				fn["name"] = st.name
			}
			st.pendingArgs.Reset()
			tcs = append(tcs, map[string]any{
				"index":    idx,
				"id":       st.id,
				"type":     typ,
				"function": fn,
			})
		}
		if len(tcs) == 0 {
			return nil
		}
		cid := lastChunkID
		if cid == "" {
			cid = randomID("chatcmpl-")
		}
		return writeChatChunk(map[string]any{
			"id":      cid,
			"object":  "chat.completion.chunk",
			"created": s.now().Unix(),
			"model":   model.ID,
			"choices": []map[string]any{{
				"index":         0,
				"delta":         map[string]any{"tool_calls": tcs},
				"finish_reason": nil,
			}},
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
		if chunkVal.anyChoiceDeltaProgress {
			sawChoice = true
		}
		chunk, jsonErr := decodeJSONObjectUseNumber(data)
		if jsonErr != nil {
			return fmt.Errorf("%w: %w", errUpstreamMalformedJSON, jsonErr)
		}
		chunk["model"] = model.ID
		applyChatTelemetryPassthrough(chunk, &streamCacheN)
		if idStr, _ := chunk["id"].(string); idStr != "" {
			lastChunkID = idStr
		}
		if usageVal, ok := lookupJSONKeyFold(chunk, "usage"); ok {
			if usageMap, ok := usageVal.(map[string]any); ok {
				if pt, ok := jsonNumberInt(usageMap["prompt_tokens"]); ok {
					promptTok = pt
				}
				if ct, ok := jsonNumberInt(usageMap["completion_tokens"]); ok {
					compTok = ct
				}
			}
		}
		if choicesVal, ok := lookupJSONKeyFold(chunk, "choices"); ok {
			if choices, ok := choicesVal.([]any); ok && len(choices) > 0 {
				first, ok := choices[0].(map[string]any)
				if !ok || first == nil {
					return errUpstreamMalformedJSON
				}
				if frVal, ok := lookupJSONKeyFold(first, "finish_reason"); ok {
					if fr, ok := frVal.(string); ok && strings.TrimSpace(fr) != "" {
						finishReason = fr
					}
				}
				if deltaVal, ok := lookupJSONKeyFold(first, "delta"); ok {
					if delta, ok := deltaVal.(map[string]any); ok {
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
						// Buffer tool_calls lacking a real ID until identity arrives (or flush
						// at finish/end) so late real IDs are preserved and dual IDs never occur.
						if tcs, ok := delta["tool_calls"].([]any); ok {
							readyTCs := make([]any, 0, len(tcs))
							for _, rawTC := range tcs {
								tc, ok := rawTC.(map[string]any)
								if !ok {
									continue
								}
								tcIdx, _ := jsonNumberInt(tc["index"])
								st, exists := toolsByIdx[tcIdx]
								if !exists {
									st = &chatStreamTool{}
									toolsByIdx[tcIdx] = st
								}
								if typStr, _ := tc["type"].(string); typStr != "" && st.typ == "" {
									st.typ = typStr
								}
								if idStr, _ := tc["id"].(string); idStr != "" && !st.emitted {
									st.id = idStr
								}
								fn, _ := tc["function"].(map[string]any)
								fnName, _ := fn["name"].(string)
								fnArgs, _ := fn["arguments"].(string)
								if fnName != "" && st.name == "" {
									st.name = fnName
								}
								if fnArgs != "" {
									st.allArgs.WriteString(fnArgs)
								}

								if st.emitted {
									// Keep ID consistent if upstream repeats/changes it later.
									if hasNonEmptyString(tc["id"]) {
										tc["id"] = st.id
									}
									readyTCs = append(readyTCs, tc)
									continue
								}

								if fnArgs != "" {
									st.pendingArgs.WriteString(fnArgs)
								}
								if st.id != "" && st.name != "" {
									st.emitted = true
									typ := st.typ
									if typ == "" {
										typ = "function"
									}
									outTC := map[string]any{
										"index": tcIdx,
										"id":    st.id,
										"type":  typ,
										"function": map[string]any{
											"name":      st.name,
											"arguments": st.pendingArgs.String(),
										},
									}
									st.pendingArgs.Reset()
									readyTCs = append(readyTCs, outTC)
								}
							}
							if len(readyTCs) > 0 {
								delta["tool_calls"] = readyTCs
							} else {
								delete(delta, "tool_calls")
								hasOtherDelta := hasNonEmptyString(delta["role"]) ||
									hasNonEmptyString(delta["content"]) ||
									hasNonEmptyString(delta["reasoning_content"]) ||
									hasNonEmptyString(delta["reasoning"]) ||
									hasNonEmptyString(delta["refusal"])
								hasFinish := first["finish_reason"] != nil
								if !hasOtherDelta && !hasFinish {
									return nil
								}
							}
						}
					}
				}
				if first["finish_reason"] != nil {
					if err := flushBufferedTools(true); err != nil {
						return err
					}
				}
			}
		}
		return writeChatChunk(chunk)
	})
	idleReader.Stop()
	if streamErr == nil {
		omlxAbort.MarkCompleted()
	}

	// Validate stream completeness BEFORE emitting [DONE].
	if streamErr == nil {
		if !sawChoice {
			streamErr = errUpstreamEmptyStream
		} else if !strings.EqualFold(strings.TrimSpace(finishReason), "length") {
			for _, st := range toolsByIdx {
				if !isCompleteToolArgsJSON(st.allArgs.String()) {
					streamErr = errUpstreamIncompleteToolArgs
					break
				}
			}
		}
	}

	state := "complete"
	status := http.StatusOK
	if streamErr != nil {
		clientCancelled := isClientCancelled(r.Context(), cw)
		if idleReader.TimedOut() || (!clientCancelled && isUpstreamTimeoutError(streamErr)) {
			state = "failed"
			status = http.StatusGatewayTimeout
			writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", "upstream_timeout", "Local model stream timed out waiting for data.")
		} else if clientCancelled {
			state = "cancelled"
			status = 499
		} else {
			state = "failed"
			status = http.StatusBadGateway
			writeSSEErrorEvent(cw, protoOpenAIChat, status, "api_error", "upstream_stream_error", streamErr.Error())
		}
	} else {
		if err := flushBufferedTools(true); err != nil {
			streamErr = err
		}
		if streamErr == nil {
			if rFlush, cFlush := splitter.Flush(); rFlush != "" || cFlush != "" {
				flushDelta := map[string]any{}
				if rFlush != "" {
					flushDelta["reasoning_content"] = rFlush
				}
				if cFlush != "" {
					flushDelta["content"] = cFlush
				}
				streamErr = writeChatChunk(map[string]any{
					"id":      randomID("chatcmpl-"),
					"object":  "chat.completion.chunk",
					"created": s.now().Unix(),
					"model":   model.ID,
					"choices": []map[string]any{{"index": 0, "delta": flushDelta, "finish_reason": nil}},
				})
			}
		}
		if streamErr == nil {
			if _, err := cw.WriteString("data: [DONE]\n\n"); err != nil {
				streamErr = err
			} else if err := cw.Flush(); err != nil {
				streamErr = err
			}
		}
		if streamErr != nil || cw.writeErr != nil {
			if r.Context().Err() != nil {
				state = "cancelled"
				status = 499
			} else {
				state = "failed"
				status = http.StatusInternalServerError
			}
		}
	}
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	s.recordRequestMetric(started, "chat", model.ID, boundary, status, ttftMs, promptTok, compTok, int64(len(rawBody)), cw.written, state)
}

var forbiddenChatMessageMediaKeys = []string{
	"audio", "input_audio", "image", "image_url", "images", "file", "files", "document", "attachments", "media", "video", "video_url",
}

// normalizeChatMessages rewrites developer -> system roles (per pi_profile.go)
// and strictly enforces the unified multimodal whitelist (only text and valid
// inline base64 data:image/{png,jpeg,webp,gif} image_url blocks with matching
// magic bytes; rejects non-array/empty messages, extra media keys on text/image
// blocks, message-level audio/media fields, and object-shaped content).
func normalizeChatMessages(payload map[string]any) (hasImages bool, err error) {
	if _, hasTopAudio := payload["audio"]; hasTopAudio && payload["audio"] != nil {
		return false, errors.New("audio parameters are not supported by the local gateway")
	}
	if mods, ok := payload["modalities"].([]any); ok {
		for _, m := range mods {
			if ms, ok := m.(string); ok && strings.EqualFold(strings.TrimSpace(ms), "audio") {
				return false, errors.New("audio modality is not supported by the local gateway")
			}
		}
	}
	rawMsgs, ok := payload["messages"].([]any)
	if !ok || len(rawMsgs) == 0 {
		return false, errors.New("field 'messages' must be a non-empty array of message objects")
	}
	for _, rawMsg := range rawMsgs {
		msg, ok := rawMsg.(map[string]any)
		if !ok || msg == nil {
			return hasImages, errors.New("each item in 'messages' must be a JSON object")
		}
		for _, badKey := range forbiddenChatMessageMediaKeys {
			if val, exists := msg[badKey]; exists && val != nil {
				return hasImages, fmt.Errorf("unsupported message-level field %q; local gateway allows text and inline base64 images inside content arrays only", badKey)
			}
		}
		role, _ := msg["role"].(string)
		normRole := strings.ToLower(strings.TrimSpace(role))
		if normRole == "developer" {
			msg["role"] = "system"
			normRole = "system"
		}
		rawContent, hasContent := msg["content"]
		if !hasContent || rawContent == nil {
			continue
		}
		switch content := rawContent.(type) {
		case string:
			continue
		case []any:
			cleanParts := make([]any, 0, len(content))
			for _, rawPart := range content {
				part, ok := rawPart.(map[string]any)
				if !ok || part == nil {
					return hasImages, errors.New("message content parts must be JSON objects")
				}
				partType, _ := part["type"].(string)
				switch partType {
				case "text":
					for k := range part {
						if k != "type" && k != "text" {
							return hasImages, fmt.Errorf("unsupported field %q inside text content part; local gateway allows text and inline base64 images only", k)
						}
					}
					text, ok := part["text"].(string)
					if !ok {
						return hasImages, errors.New("text content part must include string field 'text'")
					}
					cleanParts = append(cleanParts, map[string]any{
						"type": "text",
						"text": text,
					})
				case "image_url":
					if normRole == "tool" {
						return true, errors.New("image content blocks inside tool messages are not supported by the local gateway")
					}
					for k := range part {
						if k != "type" && k != "image_url" {
							return true, fmt.Errorf("unsupported field %q inside image_url content part", k)
						}
					}
					hasImages = true
					imgObj, ok := part["image_url"].(map[string]any)
					if !ok || imgObj == nil {
						return true, errors.New("image_url content part must be an object with a base64 data URI")
					}
					for k := range imgObj {
						if k != "url" && k != "detail" {
							return true, fmt.Errorf("unsupported field %q inside image_url object", k)
						}
					}
					urlStr, ok := imgObj["url"].(string)
					if !ok {
						return true, errors.New("image_url object must include string field 'url'")
					}
					normalizedURI, valErr := validateDataImageURL(urlStr)
					if valErr != nil {
						return true, valErr
					}
					cleanImg := map[string]any{"url": normalizedURI}
					if detailVal, hasDetail := imgObj["detail"]; hasDetail && detailVal != nil {
						detailStr, ok := detailVal.(string)
						if !ok {
							return true, errors.New("image_url field 'detail' must be a string")
						}
						cleanImg["detail"] = detailStr
					}
					cleanParts = append(cleanParts, map[string]any{
						"type":      "image_url",
						"image_url": cleanImg,
					})
				default:
					return hasImages, fmt.Errorf("unsupported content block type %q; local gateway allows text and inline base64 images only", partType)
				}
			}
			msg["content"] = cleanParts
		default:
			return hasImages, errors.New("message 'content' must be a string, null, or array of content parts")
		}
	}
	return hasImages, nil
}

func normalizeNonStreamChatResponse(raw []byte, exposedModelID string) ([]byte, int, int, error) {
	if err := validateNonStreamChoices(raw); err != nil {
		return nil, 0, 0, err
	}
	doc, err := decodeJSONObjectUseNumber(raw)
	if err != nil {
		return nil, 0, 0, errors.New("upstream returned invalid JSON")
	}
	choicesVal, ok := lookupJSONKeyFold(doc, "choices")
	if !ok {
		return nil, 0, 0, errors.New("upstream returned response with no choices")
	}
	choices, ok := choicesVal.([]any)
	if !ok || len(choices) == 0 {
		return nil, 0, 0, errors.New("upstream returned response with no choices")
	}
	doc["model"] = exposedModelID
	applyChatTelemetryPassthrough(doc, nil)
	var promptTok, compTok int
	if usageVal, ok := lookupJSONKeyFold(doc, "usage"); ok {
		if usage, ok := usageVal.(map[string]any); ok {
			promptTok, _ = jsonNumberInt(usage["prompt_tokens"])
			compTok, _ = jsonNumberInt(usage["completion_tokens"])
		}
	}
	for _, rawChoice := range choices {
		choice, ok := rawChoice.(map[string]any)
		if !ok || choice == nil {
			return nil, 0, 0, errors.New("upstream returned malformed choice")
		}
		msgVal, ok := lookupJSONKeyFold(choice, "message")
		if !ok {
			return nil, 0, 0, errors.New("upstream returned choice without a valid message object")
		}
		msg, ok := msgVal.(map[string]any)
		if !ok || msg == nil {
			return nil, 0, 0, errors.New("upstream returned choice without a valid message object")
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
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, promptTok, compTok, err
	}
	return out, promptTok, compTok, nil
}

func (s *Service) writePrepError(clientCtx context.Context, cw *countingResponseWriter, proto apiProtocol, sseHeadersSent bool, err error, started time.Time, kind, boundary string, reqBytes int64) {
	var resErr *resolutionError
	status := http.StatusInternalServerError
	errType := "api_error"
	code := "internal_error"
	msg := "Failed to prepare local model."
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
	} else if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		status = http.StatusServiceUnavailable
		errType = "overloaded_error"
		code = strings.ToLower(arbCode)
		msg = localmodels.MemoryArbiterSafeMessage(arbCode)
	} else if gErr := (*GatewayError)(nil); errors.As(err, &gErr) && localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
		status = http.StatusServiceUnavailable
		errType = "overloaded_error"
		code = strings.ToLower(strings.TrimSpace(gErr.Code))
		msg = localmodels.MemoryArbiterSafeMessage(gErr.Code)
	} else if isClientCancelled(clientCtx, cw) {
		status = 499
		state = "cancelled"
	} else if isUpstreamTimeoutError(err) {
		status = http.StatusGatewayTimeout
		code = "upstream_timeout"
		msg = "Timed out preparing local model."
	} else if errors.Is(err, context.Canceled) {
		status = http.StatusServiceUnavailable
		errType = "overloaded_error"
		code = "model_load_cancelled"
		msg = "Local model preparation was interrupted; retry shortly."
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
