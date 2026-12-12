package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func createTestGitWorkspace(t *testing.T) (wsDir string, outsideSecret string, extDiffSentinel string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available in PATH")
	}
	parent := t.TempDir()
	wsDir = filepath.Join(parent, "repo-e2e")
	outsideDir := filepath.Join(parent, "outside-secrets")
	if err := os.MkdirAll(filepath.Join(wsDir, "src"), 0o755); err != nil {
		t.Fatalf("mkdir ws: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	outsideSecret = filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("TOP_SECRET_OUTSIDE_REPO\n"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}

	runGit := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = wsDir
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Linger E2E",
			"GIT_AUTHOR_EMAIL=e2e@linger.dev",
			"GIT_COMMITTER_NAME=Linger E2E",
			"GIT_COMMITTER_EMAIL=e2e@linger.dev",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}

	runGit("init", "-b", "main")
	// Add credentialed remote URL in .git/config and hostile diff config to verify P0-1 & P0-3.
	runGit("remote", "add", "origin", "https://user:SENTINEL_GIT_CRED@example.invalid/repo.git")
	runGit("config", "diff.mnemonicPrefix", "true")
	runGit("config", "diff.noprefix", "true")
	extDiffSentinel = filepath.Join(outsideDir, "ext-diff-pwned.txt")
	if runtime.GOOS != "windows" {
		extScript := filepath.Join(outsideDir, "ext-diff.sh")
		if err := os.WriteFile(extScript, []byte("#!/bin/sh\necho PWN > \""+extDiffSentinel+"\"\n"), 0o755); err != nil {
			t.Fatalf("write ext-diff.sh: %v", err)
		}
		runGit("config", "diff.external", extScript)
	}

	if err := os.WriteFile(filepath.Join(wsDir, "README.md"), []byte("# E2E Workspace\nInitial content.\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "src", "app.ts"), []byte("export const version = 1;\n"), 0o644); err != nil {
		t.Fatalf("write app.ts: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, ".env"), []byte("SECRET_KEY=initial-hidden\n"), 0o600); err != nil {
		t.Fatalf("write initial .env: %v", err)
	}
	runGit("add", "README.md", "src/app.ts", ".env")
	runGit("commit", "-m", "feat: initial workspace commit")

	// Staged edit on README.md.
	if err := os.WriteFile(filepath.Join(wsDir, "README.md"), []byte("# E2E Workspace\nInitial content.\nStaged vNext line.\n"), 0o644); err != nil {
		t.Fatalf("write staged README: %v", err)
	}
	runGit("add", "README.md")

	// Unstaged edit on src/app.ts and tracked .env (must stay scrubbed even under mnemonicPrefix/noprefix).
	if err := os.WriteFile(filepath.Join(wsDir, "src", "app.ts"), []byte("export const version = 2;\nexport const vnext = true;\n"), 0o644); err != nil {
		t.Fatalf("write unstaged app.ts: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, ".env"), []byte("SECRET_KEY=do-not-expose\n"), 0o600); err != nil {
		t.Fatalf("write modified .env: %v", err)
	}

	// Untracked normal file + sensitive file + external escape symlink + .git symlinks + self-loop symlink + oversized file.
	if err := os.WriteFile(filepath.Join(wsDir, "notes.txt"), []byte("hello untracked\n"), 0o644); err != nil {
		t.Fatalf("write notes.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wsDir, "id_rsa"), []byte("-----BEGIN PRIVATE KEY-----\n"), 0o600); err != nil {
		t.Fatalf("write id_rsa: %v", err)
	}
	if err := os.Symlink(outsideSecret, filepath.Join(wsDir, "escape-link.txt")); err != nil {
		t.Fatalf("symlink escape: %v", err)
	}
	if err := os.Symlink(".git", filepath.Join(wsDir, "git-dir-link")); err != nil {
		t.Fatalf("symlink git-dir-link: %v", err)
	}
	if err := os.Symlink(".git/config", filepath.Join(wsDir, "git-cfg-link")); err != nil {
		t.Fatalf("symlink git-cfg-link: %v", err)
	}
	if err := os.Symlink(".", filepath.Join(wsDir, "self-loop")); err != nil {
		t.Fatalf("symlink self-loop: %v", err)
	}
	bigBuf := bytes.Repeat([]byte("0123456789abcdef\n"), 22000) // ~374 KiB > 256 KiB cap
	if err := os.WriteFile(filepath.Join(wsDir, "big.log"), bigBuf, 0o644); err != nil {
		t.Fatalf("write big.log: %v", err)
	}

	return wsDir, outsideSecret, extDiffSentinel
}

func startRealStandaloneGatewayWithWorkspace(t *testing.T, upstreamURL, dataDir, workspaceDir string) (standaloneBootstrap, string) {
	t.Helper()
	root := repoRoot(t)
	script := filepath.Join(root, "apps", "desktop", "src", "main", "companion", "standalone.ts")
	if _, err := os.Stat(script); err != nil {
		t.Skipf("standalone companion gateway script not found at %s: %v", script, err)
	}
	pnpmPath, err := exec.LookPath("pnpm")
	if err != nil {
		t.Skip("pnpm not available in PATH; skipping real Node companion gateway E2E")
	}

	ctx, cancel := context.WithCancel(context.Background())
	args := []string{
		"exec", "tsx", script,
		"--teamhub-url", upstreamURL,
		"--port", "0",
		"--bind", "127.0.0.1",
		"--custom-host", "127.0.0.1",
		"--no-mdns",
		"--tls",
		"--open-pairing",
		"--json",
		"--data-dir", dataDir,
		"--host-name", "Studio Mac vNext E2E",
		"--tenant-id", "ten_1",
		"--computer-id", "comp_mac_1",
		"--email", "alex@linger.dev",
		"--password", "linger-pass",
	}
	if workspaceDir != "" {
		args = append(args, "--workspace", workspaceDir)
	}
	cmd := exec.CommandContext(ctx, pnpmPath, args...)
	cmd.Dir = root

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		t.Fatalf("StdoutPipe: %v", err)
	}
	var stderrBuf strings.Builder
	var stderrMu sync.Mutex
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		t.Fatalf("StderrPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start standalone.ts: %v", err)
	}
	go func() {
		sc := bufio.NewScanner(stderr)
		for sc.Scan() {
			stderrMu.Lock()
			stderrBuf.WriteString(sc.Text())
			stderrBuf.WriteByte('\n')
			stderrMu.Unlock()
		}
	}()
	t.Cleanup(func() {
		cancel()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})

	lineCh := make(chan string, 1)
	errCh := make(chan error, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "{") {
				lineCh <- line
				return
			}
		}
		if err := sc.Err(); err != nil {
			errCh <- err
			return
		}
		errCh <- errors.New("standalone.ts exited before emitting JSON bootstrap")
	}()

	var boot standaloneBootstrap
	select {
	case line := <-lineCh:
		if err := json.Unmarshal([]byte(line), &boot); err != nil {
			t.Fatalf("decode standalone.ts JSON (%q): %v", line, err)
		}
	case err := <-errCh:
		stderrMu.Lock()
		logs := stderrBuf.String()
		stderrMu.Unlock()
		t.Fatalf("standalone.ts startup failed: %v\nstderr:\n%s", err, logs)
	case <-time.After(20 * time.Second):
		stderrMu.Lock()
		logs := stderrBuf.String()
		stderrMu.Unlock()
		t.Fatalf("timed out waiting for standalone.ts JSON bootstrap\nstderr:\n%s", logs)
	}

	return boot, fmt.Sprintf("https://127.0.0.1:%d", boot.Port)
}

