//go:build !windows

package localtools

import (
	"context"
	"errors"
	"os/exec"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestListRunningCuaAppsPropagatesOSErrorsAndXpropFallback(t *testing.T) {
	origFn := listRunningCuaAppsFn
	origRun := runRunningAppsCmd
	origLook := lookPathRunningApps
	origEnv := runningAppsGetenv
	t.Cleanup(func() {
		listRunningCuaAppsFn = origFn
		runRunningAppsCmd = origRun
		lookPathRunningApps = origLook
		runningAppsGetenv = origEnv
	})
	listRunningCuaAppsFn = nil

	// 1. macOS osascript failure propagates as real error (never empty success).
	runRunningAppsCmd = func(context.Context, int64, string, ...string) ([]byte, error) {
		return nil, errors.New("osascript permission denied")
	}
	if _, err := listRunningDarwinApps(context.Background()); err == nil || !strings.Contains(err.Error(), "osascript permission denied") {
		t.Fatalf("listRunningDarwinApps expected error propagation, got %v", err)
	}

	// 2. Linux with unset DISPLAY propagates error.
	runningAppsGetenv = func(string) string { return "" }
	if _, err := listRunningLinuxApps(context.Background()); err == nil || !strings.Contains(err.Error(), "DISPLAY") {
		t.Fatalf("listRunningLinuxApps with empty DISPLAY expected error, got %v", err)
	}

	// 3. Linux with both wmctrl and xprop unavailable propagates error.
	runningAppsGetenv = func(k string) string {
		if k == "DISPLAY" {
			return ":99"
		}
		return ""
	}
	lookPathRunningApps = func(name string) (string, error) {
		return "", errors.New("not found: " + name)
	}
	if _, err := listRunningLinuxApps(context.Background()); err == nil || !strings.Contains(err.Error(), "wmctrl") {
		t.Fatalf("listRunningLinuxApps without wmctrl/xprop expected error, got %v", err)
	}

	// 4. Linux fallback to xprop when wmctrl is missing works without reading window titles.
	lookPathRunningApps = func(name string) (string, error) {
		if name == "xprop" {
			return "/usr/bin/xprop", nil
		}
		return "", errors.New("not found")
	}
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		if strings.Contains(joined, "WM_NAME") {
			t.Fatalf("xprop fallback must NEVER read window titles: %q", joined)
		}
		switch joined {
		case "-root _NET_CLIENT_LIST":
			return []byte("_NET_CLIENT_LIST(WINDOW): window id # 0x100001, 0x100002\n"), nil
		case "-id 0x100001 WM_CLASS":
			return []byte(`WM_CLASS(STRING) = "Navigator", "firefox"` + "\n"), nil
		case "-id 0x100002 WM_CLASS":
			return []byte(`WM_CLASS(STRING) = "keepassxc", "KeePassXC"` + "\n"), nil
		default:
			return nil, errors.New("unexpected xprop args: " + joined)
		}
	}
	apps, err := listRunningLinuxApps(context.Background())
	if err != nil {
		t.Fatalf("xprop fallback failed: %v", err)
	}
	if len(apps) != 2 || apps[0].Pattern != "Navigator.firefox" || apps[1].Pattern != "keepassxc.KeePassXC" {
		t.Fatalf("unexpected xprop fallback apps: %+v", apps)
	}
}

func TestLinuxProductionForegroundCheckWiredWithoutTestSeam(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only production enumeration test")
	}
	origLookup := lookupLinuxWindowsForBlockCheck
	origRun := runRunningAppsCmd
	origLook := lookPathRunningApps
	origEnv := runningAppsGetenv
	t.Cleanup(func() {
		lookupLinuxWindowsForBlockCheck = origLookup
		runRunningAppsCmd = origRun
		lookPathRunningApps = origLook
		runningAppsGetenv = origEnv
	})

	// Leave test seam nil to verify real production path runs.
	lookupLinuxWindowsForBlockCheck = nil
	runningAppsGetenv = func(k string) string {
		if k == "DISPLAY" {
			return ":99"
		}
		return ""
	}
	lookPathRunningApps = func(name string) (string, error) {
		switch name {
		case "wmctrl":
			return "/usr/bin/wmctrl", nil
		case "xprop":
			return "/usr/bin/xprop", nil
		default:
			return "", errors.New("not found")
		}
	}
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-d":
			return []byte("0  * DG: 1920x1080  VP: 0,0  WA: 0,0 1920x1080  Workspace 1\n1  - DG: 1920x1080  VP: N/A  WA: 0,0 1920x1080  Workspace 2\n"), nil
		case "-lpGx":
			return []byte("0x00100001  0 501 0 0 500 500 org.gnome.Terminal host bash\n0x00100002  0 502 600 100 400 400 org.keepassxc.KeePassXC host Secret Vault\n"), nil
		case "-id 0x100002 _NET_WM_STATE":
			return []byte("_NET_WM_STATE(ATOM) = _NET_WM_STATE_FOCUSED\n"), nil
		default:
			return nil, errors.New("unexpected args: " + joined)
		}
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr := &Manager{goos: "linux", cuaBlockedApps: store}
	if !mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("expected production Linux window enumeration to detect visible background KeePassXC")
	}
}

