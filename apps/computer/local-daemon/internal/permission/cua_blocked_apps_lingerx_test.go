package permission

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestCuaBlockedAppsStorePersistenceValidationAndFailClosed(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	store := NewCuaBlockedAppsStore(dir)
	fixedNow := time.Date(2026, 12, 27, 2, 0, 0, 0, time.UTC)
	store.SetNow(func() time.Time { return fixedNow })

	snap := store.Snapshot()
	if snap.FailClosed {
		t.Fatalf("missing store file should start cleanly, got fail_closed=%v", snap.FailClosed)
	}
	if len(snap.SystemEntries) != 4 {
		t.Fatalf("expected 4 immutable system protected apps, got %d", len(snap.SystemEntries))
	}
	if len(snap.Entries) != 0 {
		t.Fatalf("expected 0 user entries initially, got %d", len(snap.Entries))
	}

	var changedCount int
	store.SetOnChange(func() { changedCount++ })

	// Save with mixed case + duplicate entries -> normalized & deduplicated.
	saved, err := store.Save([]CuaBlockedAppEntry{
		{
			ID:        "preset-1password",
			Label:     "1Password",
			MatchKind: CuaMatchKindBundleID,
			Pattern:   "  Com.1Password.1Password  ",
			Source:    CuaBlockedSourcePreset,
		},
		{
			ID:        "dup-1password",
			Label:     "1Password Duplicate",
			MatchKind: CuaMatchKindBundleID,
			Pattern:   "com.1password.1password",
			Source:    CuaBlockedSourceCustom,
		},
		{
			Label:     "KeePassXC",
			MatchKind: CuaMatchKindWMClass,
			Pattern:   "org.keepassxc.KeePassXC",
			Source:    CuaBlockedSourcePicker,
		},
	})
	if err != nil {
		t.Fatalf("Save failed: %v", err)
	}
	if changedCount != 1 {
		t.Fatalf("expected onChange to fire once, got %d", changedCount)
	}
	if len(saved.Entries) != 2 {
		t.Fatalf("expected 2 deduplicated entries, got %d (%+v)", len(saved.Entries), saved.Entries)
	}
	if saved.Entries[0].Pattern != "com.1password.1password" {
		t.Fatalf("expected normalized lowercase pattern, got %q", saved.Entries[0].Pattern)
	}
	if saved.UpdatedAt != "2026-12-27T02:00:00Z" {
		t.Fatalf("unexpected updated_at %q", saved.UpdatedAt)
	}

	// Verify 0600 permissions on Unix.
	filePath := filepath.Join(dir, CuaBlockedAppsFileName)
	info, err := os.Stat(filePath)
	if err != nil {
		t.Fatalf("stat persisted file: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %#o", info.Mode().Perm())
	}

	// Reload in a fresh store instance -> hot matches immediately.
	reloaded := NewCuaBlockedAppsStore(dir)
	if reloaded.IsFailClosed() {
		t.Fatal("valid persisted store unexpectedly fail-closed")
	}
	if len(reloaded.Snapshot().Entries) != 2 {
		t.Fatalf("reloaded entries = %d, want 2", len(reloaded.Snapshot().Entries))
	}

	// Validation rejections: empty, wildcard, path traversal, too long, bad kind/source, over limit.
	invalidCases := []struct {
		name    string
		entries []CuaBlockedAppEntry
	}{
		{
			name:    "empty pattern",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "   "}},
		},
		{
			name:    "wildcard star",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "*"}},
		},
		{
			name:    "wildcard double star",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindBundleID, Pattern: "com.**"}},
		},
		{
			name:    "path traversal",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "../secret"}},
		},
		{
			name:    "slash path",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "/usr/bin/app"}},
		},
		{
			name:    "too long pattern",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: strings.Repeat("a", MaxCuaBlockedAppPatternLen+1)}},
		},
		{
			name:    "invalid match kind",
			entries: []CuaBlockedAppEntry{{MatchKind: "regex", Pattern: "1password"}},
		},
		{
			name:    "system source forbidden on user write",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindBundleID, Pattern: "com.example.app", Source: CuaBlockedSourceSystem}},
		},
		{
			name:    "control character",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: "app\nname"}},
		},
		{
			name:    "punctuation only process",
			entries: []CuaBlockedAppEntry{{MatchKind: CuaMatchKindProcessName, Pattern: ".exe"}},
		},
	}
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, saveErr := store.Save(tc.entries); saveErr == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}

	// Over-limit rejection (>200 entries).
	tooMany := make([]CuaBlockedAppEntry, MaxCuaBlockedAppEntries+1)
	for i := range tooMany {
		tooMany[i] = CuaBlockedAppEntry{
			MatchKind: CuaMatchKindProcessName,
			Pattern:   "app-" + strings.Repeat("x", 2) + string(rune('a'+(i%26))) + string(rune('0'+(i/26)%10)) + string(rune('0'+(i/260)%10)),
			Source:    CuaBlockedSourceCustom,
		}
	}
	if _, err := store.Save(tooMany); err == nil {
		t.Fatalf("expected error for >%d entries", MaxCuaBlockedAppEntries)
	}

	// Corrupt file on disk -> MUST fail closed (never silently treat as empty!).
	if err := os.WriteFile(filePath, []byte(`{"version":1,"entries":[broken`), 0o600); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	corruptStore := NewCuaBlockedAppsStore(dir)
	if !corruptStore.IsFailClosed() {
		t.Fatal("corrupted cua-blocked-apps.json MUST enter fail-closed state")
	}
	corruptSnap := corruptStore.Snapshot()
	if !corruptSnap.FailClosed || corruptSnap.FailClosedReason == "" {
		t.Fatalf("expected FailClosed snapshot metadata, got %+v", corruptSnap)
	}
	if matched, _, fc, _ := corruptStore.MatchIdentity(CuaAppIdentity{AppName: "Calculator", BundleID: "com.apple.calculator"}); !matched || !fc {
		t.Fatalf("fail-closed store must block arbitrary apps, got matched=%v failClosed=%v", matched, fc)
	}

	// Saving a valid list recovers cleanly out of fail-closed mode.
	recovered, err := corruptStore.Save([]CuaBlockedAppEntry{})
	if err != nil {
		t.Fatalf("recovery Save failed: %v", err)
	}
	if recovered.FailClosed || corruptStore.IsFailClosed() {
		t.Fatal("valid Save should clear fail-closed state")
	}
}

