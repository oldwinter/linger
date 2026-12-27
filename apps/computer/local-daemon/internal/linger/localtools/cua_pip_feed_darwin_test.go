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
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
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
	macOSProductVersionFn = func() string { return "" }
	if isDarwinNativePipOS() {
		t.Fatal("empty macOS version must fail closed to cross-platform CUA PiP")
	}
}

func TestFloatingPIPSwiftPrivacyGenerationMultiDisplayAndAvoidance(t *testing.T) {
	tc, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context())
	if !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}

	dir := t.TempDir()
	mainSwift := filepath.Join(dir, "main.swift")
	harnessBin := filepath.Join(dir, "floating-pip-unit-test")
	floatingPipSwiftPath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "FloatingPIP.swift")

	testSource := `import Darwin
import Foundation
import CoreGraphics
import ApplicationServices

func emitJSON(_ payload: [String: Any]) {
    _ = payload
}

func activateWatchedPID(_ pid: Int) -> String {
    _ = pid
    return ""
}

func getAXWindowID(_ element: AXUIElement, _ out: UnsafeMutablePointer<CGWindowID>) -> AXError {
    _ = element
    out.pointee = 0
    return .failure
}

func assertTrue(_ cond: Bool, _ msg: String) {
    if !cond {
        fputs("FAIL: \(msg)\n", stderr)
        exit(1)
    }
}

func assertNear(_ a: CGFloat, _ b: CGFloat, _ msg: String) {
    if abs(a - b) > 0.5 {
        fputs("FAIL: \(msg) (got=\(a), want=\(b))\n", stderr)
        exit(1)
    }
}

if #available(macOS 14.0, *) {
    // 1. Privacy generation gate rejects pre-lock and mid-lock buffers after unlock.
    let gate = PIPSampleGenerationGate()
    let preLockGen = gate.currentGeneration
    assertTrue(
        gate.shouldAccept(capturedGeneration: preLockGen, suppressed: false, privacyVeiled: false),
        "pre-lock frame accepted before lock"
    )

    let duringLockGen = gate.advance()
    assertTrue(
        !gate.shouldAccept(capturedGeneration: preLockGen, suppressed: true, privacyVeiled: true),
        "pre-lock frame rejected while locked"
    )
    assertTrue(
        !gate.shouldAccept(capturedGeneration: duringLockGen, suppressed: true, privacyVeiled: true),
        "mid-lock frame rejected while locked"
    )

    let postUnlockGen = gate.advance()
    assertTrue(
        !gate.shouldAccept(capturedGeneration: preLockGen, suppressed: false, privacyVeiled: false),
        "delayed pre-lock buffer rejected after unlock"
    )
    assertTrue(
        !gate.shouldAccept(capturedGeneration: duringLockGen, suppressed: false, privacyVeiled: false),
        "delayed mid-lock buffer rejected after unlock"
    )
    assertTrue(
        gate.shouldAccept(capturedGeneration: postUnlockGen, suppressed: false, privacyVeiled: false),
        "fresh post-unlock buffer accepted"
    )

    let preVeilGen = gate.currentGeneration
    _ = gate.advance()
    assertTrue(
        !gate.shouldAccept(capturedGeneration: preVeilGen, suppressed: false, privacyVeiled: false),
        "pre-veil buffer rejected after generation advance"
    )

    // 2. Multi-display coordinate conversion across negative-X, vertically offset,
    //    and mixed Retina scales when the primary display is not at index 0.
    let leftRetinaDisplay = PIPDisplayDescriptor(
        displayID: 20,
        frame: CGRect(x: -2560, y: -240, width: 2560, height: 1440),
        visibleFrame: CGRect(x: -2560, y: -200, width: 2560, height: 1375),
        backingScaleFactor: 2.0,
        isPrimary: false
    )
    let upperNonRetinaDisplay = PIPDisplayDescriptor(
        displayID: 30,
        frame: CGRect(x: 0, y: 900, width: 1920, height: 1080),
        visibleFrame: CGRect(x: 0, y: 900, width: 1920, height: 1055),
        backingScaleFactor: 1.0,
        isPrimary: false
    )
    let primaryRetinaDisplay = PIPDisplayDescriptor(
        displayID: 10,
        frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
        visibleFrame: CGRect(x: 0, y: 40, width: 1440, height: 835),
        backingScaleFactor: 2.0,
        isPrimary: true
    )
    let displays = [leftRetinaDisplay, upperNonRetinaDisplay, primaryRetinaDisplay]
    let resolvedPrimary = PIPDisplayGeometry.primaryDisplay(in: displays)
    assertTrue(resolvedPrimary?.displayID == 10, "primary display must resolve by isPrimary, not index 0")

    let leftCG = CGRect(x: -2540, y: -280, width: 380, height: 250)
    guard let leftAppKit = PIPDisplayGeometry.appKitRect(fromCGRect: leftCG, displays: displays) else {
        assertTrue(false, "leftAppKit conversion failed")
        exit(1)
    }
    assertNear(leftAppKit.origin.x, -2540, "leftAppKit.x")
    assertNear(leftAppKit.origin.y, 930, "leftAppKit.y")
    let leftRoundTrip = PIPDisplayGeometry.cgRect(fromAppKitRect: leftAppKit, displays: displays)
    assertNear(leftRoundTrip.origin.x, leftCG.origin.x, "leftRoundTrip.x")
    assertNear(leftRoundTrip.origin.y, leftCG.origin.y, "leftRoundTrip.y")
    let leftOwner = PIPDisplayGeometry.bestDisplay(for: leftAppKit, displays: displays)
    assertTrue(leftOwner?.displayID == 20, "leftAppKit must match negative-X secondary display")

    let upperCG = CGRect(x: 1520, y: -270, width: 380, height: 250)
    guard let upperAppKit = PIPDisplayGeometry.appKitRect(fromCGRect: upperCG, displays: displays) else {
        assertTrue(false, "upperAppKit conversion failed")
        exit(1)
    }
    assertNear(upperAppKit.origin.x, 1520, "upperAppKit.x")
    assertNear(upperAppKit.origin.y, 920, "upperAppKit.y")
    let upperRoundTrip = PIPDisplayGeometry.cgRect(fromAppKitRect: upperAppKit, displays: displays)
    assertNear(upperRoundTrip.origin.y, upperCG.origin.y, "upperRoundTrip.y")
    let upperOwner = PIPDisplayGeometry.bestDisplay(for: upperAppKit, displays: displays)
    assertTrue(upperOwner?.displayID == 30, "upperAppKit must match upper 1x secondary display")

    guard let upperPt = PIPDisplayGeometry.appKitPoint(fromCGPoint: CGPoint(x: 100, y: -100), displays: displays) else {
        assertTrue(false, "upperPt conversion failed")
        exit(1)
    }
    assertNear(upperPt.y, 1000, "upperPt.y must flip around primary maxY=900")

    // 3. Avoidance restoration after prior user drag vs drag during avoidance.
    var coord = PIPAvoidanceCoordinator()
    let visible = primaryRetinaDisplay.visibleFrame
    let panelSize = CGSize(width: 340, height: 226)
    let fallback = CGPoint(x: 1082, y: 50)
    let cornerFrames = [
        CGRect(origin: CGPoint(x: 18, y: 600), size: panelSize),
        CGRect(origin: CGPoint(x: 1082, y: 600), size: panelSize),
        CGRect(origin: CGPoint(x: 18, y: 50), size: panelSize),
        CGRect(origin: CGPoint(x: 1082, y: 50), size: panelSize),
    ]

    let draggedHome = CGRect(origin: CGPoint(x: 600, y: 120), size: panelSize)
    coord.noteUserDrag()
    assertTrue(coord.userDraggedPanel, "userDraggedPanel set")
    assertTrue(!coord.userDraggedDuringAvoidance, "not dragged during avoidance yet")

    let overlay = CGRect(x: 580, y: 100, width: 380, height: 250)
    let shifted = coord.resolveFrame(
        currentFrame: draggedHome,
        avoidRect: overlay,
        visibleFrame: visible,
        fallbackOrigin: fallback,
        gap: 14,
        cornerFrames: cornerFrames
    )
    assertTrue(coord.shiftedForExternalAvoid, "avoidance engaged")
    assertTrue(!shifted.intersects(overlay.insetBy(dx: -14, dy: -14)), "shifted frame clears overlay")
    assertNear(shifted.origin.y, overlay.maxY + 14, "stacked directly above overlay")

    let restored = coord.resolveFrame(
        currentFrame: shifted,
        avoidRect: nil,
        visibleFrame: visible,
        fallbackOrigin: fallback,
        gap: 14,
        cornerFrames: cornerFrames
    )
    assertTrue(!coord.shiftedForExternalAvoid, "avoidance cleared on overlay close")
    assertNear(restored.origin.x, draggedHome.origin.x, "restored dragged x")
    assertNear(restored.origin.y, draggedHome.origin.y, "restored dragged y")

    let shiftedAgain = coord.resolveFrame(
        currentFrame: restored,
        avoidRect: overlay,
        visibleFrame: visible,
        fallbackOrigin: fallback,
        gap: 14,
        cornerFrames: cornerFrames
    )
    assertTrue(coord.shiftedForExternalAvoid, "re-entered avoidance")
    assertTrue(!shiftedAgain.intersects(overlay.insetBy(dx: -14, dy: -14)), "re-shifted frame clears overlay")
    coord.noteUserDrag()
    assertTrue(coord.userDraggedDuringAvoidance, "flagged user drag during avoidance")
    assertTrue(!coord.shiftedForExternalAvoid, "cleared shift state on manual drag")

    let newDraggedPos = CGRect(origin: CGPoint(x: 140, y: 300), size: panelSize)
    let stayedWhileOpen = coord.resolveFrame(
        currentFrame: newDraggedPos,
        avoidRect: overlay,
        visibleFrame: visible,
        fallbackOrigin: fallback,
        gap: 14,
        cornerFrames: cornerFrames
    )
    assertNear(stayedWhileOpen.origin.x, newDraggedPos.origin.x, "kept dragged x while overlay open")
    assertNear(stayedWhileOpen.origin.y, newDraggedPos.origin.y, "kept dragged y while overlay open")

    let stayedAfterClose = coord.resolveFrame(
        currentFrame: stayedWhileOpen,
        avoidRect: nil,
        visibleFrame: visible,
        fallbackOrigin: fallback,
        gap: 14,
        cornerFrames: cornerFrames
    )
    assertNear(stayedAfterClose.origin.x, newDraggedPos.origin.x, "kept dragged x after overlay close")
    assertNear(stayedAfterClose.origin.y, newDraggedPos.origin.y, "kept dragged y after overlay close")
    assertTrue(!coord.userDraggedDuringAvoidance, "drag-during-avoidance flag resets for future cycles")
}
print("OK")
`
	if err := os.WriteFile(mainSwift, []byte(testSource), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, mainSwift, floatingPipSwiftPath, "-o", harnessBin).CombinedOutput(); err != nil {
		t.Fatalf("compile FloatingPIP.swift unit harness: %v (%s)", err, out)
	}
	if out, err := exec.Command(harnessBin).CombinedOutput(); err != nil {
		t.Fatalf("run FloatingPIP.swift unit harness: %v (%s)", err, out)
	} else if strings.TrimSpace(string(out)) != "OK" {
		t.Fatalf("unexpected FloatingPIP.swift harness output: %q", string(out))
	}
}

