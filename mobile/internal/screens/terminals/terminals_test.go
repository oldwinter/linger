package terminals_test

import (
	"context"
	"crypto/sha1" //nolint:gosec // RFC 6455 test server handshake
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/herdr"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/screens/terminals"
	"github.com/oldwinter/linger/mobile/internal/state"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

type fakeHerdrBackend struct {
	srv *httptest.Server

	mu            sync.Mutex
	unavailable   bool
	unavailableSt int
	failNextCAS   bool
	terminals     []herdr.Terminal
	machines      []herdr.MachineView
	templates     []herdr.TemplateInfo
	screenByAddr  map[string]herdr.ReadResult
	sentReqs      []herdr.SendRequest
	keysReqs      []herdr.KeysRequest
	launchReqs    []herdr.LaunchRequest
	interruptReqs []herdr.InterruptRequest
	killAddrs     []string
	removedAddrs  []string
}

func newFakeHerdrBackend(t *testing.T) *fakeHerdrBackend {
	t.Helper()
	exitZero := 0
	prog68 := 68.0
	fb := &fakeHerdrBackend{
		terminals: []herdr.Terminal{
			{
				Address: "vps/t7",
				Name:    "deploy-claude",
				State:   "live",
				Turn:    4,
				Status: &herdr.OSCStatus{
					State: "blocked",
					Msg:   "Approve running database migration?",
					App:   "claude",
				},
				Cwd:    "/srv/linger",
				Keep:   true,
				Labels: map[string]string{"linger.room": "release-ops", "linger.work_item": "WI-108"},
			},
			{
				Address: "t1",
				Name:    "lead-codex",
				State:   "live",
				Turn:    9,
				Status: &herdr.OSCStatus{
					State:    "working",
					Msg:      "Running go test across mobile packages",
					App:      "codex",
					Progress: &prog68,
				},
				Cwd:    "/Users/dev/linger",
				Keep:   true,
				Labels: map[string]string{"linger.room": "mobile-dev"},
			},
			{
				Address: "t2",
				Name:    "lint-helper",
				Parent:  "t1",
				State:   "live",
				Status: &herdr.OSCStatus{
					State: "working",
					Msg:   "Checking i18n catalog parity",
					App:   "codex",
				},
				Cwd: "/Users/dev/linger/mobile",
			},
			{
				Address:  "t9",
				Name:     "old-build",
				State:    "finished",
				ExitCode: &exitZero,
				Agent:    "zsh",
				Cwd:      "/Users/dev/linger",
			},
		},
		machines: []herdr.MachineView{
			{Name: "vps", State: "connected", Version: "0.1.21"},
		},
		templates: []herdr.TemplateInfo{
			{Name: "reviewer", Description: "Code reviewer template", Agent: "claude"},
			{Name: "builder", Description: "Go build and test runner", Agent: "codex"},
		},
		screenByAddr: map[string]herdr.ReadResult{
			"vps/t7": {
				Text:     "$ migrate up\nApply 2 pending migrations? [y/N]",
				Complete: true,
				How:      "history",
			},
			"t1": {
				Text:     "$ go test -race ./...\nok github.com/oldwinter/linger/mobile/internal/herdr",
				Complete: true,
				How:      "history",
			},
			"t9": {
				Text:     "Build succeeded.\nProcess exited with code 0.",
				Complete: true,
				How:      "history",
			},
		},
	}

	fb.srv = httptest.NewServer(http.HandlerFunc(fb.handle))
	t.Cleanup(fb.srv.Close)
	return fb
}

func (fb *fakeHerdrBackend) handle(w http.ResponseWriter, r *http.Request) {
	fb.mu.Lock()
	unavail := fb.unavailable
	unavailSt := fb.unavailableSt
	fb.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	if unavail {
		if unavailSt == 0 {
			unavailSt = http.StatusServiceUnavailable
		}
		w.WriteHeader(unavailSt)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"error": map[string]any{"code": "HERDR_UNAVAILABLE", "message": "herdr-core is not running"},
		})
		return
	}

	path := r.URL.Path
	switch {
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/status"):
		fb.mu.Lock()
		live, fin, blocked, working := 0, 0, 0, 0
		for _, term := range fb.terminals {
			if term.IsFinished() {
				fin++
			} else {
				live++
			}
			if term.IsBlocked() {
				blocked++
			}
			if term.IsWorking() {
				working++
			}
		}
		machines := append([]herdr.MachineView(nil), fb.machines...)
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.CoreStatus{
			Available:     true,
			Version:       "0.1.21",
			CoreID:        "core_mac",
			CoreName:      "Studio Mac",
			LiveCount:     live,
			FinishedCount: fin,
			BlockedCount:  blocked,
			WorkingCount:  working,
			Machines:      machines,
		})
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/terminals"):
		fb.mu.Lock()
		res := herdr.ListTerminalsResult{
			Terminals: append([]herdr.Terminal(nil), fb.terminals...),
			Machines:  append([]herdr.MachineView(nil), fb.machines...),
		}
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(res)
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/terminal"):
		addr := r.URL.Query().Get("address")
		fb.mu.Lock()
		var found *herdr.Terminal
		for i := range fb.terminals {
			if fb.terminals[i].Address == addr {
				cp := fb.terminals[i]
				found = &cp
				break
			}
		}
		fb.mu.Unlock()
		if found == nil {
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "TERMINAL_NOT_FOUND", "message": "terminal not found"},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"terminal": found})
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/terminal/read"):
		addr := r.URL.Query().Get("address")
		fb.mu.Lock()
		res, ok := fb.screenByAddr[addr]
		fb.mu.Unlock()
		if !ok {
			res = herdr.ReadResult{Text: "$ ready", Complete: true, How: "screen"}
		}
		_ = json.NewEncoder(w).Encode(res)
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/herdr-core/terminals"):
		var req herdr.LaunchRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		addr := "t10"
		if req.On != "" {
			addr = req.On + "/t10"
		}
		created := herdr.Terminal{
			Address:  addr,
			Name:     req.Name,
			Template: req.Template,
			Cwd:      req.Cwd,
			Keep:     req.Keep,
			Labels:   req.Labels,
			State:    "live",
			Status:   &herdr.OSCStatus{State: "working", Msg: req.Task, App: "claude"},
		}
		fb.mu.Lock()
		fb.launchReqs = append(fb.launchReqs, req)
		fb.terminals = append(fb.terminals, created)
		fb.screenByAddr[addr] = herdr.ReadResult{Text: "$ launched " + addr, Complete: true, How: "screen"}
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"terminal": created})
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/herdr-core/terminal/send"):
		var req herdr.SendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		fb.mu.Lock()
		fb.sentReqs = append(fb.sentReqs, req)
		failCAS := fb.failNextCAS
		fb.failNextCAS = false
		if !failCAS {
			for i := range fb.terminals {
				if fb.terminals[i].Address == req.Address {
					fb.terminals[i].Status = &herdr.OSCStatus{State: "working", Msg: "Resumed after reply", App: fb.terminals[i].EffectiveApp()}
					break
				}
			}
		}
		fb.mu.Unlock()
		if failCAS {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{"code": "STATUS_MISMATCH", "message": "not blocked"},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(herdr.SendResult{OK: true, Sent: true, Address: req.Address})
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/herdr-core/terminal/keys"):
		var req herdr.KeysRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		fb.mu.Lock()
		fb.keysReqs = append(fb.keysReqs, req)
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.KeysResult{OK: true, Address: req.Address, Keys: req.Keys})
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/herdr-core/terminal/interrupt"):
		var req herdr.InterruptRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		fb.mu.Lock()
		fb.interruptReqs = append(fb.interruptReqs, req)
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.InterruptResult{OK: true, Address: req.Address, Effect: "idle"})
	case r.Method == http.MethodPost && strings.HasSuffix(path, "/herdr-core/terminal/kill"):
		var req herdr.KillRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		fb.mu.Lock()
		fb.killAddrs = append(fb.killAddrs, req.Address)
		for i := range fb.terminals {
			if fb.terminals[i].Address == req.Address {
				fb.terminals[i].State = "finished"
				fb.terminals[i].Status = nil
				break
			}
		}
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.KillResult{OK: true, Address: req.Address, State: "finished"})
	case r.Method == http.MethodDelete && strings.HasSuffix(path, "/herdr-core/terminal"):
		addr := r.URL.Query().Get("address")
		fb.mu.Lock()
		fb.removedAddrs = append(fb.removedAddrs, addr)
		kept := fb.terminals[:0]
		for _, term := range fb.terminals {
			if term.Address != addr {
				kept = append(kept, term)
			}
		}
		fb.terminals = kept
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(herdr.RemoveResult{OK: true, Address: addr, Removed: true})
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/templates"):
		fb.mu.Lock()
		tpls := append([]herdr.TemplateInfo(nil), fb.templates...)
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"templates": tpls})
	case r.Method == http.MethodGet && strings.HasSuffix(path, "/herdr-core/machines"):
		fb.mu.Lock()
		ms := append([]herdr.MachineView(nil), fb.machines...)
		fb.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"machines": ms})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func newTestTerminalsScreen(t *testing.T, fb *fakeHerdrBackend) (*terminals.Screen, func(string) bool) {
	t.Helper()
	cl, err := herdr.NewClient(herdr.ClientConfig{
		BaseURL:        fb.srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_test",
		AllowPlainHTTP: true,
		ComputerID:     "comp_mac_1",
	})
	if err != nil {
		t.Fatalf("herdr.NewClient: %v", err)
	}
	var (
		toastMu sync.Mutex
		toasts  []string
	)
	scr := terminals.New(terminals.Deps{
		Client: cl,
		Computers: []api.LocalComputer{
			{ComputerID: "comp_mac_1", DisplayName: "Studio Mac", Status: "online"},
			{ComputerID: "comp_linux_2", DisplayName: "Build Box", Status: "offline"},
		},
		OnOpenConnect: func() {},
		ShowToast: func(msg string) {
			toastMu.Lock()
			toasts = append(toasts, msg)
			toastMu.Unlock()
		},
	})
	t.Cleanup(scr.Close)
	scr.Refresh(context.Background())
	hasToast := func(substr string) bool {
		toastMu.Lock()
		defer toastMu.Unlock()
		return strings.Contains(strings.Join(toasts, " | "), substr)
	}
	return scr, hasToast
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	if timeout < 10*time.Second {
		timeout = 10 * time.Second
	}
	deadline := time.Now().Add(timeout)
	for i := 0; i < 2 || time.Now().Before(deadline); i++ {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for condition")
}

func settle(tt *ui.Tester) {
	tt.Frame()
	tt.Advance(600 * time.Millisecond)
	tt.Frame()
}

func TestTerminalsOverviewBlockedInboxFiltersHierarchyAndThemes(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	if scr.BlockedCount() != 1 {
		t.Fatalf("BlockedCount = %d, want 1", scr.BlockedCount())
	}

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		for _, vp := range testutil.StandardMobileViewports {
			for _, dark := range []bool{false, true} {
				mode := "light"
				if dark {
					mode = "dark"
				}
				t.Run(string(lang)+"_"+vp.Name+"_"+mode, func(t *testing.T) {
					tt := testutil.NewPhoneTester(func(c *ui.Context) {
						if dark {
							c.SetTheme(theme.TownDark())
						} else {
							c.SetTheme(theme.TownLight())
						}
						scr.View(c)
					}, vp)
					tt.Frame()

					if !tt.HasText("deploy-claude") || !tt.HasText("Approve running database migration?") {
						t.Fatalf("expected blocked priority inbox item, texts=%v", tt.Texts())
					}
					if !tt.HasText("Studio Mac") || !tt.HasText("vps") {
						t.Fatalf("expected computer picker and SSH machine chips, texts=%v", tt.Texts())
					}

					// Scroll down to verify hierarchical sub-agent and Room/Work Item labels.
					tt.Scroll(160, 420, 0, 320)
					tt.Frame()
					joined := strings.Join(tt.Texts(), " ")
					if !strings.Contains(joined, "lead-codex") && !strings.Contains(joined, "release-ops") {
						t.Fatalf("expected live terminals and linger labels in list, texts=%v", tt.Texts())
					}
				})
			}
		}
	}

	// Verify machine filter & status filter interactions in English.
	i18n.SetPreference(config.LanguageEN)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Filter to Local machine: remote vps/t7 disappears, local t1 + child t2 stay visible.
	if err := tt.Click("Machine Local"); err != nil {
		t.Fatalf("click Machine Local: %v", err)
	}
	tt.Frame()
	if tt.HasText("Approve running database migration?") {
		t.Fatal("expected vps blocked banner hidden when filtered to Local")
	}
	if !tt.HasText("lead-codex") || !tt.HasText("lint-helper") {
		t.Fatalf("expected local parent and child sub-agent visible, texts=%v", tt.Texts())
	}
	if !tt.HasText("\u21b3 Sub-agent of t1") {
		t.Fatalf("expected sub-agent hierarchy badge, texts=%v", tt.Texts())
	}

	// Filter to Done: only finished t9 remains.
	if err := tt.Click("Done"); err != nil {
		t.Fatalf("click Done status filter: %v", err)
	}
	tt.Frame()
	if !tt.HasText("old-build") || tt.HasText("lead-codex") {
		t.Fatalf("expected only finished terminal under Done filter, texts=%v", tt.Texts())
	}
}

