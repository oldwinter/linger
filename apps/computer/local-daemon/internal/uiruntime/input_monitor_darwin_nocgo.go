//go:build darwin && !cgo

package uiruntime

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// macInputTapSwiftSource is a minimal listen-only CoreGraphics CGEventTap
// helper compiled on demand under CGO_ENABLED=0 macOS builds. It observes ONLY
// event presence, category (pointer/keyboard/scroll), pointer coordinates, and
// source provenance (kCGEventSourceUserData / kCGEventSourceUnixProcessID).
// It NEVER reads keycodes, characters, shortcuts, text, or window titles.
const macInputTapSwiftSource = `import CoreGraphics
import Foundation

private let selfMagic: Int64 = 0x4C4E475243554101
private var globalTap: CFMachPort?

private func emit(_ line: String) {
    if let data = (line + "\n").data(using: .utf8) {
        try? FileHandle.standardOutput.write(contentsOf: data)
    }
}

private let mask: CGEventMask =
    (1 << CGEventType.mouseMoved.rawValue) |
    (1 << CGEventType.leftMouseDragged.rawValue) |
    (1 << CGEventType.rightMouseDragged.rawValue) |
    (1 << CGEventType.otherMouseDragged.rawValue) |
    (1 << CGEventType.leftMouseDown.rawValue) |
    (1 << CGEventType.rightMouseDown.rawValue) |
    (1 << CGEventType.otherMouseDown.rawValue) |
    (1 << CGEventType.scrollWheel.rawValue) |
    (1 << CGEventType.keyDown.rawValue) |
    (1 << CGEventType.flagsChanged.rawValue)

private let callback: CGEventTapCallBack = { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap = globalTap {
            CGEvent.tapEnable(tap: tap, enable: true)
            let enabled = CGEvent.tapIsEnabled(tap: tap)
            emit("{\"status\":\"tap_disabled\",\"reenabled\":\(enabled ? "true" : "false")}")
        } else {
            emit("{\"status\":\"tap_disabled\",\"reenabled\":false}")
        }
        return Unmanaged.passUnretained(event)
    }
    let userData = event.getIntegerValueField(.eventSourceUserData)
    if userData == selfMagic {
        return Unmanaged.passUnretained(event)
    }
    let pid = event.getIntegerValueField(.eventSourceUnixProcessID)
    switch type {
    case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
        let pt = event.location
        emit("{\"kind\":\"pointer\",\"x\":\(pt.x),\"y\":\(pt.y),\"has_coords\":true,\"click\":false,\"user_data\":\(userData),\"pid\":\(pid)}")
    case .leftMouseDown, .rightMouseDown, .otherMouseDown:
        let pt = event.location
        emit("{\"kind\":\"pointer\",\"x\":\(pt.x),\"y\":\(pt.y),\"has_coords\":true,\"click\":true,\"user_data\":\(userData),\"pid\":\(pid)}")
    case .scrollWheel:
        emit("{\"kind\":\"scroll\",\"user_data\":\(userData),\"pid\":\(pid)}")
    case .keyDown, .flagsChanged:
        emit("{\"kind\":\"keyboard\",\"user_data\":\(userData),\"pid\":\(pid)}")
    default:
        break
    }
    return Unmanaged.passUnretained(event)
}

guard let tap = CGEvent.tapCreate(
    tap: .cgSessionEventTap,
    place: .headInsertEventTap,
    options: .listenOnly,
    eventsOfInterest: mask,
    callback: callback,
    userInfo: nil
) else {
    emit("{\"status\":\"degraded\"}")
    exit(0)
}
globalTap = tap

let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
let runLoop = CFRunLoopGetCurrent()
CFRunLoopAddSource(runLoop, source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
if let loc = CGEvent(source: nil)?.location {
    emit("{\"status\":\"ready\",\"anchor_x\":\(loc.x),\"anchor_y\":\(loc.y),\"has_anchor\":true}")
} else {
    emit("{\"status\":\"ready\"}")
}

// Stop cleanly when stdin closes (parent exited or Stop() closed pipe).
DispatchQueue.global(qos: .utility).async {
    while FileHandle.standardInput.availableData.count > 0 {}
    CGEvent.tapEnable(tap: tap, enable: false)
    if let rl = runLoop {
        CFRunLoopStop(rl)
    }
}

CFRunLoopRun()
`

