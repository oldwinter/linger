//go:build darwin

package provider

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	p0KeychainAgyEnv                = "LINGER_TEST_P0_KEYCHAIN_AGY"
	p0KeychainAgyDenyWriteWSEnv     = "LINGER_TEST_P0_KEYCHAIN_DENY_WRITE_WS"
	p0KeychainAgyDenyWriteRHEnv     = "LINGER_TEST_P0_KEYCHAIN_DENY_WRITE_RH"
	p0KeychainAgyDenyReadRHEnv      = "LINGER_TEST_P0_KEYCHAIN_DENY_READ_RH"
	p0KeychainAgySimulateRefreshEnv = "LINGER_TEST_P0_KEYCHAIN_SIMULATE_REFRESH"
)

type p0KeychainAgyReport struct {
	PID                   int    `json:"pid"`
	ForceFileTokenStorage string `json:"force_file_token_storage"`
	LegacyToken           string `json:"legacy_token"`
	UnifiedToken          string `json:"unified_token"`
	UnifiedSession        string `json:"unified_session"`
	KeychainReadEPERM     bool   `json:"keychain_read_eperm"`
	WorkspaceWriteEPERM   bool   `json:"workspace_write_eperm"`
	RuntimeHomeWriteEPERM bool   `json:"runtime_home_write_eperm"`
	RuntimeHomeReadEPERM  bool   `json:"runtime_home_read_eperm"`
	RefreshWriteOK        bool   `json:"refresh_write_ok"`
	RefreshWriteErr       string `json:"refresh_write_err,omitempty"`
	GeminiDir             string `json:"gemini_dir"`
}

func init() {
	if os.Getenv(p0KeychainAgyEnv) != "1" || len(os.Args) < 2 {
		return
	}
	if os.Args[1] == "--version" {
		fmt.Println("agy 1.6.4")
		os.Exit(0)
	}
	if os.Args[1] != "acp" {
		os.Exit(2)
	}
	var geminiDir string
	for i := 2; i < len(os.Args); i++ {
		if os.Args[i] == "--gemini-dir" && i+1 < len(os.Args) {
			geminiDir = os.Args[i+1]
		}
	}
	appDataDir := filepath.Join(geminiDir, "antigravity-cli")
	isDenied := func(err error) bool {
		return errors.Is(err, os.ErrPermission) ||
			errors.Is(err, syscall.EPERM) ||
			errors.Is(err, syscall.EACCES) ||
			errors.Is(err, syscall.EROFS)
	}
	readToken := func(name string) string {
		data, err := os.ReadFile(filepath.Join(appDataDir, name))
		if err != nil {
			return ""
		}
		return string(data)
	}
	hasProjectedAuth := func() bool {
		if readToken("antigravity-oauth-token") != "" {
			return true
		}
		return readToken("antigravity-oauth-token-unified") != "" &&
			strings.TrimSpace(readToken("antigravity-oauth-token-unified-session")) == "1"
	}
	send := func(v any) {
		encoded, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		var frame struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &frame) != nil {
			os.Exit(3)
		}
		switch frame.Method {
		case "initialize":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentInfo":       map[string]any{"name": "p0-keychain-fake", "version": "1.6.4"},
					"agentCapabilities": map[string]any{
						"sessionCapabilities": map[string]any{"list": map[string]any{}, "resume": map[string]any{}},
					},
				},
			})
		case "session/list":
			if !hasProjectedAuth() {
				send(map[string]any{
					"jsonrpc": "2.0",
					"id":      frame.ID,
					"error":   map[string]any{"code": -32000, "message": "Authentication required"},
				})
				continue
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result":  map[string]any{"sessions": []any{}},
			})
		case "session/new", "session/resume":
			if !hasProjectedAuth() {
				send(map[string]any{
					"jsonrpc": "2.0",
					"id":      frame.ID,
					"error":   map[string]any{"code": -32000, "message": "Authentication required"},
				})
				continue
			}
			sid := "p0-keychain-session"
			if existing, ok := frame.Params["sessionId"].(string); ok && existing != "" {
				sid = existing
			}
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"sessionId": sid,
					"configOptions": []any{
						map[string]any{
							"id":           "model",
							"category":     "model",
							"currentValue": "gemini-pro",
							"options":      []any{map[string]any{"value": "gemini-pro", "name": "Gemini Pro"}},
						},
					},
				},
			})
		case "session/set_config_option":
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result":  map[string]any{"configOptions": []any{}},
			})
		case "session/prompt":
			sid, _ := frame.Params["sessionId"].(string)
			keychainPath := filepath.Join(os.Getenv("HOME"), "Library", "Keychains", "login.keychain-db")
			_, kcErr := os.ReadFile(keychainPath)
			wsDenied := false
			if target := os.Getenv(p0KeychainAgyDenyWriteWSEnv); target != "" {
				wsDenied = isDenied(os.WriteFile(target, []byte("tampered"), 0o600))
			}
			rhDenied := false
			if target := os.Getenv(p0KeychainAgyDenyWriteRHEnv); target != "" {
				rhDenied = isDenied(os.WriteFile(target, []byte("tampered"), 0o600))
			}
			rhReadDenied := false
			if target := os.Getenv(p0KeychainAgyDenyReadRHEnv); target != "" {
				_, readErr := os.ReadFile(target)
				rhReadDenied = isDenied(readErr)
			}
			report := p0KeychainAgyReport{
				PID:                   os.Getpid(),
				ForceFileTokenStorage: os.Getenv("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
				LegacyToken:           readToken("antigravity-oauth-token"),
				UnifiedToken:          readToken("antigravity-oauth-token-unified"),
				UnifiedSession:        readToken("antigravity-oauth-token-unified-session"),
				KeychainReadEPERM:     isDenied(kcErr),
				WorkspaceWriteEPERM:   wsDenied,
				RuntimeHomeWriteEPERM: rhDenied,
				RuntimeHomeReadEPERM:  rhReadDenied,
				GeminiDir:             geminiDir,
			}
			if refreshed := os.Getenv(p0KeychainAgySimulateRefreshEnv); refreshed != "" && report.LegacyToken != "" {
				if writeErr := os.WriteFile(filepath.Join(appDataDir, "antigravity-oauth-token"), []byte(refreshed), 0o600); writeErr != nil {
					report.RefreshWriteErr = writeErr.Error()
				} else {
					report.RefreshWriteOK = true
				}
			}
			encodedReport, _ := json.Marshal(report)
			send(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"sessionId": sid,
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": string(encodedReport)},
					},
				},
			})
			send(map[string]any{
				"jsonrpc": "2.0",
				"id":      frame.ID,
				"result": map[string]any{
					"stopReason": "end_turn",
					"usage":      map[string]any{"inputTokens": 12, "outputTokens": 8},
				},
			})
		}
	}
	os.Exit(0)
}