func TestTerminalsBlockedQuickKeysCASReplyAndConflict(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	fb := newFakeHerdrBackend(t)
	scr, hasToast := newTestTerminalsScreen(t, fb)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// 1. Tap quick key "y" in blocked inbox -> POST .../terminal/keys.
	if err := tt.Click("y"); err != nil {
		t.Fatalf("click quick key y: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.keysReqs) == 1
	})
	fb.mu.Lock()
	if fb.keysReqs[0].Address != "vps/t7" || len(fb.keysReqs[0].Keys) != 1 || fb.keysReqs[0].Keys[0] != "y" {
		t.Fatalf("unexpected keys req: %+v", fb.keysReqs[0])
	}
	fb.mu.Unlock()

	// 2. CAS conflict first: type reply and trigger 409 STATUS_MISMATCH.
	fb.mu.Lock()
	fb.failNextCAS = true
	fb.mu.Unlock()

	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		info, ok := tt.AccessByRole(ui.RoleTextField, "Reply to deploy-claude")
		return ok && !info.Disabled
	})
	info, ok := tt.AccessByRole(ui.RoleTextField, "Reply to deploy-claude")
	if !ok {
		t.Fatalf("missing blocked reply text field, nodes=%v", tt.Texts())
	}
	tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
	tt.Type("approve migration")
	tt.Frame()
	if err := tt.Click("Send"); err != nil {
		t.Fatalf("click Send blocked reply: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.sentReqs) == 1
	})
	fb.mu.Lock()
	casReq := fb.sentReqs[0]
	fb.mu.Unlock()
	if casReq.Address != "vps/t7" || casReq.Text != "approve migration" || casReq.If != "blocked" || !casReq.Force {
		t.Fatalf("expected CAS blocked send with if=blocked & force=true, got %+v", casReq)
	}
	if casReq.Turn == nil || *casReq.Turn != 4 {
		t.Fatalf("expected CAS blocked send with turn=4, got %+v", casReq.Turn)
	}
	waitUntil(t, 2*time.Second, func() bool {
		return hasToast("no longer blocked")
	})

	// 3. Retry Send once enabled -> succeeds and clears blocked state!
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		btn, ok := tt.AccessByRole(ui.RoleButton, "Send")
		return ok && !btn.Disabled
	})
	if err := tt.Click("Send"); err != nil {
		t.Fatalf("click retry Send: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return scr.BlockedCount() == 0
	})
}