var (
	macInputTapCacheMu   sync.Mutex
	macInputTapBinPath   string
	macInputTapTried     bool
	macHIDIdleTimeRegexp = regexp.MustCompile(`"HIDIdleTime"\s*=\s*(\d+)`)
)

func resolveMacInputTapHelper(ctx context.Context) string {
	macInputTapCacheMu.Lock()
	if macInputTapTried {
		path := macInputTapBinPath
		macInputTapCacheMu.Unlock()
		return path
	}
	macInputTapTried = true
	macInputTapCacheMu.Unlock()

	if _, err := os.Stat("/usr/bin/swiftc"); err != nil {
		return ""
	}
	cacheRoot, err := os.UserCacheDir()
	if err != nil || cacheRoot == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(macInputTapSwiftSource))
	hash := hex.EncodeToString(sum[:8])
	dir := filepath.Join(cacheRoot, "linger-cua-input-tap")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return ""
	}
	binPath := filepath.Join(dir, "tap-"+hash)
	if info, err := os.Stat(binPath); err == nil && !info.IsDir() {
		macInputTapCacheMu.Lock()
		macInputTapBinPath = binPath
		macInputTapCacheMu.Unlock()
		return binPath
	}

	srcPath := filepath.Join(dir, "tap-"+hash+".swift")
	tmpBin := filepath.Join(dir, "tap-"+hash+".tmp")
	if err := os.WriteFile(srcPath, []byte(macInputTapSwiftSource), 0o600); err != nil {
		return ""
	}
	defer func() { _ = os.Remove(srcPath) }()

	compileCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(compileCtx, "/usr/bin/swiftc", "-O", "-o", tmpBin, srcPath)
	process.Prepare(cmd)
	if err := cmd.Run(); err != nil {
		_ = os.Remove(tmpBin)
		return ""
	}
	if err := os.Rename(tmpBin, binPath); err != nil {
		_ = os.Remove(tmpBin)
		return ""
	}
	macInputTapCacheMu.Lock()
	macInputTapBinPath = binPath
	macInputTapCacheMu.Unlock()
	return binPath
}

// detectHIDIdleActivity reports whether an IOHIDSystem HIDIdleTime sample
// indicates fresh human activity since the previous sample by comparing
// estimated monotonic last-activity timestamps (immune to mid-interval resets
// where idle rises from e.g. 10ms to 50ms over a 120ms sampling period).
func detectHIDIdleActivity(prevSampleMono, prevIdle, curSampleMono, curIdle time.Duration) bool {
	if curSampleMono <= prevSampleMono || curIdle < 0 || prevIdle < 0 {
		return false
	}
	prevActivity := prevSampleMono - prevIdle
	curActivity := curSampleMono - curIdle
	// Allow 15ms scheduling/ioreg-spawn jitter before treating activity time as advanced.
	return curActivity > prevActivity+15*time.Millisecond
}

type darwinNoCgoMonitor struct {
	isSelfPID func(int) bool

	mu           sync.Mutex
	runID        uint64
	cancel       context.CancelFunc
	stdin        io.WriteCloser
	cmd          *exec.Cmd
	done         chan struct{}
	activeHealth MonitorStatusEvent
}

func newPlatformInputMonitor(isSelfPID func(int) bool) InputMonitor {
	return &darwinNoCgoMonitor{isSelfPID: isSelfPID}
}

func (m *darwinNoCgoMonitor) clearIfRunID(runID uint64) context.CancelFunc {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.runID != runID {
		return nil
	}
	cancel := m.cancel
	m.cancel = nil
	m.stdin = nil
	m.cmd = nil
	m.done = nil
	m.activeHealth = MonitorStatusEvent{}
	return cancel
}

func (m *darwinNoCgoMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	ev, err := m.StartWithHealth(onSignal, nil)
	return ev.Health != MonitorHealthActive, err
}

