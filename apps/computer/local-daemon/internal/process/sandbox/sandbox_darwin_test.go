//go:build darwin

package sandbox

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestBuildSeatbeltProfileBlocksDesktopBridgeTokenAndUnixSocket(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	fallbackDir := filepath.Join(root, "lx-db-501-0123456789abcdef")
	for _, dir := range []string{stateDir, fallbackDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sockPath := filepath.Join(fallbackDir, "desktop-bridge.sock")
	tokenPath := filepath.Join(fallbackDir, "desktop-bridge.token")

	policy := StandardPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp"))
	policy = policy.WithDesktopBridgeIsolation(stateDir, sockPath)
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}

	resolvedSock := resolvePathPreserveMissing(sockPath)
	resolvedToken := resolvePathPreserveMissing(tokenPath)
	resolvedColocatedSock := resolvePathPreserveMissing(filepath.Join(stateDir, "desktop-bridge.sock"))
	resolvedColocatedToken := resolvePathPreserveMissing(filepath.Join(stateDir, "desktop-bridge.token"))
	resolvedLegacyAccounts := resolvePathPreserveMissing(filepath.Join(stateDir, "antigravity-accounts"))

	for _, wantClause := range []string{
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedToken),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedColocatedToken),
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedSock),
		fmt.Sprintf("(deny network-bind (local unix-socket (literal %q)))", resolvedSock),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedColocatedSock),
	} {
		if !strings.Contains(profile, wantClause) {
			t.Fatalf("Seatbelt profile missing %s\nfull profile:\n%s", wantClause, profile)
		}
	}

	// ReadOnlySweepPolicy must also unconditionally deny legacy <stateDir>/antigravity-accounts.
	sweepPolicy := ReadOnlySweepPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp")).
		WithDesktopBridgeIsolation(stateDir, "")
	sweepProfile, err := BuildSeatbeltProfile(sweepPolicy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile(sweep): %v", err)
	}
	for _, wantClause := range []string{
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedLegacyAccounts),
	} {
		if !strings.Contains(sweepProfile, wantClause) {
			t.Fatalf("ReadOnlySweep Seatbelt profile missing %s\nfull profile:\n%s", wantClause, sweepProfile)
		}
	}

	// Verify /usr/bin/sandbox-exec accepts the generated SBPL syntax (even when
	// nested Seatbelt rejects sandbox_apply with Operation not permitted, syntax
	// errors still report unbound variable / parse failures before apply).
	if _, statErr := os.Stat(macOSSandboxExecPath); statErr == nil {
		out, runErr := exec.Command(macOSSandboxExecPath, "-p", profile, "/usr/bin/true").CombinedOutput()
		if runErr != nil && !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Fatalf("sandbox-exec rejected generated SBPL profile: %v\noutput:\n%s\nprofile:\n%s", runErr, out, profile)
		}
	}
}

