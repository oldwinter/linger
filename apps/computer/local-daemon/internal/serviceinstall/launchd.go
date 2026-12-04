package serviceinstall

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
)

const (
	caffeinatePath      = "/usr/bin/caffeinate"
	darwinRestartPolicy = "KeepAlive (SuccessfulExit=false), ThrottleInterval=5s"
)

var (
	launchctlStateRe = regexp.MustCompile(`(?m)^\s*state\s*=\s*(\S+)`)
	launchctlPIDRe   = regexp.MustCompile(`(?m)^\s*pid\s*=\s*(\d+)`)
)

// RenderLaunchAgentPlist renders an XML-escaped macOS LaunchAgent property list.
func RenderLaunchAgentPlist(label, binaryPath, configPath, workingDir, stdoutPath, stderrPath string, env map[string]string, keepAwake bool) (string, error) {
	if err := ValidateLabel(label); err != nil {
		return "", err
	}
	escLabel, err := EscapeXML(label)
	if err != nil {
		return "", err
	}
	escWorkingDir, err := EscapeXML(workingDir)
	if err != nil {
		return "", err
	}
	escStdout, err := EscapeXML(stdoutPath)
	if err != nil {
		return "", err
	}
	escStderr, err := EscapeXML(stderrPath)
	if err != nil {
		return "", err
	}

	programArgs := make([]string, 0, 6)
	if keepAwake {
		programArgs = append(programArgs, caffeinatePath, "-i", "-s")
	}
	programArgs = append(programArgs, binaryPath, "--config", configPath)

	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n")
	b.WriteString(`<plist version="1.0">` + "\n")
	b.WriteString("<dict>\n")
	fmt.Fprintf(&b, "  <key>Label</key>\n  <string>%s</string>\n", escLabel)
	b.WriteString("  <key>ProgramArguments</key>\n  <array>\n")
	for _, arg := range programArgs {
		escArg, err := EscapeXML(arg)
		if err != nil {
			return "", err
		}
		fmt.Fprintf(&b, "    <string>%s</string>\n", escArg)
	}
	b.WriteString("  </array>\n")
	fmt.Fprintf(&b, "  <key>WorkingDirectory</key>\n  <string>%s</string>\n", escWorkingDir)
	b.WriteString("  <key>RunAtLoad</key>\n  <true/>\n")
	b.WriteString("  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n")
	fmt.Fprintf(&b, "  <key>ThrottleInterval</key>\n  <integer>%d</integer>\n", DefaultThrottleInterval)
	fmt.Fprintf(&b, "  <key>StandardOutPath</key>\n  <string>%s</string>\n", escStdout)
	fmt.Fprintf(&b, "  <key>StandardErrorPath</key>\n  <string>%s</string>\n", escStderr)
	if len(env) > 0 {
		b.WriteString("  <key>EnvironmentVariables</key>\n  <dict>\n")
		for _, key := range sortedEnvKeys(env) {
			escKey, err := EscapeXML(key)
			if err != nil {
				return "", err
			}
			escVal, err := EscapeXML(env[key])
			if err != nil {
				return "", err
			}
			fmt.Fprintf(&b, "    <key>%s</key>\n    <string>%s</string>\n", escKey, escVal)
		}
		b.WriteString("  </dict>\n")
	}
	b.WriteString("</dict>\n")
	b.WriteString("</plist>\n")
	return b.String(), nil
}

