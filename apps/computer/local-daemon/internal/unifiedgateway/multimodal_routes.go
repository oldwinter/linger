package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
)

const (
	// maxEmbeddingsRequestBytes bounds POST /v1/embeddings JSON payloads.
	maxEmbeddingsRequestBytes = 4 << 20
	// maxEmbeddingsItems bounds batch size in a single /v1/embeddings call.
	maxEmbeddingsItems = 128
	// maxEmbeddingsInputTextBytes bounds cumulative UTF-8 input bytes per call.
	maxEmbeddingsInputTextBytes = 2 << 20
	// maxEmbeddingsResponseBytes bounds upstream embedding JSON response bodies.
	maxEmbeddingsResponseBytes = 32 << 20
	// maxEmbeddingsDimensions caps optional Matryoshka dimension overrides.
	maxEmbeddingsDimensions = 65536

	// maxAudioTranscriptionFileBytes caps uploaded audio files at 25 MiB.
	maxAudioTranscriptionFileBytes = 25 << 20
	// maxAudioTranscriptionBodyBytes adds bounded multipart framing headroom.
	maxAudioTranscriptionBodyBytes = maxAudioTranscriptionFileBytes + (1 << 20)
	// maxAudioTranscriptionMemoryBytes bounds in-RAM multipart parse buffer;
	// excess spills safely to temp files removed in defer RemoveAll().
	maxAudioTranscriptionMemoryBytes = 4 << 20
	// maxAudioTranscriptionPromptBytes bounds optional ASR prompt context.
	maxAudioTranscriptionPromptBytes = 4096

	// maxAudioSpeechRequestBytes bounds POST /v1/audio/speech JSON payloads.
	maxAudioSpeechRequestBytes = 64 << 10
	// maxAudioSpeechInputRunes bounds text input length per synthesis call.
	maxAudioSpeechInputRunes = 8192
	// maxAudioSpeechPCMBytes bounds non-streamed PCM buffer collection.
	maxAudioSpeechPCMBytes = 32 << 20
	// audioSpeechStreamChunkSize bounds WAV chunk flushing when stream=true.
	audioSpeechStreamChunkSize = 32 * 1024
)

