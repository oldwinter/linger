package localtools

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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
