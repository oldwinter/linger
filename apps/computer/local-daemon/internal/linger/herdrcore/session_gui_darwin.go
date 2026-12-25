//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const launchctlTimeout = 2 * time.Second

func sessionRepairSupportedPlatform() bool {
	return true
}

func defaultSessionRepairOps() SessionRepairOps {
	return SessionRepairOps{
		Detect:  detectLoginSessionDarwin,
		Restart: restartHerdrCoreServer,
		Handoff: handoffRetiredHoldersDarwin,
	}
}

// DetectLoginSession inspects macOS launchctl managername, herdr-core hello
// login_session metadata, and retired SSH holders without mutating core state.
// Returns nil when herdr-core does not explicitly confirm login_session data.
func DetectLoginSession(ctx context.Context, client SessionClient) (*LoginSessionStatus, error) {
	probe, err := detectLoginSessionDarwin(ctx, client)
	if err != nil {
		return nil, err
	}
	if !probe.CoreConfirmed {
		return nil, nil
	}
	status := probe.Status
	return &status, nil
}

func detectLoginSessionDarwin(ctx context.Context, client SessionClient) (SessionProbeResult, error) {
	return detectLoginSessionDarwinWith(ctx, client, runLaunchctlManagerName, inspectDarwinProcess)
}

func detectLoginSessionDarwinWith(
	ctx context.Context,
	client SessionClient,
	queryManagerName func(context.Context) (string, error),
	inspectProc func(pid int) (darwinProcessIdentity, error),
) (SessionProbeResult, error) {
	hostManager, err := queryManagerName(ctx)
	hostManager = strings.TrimSpace(hostManager)
	if err != nil && hostManager == "" {
		hostManager = "Background"
	}
	hostIsGUI := strings.EqualFold(hostManager, "Aqua")

	hasCoreGUI := false
	hasCoreStatus := false
	coreGUI := false
	effectiveManager := ""
	var retiredHolders []RetiredHolderTarget

	if client != nil {
		probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if hello, helloErr := client.Hello(probeCtx, HelloParams{}); helloErr == nil {
			if hello.LoginSession != nil && hello.LoginSession.GUI != nil {
				hasCoreGUI = true
				coreGUI = *hello.LoginSession.GUI
				if coreGUI {
					effectiveManager = "Aqua"
				} else {
					effectiveManager = "Background"
				}
			}
		}
		if status, statusErr := client.ServerStatus(probeCtx); statusErr == nil {
			hasCoreStatus = true
			if hasCoreGUI {
				retiredHolders = collectRetiredHolderTargets(coreGUI, status, inspectProc)
			}
		}
	}

	coreConfirmed := hasCoreGUI && hasCoreStatus
	if effectiveManager == "" {
		effectiveManager = "unknown"
	}

	return SessionProbeResult{
		Status: LoginSessionStatus{
			GUI:               coreGUI,
			ManagerName:       effectiveManager,
			RetiredSSHHolders: len(retiredHolders),
		},
		HostManagerName: hostManager,
		HostIsGUI:       hostIsGUI,
		CoreConfirmed:   coreConfirmed,
		RetiredHolders:  retiredHolders,
	}, nil
}

func runLaunchctlManagerName(ctx context.Context) (string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, launchctlTimeout)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, "/bin/launchctl", "managername")
	process.Prepare(cmd)
	output, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("launchctl managername: %w", err)
	}
	return strings.TrimSpace(string(output)), nil
}

func restartHerdrCoreServer(ctx context.Context, client SessionClient) error {
	if client == nil {
		return errors.New("herdr-core client is unavailable")
	}
	restartCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	var stopRes StopResult
	if err := client.Call(restartCtx, "server.restart", ServerRestartParams{}, &stopRes); err != nil {
		return err
	}
	return nil
}

// collectRetiredHolderTargets identifies non-current PTY holders that still own
// live terminals, plus the current holder when the core itself is running in a
// non-GUI session so its terminals are handed off after restart.
func collectRetiredHolderTargets(
	coreGUI bool,
	status StatusResult,
	inspectProc func(pid int) (darwinProcessIdentity, error),
) []RetiredHolderTarget {
	seen := make(map[uint32]struct{})
	var targets []RetiredHolderTarget
	addHolder := func(holder HolderInfo) {
		if holder.PID <= 1 || holder.PID > math.MaxInt32 {
			return
		}
		if _, exists := seen[holder.PID]; exists {
			return
		}
		seen[holder.PID] = struct{}{}
		target := RetiredHolderTarget{
			PID:       holder.PID,
			Instance:  strings.TrimSpace(holder.Instance),
			Terminals: holder.Terminals,
		}
		if inspectProc != nil {
			if ident, err := inspectProc(int(holder.PID)); err == nil && ident.HasStartTime {
				target.StartTimeSec = ident.StartTimeSec
				target.StartTimeUsec = ident.StartTimeUsec
				target.HasStartTime = true
			}
		}
		targets = append(targets, target)
	}
	for _, holder := range status.Holders {
		if holder.Terminals == 0 {
			continue
		}
		if !holder.Current || !coreGUI {
			addHolder(holder)
		}
	}
	if !coreGUI && status.Holder != nil && status.Holder.Terminals > 0 {
		addHolder(*status.Holder)
	}
	return targets
}
