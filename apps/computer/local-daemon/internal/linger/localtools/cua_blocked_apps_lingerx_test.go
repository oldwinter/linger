package localtools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestCrossOSResolveAndRedactionForBlockedApps(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
		{ID: "win-bw", Label: "Bitwarden", MatchKind: permission.CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: permission.CuaBlockedSourcePreset},
		{ID: "win-aumid", Label: "BankApp", MatchKind: permission.CuaMatchKindAUMID, Pattern: "Bank.Secure_abc!App", Source: permission.CuaBlockedSourceCustom},
		{ID: "linux-kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "keepassxc", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	t.Run("macOS list_windows redaction hides titles and PIDs and reports count", func(t *testing.T) {
		origStart := lookupPIDStart
		origInfo := lookupPIDAppInfo
		t.Cleanup(func() {
			lookupPIDStart = origStart
			lookupPIDAppInfo = origInfo
			pidAppCacheMu.Lock()
			pidAppCache = map[pidStartKey]cachedAppIdentity{}
			pidAppCacheMu.Unlock()
		})
		lookupPIDStart = func(context.Context, int) (string, error) { return "t-mac-redact", nil }
		lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
			switch pid {
			case 101:
				return "com.1password.1password", "1Password", true
			case 102:
				return "com.apple.Safari", "Safari", true
			case 103:
				return "com.apple.keychainaccess", "Keychain Access", true
			default:
				return "", "", false
			}
		}

		mgr := &Manager{goos: "darwin", cuaBlockedApps: store}
		op := &operation{manager: mgr}

		raw := json.RawMessage(`{
			"content":[{"type":"text","text":"1Password Vault Secret Token\nSafari Docs"}],
			"structuredContent":{
				"count":3,
				"windows":[
					{"window_id":1,"pid":101,"app_name":"1Password","title":"Master Vault - https://vault.example/secret","is_on_screen":true},
					{"window_id":2,"pid":102,"app_name":"Safari","title":"Docs","is_on_screen":true},
					{"window_id":3,"pid":103,"app_name":"Keychain Access","title":"login keychain","is_on_screen":true}
				],
				"_legacy_windows":[
					{"window_id":1,"pid":101,"title":"Master Vault"},
					{"window_id":2,"pid":102,"title":"Docs"}
				]
			}
		}`)

		redacted := op.redactBlockedListWindows(context.Background(), "darwin", raw)
		text := string(redacted)
		if strings.Contains(text, "Master Vault") || strings.Contains(text, "vault.example") || strings.Contains(text, "login keychain") || strings.Contains(text, `"pid":101`) || strings.Contains(text, `"pid":103`) {
			t.Fatalf("blocked window metadata leaked in list_windows output: %s", text)
		}
		var env struct {
			Structured struct {
				Count                int            `json:"count"`
				RedactedBlockedCount int            `json:"redacted_blocked_count"`
				Windows              []listedWindow `json:"windows"`
				Legacy               []listedWindow `json:"_legacy_windows"`
			} `json:"structuredContent"`
		}
		if err := json.Unmarshal(redacted, &env); err != nil {
			t.Fatalf("unmarshal redacted: %v", err)
		}
		if env.Structured.RedactedBlockedCount != 2 || len(env.Structured.Windows) != 1 || env.Structured.Windows[0].AppName != "Safari" || len(env.Structured.Legacy) != 1 {
			t.Fatalf("unexpected redacted structure: %+v", env.Structured)
		}
	})

	t.Run("Windows cross-OS target resolution & list_windows redaction", func(t *testing.T) {
		origInspect := windowsInspectWindow
		origExe := windowsProcessExeBase
		origFg := windowsForegroundWindow
		t.Cleanup(func() {
			windowsInspectWindow = origInspect
			windowsProcessExeBase = origExe
			windowsForegroundWindow = origFg
		})
		windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
			switch wid {
			case 501:
				return windowsWindowIdentity{Exists: true, Visible: true, PID: 51, ExeBase: "Bitwarden.exe"}
			case 502:
				return windowsWindowIdentity{Exists: true, Visible: true, PID: 52, ExeBase: "ApplicationFrameHost.exe", HostedAUMID: "Bank.Secure_abc!App"}
			case 503:
				return windowsWindowIdentity{Exists: true, Visible: true, PID: 53, ExeBase: "notepad.exe"}
			default:
				return windowsWindowIdentity{}
			}
		}
		windowsProcessExeBase = func(pid int64) string {
			if pid == 51 {
				return "Bitwarden.exe"
			}
			return "notepad.exe"
		}
		windowsForegroundWindow = func(context.Context) (int, int64, error) {
			return 52, 502, nil
		}

		mgr := &Manager{goos: "windows", cuaBlockedApps: store}
		op := &operation{manager: mgr}

		// get_desktop_state refuses when foreground is a blocked UWP HostedAUMID app.
		if err := op.checkBlockedComputerCall(context.Background(), "get_desktop_state", json.RawMessage(`{}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("expected CUA_APP_BLOCKED_BY_USER on Windows get_desktop_state with blocked foreground, got %v", err)
		}

		// run_actions refuses when any step targets a blocked Windows app.
		if err := op.checkBlockedComputerCall(context.Background(), "run_actions", json.RawMessage(`{"actions":[{"tool":"click","pid":53,"window_id":503},{"tool":"click","pid":51,"window_id":501}]}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("expected CUA_APP_BLOCKED_BY_USER on Windows mixed run_actions, got %v", err)
		}

		// Unblocked Notepad window succeeds.
		if err := op.checkBlockedComputerCall(context.Background(), "click", json.RawMessage(`{"pid":53,"window_id":503}`)); err != nil {
			t.Fatalf("expected unblocked Notepad click to pass, got %v", err)
		}

		// Windows list_windows redaction.
		winRaw := json.RawMessage(`{
			"content":[{"type":"text","text":"raw"}],
			"structuredContent":{
				"count":3,
				"windows":[
					{"window_id":501,"pid":51,"app_name":"Bitwarden","title":"Passwords Vault","is_on_screen":true},
					{"window_id":502,"pid":52,"app_name":"ApplicationFrameHost","title":"Checking Account $99,999","is_on_screen":true},
					{"window_id":503,"pid":53,"app_name":"Notepad","title":"notes.txt","is_on_screen":true}
				]
			}
		}`)
		redacted := op.redactBlockedListWindows(context.Background(), "windows", winRaw)
		if strings.Contains(string(redacted), "Passwords Vault") || strings.Contains(string(redacted), "99,999") {
			t.Fatalf("Windows blocked titles leaked: %s", string(redacted))
		}
		if !strings.Contains(string(redacted), `"redacted_blocked_count":2`) || !strings.Contains(string(redacted), "notes.txt") {
			t.Fatalf("expected redacted_blocked_count=2 and Notepad kept, got: %s", string(redacted))
		}
	})

	t.Run("Linux cross-OS target resolution & list_windows redaction", func(t *testing.T) {
		origLookup := lookupLinuxWindowsForBlockCheck
		t.Cleanup(func() { lookupLinuxWindowsForBlockCheck = origLookup })
		windows := []linuxWindowInfo{
			{WindowID: 901, PID: 91, AppName: "KeePassXC", Class: "org.keepassxc.KeePassXC", Title: "Personal.kdbx", Active: true, IsOnScreen: true},
			{WindowID: 902, PID: 92, AppName: "Firefox", Class: "firefox", Title: "Docs", Active: false, IsOnScreen: true},
		}
		lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo { return windows }

		mgr := &Manager{goos: "linux", cuaBlockedApps: store}
		op := &operation{manager: mgr}

		// Active blocked Linux window blocks screenshot.
		if err := op.checkBlockedComputerCall(context.Background(), "screenshot", json.RawMessage(`{}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("expected CUA_APP_BLOCKED_BY_USER for Linux screenshot over blocked KeePassXC, got %v", err)
		}
		// Unblocked Firefox window passes.
		if err := op.checkBlockedComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"window_id":902}`)); err != nil {
			t.Fatalf("expected unblocked Firefox window to pass, got %v", err)
		}
		// filterBlockedLinuxWindows strips KeePassXC cleanly.
		kept, redactedCount := op.filterBlockedLinuxWindows(windows)
		if redactedCount != 1 || len(kept) != 1 || kept[0].AppName != "Firefox" {
			t.Fatalf("filterBlockedLinuxWindows = (%+v, %d), want Firefox + redacted=1", kept, redactedCount)
		}
	})
}

