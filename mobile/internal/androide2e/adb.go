package androide2e

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// CommandRunner executes external CLI commands (mocked in unit tests).
type CommandRunner interface {
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
}

// ExecRunner executes commands via os/exec.
type ExecRunner struct{}

// Run executes name with args and returns combined output on error or stdout on success.
func (ExecRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg != "" {
			return stdout.Bytes(), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, msg)
		}
		return stdout.Bytes(), fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return stdout.Bytes(), nil
}

// ADBDevice describes one row from `adb devices -l`.
type ADBDevice struct {
	Serial string
	State  string
	Model  string
}

// ADB wraps adb interactions against a single Android emulator or device.
type ADB struct {
	Bin    string
	Serial string
	Runner CommandRunner
}

// NewADB constructs an ADB client with default ExecRunner when runner is nil.
func NewADB(bin, serial string, runner CommandRunner) *ADB {
	if bin == "" {
		bin = "adb"
	}
	if runner == nil {
		runner = ExecRunner{}
	}
	return &ADB{
		Bin:    bin,
		Serial: strings.TrimSpace(serial),
		Runner: runner,
	}
}

// ShellQuote safely single-quotes s for Android's /system/bin/sh so characters
// like '&', '?', '=', and spaces in deep-link URIs are never interpreted by sh.
func ShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// ABIForMyGoPlatform maps an Android device CPU ABI (`ro.product.cpu.abi`) to
// the matching `mygo build -platform` target.
func ABIForMyGoPlatform(abi string) (string, error) {
	switch strings.TrimSpace(abi) {
	case "arm64-v8a":
		return "android/arm64", nil
	case "x86_64":
		return "android/amd64", nil
	case "armeabi-v7a":
		return "android/arm", nil
	default:
		return "", fmt.Errorf("unsupported Android ABI %q (expected arm64-v8a, x86_64, or armeabi-v7a)", abi)
	}
}

// VerifyAPKContainsABI inspects the APK ZIP archive and verifies that the Go
// shared library for deviceABI (`lib/<deviceABI>/libmygoapp.so`) is packaged.
func VerifyAPKContainsABI(apkPath, deviceABI string) ([]string, error) {
	zr, err := zip.OpenReader(apkPath)
	if err != nil {
		return nil, fmt.Errorf("open apk %s: %w", apkPath, err)
	}
	defer zr.Close()

	want := "lib/" + strings.TrimSpace(deviceABI) + "/libmygoapp.so"
	var foundABIs []string
	seen := map[string]bool{}
	matched := false
	for _, f := range zr.File {
		if !strings.HasPrefix(f.Name, "lib/") || !strings.HasSuffix(f.Name, "/libmygoapp.so") {
			continue
		}
		parts := strings.Split(f.Name, "/")
		if len(parts) == 3 {
			abi := parts[1]
			if !seen[abi] {
				seen[abi] = true
				foundABIs = append(foundABIs, abi)
			}
		}
		if f.Name == want {
			matched = true
		}
	}
	if !matched {
		platformHint, hintErr := ABIForMyGoPlatform(deviceABI)
		if hintErr != nil {
			platformHint = "android"
		}
		return foundABIs, fmt.Errorf(
			"APK %s is missing native library %s (packaged ABIs: %v); rebuild with `mygo build -platform %s`",
			apkPath, want, foundABIs, platformHint,
		)
	}
	return foundABIs, nil
}

// ParseADBDevices parses the output of `adb devices -l`.
func ParseADBDevices(out string) []ADBDevice {
	var devices []ADBDevice
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "List of devices") || strings.HasPrefix(line, "*") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		dev := ADBDevice{
			Serial: fields[0],
			State:  fields[1],
		}
		for _, field := range fields[2:] {
			if model, ok := strings.CutPrefix(field, "model:"); ok {
				dev.Model = model
			}
		}
		devices = append(devices, dev)
	}
	return devices
}

