package credentialvault

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

const maxControlBodyBytes = 128 * 1024

// HTTPHandler returns an http.Handler mounted exclusively on the owner-only
// local Daemon control socket under /credential-vault/. It is never mounted on
// any TCP listener, TeamHub endpoint, or Mobile Companion gateway.
func (s *Service) HTTPHandler() http.Handler {
	return http.HandlerFunc(s.serveHTTP)
}

func (s *Service) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Origin") != "" {
		writeJSONError(w, http.StatusForbidden, "FORBIDDEN_ORIGIN", "Cross-origin access to local credential vault is forbidden")
		return
	}
	switch r.URL.Path {
	case "/credential-vault/status":
		if r.Method != http.MethodGet {
			writeMethodNotAllowed(w)
			return
		}
		writeJSON(w, http.StatusOK, s.Status())

	case "/credential-vault/unlock":
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req struct {
			MasterKeyBase64 string         `json:"master_key_base64"`
			Backend         StorageBackend `json:"backend"`
		}
		if !decodeBody(w, r, &req) {
			return
		}
		keyBytes, err := base64.StdEncoding.DecodeString(strings.TrimSpace(req.MasterKeyBase64))
		req.MasterKeyBase64 = ""
		if err != nil {
			ZeroBytes(keyBytes)
			writeJSONError(w, http.StatusBadRequest, "INVALID_MASTER_KEY", "Master key must be valid base64")
			return
		}
		defer ZeroBytes(keyBytes)
		if err := s.UnlockWithMasterKey(keyBytes, req.Backend); err != nil {
			writeVaultErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, s.Status())

	case "/credential-vault/entries":
		switch r.Method {
		case http.MethodGet:
			q := r.URL.Query()
			items, err := s.ListMetadata(ListFilter{
				Domain:                  strings.TrimSpace(q.Get("domain")),
				Kind:                    EntryKind(strings.TrimSpace(q.Get("kind"))),
				Tag:                     strings.TrimSpace(q.Get("tag")),
				IncludeReadableContacts: false,
			})
			if err != nil {
				writeVaultErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"items": items})

		case http.MethodPost:
			var req SaveEntryRequest
			if !decodeBody(w, r, &req) {
				return
			}
			meta, err := s.SaveEntry(req)
			req.Password = ""
			req.TOTPInput = ""
			if err != nil {
				writeVaultErr(w, err)
				return
			}
			writeJSON(w, http.StatusOK, meta)

		default:
			writeMethodNotAllowed(w)
		}

	case "/credential-vault/entries/reveal":
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req struct {
			VaultRef string `json:"vault_ref"`
		}
		if !decodeBody(w, r, &req) {
			return
		}
		revealed, err := s.RevealEntry(req.VaultRef)
		if err != nil {
			writeVaultErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, revealed)

	case "/credential-vault/entries/delete":
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req struct {
			VaultRef string `json:"vault_ref"`
		}
		if !decodeBody(w, r, &req) {
			return
		}
		if err := s.DeleteEntry(req.VaultRef); err != nil {
			writeVaultErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})

	case "/credential-vault/clear":
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		removed, err := s.ClearAll()
		if err != nil {
			writeVaultErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed_count": removed})

	case "/credential-vault/secure-fill":
		if r.Method != http.MethodPost {
			writeMethodNotAllowed(w)
			return
		}
		var req SecureFormFillRequest
		if !decodeBody(w, r, &req) {
			return
		}
		res, err := s.ExecuteSecureFormFill(req)
		for i := range req.Fields {
			req.Fields[i].Value = ""
		}
		if err != nil {
			writeVaultErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, res)

	default:
		writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "Unknown credential vault route")
	}
}

func decodeBody(w http.ResponseWriter, r *http.Request, dst any) bool {
	if r.Body == nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Request body is required")
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxControlBodyBytes+1))
	defer ZeroBytes(raw)
	if err != nil || len(raw) > maxControlBodyBytes {
		writeJSONError(w, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Credential vault request exceeds limit")
		return false
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "Invalid JSON payload")
		return false
	}
	return true
}

func writeVaultErr(w http.ResponseWriter, err error) {
	var vaultErr *VaultError
	if errors.As(err, &vaultErr) {
		writeJSONError(w, vaultErr.HTTPStatus, vaultErr.Code, vaultErr.Message)
		return
	}
	writeJSONError(w, http.StatusInternalServerError, "VAULT_ERROR", "Local credential vault operation failed")
}

func writeMethodNotAllowed(w http.ResponseWriter) {
	writeJSONError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "HTTP method not allowed")
}

func writeJSONError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]string{
			"code":    code,
			"message": message,
		},
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