func TestProgressScreenshotAndCuaPipBlockedAppSuppression(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	// 1. progress_screenshot.go MUST skip upload when blocked app is active.
	var uploads atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uploads.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	credDir := t.TempDir()
	credPath := filepath.Join(credDir, "token")
	if err := os.WriteFile(credPath, []byte("th_agent_testtoken"), 0o600); err != nil {
		t.Fatal(err)
	}

	blocked := true
	pub := &progressScreenshotPublisher{
		fastFrames:      3,
		fastInterval:    time.Second,
		slowInterval:    time.Second,
		failureCooldown: time.Second,
		maxBackoff:      time.Second,
		maxCount:        10,
		maxAttempts:     10,
		ctx:             context.Background(),
		cancel:          func() {},
		creds: staticCredLookup{inst: clicredential.Installation{
			Profile:        clicredential.Profile{URL: srv.URL},
			CredentialPath: credPath,
		}},
		target:         progressScreenshotTarget{TenantID: "t1", AgentID: "a1", ContextKind: "room", ContextID: "r1"},
		httpClient:     srv.Client(),
		now:            time.Now,
		shouldSuppress: func() bool { return blocked },
	}
	imgPart := json.RawMessage(`{"type":"image","mimeType":"image/png","data":"` + base64.StdEncoding.EncodeToString([]byte("fakepng")) + `"}`)
	pub.MaybePublish(imgPart, "Working")
	pub.Wait()
	if uploads.Load() != 0 {
		t.Fatalf("progress screenshot uploaded %d times while blocked app active, want 0", uploads.Load())
	}

	blocked = false
	pub.MaybePublish(imgPart, "Working")
	pub.Wait()
	if uploads.Load() != 1 {
		t.Fatalf("progress screenshot should upload once unblocked, got %d", uploads.Load())
	}

	// 2. cua_pip_feed.go MUST NOT capture or emit blocked app pixels; emits redacted placeholder.
	origLinuxLookup := lookupLinuxWindowsForBlockCheck
	t.Cleanup(func() { lookupLinuxWindowsForBlockCheck = origLinuxLookup })
	lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo {
		return []linuxWindowInfo{
			{WindowID: 77, PID: 123, AppName: "Safari", WMClass: "safari.Safari", IsOnScreen: true, Active: true},
		}
	}
	mgr := &Manager{goos: "linux", cuaBlockedApps: store}
	pip := newCuaPipController(mgr)
	defer pip.Close()
	mgr.cuaPip = pip

	op := &operation{manager: mgr, label: "task-pip"}
	// RecordWindow on an initially unblocked app succeeds.
	pip.RecordWindow(op, 123, "com.apple.Safari", "Safari", 77)
	views := pip.SessionViews(true, 0)
	if len(views) != 1 {
		t.Fatalf("expected 1 pip session, got %d", len(views))
	}
	// Now user adds Safari to blocked list -> hot update immediately wipes frame & blocks capture!
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "block-safari", Label: "Safari", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.apple.Safari", Source: permission.CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save Safari block: %v", err)
	}
	pip.HandleBlockedAppsChanged()

	var captureCalls atomic.Int32
	pip.captureFrameFn = func(context.Context, *operation, int, uint32) (*openKitchenCapturedFrame, error) {
		captureCalls.Add(1)
		return &openKitchenCapturedFrame{DataURL: "data:image/png;base64,REALPIXELDATA", Width: 800, Height: 600}, nil
	}
	pip.SetWatching(cuaPipSessionIDForOp(op), true)
	pip.captureAndPublish(context.Background(), cuaPipSessionIDForOp(op), op, 123, 77, pip.captureFrameFn)
	if captureCalls.Load() != 0 {
		t.Fatalf("cuaPip must NEVER call captureFn for a blocked app, got %d calls", captureCalls.Load())
	}

	viewsBlocked := pip.SessionViews(true, 0)
	if len(viewsBlocked) != 1 {
		t.Fatalf("expected 1 pip session view, got %d", len(viewsBlocked))
	}
	if viewsBlocked[0].FeedStatus != "privacy_blocked" || !viewsBlocked[0].VaultFillActive {
		t.Fatalf("expected privacy_blocked + VaultFillActive=true, got %+v", viewsBlocked[0])
	}
	if strings.Contains(viewsBlocked[0].FrameDataURL, "REALPIXELDATA") {
		t.Fatal("blocked app pixels leaked into Watch PiP FrameDataURL")
	}
	if viewsBlocked[0].FrameDataURL != cuaPipRedactedPlaceholderDataURL() {
		t.Fatalf("expected redacted placeholder frame, got %q", viewsBlocked[0].FrameDataURL)
	}
}

