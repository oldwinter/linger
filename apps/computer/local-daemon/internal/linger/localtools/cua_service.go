package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// Cua's ordinary `mcp` auto-launch prompts for OS permissions. Launch the
// signed application explicitly without that gate; the driver still enforces
// OS permissions and its normal action policy. Never grant permissions here.
// The service is shared by this Computer's Operations. Killing the stdio proxy
// does not terminate a service action, so cleanup always uses its owner session.
func (m *Manager) ensureCuaService(ctx context.Context) (string, error) {
	if runtime.GOOS != "darwin" {
		return "", errors.New("managed Cua requires macOS")
	}
	m.cuaLaunch.Lock()
	defer m.cuaLaunch.Unlock()
	if m.options.CuaEmbedded {
		if m.options.CuaSocket == "" {
			return m.ensureDaemonHostedEmbeddedCuaLocked(ctx)
		}
		socket := m.options.CuaSocket
		if err := privatefs.CheckPath(filepath.Dir(socket), "directory", true); err != nil {
			return "", fmt.Errorf("embedded Cua socket directory: %w", err)
		}
		info, err := os.Lstat(socket)
		if err != nil {
			return "", fmt.Errorf("embedded Cua socket: %w", err)
		}
		if info.Mode()&os.ModeSocket == 0 {
			return "", errors.New("embedded Cua path is not a Unix socket")
		}
		if !cuaSocketListening(socket) {
			return "", errors.New("trusted embedding host must start its owned Cua service before binding tools")
		}
		return socket, nil
	}
	directory := m.cuaServiceDirectory()
	if err := privatefs.EnsureDir(directory); err != nil {
		return "", err
	}
	socket := filepath.Join(directory, "driver.sock")
	// The stamp records the settings the running service started with. A
	// service an earlier Computer started with other settings is replaced.
	serviceEnv := append([]string(nil), cuaServiceEnvironment...)
	themeDir := cuaCursorThemeDir(m.options.CuaPath)
	if themeDir != "" {
		serviceEnv = append(serviceEnv, "CUA_DRIVER_CURSOR_THEME_DIR="+themeDir)
	}
	stamp, settings := filepath.Join(directory, "environment"), strings.Join(serviceEnv, "\n")
	if cuaSocketListening(socket) {
		if current, _ := os.ReadFile(stamp); string(current) == settings {
			return socket, nil
		}
		if process, err := os.FindProcess(cuaServicePID(socket)); err == nil && process.Pid > 0 {
			_ = process.Signal(syscall.SIGTERM)
		}
		for stop := time.Now().Add(5 * time.Second); cuaSocketListening(socket); time.Sleep(100 * time.Millisecond) {
			if time.Now().After(stop) {
				return "", errors.New("the earlier Cua service did not stop; quit CuaDriver and try again")
			}
		}
	}
	launchCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	app := filepath.Join(filepath.Dir(m.options.CuaPath), "CuaDriver.app")
	arguments := []string{"-n", "-g"}
	for _, variable := range serviceEnv {
		arguments = append(arguments, "--env", variable)
	}
	arguments = append(arguments, "-a", app, "--args", "serve", "--no-permissions-gate", "--socket", socket)
	if themeDir != "" {
		arguments = append(arguments, "--cursor-theme", lingerCursorThemeID)
	}
	command := exec.CommandContext(launchCtx, "/usr/bin/open", arguments...)
	command.Env = m.env
	if err := command.Run(); err != nil {
		return "", errors.New("Cua application could not start without prompting; repair the Computer installation")
	}
	// The pid identifies this service when a call later finds it stopped.
	for !cuaSocketListening(socket) || cuaServicePID(socket) == 0 {
		select {
		case <-launchCtx.Done():
			return "", errors.New("Cua application did not become ready; no OS permissions were requested")
		case <-time.After(100 * time.Millisecond):
		}
	}
	if err := privatefs.WriteFile(stamp, []byte(settings), false); err != nil {
		return "", err
	}
	return socket, nil
}

