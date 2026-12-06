package e2e_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/plugins/biometrics"
	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/screens/settings"
	"github.com/oldwinter/linger/mobile/internal/screens/work"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"github.com/oldwinter/linger/mobile/internal/updater"
)

type e2eUpdaterPlatform struct {
	mu             sync.Mutex
	info           updater.AppInfo
	canInstall     bool
	installedPaths []string
}

func (p *e2eUpdaterPlatform) AppInfo(_ context.Context) (updater.AppInfo, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	info := p.info
	info.CanInstallPackages = p.canInstall
	return info, nil
}

func (p *e2eUpdaterPlatform) CanInstallPackages(_ context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.canInstall, nil
}

func (p *e2eUpdaterPlatform) OpenUnknownSourcesSettings(_ context.Context) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.canInstall = true
	return true, nil
}

func (p *e2eUpdaterPlatform) InstallAPK(_ context.Context, apkPath string) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.installedPaths = append(p.installedPaths, apkPath)
	return nil
}

func (p *e2eUpdaterPlatform) OpenURL(_ string) error {
	return nil
}

func e2eSettle(tt *ui.Tester) {
	tt.Frame()
	tt.Advance(500 * time.Millisecond)
	tt.Frame()
}

func e2eClickOrScroll(t *testing.T, tt *ui.Tester, name string) {
	t.Helper()
	e2eSettle(tt)
	for range 8 {
		r, ok := tt.Find(name)
		if ok && r.Y >= 0 && r.Y+r.H <= 810 {
			if err := tt.Click(name); err == nil {
				e2eSettle(tt)
				return
			}
		}
		dy := float32(240)
		if ok && r.Y < 40 {
			dy = -240
		}
		tt.Scroll(200, 260, 0, dy)
		tt.Frame()
	}
	if err := tt.Click(name); err != nil {
		t.Fatalf("click %q: %v", name, err)
	}
	e2eSettle(tt)
}

func e2eWaitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for UI condition")
}

// TestMobileE2EAndroidAutoUpdateSHA256AndSkipPersistence exercises the full
// Settings -> Updater -> Config persistence flow on Android including pre/post
// SHA-256 verification status pills and skip-release survival across restarts.
func TestMobileE2EAndroidAutoUpdateSHA256AndSkipPersistence(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	apkBytes := bytes.Repeat([]byte("LINGERX-E2E-APK"), 512)
	sum := sha256.Sum256(apkBytes)
	apkDigest := hex.EncodeToString(sum[:])

	var serverURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/latest":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"tag_name":     "v0.5.0",
				"name":         "LingerX 0.5.0",
				"body":         "- End-to-end Android update check",
				"html_url":     "https://github.com/oldwinter/linger/releases/tag/v0.5.0",
				"published_at": "2026-12-04T06:00:00Z",
				"assets": []map[string]any{
					{
						"name":                 "LingerX-0.5.0-android-arm64.apk",
						"size":                 len(apkBytes),
						"browser_download_url": serverURL + "/apk",
					},
					{
						"name":                 "SHA256SUMS.txt",
						"size":                 120,
						"browser_download_url": serverURL + "/sums",
					},
				},
			})
		case "/sums":
			_, _ = fmt.Fprintf(w, "%s  LingerX-0.5.0-android-arm64.apk\n", apkDigest)
		case "/apk":
			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(apkBytes)))
			_, _ = w.Write(apkBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	serverURL = srv.URL

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)

	cacheDir := t.TempDir()
	plat := &e2eUpdaterPlatform{
		info: updater.AppInfo{
			VersionName:    "0.3.1",
			VersionCode:    301,
			PrimaryABI:     "arm64-v8a",
			SupportedABIs:  []string{"arm64-v8a"},
			CacheDir:       cacheDir,
			CanSelfInstall: true,
		},
		canInstall: true,
	}
	buildManager := func() *updater.Manager {
		mgr := updater.NewManager(updater.Options{
			Platform:          plat,
			EndpointURL:       srv.URL + "/releases/latest",
			AllowInsecureHTTP: true,
			CacheDir:          cacheDir,
			LoadPrefs:         func() config.UpdatePreferences { return cfgStore.Preferences().Updates },
			SavePrefs:         func(u config.UpdatePreferences) error { return store.SetUpdatePreferences(u) },
			OnChange:          func(_ updater.Snapshot) { store.Notify() },
		})
		mgr.RefreshAppInfo(context.Background())
		return mgr
	}

	mgr := buildManager()
	t.Cleanup(mgr.Close)
	store.SetUpdater(mgr)

	scr := settings.New(settings.Deps{
		Store:           store,
		CheckBiometrics: func(_ context.Context) (biometrics.Kind, error) { return biometrics.FaceID, nil },
	})
	scr.SelectSection(settings.SectionPreferences)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Check for Updates -> honest pre-download SHA-256 protected status (never verified before download).
	e2eClickOrScroll(t, tt, "Check for Updates")
	e2eWaitUntil(t, 5*time.Second, func() bool {
		e2eSettle(tt)
		return tt.HasText("LingerX v0.5.0") && tt.HasText("SHA-256 protected") && !tt.HasText("SHA-256 verified")
	})

	// 2. Skip release -> persists in config.Store and survives fresh updater.Manager restart.
	e2eClickOrScroll(t, tt, "Skip This Version")
	e2eWaitUntil(t, 5*time.Second, func() bool {
		e2eSettle(tt)
		return tt.HasText("Skipped") && cfgStore.Preferences().Updates.SkippedVersion == "0.5.0"
	})

	restarted := buildManager()
	t.Cleanup(restarted.Close)
	store.SetUpdater(restarted)
	e2eSettle(tt)

	e2eClickOrScroll(t, tt, "Check for Updates")
	e2eWaitUntil(t, 5*time.Second, func() bool {
		e2eSettle(tt)
		return restarted.Snapshot().IsReleaseSkipped() && tt.HasText("Skipped")
	})

	// 3. Explicit Download & Install verifies SHA-256 post-download and launches installer.
	e2eClickOrScroll(t, tt, "Download & Install")
	e2eWaitUntil(t, 5*time.Second, func() bool {
		e2eSettle(tt)
		return tt.HasText("SHA-256 verified") && tt.HasText("Ready to install") && tt.HasText("Install v0.5.0")
	})
	plat.mu.Lock()
	gotInstalled := len(plat.installedPaths)
	plat.mu.Unlock()
	if gotInstalled != 1 {
		t.Fatalf("expected 1 InstallAPK call, got %d", gotInstalled)
	}
}

