//go:build darwin

package herdrcore

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	launchctlTimeout        = 2 * time.Second
	restartStopWaitTimeout  = 1500 * time.Millisecond
	restartStopPollInterval = 100 * time.Millisecond
	serverStartTimeout      = 10 * time.Second
	serverStartRetryDelay   = 250 * time.Millisecond
)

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
	return detectLoginSessionDarwinWith(ctx, client, uint32(os.Getuid()), runLaunchctlManagerName, inspectDarwinProcess)
}

func detectLoginSessionDarwinWith(
	ctx context.Context,
	client SessionClient,
	selfUID uint32,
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
	holdersUnconfirmed := true
	var liveTerminals uint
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
			liveTerminals = status.Live
			holdersUnconfirmed = status.Holders == nil
			if hasCoreGUI && !holdersUnconfirmed {
				retiredHolders = collectRetiredHolderTargets(coreGUI, status, selfUID, inspectProc)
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
		HostManagerName:    hostManager,
		HostIsGUI:          hostIsGUI,
		CoreConfirmed:      coreConfirmed,
		HoldersUnconfirmed: holdersUnconfirmed,
		LiveTerminals:      liveTerminals,
		RetiredHolders:     retiredHolders,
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
	return restartHerdrCoreServerWith(
		ctx,
		client,
		runHerdrCoreServerStartDarwin,
		func(socketPath string) bool {
			return socketPath != "" && validateUnixSocket(socketPath) == nil
		},
	)
}

func restartHerdrCoreServerWith(
	ctx context.Context,
	client SessionClient,
	startServer func(ctx context.Context, executable, session string, extraEnv []string) error,
	socketExists func(socketPath string) bool,
) error {
	if client == nil {
		return errors.New("herdr-core client is unavailable")
	}
	restartCtx, cancel := context.WithTimeout(ctx, serverStartTimeout)
	defer cancel()
	var stopRes StopResult
	restartErr := client.Call(restartCtx, "server.restart", ServerRestartParams{}, &stopRes)

	// Extract executable/session/env from concrete *Client so explicit repair
	// starts the replacement server inside this verified Aqua GUI login session.
	// In hc 0.1.21, server.restart stops a zero-holder core without restarting
	// it and may otherwise re-exec inside the old Background session.
	var executable, session, socketPath string
	var extraEnv []string
	if concrete, ok := client.(*Client); ok && concrete != nil {
		executable = strings.TrimSpace(concrete.Executable)
		session = strings.TrimSpace(concrete.Session)
		socketPath = strings.TrimSpace(concrete.Socket)
		extraEnv = concrete.Environment
	}
	if executable == "" {
		return restartErr
	}

	// Wait briefly for the old Background server to release its socket before
	// starting the replacement server inside the current Aqua session.
	if socketPath != "" && socketExists != nil {
		deadline := time.Now().Add(restartStopWaitTimeout)
		for socketExists(socketPath) && time.Now().Before(deadline) {
			timer := time.NewTimer(restartStopPollInterval)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}
	}

	if startServer == nil {
		return restartErr
	}
	startErr := startServer(ctx, executable, session, extraEnv)
	if startErr != nil {
		// One short retry handles a transient shutdown lock while the old server exits.
		timer := time.NewTimer(serverStartRetryDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		startErr = startServer(ctx, executable, session, extraEnv)
	}
	if startErr != nil {
		if socketPath != "" && socketExists != nil && socketExists(socketPath) {
			// A replacement server came up concurrently; let post-repair verification
			// confirm whether it is actually running in Aqua.
			return nil
		}
		if restartErr != nil {
			return fmt.Errorf("server.restart: %v; server start: %w", restartErr, startErr)
		}
		return startErr
	}
	return nil
}

func runHerdrCoreServerStartDarwin(ctx context.Context, executable, session string, extraEnv []string) error {
	if strings.TrimSpace(executable) == "" {
		return errors.New("herdr-core executable path is empty")
	}
	startCtx, cancel := context.WithTimeout(ctx, serverStartTimeout)
	defer cancel()
	cmd := exec.CommandContext(startCtx, executable, "server", "start")
	process.Prepare(cmd)
	env := append([]string(nil), os.Environ()...)
	env = append(env, extraEnv...)
	if session != "" && session != DefaultSession && isValidSessionName(session) {
		env = append(env, "HC_SESSION="+session)
	}
	cmd.Env = env
	output, err := cmd.CombinedOutput()
	if err != nil {
		detail := strings.TrimSpace(string(output))
		if detail != "" {
			return fmt.Errorf("hc server start: %w (%s)", err, detail)
		}
		return fmt.Errorf("hc server start: %w", err)
	}
	return nil
}

// collectRetiredHolderTargets identifies non-current PTY holders that still own
// live terminals, plus the current holder when the core itself is running in a
// non-GUI session so its terminals are handed off after restart.
// Continuity fingerprints (start time + UID) are recorded only when OS process
// inspection positively confirms ownership and executable name.
func collectRetiredHolderTargets(
	coreGUI bool,
	status StatusResult,
	selfUID uint32,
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
			if ident, err := inspectProc(int(holder.PID)); err == nil &&
				ident.HasStartTime &&
				ident.UID == selfUID &&
				isHerdrCoreHolderComm(ident.Comm) {
				target.UID = ident.UID
				target.HasUID = true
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
