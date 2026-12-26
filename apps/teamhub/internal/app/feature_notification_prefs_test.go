package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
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

	// 4. Corrupt preference file returns HTTP 500 instead of silently falling back to false,
	//    and a subsequent PUT heals the stored file cleanly.
	entries, err := os.ReadDir(storageRoot)
	if err != nil || len(entries) != 1 {
		t.Fatalf("read storageRoot entries=%v err=%v", entries, err)
	}
	if err := os.WriteFile(filepath.Join(storageRoot, entries[0].Name()), []byte("{corrupt"), 0o600); err != nil {
		t.Fatalf("corrupt stored file: %v", err)
	}
	cCorrupt, recCorrupt := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/account/notification-preferences",
		nil,
		gin.Params{},
		session,
	)
	restarted.getAccountNotificationPreferences(cCorrupt)
	if recCorrupt.Code != http.StatusInternalServerError {
		t.Fatalf("corrupt GET status=%d want 500 body=%s", recCorrupt.Code, recCorrupt.Body.String())
	}
	cHeal, recHeal := localAiTestContextWithSession(
		http.MethodPut,
		"/v0/account/notification-preferences",
		map[string]any{"subsession_completion_notifications": false},
		gin.Params{},
		session,
	)
	restarted.putAccountNotificationPreferences(cHeal)
	if recHeal.Code != http.StatusOK {
		t.Fatalf("healing PUT status=%d want 200 body=%s", recHeal.Code, recHeal.Body.String())
	}
}
