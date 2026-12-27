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
	if target == DaemonModeGatewayOnly {
		d.mode = DaemonModeGatewayOnly
		connCancel := d.connCancel
		d.modeMu.Unlock()

		d.setGatewayState(GatewayStateGatewayOnly)
		if connCancel != nil {
			connCancel()
		}
		d.suspendFullModeSubsystems(ctx)
		if d.onModeChange != nil {
			d.onModeChange(DaemonModeGatewayOnly)
		}
		d.signalModeChanged()
		slog.Info("daemon.mode.changed", "mode", DaemonModeGatewayOnly)
		return d.ModeStatus(), nil
	}

	runCtx := d.runCtx
	explicitWR := d.explicitWorldRadio
	explicitAV := d.explicitAtlasVideos
	d.modeMu.Unlock()

	// Returning to full mode: restore non-model subsystems before committing
	// the mode transition so a gateway start failure rolls back cleanly and
	// reports the real error and mode to the caller.
	if runCtx != nil && runCtx.Err() == nil {
		if err := d.startFullModeSubsystemsLocked(runCtx, true); err != nil {
			return d.ModeStatus(), err
		}
	} else {
		var preErrs []error
		if explicitWR != nil && explicitWR.Closed() {
			preErrs = append(preErrs, errors.New("start world radio gateway: world radio gateway is closed"))
		}
		if explicitAV != nil && explicitAV.Closed() {
			preErrs = append(preErrs, errors.New("start atlas videos gateway: atlas videos gateway is closed"))
		}
		if len(preErrs) > 0 {
			return d.ModeStatus(), errors.Join(preErrs...)
		}
		d.modeMu.Lock()
		d.mode = DaemonModeFull
		d.modeMu.Unlock()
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
	_ = d.startFullModeSubsystemsLocked(runCtx, false)
}

func (d *Daemon) startFullModeSubsystemsLocked(runCtx context.Context, strict bool) error {
	if d == nil || runCtx == nil || runCtx.Err() != nil {
		if strict && runCtx != nil && runCtx.Err() != nil {
			return runCtx.Err()
		}
		return nil
	}
	d.modeMu.Lock()
	if !strict && d.mode == DaemonModeGatewayOnly {
		d.modeMu.Unlock()
		return nil
	}
	wr := d.worldRadio
	explicitWR := d.explicitWorldRadio != nil
	wrAirGapped := d.worldRadioAirGapped
	av := d.atlasVideos
	explicitAV := d.explicitAtlasVideos != nil
	avAirGapped := d.atlasVideosAirGapped
	stateDir := d.stateDirectory
	allowedOrigins := d.worldRadioAllowedOrigins
	d.modeMu.Unlock()

	createdWR := false
	if wr == nil && !explicitWR && stateDir != "" {
		wr = resolveDefaultWorldRadio(d, nil, allowedOrigins)
		createdWR = wr != nil
	}
	createdAV := false
	if av == nil && !explicitAV && stateDir != "" {
		av = resolveDefaultAtlasVideos(d, nil, allowedOrigins)
		createdAV = av != nil
	}

	var startErrs []error
	wrStartedHere := false
	if wr != nil {
		if wrAirGapped {
			wr.SetAirGapped(true)
		}
		if stateDir != "" || explicitWR {
			wasRunning := wr.BaseURL() != ""
			if err := wr.Start(); err != nil {
				slog.Warn("world_radio.gateway_start_failed", "error", err)
				startErrs = append(startErrs, fmt.Errorf("start world radio gateway: %w", err))
			} else if !wasRunning {
				wrStartedHere = true
			}
		}
	}
	avStartedHere := false
	if av != nil {
		if avAirGapped {
			av.SetAirGapped(true)
		}
		if stateDir != "" || explicitAV {
			wasRunning := av.BaseURL() != ""
			if err := av.Start(); err != nil {
				slog.Warn("atlas_videos.gateway_start_failed", "error", err)
				startErrs = append(startErrs, fmt.Errorf("start atlas videos gateway: %w", err))
			} else if !wasRunning {
				avStartedHere = true
			}
		}
	}

	rollbackGateways := func() {
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer rbCancel()
		if wr != nil {
			if createdWR {
				_ = wr.Close(rbCtx)
			} else if wrStartedHere {
				_ = wr.Stop(rbCtx)
			}
		}
		if av != nil {
			if createdAV {
				_ = av.Close(rbCtx)
			} else if avStartedHere {
				_ = av.Stop(rbCtx)
			}
		}
	}

	if strict && len(startErrs) > 0 {
		rollbackGateways()
		return errors.Join(startErrs...)
	}

	d.modeMu.Lock()
	if strict && runCtx.Err() != nil {
		d.modeMu.Unlock()
		rollbackGateways()
		return runCtx.Err()
	}
	if !strict && d.mode == DaemonModeGatewayOnly {
		d.modeMu.Unlock()
		rollbackGateways()
		return nil
	}
	if createdWR {
		d.worldRadio = wr
	}
	postWRAirGap := d.worldRadioAirGapped
	if createdAV {
		d.atlasVideos = av
	}
	postAVAirGap := d.atlasVideosAirGapped
	if strict {
		d.mode = DaemonModeFull
	}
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

	if createdWR && postWRAirGap != wrAirGapped {
		wr.SetAirGapped(postWRAirGap)
	}
	if createdAV && postAVAirGap != avAirGapped {
		av.SetAirGapped(postAVAirGap)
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
	return nil
}

// stopFullModeSubsystems performs terminal full-mode teardown when Daemon.Run
// exits, permanently closing both default and explicitly injected gateways.
func (d *Daemon) stopFullModeSubsystems(ctx context.Context) {
	d.teardownFullModeSubsystems(ctx, true)
}

// suspendFullModeSubsystems pauses full-mode subsystems for a reversible
// transition into gateway_only mode: default daemon-owned gateways are closed
// and cleared so they rebuild on return to full mode, while explicitly injected
// gateways are reversibly stopped so they remain restartable across round-trips.
func (d *Daemon) suspendFullModeSubsystems(ctx context.Context) {
	d.teardownFullModeSubsystems(ctx, false)
}

func (d *Daemon) teardownFullModeSubsystems(ctx context.Context, finalClose bool) {
	if d == nil {
		return
	}
	d.modeMu.Lock()
	meshCancel := d.meshCancel
	meshDone := d.meshDone
	d.meshCancel = nil
	d.meshDone = nil

	wr := d.worldRadio
	explicitWR := d.explicitWorldRadio != nil
	if !explicitWR {
		d.worldRadio = nil
	}
	av := d.atlasVideos
	explicitAV := d.explicitAtlasVideos != nil
	if !explicitAV {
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
		if finalClose || !explicitWR {
			_ = wr.Close(closeCtx)
		} else {
			_ = wr.Stop(closeCtx)
		}
		closeCancel()
	}
	if av != nil {
		closeCtx, closeCancel := context.WithTimeout(baseCtx, closeTimeout)
		if finalClose || !explicitAV {
			_ = av.Close(closeCtx)
		} else {
			_ = av.Stop(closeCtx)
		}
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
