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
    (1 << CGEventType.keyDown.rawValue)

private let callback: CGEventTapCallBack = { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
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
    case .keyDown:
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

let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
let runLoop = CFRunLoopGetCurrent()
CFRunLoopAddSource(runLoop, source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
emit("{\"status\":\"ready\"}")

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

type darwinNoCgoMonitor struct {
	isSelfPID func(int) bool

	mu     sync.Mutex
	cancel context.CancelFunc
	stdin  io.WriteCloser
	done   chan struct{}
}

func newPlatformInputMonitor(isSelfPID func(int) bool) InputMonitor {
	return &darwinNoCgoMonitor{isSelfPID: isSelfPID}
}

func (m *darwinNoCgoMonitor) Start(onSignal func(InputSignal)) (bool, error) {
	if onSignal == nil {
		return true, nil
	}
	m.mu.Lock()
	if m.cancel != nil {
		m.mu.Unlock()
		return false, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.cancel = cancel
	m.mu.Unlock()

	if ok := m.tryStartSwiftTap(ctx, onSignal); ok {
		return false, nil
	}
	// Fallback when swiftc or CGEventTap permission is unavailable:
	// passively observe IOHIDSystem HIDIdleTime drops (zero permissions, zero keylogging).
	if ok := m.tryStartHIDIdleFallback(ctx, onSignal); ok {
		return false, nil
	}
	m.mu.Lock()
	m.cancel = nil
	m.mu.Unlock()
	cancel()
	return true, nil
}

func (m *darwinNoCgoMonitor) tryStartSwiftTap(ctx context.Context, onSignal func(InputSignal)) bool {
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
	m.stdin = stdin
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
				Kind      string  `json:"kind"`
				X         float64 `json:"x"`
				Y         float64 `json:"y"`
				HasCoords bool    `json:"has_coords"`
				Click     bool    `json:"click"`
				UserData  int64   `json:"user_data"`
				PID       int     `json:"pid"`
			}
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				continue
			}
			if !sentReady {
				if msg.Status == "ready" {
					sentReady = true
					readyCh <- true
					continue
				}
				if msg.Status == "degraded" {
					sentReady = true
					readyCh <- false
					return
				}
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
	<-done
	m.mu.Lock()
	m.stdin = nil
	m.done = nil
	m.mu.Unlock()
	return false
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

func (m *darwinNoCgoMonitor) tryStartHIDIdleFallback(ctx context.Context, onSignal func(InputSignal)) bool {
	initial, ok := readDarwinHIDIdleDuration(ctx)
	if !ok {
		return false
	}
	done := make(chan struct{})
	m.mu.Lock()
	m.done = done
	m.mu.Unlock()

	go func() {
		defer close(done)
		lastIdle := initial
		ticker := time.NewTicker(120 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				idle, ok := readDarwinHIDIdleDuration(ctx)
				if !ok {
					continue
				}
				if idle < lastIdle && idle < 300*time.Millisecond {
					onSignal(InputSignal{Kind: InputKindPointer, Click: true})
				}
				lastIdle = idle
			}
		}
	}()
	return true
}

func (m *darwinNoCgoMonitor) Stop() {
	m.mu.Lock()
	cancel := m.cancel
	stdin := m.stdin
	done := m.done
	m.cancel = nil
	m.stdin = nil
	m.done = nil
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if stdin != nil {
		_ = stdin.Close()
	}
	if done != nil {
		<-done
	}
}
