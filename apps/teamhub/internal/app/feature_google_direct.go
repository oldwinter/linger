package app

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	directGoogleSecretBoxSalt = "simplexai/direct-google-secret-box/v1"
	directGoogleSecretBoxInfo = "direct-google-oauth-secrets"
)

// registerGoogleDirect builds the local Direct Google OAuth configuration,
// coexistence service, and live Node Services -> Local Daemon RPC bridge
// backed by AES-256-GCM secret sealing.
func (a *App) registerGoogleDirect(cfg config.Config) error {
	box, err := directGoogleSecretBox(cfg)
	if err != nil {
		return err
	}
	svc := directgoogle.New(a.pool, box, a.externalSources, a.logger)
	if strings.TrimSpace(cfg.NodeServicesURL) != "" && strings.TrimSpace(cfg.NodeServicesInternalToken) != "" {
		transport := directgoogle.NewHTTPTransport(cfg.NodeServicesURL, cfg.NodeServicesInternalToken, nil, a.logger)
		resolver := directgoogle.NewPGComputerResolver(a.pool)
		svc.SetRPCBridge(directgoogle.NewRPCBridge(svc, resolver, transport, a.logger))
	}
	a.googleDirect = svc
	if a.agentConnectedApps != nil {
		a.agentConnectedApps.RegisterNativeToolkitSelector(agentconnectedapps.NewDirectGoogleToolkitSelector(svc, a.logger))
	}
	a.googleDirectSyncer = directgoogle.NewReconnectSyncer(a.workerContext, a.SyncGoogleDirectTokenHealth, a.logger)
	return nil
}

func (a *App) googleDirectBridgeConfigured() bool {
	return a != nil && a.googleDirect != nil && a.googleDirect.RPCBridge() != nil
}

// TriggerGoogleDirectReconnectHealthSync schedules an asynchronous,
// best-effort, bounded-timeout token health probe when a Local Computer
// supporting google_direct (>= 0.76.0) connects or reconnects.
func (a *App) TriggerGoogleDirectReconnectHealthSync(tenantID, accountID, computerID, daemonVersion string) bool {
	if a == nil || a.googleDirectSyncer == nil || !a.googleDirectBridgeConfigured() {
		return false
	}
	return a.googleDirectSyncer.Trigger(directgoogle.ReconnectSyncRequest{
		TenantID:      tenantID,
		AccountID:     accountID,
		ComputerID:    computerID,
		DaemonVersion: daemonVersion,
	})
}

// onLocalComputerOnlineGoogleDirect subscribes to Local Computer online
// observations. When a Computer supporting google_direct (>= 0.76.0) comes
// online and its owner has direct_oauth configured, it triggers an asynchronous
// token health probe via SyncGoogleDirectTokenHealth without ever blocking or
// aborting the enclosing runtime state transaction.
func (a *App) onLocalComputerOnlineGoogleDirect(ctx context.Context, tx pgx.Tx, computer agentruntimestate.LocalComputer) error {
	if a == nil || tx == nil || a.googleDirectSyncer == nil || !a.googleDirectBridgeConfigured() {
		return nil
	}
	if computer.Status != "online" || strings.TrimSpace(computer.ComputerID) == "" ||
		strings.TrimSpace(computer.Owner.TenantID) == "" || strings.TrimSpace(computer.Owner.OwnerActorID) == "" {
		return nil
	}
	var accountID, daemonVersion string
	err := tx.QueryRow(ctx, `
		SELECT a.account_id, COALESCE(lc.daemon_version, '')
		FROM public.local_computers lc
		JOIN public.actors a
		  ON a.tenant_id = lc.owner_tenant_id
		 AND a.id = lc.owner_actor_id
		 AND a.kind = 'human'
		JOIN public.google_direct_oauth_configs g
		  ON g.tenant_id = lc.owner_tenant_id
		 AND g.account_id = a.account_id
		 AND g.auth_mode = 'direct_oauth'
		 AND g.client_id <> ''
		WHERE lc.computer_id = $1
		  AND lc.owner_tenant_id = $2
		  AND lc.owner_actor_id = $3
		  AND lc.status = 'online'
		  AND lc.removed_at IS NULL
		LIMIT 1
	`, computer.ComputerID, computer.Owner.TenantID, computer.Owner.OwnerActorID).Scan(&accountID, &daemonVersion)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		if a.logger != nil {
			a.logger.WarnContext(ctx, "direct_google.reconnect_lookup_failed",
				"tenant_id", computer.Owner.TenantID,
				"computer_id", computer.ComputerID,
				"error", err,
			)
		}
		return nil
	}
	a.TriggerGoogleDirectReconnectHealthSync(computer.Owner.TenantID, accountID, computer.ComputerID, daemonVersion)
	return nil
}

// ExecuteGoogleDirectTool runs a Direct Google OAuth tool call through
// TeamHub's 4-tier guardrails first, then forwards approved read/preparatory
// calls to the user's running Local Computer Daemon and syncs observed token
// health back into TeamHub.
func (a *App) ExecuteGoogleDirectTool(ctx context.Context, req directgoogle.ExecuteToolRequest) (directgoogle.ExecuteToolResult, error) {
	if a == nil || a.googleDirect == nil || a.googleDirect.RPCBridge() == nil {
		return directgoogle.ExecuteToolResult{}, directgoogle.ErrBridgeUnavailable
	}
	return a.googleDirect.RPCBridge().ExecuteTool(ctx, req)
}

