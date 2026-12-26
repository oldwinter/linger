package app

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func (a *App) registerNotificationPrefs() {
	var baseDataDir string
	if strings.TrimSpace(a.cfg.ArtifactStorageRoot) != "" {
		baseDataDir = filepath.Dir(filepath.Clean(a.cfg.ArtifactStorageRoot))
	} else if dir, err := os.MkdirTemp("", "linger-notification-prefs-*"); err == nil {
		baseDataDir = dir
	} else {
		baseDataDir = filepath.Join(os.TempDir(), "linger-notification-prefs-data")
	}
	a.notificationPrefs = notificationprefs.New(notificationprefs.Config{
		StorageRoot: filepath.Join(baseDataDir, "notification-preferences"),
		Logger:      a.logger,
	})
}

func (a *App) notificationPrefsService() *notificationprefs.Service {
	if a == nil {
		return nil
	}
	return a.notificationPrefs
}

func (a *App) getAccountNotificationPreferences(c *gin.Context) {
	session := currentPrincipal(c).Session
	if strings.TrimSpace(session.AccountID) == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "An active session is required")
		return
	}
	svc := a.notificationPrefsService()
	if svc == nil {
		c.Header("Cache-Control", "no-store")
		c.JSON(http.StatusOK, accountNotificationPreferencesModel(notificationprefs.DefaultPreferences()))
		return
	}
	prefs, err := svc.Get(session.AccountID)
	if a.writeNotificationPrefsError(c, "read notification preferences", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, accountNotificationPreferencesModel(prefs))
}

type notificationPreferencesUpdateBody struct {
	SubsessionCompletionNotifications *bool `json:"subsession_completion_notifications"`
}

func (a *App) putAccountNotificationPreferences(c *gin.Context) {
	session := currentPrincipal(c).Session
	if strings.TrimSpace(session.AccountID) == "" {
		a.writeError(c, http.StatusUnauthorized, "UNAUTHENTICATED", "An active session is required")
		return
	}
	var req notificationPreferencesUpdateBody
	if decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 4096), &req, "request body must contain one JSON object") != nil ||
		req.SubsessionCompletionNotifications == nil {
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "subsession_completion_notifications is a required boolean")
		return
	}
	svc := a.notificationPrefsService()
	if svc == nil {
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Notification preferences service is unavailable")
		return
	}
	saved, err := svc.Update(session.AccountID, notificationprefs.Preferences{
		SubsessionCompletionNotifications: *req.SubsessionCompletionNotifications,
	})
	if a.writeNotificationPrefsError(c, "save notification preferences", err) {
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, accountNotificationPreferencesModel(saved))
}

func (a *App) writeNotificationPrefsError(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	switch {
	case errors.Is(err, notificationprefs.ErrInvalid):
		a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Notification preferences request is invalid")
	case errors.Is(err, notificationprefs.ErrUnavailable):
		a.writeError(c, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "Notification preferences service is unavailable")
	default:
		a.internalError(c, operation, err)
	}
	return true
}

func accountNotificationPreferencesModel(prefs notificationprefs.Preferences) httpapi.AccountNotificationPreferences {
	return httpapi.AccountNotificationPreferences{
		SubsessionCompletionNotifications: prefs.SubsessionCompletionNotifications,
	}
}