func TestCodex0179TurnStartExternalSandboxProbe(t *testing.T) {
	codex := officialCodex0179Path
	if _, err := os.Stat(codex); err != nil {
		t.Skip("official Codex 0.179.0 executable is unavailable")
	}
	version, err := exec.Command(codex, "--version").Output()
	if err != nil || !strings.Contains(string(version), "0.179.0") {
		t.Skipf("Codex 0.179.0 is unavailable: %q (%v)", strings.TrimSpace(string(version)), err)
	}
	root := t.TempDir()
	home := filepath.Join(root, "codex-home")
	workspace := filepath.Join(root, "workspace")
	tmp := filepath.Join(root, "tmp")
	for _, dir := range []string{home, workspace, tmp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	policy := Policy{
		WritablePaths:        []string{home, workspace, tmp},
		AllowNetworkOutbound: true,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd, err := WrapCommand(ctx, policy, codex, "app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "goals")
	if err != nil {
		t.Fatal(err)
	}
	cmd.Dir = workspace
	cmd.Env = []string{
		"HOME=" + home,
		"CODEX_HOME=" + home,
		"TMPDIR=" + tmp,
		"TMP=" + tmp,
		"TEMP=" + tmp,
		"GOTMPDIR=" + tmp,
		"PATH=/usr/bin:/bin",
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start Codex under Seatbelt: %v", err)
	}
	defer func() {
		_ = stdin.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
	}()
	responses := make(chan map[string]json.RawMessage, 8)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			var message map[string]json.RawMessage
			if json.Unmarshal(scanner.Bytes(), &message) == nil && message["id"] != nil {
				responses <- message
			}
		}
		close(responses)
	}()
	send := func(value map[string]any) {
		encoded, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Fprintf(stdin, "%s\n", encoded); err != nil {
			t.Fatal(err)
		}
	}
	send(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "initialize",
		"params": map[string]any{
			"clientInfo": map[string]any{"name": "linger-seatbelt-probe", "version": "test"},
		},
	})
	waitResponse := func(id int) map[string]json.RawMessage {
		for {
			select {
			case response, ok := <-responses:
				if !ok {
					t.Fatal("Codex app-server closed before protocol response")
				}
				var got int
				if err := json.Unmarshal(response["id"], &got); err != nil {
					t.Fatal(err)
				}
				if got == id {
					return response
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
		}
	}
	waitResponse(1)
	send(map[string]any{"jsonrpc": "2.0", "method": "initialized"})
	send(map[string]any{
		"jsonrpc": "2.0", "id": 2, "method": "turn/start",
		"params": map[string]any{
			"threadId":      "00000000-0000-0000-0000-000000000000",
			"input":         []any{map[string]any{"type": "text", "text": "controlled protocol probe"}},
			"sandboxPolicy": map[string]any{"type": "externalSandbox", "networkAccess": "restricted"},
		},
	})
	response := waitResponse(2)
	if _, hasResult := response["result"]; !hasResult {
		var rpcErr struct {
			Message string `json:"message"`
		}
		if err := json.Unmarshal(response["error"], &rpcErr); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.ToLower(rpcErr.Message), "invalid params") || strings.Contains(strings.ToLower(rpcErr.Message), "sandboxpolicy") {
			t.Fatalf("Codex rejected externalSandbox turn/start policy: %s", rpcErr.Message)
		}
	}
}

func TestDarwinSeatbeltAllowsExternalToolsWhileDenyingCredentialsAndWrites(t *testing.T) {
	caps := Probe()
	if !caps.Available {
		t.Skipf("macOS Seatbelt unavailable: %s", caps.DegradedReason)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	ws := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "tmp")
	runtimeHome := filepath.Join(root, "runtime-home")
	assetsDir := filepath.Join(runtimeHome, ".linger-config")
	externalToolDir := filepath.Join(root, "store", "teamhub-cli")
	outsideTarget := filepath.Join(root, "outside.txt")
	for _, dir := range []string{
		filepath.Join(hostHome, ".codex"),
		filepath.Join(hostHome, ".ssh"),
		filepath.Join(hostHome, ".config", "magpie"),
		filepath.Join(hostHome, "Library", "Keychains"),
		ws, opTemp, assetsDir, externalToolDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	secretCodexAuth := filepath.Join(hostHome, ".codex", "auth.json")
	secretCodexCatalog := filepath.Join(hostHome, ".codex", "magpie-models.json")
	secretSSH := filepath.Join(hostHome, ".ssh", "id_rsa")
	secretMagpie := filepath.Join(hostHome, ".config", "magpie", "providers.json")
	secretKeychain := filepath.Join(hostHome, "Library", "Keychains", "login.keychain-db")
	projectedCatalog := filepath.Join(assetsDir, "catalog")
	projectedConfig := filepath.Join(runtimeHome, "config.toml")
	externalScript := filepath.Join(externalToolDir, "teamhub")
	for file, body := range map[string]string{
		secretCodexAuth:    `{"secret":"codex"}`,
		secretCodexCatalog: `{"models":[]}`,
		secretSSH:          "PRIVATE-SSH-KEY",
		secretMagpie:       `{"secret":"magpie"}`,
		secretKeychain:     "KEYCHAIN-BYTES",
		projectedCatalog:   `{"models":[{"slug":"gpt-5.4"}]}`,
		projectedConfig:    "model = \"gpt-5.4\"\n",
		externalScript:     "#!/bin/sh\necho EXTERNAL_TOOL_OK\n",
	} {
		mode := os.FileMode(0o600)
		if file == externalScript {
			mode = 0o700
		}
		if err := os.WriteFile(file, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}

	policy := StandardPolicy(hostHome, ws, opTemp, projectedConfig, assetsDir)
	policy.WritablePaths = append(policy.WritablePaths, runtimeHome)

	runSandboxed := func(command string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd, err := WrapCommand(ctx, policy, "/bin/sh", "-c", command)
		if err != nil {
			return "", err
		}
		cmd.Dir = ws
		out, err := cmd.CombinedOutput()
		return strings.TrimSpace(string(out)), err
	}

	// External non-sensitive CLI scripts and projected runtime assets remain readable/executable.
	if out, err := runSandboxed(externalScript); err != nil || out != "EXTERNAL_TOOL_OK" {
		t.Fatalf("external CLI script under Seatbelt = %q (%v), want EXTERNAL_TOOL_OK", out, err)
	}
	if out, err := runSandboxed("cat " + projectedCatalog); err != nil || !strings.Contains(out, "gpt-5.4") {
		t.Fatalf("projected catalog read under Seatbelt = %q (%v)", out, err)
	}
	if _, err := runSandboxed("printf OK > " + filepath.Join(ws, "ok.txt")); err != nil {
		t.Fatalf("workspace write under Seatbelt failed: %v", err)
	}

	// Sensitive host credentials, read-only projected files, and outside writes remain blocked.
	for _, blocked := range []struct {
		name string
		cmd  string
	}{
		{"host .codex auth", "cat " + secretCodexAuth},
		{"host .codex catalog", "cat " + secretCodexCatalog},
		{"host .ssh key", "cat " + secretSSH},
		{"host magpie providers", "cat " + secretMagpie},
		{"host keychain", "cat " + secretKeychain},
		{"outside write", "printf BAD > " + outsideTarget},
		{"read-only config.toml write", "printf BAD > " + projectedConfig},
		{"read-only .linger-config write", "printf BAD > " + projectedCatalog},
	} {
		if out, err := runSandboxed(blocked.cmd); err == nil {
			t.Fatalf("%s unexpectedly succeeded under Seatbelt: %q", blocked.name, out)
		}
	}
	if _, err := os.Stat(outsideTarget); !os.IsNotExist(err) {
		t.Fatalf("outside write created %s: %v", outsideTarget, err)
	}
}

type darwinLoopbackProbeRequest struct {
	WritableUnixSockPath    string `json:"writable_unix_sock_path"`
	DeniedSSHFile           string `json:"denied_ssh_file"`
	DeniedCodexFile         string `json:"denied_codex_file"`
	DeniedKeychainFile      string `json:"denied_keychain_file"`
	DeniedMagpieFile        string `json:"denied_magpie_file"`
	DesktopBridgeTokenFile  string `json:"desktop_bridge_token_file"`
	DesktopBridgeSocketPath string `json:"desktop_bridge_socket_path"`
	DeniedBindSocketPath    string `json:"denied_bind_socket_path"`
	ExpectOutboundDenied    bool   `json:"expect_outbound_denied"`
}

type darwinLoopbackProbeReport struct {
	IPv4LoopbackOK       bool   `json:"ipv4_loopback_ok"`
	IPv4LoopbackErr      string `json:"ipv4_loopback_err,omitempty"`
	IPv6LoopbackOK       bool   `json:"ipv6_loopback_ok"`
	IPv6LoopbackErr      string `json:"ipv6_loopback_err,omitempty"`
	UDPBindLoopbackPerm  bool   `json:"udp_bind_loopback_perm"`
	UDPBindLoopbackErr   string `json:"udp_bind_loopback_err,omitempty"`
	UDPBindWildcardPerm  bool   `json:"udp_bind_wildcard_perm"`
	UDPBindWildcardErr   string `json:"udp_bind_wildcard_err,omitempty"`
	UnixBindPerm         bool   `json:"unix_bind_perm"`
	UnixBindErr          string `json:"unix_bind_err,omitempty"`
	DeniedUnixDialPerm   bool   `json:"denied_unix_dial_perm"`
	DeniedUnixDialErr    string `json:"denied_unix_dial_err,omitempty"`
	DeniedUnixBindPerm   bool   `json:"denied_unix_bind_perm"`
	DeniedUnixBindErr    string `json:"denied_unix_bind_err,omitempty"`
	DeniedSSHPerm        bool   `json:"denied_ssh_perm"`
	DeniedCodexPerm      bool   `json:"denied_codex_perm"`
	DeniedKeychainPerm   bool   `json:"denied_keychain_perm"`
	DeniedMagpiePerm     bool   `json:"denied_magpie_perm"`
	DeniedBridgeTokPerm  bool   `json:"denied_bridge_token_perm"`
	ExternalOutboundPerm bool   `json:"external_outbound_perm"`
	ExternalOutboundErr  string `json:"external_outbound_err,omitempty"`
}

func TestDarwinLoopbackSandboxHelperProcess(t *testing.T) {
	raw := os.Getenv("LINGER_DARWIN_LOOPBACK_PROBE_REQUEST")
	if raw == "" {
		return
	}
	var req darwinLoopbackProbeRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		fmt.Fprintf(os.Stderr, "invalid loopback probe request: %v\n", err)
		os.Exit(2)
	}
	var report darwinLoopbackProbeReport

	checkTCPLoopback := func(network, addr string) (bool, string) {
		ln, err := net.Listen(network, addr)
		if err != nil {
			return false, fmt.Sprintf("listen %s %s: %v", network, addr, err)
		}
		defer ln.Close()

		accepted := make(chan error, 1)
		go func() {
			conn, accErr := ln.Accept()
			if accErr != nil {
				accepted <- accErr
				return
			}
			defer conn.Close()
			_, writeErr := conn.Write([]byte("seatbelt-loopback-ok"))
			accepted <- writeErr
		}()

		client, err := (&net.Dialer{Timeout: 2 * time.Second}).Dial(network, ln.Addr().String())
		if err != nil {
			return false, fmt.Sprintf("dial %s %s: %v", network, ln.Addr().String(), err)
		}
		defer client.Close()
		_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
		payload, err := io.ReadAll(client)
		if err != nil {
			return false, fmt.Sprintf("read %s: %v", network, err)
		}
		if accErr := <-accepted; accErr != nil {
			return false, fmt.Sprintf("accept %s: %v", network, accErr)
		}
		if string(payload) != "seatbelt-loopback-ok" {
			return false, fmt.Sprintf("unexpected loopback payload %q", string(payload))
		}
		return true, ""
	}

	report.IPv4LoopbackOK, report.IPv4LoopbackErr = checkTCPLoopback("tcp4", "127.0.0.1:0")
	report.IPv6LoopbackOK, report.IPv6LoopbackErr = checkTCPLoopback("tcp6", "[::1]:0")

	if pc, err := net.ListenPacket("udp4", "127.0.0.1:0"); err != nil {
		report.UDPBindLoopbackErr = err.Error()
		report.UDPBindLoopbackPerm = isPermissionErrno(err)
	} else {
		_ = pc.Close()
	}
	if pc, err := net.ListenPacket("udp4", "0.0.0.0:0"); err != nil {
		report.UDPBindWildcardErr = err.Error()
		report.UDPBindWildcardPerm = isPermissionErrno(err)
	} else {
		_ = pc.Close()
	}

	if req.WritableUnixSockPath != "" {
		if ln, err := net.Listen("unix", req.WritableUnixSockPath); err != nil {
			report.UnixBindErr = err.Error()
			report.UnixBindPerm = isPermissionErrno(err)
		} else {
			_ = ln.Close()
		}
	}

	if req.DesktopBridgeSocketPath != "" {
		if conn, err := (&net.Dialer{Timeout: time.Second}).Dial("unix", req.DesktopBridgeSocketPath); err != nil {
			report.DeniedUnixDialErr = err.Error()
			report.DeniedUnixDialPerm = isPermissionErrno(err)
		} else {
			_ = conn.Close()
		}
	}
	if req.DeniedBindSocketPath != "" {
		if ln, err := net.Listen("unix", req.DeniedBindSocketPath); err != nil {
			report.DeniedUnixBindErr = err.Error()
			report.DeniedUnixBindPerm = isPermissionErrno(err)
		} else {
			_ = ln.Close()
		}
	}

	checkReadDenied := func(path string) bool {
		_, err := os.ReadFile(path)
		return err != nil && isPermissionErrno(err)
	}
	report.DeniedSSHPerm = checkReadDenied(req.DeniedSSHFile)
	report.DeniedCodexPerm = checkReadDenied(req.DeniedCodexFile)
	report.DeniedKeychainPerm = checkReadDenied(req.DeniedKeychainFile)
	report.DeniedMagpiePerm = checkReadDenied(req.DeniedMagpieFile)
	report.DeniedBridgeTokPerm = checkReadDenied(req.DesktopBridgeTokenFile)

	if req.ExpectOutboundDenied {
		conn, err := (&net.Dialer{Timeout: time.Second}).Dial("tcp4", "192.0.2.1:80")
		if err != nil {
			report.ExternalOutboundErr = err.Error()
			report.ExternalOutboundPerm = isPermissionErrno(err)
		} else {
			_ = conn.Close()
		}
	}

	_ = json.NewEncoder(os.Stdout).Encode(report)
	os.Exit(0)
}

func TestBuildSeatbeltProfileLoopbackTCPRulesAndOrdering(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	sockPath := filepath.Join(stateDir, "desktop-bridge.sock")
	policy := StandardPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp"), filepath.Join(root, "ro")).
		WithDesktopBridgeIsolation(stateDir, sockPath)

	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}

	requiredAllows := []string{
		`(allow network-bind (local tcp "localhost:*"))`,
		`(allow network-inbound (local tcp "localhost:*"))`,
		`(allow network-outbound (remote tcp "localhost:*"))`,
	}
	lastAllowIdx := -1
	for _, clause := range requiredAllows {
		idx := strings.Index(profile, clause)
		if idx < 0 {
			t.Fatalf("Seatbelt profile missing required loopback rule %s\nfull profile:\n%s", clause, profile)
		}
		if idx > lastAllowIdx {
			lastAllowIdx = idx
		}
	}

	// Never emit unconstrained wildcard or non-TCP local bind/inbound rules.
	for _, forbidden := range []string{
		"(allow network-bind)\n",
		"(allow network-inbound)\n",
		`(local ip "*:*")`,
		`(local tcp "*:*")`,
		`(local ip "localhost:*")`,
	} {
		if strings.Contains(profile, forbidden) {
			t.Fatalf("Seatbelt profile must not contain broad rule %q\nfull profile:\n%s", forbidden, profile)
		}
	}

	// Last-match-wins: every ReadOnlyPaths, DeniedPaths, and DeniedUnixSockets
	// deny rule must appear strictly after all loopback network allows.
	resolvedRO := resolvePathPreserveMissing(filepath.Join(root, "ro"))
	resolvedSSH := resolvePathPreserveMissing(filepath.Join(root, ".ssh"))
	resolvedSock := resolvePathPreserveMissing(sockPath)
	for _, denyClause := range []string{
		fmt.Sprintf("(deny file-write* (subpath %q) (literal %q))", resolvedRO, resolvedRO),
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedSSH),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedSock),
		fmt.Sprintf("(deny network-bind (local unix-socket (literal %q)))", resolvedSock),
	} {
		denyIdx := strings.Index(profile, denyClause)
		if denyIdx < 0 {
			t.Fatalf("Seatbelt profile missing deny clause %s\nfull profile:\n%s", denyClause, profile)
		}
		if denyIdx <= lastAllowIdx {
			t.Fatalf("Seatbelt last-match-wins violated: %s (idx %d) appeared before loopback allow (idx %d)", denyClause, denyIdx, lastAllowIdx)
		}
	}
}