func TestTerminalsDetailLiveReaderControlBarAndConfirmations(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Open vps/t7 detail via Inspect button.
	if err := tt.Click("Inspect"); err != nil {
		t.Fatalf("click Inspect: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("$ migrate up\nApply 2 pending migrations? [y/N]")
	})

	// Toggle Live attach -> backend returns 404 on /attach -> automatically enters Auto Poll mode!
	if err := tt.Click("Live"); err != nil {
		t.Fatalf("click Live attach toggle: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Auto Poll")
	})

	// Send a non-destructive quick key (Esc) immediately.
	if err := tt.Click("Esc"); err != nil {
		t.Fatalf("click Esc: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.keysReqs) == 1 && fb.keysReqs[0].Keys[0] == "esc"
	})

	// Quick-key Ctrl+C must route through Interrupt confirmation ActionSheet (no accidental graze kill).
	if err := tt.Click("Ctrl+C"); err != nil {
		t.Fatalf("click Ctrl+C: %v", err)
	}
	settle(tt)
	if !tt.HasText("Interrupt Terminal") {
		t.Fatalf("expected Ctrl+C to open Interrupt confirmation ActionSheet, texts=%v", tt.Texts())
	}
	fb.mu.Lock()
	if len(fb.interruptReqs) != 0 || len(fb.keysReqs) != 1 {
		t.Fatalf("Ctrl+C dispatched before confirmation: keys=%+v interrupts=%+v", fb.keysReqs, fb.interruptReqs)
	}
	fb.mu.Unlock()
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("cancel Ctrl+C confirmation: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		return !tt.HasText("Interrupt Terminal")
	})

	// Type and send a prompt from the bottom command bar.
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		info, ok := tt.AccessByRole(ui.RoleTextField, "Terminal prompt input")
		return ok && !info.Disabled
	})
	promptInfo, ok := tt.AccessByRole(ui.RoleTextField, "Terminal prompt input")
	if !ok {
		t.Fatal("missing Terminal prompt input in detail view")
	}
	tt.ClickAt(promptInfo.Bounds.X+promptInfo.Bounds.W/2, promptInfo.Bounds.Y+promptInfo.Bounds.H/2)
	tt.Type("status --short")
	tt.Frame()
	if err := tt.Click("Send"); err != nil {
		t.Fatalf("click detail Send: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.sentReqs) == 1 && fb.sentReqs[0].Text == "status --short"
	})
	// Wait for the async delivery notice banner and post-send refresh to finish
	// laying out so header height changes cannot shift Scroll mid-click.
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Delivered to deploy-claude") && tt.HasText("Working")
	})
	tt.Frame()

	// Verify quick keys and prompt dock satisfy >=44pt touch target height.
	for _, label := range []string{"Enter", "Esc", "Ctrl+C", "y", "n", "Interrupt", "Kill"} {
		btn, ok := tt.AccessByRole(ui.RoleButton, label)
		if !ok {
			t.Fatalf("missing detail button %q, texts=%v", label, tt.Texts())
		}
		if btn.Bounds.H < 43.5 {
			t.Fatalf("detail button %q height %.2f < 44pt", label, btn.Bounds.H)
		}
	}

	// Verify Wrap/Scroll toggle and Jump-to-Bottom controls work cleanly.
	if err := tt.Click("Scroll"); err != nil {
		t.Fatalf("click Scroll/Wrap toggle: %v", err)
	}
	tt.Frame()
	if !tt.HasText("Wrap") {
		t.Fatalf("expected Wrap mode label after toggle, texts=%v", tt.Texts())
	}
	if err := tt.Click("Bottom"); err != nil {
		t.Fatalf("click Bottom jump button: %v", err)
	}
	tt.Frame()

	// Click Interrupt -> ActionSheet confirmation opens; Cancel keeps running, Confirm sends interrupt!
	if err := tt.Click("Interrupt"); err != nil {
		t.Fatalf("click Interrupt: %v", err)
	}
	settle(tt)
	if !tt.HasText("Interrupt Terminal") {
		t.Fatalf("expected Interrupt confirmation ActionSheet, texts=%v", tt.Texts())
	}
	fb.mu.Lock()
	if len(fb.interruptReqs) != 0 {
		t.Fatalf("interrupt fired before confirmation: %+v", fb.interruptReqs)
	}
	fb.mu.Unlock()
	if err := tt.Click("Interrupt Terminal"); err != nil {
		t.Fatalf("click Interrupt Terminal confirm: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.interruptReqs) == 1 && fb.interruptReqs[0].Address == "vps/t7" && !tt.HasText("Interrupt Terminal")
	})

	// Click Kill -> confirmation sheet appears -> confirm Kill Terminal.
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		btn, ok := tt.AccessByRole(ui.RoleButton, "Kill")
		return ok && !btn.Disabled
	})
	if err := tt.Click("Kill"); err != nil {
		t.Fatalf("click Kill: %v", err)
	}
	settle(tt)
	if !tt.HasText("Kill Terminal") {
		t.Fatalf("expected Kill confirmation dialog, texts=%v", tt.Texts())
	}
	if err := tt.Click("Kill Terminal"); err != nil {
		t.Fatalf("click Kill Terminal confirm: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.killAddrs) == 1 && fb.killAddrs[0] == "vps/t7"
	})

	// Once killed (finished), Remove button appears and is enabled -> confirm Remove Terminal -> returns to overview!
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		btn, ok := tt.AccessByRole(ui.RoleButton, "Remove")
		return ok && !btn.Disabled
	})
	if err := tt.Click("Remove"); err != nil {
		t.Fatalf("click Remove: %v", err)
	}
	settle(tt)
	if err := tt.Click("Remove Terminal"); err != nil {
		t.Fatalf("click Remove Terminal confirm: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		fb.mu.Lock()
		removed := len(fb.removedAddrs) == 1 && fb.removedAddrs[0] == "vps/t7"
		fb.mu.Unlock()
		return removed && tt.HasText("+ Launch")
	})
}

