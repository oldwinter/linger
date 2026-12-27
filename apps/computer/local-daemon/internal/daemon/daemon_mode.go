package daemon

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
)

// Canonical Daemon operating modes.
const (
	// DaemonModeFull runs the full Runner Gateway WebSocket loop alongside
	// local model services, telemetry, and auxiliary host gateways.
	DaemonModeFull = "full"
	// DaemonModeGatewayOnly suspends the Runner Gateway WebSocket reconnect loop
	// and non-model background subsystems (mesh loop, World Radio, Atlas Videos,
	// CUA/Playwright automation, herdr watchers, runtime monitors) while keeping
	// local models, oMLX, speech/TTS, ResourceManager, control.sock, desktopBridge,
	// airgap/networkactivity, and Unified Gateway 100% hot with zero reload.
	DaemonModeGatewayOnly = "gateway_only"
)

// GatewayStateGatewayOnly is reported while the Daemon is intentionally parked
// in slim gateway_only mode with Runner Gateway WebSocket connections paused.
const GatewayStateGatewayOnly = "gateway-only"

// DaemonModeStatus summarizes the Daemon's current operating mode and active
// workload counts used by Desktop before switching into Gateway Mode.
type DaemonModeStatus struct {
	Mode                  string `json:"mode"`
	GatewayState          string `json:"gateway_state"`
	StandaloneGatewayOnly bool   `json:"standalone_gateway_only,omitempty"`
	Running               int    `json:"running"`
	ModelInvokes          int    `json:"model_invokes"`
}

// NormalizeDaemonMode validates and canonicalizes a daemon runtime mode name.
func NormalizeDaemonMode(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", DaemonModeFull:
		return DaemonModeFull, nil
	case DaemonModeGatewayOnly:
		return DaemonModeGatewayOnly, nil
	default:
		return "", fmt.Errorf("unsupported daemon mode %q (expected %q or %q)", raw, DaemonModeFull, DaemonModeGatewayOnly)
	}
}

// DaemonMode returns the Daemon's current operating mode ("full" or "gateway_only").
func (d *Daemon) DaemonMode() string {
	if d == nil {
		return DaemonModeFull
	}
	d.modeMu.Lock()
	defer d.modeMu.Unlock()
	if d.mode == "" {
		return DaemonModeFull
	}
	return d.mode
}

// StandaloneGatewayOnly reports whether this Daemon is locked to zero-TeamHub
// standalone gateway mode.
func (d *Daemon) StandaloneGatewayOnly() bool {
	if d == nil {
		return false
	}
	return d.standaloneGatewayOnly
}

// ModeStatus returns the current mode and live operation/model-invoke counts.
func (d *Daemon) ModeStatus() DaemonModeStatus {
	if d == nil {
		return DaemonModeStatus{Mode: DaemonModeFull}
	}
	return DaemonModeStatus{
		Mode:                  d.DaemonMode(),
		GatewayState:          d.GatewayState(),
		StandaloneGatewayOnly: d.standaloneGatewayOnly,
		Running:               d.ActiveOperationCount(),
		ModelInvokes:          d.ActiveModelInvokeCount(),
	}
}

// SetMode transitions the Daemon reversibly between "full" and "gateway_only".
// Entering "gateway_only" immediately closes any active Runner Gateway stream,
// parks the reconnect loop with zero redial spam, and suspends non-model
// subsystems while leaving local model engines and Unified Gateway untouched.
// Returning to "full" idempotently resumes the Runner Gateway loop and
// suspended subsystems without leaking or duplicating goroutines.
func (d *Daemon) SetMode(ctx context.Context, rawMode string) (DaemonModeStatus, error) {
	if d == nil {
		return DaemonModeStatus{}, errors.New("daemon is nil")
	}
	target, err := NormalizeDaemonMode(rawMode)
	if err != nil {
		return d.ModeStatus(), err
	}
	if strings.TrimSpace(rawMode) == "" {
		return d.ModeStatus(), errors.New("mode is required")
	}
	if d.standaloneGatewayOnly && target == DaemonModeFull {
		return d.ModeStatus(), errors.New("daemon is running in standalone_gateway_only mode; configure a TeamHub connection before switching to full mode")
	}

	d.modeTransitionMu.Lock()
	defer d.modeTransitionMu.Unlock()

	d.modeMu.Lock()
	current := d.mode
	if current == "" {
		current = DaemonModeFull
	}
	if current == target {
		d.modeMu.Unlock()
		return d.ModeStatus(), nil
	}
	d.mode = target
	connCancel := d.connCancel
	runCtx := d.runCtx
	d.modeMu.Unlock()

	if target == DaemonModeGatewayOnly {
		d.setGatewayState(GatewayStateGatewayOnly)
		if connCancel != nil {
			connCancel()
		}
		d.stopFullModeSubsystems(ctx)
		if d.onModeChange != nil {
			d.onModeChange(DaemonModeGatewayOnly)
		}
		d.signalModeChanged()
		slog.Info("daemon.mode.changed", "mode", DaemonModeGatewayOnly)
		return d.ModeStatus(), nil
	}

	// Returning to full mode: restore non-model subsystems idempotently, then
	// wake Run() so the Runner Gateway WebSocket loop reconnects immediately.
	if runCtx != nil && runCtx.Err() == nil {
		d.startFullModeSubsystems(runCtx)
	}
	if d.onModeChange != nil {
		d.onModeChange(DaemonModeFull)
	}
	d.signalModeChanged()
	slog.Info("daemon.mode.changed", "mode", DaemonModeFull)
	return d.ModeStatus(), nil
}

