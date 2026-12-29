package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
)

func (s *Service) resolveExposedModelForOffload(
	ctx context.Context,
	requestedModelID string,
	requiredCapability string,
) (ModelInfo, *resolutionError) {
	if s.catalog == nil {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusServiceUnavailable,
			ErrType:      "service_unavailable",
			Code:         "local_models_unavailable",
			Message:      "Local model library is unavailable on this computer.",
			MetricTarget: "unknown",
		}
	}
	reqID := strings.TrimSpace(requestedModelID)
	if reqID == "" || len(reqID) > maxModelIDBytes {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusBadRequest,
			ErrType:      "invalid_request_error",
			Code:         "invalid_model",
			Message:      "Field 'model' is required and must be within allowed length.",
			MetricTarget: "invalid_request",
		}
	}
	models, _ := s.listModelsForID(ctx, reqID)
	model, found, ambiguous := ResolveUniqueModel(models, reqID)
	if ambiguous {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusBadRequest,
			ErrType:      "invalid_request_error",
			Code:         "ambiguous_model",
			Message:      "Model identifier matches multiple installed models; specify the canonical model ID.",
			MetricTarget: "invalid_request",
		}
	}
	if !found || !model.Installed {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusNotFound,
			ErrType:      "invalid_request_error",
			Code:         "model_not_found",
			Message:      "Requested local model is not installed.",
			MetricTarget: "unknown",
		}
	}
	if !s.Config().IsModelExposed(model.ID) {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusNotFound,
			ErrType:      "invalid_request_error",
			Code:         "model_not_exposed",
			Message:      "Local model is not exposed via the Unified Gateway.",
			MetricTarget: "unexposed",
		}
	}
	if requiredCapability != "" && !model.HasCapability(requiredCapability) {
		return ModelInfo{}, &resolutionError{
			Status:       http.StatusBadRequest,
			ErrType:      "invalid_request_error",
			Code:         "model_capability_unsupported",
			Message:      "Local model does not support the requested capability.",
			MetricTarget: model.ID,
		}
	}
	return model, nil
}

func (s *Service) buildOffloadRequest(ctx context.Context, model ModelInfo, requestedID string) computemesh.OffloadRequest {
	hop, _ := inboundMeshHopFromContext(ctx)
	var aliases []string
	if trimmed := strings.TrimSpace(requestedID); trimmed != "" {
		aliases = append(aliases, trimmed)
	}
	if pi := strings.TrimSpace(model.PiModel); pi != "" {
		aliases = append(aliases, pi)
	}
	return computemesh.OffloadRequest{
		ModelID:             model.ID,
		ServedModel:         strings.TrimSpace(model.ServedModel),
		Aliases:             aliases,
		RequiredMemoryBytes: max(model.VRAMBytes, model.SizeBytes),
		AllowColdLoad:       s.Config().AutoLoadIdle,
		IncomingHop:         hop,
		SelfEndpoints:       s.selfGatewayEndpoints(),
	}
}

func (s *Service) newOffloadPreparedModel(
	ctx context.Context,
	model ModelInfo,
	requestedID string,
	fallbackErr error,
) (*preparedModel, bool) {
	router := s.MeshOffloadRouter()
	if router == nil || !s.canAttemptMeshOffload(ctx) {
		return nil, false
	}
	offReq := s.buildOffloadRequest(ctx, model, requestedID)
	target, ok, selErr := router.SelectOffloadPeer(ctx, offReq)
	if selErr != nil || !ok {
		return nil, false
	}
	peerModel := model
	if strings.TrimSpace(target.ModelID) != "" {
		peerModel.ServedModel = strings.TrimSpace(target.ModelID)
	} else if strings.TrimSpace(peerModel.ServedModel) == "" {
		peerModel.ServedModel = model.ID
	}
	sess := &meshOffloadSession{
		router:      router,
		offloadReq:  offReq,
		target:      target,
		fallbackErr: fallbackErr,
	}
	return &preparedModel{
		Model:   peerModel,
		Release: sess.ReleaseUnused,
		Offload: sess,
	}, true
}

