package corebridge

import (
	"net/url"
	"testing"
)

func TestResolveMediaURLSecurityPolicy(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name     string
		base     string
		raw      string
		wantOK   bool
		wantFull string
	}{
		{
			name:     "valid relative path resolves against host",
			base:     "https://hub.example.com",
			raw:      "/v0/files/1",
			wantOK:   true,
			wantFull: "https://hub.example.com/v0/files/1",
		},
		{
			name:     "valid same-origin absolute url",
			base:     "https://hub.example.com",
			raw:      "https://hub.example.com/v0/files/1",
			wantOK:   true,
			wantFull: "https://hub.example.com/v0/files/1",
		},
		{
			name:   "embedded userinfo rejected",
			base:   "https://hub.example.com",
			raw:    "https://user:pass@hub.example.com/v0/files/1",
			wantOK: false,
		},
		{
			name:   "empty userinfo marker rejected",
			base:   "https://hub.example.com",
			raw:    "https://@hub.example.com/v0/files/1",
			wantOK: false,
		},
		{
			name:   "scheme-relative userinfo rejected",
			base:   "https://hub.example.com",
			raw:    "//user:pass@hub.example.com/v0/files/1",
			wantOK: false,
		},
		{
			name:   "base endpoint with userinfo rejected",
			base:   "https://user:pass@hub.example.com",
			raw:    "/v0/files/1",
			wantOK: false,
		},
		{
			name:   "empty base endpoint rejects absolute external url",
			base:   "",
			raw:    "https://evil.attacker.invalid/phish",
			wantOK: false,
		},
		{
			name:   "whitespace base endpoint rejects relative url",
			base:   "   ",
			raw:    "/v0/files/1",
			wantOK: false,
		},
		{
			name:   "cross-origin absolute url rejected",
			base:   "https://hub.example.com",
			raw:    "https://evil.attacker.invalid/v0/files/1",
			wantOK: false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _, err := resolveMediaURL(tc.base, tc.raw)
			if tc.wantOK {
				if err != nil {
					t.Fatalf("resolveMediaURL(%q, %q) unexpected error: %v", tc.base, tc.raw, err)
				}
				if got != tc.wantFull {
					t.Fatalf("resolveMediaURL(%q, %q) = %q, want %q", tc.base, tc.raw, got, tc.wantFull)
				}
				return
			}
			if err == nil {
				t.Fatalf("resolveMediaURL(%q, %q) = %q, want error", tc.base, tc.raw, got)
			}
		})
	}
}

func TestWorkspaceActionScopesSettings(t *testing.T) {
	t.Parallel()
	for _, action := range []string{
		"settings.profile.get",
		"settings.companion.status",
		"settings.push.get",
		"push.configure",
		"push.syncGrant",
		"push.syncLiveActivityGrant",
		"push.clearLiveActivityGrant",
		"push.register",
		"host.rotateToken",
	} {
		if !workspaceAction(action) {
			t.Fatalf("workspaceAction(%q) = false, want true", action)
		}
	}
	for _, action := range []string{
		"host.connect",
		"lifecycle.lock",
		"prefs.get",
		"push.tokenRefreshed",
		"push.messageReceived",
		"push.notificationOpened",
	} {
		if workspaceAction(action) {
			t.Fatalf("workspaceAction(%q) = true, want false", action)
		}
	}
}

func TestSameMediaOriginRejectsUserinfo(t *testing.T) {
	t.Parallel()
	base, err := url.Parse("https://hub.example.com/")
	if err != nil {
		t.Fatal(err)
	}
	withUser, err := url.Parse("https://user:pass@hub.example.com/v0/files/1")
	if err != nil {
		t.Fatal(err)
	}
	if sameMediaOrigin(base, withUser) {
		t.Fatal("sameMediaOrigin must reject redirect target containing embedded userinfo")
	}
	if sameMediaOrigin(withUser, base) {
		t.Fatal("sameMediaOrigin must reject base URL containing embedded userinfo")
	}
}
