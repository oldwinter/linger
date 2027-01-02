package unifiedgateway

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func (s *Service) buildGatewayHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proto := protocolForPath(r.URL.Path)

		// Reject cross-origin browser requests fail-closed across all Origin headers.
		if !isOriginAllowed(r) {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "origin_forbidden", "Cross-origin browser requests are not allowed.")
			s.recordBlockedMetric("metadata", "origin_forbidden", "blocked", http.StatusForbidden)
			return
		}

		secSnap := s.runtimeSecuritySnapshot()

		// Reject DNS rebinding via unapproved Host headers.
		if !isHostAllowed(r.Host, secSnap.port, secSnap.lanEffective, secSnap.boundLANIPs) {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "host_forbidden", "Forbidden Host header.")
			s.recordBlockedMetric("metadata", "host_forbidden", "blocked", http.StatusForbidden)
			return
		}

		// Determine network boundary from peer IP and listener socket boundary.
		// Requests arriving on a LAN listener NEVER downgrade to "local".
		listenerBoundary, _ := r.Context().Value(listenerBoundaryKey{}).(string)
		boundary, peerOK := classifyPeer(r.RemoteAddr, secSnap.lanEffective)
		if listenerBoundary == listenerBoundaryLAN {
			if !secSnap.lanEffective {
				peerOK = false
			} else if peerOK {
				boundary = listenerBoundaryLAN
			}
		}
		if !peerOK {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "peer_forbidden", "Client IP is outside the permitted gateway network boundary.")
			s.recordBlockedMetric("metadata", "peer_forbidden", "blocked", http.StatusForbidden)
			return
		}

		// Unauthenticated lightweight liveness probe on loopback only.
		if r.URL.Path == "/health" && boundary == listenerBoundaryLocal {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				writeProtocolError(w, proto, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}

		// Constant-time API key authentication.
		allowed, authenticated := authenticate(r, boundary, secSnap.cfg, secSnap.key)
		if !allowed {
			writeProtocolError(w, proto, http.StatusUnauthorized, "authentication_error", "invalid_api_key", "Missing or invalid API key.")
			s.recordBlockedMetric("metadata", "auth_failed", boundary, http.StatusUnauthorized)
			return
		}
		r = r.WithContext(withInboundMeshHop(r.Context(), r.Header))
		r = r.WithContext(multimodal.WithMFluxRequestProbeScope(r.Context()))

		s.activeRequests.Add(1)
		s.notifyActivityChange()
		defer func() {
			s.activeRequests.Add(-1)
			s.notifyActivityChange()
		}()

		switch {
		case r.URL.Path == "/v1/models":
			if r.Method != http.MethodGet {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleListModels(w, r, boundary)
		case strings.HasPrefix(r.URL.Path, "/v1/models/"):
			if r.Method != http.MethodGet {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			modelID := strings.TrimPrefix(r.URL.Path, "/v1/models/")
			s.handleGetModel(w, r, modelID, boundary)
		case r.URL.Path == "/v1/chat/completions":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleChatCompletions(w, r, boundary)
		case r.URL.Path == "/v1/responses":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIResponses, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleResponses(w, r, responsesAuthContext{
				boundary:      boundary,
				authenticated: authenticated,
				keyVersion:    secSnap.keyVersion,
				storeEpoch:    secSnap.storeEpochs.forBoundary(boundary),
			})
		case r.URL.Path == "/v1/messages":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoAnthropic, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleAnthropicMessages(w, r, boundary)
		case r.URL.Path == "/v1/messages/count_tokens":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoAnthropic, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleAnthropicCountTokens(w, r, boundary)
		case r.URL.Path == "/v1/embeddings":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleEmbeddings(w, r, boundary)
		case r.URL.Path == "/v1/audio/transcriptions":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleAudioTranscriptions(w, r, boundary)
		case r.URL.Path == "/v1/audio/speech":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleAudioSpeech(w, r, boundary)
		case r.URL.Path == "/v1/images/generations":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleImagesGenerations(w, r, boundary)
		case r.URL.Path == "/v1/ocr":
			if r.Method != http.MethodPost {
				writeProtocolError(w, protoOpenAIChat, http.StatusMethodNotAllowed, "invalid_request_error", "method_not_allowed", "Method not allowed.")
				return
			}
			s.handleOCR(w, r, boundary)
		default:
			writeProtocolError(w, proto, http.StatusNotFound, "invalid_request_error", "not_found", fmt.Sprintf("Unknown gateway endpoint %q.", r.URL.Path))
		}
	})
}

