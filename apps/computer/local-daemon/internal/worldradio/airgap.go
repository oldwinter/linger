// Package worldradio implements the Local Computer Daemon's loopback World
// Radio streaming gateway, SSRF/Air-Gap enforcement, ICY metadata demuxer,
// volatile RAM audio ring buffer, and 100% on-device Phase 3 AI helpers.
package worldradio

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	airGapConfigFileName = "air-gap.json"
	maxAirGapFileBytes   = 64 << 10
)

// ErrAirGapped reports that outbound World Radio network access is blocked by
// Air-Gapped mode.
var ErrAirGapped = errors.New("world radio outbound streaming is blocked in air-gapped mode")

// AirGapChecker reports whether Air-Gapped zero-egress enforcement is active.
type AirGapChecker interface {
	IsAirGapped() bool
}

// AirGapController extends AirGapChecker with runtime toggling and active
// stream cutoff callbacks.
type AirGapController struct {
	runtimeEnabled atomic.Bool
	stateDir       string
	getenv         func(string) string

	mu        sync.Mutex
	onEnabled []func()
}

// AirGapOptions configures a default AirGapController.
type AirGapOptions struct {
	StateDirectory string
	Getenv         func(string) string
}

// NewAirGapController constructs a defensive AirGapController that checks
// environment variables, runtime Desktop bridge toggles, and an optional
// <StateDirectory>/air-gap.json file.
func NewAirGapController(opts AirGapOptions) *AirGapController {
	getenv := opts.Getenv
	if getenv == nil {
		getenv = os.Getenv
	}
	return &AirGapController{
		stateDir: strings.TrimSpace(opts.StateDirectory),
		getenv:   getenv,
	}
}

// IsAirGapped returns true if any air-gap signal is enabled (runtime toggle,
// environment variable, or <StateDirectory>/air-gap.json).
func (a *AirGapController) IsAirGapped() bool {
	if a == nil {
		return false
	}
	if a.runtimeEnabled.Load() {
		return true
	}
	if a.envAirGapped() {
		return true
	}
	if a.fileAirGapped() {
		return true
	}
	return false
}

// SetAirGapped updates the runtime air-gap toggle. Transitioning to true
// immediately notifies all registered cutoff callbacks so active radio streams
// are cancelled and volatile RAM buffers are zeroed.
func (a *AirGapController) SetAirGapped(enabled bool) {
	if a == nil {
		return
	}
	a.runtimeEnabled.Store(enabled)
	if !enabled {
		return
	}
	a.mu.Lock()
	callbacks := append([]func(){}, a.onEnabled...)
	a.mu.Unlock()
	for _, fn := range callbacks {
		if fn != nil {
			fn()
		}
	}
}

// OnEnabled registers a callback invoked whenever SetAirGapped(true) trips
// Air-Gapped mode at runtime.
func (a *AirGapController) OnEnabled(fn func()) {
	if a == nil || fn == nil {
		return
	}
	a.mu.Lock()
	a.onEnabled = append(a.onEnabled, fn)
	a.mu.Unlock()
}

func (a *AirGapController) envAirGapped() bool {
	if a.getenv == nil {
		return false
	}
	if isAirGapTruthy(a.getenv("LINGER_AIR_GAPPED")) {
		return true
	}
	if isAirGapTruthy(a.getenv("TEAMHUB_ENTERPRISE_STRICT_AIRGAP")) {
		return true
	}
	if isAirGapTruthy(a.getenv("TEAMHUB_COMPANION_AIR_GAPPED")) {
		return true
	}
	return false
}

func (a *AirGapController) fileAirGapped() bool {
	if a.stateDir == "" {
		return false
	}
	path := filepath.Join(a.stateDir, airGapConfigFileName)
	info, err := os.Lstat(path)
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxAirGapFileBytes {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 || len(raw) > maxAirGapFileBytes {
		return false
	}
	var doc struct {
		Enabled bool `json:"enabled"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return false
	}
	return doc.Enabled
}

func isAirGapTruthy(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	return trimmed == "1" || strings.EqualFold(trimmed, "true")
}
