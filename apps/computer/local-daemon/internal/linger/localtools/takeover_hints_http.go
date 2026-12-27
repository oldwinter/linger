package localtools

import (
	"errors"
	"net/http"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func safeTakeoverHTTPErrorMessage(err error, fallback string) string {
	switch {
	case errors.Is(err, uiruntime.ErrCapsuleNotFound),
		errors.Is(err, uiruntime.ErrCapsuleSensitiveSkipped),
		errors.Is(err, uiruntime.ErrCapsuleWorkspaceUnavailable),
		errors.Is(err, uiruntime.ErrCUAHintSensitive),
		errors.Is(err, uiruntime.ErrCUAHintInvalid),
		errors.Is(err, uiruntime.ErrCUAHintUnsafePath):
		return err.Error()
	default:
		return fallback
	}
}

func (m *Manager) handleHumanTakeoverHintsRequest(w http.ResponseWriter, r *http.Request, subpath string) {
	if m == nil || m.humanTakeover == nil {
		writeOpenKitchenError(w, http.StatusServiceUnavailable, "HUMAN_TAKEOVER_UNAVAILABLE", "Human takeover controller is unavailable")
		return
	}
	switch subpath {
	case "/human-takeover/hints":
		if r.Method != http.MethodGet {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		if strings.TrimSpace(r.URL.Query().Get("workspace_dir")) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		agentID := strings.TrimSpace(r.URL.Query().Get("agent_id"))
		roomID := strings.TrimSpace(r.URL.Query().Get("room_id"))
		var (
			hints []uiruntime.CUAHintEntry
			err   error
		)
		if agentID == "" && roomID == "" {
			hints, err = m.listAggregatedTakeoverHints()
		} else {
			resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
				AgentID: agentID,
				RoomID:  roomID,
			})
			hints, err = uiruntime.NewCUAHintsStore(resolved).List()
		}
		if err != nil {
			code := uiruntime.ErrorCode(err)
			if code == "" {
				code = "HINTS_LIST_FAILED"
			}
			writeOpenKitchenError(w, http.StatusBadRequest, code, safeTakeoverHTTPErrorMessage(err, "Failed to read CUA hints"))
			return
		}
		if hints == nil {
			hints = []uiruntime.CUAHintEntry{}
		}
		writeOpenKitchenOK(w, map[string]any{
			"hints":     hints,
			"max_hints": uiruntime.MaxCUAHintsPerWorkspace,
		})
		return

	case "/human-takeover/hints/remember":
		if r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			CapsuleID    string `json:"capsule_id"`
			RoomID       string `json:"room_id,omitempty"`
			WorkspaceDir string `json:"workspace_dir,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		if strings.TrimSpace(req.WorkspaceDir) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		saved, _, err := m.humanTakeover.RememberTakeoverCapsule(req.CapsuleID, req.RoomID, "")
		if err != nil {
			code := uiruntime.ErrorCode(err)
			if code == "" {
				code = "HINT_REMEMBER_FAILED"
			}
			status := http.StatusBadRequest
			switch {
			case errors.Is(err, uiruntime.ErrCapsuleNotFound):
				status = http.StatusNotFound
			case errors.Is(err, uiruntime.ErrCapsuleSensitiveSkipped), errors.Is(err, uiruntime.ErrCUAHintSensitive):
				status = http.StatusForbidden
			}
			writeOpenKitchenErrorWithData(w, status, code, safeTakeoverHTTPErrorMessage(err, "Failed to save takeover hint"), m.openKitchen.Snapshot(false, 0))
			return
		}
		writeOpenKitchenOK(w, map[string]any{
			"hint":     saved,
			"snapshot": m.openKitchen.Snapshot(false, 0),
		})
		return

	case "/human-takeover/hints/dismiss":
		if r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			CapsuleID string `json:"capsule_id,omitempty"`
			RoomID    string `json:"room_id,omitempty"`
		}
		if !decodeOpenKitchenBody(w, r, &req) {
			return
		}
		cleared, _ := m.humanTakeover.DismissTakeoverCapsule(req.CapsuleID, req.RoomID)
		writeOpenKitchenOK(w, map[string]any{
			"dismissed": cleared,
			"snapshot":  m.openKitchen.Snapshot(false, 0),
		})
		return

	case "/human-takeover/hints/delete":
		if r.Method != http.MethodPost && r.Method != http.MethodDelete {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			HintID       string `json:"hint_id,omitempty"`
			ClearAll     bool   `json:"clear_all,omitempty"`
			AgentID      string `json:"agent_id,omitempty"`
			RoomID       string `json:"room_id,omitempty"`
			WorkspaceDir string `json:"workspace_dir,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		if strings.TrimSpace(req.WorkspaceDir) != "" {
			writeOpenKitchenError(w, http.StatusBadRequest, "UNSAFE_HINT_PATH", "Custom workspace_dir overrides are not permitted")
			return
		}
		agentID := strings.TrimSpace(req.AgentID)
		roomID := strings.TrimSpace(req.RoomID)
		var (
			removed bool
			hints   []uiruntime.CUAHintEntry
		)
		if agentID == "" && roomID == "" {
			if !req.ClearAll && strings.TrimSpace(req.HintID) == "" {
				writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "hint_id or clear_all is required")
				return
			}
			var failed bool
			for _, dir := range m.collectAllTakeoverHintsWorkspaceDirs() {
				store := uiruntime.NewCUAHintsStore(dir)
				var ok bool
				var err error
				if req.ClearAll {
					err = store.ClearAll()
					ok = err == nil
				} else {
					ok, err = store.Delete(req.HintID)
				}
				removed = removed || ok
				failed = failed || err != nil
			}
			if failed && (req.ClearAll || !removed) {
				writeOpenKitchenError(w, http.StatusInternalServerError, "HINTS_DELETE_FAILED", "Failed to update all CUA hints")
				return
			}
			hints, _ = m.listAggregatedTakeoverHints()
		} else {
			resolved := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
				AgentID: agentID,
				RoomID:  roomID,
			})
			store := uiruntime.NewCUAHintsStore(resolved)
			if req.ClearAll {
				if err := store.ClearAll(); err != nil {
					writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_CLEAR_FAILED", safeTakeoverHTTPErrorMessage(err, "Failed to clear CUA hints"))
					return
				}
				removed = true
			} else {
				if strings.TrimSpace(req.HintID) == "" {
					writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "hint_id or clear_all is required")
					return
				}
				var err error
				removed, err = store.Delete(req.HintID)
				if err != nil {
					writeOpenKitchenError(w, http.StatusBadRequest, "HINTS_DELETE_FAILED", safeTakeoverHTTPErrorMessage(err, "Failed to delete CUA hint"))
					return
				}
			}
			hints, _ = store.List()
		}
		if hints == nil {
			hints = []uiruntime.CUAHintEntry{}
		}
		writeOpenKitchenOK(w, map[string]any{
			"removed": removed,
			"hints":   hints,
		})
		return

	case "/human-takeover/privacy-exclusions":
		if r.Method != http.MethodPut && r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		var req struct {
			Exclusions []uiruntime.PrivacyExclusionRule `json:"exclusions"`
			FailClosed bool                             `json:"fail_closed,omitempty"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		m.humanTakeover.SetPrivacyExclusionsWithFailClosed(req.Exclusions, req.FailClosed)
		writeOpenKitchenOK(w, map[string]any{
			"count":       len(m.humanTakeover.EffectivePrivacyExclusions()),
			"fail_closed": req.FailClosed,
		})
		return
	}

	writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown human takeover hints route")
}