func cuaSocketListening(socket string) bool {
	connection, err := net.DialTimeout("unix", socket, 200*time.Millisecond)
	if err != nil {
		return false
	}
	_ = connection.Close()
	return true
}

// cuaServiceDirectory holds the service socket and its settings stamp. macOS
// Unix sockets have a short path limit, so it is a private, stable local
// directory keyed to this installation; it contains no user documents.
func (m *Manager) cuaServiceDirectory() string {
	sum := sha256.Sum256([]byte(m.options.StateDirectory + "\x00" + m.options.CuaPath))
	return filepath.Join("/tmp", fmt.Sprintf("linger-cua-%d-%s", os.Getuid(), hex.EncodeToString(sum[:8])))
}

// cuaEmbeddedDirectory holds the daemon-hosted embedded `cua-driver` socket and
// pid file in a private 0700 path within macOS's 104-byte Unix sun_path limit.
func (m *Manager) cuaEmbeddedDirectory() string {
	sum := sha256.Sum256([]byte("embedded\x00" + m.options.StateDirectory + "\x00" + m.options.CuaPath))
	return filepath.Join("/tmp", fmt.Sprintf("linger-cua-emb-%d-%s", os.Getuid(), hex.EncodeToString(sum[:8])))
}

const cuaEmbeddedCodesignRequirement = `-R=identifier "cua-driver" and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "YCK386LBJ7"`