func protocolForPath(path string) apiProtocol {
	switch {
	case strings.HasPrefix(path, "/v1/messages"):
		return protoAnthropic
	case path == "/v1/responses":
		return protoOpenAIResponses
	default:
		return protoOpenAIChat
	}
}

func (s *Service) handleListModels(w http.ResponseWriter, r *http.Request, boundary string) {
	started := s.now()
	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "models", "models", boundary, 499, s.now().Sub(started).Milliseconds(), 0, 0, 0, 0, "cancelled")
		return
	}
	cfg := s.Config()
	all := s.listAllModels(r.Context())
	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "models", "models", boundary, 499, s.now().Sub(started).Milliseconds(), 0, 0, 0, 0, "cancelled")
		return
	}
	created := s.now().Unix()
	data := make([]map[string]any, 0, len(all))
	for _, m := range all {
		if !isValidCatalogModel(m) || !cfg.IsModelExposed(m.ID) {
			continue
		}
		data = append(data, openAIModelObject(m, created))
	}
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)
	encoded, encErr := marshalJSONResponse(map[string]any{
		"object": "list",
		"data":   data,
	})
	if encErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode model list response.")
		s.recordRequestMetric(started, "models", "models", boundary, http.StatusInternalServerError, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, "failed")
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
	s.recordRequestMetric(started, "models", "models", boundary, status, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, state)
}

