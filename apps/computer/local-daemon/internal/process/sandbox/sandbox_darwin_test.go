//go:build darwin

package sandbox

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
