//go:build darwin

package localtools

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func requireMacGUITests(t *testing.T) {
	t.Helper()
	if os.Getenv("LINGER_MAC_GUI_TESTS") != "1" {
		t.Skip("skipping live macOS GUI fixture test; set LINGER_MAC_GUI_TESTS=1 to run")
	}
}

type livePanelFixture struct {
	pid         int
	floatingWID float64
	axOnlyWID   float64
	modalWID    float64
	tinyWID     float64
	alphaZeroID float64
	close       func()
}

type hungPanelFixture struct {
	pid   int
	count int
	close func()
}

func startSwiftPanelFixtureProcess(
	t *testing.T,
	tc macDeveloperToolchain,
	label string,
	name string,
	swiftSrc string,
) (string, func()) {
	t.Helper()
	dir := t.TempDir()
	srcPath := filepath.Join(dir, name+".swift")
	binPath := filepath.Join(dir, name)
	if err := os.WriteFile(srcPath, []byte(swiftSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, "-O", srcPath, "-o", binPath).CombinedOutput(); err != nil {
		t.Fatalf("compile %s: %v (%s)", label, err, out)
	}
	cmd := exec.Command(binPath)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		t.Fatal(err)
	}
	startedAt := time.Now()
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		t.Fatal(err)
	}
	var closeOnce sync.Once
	closeFixture := func() {
		closeOnce.Do(func() {
			_ = stdin.Close()
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = cmd.Wait()
			t.Logf("%s closed after %v", label, time.Since(startedAt))
		})
	}
	t.Cleanup(closeFixture)

	lineCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		if sc.Scan() {
			lineCh <- sc.Text()
		} else {
			lineCh <- ""
		}
	}()
	select {
	case raw := <-lineCh:
		return raw, closeFixture
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", label)
		return "", closeFixture
	}
}