func TestListRunningCuaAppsSanitizesAndDeduplicates(t *testing.T) {
	orig := listRunningCuaAppsFn
	t.Cleanup(func() { listRunningCuaAppsFn = orig })
	listRunningCuaAppsFn = func(context.Context) ([]permission.RunningCuaApp, error) {
		return []permission.RunningCuaApp{
			{Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password"},
			{Label: "1Password Dup", MatchKind: permission.CuaMatchKindBundleID, Pattern: "COM.1PASSWORD.1PASSWORD"},
			{Label: "Keychain Access", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.apple.keychainaccess"},
			{Label: "Linger", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.heylinger.desktop"},
			{Label: "WeChat", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.tencent.xinWeChat"},
		}, nil
	}
	mgr := &Manager{}
	apps, err := mgr.ListRunningCuaApps(context.Background())
	if err != nil {
		t.Fatalf("ListRunningCuaApps: %v", err)
	}
	if len(apps) != 2 || apps[0].Label != "1Password" || apps[1].Label != "WeChat" {
		t.Fatalf("unexpected sanitized running apps: %+v", apps)
	}
}

type staticCredLookup struct {
	inst clicredential.Installation
}

func (s staticCredLookup) Lookup(string, string) (clicredential.Installation, error) {
	return s.inst, nil
}

func TestCheckBlockedComputerCallFastPathSkipsOSProbesWhenNoRules(t *testing.T) {
	origAppPath := appPathByName
	origFront := frontmostPID
	t.Cleanup(func() {
		appPathByName = origAppPath
		frontmostPID = origFront
	})

	appPathCalls := 0
	frontCalls := 0
	appPathByName = func(context.Context, string) string {
		appPathCalls++
		return "/Applications/GhostApp.app"
	}
	frontmostPID = func(context.Context) (int, error) {
		frontCalls++
		return 123, nil
	}

	emptyStore := permission.NewCuaBlockedAppsStore("")
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: emptyStore}}

	if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"name":"GhostApp"}`)); err != nil {
		t.Fatalf("expected unblocked launch_app to pass with empty store, got %v", err)
	}
	if appPathCalls != 0 || frontCalls != 0 {
		t.Fatalf("empty store fast-path must skip OS probes, got appPathCalls=%d frontCalls=%d", appPathCalls, frontCalls)
	}

	// Protected macOS system bundle IDs must STILL be hard-denied without OS probes.
	err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"bundle_id":"com.apple.keychainaccess"}`))
	if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("expected protected macOS bundle_id to deny with %s, got %v", permission.CodeCuaAppBlockedByUser, err)
	}
	if appPathCalls != 0 || frontCalls != 0 {
		t.Fatalf("protected bundle fast-path must not invoke OS probes, got appPathCalls=%d frontCalls=%d", appPathCalls, frontCalls)
	}
}