var (
	gatewaySpeechLanguageRe = regexp.MustCompile(`^(auto|[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)$`)
	gatewayTTSVoiceRe       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$`)
)

// handleEmbeddings implements POST /v1/embeddings with strict input validation,
// exposure/capability checks, per-model concurrency & lease locking, loopback
// upstream forwarding, and privacy-safe networkactivity recording.
func (s *Service) handleEmbeddings(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)

	rawBody, err := readBoundedJSONObjectBodyWithDeadline(cw, r, maxEmbeddingsRequestBytes, s.clientReadTimeout)
	if err != nil {
		if errors.Is(err, errPayloadTooLarge) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Embeddings request body exceeds maximum allowed size.")
			s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}
	reqBytes := int64(len(rawBody))
	if err := validateStrictUpstreamJSONObject(rawBody); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body contains malformed or duplicate JSON keys.")
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	var req struct {
		Model          string          `json:"model"`
		Input          json.RawMessage `json:"input"`
		EncodingFormat string          `json:"encoding_format,omitempty"`
		Dimensions     *int            `json:"dimensions,omitempty"`
		User           string          `json:"user,omitempty"`
	}
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Invalid embeddings request payload.")
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	inputs, inputErr := parseEmbeddingsInput(req.Input)
	if inputErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_input", inputErr.Error())
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	encodingFormat := strings.ToLower(strings.TrimSpace(req.EncodingFormat))
	if encodingFormat != "" && encodingFormat != "float" && encodingFormat != "base64" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_encoding_format", "Field 'encoding_format' must be 'float' or 'base64'.")
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if req.Dimensions != nil && (*req.Dimensions <= 0 || *req.Dimensions > maxEmbeddingsDimensions) {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_dimensions", fmt.Sprintf("Field 'dimensions' must be between 1 and %d.", maxEmbeddingsDimensions))
		s.recordRequestMetric(started, "embeddings", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	upCtx, upCancel := context.WithCancel(r.Context())
	defer upCancel()

	prepared, prepErr := s.prepareEmbeddingModel(upCtx, req.Model)
	if prepErr != nil {
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "embeddings", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(prepErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "embeddings", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if isClientCancelled(r.Context(), cw) {
			s.recordRequestMetric(started, "embeddings", "cancelled", boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		if isUpstreamTimeoutError(prepErr) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusGatewayTimeout, "api_error", "upstream_timeout", "Timed out preparing local embedding model.")
			s.recordRequestMetric(started, "embeddings", "unknown", boundary, http.StatusGatewayTimeout, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if errors.Is(prepErr, context.Canceled) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", "model_load_cancelled", "Local embedding model preparation was interrupted; retry shortly.")
			s.recordRequestMetric(started, "embeddings", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "api_error", "model_unavailable", "Local embedding model is unavailable.")
		s.recordRequestMetric(started, "embeddings", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	defer prepared.Release()
	model := prepared.Model

	upstreamPayload := map[string]any{
		"model": model.ServedModel,
		"input": inputs,
	}
	if encodingFormat != "" {
		upstreamPayload["encoding_format"] = encodingFormat
	}
	if req.Dimensions != nil {
		upstreamPayload["dimensions"] = *req.Dimensions
	}
	if s.tryHandleEmbeddingsMeshOffload(upCtx, r.Context(), cw, prepared, upstreamPayload, len(inputs), encodingFormat, req.Dimensions, started, boundary, reqBytes) {
		return
	}
	upstreamReqBytes, err := json.Marshal(upstreamPayload)
	if err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode upstream embeddings request.")
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	resp, timedOut, doErr := forwardUpstreamEmbeddingsRequestWithTimeout(
		upCtx, upCancel, s.httpClient, model, upstreamReqBytes, s.upstreamIdleTimeout,
	)
	if doErr != nil {
		clientCancelled := isClientCancelled(r.Context(), cw)
		if timedOut || (!clientCancelled && isUpstreamTimeoutError(doErr)) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusGatewayTimeout, "timeout_error", "upstream_timeout", "Local embedding model timed out waiting for response.")
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusGatewayTimeout, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if clientCancelled {
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_unreachable", "Local embedding backend is unreachable.")
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	defer func() { _ = resp.Body.Close() }()

	ttftMs := s.now().Sub(started).Milliseconds()
	idleReader := newIdleTimeoutReader(resp.Body, s.upstreamIdleTimeout, upCancel)
	defer idleReader.Stop()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		if resp.StatusCode == http.StatusServiceUnavailable && s.canAttemptMeshOffload(upCtx) {
			idleReader.Stop()
			_ = resp.Body.Close()
			if s.tryFailoverEmbeddingsLocal503(upCtx, r.Context(), cw, prepared, upstreamPayload, len(inputs), encodingFormat, req.Dimensions, started, boundary, reqBytes) {
				return
			}
		}
		msg, readErr := readUpstreamErrorMessage(resp.StatusCode, idleReader)
		clientCancelled := isClientCancelled(r.Context(), cw)
		if readErr != nil && (idleReader.TimedOut() || (!clientCancelled && isUpstreamTimeoutError(readErr))) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusGatewayTimeout, "timeout_error", "upstream_timeout", "Local embedding model timed out while reading error response.")
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusGatewayTimeout, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if clientCancelled {
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, 499, ttftMs, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		status := resp.StatusCode
		if status < 400 || status > 599 {
			status = http.StatusBadGateway
		}
		writeProtocolError(cw, protoOpenAIChat, status, "api_error", "upstream_error", msg)
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	rawResp, readErr := readBoundedUpstreamBody(idleReader, maxEmbeddingsResponseBytes)
	idleReader.Stop()
	if readErr != nil {
		clientCancelled := isClientCancelled(r.Context(), cw)
		if idleReader.TimedOut() || (!clientCancelled && isUpstreamTimeoutError(readErr)) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusGatewayTimeout, "timeout_error", "upstream_timeout", "Local embedding model timed out while reading response.")
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusGatewayTimeout, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if clientCancelled {
			s.recordRequestMetric(started, "embeddings", model.ID, boundary, 499, ttftMs, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_invalid_response", "Failed to read local embedding response.")
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	normalized, promptTok, normErr := validateAndNormalizeEmbeddingsResponse(rawResp, model.ID, len(inputs), encodingFormat, req.Dimensions)
	if normErr != nil {
		var uErr *upstreamStreamError
		if errors.As(normErr, &uErr) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, uErr.Type, uErr.Code, uErr.Message)
		} else {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "upstream_malformed_response", normErr.Error())
		}
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_, writeErr := cw.Write(normalized)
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
	s.recordRequestMetric(started, "embeddings", model.ID, boundary, status, ttftMs, promptTok, 0, reqBytes, cw.written, state)
}

func parseEmbeddingsInput(raw json.RawMessage) ([]string, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil, errors.New("field 'input' is required and must be a non-empty string or string array")
	}
	switch trimmed[0] {
	case '"':
		var single string
		if err := json.Unmarshal(trimmed, &single); err != nil {
			return nil, errors.New("field 'input' must be a valid UTF-8 string")
		}
		if single == "" {
			return nil, errors.New("field 'input' must not be empty")
		}
		if len(single) > maxEmbeddingsInputTextBytes {
			return nil, errors.New("field 'input' exceeds maximum allowed byte length")
		}
		return []string{single}, nil
	case '[':
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil, errors.New("field 'input' must be a string or array of strings")
		}
		if len(items) == 0 {
			return nil, errors.New("field 'input' array must not be empty")
		}
		if len(items) > maxEmbeddingsItems {
			return nil, fmt.Errorf("field 'input' exceeds maximum batch size of %d items", maxEmbeddingsItems)
		}
		out := make([]string, len(items))
		totalBytes := 0
		for i, item := range items {
			itemTrimmed := bytes.TrimSpace(item)
			if len(itemTrimmed) == 0 || itemTrimmed[0] != '"' {
				return nil, fmt.Errorf("field 'input[%d]' must be a non-empty string", i)
			}
			var s string
			if err := json.Unmarshal(itemTrimmed, &s); err != nil || s == "" {
				return nil, fmt.Errorf("field 'input[%d]' must be a non-empty string", i)
			}
			totalBytes += len(s)
			if totalBytes > maxEmbeddingsInputTextBytes {
				return nil, errors.New("total bytes across field 'input' exceed maximum gateway limit")
			}
			out[i] = s
		}
		return out, nil
	default:
		return nil, errors.New("field 'input' must be a string or array of strings")
	}
}

func validateAndNormalizeEmbeddingsResponse(raw []byte, canonicalModelID string, expectedCount int, encodingFormat string, requestedDimensions *int) ([]byte, int, error) {
	if err := validateStrictUpstreamJSONObject(raw); err != nil {
		return nil, 0, errUpstreamMalformedJSON
	}
	if uErr := extractUpstreamErrorFromPayload(raw); uErr != nil {
		return nil, 0, uErr
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil || doc == nil {
		return nil, 0, errUpstreamMalformedJSON
	}
	if err := rejectNonCanonicalReservedKeys(doc, "object", "data", "model", "usage", "error", "type"); err != nil {
		return nil, 0, err
	}
	dataVal, ok := doc["data"]
	if !ok {
		return nil, 0, errUpstreamMalformedJSON
	}
	rawItems, ok := dataVal.([]any)
	if !ok || len(rawItems) != expectedCount {
		return nil, 0, errUpstreamMalformedJSON
	}
	normalizedItems := make([]map[string]any, len(rawItems))
	seenIndices := make([]bool, expectedCount)
	expectedDim := 0
	if requestedDimensions != nil && *requestedDimensions > 0 {
		expectedDim = *requestedDimensions
	}
	for i, elem := range rawItems {
		itemMap, ok := elem.(map[string]any)
		if !ok || itemMap == nil {
			return nil, 0, errUpstreamMalformedJSON
		}
		if err := rejectNonCanonicalReservedKeys(itemMap, "object", "index", "embedding"); err != nil {
			return nil, 0, err
		}
		embVal, hasEmb := itemMap["embedding"]
		if !hasEmb || embVal == nil {
			return nil, 0, errUpstreamMalformedJSON
		}
		var itemDim int
		if encodingFormat == "base64" {
			strVal, isStr := embVal.(string)
			if !isStr || strVal == "" || strings.TrimSpace(strVal) != strVal {
				return nil, 0, errUpstreamMalformedJSON
			}
			decoded, decErr := base64.StdEncoding.DecodeString(strVal)
			if decErr != nil || len(decoded) == 0 || len(decoded)%4 != 0 {
				return nil, 0, errUpstreamMalformedJSON
			}
			for off := 0; off < len(decoded); off += 4 {
				f := math.Float32frombits(binary.LittleEndian.Uint32(decoded[off : off+4]))
				if math.IsNaN(float64(f)) || math.IsInf(float64(f), 0) {
					return nil, 0, errUpstreamMalformedJSON
				}
			}
			itemDim = len(decoded) / 4
		} else {
			vec, isVec := embVal.([]any)
			if !isVec || len(vec) == 0 {
				return nil, 0, errUpstreamMalformedJSON
			}
			for _, coord := range vec {
				num, isNum := coord.(float64)
				if !isNum || math.IsNaN(num) || math.IsInf(num, 0) {
					return nil, 0, errUpstreamMalformedJSON
				}
			}
			itemDim = len(vec)
		}
		if expectedDim == 0 {
			expectedDim = itemDim
		} else if itemDim != expectedDim {
			return nil, 0, errUpstreamMalformedJSON
		}
		idx := i
		if rawIdx, hasIdx := itemMap["index"]; hasIdx {
			fIdx, isNum := rawIdx.(float64)
			if !isNum || math.IsNaN(fIdx) || math.IsInf(fIdx, 0) || fIdx < 0 || math.Trunc(fIdx) != fIdx || fIdx >= float64(expectedCount) {
				return nil, 0, errUpstreamMalformedJSON
			}
			idx = int(fIdx)
		}
		if idx < 0 || idx >= expectedCount || seenIndices[idx] {
			return nil, 0, errUpstreamMalformedJSON
		}
		seenIndices[idx] = true
		normalizedItems[i] = map[string]any{
			"object":    "embedding",
			"index":     idx,
			"embedding": embVal,
		}
	}

	promptTokens := 0
	totalTokens := 0
	if rawUsage, hasUsage := doc["usage"]; hasUsage && rawUsage != nil {
		usageMap, ok := rawUsage.(map[string]any)
		if !ok {
			return nil, 0, errUpstreamMalformedJSON
		}
		if err := rejectNonCanonicalReservedKeys(usageMap, "prompt_tokens", "total_tokens"); err != nil {
			return nil, 0, err
		}
		if v, ok := usageMap["prompt_tokens"].(float64); ok && v >= 0 {
			promptTokens = int(v)
		}
		if v, ok := usageMap["total_tokens"].(float64); ok && v >= 0 {
			totalTokens = int(v)
		}
	}
	if totalTokens < promptTokens {
		totalTokens = promptTokens
	}
	outBytes, err := json.Marshal(map[string]any{
		"object": "list",
		"data":   normalizedItems,
		"model":  canonicalModelID,
		"usage": map[string]any{
			"prompt_tokens": promptTokens,
			"total_tokens":  totalTokens,
		},
	})
	if err != nil {
		return nil, 0, err
	}
	return outBytes, promptTokens, nil
}

type speechPromptSupporter interface {
	SupportsPrompt() bool
}

// countingDeadlineReader counts exact HTTP request bytes read while renewing
// the connection's read deadline on every Read so active multipart uploads
// finish smoothly while stalled uploads time out deterministically.
type countingDeadlineReader struct {
	rc       io.ReadCloser
	respCtl  *http.ResponseController
	timeout  time.Duration
	read     atomic.Int64
	timedOut atomic.Bool
}

func newCountingDeadlineReader(w http.ResponseWriter, body io.ReadCloser, timeout time.Duration) *countingDeadlineReader {
	var rc *http.ResponseController
	if w != nil && timeout > 0 {
		rc = http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(timeout))
	}
	return &countingDeadlineReader{
		rc:      body,
		respCtl: rc,
		timeout: timeout,
	}
}

func (c *countingDeadlineReader) Read(p []byte) (int, error) {
	if c.respCtl != nil && c.timeout > 0 {
		_ = c.respCtl.SetReadDeadline(time.Now().Add(c.timeout))
	}
	n, err := c.rc.Read(p)
	if n > 0 {
		c.read.Add(int64(n))
	}
	if isReadTimeoutError(err) {
		c.timedOut.Store(true)
	}
	return n, err
}

func (c *countingDeadlineReader) TimedOut() bool {
	return c.timedOut.Load()
}

func (c *countingDeadlineReader) Close() error {
	return c.rc.Close()
}

func (c *countingDeadlineReader) ClearDeadline() {
	if c.respCtl != nil {
		_ = c.respCtl.SetReadDeadline(time.Time{})
	}
}

func (c *countingDeadlineReader) BytesRead() int64 {
	return c.read.Load()
}

func isReadTimeoutError(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func gatewayErrorType(status int) string {
	switch status {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge:
		return "invalid_request_error"
	case http.StatusConflict:
		return "conflict_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	case http.StatusServiceUnavailable:
		return "service_unavailable"
	case http.StatusGatewayTimeout, http.StatusRequestTimeout:
		return "timeout_error"
	default:
		return "api_error"
	}
}

func (s *Service) writeTTSError(
	cw *countingResponseWriter,
	r *http.Request,
	started time.Time,
	modelID string,
	boundary string,
	ttftMs int64,
	reqBytes int64,
	err error,
) {
	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "audio_speech", modelID, boundary, 499, ttftMs, 0, 0, reqBytes, cw.written, "cancelled")
		return
	}
	if arbCode, _, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
		s.recordRequestMetric(started, "audio_speech", modelID, boundary, http.StatusServiceUnavailable, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	var gErr *GatewayError
	if errors.As(err, &gErr) {
		if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(strings.TrimSpace(gErr.Code)), localmodels.MemoryArbiterSafeMessage(gErr.Code))
			s.recordRequestMetric(started, "audio_speech", modelID, boundary, http.StatusServiceUnavailable, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if gErr.Status >= 400 && gErr.Status < 600 {
			writeProtocolError(cw, protoOpenAIChat, gErr.Status, gatewayErrorType(gErr.Status), gErr.Code, gErr.Message)
			s.recordRequestMetric(started, "audio_speech", modelID, boundary, gErr.Status, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
	}
	writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "tts_failed", "Local text-to-speech synthesis failed.")
	s.recordRequestMetric(started, "audio_speech", modelID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
}

// handleAudioTranscriptions implements POST /v1/audio/transcriptions by
// bridging multipart audio uploads to the Daemon's local SpeechLibrary with
// strict 25 MiB bounds and guaranteed temporary file cleanup.
func (s *Service) handleAudioTranscriptions(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)

	mediaType, _, parseErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if parseErr != nil || !strings.EqualFold(mediaType, "multipart/form-data") {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_content_type", "Content-Type must be multipart/form-data.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, 0, cw.written, "failed")
		return
	}

	countedBody := newCountingDeadlineReader(cw, r.Body, s.clientReadTimeout)
	defer countedBody.ClearDeadline()
	r.Body = http.MaxBytesReader(cw, countedBody, maxAudioTranscriptionBodyBytes)
	if err := r.ParseMultipartForm(maxAudioTranscriptionMemoryBytes); err != nil {
		reqBytes := countedBody.BytesRead()
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Audio upload exceeds the 25 MiB gateway limit.")
			s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if countedBody.TimedOut() || isReadTimeoutError(err) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusRequestTimeout, "timeout_error", "request_timeout", "Timed out reading audio upload.")
			s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusRequestTimeout, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "audio_transcription", "cancelled", boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_multipart", "Invalid multipart/form-data request.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	countedBody.ClearDeadline()
	reqBytes := countedBody.BytesRead()
	defer func() {
		if r.MultipartForm != nil {
			_ = r.MultipartForm.RemoveAll()
		}
	}()

	modelID := strings.TrimSpace(r.FormValue("model"))
	language := strings.TrimSpace(r.FormValue("language"))
	prompt := r.FormValue("prompt")
	responseFormat := strings.ToLower(strings.TrimSpace(r.FormValue("response_format")))
	if responseFormat == "" {
		responseFormat = "json"
	}
	if responseFormat != "json" && responseFormat != "text" && responseFormat != "verbose_json" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_response_format", "Field 'response_format' must be 'json', 'verbose_json', or 'text'.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if language != "" && (len(language) > 32 || !gatewaySpeechLanguageRe.MatchString(language)) {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_language", "Field 'language' must be a valid BCP-47 language tag or 'auto'.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if len(prompt) > maxAudioTranscriptionPromptBytes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_prompt", "Field 'prompt' exceeds maximum allowed length.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if strings.TrimSpace(prompt) != "" {
		supporter, ok := s.speech.(speechPromptSupporter)
		if !ok || !supporter.SupportsPrompt() {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "unsupported_parameter", "Field 'prompt' is not supported by the local speech transcription engine.")
			s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
	}

	file, header, fileErr := r.FormFile("file")
	if fileErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "missing_file", "Multipart field 'file' is required.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	audioBytes, readErr := io.ReadAll(io.LimitReader(file, maxAudioTranscriptionFileBytes+1))
	_ = file.Close()
	if readErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_audio", "Unable to read uploaded audio file.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if len(audioBytes) == 0 {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "empty_audio", "Uploaded audio file must not be empty.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if len(audioBytes) > maxAudioTranscriptionFileBytes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Uploaded audio file exceeds the 25 MiB gateway limit.")
		s.recordRequestMetric(started, "audio_transcription", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	if s.speech == nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "speech_unavailable", "Local speech transcription engine is unavailable on this computer.")
		s.recordRequestMetric(started, "audio_transcription", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	prepared, prepErr := s.prepareAuxiliaryModel(r.Context(), modelID, CapabilityAudioTranscription)
	if prepErr != nil {
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "audio_transcription", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(prepErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "audio_transcription", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "audio_transcription", "cancelled", boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "api_error", "speech_unavailable", "Local speech transcription engine is temporarily unavailable.")
		s.recordRequestMetric(started, "audio_transcription", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	defer prepared.Release()
	model := prepared.Model

	filename := ""
	if header != nil {
		filename = header.Filename
	}
	out, transErr := s.speech.Transcribe(r.Context(), SpeechTranscribeInput{
		ModelID:  model.ID,
		Language: language,
		Prompt:   prompt,
		Audio:    audioBytes,
		Filename: filename,
	})
	ttftMs := s.now().Sub(started).Milliseconds()
	if transErr != nil {
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, 499, ttftMs, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(transErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, http.StatusServiceUnavailable, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		var gErr *GatewayError
		if errors.As(transErr, &gErr) {
			if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
				writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(strings.TrimSpace(gErr.Code)), localmodels.MemoryArbiterSafeMessage(gErr.Code))
				s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, http.StatusServiceUnavailable, ttftMs, 0, 0, reqBytes, cw.written, "failed")
				return
			}
			if gErr.Status >= 400 && gErr.Status < 600 {
				writeProtocolError(cw, protoOpenAIChat, gErr.Status, gatewayErrorType(gErr.Status), gErr.Code, gErr.Message)
				s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, gErr.Status, ttftMs, 0, 0, reqBytes, cw.written, "failed")
				return
			}
		}
		slog.Warn("unified_gateway.audio_transcription_failed", "model", model.ID, "error", transErr)
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "transcription_failed", "Local speech transcription failed.")
		s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	if valErr := validateSpeechTranscribeOutput(out); valErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "invalid_transcription_response", valErr.Error())
		s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	var writeErr error
	if responseFormat == "text" {
		cw.Header().Set("Content-Type", "text/plain; charset=utf-8")
		cw.WriteHeader(http.StatusOK)
		_, writeErr = cw.WriteString(out.Text)
	} else {
		var payload any = map[string]any{"text": out.Text}
		if responseFormat == "verbose_json" {
			payload = buildVerboseTranscriptionPayload(out)
		}
		encoded, encErr := marshalJSONResponse(payload)
		if encErr != nil {
			writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode transcription response.")
			s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, http.StatusInternalServerError, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "application/json")
		cw.WriteHeader(http.StatusOK)
		_, writeErr = cw.Write(encoded)
	}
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
	s.recordRequestMetric(started, "audio_transcription", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, state)
}

// handleAudioSpeech implements POST /v1/audio/speech by bridging JSON TTS
// requests to the Daemon's local TtsLibrary with strict length/format validation
// and both buffered WAV/PCM and low-latency streaming PCM support.
func (s *Service) handleAudioSpeech(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	ttsCtx, ttsCancel := context.WithCancel(r.Context())
	defer ttsCancel()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, ttsCancel)

	rawBody, err := readBoundedJSONObjectBodyWithDeadline(cw, r, maxAudioSpeechRequestBytes, s.clientReadTimeout)
	if err != nil {
		if errors.Is(err, errPayloadTooLarge) {
			writeProtocolError(cw, protoOpenAIChat, http.StatusRequestEntityTooLarge, "invalid_request_error", "payload_too_large", "Audio speech request body exceeds maximum allowed size.")
			s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusRequestEntityTooLarge, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body must be a valid JSON object.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, int64(len(rawBody)), cw.written, "failed")
		return
	}
	reqBytes := int64(len(rawBody))
	if err := validateStrictUpstreamJSONObject(rawBody); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_json", "Request body contains malformed or duplicate JSON keys.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	var req struct {
		Model          string   `json:"model"`
		Input          string   `json:"input"`
		Voice          string   `json:"voice,omitempty"`
		ResponseFormat string   `json:"response_format,omitempty"`
		Speed          *float64 `json:"speed,omitempty"`
		Stream         bool     `json:"stream,omitempty"`
	}
	dec := json.NewDecoder(bytes.NewReader(rawBody))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Invalid audio speech request payload.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	if strings.TrimSpace(req.Input) == "" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_input", "Field 'input' must not be empty.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if utf8.RuneCountInString(req.Input) > maxAudioSpeechInputRunes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "input_too_long", fmt.Sprintf("Field 'input' exceeds maximum length of %d characters.", maxAudioSpeechInputRunes))
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	voice := strings.TrimSpace(req.Voice)
	if voice != "" && !gatewayTTSVoiceRe.MatchString(voice) {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_voice", "Field 'voice' contains unsupported characters.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	format := strings.ToLower(strings.TrimSpace(req.ResponseFormat))
	if format == "" {
		if req.Stream {
			format = "pcm"
		} else {
			format = "wav"
		}
	}
	if format != "wav" && format != "pcm" {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_response_format", "Field 'response_format' must be 'wav' or 'pcm'.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	if req.Speed != nil && (math.IsNaN(*req.Speed) || math.IsInf(*req.Speed, 0) || *req.Speed < 0.25 || *req.Speed > 4.0) {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_speed", "Field 'speed' must be between 0.25 and 4.0.")
		s.recordRequestMetric(started, "audio_speech", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	if s.tts == nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "service_unavailable", "tts_unavailable", "Local text-to-speech engine is unavailable on this computer.")
		s.recordRequestMetric(started, "audio_speech", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}

	prepared, prepErr := s.prepareAuxiliaryModel(ttsCtx, req.Model, CapabilityAudioSpeech)
	if prepErr != nil {
		var rErr *resolutionError
		if errors.As(prepErr, &rErr) {
			writeProtocolError(cw, protoOpenAIChat, rErr.Status, rErr.ErrType, rErr.Code, rErr.Message)
			s.recordRequestMetric(started, "audio_speech", rErr.MetricTarget, boundary, rErr.Status, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if arbCode, _, isArb := localmodels.IsMemoryArbiterError(prepErr); isArb {
			writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "overloaded_error", strings.ToLower(arbCode), localmodels.MemoryArbiterSafeMessage(arbCode))
			s.recordRequestMetric(started, "audio_speech", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		if r.Context().Err() != nil {
			s.recordRequestMetric(started, "audio_speech", "cancelled", boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
			return
		}
		writeProtocolError(cw, protoOpenAIChat, http.StatusServiceUnavailable, "api_error", "tts_unavailable", "Local text-to-speech engine is temporarily unavailable.")
		s.recordRequestMetric(started, "audio_speech", "unknown", boundary, http.StatusServiceUnavailable, 0, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	defer prepared.Release()
	model := prepared.Model

	synthInput := TTSSynthesizeInput{
		ModelID:        model.ID,
		Input:          req.Input,
		Voice:          voice,
		ResponseFormat: format,
		Speed:          req.Speed,
	}

	// True low-latency PCM streaming when requested.
	if req.Stream && format == "pcm" {
		headersSent := false
		var ttftMs int64
		_, streamErr := s.tts.SynthesizeStream(ttsCtx, synthInput, func(meta TTSStreamChunkMeta, pcm []byte) error {
			if err := ttsCtx.Err(); err != nil {
				return err
			}
			if len(pcm) == 0 {
				return nil
			}
			if !headersSent {
				headersSent = true
				ttftMs = s.now().Sub(started).Milliseconds()
				cw.Header().Set("Content-Type", "audio/pcm")
				cw.Header().Set("Cache-Control", "no-store")
				if meta.SampleRate > 0 {
					cw.Header().Set("X-Audio-Sample-Rate", fmt.Sprintf("%d", meta.SampleRate))
				}
				cw.WriteHeader(http.StatusOK)
			}
			if _, wErr := cw.Write(pcm); wErr != nil {
				return wErr
			}
			return cw.Flush()
		})
		if streamErr != nil {
			if !headersSent {
				s.writeTTSError(cw, r, started, model.ID, boundary, 0, reqBytes, streamErr)
				return
			}
			status := http.StatusBadGateway
			state := "failed"
			if r.Context().Err() != nil || cw.writeErr != nil {
				status = 499
				state = "cancelled"
			}
			s.recordRequestMetric(started, "audio_speech", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, state)
			return
		}
		if !headersSent {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "tts_empty_audio", "Local text-to-speech engine returned empty audio.")
			s.recordRequestMetric(started, "audio_speech", model.ID, boundary, http.StatusBadGateway, 0, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		s.recordRequestMetric(started, "audio_speech", model.ID, boundary, http.StatusOK, ttftMs, 0, 0, reqBytes, cw.written, "complete")
		return
	}

	// Buffered PCM when response_format == "pcm" and stream == false.
	if format == "pcm" {
		var buf bytes.Buffer
		var sampleRate uint64
		_, streamErr := s.tts.SynthesizeStream(ttsCtx, synthInput, func(meta TTSStreamChunkMeta, pcm []byte) error {
			if err := ttsCtx.Err(); err != nil {
				return err
			}
			if meta.SampleRate > 0 && sampleRate == 0 {
				sampleRate = meta.SampleRate
			}
			if buf.Len()+len(pcm) > maxAudioSpeechPCMBytes {
				return errUpstreamPayloadTooLarge
			}
			_, _ = buf.Write(pcm)
			return nil
		})
		ttftMs := s.now().Sub(started).Milliseconds()
		if streamErr != nil {
			s.writeTTSError(cw, r, started, model.ID, boundary, ttftMs, reqBytes, streamErr)
			return
		}
		if buf.Len() == 0 {
			writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "tts_empty_audio", "Local text-to-speech engine returned empty audio.")
			s.recordRequestMetric(started, "audio_speech", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
			return
		}
		cw.Header().Set("Content-Type", "audio/pcm")
		cw.Header().Set("Cache-Control", "no-store")
		if sampleRate > 0 {
			cw.Header().Set("X-Audio-Sample-Rate", fmt.Sprintf("%d", sampleRate))
		}
		cw.WriteHeader(http.StatusOK)
		_, writeErr := cw.Write(buf.Bytes())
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
		s.recordRequestMetric(started, "audio_speech", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, state)
		return
	}

	// WAV synthesis (full or chunked stream).
	out, synthErr := s.tts.Synthesize(ttsCtx, synthInput)
	ttftMs := s.now().Sub(started).Milliseconds()
	if synthErr != nil {
		s.writeTTSError(cw, r, started, model.ID, boundary, ttftMs, reqBytes, synthErr)
		return
	}
	if len(out.Audio) == 0 {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadGateway, "api_error", "tts_empty_audio", "Local text-to-speech engine returned empty audio.")
		s.recordRequestMetric(started, "audio_speech", model.ID, boundary, http.StatusBadGateway, ttftMs, 0, 0, reqBytes, cw.written, "failed")
		return
	}
	contentType := strings.TrimSpace(out.ContentType)
	if contentType == "" {
		contentType = "audio/wav"
	}
	cw.Header().Set("Content-Type", contentType)
	cw.Header().Set("Cache-Control", "no-store")
	if out.SampleRate > 0 {
		cw.Header().Set("X-Audio-Sample-Rate", fmt.Sprintf("%d", out.SampleRate))
	}
	cw.WriteHeader(http.StatusOK)

	var writeErr error
	if req.Stream {
		for offset := 0; offset < len(out.Audio); offset += audioSpeechStreamChunkSize {
			if err := ttsCtx.Err(); err != nil {
				writeErr = err
				break
			}
			end := min(offset+audioSpeechStreamChunkSize, len(out.Audio))
			if _, writeErr = cw.Write(out.Audio[offset:end]); writeErr != nil {
				break
			}
			if writeErr = cw.Flush(); writeErr != nil {
				break
			}
		}
	} else {
		_, writeErr = cw.Write(out.Audio)
	}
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
	s.recordRequestMetric(started, "audio_speech", model.ID, boundary, status, ttftMs, 0, 0, reqBytes, cw.written, state)
}
