package storagemanager

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
)

func (s *Service) serveHistoryReclaimHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/storage/history-reclaim/preview":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		idleDays := 0
		if rawDays := strings.TrimSpace(r.URL.Query().Get("idle_days")); rawDays != "" {
			parsed, err := strconv.Atoi(rawDays)
			if err != nil || !IsValidHistoryReclaimIdleDays(parsed) {
				writeJSONError(w, http.StatusBadRequest, "invalid_request", "idle_days must be 7, 14, or 30")
				return
			}
			idleDays = parsed
		}
		preview, err := s.PreviewHistoryReclaim(r.Context(), idleDays)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidRequest):
				writeJSONError(w, http.StatusBadRequest, "invalid_request", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "history_reclaim_preview_failed", "Failed to scan historical storage items")
			}
			return
		}
		writeJSON(w, http.StatusOK, preview)

	case "/v1/storage/history-reclaim/policy":
		switch r.Method {
		case http.MethodGet:
			policy, err := s.HistoryReclaimPolicy()
			if err != nil {
				writeJSONError(w, http.StatusInternalServerError, "history_reclaim_policy_failed", "Failed to read history reclaim policy")
				return
			}
			writeJSON(w, http.StatusOK, policy)
		case http.MethodPut:
			var req HistoryReclaimPolicyUpdateRequest
			if !decodeStrictJSON(w, r, &req) {
				return
			}
			policy, err := s.UpdateHistoryReclaimPolicy(req)
			if err != nil {
				switch {
				case errors.Is(err, ErrInvalidRequest):
					writeJSONError(w, http.StatusBadRequest, "invalid_request", err.Error())
				default:
					writeJSONError(w, http.StatusInternalServerError, "history_reclaim_policy_failed", "Failed to update history reclaim policy")
				}
				return
			}
			writeJSON(w, http.StatusOK, policy)
		default:
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
		}

	case "/v1/storage/history-reclaim/execute":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req HistoryReclaimExecuteRequest
		if !decodeStrictJSON(w, r, &req) {
			return
		}
		res, err := s.ExecuteHistoryReclaim(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidCategory):
				writeJSONError(w, http.StatusBadRequest, "invalid_category", err.Error())
			case errors.Is(err, ErrInvalidRequest):
				writeJSONError(w, http.StatusBadRequest, "invalid_request", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "history_reclaim_execute_failed", err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, res)

	default:
		writeJSONError(w, http.StatusNotFound, "not_found", "Storage manager route not found")
	}
}