func (s *Service) prepareModelWithMeshOffload(
	ctx context.Context,
	requestedModelID string,
	requiredCapability string,
	normalizeEndpoint func(string) string,
	onKeepalive func(),
) (*preparedModel, error) {
	hasPrecheck := s.meshOffload.gameMode.Load() != nil || s.meshOffload.contentionCheck.Load() != nil
	if hasPrecheck {
		model, resErr := s.resolveExposedModelForOffload(ctx, requestedModelID, requiredCapability)
		if resErr != nil {
			return nil, resErr
		}
		if preErr := s.precheckLocalContention(ctx, model.ID); preErr != nil {
			sanitized, ok := classifyLocalContention(preErr, model.ID)
			if !ok {
				return nil, preErr
			}
			if pm, offloaded := s.newOffloadPreparedModel(ctx, model, requestedModelID, sanitized); offloaded {
				return pm, nil
			}
			return nil, sanitized
		}
	}

	var keepaliveSent atomic.Bool
	var wrappedKeepalive func()
	if onKeepalive != nil {
		wrappedKeepalive = func() {
			keepaliveSent.Store(true)
			onKeepalive()
		}
	}
	pm, err := s.prepareModelForEndpoint(ctx, requestedModelID, requiredCapability, normalizeEndpoint, wrappedKeepalive)
	if err == nil {
		return pm, nil
	}
	model, modelErr := s.resolveExposedModelForOffload(ctx, requestedModelID, requiredCapability)
	canonicalID := ""
	if modelErr == nil {
		canonicalID = model.ID
	}
	sanitized, isContention := classifyLocalContention(err, canonicalID)
	if !isContention {
		return nil, err
	}
	if modelErr == nil && !keepaliveSent.Load() {
		if offPM, offloaded := s.newOffloadPreparedModel(ctx, model, requestedModelID, sanitized); offloaded {
			return offPM, nil
		}
	}
	return nil, sanitized
}

func peerTargetEndpointURL(rawBaseURL, endpointSuffix string, selfEndpoints []string) (string, error) {
	cleanBase, hostPort, isLoop, err := computemesh.ValidateOffloadEndpointURL(rawBaseURL)
	if err != nil {
		return "", err
	}
	for _, selfEP := range selfEndpoints {
		if selfEP == hostPort {
			return "", computemesh.ErrDisallowedOffloadEndpoint
		}
		if isLoop && strings.HasPrefix(selfEP, "127.0.0.1:") {
			if _, p1, ok1 := strings.Cut(selfEP, ":"); ok1 {
				if idx := strings.LastIndexByte(hostPort, ':'); idx > 0 && hostPort[idx+1:] == p1 {
					return "", computemesh.ErrDisallowedOffloadEndpoint
				}
			}
		}
	}
	for _, knownSuffix := range []string{"/chat/completions", "/embeddings"} {
		if strings.HasSuffix(cleanBase, knownSuffix) {
			cleanBase = strings.TrimSuffix(cleanBase, knownSuffix)
			break
		}
	}
	if strings.HasSuffix(cleanBase, "/v1") {
		return cleanBase + endpointSuffix, nil
	}
	return cleanBase + "/v1" + endpointSuffix, nil
}

