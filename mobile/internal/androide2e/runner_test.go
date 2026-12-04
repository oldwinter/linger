package androide2e

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/discovery"
)

type fakeADBRunner struct {
	mu                     sync.Mutex
	cameraGrant            bool
	screen                 string // connect, permission, recovery_requesting, recovery_denied, deeplink, rooms, live, work, library, more
	deepLinkURI            string
	validPNG               []byte
	gw                     *Gateway
	commands               []string
	showRecoveryAfterDeny  bool
	recoveryCloseTapsLeft  int
	recoveryDumpsBeforeEnd int
}

func newFakeADBRunner(t *testing.T, gw *Gateway) *fakeADBRunner {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			c := color.NRGBA{245, 244, 239, 255}
			if y >= 150 && y <= 350 && x >= 30 && x <= 370 {
				c = color.NRGBA{32, 92, 220, 255}
			}
			if y >= 700 {
				c = color.NRGBA{22, 24, 28, 255}
			}
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return &fakeADBRunner{
		screen:   "connect",
		validPNG: buf.Bytes(),
		gw:       gw,
	}
}

func (f *fakeADBRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	f.mu.Lock()
	joined := strings.Join(args, " ")
	f.commands = append(f.commands, name+" "+joined)
	f.mu.Unlock()

	// Strip optional -s <serial>.
	if len(args) >= 2 && args[0] == "-s" {
		args = args[2:]
	}
	if len(args) == 0 {
		return nil, nil
	}

	switch args[0] {
	case "devices":
		return []byte("List of devices attached\nemulator-5554\tdevice model:sdk_gphone64_x86_64\n"), nil
	case "install":
		return []byte("Success\n"), nil
	case "reverse":
		return []byte("48210\n"), nil
	case "logcat":
		if len(args) > 1 && args[1] == "-c" {
			return nil, nil
		}
		return []byte("12-04 01:20:00.000  5001  5001 I mygo    : ready\n"), nil
	case "exec-out":
		return f.validPNG, nil
	case "shell":
		return f.handleShell(ctx, strings.Join(args[1:], " "))
	default:
		return nil, nil
	}
}

func (f *fakeADBRunner) handleShell(ctx context.Context, cmd string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()

	switch {
	case strings.HasPrefix(cmd, "getprop ro.product.cpu.abi"):
		return []byte("x86_64\n"), nil
	case strings.HasPrefix(cmd, "getprop ro.build.version.sdk"):
		return []byte("34\n"), nil
	case cmd == "wm size":
		return []byte("Physical size: 1080x2400\n"), nil
	case strings.HasPrefix(cmd, "settings get global"):
		return []byte("1.0\n"), nil
	case strings.HasPrefix(cmd, "settings put global"):
		return nil, nil
	case strings.HasPrefix(cmd, "dumpsys package"):
		return []byte(fmt.Sprintf(`requested permissions:
      android.permission.INTERNET
      android.permission.ACCESS_NETWORK_STATE
      android.permission.CHANGE_WIFI_MULTICAST_STATE
      android.permission.CAMERA
      android.permission.RECORD_AUDIO
      android.permission.MODIFY_AUDIO_SETTINGS
      android.permission.USE_BIOMETRIC
      android.permission.REQUEST_INSTALL_PACKAGES
    runtime permissions:
      android.permission.CAMERA: granted=%v
`, f.cameraGrant)), nil
	case strings.Contains(cmd, "resolve-activity"):
		return []byte(ComponentName + "\n"), nil
	case strings.HasPrefix(cmd, "pm clear"):
		f.screen = "connect"
		return []byte("Success\n"), nil
	case strings.HasPrefix(cmd, "pm revoke") && strings.Contains(cmd, "CAMERA"):
		f.cameraGrant = false
		return nil, nil
	case strings.HasPrefix(cmd, "pm grant") && strings.Contains(cmd, "CAMERA"):
		f.cameraGrant = true
		return nil, nil
	case strings.HasPrefix(cmd, "am force-stop"):
		return nil, nil
	case strings.HasPrefix(cmd, "am start") && strings.Contains(cmd, "ACTION_VIEW") || strings.Contains(cmd, "android.intent.action.VIEW"):
		f.screen = "deeplink"
		f.deepLinkURI = cmd
		return []byte("Status: ok\n"), nil
	case strings.HasPrefix(cmd, "am start"):
		f.screen = "connect"
		return []byte("Status: ok\n"), nil
	case strings.HasPrefix(cmd, "pidof"):
		return []byte("5001\n"), nil
	case strings.HasPrefix(cmd, "uiautomator dump"):
		return []byte("UI hierchary dumped to: /sdcard/linger_e2e_dump.xml\n"), nil
	case strings.HasPrefix(cmd, "cat /sdcard/linger_e2e_dump.xml"):
		// Simulate async PhaseRequestingPermission -> PhasePermissionDenied layout shift.
		if f.screen == "recovery_requesting" {
			f.recoveryDumpsBeforeEnd--
			if f.recoveryDumpsBeforeEnd <= 0 {
				f.screen = "recovery_denied"
			}
		}
		return []byte(f.currentXML()), nil
	case strings.HasPrefix(cmd, "input tap"):
		f.handleTapLocked(ctx, cmd)
		return nil, nil
	case strings.HasPrefix(cmd, "input keyevent"):
		if f.screen == "permission" {
			f.screen = "connect"
		}
		return nil, nil
	default:
		return nil, nil
	}
}