func TestWindowsWholeScreenBackgroundAndTOCTOUPostCaptureBlock(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "win-bw", Label: "Bitwarden", MatchKind: permission.CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	origInspect := windowsInspectWindow
	origExe := windowsProcessExeBase
	origFg := windowsForegroundWindow
	origEnum := windowsEnumerateVisibleWindows
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsProcessExeBase = origExe
		windowsForegroundWindow = origFg
		windowsEnumerateVisibleWindows = origEnum
	})

	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 100, 1001, nil }
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if wid == 1001 || pid == 100 {
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: 200, ExeBase: "Bitwarden.exe"}
	}
	windowsProcessExeBase = func(pid int64) string {
		if pid == 100 {
			return "notepad.exe"
		}
		return "Bitwarden.exe"
	}

	// 1. Visible non-minimized background Bitwarden blocks whole-screen capture before calling driver.
	var visibleMu sync.Mutex
	visibleWins := []windowsWindowIdentity{
		{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"},
		{Exists: true, Visible: true, Minimized: false, PID: 200, ExeBase: "Bitwarden.exe"},
	}
	windowsEnumerateVisibleWindows = func() ([]windowsWindowIdentity, error) {
		visibleMu.Lock()
		defer visibleMu.Unlock()
		out := make([]windowsWindowIdentity, len(visibleWins))
		copy(out, visibleWins)
		return out, nil
	}

	driverCalls := 0
	session := newMockWindowsCuaSession(t, func(name string, _ map[string]any) map[string]any {
		driverCalls++
		return map[string]any{
			"content": []any{map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString([]byte("secret-pixels"))}},
		}
	})
	session.op = &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}

	if res, err := session.dispatchWindowsDriverCall(context.Background(), "get_desktop_state", map[string]any{}); err == nil || res != nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("expected background Bitwarden to block get_desktop_state, got res=%s err=%v", string(res), err)
	}
	if driverCalls != 0 {
		t.Fatalf("driver must not be invoked when visible blocked window is present, got %d calls", driverCalls)
	}

	// 2. Minimized Bitwarden does NOT block whole-screen capture.
	visibleMu.Lock()
	visibleWins = []windowsWindowIdentity{
		{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"},
		{Exists: true, Visible: true, Minimized: true, PID: 200, ExeBase: "Bitwarden.exe"},
	}
	visibleMu.Unlock()
	if res, err := session.dispatchWindowsDriverCall(context.Background(), "screenshot", map[string]any{}); err != nil || len(res) == 0 {
		t.Fatalf("expected minimized Bitwarden not to block screenshot, got res=%s err=%v", string(res), err)
	}

	// 3. TOCTOU race: Bitwarden pops up DURING screenshot capture -> post-capture recheck discards bytes!
	sessionTOCTOU := newMockWindowsCuaSession(t, func(string, map[string]any) map[string]any {
		visibleMu.Lock()
		visibleWins = []windowsWindowIdentity{
			{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"},
			{Exists: true, Visible: true, Minimized: false, PID: 200, ExeBase: "Bitwarden.exe"},
		}
		visibleMu.Unlock()
		return map[string]any{
			"content": []any{map[string]any{"type": "image", "mimeType": "image/png", "data": base64.StdEncoding.EncodeToString([]byte("leaked-toctou-pixels"))}},
		}
	})
	sessionTOCTOU.op = &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}

	visibleMu.Lock()
	visibleWins = []windowsWindowIdentity{
		{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"},
	}
	visibleMu.Unlock()

	res, err := sessionTOCTOU.dispatchWindowsDriverCall(context.Background(), "screenshot", map[string]any{})
	if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("expected post-capture TOCTOU recheck to deny with %s, got res=%s err=%v", permission.CodeCuaAppBlockedByUser, string(res), err)
	}
	if len(res) != 0 {
		t.Fatalf("TOCTOU denial must discard screenshot bytes, got %s", string(res))
	}
}