// startLivePanelFixture launches a background accessory Swift process hosting
// real CoreGraphics windows (a visible titled layer-3 floating panel, an
// untitled layer-3 floating panel with an Accessibility label only, a visible
// layer-8 modal panel, a tiny 20x20 layer-8 window, and a transparent alpha=0
// layer-8 window) without activating or stealing user focus.
func startLivePanelFixture(t *testing.T, tc macDeveloperToolchain) livePanelFixture {
	t.Helper()
	fixtureSrc := `import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

signal(SIGPIPE, SIG_IGN)
Thread.detachNewThread {
    var buf = [UInt8](repeating: 0, count: 64)
    while true {
        let n = Darwin.read(STDIN_FILENO, &buf, buf.count)
        if n == 0 || (n < 0 && errno != EINTR) {
            Darwin._exit(0)
        }
    }
}
_ = CGMainDisplayID()
var psn = ProcessSerialNumber(highLongOfPSN: 0, lowLongOfPSN: UInt32(kCurrentProcess))
TransformProcessType(&psn, ProcessApplicationTransformState(kProcessTransformToUIElementApplication))
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

func makePanel(title: String, level: NSWindow.Level, width: CGFloat, height: CGFloat, alpha: CGFloat) -> NSPanel {
    let style: NSWindow.StyleMask = title.isEmpty ? [.borderless, .nonactivatingPanel] : [.titled, .utilityWindow, .nonactivatingPanel]
    let panel = NSPanel(
        contentRect: NSRect(x: 120, y: 120, width: width, height: height),
        styleMask: style,
        backing: .buffered,
        defer: false
    )
    panel.title = title
    panel.level = level
    panel.alphaValue = alpha
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.ignoresMouseEvents = true
    panel.hasShadow = false
    panel.orderFrontRegardless()
    return panel
}

let floating = makePanel(title: "LingerParityFloatingPanel", level: .floating, width: 220, height: 160, alpha: 1.0)
let axOnly = makePanel(title: "", level: .floating, width: 210, height: 140, alpha: 1.0)
axOnly.setAccessibilityLabel("LingerAXOnlyFloatingPanel")
axOnly.setAccessibilityTitle("LingerAXOnlyFloatingPanel")
let modal = makePanel(title: "LingerParityModalPanel", level: .modalPanel, width: 260, height: 180, alpha: 1.0)
let tiny = makePanel(title: "LingerParityTinyPanel", level: .modalPanel, width: 20, height: 20, alpha: 1.0)
let transparent = makePanel(title: "LingerParityTransparentPanel", level: .modalPanel, width: 240, height: 150, alpha: 0.0)

DispatchQueue.main.async {
    CFRunLoopRunInMode(.defaultMode, 0.05, false)
    let payload: [String: Any] = [
        "pid": ProcessInfo.processInfo.processIdentifier,
        "floating_wid": floating.windowNumber,
        "ax_only_wid": axOnly.windowNumber,
        "modal_wid": modal.windowNumber,
        "tiny_wid": tiny.windowNumber,
        "alpha_zero_wid": transparent.windowNumber,
    ]
    let data = try! JSONSerialization.data(withJSONObject: payload)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

app.run()
`
	raw, closeFixture := startSwiftPanelFixtureProcess(t, tc, "live NSPanel fixture", "panel-fixture", fixtureSrc)
	var parsed struct {
		PID          int     `json:"pid"`
		FloatingWID  float64 `json:"floating_wid"`
		AXOnlyWID    float64 `json:"ax_only_wid"`
		ModalWID     float64 `json:"modal_wid"`
		TinyWID      float64 `json:"tiny_wid"`
		AlphaZeroWID float64 `json:"alpha_zero_wid"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed.PID <= 0 || parsed.FloatingWID <= 0 || parsed.AXOnlyWID <= 0 || parsed.ModalWID <= 0 {
		t.Fatalf("invalid panel fixture output %q: %v", raw, err)
	}
	return livePanelFixture{
		pid:         parsed.PID,
		floatingWID: parsed.FloatingWID,
		axOnlyWID:   parsed.AXOnlyWID,
		modalWID:    parsed.ModalWID,
		tinyWID:     parsed.TinyWID,
		alphaZeroID: parsed.AlphaZeroWID,
		close:       closeFixture,
	}
}

// startHungPanelFixture launches a 25-panel accessory Swift process whose main
// AppKit thread sleeps to simulate a hung AX target while an independent
// background thread exits immediately via Darwin._exit(0) on stdin EOF.
func startHungPanelFixture(t *testing.T, tc macDeveloperToolchain) hungPanelFixture {
	t.Helper()
	hungSrc := `import AppKit
import CoreGraphics
import Darwin
import Foundation

signal(SIGPIPE, SIG_IGN)
Thread.detachNewThread {
    var buf = [UInt8](repeating: 0, count: 64)
    while true {
        let n = Darwin.read(STDIN_FILENO, &buf, buf.count)
        if n == 0 || (n < 0 && errno != EINTR) {
            Darwin._exit(0)
        }
    }
}
_ = CGMainDisplayID()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

var panels: [NSPanel] = []
for i in 0..<25 {
    let panel = NSPanel(
        contentRect: NSRect(x: 80 + CGFloat(i * 4), y: 80 + CGFloat(i * 4), width: 200, height: 140),
        styleMask: [.borderless, .nonactivatingPanel],
        backing: .buffered,
        defer: false
    )
    panel.title = ""
    panel.setAccessibilityLabel("HungPanel-\(i)")
    panel.level = .floating
    panel.alphaValue = 1.0
    panel.hidesOnDeactivate = false
    panel.isReleasedWhenClosed = false
    panel.ignoresMouseEvents = true
    panel.hasShadow = false
    panel.orderFrontRegardless()
    panels.append(panel)
}

CFRunLoopRunInMode(.defaultMode, 0.05, false)

let payload: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier, "count": panels.count]
let data = try! JSONSerialization.data(withJSONObject: payload)
FileHandle.standardOutput.write(data)
FileHandle.standardOutput.write(Data("\n".utf8))

// Freeze the main AppKit thread so every cross-process AX IPC call (including
// _AXUIElementGetWindow and attribute lookups) blocks until messaging timeout.
Thread.sleep(forTimeInterval: 30.0)
`
	raw, closeFixture := startSwiftPanelFixtureProcess(t, tc, "hung NSPanel fixture", "hung-panel-fixture", hungSrc)
	var parsed struct {
		PID   int `json:"pid"`
		Count int `json:"count"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil || parsed.PID <= 0 || parsed.Count != 25 {
		t.Fatalf("invalid hung fixture output %q: %v", raw, err)
	}
	return hungPanelFixture{
		pid:   parsed.PID,
		count: parsed.Count,
		close: closeFixture,
	}
}

func filterModalPanelsByPID(panels []modalPanel, pid int) []modalPanel {
	filtered := make([]modalPanel, 0, len(panels))
	for _, p := range panels {
		if p.PID == pid {
			filtered = append(filtered, p)
		}
	}
	return filtered
}

func assertModalPanelSlicesMatch(t *testing.T, label string, got, want []modalPanel) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s length mismatch: swift=%+v vs osascript=%+v", label, got, want)
	}
	for i := range got {
		g, w := got[i], want[i]
		if g.WindowID != w.WindowID || g.PID != w.PID || g.AppName != w.AppName || g.Title != w.Title || g.Layer != w.Layer || g.Width != w.Width || g.Height != w.Height {
			t.Fatalf("%s[%d] mismatch: swift=%+v vs osascript=%+v", label, i, g, w)
		}
		switch {
		case (g.Alpha == nil) != (w.Alpha == nil):
			t.Fatalf("%s[%d] alpha nil mismatch: swift=%v vs osascript=%v", label, i, g.Alpha, w.Alpha)
		case g.Alpha != nil && math.Abs(*g.Alpha-*w.Alpha) > 1e-5:
			t.Fatalf("%s[%d] alpha mismatch: swift=%v vs osascript=%v", label, i, *g.Alpha, *w.Alpha)
		}
	}
}