func (f *fakeADBRunner) handleTapLocked(ctx context.Context, cmd string) {
	var x, y int
	_, _ = fmt.Sscanf(cmd, "input tap %d %d", &x, &y)

	// Bottom dock tabs (y around 2250).
	if y >= 2100 {
		switch {
		case x < 216:
			f.screen = "rooms"
		case x < 432:
			f.screen = "live"
		case x < 648:
			f.screen = "work"
		case x < 864:
			f.screen = "library"
		default:
			f.screen = "more"
		}
		return
	}

	switch f.screen {
	case "connect":
		if !f.cameraGrant {
			f.screen = "permission"
		}
	case "permission":
		if f.showRecoveryAfterDeny {
			f.screen = "recovery_requesting"
			f.recoveryDumpsBeforeEnd = 1
		} else {
			f.screen = "connect"
		}
	case "recovery_requesting":
		// Tapping stale requesting-phase coordinates while modal transitions does not dismiss.
	case "recovery_denied":
		// Close button sits at [780,460][980,580]; require hitting it and tolerate dropped first tap.
		if x >= 780 && x <= 980 && y >= 460 && y <= 580 {
			f.recoveryCloseTapsLeft--
			if f.recoveryCloseTapsLeft <= 0 {
				f.screen = "connect"
			}
		}
	case "deeplink":
		// Simulate the app completing real TLS 1.3 pairing against the live local Gateway!
		gw := f.gw
		f.screen = "rooms"
		go func() {
			parsed, err := discovery.ParsePairingURI(gw.PairingURI())
			if err != nil {
				return
			}
			cl, err := api.NewClient(api.ClientConfig{
				BaseURL:        parsed.PrimaryURL(),
				Mode:           api.AuthModeCompanion,
				TLSFingerprint: parsed.TLSFingerprint,
			})
			if err != nil {
				return
			}
			pairResp, err := cl.Pair(ctx, api.PairRequest{
				Code:       parsed.Code,
				DeviceName: "Simulated Android",
				Platform:   "android",
				AppVersion: "0.1.0",
			})
			if err != nil {
				return
			}
			authed, err := api.NewClient(api.ClientConfig{
				BaseURL:        parsed.PrimaryURL(),
				Mode:           api.AuthModeCompanion,
				Token:          pairResp.Token,
				TLSFingerprint: parsed.TLSFingerprint,
			})
			if err != nil {
				return
			}
			_, _ = authed.ListRooms(ctx, pairResp.TenantID, 50, "")
			sseCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			if resp, err := authed.OpenSSE(sseCtx, "/v0/events"); err == nil {
				_ = resp.Body.Close()
			}
		}()
	}
}

