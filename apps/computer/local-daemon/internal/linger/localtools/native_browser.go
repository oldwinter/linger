package localtools

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

var (
	// nativeBrowserCloseLimit bounds a whole browser close, including the
	// process-tree fallback.
	nativeBrowserCloseLimit = 10 * time.Second
	// nativeBrowserGracefulCloseLimit bounds waiting for Browser.close to end
	// the process before the process-tree fallback.
	nativeBrowserGracefulCloseLimit = 2 * time.Second
)

// errNoManagedBrowser fails a browser call before anything ran: the
// Computer has no browser the Agent profile can run in. It names only the
// browsers BrowserCandidates looks for on this platform.
var errNoManagedBrowser = codedError("BROWSER_UNAVAILABLE", "install "+managedBrowserChoices(runtime.GOOS)+" to use the managed browser")

func managedBrowserChoices(goos string) string {
	if goos == "linux" {
		return "Google Chrome or Chromium"
	}
	return "Google Chrome or Microsoft Edge"
}

func withoutEnvKey(env []string, key string) []string {
	prefix := key + "="
	filtered := make([]string, 0, len(env))
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			continue
		}
		filtered = append(filtered, entry)
	}
	return filtered
}

type nativeBrowser struct {
	agentID           string
	envID             string
	endpoint          string
	webSocketEndpoint string
	profile           string
	airgapFenced      bool
	stop              context.CancelFunc
	done              chan struct{}
	err               error
}

func (b *nativeBrowser) effectiveEnvID() string {
	if b == nil {
		return DefaultBrowserEnvironmentID
	}
	id := strings.ToLower(strings.TrimSpace(b.envID))
	if id == "" {
		return DefaultBrowserEnvironmentID
	}
	return id
}

// nativeBrowserLaunchArgs builds Chromium launch arguments for the managed
// Agent profile on the current OS. Go-managed Chromium uses --use-mock-keychain
// (macOS) and --password-store=basic (Linux) per-process; Electron PreviewViews
// stay isolated in persist:linger-preview-env-<id> partitions without applying
// a global --use-mock-keychain flag to the Desktop shell process.
// When airgapEnabled is true (Flight Mode), it enforces a real network-layer
// fence: DNS resolves all non-loopback hosts to ~NOTFOUND, QUIC is disabled,
// and non-loopback IP literals are routed to a closed loopback proxy sink so
// pages cannot reach external networks even via script or raw IP.
func nativeBrowserLaunchArgs(profile string, airgapEnabled bool) []string {
	return nativeBrowserLaunchArgsForOS(profile, airgapEnabled, runtime.GOOS)
}

func nativeBrowserLaunchArgsForOS(profile string, airgapEnabled bool, goos string) []string {
	// Playwright's launcher sets the same three flags. Without them, an
	// occluded window stops animation frames and clicks wait forever for a
	// "stable" element. --use-mock-keychain keeps the profile's sign-ins
	// when the macOS login keychain is locked (see agentChromeArgs);
	// --password-store=basic prevents Linux Chromium from activating
	// gnome-keyring / gcr-prompter and hanging on an unlock prompt.
	args := []string{
		"--user-data-dir=" + profile,
		"--remote-debugging-address=127.0.0.1",
		"--remote-debugging-port=0",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-background-mode",
		"--use-mock-keychain",
	}
	if goos == "linux" {
		args = append(args, "--password-store=basic")
	}
	if airgapEnabled {
		args = append(args,
			"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]",
			"--proxy-server=http://127.0.0.1:0",
			"--proxy-bypass-list=localhost;*.localhost;127.0.0.1;[::1]",
			"--disable-quic",
		)
	}
	args = append(args,
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		"about:blank",
	)
	return args
}