func (s *Service) dispatchMeshPeerAttempts(
	upCtx context.Context,
	clientCtx context.Context,
	cw *countingResponseWriter,
	sess *meshOffloadSession,
	endpointSuffix string,
	stream bool,
	buildBody func(peerModelID string) ([]byte, error),
	validateBody func(raw []byte) error,
) (*http.Response, bool, error) {
	client := s.effectiveMeshHTTPClient()
	headerTimeout := s.effectiveMeshHeaderTimeout()
	excluded := append([]string(nil), sess.offloadReq.ExcludePeerIDs...)

	for attempt := 0; attempt < maxMeshPeerOffloadAttempts; attempt++ {
		if isClientCancelled(clientCtx, cw) || s.isAirgapActive() {
			sess.MarkCancelled()
			return nil, isClientCancelled(clientCtx, cw), sess.fallbackErr
		}
		var target computemesh.OffloadTarget
		if attempt == 0 && strings.TrimSpace(sess.target.PeerID) != "" {
			target = sess.target
		} else {
			nextReq := sess.offloadReq
			nextReq.ExcludePeerIDs = excluded
			nextTarget, ok, selErr := sess.router.SelectOffloadPeer(upCtx, nextReq)
			if selErr != nil || !ok {
				break
			}
			target = nextTarget
		}
		excluded = computemesh.ExcludeAndAppend(excluded, target.PeerID)

		airgapCtx := s.meshAirgapContext()
		attemptCtx, rawAttemptCancel := context.WithCancel(upCtx)
		stopAirgapWatch := context.AfterFunc(airgapCtx, rawAttemptCancel)
		attemptCancel := func() {
			stopAirgapWatch()
			rawAttemptCancel()
		}
		if s.isAirgapActive() {
			attemptCancel()
			sess.MarkCancelled()
			return nil, false, sess.fallbackErr
		}
		sess.bindAttempt(target, s.now(), attemptCancel)

		targetURL, urlErr := peerTargetEndpointURL(target.BaseURL, endpointSuffix, sess.offloadReq.SelfEndpoints)
		if urlErr != nil {
			attemptCancel()
			sess.RecordFailure()
			continue
		}
		bodyBytes, encErr := buildBody(target.ModelID)
		if encErr != nil {
			attemptCancel()
			sess.MarkCancelled()
			return nil, false, encErr
		}
		req, reqErr := http.NewRequestWithContext(attemptCtx, http.MethodPost, targetURL, bytes.NewReader(bodyBytes))
		if reqErr != nil {
			attemptCancel()
			sess.RecordFailure()
			continue
		}
		req.Header.Set("Content-Type", "application/json")
		if stream {
			req.Header.Set("Accept", "text/event-stream")
		} else {
			req.Header.Set("Accept", "application/json")
		}
		req.Header.Set(computemesh.HeaderMeshOffloadHop, strconv.Itoa(max(1, target.NextHop)))
		if tok := strings.TrimSpace(target.AuthToken); tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}

		var headerDone atomic.Bool
		var timer *time.Timer
		if headerTimeout > 0 {
			timer = time.AfterFunc(headerTimeout, func() {
				if headerDone.CompareAndSwap(false, true) {
					attemptCancel()
				}
			})
		}
		resp, doErr := client.Do(req)
		wonHeader := headerDone.CompareAndSwap(false, true)
		if timer != nil {
			timer.Stop()
		}
		if !wonHeader || doErr != nil {
			if resp != nil && resp.Body != nil {
				_ = resp.Body.Close()
			}
			attemptCancel()
			if isClientCancelled(clientCtx, cw) {
				sess.MarkCancelled()
				return nil, true, context.Canceled
			}
			sess.RecordFailure()
			continue
		}

		// Reject 3xx redirects and all non-2xx responses immediately without
		// reading open error bodies so wedged peers can never hang the gateway.
		if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
			attemptCancel()
			if resp.Body != nil {
				_ = resp.Body.Close()
			}
			if isClientCancelled(clientCtx, cw) {
				sess.MarkCancelled()
				return nil, true, context.Canceled
			}
			sess.RecordFailure()
			continue
		}

		if stream {
			ct := strings.ToLower(resp.Header.Get("Content-Type"))
			if strings.Contains(ct, "text/html") || strings.Contains(ct, "application/json") {
				attemptCancel()
				_ = resp.Body.Close()
				sess.RecordFailure()
				continue
			}
			resp.Body = newCancelClosingReadCloser(attemptCtx, resp.Body)
			return resp, false, nil
		}

		wrappedBody := newCancelClosingReadCloser(attemptCtx, resp.Body)
		idleReader := newIdleTimeoutReader(wrappedBody, s.upstreamIdleTimeout, attemptCancel)
		rawBytes, readErr := readBoundedUpstreamBody(idleReader, maxInferenceBodyBytes)
		idleReader.Stop()
		_ = wrappedBody.Close()
		attemptCancel()
		if readErr != nil {
			if !idleReader.TimedOut() && isClientCancelled(clientCtx, cw) {
				sess.MarkCancelled()
				return nil, true, context.Canceled
			}
			sess.RecordFailure()
			continue
		}
		trimmed := bytes.TrimSpace(rawBytes)
		if len(trimmed) == 0 || trimmed[0] != '{' || validateBody(trimmed) != nil {
			sess.RecordFailure()
			continue
		}
		sess.RecordSuccess(s.now())
		resp.Body = io.NopCloser(bytes.NewReader(trimmed))
		return resp, false, nil
	}
	return nil, false, sess.fallbackErr
}

