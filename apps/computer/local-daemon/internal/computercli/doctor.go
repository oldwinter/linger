package computercli

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdr"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/serviceinstall"
)

// productNodeVersion is the bundled Node that runs the teamhub CLI and the
// managed Computer tools.
const productNodeVersion = "26.5.0"

// doctorCheck is one doctor line; JSON keeps this field order.
type doctorCheck struct {
	Name     string `json:"name"`
	Category string `json:"category"`
	Status   string `json:"status"`
	Detail   string `json:"detail"`
}

type doctorReport struct {
	Version int           `json:"version"`
	OK      bool          `json:"ok"`
	Checks  []doctorCheck `json:"checks"`
}

func (c *cli) runDoctor(ctx context.Context, parsed command) (doctorReport, error) {
	checks := []doctorCheck{c.deps.productRuntime()}
	config := inspectComputerConfig(parsed.configPath, c.deps.environment, c.command)
	checks = append(checks, config.configCheck, config.credentialCheck)
	if config.configCheck.Status == "fail" {
		return doctorReport{Version: 1, OK: false, Checks: checks}, nil
	}
	stateCheck := inspectStateDirectory(config.stateDirectory)
	checks = append(checks, stateCheck)
	checks = append(checks, c.deps.probeGateway(ctx, config.gatewayURL))
	checks = append(checks, c.deps.inspectDaemon(ctx, config.stateDirectory))
	configuredPaths := parsed.runtimePaths
	if configuredPaths == nil {
		configuredPaths = config.runtimePaths
	}
	environment := c.deps.environment
	if config.codexHome != "" {
		environment = withVariable(environment, "CODEX_HOME", config.codexHome)
	}
	environment = managedRuntimeEnvironment(environment, config.localModelsStateDir)
	tempBase := ""
	if stateCheck.Status == "pass" {
		tempBase = filepath.Join(config.stateDirectory, "operation-tmp")
	}
	diagnostics, err := c.deps.diagnoseRuntimes(ctx, runtimeRequest{
		configuredPaths:     configuredPaths,
		environment:         environment,
		tempBase:            tempBase,
		localModelsStateDir: config.localModelsStateDir,
	}, config.enabledRuntimes)
	if err != nil {
		return doctorReport{}, err
	}
	anyAvailable := false
	for _, diagnostic := range diagnostics {
		anyAvailable = anyAvailable || (diagnostic.Available && diagnostic.Status == "ready")
	}
	enabled := config.enabledRuntimes
	if enabled == nil {
		enabled = runtimeTypes
	}
	for _, runtimeType := range enabled {
		var found *runtimeDiagnostic
		for index := range diagnostics {
			if diagnostics[index].Type == runtimeType {
				found = &diagnostics[index]
			}
		}
		available := found != nil && found.Available && found.Status == "ready"
		check := doctorCheck{Name: "runtime:" + runtimeType, Category: categoryRuntimeUnavailable}
		if available || (found != nil && found.ExecutablePath != "") {
			check.Category = categoryCapabilityProbe
		}
		switch {
		case available:
			check.Status = "pass"
		case anyAvailable:
			check.Status = "warn"
		default:
			check.Status = "fail"
		}
		switch {
		case available:
			version := ""
			if found.Version != "" {
				version = " (" + found.Version + ")"
			}
			check.Detail = found.ExecutablePath + version + "; Runtime preflight passed; remote model access not verified"
		case found != nil && found.ErrorMessage != "":
			check.Detail = found.ErrorMessage
		default:
			check.Detail = "Runtime was not diagnosed"
		}
		checks = append(checks, check)
	}
	if config.enrollmentCheck != nil {
		checks = append(checks, *config.enrollmentCheck)
	}
	return doctorReport{Version: 1, OK: allPass(checks), Checks: checks}, nil
}

func allPass(checks []doctorCheck) bool {
	for _, check := range checks {
		if check.Status == "fail" {
			return false
		}
	}
	return true
}

func formatDoctorReport(report doctorReport) string {
	lines := make([]string, 0, len(report.Checks))
	for _, check := range report.Checks {
		status := "FAIL"
		switch check.Status {
		case "pass":
			status = "PASS"
		case "warn":
			status = "WARN"
		case "info":
			status = "INFO"
		}
		lines = append(lines, status+"\t"+check.Name+"\t"+check.Detail)
	}
	return strings.Join(lines, "\n") + "\n"
}

