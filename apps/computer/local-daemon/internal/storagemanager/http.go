package storagemanager

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxStorageRequestBodyBytes = 16 * 1024

// HTTPHandler exposes the owner-only /v1/storage/* control endpoints.
func (s *Service) HTTPHandler() http.Handler {
	return http.HandlerFunc(s.serveHTTP)
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxStorageRequestBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Storage request payload exceeds limit")
		return
	}
	switch r.URL.Path {
	case "/v1/storage/summary":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		refreshParam := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("refresh")))
		forceRefresh := refreshParam == "1" || refreshParam == "true"
		summary, err := s.Summary(r.Context(), forceRefresh)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "storage_summary_failed", "Failed to collect local storage summary")
			return
		}
		writeJSON(w, http.StatusOK, summary)
	case "/v1/storage/cleanup":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req CleanupRequest
		if !decodeStrictJSON(w, r, &req) {
			return
		}
		res, err := s.Cleanup(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidCategory):
				writeJSONError(w, http.StatusBadRequest, "invalid_category", err.Error())
			case errors.Is(err, ErrInvalidRequest):
				writeJSONError(w, http.StatusBadRequest, "invalid_request", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "storage_cleanup_failed", err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, res)
	default:
		writeJSONError(w, http.StatusNotFound, "not_found", "Storage manager route not found")
	}
}

func decodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Request body is required")
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxStorageRequestBodyBytes+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Failed to read request body")
		return false
	}
	if len(raw) > maxStorageRequestBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Storage request payload exceeds limit")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Invalid JSON payload")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Unexpected trailing JSON payload")
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"ok": false,
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}