func TestLinuxWmctrlMinimizedAndOtherDesktopBlockedWindowsDoNotOverblock(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only production enumeration test")
	}
	origLookup := lookupLinuxWindowsForBlockCheck
	origRun := runRunningAppsCmd
	origLook := lookPathRunningApps
	origEnv := runningAppsGetenv
	t.Cleanup(func() {
		lookupLinuxWindowsForBlockCheck = origLookup
		runRunningAppsCmd = origRun
		lookPathRunningApps = origLook
		runningAppsGetenv = origEnv
	})

	lookupLinuxWindowsForBlockCheck = nil
	runningAppsGetenv = func(k string) string {
		if k == "DISPLAY" {
			return ":99"
		}
		return ""
	}
	lookPathRunningApps = func(name string) (string, error) {
		switch name {
		case "wmctrl":
			return "/usr/bin/wmctrl", nil
		case "xprop":
			return "/usr/bin/xprop", nil
		default:
			return "", errors.New("not found")
		}
	}

	wmctrlOut := "" +
		"0x00100001  0 501 0 0 500 500 org.gnome.Terminal host bash\n" +
		"0x00100002  0 502 600 100 400 400 org.keepassxc.KeePassXC host Minimized Vault\n" +
		"0x00100003  1 503 100 100 400 400 bitwarden.Bitwarden host Other Workspace Vault\n"

	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-d":
			return []byte("0  * DG: 1920x1080  VP: 0,0  WA: 0,0 1920x1080  Workspace 1\n1  - DG: 1920x1080  VP: N/A  WA: 0,0 1920x1080  Workspace 2\n"), nil
		case "-lpGx":
			return []byte(wmctrlOut), nil
		case "-id 0x100002 _NET_WM_STATE":
			return []byte("_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN\n"), nil
		default:
			return nil, errors.New("unexpected args: " + joined)
		}
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: permission.CuaBlockedSourcePicker},
		{ID: "bw", Label: "Bitwarden", MatchKind: permission.CuaMatchKindWMClass, Pattern: "bitwarden.Bitwarden", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr := &Manager{goos: "linux", cuaBlockedApps: store}
	op := &operation{manager: mgr}

	// Neither minimized KeePassXC nor other-workspace Bitwarden should over-block whole-screen capture.
	if mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("minimized and other-workspace blocked windows must NOT over-block Linux foreground/whole-screen check")
	}
	if err := op.checkLinuxWholeScreenBlockedOS(context.Background()); err != nil {
		t.Fatalf("checkLinuxWholeScreenBlockedOS should allow when blocked apps are minimized or on other desktops, got %v", err)
	}

	// Sticky (-1) non-hidden blocked window IS visible on current desktop and MUST block.
	wmctrlOut += "0x00100004 -1 504 200 200 300 300 org.keepassxc.KeePassXC host Sticky Vault\n"
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-d":
			return []byte("0  * DG: 1920x1080  VP: 0,0  WA: 0,0 1920x1080  Workspace 1\n1  - DG: 1920x1080  VP: N/A  WA: 0,0 1920x1080  Workspace 2\n"), nil
		case "-lpGx":
			return []byte(wmctrlOut), nil
		case "-id 0x100002 _NET_WM_STATE":
			return []byte("_NET_WM_STATE(ATOM) = _NET_WM_STATE_HIDDEN\n"), nil
		case "-id 0x100004 _NET_WM_STATE":
			return []byte("_NET_WM_STATE(ATOM) = _NET_WM_STATE_STICKY\n"), nil
		default:
			return nil, errors.New("unexpected args: " + joined)
		}
	}
	if !mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("sticky visible blocked window on desktop -1 MUST block")
	}
	if err := op.checkLinuxWholeScreenBlockedOS(context.Background()); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("expected sticky visible blocked window to deny with %s, got %v", permission.CodeCuaAppBlockedByUser, err)
	}
}