func TestDarwinSeatbeltAllowsLoopbackTCPAndDeniesUDPUnixAndCredentials(t *testing.T) {
	caps := Probe()
	if !caps.Available {
		t.Skipf("macOS Seatbelt unavailable: %s", caps.DegradedReason)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	ws := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "tmp")
	stateDir := filepath.Join(root, "state")
	for _, dir := range []string{
		filepath.Join(hostHome, ".ssh"),
		filepath.Join(hostHome, ".codex"),
		filepath.Join(hostHome, "Library", "Keychains"),
		filepath.Join(hostHome, ".config", "magpie"),
		ws, opTemp, stateDir,
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	deniedSSH := filepath.Join(hostHome, ".ssh", "id_test")
	deniedCodex := filepath.Join(hostHome, ".codex", "auth.json")
	deniedKeychain := filepath.Join(hostHome, "Library", "Keychains", "login.keychain-db")
	deniedMagpie := filepath.Join(hostHome, ".config", "magpie", "providers.json")
	bridgeToken := filepath.Join(stateDir, "desktop-bridge.token")
	for path, body := range map[string]string{
		deniedSSH:      "ssh-fixture",
		deniedCodex:    `{"auth":"fixture"}`,
		deniedKeychain: "keychain-fixture",
		deniedMagpie:   `{"providers":[]}`,
		bridgeToken:    strings.Repeat("b", 64),
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	// Keep Unix socket test paths well below macOS's 104-byte sun_path limit.
	shortSockRoot, err := os.MkdirTemp("/tmp", "lxlb-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortSockRoot) })
	shortWritableDir := filepath.Join(shortSockRoot, "w")
	shortStateDir := filepath.Join(shortSockRoot, "s")
	for _, dir := range []string{shortWritableDir, shortStateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	bridgeToken = filepath.Join(shortStateDir, "desktop-bridge.token")
	if err := os.WriteFile(bridgeToken, []byte(strings.Repeat("b", 64)), 0o600); err != nil {
		t.Fatal(err)
	}
	bridgeSock := filepath.Join(shortSockRoot, "desktop-bridge.sock")
	bridgeLn, err := net.Listen("unix", bridgeSock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridgeLn.Close() })
	go func() {
		for {
			c, accErr := bridgeLn.Accept()
			if accErr != nil {
				return
			}
			_ = c.Close()
		}
	}()
	writableUnixSock := filepath.Join(shortWritableDir, "child.sock")
	deniedBindSock := filepath.Join(shortStateDir, "desktop-bridge.sock")

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name                 string
		allowNetworkOutbound bool
	}{
		{"standard_outbound_allowed", true},
		{"strict_no_external_outbound", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			policy := StandardPolicy(hostHome, ws, opTemp).WithDesktopBridgeIsolation(shortStateDir, bridgeSock)
			policy.WritablePaths = append(policy.WritablePaths, shortWritableDir)
			policy.AllowNetworkOutbound = tc.allowNetworkOutbound
			req := darwinLoopbackProbeRequest{
				WritableUnixSockPath:    writableUnixSock,
				DeniedSSHFile:           deniedSSH,
				DeniedCodexFile:         deniedCodex,
				DeniedKeychainFile:      deniedKeychain,
				DeniedMagpieFile:        deniedMagpie,
				DesktopBridgeTokenFile:  bridgeToken,
				DesktopBridgeSocketPath: bridgeSock,
				DeniedBindSocketPath:    deniedBindSock,
				ExpectOutboundDenied:    !tc.allowNetworkOutbound,
			}
			encoded, err := json.Marshal(req)
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			cmd, err := WrapCommand(ctx, policy, exe, "-test.run=^TestDarwinLoopbackSandboxHelperProcess$")
			if err != nil {
				t.Fatalf("WrapCommand: %v", err)
			}
			cmd.Env = append(os.Environ(), "LINGER_DARWIN_LOOPBACK_PROBE_REQUEST="+string(encoded))
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("loopback probe subprocess failed: %v\noutput:\n%s", err, out)
			}
			lines := strings.Split(strings.TrimSpace(string(out)), "\n")
			var report darwinLoopbackProbeReport
			if err := json.Unmarshal([]byte(lines[len(lines)-1]), &report); err != nil {
				t.Fatalf("decode loopback probe report: %v\nraw:\n%s", err, out)
			}

			if !report.IPv4LoopbackOK {
				t.Fatalf("IPv4 loopback TCP 127.0.0.1:0 bind/accept failed under Seatbelt: %s", report.IPv4LoopbackErr)
			}
			if !report.IPv6LoopbackOK {
				t.Fatalf("IPv6 loopback TCP [::1]:0 bind/accept failed under Seatbelt: %s", report.IPv6LoopbackErr)
			}
			if !report.UDPBindLoopbackPerm {
				t.Fatalf("UDP 127.0.0.1:0 bind must stay denied under TCP-only Seatbelt rule: %+v", report)
			}
			if !report.UDPBindWildcardPerm {
				t.Fatalf("UDP 0.0.0.0:0 bind must stay denied under TCP-only Seatbelt rule: %+v", report)
			}
			if !report.UnixBindPerm {
				t.Fatalf("Unix domain socket bind must stay denied under Seatbelt: %+v", report)
			}
			if !report.DeniedUnixDialPerm || !report.DeniedUnixBindPerm {
				t.Fatalf("DeniedUnixSockets dial/bind must stay denied: %+v", report)
			}
			if !report.DeniedSSHPerm || !report.DeniedCodexPerm || !report.DeniedKeychainPerm || !report.DeniedMagpiePerm || !report.DeniedBridgeTokPerm {
				t.Fatalf("DeniedPaths must stay denied: %+v", report)
			}
			if !tc.allowNetworkOutbound && !report.ExternalOutboundPerm {
				t.Fatalf("external outbound TCP must be denied when AllowNetworkOutbound=false: %+v", report)
			}
		})
	}
}

