// Package localvault provides zero-copy Obsidian Vault and local Markdown
// directory mounting, private SQLite FTS5 indexing (CJK + English), symlink-safe
// file access, control-socket HTTP routes, and scoped MCP tools for Linger.
package localvault

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// HTTPHandler serves owner-only local vault management and search routes over
// the Daemon's private control socket (Unix socket 0600 / Windows owner named pipe).
func (s *Service) HTTPHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		subpath := strings.TrimPrefix(r.URL.Path, "/vaults")
		switch {
		case (subpath == "" || subpath == "/") && r.Method == http.MethodGet:
			items := s.List(ctx, true)
			writeJSON(w, http.StatusOK, map[string]any{"items": items})
			return

		case subpath == "/mount" && r.Method == http.MethodPost:
			var req MountRequest
			if err := decodeJSONBody(r, 64<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			st, err := s.Mount(ctx, req)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusCreated, st)
			return

		case subpath == "/unmount" && r.Method == http.MethodPost:
			var req struct {
				Vault string `json:"vault"`
			}
			if err := decodeJSONBody(r, 16<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			if err := s.Unmount(req.Vault); err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "vault": req.Vault})
			return

		case subpath == "/access" && r.Method == http.MethodPost:
			var req AccessUpdateRequest
			if err := decodeJSONBody(r, 16<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			st, err := s.UpdateAccess(ctx, req)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, st)
			return

		case subpath == "/status" && r.Method == http.MethodGet:
			vault := strings.TrimSpace(r.URL.Query().Get("vault"))
			if vault == "" {
				writeJSON(w, http.StatusOK, map[string]any{"items": s.List(ctx, true)})
				return
			}
			st, err := s.Status(ctx, vault, true)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, st)
			return

		case subpath == "/reindex" && r.Method == http.MethodPost:
			var req struct {
				Vault string `json:"vault"`
				Full  bool   `json:"full"`
			}
			if err := decodeJSONBody(r, 16<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			results, err := s.Reindex(ctx, req.Vault, req.Full)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"results": results})
			return

		case subpath == "/search" && r.Method == http.MethodPost:
			var req SearchRequest
			if err := decodeJSONBody(r, 64<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			res, err := s.Search(ctx, req, nil)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return

		case subpath == "/read" && r.Method == http.MethodPost:
			var req ReadRequest
			if err := decodeJSONBody(r, 32<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			res, err := s.Read(ctx, req, nil)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return

		case subpath == "/backlinks" && r.Method == http.MethodPost:
			var req BacklinksRequest
			if err := decodeJSONBody(r, 32<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			res, err := s.Backlinks(ctx, req, nil)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return

		case subpath == "/outline" && r.Method == http.MethodPost:
			var req OutlineRequest
			if err := decodeJSONBody(r, 16<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			res, err := s.Outline(ctx, req, nil)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return

		case subpath == "/resolve-file" && r.Method == http.MethodPost:
			var req struct {
				Vault        string `json:"vault"`
				RelativePath string `json:"relative_path"`
			}
			if err := decodeJSONBody(r, 16<<10, &req); err != nil {
				writeVaultHTTPError(w, newVaultError(ErrCodeInvalidInput, err.Error(), http.StatusBadRequest))
				return
			}
			res, err := s.ResolveFile(ctx, req.Vault, req.RelativePath)
			if err != nil {
				writeVaultHTTPError(w, err)
				return
			}
			writeJSON(w, http.StatusOK, res)
			return

		default:
			writeVaultHTTPError(w, newVaultError(ErrCodeNotFound, "Unsupported local vault route.", http.StatusNotFound))
		}
	})
}

func decodeJSONBody(r *http.Request, limit int64, dst any) error {
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return errors.New("could not read request body")
	}
	if int64(len(raw)) > limit {
		return errors.New("request body is too large")
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return errors.New("request body must be valid JSON")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeVaultHTTPError(w http.ResponseWriter, err error) {
	var ve *VaultError
	if errors.As(err, &ve) {
		writeJSON(w, ve.HTTPStatus, map[string]any{
			"error": map[string]any{
				"code":    ve.Code,
				"message": ve.Message,
			},
		})
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{
		"error": map[string]any{
			"code":    "INTERNAL_ERROR",
			"message": err.Error(),
		},
	})
}
