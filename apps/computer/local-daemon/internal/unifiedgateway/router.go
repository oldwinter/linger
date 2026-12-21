package unifiedgateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

func (s *Service) buildGatewayHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proto := protocolForPath(r.URL.Path)

		// Reject cross-origin browser requests fail-closed (CSRF protection).
		if !isOriginAllowed(r) {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "origin_forbidden", "Cross-origin browser requests are not allowed.")
			s.recordBlockedMetric("metadata", "origin_forbidden", "blocked")
			return
		}

		lanEffective, port, lanIPs, cfg, expectedKey := s.runtimeSecuritySnapshot()

		// Reject DNS rebinding via unapproved Host headers.
		if !isHostAllowed(r.Host, port, lanEffective, lanIPs) {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "host_forbidden", "Forbidden Host header.")
			s.recordBlockedMetric("metadata", "host_forbidden", "blocked")
			return
		}

		// Validate peer IP boundary (loopback always allowed; LAN only when effective).
		boundary, peerOK := classifyPeer(r.RemoteAddr, lanEffective)
		if !peerOK {
			writeProtocolError(w, proto, http.StatusForbidden, "permission_error", "peer_forbidden", "Client IP is outside the permitted gateway network boundary.")
			s.recordBlockedMetric("metadata", "peer_forbidden", "blocked")
			return
		}

		// Unauthenticated lightweight liveness probe on loopback only.
		if r.URL.Path == "/health" && boundary == "local" {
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
		if !authenticate(r, boundary, cfg, expectedKey) {
			writeProtocolError(w, proto, http.StatusUnauthorized, "authentication_error", "invalid_api_key", "Missing or invalid API key.")
			s.recordBlockedMetric("metadata", "auth_failed", boundary)
			return
		}

		s.activeRequests.Add(1)
		defer s.activeRequests.Add(-1)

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
			s.handleResponses(w, r, boundary)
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
	cfg := s.Config()
	all := s.listCatalogModels(r.Context())
	created := s.now().Unix()
	data := make([]map[string]any, 0, len(all))
	for _, m := range all {
		if !m.Installed || !cfg.IsModelExposed(m.ID) {
			continue
		}
		data = append(data, openAIModelObject(m, created))
	}
	cw := &countingResponseWriter{ResponseWriter: w}
	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(cw).Encode(map[string]any{
		"object": "list",
		"data":   data,
	})
	s.recordRequestMetric(started, "models", "models", boundary, http.StatusOK, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, "complete")
}

func (s *Service) handleGetModel(w http.ResponseWriter, r *http.Request, requestedID, boundary string) {
	started := s.now()
	cfg := s.Config()
	if s.catalog == nil {
		writeProtocolError(w, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", fmt.Sprintf("Model %q not found.", requestedID))
		return
	}
	model, ok := s.catalog.ResolveModel(r.Context(), requestedID)
	if !ok || !model.Installed || !cfg.IsModelExposed(model.ID) {
		writeProtocolError(w, protoOpenAIChat, http.StatusNotFound, "invalid_request_error", "model_not_found", fmt.Sprintf("Model %q not found.", requestedID))
		return
	}
	cw := &countingResponseWriter{ResponseWriter: w}
	cw.Header().Set("Content-Type", "application/json")
	cw.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(cw).Encode(openAIModelObject(model, s.now().Unix()))
	s.recordRequestMetric(started, "models", model.ID, boundary, http.StatusOK, s.now().Sub(started).Milliseconds(), 0, 0, 0, cw.written, "complete")
}

func openAIModelObject(m ModelInfo, created int64) map[string]any {
	obj := map[string]any{
		"id":       m.ID,
		"object":   "model",
		"created":  created,
		"owned_by": "linger-local",
	}
	caps := map[string]any{
		"chat":      true,
		"vision":    m.Vision,
		"reasoning": m.Reasoning,
	}
	if m.ContextTokens > 0 {
		caps["context_tokens"] = m.ContextTokens
	}
	obj["linger"] = map[string]any{
		"name":            m.Name,
		"state":           m.State,
		"engine":          m.Engine,
		"max_concurrency": m.EffectiveMaxConcurrency(),
		"capabilities":    caps,
	}
	return obj
}