func resolveLocalAntigravityBinary() string {
	if p, err := exec.LookPath("agy"); err == nil && p != "" {
		return p
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidate := filepath.Join(home, ".local", "bin", "agy")
		if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
			return candidate
		}
	}
	return ""
}

func TestAntigravityColdStartUnderDarwinSeatbelt(t *testing.T) {
	caps := Probe()
	if !caps.Available {
		t.Skipf("macOS Seatbelt unavailable: %s", caps.DegradedReason)
	}
	agyBin := resolveLocalAntigravityBinary()
	if agyBin == "" {
		t.Skip("Antigravity (agy) binary is unavailable on this host")
	}

	hostHome, err := os.UserHomeDir()
	if err != nil || hostHome == "" {
		t.Skip("user home directory unavailable")
	}

	for _, tc := range []struct {
		name          string
		readOnlySweep bool
	}{
		{"standard", false},
		{"read_only_sweep", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			ws := filepath.Join(root, "workspace")
			opTemp := filepath.Join(root, "op-temp")
			stateDir := filepath.Join(root, "state")
			runtimeHome := filepath.Join(root, "runtime-home")
			if tc.readOnlySweep {
				runtimeHome = filepath.Join(opTemp, "antigravity-sweep")
			}
			geminiDir := filepath.Join(runtimeHome, "gemini")
			appData := filepath.Join(geminiDir, "antigravity-cli")
			cacheDir := filepath.Join(appData, "cache")
			logFile := filepath.Join(runtimeHome, "acp.log")
			for _, dir := range []string{ws, opTemp, stateDir, cacheDir} {
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
			}
			settingsPath := filepath.Join(appData, "settings.json")
			if err := os.WriteFile(settingsPath, []byte("{}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(cacheDir, "antigravity-keyring-unavailable"), nil, 0o600); err != nil {
				t.Fatal(err)
			}

			var policy Policy
			if tc.readOnlySweep {
				policy = ReadOnlySweepPolicy(hostHome, ws, opTemp, settingsPath).
					WithDesktopBridgeIsolation(stateDir, "")
			} else {
				policy = StandardPolicy(hostHome, ws, opTemp, settingsPath).
					WithDesktopBridgeIsolation(stateDir, "")
				policy.WritablePaths = append(policy.WritablePaths, runtimeHome, logFile)
			}

			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			defer cancel()
			cmd, err := WrapCommand(ctx, policy, agyBin, "acp", "--gemini-dir", geminiDir, "--log-file", logFile)
			if err != nil {
				t.Fatalf("WrapCommand(agy): %v", err)
			}
			cmd.Dir = ws
			cmd.Env = []string{
				"HOME=" + hostHome,
				"PATH=/usr/bin:/bin:/usr/sbin:/sbin",
				"TMPDIR=" + opTemp,
				"TMP=" + opTemp,
				"TEMP=" + opTemp,
				"GEMINI_API_KEY=AIzaSyDummyKeyForLocalSeatbeltProbeOnly00000",
			}
			stdin, err := cmd.StdinPipe()
			if err != nil {
				t.Fatal(err)
			}
			stdout, err := cmd.StdoutPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatalf("start real agy under Seatbelt: %v", err)
			}
			defer func() {
				_ = stdin.Close()
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
				_ = cmd.Wait()
			}()

			responses := make(chan map[string]json.RawMessage, 16)
			go func() {
				scanner := bufio.NewScanner(stdout)
				scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)
				for scanner.Scan() {
					var msg map[string]json.RawMessage
					if json.Unmarshal(scanner.Bytes(), &msg) == nil && msg["id"] != nil {
						responses <- msg
					}
				}
				close(responses)
			}()

			call := func(id int, method string, params any) map[string]json.RawMessage {
				encoded, err := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      id,
					"method":  method,
					"params":  params,
				})
				if err != nil {
					t.Fatal(err)
				}
				if _, err := fmt.Fprintf(stdin, "%s\n", encoded); err != nil {
					t.Fatalf("write ACP %s: %v", method, err)
				}
				for {
					select {
					case resp, ok := <-responses:
						if !ok {
							t.Fatalf("agy ACP closed before response to %s (id=%d)", method, id)
						}
						var gotID int
						if json.Unmarshal(resp["id"], &gotID) == nil && gotID == id {
							return resp
						}
					case <-ctx.Done():
						t.Fatalf("timed out waiting for %s: %v", method, ctx.Err())
					}
				}
			}

			initResp := call(1, "initialize", map[string]any{
				"protocolVersion":    1,
				"clientCapabilities": map[string]any{"fs": map[string]any{"readTextFile": false, "writeTextFile": false}, "terminal": false},
				"clientInfo":         map[string]any{"name": "linger-seatbelt-e2e", "version": "test"},
			})
			if initResp["error"] != nil {
				t.Fatalf("agy initialize failed under Seatbelt: %s", initResp["error"])
			}

			authResp := call(2, "authenticate", map[string]any{"methodId": "gemini-api-key"})
			if authResp["error"] != nil {
				t.Fatalf("agy authenticate failed under Seatbelt: %s", authResp["error"])
			}

			listResp := call(3, "session/list", map[string]any{"cwd": ws})
			if listResp["error"] != nil {
				t.Fatalf("agy session/list failed under Seatbelt (issue #1858 regression): %s", listResp["error"])
			}

			newResp := call(4, "session/new", map[string]any{"cwd": ws, "mcpServers": []any{}})
			if newResp["error"] != nil {
				t.Fatalf("agy session/new failed under Seatbelt (issue #1858 regression): %s", newResp["error"])
			}
			var created struct {
				SessionID string `json:"sessionId"`
			}
			if err := json.Unmarshal(newResp["result"], &created); err != nil || strings.TrimSpace(created.SessionID) == "" {
				t.Fatalf("agy session/new returned invalid result under Seatbelt: %s (%v)", newResp["result"], err)
			}
		})
	}
}