// bundledNodeCheck reports the Node runtime installed beside this CLI.
func bundledNodeCheck() doctorCheck {
	found := "none"
	if executable, err := os.Executable(); err == nil {
		node := filepath.Join(filepath.Dir(filepath.Dir(executable)), "runtime", "bin", "node")
		if strings.HasSuffix(strings.ToLower(executable), ".exe") {
			node += ".exe"
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		command := exec.CommandContext(ctx, node, "--version")
		process.HideWindow(command)
		if output, err := command.Output(); err == nil {
			found = strings.TrimPrefix(strings.TrimSpace(string(output)), "v")
		}
	}
	return productRuntimeCheck(found)
}

func productRuntimeCheck(version string) doctorCheck {
	if version == productNodeVersion {
		return doctorCheck{Name: "product-runtime", Category: categoryConfiguration, Status: "pass", Detail: "Bundled Node " + version}
	}
	return doctorCheck{Name: "product-runtime", Category: categoryConfiguration, Status: "fail", Detail: "Bundled Node " + productNodeVersion + " is required; found " + version}
}

func inspectStateDirectory(stateDirectory string) doctorCheck {
	if err := privatefs.CheckPath(stateDirectory, "directory", true); err != nil {
		detail := "State directory must be an owner-only directory"
		if errors.Is(err, os.ErrNotExist) {
			detail = err.Error()
		}
		return doctorCheck{Name: "state-directory", Category: categoryConfiguration, Status: "fail", Detail: detail}
	}
	return doctorCheck{Name: "state-directory", Category: categoryConfiguration, Status: "pass", Detail: stateDirectory}
}

func inspectDaemonHealth(ctx context.Context, client controlClient, commandName string) doctorCheck {
	status, err := client.Status(ctx)
	if err != nil {
		if unavailable(err) {
			return doctorCheck{Name: "daemon", Category: categoryDaemonLifecycle, Status: "warn", Detail: "Computer daemon is stopped"}
		}
		return doctorCheck{Name: "daemon", Category: categoryDaemonLifecycle, Status: "fail", Detail: err.Error()}
	}
	switch state, _ := status.string("gateway_state"); state {
	case "authentication-failed":
		return doctorCheck{
			Name: "daemon", Category: categoryCredential, Status: "fail",
			Detail: fmt.Sprintf("Gateway rejected this enrollment. If the server-side Computer was deleted, run %s doctor --prune, then %s login", commandName, commandName),
		}
	case "identity-conflict":
		return doctorCheck{
			Name: "daemon", Category: categoryCredential, Status: "fail",
			Detail: fmt.Sprintf("This computer's Daemon Identity is already bound to another Computer registration. Run %s doctor --prune to reset local state", commandName),
		}
	case "upgrade-required":
		return doctorCheck{
			Name: "daemon", Category: categoryConfiguration, Status: "fail",
			Detail: "Agent Service requires a newer Local Computer. Wait for active runs to finish, then rerun the Linger Computer installer",
		}
	}
	return doctorCheck{Name: "daemon", Category: categoryDaemonLifecycle, Status: "pass", Detail: "running pid=" + status.textOr("pid", "unknown")}
}

func probeGatewayNetwork(ctx context.Context, encoded string) doctorCheck {
	parsed, err := url.Parse(encoded)
	if err != nil {
		return doctorCheck{Name: "gateway-network", Category: categoryNetwork, Status: "fail", Detail: "Gateway is unreachable"}
	}
	port := parsed.Port()
	if port == "" {
		port = "80"
		if parsed.Scheme == "wss" {
			port = "443"
		}
	}
	host := parsed.Hostname()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	address := net.JoinHostPort(host, port)
	var connection net.Conn
	if parsed.Scheme == "wss" {
		connection, err = (&tls.Dialer{Config: &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}}).DialContext(ctx, "tcp", address)
	} else {
		connection, err = (&net.Dialer{}).DialContext(ctx, "tcp", address)
	}
	if err != nil {
		detail := err.Error()
		if errors.Is(err, context.DeadlineExceeded) {
			detail = "timed out"
		}
		return doctorCheck{Name: "gateway-network", Category: categoryNetwork, Status: "fail", Detail: detail}
	}
	_ = connection.Close()
	return doctorCheck{Name: "gateway-network", Category: categoryNetwork, Status: "pass", Detail: host + ":" + port + " reachable"}
}

// inspectHerdr reports herdr, an optional integration: Another Me hears the
// coding agents it runs and can answer a blocked one. Without herdr on the
// terminal PATH there is no line at all.
func inspectHerdr(ctx context.Context, environment map[string]string) (doctorCheck, bool) {
	installation, ok := herdr.Locate(provider.TerminalEnvironment(ctx, environment))
	if !ok {
		return doctorCheck{}, false
	}
	return herdrCheck(installation, installation.Version(ctx), installation.Running()), true
}

