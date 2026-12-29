package mcpproxy

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

// HTTPHandler returns the loopback control HTTP handler for listing,
// approving, and rejecting MCP tools/list baselines.
func (s *ToolBaselineStore) HTTPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case "/v1/mcp-baselines":
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, s.Snapshot())
		case "/v1/mcp-baselines/approve":
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			var req struct {
				ServerKey      string `json:"server_key"`
				ExpectedDigest string `json:"expected_digest"`
			}
			if !decodeStrictBaselineRequest(w, r, &req) {
				return
			}
			entry, err := s.Approve(req.ServerKey, req.ExpectedDigest)
			if err != nil {
				writeBaselineStoreError(w, err)
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, map[string]any{
				"approved": ToolBaselineApprovedSummary{
					ServerKey:           entry.ServerKey,
					ServerID:            entry.ServerID,
					DisplayName:         entry.DisplayName,
					Transport:           entry.Transport,
					EndpointFingerprint: entry.EndpointFingerprint,
					ToolsListDigest:     entry.ToolsListDigest,
					ApprovedAt:          entry.ApprovedAt,
					ToolCount:           entry.ToolCount,
				},
				"snapshot": s.Snapshot(),
			})
		case "/v1/mcp-baselines/reject":
			if r.Method != http.MethodPost {
				w.Header().Set("Allow", "POST")
				writeBaselineHTTPError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "Method not allowed")
				return
			}
			var req struct {
				ServerKey      string `json:"server_key"`
				ExpectedDigest string `json:"expected_digest"`
			}
			if !decodeStrictBaselineRequest(w, r, &req) {
				return
			}
			pending, err := s.Reject(req.ServerKey, req.ExpectedDigest)
			if err != nil {
				writeBaselineStoreError(w, err)
				return
			}
			writeBaselineHTTPJSON(w, http.StatusOK, map[string]any{
				"pending":  pending,
				"snapshot": s.Snapshot(),
			})
		default:
			writeBaselineHTTPError(w, http.StatusNotFound, "NOT_FOUND", "Endpoint not found")
		}
	})
}

func decodeStrictBaselineRequest(w http.ResponseWriter, r *http.Request, target any) bool {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxBaselineControlBody+1))
	if err != nil {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Unable to read request body")
		return false
	}
	if len(body) > maxBaselineControlBody {
		writeBaselineHTTPError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Request body is too large")
		return false
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Malformed request payload")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Malformed request payload")
		return false
	}
	return true
}

func writeBaselineStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrBaselineDigestMismatch):
		writeBaselineHTTPError(w, http.StatusConflict, "MCP_BASELINE_DIGEST_MISMATCH", "Tool definitions changed again before approval; review the latest changes and retry.")
	case errors.Is(err, ErrBaselineStoreCorrupted):
		writeBaselineHTTPError(w, http.StatusServiceUnavailable, "MCP_BASELINE_STORE_CORRUPTED", "Local MCP tool baseline store is unreadable or unsafe; failing closed.")
	case errors.Is(err, ErrBaselineInvalidRequest):
		writeBaselineHTTPError(w, http.StatusBadRequest, "INVALID_REQUEST", "Valid server_key and expected_digest are required.")
	default:
		writeBaselineHTTPError(w, http.StatusServiceUnavailable, "BASELINE_PERSIST_FAILED", "Could not persist local MCP tool baseline.")
	}
}

func writeBaselineHTTPJSON(w http.ResponseWriter, status int, payload any) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func writeBaselineHTTPError(w http.ResponseWriter, status int, code, message string) {
	writeBaselineHTTPJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}