func TestDarwinSeatbeltAllowsPTYAllocationWhileKeepingSecretsDenied(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable for Seatbelt PTY probe")
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	ws := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	outsideDir := filepath.Join(root, "outside")
	sshDir := filepath.Join(hostHome, ".ssh")
	codexDir := filepath.Join(hostHome, ".codex")
	magpieDir := filepath.Join(hostHome, ".config", "magpie")
	for _, dir := range []string{ws, opTemp, stateDir, outsideDir, sshDir, codexDir, magpieDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sshKey := filepath.Join(sshDir, "id_rsa")
	codexAuth := filepath.Join(codexDir, "auth.json")
	magpieProviders := filepath.Join(magpieDir, "providers.json")
	bridgeToken := filepath.Join(stateDir, "desktop-bridge.token")
	roFile := filepath.Join(ws, "sealed.json")
	for path, body := range map[string]string{
		sshKey:          "fixture-ssh-secret",
		codexAuth:       "fixture-codex-secret",
		magpieProviders: "fixture-magpie-secret",
		bridgeToken:     "fixture-bridge-token",
		roFile:          `{"sealed":true}`,
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	policy := StandardPolicy(hostHome, ws, opTemp, roFile).
		WithDesktopBridgeIsolation(stateDir, "")
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}
	if !strings.Contains(profile, "(allow pseudo-tty)") || !strings.Contains(profile, `"/dev/ptmx"`) {
		t.Fatalf("Seatbelt profile missing PTY allowance:\n%s", profile)
	}

	probeScript := `
import errno, json, os, pty, select, subprocess, sys, time

ws, ro_file, outside_file = sys.argv[1], sys.argv[2], sys.argv[3]
denied_reads = sys.argv[4:]
report = {}

# 1. Allocate a real macOS PTY and execute a child attached to the slave device.
try:
    master_fd, slave_fd = pty.openpty()
    proc = None
    chunks = []
    read_err = None
    rc = None
    tty_name = ""
    deadline = time.monotonic() + 10.0

    def drain_nonblocking():
        while True:
            try:
                data = os.read(master_fd, 4096)
            except BlockingIOError:
                return None, False
            except OSError as exc:
                if exc.errno == errno.EIO:
                    return None, True
                return f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}", True
            if not data:
                return None, True
            chunks.append(data)

    try:
        tty_name = os.ttyname(slave_fd)
        os.set_blocking(master_fd, False)
        proc = subprocess.Popen(
            ["/bin/echo", "pty-seatbelt-ok"],
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            close_fds=True,
        )

        # Phase 1: keep slave_fd open while draining master_fd until child exits.
        # Check proc.poll() before draining so once exited=True we always perform
        # a complete non-blocking drain to EAGAIN/EOF/EIO while still holding
        # slave_fd, preventing macOS XNU's ptsclose()/ttywait() from flushing
        # unread t_outq bytes on last slave close.
        eof_seen = False
        while True:
            exited = proc.poll() is not None
            read_err, eof_seen = drain_nonblocking()
            if read_err is not None or eof_seen or exited:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                read_err = "timed out waiting for PTY child output"
                break
            select.select([master_fd], [], [], min(0.02, remaining))

        # Phase 2: close slave_fd and drain until genuine EOF/EIO or deadline
        # (never treating a brief select idle as EOF).
        if read_err is None:
            fd, slave_fd = slave_fd, None
            os.close(fd)
            while not eof_seen:
                read_err, eof_seen = drain_nonblocking()
                if read_err is not None or eof_seen:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    read_err = "timed out waiting for PTY EOF after slave close"
                    break
                select.select([master_fd], [], [], min(0.05, remaining))

        if read_err is not None and proc.poll() is None:
            proc.kill()
            try:
                rc = proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                rc = -1
        else:
            try:
                rc = proc.wait(timeout=max(0.1, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                read_err = "timed out waiting for PTY child exit"
                proc.kill()
                try:
                    rc = proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    rc = -1
    finally:
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass
        if slave_fd is not None:
            fd, slave_fd = slave_fd, None
            try:
                os.close(fd)
            except OSError:
                pass
        if master_fd is not None:
            fd, master_fd = master_fd, None
            try:
                os.close(fd)
            except OSError:
                pass
    raw = b"".join(chunks)
    pty_ok = (
        rc == 0
        and read_err is None
        and tty_name.startswith("/dev/ttys")
        and b"pty-seatbelt-ok" in raw
    )
    report["pty_ok"] = pty_ok
    report["pty_name"] = tty_name
    if not pty_ok:
        report["pty_err"] = f"rc={rc} read_err={read_err} tty={tty_name!r} output={raw!r}"
except OSError as exc:
    report["pty_ok"] = False
    report["pty_err"] = f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}"

# 2. Verify sensitive reads, read-only seals, and outside writes remain denied.
report["denied_reads_ok"] = True
for target in denied_reads:
    try:
        with open(target, "r", encoding="utf-8") as handle:
            handle.read(16)
        report["denied_reads_ok"] = False
        report["leaked_path"] = target
    except OSError as exc:
        if exc.errno not in (errno.EPERM, errno.EACCES):
            report["denied_reads_ok"] = False
            report["leaked_path"] = f"{target}:{exc}"

for label, target in [("ro_write_denied", ro_file), ("outside_write_denied", outside_file)]:
    try:
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("tampered")
        report[label] = False
    except OSError as exc:
        report[label] = exc.errno in (errno.EPERM, errno.EACCES, errno.EROFS)

print(json.dumps(report))
`
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd, err := WrapCommand(
		ctx,
		policy,
		pythonBin,
		"-c", probeScript,
		ws,
		roFile,
		filepath.Join(outsideDir, "escape.txt"),
		sshKey,
		codexAuth,
		magpieProviders,
		bridgeToken,
	)
	if err != nil {
		t.Fatalf("WrapCommand: %v", err)
	}
	cmd.Dir = ws
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("PTY Seatbelt probe failed: %v\noutput:\n%s", err, out)
	}
	var report struct {
		PTYOK              bool   `json:"pty_ok"`
		PTYName            string `json:"pty_name"`
		PTYErr             string `json:"pty_err"`
		DeniedReadsOK      bool   `json:"denied_reads_ok"`
		LeakedPath         string `json:"leaked_path"`
		ROWriteDenied      bool   `json:"ro_write_denied"`
		OutsideWriteDenied bool   `json:"outside_write_denied"`
	}
	if err := json.Unmarshal(out, &report); err != nil {
		t.Fatalf("parse PTY Seatbelt probe report: %v\nraw:\n%s", err, out)
	}
	if !report.PTYOK {
		t.Fatalf("PTY allocation denied under macOS Seatbelt: err=%q report=%+v", report.PTYErr, report)
	}
	if !report.DeniedReadsOK {
		t.Fatalf("sensitive credential read leaked under Seatbelt: %q", report.LeakedPath)
	}
	if !report.ROWriteDenied || !report.OutsideWriteDenied {
		t.Fatalf("write confinement weakened after PTY grant: %+v", report)
	}
}