func installDarwin(ctx context.Context, opts Options) (InstallResult, error) {
	label, homeDir, unitPath, binaryPath, configPath, stateDir, logPath, err := resolveInstallPaths(PlatformDarwin, opts)
	if err != nil {
		return InstallResult{Platform: PlatformDarwin}, err
	}
	safeEnv := SafeEnvironment(PlatformDarwin, homeDir, opts.Environment)
	manifest, err := RenderLaunchAgentPlist(label, binaryPath, configPath, stateDir, logPath, logPath, safeEnv, opts.KeepAwake)
	if err != nil {
		return InstallResult{Platform: PlatformDarwin, Label: label}, err
	}

	_, statErr := os.Lstat(unitPath)
	alreadyExisted := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return InstallResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath}, statErr
	}

	hints := darwinPowerHints(opts.KeepAwake)
	result := InstallResult{
		Platform:       PlatformDarwin,
		Label:          label,
		UnitPath:       unitPath,
		BinaryPath:     binaryPath,
		ConfigPath:     configPath,
		StateDir:       stateDir,
		LogPath:        logPath,
		DryRun:         opts.DryRun,
		AlreadyExisted: alreadyExisted,
		KeepAwake:      opts.KeepAwake,
		RestartPolicy:  darwinRestartPolicy,
		Hints:          hints,
	}
	if opts.DryRun {
		result.Manifest = manifest
		return result, nil
	}
	if alreadyExisted && !opts.Force {
		return result, fmt.Errorf("%w: %s (pass --force to overwrite and reload)", ErrAlreadyInstalled, unitPath)
	}
	if err := ensureStateDirIfLive(opts.DryRun, stateDir, logPath); err != nil {
		return result, err
	}

	runner := runnerOrDefault(opts.Runner)
	domain := darwinDomain(opts.UID)
	if alreadyExisted {
		// Best-effort unload of any previously loaded job before replacing the plist.
		_, _ = runner.Run(ctx, "launchctl", "bootout", domain, unitPath)
	}
	if err := writeFileAtomic(unitPath, []byte(manifest), 0o600); err != nil {
		return result, err
	}
	if res, err := runner.Run(ctx, "launchctl", "bootstrap", domain, unitPath); err != nil {
		return result, formatCommandError("load LaunchAgent", "launchctl bootstrap "+domain+" "+unitPath, res, err)
	}
	result.Installed = true
	return result, nil
}

func uninstallDarwin(ctx context.Context, opts Options) (UninstallResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return UninstallResult{Platform: PlatformDarwin}, err
	}
	_, statErr := os.Lstat(unitPath)
	existed := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return UninstallResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath}, statErr
	}

	runner := runnerOrDefault(opts.Runner)
	domain := darwinDomain(opts.UID)
	var bootoutRes CommandResult
	var bootoutErr error
	if existed {
		bootoutRes, bootoutErr = runner.Run(ctx, "launchctl", "bootout", domain, unitPath)
	} else {
		bootoutRes, bootoutErr = runner.Run(ctx, "launchctl", "bootout", domain+"/"+label)
	}
	if bootoutErr != nil && !isLaunchctlNotLoaded(bootoutRes) {
		return UninstallResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath, WasInstalled: existed},
			formatCommandError("unload LaunchAgent", "launchctl bootout", bootoutRes, bootoutErr)
	}

	removed := false
	if existed {
		if err := os.Remove(unitPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return UninstallResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath, WasInstalled: existed}, err
		}
		removed = true
	}
	return UninstallResult{
		Platform:     PlatformDarwin,
		Label:        label,
		UnitPath:     unitPath,
		WasInstalled: existed,
		Removed:      removed,
	}, nil
}

func statusDarwin(ctx context.Context, opts Options) (StatusResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return StatusResult{Platform: PlatformDarwin}, err
	}
	result := StatusResult{
		Platform:      PlatformDarwin,
		Supported:     true,
		Label:         label,
		UnitPath:      unitPath,
		State:         "not-installed",
		RestartPolicy: darwinRestartPolicy,
	}

	content, readErr := os.ReadFile(unitPath)
	if readErr == nil {
		result.Installed = true
		result.Enabled = true
		result.State = "inactive"
		binaryPath, keepAwake := parsePlistProgramBinary(content)
		result.BinaryPath = binaryPath
		result.BinaryExists = binaryExistsOnDisk(binaryPath)
		result.KeepAwake = keepAwake
		result.Hints = darwinPowerHints(keepAwake)
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return result, readErr
	}

	runner := runnerOrDefault(opts.Runner)
	target := darwinDomain(opts.UID) + "/" + label
	res, runErr := runner.Run(ctx, "launchctl", "print", target)
	if runErr == nil {
		result.Loaded = true
		state, pid := parseLaunchctlPrint(res.Stdout)
		result.PID = pid
		if state != "" {
			result.State = state
		} else if pid > 0 {
			result.State = "running"
		}
		result.Active = result.State == "running" || pid > 0
	} else if result.Installed && !isLaunchctlNotLoaded(res) {
		result.State = "unknown"
	}
	return result, nil
}

