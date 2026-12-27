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
const dropInboxRoute = "/v1/storage/assistant-workspaces/drop-inbox"

func storageRequestLimit(r *http.Request) int64 {
	if r.Method == http.MethodPut && r.URL.Path == dropInboxRoute {
		// A single ASCII byte can occupy six JSON bytes (for example, \u0026).
		// The decoded document is independently capped at 128 KiB.
		return maxStorageRequestBodyBytes + 6*maxDropRulesFileBytes
	}
	return maxStorageRequestBodyBytes
}

// HTTPHandler exposes the owner-only /v1/storage/* control endpoints.
func (s *Service) HTTPHandler() http.Handler {
	return http.HandlerFunc(s.serveHTTP)
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.ContentLength > storageRequestLimit(r) {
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
	case "/v1/storage/assistant-workspaces":
		if r.Method != http.MethodGet {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		if !s.verifyRequestInstanceID(w, r) {
			return
		}
		summary, err := s.AssistantWorkspacesSummary(r.Context())
		if err != nil {
			switch {
			case errors.Is(err, ErrFolderAllocationExhausted):
				writeJSONError(w, http.StatusConflict, "folder_allocation_exhausted", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "assistant_workspaces_summary_failed", "Failed to collect assistant workspaces summary")
			}
			return
		}
		writeJSON(w, http.StatusOK, summary)
	case "/v1/storage/assistant-workspaces/config":
		if r.Method != http.MethodPut {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		if !s.verifyRequestInstanceID(w, r) {
			return
		}
		var req AssistantWorkspaceConfigUpdateRequest
		if !decodeStrictJSON(w, r, &req) {
			return
		}
		summary, err := s.UpdateAssistantWorkspaceConfig(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidAgentID):
				writeJSONError(w, http.StatusBadRequest, "invalid_agent_id", err.Error())
			case errors.Is(err, ErrUnsafeWorkspacePath):
				writeJSONError(w, http.StatusBadRequest, "unsafe_workspace_path", err.Error())
			case errors.Is(err, ErrConfigConflict):
				writeJSONError(w, http.StatusConflict, "CONFIG_CONFLICT", "Assistant workspace configuration changed concurrently; refresh and retry")
			case errors.Is(err, ErrFolderAllocationExhausted):
				writeJSONError(w, http.StatusConflict, "folder_allocation_exhausted", err.Error())
			case errors.Is(err, ErrInvalidRequest):
				writeJSONError(w, http.StatusBadRequest, "invalid_request", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "assistant_workspaces_config_failed", err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, summary)
	case "/v1/storage/assistant-workspaces/migrate":
		if r.Method != http.MethodPost {
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		if !s.verifyRequestInstanceID(w, r) {
			return
		}
		var req AssistantWorkspaceMigrateRequest
		if !decodeStrictJSON(w, r, &req) {
			return
		}
		res, err := s.MigrateAssistantLegacyOutputs(r.Context(), req)
		if err != nil {
			switch {
			case errors.Is(err, ErrInvalidAgentID):
				writeJSONError(w, http.StatusBadRequest, "invalid_agent_id", err.Error())
			case errors.Is(err, ErrUnsafeWorkspacePath):
				writeJSONError(w, http.StatusBadRequest, "unsafe_workspace_path", err.Error())
			case errors.Is(err, ErrAssistantActive):
				writeJSONError(w, http.StatusConflict, "ASSISTANT_ACTIVE", "Assistant currently has an active task; wait until idle before migrating files")
			case errors.Is(err, ErrConfigConflict):
				writeJSONError(w, http.StatusConflict, "CONFIG_CONFLICT", "Assistant folder target changed while confirming migration; refresh and retry")
			case errors.Is(err, ErrFolderAllocationExhausted):
				writeJSONError(w, http.StatusConflict, "folder_allocation_exhausted", err.Error())
			default:
				writeJSONError(w, http.StatusInternalServerError, "assistant_workspaces_migrate_failed", err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, res)
	case dropInboxRoute:
		if !s.verifyRequestInstanceID(w, r) {
			return
		}
		switch r.Method {
		case http.MethodGet:
			agentID := strings.TrimSpace(r.URL.Query().Get("agent_id"))
			status, err := s.AssistantDropInboxStatus(r.Context(), agentID)
			if err != nil {
				writeDropInboxError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, status)
		case http.MethodPut:
			// A present null must not silently fall back to a legacy toggle.
			var req struct {
				DropInboxConfigUpdateRequest
				Markdown json.RawMessage `json:"rules_markdown"`
			}
			if !decodeStrictJSON(w, r, &req) {
				return
			}
			if req.Markdown != nil {
				var text string
				if err := json.Unmarshal(req.Markdown, &text); err != nil {
					writeJSONError(w, http.StatusBadRequest, "invalid_json", "rules_markdown must be a string")
					return
				}
				req.RulesMarkdown = &text
			}
			status, err := s.ConfigureAssistantDropInbox(r.Context(), req.DropInboxConfigUpdateRequest)
			if err != nil {
				writeDropInboxError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, status)
		default:
			writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
		}
	default:
		if strings.HasPrefix(r.URL.Path, "/v1/storage/history-reclaim/") {
			s.serveHistoryReclaimHTTP(w, r)
			return
		}
		writeJSONError(w, http.StatusNotFound, "not_found", "Storage manager route not found")
	}
}

func writeDropInboxError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, errDropRulesTooLarge):
		writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", err.Error())
	case errors.Is(err, errInvalidDropRules):
		writeJSONError(w, http.StatusBadRequest, "invalid_drop_rules", err.Error())
	case errors.Is(err, ErrInvalidAgentID):
		writeJSONError(w, http.StatusBadRequest, "invalid_agent_id", err.Error())
	case errors.Is(err, ErrUnsafeWorkspacePath):
		writeJSONError(w, http.StatusBadRequest, "unsafe_workspace_path", err.Error())
	default:
		writeJSONError(w, http.StatusInternalServerError, "drop_inbox_failed", err.Error())
	}
}

func decodeStrictJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Request body is required")
		return false
	}
	limit := storageRequestLimit(r)
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "Failed to read request body")
		return false
	}
	if int64(len(raw)) > limit {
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

func (s *Service) verifyRequestInstanceID(w http.ResponseWriter, r *http.Request) bool {
	reqInst := strings.TrimSpace(r.Header.Get("X-Linger-Assistant-Instance-ID"))
	if reqInst == "" {
		reqInst = strings.TrimSpace(r.URL.Query().Get("instance_id"))
	}
	svcInst := strings.TrimSpace(s.deps.AssistantWorkspacesInstanceID)
	if (reqInst != "" || svcInst != "") && reqInst != svcInst {
		writeJSONError(w, http.StatusConflict, "INSTANCE_MISMATCH", "Assistant workspace service instance does not match active home instance")
		return false
	}
	return true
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