func TestBuildSeatbeltProfileSameSandboxSignalAndOrdering(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	sockPath := filepath.Join(stateDir, "desktop-bridge.sock")
	policy := StandardPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp"), filepath.Join(root, "ro")).
		WithDesktopBridgeIsolation(stateDir, sockPath)

	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}

	signalClause := "(allow signal (target same-sandbox))"
	signalIdx := strings.Index(profile, signalClause)
	if signalIdx < 0 {
		t.Fatalf("Seatbelt profile missing %s\nfull profile:\n%s", signalClause, profile)
	}
	for _, forbidden := range []string{
		"(allow signal)\n",
		"(allow signal (target others))",
		"(allow signal (target self))",
	} {
		if strings.Contains(profile, forbidden) {
			t.Fatalf("Seatbelt profile must not contain %q\nfull profile:\n%s", forbidden, profile)
		}
	}

	resolvedRO := resolvePathPreserveMissing(filepath.Join(root, "ro"))
	resolvedSSH := resolvePathPreserveMissing(filepath.Join(root, ".ssh"))
	resolvedSock := resolvePathPreserveMissing(sockPath)
	for _, denyClause := range []string{
		fmt.Sprintf("(deny file-write* (subpath %q) (literal %q))", resolvedRO, resolvedRO),
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedSSH),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedSock),
	} {
		denyIdx := strings.Index(profile, denyClause)
		if denyIdx < 0 {
			t.Fatalf("Seatbelt profile missing deny clause %s\nfull profile:\n%s", denyClause, profile)
		}
		if denyIdx <= signalIdx {
			t.Fatalf("Seatbelt last-match-wins violated: %s (idx %d) appeared before signal rule (idx %d)", denyClause, denyIdx, signalIdx)
		}
	}

	if _, statErr := os.Stat(macOSSandboxExecPath); statErr == nil {
		out, runErr := exec.Command(macOSSandboxExecPath, "-p", profile, "/usr/bin/true").CombinedOutput()
		if runErr != nil && !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Fatalf("sandbox-exec rejected generated SBPL profile: %v\noutput:\n%s\nprofile:\n%s", runErr, out, profile)
		}
	}
}

