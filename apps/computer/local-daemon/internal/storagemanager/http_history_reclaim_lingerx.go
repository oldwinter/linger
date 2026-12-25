package storagemanager

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
)

type httpHistoryReclaimExecuteRequest struct {
	Categories       []CleanupCategory  `json:"categories"`
	IdleDays         *int               `json:"idle_days,omitempty"`
	Mode             HistoryReclaimMode `json:"mode,omitempty"`
	ConfirmPermanent bool               `json:"confirm_permanent,omitempty"`
	SelectedItemIDs  []string           `json:"selected_item_ids,omitempty"`
	ExplicitItemIDs  []string           `json:"explicit_item_ids,omitempty"`
}

func (s *Service) serveHistoryReclaimHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/storage/history-reclaim/preview":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var idleDays int
		if r.URL.Query().Has("idle_days") {
			rawDays := strings.TrimSpace(r.URL.Query().Get("idle_days"))
			parsed, err := strconv.Atoi(rawDays)
			if err != nil || !IsValidHistoryReclaimIdleDays(parsed) {
				writeJSONError(w, http.StatusBadRequest, "invalid_idle_days", ErrInvalidIdleDays.Error())
				return
			}
			idleDays = parsed
		} else {
			policy, err := s.HistoryReclaimPolicy()
			if err != nil {
				writeJSONError(w, http.StatusInternalServerError, "history_reclaim_preview_failed", "Failed to read history reclaim policy")
				return
			}
			idleDays = policy.IdleDays
		}
		preview, err := s.PreviewHistoryReclaim(r.Context(), idleDays)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidIdleDays):
				writeJSONError(w, http.StatusBadRequest, "invalid_idle_days", err.Error())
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
				case errors.Is(err, ErrInvalidIdleDays):
					writeJSONError(w, http.StatusBadRequest, "invalid_idle_days", err.Error())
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
		var httpReq httpHistoryReclaimExecuteRequest
		if !decodeStrictJSON(w, r, &httpReq) {
			return
		}
		var idleDays int
		if httpReq.IdleDays != nil {
			idleDays = *httpReq.IdleDays
		} else {
			policy, err := s.HistoryReclaimPolicy()
			if err != nil {
				writeJSONError(w, http.StatusInternalServerError, "history_reclaim_execute_failed", "Failed to read history reclaim policy")
				return
			}
			idleDays = policy.IdleDays
		}
		req := HistoryReclaimExecuteRequest{
			Categories:       httpReq.Categories,
			IdleDays:         idleDays,
			Mode:             httpReq.Mode,
			ConfirmPermanent: httpReq.ConfirmPermanent,
			SelectedItemIDs:  httpReq.SelectedItemIDs,
			ExplicitItemIDs:  httpReq.ExplicitItemIDs,
		}
		res, err := s.ExecuteHistoryReclaim(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidCategory):
				writeJSONError(w, http.StatusBadRequest, "invalid_category", err.Error())
			case errors.Is(err, ErrInvalidIdleDays):
				writeJSONError(w, http.StatusBadRequest, "invalid_idle_days", err.Error())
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
