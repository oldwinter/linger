package live

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func settleAgentSheet(tt *ui.Tester) {
	for range 5 {
		tt.Frame()
		tt.Advance(250 * time.Millisecond)
		tt.Frame()
	}
}

func TestDeleteAgentFailureNeverReportsSuccessAndSkillLoadAndSaveNotify(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	srv.SeedWaveC1Fixtures()
	defer srv.Close()

	var failDelete atomic.Bool
	failDelete.Store(true)
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/skill-bindings"):
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{
						"id":              "bind_git",
						"enabled":         true,
						"binding_version": 2,
						"skill": map[string]any{
							"skill_id":         "skill.git-review",
							"name":             "git-review",
							"manifest_version": "1.0.0",
						},
					},
				},
			})
			return true
		case r.Method == http.MethodDelete && strings.Contains(r.URL.Path, "/agents/") && !strings.Contains(r.URL.Path, "/skill-bindings"):
			if failDelete.Load() {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "FORBIDDEN", "message": "Another Me cannot be deleted"},
				})
				return true
			}
			return false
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
	snap := store.Snapshot()
	if len(snap.Agents) == 0 {
		t.Fatal("expected seeded agents")
	}
	target := snap.Agents[0]

	// 1. openAgentDetail must call store.Notify() once ListAgentSkillBindings returns.
	beforeOpen := notifies.Load()
	ctl.openAgentDetail(target, snap.TenantID)
	openDeadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		loaded := len(ctl.agentBindings) == 1 && ctl.agentBindings[0].Skill.SkillID == "skill.git-review"
		ctl.mu.Unlock()
		if loaded && notifies.Load() > beforeOpen {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(15 * time.Millisecond):
		case <-openDeadline:
			t.Fatalf("openAgentDetail did not notify after loading skill bindings (notifies=%d before=%d loaded=%v)", notifies.Load(), beforeOpen, loaded)
		}
	}

	// 2. saveAgentChangesAsync must release agentBusy and notify on completion.
	beforeSave := notifies.Load()
	ctl.saveAgentChangesAsync(snap.TenantID, target)
	saveDeadline := time.After(3 * time.Second)
	for {
		ctl.mu.Lock()
		saved := !ctl.agentBusy && ctl.selectedAgent != nil && ctl.selectedAgent.ConfigurationRevision > target.ConfigurationRevision
		ctl.mu.Unlock()
		if saved && notifies.Load() > beforeSave+1 {
			break
		}
		select {
		case <-notifyCh:
		case <-time.After(15 * time.Millisecond):
		case <-saveDeadline:
			t.Fatalf("saveAgentChangesAsync did not release busy and notify (notifies=%d before=%d saved=%v)", notifies.Load(), beforeSave, saved)
		}
	}

	// 3. Failed DeleteTenantAgent must keep agentSheetOpen, surface error, and NEVER show deleted notice!
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		store.DrainUI()
		c.SetTheme(theme.TownLight())
		ctl.viewAgentDetailSheet(c, store.Snapshot())
		ctl.viewDeleteAgentConfirm(c)
	}, testutil.StandardMobileViewports[1])
	ctl.mu.Lock()
	ctl.inlineNotice = ""
	ctl.deleteAgentOpen = true
	ctl.mu.Unlock()
	store.ClearTransientError()
	settleAgentSheet(tt)

	if err := tt.Click(i18n.T("live.agents.delete_btn")); err != nil {
		t.Fatalf("click confirm Delete Agent: %v (texts=%v)", err, tt.Texts())
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		ctl.mu.Lock()
		done := !ctl.agentBusy && ctl.agentError != ""
		ctl.mu.Unlock()
		if done && store.Snapshot().TransientError != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	ctl.mu.Lock()
	sheetStillOpen := ctl.agentSheetOpen
	notice := ctl.inlineNotice
	agentErr := ctl.agentError
	ctl.mu.Unlock()
	if !sheetStillOpen {
		t.Fatal("failed DeleteTenantAgent closed agent detail sheet")
	}
	deletedNotice := i18n.Tf("live.agents.toast.deleted", map[string]any{"name": target.Actor.DisplayName})
	if notice == deletedNotice || strings.Contains(strings.ToLower(notice), "deleted") {
		t.Fatalf("failed DeleteTenantAgent falsely reported success notice: %q", notice)
	}
	if agentErr == "" || store.Snapshot().TransientError == "" {
		t.Fatalf("failed DeleteTenantAgent did not surface error (agentErr=%q transient=%q)", agentErr, store.Snapshot().TransientError)
	}

	// 4. Successful DeleteTenantAgent closes sheet and shows deleted notice.
	failDelete.Store(false)
	store.ClearTransientError()
	ctl.mu.Lock()
	ctl.deleteAgentOpen = true
	ctl.mu.Unlock()
	settleAgentSheet(tt)
	if err := tt.Click(i18n.T("live.agents.delete_btn")); err != nil {
		t.Fatalf("click confirm Delete Agent (success): %v", err)
	}
	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		ctl.mu.Lock()
		done := !ctl.agentSheetOpen && ctl.inlineNotice == deletedNotice
		ctl.mu.Unlock()
		if done {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	ctl.mu.Lock()
	defer ctl.mu.Unlock()
	t.Fatalf("expected successful DeleteTenantAgent to close sheet and show %q, open=%v notice=%q",
		deletedNotice, ctl.agentSheetOpen, ctl.inlineNotice)
}