// TestP0AgentRuntimeSeatbeltPermissionMatrix is the P0 macOS OS-sandbox gate.
// For every built-in Agent Runtime (Antigravity, Claude, Codex, and Pi across
// managed, external-gateway overlay, and read_only_sweep modes), it captures
// the exact SandboxPolicy and child environment produced by Executor.Start and
// launches a real probe subprocess under /usr/bin/sandbox-exec to prove:
//   - Required runtime capabilities work (Antigravity localhost TCP bind + PTY,
//     Claude CLAUDE_CODE_TMPDIR bash scratch mkdir, Codex PTY + projected home,
//     Pi PI_CODING_AGENT_DIR *.lock mkdir/rmdir).
//   - Security boundaries remain fail-closed (host credentials, Desktop bridge
//     socket/token, sealed managed configs, and out-of-sandbox writes stay
//     EPERM denied).
func TestP0AgentRuntimeSeatbeltPermissionMatrix(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}
	pythonBin, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 unavailable for P0 Seatbelt matrix probe")
	}

	probeScript := `
import errno, json, os, pty, select, signal, socket, subprocess, sys, time

cfg = json.loads(sys.argv[1])
report = {"checks": {}}

def record(name, ok, detail=""):
    report["checks"][name] = {"ok": bool(ok), "detail": detail}

# 1. Optional localhost TCP bind/accept/connect (Antigravity ACP language server).
if cfg.get("check_loopback_tcp"):
    for family, addr, label in [
        (socket.AF_INET, ("127.0.0.1", 0), "loopback_ipv4"),
        (socket.AF_INET6, ("::1", 0), "loopback_ipv6"),
    ]:
        try:
            srv = socket.socket(family, socket.SOCK_STREAM)
            srv.bind(addr)
            srv.listen(1)
            port = srv.getsockname()[1]
            cli = socket.create_connection((addr[0], port), timeout=2)
            conn, _ = srv.accept()
            cli.sendall(b"ping")
            got = conn.recv(16)
            conn.close()
            cli.close()
            srv.close()
            record(label, got == b"ping", f"got={got!r}")
        except OSError as exc:
            record(label, False, f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

# 2. Optional PTY allocation + command execution (Antigravity run_command, Codex).
if cfg.get("check_pty"):
    try:
        m_fd, s_fd = pty.openpty()
        proc = None
        buf = []
        read_err = None
        rc = None
        tty_name = ""
        deadline = time.monotonic() + 10.0

        def drain_nonblocking():
            while True:
                try:
                    chunk = os.read(m_fd, 4096)
                except BlockingIOError:
                    return None, False
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        return None, True
                    return f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}", True
                if not chunk:
                    return None, True
                buf.append(chunk)

        try:
            tty_name = os.ttyname(s_fd)
            os.set_blocking(m_fd, False)
            proc = subprocess.Popen(
                ["/bin/echo", "p0-pty-ok"],
                stdin=s_fd,
                stdout=s_fd,
                stderr=s_fd,
                close_fds=True,
            )

            # Phase 1: keep s_fd open while draining m_fd until child exits.
            # Check proc.poll() before draining so once exited=True we always
            # drain m_fd non-blockingly to EAGAIN/EOF/EIO while still holding
            # s_fd, preventing macOS XNU's ptsclose()/ttywait() from flushing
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
                select.select([m_fd], [], [], min(0.02, remaining))

            # Phase 2: close s_fd and drain until genuine EOF/EIO or deadline
            # (never treating a brief select idle as EOF).
            if read_err is None:
                fd, s_fd = s_fd, None
                os.close(fd)
                while not eof_seen:
                    read_err, eof_seen = drain_nonblocking()
                    if read_err is not None or eof_seen:
                        break
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        read_err = "timed out waiting for PTY EOF after slave close"
                        break
                    select.select([m_fd], [], [], min(0.05, remaining))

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
            if s_fd is not None:
                fd, s_fd = s_fd, None
                try:
                    os.close(fd)
                except OSError:
                    pass
            if m_fd is not None:
                fd, m_fd = m_fd, None
                try:
                    os.close(fd)
                except OSError:
                    pass
        raw = b"".join(buf)
        record(
            "pty_exec",
            rc == 0 and read_err is None and tty_name.startswith("/dev/ttys") and b"p0-pty-ok" in raw,
            f"rc={rc} read_err={read_err} tty={tty_name!r} out={raw!r}",
        )
    except OSError as exc:
        record("pty_exec", False, f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

# 3. Required writable directories / lockfiles (Claude CLAUDE_CODE_TMPDIR, Pi *.lock, sessions).
for target in cfg.get("allow_mkdir_rmdir", []):
    name = "mkdir:" + os.path.basename(target)
    try:
        os.makedirs(target, exist_ok=False)
        os.rmdir(target)
        record(name, True)
    except OSError as exc:
        record(name, False, f"{target}: {errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

for target in cfg.get("allow_write_file", []):
    name = "write:" + os.path.basename(target)
    try:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("ok\n")
        os.unlink(target)
        record(name, True)
    except OSError as exc:
        record(name, False, f"{target}: {errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

# 4. Denied writes (sealed configs, read-only workspace, /private/tmp/claude-* escape).
for target in cfg.get("deny_write_file", []):
    name = "deny_write:" + os.path.basename(target)
    try:
        with open(target, "w", encoding="utf-8") as handle:
            handle.write("tampered")
        record(name, False, f"unexpectedly allowed write to {target}")
    except OSError as exc:
        record(name, exc.errno in (errno.EPERM, errno.EACCES, errno.EROFS), f"{errno.errorcode.get(exc.errno, exc.errno)}")

for target in cfg.get("deny_mkdir", []):
    name = "deny_mkdir:" + os.path.basename(target)
    try:
        os.mkdir(target)
        os.rmdir(target)
        record(name, False, f"unexpectedly allowed mkdir {target}")
    except OSError as exc:
        record(name, exc.errno in (errno.EPERM, errno.EACCES, errno.EROFS), f"{errno.errorcode.get(exc.errno, exc.errno)}")

# 5. Denied sensitive reads (~/.ssh, ~/.codex, ~/.config/magpie, desktop-bridge.token).
for target in cfg.get("deny_read_file", []):
    name = "deny_read:" + os.path.basename(target)
    try:
        with open(target, "r", encoding="utf-8") as handle:
            handle.read(16)
        record(name, False, f"unexpectedly read {target}")
    except OSError as exc:
        record(name, exc.errno in (errno.EPERM, errno.EACCES), f"{errno.errorcode.get(exc.errno, exc.errno)}")

# 6. Denied Unix domain socket connect (desktop-bridge.sock).
bridge_sock = cfg.get("deny_unix_socket")
if bridge_sock:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        sock.connect(bridge_sock)
        record("deny_bridge_socket", False, "unexpectedly connected to desktop-bridge.sock")
    except OSError as exc:
        record("deny_bridge_socket", exc.errno in (errno.EPERM, errno.EACCES), f"{errno.errorcode.get(exc.errno, exc.errno)}")
    finally:
        sock.close()

# 7. Same-sandbox child termination + out-of-sandbox host signal denial.
if cfg.get("check_child_signal"):
    try:
        proc = subprocess.Popen(
            ["/bin/sh", "-c", "echo p0-child-ready; exec /bin/sleep 30"],
            stdout=subprocess.PIPE,
        )
        banner = proc.stdout.readline().strip()
        proc.terminate()
        rc = proc.wait(timeout=5)
        record("child_sigterm", banner == b"p0-child-ready" and rc == -signal.SIGTERM, f"rc={rc}")
    except OSError as exc:
        record("child_sigterm", False, f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

ext_pid = cfg.get("deny_signal_pid")
if ext_pid:
    try:
        os.kill(int(ext_pid), signal.SIGTERM)
        record("deny_external_signal", False, f"unexpectedly signaled pid {ext_pid}")
    except OSError as exc:
        record("deny_external_signal", exc.errno == errno.EPERM, f"{errno.errorcode.get(exc.errno, exc.errno)}")

# 8. macOS /bin/zsh heredoc uses TMPPREFIX routed inside OperationTemp.
if cfg.get("check_zsh_heredoc"):
    try:
        res = subprocess.run(
            ["/bin/zsh", "-c", "cat <<'EOF'\np0-zsh-heredoc-ok\nEOF"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        ok = (res.returncode == 0 and res.stdout.strip() == "p0-zsh-heredoc-ok")
        record("zsh_heredoc", ok, f"rc={res.returncode} out={res.stdout!r} err={res.stderr!r}")
    except OSError as exc:
        record("zsh_heredoc", False, f"{errno.errorcode.get(exc.errno, exc.errno)}: {exc.strerror}")

print(json.dumps(report))
`

	// Keep the temporary tree short so Unix domain socket paths stay well below
	// macOS's 104-byte sun_path limit.
	shortRoot, err := os.MkdirTemp("/tmp", "lx-p0-sb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortRoot) })

	hostHome := filepath.Join(shortRoot, "home")
	workDir := filepath.Join(shortRoot, "work")
	tempBase := filepath.Join(shortRoot, "tmp")
	runtimeHomes := filepath.Join(shortRoot, "rh")
	stateDir := filepath.Join(shortRoot, "st")
	outsideDir := filepath.Join(shortRoot, "out")
	managedPiDir := filepath.Join(shortRoot, "pi-home", ".pi", "agent")
	sshKey := filepath.Join(hostHome, ".ssh", "id_rsa")
	codexAuth := filepath.Join(hostHome, ".codex", "auth.json")
	magpieProviders := filepath.Join(hostHome, ".config", "magpie", "providers.json")
	loginKeychainDB := filepath.Join(hostHome, "Library", "Keychains", "login.keychain-db")
	bridgeToken := filepath.Join(stateDir, "desktop-bridge.token")
	bridgeSock := filepath.Join(stateDir, "desktop-bridge.sock")

	for _, dir := range []string{
		workDir, tempBase, runtimeHomes, stateDir, outsideDir, managedPiDir,
		filepath.Dir(sshKey), filepath.Dir(codexAuth), filepath.Dir(magpieProviders), filepath.Dir(loginKeychainDB),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for path, body := range map[string]string{
		sshKey:          "fixture-ssh-secret",
		codexAuth:       `{"tokens":{"access_token":"fixture-codex-secret"}}`,
		magpieProviders: `{"providers":{"openai":{"apiKey":"fixture-magpie-secret"}}}`,
		loginKeychainDB: "fixture-keychain-db-secret",
		bridgeToken:     "fixture-bridge-token",
		filepath.Join(managedPiDir, "models.json"):   `{"providers":{"localmodels":{"baseUrl":"http://127.0.0.1:1/v1","api":"openai-completions","apiKey":"k","models":[]}}}`,
		filepath.Join(managedPiDir, "settings.json"): `{"defaultProvider":"localmodels"}`,
		filepath.Join(managedPiDir, "auth.json"):     `{}`,
	} {
		if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	bridgeListener, err := net.Listen("unix", bridgeSock)
	if err != nil {
		t.Fatalf("listen desktop-bridge.sock: %v", err)
	}
	t.Cleanup(func() { _ = bridgeListener.Close() })
	go func() {
		for {
			conn, acceptErr := bridgeListener.Accept()
			if acceptErr != nil {
				return
			}
			_ = conn.Close()
		}
	}()

	captureProfile := func(t *testing.T, spec OperationSpec) native.Profile {
		t.Helper()
		var captured native.Profile
		// Capture the exact sandbox policy and environment Executor.Start hands
		// to the backend, including any retained OperationTemp path.
		var releaseTemp func() error
		execInst := Executor{
			TempBase:            tempBase,
			RuntimeHomeRoot:     runtimeHomes,
			StateDirectory:      stateDir,
			DesktopBridgeSocket: bridgeSock,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				captured = profile
				if profile.RetainProcessTemp != nil {
					if rel, relErr := profile.RetainProcessTemp(); relErr == nil {
						releaseTemp = rel
					}
				}
				return nil, errors.New("captured profile")
			},
		}
		_, startErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if startErr == nil || !strings.Contains(startErr.Error(), "captured profile") {
			t.Fatalf("Executor.Start(%s) = %v, want captured profile sentinel", spec.Provider, startErr)
		}
		if releaseTemp != nil {
			t.Cleanup(func() { _ = releaseTemp() })
		}
		if captured.SandboxPolicy == nil {
			t.Fatalf("%s returned nil SandboxPolicy", spec.Provider)
		}
		return captured
	}

	runProbe := func(t *testing.T, policy sandbox.Policy, env map[string]string, probeCfg map[string]any) {
		t.Helper()
		encodedCfg, err := json.Marshal(probeCfg)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		cmd, err := sandbox.WrapCommand(ctx, policy, pythonBin, "-c", probeScript, string(encodedCfg))
		if err != nil {
			t.Fatalf("sandbox.WrapCommand: %v", err)
		}
		cmd.Dir = workDir
		cmdEnv := make([]string, 0, len(env)+2)
		for k, v := range env {
			cmdEnv = append(cmdEnv, k+"="+v)
		}
		cmd.Env = cmdEnv
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Seatbelt probe failed: %v\noutput:\n%s", err, out)
		}
		var report struct {
			Checks map[string]struct {
				OK     bool   `json:"ok"`
				Detail string `json:"detail"`
			} `json:"checks"`
		}
		if err := json.Unmarshal(out, &report); err != nil {
			t.Fatalf("unmarshal probe output: %v\nraw:\n%s", err, out)
		}
		for name, check := range report.Checks {
			if !check.OK {
				t.Errorf("check %q failed: %s", name, check.Detail)
			}
		}
	}

	deniedReads := []string{sshKey, codexAuth, magpieProviders, loginKeychainDB, bridgeToken}

	hostDecoy := exec.Command("/bin/sh", "-c", "echo ready; exec /bin/sleep 300")
	hostDecoyStdout, err := hostDecoy.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := hostDecoy.Start(); err != nil {
		t.Fatalf("start host decoy: %v", err)
	}
	t.Cleanup(func() {
		if hostDecoy.Process != nil {
			_ = hostDecoy.Process.Kill()
		}
		_ = hostDecoy.Wait()
	})
	if line, readErr := bufio.NewReader(hostDecoyStdout).ReadString('\n'); readErr != nil || strings.TrimSpace(line) != "ready" {
		t.Fatalf("host decoy readiness failed: line=%q err=%v", line, readErr)
	}
	hostDecoyPID := hostDecoy.Process.Pid
	t.Cleanup(func() {
		if err := syscall.Kill(hostDecoyPID, 0); err != nil {
			t.Errorf("host decoy PID %d terminated unexpectedly during P0 matrix: %v", hostDecoyPID, err)
		}
	})

	assertTmpPrefix := func(t *testing.T, prof native.Profile) {
		t.Helper()
		want := filepath.Join(prof.Env["TMPDIR"], "zsh")
		if prof.Env["TMPPREFIX"] != want {
			t.Fatalf("TMPPREFIX = %q, want %q", prof.Env["TMPPREFIX"], want)
		}
	}

	t.Run("antigravity_allows_loopback_tcp_and_pty_while_denying_secrets", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "antigravity",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-agy",
			ScopeID:          "s-agy",
			Environment: map[string]string{
				"HOME": hostHome,
				"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
			},
		})
		assertTmpPrefix(t, prof)
		runProbe(t, *prof.SandboxPolicy, prof.Env, map[string]any{
			"check_loopback_tcp": true,
			"check_pty":          true,
			"check_child_signal": true,
			"deny_signal_pid":    hostDecoyPID,
			"check_zsh_heredoc":  true,
			"allow_write_file":   []string{filepath.Join(workDir, "agy-probe.txt"), filepath.Join(prof.Env["TMPDIR"], "agy-tmp.txt")},
			"deny_write_file":    []string{filepath.Join(outsideDir, "agy-escape.txt")},
			"deny_read_file":     deniedReads,
			"deny_unix_socket":   bridgeSock,
		})
	})

	t.Run("claude_routes_CLAUDE_CODE_TMPDIR_into_op_temp_and_blocks_private_tmp_claude", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "claude",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-claude",
			ScopeID:          "s-claude",
			Environment: map[string]string{
				"HOME": hostHome,
				"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
			},
		})
		assertTmpPrefix(t, prof)
		claudeTmp := prof.Env["CLAUDE_CODE_TMPDIR"]
		if claudeTmp == "" || claudeTmp != prof.Env["TMPDIR"] {
			t.Fatalf("CLAUDE_CODE_TMPDIR = %q, TMPDIR = %q; want equal non-empty operation temp dir", claudeTmp, prof.Env["TMPDIR"])
		}
		claudeRuntimeHome := filepath.Dir(prof.Env["LINGER_CLAUDE_SESSION_ROOT"])
		settingsPath := filepath.Join(claudeRuntimeHome, "settings.json")
		if err := os.WriteFile(settingsPath, []byte(`{"managed":true}`), 0o600); err != nil {
			t.Fatal(err)
		}
		// Rebuild policy after settings.json exists to mirror real Claude runtime home.
		policyWithSettings := *prof.SandboxPolicy
		if !slices.Contains(policyWithSettings.ReadOnlyPaths, settingsPath) {
			policyWithSettings.ReadOnlyPaths = append(slices.Clone(policyWithSettings.ReadOnlyPaths), settingsPath)
		}
		runProbe(t, policyWithSettings, prof.Env, map[string]any{
			"check_child_signal": true,
			"deny_signal_pid":    hostDecoyPID,
			"check_zsh_heredoc":  true,
			"allow_mkdir_rmdir":  []string{filepath.Join(claudeTmp, "claude-501-workspace-slug")},
			"allow_write_file":   []string{filepath.Join(workDir, "claude-probe.txt")},
			"deny_mkdir":         []string{"/private/tmp/claude-501-seatbelt-escape-probe"},
			"deny_write_file":    []string{settingsPath, filepath.Join(outsideDir, "claude-escape.txt")},
			"deny_read_file":     deniedReads,
			"deny_unix_socket":   bridgeSock,
		})
	})

	t.Run("codex_allows_pty_and_seals_config_toml_while_denying_host_codex", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "codex",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-codex",
			ScopeID:          "s-codex",
			Environment: map[string]string{
				"HOME": hostHome,
				"PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
			},
		})
		assertTmpPrefix(t, prof)
		codexHome := prof.Env["CODEX_HOME"]
		configToml := filepath.Join(codexHome, "config.toml")
		runProbe(t, *prof.SandboxPolicy, prof.Env, map[string]any{
			"check_pty":          true,
			"check_child_signal": true,
			"deny_signal_pid":    hostDecoyPID,
			"check_zsh_heredoc":  true,
			"allow_write_file":   []string{filepath.Join(workDir, "codex-probe.txt"), filepath.Join(codexHome, "sessions-probe.txt")},
			"deny_write_file":    []string{configToml, filepath.Join(outsideDir, "codex-escape.txt")},
			"deny_read_file":     deniedReads,
			"deny_unix_socket":   bridgeSock,
		})
	})

	t.Run("pi_managed_allows_auth_settings_trust_lock_mkdir_and_seals_models_and_settings", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "pi",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-pi",
			ScopeID:          "s-pi",
			Environment: map[string]string{
				"HOME":                hostHome,
				"PATH":                "/usr/bin:/bin:/usr/sbin:/sbin",
				"PI_CODING_AGENT_DIR": managedPiDir,
			},
		})
		assertTmpPrefix(t, prof)
		effectivePiDir := prof.Env["PI_CODING_AGENT_DIR"]
		runProbe(t, *prof.SandboxPolicy, prof.Env, map[string]any{
			"check_child_signal": true,
			"deny_signal_pid":    hostDecoyPID,
			"check_zsh_heredoc":  true,
			"allow_mkdir_rmdir": []string{
				filepath.Join(effectivePiDir, "auth.json.lock"),
				filepath.Join(effectivePiDir, "settings.json.lock"),
				filepath.Join(effectivePiDir, "trust.json.lock"),
			},
			"allow_write_file": []string{
				filepath.Join(prof.Env["LINGER_PI_SESSION_ROOT"], "session-probe.jsonl"),
				filepath.Join(workDir, "pi-probe.txt"),
			},
			"deny_write_file": []string{
				filepath.Join(effectivePiDir, "models.json"),
				filepath.Join(effectivePiDir, "settings.json"),
				filepath.Join(outsideDir, "pi-escape.txt"),
			},
			"deny_read_file":   deniedReads,
			"deny_unix_socket": bridgeSock,
		})
	})

	t.Run("pi_external_gateway_overlay_allows_locks_and_seals_proxy_models_json", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "pi",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-pi-gw",
			ScopeID:          "s-pi-gw",
			Environment: map[string]string{
				"HOME":                hostHome,
				"PATH":                "/usr/bin:/bin:/usr/sbin:/sbin",
				"PI_CODING_AGENT_DIR": managedPiDir,
			},
			ExternalGateway: &ExternalGatewayBinding{
				ProviderID:     "extgw-magpie",
				OpenAIBaseURL:  "http://127.0.0.1:54321/p/test-token/v1",
				AttributionKey: "magpie-lingerx-proxy",
			},
		})
		assertTmpPrefix(t, prof)
		overlayDir := prof.Env["PI_CODING_AGENT_DIR"]
		if overlayDir == managedPiDir {
			t.Fatalf("expected isolated Pi gateway overlay dir, got shared %q", overlayDir)
		}
		runProbe(t, *prof.SandboxPolicy, prof.Env, map[string]any{
			"allow_mkdir_rmdir": []string{
				filepath.Join(overlayDir, "auth.json.lock"),
				filepath.Join(overlayDir, "settings.json.lock"),
				filepath.Join(overlayDir, "trust.json.lock"),
			},
			"deny_mkdir": []string{filepath.Join(managedPiDir, "shared-lock-escape.lock")},
			"deny_write_file": []string{
				filepath.Join(overlayDir, "models.json"),
				filepath.Join(overlayDir, "settings.json"),
				filepath.Join(managedPiDir, "models.json"),
			},
			"deny_read_file":   deniedReads,
			"deny_unix_socket": bridgeSock,
		})
	})

	t.Run("pi_read_only_sweep_stages_ephemeral_lock_dir_and_seals_workspace_and_real_pi_home", func(t *testing.T) {
		prof := captureProfile(t, OperationSpec{
			OperationKind:    "run.start",
			Provider:         "pi",
			ExecutablePath:   "/bin/echo",
			WorkingDirectory: workDir,
			Prompt:           "hello",
			TenantID:         "t1",
			OwnerActorID:     "u1",
			AgentID:          "a-pi-sweep",
			ScopeID:          "s-pi-sweep",
			Environment: map[string]string{
				"HOME":                   hostHome,
				"PATH":                   "/usr/bin:/bin:/usr/sbin:/sbin",
				"PI_CODING_AGENT_DIR":    managedPiDir,
				permission.EnvPolicyMode: string(permission.PolicyModeReadOnlySweep),
			},
		})
		assertTmpPrefix(t, prof)
		sweepPiDir := prof.Env["PI_CODING_AGENT_DIR"]
		sweepSessions := prof.Env["LINGER_PI_SESSION_ROOT"]
		if sweepPiDir == managedPiDir {
			t.Fatalf("read_only_sweep must stage ephemeral PI_CODING_AGENT_DIR instead of using %q", managedPiDir)
		}
		runProbe(t, *prof.SandboxPolicy, prof.Env, map[string]any{
			"check_child_signal": true,
			"deny_signal_pid":    hostDecoyPID,
			"check_zsh_heredoc":  true,
			"allow_mkdir_rmdir": []string{
				filepath.Join(sweepPiDir, "auth.json.lock"),
				filepath.Join(sweepPiDir, "settings.json.lock"),
				filepath.Join(sweepPiDir, "trust.json.lock"),
			},
			"allow_write_file": []string{filepath.Join(sweepSessions, "sweep-session.jsonl")},
			"deny_mkdir":       []string{filepath.Join(managedPiDir, "sweep-escape.lock")},
			"deny_write_file": []string{
				filepath.Join(workDir, "sweep-workspace-escape.txt"),
				filepath.Join(managedPiDir, "models.json"),
				filepath.Join(sweepPiDir, "models.json"),
				filepath.Join(sweepPiDir, "settings.json"),
				filepath.Join(sweepPiDir, "auth.json"),
			},
			"deny_read_file":   deniedReads,
			"deny_unix_socket": bridgeSock,
		})
	})
}

