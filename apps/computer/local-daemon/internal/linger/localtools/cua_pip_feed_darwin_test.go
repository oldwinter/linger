//go:build darwin

// Darwin-specific unit tests verifying WatchPiP policy forwarding to
// windowShareWatcher / LingerWindowShare.app, pip_bounds feedback parsing,
// and macOS version gating (< 14 fallback to cross-platform CUA PiP).
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWindowShareWatcherPolicySyncAndBoundsFeedback(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share-policy.sh")
	script := `#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
  case "$line" in
    *watch*42*)
      printf '{"pip_bounds":{"visible":true,"x":1080,"y":650,"width":340,"height":226,"corner":3}}\n'
      ;;
    *locked\":true*)
      printf '{"pip_bounds":{"visible":false,"corner":1}}\n'
      ;;
  esac
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	boundsCh := make(chan NativeCuaPipBounds, 4)
	watcher := newWindowShareWatcher(scriptPath, nil)
	watcher.setPiPEnabled(true)
	watcher.setOnBoundsChanged(func(b NativeCuaPipBounds) {
		boundsCh <- b
	})
	defer watcher.close()

	// Policy set BEFORE helper spawns must be replayed immediately on startup.
	initialPolicy := DefaultWatchPipPolicy()
	initialPolicy.HideInFullscreen = true
	initialPolicy.AvoidRect = &WatchPipRect{X: 1000, Y: 520, Width: 380, Height: 250}
	watcher.setPiPPolicy(initialPolicy)

	watcher.watchWindowForTask("task-a", 42, 101, "Notes", "com.apple.Notes")

	select {
	case got := <-boundsCh:
		if !got.Visible || got.Bounds == nil || got.Bounds.X != 1080 || got.Bounds.Y != 650 || got.Bounds.Width != 340 {
			t.Fatalf("unexpected initial native bounds: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for pip_bounds callback")
	}

	// Lock screen + vault fill update pushes immediately while helper is running.
	lockedPolicy := initialPolicy
	lockedPolicy.Locked = true
	lockedPolicy.PrivacyVeil = true
	lockedPolicy.PrivacyReason = "locked"
	watcher.setPiPPolicy(lockedPolicy)

	select {
	case got := <-boundsCh:
		if got.Visible || got.Corner != 1 {
			t.Fatalf("expected locked policy to hide native bounds (corner=1), got %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for locked pip_bounds ack")
	}

	watcher.stopAll()
	watcher.close()

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 3 {
		t.Fatalf("expected >= 3 commands (startup policy, watch, locked policy), got %d: %q", len(lines), lines)
	}

	var first map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &first); err != nil {
		t.Fatal(err)
	}
	firstPolicy, ok := first["pip_policy"].(map[string]any)
	if !ok {
		t.Fatalf("first line must replay pip_policy before watch, got %q", lines[0])
	}
	if firstPolicy["hide_in_fullscreen"] != true || firstPolicy["content_protection"] != true {
		t.Fatalf("unexpected startup pip_policy: %#v", firstPolicy)
	}
	avoidObj, ok := firstPolicy["avoid_rect"].(map[string]any)
	if !ok || avoidObj["x"] != float64(1000) || avoidObj["width"] != float64(380) {
		t.Fatalf("expected avoid_rect in startup pip_policy, got %#v", firstPolicy)
	}

	foundLocked := false
	for _, line := range lines[1:] {
		if strings.Contains(line, `"pip_policy"`) && strings.Contains(line, `"locked":true`) {
			foundLocked = true
			break
		}
	}
	if !foundLocked {
		t.Fatalf("expected live locked pip_policy command in log: %q", lines)
	}
}

func TestMacOSVersionGatingForNativeFloatingPIP(t *testing.T) {
	orig := macOSProductVersionFn
	t.Cleanup(func() { macOSProductVersionFn = orig })

	macOSProductVersionFn = func() string { return "13.6.7" }
	if isDarwinNativePipOS() {
		t.Fatal("macOS 13.6.7 must fall back to cross-platform CUA PiP")
	}
	macOSProductVersionFn = func() string { return "14.0" }
	if !isDarwinNativePipOS() {
		t.Fatal("macOS 14.0 must enable native FloatingPIP")
	}
	macOSProductVersionFn = func() string { return "15.4.1" }
	if !isDarwinNativePipOS() {
		t.Fatal("macOS 15.4.1 must enable native FloatingPIP")
	}
}