// SelectDevice picks an online device matching preferredSerial, or the sole
// online device when preferredSerial is empty.
func SelectDevice(devices []ADBDevice, preferredSerial string) (ADBDevice, error) {
	preferredSerial = strings.TrimSpace(preferredSerial)
	var online []ADBDevice
	for _, d := range devices {
		if preferredSerial != "" && d.Serial == preferredSerial {
			if d.State != "device" {
				return ADBDevice{}, fmt.Errorf("adb device %s is in state %q (expected \"device\")", d.Serial, d.State)
			}
			return d, nil
		}
		if d.State == "device" {
			online = append(online, d)
		}
	}
	if preferredSerial != "" {
		return ADBDevice{}, fmt.Errorf("adb device %q not found among connected devices", preferredSerial)
	}
	if len(online) == 0 {
		return ADBDevice{}, errors.New("no online Android device or emulator found (connect a device with USB debugging enabled or start an emulator)")
	}
	if len(online) > 1 {
		serials := make([]string, 0, len(online))
		for _, d := range online {
			serials = append(serials, d.Serial)
		}
		return ADBDevice{}, fmt.Errorf("multiple Android devices connected (%s); specify --serial or ANDROID_SERIAL", strings.Join(serials, ", "))
	}
	return online[0], nil
}

func (a *ADB) args(sub ...string) []string {
	if a.Serial == "" {
		return sub
	}
	return append([]string{"-s", a.Serial}, sub...)
}

func (a *ADB) run(ctx context.Context, sub ...string) ([]byte, error) {
	return a.Runner.Run(ctx, a.Bin, a.args(sub...)...)
}

// ListDevices lists all devices visible to `adb devices -l`.
func (a *ADB) ListDevices(ctx context.Context) ([]ADBDevice, error) {
	out, err := a.Runner.Run(ctx, a.Bin, "devices", "-l")
	if err != nil {
		return nil, err
	}
	return ParseADBDevices(string(out)), nil
}

// Shell runs an adb shell command.
func (a *ADB) Shell(ctx context.Context, cmdArgs ...string) (string, error) {
	args := append([]string{"shell"}, cmdArgs...)
	out, err := a.run(ctx, args...)
	return string(out), err
}

// GetProp returns a trimmed Android system property via `adb shell getprop`.
func (a *ADB) GetProp(ctx context.Context, key string) (string, error) {
	out, err := a.Shell(ctx, "getprop", key)
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(out), nil
}

// ScreenSize returns the device display width and height in physical pixels.
func (a *ADB) ScreenSize(ctx context.Context) (int, int, error) {
	out, err := a.Shell(ctx, "wm", "size")
	if err != nil {
		return 0, 0, err
	}
	return ParseScreenSize(out)
}

var screenSizeRE = regexp.MustCompile(`(\d+)x(\d+)`)

// ParseScreenSize parses `adb shell wm size` output, preferring Override size
// over Physical size when both are present.
func ParseScreenSize(out string) (int, int, error) {
	var width, height int
	for _, line := range strings.Split(out, "\n") {
		m := screenSizeRE.FindStringSubmatch(line)
		if len(m) != 3 {
			continue
		}
		w, errW := strconv.Atoi(m[1])
		h, errH := strconv.Atoi(m[2])
		if errW == nil && errH == nil && w > 0 && h > 0 {
			width, height = w, h
		}
	}
	if width == 0 || height == 0 {
		return 0, 0, fmt.Errorf("could not parse screen size from %q", strings.TrimSpace(out))
	}
	return width, height, nil
}

// InstallAPK installs apkPath without auto-granting runtime permissions so
// permission tests can assert both revoked and granted states.
func (a *ADB) InstallAPK(ctx context.Context, apkPath string) error {
	out, err := a.run(ctx, "install", "-r", "-d", apkPath)
	if err != nil {
		return err
	}
	if strings.Contains(string(out), "Failure") {
		return fmt.Errorf("adb install reported failure: %s", strings.TrimSpace(string(out)))
	}
	return nil
}

// ClearAppData wipes the package's local storage and preferences.
func (a *ADB) ClearAppData(ctx context.Context, pkg string) error {
	out, err := a.Shell(ctx, "pm", "clear", pkg)
	if err != nil {
		return err
	}
	if strings.Contains(out, "Failed") {
		return fmt.Errorf("pm clear %s failed: %s", pkg, strings.TrimSpace(out))
	}
	return nil
}

// ForceStop terminates the package process.
func (a *ADB) ForceStop(ctx context.Context, pkg string) error {
	_, err := a.Shell(ctx, "am", "force-stop", pkg)
	return err
}

// StartMain launches the launcher Activity and waits for start completion.
func (a *ADB) StartMain(ctx context.Context, component, automationSocket string) (string, error) {
	if strings.TrimSpace(automationSocket) != "" {
		cmdStr := fmt.Sprintf("am start -W -n %s --es mygo.env %s",
			ShellQuote(component),
			ShellQuote("MYGO_AUTOMATION="+automationSocket),
		)
		return a.Shell(ctx, cmdStr)
	}
	return a.Shell(ctx, "am", "start", "-W", "-n", component)
}

