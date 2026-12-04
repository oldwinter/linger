package serviceinstall

import (
	"context"
	"fmt"
	"strings"
)

const windowsRestartPolicy = "Task Scheduler RestartOnFailure (Interval=PT1M, Count=3)"

// RenderWindowsTaskXML renders an XML-escaped Windows Task Scheduler definition
// for previewing or manual import via schtasks /Create /XML.
func RenderWindowsTaskXML(label, binaryPath, configPath, workingDir string) (string, error) {
	if err := ValidateLabel(label); err != nil {
		return "", err
	}
	escLabel, err := EscapeXML(label)
	if err != nil {
		return "", err
	}
	escBin, err := EscapeXML(binaryPath)
	if err != nil {
		return "", err
	}
	escArgs, err := EscapeXML(fmt.Sprintf(`--config "%s"`, strings.ReplaceAll(configPath, `"`, `\"`)))
	if err != nil {
		return "", err
	}
	escWorkDir, err := EscapeXML(workingDir)
	if err != nil {
		return "", err
	}

	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?>` + "\n")
	b.WriteString(`<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">` + "\n")
	b.WriteString("  <RegistrationInfo>\n")
	fmt.Fprintf(&b, "    <Description>Linger Computer Daemon (%s)</Description>\n", escLabel)
	b.WriteString("  </RegistrationInfo>\n")
	b.WriteString("  <Triggers>\n")
	b.WriteString("    <LogonTrigger>\n")
	b.WriteString("      <Enabled>true</Enabled>\n")
	b.WriteString("    </LogonTrigger>\n")
	b.WriteString("  </Triggers>\n")
	b.WriteString("  <Settings>\n")
	b.WriteString("    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n")
	b.WriteString("    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n")
	b.WriteString("    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n")
	b.WriteString("    <AllowHardTerminate>true</AllowHardTerminate>\n")
	b.WriteString("    <StartWhenAvailable>true</StartWhenAvailable>\n")
	b.WriteString("    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n")
	b.WriteString("    <RestartOnFailure>\n")
	b.WriteString("      <Interval>PT1M</Interval>\n")
	b.WriteString("      <Count>3</Count>\n")
	b.WriteString("    </RestartOnFailure>\n")
	b.WriteString("  </Settings>\n")
	b.WriteString("  <Actions Context=\"Author\">\n")
	b.WriteString("    <Exec>\n")
	fmt.Fprintf(&b, "      <Command>%s</Command>\n", escBin)
	fmt.Fprintf(&b, "      <Arguments>%s</Arguments>\n", escArgs)
	fmt.Fprintf(&b, "      <WorkingDirectory>%s</WorkingDirectory>\n", escWorkDir)
	b.WriteString("    </Exec>\n")
	b.WriteString("  </Actions>\n")
	b.WriteString("</Task>\n")
	return b.String(), nil
}

func installWindows(_ context.Context, opts Options) (InstallResult, error) {
	label, _, unitPath, binaryPath, configPath, stateDir, logPath, err := resolveInstallPaths(PlatformWindows, opts)
	if err != nil {
		return InstallResult{Platform: PlatformWindows}, err
	}
	manifest, err := RenderWindowsTaskXML(label, binaryPath, configPath, stateDir)
	if err != nil {
		return InstallResult{Platform: PlatformWindows, Label: label}, err
	}
	hints := []string{
		fmt.Sprintf(`Save the XML manifest and register it manually with: schtasks /Create /TN "%s" /XML "<path-to-task.xml>" /F`, label),
		"Or run 'linger-computer daemon start' to manage the background daemon interactively.",
	}
	result := InstallResult{
		Platform:      PlatformWindows,
		Label:         label,
		UnitPath:      unitPath,
		BinaryPath:    binaryPath,
		ConfigPath:    configPath,
		StateDir:      stateDir,
		LogPath:       logPath,
		DryRun:        opts.DryRun,
		RestartPolicy: windowsRestartPolicy,
		Hints:         hints,
	}
	if opts.DryRun {
		result.Manifest = manifest
		return result, nil
	}
	return result, fmt.Errorf("%w: automatic Windows service registration is not enabled yet; run with --dry-run to generate a Task Scheduler XML manifest", ErrUnsupportedPlatform)
}

func uninstallWindows(_ context.Context, opts Options) (UninstallResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return UninstallResult{Platform: PlatformWindows}, err
	}
	return UninstallResult{Platform: PlatformWindows, Label: label, UnitPath: unitPath},
		fmt.Errorf("%w: automatic Windows service removal is not enabled yet; remove any manual task with schtasks /Delete /TN %q /F", ErrUnsupportedPlatform, label)
}

func statusWindows(_ context.Context, opts Options) (StatusResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return StatusResult{Platform: PlatformWindows}, err
	}
	return StatusResult{
		Platform:      PlatformWindows,
		Supported:     false,
		Label:         label,
		UnitPath:      unitPath,
		State:         "unsupported",
		RestartPolicy: windowsRestartPolicy,
		Hints: []string{
			"Automatic always-on OS service supervision is supported on macOS (LaunchAgent) and Linux (systemd user service).",
			"Run 'linger-computer service install --dry-run' to export a Windows Task Scheduler XML manifest.",
		},
	}, nil
}

func restartWindows(_ context.Context, opts Options) (RestartResult, error) {
	label, unitPath, err := UnitPath(opts)
	if err != nil {
		return RestartResult{Platform: PlatformWindows}, err
	}
	return RestartResult{Platform: PlatformWindows, Label: label, UnitPath: unitPath},
		fmt.Errorf("%w: automatic Windows service restart is not enabled yet; use linger-computer daemon restart", ErrUnsupportedPlatform)
}