// ExecuteConfirmedGoogleDirectTool re-verifies the SHA-256 action and draft
// locks for a Sponsor-approved write before dispatching it to the bound Local
// Computer Daemon and syncing observed token health back into TeamHub.
func (a *App) ExecuteConfirmedGoogleDirectTool(ctx context.Context, req directgoogle.ExecuteConfirmedRequest) (directgoogle.ExecuteToolResult, error) {
	if a == nil || a.googleDirect == nil || a.googleDirect.RPCBridge() == nil {
		return directgoogle.ExecuteToolResult{}, directgoogle.ErrBridgeUnavailable
	}
	return a.googleDirect.RPCBridge().ExecuteConfirmedTool(ctx, req)
}

// SyncGoogleDirectTokenHealth probes the user's online Local Computer Daemon
// for current Direct Google OAuth token health/expiry and updates TeamHub's
// observed status without overwriting user configuration.
func (a *App) SyncGoogleDirectTokenHealth(ctx context.Context, tenantID, accountID, computerID string) (directgoogle.TokenHealthSnapshot, error) {
	if a == nil || a.googleDirect == nil || a.googleDirect.RPCBridge() == nil {
		return directgoogle.TokenHealthSnapshot{}, directgoogle.ErrBridgeUnavailable
	}
	return a.googleDirect.RPCBridge().ProbeTokenHealth(ctx, tenantID, accountID, computerID)
}

func directGoogleSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if cfg.ExternalApps.SecretEncryptionKey != "" {
		return secretBox(cfg.ExternalApps.SecretEncryptionKey)
	}
	if cfg.SigningKey == "" {
		return nil, nil
	}
	derived, err := hkdf.Key(sha256.New, []byte(cfg.SigningKey), []byte(directGoogleSecretBoxSalt), directGoogleSecretBoxInfo, 32)
	if err != nil {
		return nil, fmt.Errorf("derive direct Google OAuth encryption key: %w", err)
	}
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}

func (a *App) getGoogleDirectOAuthConfig(c *gin.Context) {
	view, err := a.googleDirect.GetConfig(c.Request.Context(), c.Param("tenantId"), currentPrincipal(c).Session.AccountID)
	if a.writeGoogleDirectError(c, "get Direct Google OAuth config", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) saveGoogleDirectOAuthConfig(c *gin.Context) {
	var request httpapi.GoogleDirectOAuthConfigPutRequest
	if decodeJSON(c, &request) != nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Direct Google OAuth configuration request is invalid")
		return
	}
	view, err := a.googleDirect.SaveConfig(c.Request.Context(), c.Param("tenantId"), currentPrincipal(c).Session.AccountID, request)
	if a.writeGoogleDirectError(c, "save Direct Google OAuth config", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, view)
}

func (a *App) deleteGoogleDirectOAuthConfig(c *gin.Context) {
	err := a.googleDirect.DeleteConfig(c.Request.Context(), c.Param("tenantId"), currentPrincipal(c).Session.AccountID)
	if a.writeGoogleDirectError(c, "delete Direct Google OAuth config", err) {
		return
	}
	c.Status(http.StatusNoContent)
}

func (a *App) writeGoogleDirectError(c *gin.Context, action string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, directgoogle.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", err.Error())
	case errors.Is(err, directgoogle.ErrForbidden):
		a.writeError(c, http.StatusForbidden, "FORBIDDEN", "You do not have access to this Space's connector configuration")
	case errors.Is(err, directgoogle.ErrStorageMissing):
		a.writeError(c, http.StatusServiceUnavailable, "SECRET_STORAGE_UNAVAILABLE", "Secret encryption key is not configured on this deployment")
	case errors.Is(err, directgoogle.ErrHostOffline):
		a.writeError(c, http.StatusServiceUnavailable, "LOCAL_COMPUTER_OFFLINE", "No online Local Computer is available for Direct Google OAuth")
	case errors.Is(err, directgoogle.ErrBridgeUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "GOOGLE_DIRECT_BRIDGE_UNAVAILABLE", "Direct Google OAuth RPC bridge is unavailable")
	case errors.Is(err, directgoogle.ErrDaemonUnsupported):
		a.writeError(c, http.StatusConflict, "GOOGLE_DIRECT_UNSUPPORTED", "Update your Local Computer Daemon to use Direct Google OAuth RPCs")
	case errors.Is(err, directgoogle.ErrNotConfigured),
		errors.Is(err, directgoogle.ErrNotConnected),
		errors.Is(err, directgoogle.ErrTokenRevoked),
		errors.Is(err, directgoogle.ErrDraftChanged),
		errors.Is(err, directgoogle.ErrDigestMismatch):
		a.writeError(c, http.StatusConflict, "GOOGLE_DIRECT_CONFLICT", err.Error())
	case errors.Is(err, directgoogle.ErrRPCTimeout):
		a.writeError(c, http.StatusGatewayTimeout, "GOOGLE_DIRECT_TIMEOUT", "Local Computer did not finish the Direct Google OAuth request in time")
	default:
		a.internalError(c, action, err)
	}
	return true
}
