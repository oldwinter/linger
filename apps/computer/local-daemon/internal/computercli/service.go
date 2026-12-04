package computercli

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/serviceinstall"
)

func (c *cli) executeOSService(ctx context.Context, parsed command) (int, error) {
	opts := serviceinstall.Options{
		Platform:    c.deps.goos,
		Label:       parsed.serviceLabel,
		HomeDir:     c.deps.homeDirectory,
		ConfigPath:  parsed.configPath,
		StateDir:    parsed.serviceStateDir,
		Environment: c.deps.environment,
		KeepAwake:   parsed.serviceKeepAwake,
		Force:       parsed.serviceForce,
		DryRun:      parsed.serviceDryRun,
		Runner:      c.deps.serviceRunner,
	}

	switch parsed.name {
	case "service-install":
		return c.executeServiceInstall(ctx, parsed, opts)
	case "service-uninstall":
		return c.executeServiceUninstall(ctx, parsed, opts)
	case "service-status":
		return c.executeServiceStatus(ctx, parsed, opts)
	case "service-restart":
		return c.executeServiceRestart(ctx, parsed, opts)
	default:
		return 0, newError(categoryUsage, "Unknown service command: "+parsed.name)
	}
}

func (c *cli) executeServiceInstall(ctx context.Context, parsed command, opts serviceinstall.Options) (int, error) {
	binaryPath, err := c.resolveServiceBinary(parsed.serviceBinary)
	if err != nil {
		return 0, wrapError(categoryConfiguration, "Unable to locate daemon binary: "+err.Error(), err)
	}
	stateDir, err := c.resolveServiceStateDir(parsed.configPath, parsed.serviceStateDir, parsed.serviceDryRun)
	if err != nil {
		return 0, err
	}
	opts.BinaryPath = binaryPath
	opts.StateDir = stateDir

	result, err := serviceinstall.Install(ctx, opts)
	if err != nil {
		return 0, mapServiceError(err)
	}
	if parsed.json {
		c.out(marshalReport(struct {
			Version int    `json:"version"`
			Action  string `json:"action"`
			serviceinstall.InstallResult
		}{
			Version:       1,
			Action:        "install",
			InstallResult: result,
		}))
		return 0, nil
	}
	c.out(formatServiceInstall(result))
	return 0, nil
}

func (c *cli) executeServiceUninstall(ctx context.Context, parsed command, opts serviceinstall.Options) (int, error) {
	result, err := serviceinstall.Uninstall(ctx, opts)
	if err != nil {
		return 0, mapServiceError(err)
	}
	if parsed.json {
		c.out(marshalReport(struct {
			Version int    `json:"version"`
			Action  string `json:"action"`
			serviceinstall.UninstallResult
		}{
			Version:         1,
			Action:          "uninstall",
			UninstallResult: result,
		}))
		return 0, nil
	}
	if result.WasInstalled {
		c.out(fmt.Sprintf("Service %s uninstalled (%s).\n", result.Label, result.UnitPath))
	} else {
		c.out(fmt.Sprintf("Service %s is already uninstalled (%s).\n", result.Label, result.UnitPath))
	}
	return 0, nil
}

func (c *cli) executeServiceStatus(ctx context.Context, parsed command, opts serviceinstall.Options) (int, error) {
	result, err := serviceinstall.Status(ctx, opts)
	if err != nil {
		return 0, mapServiceError(err)
	}
	if parsed.json {
		c.out(marshalReport(struct {
			Version int `json:"version"`
			serviceinstall.StatusResult
		}{
			Version:      1,
			StatusResult: result,
		}))
		return 0, nil
	}
	c.out(formatServiceStatus(result, c.command))
	return 0, nil
}

func (c *cli) executeServiceRestart(ctx context.Context, parsed command, opts serviceinstall.Options) (int, error) {
	result, err := serviceinstall.Restart(ctx, opts)
	if err != nil {
		return 0, mapServiceError(err)
	}
	if parsed.json {
		c.out(marshalReport(struct {
			Version int    `json:"version"`
			Action  string `json:"action"`
			serviceinstall.RestartResult
		}{
			Version:       1,
			Action:        "restart",
			RestartResult: result,
		}))
		return 0, nil
	}
	c.out(fmt.Sprintf("Service %s restarted (%s).\n", result.Label, result.UnitPath))
	return 0, nil
}