func (m *darwinNoCgoMonitor) StartWithHealth(
	onSignal func(InputSignal),
	onHealth func(MonitorStatusEvent),
) (MonitorStatusEvent, error) {
	if onSignal == nil {
		return MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "no_callback"}, nil
	}
	m.mu.Lock()
	if m.cancel != nil {
		current := m.activeHealth
		if current.Health == "" {
			current = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "monitor_starting"}
		}
		m.mu.Unlock()
		return current, nil
	}
	m.runID++
	runID := m.runID
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.activeHealth = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "monitor_starting"}
	m.mu.Unlock()

	if ok := m.tryStartSwiftTap(ctx, runID, onSignal, onHealth); ok {
		ev := MonitorStatusEvent{Health: MonitorHealthActive}
		m.mu.Lock()
		if m.runID == runID && m.cancel != nil {
			m.activeHealth = ev
		}
		m.mu.Unlock()
		return ev, nil
	}
	// Fallback when swiftc or CGEventTap permission is unavailable:
	// passively observe IOHIDSystem HIDIdleTime advances. Explicitly reported
	// as DEGRADED because IOHIDSystem lacks event-source provenance and jitter
	// coordinates.
	if ok := m.tryStartHIDIdleFallback(ctx, runID, onSignal, onHealth); ok {
		ev := MonitorStatusEvent{
			Health: MonitorHealthDegraded,
			Reason: "idle_poll_fallback",
		}
		m.mu.Lock()
		if m.runID == runID && m.cancel != nil {
			m.activeHealth = ev
		}
		m.mu.Unlock()
		return ev, nil
	}
	if oldCancel := m.clearIfRunID(runID); oldCancel != nil {
		oldCancel()
	} else {
		cancel()
	}
	return MonitorStatusEvent{
		Health: MonitorHealthUnavailable,
		Reason: "permission_denied",
	}, nil
}

func (m *darwinNoCgoMonitor) tryStartSwiftTap(
	ctx context.Context,
	runID uint64,
	onSignal func(InputSignal),
	onHealth func(MonitorStatusEvent),
) bool {
	binPath := resolveMacInputTapHelper(ctx)
	if binPath == "" {
		return false
	}
	cmd := exec.CommandContext(ctx, binPath)
	process.Prepare(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return false
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return false
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		return false
	}
	readyCh := make(chan bool, 1)
	done := make(chan struct{})
	m.mu.Lock()
	if m.runID != runID || ctx.Err() != nil {
		m.mu.Unlock()
		_ = stdin.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return false
	}
	m.stdin = stdin
	m.cmd = cmd
	m.done = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		defer func() {
			_ = stdout.Close()
			_ = cmd.Wait()
		}()
		scanner := bufio.NewScanner(stdout)
		scanner.Buffer(make([]byte, 4096), 64*1024)
		sentReady := false
		for scanner.Scan() {
			var msg struct {
				Status    string  `json:"status"`
				Reenabled *bool   `json:"reenabled"`
				Kind      string  `json:"kind"`
				X         float64 `json:"x"`
				Y         float64 `json:"y"`
				HasCoords bool    `json:"has_coords"`
				Click     bool    `json:"click"`
				UserData  int64   `json:"user_data"`
				PID       int     `json:"pid"`
				HasAnchor bool    `json:"has_anchor"`
				AnchorX   float64 `json:"anchor_x"`
				AnchorY   float64 `json:"anchor_y"`
			}
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				continue
			}
			if !sentReady {
				if msg.Status == "ready" {
					if msg.HasAnchor {
						onSignal(InputSignal{
							Kind:      InputKindPointer,
							X:         msg.AnchorX,
							Y:         msg.AnchorY,
							HasCoords: true,
							IsAnchor:  true,
						})
					}
					sentReady = true
					readyCh <- true
					continue
				}
				if msg.Status == "degraded" {
					readyCh <- false
					return
				}
			}
			if msg.Status == "tap_disabled" {
				if msg.Reenabled != nil && !*msg.Reenabled {
					if oldCancel := m.clearIfRunID(runID); oldCancel != nil {
						oldCancel()
					}
					if onHealth != nil {
						onHealth(MonitorStatusEvent{
							Health: MonitorHealthUnavailable,
							Reason: "tap_disabled",
							Fatal:  true,
						})
					}
					return
				}
				ev := MonitorStatusEvent{
					Health: MonitorHealthDegraded,
					Reason: "tap_disabled",
				}
				m.mu.Lock()
				if m.runID == runID && m.cancel != nil {
					m.activeHealth = ev
				}
				m.mu.Unlock()
				if onHealth != nil {
					onHealth(ev)
				}
				continue
			}
			sig, ok := ClassifyDarwinEvent(
				InputKind(msg.Kind),
				msg.X,
				msg.Y,
				msg.HasCoords,
				msg.Click,
				msg.UserData,
				msg.PID,
				m.isSelfPID,
			)
			if ok {
				onSignal(sig)
			}
		}
		if !sentReady {
			readyCh <- false
			return
		}
		// Helper exited AFTER declaring ready while stop was NOT requested.
		// Atomically clear this generation's monitor state BEFORE notifying
		// onHealth so a backoff retry actually spawns a fresh helper process.
		if ctx.Err() == nil {
			if oldCancel := m.clearIfRunID(runID); oldCancel != nil {
				oldCancel()
			}
			if onHealth != nil {
				onHealth(MonitorStatusEvent{
					Health: MonitorHealthUnavailable,
					Reason: "helper_exited",
					Fatal:  true,
				})
			}
		}
	}()

	select {
	case ok := <-readyCh:
		if ok {
			return true
		}
	case <-time.After(1500 * time.Millisecond):
	}
	_ = stdin.Close()
	waitBoundedHelperExit(cmd, done, 400*time.Millisecond, time.Second)
	m.mu.Lock()
	if m.runID == runID {
		m.stdin = nil
		m.cmd = nil
		m.done = nil
	}
	m.mu.Unlock()
	return false
}

