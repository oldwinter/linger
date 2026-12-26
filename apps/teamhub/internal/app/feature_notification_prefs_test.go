package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAccountNotificationPreferencesHandlersRoundTripAndPersistence(t *testing.T) {
	storageRoot := filepath.Join(t.TempDir(), "notification-preferences")
	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		notificationPrefs: notificationprefs.New(notificationprefs.Config{
			StorageRoot: storageRoot,
		}),
	}
	session := localAiTestSessionFor("acc_notif_1", "actor_human_1", "ten_1")

	// 1. Default GET returns false.
	cGet, recGet := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/account/notification-preferences",
		nil,
		gin.Params{},
		session,
	)
	a.getAccountNotificationPreferences(cGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("default GET status=%d want 200 body=%s", recGet.Code, recGet.Body.String())
	}
	var initial httpapi.AccountNotificationPreferences
	if err := json.Unmarshal(recGet.Body.Bytes(), &initial); err != nil {
		t.Fatalf("decode default GET: %v", err)
	}
	if initial.SubsessionCompletionNotifications {
		t.Fatalf("default SubsessionCompletionNotifications = true, want false")
	}

	// 2. Missing required boolean returns 400 INVALID_REQUEST.
	cBad, recBad := localAiTestContextWithSession(
		http.MethodPut,
		"/v0/account/notification-preferences",
		map[string]any{},
		gin.Params{},
		session,
	)
	a.putAccountNotificationPreferences(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("empty PUT status=%d want 400 body=%s", recBad.Code, recBad.Body.String())
	}

	// 3. PUT true persists across simulated restart.
	cPut, recPut := localAiTestContextWithSession(
		http.MethodPut,
		"/v0/account/notification-preferences",
		map[string]any{"subsession_completion_notifications": true},
		gin.Params{},
		session,
	)
	a.putAccountNotificationPreferences(cPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT true status=%d want 200 body=%s", recPut.Code, recPut.Body.String())
	}
	var saved httpapi.AccountNotificationPreferences
	if err := json.Unmarshal(recPut.Body.Bytes(), &saved); err != nil {
		t.Fatalf("decode PUT true: %v", err)
	}
	if !saved.SubsessionCompletionNotifications {
		t.Fatalf("PUT true returned false, want true")
	}

	restarted := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		notificationPrefs: notificationprefs.New(notificationprefs.Config{
			StorageRoot: storageRoot,
		}),
	}
	cReload, recReload := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/account/notification-preferences",
		nil,
		gin.Params{},
		session,
	)
	restarted.getAccountNotificationPreferences(cReload)
	if recReload.Code != http.StatusOK {
		t.Fatalf("restarted GET status=%d want 200 body=%s", recReload.Code, recReload.Body.String())
	}
	var reloaded httpapi.AccountNotificationPreferences
	if err := json.Unmarshal(recReload.Body.Bytes(), &reloaded); err != nil {
		t.Fatalf("decode reloaded GET: %v", err)
	}
	if !reloaded.SubsessionCompletionNotifications {
		t.Fatalf("reloaded SubsessionCompletionNotifications = false, want true")
	}
}
