//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"fmt"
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
func DetectLoginSession(ctx context.Context, client SessionClient) (*LoginSessionStatus, error) {
	probe, err := detectLoginSessionDarwin(ctx, client)
	if err != nil {
		return nil, err
	}
	status := probe.Status
	return &status, nil
}

func detectLoginSessionDarwin(ctx context.Context, client SessionClient) (SessionProbeResult, error) {
	return detectLoginSessionDarwinWith(ctx, client, runLaunchctlManagerName)
}

func detectLoginSessionDarwinWith(
	ctx context.Context,
	client SessionClient,
	queryManagerName func(context.Context) (string, error),
) (SessionProbeResult, error) {
	hostManager, err := queryManagerName(ctx)
	hostManager = strings.TrimSpace(hostManager)
	if err != nil && hostManager == "" {
		hostManager = "Background"
	}
	hostIsGUI := strings.EqualFold(hostManager, "Aqua")

	coreGUI := hostIsGUI
	effectiveManager := hostManager
	var retiredPIDs []uint32

	if client != nil {
		probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		if hello, helloErr := client.Hello(probeCtx, HelloParams{}); helloErr == nil {
			if hello.LoginSession != nil && hello.LoginSession.GUI != nil {
				coreGUI = *hello.LoginSession.GUI
				if coreGUI {
					if effectiveManager == "" || strings.EqualFold(effectiveManager, "Background") {
						effectiveManager = "Aqua"
					}
				} else {
					effectiveManager = "Background"
				}
			}
		}
		if status, statusErr := client.ServerStatus(probeCtx); statusErr == nil {
			retiredPIDs = collectRetiredHolderPIDs(coreGUI, status)
		}
	}

	if effectiveManager == "" {
		if coreGUI {
			effectiveManager = "Aqua"
		} else {
			effectiveManager = "Background"
		}
	}

	return SessionProbeResult{
		Status: LoginSessionStatus{
			GUI:               coreGUI,
			ManagerName:       effectiveManager,
			RetiredSSHHolders: len(retiredPIDs),
		},
		HostManagerName:  hostManager,
		HostIsGUI:        hostIsGUI,
		RetiredHolderPID: retiredPIDs,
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

// collectRetiredHolderPIDs identifies non-current PTY holders that still own
// live terminals, plus the current holder when the core itself is running in a
// non-GUI session so its terminals are handed off after restart.
func collectRetiredHolderPIDs(coreGUI bool, status StatusResult) []uint32 {
	seen := make(map[uint32]struct{})
	var pids []uint32
	addPID := func(pid uint32) {
		if pid <= 1 {
			return
		}
		if _, exists := seen[pid]; exists {
			return
		}
		seen[pid] = struct{}{}
		pids = append(pids, pid)
	}
	for _, holder := range status.Holders {
		if holder.Terminals == 0 {
			continue
		}
		if !holder.Current || !coreGUI {
			addPID(holder.PID)
		}
	}
	if !coreGUI && status.Holder != nil && status.Holder.Terminals > 0 {
		addPID(status.Holder.PID)
	}
	return pids
}