func (s *Service) handleGetModel(w http.ResponseWriter, r *http.Request, requestedID, boundary string) {
	started := s.now()
	cw := newCountingResponseWriter(w, s.clientWriteTimeout, nil)
	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "models", "cancelled", boundary, 499, 0, 0, 0, 0, cw.written, "cancelled")
		return
	}
	if len(strings.TrimSpace(requestedID)) > maxModelIDBytes {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "invalid_model", "Model identifier exceeds maximum length.")
		s.recordRequestMetric(started, "models", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, 0, cw.written, "failed")
		return
	}
	cfg := s.Config()
	all, _ := s.listModelsForID(r.Context(), requestedID)
	if r.Context().Err() != nil {
		s.recordRequestMetric(started, "models", "cancelled", boundary, 499, 0, 0, 0, 0, cw.written, "cancelled")
		return
	}
	if len(all) == 0 && s.catalog == nil && s.speech == nil && s.tts == nil && s.images == nil && s.ocr == nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", "Model not found.")
		s.recordRequestMetric(started, "models", "unknown", boundary, http.StatusNotFound, 0, 0, 0, 0, cw.written, "failed")
		return
	}
	model, ok, ambiguous := ResolveUniqueModel(all, requestedID)
	if ambiguous {
		writeProtocolError(cw, protoOpenAIChat, http.StatusBadRequest, "invalid_request_error", "ambiguous_model", "Model identifier matches multiple installed models; use the canonical model ID.")
		s.recordRequestMetric(started, "models", "invalid_request", boundary, http.StatusBadRequest, 0, 0, 0, 0, cw.written, "failed")
		return
	}
	if !ok || !model.Installed {
		writeProtocolError(cw, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", "Model not found.")
		s.recordRequestMetric(started, "models", "unknown", boundary, http.StatusNotFound, 0, 0, 0, 0, cw.written, "failed")
		return
	}
	if !cfg.IsModelExposed(model.ID) {
		writeProtocolError(cw, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", "Model not found.")
		s.recordRequestMetric(started, "models", "unexposed", boundary, http.StatusNotFound, 0, 0, 0, 0, cw.written, "failed")
		return
	}
	encoded, encErr := marshalJSONResponse(openAIModelObject(model, s.now().Unix()))
	if encErr != nil {
		writeProtocolError(cw, protoOpenAIChat, http.StatusInternalServerError, "api_error", "encode_failed", "Failed to encode model response.")
		s.recordRequestMetric(started, "models", model.ID, boundary, http.StatusInternalServerError, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, "failed")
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
	s.recordRequestMetric(started, "models", model.ID, boundary, status, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, state)
}

func openAIModelObject(m ModelInfo, created int64) map[string]any {
	obj := map[string]any{
		"id":       m.ID,
		"object":   "model",
		"created":  created,
		"owned_by": "linger-local",
	}
	effCaps := m.EffectiveCapabilities()
	caps := map[string]any{
		"chat":                m.HasCapability(CapabilityChat),
		"vision":              m.HasCapability(CapabilityVision),
		"reasoning":           m.HasCapability(CapabilityReasoning),
		"embedding":           m.HasCapability(CapabilityEmbedding),
		"audio_transcription": m.HasCapability(CapabilityAudioTranscription),
		"audio_speech":        m.HasCapability(CapabilityAudioSpeech),
		"image_generation":    m.HasCapability(CapabilityImageGeneration),
		"ocr":                 m.HasCapability(CapabilityOCR),
	}
	if m.ContextTokens > 0 {
		caps["context_tokens"] = m.ContextTokens
	}
	lingerMeta := map[string]any{
		"name":            m.Name,
		"kind":            m.EffectiveKind(),
		"state":           m.State,
		"engine":          m.Engine,
		"max_concurrency": m.EffectiveMaxConcurrency(),
		"capabilities":    caps,
		"capability_list": effCaps,
	}
	if len(m.Voices) > 0 {
		lingerMeta["voices"] = m.Voices
	}
	if m.DefaultVoice != "" {
		lingerMeta["default_voice"] = m.DefaultVoice
	}
	if sf := m.ImageSecurityFloor; sf != nil {
		if sf.SecurityFloorOK != nil {
			lingerMeta["security_floor_ok"] = *sf.SecurityFloorOK
		}
		if sf.SecurityFloorReason != "" {
			lingerMeta["security_floor_reason"] = sf.SecurityFloorReason
		}
		if sf.MFluxVersion != "" {
			lingerMeta["mflux_version"] = sf.MFluxVersion
		}
		if sf.MFluxV025Capable != nil {
			lingerMeta["mflux_v025_capable"] = *sf.MFluxV025Capable
		}
		if sf.PythonVersion != "" {
			lingerMeta["python_version"] = sf.PythonVersion
		}
		if sf.PillowVersion != "" {
			lingerMeta["pillow_version"] = sf.PillowVersion
		}
		if sf.PillowVulnerable != nil {
			lingerMeta["pillow_vulnerable"] = *sf.PillowVulnerable
		}
		if len(sf.SecurityAdvisories) > 0 {
			lingerMeta["security_advisories"] = sf.SecurityAdvisories
		}
		if sf.SecurityRemediation != "" {
			lingerMeta["security_remediation"] = sf.SecurityRemediation
		}
	}
	if imf := m.ImageModelFeatures; imf != nil {
		if imf.PrequantQuantBits > 0 {
			lingerMeta["prequant_quant_bits"] = imf.PrequantQuantBits
		}
		if imf.RecommendedQuantBits > 0 {
			lingerMeta["recommended_quant_bits"] = imf.RecommendedQuantBits
		}
		if imf.PrequantRepo != "" {
			lingerMeta["prequant_repo"] = imf.PrequantRepo
		}
		if imf.SupportsSmallTextEncoder {
			lingerMeta["supports_small_text_encoder"] = true
			lingerMeta["small_text_encoder_active"] = imf.SmallTextEncoderActive
			if imf.SmallTextEncoderSavingsGB > 0 {
				lingerMeta["small_text_encoder_savings_gb"] = imf.SmallTextEncoderSavingsGB
			}
		}
		if imf.DefaultSteps > 0 {
			lingerMeta["default_steps"] = imf.DefaultSteps
		}
		if imf.NoVAE {
			lingerMeta["no_vae"] = true
		}
		if imf.OfflineCacheReady != nil {
			lingerMeta["offline_cache_ready"] = *imf.OfflineCacheReady
		}
		if imf.CachePreflightSource != "" {
			lingerMeta["cache_preflight_source"] = imf.CachePreflightSource
		}
	}
	obj["linger"] = lingerMeta
	return obj
}