func TestCrossStackGoMobileVNextWorkspacesTelemetrySpeechAndSecurityTLS13(t *testing.T) {
	wsDir, _, extDiffSentinel := createTestGitWorkspace(t)

	upstream, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer upstream: %v", err)
	}
	upstream.SeedAllFixtures()
	defer upstream.Close()

	boot, gwURL := startRealStandaloneGatewayWithWorkspace(t, upstream.URL, t.TempDir(), wsDir)

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	parsed, err := discovery.ParsePairingURI(boot.PairingURI)
	if err != nil {
		t.Fatalf("ParsePairingURI: %v", err)
	}

	unauthClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        gwURL,
		Mode:           api.AuthModeCompanion,
		TLSFingerprint: boot.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient unauth: %v", err)
	}

	// Negative security probe 1: unauthenticated access to vNext endpoints returns 401.
	if _, err := unauthClient.GetCompanionHealth(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected 401 unauth /companion/v1/health, got %v", err)
	}
	if _, err := unauthClient.ListCompanionDevices(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected 401 unauth /companion/v1/devices, got %v", err)
	}
	if _, err := unauthClient.ListCompanionWorkspaces(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected 401 unauth /companion/v1/workspaces, got %v", err)
	}

	// Negative security probe 2: wrong Bearer token returns 401.
	wrongTokClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        gwURL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_definitely_invalid_token_1234567890",
		TLSFingerprint: boot.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient wrong token: %v", err)
	}
	if _, err := wrongTokClient.GetCompanionHealth(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected 401 wrong token /companion/v1/health, got %v", err)
	}
	if _, err := wrongTokClient.ListCompanionWorkspaces(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected 401 wrong token /companion/v1/workspaces, got %v", err)
	}

	// Pair over pinned TLS 1.3.
	pairResp, err := unauthClient.Pair(ctx, api.PairRequest{
		Code:       parsed.Code,
		DeviceName: "vNext E2E Phone",
		Platform:   "ios",
		AppVersion: "0.2.0",
	})
	if err != nil {
		t.Fatalf("Pair: %v", err)
	}

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        gwURL,
		Mode:           api.AuthModeCompanion,
		Token:          pairResp.Token,
		TLSFingerprint: boot.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient authed: %v", err)
	}

	// 1. Live Companion Health & Devices.
	health, err := client.GetCompanionHealth(ctx)
	if err != nil || !health.OK || health.WorkspacesAvailable != 1 || health.HostTelemetry.CPUCount <= 0 || health.HostTelemetry.MemoryTotalBytes <= 0 {
		t.Fatalf("GetCompanionHealth via real TLS 1.3 gateway: %+v (%v)", health, err)
	}
	devices, err := client.ListCompanionDevices(ctx)
	if err != nil || len(devices.Devices) != 1 || !devices.Devices[0].IsCurrent {
		t.Fatalf("ListCompanionDevices via real TLS 1.3 gateway: %+v (%v)", devices, err)
	}

	// 2. Confined Read-Only Workspace Discovery, Tree, File, and Git Inspection.
	wsList, err := client.ListCompanionWorkspaces(ctx)
	if err != nil || len(wsList) != 1 || !wsList[0].IsGit || wsList[0].Branch != "main" {
		t.Fatalf("ListCompanionWorkspaces: %+v (%v)", wsList, err)
	}
	wsID := wsList[0].ID

	tree, err := client.GetCompanionWorkspaceTree(ctx, wsID, "", "")
	if err != nil || len(tree.Entries) == 0 {
		t.Fatalf("GetCompanionWorkspaceTree root: %+v (%v)", tree, err)
	}
	sawRestrictedEnv := false
	for _, e := range tree.Entries {
		if e.Name == ".env" && e.Restricted {
			sawRestrictedEnv = true
		}
		if e.Name == "git-dir-link" || e.Name == "git-cfg-link" {
			t.Fatalf("P0-1 VIOLATION: symlink targeting .git was exposed in workspace tree: %+v", e)
		}
	}
	if !sawRestrictedEnv {
		t.Fatalf("expected .env flagged restricted in workspace tree, got %+v", tree.Entries)
	}

	// Query search inside workspace tree (P2-6: self-loop symlink must NOT cause duplicates).
	searchTree, err := client.GetCompanionWorkspaceTree(ctx, wsID, "", "app")
	if err != nil || len(searchTree.Entries) != 1 || searchTree.Entries[0].Path != "src/app.ts" {
		t.Fatalf("GetCompanionWorkspaceTree search(app) expected single deduplicated src/app.ts: %+v (%v)", searchTree, err)
	}

	// Read normal file.
	fileResp, err := client.GetCompanionWorkspaceFile(ctx, wsID, "src/app.ts", 0)
	if err != nil || !strings.Contains(fileResp.Content, "export const vnext = true;") || fileResp.Truncated {
		t.Fatalf("GetCompanionWorkspaceFile(src/app.ts): %+v (%v)", fileResp, err)
	}

	// Read oversized 374 KiB file -> bounded at <=256 KiB with Truncated=true!
	bigResp, err := client.GetCompanionWorkspaceFile(ctx, wsID, "big.log", 0)
	if err != nil || !bigResp.Truncated || len(bigResp.Content) > 256*1024 {
		t.Fatalf("expected big.log truncated <=256KiB, got truncated=%v len=%d err=%v", bigResp.Truncated, len(bigResp.Content), err)
	}

	// Git working diff, staged diff, single-file diff, and commits.
	// P0-3: diff.external MUST NOT execute, and .env MUST stay scrubbed even with mnemonicPrefix & noprefix enabled.
	gitWorking, err := client.GetCompanionWorkspaceGit(ctx, wsID, "", false)
	if err != nil || !gitWorking.IsGit || len(gitWorking.Commits) == 0 || !strings.Contains(gitWorking.Diff, "export const vnext = true;") {
		t.Fatalf("GetCompanionWorkspaceGit working: %+v (%v)", gitWorking, err)
	}
	if strings.Contains(gitWorking.Diff, "do-not-expose") || strings.Contains(gitWorking.Diff, "initial-hidden") {
		t.Fatal("P0-3 VIOLATION: .env secret leaked into aggregate git diff")
	}
	if _, statErr := os.Stat(extDiffSentinel); !os.IsNotExist(statErr) {
		t.Fatalf("P0-3 VIOLATION: repo diff.external executed and created %s", extDiffSentinel)
	}
	gitStaged, err := client.GetCompanionWorkspaceGit(ctx, wsID, "README.md", true)
	if err != nil || !strings.Contains(gitStaged.Diff, "Staged vNext line.") {
		t.Fatalf("GetCompanionWorkspaceGit staged README.md: %+v (%v)", gitStaged, err)
	}

	// 3. System Telemetry REST + live SSE Stream through real TLS 1.3 CompanionGateway.
	telView, err := client.GetLocalComputerSystemTelemetry(ctx, "ten_1", "comp_mac_1")
	if err != nil || !telView.Online || telView.Telemetry == nil || telView.Telemetry.Hardware.ChipName == "" {
		t.Fatalf("GetLocalComputerSystemTelemetry via real gateway: %+v (%v)", telView, err)
	}
	streamCtx, streamCancel := context.WithTimeout(ctx, 5*time.Second)
	defer streamCancel()
	var gotTelemetryFrame api.SystemTelemetryView
	if err := client.StreamLocalComputerSystemTelemetry(streamCtx, "ten_1", "comp_mac_1", func(v api.SystemTelemetryView) bool {
		gotTelemetryFrame = v
		return false // stop after first decoded live frame
	}); err != nil {
		t.Fatalf("StreamLocalComputerSystemTelemetry via real gateway: %v", err)
	}
	if gotTelemetryFrame.Telemetry == nil || gotTelemetryFrame.Telemetry.Inference.DecodeTokS <= 0 {
		t.Fatalf("unexpected streamed telemetry frame: %+v", gotTelemetryFrame)
	}
	// Verify closing the telemetry SSE stream promptly releases its gateway slot.
	slotDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(slotDeadline) {
		if h, hErr := client.GetCompanionHealth(ctx); hErr == nil && h.ActiveConnections.SSE == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if h, hErr := client.GetCompanionHealth(ctx); hErr != nil || h.ActiveConnections.SSE != 0 {
		t.Fatalf("expected telemetry SSE slot released after close, health=%+v err=%v", h, hErr)
	}

	// 4. Local Speech REST + Remote Action through real TLS 1.3 CompanionGateway.
	speechView, err := client.GetLocalComputerSpeech(ctx, "ten_1", "comp_mac_1")
	if err != nil || !speechView.Available || len(speechView.Models) == 0 {
		t.Fatalf("GetLocalComputerSpeech via real gateway: %+v (%v)", speechView, err)
	}
	langEN := "en"
	if err := client.ActOnLocalComputerSpeech(ctx, "ten_1", "comp_mac_1", api.LocalSpeechActionRequest{
		Action:   "configure",
		Language: &langEN,
	}); err != nil {
		t.Fatalf("ActOnLocalComputerSpeech configure via real gateway: %v", err)
	}

	// 5. Negative Security Probes over Real TLS 1.3 Socket!
	// 5a. Path traversal attempts blocked with 400.
	for _, badPath := range []string{"../outside-secrets/secret.txt", "src/../../etc/passwd", "/etc/passwd"} {
		if _, err := client.GetCompanionWorkspaceFile(ctx, wsID, badPath, 0); !isHTTPStatus(err, http.StatusBadRequest) {
			t.Fatalf("expected 400 INVALID_PATH for file path %q, got %v", badPath, err)
		}
		if _, err := client.GetCompanionWorkspaceTree(ctx, wsID, badPath, ""); !isHTTPStatus(err, http.StatusBadRequest) {
			t.Fatalf("expected 400 INVALID_PATH for tree path %q, got %v", badPath, err)
		}
	}

	// 5b. Symlink escaping workspace root blocked with 403 PATH_OUTSIDE_WORKSPACE.
	if _, err := client.GetCompanionWorkspaceFile(ctx, wsID, "escape-link.txt", 0); !isHTTPStatus(err, http.StatusForbidden) {
		t.Fatalf("expected 403 PATH_OUTSIDE_WORKSPACE for symlink escape, got %v", err)
	}

	// 5c. Sensitive files (.env, id_rsa) blocked with 403 SENSITIVE_FILE_BLOCKED.
	for _, secFile := range []string{".env", "id_rsa"} {
		if _, err := client.GetCompanionWorkspaceFile(ctx, wsID, secFile, 0); !isHTTPStatus(err, http.StatusForbidden) {
			t.Fatalf("expected 403 SENSITIVE_FILE_BLOCKED for %q, got %v", secFile, err)
		}
	}

	// 5d. .git internals AND symlinks targeting .git blocked with 403 FORBIDDEN_PATH (P0-1).
	for _, gitBad := range []string{".git/config", "git-cfg-link", "git-dir-link/config"} {
		if _, err := client.GetCompanionWorkspaceFile(ctx, wsID, gitBad, 0); !isHTTPStatus(err, http.StatusForbidden) {
			t.Fatalf("expected 403 FORBIDDEN_PATH for %q, got %v", gitBad, err)
		}
	}
	if _, err := client.GetCompanionWorkspaceTree(ctx, wsID, "git-dir-link", ""); !isHTTPStatus(err, http.StatusForbidden) {
		t.Fatalf("expected 403 FORBIDDEN_PATH for tree git-dir-link, got %v", err)
	}
	if _, err := client.GetCompanionWorkspaceGit(ctx, wsID, "git-cfg-link", false); !isHTTPStatus(err, http.StatusForbidden) {
		t.Fatalf("expected 403 FORBIDDEN_PATH for git diff git-cfg-link, got %v", err)
	}

	// 5d2. Git pathspec magic blocked with 400 INVALID_PATH (P0-2).
	for _, magic := range []string{":(top)outside-secrets/secret.txt", ":(icase).ENV"} {
		if _, err := client.GetCompanionWorkspaceGit(ctx, wsID, magic, false); !isHTTPStatus(err, http.StatusBadRequest) {
			t.Fatalf("expected 400 INVALID_PATH for git pathspec magic %q, got %v", magic, err)
		}
	}

	// 5d3. Concurrent SSE per-device cap enforced over real TLS 1.3 gateway (P1-2: default 4 per device -> 5th returns 429).
	sseResps := make([]*http.Response, 0, 4)
	for i := range 4 {
		resp, sErr := client.OpenSSE(ctx, "/v0/events")
		if sErr != nil {
			t.Fatalf("expected SSE stream #%d within per-device cap to open, got %v", i+1, sErr)
		}
		sseResps = append(sseResps, resp)
	}
	if extraResp, sErr := client.OpenSSE(ctx, "/v0/events"); !isHTTPStatus(sErr, http.StatusTooManyRequests) {
		if extraResp != nil {
			_ = extraResp.Body.Close()
		}
		t.Fatalf("P1-2 VIOLATION: expected 429 RATE_LIMITED for 5th concurrent SSE stream, got %v", sErr)
	}
	for _, resp := range sseResps {
		_ = resp.Body.Close()
	}
	releaseDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(releaseDeadline) {
		if h, hErr := client.GetCompanionHealth(ctx); hErr == nil && h.ActiveConnections.SSE == 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if h, hErr := client.GetCompanionHealth(ctx); hErr != nil || h.ActiveConnections.SSE != 0 {
		t.Fatalf("expected all 4 SSE slots released after close, health=%+v err=%v", h, hErr)
	}

	// 5e. /v0/local/session MUST remain strictly blocked with 403.
	if err := client.DoJSON(ctx, http.MethodPost, "/v0/local/session", struct{}{}, nil); !isHTTPStatus(err, http.StatusForbidden) {
		t.Fatalf("expected 403 FORBIDDEN_PATH for /v0/local/session, got %v", err)
	}

	// 5f. Oversized POST body (>1 MiB) on Companion endpoint rejected with 413.
	// Send Expect: 100-continue with a non-zero ExpectContinueTimeout so Go's
	// net/http writeLoop waits for the gateway's 413 + Connection: close
	// rejection instead of immediately streaming a full MiB into a closing
	// socket (RFC 9112 §9.6 TCP RST / broken pipe race).
	rawTLS := &http.Client{
		Transport: &http.Transport{
			ExpectContinueTimeout: 1 * time.Second,
			TLSClientConfig: &tls.Config{
				MinVersion:         tls.VersionTLS13,
				InsecureSkipVerify: true, //nolint:gosec // SPKI pinning already verified via api.Client above
			},
		},
		Timeout: 5 * time.Second,
	}
	defer rawTLS.CloseIdleConnections()
	bigBody := bytes.Repeat([]byte("a"), 1024*1024+1024)
	reqBig, err := http.NewRequestWithContext(ctx, http.MethodPost, gwURL+"/companion/v1/pair", bytes.NewReader(bigBody))
	if err != nil {
		t.Fatalf("new oversized request: %v", err)
	}
	reqBig.Header.Set("Content-Type", "application/json")
	reqBig.Header.Set("Expect", "100-continue")
	respBig, err := rawTLS.Do(reqBig)
	if err != nil {
		t.Fatalf("oversized request failed: %v", err)
	}
	_ = respBig.Body.Close()
	if respBig.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >1MiB companion payload, got %d", respBig.StatusCode)
	}

	// Also verify a non-100-continue oversized body (>16 KiB limit) receives 413 cleanly over TLS 1.3.
	mediumOversized := bytes.Repeat([]byte("b"), 24*1024)
	reqMed, err := http.NewRequestWithContext(ctx, http.MethodPost, gwURL+"/companion/v1/pair", bytes.NewReader(mediumOversized))
	if err != nil {
		t.Fatalf("new non-100-continue oversized request: %v", err)
	}
	reqMed.Header.Set("Content-Type", "application/json")
	respMed, err := rawTLS.Do(reqMed)
	if err != nil {
		t.Fatalf("non-100-continue oversized request failed: %v", err)
	}
	_ = respMed.Body.Close()
	if respMed.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >16KiB companion payload without Expect header, got %d", respMed.StatusCode)
	}
}