func (f *fakeADBRunner) currentXML() string {
	dock := `
    <node text="Rooms" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[0,2180][216,2360]" />
    <node text="Live" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[216,2180][432,2360]" />
    <node text="Work" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[432,2180][648,2360]" />
    <node text="Library" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[648,2180][864,2360]" />
    <node text="More" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[864,2180][1080,2360]" />`

	var body string
	switch f.screen {
	case "permission":
		return `<hierarchy rotation="0">
  <node text="Allow LingerX to take pictures?" package="com.android.permissioncontroller" class="android.widget.TextView" bounds="[80,900][1000,1040]" />
  <node text="Don't allow" resource-id="com.android.permissioncontroller:id/permission_deny_button" package="com.android.permissioncontroller" class="android.widget.Button" clickable="true" enabled="true" bounds="[120,1260][960,1380]" />
</hierarchy>`
	case "recovery_requesting":
		body = `
    <node text="QR Code Scanner" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[80,720][700,800]" />
    <node text="Close" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[780,720][980,840]" />`
	case "recovery_denied":
		body = `
    <node text="QR Code Scanner" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[80,460][700,540]" />
    <node text="Camera Access Needed" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[80,560][960,640]" />
    <node text="Close" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[780,460][980,580]" />`
	case "deeplink":
		body = fmt.Sprintf(`
    <node text="%s" class="android.view.View" package="%s" bounds="[60,400][1000,480]" />
    <node text="Pair Link" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[60,900][1020,1040]" />`,
			GatewayHostName, PackageID, PackageID)
	case "rooms":
		body = `<node text="Product Launch" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,300][1040,460]" />`
	case "live":
		body = `<node text="Approvals" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "work":
		body = `<node text="Issues" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "library":
		body = `<node text="Docs" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "more":
		body = `<node text="Appearance &amp; Language" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[40,260][700,340]" />`
	default:
		body = `
    <node text="No Active Host" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[60,260][800,340]" />
    <node text="Scan QR Code" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[60,520][1020,660]" />`
	}
	return `<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,0][1080,2400]">` + body + dock + `</node></hierarchy>`
}

