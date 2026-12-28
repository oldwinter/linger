package permission

import "testing"

func TestCuaBlockedAppsR8WindowsExtensionsURIsAnd83ShortNames(t *testing.T) {
	t.Run("ExtractWindowsCustomURIScheme", func(t *testing.T) {
		cases := []struct {
			raw  string
			want string
		}{
			{raw: "1password://open", want: "1password"},
			{raw: `"1Password://vault/item"`, want: "1password"},
			{raw: "bitwarden://unlock", want: "bitwarden"},
			{raw: "1password:open", want: "1password"},
			{raw: "ms-settings:privacy", want: "ms-settings"},
			{raw: "https://example.com", want: ""},
			{raw: "http://example.com/1Password.exe", want: ""},
			{raw: "file:///C:/Program%20Files/1Password/1Password.exe", want: ""},
			{raw: "mailto:user@example.com", want: ""},
			{raw: "about:blank", want: ""},
			{raw: "data:text/plain,hi", want: ""},
			{raw: `C:\Program Files\1Password\1Password.exe`, want: ""},
			{raw: `C:1Password.exe`, want: ""},
			{raw: `1Password.exe::$DATA`, want: ""},
			{raw: `1Password.exe:stream`, want: ""},
			{raw: `shell:AppsFolder\Microsoft.WindowsCalculator_8wekyb3d8bbwe!App`, want: ""},
		}
		for _, tc := range cases {
			if got := ExtractWindowsCustomURIScheme(tc.raw); got != tc.want {
				t.Fatalf("ExtractWindowsCustomURIScheme(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		}
	})

	t.Run("ExtractWindowsFileURIPath and IsGenericWebURI", func(t *testing.T) {
		if got := ExtractWindowsFileURIPath("file:///C:/Program%20Files/1Password/1Password.exe"); got != "C:/Program Files/1Password/1Password.exe" {
			t.Fatalf("ExtractWindowsFileURIPath local = %q", got)
		}
		if got := ExtractWindowsFileURIPath("file://fileserver/apps/1Password.exe"); got != `\\fileserver\apps\1Password.exe` {
			t.Fatalf("ExtractWindowsFileURIPath UNC = %q", got)
		}
		if !IsGenericWebURI("https://example.com") || !IsGenericWebURI("HTTP://EXAMPLE.COM") || !IsGenericWebURI("mailto:a@b.c") {
			t.Fatal("expected generic web URIs to be recognized")
		}
		if IsGenericWebURI("1password://open") || IsGenericWebURI("file:///C:/a.exe") {
			t.Fatal("custom/file URI must not be classified as generic web URI")
		}
		if got := ExtractGenericWebURIExeBase("https://example.com"); got != "" {
			t.Fatalf("https://example.com must not produce an exe base, got %q", got)
		}
		if got := ExtractGenericWebURIExeBase("https://example.com/dl/1Password.exe"); got != "1Password.exe" {
			t.Fatalf("expected 1Password.exe from https download path, got %q", got)
		}
	})

	t.Run("Store matching for non-exe extensions, URIs, and 8.3 short paths with zero false positives", func(t *testing.T) {
		store := NewCuaBlockedAppsStore("")
		if _, err := store.Save([]CuaBlockedAppEntry{
			{ID: "win-1pw", Label: "1Password", MatchKind: CuaMatchKindProcessName, Pattern: "1Password.exe", Source: CuaBlockedSourcePreset},
			{ID: "win-myapp", Label: "My App", MatchKind: CuaMatchKindProcessName, Pattern: "My App.exe", Source: CuaBlockedSourceCustom},
			{ID: "win-chrome", Label: "Chrome", MatchKind: CuaMatchKindProcessName, Pattern: "chrome.exe", Source: CuaBlockedSourceCustom},
			{ID: "win-example", Label: "Example", MatchKind: CuaMatchKindProcessName, Pattern: "example.exe", Source: CuaBlockedSourceCustom},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}

		cases := []struct {
			name string
			id   CuaAppIdentity
			want bool
		}{
			{name: "lnk shortcut", id: CuaAppIdentity{ProcessName: `C:\Users\Public\Desktop\1Password.lnk`}, want: true},
			{name: "double extension exe.lnk", id: CuaAppIdentity{ProcessName: `C:\Users\Public\Desktop\1Password.exe.lnk`}, want: true},
			{name: "url shortcut", id: CuaAppIdentity{ProcessName: `1Password.url`}, want: true},
			{name: "appref-ms shortcut", id: CuaAppIdentity{ProcessName: `1Password.appref-ms`}, want: true},
			{name: "com binary", id: CuaAppIdentity{ProcessName: `C:\Program Files\1Password\1Password.com`}, want: true},
			{name: "scr binary", id: CuaAppIdentity{ProcessName: `1Password.scr`}, want: true},
			{name: "pif binary", id: CuaAppIdentity{ProcessName: `1Password.pif`}, want: true},
			{name: "bat script", id: CuaAppIdentity{ProcessName: `1Password.bat`}, want: true},
			{name: "cmd script", id: CuaAppIdentity{ProcessName: `1Password.cmd`}, want: true},
			{name: "msi installer", id: CuaAppIdentity{ProcessName: `1Password.msi`}, want: true},
			{name: "custom URI scheme", id: CuaAppIdentity{AppName: `1password://open`}, want: true},
			{name: "file URI encoded space", id: CuaAppIdentity{ProcessName: `file:///C:/Program%20Files/1Password/1Password.exe`}, want: true},
			{name: "8.3 short path 1PASSW~1.EXE", id: CuaAppIdentity{ProcessName: `C:\PROGRA~1\1PASSW~1\1PASSW~1.EXE`}, want: true},
			{name: "8.3 short path 1PASS~10.EXE", id: CuaAppIdentity{ProcessName: `C:\PROGRA~1\1PASSW~1\1PASS~10.EXE`}, want: true},
			{name: "8.3 short path 1PASSW~1.LNK", id: CuaAppIdentity{ProcessName: `C:\Users\Public\1PASSW~1.LNK`}, want: true},
			{name: "8.3 short path with stripped space MYAPP~1.EXE", id: CuaAppIdentity{ProcessName: `C:\PROGRA~1\MYAPP~1.EXE`}, want: true},
			{name: "negative: unrelated NOTEPA~1.EXE", id: CuaAppIdentity{ProcessName: `C:\PROGRA~1\NOTEPA~1\NOTEPA~1.EXE`}, want: false},
			{name: "negative: chrome.exe does not match CHROME~1.EXE", id: CuaAppIdentity{ProcessName: `C:\PROGRA~1\CHROME~1.EXE`}, want: false},
			{name: "negative: https://example.com does not match blocked example.exe", id: CuaAppIdentity{AppName: `https://example.com`}, want: false},
			{name: "negative: notepad.exe", id: CuaAppIdentity{ProcessName: `notepad.exe`}, want: false},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				got, _, _, _ := store.MatchIdentity(tc.id)
				if got != tc.want {
					t.Fatalf("MatchIdentity(%+v) = %v, want %v", tc.id, got, tc.want)
				}
			})
		}
	})
}