func TestWindowShareWatcherStoppedImmediatelyWhenAppBlockedMidSession(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "commands.log")
	scriptPath := filepath.Join(t.TempDir(), "fake-window-share-block.sh")
	script := `#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> "` + logPath + `"
done
`
	if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}

	store := permission.NewCuaBlockedAppsStore("")
	mgr := &Manager{
		goos:       "darwin",
		uiFeatures: computerconfig.UIFeatures{PiP: true},
		options:    Options{WindowShareHelperPath: scriptPath},
	}
	pip := newCuaPipController(mgr)
	defer pip.Close()
	mgr.cuaPip = pip
	mgr.SetCuaBlockedApps(store)

	nativeOn := true
	pip.mu.Lock()
	pip.nativePipCapableOverride = &nativeOn
	pip.mu.Unlock()

	watcher := mgr.sharedWindowShare()
	defer watcher.close()

	opBlocked := &operation{manager: mgr, label: "task-1p"}
	opAllowed := &operation{manager: mgr, label: "task-notes"}
	mgr.recordComputerUseWindow(opBlocked, 101, "com.1password.1password", "1Password", 42)
	watcher.watchWindowForTask("task-1p", 42, 101, "1Password", "com.1password.1password")
	mgr.recordComputerUseWindow(opAllowed, 202, "com.apple.Notes", "Notes", 99)
	watcher.watchWindowForTask("task-notes", 99, 202, "Notes", "com.apple.Notes")

	// Mid-session user blocks 1Password: ScreenCaptureKit helper must receive stop_task/stop immediately.
	if _, err := store.Save([]permission.CuaBlockedAppEntry{
		{ID: "preset-1pw", Label: "1Password", MatchKind: permission.CuaMatchKindBundleID, Pattern: "com.1password.1password", Source: permission.CuaBlockedSourcePreset},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		raw, _ := os.ReadFile(logPath)
		text := string(raw)
		if strings.Contains(text, `"stop_task":"task-1p"`) && strings.Contains(text, `"stop":42`) {
			if strings.Contains(text, `"stop_task":"task-notes"`) || strings.Contains(text, `"stop":99`) {
				t.Fatalf("unblocked Notes task must stay streaming, log:\n%s", text)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	raw, _ := os.ReadFile(logPath)
	t.Fatalf("timed out waiting for stop_task/stop for blocked 1Password; log:\n%s", string(raw))
}