func TestRunnerFullPipelineWithMockADBAndLiveTLSGateway(t *testing.T) {
	apkPath := filepath.Join(t.TempDir(), "lingerx-x86_64.apk")
	f, err := os.Create(apkPath)
	if err != nil {
		t.Fatalf("create apk: %v", err)
	}
	zw := zip.NewWriter(f)
	w, _ := zw.Create("lib/x86_64/libmygoapp.so")
	_, _ = w.Write([]byte("ELF"))
	_ = zw.Close()
	_ = f.Close()

	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	artifactsDir := filepath.Join(t.TempDir(), "artifacts")

	var logBuf bytes.Buffer
	r := NewRunner(Config{
		APKPath:           apkPath,
		ArtifactsDir:      artifactsDir,
		StepTimeout:       10 * time.Second,
		DisableAnimations: true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("Runner.Run failed: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected report Passed=true, got %+v", rep)
	}
	if len(rep.Steps) != 7 {
		t.Fatalf("expected 7 phases, got %d: %+v", len(rep.Steps), rep.Steps)
	}
	for _, st := range rep.Steps {
		if st.Status != "passed" {
			t.Errorf("step %s status=%s err=%s", st.Name, st.Status, st.Error)
		}
	}

	// Verify report.json, screenshots, and logcat files were written.
	for _, wantFile := range []string{
		"report.json",
		"logcat-full.txt",
		"logcat-app.txt",
		"01-cold-launch-connect-hub.png",
		"02a-camera-revoked-tap.png",
		"02b-camera-granted-tap.png",
		"03-deeplink-prefilled.png",
		"04-paired-rooms.png",
		"05-tab-live.png",
		"06-tab-work.png",
		"07-tab-library.png",
		"08-tab-more.png",
	} {
		if _, err := os.Stat(filepath.Join(artifactsDir, wantFile)); err != nil {
			t.Errorf("expected artifact %s to exist: %v", wantFile, err)
		}
	}

	rawReport, err := os.ReadFile(filepath.Join(artifactsDir, "report.json"))
	if err != nil {
		t.Fatalf("read report.json: %v", err)
	}
	var decoded Report
	if err := json.Unmarshal(rawReport, &decoded); err != nil {
		t.Fatalf("unmarshal report.json: %v", err)
	}
	if !decoded.Passed || decoded.Device.ABI != "x86_64" {
		t.Fatalf("unexpected decoded report: %+v", decoded)
	}
}

func TestRunnerFailsFastOnAPKABIMismatch(t *testing.T) {
	apkPath := filepath.Join(t.TempDir(), "lingerx-arm64.apk")
	f, err := os.Create(apkPath)
	if err != nil {
		t.Fatalf("create apk: %v", err)
	}
	zw := zip.NewWriter(f)
	w, _ := zw.Create("lib/arm64-v8a/libmygoapp.so")
	_, _ = w.Write([]byte("ELF"))
	_ = zw.Close()
	_ = f.Close()

	fakeADB := newFakeADBRunner(t, nil)
	artifactsDir := filepath.Join(t.TempDir(), "artifacts-mismatch")

	var logBuf bytes.Buffer
	r := NewRunner(Config{
		APKPath:      apkPath,
		ArtifactsDir: artifactsDir,
		StepTimeout:  5 * time.Second,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err == nil {
		t.Fatal("expected ABI mismatch error when installing arm64 APK onto x86_64 emulator")
	}
	if rep.Passed {
		t.Fatal("expected Passed=false on ABI mismatch")
	}
	if !strings.Contains(err.Error(), "android/amd64") {
		t.Fatalf("expected android/amd64 rebuild hint, got: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(artifactsDir, "report.json")); statErr != nil {
		t.Fatalf("expected report.json even on preflight failure: %v", statErr)
	}
}

func TestRunnerFailsOnFatalLogcatCrash(t *testing.T) {
	fakeADB := newFakeADBRunner(t, nil)
	crashRunner := &logcatOverrideRunner{
		base:   fakeADB,
		logcat: "12-04 01:22:00.000  5001  5001 E Go      : panic: unexpected nil camera surface\n",
	}
	artifactsDir := filepath.Join(t.TempDir(), "artifacts-crash")

	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir: artifactsDir,
		StepTimeout:  5 * time.Second,
		SkipInstall:  true,
		SkipCamera:   true,
		SkipPairing:  true,
		SkipTabs:     true,
	}, crashRunner, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err == nil {
		t.Fatal("expected logcat_audit failure on Go panic")
	}
	if rep.Passed || len(rep.FatalFindings) == 0 {
		t.Fatalf("expected Passed=false and FatalFindings populated, got %+v", rep)
	}
}

func TestRunnerRetriesDismissingShiftingCameraRecoveryModal(t *testing.T) {
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.showRecoveryAfterDeny = true
	fakeADB.recoveryCloseTapsLeft = 2 // First tap dropped/missed; retry loop must succeed.

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-recovery")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipPairing:       true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("Runner.Run failed on shifting recovery modal: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	if _, err := os.Stat(filepath.Join(artifactsDir, "02a-camera-recovery-modal.png")); err != nil {
		t.Fatalf("expected 02a-camera-recovery-modal.png artifact: %v", err)
	}
}

type logcatOverrideRunner struct {
	base   *fakeADBRunner
	logcat string
}

func (l *logcatOverrideRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	for i, a := range args {
		if a == "logcat" && i+1 < len(args) && args[i+1] == "-d" {
			return []byte(l.logcat), nil
		}
	}
	return l.base.Run(ctx, name, args...)
}