// StartDeepLink sends an ACTION_VIEW Intent with a safely shell-quoted URI.
func (a *ADB) StartDeepLink(ctx context.Context, component, uri string) (string, error) {
	cmdStr := fmt.Sprintf("am start -W -a android.intent.action.VIEW -d %s -n %s",
		ShellQuote(uri),
		ShellQuote(component),
	)
	out, err := a.Shell(ctx, cmdStr)
	if err != nil {
		return out, err
	}
	if strings.Contains(out, "Error:") || strings.Contains(out, "Exception") {
		return out, fmt.Errorf("am start deep link error: %s", strings.TrimSpace(out))
	}
	return out, nil
}

// PIDOf returns all running PIDs for pkg, or an empty slice if not running.
func (a *ADB) PIDOf(ctx context.Context, pkg string) ([]string, error) {
	out, err := a.Shell(ctx, "pidof", pkg)
	if err != nil {
		// pidof exits 1 when no matching process is running.
		if strings.TrimSpace(out) == "" {
			return nil, nil
		}
		return nil, err
	}
	return strings.Fields(strings.TrimSpace(out)), nil
}

// GrantPermission grants a runtime permission to pkg.
func (a *ADB) GrantPermission(ctx context.Context, pkg, perm string) error {
	_, err := a.Shell(ctx, "pm", "grant", pkg, perm)
	return err
}

// RevokePermission revokes a runtime permission from pkg.
func (a *ADB) RevokePermission(ctx context.Context, pkg, perm string) error {
	_, err := a.Shell(ctx, "pm", "revoke", pkg, perm)
	return err
}

// DumpsysPackage returns `adb shell dumpsys package <pkg>`.
func (a *ADB) DumpsysPackage(ctx context.Context, pkg string) (string, error) {
	return a.Shell(ctx, "dumpsys", "package", pkg)
}

// ResolveActivity queries Android PackageManager for which Activity handles uri.
func (a *ADB) ResolveActivity(ctx context.Context, uri string) (string, error) {
	cmdStr := fmt.Sprintf("cmd package resolve-activity --brief -a android.intent.action.VIEW -d %s", ShellQuote(uri))
	out, err := a.Shell(ctx, cmdStr)
	if err != nil {
		// Fallback for older API levels where `pm resolve-activity` is preferred.
		fallbackCmd := fmt.Sprintf("pm resolve-activity -a android.intent.action.VIEW -d %s", ShellQuote(uri))
		out2, err2 := a.Shell(ctx, fallbackCmd)
		if err2 != nil {
			return out, err
		}
		return out2, nil
	}
	return out, nil
}

// ReverseTCP exposes host localPort at 127.0.0.1:remotePort inside the Android target.
func (a *ADB) ReverseTCP(ctx context.Context, remotePort, localPort int) error {
	_, err := a.run(ctx, "reverse", fmt.Sprintf("tcp:%d", remotePort), fmt.Sprintf("tcp:%d", localPort))
	return err
}

// RemoveReverseTCP tears down a single reverse TCP forwarding rule.
func (a *ADB) RemoveReverseTCP(ctx context.Context, remotePort int) error {
	_, err := a.run(ctx, "reverse", "--remove", fmt.Sprintf("tcp:%d", remotePort))
	return err
}

// ForwardTCPToAbstract forwards host localPort to an Android abstract Unix socket.
func (a *ADB) ForwardTCPToAbstract(ctx context.Context, localPort int, abstractName string) error {
	name := strings.TrimPrefix(strings.TrimSpace(abstractName), "@")
	_, err := a.run(ctx, "forward", fmt.Sprintf("tcp:%d", localPort), "localabstract:"+name)
	return err
}

// RemoveForwardTCP tears down a single forward TCP rule.
func (a *ADB) RemoveForwardTCP(ctx context.Context, localPort int) error {
	_, err := a.run(ctx, "forward", "--remove", fmt.Sprintf("tcp:%d", localPort))
	return err
}

