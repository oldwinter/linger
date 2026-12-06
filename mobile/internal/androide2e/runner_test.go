package androide2e

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net"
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
	mu                            sync.Mutex
	cameraGrant                   bool
	screen                        string // connect, home, permission, recovery_requesting, recovery_denied, live_scanner, deeplink, rooms, organize_sheet, chat, live, work, library, more
	deepLinkURI                   string
	validPNG                      []byte
	gw                            *Gateway
	authedClient                  *api.Client
	tenantID                      string
	commands                      []string
	showRecoveryAfterDeny         bool
	recoveryCloseTapsLeft         int
	recoveryDumpsBeforeEnd        int
	backExitsAppOnConnect         bool
	exitedToHomeCount             int
	emptyDumpsOnRevokedTap        int
	emptyDumpsOnGrantedTap        int
	emptyDumpsRemaining           int
	showScannerOverlayWhenGranted bool
	backgroundOnGrant             bool
	killProcessOnGrant            bool
	processRunning                bool
	shiftScanButtonOnRevokedTap   bool
	scanButtonShifted             bool
	blackPNG                      []byte
	transientBlackScreencapsLeft  int
	emptyDumpsOnMoreTab           int
	dumpIdleErrorsOnMoreTab       int
	dumpIdleErrorsRemaining       int
	dropMoreTabTaps               int
	anrOnMoreTab                  bool
	killProcessOnMoreTab          bool
	blackOnMoreTab                bool
	sortRunningFirst              bool
	invertRunningFirstOrder       bool
	composerFocused               bool
	draftText                     string
	sentMessages                  []string
	dropSendTaps                  int
	skipBackendPost               bool
	skipFrontendEcho              bool
	anrOnSend                     bool
	emptyDumpsOnRoomChat          int
	includeOccludedDiffEditText   bool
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
	var blackBuf bytes.Buffer
	blackImg := image.NewNRGBA(image.Rect(0, 0, 400, 800))
	for y := 0; y < 800; y++ {
		for x := 0; x < 400; x++ {
			blackImg.SetNRGBA(x, y, color.NRGBA{0, 0, 0, 255})
		}
	}
	if err := png.Encode(&blackBuf, blackImg); err != nil {
		t.Fatalf("encode black png: %v", err)
	}
	return &fakeADBRunner{
		screen:         "connect",
		validPNG:       buf.Bytes(),
		blackPNG:       blackBuf.Bytes(),
		gw:             gw,
		processRunning: true,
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
	case "forward":
		return nil, nil
	case "logcat":
		if len(args) > 1 && args[1] == "-c" {
			return nil, nil
		}
		return []byte("12-04 01:20:00.000  5001  5001 I mygo    : ready\n"), nil
	case "exec-out":
		f.mu.Lock()
		if f.blackOnMoreTab && f.screen == "more" {
			out := f.blackPNG
			f.mu.Unlock()
			return out, nil
		}
		if f.transientBlackScreencapsLeft > 0 {
			f.transientBlackScreencapsLeft--
			out := f.blackPNG
			f.mu.Unlock()
			return out, nil
		}
		out := f.validPNG
		f.mu.Unlock()
		return out, nil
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
		if f.backgroundOnGrant {
			f.screen = "home"
		}
		if f.killProcessOnGrant {
			f.processRunning = false
			f.screen = "home"
		}
		return nil, nil
	case strings.HasPrefix(cmd, "am force-stop"):
		f.processRunning = false
		return nil, nil
	case strings.HasPrefix(cmd, "am start") && strings.Contains(cmd, "ACTION_VIEW") || strings.Contains(cmd, "android.intent.action.VIEW"):
		f.processRunning = true
		f.screen = "deeplink"
		f.deepLinkURI = cmd
		return []byte("Status: ok\n"), nil
	case strings.HasPrefix(cmd, "am start"):
		f.processRunning = true
		f.screen = "connect"
		return []byte("Status: ok\n"), nil
	case strings.HasPrefix(cmd, "pidof"):
		if !f.processRunning {
			return nil, fmt.Errorf("exit status 1")
		}
		return []byte("5001\n"), nil
	case strings.HasPrefix(cmd, "uiautomator dump"):
		if f.dumpIdleErrorsRemaining > 0 {
			f.dumpIdleErrorsRemaining--
			return []byte("ERROR: could not get idle state\n"), nil
		}
		return []byte("UI hierchary dumped to: /sdcard/linger_e2e_dump.xml\n"), nil
	case strings.HasPrefix(cmd, "cat /sdcard/linger_e2e_dump.xml"):
		if f.emptyDumpsRemaining > 0 {
			f.emptyDumpsRemaining--
			if f.screen == "more" {
				// Exact Run 47508785680 childless root FrameLayout dump (visible: [], packages: [dev.oldwinter.lingerx.mobile]).
				return []byte(`<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,128][360,720]" /></hierarchy>`), nil
			}
			return []byte(`<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,0][1080,2400]"><node class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[0,0][1080,2400]" /></node></hierarchy>`), nil
		}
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
	case strings.HasPrefix(cmd, "input text "):
		if f.screen == "chat" && f.composerFocused {
			raw := strings.TrimSpace(strings.TrimPrefix(cmd, "input text "))
			raw = strings.Trim(raw, "'\"")
			raw = strings.ReplaceAll(raw, "%s", " ")
			f.draftText += raw
		}
		return nil, nil
	case strings.HasPrefix(cmd, "input keyevent"):
		if strings.Contains(cmd, "KEYCODE_BACK") {
			switch f.screen {
			case "permission":
				f.screen = "connect"
			case "connect":
				if f.backExitsAppOnConnect {
					f.screen = "home"
					f.exitedToHomeCount++
				}
			}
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
			if f.emptyDumpsOnRoomChat > 0 {
				f.emptyDumpsRemaining = f.emptyDumpsOnRoomChat
				f.emptyDumpsOnRoomChat = 0
			}
		case x < 432:
			f.screen = "live"
		case x < 648:
			f.screen = "work"
		case x < 864:
			f.screen = "library"
		default:
			if f.dropMoreTabTaps > 0 {
				f.dropMoreTabTaps--
				return
			}
			if f.anrOnMoreTab {
				f.screen = "anr"
				return
			}
			f.screen = "more"
			if f.killProcessOnMoreTab {
				f.processRunning = false
				f.emptyDumpsRemaining = 100
				return
			}
			f.emptyDumpsRemaining = f.emptyDumpsOnMoreTab
			f.dumpIdleErrorsRemaining = f.dumpIdleErrorsOnMoreTab
		}
		return
	}

	switch f.screen {
	case "connect":
		if !f.cameraGrant {
			if f.shiftScanButtonOnRevokedTap && !f.scanButtonShifted {
				// Simulate async update banner appearing right before the first tap lands,
				// shifting Scan QR Code down from [60,520][1020,660] to [60,680][1020,820].
				f.scanButtonShifted = true
				return
			}
			minY, maxY := 520, 660
			if f.scanButtonShifted {
				minY, maxY = 680, 820
			}
			if x >= 60 && x <= 1020 && y >= minY && y <= maxY {
				f.screen = "permission"
				f.emptyDumpsRemaining = f.emptyDumpsOnRevokedTap
			}
		} else if f.showScannerOverlayWhenGranted {
			minY, maxY := 520, 660
			if f.scanButtonShifted {
				minY, maxY = 680, 820
			}
			if x >= 60 && x <= 1020 && y >= minY && y <= maxY {
				f.screen = "live_scanner"
				f.emptyDumpsRemaining = f.emptyDumpsOnGrantedTap
			}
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
	case "live_scanner":
		// Cancel button sits at [40,140][260,240].
		if x >= 40 && x <= 260 && y >= 140 && y <= 240 {
			f.screen = "connect"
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
			f.mu.Lock()
			f.authedClient = authed
			f.tenantID = pairResp.TenantID
			f.mu.Unlock()
			_, _ = authed.ListRooms(ctx, pairResp.TenantID, 50, "")
			sseCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			if resp, err := authed.OpenSSE(sseCtx, "/v0/events"); err == nil {
				_ = resp.Body.Close()
			}
		}()
	case "rooms":
		// Sort & organize button sits at [920,260][1040,360].
		if x >= 920 && x <= 1040 && y >= 260 && y <= 360 {
			f.screen = "organize_sheet"
			return
		}
		// Product Launch row button sits at [40,560][900,720] in Running First (or [40,740][900,900] in default/inverted).
		launchTop, launchBot := 740, 900
		if f.sortRunningFirst && !f.invertRunningFirstOrder {
			launchTop, launchBot = 560, 720
		}
		if x >= 40 && x <= 900 && y >= launchTop && y <= launchBot {
			f.screen = "chat"
			f.composerFocused = false
			authed := f.authedClient
			if authed != nil {
				go func() {
					_, _ = authed.ListMessages(ctx, SeededRoomID, 50, "")
				}()
			}
		}
	case "organize_sheet":
		// "Running First" button sits at [60,1500][1020,1640].
		if x >= 60 && x <= 1020 && y >= 1500 && y <= 1640 {
			f.sortRunningFirst = true
			f.screen = "rooms"
			authed := f.authedClient
			tid := f.tenantID
			if authed != nil && tid != "" {
				go func() {
					_, _ = authed.PutSidebarOrganization(ctx, tid, api.RoomSidebarOrganization{
						SortMode:          "running-first",
						PinnedOrder:       []string{},
						ManualOrder:       []string{},
						CustomSections:    []api.RoomSidebarCustomSection{},
						CollapsedSections: map[string]bool{},
					})
				}()
			}
		}
	case "chat":
		// Top-bar Back button sits at [20,120][140,240].
		if x >= 20 && x <= 140 && y >= 120 && y <= 240 {
			f.screen = "rooms"
			f.composerFocused = false
			return
		}
		// Composer EditText sits at [40,1800][1040,1920].
		if x >= 40 && x <= 1040 && y >= 1800 && y <= 1920 {
			f.composerFocused = true
			return
		}
		// Send button sits at [840,1940][1040,2060].
		if x >= 840 && x <= 1040 && y >= 1940 && y <= 2060 && strings.TrimSpace(f.draftText) != "" {
			if f.anrOnSend {
				f.screen = "anr"
				return
			}
			if f.dropSendTaps > 0 {
				f.dropSendTaps--
				return
			}
			text := strings.TrimSpace(f.draftText)
			authed := f.authedClient
			skipBackend := f.skipBackendPost
			skipEcho := f.skipFrontendEcho
			if !skipEcho {
				f.draftText = ""
				f.sentMessages = append(f.sentMessages, text)
			}
			if authed != nil && !skipBackend {
				go func() {
					_, _ = authed.CreateMessage(ctx, SeededRoomID, api.CreateMessageRequest{
						RawMessage: text,
						Segments:   []api.MessageSegment{{Type: "text", Content: text}},
					}, "idem_sim_send")
				}()
			}
		}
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
	case "home":
		return `<hierarchy rotation="0">
  <node text="" class="android.widget.FrameLayout" package="com.android.fakesystemapp" bounds="[0,0][1080,2400]" />
</hierarchy>`
	case "anr":
		return `<hierarchy rotation="0">
  <node text="LingerX isn't responding" package="android" class="android.widget.TextView" bounds="[80,900][1000,1040]" />
  <node text="Close app" resource-id="android:id/aerr_close" package="android" class="android.widget.Button" clickable="true" enabled="true" bounds="[120,1200][960,1320]" />
  <node text="Wait" resource-id="android:id/aerr_wait" package="android" class="android.widget.Button" clickable="true" enabled="true" bounds="[120,1340][960,1460]" />
</hierarchy>`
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
	case "live_scanner":
		return `<hierarchy rotation="0"><node class="android.widget.FrameLayout" package="dev.oldwinter.lingerx.mobile" bounds="[0,0][1080,2400]">
    <node text="Cancel" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,140][260,240]" />
    <node text="Scan Pairing QR Code" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[300,140][860,240]" />
    <node text="Starting camera..." class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[120,1880][960,1960]" />
</node></hierarchy>`
	case "deeplink":
		body = fmt.Sprintf(`
    <node text="%s" class="android.view.View" package="%s" bounds="[60,400][1000,480]" />
    <node text="Pair Link" class="android.widget.Button" package="%s" clickable="true" enabled="true" bounds="[60,900][1020,1040]" />`,
			GatewayHostName, PackageID, PackageID)
	case "rooms":
		orgLabel := "Sort &amp; organize: Smart Default"
		sortBar := ""
		opsBounds := "[40,560][900,720]"
		opsActBounds := "[920,580][1040,700]"
		launchBounds := "[40,740][900,900]"
		launchActBounds := "[920,760][1040,880]"
		if f.sortRunningFirst {
			orgLabel = "Sort &amp; organize: Running First"
			sortBar = `
    <node text="Sorted: Running First" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[40,380][620,440]" />
    <node text="Reset" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[860,380][1040,440]" />
    <node text="Toggle section Running" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,460][900,540]" />`
			if !f.invertRunningFirstOrder {
				launchBounds = "[40,560][900,720]"
				launchActBounds = "[920,580][1040,700]"
				opsBounds = "[40,740][900,900]"
				opsActBounds = "[920,760][1040,880]"
			}
		}
		body = fmt.Sprintf(`
    <node text="New Room" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[700,160][1040,240]" />
    <node text="%s" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[920,260][1040,360]" />
    %s
    <node text="Room actions for Product Launch" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="%s" />
    <node text="Room Product Launch, 1 unread" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="%s" />
    <node text="Room actions for Release Ops" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="%s" />
    <node text="Room Release Ops, 1 unread" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="%s" />`,
			orgLabel, sortBar, launchActBounds, launchBounds, opsActBounds, opsBounds)
	case "organize_sheet":
		body = `
    <node text="Sort &amp; Organize" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[60,1260][1020,1340]" />
    <node text="✓ Smart Default" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[60,1360][1020,1480]" />
    <node text="Running First" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[60,1500][1020,1640]" />
    <node text="Manual Order" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[60,1660][1020,1780]" />
    <node text="Cancel" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[60,1820][1020,1960]" />`
	case "chat":
		sendEnabled := strings.TrimSpace(f.draftText) != ""
		var sentNodes strings.Builder
		if f.includeOccludedDiffEditText {
			// Reproduce Run 47655146223: an earlier scrolled Permission decision card's
			// editor.DiffView exposes an unclipped EditText overlapping the Work bottom
			// dock tab (x=432..648, y>=2100). Tapping its center switches to Work!
			sentNodes.WriteString(`<node text="Permission decision: Run go test in linger-mobile" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[40,1400][1040,2400]" />`)
			sentNodes.WriteString(`<node text="package main&#10;// verified by agent&#10;func main() {}&#10;" class="android.widget.EditText" package="dev.oldwinter.lingerx.mobile" clickable="false" enabled="true" bounds="[100,2240][980,2360]" />`)
		}
		for i, msg := range f.sentMessages {
			top := 700 + i*140
			fmt.Fprintf(&sentNodes, `<node text="%s" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[200,%d][1020,%d]" />`, msg, top, top+100)
		}
		body = fmt.Sprintf(`
    <node text="Back" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[20,120][140,240]" />
    <node text="Product Launch" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[160,140][720,220]" />
    <node text="Let us verify the build pipeline." class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[200,320][1020,440]" />
    <node text="Ready to review the release checklist." class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[80,480][960,620]" />
    %s
    <node text="%s" class="android.widget.EditText" package="dev.oldwinter.lingerx.mobile" clickable="false" enabled="true" bounds="[40,1800][1040,1920]" />
    <node text="Send" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="%v" enabled="%v" bounds="[840,1940][1040,2060]" />`,
			sentNodes.String(), f.draftText, sendEnabled, sendEnabled)
	case "live":
		body = `<node text="Approvals" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "work":
		body = `<node text="Issues" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "library":
		body = `<node text="Docs" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="[40,260][340,340]" />`
	case "more":
		body = `<node text="Appearance &amp; Language" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[40,260][700,340]" />`
	default:
		scanBounds := "[60,520][1020,660]"
		banner := ""
		if f.scanButtonShifted {
			scanBounds = "[60,680][1020,820]"
			banner = `<node text="LingerX v0.3.2 is available" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[60,180][1020,300]" />`
		}
		body = fmt.Sprintf(`
    %s
    <node text="No Active Host" class="android.view.View" package="dev.oldwinter.lingerx.mobile" bounds="[60,340][800,420]" />
    <node text="Scan QR Code" class="android.widget.Button" package="dev.oldwinter.lingerx.mobile" clickable="true" enabled="true" bounds="%s" />`, banner, scanBounds)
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
	if len(rep.Steps) != 8 {
		t.Fatalf("expected 8 phases, got %d: %+v", len(rep.Steps), rep.Steps)
	}
	for _, st := range rep.Steps {
		if st.Status != "passed" {
			t.Errorf("step %s status=%s err=%s", st.Name, st.Status, st.Error)
		}
	}
	roomChatStep := findReportStep(rep, "room_chat_e2e")
	if roomChatStep == nil {
		t.Fatalf("expected room_chat_e2e step in report: %+v", rep.Steps)
	}
	for _, wantMetric := range []string{
		"sort_mode_toggled",
		"running_section_visible",
		"running_first_promoted",
		"sidebar_org_synced",
		"history_loaded",
		"backend_message_posted",
		"frontend_message_visible",
		"returned_to_rooms",
	} {
		if roomChatStep.Metrics[wantMetric] == "" {
			t.Errorf("expected room_chat_e2e metric %q populated, got %+v", wantMetric, roomChatStep.Metrics)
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
		"09-rooms-running-first.png",
		"10-room-chat-history.png",
		"11-room-chat-sent.png",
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

	// Verify adb reverse --remove runs AFTER tab_navigation finishes (keeping SSE
	// healthy throughout the tab sweep instead of tearing down after Phase 5).
	fakeADB.mu.Lock()
	cmds := append([]string(nil), fakeADB.commands...)
	fakeADB.mu.Unlock()
	lastTabTapIdx := -1
	reverseRemoveIdx := -1
	for i, c := range cmds {
		if strings.Contains(c, "input tap ") {
			lastTabTapIdx = i
		}
		if strings.Contains(c, "reverse --remove") {
			reverseRemoveIdx = i
		}
	}
	if reverseRemoveIdx == -1 || reverseRemoveIdx < lastTabTapIdx {
		t.Fatalf("expected reverse --remove after tab_navigation taps, lastTabTapIdx=%d reverseRemoveIdx=%d", lastTabTapIdx, reverseRemoveIdx)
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
	fakeADB.backExitsAppOnConnect = true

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
	if fakeADB.exitedToHomeCount != 0 {
		t.Fatalf("expected zero blind KEYCODE_BACK exits to Home, got %d", fakeADB.exitedToHomeCount)
	}
	if _, err := os.Stat(filepath.Join(artifactsDir, "02a-camera-recovery-modal.png")); err != nil {
		t.Fatalf("expected 02a-camera-recovery-modal.png artifact: %v", err)
	}
}

func TestRunnerCameraPermissionsHandlesEmptyTransitionTreeAndLiveOverlay(t *testing.T) {
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.showRecoveryAfterDeny = true
	fakeADB.recoveryCloseTapsLeft = 1
	fakeADB.backExitsAppOnConnect = true
	fakeADB.emptyDumpsOnRevokedTap = 2 // Reproduces Null-child empty dumps during Activity launch.
	fakeADB.emptyDumpsOnGrantedTap = 1
	fakeADB.showScannerOverlayWhenGranted = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-empty-transition")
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
		t.Fatalf("Runner.Run failed across empty transition dumps: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	if fakeADB.exitedToHomeCount != 0 {
		t.Fatalf("expected zero KEYCODE_BACK exits to Home, got %d", fakeADB.exitedToHomeCount)
	}

	var camStep *StepResult
	for i := range rep.Steps {
		if rep.Steps[i].Name == "camera_permissions" {
			camStep = &rep.Steps[i]
			break
		}
	}
	if camStep == nil {
		t.Fatalf("camera_permissions step missing from report: %+v", rep.Steps)
	}
	if camStep.Metrics["permission_dialog_observed"] != "true" {
		t.Fatalf("expected permission_dialog_observed=true despite empty transition dumps, got %+v", camStep.Metrics)
	}
	if camStep.Metrics["recovery_modal_observed"] != "true" {
		t.Fatalf("expected recovery_modal_observed=true, got %+v", camStep.Metrics)
	}
	if camStep.Metrics["scanner_overlay_opened"] != "true" {
		t.Fatalf("expected scanner_overlay_opened=true, got %+v", camStep.Metrics)
	}

	revokedXML, err := os.ReadFile(filepath.Join(artifactsDir, "02a-camera-revoked-tap.xml"))
	if err != nil {
		t.Fatalf("read 02a-camera-revoked-tap.xml: %v", err)
	}
	if !strings.Contains(string(revokedXML), "permissioncontroller") {
		t.Fatalf("expected 02a-camera-revoked-tap.xml to capture permission dialog instead of empty tree, got: %s", string(revokedXML))
	}

	grantedXML, err := os.ReadFile(filepath.Join(artifactsDir, "02b-camera-granted-tap.xml"))
	if err != nil {
		t.Fatalf("read 02b-camera-granted-tap.xml: %v", err)
	}
	if !strings.Contains(string(grantedXML), "Scan Pairing QR Code") {
		t.Fatalf("expected 02b-camera-granted-tap.xml to capture live QR scanner overlay, got: %s", string(grantedXML))
	}
}

func TestDismissScannerOverlayDoesNotExitToHomeAfterPermissionAndCloseTap(t *testing.T) {
	// Directly reproduces CI Run 47458322922:
	// iteration 0 handles a late system permission dialog, iteration 1 taps Close
	// on the recovery modal (succeeding immediately). A trailing blind KEYCODE_BACK
	// would exit MyGoActivity to Android Home (visible: []).
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.screen = "permission"
	fakeADB.showRecoveryAfterDeny = true
	fakeADB.recoveryCloseTapsLeft = 1
	fakeADB.backExitsAppOnConnect = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-dismiss")
	if err := os.MkdirAll(artifactsDir, 0o755); err != nil {
		t.Fatalf("mkdir artifacts: %v", err)
	}
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir: artifactsDir,
		StepTimeout:  5 * time.Second,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	scanLabels := LocalizedLabels("connect.scan_qr")
	closeLabels := LocalizedLabels("common.close", "common.cancel", "nav.back")
	res, err := r.dismissScannerOverlayToHub(context.Background(), scanLabels, closeLabels, "02a-camera-recovery-modal", 2*time.Second, true)
	if err != nil {
		t.Fatalf("dismissScannerOverlayToHub failed: %v", err)
	}
	if !res.permissionDialogObserved || !res.overlayObserved || !res.reachedHub {
		t.Fatalf("unexpected dismiss result: %+v", res)
	}
	if fakeADB.exitedToHomeCount != 0 {
		t.Fatalf("expected zero exits to Home, got %d (commands: %v)", fakeADB.exitedToHomeCount, fakeADB.commands)
	}
	if fakeADB.screen != "connect" {
		t.Fatalf("expected final screen=connect, got %q", fakeADB.screen)
	}
}

func TestRunnerCameraPermissionsRecoversForegroundAppAfterGrant(t *testing.T) {
	for _, tc := range []struct {
		name        string
		bgOnGrant   bool
		killOnGrant bool
	}{
		{name: "backgrounded_to_home", bgOnGrant: true},
		{name: "process_killed_on_grant", killOnGrant: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeADB := newFakeADBRunner(t, nil)
			fakeADB.showRecoveryAfterDeny = true
			fakeADB.recoveryCloseTapsLeft = 1
			fakeADB.backExitsAppOnConnect = true
			fakeADB.backgroundOnGrant = tc.bgOnGrant
			fakeADB.killProcessOnGrant = tc.killOnGrant

			artifactsDir := filepath.Join(t.TempDir(), "artifacts-"+tc.name)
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
				t.Fatalf("Runner.Run failed when app left foreground after grant: %v\nlog:\n%s", err, logBuf.String())
			}
			if !rep.Passed {
				t.Fatalf("expected Passed=true, got %+v", rep)
			}
		})
	}
}

func TestRunnerCameraPermissionsRetapsScanQROnLayoutShift(t *testing.T) {
	// Reproduces CI Run 47456572674 where an async update banner shifts Scan QR
	// Code downward right before the first tap lands.
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.shiftScanButtonOnRevokedTap = true
	fakeADB.showRecoveryAfterDeny = true
	fakeADB.recoveryCloseTapsLeft = 1
	fakeADB.backExitsAppOnConnect = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-shift")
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
		t.Fatalf("Runner.Run failed on Scan QR layout shift: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	var camStep *StepResult
	for i := range rep.Steps {
		if rep.Steps[i].Name == "camera_permissions" {
			camStep = &rep.Steps[i]
			break
		}
	}
	if camStep == nil || camStep.Metrics["permission_dialog_observed"] != "true" {
		t.Fatalf("expected retap after layout shift to trigger permission dialog, got %+v", camStep)
	}
}

func TestCaptureAndVerifyRetriesTransientBlackSurfaceSwapFrame(t *testing.T) {
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.transientBlackScreencapsLeft = 2 // First 2 frames are transient all-black during SurfaceView/CameraX attach.

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-black-retry")
	if err := os.MkdirAll(artifactsDir, 0o755); err != nil {
		t.Fatalf("mkdir artifacts: %v", err)
	}
	r := NewRunner(Config{ArtifactsDir: artifactsDir}, fakeADB, nil)
	r.SettleDelay = 5 * time.Millisecond

	paths, stats, err := r.captureAndVerify(context.Background(), "02b-camera-granted-tap", `<hierarchy rotation="0"/>`)
	if err != nil {
		t.Fatalf("expected captureAndVerify to recover from transient black swap frames, got: %v", err)
	}
	if len(paths) != 2 || stats.ColorBuckets < 3 {
		t.Fatalf("unexpected paths/stats: paths=%v stats=%+v", paths, stats)
	}
}

func TestCaptureAndVerifyFailsOnPersistentBlackFrame(t *testing.T) {
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.transientBlackScreencapsLeft = 10 // Persistent all-black surface must still fail visual sanity check.

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-black-fail")
	if err := os.MkdirAll(artifactsDir, 0o755); err != nil {
		t.Fatalf("mkdir artifacts: %v", err)
	}
	r := NewRunner(Config{ArtifactsDir: artifactsDir}, fakeADB, nil)
	r.SettleDelay = 5 * time.Millisecond

	paths, _, err := r.captureAndVerify(context.Background(), "02b-camera-granted-tap", `<hierarchy rotation="0"/>`)
	if err == nil || !strings.Contains(err.Error(), "all-black") {
		t.Fatalf("expected persistent all-black failure, got: %v", err)
	}
	if len(paths) != 2 {
		t.Fatalf("expected failure diagnostic xml+png archived, got: %v", paths)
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

func startMockAutomationServer(t *testing.T, nodes []map[string]any) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mock automation: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				sc := bufio.NewScanner(c)
				for sc.Scan() {
					var req struct {
						ID     int    `json:"id"`
						Method string `json:"method"`
					}
					_ = json.Unmarshal(sc.Bytes(), &req)
					resp := map[string]any{
						"id": req.ID,
						"result": map[string]any{
							"window": 1,
							"nodes":  nodes,
						},
					}
					b, _ := json.Marshal(resp)
					_, _ = c.Write(append(b, '\n'))
				}
			}(conn)
		}
	}()
	return ln.Addr().String()
}

func findReportStep(rep Report, name string) *StepResult {
	for i := range rep.Steps {
		if rep.Steps[i].Name == name {
			return &rep.Steps[i]
		}
	}
	return nil
}

func TestRunnerTabNavigationRecoversFromMoreEmptyTreeViaUIAutomator(t *testing.T) {
	// Reproduces CI Run 47508785680: tapping tab.more produces 3 consecutive
	// childless FrameLayout dumps (visible: [], packages: [dev.oldwinter.lingerx.mobile])
	// before UIAutomator stabilizes and exposes the rendered More screen.
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.emptyDumpsOnMoreTab = 3

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-empty-recover")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("expected tab_navigation to recover from transient empty More trees: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	step := findReportStep(rep, "tab_navigation")
	if step == nil {
		t.Fatalf("tab_navigation step missing: %+v", rep.Steps)
	}
	if step.Metrics["uiautomator_empty_tree_recovered"] != "true" ||
		step.Metrics["recovery_channel"] != "uiautomator" ||
		step.Metrics["empty_tree_polls"] != "3" {
		t.Fatalf("unexpected tab_navigation recovery metrics: %+v", step.Metrics)
	}
	if _, err := os.Stat(filepath.Join(artifactsDir, "08-tab-more.png")); err != nil {
		t.Fatalf("expected pixel-verified 08-tab-more.png artifact: %v", err)
	}
}

func TestRunnerTabNavigationRecoversViaAutomationClientOnPersistentEmptyTree(t *testing.T) {
	// Simulates persistent UIAutomator empty trees on tab.more while MyGo's
	// in-process AutomationClient serves the live rendered More hierarchy
	// (including integer JSON key 4 from shell.go c.Key(activeTab)).
	autoAddr := startMockAutomationServer(t, []map[string]any{
		{
			"id":     "1",
			"role":   "group",
			"key":    4,
			"label":  "More",
			"bounds": map[string]any{"x": 0, "y": 0, "width": 360, "height": 720},
		},
		{
			"id":      "2",
			"role":    "button",
			"key":     "more.manage_hosts",
			"label":   "Manage Hosts / Pair New Desktop",
			"bounds":  map[string]any{"x": 16, "y": 240, "width": 328, "height": 48},
			"actions": []string{"press"},
		},
		{
			"id":     "3",
			"role":   "text",
			"label":  GatewayHostName,
			"bounds": map[string]any{"x": 16, "y": 140, "width": 200, "height": 24},
		},
	})

	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.emptyDumpsOnMoreTab = 100 // Persistent visible: [] on tab.more.

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-auto-recover")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       3 * time.Second,
		DisableAnimations: true,
		AutomationSocket:  "linger-e2e-test",
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.DialAutomation = func(_ string, timeout time.Duration) (*AutomationClient, error) {
		return DialAutomationTCP(autoAddr, timeout)
	}

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("expected dual-channel AutomationClient recovery to pass when real More content + pixels are verified: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	step := findReportStep(rep, "tab_navigation")
	if step == nil {
		t.Fatalf("tab_navigation step missing: %+v", rep.Steps)
	}
	if step.Metrics["automation_client_connected"] != "true" ||
		step.Metrics["uiautomator_empty_tree_recovered"] != "true" ||
		step.Metrics["recovery_channel"] != "automation_client" {
		t.Fatalf("unexpected dual-channel recovery metrics: %+v", step.Metrics)
	}
	if _, err := os.Stat(filepath.Join(artifactsDir, "08-tab-more-automation-tree.json")); err != nil {
		t.Fatalf("expected 08-tab-more-automation-tree.json artifact: %v", err)
	}
	if _, err := os.Stat(filepath.Join(artifactsDir, "08-tab-more.png")); err != nil {
		t.Fatalf("expected pixel-verified 08-tab-more.png artifact: %v", err)
	}
}

func TestRunnerTabNavigationFailsStrictlyOnPersistentEmptyTreeWithoutRecovery(t *testing.T) {
	// Never pass blindly on persistent visible: [] when neither UIAutomator nor
	// AutomationClient can prove expected tab.more content is rendered.
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.emptyDumpsOnMoreTab = 100

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-empty-fail")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       300 * time.Millisecond,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err == nil || rep.Passed {
		t.Fatalf("expected strict FAIL on persistent empty tree without verified content, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "tab.more") || !strings.Contains(err.Error(), "visible: []") || !strings.Contains(err.Error(), PackageID) {
		t.Fatalf("expected detailed empty-tree failure diagnostic, got: %v", err)
	}
	step := findReportStep(rep, "tab_navigation")
	if step == nil || step.Status != "failed" || step.Metrics["uiautomator_empty_tree_recovered"] != "" {
		t.Fatalf("expected failed tab_navigation without recovery flag, got: %+v", step)
	}
}

func TestRunnerTabNavigationFailsStrictlyWhenAutomationTreeShowsWrongOrOffscreenContent(t *testing.T) {
	cases := []struct {
		name  string
		nodes []map[string]any
	}{
		{
			name: "wrong_tab_library_rendered",
			nodes: []map[string]any{
				{"id": "1", "role": "text", "label": "Docs", "bounds": map[string]any{"x": 16, "y": 140, "width": 120, "height": 28}},
				{"id": "2", "role": "text", "label": "Wiki", "bounds": map[string]any{"x": 140, "y": 140, "width": 120, "height": 28}},
			},
		},
		{
			name: "offscreen_and_zero_bounds_more_nodes",
			nodes: []map[string]any{
				{
					"id":     "1",
					"role":   "button",
					"label":  "Manage Hosts / Pair New Desktop",
					"bounds": map[string]any{"x": 16, "y": 900, "width": 328, "height": 48},
					"states": []string{"offscreen"},
				},
				{
					"id":     "2",
					"role":   "text",
					"label":  "Appearance & Language",
					"bounds": map[string]any{"x": 16, "y": 300, "width": 0, "height": 0},
				},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			autoAddr := startMockAutomationServer(t, tc.nodes)
			fakeADB := newFakeADBRunner(t, nil)
			fakeADB.emptyDumpsOnMoreTab = 100

			artifactsDir := filepath.Join(t.TempDir(), "artifacts-"+tc.name)
			var logBuf bytes.Buffer
			r := NewRunner(Config{
				ArtifactsDir:      artifactsDir,
				StepTimeout:       300 * time.Millisecond,
				DisableAnimations: true,
				AutomationSocket:  "linger-e2e-test",
				SkipInstall:       true,
				SkipCamera:        true,
				SkipPairing:       true,
			}, fakeADB, &logBuf)
			r.PollInterval = 10 * time.Millisecond
			r.SettleDelay = 10 * time.Millisecond
			r.DialAutomation = func(_ string, timeout time.Duration) (*AutomationClient, error) {
				return DialAutomationTCP(autoAddr, timeout)
			}

			rep, err := r.Run(context.Background())
			if err == nil || rep.Passed {
				t.Fatalf("expected strict FAIL when AutomationClient does not show visible expected tab.more content, got err=%v rep=%+v", err, rep)
			}
			if !strings.Contains(err.Error(), "automation_visible:") {
				t.Fatalf("expected automation_visible diagnostic in error, got: %v", err)
			}
			if _, statErr := os.Stat(filepath.Join(artifactsDir, "08-tab-more-failed-automation-tree.json")); statErr != nil {
				t.Fatalf("expected failed automation tree artifact archived: %v", statErr)
			}
		})
	}
}

func TestRunnerTabNavigationFailsStrictlyOnBlackScreenEvenWithAutomationTree(t *testing.T) {
	// Even when AutomationClient confirms More text nodes, a black/blank GPU
	// framebuffer MUST still fail captureAndVerify pixel validation.
	autoAddr := startMockAutomationServer(t, []map[string]any{
		{"id": "1", "role": "button", "label": "Manage Hosts / Pair New Desktop", "bounds": map[string]any{"x": 16, "y": 240, "width": 328, "height": 48}},
	})
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.emptyDumpsOnMoreTab = 100
	fakeADB.blackOnMoreTab = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-black")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       3 * time.Second,
		DisableAnimations: true,
		AutomationSocket:  "linger-e2e-test",
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.DialAutomation = func(_ string, timeout time.Duration) (*AutomationClient, error) {
		return DialAutomationTCP(autoAddr, timeout)
	}

	rep, err := r.Run(context.Background())
	if err == nil || rep.Passed {
		t.Fatalf("expected strict FAIL on all-black More screenshot despite AutomationClient match, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "all-black") {
		t.Fatalf("expected all-black visual sanity error, got: %v", err)
	}
}

func TestRunnerTabNavigationFailsFastOnANRAndProcessExitDuringEmptyTree(t *testing.T) {
	for _, tc := range []struct {
		name     string
		anr      bool
		killProc bool
		wantErr  string
	}{
		{name: "anr_dialog", anr: true, wantErr: "ANR"},
		{name: "process_exited", killProc: true, wantErr: "exited"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeADB := newFakeADBRunner(t, nil)
			fakeADB.anrOnMoreTab = tc.anr
			fakeADB.killProcessOnMoreTab = tc.killProc

			artifactsDir := filepath.Join(t.TempDir(), "artifacts-"+tc.name)
			var logBuf bytes.Buffer
			r := NewRunner(Config{
				ArtifactsDir:      artifactsDir,
				StepTimeout:       5 * time.Second,
				DisableAnimations: true,
				SkipInstall:       true,
				SkipCamera:        true,
				SkipPairing:       true,
			}, fakeADB, &logBuf)
			r.PollInterval = 10 * time.Millisecond
			r.SettleDelay = 10 * time.Millisecond

			start := time.Now()
			rep, err := r.Run(context.Background())
			elapsed := time.Since(start)
			if err == nil || rep.Passed {
				t.Fatalf("expected FAIL for %s, got err=%v rep=%+v", tc.name, err, rep)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got: %v", tc.wantErr, err)
			}
			if elapsed > 2*time.Second {
				t.Fatalf("expected fail-fast (<2s), took %v", elapsed)
			}
		})
	}
}

func TestRunnerTabNavigationRetapsMoreTabWhenTapDropped(t *testing.T) {
	// Simulates a dropped/shifted tap on tab.more where UIAutomator remains live
	// on Library; waitForTabContent must detect the unchanged live screen and
	// deterministically re-tap More.
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.dropMoreTabTaps = 1

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-retap")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("expected dropped tab.more tap to recover via retap: %v\nlog:\n%s", err, logBuf.String())
	}
	if !rep.Passed {
		t.Fatalf("expected Passed=true, got %+v", rep)
	}
	step := findReportStep(rep, "tab_navigation")
	if step == nil || step.Metrics["tab_retap_count"] != "1" {
		t.Fatalf("expected tab_retap_count=1, got step=%+v", step)
	}
}

func TestRunnerTabNavigationRecoversFromIdleStateDumpErrorsViaAutomationClient(t *testing.T) {
	// Reproduces uiautomator dump returning ERROR: could not get idle state while
	// MyGo's AutomationClient confirms the rendered More tab is live and valid.
	autoAddr := startMockAutomationServer(t, []map[string]any{
		{"id": "1", "role": "text", "label": "Appearance & Language", "bounds": map[string]any{"x": 16, "y": 240, "width": 300, "height": 32}},
	})
	fakeADB := newFakeADBRunner(t, nil)
	fakeADB.dumpIdleErrorsOnMoreTab = 100

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-more-idle-error")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       6 * time.Second,
		DisableAnimations: true,
		AutomationSocket:  "linger-e2e-test",
		SkipInstall:       true,
		SkipCamera:        true,
		SkipPairing:       true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.DialAutomation = func(_ string, timeout time.Duration) (*AutomationClient, error) {
		return DialAutomationTCP(autoAddr, timeout)
	}

	rep, err := r.Run(context.Background())
	if err != nil {
		t.Fatalf("expected idle-state dump errors to recover via AutomationClient: %v\nlog:\n%s", err, logBuf.String())
	}
	step := findReportStep(rep, "tab_navigation")
	if step == nil || step.Metrics["uiautomator_empty_tree_recovered"] != "true" || step.Metrics["recovery_channel"] != "automation_client" {
		t.Fatalf("unexpected recovery metrics on idle-state error: %+v", step)
	}
}

func TestRunnerRoomChatFailsWhenBackendPostMissing(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.skipBackendPost = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-no-post")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       400 * time.Millisecond,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }
	r.ChatPingText = "android-e2e-ping-nopost"

	rep, err := r.Run(context.Background())
	if err == nil || rep.Passed {
		t.Fatalf("expected FAIL when gateway never receives POST /v0/rooms/room_general/messages, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "POST /v0/rooms/room_general/messages") {
		t.Fatalf("expected backend POST error diagnostic, got: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(artifactsDir, "11-room-chat-backend-failed.png")); statErr != nil {
		t.Fatalf("expected failure diagnostic screenshot 11-room-chat-backend-failed.png: %v", statErr)
	}
}

func TestRunnerRoomChatFailsWhenSentEchoOnlyInEditText(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.skipFrontendEcho = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-no-echo")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       400 * time.Millisecond,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }
	r.ChatPingText = "android-e2e-ping-noecho"

	rep, err := r.Run(context.Background())
	if err == nil || rep.Passed {
		t.Fatalf("expected FAIL when sent message only remains inside EditText and never echoes in message feed, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "sent message echo") {
		t.Fatalf("expected frontend echo error diagnostic, got: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(artifactsDir, "11-room-chat-sent-failed.png")); statErr != nil {
		t.Fatalf("expected failure diagnostic screenshot 11-room-chat-sent-failed.png: %v", statErr)
	}
}

func TestRunnerRoomChatFailsWhenRunningFirstOrderRegresses(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.invertRunningFirstOrder = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-order-regress")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       3 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }

	rep, err := r.Run(context.Background())
	if err == nil || rep.Passed {
		t.Fatalf("expected FAIL when Running First fails to promote Product Launch above Release Ops, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "Running First did not promote") {
		t.Fatalf("expected ordering regression error, got: %v", err)
	}
}

func TestRunnerRoomChatRecoversFromDroppedSendTapAndEmptyTree(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.dropSendTaps = 1
	fakeADB.emptyDumpsOnRoomChat = 2

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-recover")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }
	r.ChatPingText = "android-e2e-ping-recover"

	rep, err := r.Run(context.Background())
	if err != nil || !rep.Passed {
		t.Fatalf("expected room_chat_e2e to recover from dropped Send tap and transient empty trees: err=%v rep=%+v\nlog:\n%s", err, rep, logBuf.String())
	}
	step := findReportStep(rep, "room_chat_e2e")
	if step == nil || step.Status != "passed" {
		t.Fatalf("expected passed room_chat_e2e step, got %+v", step)
	}
	if step.Metrics["send_retap_count"] != "1" {
		t.Fatalf("expected send_retap_count=1, got %+v", step.Metrics)
	}
	if step.Metrics["uiautomator_empty_tree_recovered"] != "true" {
		t.Fatalf("expected uiautomator_empty_tree_recovered=true, got %+v", step.Metrics)
	}
}

func TestRunnerRoomChatFailsFastOnANRDuringSend(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.anrOnSend = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-anr")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }

	start := time.Now()
	rep, err := r.Run(context.Background())
	elapsed := time.Since(start)
	if err == nil || rep.Passed {
		t.Fatalf("expected ANR fail-fast, got err=%v rep=%+v", err, rep)
	}
	if !strings.Contains(err.Error(), "ANR") {
		t.Fatalf("expected ANR error, got: %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected fail-fast (<2s), took %v", elapsed)
	}
}

func TestRunnerRoomChatSkippedByFlag(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-skip")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
		SkipRoomChat:      true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }

	rep, err := r.Run(context.Background())
	if err != nil || !rep.Passed {
		t.Fatalf("expected pass with --skip-room-chat: err=%v rep=%+v", err, rep)
	}
	step := findReportStep(rep, "room_chat_e2e")
	if step == nil || step.Status != "skipped" {
		t.Fatalf("expected room_chat_e2e status=skipped, got %+v", step)
	}
}

func TestRunnerRoomChatIgnoresOccludedDecisionDiffEditTextOverDock(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	fakeADB := newFakeADBRunner(t, gw)
	fakeADB.includeOccludedDiffEditText = true

	artifactsDir := filepath.Join(t.TempDir(), "artifacts-room-chat-occluded-diff")
	var logBuf bytes.Buffer
	r := NewRunner(Config{
		ArtifactsDir:      artifactsDir,
		StepTimeout:       5 * time.Second,
		DisableAnimations: true,
		SkipInstall:       true,
		SkipCamera:        true,
		SkipTabs:          true,
	}, fakeADB, &logBuf)
	r.PollInterval = 10 * time.Millisecond
	r.SettleDelay = 10 * time.Millisecond
	r.StartGateway = func() (*Gateway, error) { return gw, nil }
	r.ChatPingText = "android-e2e-ping-no-dock-mistap"

	rep, err := r.Run(context.Background())
	if err != nil || !rep.Passed {
		t.Fatalf("expected room_chat_e2e to ignore occluded DiffView EditText over Work dock and send message cleanly: err=%v rep=%+v\nlog:\n%s", err, rep, logBuf.String())
	}
	step := findReportStep(rep, "room_chat_e2e")
	if step == nil || step.Status != "passed" {
		t.Fatalf("expected passed room_chat_e2e step, got %+v", step)
	}
	if step.Metrics["composer_bounds"] != "[40,1800][1040,1920]" {
		t.Fatalf("expected composer_bounds=[40,1800][1040,1920], got %+v", step.Metrics)
	}
	if step.Metrics["backend_message_posted"] != "true" || step.Metrics["frontend_message_visible"] != "true" {
		t.Fatalf("expected message posted and echoed, got %+v", step.Metrics)
	}
}