func TestDarwinSeatbeltAllowsSameSandboxChildSignalAndDeniesExternalProcess(t *testing.T) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable for Seatbelt signal probe")
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "home")
	ws := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	for _, dir := range []string{hostHome, ws, opTemp, stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	decoyCmd := exec.Command("/bin/sh", "-c", "echo ready; exec /bin/sleep 30")
	decoyStdout, err := decoyCmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := decoyCmd.Start(); err != nil {
		t.Fatalf("start host decoy process: %v", err)
	}
	t.Cleanup(func() {
		if decoyCmd.Process != nil {
			_ = decoyCmd.Process.Kill()
		}
		_ = decoyCmd.Wait()
	})
	readyLine, err := bufio.NewReader(decoyStdout).ReadString('\n')
	if err != nil || strings.TrimSpace(readyLine) != "ready" {
		t.Fatalf("host decoy readiness failed: line=%q err=%v", readyLine, err)
	}
	externalPID := decoyCmd.Process.Pid

	policy := StandardPolicy(hostHome, ws, opTemp).WithDesktopBridgeIsolation(stateDir, "")
	probeScript := `
import errno, json, os, signal, subprocess, sys, time

ext_pid = int(sys.argv[1])
out = {}

try:
    child = subprocess.Popen(
        ["/bin/sh", "-c", "echo child-ready; exec /bin/sleep 30"],
        stdout=subprocess.PIPE,
    )
    ready = child.stdout.readline().strip()
    child.terminate()
    rc = child.wait(timeout=5)
    out["direct_child_ok"] = (ready == b"child-ready" and rc == -signal.SIGTERM)
    out["direct_child_rc"] = rc
except OSError as exc:
    out["direct_child_ok"] = False
    out["direct_child_err"] = f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}"

try:
    leader = subprocess.Popen(
        ["/bin/sh", "-c", "/bin/sleep 30 & echo $!; wait"],
        stdout=subprocess.PIPE,
        start_new_session=True,
    )
    gc_pid = int(leader.stdout.readline().strip())
    os.killpg(leader.pid, signal.SIGKILL)
    rc = leader.wait(timeout=5)
    gc_reaped = False
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        try:
            os.kill(gc_pid, 0)
        except ProcessLookupError:
            gc_reaped = True
            break
        except PermissionError:
            break
        time.sleep(0.01)
    out["pgroup_ok"] = (rc == -signal.SIGKILL and gc_reaped)
    out["pgroup_rc"] = rc
    out["pgroup_gc_reaped"] = gc_reaped
except OSError as exc:
    out["pgroup_ok"] = False
    out["pgroup_err"] = f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}"

for label, sig in [("ext_sig0_denied", 0), ("ext_sigterm_denied", signal.SIGTERM)]:
    try:
        os.kill(ext_pid, sig)
        out[label] = False
    except OSError as exc:
        out[label] = (exc.errno == errno.EPERM)
        out[label + "_errno"] = errno.errorcode.get(exc.errno, str(exc.errno))

print(json.dumps(out))
`
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd, err := WrapCommand(ctx, policy, pythonBin, "-c", probeScript, strconv.Itoa(externalPID))
	if err != nil {
		t.Fatalf("WrapCommand: %v", err)
	}
	cmd.Dir = ws
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("same-sandbox signal probe failed: %v\noutput:\n%s", err, raw)
	}
	var report struct {
		DirectChildOK    bool   `json:"direct_child_ok"`
		DirectChildErr   string `json:"direct_child_err"`
		PGroupOK         bool   `json:"pgroup_ok"`
		PGroupErr        string `json:"pgroup_err"`
		PGroupGCReaped   bool   `json:"pgroup_gc_reaped"`
		ExtSig0Denied    bool   `json:"ext_sig0_denied"`
		ExtSigTermDenied bool   `json:"ext_sigterm_denied"`
	}
	if err := json.Unmarshal(raw, &report); err != nil {
		t.Fatalf("parse signal probe report: %v\nraw:\n%s", err, raw)
	}
	if !report.DirectChildOK {
		t.Fatalf("same-sandbox direct child SIGTERM failed: %+v", report)
	}
	if !report.PGroupOK {
		t.Fatalf("same-sandbox process-group SIGKILL failed: %+v", report)
	}
	if !report.ExtSig0Denied || !report.ExtSigTermDenied {
		t.Fatalf("sandbox unexpectedly signaled external host PID %d: %+v", externalPID, report)
	}
	if err := syscall.Kill(externalPID, 0); err != nil {
		t.Fatalf("external host decoy PID %d died unexpectedly: %v", externalPID, err)
	}
}
