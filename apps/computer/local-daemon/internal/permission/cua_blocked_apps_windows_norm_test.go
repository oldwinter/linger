package permission

import "testing"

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