func (m *Manager) verifyEmbeddedCuaBinary(ctx context.Context, executable string) error {
	if m.verifyCuaBinaryFn != nil {
		return m.verifyCuaBinaryFn(ctx, executable)
	}
	info, err := os.Lstat(executable)
	if err != nil {
		return fmt.Errorf("stat embedded Cua binary: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("embedded Cua binary must be a regular file")
	}
	verifyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(verifyCtx, "/usr/bin/codesign", "--verify", "--strict", cuaEmbeddedCodesignRequirement, executable)
	cmd.Env = []string{}
	if err := process.Run(verifyCtx, cmd, time.Second); err != nil {
		return fmt.Errorf("verify embedded Cua code signature: %w", err)
	}
	return nil
}

// ensureDaemonHostedEmbeddedCuaLocked supervises the signed macOS embedded
// `cua-driver` child inside the detached Daemon so Computer Use remains
// attributed to Linger while surviving Desktop shell updates uninterrupted.
// Caller holds m.cuaLaunch.
func (m *Manager) ensureDaemonHostedEmbeddedCuaLocked(ctx context.Context) (string, error) {
	if !filepath.IsAbs(m.options.CuaPath) {
		return "", errors.New("daemon-hosted embedded Cua requires an absolute CuaPath")
	}
	m.cuaEmbeddedMu.Lock()
	if m.cuaEmbeddedStopped {
		m.cuaEmbeddedMu.Unlock()
		return "", errors.New("Cua manager is closing")
	}
	if m.cuaEmbeddedCmd != nil && m.cuaEmbeddedSocket != "" && cuaSocketListening(m.cuaEmbeddedSocket) {
		sock := m.cuaEmbeddedSocket
		m.cuaEmbeddedMu.Unlock()
		return sock, nil
	}
	m.cuaEmbeddedMu.Unlock()

	// Clean up any stale prior child or socket files before launching a fresh one.
	_ = m.stopEmbeddedCuaService(false)

	executable, err := filepath.EvalSymlinks(m.options.CuaPath)
	if err != nil {
		return "", fmt.Errorf("resolve embedded Cua binary: %w", err)
	}
	if err := m.verifyEmbeddedCuaBinary(ctx, executable); err != nil {
		return "", err
	}

	directory := m.cuaEmbeddedDirectory()
	if err := privatefs.EnsureDir(directory); err != nil {
		return "", err
	}
	socket := filepath.Join(directory, "driver.sock")
	pidFile := filepath.Join(directory, "driver.pid")
	_ = os.Remove(socket)
	_ = os.Remove(pidFile)

	args := []string{
		"serve",
		"--embedded",
		"--socket", socket,
		"--pid-file", pidFile,
	}
	themeDir := cuaCursorThemeDir(executable)
	if themeDir != "" {
		args = append(args, "--cursor-theme", lingerCursorThemeID)
	}
	home, _ := os.UserHomeDir()
	env := []string{
		"CUA_DRIVER_PARENT_LIVENESS_STDIN=1",
		"CUA_DRIVER_EMBEDDED=1",
		"HOME=" + home,
		"PATH=/usr/bin:/bin:/usr/sbin:/sbin",
		"CUA_TELEMETRY_ENABLED=false",
		"CUA_DRIVER_RS_UPDATE_CHECK=0",
		"CUA_DRIVER_WINDOW_CHANGE_TIMEOUT_MS=0",
	}
	if themeDir != "" {
		env = append(env, "CUA_DRIVER_CURSOR_THEME_DIR="+themeDir)
	}

	cmd := exec.Command(executable, args...)
	cmd.Dir = m.options.StateDirectory
	cmd.Env = env
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return "", fmt.Errorf("open embedded Cua stdin pipe: %w", err)
	}
	if err := process.Start(cmd); err != nil {
		_ = stdin.Close()
		return "", fmt.Errorf("start embedded Cua driver: %w", err)
	}
	done := make(chan struct{})
	m.cuaEmbeddedMu.Lock()
	if m.cuaEmbeddedStopped {
		m.cuaEmbeddedMu.Unlock()
		_ = stdin.Close()
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.Wait(cmd)
		process.Release(cmd)
		_ = os.RemoveAll(directory)
		return "", errors.New("Cua manager is closing")
	}
	m.cuaEmbeddedCmd = cmd
	m.cuaEmbeddedIn = stdin
	m.cuaEmbeddedDir = directory
	m.cuaEmbeddedSocket = socket
	m.cuaEmbeddedDone = done
	m.cuaEmbeddedMu.Unlock()

	go func() {
		_ = process.Wait(cmd)
		process.Release(cmd)
		m.cuaEmbeddedMu.Lock()
		if m.cuaEmbeddedCmd == cmd {
			m.cuaEmbeddedCmd = nil
			m.cuaEmbeddedIn = nil
			m.cuaEmbeddedSocket = ""
			m.cuaEmbeddedDone = nil
		}
		m.cuaEmbeddedMu.Unlock()
		close(done)
	}()

	readyCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for {
		if cuaSocketListening(socket) {
			return socket, nil
		}
		select {
		case <-done:
			_ = m.stopEmbeddedCuaService(false)
			return "", errors.New("embedded Cua driver exited before socket became ready")
		case <-readyCtx.Done():
			_ = m.stopEmbeddedCuaService(false)
			return "", errors.New("embedded Cua socket readiness timed out")
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// stopEmbeddedCuaService gracefully closes the daemon-hosted embedded
// `cua-driver` child (closing its parent-liveness stdin pipe, with SIGTERM and
// SIGKILL fallback) and removes its private socket directory so normal Quit or
// daemon rotation never leaves orphan driver processes.
func (m *Manager) stopEmbeddedCuaService(permanent bool) error {
	m.cuaEmbeddedMu.Lock()
	if permanent {
		m.cuaEmbeddedStopped = true
	}
	cmd := m.cuaEmbeddedCmd
	stdin := m.cuaEmbeddedIn
	done := m.cuaEmbeddedDone
	dir := m.cuaEmbeddedDir
	m.cuaEmbeddedCmd = nil
	m.cuaEmbeddedIn = nil
	m.cuaEmbeddedSocket = ""
	m.cuaEmbeddedDone = nil
	if permanent {
		m.cuaEmbeddedDir = ""
	}
	m.cuaEmbeddedMu.Unlock()

	if stdin != nil {
		_ = stdin.Close()
	}
	if cmd != nil && done != nil {
		select {
		case <-done:
		case <-time.After(1500 * time.Millisecond):
			_ = process.Signal(cmd, syscall.SIGTERM)
			select {
			case <-done:
			case <-time.After(1500 * time.Millisecond):
				_ = process.Signal(cmd, syscall.SIGKILL)
				<-done
			}
		}
	}
	if dir != "" {
		return os.RemoveAll(dir)
	}
	return nil
}

// stopCuaService ends the service this installation launched so it does not
// outlive the Daemon, then removes its socket and settings stamp. The pid
// comes from the socket peer, the same trust the replacement path uses.
func (m *Manager) stopCuaService() error {
	if runtime.GOOS != "darwin" || m.options.CuaPath == "" {
		return nil
	}
	m.cuaLaunch.Lock()
	defer m.cuaLaunch.Unlock()
	directory := m.cuaServiceDirectory()
	socket := filepath.Join(directory, "driver.sock")
	if pid := cuaServicePID(socket); pid > 0 {
		if process, err := os.FindProcess(pid); err == nil {
			_ = process.Signal(syscall.SIGTERM)
		}
		for stop := time.Now().Add(5 * time.Second); cuaServicePID(socket) != 0; time.Sleep(100 * time.Millisecond) {
			if time.Now().After(stop) {
				return errors.New("the Cua service did not stop")
			}
		}
	}
	return os.RemoveAll(directory)
}

// errDriverGone reports a session whose service exited before this call.
var errDriverGone = codedErrorf("COMPUTER_DRIVER_RESTARTED", "the desktop driver stopped before this call. The next computer call starts a new driver: read the window again first, because earlier element tokens no longer work: %w", errNotSent)

// errDriverStopped reports a Cua service that exited during a call. macOS
// stops the background driver application under memory pressure.
var errDriverStopped = codedError("COMPUTER_DRIVER_RESTARTED", "macOS stopped the desktop driver during this call, usually for low memory, so the call may or may not have taken effect. The next computer call starts a new driver: read the window again first, because earlier element tokens no longer work")

func (c *cuaSession) serviceProcessExited() bool {
	if c.servicePID == 0 || c.client == nil || (!c.client.closed() && !c.client.isClosing()) {
		return false
	}
	process, err := os.FindProcess(c.servicePID)
	if err != nil {
		return false
	}
	// When the stdio proxy was intentionally closed/reclaimed by the daemon
	// rather than closed unexpectedly by a dying service, run a single instant
	// liveness probe without sleeping through the 1s reap grace window.
	if c.client.isClosing() {
		return errors.Is(process.Signal(syscall.Signal(0)), os.ErrProcessDone)
	}
	// The proxy can notice the closed socket before the service is reaped.
	for deadline := time.Now().Add(time.Second); ; {
		if errors.Is(process.Signal(syscall.Signal(0)), os.ErrProcessDone) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (c *cuaSession) retireStoppedDriverLocked() {
	if !c.lost {
		c.lost, c.ended, c.started, c.desktop = true, true, false, false
		if c.unknown.finish(true) == nil {
			c.unknown = nil
		}
		_ = c.client.close()
	}
}

// driverStopped reports whether this session's transport closed because its
// service process exited. Then no action can still run, so the session
// settles its unknown action and retires; the Operation opens a new one.
func (c *cuaSession) driverStopped() bool {
	if !c.serviceProcessExited() {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.retireStoppedDriverLocked()
	return true
}

// driverStoppedLocked is driverStopped for callers already holding c.mu
// (such as drain -> endSessionLocked), avoiding recursive mutex self-deadlock.
func (c *cuaSession) driverStoppedLocked() bool {
	if !c.serviceProcessExited() {
		return false
	}
	c.retireStoppedDriverLocked()
	return true
}

func (c *cuaSession) retired() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.lost
}

// CuaPermissions reads CuaDriver's own Accessibility and Screen Recording
// grants through its check_permissions tool, without prompting.
func (m *Manager) CuaPermissions(ctx context.Context) (CuaPermissionReading, error) {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(m.options.CuaPath) {
		return CuaPermissionReading{}, ErrCuaUnavailable
	}
	socket, err := m.ensureCuaService(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return CuaPermissionReading{}, context.Cause(ctx)
		}
		return CuaPermissionReading{}, errors.Join(ErrCuaUnavailable, err)
	}
	environment := append(append(append([]string{}, m.env...), cuaQuietEnvironment...), "CUA_DRIVER_EMBEDDED=1")
	client, err := startClient(ctx, m.options.CuaPath, []string{"mcp", "--socket", socket}, m.options.StateDirectory, environment)
	if err != nil {
		_ = client.close()
		return CuaPermissionReading{}, err
	}
	defer func() { _ = client.close() }()
	result, err := client.request(ctx, "tools/call", map[string]any{"name": checkPermissionsTool, "arguments": map[string]bool{"prompt": false}})
	if err != nil {
		return CuaPermissionReading{}, err
	}
	var reading cuaResult
	if json.Unmarshal(result, &reading) != nil || reading.IsError {
		return CuaPermissionReading{}, errors.New("CuaDriver did not report its permissions")
	}
	return CuaPermissionReading{Accessibility: reading.Structured.Accessibility, ScreenRecording: reading.Structured.ScreenRecording}, nil
}

// cuaGrantLimit bounds a grant flow the owner walked away from.
const cuaGrantLimit = 10 * time.Minute

// RequestCuaPermissions starts `cua-driver permissions grant`, which launches
// CuaDriver through LaunchServices so macOS attributes its prompts to the app.
// CuaDriver refuses to prompt from its tools, where an Agent could reach it;
// only the owner's own step on the permission card reaches this. The flow
// waits for the grants, so it runs in the background, one at a time.
func (m *Manager) RequestCuaPermissions() error {
	if runtime.GOOS != "darwin" || !filepath.IsAbs(m.options.CuaPath) || m.options.CuaEmbedded {
		return ErrCuaUnavailable
	}
	m.cuaGrantMu.Lock()
	defer m.cuaGrantMu.Unlock()
	if m.cuaGrant != nil {
		return nil
	}
	command := exec.Command(m.options.CuaPath, "permissions", "grant")
	command.Env, command.Dir = m.env, m.options.StateDirectory
	if err := command.Start(); err != nil {
		return errors.Join(ErrCuaUnavailable, err)
	}
	m.cuaGrant = command
	limit := time.AfterFunc(cuaGrantLimit, func() { _ = command.Process.Kill() })
	go func() {
		_ = command.Wait()
		limit.Stop()
		m.cuaGrantMu.Lock()
		if m.cuaGrant == command {
			m.cuaGrant = nil
		}
		m.cuaGrantMu.Unlock()
	}()
	return nil
}

// CuaGrantRunning reports whether the background permissions grant flow is
// still running. Its exit is the signal that the owner has finished granting,
// so a status poll can then restart CuaDriver once to see the grant.
func (m *Manager) CuaGrantRunning() bool {
	m.cuaGrantMu.Lock()
	defer m.cuaGrantMu.Unlock()
	return m.cuaGrant != nil
}

func (m *Manager) stopCuaGrant() {
	m.cuaGrantMu.Lock()
	defer m.cuaGrantMu.Unlock()
	if m.cuaGrant != nil {
		_ = m.cuaGrant.Process.Kill()
	}
}

// RestartCua stops the CuaDriver service; the next Cua call starts a new one.
// An external embedding host that supplied CuaSocket owns its service, so it is
// left running; a daemon-hosted embedded child is restarted cleanly here.
func (m *Manager) RestartCua() error {
	_ = m.closeIdleCua(false)
	if m.options.CuaEmbedded {
		if m.options.CuaSocket == "" {
			return m.stopEmbeddedCuaService(false)
		}
		return nil
	}
	return m.stopCuaService()
}
