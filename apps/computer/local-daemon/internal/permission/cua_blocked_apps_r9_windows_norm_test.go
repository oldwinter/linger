package permission

import "testing"

func TestCuaBlockedAppsR9WindowsScriptExtensions(t *testing.T) {
	store := NewCuaBlockedAppsStore("")
	if _, err := store.Save([]CuaBlockedAppEntry{
		{ID: "win-1pw", Label: "1Password", MatchKind: CuaMatchKindProcessName, Pattern: "1Password.exe", Source: CuaBlockedSourcePreset},
		{ID: "win-example", Label: "Example", MatchKind: CuaMatchKindProcessName, Pattern: "example.exe", Source: CuaBlockedSourceCustom},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	cases := []struct {
		name string
		id   CuaAppIdentity
		want bool
	}{
		{name: "vbs script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.vbs`}, want: true},
		{name: "vbe script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.vbe`}, want: true},
		{name: "ps1 script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.ps1`}, want: true},
		{name: "hta app", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.hta`}, want: true},
		{name: "wsf script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.wsf`}, want: true},
		{name: "wsh script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.wsh`}, want: true},
		{name: "js script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.js`}, want: true},
		{name: "jse script", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.jse`}, want: true},
		{name: "double extension exe.vbs", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.exe.vbs`}, want: true},
		{name: "double extension ps1.lnk", id: CuaAppIdentity{ProcessName: `C:\scripts\1Password.ps1.lnk`}, want: true},
		{name: "8.3 short vbs", id: CuaAppIdentity{ProcessName: `C:\SCRIPTS\1PASSW~1.VBS`}, want: true},
		{name: "file URI ps1", id: CuaAppIdentity{ProcessName: `file:///C:/scripts/1Password.ps1`}, want: true},
		{name: "https download hta", id: CuaAppIdentity{AppName: `https://example.com/dl/1Password.hta`}, want: true},
		{name: "https download vbs", id: CuaAppIdentity{AppName: `https://example.com/dl/1Password.vbs`}, want: true},
		{name: "https download ps1", id: CuaAppIdentity{AppName: `https://example.com/dl/1Password.ps1`}, want: true},
		{name: "negative benign notepad.vbs", id: CuaAppIdentity{ProcessName: `C:\scripts\notepad.vbs`}, want: false},
		{name: "negative benign hello.ps1", id: CuaAppIdentity{ProcessName: `C:\scripts\hello.ps1`}, want: false},
		{name: "negative benign app.js", id: CuaAppIdentity{ProcessName: `C:\scripts\app.js`}, want: false},
		{name: "negative generic https url", id: CuaAppIdentity{AppName: `https://example.com/docs/index.html`}, want: false},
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