func waitBoundedHelperExit(cmd *exec.Cmd, done <-chan struct{}, grace, killWait time.Duration) {
	if done == nil {
		return
	}
	select {
	case <-done:
		return
	case <-time.After(grace):
	}
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	select {
	case <-done:
	case <-time.After(killWait):
	}
}

func readDarwinHIDIdleDuration(ctx context.Context) (time.Duration, bool) {
	probeCtx, cancel := context.WithTimeout(ctx, 250*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, "/usr/sbin/ioreg", "-c", "IOHIDSystem", "-d", "4")
	process.Prepare(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	if err := cmd.Run(); err != nil {
		return 0, false
	}
	match := macHIDIdleTimeRegexp.FindSubmatch(out.Bytes())
	if len(match) < 2 {
		return 0, false
	}
	ns, err := strconv.ParseInt(strings.TrimSpace(string(match[1])), 10, 64)
	if err != nil || ns < 0 {
		return 0, false
	}
	return time.Duration(ns), true
}

func (m *darwinNoCgoMonitor) tryStartHIDIdleFallback(
	ctx context.Context,
	runID uint64,
	onSignal func(InputSignal),
	onHealth func(MonitorStatusEvent),
) bool {
	startTime := time.Now()
	initial, ok := readDarwinHIDIdleDuration(ctx)
	if !ok {
		return false
	}
	done := make(chan struct{})
	m.mu.Lock()
	if m.runID != runID || ctx.Err() != nil {
		m.mu.Unlock()
		return false
	}
	m.done = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		prevMono := time.Since(startTime)
		prevIdle := initial
		consecutiveFailures := 0
		ticker := time.NewTicker(120 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				idle, ok := readDarwinHIDIdleDuration(ctx)
				nowMono := time.Since(startTime)
				if !ok {
					consecutiveFailures++
					if consecutiveFailures >= 5 && ctx.Err() == nil {
						if oldCancel := m.clearIfRunID(runID); oldCancel != nil {
							oldCancel()
						}
						if onHealth != nil {
							onHealth(MonitorStatusEvent{
								Health: MonitorHealthUnavailable,
								Reason: "idle_poll_failed",
								Fatal:  true,
							})
						}
						return
					}
					continue
				}
				consecutiveFailures = 0
				if detectHIDIdleActivity(prevMono, prevIdle, nowMono, idle) {
					onSignal(InputSignal{
						Kind:            InputKindPointer,
						HasCoords:       false,
						AmbiguousSource: true,
					})
				}
				prevMono = nowMono
				prevIdle = idle
			}
		}
	}()
	return true
}

func (m *darwinNoCgoMonitor) Stop() {
	m.mu.Lock()
	m.runID++
	cancel := m.cancel
	stdin := m.stdin
	cmd := m.cmd
	done := m.done
	m.cancel = nil
	m.stdin = nil
	m.cmd = nil
	m.done = nil
	m.activeHealth = MonitorStatusEvent{}
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if stdin != nil {
		_ = stdin.Close()
	}
	waitBoundedHelperExit(cmd, done, 400*time.Millisecond, time.Second)
}
