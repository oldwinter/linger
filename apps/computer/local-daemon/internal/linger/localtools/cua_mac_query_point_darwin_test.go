//go:build darwin

package localtools

import (
	"bufio"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestMacCGQueryPointOpsProtocolAndMirror(t *testing.T) {
	saveAndRestoreMacQueryHooks(t)
	windowSharePath := filepath.Join("..", "..", "..", "..", "..", "desktop", "packaging", "mac", "linger-window-share.swift")
	wsRaw, err := os.ReadFile(windowSharePath)
	mustNoErr(t, err)
	wsBlock := extractSharedMacQueryBlock(t, string(wsRaw), "linger-window-share.swift")
	embBlock := extractSharedMacQueryBlock(t, macCGQuerySwiftSource, "mac_cg_query_darwin.swift")
	if wsBlock != embBlock {
		t.Fatal("point-chat shared query block drifted between mirrored Swift sources")
	}
	for _, want := range []string{
		`"point_begin_session"`,
		`"point_end_session"`,
		`"point_window_at"`,
		`"point_element_at"`,
		`"point_adjust_depth"`,
		`"point_extract_context"`,
		`"AXSecureTextField"`,
		`"AXProtected"`,
		`hitWasSecure`,
		`0..<nodes.count`,
		`!isSecure && maxSiblings > 0`,
		`enableElectronAccessibility(pid: pid, timeout: 0.04)`,
		`"window_changed"`,
		`"window_bounds"`,
		`"match_quality"`,
		`"ambiguous"`,
		`pointRevalidateWindowHit`,
		`AXUIElementCopyMultipleAttributeValues`,
		`pointBuildWindowSnapshot`,
		`pointBuildScopeLadder`,
		`pointClipToWindow`,
		`Contents/Frameworks/Electron Framework.framework`,
		`Contents/Frameworks/Chromium Embedded Framework.framework`,
		`pointChainIsSecure(entry.rawNodes`,
	} {
		if !strings.Contains(embBlock, want) {
			t.Fatalf("shared Swift block missing required point-chat token %s", want)
		}
	}
	for _, forbidden := range []string{"ScreenCaptureKit", "SCStream", "NSApplication.shared", "CGWindowListCreateImage", "osascript", "NSAppleScript"} {
		if strings.Contains(embBlock, forbidden) {
			t.Fatalf("shared Swift block must not reference %q", forbidden)
		}
	}
	wsText := string(wsRaw)
	for _, wantSCK := range []string{
		`"point_capture_window"`,
		`SCScreenshotManager.captureImage`,
		`ignoreShadowsSingleWindow = true`,
		`captureResolution = .best`,
		`owningApp.processID == pid_t(pid)`,
	} {
		if !strings.Contains(wsText, wantSCK) {
			t.Fatalf("linger-window-share.swift missing ScreenCaptureKit single-window capture token %s", wantSCK)
		}
	}

	tc, ok := defaultMacCGQueryClient.resolveDeveloperToolchain(t.Context())
	if !ok {
		t.Skip("Xcode / Command Line Tools swiftc + MacOSX.sdk unavailable on this Darwin host")
	}
	binPath := filepath.Join(t.TempDir(), "mac-cg-query-point-test")
	if out, err := exec.Command(tc.swiftcPath, "-sdk", tc.sdkPath, "-O", "mac_cg_query_darwin.swift", "-o", binPath).CombinedOutput(); err != nil {
		t.Fatalf("compile mac_cg_query_darwin.swift: %v (%s)", err, out)
	}
	cmd := exec.Command(binPath, "--query-daemon")
	stdin, err := cmd.StdinPipe()
	mustNoErr(t, err)
	stdout, err := cmd.StdoutPipe()
	mustNoErr(t, err)
	mustNoErr(t, cmd.Start())
	t.Cleanup(func() { _ = stdin.Close(); _ = cmd.Process.Kill(); _ = cmd.Wait() })
	sc := bufio.NewScanner(stdout)
	if !sc.Scan() || !strings.Contains(sc.Text(), macCGQueryProtocol) {
		t.Fatalf("unexpected ready banner: %q", sc.Text())
	}
	sendReq := func(req map[string]any) map[string]any {
		raw, err := json.Marshal(req)
		mustNoErr(t, err)
		_, err = stdin.Write(append(raw, '\n'))
		mustNoErr(t, err)
		if !sc.Scan() {
			t.Fatalf("helper closed before replying to %v", req["op"])
		}
		var out map[string]any
		mustNoErr(t, json.Unmarshal(sc.Bytes(), &out))
		return out
	}
	beginRes := sendReq(map[string]any{"id": "pt-begin", "op": "point_begin_session"})
	if beginRes["id"] != "pt-begin" || beginRes["ok"] != true {
		t.Fatalf("unexpected point_begin_session reply: %#v", beginRes)
	}
	winMiss := sendReq(map[string]any{"id": "pt-win-miss", "op": "point_window_at", "x": -999999, "y": -999999, "exclude_pids": []int{os.Getpid()}})
	if winMiss["id"] != "pt-win-miss" || winMiss["ok"] != true || winMiss["found"] != false {
		t.Fatalf("unexpected point_window_at miss reply: %#v", winMiss)
	}
	miss := sendReq(map[string]any{"id": "pt-miss", "op": "point_element_at", "x": -999999, "y": -999999, "exclude_pids": []int{os.Getpid()}})
	if miss["id"] != "pt-miss" || miss["ok"] != true || miss["found"] != false {
		t.Fatalf("unexpected point_element_at miss reply: %#v", miss)
	}
	depthMiss := sendReq(map[string]any{"id": "pt-depth", "op": "point_adjust_depth", "token": "pt_missing", "delta": 1})
	if depthMiss["id"] != "pt-depth" || depthMiss["ok"] != true || depthMiss["found"] != false {
		t.Fatalf("unexpected point_adjust_depth miss reply: %#v", depthMiss)
	}
	ctxMiss := sendReq(map[string]any{"id": "pt-ctx", "op": "point_extract_context", "x": -999999, "y": -999999, "exclude_pids": []int{os.Getpid()}})
	if ctxMiss["id"] != "pt-ctx" || ctxMiss["ok"] != true || ctxMiss["found"] != false {
		t.Fatalf("unexpected point_extract_context miss reply: %#v", ctxMiss)
	}
	capUnsupported := sendReq(map[string]any{"id": "pt-cap", "op": "point_capture_window", "window_id": 1, "pid": os.Getpid()})
	if capUnsupported["id"] != "pt-cap" || capUnsupported["ok"] != false || capUnsupported["error"] != "unsupported_op" {
		t.Fatalf("standalone mac_cg_query_darwin.swift must report unsupported_op for point_capture_window: %#v", capUnsupported)
	}
	endRes := sendReq(map[string]any{"id": "pt-end", "op": "point_end_session"})
	if endRes["id"] != "pt-end" || endRes["ok"] != true {
		t.Fatalf("unexpected point_end_session reply: %#v", endRes)
	}
}
