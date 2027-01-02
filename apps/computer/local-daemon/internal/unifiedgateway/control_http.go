package unifiedgateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

const maxControlBodyBytes = 64 << 10

func decodeStrictControlJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return errors.New("empty control request body")
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxControlBodyBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxControlBodyBytes {
		return errors.New("invalid control payload size")
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("control payload must be a JSON object")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return errors.New("unexpected trailing tokens in JSON payload")
	}
	return nil
}

// ControlHTTPHandler exposes owner-only management endpoints mounted under
// /v1/unified-gateway/ on the Daemon's local control socket (control.sock /
// Owner-ACL Named Pipe).
func (s *Service) ControlHTTPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r = r.WithContext(multimodal.WithMFluxRequestProbeScope(r.Context()))
		path := strings.TrimRight(r.URL.Path, "/")
		switch path {
		case "/v1/unified-gateway/status":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			writeControlOK(w, s.Status(r.Context()))

		case "/v1/unified-gateway/secret":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			key, rotatedAt, keyVer := s.SecretAPIKeyWithVersion()
			writeControlOK(w, map[string]any{
				"api_key":     key,
				"masked_key":  MaskAPIKey(key),
				"rotated_at":  rotatedAt,
				"key_version": keyVer,
			})

		case "/v1/unified-gateway/start":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			snap, err := s.Start()
			if err != nil {
				writeControlGatewayErr(w, err, snap)
				return
			}
			writeControlOK(w, snap)

		case "/v1/unified-gateway/stop":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			snap, err := s.Stop(r.Context())
			if err != nil {
				writeControlGatewayErr(w, err, snap)
				return
			}
			writeControlOK(w, snap)

		case "/v1/unified-gateway/config":
			if r.Method != http.MethodPut {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var patch ConfigPatch
			if err := decodeStrictControlJSON(r, &patch); err != nil {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Invalid config JSON")
				return
			}
			snap, err := s.UpdateConfig(r.Context(), patch)
			if err != nil {
				writeControlGatewayErr(w, err, snap)
				return
			}
			writeControlOK(w, snap)

		case "/v1/unified-gateway/rotate-key":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			key, rotatedAt, keyVer, err := s.RotateAPIKeyWithVersion()
			if err != nil {
				writeControlError(w, http.StatusInternalServerError, "rotate_key_failed", err.Error())
				return
			}
			writeControlOK(w, map[string]any{
				"api_key":     key,
				"masked_key":  MaskAPIKey(key),
				"rotated_at":  rotatedAt,
				"key_version": keyVer,
			})

		case "/v1/unified-gateway/models":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			writeControlOK(w, map[string]any{
				"models": s.Models(r.Context()),
			})

		case "/v1/unified-gateway/models/load":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				ModelID string `json:"model_id"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || strings.TrimSpace(payload.ModelID) == "" {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'model_id' is required")
				return
			}
			if err := s.LoadModel(r.Context(), payload.ModelID); err != nil {
				writeControlGatewayErr(w, err, s.Status(r.Context()))
				return
			}
			writeControlOK(w, map[string]any{
				"models": s.Models(r.Context()),
				"status": s.Status(r.Context()),
			})

		case "/v1/unified-gateway/models/unload":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				ModelID string `json:"model_id"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || strings.TrimSpace(payload.ModelID) == "" {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'model_id' is required")
				return
			}
			if err := s.UnloadModel(r.Context(), payload.ModelID); err != nil {
				writeControlGatewayErr(w, err, s.Status(r.Context()))
				return
			}
			writeControlOK(w, map[string]any{
				"models": s.Models(r.Context()),
				"status": s.Status(r.Context()),
			})

		case "/v1/unified-gateway/catalog":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			refresh := r.URL.Query().Get("refresh") == "1" || strings.EqualFold(r.URL.Query().Get("refresh"), "true")
			writeControlOK(w, s.Catalog(r.Context(), refresh))

		case "/v1/unified-gateway/models/download":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				ModelID string `json:"model_id"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || strings.TrimSpace(payload.ModelID) == "" {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'model_id' is required")
				return
			}
			if err := s.DownloadModel(r.Context(), payload.ModelID); err != nil {
				writeControlGatewayErr(w, err, s.Status(r.Context()))
				return
			}
			writeControlOK(w, map[string]any{
				"catalog": s.Catalog(r.Context(), false),
				"models":  s.Models(r.Context()),
				"status":  s.Status(r.Context()),
			})

		case "/v1/unified-gateway/models/cancel-download":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				ModelID string `json:"model_id"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || strings.TrimSpace(payload.ModelID) == "" {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'model_id' is required")
				return
			}
			if err := s.CancelModelDownload(r.Context(), payload.ModelID); err != nil {
				writeControlGatewayErr(w, err, s.Status(r.Context()))
				return
			}
			writeControlOK(w, map[string]any{
				"catalog": s.Catalog(r.Context(), false),
				"models":  s.Models(r.Context()),
				"status":  s.Status(r.Context()),
			})

		case "/v1/unified-gateway/models/remove":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				ModelID string `json:"model_id"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || strings.TrimSpace(payload.ModelID) == "" {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'model_id' is required")
				return
			}
			if err := s.RemoveModel(r.Context(), payload.ModelID); err != nil {
				writeControlGatewayErr(w, err, s.Status(r.Context()))
				return
			}
			writeControlOK(w, map[string]any{
				"catalog": s.Catalog(r.Context(), false),
				"models":  s.Models(r.Context()),
				"status":  s.Status(r.Context()),
			})

		case "/v1/unified-gateway/network-activity":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			writeControlOK(w, map[string]any{
				"events": s.NetworkActivitySnapshot(),
			})

		case "/v1/unified-gateway/network-activity/clear":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			s.ClearNetworkActivity()
			writeControlOK(w, map[string]any{
				"events": s.NetworkActivitySnapshot(),
			})

		case "/v1/unified-gateway/metrics":
			if r.Method != http.MethodGet {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			writeControlOK(w, s.Metrics())

		case "/v1/unified-gateway/airgap-sync":
			if r.Method != http.MethodPost {
				writeControlError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var payload struct {
				Enabled *bool  `json:"enabled"`
				Version uint64 `json:"version,omitempty"`
				Epoch   string `json:"epoch,omitempty"`
			}
			if err := decodeStrictControlJSON(r, &payload); err != nil || payload.Enabled == nil {
				writeControlError(w, http.StatusBadRequest, ErrCodeInvalidConfig, "Field 'enabled' is required")
				return
			}
			s.SetAirgapEnabledVersioned(*payload.Enabled, strings.TrimSpace(payload.Epoch), payload.Version)
			writeControlOK(w, s.Status(r.Context()))

		default:
			writeControlError(w, http.StatusNotFound, "not_found", "Unknown unified gateway control endpoint")
		}
	})
}

func writeControlOK(w http.ResponseWriter, data any) {
	encoded, err := marshalJSONResponse(map[string]any{
		"version": 1,
		"ok":      true,
		"data":    data,
	})
	if err != nil {
		writeControlError(w, http.StatusInternalServerError, "encode_failed", "Failed to encode control response")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(encoded)
}

func writeControlError(w http.ResponseWriter, status int, code, message string) {
	encoded, err := marshalJSONResponse(map[string]any{
		"version": 1,
		"ok":      false,
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
	if err != nil {
		encoded = []byte(`{"version":1,"ok":false,"error":{"code":"encode_failed","message":"Failed to encode control error"}}` + "\n")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func writeControlGatewayErr(w http.ResponseWriter, err error, snap StatusSnapshot) {
	status := http.StatusInternalServerError
	code := "internal_error"
	msg := err.Error()
	retryable := false
	var gErr *GatewayError
	if errors.As(err, &gErr) {
		if localmodels.IsMemoryArbiterRefusalCode(gErr.Code) {
			status = http.StatusServiceUnavailable
			code = strings.ToUpper(strings.TrimSpace(gErr.Code))
			msg = localmodels.MemoryArbiterSafeMessage(code)
			retryable = true
		} else {
			if gErr.Status > 0 {
				status = gErr.Status
			}
			if gErr.Code != "" {
				code = gErr.Code
			}
			if gErr.Message != "" {
				msg = gErr.Message
			}
		}
	} else if arbCode, arbRetryable, isArb := localmodels.IsMemoryArbiterError(err); isArb {
		status = http.StatusServiceUnavailable
		code = arbCode
		msg = localmodels.MemoryArbiterSafeMessage(arbCode)
		retryable = arbRetryable
	}
	errObj := map[string]any{
		"code":    code,
		"message": msg,
	}
	if retryable {
		errObj["retryable"] = true
	}
	encoded, encErr := marshalJSONResponse(map[string]any{
		"version": 1,
		"ok":      false,
		"data":    snap,
		"error":   errObj,
	})
	if encErr != nil {
		writeControlError(w, status, code, msg)
		return
	}
	if status == http.StatusServiceUnavailable {
		w.Header().Set("Retry-After", "2")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}
