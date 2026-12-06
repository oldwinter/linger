package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/state"
)

// TestLaunchConfigLeavesBackgroundToPlatform only guards the configuration: a
// fixed light launch color must not come back. The pinned MyGo writes one
// universal launch color (an iOS colorset without appearance variants, an
// Android values/ color without values-night), so a configured color cannot
// follow the system. Leaving it unset lets iOS use the system launch background
// and Android's Theme.MyGo (Theme.DeviceDefault.DayNight) choose the platform
// color. This test does not observe a cold start; that remains unverified
// without a simulator or device.
func TestLaunchConfigLeavesBackgroundToPlatform(t *testing.T) {
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve caller path")
	}
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(file), "..", "..", "mygo.json"))
	if err != nil {
		t.Fatalf("read mygo.json: %v", err)
	}
	var cfg struct {
		IOS struct {
			LaunchScreen json.RawMessage `json:"launchScreen"`
		} `json:"ios"`
		Android struct {
			Splash *string `json:"splash"`
		} `json:"android"`
	}
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("parse mygo.json: %v", err)
	}
	if len(cfg.IOS.LaunchScreen) > 0 {
		t.Fatalf("ios.launchScreen must stay unset so the launch background follows the system, got %s", cfg.IOS.LaunchScreen)
	}
	if cfg.Android.Splash != nil {
		t.Fatalf("android.splash must stay unset so Theme.MyGo.DayNight supplies the launch background, got %q", *cfg.Android.Splash)
	}
}

func TestRouteIncomingDeepLink(t *testing.T) {
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	appStore := state.NewAppStore(state.Options{
		ConfigStore: cfgStore,
		DataDir:     t.TempDir(),
	})
	defer appStore.Disconnect()

	routeIncomingDeepLink(appStore, "lingerx://pair?code=PAIR99")
	if got := appStore.ConsumePendingPairURI(); got != "lingerx://pair?code=PAIR99" {
		t.Fatalf("expected pair URI queued on PendingPairURI, got %q", got)
	}

	routeIncomingDeepLink(appStore, "lingerx://approval/dec_12?room_id=room_1")
	if got := appStore.ConsumePendingDeepLink(); got != "lingerx://approval/dec_12?room_id=room_1" {
		t.Fatalf("expected approval URI queued on PendingDeepLink, got %q", got)
	}

	routeIncomingDeepLink(appStore, "https://evil.example/approval/dec_12")
	if got := appStore.ConsumePendingDeepLink(); got != "" {
		t.Fatalf("expected unsupported scheme ignored, got %q", got)
	}
}