// nativeBrowserForEnv returns the Agent's running Chrome for the given
// isolated browser environment, or starts it. Only calls in that Agent+env
// browser lane start it, so one pair never starts two; m.mu guards just the
// table, and a start does not hold up other Agents or environments.
func (m *Manager) nativeBrowserForEnv(ctx context.Context, agentID, rawEnvID string) (*nativeBrowser, error) {
	envID, err := normalizeBrowserEnvID(rawEnvID, true)
	if err != nil {
		return nil, err
	}
	mapKey := browserInstanceMapKey(agentID, envID)
	airgapOn := airgap.Enabled()

	// Validate custom environment existence under its lifecycle read lock
	// before creating any profile directory so deleted environments can never
	// be silently recreated on disk.
	var envLock *sync.RWMutex
	lockEnv := func() error {
		if envID == DefaultBrowserEnvironmentID {
			return nil
		}
		if envLock == nil {
			envLock = m.browserEnvLifecycleLock(envID)
		}
		envLock.RLock()
		if !m.isBrowserEnvActive(envID) {
			envLock.RUnlock()
			return codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", envID)
		}
		return nil
	}
	unlockEnv := func() {
		if envLock != nil {
			envLock.RUnlock()
		}
	}

	if err := lockEnv(); err != nil {
		return nil, err
	}
	var replaceExisting *nativeBrowser
	m.mu.Lock()
	if existing := m.browsers[mapKey]; existing != nil {
		select {
		case <-existing.done:
			if err := existing.cleanupError(); err != nil {
				m.mu.Unlock()
				unlockEnv()
				return existing, err
			}
			delete(m.browsers, mapKey)
		default:
			if existing.airgapFenced == airgapOn {
				m.mu.Unlock()
				unlockEnv()
				return existing, nil
			}
			replaceExisting = existing
		}
	}
	m.mu.Unlock()
	if replaceExisting != nil {
		unlockEnv()
		if err := m.stopNativeBrowserByKey(mapKey, replaceExisting); err != nil {
			return replaceExisting, err
		}
		if err := lockEnv(); err != nil {
			return nil, err
		}
	}
	// This is a dedicated Agent profile, never the user's default Chrome
	// profile. Cua observes the same native window Playwright attaches to.
	executable := managedBrowserExecutable(m.env)
	if executable == "" {
		unlockEnv()
		return nil, errNoManagedBrowser
	}
	if err := checkBrowserDisplay(m.env); err != nil {
		unlockEnv()
		return nil, err
	}
	root := filepath.Join(m.options.StateDirectory, "computer-tools", "browser-profiles")
	if snap := snapProfileRoot(executable, environmentValue(m.env, "HOME")); snap != "" {
		root = snap
	}
	profile := nativeBrowserProfileDir(root, agentID, envID)
	if err := privatefs.EnsureDir(profile); err != nil {
		unlockEnv()
		return nil, err
	}
	if err := reclaimProfile(profile); err != nil {
		unlockEnv()
		return nil, codedError("BROWSER_UNAVAILABLE", err.Error())
	}
	portFile := filepath.Join(profile, "DevToolsActivePort")
	// A surviving Chrome from an earlier daemon must not be adopted using a
	// stale port file. Chrome exits its new launcher when the profile is owned;
	// only the live, newly owned process may publish a new discovery file.
	if err := os.Remove(portFile); err != nil && !errors.Is(err, os.ErrNotExist) {
		unlockEnv()
		return nil, err
	}
	processCtx, stop := context.WithCancel(context.Background())
	args := nativeBrowserLaunchArgs(profile, airgapOn)
	cmd := exec.Command(executable, args...)
	cmd.Env = m.env
	if runtime.GOOS == "linux" {
		// Unset DBUS_SESSION_BUS_ADDRESS for Agent Chrome on Linux so minimal
		// X11/Xvfb sessions without xdg-desktop-portal do not stall 25s on launch.
		cmd.Env = withoutEnvKey(m.env, "DBUS_SESSION_BUS_ADDRESS")
	}
	// Stdio stays on /dev/null. A pipe would stay open in Chrome's detached
	// crashpad handler and turn every clean stop into a WaitDelay error.
	browser := &nativeBrowser{agentID: agentID, envID: envID, profile: profile, airgapFenced: airgapOn, stop: stop, done: make(chan struct{})}
	m.registerLaunchingBrowser(browser, envID)
	go func() { browser.err = process.RunWindowed(processCtx, cmd, time.Second); close(browser.done) }()
	unlockEnv()
	defer m.unregisterLaunchingBrowser(browser)
	return m.awaitNativeBrowser(ctx, mapKey, browser, portFile)
}

// awaitNativeBrowser publishes the started browser, or retains a process
// whose stop is unconfirmed, under m.mu.
func (m *Manager) awaitNativeBrowser(ctx context.Context, agentID string, browser *nativeBrowser, portFile string) (*nativeBrowser, error) {
	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	for {
		select {
		case <-browser.done:
			err := codedError("BROWSER_UNAVAILABLE", "managed Chrome exited; close an older Computer-owned Chrome before retrying")
			if cleanupErr := browser.cleanupError(); cleanupErr != nil {
				m.publishBrowser(agentID, browser)
				return browser, errors.Join(err, cleanupErr)
			}
			return nil, err
		default:
		}
		data, err := os.ReadFile(portFile)
		lines := strings.Split(string(data), "\n")
		if err == nil && len(data) < 4096 && len(lines) >= 2 && strings.HasPrefix(lines[1], "/devtools/browser/") {
			port, parseErr := strconv.Atoi(lines[0])
			if parseErr == nil && port > 0 && port < 65536 {
				browser.endpoint = fmt.Sprintf("http://127.0.0.1:%d", port)
				browser.webSocketEndpoint = fmt.Sprintf("ws://127.0.0.1:%d%s", port, lines[1])
				request, _ := http.NewRequestWithContext(readyCtx, http.MethodGet, browser.endpoint+"/json/version", nil)
				response, requestErr := (&http.Client{Timeout: time.Second}).Do(request)
				if requestErr == nil {
					_ = response.Body.Close()
					if response.StatusCode == http.StatusOK {
						envID := browser.effectiveEnvID()
						if envID != DefaultBrowserEnvironmentID {
							envLock := m.browserEnvLifecycleLock(envID)
							envLock.RLock()
							if !m.isBrowserEnvActive(envID) {
								m.unregisterLaunchingBrowser(browser)
								envLock.RUnlock()
								_ = browser.close()
								return nil, codedErrorf("BROWSER_ENV_NOT_FOUND", "browser environment %q not found", envID)
							}
							_ = m.applyImportedCookiesToBrowser(readyCtx, envID, browser.endpoint)
							m.publishBrowser(agentID, browser)
							m.unregisterLaunchingBrowser(browser)
							envLock.RUnlock()
							return browser, nil
						}
						_ = m.applyImportedCookiesToBrowser(readyCtx, envID, browser.endpoint)
						m.publishBrowser(agentID, browser)
						return browser, nil
					}
				}
			}
		}
		select {
		case <-readyCtx.Done():
			err := codedError("BROWSER_UNAVAILABLE", "managed Chrome did not become ready")
			if cleanupErr := browser.close(); cleanupErr != nil {
				m.publishBrowser(agentID, browser)
				return browser, errors.Join(err, cleanupErr)
			}
			return nil, err
		case <-time.After(100 * time.Millisecond):
		}
	}
}