func TestCuaBlockedAppsCrossOSMatching(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{Label: "1Password", MatchKind: CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: CuaBlockedSourcePreset},
		{Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "Bitwarden.exe", Source: CuaBlockedSourcePreset},
		{Label: "Windows Security", MatchKind: CuaMatchKindAUMID, Pattern: "Microsoft.SecHealthUI_8wekyb3d8bbwe!SecHealthUI", Source: CuaBlockedSourceCustom},
		{Label: "KeePassXC", MatchKind: CuaMatchKindWMClass, Pattern: "keepassxc", Source: CuaBlockedSourcePicker},
		{Label: "Notes", MatchKind: CuaMatchKindProcessName, Pattern: "note", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	cases := []struct {
		name        string
		id          CuaAppIdentity
		wantBlocked bool
		wantLabel   string
	}{
		{
			name:        "macOS system protected baseline",
			id:          CuaAppIdentity{BundleID: "COM.APPLE.KEYCHAINACCESS", AppName: "Keychain Access"},
			wantBlocked: true,
			wantLabel:   "Keychain Access",
		},
		{
			name:        "macOS bundle id case-insensitive",
			id:          CuaAppIdentity{BundleID: "COM.1PASSWORD.1PASSWORD", AppName: "1Password"},
			wantBlocked: true,
			wantLabel:   "1Password",
		},
		{
			name:        "Windows ExeBase without .exe suffix",
			id:          CuaAppIdentity{ExeBase: "bitwarden"},
			wantBlocked: true,
			wantLabel:   "Bitwarden",
		},
		{
			name:        "Windows HostedExeBase",
			id:          CuaAppIdentity{ExeBase: "ApplicationFrameHost.exe", HostedExeBase: "BITWARDEN.EXE"},
			wantBlocked: true,
			wantLabel:   "Bitwarden",
		},
		{
			name:        "Windows HostedAUMID",
			id:          CuaAppIdentity{ExeBase: "ApplicationFrameHost.exe", HostedAUMID: "microsoft.sechealthui_8wekyb3d8bbwe!sechealthui"},
			wantBlocked: true,
			wantLabel:   "Windows Security",
		},
		{
			name:        "Linux reverse-DNS WM_CLASS segment match",
			id:          CuaAppIdentity{WMClass: "org.keepassxc.KeePassXC", AppName: "KeePassXC"},
			wantBlocked: true,
			wantLabel:   "KeePassXC",
		},
		{
			name:        "No loose substring false positive",
			id:          CuaAppIdentity{AppName: "OneNote", ExeBase: "ONENOTE.EXE", ProcessName: "OneNote"},
			wantBlocked: false,
		},
		{
			name:        "Unblocked Safari",
			id:          CuaAppIdentity{BundleID: "com.apple.Safari", AppName: "Safari"},
			wantBlocked: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotBlocked, gotLabel, _, _ := store.MatchIdentity(tc.id)
			if gotBlocked != tc.wantBlocked {
				t.Fatalf("MatchIdentity(%+v) blocked=%v, want %v", tc.id, gotBlocked, tc.wantBlocked)
			}
			if tc.wantLabel != "" && gotLabel != tc.wantLabel {
				t.Fatalf("MatchIdentity(%+v) label=%q, want %q", tc.id, gotLabel, tc.wantLabel)
			}
		})
	}
}

