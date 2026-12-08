package rooms

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestInspectorRefreshPreservesEditsNotifiesAndAvoidsDataRaces(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var notifies atomic.Int32
	notifyCh := make(chan struct{}, 32)
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifies.Add(1)
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := NewController(store, NavigationHooks{})
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.viewInspectorSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	// Open on UI thread and simulate user typing unsaved edits in Settings tab.
	ctl.openInspector("room_general", store.Snapshot())
	ctl.inspEditName = "Unsaved Room Title"
	ctl.inspEditDesc = "Unsaved Description"
	ctl.inspectorOpen = false // Verify background refresh does not reopen dismissed sheet.

	before := notifies.Load()
	ctl.refreshInspectorData("room_general")
	for i := 0; i < 6; i++ {
		tt.Frame()
		time.Sleep(2 * time.Millisecond)
	}

	deadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		populated := len(ctl.inspMembers) > 0 && len(ctl.inspPins) > 0 && len(ctl.inspShares) > 0 && ctl.inspTeamMd != nil
		ctl.mu.Unlock()
		if notifies.Load() > before && populated {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(10 * time.Millisecond):
		case <-deadline:
			t.Fatalf("timed out waiting for Notify and inspector data after refreshInspectorData (notifies=%d before=%d populated=%v)", notifies.Load(), before, populated)
		}
	}

	if ctl.inspEditName != "Unsaved Room Title" || ctl.inspEditDesc != "Unsaved Description" {
		t.Fatalf("refreshInspectorData clobbered unsaved fields: name=%q desc=%q", ctl.inspEditName, ctl.inspEditDesc)
	}
	if ctl.inspectorOpen {
		t.Fatal("refreshInspectorData must not mutate inspectorOpen")
	}
	ctl.mu.Lock()
	membersCount := len(ctl.inspMembers)
	pinsCount := len(ctl.inspPins)
	sharesCount := len(ctl.inspShares)
	hasTeamMd := ctl.inspTeamMd != nil
	ctl.mu.Unlock()
	if membersCount == 0 || pinsCount == 0 || sharesCount == 0 || !hasTeamMd {
		t.Fatalf("expected inspector data populated, got members=%d pins=%d shares=%d teamMd=%v",
			membersCount, pinsCount, sharesCount, hasTeamMd)
	}
}

func settleInspector(tt *ui.Tester) {
	testutil.SettleAnimations(tt)
}