func herdrCheck(installation herdr.Installation, version string, running bool) doctorCheck {
	found := "herdr"
	if version != "" {
		found += " " + version
	}
	detail := found + " at " + installation.Executable + "; Another Me hears its blocked and finished agents through " + installation.Socket
	if !running {
		detail = found + " at " + installation.Executable + "; its server is not running at " + installation.Socket + ", so there are no agents to hear yet"
	}
	return doctorCheck{Name: "herdr", Category: categoryConfiguration, Status: "pass", Detail: detail}
}

// inspectHerdrCore reports herdr-core (hc), an optional cross-platform terminal
// runtime integration. Without hc or herdr-core on the terminal PATH there is
// no line at all; probing status never starts a stopped core.
func inspectHerdrCore(ctx context.Context, environment map[string]string) (doctorCheck, bool) {
	installation, ok := herdrcore.Locate(provider.TerminalEnvironment(ctx, environment))
	if !ok {
		return doctorCheck{}, false
	}
	version := installation.Version(ctx)
	status, _ := installation.ProbeStatus(ctx)
	return herdrCoreCheck(installation, version, status), true
}

func herdrCoreCheck(installation herdrcore.Installation, version string, status *herdrcore.StatusResult) doctorCheck {
	found := "herdr-core"
	if version != "" {
		found += " " + version
	} else if status != nil && status.Version != "" {
		found += " " + status.Version
	}
	endpoint := "via hc connect (session " + installation.Session + ")"
	if installation.Transport == herdrcore.TransportUnixSocket && installation.Socket != "" {
		endpoint = "through " + installation.Socket
	}
	if status != nil {
		detail := fmt.Sprintf("%s at %s; core running %s (live=%d finished=%d)", found, installation.Executable, endpoint, status.Live, status.Finished)
		return doctorCheck{Name: "herdr-core", Category: categoryConfiguration, Status: "pass", Detail: detail}
	}
	if installation.Transport == herdrcore.TransportUnixSocket && installation.Socket != "" {
		detail := found + " at " + installation.Executable + "; its server is not running at " + installation.Socket + ", so there are no terminals to watch yet"
		return doctorCheck{Name: "herdr-core", Category: categoryConfiguration, Status: "pass", Detail: detail}
	}
	detail := found + " at " + installation.Executable + "; its server is not running for session " + installation.Session + ", so there are no terminals to watch yet"
	return doctorCheck{Name: "herdr-core", Category: categoryConfiguration, Status: "pass", Detail: detail}
}

// inspectDaemonService reports whether the always-on OS service for the daemon
// is installed and healthy. It never fails doctor when uninstalled; instead it
// emits an info-level check and only warns when an installed unit is inactive,
// missing its binary, or lacks Linux systemd user lingering.
func inspectDaemonService(ctx context.Context, goos, homeDirectory string, environment map[string]string, runner serviceinstall.Runner, commandName string) (doctorCheck, bool) {
	opts := serviceinstall.Options{
		Platform:    goos,
		HomeDir:     homeDirectory,
		Environment: environment,
		Runner:      runner,
	}
	if goos != serviceinstall.PlatformDarwin && goos != serviceinstall.PlatformLinux {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "info",
			Detail:   fmt.Sprintf("Always-on OS service automation is not enabled on %s; run %s service install --dry-run to preview a Task Scheduler XML manifest", goos, commandName),
		}, true
	}
	exists, unitPath, err := serviceinstall.UnitFileExists(opts)
	if err != nil {
		return doctorCheck{}, false
	}
	if !exists {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "info",
			Detail:   fmt.Sprintf("Always-on OS service is not installed (%s); run %s service install to keep the daemon running across reboots", unitPath, commandName),
		}, true
	}
	status, err := serviceinstall.Status(ctx, opts)
	if err != nil {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "warn",
			Detail:   fmt.Sprintf("Always-on OS service at %s could not be queried: %v", unitPath, err),
		}, true
	}
	return serviceDoctorCheck(status, commandName), true
}

