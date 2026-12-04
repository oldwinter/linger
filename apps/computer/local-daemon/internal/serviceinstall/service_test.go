package serviceinstall

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

type recordedCall struct {
	name string
	args []string
}

type fakeRunner struct {
	calls   []recordedCall
	handler func(name string, args []string) (CommandResult, error)
}

func (f *fakeRunner) Run(_ context.Context, name string, args ...string) (CommandResult, error) {
	copied := append([]string(nil), args...)
	f.calls = append(f.calls, recordedCall{name: name, args: copied})
	if f.handler != nil {
		return f.handler(name, copied)
	}
	return CommandResult{}, nil
}

func makeFakeBinary(t *testing.T, dir, name string) string {
	t.Helper()
	binPath := filepath.Join(dir, name)
	if err := os.WriteFile(binPath, []byte("#!/bin/sh\nexit 0\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	return binPath
}

func assertValidXML(t *testing.T, doc string) {
	t.Helper()
	decoder := xml.NewDecoder(strings.NewReader(doc))
	for {
		if _, err := decoder.Token(); errors.Is(err, io.EOF) {
			return
		} else if err != nil {
			t.Fatalf("invalid XML: %v\n%s", err, doc)
		}
	}
}

func TestValidateLabel(t *testing.T) {
	valid := []string{
		"com.lingerx.computer-daemon",
		"linger-computer",
		"linger_profile.1",
		"LingerComputerDaemon",
		"a",
	}
	for _, label := range valid {
		if err := ValidateLabel(label); err != nil {
			t.Fatalf("expected valid label %q, got error: %v", label, err)
		}
	}

	invalid := []string{
		"",
		"../evil",
		"com.lingerx..daemon",
		"a/b",
		`a\b`,
		"-leading-dash",
		".leading-dot",
		"has space",
		"line1\nExecStartPre=/bin/evil",
		"line1\r\ninjected",
		"xml<tag>",
		"xml&amp;",
		"systemd%h",
		`quote"bad`,
		strings.Repeat("a", 129),
	}
	for _, label := range invalid {
		if err := ValidateLabel(label); !errors.Is(err, ErrInvalidLabel) {
			t.Fatalf("expected ErrInvalidLabel for %q, got %v", label, err)
		}
	}
}

func TestValidatePathRejectsRelativeAndControlChars(t *testing.T) {
	cases := []struct {
		platform string
		path     string
		wantOK   bool
	}{
		{PlatformDarwin, "/Users/alice/bin/daemon", true},
		{PlatformLinux, "/home/alice/.local/share/linger", true},
		{PlatformWindows, `C:\Users\Alice\linger-computer-daemon.exe`, true},
		{PlatformWindows, `\\server\share\daemon.exe`, true},
		{PlatformDarwin, "relative/path", false},
		{PlatformLinux, "", false},
		{PlatformLinux, "/home/alice/bad\nExecStartPre=/bin/sh", false},
		{PlatformDarwin, "/Users/alice/bad\rpath", false},
		{PlatformDarwin, "/Users/alice/bad\x00path", false},
		{PlatformWindows, `relative\path.exe`, false},
	}
	for _, tc := range cases {
		err := ValidatePath("test_path", tc.path, tc.platform)
		if tc.wantOK && err != nil {
			t.Fatalf("platform=%s path=%q: unexpected error %v", tc.platform, tc.path, err)
		}
		if !tc.wantOK && !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("platform=%s path=%q: expected ErrInvalidPath, got %v", tc.platform, tc.path, err)
		}
	}
}

func TestRenderEscapingAndSecretScrubbing(t *testing.T) {
	secretEnv := map[string]string{
		"PATH":                  "/opt/homebrew/bin:/usr/bin:/bin",
		"HOME":                  "/Users/a&b",
		"LANG":                  "en_US.UTF-8",
		"LINGER_GATEWAY_TOKEN":  "tok-super-secret-gateway",
		"OPENAI_API_KEY":        "sk-super-secret-openai",
		"ANTHROPIC_API_KEY":     "sk-ant-super-secret",
		"GITHUB_TOKEN":          "ghp_supersecretgithubtoken",
		"AWS_SECRET_ACCESS_KEY": "aws-secret-value",
	}

	t.Run("darwin_xml_escaping_and_secrets", func(t *testing.T) {
		res, err := Render(Options{
			Platform:    PlatformDarwin,
			Label:       "com.lingerx.test-profile",
			HomeDir:     `/Users/a&b <test>`,
			BinaryPath:  `/opt/Linger & Co/bin/linger-computer-daemon`,
			ConfigPath:  `/Users/a&b <test>/config "1".json`,
			StateDir:    `/Users/a&b <test>/state's`,
			Environment: secretEnv,
			KeepAwake:   true,
		})
		if err != nil {
			t.Fatalf("render darwin: %v", err)
		}
		assertValidXML(t, res.Manifest)
		for _, want := range []string{
			"<string>com.lingerx.test-profile</string>",
			"<string>/usr/bin/caffeinate</string>",
			"<string>-i</string>",
			"<string>-s</string>",
			"<string>/opt/Linger &amp; Co/bin/linger-computer-daemon</string>",
			"<string>/Users/a&amp;b &lt;test&gt;/config &#34;1&#34;.json</string>",
			"<key>RunAtLoad</key>",
			"<key>SuccessfulExit</key>",
			"<key>ThrottleInterval</key>\n  <integer>5</integer>",
		} {
			if !strings.Contains(res.Manifest, want) {
				t.Fatalf("darwin plist missing %q:\n%s", want, res.Manifest)
			}
		}
		for _, secret := range []string{
			"LINGER_GATEWAY_TOKEN", "tok-super-secret-gateway",
			"OPENAI_API_KEY", "sk-super-secret-openai",
			"ANTHROPIC_API_KEY", "sk-ant-super-secret",
			"GITHUB_TOKEN", "ghp_supersecretgithubtoken",
			"AWS_SECRET_ACCESS_KEY", "aws-secret-value",
		} {
			if strings.Contains(res.Manifest, secret) {
				t.Fatalf("darwin plist leaked secret %q:\n%s", secret, res.Manifest)
			}
		}
		bin, awake := parsePlistProgramBinary([]byte(res.Manifest))
		if bin != `/opt/Linger & Co/bin/linger-computer-daemon` || !awake {
			t.Fatalf("parsePlistProgramBinary = (%q, %v)", bin, awake)
		}
	})

	t.Run("linux_systemd_escaping_and_secrets", func(t *testing.T) {
		res, err := Render(Options{
			Platform:    PlatformLinux,
			Label:       "linger-vps.service",
			HomeDir:     `/home/ops`,
			BinaryPath:  `/opt/my app/100%/bin/$daemon`,
			ConfigPath:  `/home/ops/cfg "prod"/config.json`,
			StateDir:    `/home/ops/100%/state`,
			Environment: secretEnv,
		})
		if err != nil {
			t.Fatalf("render linux: %v", err)
		}
		if res.Label != "linger-vps" || res.UnitPath != "/home/ops/.config/systemd/user/linger-vps.service" {
			t.Fatalf("unexpected linux unit metadata: %+v", res)
		}
		for _, want := range []string{
			"[Unit]",
			"[Service]",
			"[Install]",
			`ExecStart="/opt/my app/100%%/bin/$$daemon" --config "/home/ops/cfg \"prod\"/config.json"`,
			`WorkingDirectory=/home/ops/100%%/state`,
			"Restart=on-failure",
			"RestartSec=5",
			"StartLimitBurst=5",
			"StartLimitIntervalSec=60",
			`StandardOutput=append:/home/ops/100%%/state/daemon.log`,
			`StandardError=append:/home/ops/100%%/state/daemon.log`,
			"WantedBy=default.target",
		} {
			if !strings.Contains(res.Manifest, want) {
				t.Fatalf("linux unit missing %q:\n%s", want, res.Manifest)
			}
		}
		for _, secret := range []string{
			"LINGER_GATEWAY_TOKEN", "tok-super-secret-gateway",
			"OPENAI_API_KEY", "sk-super-secret-openai",
			"GITHUB_TOKEN", "ghp_supersecretgithubtoken",
		} {
			if strings.Contains(res.Manifest, secret) {
				t.Fatalf("linux unit leaked secret %q:\n%s", secret, res.Manifest)
			}
		}
		parsedBin := parseSystemdExecStartBinary(res.Manifest)
		if parsedBin != `/opt/my app/100%/bin/$daemon` {
			t.Fatalf("parseSystemdExecStartBinary = %q", parsedBin)
		}
	})

	t.Run("windows_task_xml_escaping_and_secrets", func(t *testing.T) {
		res, err := Render(Options{
			Platform:    PlatformWindows,
			Label:       "LingerHeadless",
			HomeDir:     `C:\Users\Alice`,
			BinaryPath:  `C:\Program Files\Linger & Co\linger-computer-daemon.exe`,
			ConfigPath:  `C:\Users\Alice\AppData\Local\Linger\Computer\config.json`,
			StateDir:    `C:\Users\Alice\AppData\Local\Linger\Computer\state`,
			Environment: secretEnv,
		})
		if err != nil {
			t.Fatalf("render windows: %v", err)
		}
		assertValidXML(t, res.Manifest)
		for _, want := range []string{
			"<Description>Linger Computer Daemon (LingerHeadless)</Description>",
			`<Command>C:\Program Files\Linger &amp; Co\linger-computer-daemon.exe</Command>`,
			"<RestartOnFailure>",
			"<LogonTrigger>",
		} {
			if !strings.Contains(res.Manifest, want) {
				t.Fatalf("windows XML missing %q:\n%s", want, res.Manifest)
			}
		}
		for _, secret := range []string{"tok-super-secret-gateway", "sk-super-secret-openai"} {
			if strings.Contains(res.Manifest, secret) {
				t.Fatalf("windows XML leaked secret %q", secret)
			}
		}
	})
}

func TestDarwinLifecycleWithMockRunner(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX filesystem lifecycle test runs on Unix")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	stateDir := filepath.Join(root, "state")
	configPath := filepath.Join(root, "config.json")
	binPath := makeFakeBinary(t, root, "linger-computer-daemon")

	runner := &fakeRunner{}
	baseOpts := Options{
		Platform:    PlatformDarwin,
		Label:       "com.lingerx.test-daemon",
		HomeDir:     home,
		BinaryPath:  binPath,
		ConfigPath:  configPath,
		StateDir:    stateDir,
		UID:         "501",
		Environment: map[string]string{"PATH": "/usr/bin:/bin"},
		Runner:      runner,
	}

	// Dry-run writes nothing and invokes no launchctl command.
	dryOpts := baseOpts
	dryOpts.DryRun = true
	dryRes, err := Install(context.Background(), dryOpts)
	if err != nil {
		t.Fatalf("dry-run install: %v", err)
	}
	if !dryRes.DryRun || dryRes.Installed || dryRes.Manifest == "" {
		t.Fatalf("unexpected dry-run result: %+v", dryRes)
	}
	if len(runner.calls) != 0 {
		t.Fatalf("dry-run invoked runner: %+v", runner.calls)
	}
	if _, err := os.Lstat(dryRes.UnitPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("dry-run should not write unit file, stat err=%v", err)
	}

	// Live install writes plist atomically with 0600 and bootstraps LaunchAgent.
	res, err := Install(context.Background(), baseOpts)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if !res.Installed || res.AlreadyExisted {
		t.Fatalf("unexpected install result: %+v", res)
	}
	info, err := os.Stat(res.UnitPath)
	if err != nil {
		t.Fatalf("stat plist: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("plist mode = %o, want 0600", perm)
	}
	wantCalls := []recordedCall{{name: "launchctl", args: []string{"bootstrap", "gui/501", res.UnitPath}}}
	if !reflect.DeepEqual(runner.calls, wantCalls) {
		t.Fatalf("calls = %+v, want %+v", runner.calls, wantCalls)
	}

	// Second install without --force fails with ErrAlreadyInstalled.
	if _, err := Install(context.Background(), baseOpts); !errors.Is(err, ErrAlreadyInstalled) {
		t.Fatalf("expected ErrAlreadyInstalled, got %v", err)
	}

	// Install with --force boots out first, overwrites, and bootstraps again.
	runner.calls = nil
	forceOpts := baseOpts
	forceOpts.Force = true
	forceOpts.KeepAwake = true
	res, err = Install(context.Background(), forceOpts)
	if err != nil {
		t.Fatalf("force install: %v", err)
	}
	if !res.AlreadyExisted || !res.KeepAwake {
		t.Fatalf("force install result: %+v", res)
	}
	wantForceCalls := []recordedCall{
		{name: "launchctl", args: []string{"bootout", "gui/501", res.UnitPath}},
		{name: "launchctl", args: []string{"bootstrap", "gui/501", res.UnitPath}},
	}
	if !reflect.DeepEqual(runner.calls, wantForceCalls) {
		t.Fatalf("force calls = %+v, want %+v", runner.calls, wantForceCalls)
	}

	// Status reports running with PID and valid binary.
	runner.calls = nil
	runner.handler = func(name string, args []string) (CommandResult, error) {
		if name == "launchctl" && len(args) == 2 && args[0] == "print" {
			return CommandResult{Stdout: "gui/501/com.lingerx.test-daemon = {\n\tstate = running\n\tpid = 4321\n}\n"}, nil
		}
		return CommandResult{}, nil
	}
	status, err := Status(context.Background(), baseOpts)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if !status.Installed || !status.Loaded || !status.Active || status.PID != 4321 || !status.BinaryExists || !status.KeepAwake {
		t.Fatalf("unexpected darwin status: %+v", status)
	}

	// Restart uses launchctl kickstart -k.
	runner.calls = nil
	runner.handler = nil
	restartRes, err := Restart(context.Background(), baseOpts)
	if err != nil || !restartRes.Restarted {
		t.Fatalf("restart: %+v err=%v", restartRes, err)
	}
	wantRestart := []recordedCall{{name: "launchctl", args: []string{"kickstart", "-k", "gui/501/com.lingerx.test-daemon"}}}
	if !reflect.DeepEqual(runner.calls, wantRestart) {
		t.Fatalf("restart calls = %+v, want %+v", runner.calls, wantRestart)
	}

	// Restart falls back to bootstrap if kickstart says service not loaded.
	runner.calls = nil
	runner.handler = func(name string, args []string) (CommandResult, error) {
		if name == "launchctl" && len(args) > 0 && args[0] == "kickstart" {
			return CommandResult{Stderr: "Could not find service \"com.lingerx.test-daemon\"", ExitCode: 113}, errors.New("exit 113")
		}
		return CommandResult{}, nil
	}
	if _, err := Restart(context.Background(), baseOpts); err != nil {
		t.Fatalf("restart fallback: %v", err)
	}
	if len(runner.calls) != 2 || runner.calls[1].args[0] != "bootstrap" {
		t.Fatalf("expected bootstrap fallback, got %+v", runner.calls)
	}

	// Remove binary to verify broken binary detection in Status.
	if err := os.Remove(binPath); err != nil {
		t.Fatal(err)
	}
	runner.handler = func(string, []string) (CommandResult, error) {
		return CommandResult{Stderr: "Could not find service", ExitCode: 113}, errors.New("exit 113")
	}
	brokenStatus, err := Status(context.Background(), baseOpts)
	if err != nil {
		t.Fatalf("broken status: %v", err)
	}
	if !brokenStatus.Installed || brokenStatus.BinaryExists || brokenStatus.BinaryPath != binPath {
		t.Fatalf("expected broken binary detection, got %+v", brokenStatus)
	}

	// Uninstall removes plist and is idempotent when called a second time.
	runner.calls = nil
	runner.handler = nil
	unRes, err := Uninstall(context.Background(), baseOpts)
	if err != nil || !unRes.WasInstalled || !unRes.Removed {
		t.Fatalf("uninstall: %+v err=%v", unRes, err)
	}
	if _, err := os.Lstat(res.UnitPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("plist still exists after uninstall: err=%v", err)
	}
	runner.handler = func(string, []string) (CommandResult, error) {
		return CommandResult{Stderr: "Could not find service", ExitCode: 113}, errors.New("exit 113")
	}
	unRes2, err := Uninstall(context.Background(), baseOpts)
	if err != nil || unRes2.WasInstalled || unRes2.Removed {
		t.Fatalf("idempotent uninstall: %+v err=%v", unRes2, err)
	}
	if _, err := Restart(context.Background(), baseOpts); !errors.Is(err, ErrNotInstalled) {
		t.Fatalf("restart after uninstall: expected ErrNotInstalled, got %v", err)
	}
}

func TestLinuxLifecycleWithMockRunner(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX filesystem lifecycle test runs on Unix")
	}
	root := t.TempDir()
	home := filepath.Join(root, "home")
	xdgConfig := filepath.Join(root, "xdg-config")
	stateDir := filepath.Join(root, "state")
	configPath := filepath.Join(root, "config.json")
	binPath := makeFakeBinary(t, root, "linger-computer-daemon")

	lingerValue := "no\n"
	runner := &fakeRunner{
		handler: func(name string, args []string) (CommandResult, error) {
			if name == "loginctl" {
				return CommandResult{Stdout: lingerValue}, nil
			}
			if name == "systemctl" && len(args) >= 2 && args[1] == "is-active" {
				return CommandResult{Stdout: "active\n"}, nil
			}
			if name == "systemctl" && len(args) >= 2 && args[1] == "show" {
				return CommandResult{Stdout: "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=8888\nUnitFileState=enabled\n"}, nil
			}
			return CommandResult{}, nil
		},
	}
	opts := Options{
		Platform:    PlatformLinux,
		Label:       "linger-vps",
		HomeDir:     home,
		BinaryPath:  binPath,
		ConfigPath:  configPath,
		StateDir:    stateDir,
		Username:    "deploy",
		Environment: map[string]string{"PATH": "/usr/local/bin:/usr/bin:/bin", "XDG_CONFIG_HOME": xdgConfig},
		Runner:      runner,
	}

	// Install creates systemd user unit, reloads, enables, and reports disabled linger guidance.
	res, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatalf("linux install: %v", err)
	}
	wantUnitPath := filepath.Join(xdgConfig, "systemd", "user", "linger-vps.service")
	if res.UnitPath != wantUnitPath || !res.Installed {
		t.Fatalf("unexpected linux install result: %+v", res)
	}
	if res.LingerStatus != "disabled" || res.LingerEnabled == nil || *res.LingerEnabled {
		t.Fatalf("expected disabled linger status, got %+v", res)
	}
	if len(res.Hints) == 0 || !strings.Contains(res.Hints[0], "loginctl enable-linger deploy") {
		t.Fatalf("expected loginctl hint, got %+v", res.Hints)
	}
	wantCalls := []recordedCall{
		{name: "systemctl", args: []string{"--user", "daemon-reload"}},
		{name: "systemctl", args: []string{"--user", "enable", "--now", "linger-vps.service"}},
		{name: "loginctl", args: []string{"show-user", "deploy", "--property=Linger", "--value"}},
	}
	if !reflect.DeepEqual(runner.calls, wantCalls) {
		t.Fatalf("linux install calls = %+v, want %+v", runner.calls, wantCalls)
	}

	// Status reports active, PID, enabled, and linger enabled once switched to yes.
	lingerValue = "yes\n"
	status, err := Status(context.Background(), opts)
	if err != nil {
		t.Fatalf("linux status: %v", err)
	}
	if !status.Installed || !status.Loaded || !status.Active || !status.Enabled || status.PID != 8888 || status.LingerStatus != "enabled" || !status.BinaryExists {
		t.Fatalf("unexpected linux status: %+v", status)
	}
	if len(status.Hints) != 0 {
		t.Fatalf("expected no linger warning hint when enabled, got %+v", status.Hints)
	}

	// Restart calls systemctl --user restart.
	runner.calls = nil
	if _, err := Restart(context.Background(), opts); err != nil {
		t.Fatalf("linux restart: %v", err)
	}
	wantRestart := []recordedCall{{name: "systemctl", args: []string{"--user", "restart", "linger-vps.service"}}}
	if !reflect.DeepEqual(runner.calls, wantRestart) {
		t.Fatalf("linux restart calls = %+v, want %+v", runner.calls, wantRestart)
	}

	// Re-install without --force fails; with --force overwrites, reloads, enables, and restarts.
	if _, err := Install(context.Background(), opts); !errors.Is(err, ErrAlreadyInstalled) {
		t.Fatalf("linux duplicate install: expected ErrAlreadyInstalled, got %v", err)
	}
	runner.calls = nil
	forceOpts := opts
	forceOpts.Force = true
	if res, err := Install(context.Background(), forceOpts); err != nil || !res.AlreadyExisted {
		t.Fatalf("linux force install: %+v err=%v", res, err)
	}
	wantForceCalls := []recordedCall{
		{name: "systemctl", args: []string{"--user", "daemon-reload"}},
		{name: "systemctl", args: []string{"--user", "enable", "--now", "linger-vps.service"}},
		{name: "systemctl", args: []string{"--user", "restart", "linger-vps.service"}},
		{name: "loginctl", args: []string{"show-user", "deploy", "--property=Linger", "--value"}},
	}
	if !reflect.DeepEqual(runner.calls, wantForceCalls) {
		t.Fatalf("linux force install calls = %+v, want %+v", runner.calls, wantForceCalls)
	}

	// Uninstall disables, removes file, reloads, and stays idempotent on second call.
	runner.calls = nil
	unRes, err := Uninstall(context.Background(), opts)
	if err != nil || !unRes.WasInstalled || !unRes.Removed {
		t.Fatalf("linux uninstall: %+v err=%v", unRes, err)
	}
	wantUninstall := []recordedCall{
		{name: "systemctl", args: []string{"--user", "disable", "--now", "linger-vps.service"}},
		{name: "systemctl", args: []string{"--user", "daemon-reload"}},
	}
	if !reflect.DeepEqual(runner.calls, wantUninstall) {
		t.Fatalf("linux uninstall calls = %+v, want %+v", runner.calls, wantUninstall)
	}

	runner.calls = nil
	runner.handler = func(name string, args []string) (CommandResult, error) {
		return CommandResult{Stderr: "Unit linger-vps.service does not exist.", ExitCode: 1}, errors.New("exit 1")
	}
	unRes2, err := Uninstall(context.Background(), opts)
	if err != nil || unRes2.WasInstalled || unRes2.Removed {
		t.Fatalf("idempotent linux uninstall: %+v err=%v", unRes2, err)
	}
}