func TestTerminalsQuickLaunchSheetTemplateAndCustomCommand(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Open Quick Launch sheet.
	if err := tt.Click("+ Launch"); err != nil {
		t.Fatalf("click + Launch: %v", err)
	}
	settle(tt)
	if !tt.HasText("Quick Launch") || !tt.HasText("reviewer") {
		t.Fatalf("expected Quick Launch sheet with templates, texts=%v", tt.Texts())
	}

	// Select remote machine vps and launch reviewer template.
	if err := tt.Click("vps"); err != nil {
		t.Fatalf("select target machine vps: %v", err)
	}
	tt.Frame()
	if info, ok := tt.AccessByRole(ui.RoleTextField, "Task / Prompt (optional)"); ok {
		tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
		tt.Type("Audit mobile client")
		tt.Frame()
	}
	if err := tt.Click("Launch Terminal"); err != nil {
		t.Fatalf("click Launch Terminal: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.launchReqs) == 1
	})
	fb.mu.Lock()
	launched := fb.launchReqs[0]
	fb.mu.Unlock()
	if launched.Template != "reviewer" || launched.On != "vps" || !launched.Keep || launched.Labels["linger.origin"] != "mobile" {
		t.Fatalf("unexpected launch request: %+v", launched)
	}

	// Wait until Quick Launch sheet dismiss animation completes and detail view is interactive.
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		return tt.HasText("Interrupt") && !tt.HasText("Quick Launch")
	})
	// Exit detail (in Shell, the single top-bar Back chevron pops /live/terminals/{address}).
	scr.ExitDetail()
	settle(tt)
	if err := tt.Click("+ Launch"); err != nil {
		t.Fatalf("reopen + Launch: %v", err)
	}
	settle(tt)
	if err := tt.Click("Command"); err != nil {
		t.Fatalf("switch launch mode to Command: %v", err)
	}
	tt.Frame()
	cmdInfo, ok := tt.AccessByRole(ui.RoleTextField, "Command")
	if !ok {
		t.Fatalf("missing Command text field, texts=%v", tt.Texts())
	}
	tt.ClickAt(cmdInfo.Bounds.X+cmdInfo.Bounds.W/2, cmdInfo.Bounds.Y+cmdInfo.Bounds.H/2)
	tt.Type("go test ./...")
	tt.Frame()
	if err := tt.Click("Local"); err != nil {
		t.Fatalf("select Local target machine: %v", err)
	}
	tt.Frame()
	if err := tt.Click("Launch Terminal"); err != nil {
		t.Fatalf("click Launch Terminal (custom command): %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.launchReqs) == 2
	})
	fb.mu.Lock()
	cmdLaunch := fb.launchReqs[1]
	fb.mu.Unlock()
	if cmdLaunch.Line != "go test ./..." || cmdLaunch.On != "" || !cmdLaunch.Keep || cmdLaunch.Labels["linger.origin"] != "mobile" {
		t.Fatalf("unexpected custom command launch request: %+v", cmdLaunch)
	}
}

