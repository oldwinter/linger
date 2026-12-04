package serviceinstall

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

const linuxRestartPolicy = "on-failure (RestartSec=5s, StartLimitBurst=5/60s)"

// RenderSystemdUnit renders an escaped systemd user service unit for Linux.
func RenderSystemdUnit(label, binaryPath, configPath, workingDir, stdoutPath, stderrPath string, env map[string]string) (string, error) {
	if err := ValidateLabel(label); err != nil {
		return "", err
	}
	execBin, err := EscapeSystemdExecArg(binaryPath)
	if err != nil {
		return "", err
	}
	execConfig, err := EscapeSystemdExecArg(configPath)
	if err != nil {
		return "", err
	}
	escWorkDir, err := EscapeSystemdValue(workingDir)
	if err != nil {
		return "", err
	}
	escStdout, err := EscapeSystemdValue(stdoutPath)
	if err != nil {
		return "", err
	}
	escStderr, err := EscapeSystemdValue(stderrPath)
	if err != nil {
		return "", err
	}
	escLabel, err := EscapeSystemdValue(label)
	if err != nil {
		return "", err
	}

	var b strings.Builder
	b.WriteString("[Unit]\n")
	fmt.Fprintf(&b, "Description=Linger Computer Daemon (%s)\n", escLabel)
	b.WriteString("After=network-online.target\n")
	b.WriteString("Wants=network-online.target\n")
	fmt.Fprintf(&b, "StartLimitIntervalSec=%d\n", DefaultStartLimitIntervalSec)
	fmt.Fprintf(&b, "StartLimitBurst=%d\n", DefaultStartLimitBurst)
	b.WriteString("\n[Service]\n")
	b.WriteString("Type=simple\n")
	fmt.Fprintf(&b, "ExecStart=%s --config %s\n", execBin, execConfig)
	fmt.Fprintf(&b, "WorkingDirectory=%s\n", escWorkDir)
	b.WriteString("Restart=on-failure\n")
	fmt.Fprintf(&b, "RestartSec=%d\n", DefaultThrottleInterval)
	fmt.Fprintf(&b, "StandardOutput=append:%s\n", escStdout)
	fmt.Fprintf(&b, "StandardError=append:%s\n", escStderr)
	for _, key := range sortedEnvKeys(env) {
		assignment, err := EscapeSystemdEnvAssignment(key, env[key])
		if err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "Environment=%s\n", assignment)
	}
	b.WriteString("\n[Install]\n")
	b.WriteString("WantedBy=default.target\n")
	return b.String(), nil
}

func installLinux(ctx context.Context, opts Options) (InstallResult, error) {
	label, homeDir, unitPath, binaryPath, configPath, stateDir, logPath, err := resolveInstallPaths(PlatformLinux, opts)
	if err != nil {
		return InstallResult{Platform: PlatformLinux}, err
	}
	safeEnv := SafeEnvironment(PlatformLinux, homeDir, opts.Environment)
	manifest, err := RenderSystemdUnit(label, binaryPath, configPath, stateDir, logPath, logPath, safeEnv)
	if err != nil {
		return InstallResult{Platform: PlatformLinux, Label: label}, err
	}

	_, statErr := os.Lstat(unitPath)
	alreadyExisted := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return InstallResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath}, statErr
	}

	userName := resolveLinuxUsername(opts)
	result := InstallResult{
		Platform:       PlatformLinux,
		Label:          label,
		UnitPath:       unitPath,
		BinaryPath:     binaryPath,
		ConfigPath:     configPath,
		StateDir:       stateDir,
		LogPath:        logPath,
		DryRun:         opts.DryRun,
		AlreadyExisted: alreadyExisted,
		RestartPolicy:  linuxRestartPolicy,
	}
	if opts.DryRun {
		result.Manifest = manifest
		result.Hints = []string{linuxLingerEnableHint(userName)}
		return result, nil
	}
	if alreadyExisted && !opts.Force {
		return result, fmt.Errorf("%w: %s (pass --force to overwrite and reload)", ErrAlreadyInstalled, unitPath)
	}
	if err := ensureStateDirIfLive(opts.DryRun, stateDir, logPath); err != nil {
		return result, err
	}

	if err := writeFileAtomic(unitPath, []byte(manifest), 0o600); err != nil {
		return result, err
	}

	runner := runnerOrDefault(opts.Runner)
	unitName := label + ".service"
	if res, err := runner.Run(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
		return result, formatCommandError("reload systemd user units", "systemctl --user daemon-reload", res, err)
	}
	if res, err := runner.Run(ctx, "systemctl", "--user", "enable", "--now", unitName); err != nil {
		return result, formatCommandError("enable and start systemd user service", "systemctl --user enable --now "+unitName, res, err)
	}
	if alreadyExisted {
		if res, err := runner.Run(ctx, "systemctl", "--user", "restart", unitName); err != nil {
			return result, formatCommandError("restart systemd user service after update", "systemctl --user restart "+unitName, res, err)
		}
	}

	lingerStatus, lingerEnabled := checkLinuxLinger(ctx, runner, userName)
	result.LingerStatus = lingerStatus
	result.LingerEnabled = lingerEnabled
	if lingerEnabled != nil && !*lingerEnabled {
		result.Hints = append(result.Hints, linuxLingerEnableHint(userName))
	} else if lingerEnabled == nil {
		result.Hints = append(result.Hints, linuxLingerEnableHint(userName))
	}
	result.Installed = true
	return result, nil
}