func TestWindowsCrossPlatformBehavior(t *testing.T) {
	opts := Options{
		Platform:        PlatformWindows,
		Label:           "LingerComputerDaemon",
		HomeDir:         `C:\Users\Alice`,
		BinaryPath:      `C:\Users\Alice\AppData\Local\Linger\daemon\linger-computer-daemon.exe`,
		ConfigPath:      `C:\Users\Alice\AppData\Local\Linger\Computer\config.json`,
		StateDir:        `C:\Users\Alice\AppData\Local\Linger\Computer\state`,
		DryRun:          true,
		SkipBinaryCheck: true,
	}
	dryRes, err := Install(context.Background(), opts)
	if err != nil {
		t.Fatalf("windows dry-run: %v", err)
	}
	if !dryRes.DryRun || dryRes.Manifest == "" {
		t.Fatalf("unexpected windows dry-run result: %+v", dryRes)
	}
	assertValidXML(t, dryRes.Manifest)

	liveOpts := opts
	liveOpts.DryRun = false
	if _, err := Install(context.Background(), liveOpts); !errors.Is(err, ErrUnsupportedPlatform) {
		t.Fatalf("windows live install: want ErrUnsupportedPlatform, got %v", err)
	}
	if _, err := Uninstall(context.Background(), liveOpts); !errors.Is(err, ErrUnsupportedPlatform) {
		t.Fatalf("windows uninstall: want ErrUnsupportedPlatform, got %v", err)
	}
	if _, err := Restart(context.Background(), liveOpts); !errors.Is(err, ErrUnsupportedPlatform) {
		t.Fatalf("windows restart: want ErrUnsupportedPlatform, got %v", err)
	}
	status, err := Status(context.Background(), liveOpts)
	if err != nil || status.Supported || status.State != "unsupported" {
		t.Fatalf("windows status: %+v err=%v", status, err)
	}
}

func TestWriteFileAtomicRefusesSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	root := t.TempDir()
	victim := filepath.Join(root, "victim")
	if err := os.WriteFile(victim, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(root, "service.plist")
	if err := os.Symlink(victim, linkPath); err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(linkPath, []byte("overwrite"), 0o600); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("expected symlink refusal, got %v", err)
	}
	got, err := os.ReadFile(victim)
	if err != nil || string(got) != "keep" {
		t.Fatalf("victim file changed: %q err=%v", string(got), err)
	}
}

func TestBinaryExistsOnDiskHandlesSymlinksAndNonExecutableFiles(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable bit and symlink test runs on Unix")
	}
	root := t.TempDir()
	realBin := makeFakeBinary(t, root, "real-daemon")
	linkBin := filepath.Join(root, "link-daemon")
	if err := os.Symlink(realBin, linkBin); err != nil {
		t.Fatal(err)
	}
	if !binaryExistsOnDisk(linkBin) {
		t.Fatalf("expected symlinked executable %q to be detected as existing", linkBin)
	}

	nonExec := filepath.Join(root, "not-exec")
	if err := os.WriteFile(nonExec, []byte("plain"), 0o600); err != nil {
		t.Fatal(err)
	}
	if binaryExistsOnDisk(nonExec) {
		t.Fatalf("expected non-executable file %q to fail binary check", nonExec)
	}
	if binaryExistsOnDisk("relative/path") {
		t.Fatal("expected relative path to fail binary check")
	}
}