func TestTerminalsGracefulUnavailableAndOfflineStates(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)

	// 1. Unpaired / nil client renders calm connect prompt without panicking.
	unpaired := terminals.New(terminals.Deps{})
	defer unpaired.Close()
	ttUnpaired := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		unpaired.View(c)
	}, testutil.StandardMobileViewports[1])
	ttUnpaired.Frame()
	if !ttUnpaired.HasText("Connect a Host for Terminals") {
		t.Fatalf("expected unpaired connect state, texts=%v", ttUnpaired.Texts())
	}

	// 2. Backend returning 503/404 renders Live Terminals Unavailable with Retry and Check Host Connection.
	fb := newFakeHerdrBackend(t)
	fb.mu.Lock()
	fb.unavailable = true
	fb.unavailableSt = http.StatusNotFound
	fb.mu.Unlock()

	openConnectCalled := false
	clUnavail, err := herdr.NewClient(herdr.ClientConfig{
		BaseURL:        fb.srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_test",
		AllowPlainHTTP: true,
		ComputerID:     "comp_mac_1",
	})
	if err != nil {
		t.Fatalf("herdr.NewClient: %v", err)
	}
	scr := terminals.New(terminals.Deps{
		Client: clUnavail,
		Computers: []api.LocalComputer{
			{ComputerID: "comp_mac_1", DisplayName: "Studio Mac", Status: "online"},
			{ComputerID: "comp_linux_2", DisplayName: "Build Box", Status: "offline"},
		},
		OnOpenConnect: func() { openConnectCalled = true },
	})
	t.Cleanup(scr.Close)
	scr.Refresh(context.Background())

	ttUnavail := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	ttUnavail.Frame()
	if !ttUnavail.HasText("Remote Terminals Unavailable") || !ttUnavail.HasText("Retry") || !ttUnavail.HasText("Check Host Connection") {
		t.Fatalf("expected friendly unavailable empty state with Check Host Connection, texts=%v", ttUnavail.Texts())
	}
	if err := ttUnavail.Click("Check Host Connection"); err != nil {
		t.Fatalf("click Check Host Connection: %v", err)
	}
	if !openConnectCalled {
		t.Fatal("expected Check Host Connection button to invoke OnOpenConnect")
	}

	// 3. Switching to offline computer renders offline explanation cleanly.
	scr.SelectComputer("comp_linux_2")
	waitUntil(t, 2*time.Second, func() bool {
		ttUnavail.Frame()
		return ttUnavail.HasText("This Local Computer is currently offline. Retry once it reconnects.")
	})
}

func TestTerminalsContrastTouchTargetsAndFoldables(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})

	compositeOver := func(fg, bg ui.Color) ui.Color {
		a := float64(fg.A) / 255.0
		if a >= 1 {
			return fg
		}
		blend := func(c1, c2 uint8) uint8 {
			return uint8(math.Round(float64(c1)*a + float64(c2)*(1-a)))
		}
		return ui.Color{R: blend(fg.R, bg.R), G: blend(fg.G, bg.G), B: blend(fg.B, bg.B), A: 255}
	}
	relLum := func(c ui.Color) float64 {
		lin := func(v uint8) float64 {
			s := float64(v) / 255.0
			if s <= 0.03928 {
				return s / 12.92
			}
			return math.Pow((s+0.055)/1.055, 2.4)
		}
		return 0.2126*lin(c.R) + 0.7152*lin(c.G) + 0.0722*lin(c.B)
	}
	contrast := func(fg, bg ui.Color) float64 {
		l1, l2 := relLum(fg), relLum(bg)
		if l1 < l2 {
			l1, l2 = l2, l1
		}
		return (l1 + 0.05) / (l2 + 0.05)
	}

	// 1. Verify WCAG AA (>=4.5:1) contrast on terminal plate and disabled controls in Light & Dark.
	for _, tc := range []struct {
		name string
		th   *ui.Theme
	}{
		{"TownLight", theme.TownLight()},
		{"TownDark", theme.TownDark()},
	} {
		pc := theme.TerminalPlateColors(tc.th)
		pairs := []struct {
			label  string
			fg, bg ui.Color
		}{
			{"plate ink on bg", pc.Ink, pc.Bg},
			{"plate ink on header", pc.Ink, pc.HeaderBg},
			{"plate ink on pill", pc.Ink, pc.PillBg},
			{"plate muted on bg", pc.Muted, pc.Bg},
			{"plate muted on header", pc.Muted, pc.HeaderBg},
		}
		for _, p := range pairs {
			r := contrast(compositeOver(p.fg, p.bg), p.bg)
			if r < 4.5 {
				t.Errorf("%s %s contrast %.2f:1 < 4.5:1", tc.name, p.label, r)
			}
		}
		disBg, disFg, _ := terminals.DisabledButtonColors(tc.th)
		effBg := compositeOver(disBg, tc.th.Surface)
		effFg := compositeOver(disFg, effBg)
		if r := contrast(effFg, effBg); r < 4.5 {
			t.Errorf("%s disabled button contrast %.2f:1 < 4.5:1", tc.name, r)
		}
	}

	// 2. Verify Blocked Inbox >=44pt quick keys, progress percentage, and zero clipping across foldables.
	i18n.SetPreference(config.LanguageEN)
	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	for _, label := range []string{"Enter", "Esc", "y", "n"} {
		btn, ok := tt.AccessByRole(ui.RoleButton, label)
		if !ok {
			t.Fatalf("missing blocked quick key %q", label)
		}
		if btn.Bounds.H < 43.5 || btn.Bounds.W < 43.5 {
			t.Fatalf("blocked quick key %q bounds %.2fx%.2f < 44x44pt", label, btn.Bounds.W, btn.Bounds.H)
		}
	}
	if !tt.HasText("68%") {
		t.Fatalf("expected working progress percentage 68%% visible, texts=%v", tt.Texts())
	}

	for _, vp := range testutil.FoldableViewports {
		t.Run(vp.Name, func(t *testing.T) {
			testutil.ResizeViewport(tt, vp)
			tt.Frame()
			if tt.Image() == nil {
				t.Fatalf("nil image on foldable %s", vp.Name)
			}
			if !tt.HasText("deploy-claude") || !tt.HasText("lead-codex") {
				t.Fatalf("expected blocked and working cards on foldable %s, texts=%v", vp.Name, tt.Texts())
			}
		})
	}
}

func TestTerminalsBlockedKindPillRendering(t *testing.T) {
	i18n.SetPreference(config.LanguageEN)
	fb := newFakeHerdrBackend(t)
	fb.mu.Lock()
	fb.terminals[0].Status.Kind = "permission"
	fb.mu.Unlock()

	scr, _ := newTestTerminalsScreen(t, fb)
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()
	if !tt.HasText("Permission") {
		t.Fatalf("expected Permission block-kind pill on blocked terminal card, texts=%v", tt.Texts())
	}
}

