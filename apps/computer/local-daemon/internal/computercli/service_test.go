package computercli

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/serviceinstall"
)

type mockServiceRunner struct {
	calls   []string
	handler func(name string, args []string) (serviceinstall.CommandResult, error)
}

func (m *mockServiceRunner) Run(_ context.Context, name string, args ...string) (serviceinstall.CommandResult, error) {
	m.calls = append(m.calls, name+" "+strings.Join(args, " "))
	if m.handler != nil {
		return m.handler(name, args)
	}
	return serviceinstall.CommandResult{}, nil
}

func createFakeDaemonBinary(t *testing.T, dir string) string {
	t.Helper()
	name := "linger-computer-daemon"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestServiceArgumentParsing(t *testing.T) {
	root := t.TempDir()
	work := filepath.Join(root, "work")
	opts := parseOptions{
		goos:             "linux",
		environment:      map[string]string{},
		homeDirectory:    filepath.Join(root, "home"),
		hostName:         "vps-01",
		workingDirectory: work,
		commandName:      "linger-computer",
	}

	parsed, err := parseArguments([]string{
		"service", "install",
		"--dry-run", "--json", "--force", "--keep-awake",
		"--label", "com.lingerx.custom",
		"--state-dir", "custom-state",
		"--binary", "bin/daemon",
	}, opts)
	if err != nil {
		t.Fatalf("parse service install: %v", err)
	}
	if parsed.name != "service-install" || !parsed.serviceDryRun || !parsed.json || !parsed.serviceForce || !parsed.serviceKeepAwake ||
		parsed.serviceLabel != "com.lingerx.custom" ||
		parsed.serviceStateDir != filepath.Join(work, "custom-state") ||
		parsed.serviceBinary != filepath.Join(work, "bin", "daemon") {
		t.Fatalf("parsed install = %+v", parsed)
	}

	parsed, err = parseArguments([]string{"service", "uninstall", "--json", "--label", "linger-custom"}, opts)
	if err != nil || parsed.name != "service-uninstall" || !parsed.json || parsed.serviceLabel != "linger-custom" {
		t.Fatalf("parsed uninstall = %+v err=%v", parsed, err)
	}

	parsed, err = parseArguments([]string{"service", "status", "--json", "--label", "linger-custom", "--state-dir", "alt"}, opts)
	if err != nil || parsed.name != "service-status" || !parsed.json || parsed.serviceLabel != "linger-custom" || parsed.serviceStateDir != filepath.Join(work, "alt") {
		t.Fatalf("parsed status = %+v err=%v", parsed, err)
	}

	parsed, err = parseArguments([]string{"service", "restart", "--json", "--label", "linger-custom"}, opts)
	if err != nil || parsed.name != "service-restart" || !parsed.json || parsed.serviceLabel != "linger-custom" {
		t.Fatalf("parsed restart = %+v err=%v", parsed, err)
	}

	// Reject unknown subcommands, duplicate flags, missing values, passthrough args, and --token.
	badArgs := [][]string{
		{"service", "bogus"},
		{"service", "install", "--dry-run", "--dry-run"},
		{"service", "install", "--label"},
		{"service", "install", "--", "extra"},
		{"service", "install", "--token", "secret"},
		{"service", "uninstall", "extra"},
		{"service", "status", "--force"},
		{"service", "restart", "--dry-run"},
	}
	for _, args := range badArgs {
		if _, err := parseArguments(args, opts); err == nil {
			t.Fatalf("expected error for %v", args)
		}
	}
}

func TestServiceCLIDarwinLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX LaunchAgent lifecycle test runs on Unix")
	}
	f := newFixture(t)
	f.deps.goos = serviceinstall.PlatformDarwin
	f.daemonBinaryPath = createFakeDaemonBinary(t, f.root)
	runner := &mockServiceRunner{}
	f.serviceRunner = runner

	// Invalid label fails with usage exit code 2.
	if code := f.run("service", "install", "--label", "../evil", "--config", f.configPath); code != 2 {
		t.Fatalf("invalid label exit=%d stderr=%s", code, f.stderr.String())
	}

	// Dry-run renders plist without invoking launchctl or writing disk.
	f.clear()
	if code := f.run("service", "install", "--dry-run", "--label", "com.lingerx.test-cli", "--keep-awake", "--config", f.configPath); code != 0 {
		t.Fatalf("dry-run exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "Dry run (no files written; OS supervisor not invoked).")
	contains(t, f.stdout.String(), "<string>/usr/bin/caffeinate</string>")
	if len(runner.calls) != 0 {
		t.Fatalf("dry-run called runner: %v", runner.calls)
	}

	// Live install --json writes plist and loads LaunchAgent.
	f.clear()
	if code := f.run("service", "install", "--json", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("install exit=%d stderr=%s", code, f.stderr.String())
	}
	installJSON := decodeJSON(t, f.stdout.String())
	if installJSON["version"] != float64(1) || installJSON["action"] != "install" || installJSON["installed"] != true {
		t.Fatalf("install json = %v", installJSON)
	}

	// Re-installing without --force fails with configuration exit code 10.
	f.clear()
	if code := f.run("service", "install", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 10 {
		t.Fatalf("duplicate install exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stderr.String(), "--force")

	// Status --json reports installed, active, PID.
	runner.handler = func(name string, args []string) (serviceinstall.CommandResult, error) {
		if name == "launchctl" && len(args) > 0 && args[0] == "print" {
			return serviceinstall.CommandResult{Stdout: "\tstate = running\n\tpid = 7777\n"}, nil
		}
		return serviceinstall.CommandResult{}, nil
	}
	f.clear()
	if code := f.run("service", "status", "--json", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("status json exit=%d stderr=%s", code, f.stderr.String())
	}
	statusJSON := decodeJSON(t, f.stdout.String())
	if statusJSON["installed"] != true || statusJSON["active"] != true || statusJSON["pid"] != float64(7777) {
		t.Fatalf("status json = %v", statusJSON)
	}

	// Status text prints human-readable rows.
	f.clear()
	if code := f.run("service", "status", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("status text exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "Installed   Yes\n")
	contains(t, f.stdout.String(), "Active      Yes\n")
	contains(t, f.stdout.String(), "PID         7777\n")

	// Restart --json invokes launchctl kickstart -k.
	runner.handler = nil
	f.clear()
	if code := f.run("service", "restart", "--json", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("restart exit=%d stderr=%s", code, f.stderr.String())
	}
	restartJSON := decodeJSON(t, f.stdout.String())
	if restartJSON["restarted"] != true || restartJSON["action"] != "restart" {
		t.Fatalf("restart json = %v", restartJSON)
	}

	// Uninstall removes plist and second uninstall is idempotent.
	f.clear()
	if code := f.run("service", "uninstall", "--json", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("uninstall exit=%d stderr=%s", code, f.stderr.String())
	}
	unJSON := decodeJSON(t, f.stdout.String())
	if unJSON["was_installed"] != true || unJSON["removed"] != true {
		t.Fatalf("uninstall json = %v", unJSON)
	}

	runner.handler = func(string, []string) (serviceinstall.CommandResult, error) {
		return serviceinstall.CommandResult{Stderr: "Could not find service", ExitCode: 113}, errors.New("exit 113")
	}
	f.clear()
	if code := f.run("service", "uninstall", "--label", "com.lingerx.test-cli", "--config", f.configPath); code != 0 {
		t.Fatalf("second uninstall exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "already uninstalled")
}

func TestServiceCLILinuxHeadlessLingerGuidance(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX systemd lifecycle test runs on Unix")
	}
	f := newFixture(t)
	f.deps.goos = serviceinstall.PlatformLinux
	f.deps.environment["USER"] = "ops"
	f.daemonBinaryPath = createFakeDaemonBinary(t, f.root)
	f.serviceRunner = &mockServiceRunner{
		handler: func(name string, args []string) (serviceinstall.CommandResult, error) {
			if name == "loginctl" {
				return serviceinstall.CommandResult{Stdout: "no\n"}, nil
			}
			if name == "systemctl" && len(args) >= 2 && args[1] == "is-active" {
				return serviceinstall.CommandResult{Stdout: "active\n"}, nil
			}
			if name == "systemctl" && len(args) >= 2 && args[1] == "show" {
				return serviceinstall.CommandResult{Stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=2048\nUnitFileState=enabled\n"}, nil
			}
			return serviceinstall.CommandResult{}, nil
		},
	}

	if code := f.run("service", "install", "--label", "linger-vps", "--config", f.configPath); code != 0 {
		t.Fatalf("linux install exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "Linger      disabled\n")
	contains(t, f.stdout.String(), "loginctl enable-linger ops")

	f.clear()
	if code := f.run("service", "status", "--json", "--label", "linger-vps", "--config", f.configPath); code != 0 {
		t.Fatalf("linux status exit=%d stderr=%s", code, f.stderr.String())
	}
	var payload struct {
		Version int `json:"version"`
		serviceinstall.StatusResult
	}
	if err := json.Unmarshal([]byte(f.stdout.String()), &payload); err != nil {
		t.Fatalf("unmarshal status: %v", err)
	}
	if !payload.Installed || !payload.Active || payload.PID != 2048 || payload.LingerStatus != "disabled" {
		t.Fatalf("unexpected linux status payload: %+v", payload)
	}
}

func TestServiceCLIWindowsGracefulHandling(t *testing.T) {
	f := newFixture(t)
	f.deps.goos = serviceinstall.PlatformWindows
	if runtime.GOOS != "windows" {
		f.deps.homeDirectory = `C:\Users\Alice`
	}

	// Status always exits 0 and explains Windows support clearly.
	if code := f.run("service", "status", "--json", "--config", f.configPath); code != 0 {
		t.Fatalf("windows status exit=%d stderr=%s", code, f.stderr.String())
	}
	statusJSON := decodeJSON(t, f.stdout.String())
	if statusJSON["platform"] != "windows" || statusJSON["supported"] != false || statusJSON["state"] != "unsupported" {
		t.Fatalf("windows status json = %v", statusJSON)
	}

	// Uninstall and restart return configuration exit code 10 with guidance.
	f.clear()
	if code := f.run("service", "uninstall", "--config", f.configPath); code != 10 {
		t.Fatalf("windows uninstall exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stderr.String(), "schtasks")

	f.clear()
	if code := f.run("service", "restart", "--config", f.configPath); code != 10 {
		t.Fatalf("windows restart exit=%d stderr=%s", code, f.stderr.String())
	}

	if runtime.GOOS == "windows" {
		f.daemonBinaryPath = createFakeDaemonBinary(t, f.root)
		f.clear()
		if code := f.run("service", "install", "--dry-run", "--json", "--config", f.configPath); code != 0 {
			t.Fatalf("windows dry-run exit=%d stderr=%s", code, f.stderr.String())
		}
		dryJSON := decodeJSON(t, f.stdout.String())
		manifest, _ := dryJSON["manifest"].(string)
		if !strings.Contains(manifest, "<LogonTrigger>") {
			t.Fatalf("windows manifest missing LogonTrigger: %s", manifest)
		}
	}
}

func TestDoctorServiceCheckStates(t *testing.T) {
	// Pure unit coverage of every serviceDoctorCheck state (runs on all OSes).
	lingerFalse := false
	lingerTrue := true
	cases := []struct {
		name       string
		status     serviceinstall.StatusResult
		wantStatus string
		wantSubstr string
	}{
		{
			name:       "unsupported_windows",
			status:     serviceinstall.StatusResult{Platform: serviceinstall.PlatformWindows, Supported: false},
			wantStatus: "info",
			wantSubstr: "--dry-run",
		},
		{
			name:       "not_installed_info",
			status:     serviceinstall.StatusResult{Platform: serviceinstall.PlatformDarwin, Supported: true, Installed: false, UnitPath: "/Users/a/Library/LaunchAgents/com.lingerx.computer-daemon.plist"},
			wantStatus: "info",
			wantSubstr: "not installed",
		},
		{
			name: "broken_binary_warn",
			status: serviceinstall.StatusResult{
				Platform:     serviceinstall.PlatformDarwin,
				Supported:    true,
				Installed:    true,
				Label:        serviceinstall.DefaultDarwinLabel,
				UnitPath:     "/Users/a/Library/LaunchAgents/com.lingerx.computer-daemon.plist",
				BinaryPath:   "/deleted/linger-computer-daemon",
				BinaryExists: false,
			},
			wantStatus: "warn",
			wantSubstr: "missing binary /deleted/linger-computer-daemon",
		},
		{
			name: "active_darwin_pass",
			status: serviceinstall.StatusResult{
				Platform:     serviceinstall.PlatformDarwin,
				Supported:    true,
				Installed:    true,
				Active:       true,
				PID:          1234,
				Label:        serviceinstall.DefaultDarwinLabel,
				UnitPath:     "/Users/a/Library/LaunchAgents/com.lingerx.computer-daemon.plist",
				BinaryPath:   "/usr/local/bin/linger-computer-daemon",
				BinaryExists: true,
			},
			wantStatus: "pass",
			wantSubstr: "pid=1234",
		},
		{
			name: "active_linux_without_linger_warn",
			status: serviceinstall.StatusResult{
				Platform:      serviceinstall.PlatformLinux,
				Supported:     true,
				Installed:     true,
				Active:        true,
				PID:           5678,
				Label:         serviceinstall.DefaultLinuxLabel,
				UnitPath:      "/home/a/.config/systemd/user/linger-computer.service",
				BinaryPath:    "/usr/local/bin/linger-computer-daemon",
				BinaryExists:  true,
				LingerEnabled: &lingerFalse,
			},
			wantStatus: "warn",
			wantSubstr: "loginctl enable-linger",
		},
		{
			name: "active_linux_with_linger_pass",
			status: serviceinstall.StatusResult{
				Platform:      serviceinstall.PlatformLinux,
				Supported:     true,
				Installed:     true,
				Active:        true,
				PID:           5678,
				Label:         serviceinstall.DefaultLinuxLabel,
				UnitPath:      "/home/a/.config/systemd/user/linger-computer.service",
				BinaryPath:    "/usr/local/bin/linger-computer-daemon",
				BinaryExists:  true,
				LingerEnabled: &lingerTrue,
			},
			wantStatus: "pass",
			wantSubstr: "installed and active",
		},
		{
			name: "installed_inactive_warn",
			status: serviceinstall.StatusResult{
				Platform:     serviceinstall.PlatformDarwin,
				Supported:    true,
				Installed:    true,
				Active:       false,
				State:        "inactive",
				Label:        serviceinstall.DefaultDarwinLabel,
				UnitPath:     "/Users/a/Library/LaunchAgents/com.lingerx.computer-daemon.plist",
				BinaryPath:   "/usr/local/bin/linger-computer-daemon",
				BinaryExists: true,
			},
			wantStatus: "warn",
			wantSubstr: "not active",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			check := serviceDoctorCheck(tc.status, "linger-computer")
			if check.Name != "service" || check.Status != tc.wantStatus || !strings.Contains(check.Detail, tc.wantSubstr) {
				t.Fatalf("got %+v, want status=%q substr=%q", check, tc.wantStatus, tc.wantSubstr)
			}
		})
	}
}

func TestDoctorIntegratesInspectDaemonService(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX doctor integration test runs on Unix")
	}
	f := newFixture(t)
	// Nil out the fixture override so doctor executes real inspectDaemonService
	// against the isolated temp home directory.
	f.deps.inspectService = nil
	f.deps.goos = serviceinstall.PlatformDarwin
	runner := &mockServiceRunner{}
	f.serviceRunner = runner

	// Not installed -> INFO line, exit 0, and ZERO launchctl calls.
	if code := f.run("doctor", "--config", f.configPath); code != 0 {
		t.Fatalf("doctor exit=%d stdout=%s stderr=%s", code, f.stdout.String(), f.stderr.String())
	}
	contains(t, f.stdout.String(), "INFO\tservice\tAlways-on OS service is not installed")
	if len(runner.calls) != 0 {
		t.Fatalf("doctor should not run launchctl when service is not installed: %v", runner.calls)
	}

	// Install a service and then delete the binary -> doctor reports WARN with broken binary path.
	f.daemonBinaryPath = createFakeDaemonBinary(t, f.root)
	f.clear()
	if code := f.run("service", "install", "--config", f.configPath); code != 0 {
		t.Fatalf("service install exit=%d stderr=%s", code, f.stderr.String())
	}
	if err := os.Remove(f.daemonBinaryPath); err != nil {
		t.Fatal(err)
	}
	runner.handler = func(string, []string) (serviceinstall.CommandResult, error) {
		return serviceinstall.CommandResult{Stderr: "Could not find service", ExitCode: 113}, errors.New("exit 113")
	}
	f.clear()
	if code := f.run("doctor", "--config", f.configPath); code != 0 {
		t.Fatalf("doctor with broken binary exit=%d stdout=%s", code, f.stdout.String())
	}
	contains(t, f.stdout.String(), "WARN\tservice\tService "+serviceinstall.DefaultDarwinLabel)
	contains(t, f.stdout.String(), "missing binary "+f.daemonBinaryPath)
}

func TestDoctorInspectDaemonServiceWindowsReportsInfo(t *testing.T) {
	check, ok := inspectDaemonService(context.Background(), serviceinstall.PlatformWindows, `C:\Users\Alice`, map[string]string{}, nil, "linger-computer")
	if !ok || check.Name != "service" || check.Status != "info" || !strings.Contains(check.Detail, "--dry-run") {
		t.Fatalf("windows doctor check = (%+v, %v)", check, ok)
	}
}

func TestServiceInstallMissingConfigDryRunVsLive(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX config path test runs on Unix")
	}
	f := newFixture(t)
	f.deps.goos = serviceinstall.PlatformLinux
	f.daemonBinaryPath = createFakeDaemonBinary(t, f.root)
	missingConfig := filepath.Join(f.root, "not-yet-logged-in", "config.json")

	// Dry-run succeeds before login by deriving the default sibling state directory.
	if code := f.run("service", "install", "--dry-run", "--config", missingConfig); code != 0 {
		t.Fatalf("dry-run without config exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stdout.String(), "[Unit]")

	// Live install without config or --state-dir fails with exit 10.
	f.clear()
	if code := f.run("service", "install", "--config", missingConfig); code != 10 {
		t.Fatalf("live install without config exit=%d stderr=%s", code, f.stderr.String())
	}
	contains(t, f.stderr.String(), "does not exist")
}