func (d *Daemon) signalModeChanged() {
	if d == nil || d.modeChanged == nil {
		return
	}
	select {
	case d.modeChanged <- struct{}{}:
	default:
	}
}

func (d *Daemon) startFullModeSubsystems(runCtx context.Context) {
	if d == nil || runCtx == nil || runCtx.Err() != nil {
		return
	}
	d.modeMu.Lock()
	if d.mode == DaemonModeGatewayOnly {
		d.modeMu.Unlock()
		return
	}
	if d.worldRadio == nil && d.explicitWorldRadio == nil && d.stateDirectory != "" {
		d.worldRadio = resolveDefaultWorldRadio(d, nil, d.worldRadioAllowedOrigins)
	}
	wr := d.worldRadio
	wrAirGapped := d.worldRadioAirGapped
	if d.atlasVideos == nil && d.explicitAtlasVideos == nil && d.stateDirectory != "" {
		d.atlasVideos = resolveDefaultAtlasVideos(d, nil, d.worldRadioAllowedOrigins)
	}
	av := d.atlasVideos
	avAirGapped := d.atlasVideosAirGapped
	needMesh := d.localAiControl != nil && d.meshDone == nil
	var meshCtx context.Context
	var meshDone chan struct{}
	if needMesh {
		var meshCancel context.CancelFunc
		meshCtx, meshCancel = context.WithCancel(runCtx)
		meshDone = make(chan struct{})
		d.meshCancel = meshCancel
		d.meshDone = meshDone
	}
	restoreAutomation := d.automationPrefEnabled
	d.modeMu.Unlock()

	if wr != nil {
		if wrAirGapped {
			wr.SetAirGapped(true)
		}
		if d.stateDirectory != "" {
			if err := wr.Start(); err != nil {
				slog.Warn("world_radio.gateway_start_failed", "error", err)
			}
		}
	}
	if av != nil {
		if avAirGapped {
			av.SetAirGapped(true)
		}
		if d.stateDirectory != "" {
			if err := av.Start(); err != nil {
				slog.Warn("atlas_videos.gateway_start_failed", "error", err)
			}
		}
	}
	if needMesh {
		go func() {
			defer close(meshDone)
			d.localAiControl.RunAdaptiveComputeMeshLoop(meshCtx)
		}()
	}
	d.ensureRunScopedIdleMemorySweeper(runCtx)
	if restoreAutomation {
		if controller, ok := d.localTools.(computerUseController); ok {
			controller.SetComputerAutomationEnabled(true)
		}
	}
}

func (d *Daemon) stopFullModeSubsystems(ctx context.Context) {
	if d == nil {
		return
	}
	d.modeMu.Lock()
	meshCancel := d.meshCancel
	meshDone := d.meshDone
	d.meshCancel = nil
	d.meshDone = nil

	wr := d.worldRadio
	if d.explicitWorldRadio == nil {
		d.worldRadio = nil
	}
	av := d.atlasVideos
	if d.explicitAtlasVideos == nil {
		d.atlasVideos = nil
	}
	d.modeMu.Unlock()

	if meshCancel != nil {
		meshCancel()
	}
	if meshDone != nil {
		<-meshDone
	}
	d.stopRunScopedIdleMemorySweeper()

	closeTimeout := 2 * time.Second
	baseCtx := ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	if wr != nil {
		closeCtx, closeCancel := context.WithTimeout(baseCtx, closeTimeout)
		_ = wr.Close(closeCtx)
		closeCancel()
	}
	if av != nil {
		closeCtx, closeCancel := context.WithTimeout(baseCtx, closeTimeout)
		_ = av.Close(closeCtx)
		closeCancel()
	}
	// Suspend computer-use driver/Playwright without altering the user's saved
	// automationPrefEnabled preference so exiting Gateway Mode restores it.
	if controller, ok := d.localTools.(computerUseController); ok {
		controller.SetComputerAutomationEnabled(false)
	}
}

func (d *Daemon) setActiveConnCancel(cancel context.CancelFunc) {
	d.modeMu.Lock()
	d.connCancel = cancel
	d.modeMu.Unlock()
}

func (d *Daemon) waitWhileGatewayOnly(ctx context.Context) bool {
	if d.DaemonMode() != DaemonModeGatewayOnly {
		return false
	}
	d.setGatewayState(GatewayStateGatewayOnly)
	for d.DaemonMode() == DaemonModeGatewayOnly {
		select {
		case <-ctx.Done():
			return true
		case <-d.modeChanged:
		}
	}
	return false
}