func TestWindowsLaunchAppPathBlockedAndResultRedacted(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "win-bw", Label: "Bitwarden", MatchKind: permission.CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	origInspect := windowsInspectWindow
	origExe := windowsProcessExeBase
	origFg := windowsForegroundWindow
	origPollDelay := windowsLaunchPollDelay
	origPollMax := windowsLaunchPollMax
	windowsLaunchPollDelay = 5 * time.Millisecond
	windowsLaunchPollMax = 30 * time.Millisecond
	t.Cleanup(func() {
		windowsInspectWindow = origInspect
		windowsProcessExeBase = origExe
		windowsForegroundWindow = origFg
		windowsLaunchPollDelay = origPollDelay
		windowsLaunchPollMax = origPollMax
	})

	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 100, 1001, nil }
	windowsInspectWindow = func(pid, wid int64) windowsWindowIdentity {
		if pid == 200 || wid == 2002 {
			return windowsWindowIdentity{Exists: true, Visible: true, PID: 200, ExeBase: "Bitwarden.exe"}
		}
		return windowsWindowIdentity{Exists: true, Visible: true, PID: 100, ExeBase: "notepad.exe"}
	}
	windowsProcessExeBase = func(pid int64) string {
		if pid == 200 {
			return "Bitwarden.exe"
		}
		return "notepad.exe"
	}

	op := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}

	// 1. launch_app with path, launch_path, or spoofed name+path must hard-deny.
	for _, rawArgs := range []string{
		`{"path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe"}`,
		`{"launch_path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe"}`,
		`{"name":"Notepad","path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe"}`,
	} {
		err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(rawArgs))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("launch_app(%s) expected %s denial, got %v", rawArgs, permission.CodeCuaAppBlockedByUser, err)
		}
	}

	// 2. callWindowsLaunchApp must redact any blocked window titles/PIDs returned by the driver.
	session := newMockWindowsCuaSession(t, func(name string, _ map[string]any) map[string]any {
		if name == "list_windows" {
			return map[string]any{"structuredContent": map[string]any{"windows": []any{}}}
		}
		return map[string]any{
			"content": []any{map[string]any{"type": "text", "text": `Launched launcher (pid 200). Windows: - "Bitwarden Master Vault" [window_id: 2002]`}},
			"structuredContent": map[string]any{
				"pid":     200,
				"running": true,
				"windows": []any{
					map[string]any{"window_id": 2002, "pid": 200, "title": "Bitwarden Master Vault", "app_name": "Bitwarden.exe", "is_on_screen": true},
				},
			},
		}
	})
	session.op = op

	res, err := session.callWindowsLaunchApp(context.Background(), map[string]any{"name": "CustomLauncher"})
	if err != nil {
		t.Fatalf("callWindowsLaunchApp: %v", err)
	}
	if strings.Contains(string(res), "Bitwarden Master Vault") {
		t.Fatalf("launch_app result leaked blocked window title: %s", string(res))
	}
	if !strings.Contains(string(res), `"redacted_blocked_count":1`) {
		t.Fatalf("expected redacted_blocked_count=1 in launch_app result, got %s", string(res))
	}
	var env struct {
		Structured struct {
			PID     any   `json:"pid"`
			Windows []any `json:"windows"`
		} `json:"structuredContent"`
	}
	if err := json.Unmarshal(res, &env); err != nil {
		t.Fatalf("unmarshal launch_app result: %v", err)
	}
	if len(env.Structured.Windows) != 0 || env.Structured.PID != nil {
		t.Fatalf("expected blocked launch_app windows and pid stripped, got %+v", env.Structured)
	}
}

