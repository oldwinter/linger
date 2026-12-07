package live_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/live"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestLiveNeedsYouInboxBucketsSnoozeResumeAndTerminalReply(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedWaveC1Fixtures()

	now := time.Now().UTC()
	var mu sync.Mutex
	snoozedDec := false
	resumedWorkItem := false
	terminalReplied := ""

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.Path
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you" && r.Method == http.MethodGet {
			mu.Lock()
			isSn := snoozedDec
			isRes := resumedWorkItem
			mu.Unlock()

			dec := map[string]any{
				"decision_id": "dec_live_1",
				"room_id":     "room_ops",
				"room_name":   "Release Ops",
				"snoozed":     isSn,
				"card": map[string]any{
					"card_type":   "decision_requested",
					"decision_id": "dec_live_1",
					"kind":        "ask_user",
					"status":      "pending",
					"title":       "Approve prod rollout",
					"summary":     "Ready to flip traffic",
				},
			}
			if isSn {
				dec["snoozed_until"] = now.Add(time.Hour).Format(time.RFC3339)
			}

			var waiting []map[string]any
			if !isRes {
				waiting = append(waiting, map[string]any{
					"work_item": map[string]any{
						"id":          "wi_wait_live",
						"tenant_id":   srv.TenantID,
						"number":      77,
						"kind":        "task",
						"title":       "Verify staging metrics",
						"state":       "waiting",
						"version":     2,
						"wait_reason": "Waiting on telemetry window",
						"wake_source": "timer",
						"created_at":  now.Format(time.RFC3339),
						"updated_at":  now.Format(time.RFC3339),
					},
					"origin_room_name": "Release Ops",
					"needs_approval":   true,
				})
			}

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"decisions":          []map[string]any{dec},
				"waiting_work_items": waiting,
				"herdr_terminals": []map[string]any{
					{
						"id":              "term_blk_1",
						"computer_id":     "comp_1",
						"computer_name":   "Studio Mac",
						"computer_online": true,
						"address":         "ops:0.1",
						"title":           "Deploy Terminal",
						"status":          "blocked",
						"turn":            7,
						"block_kind":      "approval",
						"block_reason":    "Confirm database migration",
						"tail":            "Apply migration 042? [y/N]",
					},
				},
			})
			return true
		}
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you/snooze" && r.Method == http.MethodPost {
			mu.Lock()
			snoozedDec = true
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.NeedsYouSnoozeResponse{ItemKind: "decision", ItemID: "dec_live_1"})
			return true
		}
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you/unsnooze" && r.Method == http.MethodPost {
			mu.Lock()
			snoozedDec = false
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.NeedsYouSnoozeResponse{ItemKind: "decision", ItemID: "dec_live_1"})
			return true
		}
		if path == "/v0/work-items/wi_wait_live/transitions" && r.Method == http.MethodPost {
			mu.Lock()
			resumedWorkItem = true
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(api.WorkItem{
				ID:        "wi_wait_live",
				TenantID:  srv.TenantID,
				Number:    77,
				Title:     "Verify staging metrics",
				State:     "in_progress",
				Version:   3,
				CreatedAt: now,
				UpdatedAt: now,
			})
			return true
		}
		if path == "/companion/v1/herdr-core/terminal/send" && r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			terminalReplied = fmt.Sprint(body["text"])
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return true
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	var openedTerminalComp string
	ctl := live.NewController(store, live.NavigationHooks{
		OnOpenRoom:      func(string) {},
		OnOpenTerminals: func(compID string) { openedTerminalComp = compID },
	})
	ctl.SelectSegment(live.SegmentInbox)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Needs You bucket renders both pending decision + snooze presets and blocked terminal card.
	if !tt.HasText("Approve prod rollout") || !tt.HasText("1h") || !tt.HasText("Tomorrow") {
		t.Fatalf("expected decision card and snooze preset pills, texts=%v", tt.Texts())
	}
	if !tt.HasText("Deploy Terminal") || !tt.HasText("Confirm database migration") {
		t.Fatalf("expected blocked terminal card in Needs You bucket, texts=%v", tt.Texts())
	}

	// Snooze decision for 1h -> moves out of Needs You into Snoozed bucket.
	if err := tt.Click("1h"); err != nil {
		t.Fatalf("click 1h snooze: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if len(store.Snapshot().SnoozedDecisions) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(store.Snapshot().SnoozedDecisions) != 1 || len(store.Snapshot().PendingDecisions) != 0 {
		t.Fatalf("expected decision moved to SnoozedDecisions, pending=%d snoozed=%d",
			len(store.Snapshot().PendingDecisions), len(store.Snapshot().SnoozedDecisions))
	}
	// Re-layout after the snoozed card disappears so Open Terminal has fresh hit-test bounds.
	tt.Frame()

	// Open Terminal CTA fires navigation hook.
	if err := tt.Click("Open Terminal"); err != nil {
		t.Fatalf("click Open Terminal: %v", err)
	}
	if openedTerminalComp != "comp_1" {
		t.Fatalf("openedTerminalComp = %q, want comp_1", openedTerminalComp)
	}

	// 2. Switch to Snoozed bucket -> verify Unsnooze brings decision back.
	ctl.SelectInboxFilter(live.InboxFilterSnoozed)
	tt.Frame()
	if !tt.HasText("Approve prod rollout") || !tt.HasText("Unsnooze") {
		t.Fatalf("expected snoozed decision and Unsnooze button, texts=%v", tt.Texts())
	}
	if err := tt.Click("Unsnooze"); err != nil {
		t.Fatalf("click Unsnooze: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		if len(store.Snapshot().PendingDecisions) == 1 && len(store.Snapshot().SnoozedDecisions) == 0 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if len(store.Snapshot().PendingDecisions) != 1 {
		t.Fatalf("expected decision unsnoozed back into PendingDecisions")
	}

	// 3. Switch to Waiting bucket -> verify wait_reason, wake_source, Needs Approval pill, and Resume.
	ctl.SelectInboxFilter(live.InboxFilterWaiting)
	tt.Frame()
	if !tt.HasText("Verify staging metrics") || !tt.HasText("Needs approval") {
		t.Fatalf("expected waiting work item with Needs approval pill, texts=%v", tt.Texts())
	}
	if err := tt.Click("Resume"); err != nil {
		t.Fatalf("click Resume: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		mu.Lock()
		ok := resumedWorkItem
		mu.Unlock()
		if ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	gotResumed := resumedWorkItem
	mu.Unlock()
	if !gotResumed {
		t.Fatal("expected Resume CTA to transition waiting work item to in_progress")
	}

	// 4. Switch to Needs You and verify inline reply to blocked terminal.
	ctl.SelectInboxFilter(live.InboxFilterNeedsYou)
	tt.Frame()
	info, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
	if !ok {
		// Scroll down to bring blocked terminal input on screen.
		tt.Scroll(200, 420, 0, 320)
		tt.Frame()
		info, ok = tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
	}
	if !ok {
		t.Fatalf("terminal reply input not found, texts=%v", tt.Texts())
	}
	tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
	tt.Type("yes")
	tt.Frame()
	if err := tt.Click("Send"); err != nil {
		t.Fatalf("click Send: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		mu.Lock()
		rep := terminalReplied
		mu.Unlock()
		if rep != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	gotRep := terminalReplied
	mu.Unlock()
	if gotRep != "yes" {
		t.Fatalf("expected blocked terminal inline reply 'yes', got %q", gotRep)
	}
}

func TestLiveInboxBlockedTerminalLocalizedKindAndDraftPreservedOnFailure(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageZhHans)

	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedWaveC1Fixtures()

	var mu sync.Mutex
	failSend := true
	sendAttempts := 0
	sentText := ""

	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		path := r.URL.Path
		if path == "/v0/tenants/"+srv.TenantID+"/inbox/needs-you" && r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"decisions":          []map[string]any{},
				"waiting_work_items": []map[string]any{},
				"herdr_terminals": []map[string]any{
					{
						"id":              "term_blk_zh",
						"computer_id":     "comp_1",
						"computer_name":   "Studio Mac",
						"computer_online": true,
						"address":         "ops:0.2",
						"title":           "Migration Runner",
						"status":          "blocked",
						"turn":            3,
						"block_kind":      "permission",
						"block_reason":    "Approve schema change",
					},
				},
			})
			return true
		}
		if path == "/companion/v1/herdr-core/terminal/send" && r.Method == http.MethodPost {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			sendAttempts++
			shouldFail := failSend
			if !shouldFail {
				sentText = fmt.Sprint(body["text"])
			}
			mu.Unlock()
			if shouldFail {
				w.WriteHeader(http.StatusServiceUnavailable)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"error": map[string]any{"code": "SERVICE_UNAVAILABLE", "message": "busy"},
				})
				return true
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
			return true
		}
		return false
	})

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	t.Cleanup(store.Disconnect)
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, srv.ValidToken, srv.Fingerprint, false); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	ctl := live.NewController(store, live.NavigationHooks{ShellHandlesOfflineBanner: true})
	ctl.SelectSegment(live.SegmentInbox)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Children(func() {
			ctl.View(c, store.Snapshot())
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. BlockKind must be localized via TerminalBlockKindLabel (never raw "permission").
	if !tt.HasText(i18n.T("terminals.block_kind.permission")) || tt.HasText("permission") {
		t.Fatalf("expected localized zh-Hans block kind pill, texts=%v", tt.Texts())
	}

	// 2. Typing a reply and hitting Send when backend fails MUST preserve the draft.
	info, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
	if !ok {
		t.Fatalf("missing terminal reply input, texts=%v", tt.Texts())
	}
	tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
	tt.Type("approve step 2")
	tt.Frame()

	if err := tt.Click(i18n.T("live.inbox.terminal_reply_btn")); err != nil {
		t.Fatalf("click send: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		mu.Lock()
		attempts := sendAttempts
		mu.Unlock()
		btn, ok := tt.AccessByRole(ui.RoleButton, i18n.T("live.inbox.terminal_reply_btn"))
		if attempts >= 1 && ok && !btn.Disabled {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	infoAfterFail, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
	if !ok || infoAfterFail.Value != "approve step 2" {
		t.Fatalf("expected terminal reply draft preserved after send failure, got ok=%v val=%q", ok, infoAfterFail.Value)
	}

	// 3. Retrying after backend recovers clears the draft on success.
	mu.Lock()
	failSend = false
	mu.Unlock()
	if err := tt.Click(i18n.T("live.inbox.terminal_reply_btn")); err != nil {
		t.Fatalf("retry click send: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		tt.Frame()
		fld, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
		if ok && fld.Value == "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	mu.Lock()
	got := sentText
	mu.Unlock()
	if got != "approve step 2" {
		t.Fatalf("expected sentText='approve step 2', got %q", got)
	}
	fldFinal, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("live.inbox.terminal_reply_a11y"))
	if !ok || fldFinal.Value != "" {
		t.Fatalf("expected terminal reply draft cleared on send success, got ok=%v val=%q", ok, fldFinal.Value)
	}
}