func restartDarwin(ctx context.Context, opts Options) (RestartResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return RestartResult{Platform: PlatformDarwin}, err
	}
	if _, err := os.Lstat(unitPath); errors.Is(err, os.ErrNotExist) {
		return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath},
			fmt.Errorf("%w: %s (run linger-computer service install first)", ErrNotInstalled, unitPath)
	} else if err != nil {
		return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath}, err
	}

	runner := runnerOrDefault(opts.Runner)
	domain := darwinDomain(opts.UID)
	target := domain + "/" + label
	res, err := runner.Run(ctx, "launchctl", "kickstart", "-k", target)
	if err != nil {
		if isLaunchctlNotLoaded(res) {
			bootRes, bootErr := runner.Run(ctx, "launchctl", "bootstrap", domain, unitPath)
			if bootErr != nil {
				return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath},
					formatCommandError("bootstrap LaunchAgent", "launchctl bootstrap "+domain+" "+unitPath, bootRes, bootErr)
			}
			return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath, Restarted: true}, nil
		}
		return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath},
			formatCommandError("restart LaunchAgent", "launchctl kickstart -k "+target, res, err)
	}
	return RestartResult{Platform: PlatformDarwin, Label: label, UnitPath: unitPath, Restarted: true}, nil
}

func darwinDomain(explicitUID string) string {
	uid := strings.TrimSpace(explicitUID)
	if uid == "" {
		uid = currentUID()
	}
	return "gui/" + uid
}

func darwinPowerHints(keepAwake bool) []string {
	if keepAwake {
		return []string{"Wrapped with /usr/bin/caffeinate -i -s to prevent idle and AC system sleep while the daemon runs."}
	}
	return []string{"Pass --keep-awake to wrap the LaunchAgent with /usr/bin/caffeinate -i -s on headless or always-on Macs."}
}

func isLaunchctlNotLoaded(res CommandResult) bool {
	if res.ExitCode == 3 || res.ExitCode == 5 || res.ExitCode == 113 {
		return true
	}
	combined := strings.ToLower(res.Stderr + "\n" + res.Stdout)
	return strings.Contains(combined, "could not find service") ||
		strings.Contains(combined, "no such process") ||
		strings.Contains(combined, "input/output error") ||
		strings.Contains(combined, "not loaded")
}

func parseLaunchctlPrint(output string) (state string, pid int) {
	if m := launchctlStateRe.FindStringSubmatch(output); len(m) == 2 {
		state = strings.TrimSpace(m[1])
	}
	if m := launchctlPIDRe.FindStringSubmatch(output); len(m) == 2 {
		if parsed, err := strconv.Atoi(m[1]); err == nil && parsed > 0 {
			pid = parsed
		}
	}
	return state, pid
}

// parsePlistProgramBinary extracts the daemon executable path from a rendered
// LaunchAgent plist's ProgramArguments array, unwrapping /usr/bin/caffeinate
// when --keep-awake was enabled.
func parsePlistProgramBinary(data []byte) (binaryPath string, keepAwake bool) {
	decoder := xml.NewDecoder(strings.NewReader(string(data)))
	inProgramArgs := false
	expectArray := false
	var args []string
	for {
		token, err := decoder.Token()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", false
		}
		switch t := token.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "key":
				var keyName string
				if err := decoder.DecodeElement(&keyName, &t); err == nil {
					expectArray = keyName == "ProgramArguments"
				}
			case "array":
				if expectArray {
					inProgramArgs = true
					expectArray = false
				}
			case "string":
				if inProgramArgs {
					var val string
					if err := decoder.DecodeElement(&val, &t); err == nil {
						args = append(args, val)
					}
				}
			}
		case xml.EndElement:
			if t.Name.Local == "array" && inProgramArgs {
				inProgramArgs = false
			}
		}
	}
	if len(args) == 0 {
		return "", false
	}
	if args[0] == caffeinatePath || strings.HasSuffix(args[0], "/caffeinate") {
		for i := 1; i < len(args); i++ {
			if strings.HasPrefix(args[i], "-") {
				continue
			}
			return args[i], true
		}
		return "", true
	}
	return args[0], false
}
