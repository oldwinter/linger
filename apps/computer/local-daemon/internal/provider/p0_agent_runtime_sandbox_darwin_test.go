//go:build darwin

package provider

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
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
)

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
	bridgeToken := filepath.Join(stateDir, "desktop-bridge.token")
	bridgeSock := filepath.Join(stateDir, "desktop-bridge.sock")

	for _, dir := range []string{
		workDir, tempBase, runtimeHomes, stateDir, outsideDir, managedPiDir,
		filepath.Dir(sshKey), filepath.Dir(codexAuth), filepath.Dir(magpieProviders),
	} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	for path, body := range map[string]string{
		sshKey:          "fixture-ssh-secret",
		codexAuth:       `{"tokens":{"access_token":"fixture-codex-secret"}}`,
		magpieProviders: `{"providers":{"openai":{"apiKey":"fixture-magpie-secret"}}}`,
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

	deniedReads := []string{sshKey, codexAuth, magpieProviders, bridgeToken}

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
