package resourcemanager

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
)

const (
	maxRequestBodyBytes = 16 * 1024
	maxExtraPIDsQuery   = 32
)

// HTTPHandler returns an http.Handler exposing the owner-only /v1/resources/*
// control endpoints.
func (s *Service) HTTPHandler() http.Handler {
	return http.HandlerFunc(s.serveHTTP)
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > maxRequestBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Resource request payload exceeds limit")
		return
	}
	switch r.URL.Path {
	case "/v1/resources/health":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, s.Health())
	case "/v1/resources/snapshot":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		extraPIDs := parseExtraPIDsQuery(r.URL.Query().Get("extra_pids"))
		snap, err := s.SnapshotWithExtraPIDs(extraPIDs)
		if err != nil {
			writeJSONError(w, http.StatusInternalServerError, "snapshot_failed", "Failed to collect resource snapshot")
			return
		}
		writeJSON(w, http.StatusOK, snap)
	case "/v1/resources/actions":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req ActionRequest
		if !decodeStrictJSON(w, r, &req) {
			return
		}
		res, err := s.ExecuteAction(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidAction):
				writeJSONError(w, http.StatusBadRequest, "invalid_action", err.Error())
			case errors.Is(err, ErrForbiddenTarget):
				writeJSONError(w, http.StatusForbidden, "forbidden_target", err.Error())
			case errors.Is(err, ErrOperationNotFound):
				writeJSONError(w, http.StatusNotFound, "operation_not_found", err.Error())
			case errors.Is(err, ErrIdentityMismatch):
				writeJSONError(w, http.StatusConflict, "pid_identity_mismatch", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "action_failed", err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, res)
	case "/v1/resources/policy":
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, s.GetPolicy())
		case http.MethodPut:
			var req ResourcePolicy
			if !decodeStrictJSON(w, r, &req) {
				return
			}
			updated, err := s.SetPolicy(req)
			if err != nil {
				if errors.Is(err, ErrInvalidPolicy) {
					writeJSONError(w, http.StatusBadRequest, "invalid_policy", err.Error())
					return
				}
				writeJSONError(w, http.StatusInternalServerError, "policy_save_failed", err.Error())
				return
			}
			writeJSON(w, http.StatusOK, updated)
		default:
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
		}
	default:
		writeJSONError(w, http.StatusNotFound, "not_found", "Resource manager route not found")
	}
}

func parseExtraPIDsQuery(raw string) []int {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	seen := make(map[int]bool, len(parts))
	out := make([]int, 0, min(len(parts), maxExtraPIDsQuery))
	for _, part := range parts {
		if len(out) >= maxExtraPIDsQuery {
			break
		}
		pid, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil || pid <= 1 || seen[pid] {
			continue
		}
		seen[pid] = true
		out = append(out, pid)
	}
	return out
}

func decodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Request body is required")
		return false
	}
	limited := io.LimitReader(r.Body, maxRequestBodyBytes+1)
	raw, err := io.ReadAll(limited)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Failed to read request body")
		return false
	}
	if len(raw) > maxRequestBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Resource request payload exceeds limit")
		return false
	}
	dec := json.NewDecoder(io.NopCloser(bytesReader(raw)))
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

func bytesReader(raw []byte) io.Reader {
	return &sliceReader{buf: raw}
}

type sliceReader struct {
	buf []byte
	pos int
}

func (r *sliceReader) Read(p []byte) (int, error) {
	if r.pos >= len(r.buf) {
		return 0, io.EOF
	}
	n := copy(p, r.buf[r.pos:])
	r.pos += n
	return n, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}