func uninstallLinux(ctx context.Context, opts Options) (UninstallResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return UninstallResult{Platform: PlatformLinux}, err
	}
	_, statErr := os.Lstat(unitPath)
	existed := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return UninstallResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath}, statErr
	}

	runner := runnerOrDefault(opts.Runner)
	unitName := label + ".service"
	if res, err := runner.Run(ctx, "systemctl", "--user", "disable", "--now", unitName); err != nil && !isSystemctlNotLoaded(res) {
		return UninstallResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath, WasInstalled: existed},
			formatCommandError("disable systemd user service", "systemctl --user disable --now "+unitName, res, err)
	}

	removed := false
	if existed {
		if err := os.Remove(unitPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return UninstallResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath, WasInstalled: existed}, err
		}
		removed = true
		if res, err := runner.Run(ctx, "systemctl", "--user", "daemon-reload"); err != nil {
			return UninstallResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath, WasInstalled: existed, Removed: removed},
				formatCommandError("reload systemd user units", "systemctl --user daemon-reload", res, err)
		}
	}
	return UninstallResult{
		Platform:     PlatformLinux,
		Label:        label,
		UnitPath:     unitPath,
		WasInstalled: existed,
		Removed:      removed,
	}, nil
}

func statusLinux(ctx context.Context, opts Options) (StatusResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return StatusResult{Platform: PlatformLinux}, err
	}
	result := StatusResult{
		Platform:      PlatformLinux,
		Supported:     true,
		Label:         label,
		UnitPath:      unitPath,
		State:         "not-installed",
		RestartPolicy: linuxRestartPolicy,
	}

	content, readErr := os.ReadFile(unitPath)
	if readErr == nil {
		result.Installed = true
		result.State = "inactive"
		binaryPath := parseSystemdExecStartBinary(string(content))
		result.BinaryPath = binaryPath
		result.BinaryExists = binaryExistsOnDisk(binaryPath)
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return result, readErr
	}

	runner := runnerOrDefault(opts.Runner)
	unitName := label + ".service"
	activeRes, activeErr := runner.Run(ctx, "systemctl", "--user", "is-active", unitName)
	activeWord := strings.TrimSpace(activeRes.Stdout)
	if activeErr == nil && activeWord == "active" {
		result.Active = true
		result.State = "active"
	} else if activeWord != "" && result.Installed {
		result.State = activeWord
	}

	showRes, showErr := runner.Run(ctx, "systemctl", "--user", "show", unitName,
		"--property=LoadState,ActiveState,SubState,MainPID,UnitFileState", "--no-pager")
	if showErr == nil {
		props := parseSystemctlShow(showRes.Stdout)
		result.Loaded = props["LoadState"] == "loaded"
		result.Enabled = props["UnitFileState"] == "enabled"
		if activeState := props["ActiveState"]; activeState != "" {
			if activeState == "active" {
				result.Active = true
			}
			if result.Installed || result.Active || result.Loaded {
				if sub := props["SubState"]; sub != "" && sub != "dead" && activeState == "active" {
					result.State = activeState + " (" + sub + ")"
				} else {
					result.State = activeState
				}
			}
		}
		if pid, convErr := strconv.Atoi(props["MainPID"]); convErr == nil && pid > 0 {
			result.PID = pid
		}
	}

	userName := resolveLinuxUsername(opts)
	lingerStatus, lingerEnabled := checkLinuxLinger(ctx, runner, userName)
	result.LingerStatus = lingerStatus
	result.LingerEnabled = lingerEnabled
	if lingerEnabled != nil && !*lingerEnabled {
		result.Hints = append(result.Hints, linuxLingerEnableHint(userName))
	}
	return result, nil
}