func TestReviewerBlockedAppOverridesAllowGrantsAndNeverPrompts(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: CuaBlockedSourcePreset},
		{ID: "win-bw", Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "bitwarden.exe", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	requester := newFakeRequester()
	reviewer := &Reviewer{
		Requester: requester,
		// Simulate an existing "always"/task allow grant for 1Password.
		ApprovedComputerApps: map[string]bool{
			"com.1password.1password": true,
			"com.apple.safari":        true,
		},
		BlockedComputerApps: store,
		ResolveComputerTarget: func(_ context.Context, _ string, input string) *Desktop {
			switch input {
			case `{"pid":10}`:
				return &Desktop{BundleID: "com.1password.1password", App: "1Password"}
			case `{"pid":20}`:
				return &Desktop{BundleID: "com.apple.Safari", App: "Safari"}
			case `{"pid":30}`:
				return &Desktop{ExeBase: "Bitwarden.exe", App: "Bitwarden", SkipPerAppGate: true}
			case `{"pid":40}`:
				return &Desktop{ExeBase: "Notepad.exe", App: "Notepad", SkipPerAppGate: true}
			default:
				return nil
			}
		},
	}

	// 1. User-blocked macOS app overrides ApprovedComputerApps and never invokes Requester.
	v := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":10}`}})
	if v.Decision != Deny || v.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("blocked app verdict = %+v, want Deny/%s", v, CodeCuaAppBlockedByUser)
	}
	if !strings.Contains(v.Message, `You blocked "1Password" from assistant access`) {
		t.Fatalf("unexpected denial message: %q", v.Message)
	}
	if len(requester.requests) != 0 {
		t.Fatalf("blocked app must NEVER prompt TeamHub/user, got %d requests", len(requester.requests))
	}

	// 2. Approved unblocked macOS app still succeeds without prompting.
	vAllow := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":20}`}})
	if vAllow.Decision != Allow {
		t.Fatalf("unblocked approved Safari verdict = %+v, want Allow", vAllow)
	}

	// 3. Windows blocked app (SkipPerAppGate=true) still hard-denies even for read-only tool.
	vWinBlocked := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__get_window_state", Input: `{"pid":30}`}})
	if vWinBlocked.Decision != Deny || vWinBlocked.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("Windows blocked read verdict = %+v, want Deny/%s", vWinBlocked, CodeCuaAppBlockedByUser)
	}

	// 4. Windows unblocked app (SkipPerAppGate=true) preserves normal read-only allow.
	vWinAllowed := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__get_window_state", Input: `{"pid":40}`}})
	if vWinAllowed.Decision != Allow {
		t.Fatalf("Windows unblocked read verdict = %+v, want Allow", vWinAllowed)
	}

	// 5. Corrupted fail-closed store denies even approved unblocked Safari without prompting.
	corruptDir := filepath.Join(t.TempDir(), "corrupt-state")
	if err := os.MkdirAll(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(corruptDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, CuaBlockedAppsFileName), []byte("{corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	reviewer.BlockedComputerApps = NewCuaBlockedAppsStore(corruptDir)
	vFailClosed := reviewer.Review(context.Background(), Request{Action: Action{Tool: "mcp__computer__click", Input: `{"pid":20}`}})
	if vFailClosed.Decision != Deny || vFailClosed.Code != CodeCuaAppBlockedByUser {
		t.Fatalf("fail-closed store verdict = %+v, want Deny/%s", vFailClosed, CodeCuaAppBlockedByUser)
	}
	if len(requester.requests) != 0 {
		t.Fatalf("fail-closed store must NEVER prompt TeamHub/user, got %d requests", len(requester.requests))
	}
}

func TestCuaBlockedAppsStoreMatchesLinuxDottedWMClassAndATSPI(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{ID: "picker-ff", Label: "Firefox", MatchKind: CuaMatchKindWMClass, Pattern: "Navigator.firefox", Source: CuaBlockedSourcePicker},
		{ID: "picker-kp", Label: "KeePassXC", MatchKind: CuaMatchKindWMClass, Pattern: "org.keepassxc.KeePassXC", Source: CuaBlockedSourcePicker},
		{ID: "custom-bitwarden", Label: "Bitwarden", MatchKind: CuaMatchKindProcessName, Pattern: "Bitwarden", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	cases := []struct {
		name string
		id   CuaAppIdentity
		want bool
	}{
		{name: "exact wmctrl firefox", id: CuaAppIdentity{WMClass: "Navigator.firefox"}, want: true},
		{name: "case-insensitive firefox wm_class", id: CuaAppIdentity{WMClass: "navigator.Firefox"}, want: true},
		{name: "short AT-SPI Firefox matches Navigator.firefox", id: CuaAppIdentity{AppName: "Firefox", ProcessName: "Firefox"}, want: true},
		{name: "exact reverse-DNS KeePassXC", id: CuaAppIdentity{WMClass: "org.keepassxc.KeePassXC"}, want: true},
		{name: "short AT-SPI KeePassXC matches org.keepassxc.KeePassXC", id: CuaAppIdentity{AppName: "KeePassXC", ProcessName: "KeePassXC"}, want: true},
		{name: "2-segment X11 WM_CLASS matches reverse-DNS picker rule", id: CuaAppIdentity{WMClass: "keepassxc.KeePassXC", AppName: "KeePassXC"}, want: true},
		{name: "manual process_name matches dotted Linux WM_CLASS", id: CuaAppIdentity{WMClass: "bitwarden.Bitwarden"}, want: true},
		{name: "negative: org.keepassxc.KeePassXC must NOT match org.gnome.Terminal", id: CuaAppIdentity{WMClass: "org.gnome.Terminal", AppName: "Terminal", ProcessName: "gnome-terminal"}, want: false},
		{name: "negative: generic prefix org must NOT match", id: CuaAppIdentity{AppName: "org", ProcessName: "org"}, want: false},
		{name: "negative: generic instance Navigator must NOT match", id: CuaAppIdentity{AppName: "Navigator", ProcessName: "Navigator"}, want: false},
		{name: "negative: Navigator.chromium must NOT match Navigator.firefox", id: CuaAppIdentity{WMClass: "Navigator.chromium", AppName: "Chromium"}, want: false},
		{name: "negative: distinct reverse-DNS vendor prefix must NOT match", id: CuaAppIdentity{WMClass: "com.other.KeePassXC", AppName: "OtherVault"}, want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _, _, _ := store.MatchIdentity(tc.id)
			if got != tc.want {
				t.Fatalf("MatchIdentity(%+v) = %v, want %v", tc.id, got, tc.want)
			}
		})
	}
}

func TestCuaBlockedAppsWindowsPathTrailingDotsADSAndShellAppsFolder(t *testing.T) {
	pathBaseCases := []struct {
		raw  string
		want string
	}{
		{raw: `C:\Program Files\1Password\1Password.exe`, want: "1Password.exe"},
		{raw: `C:/Program Files/1Password/1Password.exe`, want: "1Password.exe"},
		{raw: `\\fileserver\apps\1Password.exe`, want: "1Password.exe"},
		{raw: `\\?\C:\Program Files\1Password\1Password.exe`, want: "1Password.exe"},
		{raw: `C:1Password.exe`, want: "1Password.exe"},
		{raw: `"C:\Program Files\1Password\1Password.exe."`, want: "1Password.exe"},
		{raw: `1Password.exe. . `, want: "1Password.exe"},
		{raw: `1Password.exe   `, want: "1Password.exe"},
		{raw: `C:\Program Files\1Password\1Password.exe::$DATA`, want: "1Password.exe"},
		{raw: `1Password.exe:stream`, want: "1Password.exe"},
		{raw: `C:\Program Files\1Password\1Password.exe. . ::$DATA`, want: "1Password.exe"},
		{raw: `shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`, want: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"},
		{raw: `"SHELL:APPSFOLDER/Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"`, want: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"},
		{raw: `C:\`, want: ""},
		{raw: `...`, want: ""},
		{raw: `::$DATA`, want: ""},
	}
	for _, tc := range pathBaseCases {
		if got := NormalizeWindowsAppPathBase(tc.raw); got != tc.want {
			t.Fatalf("NormalizeWindowsAppPathBase(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}

	if got := ExtractWindowsShellAppsFolderAUMID(`shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`); got != "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" {
		t.Fatalf("ExtractWindowsShellAppsFolderAUMID backslash = %q", got)
	}
	if got := ExtractWindowsShellAppsFolderAUMID(`"SHELL:APPSFOLDER/Microsoft.WindowsCalculator_8wekyb3d8bbwe!App."`); got != "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App" {
		t.Fatalf("ExtractWindowsShellAppsFolderAUMID forward-slash = %q", got)
	}
	if got := ExtractWindowsShellAppsFolderAUMID(`C:\Windows\System32\notepad.exe`); got != "" {
		t.Fatalf("ExtractWindowsShellAppsFolderAUMID non-shell = %q, want empty", got)
	}

	store := NewCuaBlockedAppsStore("")
	saved, err := store.Save([]CuaBlockedAppEntry{
		{ID: "win-1pw", Label: "1Password", MatchKind: CuaMatchKindProcessName, Pattern: "1Password.exe.", Source: CuaBlockedSourcePreset},
		{ID: "win-calc", Label: "Calculator", MatchKind: CuaMatchKindAUMID, Pattern: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", Source: CuaBlockedSourceCustom},
	})
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	if saved.Entries[0].Pattern != "1password.exe" {
		t.Fatalf("expected trailing dot normalized on saved process_name pattern, got %q", saved.Entries[0].Pattern)
	}

	matchCases := []struct {
		name string
		id   CuaAppIdentity
		want bool
	}{
		{name: "full backslash path", id: CuaAppIdentity{ProcessName: `C:\Program Files\1Password\1Password.exe`}, want: true},
		{name: "full forward-slash path", id: CuaAppIdentity{ProcessName: `C:/Program Files/1Password/1Password.exe`}, want: true},
		{name: "UNC path", id: CuaAppIdentity{ExeBase: `\\fileserver\apps\1Password.exe`}, want: true},
		{name: "quoted trailing dot path", id: CuaAppIdentity{ProcessName: `"C:\Program Files\1Password\1Password.exe."`}, want: true},
		{name: "trailing dots and spaces", id: CuaAppIdentity{ProcessName: `1Password.exe. . `}, want: true},
		{name: "trailing spaces only", id: CuaAppIdentity{AppName: `1Password.exe   `}, want: true},
		{name: "trailing dot without exe suffix", id: CuaAppIdentity{AppName: `1Password.`}, want: true},
		{name: "NTFS ADS default stream", id: CuaAppIdentity{ProcessName: `C:\Program Files\1Password\1Password.exe::$DATA`}, want: true},
		{name: "NTFS ADS named stream", id: CuaAppIdentity{ProcessName: `1Password.exe:stream`}, want: true},
		{name: "shell AppsFolder AUMID", id: CuaAppIdentity{AUMID: `shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`}, want: true},
		{name: "quoted forward-slash shell AppsFolder AUMID", id: CuaAppIdentity{HostedAUMID: `"SHELL:APPSFOLDER/Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"`}, want: true},
		{name: "negative: allowed notepad path", id: CuaAppIdentity{ProcessName: `C:\Windows\System32\notepad.exe`}, want: false},
		{name: "negative: empty dot-only input", id: CuaAppIdentity{ProcessName: `...`, ExeBase: `::$DATA`}, want: false},
	}
	for _, tc := range matchCases {
		t.Run(tc.name, func(t *testing.T) {
			got, _, _, _ := store.MatchIdentity(tc.id)
			if got != tc.want {
				t.Fatalf("MatchIdentity(%+v) = %v, want %v", tc.id, got, tc.want)
			}
		})
	}
}
