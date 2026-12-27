package localtools

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

const (
	openKitchenMaxBodyBytes       = 32 * 1024
	openKitchenMaxCookieBodyBytes = 96 * 1024
	openKitchenMaxSessionLen      = 160
)

func isValidOpenKitchenSessionID(id string) bool {
	if id == "" || len(id) > openKitchenMaxSessionLen {
		return false
	}
	if strings.Contains(id, "..") {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '.' && c != '_' && c != '-' && c != ':' {
			return false
		}
	}
	return true
}

// OpenKitchenHTTPHandler returns an owner-only HTTP handler mounted under
// `/open-kitchen` on the Local Computer Daemon control socket.
func (m *Manager) OpenKitchenHTTPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if m == nil || m.openKitchen == nil {
			writeOpenKitchenError(w, http.StatusServiceUnavailable, "OPEN_KITCHEN_UNAVAILABLE", "Open Kitchen is unavailable")
			return
		}
		path := strings.TrimPrefix(r.URL.Path, "/open-kitchen")
		path = strings.TrimRight(path, "/")

		switch {
		case path == "" || path == "/state":
			if r.Method != http.MethodGet {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			includeFrame := r.URL.Query().Get("include_frame") != "0"
			var minSeq uint64
			if rawSeq := strings.TrimSpace(r.URL.Query().Get("min_seq")); rawSeq != "" {
				if parsed, err := strconv.ParseUint(rawSeq, 10, 64); err == nil {
					minSeq = parsed
				}
			}
			writeOpenKitchenOK(w, m.openKitchen.Snapshot(includeFrame, minSeq))
			return

		case path == "/events":
			if r.Method != http.MethodGet {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			m.serveOpenKitchenSSE(w, r)
			return

		case path == "/environments":
			m.handleOpenKitchenEnvironmentsCollection(w, r)
			return

		case strings.HasPrefix(path, "/environments/"):
			m.handleOpenKitchenEnvironmentItem(w, r, strings.TrimPrefix(path, "/environments/"))
			return

		case path == "/profiles/sites":
			if r.Method != http.MethodGet {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			envID := strings.TrimSpace(r.URL.Query().Get("env_id"))
			if envID != "" {
				snap, err := m.ListOpenKitchenProfileSitesForEnv(r.Context(), envID)
				if err != nil {
					writeOpenKitchenCodedError(w, http.StatusNotFound, "BROWSER_ENV_NOT_FOUND", err)
					return
				}
				writeOpenKitchenOK(w, snap)
				return
			}
			writeOpenKitchenOK(w, m.ListOpenKitchenProfileSites(r.Context()))
			return

		case path == "/profiles/sites/clear":
			if r.Method != http.MethodPost {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			var req struct {
				EnvID    string `json:"env_id,omitempty"`
				Domain   string `json:"domain,omitempty"`
				ClearAll bool   `json:"clear_all,omitempty"`
			}
			if !decodeOpenKitchenBody(w, r, &req) {
				return
			}
			envID := strings.TrimSpace(req.EnvID)
			if req.ClearAll {
				if envID != "" {
					if err := m.ClearAllOpenKitchenBrowserSessionsForEnv(r.Context(), envID); err != nil {
						writeOpenKitchenCodedError(w, http.StatusBadRequest, "CLEAR_SESSIONS_FAILED", err)
						return
					}
					snap, _ := m.ListOpenKitchenProfileSitesForEnv(r.Context(), envID)
					writeOpenKitchenOK(w, snap)
					return
				}
				if err := m.ClearAllOpenKitchenBrowserSessions(r.Context()); err != nil {
					writeOpenKitchenError(w, http.StatusInternalServerError, "CLEAR_SESSIONS_FAILED", err.Error())
					return
				}
				writeOpenKitchenOK(w, m.ListOpenKitchenProfileSites(r.Context()))
				return
			}
			if strings.TrimSpace(req.Domain) == "" {
				writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "domain or clear_all is required")
				return
			}
			if envID != "" {
				if err := m.ClearOpenKitchenSiteSessionForEnv(r.Context(), envID, req.Domain); err != nil {
					writeOpenKitchenCodedError(w, http.StatusBadRequest, "CLEAR_SITE_FAILED", err)
					return
				}
				snap, _ := m.ListOpenKitchenProfileSitesForEnv(r.Context(), envID)
				writeOpenKitchenOK(w, snap)
				return
			}
			if err := m.ClearOpenKitchenSiteSession(r.Context(), req.Domain); err != nil {
				writeOpenKitchenError(w, http.StatusBadRequest, "CLEAR_SITE_FAILED", err.Error())
				return
			}
			writeOpenKitchenOK(w, m.ListOpenKitchenProfileSites(r.Context()))
			return

		case path == "/watch-pip/policy":
			if m.cuaPip == nil {
				writeOpenKitchenError(w, http.StatusServiceUnavailable, "WATCH_PIP_UNAVAILABLE", "Watch PiP policy controller is unavailable")
				return
			}
			switch r.Method {
			case http.MethodGet:
				writeOpenKitchenOK(w, map[string]any{
					"policy":         m.cuaPip.EffectivePolicy(),
					"native_cua_pip": m.cuaPip.NativeState(),
				})
			case http.MethodPut, http.MethodPost:
				var patch WatchPipPolicyPatch
				if !decodeOpenKitchenRequiredObjectBody(w, r, &patch) {
					return
				}
				effective := m.cuaPip.ApplyPolicyPatch(patch)
				writeOpenKitchenOK(w, map[string]any{
					"policy":         effective,
					"native_cua_pip": m.cuaPip.NativeState(),
				})
			default:
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			}
			return

		case path == "/human-takeover/state":
			if r.Method != http.MethodGet {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			if m.humanTakeover == nil {
				writeOpenKitchenError(w, http.StatusServiceUnavailable, "HUMAN_TAKEOVER_UNAVAILABLE", "Human takeover controller is unavailable")
				return
			}
			writeOpenKitchenOK(w, map[string]any{
				"state": m.humanTakeover.Snapshot(),
				"prefs": m.humanTakeover.Prefs(),
			})
			return

		case path == "/human-takeover/prefs":
			if r.Method != http.MethodPut && r.Method != http.MethodPost {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			if m.humanTakeover == nil {
				writeOpenKitchenError(w, http.StatusServiceUnavailable, "HUMAN_TAKEOVER_UNAVAILABLE", "Human takeover controller is unavailable")
				return
			}
			var patch uiruntime.HumanTakeoverPrefsPatch
			if !decodeOpenKitchenRequiredObjectBody(w, r, &patch) {
				return
			}
			if patch.Enabled == nil && patch.ResumeDelaySeconds == nil {
				writeOpenKitchenError(w, http.StatusBadRequest, "INVALID_PREFS", "At least one preference field must be provided")
				return
			}
			if _, err := m.humanTakeover.UpdatePrefs(patch); err != nil {
				writeOpenKitchenError(w, http.StatusBadRequest, "INVALID_PREFS", err.Error())
				return
			}
			writeOpenKitchenOK(w, m.openKitchen.Snapshot(false, 0))
			return

		case path == "/human-takeover/control":
			if r.Method != http.MethodPost {
				writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
				return
			}
			m.handleHumanTakeoverControlRequest(w, r, "")
			return

		case path == "/human-takeover/hints" || strings.HasPrefix(path, "/human-takeover/hints/") || path == "/human-takeover/privacy-exclusions":
			m.handleHumanTakeoverHintsRequest(w, r, path)
			return

		case strings.HasPrefix(path, "/sessions/"):
			m.handleOpenKitchenSessionAction(w, r, strings.TrimPrefix(path, "/sessions/"))
			return
		}

		writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown Open Kitchen route")
	})
}

func (m *Manager) handleHumanTakeoverControlRequest(w http.ResponseWriter, r *http.Request, forcedAction string) {
	if m.humanTakeover == nil {
		writeOpenKitchenError(w, http.StatusServiceUnavailable, "HUMAN_TAKEOVER_UNAVAILABLE", "Human takeover controller is unavailable")
		return
	}
	var req struct {
		Action            string `json:"action"`
		PauseID           string `json:"pause_id,omitempty"`
		RoomID            string `json:"room_id,omitempty"`
		SessionID         string `json:"session_id,omitempty"`
		Scope             string `json:"scope,omitempty"`
		Reason            string `json:"reason,omitempty"`
		FaultStopToken    string `json:"fault_stop_token,omitempty"`
		MonitorGeneration uint64 `json:"monitor_generation,omitempty"`
	}
	if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
		return
	}
	action := strings.TrimSpace(req.Action)
	if forcedAction != "" {
		action = forcedAction
	}
	scope := strings.TrimSpace(req.Scope)
	if scope != "room" && scope != "device" {
		writeOpenKitchenError(w, http.StatusBadRequest, "INVALID_SCOPE", "Control scope must be 'room' or 'device'")
		return
	}
	target := uiruntime.HumanTakeoverControlTarget{
		PauseID:           strings.TrimSpace(req.PauseID),
		RoomID:            strings.TrimSpace(req.RoomID),
		SessionID:         strings.TrimSpace(req.SessionID),
		Scope:             scope,
		FaultStopReason:   strings.TrimSpace(req.Reason),
		FaultStopToken:    strings.TrimSpace(req.FaultStopToken),
		MonitorGeneration: req.MonitorGeneration,
	}
	var ctrlErr error
	switch action {
	case "resume_now":
		_, ctrlErr = m.humanTakeover.ResumeNowWithStrictTarget(target)
	case "keep_control":
		_, ctrlErr = m.humanTakeover.KeepControlWithStrictTarget(target)
	case "stop_control":
		_, ctrlErr = m.humanTakeover.StopControlWithStrictTarget(target)
	default:
		writeOpenKitchenError(w, http.StatusBadRequest, "INVALID_ACTION", "Unsupported human takeover action")
		return
	}
	if ctrlErr != nil {
		code := uiruntime.ErrorCode(ctrlErr)
		if code == "" {
			code = "CONTROL_REJECTED"
		}
		status := http.StatusConflict
		if errors.Is(ctrlErr, uiruntime.ErrInvalidControlTarget) {
			status = http.StatusBadRequest
		}
		writeOpenKitchenErrorWithData(w, status, code, ctrlErr.Error(), m.openKitchen.Snapshot(false, 0))
		return
	}
	writeOpenKitchenOK(w, m.openKitchen.Snapshot(false, 0))
}

func (m *Manager) handleOpenKitchenSessionAction(w http.ResponseWriter, r *http.Request, rest string) {
	if r.Method != http.MethodPost {
		writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
		return
	}
	rawID, action, ok := strings.Cut(rest, "/")
	if !ok || rawID == "" || action == "" {
		writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown Open Kitchen session route")
		return
	}
	// r.URL.Path is already unescaped by net/http; do not call url.PathUnescape
	// a second time (which would turn %2500 into a NUL byte).
	sessionID := rawID
	if !isValidOpenKitchenSessionID(sessionID) {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Invalid session ID")
		return
	}
	if sessionID == "cua:human-takeover" && m.humanTakeover != nil {
		switch action {
		case "takeover/resume":
			m.handleHumanTakeoverControlRequest(w, r, "resume_now")
			return
		case "takeover/start":
			m.handleHumanTakeoverControlRequest(w, r, "keep_control")
			return
		case "stop":
			m.handleHumanTakeoverControlRequest(w, r, "stop_control")
			return
		}
	}

	switch action {
	case "watch":
		var req struct {
			Watching bool `json:"watching"`
		}
		if !decodeOpenKitchenBody(w, r, &req) {
			return
		}
		snap, callErr := m.openKitchen.SetWatching(sessionID, req.Watching)
		if callErr != nil {
			writeOpenKitchenError(w, http.StatusBadRequest, "WATCH_FAILED", callErr.Error())
			return
		}
		writeOpenKitchenOK(w, snap)
	case "takeover/start":
		snap, callErr := m.openKitchen.StartTakeover(r.Context(), sessionID)
		if callErr != nil {
			writeOpenKitchenError(w, http.StatusConflict, "TAKEOVER_START_FAILED", callErr.Error())
			return
		}
		writeOpenKitchenOK(w, snap)
	case "takeover/resume":
		snap, callErr := m.openKitchen.ResumeTakeover(r.Context(), sessionID)
		if callErr != nil {
			writeOpenKitchenError(w, http.StatusConflict, "TAKEOVER_RESUME_FAILED", callErr.Error())
			return
		}
		writeOpenKitchenOK(w, snap)
	case "takeover/input":
		var input OpenKitchenTakeoverInput
		if !decodeOpenKitchenBody(w, r, &input) {
			return
		}
		snap, callErr := m.openKitchen.SendTakeoverInput(r.Context(), sessionID, input)
		if callErr != nil {
			writeOpenKitchenError(w, http.StatusBadRequest, "TAKEOVER_INPUT_FAILED", callErr.Error())
			return
		}
		writeOpenKitchenOK(w, snap)
	case "stop":
		snap, callErr := m.openKitchen.StopSession(r.Context(), sessionID)
		if callErr != nil {
			writeOpenKitchenError(w, http.StatusInternalServerError, "STOP_FAILED", callErr.Error())
			return
		}
		writeOpenKitchenOK(w, snap)
	default:
		writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown Open Kitchen action")
	}
}

func (m *Manager) serveOpenKitchenSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeOpenKitchenError(w, http.StatusInternalServerError, "streaming_unsupported", "Streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	ch, unsub := m.openKitchen.Subscribe()
	defer unsub()

	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case snap, open := <-ch:
			if !open {
				return
			}
			encoded, err := json.Marshal(snap)
			if err != nil {
				continue
			}
			if _, err := io.WriteString(w, "event: snapshot\ndata: "+string(encoded)+"\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case <-keepalive.C:
			if _, err := io.WriteString(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func decodeOpenKitchenRequiredObjectBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	raw, err := io.ReadAll(io.LimitReader(r.Body, openKitchenMaxBodyBytes+1))
	if err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Invalid request body")
		return false
	}
	if len(raw) > openKitchenMaxBodyBytes {
		writeOpenKitchenError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Request body too large")
		return false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "JSON object body is required")
		return false
	}
	dec := json.NewDecoder(strings.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Malformed JSON request")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Unexpected trailing JSON")
		return false
	}
	return true
}

func decodeOpenKitchenBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	raw, err := io.ReadAll(io.LimitReader(r.Body, openKitchenMaxBodyBytes+1))
	if err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Invalid request body")
		return false
	}
	if len(raw) > openKitchenMaxBodyBytes {
		writeOpenKitchenError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Request body too large")
		return false
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return true
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Malformed JSON request")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Unexpected trailing JSON")
		return false
	}
	return true
}

func writeOpenKitchenOK(w http.ResponseWriter, data any) {
	encoded, err := json.Marshal(map[string]any{"version": 1, "ok": true, "data": data})
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(encoded)
}

func writeOpenKitchenError(w http.ResponseWriter, status int, code, message string) {
	writeOpenKitchenErrorWithData(w, status, code, message, nil)
}

func writeOpenKitchenErrorWithData(w http.ResponseWriter, status int, code, message string, data any) {
	payload := map[string]any{
		"version": 1,
		"ok":      false,
		"error":   map[string]any{"code": code, "message": message},
	}
	if data != nil {
		payload["data"] = data
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(encoded)
}

func writeOpenKitchenCodedError(w http.ResponseWriter, defaultStatus int, defaultCode string, err error) {
	code := defaultCode
	msg := err.Error()
	if c, rest, ok := strings.Cut(msg, ": "); ok && c != "" && strings.ToUpper(c) == c {
		code = c
		msg = rest
	}
	status := defaultStatus
	switch code {
	case "BROWSER_ENV_NOT_FOUND":
		status = http.StatusNotFound
	case "ENV_NAME_EXISTS", "ENV_LIMIT_REACHED", "DEFAULT_ENV_PROTECTED", "ENV_STOP_FAILED":
		status = http.StatusConflict
	case "INVALID_ENV_ID", "INVALID_ENV_NAME", "INVALID_ENV_COLOR", "RESERVED_ENV_NAME", "INVALID_DOMAIN", "COOKIE_DOMAIN_MISMATCH", "EMPTY_COOKIE_TEXT", "INVALID_COOKIE_FORMAT", "NO_COOKIES_FOUND", "NO_VALID_COOKIES", "TOO_MANY_COOKIES":
		status = http.StatusBadRequest
	case "PAYLOAD_TOO_LARGE":
		status = http.StatusRequestEntityTooLarge
	}
	writeOpenKitchenError(w, status, code, msg)
}

func decodeOpenKitchenBoundedBody(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Invalid request body")
		return false
	}
	if int64(len(raw)) > limit {
		writeOpenKitchenError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "Request body too large")
		return false
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || !strings.HasPrefix(trimmed, "{") {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "JSON object body is required")
		return false
	}
	dec := json.NewDecoder(strings.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Malformed JSON request")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		writeOpenKitchenError(w, http.StatusBadRequest, "bad_request", "Unexpected trailing JSON")
		return false
	}
	return true
}