func restartLinux(ctx context.Context, opts Options) (RestartResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return RestartResult{Platform: PlatformLinux}, err
	}
	if _, err := os.Lstat(unitPath); errors.Is(err, os.ErrNotExist) {
		return RestartResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath},
			fmt.Errorf("%w: %s (run linger-computer service install first)", ErrNotInstalled, unitPath)
	} else if err != nil {
		return RestartResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath}, err
	}

	runner := runnerOrDefault(opts.Runner)
	unitName := label + ".service"
	if res, err := runner.Run(ctx, "systemctl", "--user", "restart", unitName); err != nil {
		return RestartResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath},
			formatCommandError("restart systemd user service", "systemctl --user restart "+unitName, res, err)
	}
	return RestartResult{Platform: PlatformLinux, Label: label, UnitPath: unitPath, Restarted: true}, nil
}

func resolveLinuxUsername(opts Options) string {
	if u := strings.TrimSpace(opts.Username); u != "" {
		return u
	}
	if u := strings.TrimSpace(envLookup(opts.Environment, "USER")); u != "" {
		return u
	}
	if u := strings.TrimSpace(envLookup(opts.Environment, "LOGNAME")); u != "" {
		return u
	}
	return currentUsername()
}

func linuxLingerEnableHint(userName string) string {
	if userName != "" {
		return fmt.Sprintf("For headless VPS survival after SSH logout, enable systemd lingering: loginctl enable-linger %s", userName)
	}
	return "For headless VPS survival after SSH logout, enable systemd lingering: loginctl enable-linger \"$USER\""
}

func checkLinuxLinger(ctx context.Context, runner Runner, userName string) (string, *bool) {
	args := []string{"show-user"}
	if userName != "" {
		args = append(args, userName)
	}
	args = append(args, "--property=Linger", "--value")
	res, err := runner.Run(ctx, "loginctl", args...)
	if err != nil {
		return "unknown", nil
	}
	val := strings.ToLower(strings.TrimSpace(res.Stdout))
	val = strings.TrimPrefix(val, "linger=")
	switch val {
	case "yes":
		enabled := true
		return "enabled", &enabled
	case "no":
		enabled := false
		return "disabled", &enabled
	default:
		return "unknown", nil
	}
}

func isSystemctlNotLoaded(res CommandResult) bool {
	combined := strings.ToLower(res.Stderr + "\n" + res.Stdout)
	return strings.Contains(combined, "does not exist") ||
		strings.Contains(combined, "not loaded") ||
		strings.Contains(combined, "not found") ||
		strings.Contains(combined, "no such file")
}

func parseSystemctlShow(output string) map[string]string {
	props := map[string]string{}
	for _, line := range strings.Split(output, "\n") {
		key, val, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && key != "" {
			props[key] = val
		}
	}
	return props
}

// parseSystemdExecStartBinary extracts the unescaped binary path from the first
// ExecStart= directive in a rendered systemd unit file.
func parseSystemdExecStartBinary(unitContent string) string {
	for _, rawLine := range strings.Split(unitContent, "\n") {
		line := strings.TrimSpace(rawLine)
		if !strings.HasPrefix(line, "ExecStart=") {
			continue
		}
		rest := strings.TrimSpace(strings.TrimPrefix(line, "ExecStart="))
		if rest == "" {
			return ""
		}
		var token string
		if strings.HasPrefix(rest, `"`) {
			var b strings.Builder
			escaped := false
			for i := 1; i < len(rest); i++ {
				ch := rest[i]
				if escaped {
					b.WriteByte(ch)
					escaped = false
					continue
				}
				if ch == '\\' {
					escaped = true
					continue
				}
				if ch == '"' {
					break
				}
				b.WriteByte(ch)
			}
			token = b.String()
		} else {
			if idx := strings.IndexAny(rest, " \t"); idx >= 0 {
				token = rest[:idx]
			} else {
				token = rest
			}
		}
		token = strings.ReplaceAll(token, "%%", "%")
		token = strings.ReplaceAll(token, "$$", "$")
		return token
	}
	return ""
}