// TestMobileE2EDelegatedSpecialistWorkItemAndExternalAccessApproval exercises
// Work (delegated Task attribution) and Live (delegated specialist badge on
// Runs & Approvals + external_access_request URL validation, 403 error toast &
// store.Notify(), Grant access, and Decline) across a live HTTP backend.
func TestMobileE2EDelegatedSpecialistWorkItemAndExternalAccessApproval(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	now := time.Now().UTC()
	workRoomID := "room_work_e2e_204"
	coord := api.ActorRef{ID: "act_coord_e2e", TenantID: "ten_1", Kind: "agent", DisplayName: "Command Center"}
	spec := api.ActorRef{ID: "act_spec_e2e", TenantID: "ten_1", Kind: "agent", DisplayName: "Release Auditor"}

	extGrant, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Dana to ask Release Auditor from Slack?",
		AgentActorID:        spec.ID,
		AgentDisplayName:    spec.DisplayName,
		Provider:            "slack",
		WorkspaceID:         "T_E2E",
		WorkspaceName:       "Northstar Ops",
		ExternalUserID:      "U_DANA",
		ExternalDisplayName: "Dana",
		ChannelID:           "C_REL",
		ThreadID:            "1750000001.000200",
		ExternalURL:         "https://northstar.slack.com/archives/C_REL/p1750000001000200",
		MessagePreview:      "@auditor confirm release checksums",
	})
	extDecline, _ := json.Marshal(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Eve to ask Release Auditor from Linear?",
		AgentActorID:        spec.ID,
		AgentDisplayName:    spec.DisplayName,
		Provider:            "linear",
		WorkspaceID:         "org_northstar",
		ExternalUserID:      "usr_eve",
		ExternalDisplayName: "Eve",
		ChannelID:           "ENG",
		ThreadID:            "ENG-204",
		ExternalURL:         "javascript:alert(1)",
		MessagePreview:      "@auditor trigger force merge",
	})

	cardGrant := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_e2e_grant",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Dana to ask Release Auditor from Slack?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: spec.ID, Kind: "agent", DisplayName: spec.DisplayName},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_e2e", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extGrant,
	}
	cardDecline := api.DecisionRequestedMessageCard{
		CardType:              "decision_requested",
		DecisionID:            "dec_e2e_decline",
		Kind:                  "external_access_request",
		Status:                "pending",
		Title:                 "Allow Eve to ask Release Auditor from Linear?",
		Version:               1,
		Requester:             api.MessageCardActorRef{ID: spec.ID, Kind: "agent", DisplayName: spec.DisplayName},
		DecisionOwner:         api.MessageCardActorRef{ID: "act_human_e2e", Kind: "human", DisplayName: "Alex"},
		ExternalAccessRequest: extDecline,
	}
	rawGrant, _ := json.Marshal(cardGrant)
	rawDecline, _ := json.Marshal(cardDecline)

	var mu sync.Mutex
	failFirst := true
	var decisions []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v0/me":
			_ = json.NewEncoder(w).Encode(api.CurrentIdentity{
				Account: api.Account{ID: "acc_e2e", Email: "alex@linger.dev", DisplayName: "Alex"},
				Actors:  []api.Actor{{ID: "act_human_e2e", TenantID: "ten_1", Kind: "human", DisplayName: "Alex"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants":
			_ = json.NewEncoder(w).Encode(api.TenantList{
				Items: []api.Tenant{{ID: "ten_1", Name: "Northstar"}},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/rooms":
			_ = json.NewEncoder(w).Encode(api.RoomListPage{
				Items: []api.RoomListItem{
					{ID: workRoomID, TenantID: "ten_1", Name: "Release Audit Room", Kind: "room", CreatedAt: now, UpdatedAt: now},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/room-activity":
			_ = json.NewEncoder(w).Encode(api.TenantRoomActivity{
				RunningRoomIDs: []string{workRoomID},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(": ok\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
			return
		case r.Method == http.MethodGet && r.URL.Path == "/v0/rooms/"+workRoomID+"/run-statuses":
			_ = json.NewEncoder(w).Encode(api.RoomRunStatusList{
				Items: []api.RoomRunStatus{
					{
						RunID:        "run_e2e_204",
						RoomID:       workRoomID,
						Agent:        api.RoomRunStatusAgentRef{ID: spec.ID, DisplayName: spec.DisplayName},
						Status:       "active",
						EventOrdinal: 3,
						CreatedAt:    now.Add(-20 * time.Second),
						UpdatedAt:    now,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/work-items":
			_ = json.NewEncoder(w).Encode(api.WorkItemPage{
				Items: []api.WorkItem{
					{
						ID:            "wi_e2e_204",
						TenantID:      "ten_1",
						Number:        204,
						Kind:          "task",
						Title:         "Verify release signatures",
						Description:   "Audit release artifacts and Slack approval bridge.",
						State:         "in_progress",
						Priority:      "high",
						Version:       1,
						WorkRoomID:    &workRoomID,
						CreatedBy:     coord,
						UpdatedBy:     coord,
						Assignees:     []api.WorkItemAssignment{{Actor: spec, AssignedBy: &coord, AssignedAt: now}},
						TaskExecution: &api.WorkItemTaskExecutionSummary{TaskID: "wi_e2e_204", Status: "running"},
						CreatedAt:     now.Add(-3 * time.Minute),
						UpdatedAt:     now,
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/v0/tenants/ten_1/inbox/needs-you":
			_ = json.NewEncoder(w).Encode(api.NeedsYouInboxResponse{
				GeneratedAt: now,
				Counts:      api.NeedsYouInboxCounts{NeedsYou: 2},
				Decisions: []api.NeedsYouInboxDecisionItem{
					{
						DecisionID: cardGrant.DecisionID,
						MessageID:  "msg_e2e_1",
						RoomID:     workRoomID,
						RoomName:   "Release Audit Room",
						RoomKind:   "room",
						CreatedAt:  now,
						Card:       rawGrant,
					},
					{
						DecisionID: cardDecline.DecisionID,
						MessageID:  "msg_e2e_2",
						RoomID:     workRoomID,
						RoomName:   "Release Audit Room",
						RoomKind:   "room",
						CreatedAt:  now.Add(-time.Minute),
						Card:       rawDecline,
					},
				},
			})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v0/decisions/"):
			decID := strings.TrimPrefix(r.URL.Path, "/v0/decisions/")
			var req api.DecisionRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			shouldFail := failFirst
			failFirst = false
			decisions = append(decisions, decID+":"+req.Decision)
			mu.Unlock()
			if shouldFail {
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]string{
						"code":    "FORBIDDEN",
						"message": "Sponsor confirmation required",
					},
				})
				return
			}
			card := cardGrant
			msgID := "msg_e2e_1"
			if decID == cardDecline.DecisionID {
				card = cardDecline
				msgID = "msg_e2e_2"
			}
			if req.Decision == "approve" {
				card.Status = "succeeded"
			} else {
				card.Status = "denied"
			}
			card.Version++
			_ = json.NewEncoder(w).Encode(api.Message{
				ID:       msgID,
				TenantID: "ten_1",
				RoomID:   workRoomID,
				Card:     &card,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"code":"NOT_FOUND","message":"not found"}}`))
		}
	}))
	t.Cleanup(srv.Close)

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	var notifyCount atomic.Int32
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
		OnNotify:    func() { notifyCount.Add(1) },
	})
	t.Cleanup(store.Disconnect)

	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, "tok_e2e", "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// 1. Work screen shows delegated specialist attribution for Task #204.
	workScr := work.New(work.Deps{Store: store})
	workScr.SelectSegment(work.SegmentIssues)
	ttWork := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			workScr.View(c)
		})
	}, testutil.StandardMobileViewports[1])
	ttWork.Frame()
	e2eClickOrScroll(t, ttWork, "In Progress")
	if !ttWork.HasText("Executing Agent: Release Auditor") {
		t.Fatalf("expected delegated specialist badge in Work list, texts=%v", ttWork.Texts())
	}
	e2eClickOrScroll(t, ttWork, "Work item #204 Verify release signatures")
	if !ttWork.HasText("Delegated by Command Center") {
		t.Fatalf("expected coordinator attribution in Work detail sheet, texts=%v", ttWork.Texts())
	}

	// 2. Live screen renders delegated specialist badge + external_access_request approval flow.
	liveCtl := live.NewController(store, live.NavigationHooks{})
	liveCtl.SelectSegment(live.SegmentApprovals)
	ttLive := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			liveCtl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	ttLive.Frame()

	if !ttLive.HasText("Executing Agent: Release Auditor · From Command Center") ||
		!ttLive.HasText("Task #204 · Verify release signatures") {
		t.Fatalf("expected delegated specialist attribution on Live Approvals card, texts=%v", ttLive.Texts())
	}

	// Only the safe https:// card renders Open source thread (javascript: card is rejected).
	liveTexts := ttLive.Texts()
	eveIdx := -1
	for i, txt := range liveTexts {
		if strings.Contains(txt, "Allow Eve to ask Release Auditor from Linear?") {
			eveIdx = i
			break
		}
	}
	if eveIdx < 0 {
		t.Fatalf("expected Eve card in Approvals tab, texts=%v", liveTexts)
	}
	foundSafeLink := false
	for i, txt := range liveTexts {
		if txt == "Open source thread" {
			if i > eveIdx {
				t.Fatalf("unsafe javascript ExternalURL must not render Open source thread, texts=%v", liveTexts)
			}
			foundSafeLink = true
		}
	}
	if !foundSafeLink {
		t.Fatalf("expected Open source thread CTA on valid Slack card, texts=%v", liveTexts)
	}

	// First Grant access (2-step high-risk confirmation) fails (403) -> error banner + inline error + store.Notify() fire.
	beforeErrNotify := notifyCount.Load()
	if err := ttLive.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (error): %v", err)
	}
	ttLive.Frame()
	if !ttLive.HasText("Confirm Approval") {
		t.Fatalf("expected 2-step Confirm Approval after 1st Grant access tap, texts=%v", ttLive.Texts())
	}
	if err := ttLive.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (error): %v", err)
	}
	e2eWaitUntil(t, 5*time.Second, func() bool {
		ttLive.Frame()
		errTxt := store.Snapshot().TransientError
		return strings.Contains(errTxt, "Sponsor confirmation required") &&
			notifyCount.Load() > beforeErrNotify+1 &&
			!ttLive.HasText(i18n.T("decision.granting_access")) &&
			ttLive.HasText("Grant access") &&
			ttLive.HasText(errTxt)
	})

	// Retry Grant access (2-step high-risk confirmation) -> succeeds; Decline remaining card -> clears inbox.
	if err := ttLive.Click("Grant access"); err != nil {
		t.Fatalf("click Grant access (retry): %v", err)
	}
	ttLive.Frame()
	if err := ttLive.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval (retry): %v", err)
	}
	e2eWaitUntil(t, 4*time.Second, func() bool {
		ttLive.Frame()
		return len(store.Snapshot().PendingDecisions) == 1
	})
	if ttLive.HasText("Open source thread") {
		t.Fatalf("unsafe javascript ExternalURL must not render Open source thread, texts=%v", ttLive.Texts())
	}

	if err := ttLive.Click("Decline"); err != nil {
		t.Fatalf("click Decline: %v", err)
	}
	e2eWaitUntil(t, 4*time.Second, func() bool {
		ttLive.Frame()
		return len(store.Snapshot().PendingDecisions) == 0
	})

	mu.Lock()
	got := append([]string(nil), decisions...)
	mu.Unlock()
	want := []string{
		"dec_e2e_grant:approve",
		"dec_e2e_grant:approve",
		"dec_e2e_decline:deny",
	}
	if len(got) != len(want) {
		t.Fatalf("decisions = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("decisions[%d] = %q, want %q", i, got[i], want[i])
		}
	}
}
