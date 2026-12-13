package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	lvdaemon "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localvault"
)

type localVaultService = lvdaemon.Service

func classifyLocalVaultError(err error) (string, string, bool) {
	var vaultErr *lvdaemon.VaultError
	if errors.As(err, &vaultErr) {
		return vaultErr.Code, vaultErr.Message, true
	}
	return "", "", false
}

// SetLocalVaults attaches the host-side Obsidian / Markdown local vault service
// to the LocalAiController so TeamHub / Web UI can inspect status, run live
// test searches, trigger reindex, and update controlled-write access policies.
func (c *LocalAiController) SetLocalVaults(svc *localVaultService) {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.ensureP2Locked().localVaults = svc
	c.mu.Unlock()
}

func (c *LocalAiController) executeLocalVaultAction(ctx context.Context, action string, rawPayload json.RawMessage) (map[string]any, error) {
	c.mu.RLock()
	var svc *localVaultService
	if c.p2 != nil {
		svc = c.p2.localVaults
	}
	c.mu.RUnlock()
	if svc == nil {
		return nil, &lvdaemon.VaultError{
			Code:       "LOCAL_VAULTS_UNAVAILABLE",
			Message:    "Local vault service is not enabled on this Computer.",
			HTTPStatus: http.StatusServiceUnavailable,
		}
	}

	switch action {
	case "local_vault_list":
		// Remote / Web status payloads omit host absolute paths by default for privacy.
		items := svc.List(ctx, false)
		return map[string]any{"items": items}, nil

	case "local_vault_status":
		var req struct {
			VaultID string `json:"vault_id"`
			Vault   string `json:"vault"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid local_vault_status payload")
			}
		}
		selector := strings.TrimSpace(req.VaultID)
		if selector == "" {
			selector = strings.TrimSpace(req.Vault)
		}
		if selector == "" {
			return map[string]any{"items": svc.List(ctx, false)}, nil
		}
		st, err := svc.Status(ctx, selector, false)
		if err != nil {
			return nil, err
		}
		return vaultStructToMap(st)

	case "local_vault_reindex":
		var req struct {
			VaultID string `json:"vault_id"`
			Vault   string `json:"vault"`
			Full    bool   `json:"full"`
		}
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid local_vault_reindex payload")
			}
		}
		selector := strings.TrimSpace(req.VaultID)
		if selector == "" {
			selector = strings.TrimSpace(req.Vault)
		}
		results, err := svc.Reindex(ctx, selector, req.Full)
		if err != nil {
			return nil, err
		}
		return map[string]any{"results": results}, nil

	case "local_vault_search":
		var req lvdaemon.SearchRequest
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, errors.New("invalid local_vault_search payload")
			}
		}
		res, err := svc.Search(ctx, req, nil)
		if err != nil {
			return nil, err
		}
		return vaultStructToMap(res)

	case "local_vault_update_access":
		var req lvdaemon.AccessUpdateRequest
		if err := json.Unmarshal(rawPayload, &req); err != nil {
			return nil, errors.New("invalid local_vault_update_access payload")
		}
		st, err := svc.UpdateAccess(ctx, req)
		if err != nil {
			return nil, err
		}
		lvdaemon.SanitizePublicStatus(&st)
		return vaultStructToMap(st)

	default:
		return nil, errors.New("unsupported local_vault action")
	}
}

func vaultStructToMap(v any) (map[string]any, error) {
	encoded, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(encoded, &out); err != nil {
		return nil, err
	}
	return out, nil
}