func serviceDoctorCheck(status serviceinstall.StatusResult, commandName string) doctorCheck {
	if !status.Supported {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "info",
			Detail:   fmt.Sprintf("Always-on OS service automation is not enabled on %s; run %s service install --dry-run to preview a manifest", status.Platform, commandName),
		}
	}
	if !status.Installed {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "info",
			Detail:   fmt.Sprintf("Always-on OS service is not installed (%s); run %s service install to keep the daemon running across reboots", status.UnitPath, commandName),
		}
	}
	if status.BinaryPath != "" && !status.BinaryExists {
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "warn",
			Detail:   fmt.Sprintf("Service %s (%s) points to missing binary %s; rerun %s service install --force", status.Label, status.UnitPath, status.BinaryPath, commandName),
		}
	}
	if status.Active {
		pidSuffix := ""
		if status.PID > 0 {
			pidSuffix = fmt.Sprintf(" (pid=%d)", status.PID)
		}
		if status.Platform == serviceinstall.PlatformLinux && status.LingerEnabled != nil && !*status.LingerEnabled {
			return doctorCheck{
				Name:     "service",
				Category: categoryDaemonLifecycle,
				Status:   "warn",
				Detail:   fmt.Sprintf("Service %s is active%s at %s, but systemd user lingering is disabled; run loginctl enable-linger so the daemon survives SSH logout", status.Label, pidSuffix, status.UnitPath),
			}
		}
		return doctorCheck{
			Name:     "service",
			Category: categoryDaemonLifecycle,
			Status:   "pass",
			Detail:   fmt.Sprintf("Service %s is installed and active%s at %s", status.Label, pidSuffix, status.UnitPath),
		}
	}
	return doctorCheck{
		Name:     "service",
		Category: categoryDaemonLifecycle,
		Status:   "warn",
		Detail:   fmt.Sprintf("Service %s is installed at %s but not active (state=%s); run %s service restart", status.Label, status.UnitPath, status.State, commandName),
	}
}

// playwrightExtensionID identifies the Playwright Extension in Chrome profiles.
const playwrightExtensionID = "mmlmfjhmonkocbjadbfplnigmagldckm"

// inspectBrowserMode reports whether Chrome and the Playwright Extension are
// present; the browser connection itself lives in the Daemon's private store.
func inspectBrowserMode(homeDirectory string, environment map[string]string, goos string) doctorCheck {
	check := func(status, detail string) doctorCheck {
		return doctorCheck{Name: "browser", Category: categoryConfiguration, Status: status, Detail: detail}
	}
	userData := ""
	switch goos {
	case "darwin":
		userData = filepath.Join(homeDirectory, "Library", "Application Support", "Google", "Chrome")
	case "windows":
		if local := environmentValue(environment, "LOCALAPPDATA"); local != "" {
			userData = filepath.Join(local, "Google", "Chrome", "User Data")
		}
	default:
		return check("pass", "Browser tools use the Chrome inside each Agent desktop on this Computer")
	}
	env := []string{"HOME=" + homeDirectory}
	for name, value := range environment {
		if !strings.EqualFold(name, "HOME") {
			env = append(env, name+"="+value)
		}
	}
	executables, edgeExecutables := localtools.BrowserCandidates(goos, env)
	if !anyFile(executables) {
		if anyFile(edgeExecutables) {
			return check("pass", "Google Chrome is not installed; Agents use a dedicated Microsoft Edge profile without your sign-ins. Install Google Chrome to connect your everyday browser")
		}
		return check("warn", "Neither Google Chrome nor Microsoft Edge is installed, so browser tools are unavailable; desktop and file tools are unaffected")
	}
	for _, extensionID := range localtools.LingerExtensionIDs() {
		if profiles := profilesWithExtension(userData, extensionID); len(profiles) > 0 {
			return check("pass", "Google Chrome found; the Linger Browser Bridge extension is installed in "+strings.Join(profiles, ", ")+". Connect your everyday Chrome from a Room chat with Connect my browser")
		}
	}
	if profiles := profilesWithExtension(userData, playwrightExtensionID); len(profiles) > 0 {
		return check("pass", "Google Chrome found; the Playwright Extension is installed in "+strings.Join(profiles, ", ")+". Connect your everyday Chrome from a Room chat with Connect my browser")
	}
	return check("pass", "Google Chrome found; Agents use a dedicated Chrome profile without your sign-ins. To reuse your signed-in Chrome, choose Connect my browser in a Room chat")
}

func anyFile(paths []string) bool {
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return true
		}
	}
	return false
}

func profilesWithExtension(root, extensionID string) []string {
	if root == "" {
		return nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var found []string
	for _, entry := range entries {
		if localtools.ExtensionInstalledInProfile(root, entry.Name(), extensionID) {
			found = append(found, entry.Name())
		}
	}
	sort.Strings(found)
	return found
}

func environmentValue(environment map[string]string, name string) string {
	for key, value := range environment {
		if strings.EqualFold(key, name) {
			return value
		}
	}
	return ""
}

func withVariable(environment map[string]string, key, value string) map[string]string {
	result := make(map[string]string, len(environment)+1)
	for name, current := range environment {
		result[name] = current
	}
	result[key] = value
	return result
}