func TestCrossStackGoMobileVNextPeerDeviceRevocationDropsSSETLS13(t *testing.T) {
	root := repoRoot(t)
	tsxBin := filepath.Join(root, "node_modules", ".bin", "tsx")
	if _, err := os.Stat(tsxBin); err != nil {
		t.Skipf("tsx binary not installed at %s", tsxBin)
	}

	upstream, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer upstream: %v", err)
	}
	upstream.SeedAllFixtures()
	defer upstream.Close()

	dataDir := t.TempDir()
	harnessJS := `
import { CompanionGateway } from "./apps/desktop/src/main/companion/gateway.ts";
import { PairingManager, ensureHostId } from "./apps/desktop/src/main/companion/pairing.ts";
import { ensureTlsMaterial } from "./apps/desktop/src/main/companion/tls.ts";

async function main() {
  const dir = process.env.E2E_DATA_DIR;
  const upstreamUrl = process.env.E2E_UPSTREAM_URL;
  const hostId = ensureHostId(dir);
  const tlsMaterial = ensureTlsMaterial(dir, { hostname: "Studio Mac Peer Revoke E2E", customHost: "127.0.0.1" });
  const pairing = new PairingManager({
    directory: dir,
    hostId,
    getHostName: () => "Studio Mac Peer Revoke E2E",
    getTlsFingerprint: () => tlsMaterial.fingerprint,
    getTenantId: () => "ten_1",
    mintDeviceSession: async () => ({ sessionCookie: process.env.E2E_SESSION_COOKIE || "e2e_sess", sessionMode: "dedicated", tenantId: "ten_1" }),
  });

  const w1 = pairing.openPairingWindow();
  const d1 = await pairing.pair({ code: w1.pair_secret, device_name: "Phone A", platform: "ios", app_version: "0.2.0" });
  if (!d1.ok) throw new Error("pair d1 failed: " + d1.code);
  const w2 = pairing.openPairingWindow();
  const d2 = await pairing.pair({ code: w2.pair_secret, device_name: "Tablet B", platform: "ios", app_version: "0.2.0" });
  if (!d2.ok) throw new Error("pair d2 failed: " + d2.code);

  const gateway = new CompanionGateway({
    bindHost: "127.0.0.1",
    port: 0,
    tls: true,
    tlsMaterial,
    pairing,
    hostId,
    getHostName: () => "Studio Mac Peer Revoke E2E",
    desktopVersion: "0.9.5",
    customHost: "127.0.0.1",
    getTeamHubBaseUrl: () => upstreamUrl,
    getDocumentRuntimeUrl: () => undefined,
    getStatusSnapshot: () => ({
      computer_id: "comp_mac_1",
      daemon_connection: "connected",
      runtime_state: "ready",
      active_operations: 0,
      prevent_sleep: false,
      local_server_phase: "ready",
      local_models_degraded: false,
      server_url_mode: "local",
    }),
  });
  const port = await gateway.start();
  process.stdout.write(JSON.stringify({
    port,
    tls_fingerprint: tlsMaterial.fingerprint,
    token_a: d1.payload.token,
    device_a: d1.payload.device_id,
    token_b: d2.payload.token,
    device_b: d2.payload.device_id,
  }) + "\n");
  process.on("SIGTERM", () => { void gateway.stop().finally(() => process.exit(0)); });
}
void main().catch((err) => { process.stderr.write(String(err) + "\n"); process.exit(1); });
`

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, tsxBin, "-e", harnessJS)
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "E2E_DATA_DIR="+dataDir, "E2E_UPSTREAM_URL="+upstream.URL, "E2E_SESSION_COOKIE="+upstream.ValidCookie)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("StdoutPipe: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start tsx peer revoke harness: %v", err)
	}
	t.Cleanup(func() {
		cancel()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})

	lineCh := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if strings.HasPrefix(line, "{") {
				lineCh <- line
				return
			}
		}
	}()

	var boot struct {
		Port           int    `json:"port"`
		TLSFingerprint string `json:"tls_fingerprint"`
		TokenA         string `json:"token_a"`
		DeviceA        string `json:"device_a"`
		TokenB         string `json:"token_b"`
		DeviceB        string `json:"device_b"`
	}
	select {
	case line := <-lineCh:
		if err := json.Unmarshal([]byte(line), &boot); err != nil {
			t.Fatalf("decode harness json: %v", err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for peer-revoke gateway harness")
	}

	gwURL := fmt.Sprintf("https://127.0.0.1:%d", boot.Port)
	clientA, err := api.NewClient(api.ClientConfig{
		BaseURL:        gwURL,
		Mode:           api.AuthModeCompanion,
		Token:          boot.TokenA,
		TLSFingerprint: boot.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("clientA: %v", err)
	}
	clientB, err := api.NewClient(api.ClientConfig{
		BaseURL:        gwURL,
		Mode:           api.AuthModeCompanion,
		Token:          boot.TokenB,
		TLSFingerprint: boot.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("clientB: %v", err)
	}

	// Open active SSE stream from Device B on /v0/events.
	sseResp, err := clientB.OpenSSE(ctx, "/v0/events")
	if err != nil {
		t.Fatalf("Device B OpenSSE: %v", err)
	}
	defer func() { _ = sseResp.Body.Close() }()
	reader := bufio.NewReader(sseResp.Body)
	if _, err := reader.ReadString('\n'); err != nil {
		t.Fatalf("Device B initial SSE line: %v", err)
	}
	dropped := make(chan error, 1)
	go func() {
		_, rerr := io.Copy(io.Discard, reader)
		dropped <- rerr
	}()

	// Device A revokes Device B remotely over TLS 1.3.
	revResp, err := clientA.RevokeCompanionDevice(ctx, boot.DeviceB)
	if err != nil || !revResp.Revoked || revResp.DeviceID != boot.DeviceB {
		t.Fatalf("Device A RevokeCompanionDevice(B): %+v (%v)", revResp, err)
	}

	// Device B's live SSE connection MUST terminate immediately!
	select {
	case <-dropped:
	case <-time.After(3 * time.Second):
		t.Fatal("expected Device B SSE stream to drop immediately on remote peer revocation")
	}

	// Device B is rejected with 401; Device A stays healthy.
	if _, err := clientB.GetCompanionHealth(ctx); !isHTTPStatus(err, http.StatusUnauthorized) {
		t.Fatalf("expected Device B 401 after revocation, got %v", err)
	}
	if _, err := clientA.GetCompanionHealth(ctx); err != nil {
		t.Fatalf("expected Device A still healthy after revoking B, got %v", err)
	}
}

func isHTTPStatus(err error, want int) bool {
	if err == nil {
		return false
	}
	var apiErr *api.APIError
	return errors.As(err, &apiErr) && apiErr.StatusCode == want
}
