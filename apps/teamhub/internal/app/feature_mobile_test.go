package app

import (
	"crypto/rand"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
)

func TestRegisterMobileRequiresStaticKeySecret(t *testing.T) {
	t.Parallel()
	withoutSecret := &App{}
	withoutSecret.registerMobile(config.MobileConfig{
		LANAddress:     "127.0.0.1:0",
		PushServiceURL: "https://push.example.com",
	})
	if withoutSecret.mobileGateway != nil {
		t.Fatal("app without StaticKeySecret created mobileGateway")
	}

	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatal(err)
	}
	withSecret := &App{proactive: proactive.New(nil, nil, nil)}
	withSecret.registerMobile(config.MobileConfig{
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
	})
	if withSecret.mobileGateway == nil {
		t.Fatal("app with StaticKeySecret did not create mobileGateway")
	}
	if !withSecret.proactive.HasBlockedTerminalPushEnqueuer() {
		t.Fatal("app with StaticKeySecret did not wire blocked-terminal push on proactive service")
	}
}

func TestPublicMobileRoutesRequireSession(t *testing.T) {
	t.Parallel()
	a := &App{}
	mobileRouteCount := 0
	for _, r := range a.publicRoutes() {
		if strings.HasPrefix(r.path, "/v0/me/phone") || strings.HasPrefix(r.path, "/v0/mobile/") {
			mobileRouteCount++
			if len(r.handlers) != 2 {
				t.Errorf("%s %s has %d handlers, expected session + handler", r.method, r.path, len(r.handlers))
			}
		}
	}
	if mobileRouteCount != 14 {
		t.Fatalf("found %d public mobile routes, want 14", mobileRouteCount)
	}
}

func TestIsLoopbackRemoteAddr(t *testing.T) {
	t.Parallel()
	cases := []struct {
		addr string
		want bool
	}{
		{"127.0.0.1:54321", true},
		{"[::1]:54321", true},
		{"127.0.0.1", true},
		{"::1", true},
		{"192.168.1.42:54321", false},
		{"100.88.12.34:443", false},
		{"", false},
		{"not-an-ip:123", false},
	}
	for _, tc := range cases {
		if got := isLoopbackRemoteAddr(tc.addr); got != tc.want {
			t.Errorf("isLoopbackRemoteAddr(%q) = %v, want %v", tc.addr, got, tc.want)
		}
	}
}