func TestLinuxEmptyDisplayFailsClosedForBlockChecks(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only DISPLAY fail-closed test")
	}
	origLookup := lookupLinuxWindowsForBlockCheck
	origEnv := runningAppsGetenv
	t.Cleanup(func() {
		lookupLinuxWindowsForBlockCheck = origLookup
		runningAppsGetenv = origEnv
	})
	lookupLinuxWindowsForBlockCheck = nil
	runningAppsGetenv = func(string) string { return "" }

	if _, err := lookupLinuxWindowsForBlockCheckOS(context.Background()); err == nil || !strings.Contains(err.Error(), "DISPLAY") {
		t.Fatalf("lookupLinuxWindowsForBlockCheckOS with empty DISPLAY must return error, got %v", err)
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr := &Manager{goos: "linux", cuaBlockedApps: store}
	op := &operation{manager: mgr}

	if !mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("empty DISPLAY with active blocklist rules must fail closed in isForegroundWindowBlocked")
	}
	if err := op.checkLinuxWholeScreenBlockedOS(context.Background()); err == nil || !strings.Contains(err.Error(), permission.CodeCuaAppBlockedByUser) {
		t.Fatalf("empty DISPLAY with active blocklist rules must fail closed with %s, got %v", permission.CodeCuaAppBlockedByUser, err)
	}

	// Empty store with no rules must NOT fail closed on empty DISPLAY.
	emptyMgr := &Manager{goos: "linux", cuaBlockedApps: permission.NewCuaBlockedAppsStore("")}
	emptyOp := &operation{manager: emptyMgr}
	if emptyMgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("empty store with no rules must not fail closed")
	}
	if err := emptyOp.checkLinuxWholeScreenBlockedOS(context.Background()); err != nil {
		t.Fatalf("empty store with no rules must not fail closed, got %v", err)
	}
}