func (c *cli) resolveServiceBinary(explicit string) (string, error) {
	if strings.TrimSpace(explicit) != "" {
		return explicit, nil
	}
	if c.deps.resolveDaemonBinary != nil {
		return c.deps.resolveDaemonBinary(c.deps.environment)
	}
	return daemonExecutable(c.deps.environment)
}

func (c *cli) resolveServiceStateDir(configPath, explicitStateDir string, dryRun bool) (string, error) {
	if strings.TrimSpace(explicitStateDir) != "" {
		return explicitStateDir, nil
	}
	stateDir, err := loadStateDirectory(configPath)
	if err == nil {
		return stateDir, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		if dryRun {
			return filepath.Join(filepath.Dir(configPath), "state"), nil
		}
		return "", newError(categoryConfiguration, fmt.Sprintf("Computer config %s does not exist. Run %s login first, or pass --state-dir or --dry-run.", configPath, c.command))
	}
	return "", wrapError(categoryConfiguration, err.Error(), err)
}

func mapServiceError(err error) error {
	switch {
	case errors.Is(err, serviceinstall.ErrInvalidLabel):
		return wrapError(categoryUsage, err.Error(), err)
	case errors.Is(err, serviceinstall.ErrInvalidPath),
		errors.Is(err, serviceinstall.ErrAlreadyInstalled),
		errors.Is(err, serviceinstall.ErrUnsupportedPlatform):
		return wrapError(categoryConfiguration, err.Error(), err)
	case errors.Is(err, serviceinstall.ErrNotInstalled):
		return wrapError(categoryDaemonLifecycle, err.Error(), err)
	default:
		return wrapError(categoryDaemonLifecycle, err.Error(), err)
	}
}

func formatServiceInstall(result serviceinstall.InstallResult) string {
	var b strings.Builder
	if result.DryRun {
		b.WriteString("Dry run (no files written; OS supervisor not invoked).\n")
	} else {
		b.WriteString("Always-on OS service installed and started.\n")
	}
	rows := [][2]string{
		{"Platform", result.Platform},
		{"Label", result.Label},
		{"Unit", result.UnitPath},
		{"Binary", result.BinaryPath},
		{"Config", result.ConfigPath},
		{"State", result.StateDir},
		{"Log", result.LogPath},
		{"Restart", result.RestartPolicy},
	}
	if result.KeepAwake {
		rows = append(rows, [2]string{"KeepAwake", "enabled (/usr/bin/caffeinate -i -s)"})
	}
	if result.LingerStatus != "" {
		rows = append(rows, [2]string{"Linger", result.LingerStatus})
	}
	b.WriteString(statusRows(rows))
	for _, hint := range result.Hints {
		b.WriteString("Note: " + hint + "\n")
	}
	if result.DryRun && result.Manifest != "" {
		b.WriteString("\nManifest:\n")
		b.WriteString(result.Manifest)
	}
	return b.String()
}

func formatServiceStatus(result serviceinstall.StatusResult, commandName string) string {
	var b strings.Builder
	installed := "No"
	if result.Installed {
		installed = "Yes"
	}
	active := "No"
	if result.Active {
		active = "Yes"
	}
	rows := [][2]string{
		{"Platform", result.Platform},
		{"Label", result.Label},
		{"Unit", result.UnitPath},
		{"Installed", installed},
		{"Active", active},
		{"State", result.State},
	}
	if result.PID > 0 {
		rows = append(rows, [2]string{"PID", strconv.Itoa(result.PID)})
	}
	if result.BinaryPath != "" {
		binaryDetail := result.BinaryPath
		if !result.BinaryExists {
			binaryDetail += " (missing)"
		}
		rows = append(rows, [2]string{"Binary", binaryDetail})
	}
	if result.KeepAwake {
		rows = append(rows, [2]string{"KeepAwake", "enabled"})
	}
	if result.RestartPolicy != "" {
		rows = append(rows, [2]string{"Restart", result.RestartPolicy})
	}
	if result.LingerStatus != "" {
		rows = append(rows, [2]string{"Linger", result.LingerStatus})
	}
	b.WriteString(statusRows(rows))
	for _, hint := range result.Hints {
		b.WriteString("Note: " + hint + "\n")
	}
	if result.Supported && !result.Installed {
		b.WriteString("\nNext:\n  " + commandName + " service install\n")
	}
	return b.String()
}