func TestInspectorDestructiveActionsRequireConfirmationAndSurfaceErrors(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	var (
		failRoomDel   atomic.Bool
		failMemberDel atomic.Bool
		failShareRev  atomic.Bool
		roomDelCalls  atomic.Int32
		memberDelCnt  atomic.Int32
		shareRevCnt   atomic.Int32
	)
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodDelete && r.URL.Path == "/v0/rooms/room_general":
			roomDelCalls.Add(1)
			if failRoomDel.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "FORBIDDEN", "message": "cannot delete default room"},
				})
				return true
			}
			w.WriteHeader(http.StatusNoContent)
			return true
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/members/"):
			memberDelCnt.Add(1)
			if failMemberDel.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "FORBIDDEN", "message": "cannot remove member"},
				})
				return true
			}
			return false
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/history-shares/"):
			shareRevCnt.Add(1)
			if failShareRev.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "INTERNAL", "message": "share revoke failed"},
				})
				return true
			}
			return false
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}
	store.Routers[state.TabRooms].Replace("/rooms/room_general")

	ctl := NewController(store, NavigationHooks{})
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		store.DrainUI()
		c.SetTheme(theme.TownLight())
		ctl.viewInspectorSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	ctl.openInspector("room_general", store.Snapshot())
	settleInspector(tt)

	// 1. Delete Room must open ActionSheet confirmation first (0 API calls before confirming).
	if err := tt.Click(i18n.T("inspector.delete_btn")); err != nil {
		t.Fatalf("click Delete Room: %v (texts=%v)", err, tt.Texts())
	}
	settleInspector(tt)
	if roomDelCalls.Load() != 0 {
		t.Fatalf("DeleteRoom called %d times before confirmation", roomDelCalls.Load())
	}
	if !tt.HasText(i18n.T("inspector.delete_body")) {
		t.Fatalf("expected Delete Room confirmation ActionSheet, texts=%v", tt.Texts())
	}

	// Confirming when DeleteRoom fails must keep inspector open, stay on room route, and surface error!
	failRoomDel.Store(true)
	if err := tt.Click(i18n.T("inspector.delete_btn")); err != nil {
		t.Fatalf("confirm Delete Room (fail case): %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if store.Snapshot().TransientError != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	settleInspector(tt)
	if !ctl.inspectorOpen {
		t.Fatal("failed DeleteRoom closed inspector sheet")
	}
	if got := store.Routers[state.TabRooms].Path(); got != "/rooms/room_general" {
		t.Fatalf("failed DeleteRoom navigated away to %q", got)
	}
	if store.Snapshot().TransientError == "" {
		t.Fatal("failed DeleteRoom swallowed error instead of setting TransientError")
	}

	// 2. Members tab: Remove must confirm first and surface API error on failure.
	ctl.mu.Lock()
	ctl.inspectorTab = 1
	ctl.inspError = ""
	ctl.mu.Unlock()
	store.ClearTransientError()
	settleInspector(tt)
	if err := tt.Click(i18n.T("common.remove")); err != nil {
		t.Fatalf("click Remove member: %v (texts=%v)", err, tt.Texts())
	}
	settleInspector(tt)
	if memberDelCnt.Load() != 0 {
		t.Fatalf("DeleteRoomMember called %d times before confirmation", memberDelCnt.Load())
	}
	failMemberDel.Store(true)
	if err := tt.Click(i18n.T("inspector.remove_member_confirm")); err != nil {
		t.Fatalf("confirm Remove Member: %v (texts=%v)", err, tt.Texts())
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if store.Snapshot().TransientError != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if store.Snapshot().TransientError == "" {
		t.Fatal("failed DeleteRoomMember swallowed error")
	}

	// 3. Pins & Docs tab: Room Routines count must count ONLY routines in room_general, not all rooms!
	ctl.mu.Lock()
	ctl.inspectorTab = 2
	ctl.mu.Unlock()
	snap := store.Snapshot()
	snap.Routines = []api.Routine{
		{ID: "rt_1", RoomID: "room_general", Name: "General Standup"},
		{ID: "rt_2", RoomID: "room_ops", Name: "Ops Watch"},
		{ID: "rt_3", RoomID: "room_other", Name: "Other Digest"},
	}
	ttRoutines := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.viewInspectorSheet(c, snap)
	}, testutil.StandardMobileViewports[1])
	settleInspector(ttRoutines)
	wantRoutineHeader := i18n.Tf("inspector.routines_title", map[string]any{"count": 1})
	if !ttRoutines.HasText(wantRoutineHeader) {
		t.Fatalf("expected room-scoped routines header %q (not tenant-wide 3), texts=%v", wantRoutineHeader, ttRoutines.Texts())
	}

	// 4. team.md & Shares tab: Revoke must confirm first and surface API error on failure.
	ctl.mu.Lock()
	ctl.inspectorTab = 3
	ctl.inspError = ""
	ctl.mu.Unlock()
	store.ClearTransientError()
	settleInspector(tt)
	for range 10 {
		r, ok := tt.Find(i18n.T("inspector.revoke"))
		if ok && r.Y >= 80 && r.Y+r.H <= 780 {
			break
		}
		tt.Scroll(200, 500, 0, 200)
		tt.Frame()
	}
	if err := tt.Click(i18n.T("inspector.revoke")); err != nil {
		t.Fatalf("click Revoke share: %v (texts=%v)", err, tt.Texts())
	}
	settleInspector(tt)
	if shareRevCnt.Load() != 0 {
		t.Fatalf("RevokeRoomHistoryShare called %d times before confirmation", shareRevCnt.Load())
	}
	failShareRev.Store(true)
	if err := tt.Click(i18n.T("inspector.revoke_share_confirm")); err != nil {
		t.Fatalf("confirm Revoke Share: %v (texts=%v)", err, tt.Texts())
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if store.Snapshot().TransientError != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if store.Snapshot().TransientError == "" {
		t.Fatal("failed RevokeRoomHistoryShare swallowed error")
	}

	// 5. Successful confirmed DeleteRoom closes inspector and navigates to /rooms.
	ctl.mu.Lock()
	ctl.inspectorTab = 0
	ctl.mu.Unlock()
	failRoomDel.Store(false)
	store.ClearTransientError()
	settleInspector(tt)
	if err := tt.Click(i18n.T("inspector.delete_btn")); err != nil {
		t.Fatalf("click Delete Room (success case): %v", err)
	}
	settleInspector(tt)
	if err := tt.Click(i18n.T("inspector.delete_btn")); err != nil {
		t.Fatalf("confirm Delete Room (success case): %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if !ctl.inspectorOpen && store.Routers[state.TabRooms].Path() == "/rooms" {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("expected confirmed DeleteRoom to close inspector and navigate to /rooms, open=%v path=%q",
		ctl.inspectorOpen, store.Routers[state.TabRooms].Path())
}

func TestMailCanvasAndAttachmentUploadNotifyAndReleaseMailBusy(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/documents/doc_mail_1/mail":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.MailCanvasState{
				Status:       "draft",
				SourceDigest: "sha256:digest_1",
				To:           "team@linger.dev",
				Subject:      "Release Ready",
				Body:         "All checks green.",
				CanEdit:      true,
			})
			return true
		case r.Method == http.MethodPost && r.URL.Path == "/v0/documents/doc_mail_1/mail":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "SERVICE_UNAVAILABLE", "message": "mail provider offline"},
			})
			return true
		}
		return false
	})

	var notifies atomic.Int32
	notifyCh := make(chan struct{}, 64)
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify: func() {
			notifies.Add(1)
			select {
			case notifyCh <- struct{}{}:
			default:
			}
		},
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := NewController(store, NavigationHooks{})

	// 1. openMailCanvas must invoke store.Notify() when async fetch completes.
	beforeOpen := notifies.Load()
	ctl.openMailCanvas("doc_mail_1")
	openDeadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		done := !ctl.mailBusy && ctl.mailState != nil
		ctl.mu.Unlock()
		if done && notifies.Load() > beforeOpen+1 {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(15 * time.Millisecond):
		case <-openDeadline:
			t.Fatalf("openMailCanvas did not notify on completion (notifies=%d before=%d done=%v)", notifies.Load(), beforeOpen, done)
		}
	}

	// 2. viewMailCanvasSheet OnSend error must invoke store.Notify() and release mailBusy.
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.viewMailCanvasSheet(c)
	}, testutil.StandardMobileViewports[1])
	settleInspector(tt)
	beforeSend := notifies.Load()
	if err := tt.Click(i18n.T("mail.send")); err != nil {
		t.Fatalf("click Send: %v (texts=%v)", err, tt.Texts())
	}
	settleInspector(tt)
	if err := tt.Click(i18n.T("mail.confirm_send")); err != nil {
		t.Fatalf("click Confirm Send: %v (texts=%v)", err, tt.Texts())
	}
	sendDeadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		released := !ctl.mailBusy && ctl.mailError != ""
		ctl.mu.Unlock()
		if released && notifies.Load() > beforeSend {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(15 * time.Millisecond):
		case <-sendDeadline:
			t.Fatal("OnSend error did not release mailBusy and notify")
		}
	}

	// 3. uploadFilePath must notify both at upload start and at upload completion.
	tmpFile := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(tmpFile, []byte("attachment body"), 0o600); err != nil {
		t.Fatalf("write temp file: %v", err)
	}
	beforeUp := notifies.Load()
	ctl.uploadFilePath("room_general", tmpFile, "text/plain")
	afterUp := notifies.Load()
	if afterUp-beforeUp < 2 {
		t.Fatalf("expected uploadFilePath to notify on both start and finish (>=2 notifies), got %d", afterUp-beforeUp)
	}
	ctl.mu.Lock()
	uploads := len(ctl.pendingUploads["room_general"])
	uploading := ctl.uploadingRooms["room_general"]
	ctl.mu.Unlock()
	if uploads != 1 || uploading != 0 {
		t.Fatalf("unexpected upload state: pending=%d uploading=%d", uploads, uploading)
	}

	// 4. Disconnected host (cl == nil) during OnSend/OnDecline must NEVER deadlock mailBusy=true!
	store.Disconnect()
	ctl.mu.Lock()
	ctl.mailError = ""
	ctl.mu.Unlock()
	settleInspector(tt)
	beforeOffline := notifies.Load()
	if err := tt.Click(i18n.T("mail.dont_send")); err != nil {
		t.Fatalf("click Don't Send while offline: %v (texts=%v)", err, tt.Texts())
	}
	offlineDeadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		released := !ctl.mailBusy && ctl.mailError != ""
		ctl.mu.Unlock()
		if released && notifies.Load() > beforeOffline {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(15 * time.Millisecond):
		case <-offlineDeadline:
			t.Fatal("offline OnDecline deadlocked mailBusy=true or failed to notify")
		}
	}
}

