//go:build !darwin

package computemesh

import "context"

// ProbeForegroundContext returns an empty foreground context on platforms
// without a lightweight rootless foreground query; GameModeYieldController
// still evaluates GPU utilization, thermal throttling, and VRAM headroom from
// live system telemetry snapshots.
func ProbeForegroundContext(_ context.Context) ForegroundContext {
	return ForegroundContext{}
}
