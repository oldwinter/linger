package app

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

const (
	directGoogleSecretBoxSalt = "simplexai/direct-google-secret-box/v1"
	directGoogleSecretBoxInfo = "direct-google-oauth-secrets"
)

// registerGoogleDirect builds the local Direct Google OAuth configuration and
// coexistence service backed by AES-256-GCM secret sealing.
func (a *App) registerGoogleDirect(cfg config.Config) error {
	box, err := directGoogleSecretBox(cfg)
	if err != nil {
		return err
	}
	a.googleDirect = directgoogle.New(a.pool, box, a.externalSources, a.logger)
	return nil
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
	default:
		a.internalError(c, action, err)
	}
	return true
}