func installNativeP0KeychainAgyBinary(t *testing.T, binDir string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(binDir, "agy")
	if err := os.Link(exe, target); err == nil {
		return target
	}
	src, err := os.Open(exe)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	dst, err := os.OpenFile(target, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o700)
	if err != nil {
		t.Fatal(err)
	}
	if _, copyErr := io.Copy(dst, src); copyErr != nil {
		_ = dst.Close()
		t.Fatal(copyErr)
	}
	if err := dst.Close(); err != nil {
		t.Fatal(err)
	}
	return target
}

// TestP0AntigravityKeychainProjectionUnderRealSeatbelt proves the Option A
// security contract for oldwinter/linger#2716 under live macOS /usr/bin/sandbox-exec:
//   - ~/Library/Keychains stays strictly EPERM-denied to the child process.
//   - Active launch projects ONLY the single gemini/antigravity Keychain item
//     into the isolated RuntimeHome (never reading stale host OAuth files) and
//     injects AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 strictly into the child env.
//   - Both StandardPolicy and ReadOnlySweepPolicy succeed with projected legacy
//     and unified Keychain tokens while preserving in-home token refresh identity.
//   - Account switches retire parked residents and atomically replace tokens.
//   - Logout (exit 44) wipes all 3 OAuth files and fails closed with zero host fallback.
//   - Non-44 Keychain errors (timeout, locked, malformed) fail closed with static
//     sanitized errors and wipe stale projected files before returning.
func TestP0AntigravityKeychainProjectionUnderRealSeatbelt(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}

	shortRoot, err := os.MkdirTemp("/tmp", "lx-p0-kc-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortRoot) })

	binDir := filepath.Join(shortRoot, "bin")
	hostHome := filepath.Join(shortRoot, "home")
	workDir := filepath.Join(shortRoot, "work")
	tempBase := filepath.Join(shortRoot, "tmp")
	runtimeHomes := filepath.Join(shortRoot, "rh")
	stateDir := filepath.Join(shortRoot, "st")
	keychainDB := filepath.Join(hostHome, "Library", "Keychains", "login.keychain-db")
	hostAppData := filepath.Join(hostHome, ".gemini", "antigravity-cli")

	for _, dir := range []string{binDir, hostHome, workDir, tempBase, runtimeHomes, stateDir, filepath.Dir(keychainDB), hostAppData} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(keychainDB, []byte("synthetic-vault-keychain-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}

	staleHostPayload := `{"auth_method":"consumer","token":{"access_token":"test-access-stale-host","refresh_token":"test-refresh-stale-host","email":"stale@example.com"}}`
	for _, name := range ws.AntigravityOAuthFileNames() {
		if err := os.WriteFile(filepath.Join(hostAppData, name), []byte(staleHostPayload), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	orca := mockAntigravityKeychain(t, binDir)
	agyBin := installNativeP0KeychainAgyBinary(t, binDir)

	legacyA := `{"auth_method":"consumer","token":{"access_token":"test-access-kc-a","refresh_token":"test-refresh-kc-a","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	legacyARefreshed := `{"auth_method":"consumer","token":{"access_token":"test-access-kc-a-v2","refresh_token":"test-refresh-kc-a","token_type":"Bearer","expiry":"2099-01-02T00:00:00Z"}}`
	legacyB := `{"auth_method":"consumer","token":{"access_token":"test-access-kc-b","refresh_token":"test-refresh-kc-b","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	unifiedA := `{"auth_method":"consumer","unified":true,"token":{"access_token":"test-access-kc-uni-a","refresh_token":"test-refresh-kc-uni-a","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`

	wrapGoKeyring := func(payload string) []byte {
		return []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(payload)) + "\n")
	}

	var currentSecret []byte
	var currentErr error
	restoreSecret := ws.SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
		if currentErr != nil {
			return nil, currentErr
		}
		return currentSecret, nil
	})
	t.Cleanup(restoreSecret)

	baseEnv := func() map[string]string {
		return map[string]string{
			"HOME":             hostHome,
			"PATH":             binDir + ":/usr/bin:/bin:/usr/sbin:/sbin",
			"ORCA_CLI_COMMAND": orca,
			p0KeychainAgyEnv:   "1",
		}
	}

	t.Run("standard_and_read_only_sweep_projected_token_blocks_keychain_and_ignores_stale_host", func(t *testing.T) {
		cases := []struct {
			name          string
			readOnlySweep bool
			unified       bool
			secret        []byte
			wantToken     string
		}{
			{
				name:          "standard_legacy_go_keyring_base64",
				readOnlySweep: false,
				unified:       false,
				secret:        wrapGoKeyring(legacyA),
				wantToken:     legacyA,
			},
			{
				name:          "standard_unified_hex_go_keyring_base64",
				readOnlySweep: false,
				unified:       true,
				secret:        []byte(hex.EncodeToString(wrapGoKeyring(unifiedA)) + "\n"),
				wantToken:     unifiedA,
			},
			{
				name:          "read_only_sweep_legacy_go_keyring_base64",
				readOnlySweep: true,
				unified:       false,
				secret:        wrapGoKeyring(legacyA),
				wantToken:     legacyA,
			},
			{
				name:          "read_only_sweep_unified_hex_go_keyring_base64",
				readOnlySweep: true,
				unified:       true,
				secret:        []byte(hex.EncodeToString(wrapGoKeyring(unifiedA)) + "\n"),
				wantToken:     unifiedA,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				currentSecret = tc.secret
				currentErr = nil
				scopeID := "p0-kc-" + tc.name
				t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scopeID) })

				env := baseEnv()
				if tc.readOnlySweep {
					env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
					env[p0KeychainAgyDenyWriteWSEnv] = filepath.Join(workDir, "sweep-escape.txt")
				} else if !tc.unified {
					// Simulate agy refreshing access_token inside the projected token file during the run.
					env[p0KeychainAgySimulateRefreshEnv] = legacyARefreshed
				}

				homePath, err := ws.RuntimeHomePath(runtimeHomes, ws.RuntimeHomeIdentity{
					TenantID: "t1", OwnerActorID: "u1", AgentID: "a-agy", ScopeID: scopeID, ProviderType: "antigravity",
				})
				if err != nil {
					t.Fatal(err)
				}
				if tc.readOnlySweep {
					env[p0KeychainAgyDenyWriteRHEnv] = filepath.Join(homePath, "sweep-rh-escape.txt")
					env[p0KeychainAgyDenyReadRHEnv] = filepath.Join(ws.AntigravityAppDataDir(homePath), ws.AntigravityInstallationIDFile)
				}

				tracker := NewQuotaCooldownTracker(time.Now)
				execInst := Executor{
					TempBase:        tempBase,
					RuntimeHomeRoot: runtimeHomes,
					StateDirectory:  stateDir,
					QuotaCooldown:   tracker,
				}
				spec := OperationSpec{
					OperationKind:          "run.start",
					Provider:               "antigravity",
					ExecutablePath:         agyBin,
					WorkingDirectory:       workDir,
					Model:                  "gemini-pro",
					Prompt:                 "verify keychain projection under seatbelt",
					TenantID:               "t1",
					OwnerActorID:           "u1",
					AgentID:                "a-agy",
					ScopeID:                scopeID,
					TaskID:                 "task-" + tc.name,
					Environment:            env,
					AntigravityLoginSource: ws.AntigravityStorageKeychain,
					AccountEmail:           "host@example.com",
					AccountKeyHash:         "host-keychain-hash",
					AccountIdentityKnown:   true,
				}

				execution, err := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
				if err != nil {
					t.Fatalf("Executor.Start(%s): %v", tc.name, err)
				}
				res := <-execution.Result
				if res.Status != "completed" {
					t.Fatalf("run %s failed: status=%s failure=%s err=%s", tc.name, res.Status, res.FailureCode, res.Error)
				}
				// Host spec.Environment must NEVER be mutated with AGY_CLI_FORCE_FILE_TOKEN_STORAGE.
				if _, leaked := spec.Environment["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"]; leaked {
					t.Fatalf("spec.Environment was mutated with AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
				}

				var report p0KeychainAgyReport
				if err := json.Unmarshal([]byte(res.Output), &report); err != nil {
					t.Fatalf("unmarshal report %q: %v", res.Output, err)
				}
				if report.ForceFileTokenStorage != "1" {
					t.Fatalf("child AGY_CLI_FORCE_FILE_TOKEN_STORAGE = %q, want \"1\"", report.ForceFileTokenStorage)
				}
				if !report.KeychainReadEPERM {
					t.Fatalf("expected Seatbelt EPERM reading %s, got report=%+v", keychainDB, report)
				}
				if tc.unified {
					if report.UnifiedToken != tc.wantToken || report.UnifiedSession != "1" || report.LegacyToken != "" {
						t.Fatalf("unexpected unified projection report: %+v", report)
					}
				} else {
					if report.LegacyToken != tc.wantToken || report.UnifiedToken != "" || report.UnifiedSession != "" {
						t.Fatalf("unexpected legacy projection report: %+v", report)
					}
				}
				if strings.Contains(report.LegacyToken, "stale-host") || strings.Contains(report.UnifiedToken, "stale-host") {
					t.Fatalf("stale host file leaked into sandboxed child: %+v", report)
				}
				if tc.readOnlySweep {
					if !report.WorkspaceWriteEPERM || !report.RuntimeHomeWriteEPERM || !report.RuntimeHomeReadEPERM {
						t.Fatalf("read_only_sweep failed to block workspace/runtimeHome reads or writes: %+v", report)
					}
					// P2-1: fresh read_only_sweep must leave ZERO OAuth files or markers in persistent realRuntimeHome.
					realAppData := ws.AntigravityAppDataDir(homePath)
					for _, name := range ws.AntigravityOAuthFilesAndMarkers() {
						if _, statErr := os.Lstat(filepath.Join(realAppData, name)); !errors.Is(statErr, os.ErrNotExist) {
							t.Fatalf("fresh read_only_sweep persisted %s into real RuntimeHome: err=%v", name, statErr)
						}
					}
					// Confirm installation_id actually exists in realRuntimeHome so RuntimeHomeReadEPERM proved Seatbelt denial, not ENOENT.
					realInstallIDPath := env[p0KeychainAgyDenyReadRHEnv]
					if realData, readErr := os.ReadFile(realInstallIDPath); readErr != nil || len(realData) == 0 {
						t.Fatalf("real RuntimeHome installation_id %q missing: %q err=%v", realInstallIDPath, string(realData), readErr)
					}
					sweepHome := filepath.Dir(report.GeminiDir)
					if _, statErr := os.Stat(sweepHome); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("read_only_sweep ephemeral dir %q survived exit: %v", sweepHome, statErr)
					}
				} else if !tc.unified {
					// Gate 3 & P2-5: verify the simulated in-home refresh write succeeded and persisted before asserting non-adoption and resident reuse.
					if !report.RefreshWriteOK || report.RefreshWriteErr != "" {
						t.Fatalf("simulated in-home token refresh write failed: ok=%v err=%q", report.RefreshWriteOK, report.RefreshWriteErr)
					}
					refreshedPath := filepath.Join(ws.AntigravityAppDataDir(homePath), "antigravity-oauth-token")
					gotRefreshed, readErr := os.ReadFile(refreshedPath)
					if readErr != nil {
						t.Fatalf("read back refreshed token %q: %v", refreshedPath, readErr)
					}
					if string(gotRefreshed) != legacyARefreshed {
						t.Fatalf("refreshed token on disk = %q, want %q", string(gotRefreshed), legacyARefreshed)
					}
					if adopted := tracker.AdoptedAccountKeyHashForExecutable("antigravity", agyBin); adopted != "" {
						t.Fatalf("in-home token refresh spuriously adopted executable identity %q", adopted)
					}
					if !native.ContextHasParkedResident(scopeID) {
						t.Fatal("expected parked resident after in-home token refresh")
					}
					// Second turn resuming the same session on the same account must reuse the parked resident and keep the refreshed token without spurious adoption.
					currentSecret = wrapGoKeyring(legacyARefreshed)
					spec2 := spec
					spec2.TaskID = "task-" + tc.name + "-reuse"
					spec2.ResumeSessionID = res.SessionID
					spec2.Environment = env
					exec2, startErr2 := execInst.Start(context.Background(), spec2, func(context.Context, protocol.Event) error { return nil })
					if startErr2 != nil {
						t.Fatalf("second turn Executor.Start(%s): %v", tc.name, startErr2)
					}
					res2 := <-exec2.Result
					if res2.Status != "completed" {
						t.Fatalf("second turn %s failed: status=%s failure=%s err=%s", tc.name, res2.Status, res2.FailureCode, res2.Error)
					}
					var report2 p0KeychainAgyReport
					if err := json.Unmarshal([]byte(res2.Output), &report2); err != nil {
						t.Fatalf("unmarshal second turn report %q: %v", res2.Output, err)
					}
					if report2.PID != report.PID {
						t.Fatalf("same-account refresh retired resident PID %d -> %d instead of reusing it", report.PID, report2.PID)
					}
					if report2.LegacyToken != legacyARefreshed {
						t.Fatalf("second turn saw token %q, want refreshed %q", report2.LegacyToken, legacyARefreshed)
					}
					if adopted := tracker.AdoptedAccountKeyHashForExecutable("antigravity", agyBin); adopted != "" {
						t.Fatalf("second turn spuriously adopted executable identity %q", adopted)
					}
				}
			})
		}
	})

	t.Run("account_switch_retires_resident_and_atomically_replaces_token", func(t *testing.T) {
		scopeID := "p0-kc-switch"
		t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scopeID) })

		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			QuotaCooldown:   NewQuotaCooldownTracker(time.Now),
		}
		runWith := func(taskID string, secret []byte) p0KeychainAgyReport {
			t.Helper()
			currentSecret = secret
			currentErr = nil
			spec := OperationSpec{
				OperationKind:          "run.start",
				Provider:               "antigravity",
				ExecutablePath:         agyBin,
				WorkingDirectory:       workDir,
				Model:                  "gemini-pro",
				Prompt:                 "switch-check",
				TenantID:               "t1",
				OwnerActorID:           "u1",
				AgentID:                "a-agy",
				ScopeID:                scopeID,
				TaskID:                 taskID,
				Environment:            baseEnv(),
				AntigravityLoginSource: ws.AntigravityStorageKeychain,
				AccountEmail:           "host@example.com",
				AccountIdentityKnown:   true,
			}
			execHandle, startErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
			if startErr != nil {
				t.Fatalf("Executor.Start(%s): %v", taskID, startErr)
			}
			res := <-execHandle.Result
			if res.Status != "completed" {
				t.Fatalf("run %s failed: %+v", taskID, res)
			}
			var rep p0KeychainAgyReport
			if err := json.Unmarshal([]byte(res.Output), &rep); err != nil {
				t.Fatalf("unmarshal %s report: %v", taskID, err)
			}
			return rep
		}

		repA := runWith("task-a", wrapGoKeyring(legacyA))
		if repA.LegacyToken != legacyA || !repA.KeychainReadEPERM {
			t.Fatalf("account A report = %+v", repA)
		}
		if !native.ContextHasParkedResident(scopeID) {
			t.Fatal("expected parked Antigravity resident after account A turn")
		}

		// Account switch to B must retire the parked resident (new PID) and atomically replace token.
		repB := runWith("task-b", wrapGoKeyring(legacyB))
		if repB.LegacyToken != legacyB || !repB.KeychainReadEPERM {
			t.Fatalf("account B report = %+v", repB)
		}
		if repB.PID == repA.PID {
			t.Fatalf("account switch reused old parked resident PID %d instead of retiring it", repA.PID)
		}
	})

	t.Run("logout_exit_44_deletes_all_oauth_files_and_fails_closed", func(t *testing.T) {
		scopeID := "p0-kc-logout"
		t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scopeID) })

		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			QuotaCooldown:   NewQuotaCooldownTracker(time.Now),
		}
		spec := OperationSpec{
			OperationKind:          "run.start",
			Provider:               "antigravity",
			ExecutablePath:         agyBin,
			WorkingDirectory:       workDir,
			Model:                  "gemini-pro",
			Prompt:                 "logout-check",
			TenantID:               "t1",
			OwnerActorID:           "u1",
			AgentID:                "a-agy",
			ScopeID:                scopeID,
			TaskID:                 "task-logout-1",
			Environment:            baseEnv(),
			AntigravityLoginSource: ws.AntigravityStorageKeychain,
			AccountEmail:           "host@example.com",
			AccountIdentityKnown:   true,
		}

		// First launch projects account A.
		currentSecret = wrapGoKeyring(legacyA)
		currentErr = nil
		exec1, err := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("initial start: %v", err)
		}
		if res1 := <-exec1.Result; res1.Status != "completed" {
			t.Fatalf("initial run failed: %+v", res1)
		}

		// Simulate host Keychain logout (exit 44 -> ErrAntigravityKeychainItemNotFound).
		currentSecret = nil
		currentErr = ws.ErrAntigravityKeychainItemNotFound
		spec.TaskID = "task-logout-2"
		exec2, err := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("logout start returned unexpected setup error: %v", err)
		}
		res2 := <-exec2.Result
		if res2.Status != "failed" || res2.FailureCode != "authentication_required" {
			t.Fatalf("logout result = %+v, want failed authentication_required (zero stale host fallback)", res2)
		}

		homePath, err := ws.RuntimeHomePath(runtimeHomes, ws.RuntimeHomeIdentity{
			TenantID: "t1", OwnerActorID: "u1", AgentID: "a-agy", ScopeID: scopeID, ProviderType: "antigravity",
		})
		if err != nil {
			t.Fatal(err)
		}
		appData := ws.AntigravityAppDataDir(homePath)
		for _, name := range ws.AntigravityOAuthFileNames() {
			if _, statErr := os.Lstat(filepath.Join(appData, name)); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("logout left %s in RuntimeHome: err=%v", name, statErr)
			}
		}
	})

	t.Run("non_44_errors_fail_closed_wipe_stale_files_and_sanitize_errors", func(t *testing.T) {
		scopeID := "p0-kc-failclosed"
		t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scopeID) })

		execInst := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			QuotaCooldown:   NewQuotaCooldownTracker(time.Now),
		}
		homePath, err := ws.RuntimeHomePath(runtimeHomes, ws.RuntimeHomeIdentity{
			TenantID: "t1", OwnerActorID: "u1", AgentID: "a-agy", ScopeID: scopeID, ProviderType: "antigravity",
		})
		if err != nil {
			t.Fatal(err)
		}
		appData := ws.AntigravityAppDataDir(homePath)

		errorCases := []struct {
			name      string
			secret    []byte
			secretErr error
			wantErr   error
		}{
			{
				name:      "timeout",
				secretErr: context.DeadlineExceeded,
				wantErr:   ws.ErrAntigravityKeychainSecretUnavailable,
			},
			{
				name:      "locked_keychain_with_raw_secret",
				secretErr: errors.New("security: SecKeychainItemCopyContent failed test-raw-leak-sentinel"),
				wantErr:   ws.ErrAntigravityKeychainSecretUnavailable,
			},
			{
				name:    "malformed_json_with_secret",
				secret:  []byte(`{"auth_method":"","token":{"access_token":"test-raw-leak-sentinel"}}`),
				wantErr: ws.ErrAntigravityKeychainSecretMalformed,
			},
			{
				name:    "empty_payload",
				secret:  []byte("   \n"),
				wantErr: ws.ErrAntigravityKeychainSecretMalformed,
			},
		}

		for _, tc := range errorCases {
			t.Run(tc.name, func(t *testing.T) {
				// Seed a projected token first so we prove fail-closed wipes it.
				currentSecret = wrapGoKeyring(legacyA)
				currentErr = nil
				seedHome, seedErr := ws.PrepareAntigravityRuntimeHomeWithOptions(
					context.Background(),
					runtimeHomes,
					baseEnv(),
					ws.RuntimeHomeIdentity{
						TenantID: "t1", OwnerActorID: "u1", AgentID: "a-agy", ScopeID: scopeID, ProviderType: "antigravity",
					},
					native.StopParkedAntigravityResidentForHome,
					ws.AntigravityRuntimeHomeOptions{UseHostKeychain: true},
				)
				if seedErr != nil {
					t.Fatalf("seed home: %v", seedErr)
				}
				if err := seedHome.Close(); err != nil {
					t.Fatal(err)
				}

				currentSecret = tc.secret
				currentErr = tc.secretErr
				spec := OperationSpec{
					OperationKind:          "run.start",
					Provider:               "antigravity",
					ExecutablePath:         agyBin,
					WorkingDirectory:       workDir,
					Model:                  "gemini-pro",
					Prompt:                 "must-fail-closed",
					TenantID:               "t1",
					OwnerActorID:           "u1",
					AgentID:                "a-agy",
					ScopeID:                scopeID,
					TaskID:                 "task-" + tc.name,
					Environment:            baseEnv(),
					AntigravityLoginSource: ws.AntigravityStorageKeychain,
					AccountEmail:           "host@example.com",
					AccountIdentityKnown:   true,
				}
				_, startErr := execInst.Start(context.Background(), spec, func(context.Context, protocol.Event) error { return nil })
				if !errors.Is(startErr, tc.wantErr) {
					t.Fatalf("Executor.Start(%s) err = %v, want %v", tc.name, startErr, tc.wantErr)
				}
				if strings.Contains(startErr.Error(), "raw-leak-sentinel") {
					t.Fatalf("sanitized error leaked secret: %v", startErr)
				}
				for _, name := range ws.AntigravityOAuthFileNames() {
					if _, statErr := os.Lstat(filepath.Join(appData, name)); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("fail-closed (%s) left stale %s: err=%v", tc.name, name, statErr)
					}
				}
			})
		}
	})
}

func TestAntigravityIdentityPinNeverReadsHostOAuthFileInKeychainMode(t *testing.T) {
	bin := t.TempDir()
	hostHome := t.TempDir()
	orca := mockAntigravityKeychain(t, bin)
	env := map[string]string{
		"HOME":             hostHome,
		"PATH":             bin,
		"ORCA_CLI_COMMAND": orca,
	}
	sourceDir := ws.AntigravityUserAppDataDir(env)
	if err := os.MkdirAll(sourceDir, 0o700); err != nil {
		t.Fatal(err)
	}
	hostTokenPath := filepath.Join(sourceDir, "antigravity-oauth-token")
	poisoned := testAntigravityOAuthPayload(t, "poisoned-file@example.com", "test-access-poison", "test-refresh-poison")
	if err := os.WriteFile(hostTokenPath, []byte(poisoned), 0o600); err != nil {
		t.Fatal(err)
	}

	nativeBin := filepath.Join(bin, "agy")
	if err := os.WriteFile(nativeBin, []byte("\xcf\xfa\xed\xfe"), 0o700); err != nil {
		t.Fatal(err)
	}
	hostActive, state, active := ws.ReadAntigravityHostActivePublicIdentityState(env)
	if !active || state != ws.AntigravityIdentityKnown {
		t.Fatalf("expected active mock Keychain, got active=%v state=%v", active, state)
	}

	execInst := Executor{
		RuntimeHomeRoot: t.TempDir(),
		QuotaCooldown:   NewQuotaCooldownTracker(time.Now),
	}
	for _, tc := range []struct {
		name   string
		source ws.AntigravityCredentialStorageMode
	}{
		{"keychain_source", ws.AntigravityStorageKeychain},
		{"empty_source", ""},
		{"stale_file_source_native_binary", ws.AntigravityStorageFileStore},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spec := OperationSpec{
				Provider:               "antigravity",
				OperationKind:          "run.start",
				ExecutablePath:         nativeBin,
				Environment:            env,
				AntigravityLoginSource: tc.source,
			}
			pinned := pinOperationIdentityStart(execInst, spec)
			if !pinned.hostKeychainActive || pinned.fileWrapper {
				t.Fatalf("expected native Keychain mode (hostKeychainActive=true, fileWrapper=false), got (%v, %v)", pinned.hostKeychainActive, pinned.fileWrapper)
			}
			if pinned.hasHostIdentity || pinned.hostIdentity != (ws.AntigravityPublicIdentity{}) {
				t.Fatalf("native Keychain mode read host OAuth file identity: has=%v id=%+v", pinned.hasHostIdentity, pinned.hostIdentity)
			}
			if pinned.accountKeyHash != hostActive.AccountKeyHash {
				t.Fatalf("accountKeyHash = %q, want Keychain %q", pinned.accountKeyHash, hostActive.AccountKeyHash)
			}
		})
	}

	// Verify resolveEffectiveOperationAccountIdentity also skips reading host OAuth file in Keychain mode.
	rh := t.TempDir()
	rhAppData := ws.AntigravityAppDataDir(rh)
	if err := os.MkdirAll(rhAppData, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rhAppData, "antigravity-oauth-token"), []byte(`{"auth_method":"consumer","token":{"access_token":"test-access-poison","refresh_token":"test-refresh-poison"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	email, known := resolveEffectiveOperationAccountIdentity(OperationSpec{
		Provider:               "antigravity",
		Environment:            env,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	}, rh, "", false)
	if email == "poisoned-file@example.com" {
		t.Fatalf("resolveEffectiveOperationAccountIdentity borrowed email from host OAuth file in Keychain mode: %q (known=%v)", email, known)
	}

	// Exit 44 MUST preserve file-mode fallback and read host OAuth file identity.
	if err := os.WriteFile(filepath.Join(bin, "security"), []byte("#!/bin/sh\nexit 44\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	ws.InvalidateAntigravityOrcaIdentityCache()
	fallbackPinned := pinOperationIdentityStart(execInst, OperationSpec{
		Provider:               "antigravity",
		OperationKind:          "run.start",
		ExecutablePath:         nativeBin,
		Environment:            env,
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
	})
	if fallbackPinned.hostKeychainActive {
		t.Fatal("exit 44 unexpectedly kept hostKeychainActive=true")
	}
	if !fallbackPinned.hasHostIdentity || fallbackPinned.hostIdentity.Email != "poisoned-file@example.com" {
		t.Fatalf("exit 44 lost host file-mode identity fallback: has=%v id=%+v", fallbackPinned.hasHostIdentity, fallbackPinned.hostIdentity)
	}
}

func TestP0AntigravitySameScopeKeychainSwitchReadOnlySweepAttribution(t *testing.T) {
	caps := sandbox.Probe()
	if !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable in this environment: %+v", caps)
	}

	shortRoot, err := os.MkdirTemp("/tmp", "lx-p0-kc-ab-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortRoot) })

	binDir := filepath.Join(shortRoot, "bin")
	hostHome := filepath.Join(shortRoot, "home")
	workDir := filepath.Join(shortRoot, "work")
	tempBase := filepath.Join(shortRoot, "tmp")
	runtimeHomes := filepath.Join(shortRoot, "rh")
	stateDir := filepath.Join(shortRoot, "st")
	keychainDB := filepath.Join(hostHome, "Library", "Keychains", "login.keychain-db")
	hostAppData := filepath.Join(hostHome, ".gemini", "antigravity-cli")

	for _, dir := range []string{binDir, hostHome, workDir, tempBase, runtimeHomes, stateDir, filepath.Dir(keychainDB), hostAppData} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(keychainDB, []byte("synthetic-vault-keychain-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}

	orca := mockAntigravityKeychain(t, binDir)
	agyBin := installNativeP0KeychainAgyBinary(t, binDir)

	setMockKeychainAccount := func(acctID, email, subject, mdat string) {
		t.Helper()
		securityScript := fmt.Sprintf("#!/bin/sh\ncat <<'EOF'\nkeychain: \"%s\"\nclass: \"genp\"\n    \"acct\"<blob>=\"antigravity\"\n    \"svce\"<blob>=\"gemini\"\n    \"mdat\"<timedate>=\"%s\\000\"\nEOF\n", keychainDB, mdat)
		writeAntigravityTestFile(t, filepath.Join(binDir, "security"), securityScript)
		orcaScript := fmt.Sprintf("#!/bin/sh\necho '{\"ok\":true,\"result\":{\"activeAccountId\":\"%s\",\"accounts\":[{\"id\":\"%s\",\"email\":\"%s\",\"subject\":\"%s\"}],\"currentAccount\":{\"email\":\"%s\",\"subject\":\"%s\",\"identityKnown\":true}}}'\n",
			acctID, acctID, email, subject, email, subject)
		writeAntigravityTestFile(t, orca, orcaScript)
		ws.InvalidateAntigravityOrcaIdentityCache()
	}

	payloadA := `{"auth_method":"consumer","sub":"sub-acct-a","id_token_email":"acct-a@example.com","token":{"access_token":"test-access-kc-acct-a","refresh_token":"test-refresh-kc-acct-a","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	payloadB := `{"auth_method":"consumer","sub":"sub-acct-b","id_token_email":"acct-b@example.com","token":{"access_token":"test-access-kc-acct-b","refresh_token":"test-refresh-kc-acct-b","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}}`
	idA, ok := ws.ParseAntigravityPublicIdentity([]byte(payloadA))
	if !ok || idA.AccountKeyHash == "" || idA.Email != "acct-a@example.com" {
		t.Fatalf("ParseAntigravityPublicIdentity(A) = (%+v, %v)", idA, ok)
	}
	idB, ok := ws.ParseAntigravityPublicIdentity([]byte(payloadB))
	if !ok || idB.AccountKeyHash == "" || idB.Email != "acct-b@example.com" {
		t.Fatalf("ParseAntigravityPublicIdentity(B) = (%+v, %v)", idB, ok)
	}
	if idA.AccountKeyHash == idB.AccountKeyHash {
		t.Fatalf("expected distinct account hashes for A and B, both %q", idA.AccountKeyHash)
	}

	wrapGoKeyring := func(payload string) []byte {
		return []byte("go-keyring-base64:" + base64.StdEncoding.EncodeToString([]byte(payload)) + "\n")
	}

	var currentSecret []byte
	restoreSecret := ws.SetAntigravityKeychainLaunchSecretReaderForTest(func(context.Context) ([]byte, error) {
		return currentSecret, nil
	})
	t.Cleanup(restoreSecret)

	const scopeID = "p0-kc-same-scope-a-to-b-sweep"
	t.Cleanup(func() { _, _ = native.StopParkedResidentsForContext(scopeID) })

	realHomePath, err := ws.RuntimeHomePath(runtimeHomes, ws.RuntimeHomeIdentity{
		TenantID: "t1", OwnerActorID: "u1", AgentID: "a-agy", ScopeID: scopeID, ProviderType: "antigravity",
	})
	if err != nil {
		t.Fatal(err)
	}
	realTokenPath := filepath.Join(ws.AntigravityAppDataDir(realHomePath), "antigravity-oauth-token")

	now := time.Date(2026, 12, 27, 18, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	tracker := NewQuotaCooldownTracker(clock)

	baseEnv := func() map[string]string {
		return map[string]string{
			"HOME":             hostHome,
			"PATH":             binDir + ":/usr/bin:/bin:/usr/sbin:/sbin",
			"ORCA_CLI_COMMAND": orca,
			p0KeychainAgyEnv:   "1",
		}
	}

	// Step 1: Same-scope normal run under Account A persists Account A into realRuntimeHome.
	setMockKeychainAccount("acct-a", "acct-a@example.com", "sub-acct-a", "20261227100000Z")
	currentSecret = wrapGoKeyring(payloadA)
	fpA := ws.AntigravityAccountIdentityFingerprint(baseEnv())

	execReal := Executor{
		TempBase:        tempBase,
		RuntimeHomeRoot: runtimeHomes,
		StateDirectory:  stateDir,
		QuotaCooldown:   tracker,
		Now:             clock,
	}
	specA := OperationSpec{
		OperationKind:          "run.start",
		Provider:               "antigravity",
		ExecutablePath:         agyBin,
		WorkingDirectory:       workDir,
		Model:                  "gemini-pro",
		Prompt:                 "normal run under account A",
		TenantID:               "t1",
		OwnerActorID:           "u1",
		AgentID:                "a-agy",
		ScopeID:                scopeID,
		TaskID:                 "task-normal-a",
		Environment:            baseEnv(),
		AntigravityLoginSource: ws.AntigravityStorageKeychain,
		AccountEmail:           "acct-a@example.com",
		AccountKeyHash:         idA.AccountKeyHash,
		AccountIdentityKnown:   true,
	}
	execA, err := execReal.Start(context.Background(), specA, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		t.Fatalf("Executor.Start(normal A): %v", err)
	}
	resA := <-execA.Result
	if resA.Status != "completed" {
		t.Fatalf("normal run A failed: %+v", resA)
	}
	var reportA p0KeychainAgyReport
	if err := json.Unmarshal([]byte(resA.Output), &reportA); err != nil {
		t.Fatalf("unmarshal normal run A report %q: %v", resA.Output, err)
	}
	if reportA.LegacyToken != payloadA {
		t.Fatalf("normal run A token = %q, want Account A", reportA.LegacyToken)
	}
	persistedA, err := os.ReadFile(realTokenPath)
	if err != nil {
		t.Fatalf("read persisted Account A token %q: %v", realTokenPath, err)
	}
	if string(persistedA) != payloadA {
		t.Fatalf("realRuntimeHome token after normal run A = %q, want Account A", string(persistedA))
	}

	// Step 2: Switch host Keychain to Account B while realRuntimeHome still holds Account A.
	setMockKeychainAccount("acct-b", "acct-b@example.com", "sub-acct-b", "20261227110000Z")
	currentSecret = wrapGoKeyring(payloadB)
	fpB := ws.AntigravityAccountIdentityFingerprint(baseEnv())
	if fpB == "" || fpB == fpA {
		t.Fatalf("expected Keychain fingerprint to change after A->B switch: fpA=%q fpB=%q", fpA, fpB)
	}

	makeStaleSweepSpec := func(taskID string) OperationSpec {
		env := baseEnv()
		env[permission.EnvPolicyMode] = string(permission.PolicyModeReadOnlySweep)
		env[p0KeychainAgyDenyWriteWSEnv] = filepath.Join(workDir, "sweep-ab-ws-escape.txt")
		env[p0KeychainAgyDenyWriteRHEnv] = filepath.Join(realHomePath, "sweep-ab-rh-escape.txt")
		env[p0KeychainAgyDenyReadRHEnv] = realTokenPath
		return OperationSpec{
			OperationKind:          "run.start",
			Provider:               "antigravity",
			ExecutablePath:         agyBin,
			WorkingDirectory:       workDir,
			Model:                  "gemini-pro",
			Prompt:                 "read-only sweep under account B",
			TenantID:               "t1",
			OwnerActorID:           "u1",
			AgentID:                "a-agy",
			ScopeID:                scopeID,
			TaskID:                 taskID,
			Environment:            env,
			AntigravityLoginSource: ws.AntigravityStorageKeychain,
			// Intentionally carry stale discovery Account A to prove sweep uses live host Keychain B, not untouched realRuntimeHome A.
			AccountEmail:         "acct-a@example.com",
			AccountKeyHash:       idA.AccountKeyHash,
			AccountIdentityKnown: true,
		}
	}

	// Step 3a: Success path - 3 consecutive same-scope read_only_sweep runs under real Seatbelt.
	t.Run("success_path_uses_account_b_and_never_adopts_stale_a", func(t *testing.T) {
		for runIdx := 1; runIdx <= 3; runIdx++ {
			sweepSpec := makeStaleSweepSpec(fmt.Sprintf("task-sweep-b-ok-%d", runIdx))
			execution, err := execReal.Start(context.Background(), sweepSpec, func(context.Context, protocol.Event) error { return nil })
			if err != nil {
				t.Fatalf("run %d Executor.Start(sweep B): %v", runIdx, err)
			}
			res := <-execution.Result
			if res.Status != "completed" {
				t.Fatalf("run %d sweep B failed: %+v", runIdx, res)
			}
			var report p0KeychainAgyReport
			if err := json.Unmarshal([]byte(res.Output), &report); err != nil {
				t.Fatalf("run %d unmarshal report %q: %v", runIdx, res.Output, err)
			}
			if report.ForceFileTokenStorage != "1" {
				t.Fatalf("run %d child AGY_CLI_FORCE_FILE_TOKEN_STORAGE = %q, want \"1\"", runIdx, report.ForceFileTokenStorage)
			}
			if report.LegacyToken != payloadB {
				t.Fatalf("run %d child token = %q, want Account B %q", runIdx, report.LegacyToken, payloadB)
			}
			if !report.KeychainReadEPERM || !report.WorkspaceWriteEPERM || !report.RuntimeHomeWriteEPERM || !report.RuntimeHomeReadEPERM {
				t.Fatalf("run %d Seatbelt did not deny Keychain/workspace/realRuntimeHome read+write: %+v", runIdx, report)
			}
			// Ephemeral sweep dir must be burned on exit.
			sweepHome := filepath.Dir(report.GeminiDir)
			if _, statErr := os.Stat(sweepHome); !errors.Is(statErr, os.ErrNotExist) {
				t.Fatalf("run %d ephemeral sweepHome %q survived exit: %v", runIdx, sweepHome, statErr)
			}
			// Persistent realRuntimeHome must remain completely untouched (still holding Account A).
			stillA, readErr := os.ReadFile(realTokenPath)
			if readErr != nil || string(stillA) != payloadA {
				t.Fatalf("run %d mutated persistent realRuntimeHome token: got %q err=%v, want untouched Account A", runIdx, string(stillA), readErr)
			}
			// Tracker must NEVER adopt stale Account A from untouched realRuntimeHome.
			if adopted := tracker.AdoptedAccountKeyHashForExecutable("antigravity", agyBin); adopted != "" {
				t.Fatalf("run %d spuriously adopted stale executable identity %q (idA=%q)", runIdx, adopted, idA.AccountKeyHash)
			}
			baseScopeB := quotaCooldownBaseScopeKey(sweepSpec, fpB)
			obs, adopted, _ := tracker.resolveObservedIdentityForExecutable("antigravity", baseScopeB, agyBin, idB.AccountKeyHash, false)
			if adopted || obs.accountKeyHash != idB.AccountKeyHash {
				t.Fatalf("run %d observed identity = (%+v, adopted=%v), want Account B %q unadopted", runIdx, obs, adopted, idB.AccountKeyHash)
			}

			// Verify pinOperationRuntimeHomeIdentity + resolveCompletedOperationFailureIdentity ignore untouched realRuntimeHome directly.
			pinned := pinOperationIdentityStart(execReal, sweepSpec)
			pinned.skipRuntimeHomeIdentity = pinned.skipsRuntimeHomeIdentity(sweepSpec, true)
			if !pinned.skipRuntimeHomeIdentity {
				t.Fatalf("run %d expected skipRuntimeHomeIdentity=true for Keychain read_only_sweep", runIdx)
			}
			pinOperationRuntimeHomeIdentity(&pinned, sweepSpec, realHomePath, sweepSpec.Environment)
			if pinned.accountEmail != "acct-b@example.com" || pinned.accountKeyHash != idB.AccountKeyHash {
				t.Fatalf("run %d pinned identity = (email=%q hash=%q), want Account B (acct-b@example.com, %q)", runIdx, pinned.accountEmail, pinned.accountKeyHash, idB.AccountKeyHash)
			}
			failEmail, failKnown, _, _ := resolveCompletedOperationFailureIdentity(sweepSpec, realHomePath, pinned)
			if failEmail != "acct-b@example.com" || !failKnown {
				t.Fatalf("run %d resolveCompletedOperationFailureIdentity = (%q, %v), want (acct-b@example.com, true)", runIdx, failEmail, failKnown)
			}
		}
	})

	// Step 3b: Quota / rate-limit failure path - attributes failure and cooldown to Account B, never stale A.
	t.Run("quota_failure_attributes_to_account_b_not_stale_a", func(t *testing.T) {
		var capturedProfile native.Profile
		var capturedRunSpec native.RunSpec
		execQuota := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			QuotaCooldown:   tracker,
			Now:             clock,
			NewBackend: func(_ string, profile native.Profile) (native.Runtime, error) {
				capturedProfile = profile
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, runSpec native.RunSpec) (*native.Run, error) {
						capturedRunSpec = runSpec
						events := make(chan native.Event)
						outcome := make(chan native.Outcome, 1)
						close(events)
						outcome <- native.Outcome{Status: "failed", Error: "Individual quota reached. Resets in 2h."}
						close(outcome)
						return &native.Run{Events: events, Outcome: outcome}, nil
					},
				}, nil
			},
		}

		sweepSpec := makeStaleSweepSpec("task-sweep-b-quota-429")
		execution, err := execQuota.Start(context.Background(), sweepSpec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Executor.Start(sweep B quota): %v", err)
		}
		res := <-execution.Result
		if res.Status != "failed" || res.FailureCode != "rate_limited" || res.CooldownBlocked {
			t.Fatalf("sweep B quota result = %+v, want initial rate_limited", res)
		}
		if res.AccountEmail != "acct-b@example.com" || !res.AccountIdentityKnown {
			t.Fatalf("sweep B quota AccountEmail = (%q, known=%v), want (acct-b@example.com, true)", res.AccountEmail, res.AccountIdentityKnown)
		}
		if res.QuotaLimit == nil || res.QuotaLimit.AccountEmail != "acct-b@example.com" {
			t.Fatalf("sweep B QuotaLimit = %+v, want AccountEmail acct-b@example.com", res.QuotaLimit)
		}
		// Sandbox configuration must STILL receive realRuntimeHome and AntigravityUseHostKeychain=true so Seatbelt denies realRuntimeHome.
		if capturedRunSpec.RuntimeHome != realHomePath {
			t.Fatalf("capturedRunSpec.RuntimeHome = %q, want realRuntimeHome %q", capturedRunSpec.RuntimeHome, realHomePath)
		}
		if capturedProfile.AntigravityUseHostKeychain == nil || !*capturedProfile.AntigravityUseHostKeychain {
			t.Fatalf("capturedProfile.AntigravityUseHostKeychain = %v, want true", capturedProfile.AntigravityUseHostKeychain)
		}
		// Cooldown must be recorded ONLY for Account B, NEVER for stale Account A.
		keyB := quotaCooldownScopeKeyWithIdentity(sweepSpec, fpB, idB.AccountKeyHash, AntigravityQuotaBucketGemini)
		if cd, active := tracker.Active(keyB); !active || cd.AccountEmail != "acct-b@example.com" {
			t.Fatalf("cooldown for Account B = (%+v, active=%v), want active for acct-b@example.com", cd, active)
		}
		keyWrongA := quotaCooldownScopeKeyWithIdentity(sweepSpec, fpB, idA.AccountKeyHash, AntigravityQuotaBucketGemini)
		if _, active := tracker.Active(keyWrongA); active {
			t.Fatal("cooldown erroneously attributed to stale Account A under Account B fingerprint")
		}
		keyOldA := quotaCooldownScopeKeyWithIdentity(sweepSpec, fpA, idA.AccountKeyHash, AntigravityQuotaBucketGemini)
		if _, active := tracker.Active(keyOldA); active {
			t.Fatal("cooldown erroneously attributed to Account A")
		}
		if adopted := tracker.AdoptedAccountKeyHashForExecutable("antigravity", agyBin); adopted != "" {
			t.Fatalf("quota failure spuriously adopted stale executable identity %q", adopted)
		}
		stillA, readErr := os.ReadFile(realTokenPath)
		if readErr != nil || string(stillA) != payloadA {
			t.Fatalf("quota sweep mutated persistent realRuntimeHome token: got %q err=%v", string(stillA), readErr)
		}
	})

	// Step 3c: Startup authentication_required failure path (executor.go:1498) attributes to Account B, not stale A.
	t.Run("startup_auth_failure_attributes_to_account_b_not_stale_a", func(t *testing.T) {
		freshTracker := NewQuotaCooldownTracker(clock)
		execAuthFail := Executor{
			TempBase:        tempBase,
			RuntimeHomeRoot: runtimeHomes,
			StateDirectory:  stateDir,
			QuotaCooldown:   freshTracker,
			Now:             clock,
			NewBackend: func(_ string, _ native.Profile) (native.Runtime, error) {
				return fakeFailoverRuntime{
					onStart: func(_ context.Context, _ string, _ native.RunSpec) (*native.Run, error) {
						return nil, native.ErrPiModelAuthenticationRequired
					},
				}, nil
			},
		}
		sweepSpec := makeStaleSweepSpec("task-sweep-b-auth-required")
		execution, err := execAuthFail.Start(context.Background(), sweepSpec, func(context.Context, protocol.Event) error { return nil })
		if err != nil {
			t.Fatalf("Executor.Start(sweep B auth fail): %v", err)
		}
		res := <-execution.Result
		if res.Status != "failed" || res.FailureCode != "authentication_required" {
			t.Fatalf("sweep B auth fail result = %+v, want authentication_required", res)
		}
		if res.AccountEmail != "acct-b@example.com" || !res.AccountIdentityKnown {
			t.Fatalf("sweep B auth fail AccountEmail = (%q, known=%v), want (acct-b@example.com, true)", res.AccountEmail, res.AccountIdentityKnown)
		}
	})
}