func (m *Manager) handleOpenKitchenEnvironmentsCollection(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeOpenKitchenOK(w, m.ListBrowserEnvironments())
	case http.MethodPost:
		var req struct {
			Name  string `json:"name"`
			Color string `json:"color"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		created, snap, err := m.CreateBrowserEnvironment(req.Name, req.Color)
		if err != nil {
			writeOpenKitchenCodedError(w, http.StatusBadRequest, "CREATE_ENV_FAILED", err)
			return
		}
		writeOpenKitchenOK(w, map[string]any{
			"environment":    created,
			"default_env_id": snap.DefaultEnvID,
			"environments":   snap.Environments,
		})
	default:
		writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
	}
}

func (m *Manager) handleOpenKitchenEnvironmentItem(w http.ResponseWriter, r *http.Request, rest string) {
	envID, sub, hasSub := strings.Cut(rest, "/")
	if envID == "" {
		writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown browser environment route")
		return
	}
	if hasSub {
		if r.Method != http.MethodPost {
			writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
			return
		}
		if sub == "delete" {
			snap, err := m.DeleteBrowserEnvironment(r.Context(), envID)
			if err != nil {
				writeOpenKitchenCodedError(w, http.StatusBadRequest, "DELETE_ENV_FAILED", err)
				return
			}
			writeOpenKitchenOK(w, snap)
			return
		}
		var req struct {
			Domain  string `json:"domain"`
			RawText string `json:"raw_text"`
		}
		if !decodeOpenKitchenBoundedBody(w, r, openKitchenMaxCookieBodyBytes, &req) {
			return
		}
		switch sub {
		case "cookies/preview":
			preview, err := m.PreviewImportBrowserEnvCookies(envID, req.Domain, req.RawText)
			if err != nil && preview.EnvID == "" {
				writeOpenKitchenCodedError(w, http.StatusBadRequest, "COOKIE_PREVIEW_FAILED", err)
				return
			}
			writeOpenKitchenOK(w, preview)
		case "cookies/import":
			result, err := m.ImportBrowserEnvCookies(r.Context(), envID, req.Domain, req.RawText)
			if err != nil {
				writeOpenKitchenCodedError(w, http.StatusBadRequest, "COOKIE_IMPORT_FAILED", err)
				return
			}
			writeOpenKitchenOK(w, result)
		default:
			writeOpenKitchenError(w, http.StatusNotFound, "not_found", "Unknown browser environment route")
		}
		return
	}

	switch r.Method {
	case http.MethodPatch, http.MethodPut:
		var req struct {
			Name  string `json:"name"`
			Color string `json:"color"`
		}
		if !decodeOpenKitchenRequiredObjectBody(w, r, &req) {
			return
		}
		updated, snap, err := m.UpdateBrowserEnvironment(envID, req.Name, req.Color)
		if err != nil {
			writeOpenKitchenCodedError(w, http.StatusBadRequest, "UPDATE_ENV_FAILED", err)
			return
		}
		writeOpenKitchenOK(w, map[string]any{
			"environment":    updated,
			"default_env_id": snap.DefaultEnvID,
			"environments":   snap.Environments,
		})
	case http.MethodDelete:
		snap, err := m.DeleteBrowserEnvironment(r.Context(), envID)
		if err != nil {
			writeOpenKitchenCodedError(w, http.StatusBadRequest, "DELETE_ENV_FAILED", err)
			return
		}
		writeOpenKitchenOK(w, snap)
	default:
		writeOpenKitchenError(w, http.StatusMethodNotAllowed, "method_not_allowed", "Method not allowed")
	}
}