func TestTerminalsScreenCompanionWiringLiveWSStatusNullAndTerminalClosed(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	var (
		mu              sync.Mutex
		wastedAPIv1Hits []string
		wsPaths         []string
		termFinished    bool
	)
	sendClearStatus := make(chan struct{}, 1)
	sendTermClosed := make(chan struct{}, 1)

	writeFrame := func(w io.Writer, opcode byte, payload []byte) {
		var hdr [4]byte
		hdr[0] = 0x80 | opcode
		n := len(payload)
		if n < 126 {
			hdr[1] = byte(n)
			_, _ = w.Write(hdr[:2])
		} else {
			hdr[1] = 126
			binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
			_, _ = w.Write(hdr[:4])
		}
		_, _ = w.Write(payload)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/v1/") {
			mu.Lock()
			wastedAPIv1Hits = append(wastedAPIv1Hits, r.Method+" "+r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch {
		case r.URL.Path == "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"alex@linger.dev","display_name":"Alex","created_at":"` + now + `"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex","created_at":"` + now + `"}]}`))
		case r.URL.Path == "/companion/v1/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"host_id":"host_1","host_name":"Studio Mac","computer_id":"comp_local_1","daemon_connection":"online","runtime_state":"ready","paired_devices_count":1}`))
		case r.URL.Path == "/v0/tenants/ten_1/local-computers":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[{"computer_id":"comp_local_1","display_name":"Studio Mac","status":"online"}]}`))
		case r.URL.Path == "/v0/tenants/ten_1/rooms" || r.URL.Path == "/v0/tenants/ten_1/work-items" || r.URL.Path == "/v0/tenants/ten_1/me/pocket-notes":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		case r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte(": keepalive\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		case r.URL.Path == "/companion/v1/herdr-core/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(herdr.CoreStatus{Available: true, Version: "0.1.22", LiveCount: 1, BlockedCount: 1})
		case r.URL.Path == "/companion/v1/herdr-core/terminals":
			w.Header().Set("Content-Type", "application/json")
			mu.Lock()
			fin := termFinished
			mu.Unlock()
			term := herdr.Terminal{
				Address: "t1",
				Name:    "companion-agent",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "blocked", Kind: "permission", Msg: "Run deploy script?"},
			}
			if fin {
				exitZero := 0
				term.State = "finished"
				term.Status = nil
				term.ExitCode = &exitZero
			}
			_ = json.NewEncoder(w).Encode(herdr.ListTerminalsResult{Terminals: []herdr.Terminal{term}})
		case r.URL.Path == "/companion/v1/herdr-core/terminal":
			w.Header().Set("Content-Type", "application/json")
			mu.Lock()
			fin := termFinished
			mu.Unlock()
			term := herdr.Terminal{
				Address: "t1",
				Name:    "companion-agent",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "blocked", Kind: "permission", Msg: "Run deploy script?"},
			}
			if fin {
				exitZero := 0
				term.State = "finished"
				term.Status = nil
				term.ExitCode = &exitZero
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"terminal": term})
		case r.URL.Path == "/companion/v1/herdr-core/terminal/read":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(herdr.ReadResult{Text: "$ ./deploy.sh\nProceed?", Complete: true, How: "screen"})
		case r.URL.Path == "/companion/v1/herdr-core/machines":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"machines":[]}`))
		case r.URL.Path == "/companion/v1/herdr-core/templates":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"templates":[]}`))
		case r.URL.Path == "/companion/v1/herdr-core/attach":
			mu.Lock()
			wsPaths = append(wsPaths, r.URL.Path)
			mu.Unlock()
			key := r.Header.Get("Sec-WebSocket-Key")
			h := sha1.New() //nolint:gosec // RFC 6455 test server handshake
			_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
			accept := base64.StdEncoding.EncodeToString(h.Sum(nil))
			hj, ok := w.(http.Hijacker)
			if !ok {
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
				"Upgrade: websocket\r\n" +
				"Connection: Upgrade\r\n" +
				"Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
			_ = rw.Flush()
			writeFrame(rw, 0x1, []byte(`{"type":"attached","cols":80,"rows":28,"observe":false}`))
			writeFrame(rw, 0x2, []byte("live stream line\n"))
			_ = rw.Flush()

			select {
			case <-sendClearStatus:
			case <-time.After(5 * time.Second):
				return
			}
			writeFrame(rw, 0x1, []byte(`{"type":"status","status":null}`))
			_ = rw.Flush()

			select {
			case <-sendTermClosed:
			case <-time.After(5 * time.Second):
				return
			}
			mu.Lock()
			termFinished = true
			mu.Unlock()
			writeFrame(rw, 0x1, []byte(`{"type":"closed","reason":"terminal_closed"}`))
			_ = rw.Flush()
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, "lmc_screen_ws", "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	// Exact production shell.go wiring: Store != nil, Client == nil.
	scr := terminals.New(terminals.Deps{Store: store})
	defer scr.Close()
	scr.Refresh(context.Background())

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Open detail view & start Live WS attach.
	if err := tt.Click("Inspect"); err != nil {
		t.Fatalf("click Inspect: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Run deploy script?")
	})
	if err := tt.Click("Live"); err != nil {
		t.Fatalf("click Live: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Live WS") && tt.HasText("Control")
	})

	// Trigger status:null -> blocked approval banner must clear automatically.
	sendClearStatus <- struct{}{}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return !tt.HasText("Run deploy script?")
	})

	// Trigger terminal_closed -> Live WS must transition to Snapshot (disconnected), Control toggle hidden, Remove shown.
	sendTermClosed <- struct{}{}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Snapshot") && !tt.HasText("Live WS") && !tt.HasText("Control") && !tt.HasText("Pause") && tt.HasText("Remove")
	})

	mu.Lock()
	defer mu.Unlock()
	if len(wastedAPIv1Hits) != 0 {
		t.Fatalf("Companion mode wasted /api/v1 HTTP/WS calls: %v", wastedAPIv1Hits)
	}
	if len(wsPaths) != 1 || wsPaths[0] != "/companion/v1/herdr-core/attach" {
		t.Fatalf("expected single WS attach on /companion/v1/herdr-core/attach, got %v", wsPaths)
	}
}

func TestTerminalsScreenCoreDisconnectedDoesNotMarkFinishedOrLeakAfterClose(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	var (
		readCount atomic.Int64
		wsDials   atomic.Int64
	)
	sendCoreDisconnected := make(chan struct{}, 1)

	writeFrame := func(w io.Writer, opcode byte, payload []byte) {
		var hdr [4]byte
		hdr[0] = 0x80 | opcode
		n := len(payload)
		if n < 126 {
			hdr[1] = byte(n)
			_, _ = w.Write(hdr[:2])
		} else {
			hdr[1] = 126
			binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
			_, _ = w.Write(hdr[:4])
		}
		_, _ = w.Write(payload)
	}

	now := time.Now().UTC().Format(time.RFC3339)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v0/me":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"account":{"id":"acc_1","email":"alex@linger.dev","display_name":"Alex","created_at":"` + now + `"},"actors":[{"id":"act_1","tenant_id":"ten_1","kind":"human","display_name":"Alex","created_at":"` + now + `"}]}`))
		case r.URL.Path == "/companion/v1/status":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"host_id":"host_1","host_name":"Studio Mac","computer_id":"comp_local_1","daemon_connection":"online","runtime_state":"ready","paired_devices_count":1}`))
		case r.URL.Path == "/v0/tenants/ten_1/local-computers":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[{"computer_id":"comp_local_1","display_name":"Studio Mac","status":"online"}]}`))
		case r.URL.Path == "/v0/tenants/ten_1/rooms" || r.URL.Path == "/v0/tenants/ten_1/work-items" || r.URL.Path == "/v0/tenants/ten_1/me/pocket-notes":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"items":[],"page":{"has_more":false}}`))
		case r.URL.Path == "/v0/events":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte(": keepalive\n\n"))
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
		case r.URL.Path == "/companion/v1/herdr-core/status":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(herdr.CoreStatus{Available: true, Version: "0.1.22", LiveCount: 1})
		case r.URL.Path == "/companion/v1/herdr-core/terminals":
			w.Header().Set("Content-Type", "application/json")
			term := herdr.Terminal{
				Address: "t1",
				Name:    "live-agent",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "working", Msg: "Running tests"},
			}
			_ = json.NewEncoder(w).Encode(herdr.ListTerminalsResult{Terminals: []herdr.Terminal{term}})
		case r.URL.Path == "/companion/v1/herdr-core/terminal":
			w.Header().Set("Content-Type", "application/json")
			term := herdr.Terminal{
				Address: "t1",
				Name:    "live-agent",
				State:   "live",
				Status:  &herdr.OSCStatus{State: "working", Msg: "Running tests"},
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"terminal": term})
		case r.URL.Path == "/companion/v1/herdr-core/terminal/read":
			readCount.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(herdr.ReadResult{Text: "polled live output\n", Complete: true, How: "screen"})
		case r.URL.Path == "/companion/v1/herdr-core/machines":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"machines":[]}`))
		case r.URL.Path == "/companion/v1/herdr-core/templates":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"templates":[]}`))
		case r.URL.Path == "/companion/v1/herdr-core/attach":
			dialNum := wsDials.Add(1)
			if dialNum > 1 {
				// Keep the client in polling mode while herdr-core is still restarting.
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			key := r.Header.Get("Sec-WebSocket-Key")
			h := sha1.New() //nolint:gosec // RFC 6455 test server handshake
			_, _ = io.WriteString(h, key+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
			accept := base64.StdEncoding.EncodeToString(h.Sum(nil))
			hj, ok := w.(http.Hijacker)
			if !ok {
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\n" +
				"Upgrade: websocket\r\n" +
				"Connection: Upgrade\r\n" +
				"Sec-WebSocket-Accept: " + accept + "\r\n\r\n")
			_ = rw.Flush()
			writeFrame(rw, 0x1, []byte(`{"type":"attached","cols":80,"rows":28,"observe":false}`))
			writeFrame(rw, 0x2, []byte("initial live stream\n"))
			_ = rw.Flush()

			select {
			case <-sendCoreDisconnected:
			case <-time.After(5 * time.Second):
				return
			}
			writeFrame(rw, 0x1, []byte(`{"type":"closed","reason":"core_disconnected"}`))
			_ = rw.Flush()
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer store.Disconnect()
	if err := store.ConfigurePreviewHost(context.Background(), srv.URL, "lmc_core_disc", "", true); err != nil {
		t.Fatalf("ConfigurePreviewHost: %v", err)
	}

	scr := terminals.New(terminals.Deps{Store: store})
	scr.Refresh(context.Background())

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	scr.OpenTerminal("t1")
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Live")
	})
	if err := tt.Click("Live"); err != nil {
		t.Fatalf("click Live: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Live WS") && tt.HasText("Pause")
	})

	// Simulate herdr-core disconnect/restart while the terminal itself stays live.
	sendCoreDisconnected <- struct{}{}
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Auto Poll") && tt.HasText("polled live output")
	})
	if tt.HasText("Done") || tt.HasText("Remove") {
		t.Fatalf("core_disconnected falsely marked live terminal finished: texts=%v", tt.Texts())
	}
	if !tt.HasText("Pause") || !tt.HasText("Interrupt") || !tt.HasText("Kill") {
		t.Fatalf("expected active polling attach and live controls after core_disconnected: texts=%v", tt.Texts())
	}

	// Screen.Close must shut down the polling AttachClient so zero polls or reconnects leak.
	scr.Close()
	readsAtClose := readCount.Load()
	dialsAtClose := wsDials.Load()
	time.Sleep(1800 * time.Millisecond)
	if leakedReads := readCount.Load() - readsAtClose; leakedReads != 0 {
		t.Fatalf("orphaned AttachClient leaked %d polling requests after Screen.Close()", leakedReads)
	}
	if leakedDials := wsDials.Load() - dialsAtClose; leakedDials != 0 {
		t.Fatalf("orphaned AttachClient leaked %d WS reconnect attempts after Screen.Close()", leakedDials)
	}
}

func TestTerminalDetail390pxTouchTargetsAndNoClipping(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		t.Run(string(lang), func(t *testing.T) {
			i18n.SetPreference(lang)
			fb := newFakeHerdrBackend(t)
			cl, err := herdr.NewClient(herdr.ClientConfig{
				BaseURL:        fb.srv.URL,
				Mode:           api.AuthModeCompanion,
				Token:          "lmc_test",
				AllowPlainHTTP: true,
				ComputerID:     "comp_mac_1",
			})
			if err != nil {
				t.Fatalf("herdr.NewClient: %v", err)
			}
			scr := terminals.New(terminals.Deps{
				Client:          cl,
				Computers:       []api.LocalComputer{{ComputerID: "comp_mac_1", DisplayName: "Studio Mac", Status: "online"}},
				OnOpenWorkspace: func(string) {},
				OnOpenConnect:   func() {},
			})
			t.Cleanup(scr.Close)
			scr.Refresh(context.Background())

			vp := testutil.StandardMobileViewports[1] // 390x844
			tt := testutil.NewPhoneTester(func(c *ui.Context) {
				c.SetTheme(theme.TownDark())
				scr.View(c)
			}, vp)
			tt.Frame()

			// Open local terminal t1 (has cwd so Inspect Workspace icon renders in header).
			scr.OpenTerminal("t1")
			waitUntil(t, 2*time.Second, func() bool {
				tt.Frame()
				return tt.HasText(i18n.T("ws.share_btn"))
			})
			tt.Frame()

			// 1. Plate toolbar pills must ALL be >=44pt touch target AND fully inside 390px.
			toolbarLabels := []string{
				i18n.Tf("terminals.detail.depth_lines", map[string]any{"count": herdr.DefaultReadLines}),
				i18n.T("terminals.detail.search_btn"),
				i18n.T("terminals.detail.wrap_off"),
				i18n.T("terminals.detail.jump_bottom"),
				i18n.T("ws.share_btn"),
			}
			for _, lbl := range toolbarLabels {
				info, ok := tt.AccessByRole(ui.RoleButton, lbl)
				if !ok {
					t.Fatalf("missing toolbar button %q, texts=%v", lbl, tt.Texts())
				}
				if info.Bounds.H < theme.TouchTarget-0.5 || info.Bounds.W < theme.TouchTarget-0.5 {
					t.Errorf("toolbar button %q target %.1fx%.1f < %.0fpt", lbl, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
				}
				if info.Bounds.X+info.Bounds.W > float32(vp.Width)+0.5 {
					t.Errorf("toolbar button %q clipped past %dpx right edge: x=%.1f w=%.1f", lbl, vp.Width, info.Bounds.X, info.Bounds.W)
				}
			}

			// 2. All 7 core quick keys (Enter, Esc, y, n, Ctrl+C, Up, Down) must be >=44pt and unclipped on 390px.
			coreKeys := []string{"Enter", "Esc", "y", "n", "Ctrl+C", "\u2191", "\u2193"}
			for _, lbl := range coreKeys {
				info, ok := tt.AccessByRole(ui.RoleButton, lbl)
				if !ok {
					t.Fatalf("missing quick key %q", lbl)
				}
				if info.Bounds.H < theme.TouchTarget-0.5 || info.Bounds.W < theme.TouchTarget-0.5 {
					t.Errorf("quick key %q target %.1fx%.1f < %.0fpt", lbl, info.Bounds.W, info.Bounds.H, theme.TouchTarget)
				}
				if info.Bounds.X+info.Bounds.W > float32(vp.Width)+0.5 {
					t.Errorf("quick key %q clipped past %dpx right edge: x=%.1f w=%.1f", lbl, vp.Width, info.Bounds.X, info.Bounds.W)
				}
			}

			// 3. Header controls (Live, Workspace icon, Refresh) must fit cleanly inside 390px.
			for _, lbl := range []string{
				i18n.T("terminals.detail.attach_btn"),
				i18n.T("ws.open_from_term"),
				i18n.T("common.refresh"),
			} {
				info, ok := tt.AccessByRole(ui.RoleButton, lbl)
				if !ok {
					t.Fatalf("missing header control %q", lbl)
				}
				if info.Bounds.H < theme.TouchTarget-0.5 {
					t.Errorf("header control %q height %.1f < %.0fpt", lbl, info.Bounds.H, theme.TouchTarget)
				}
				if info.Bounds.X+info.Bounds.W > float32(vp.Width)+0.5 {
					t.Errorf("header control %q overflows %dpx: x=%.1f w=%.1f", lbl, vp.Width, info.Bounds.X, info.Bounds.W)
				}
			}
		})
	}
}

func TestTerminalsDetailHighRiskEnterAndCtrlCConfirmation(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	fb := newFakeHerdrBackend(t)
	scr, _ := newTestTerminalsScreen(t, fb)

	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		scr.View(c)
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Open high-risk blocked terminal vps/t7 ("Approve running database migration?").
	scr.OpenTerminal("vps/t7")
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		return tt.HasText("Approve running database migration?")
	})

	// 1. Tapping Enter on a high-risk prompt opens confirmation ActionSheet instead of sending immediately.
	if err := tt.Click("Enter"); err != nil {
		t.Fatalf("click Enter: %v", err)
	}
	settle(tt)
	if !tt.HasText("Confirm High-Risk Action") || !tt.HasText("Send Enter to Approve") {
		t.Fatalf("expected high-risk Enter confirmation sheet, texts=%v", tt.Texts())
	}
	fb.mu.Lock()
	if len(fb.keysReqs) != 0 {
		t.Fatalf("high-risk Enter sent before confirmation: %+v", fb.keysReqs)
	}
	fb.mu.Unlock()

	if err := tt.Click("Send Enter to Approve"); err != nil {
		t.Fatalf("confirm high-risk Enter: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.keysReqs) == 1 && fb.keysReqs[0].Keys[0] == "enter" && !tt.HasText("Send Enter to Approve")
	})

	// 2. Tapping Ctrl+C quick key requires confirmation before interrupting the terminal.
	waitUntil(t, 2*time.Second, func() bool {
		tt.Frame()
		btn, ok := tt.AccessByRole(ui.RoleButton, "Ctrl+C")
		return ok && !btn.Disabled
	})
	if err := tt.Click("Ctrl+C"); err != nil {
		t.Fatalf("click Ctrl+C: %v", err)
	}
	settle(tt)
	if !tt.HasText("Interrupt Terminal") {
		t.Fatalf("expected Ctrl+C to open Interrupt Terminal confirmation sheet, texts=%v", tt.Texts())
	}
	fb.mu.Lock()
	if len(fb.interruptReqs) != 0 {
		t.Fatalf("interrupt sent before confirmation: %+v", fb.interruptReqs)
	}
	fb.mu.Unlock()

	if err := tt.Click("Interrupt Terminal"); err != nil {
		t.Fatalf("confirm Ctrl+C interrupt: %v", err)
	}
	waitUntil(t, 2*time.Second, func() bool {
		settle(tt)
		fb.mu.Lock()
		defer fb.mu.Unlock()
		return len(fb.interruptReqs) == 1 && fb.interruptReqs[0].Address == "vps/t7"
	})
}