func (m *Manager) publishBrowser(agentID string, browser *nativeBrowser) {
	m.mu.Lock()
	m.browsers[agentID] = browser
	m.mu.Unlock()
}

// SnapProfileRoot returns where a Snap browser keeps profiles under folder.
// Snap confinement denies hidden folders in the home folder, so Chromium
// requires a path under ~/snap/<bin>/common/<folder>.
func SnapProfileRoot(executable, home, folder string) string {
	if filepath.Dir(executable) != "/snap/bin" || home == "" || folder == "" {
		return ""
	}
	return filepath.Join(home, "snap", filepath.Base(executable), "common", folder)
}

// snapProfileRoot returns where a Snap browser keeps Agent profiles.
func snapProfileRoot(executable, home string) string {
	return SnapProfileRoot(executable, home, "linger-browser-profiles")
}

// stopNativeBrowser stops an Agent's Chrome. A later call for the Agent
// starts a new one with the same profile.
func (m *Manager) stopNativeBrowser(agentID string, browser *nativeBrowser) error {
	return m.stopNativeBrowserByKey(browserInstanceMapKey(agentID, browser.effectiveEnvID()), browser)
}

func (m *Manager) stopNativeBrowserByKey(mapKey string, browser *nativeBrowser) error {
	if err := browser.close(); err != nil {
		return err
	}
	m.mu.Lock()
	if m.browsers[mapKey] == browser {
		delete(m.browsers, mapKey)
	}
	m.mu.Unlock()
	return nil
}

func (b *nativeBrowser) close() error {
	if b == nil {
		return nil
	}
	select {
	case <-b.done:
		return b.cleanupError()
	default:
	}
	// A process-group signal can kill Chrome's Network Service before its
	// Cookie store flushes. Ask the owned browser to exit first, then retain
	// the original whole-tree termination and ten-second cleanup boundary.
	ctx, cancel := context.WithTimeout(context.Background(), nativeBrowserCloseLimit)
	defer cancel()
	graceful, stopGraceful := context.WithTimeout(ctx, nativeBrowserGracefulCloseLimit)
	b.closeGracefully(graceful)
	stopGraceful()
	select {
	case <-b.done:
		return b.cleanupError()
	default:
	}
	if b.stop != nil {
		b.stop()
	}
	select {
	case <-b.done:
		return b.cleanupError()
	case <-ctx.Done():
		return mcpproxy.ErrCleanupUnconfirmed
	}
}

func (b *nativeBrowser) closeGracefully(ctx context.Context) {
	if b.webSocketEndpoint == "" {
		return
	}
	// Keep the startup-owned browser path. Never rediscover or adopt a browser
	// at shutdown using a port file that another process may have replaced.
	socket, _, err := (&websocket.Dialer{}).DialContext(ctx, b.webSocketEndpoint, nil) //nolint:bodyclose // gorilla/websocket documents that the handshake response body needs no Close
	if err != nil {
		return
	}
	defer socket.Close()
	deadline, _ := ctx.Deadline()
	_ = socket.SetWriteDeadline(deadline)
	if socket.WriteJSON(map[string]any{"id": 1, "method": "Browser.close"}) != nil {
		return
	}
	// Neither a CDP acknowledgment nor a closed socket is an exit receipt.
	select {
	case <-b.done:
	case <-ctx.Done():
	}
}

// Read only after done closes: Run reports success only after its whole-tree
// check. A nonzero process exit also has that check; other errors may not.
func (b *nativeBrowser) cleanupError() error {
	if b.err == nil || errors.Is(b.err, context.Canceled) {
		return nil
	}
	var exited *exec.ExitError
	if errors.As(b.err, &exited) {
		return nil
	}
	return errors.Join(mcpproxy.ErrCleanupUnconfirmed, b.err)
}

func writePrivateLocalToolsFile(path string, data []byte) error {
	if err := privatefs.EnsureDir(filepath.Dir(path)); err != nil {
		return err
	}
	return privatefs.WriteFile(path, data, false)
}