func TestInspectorInteractivePinsDocsRoutinesAndShareURLCopy(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedAllFixtures()
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var openedDocID, openedRoutineID, openedRoutineRoomID, copiedShareURL string
	ctl := NewController(store, NavigationHooks{
		OnOpenDocument: func(docID string) { openedDocID = docID },
		OnOpenRoutine:  func(routineID, roomID string) { openedRoutineID, openedRoutineRoomID = routineID, roomID },
	})
	ctl.copyText = func(s string) { copiedShareURL = s }

	// Seed a room routine on FakeServer so RefreshActiveHost populates snap.Routines.
	srv.RoutinesByRoom["room_general"] = append(srv.RoutinesByRoom["room_general"], api.Routine{
		ID:      "rt_insp_1",
		RoomID:  "room_general",
		Name:    "Daily Health Check",
		Enabled: true,
	})
	if err := store.RefreshActiveHost(context.Background()); err != nil {
		t.Fatalf("RefreshActiveHost: %v", err)
	}

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ctl.viewInspectorSheet(c, store.Snapshot())
	}, testutil.StandardMobileViewports[1])

	ctl.openInspector("room_general", store.Snapshot())
	settleInspector(tt)

	// Wait for inspector data (pins, shares) to populate.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		ctl.mu.Lock()
		ready := len(ctl.inspPins) > 0 && len(ctl.inspShares) > 0
		ctl.mu.Unlock()
		if ready {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Inject a room document so Pins, Docs, and Routines can all be exercised in tab 2.
	ctl.mu.Lock()
	ctl.inspDocs = []api.Document{{ID: "doc_insp_1", Title: "Launch Runbook"}}
	ctl.inspectorTab = 2 // Pins & Docs
	ctl.mu.Unlock()
	settleInspector(tt)

	// 1. Tapping a Document row fires OnOpenDocument and dismisses Inspector.
	if err := tt.Click("Launch Runbook"); err != nil {
		t.Fatalf("click doc row: %v (texts=%v)", err, tt.Texts())
	}
	if openedDocID != "doc_insp_1" {
		t.Fatalf("openedDocID = %q, want doc_insp_1", openedDocID)
	}

	// Re-open Inspector to Pins & Docs and tap a Routine row -> fires OnOpenRoutine.
	ctl.mu.Lock()
	ctl.inspectorOpen = true
	ctl.inspectorTab = 2
	ctl.mu.Unlock()
	settleInspector(tt)
	tt.Scroll(200, 420, 0, 260)
	tt.Frame()
	if err := tt.Click("Morning Standup Digest"); err != nil {
		t.Fatalf("click routine row: %v (texts=%v)", err, tt.Texts())
	}
	if openedRoutineID == "" || openedRoutineRoomID != "room_general" {
		t.Fatalf("openedRoutine = (%q, %q), want non-empty ID in room_general", openedRoutineID, openedRoutineRoomID)
	}

	// Re-open Inspector to Pins & Docs and tap Pinned Message row -> sets focusedPinByRoom and closes inspector.
	ctl.mu.Lock()
	ctl.inspectorOpen = true
	ctl.inspectorTab = 2
	ctl.mu.Unlock()
	settleInspector(tt)
	if err := tt.Click("Jump to pinned message from Alex Rivera"); err != nil {
		t.Fatalf("click pin row: %v (texts=%v)", err, tt.Texts())
	}
	ctl.mu.Lock()
	focusedPin := ctl.focusedPinByRoom["room_general"]
	ctl.mu.Unlock()
	if focusedPin == nil {
		t.Fatal("tapping pinned message row in Inspector must focus that pin in Room Chat")
	}

	// 2. Re-open Inspector to Shares section -> tap Create Share -> displays generated URL + Copy Link.
	ctl.mu.Lock()
	ctl.inspectorOpen = true
	ctl.inspectorTab = 3 // Shares
	ctl.mu.Unlock()
	settleInspector(tt)
	if err := tt.Click("Create Share"); err != nil {
		t.Fatalf("click Create Share: %v (texts=%v)", err, tt.Texts())
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		ctl.mu.Lock()
		u := ctl.inspCreatedShareURL
		ctl.mu.Unlock()
		if u != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	ctl.mu.Lock()
	gotURL := ctl.inspCreatedShareURL
	ctl.mu.Unlock()
	if !strings.Contains(gotURL, "/shared-room-history#share_tok_1") {
		t.Fatalf("expected share URL containing /shared-room-history#share_tok_1, got %q", gotURL)
	}
	tt.Frame()
	if !tt.HasText("Copy Link") {
		t.Fatalf("expected Copy Link button immediately visible after Create Share, texts=%v", tt.Texts())
	}
	if err := tt.Click("Copy Link"); err != nil {
		t.Fatalf("click Copy Link: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Link Copied") {
		t.Fatalf("expected Link Copied state after Copy Link, texts=%v", tt.Texts())
	}
	if copiedShareURL != gotURL {
		t.Fatalf("copiedShareURL = %q, want %q", copiedShareURL, gotURL)
	}
}