func TestLinuxXpropFallbackFiltersOtherDesktopAndHandlesStickyOrMissingProps(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("linux-only xprop fallback test")
	}
	origLookup := lookupLinuxWindowsForBlockCheck
	origRun := runRunningAppsCmd
	origLook := lookPathRunningApps
	origEnv := runningAppsGetenv
	t.Cleanup(func() {
		lookupLinuxWindowsForBlockCheck = origLookup
		runRunningAppsCmd = origRun
		lookPathRunningApps = origLook
		runningAppsGetenv = origEnv
	})

	lookupLinuxWindowsForBlockCheck = nil
	runningAppsGetenv = func(k string) string {
		if k == "DISPLAY" {
			return ":99"
		}
		return ""
	}
	// Force xprop fallback by making wmctrl unavailable.
	lookPathRunningApps = func(name string) (string, error) {
		if name == "xprop" {
			return "/usr/bin/xprop", nil
		}
		return "", errors.New("not found: " + name)
	}

	store := permission.NewCuaBlockedAppsStore("")
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "kp", Label: "KeePassXC", MatchKind: permission.CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: permission.CuaBlockedSourcePicker},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr := &Manager{goos: "linux", cuaBlockedApps: store}
	op := &operation{manager: mgr}

	// 1. Other-desktop blocked window (desktop 1 vs active 0) is marked IsOnScreen=false -> does NOT over-block.
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-root _NET_CLIENT_LIST":
			return []byte("_NET_CLIENT_LIST(WINDOW): window id # 0x100001, 0x100002\n"), nil
		case "-root _NET_CURRENT_DESKTOP":
			return []byte("_NET_CURRENT_DESKTOP(CARDINAL) = 0\n"), nil
		case "-id 0x100001 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"gnome-terminal\", \"org.gnome.Terminal\"\n_NET_WM_PID(CARDINAL) = 501\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP(CARDINAL) = 0\n"), nil
		case "-id 0x100002 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"keepassxc\", \"org.keepassxc.KeePassXC\"\n_NET_WM_PID(CARDINAL) = 502\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP(CARDINAL) = 1\n"), nil
		default:
			return nil, errors.New("unexpected xprop args: " + joined)
		}
	}
	if mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("xprop fallback must skip blocked window on another desktop")
	}
	if err := op.checkLinuxWholeScreenBlockedOS(context.Background()); err != nil {
		t.Fatalf("xprop fallback should allow when blocked window is on another desktop, got %v", err)
	}

	// 2. Sticky window (0xFFFFFFFF = 4294967295) IS visible on current desktop -> MUST block.
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-root _NET_CLIENT_LIST":
			return []byte("_NET_CLIENT_LIST(WINDOW): window id # 0x100001, 0x100002\n"), nil
		case "-root _NET_CURRENT_DESKTOP":
			return []byte("_NET_CURRENT_DESKTOP(CARDINAL) = 0\n"), nil
		case "-id 0x100001 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"gnome-terminal\", \"org.gnome.Terminal\"\n_NET_WM_PID(CARDINAL) = 501\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP(CARDINAL) = 0\n"), nil
		case "-id 0x100002 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"keepassxc\", \"org.keepassxc.KeePassXC\"\n_NET_WM_PID(CARDINAL) = 502\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP(CARDINAL) = 4294967295\n"), nil
		default:
			return nil, errors.New("unexpected xprop args: " + joined)
		}
	}
	if !mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("xprop fallback must block sticky (0xFFFFFFFF) visible blocked window")
	}

	// 3. Absent desktop properties fail closed -> MUST block.
	runRunningAppsCmd = func(_ context.Context, _ int64, _ string, args ...string) ([]byte, error) {
		joined := strings.Join(args, " ")
		switch joined {
		case "-root _NET_ACTIVE_WINDOW":
			return []byte("_NET_ACTIVE_WINDOW(WINDOW): window id # 0x100001\n"), nil
		case "-root _NET_CLIENT_LIST":
			return []byte("_NET_CLIENT_LIST(WINDOW): window id # 0x100001, 0x100002\n"), nil
		case "-root _NET_CURRENT_DESKTOP":
			return []byte("_NET_CURRENT_DESKTOP:  not found.\n"), nil
		case "-id 0x100001 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"gnome-terminal\", \"org.gnome.Terminal\"\n_NET_WM_PID(CARDINAL) = 501\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP:  not found.\n"), nil
		case "-id 0x100002 WM_CLASS _NET_WM_PID _NET_WM_STATE _NET_WM_DESKTOP":
			return []byte("WM_CLASS(STRING) = \"keepassxc\", \"org.keepassxc.KeePassXC\"\n_NET_WM_PID(CARDINAL) = 502\n_NET_WM_STATE(ATOM) = \n_NET_WM_DESKTOP:  not found.\n"), nil
		default:
			return nil, errors.New("unexpected xprop args: " + joined)
		}
	}
	if !mgr.isForegroundWindowBlocked(context.Background()) {
		t.Fatal("xprop fallback must fail closed when desktop properties are absent")
	}
}

func TestLocalLinuxPyListX11WindowsEmitsWMClass(t *testing.T) {
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable")
	}
	script := `
import importlib.util, json
spec = importlib.util.spec_from_file_location("local_linux", "local_linux.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
mod.active_window = lambda: "101"
mod._enumerate_x11_windows = lambda: [101]
mod._atspi_app_names = lambda: {555: "Firefox"}
mod._window_is_shell = lambda wid: False
mod._window_geometry = lambda wid: (0, 0, 800, 600)
mod._window_exists = lambda wid: True
mod._window_pid = lambda wid: 555
mod._window_title = lambda wid: "Mozilla Firefox"
mod._window_wm_class = lambda wid: ("Navigator", "firefox")
mod._window_is_hidden = lambda wid: False
print(json.dumps(mod.list_x11_windows()))
`
	out, err := exec.Command(pythonBin, "-c", script).CombinedOutput()
	if err != nil {
		t.Fatalf("local_linux.py list_x11_windows failed: %v (%s)", err, string(out))
	}
	if !strings.Contains(string(out), `"wm_class": "Navigator.firefox"`) || !strings.Contains(string(out), `"class": "firefox"`) || !strings.Contains(string(out), `"app_name": "Firefox"`) {
		t.Fatalf("expected class, wm_class, and app_name in list_x11_windows output, got: %s", string(out))
	}
}
