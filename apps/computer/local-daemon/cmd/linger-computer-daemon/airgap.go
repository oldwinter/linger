package main

import (
	"context"
	"strings"

	daemonctl "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func initDaemonAirgap(environment map[string]string) map[string]string {
	airgap.InitFromEnvOrFile(strings.TrimSpace(environment["LINGER_HOME"]))
	airgap.InstallDefaultTransportGuard(&networkactivity.Device, "sync", "unknown")
	return environment
}

func wireDesktopAirgapHandlers(bridge *desktopBridge, desktop *desktopChannel, controller *controlController) {
	if bridge != nil {
		bridge.SetAirgapAndModuleHandlers(controller.applyAirgapFromDesktop, controller.applyModuleFromDesktop)
		return
	}
	if desktop != nil {
		desktop.onAirgapSet = controller.applyAirgapFromDesktop
		desktop.onModuleSet = controller.applyModuleFromDesktop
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
	if err == nil && c.daemon != nil {
		c.daemon.SetWorldRadioAirGapped(req.Enabled)
		c.daemon.SetAtlasVideosAirGapped(req.Enabled)
	}
	return snap, err
}

func (c *controlController) applyAirgapFromDesktop(enabled bool, source string) error {
	_, err := airgap.SetEnabled(enabled, source, false)
	if err == nil && c.daemon != nil {
		c.daemon.SetWorldRadioAirGapped(enabled)
		c.daemon.SetAtlasVideosAirGapped(enabled)
	}
	return err
}

func (c *controlController) applyModuleFromDesktop(module string, enabled bool) error {
	if module == "computer-automation" && c.daemon != nil {
		c.daemon.SetComputerAutomationEnabled(enabled)
	}
	return nil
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