func localBackendBusyError(modelID string) *resolutionError {
	return &resolutionError{
		Status:       http.StatusServiceUnavailable,
		ErrType:      "overloaded_error",
		Code:         "local_backend_busy",
		Message:      "Local model backend is temporarily busy; retry shortly.",
		MetricTarget: modelID,
	}
}

func (s *Service) forwardChatOrMeshOffload(
	upCtx context.Context,
	clientCtx context.Context,
	cancelUpstream context.CancelFunc,
	cw *countingResponseWriter,
	proto apiProtocol,
	sseHeadersSent bool,
	prepared *preparedModel,
	payload map[string]any,
	stream bool,
	started time.Time,
	kind string,
	boundary string,
	reqBytes int64,
) (context.Context, *http.Response, *meshOffloadSession, bool, bool, error) {
	model := prepared.Model
	sess := prepared.Offload

	if sess == nil {
		encoded, encErr := json.Marshal(payload)
		if encErr != nil {
			msg := "Failed to encode upstream request."
			if !sseHeadersSent {
				writeProtocolError(cw, proto, http.StatusInternalServerError, "api_error", "encode_failed", msg)
			} else {
				writeSSEErrorEvent(cw, proto, http.StatusInternalServerError, "api_error", "encode_failed", msg)
			}
			s.recordRequestMetric(started, kind, model.ID, boundary, http.StatusInternalServerError, 0, 0, 0, reqBytes, cw.written, "failed")
			return upCtx, nil, nil, false, true, encErr
		}
		resp, timedOut, doErr := forwardUpstreamChatRequestWithTimeout(upCtx, cancelUpstream, s.httpClient, model, encoded, s.upstreamIdleTimeout)
		if doErr != nil || resp == nil || resp.StatusCode != http.StatusServiceUnavailable || sseHeadersSent || !s.canAttemptMeshOffload(upCtx) {
			return upCtx, resp, nil, timedOut, false, doErr
		}
		_ = resp.Body.Close()
		prepared.Release()
		localBusyErr := localBackendBusyError(model.ID)
		offPM, ok := s.newOffloadPreparedModel(upCtx, model, model.ID, localBusyErr)
		if !ok {
			s.writePrepError(clientCtx, cw, proto, false, localBusyErr, started, kind, boundary, reqBytes)
			return upCtx, nil, nil, false, true, nil
		}
		sess = offPM.Offload
	}

	resp, cancelled, offErr := s.dispatchMeshPeerAttempts(
		upCtx,
		clientCtx,
		cw,
		sess,
		"/chat/completions",
		stream,
		func(peerModelID string) ([]byte, error) {
			if strings.TrimSpace(peerModelID) != "" {
				payload["model"] = strings.TrimSpace(peerModelID)
			} else if model.ServedModel != "" {
				payload["model"] = model.ServedModel
			}
			return json.Marshal(payload)
		},
		func(trimmed []byte) error {
			if err := validateStrictUpstreamJSONObject(trimmed); err != nil {
				return err
			}
			if uErr := extractUpstreamErrorFromPayload(trimmed); uErr != nil {
				return uErr
			}
			return validateNonStreamChoices(trimmed)
		},
	)
	if cancelled {
		s.recordRequestMetric(started, kind, model.ID, boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
		return upCtx, nil, nil, false, true, nil
	}
	if offErr != nil || resp == nil {
		s.writePrepError(clientCtx, cw, proto, sseHeadersSent, sess.fallbackErr, started, kind, boundary, reqBytes)
		return upCtx, nil, nil, false, true, sess.fallbackErr
	}
	cw.Header().Set(computemesh.HeaderComputeRoute, computemesh.ComputeRouteMeshPeer)
	return withActiveMeshOffload(upCtx, sess), resp, sess, false, false, nil
}

func (s *Service) tryHandleEmbeddingsMeshOffload(
	upCtx context.Context,
	clientCtx context.Context,
	cw *countingResponseWriter,
	prepared *preparedModel,
	payload map[string]any,
	inputCount int,
	encodingFormat string,
	dimensions *int,
	started time.Time,
	boundary string,
	reqBytes int64,
) (handled bool) {
	sess := prepared.Offload
	if sess == nil {
		return false
	}
	return s.executeEmbeddingsMeshOffload(upCtx, clientCtx, cw, prepared.Model, sess, payload, inputCount, encodingFormat, dimensions, started, boundary, reqBytes)
}

func (s *Service) tryFailoverEmbeddingsLocal503(
	upCtx context.Context,
	clientCtx context.Context,
	cw *countingResponseWriter,
	prepared *preparedModel,
	payload map[string]any,
	inputCount int,
	encodingFormat string,
	dimensions *int,
	started time.Time,
	boundary string,
	reqBytes int64,
) (handled bool) {
	if !s.canAttemptMeshOffload(upCtx) {
		return false
	}
	prepared.Release()
	localBusyErr := localBackendBusyError(prepared.Model.ID)
	offPM, ok := s.newOffloadPreparedModel(upCtx, prepared.Model, prepared.Model.ID, localBusyErr)
	if !ok {
		s.writePrepError(clientCtx, cw, protoOpenAIChat, false, localBusyErr, started, "embeddings", boundary, reqBytes)
		return true
	}
	return s.executeEmbeddingsMeshOffload(upCtx, clientCtx, cw, prepared.Model, offPM.Offload, payload, inputCount, encodingFormat, dimensions, started, boundary, reqBytes)
}

func (s *Service) executeEmbeddingsMeshOffload(
	upCtx context.Context,
	clientCtx context.Context,
	cw *countingResponseWriter,
	model ModelInfo,
	sess *meshOffloadSession,
	payload map[string]any,
	inputCount int,
	encodingFormat string,
	dimensions *int,
	started time.Time,
	boundary string,
	reqBytes int64,
) bool {
	var normalizedOut []byte
	var promptTok int
	resp, cancelled, offErr := s.dispatchMeshPeerAttempts(
		upCtx,
		clientCtx,
		cw,
		sess,
		"/embeddings",
		false,
		func(peerModelID string) ([]byte, error) {
			if strings.TrimSpace(peerModelID) != "" {
				payload["model"] = strings.TrimSpace(peerModelID)
			} else if model.ServedModel != "" {
				payload["model"] = model.ServedModel
			}
			return json.Marshal(payload)
		},
		func(trimmed []byte) error {
			norm, pt, err := validateAndNormalizeEmbeddingsResponse(trimmed, model.ID, inputCount, encodingFormat, dimensions)
			if err != nil {
				return err
			}
			normalizedOut = norm
			promptTok = pt
			return nil
		},
	)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if cancelled {
		s.recordRequestMetric(started, "embeddings", model.ID, boundary, 499, 0, 0, 0, reqBytes, cw.written, "cancelled")
		return true
	}
	if offErr != nil || len(normalizedOut) == 0 {
		s.writePrepError(clientCtx, cw, protoOpenAIChat, false, sess.fallbackErr, started, "embeddings", boundary, reqBytes)
		return true
	}
	ttftMs := s.now().Sub(started).Milliseconds()
	cw.Header().Set(computemesh.HeaderComputeRoute, computemesh.ComputeRouteMeshPeer)
	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_, writeErr := cw.Write(normalizedOut)
	status := http.StatusOK
	state := "complete"
	if writeErr != nil || cw.writeErr != nil {
		if clientCtx.Err() != nil {
			status = 499
			state = "cancelled"
		} else {
			status = http.StatusInternalServerError
			state = "failed"
		}
	}
	s.recordRequestMetric(started, "embeddings", model.ID, boundary, status, ttftMs, promptTok, 0, reqBytes, cw.written, state)
	return true
}

func (s *Service) finishOffloadedStreamError(
	clientCtx context.Context,
	offload *meshOffloadSession,
	cw *countingResponseWriter,
	started time.Time,
	kind string,
	modelID string,
	boundary string,
	status int,
	firstTokenAt time.Time,
	promptTok int,
	compTok int,
	reqBytes int64,
) {
	var ttftMs int64
	if !firstTokenAt.IsZero() {
		ttftMs = firstTokenAt.Sub(started).Milliseconds()
	}
	if isClientCancelled(clientCtx, cw) {
		offload.MarkCancelled()
		s.recordRequestMetric(started, kind, modelID, boundary, 499, ttftMs, promptTok, compTok, reqBytes, cw.written, "cancelled")
		return
	}
	offload.RecordFailure()
	if status < 400 {
		status = http.StatusBadGateway
	}
	s.recordRequestMetric(started, kind, modelID, boundary, status, ttftMs, promptTok, compTok, reqBytes, cw.written, "failed")
	panic(http.ErrAbortHandler)
}