func TestLinuxWholeScreenCoordinateAndTitleFocusBlocked(t *testing.T) {
	op, driver, mgr := newFakeLinuxHarness(t, "1001", "bash - Terminal")
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "linux-kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr.SetCuaBlockedApps(store)

	linuxWins := []linuxWindowInfo{
		{
			WindowID:   1001,
			PID:        501,
			Title:      "bash - Terminal",
			AppName:    "Terminal",
			Class:      "gnome-terminal",
			WMClass:    "org.gnome.Terminal",
			IsOnScreen: true,
			Active:     true,
			ZIndex:     2,
			Bounds:     &linuxWindowBounds{X: 0, Y: 0, Width: 500, Height: 500},
		},
		{
			WindowID:   2002,
			PID:        502,
			Title:      "Work Vault - KeePassXC",
			AppName:    "KeePassXC",
			Class:      "KeePassXC",
			WMClass:    "org.keepassxc.KeePassXC",
			IsOnScreen: true,
			Active:     false,
			ZIndex:     1,
			Bounds:     &linuxWindowBounds{X: 600, Y: 100, Width: 400, Height: 400},
		},
	}
	origLookup := lookupLinuxWindowsForBlockCheck
	t.Cleanup(func() { lookupLinuxWindowsForBlockCheck = origLookup })
	lookupLinuxWindowsForBlockCheck = func(context.Context, *operation) []linuxWindowInfo {
		return linuxWins
	}

	driver.onAction = func(command string, _ []string) ([]byte, string) {
		if command == "list-windows" {
			raw, _ := json.Marshal(linuxWins)
			return raw, ""
		}
		return nil, ""
	}

	// 1. Visible background KeePassXC blocks Linux whole-screen screenshot and get_window_state(include_screenshot:true).
	if _, err := op.linuxComputerCall(context.Background(), "screenshot", json.RawMessage(`{}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux screenshot must deny when background blocked window is visible, got %v", err)
	}
	if _, err := op.linuxComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"window_id":1001,"include_screenshot":true}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux get_window_state(include_screenshot:true) must deny when background blocked window is visible, got %v", err)
	}
	if _, err := op.linuxComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"window_id":1001,"include_accessibility_tree":false}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux get_window_state(skipTree screenshot) must deny when background blocked window is visible, got %v", err)
	}

	// 2. Linux coordinate click/drag hitting visible background blocked window is hard-denied.
	driver.resetCalls()
	if _, err := op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":700,"y":200}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux click on visible background blocked window must deny, got %v", err)
	}
	if _, err := op.linuxComputerCall(context.Background(), "drag", json.RawMessage(`{"x":100,"y":100,"to_x":700,"to_y":200}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux drag into visible background blocked window must deny, got %v", err)
	}
	if len(driver.inputCalls()) != 0 {
		t.Fatalf("blocked Linux coordinate calls must not send input to driver, got %+v", driver.inputCalls())
	}

	// 3. Coordinate click strictly inside active allowed Terminal is allowed (not blocked).
	if _, err := op.linuxComputerCall(context.Background(), "click", json.RawMessage(`{"x":100,"y":100}`)); err != nil {
		t.Fatalf("Linux click strictly inside allowed Terminal failed: %v", err)
	}

	// 4. focus_window / bring_to_front by {title: ...} targeting blocked window is denied even when Terminal is active.
	driver.resetCalls()
	if _, err := op.linuxComputerCall(context.Background(), "focus_window", json.RawMessage(`{"title":"Work Vault"}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux focus_window by blocked title must deny, got %v", err)
	}
	if _, err := op.linuxComputerCall(context.Background(), "bring_to_front", json.RawMessage(`{"title":"work vault - keepassxc"}`)); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("Linux bring_to_front by blocked title must deny, got %v", err)
	}
	if len(driver.inputCalls()) != 0 {
		t.Fatalf("blocked focus_window by title must not dispatch focus-window to driver, got %+v", driver.inputCalls())
	}
}

func TestNativeFloatingPipStoppedImmediatelyWhenAppBlockedMidSession(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	mgr := &Manager{
		goos:       "darwin",
		uiFeatures: computerconfig.UIFeatures{PiP: true},
	}
	pip := newCuaPipController(mgr)
	defer pip.Close()
	mgr.cuaPip = pip
	mgr.SetCuaBlockedApps(store)

	nativeOn := true
	pip.mu.Lock()
	pip.nativePipCapableOverride = &nativeOn
	pip.nativeBounds = NativeCuaPipBounds{
		Visible: true,
		Corner:  3,
		Bounds:  &WatchPipRect{X: 1000, Y: 600, Width: 320, Height: 200},
	}
	pip.mu.Unlock()

	var stoppedTasks []string
	var stoppedWindows []uint32
	pip.onNativeBlockedStop = func(tasks []string, windows []uint32, _ bool) {
		stoppedTasks = append(stoppedTasks, tasks...)
		stoppedWindows = append(stoppedWindows, windows...)
	}

	op := &operation{manager: mgr, label: "task-1p"}
	mgr.recordComputerUseWindow(op, 900, "com.1password.1password", "1Password", 42)
	if state := pip.NativeState(); state == nil || !state.Supported || !state.Active || state.TaskCount != 1 {
		t.Fatalf("expected active native PiP session before block, got %+v", state)
	}

	// Mid-session update blocks 1Password -> store OnChange triggers HandleBlockedAppsChanged immediately.
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	if len(stoppedTasks) != 1 || stoppedTasks[0] != "task-1p" || len(stoppedWindows) != 1 || stoppedWindows[0] != 42 {
		t.Fatalf("expected immediate native PiP stop for task-1p/window 42, got tasks=%v windows=%v", stoppedTasks, stoppedWindows)
	}
	if state := pip.NativeState(); state == nil || state.TaskCount != 0 || state.Active || state.Visible {
		t.Fatalf("expected NativeState cleared after mid-session block, got %+v", state)
	}
	if activeApps := mgr.ActiveComputerUseApps(); len(activeApps) != 0 {
		t.Fatalf("expected blocked app pruned from ActiveComputerUseApps, got %+v", activeApps)
	}
}

func TestListRunningCuaAppsErrorPropagatedFromSeam(t *testing.T) {
	orig := listRunningCuaAppsFn
	t.Cleanup(func() { listRunningCuaAppsFn = orig })
	listRunningCuaAppsFn = func(context.Context) ([]permission.RunningCuaApp, error) {
		return nil, errors.New("enumeration failed")
	}
	mgr := &Manager{}
	if _, err := mgr.ListRunningCuaApps(context.Background()); err == nil || !strings.Contains(err.Error(), "enumeration failed") {
		t.Fatalf("expected running-apps error to propagate, got %v", err)
	}
}

func TestHandleBlockedAppsChangedConcurrentWithWindowShareCallbacksNoDeadlock(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	mgr := &Manager{
		goos:       "darwin",
		uiFeatures: computerconfig.UIFeatures{PiP: true},
	}
	pip := newCuaPipController(mgr)
	defer pip.Close()
	mgr.cuaPip = pip
	mgr.SetCuaBlockedApps(store)

	nativeOn := true
	pip.mu.Lock()
	pip.nativePipCapableOverride = &nativeOn
	pip.mu.Unlock()

	op1 := &operation{
		manager:   mgr,
		label:     "task-concurrent-1",
		pauseGate: newPauseGate(time.Second),
		cancel:    func() {},
		cua:       &cuaSession{windowShare: &windowShareWatcher{}, windowShareShared: false},
	}
	op2 := &operation{
		manager:   mgr,
		label:     "task-concurrent-2",
		pauseGate: newPauseGate(time.Second),
		cancel:    func() {},
		cua:       &cuaSession{windowShare: &windowShareWatcher{}, windowShareShared: false},
	}

	const iterations = 120
	done := make(chan struct{})
	go func() {
		defer close(done)
		var wg sync.WaitGroup
		wg.Add(4)

		// Goroutine 1: Repeatedly saves blocked/unblocked rules -> HandleBlockedAppsChanged.
		go func() {
			defer wg.Done()
			for i := range iterations {
				if i%2 == 0 {
					_, _ = store.Save([]permission.CuaBlockedAppEntry{
						{ID: "preset-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
					})
				} else {
					_, _ = store.Save([]permission.CuaBlockedAppEntry{})
				}
			}
		}()

		// Goroutine 2: Simulates windowShareWatcher readLoop callbacks acquiring computerUseMu.
		go func() {
			defer wg.Done()
			for i := range iterations {
				mgr.recordComputerUseWindow(op1, 101, "com.1password.1password", "1Password", 42)
				mgr.recordComputerUseWindow(op2, 202, "com.apple.Notes", "Notes", 99)
				mgr.handleWindowSharePauseToggled(i%2 == 0)
				mgr.handleWindowShareStopped(windowShareStoppedEvent{
					TaskID:        "task-concurrent-1",
					WindowID:      42,
					PID:           101,
					BundleID:      "com.1password.1password",
					StoppedByUser: false,
				})
			}
		}()

		// Goroutine 3: Acquires op.cuaMu and then computerUseMu (opposite order from the old bug).
		go func() {
			defer wg.Done()
			for range iterations {
				op1.cuaMu.Lock()
				_ = mgr.ActiveComputerUseApps()
				op1.cuaMu.Unlock()
				op2.cuaMu.Lock()
				_ = mgr.ActiveComputerUseApps()
				op2.cuaMu.Unlock()
			}
		}()

		// Goroutine 4: Directly drives HandleBlockedAppsChanged + NativeState reads.
		go func() {
			defer wg.Done()
			for range iterations {
				pip.HandleBlockedAppsChanged()
				_ = pip.NativeState()
			}
		}()

		wg.Wait()
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("deadlock detected between HandleBlockedAppsChanged, op.cuaMu, and windowShare callbacks")
	}
}

func TestCheckProtectedMacArgsFastBlocksProtectedAppsZeroUserRules(t *testing.T) {
	origAppPath := appPathByName
	origFront := frontmostPID
	origPIDStart := lookupPIDStart
	origPIDInfo := lookupPIDAppInfo
	origWinOwner := lookupWindowOwnerPID
	t.Cleanup(func() {
		appPathByName = origAppPath
		frontmostPID = origFront
		lookupPIDStart = origPIDStart
		lookupPIDAppInfo = origPIDInfo
		lookupWindowOwnerPID = origWinOwner
		pidAppCacheMu.Lock()
		clear(pidAppCache)
		pidAppCacheMu.Unlock()
		windowOwnerCacheMu.Lock()
		clear(windowOwnerCache)
		windowOwnerCacheMu.Unlock()
	})

	appPathCalls := 0
	frontCalls := 0
	pidCalls := 0
	appPathByName = func(context.Context, string) string {
		appPathCalls++
		return "/Applications/GhostApp.app"
	}
	frontmostPID = func(context.Context) (int, error) {
		frontCalls++
		return 123, nil
	}
	lookupPIDStart = func(_ context.Context, pid int) (string, error) {
		return "Mon Dec 27 00:00:00 2026", nil
	}
	lookupPIDAppInfo = func(_ context.Context, pid int) (string, string, bool) {
		pidCalls++
		switch pid {
		case 777:
			return "com.apple.keychainaccess", "Keychain Access", true
		case 778:
			return "com.apple.Safari", "Safari", true
		case 779:
			return "com.apple.systempreferences", "System Settings", true
		default:
			return "", "", false
		}
	}
	lookupWindowOwnerPID = func(_ context.Context, wid int) (int, bool, error) {
		if wid == 888 {
			return 777, true, nil
		}
		return 0, false, nil
	}

	emptyStore := permission.NewCuaBlockedAppsStore("")
	op := &operation{manager: &Manager{goos: "darwin", cuaBlockedApps: emptyStore}}
	op.reads.observe(json.RawMessage(`{"content":[{"type":"text","text":"window_id=888 pid=777\n- [1] Button \"Reveal\""}],"structuredContent":{"snapshot_id":"s1"}}`))

	// 1. App-targeting tools & run_script targeting the 4-entry macOS protected baseline are hard-denied with ZERO OS probes.
	zeroProbeBlockedCases := []struct {
		tool string
		args string
	}{
		{tool: "launch_app", args: `{"name":"System Settings"}`},
		{tool: "launch_app", args: `{"name":"System Preferences"}`},
		{tool: "launch_app", args: "{\"name\":\"\u7cfb\u7edf\u8bbe\u7f6e\"}"},
		{tool: "launch_app", args: `{"app":"Keychain Access"}`},
		{tool: "launch_app", args: "{\"app\":\"\u94a5\u5319\u4e32\u8bbf\u95ee\"}"},
		{tool: "launch_app", args: `{"path":"/System/Applications/System Settings.app"}`},
		{tool: "bring_to_front", args: `{"title":"SecurityAgent"}`},
		{tool: "focus_window", args: `{"name":"Notification Center"}`},
		{tool: "run_actions", args: `{"actions":[{"tool":"launch_app","name":"Keychain Access"}]}`},
		{tool: "run_script", args: `{"script":"const app = getApp('Keychain Access'); app.activate();"}`},
		{tool: "run_script", args: `{"script":"Application('System Settings').activate();"}`},
		{tool: "run_script", args: `{"script":"tell application \"Keychain Access\" to activate"}`},
		{tool: "run_script", args: `{"script":"tell process \"SecurityAgent\" to get windows"}`},
	}
	for _, tc := range zeroProbeBlockedCases {
		err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("%s(%s) expected %s denial with zero user rules, got %v", tc.tool, tc.args, permission.CodeCuaAppBlockedByUser, err)
		}
	}
	if appPathCalls != 0 || frontCalls != 0 || pidCalls != 0 {
		t.Fatalf("name/script protected-app checks must not probe OS, got appPath=%d front=%d pid=%d", appPathCalls, frontCalls, pidCalls)
	}

	// 2. Unblocked name-only launch calls (and non-baseline apps like Passwords) trigger ZERO OS probes.
	for _, rawArgs := range []string{`{"name":"GhostApp"}`, `{"name":"Passwords"}`} {
		if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(rawArgs)); err != nil {
			t.Fatalf("expected launch_app(%s) to pass with zero user rules, got %v", rawArgs, err)
		}
	}
	if appPathCalls != 0 || frontCalls != 0 || pidCalls != 0 {
		t.Fatalf("unblocked launch_app must skip OS probes, got appPath=%d front=%d pid=%d", appPathCalls, frontCalls, pidCalls)
	}

	// 3. Element-interaction actions inside an allowed app (e.g. Safari buttons labeled
	//    "Passwords", "System Settings", or "Keychain Access") MUST NOT false-positive block!
	allowedElementCases := []struct {
		tool string
		args string
	}{
		{tool: "click", args: `{"pid":778,"role":"button","name":"Passwords"}`},
		{tool: "click", args: `{"pid":778,"role":"button","name":"System Settings"}`},
		{tool: "double_click", args: `{"pid":778,"role":"button","name":"Keychain Access"}`},
		{tool: "type_text", args: `{"pid":778,"name":"Notification Center","text":"hello"}`},
		{tool: "run_actions", args: `{"actions":[{"action":"click","pid":778,"role":"button","name":"Keychain Access"}]}`},
		{tool: "run_actions", args: `{"actions":[{"tool":"click","pid":778,"role":"button","name":"System Settings"}]}`},
		{tool: "bring_to_front", args: `{"pid":778,"title":"System Settings"}`},
	}
	for _, tc := range allowedElementCases {
		if err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args)); err != nil {
			t.Fatalf("allowed element interaction %s(%s) falsely blocked: %v", tc.tool, tc.args, err)
		}
	}

	// 4. Explicit pid, window_id, element_token, and mixed allowed-pid + protected
	//    selector payloads targeting a protected macOS app are ALL hard-denied.
	for _, tc := range []struct {
		tool string
		args string
	}{
		{tool: "get_window_state", args: `{"pid":777}`},
		{tool: "get_window_state", args: `{"pid":779}`},
		{tool: "get_window_state", args: `{"window_id":888}`},
		{tool: "click", args: `{"element_token":"s1:1"}`},
		{tool: "launch_app", args: `{"pid":778,"name":"System Settings"}`},
		{tool: "run_script", args: `{"args":{"pid":778,"app":"Keychain Access"},"script":"cua.getApp(args.app)"}`},
		{tool: "get_window_state", args: `{"pid":778,"window_id":888}`},
		{tool: "click", args: `{"pid":778,"element_token":"s1:1"}`},
		{tool: "bring_to_front", args: `{"pid":778,"app":"Keychain Access"}`},
	} {
		err := op.checkBlockedComputerCall(context.Background(), tc.tool, json.RawMessage(tc.args))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("%s(%s) expected %s denial for protected target/mixed payload, got %v", tc.tool, tc.args, permission.CodeCuaAppBlockedByUser, err)
		}
	}

	// 5. Explicit unblocked pid is allowed.
	if err := op.checkBlockedComputerCall(context.Background(), "get_window_state", json.RawMessage(`{"pid":778}`)); err != nil {
		t.Fatalf("expected unblocked Safari pid=778 to pass, got %v", err)
	}
	if appPathCalls != 0 || frontCalls != 0 {
		t.Fatalf("zero-rule fast path must never call appPathByName or frontmostPID, got appPath=%d front=%d", appPathCalls, frontCalls)
	}
}

func TestWindowsLaunchAppChecksBothPathAndLaunchPath(t *testing.T) {
	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "win-bw", Label: "Bitwarden", MatchKind: permission.CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: permission.CuaBlockedSourcePreset},
		{ID: "win-bank", Label: "BankApp", MatchKind: permission.CuaMatchKindAUMID, Pattern: "Bank.Secure_abc!App", Source: permission.CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	origFg := windowsForegroundWindow
	t.Cleanup(func() { windowsForegroundWindow = origFg })
	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 0, 0, nil }

	op := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: store}}

	blockedPayloads := []string{
		`{"path":"C:\\Windows\\notepad.exe","launch_path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe"}`,
		`{"path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe","launch_path":"C:\\Windows\\notepad.exe"}`,
		`{"name":"Notepad","path":"C:\\Windows\\notepad.exe","launch_path":"C:\\Program Files\\Bitwarden\\Bitwarden.exe"}`,
		`{"path":"C:\\Windows\\notepad.exe","launch_path":"Bank.Secure_abc!App"}`,
		`{"path":"Bank.Secure_abc!App","launch_path":"C:\\Windows\\notepad.exe"}`,
	}
	for _, raw := range blockedPayloads {
		err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(raw))
		if err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
			t.Fatalf("launch_app(%s) expected %s denial, got %v", raw, permission.CodeCuaAppBlockedByUser, err)
		}
	}

	if err := op.checkBlockedComputerCall(context.Background(), "launch_app", json.RawMessage(`{"path":"C:\\Windows\\notepad.exe","launch_path":"C:\\Windows\\System32\\notepad.exe"}`)); err != nil {
		t.Fatalf("expected allowed path+launch_path pair to pass, got %v", err)
	}
}