// DumpUIXML dumps the live Android Accessibility / UIAutomator hierarchy XML.
// It retries transient idle-state errors that can occur while surfaces animate.
func (a *ADB) DumpUIXML(ctx context.Context) (string, error) {
	const remotePath = "/sdcard/linger_e2e_dump.xml"
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(350 * time.Millisecond):
			}
		}
		dumpOut, err := a.Shell(ctx, "uiautomator", "dump", remotePath)
		if err != nil || strings.Contains(dumpOut, "ERROR:") {
			lastErr = fmt.Errorf("uiautomator dump failed: %v (%s)", err, strings.TrimSpace(dumpOut))
			continue
		}
		xmlOut, err := a.Shell(ctx, "cat", remotePath)
		if err != nil {
			lastErr = fmt.Errorf("read %s: %w", remotePath, err)
			continue
		}
		if strings.Contains(xmlOut, "<hierarchy") {
			return xmlOut, nil
		}
		lastErr = fmt.Errorf("uiautomator XML missing <hierarchy> root (%d bytes)", len(xmlOut))
	}
	if lastErr == nil {
		lastErr = errors.New("uiautomator dump failed")
	}
	return "", lastErr
}

// Tap injects a single touch tap at physical pixel coordinates (x, y).
func (a *ADB) Tap(ctx context.Context, x, y int) error {
	_, err := a.Shell(ctx, "input", "tap", strconv.Itoa(x), strconv.Itoa(y))
	return err
}

// Swipe injects a touch swipe gesture from (x1, y1) to (x2, y2).
func (a *ADB) Swipe(ctx context.Context, x1, y1, x2, y2, durationMs int) error {
	_, err := a.Shell(ctx, "input", "swipe",
		strconv.Itoa(x1), strconv.Itoa(y1),
		strconv.Itoa(x2), strconv.Itoa(y2),
		strconv.Itoa(durationMs),
	)
	return err
}

// KeyEvent sends an Android keycode event (for example KEYCODE_BACK).
func (a *ADB) KeyEvent(ctx context.Context, key string) error {
	_, err := a.Shell(ctx, "input", "keyevent", key)
	return err
}

// InputText injects ASCII text into the currently focused Android text input
// via `adb shell input text`. Spaces are encoded as `%s` as required by Android's
// `input` CLI and single-quoted for /system/bin/sh safety.
func (a *ADB) InputText(ctx context.Context, text string) error {
	if text == "" {
		return errors.New("input text must not be empty")
	}
	encoded := strings.ReplaceAll(text, " ", "%s")
	_, err := a.Shell(ctx, fmt.Sprintf("input text %s", ShellQuote(encoded)))
	return err
}

// ScreencapPNG captures the live composited frame buffer (including SurfaceView)
// as raw PNG bytes.
func (a *ADB) ScreencapPNG(ctx context.Context) ([]byte, error) {
	return a.run(ctx, "exec-out", "screencap", "-p")
}

// ClearLogcat clears the device logcat ring buffer.
func (a *ADB) ClearLogcat(ctx context.Context) error {
	_, err := a.run(ctx, "logcat", "-c")
	return err
}

// DumpLogcat returns the current logcat buffer with threadtime timestamps.
func (a *ADB) DumpLogcat(ctx context.Context) (string, error) {
	out, err := a.run(ctx, "logcat", "-d", "-v", "threadtime")
	return string(out), err
}

// AnimationScales holds Android's three global animation scale settings.
type AnimationScales struct {
	Window     string
	Transition string
	Animator   string
}

// GetAnimationScales reads current global animation scales for safe restoration.
func (a *ADB) GetAnimationScales(ctx context.Context) AnimationScales {
	read := func(key string) string {
		out, err := a.Shell(ctx, "settings", "get", "global", key)
		if err != nil {
			return "1.0"
		}
		v := strings.TrimSpace(out)
		if v == "" || v == "null" {
			return "1.0"
		}
		return v
	}
	return AnimationScales{
		Window:     read("window_animation_scale"),
		Transition: read("transition_animation_scale"),
		Animator:   read("animator_duration_scale"),
	}
}

// SetAnimationScales sets Android's three global animation scales.
func (a *ADB) SetAnimationScales(ctx context.Context, s AnimationScales) {
	_, _ = a.Shell(ctx, "settings", "put", "global", "window_animation_scale", s.Window)
	_, _ = a.Shell(ctx, "settings", "put", "global", "transition_animation_scale", s.Transition)
	_, _ = a.Shell(ctx, "settings", "put", "global", "animator_duration_scale", s.Animator)
}
