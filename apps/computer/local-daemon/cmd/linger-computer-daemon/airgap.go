package main

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	daemonctl "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func initDaemonAirgap(environment map[string]string) map[string]string {
	airgap.InitFromEnvOrFile(strings.TrimSpace(environment["LINGER_HOME"]))
	airgap.InstallDefaultTransportGuard(&networkactivity.Device, "sync", "unknown")
	if airgap.Enabled() {
		computerconfig.ClearRuntimeProxyOverride()
	}
	return environment
}

func wireDesktopAirgapHandlers(bridge *desktopBridge, desktop *desktopChannel, controller *controlController) {
	if bridge != nil {
		bridge.SetAirgapAndModuleHandlers(controller.applyAirgapFromDesktop, controller.applyModuleFromDesktop)
		bridge.SetDaemonModeHandler(controller.applyDaemonModeFromDesktop)
		return
	}
	if desktop != nil {
		desktop.onAirgapSet = controller.applyAirgapFromDesktop
		desktop.onModuleSet = controller.applyModuleFromDesktop
		desktop.onDaemonModeSet = controller.applyDaemonModeFromDesktop
	}
}

func (c *controlController) AirgapStatus(_ context.Context) (any, error) {
	return airgap.Snapshot(), nil
}

func (c *controlController) SetAirgap(_ context.Context, req daemonctl.AirgapRequest) (any, error) {
	source := req.Source
	if source == "" {
		source = "cli"
	}
	snap, err := airgap.SetEnabled(req.Enabled, source, true)
	if err == nil {
		if req.Enabled {
			computerconfig.ClearRuntimeProxyOverride()
		}
		if c.daemon != nil {
			c.daemon.SetWorldRadioAirGapped(req.Enabled)
			c.daemon.SetAtlasVideosAirGapped(req.Enabled)
		}
	}
	return snap, err
}

func (c *controlController) applyAirgapFromDesktop(enabled bool, source string) error {
	_, err := airgap.SetEnabled(enabled, source, false)
	if err == nil {
		if enabled {
			computerconfig.ClearRuntimeProxyOverride()
		}
		if c.daemon != nil {
			c.daemon.SetWorldRadioAirGapped(enabled)
			c.daemon.SetAtlasVideosAirGapped(enabled)
		}
	}
	return err
}

func (c *controlController) applyModuleFromDesktop(module string, enabled bool) error {
	if module == "computer-automation" && c.daemon != nil {
		c.daemon.SetComputerAutomationEnabled(enabled)
	}
	return nil
}

func (c *controlController) DaemonModeStatus(_ context.Context) (any, error) {
	if c.daemon == nil {
		return map[string]any{"mode": "full", "gateway_state": "connecting", "running": 0, "model_invokes": 0}, nil
	}
	return c.daemon.ModeStatus(), nil
}

func (c *controlController) SetDaemonMode(ctx context.Context, req daemonctl.DaemonModeRequest) (any, error) {
	if c.daemon == nil {
		return nil, context.Canceled
	}
	return c.daemon.SetMode(ctx, req.Mode)
}

func (c *controlController) applyDaemonModeFromDesktop(mode string) (string, int, int, error) {
	if c.daemon == nil {
		return "", 0, 0, context.Canceled
	}
	status, err := c.daemon.SetMode(context.Background(), mode)
	return status.Mode, status.Running, status.ModelInvokes, err
}

func (b *desktopBridge) SetDaemonModeHandler(onDaemonModeSet func(mode string) (string, int, int, error)) {
	b.mu.Lock()
	b.onDaemonModeSet = onDaemonModeSet
	b.mu.Unlock()
}

func (b *desktopBridge) handleDaemonModeSetLine(client *desktopBridgeClient, line desktopLine) {
	cb := b.onDaemonModeSet
	b.mu.Unlock()
	ack := handleDaemonModeLine(line, cb)
	if line.ID != "" {
		_ = b.writeClientJSON(client, "daemon_mode.ack", ack)
	}
}

func (b *desktopBridge) SetAirgapAndModuleHandlers(
	onAirgapSet func(enabled bool, source string) error,
	onModuleSet func(module string, enabled bool) error,
) {
	b.mu.Lock()
	b.onAirgapSet = onAirgapSet
	b.onModuleSet = onModuleSet
	b.mu.Unlock()
}

func (b *desktopBridge) handleAirgapSetLine(client *desktopBridgeClient, line desktopLine) {
	cb := b.onAirgapSet
	b.mu.Unlock()
	if line.Enabled != nil && cb != nil {
		_ = cb(*line.Enabled, line.Source)
	}
	if line.ID != "" {
		snap := airgap.Snapshot()
		_ = b.writeClientJSON(client, "airgap.ack", map[string]any{
			"type":          "airgap.ack",
			"id":            line.ID,
			"enabled":       snap.Enabled,
			"blocked_count": snap.BlockedCount,
		})
	}
}

func (b *desktopBridge) handleModuleSetLine(client *desktopBridgeClient, line desktopLine) {
	cb := b.onModuleSet
	b.mu.Unlock()
	ok := true
	if line.Enabled != nil && line.Module != "" && cb != nil {
		ok = cb(line.Module, *line.Enabled) == nil
	}
	if line.ID != "" {
		_ = b.writeClientJSON(client, "module.ack", map[string]any{
			"type": "module.ack",
			"id":   line.ID,
			"ok":   ok,
		})
	}
}
