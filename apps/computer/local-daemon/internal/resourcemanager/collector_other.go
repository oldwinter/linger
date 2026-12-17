//go:build !darwin && !linux && !windows

package resourcemanager

import (
	"errors"
	"runtime"

	otherproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func sampleHostExtrasPlatform() hostExtras {
	return hostExtras{CPUCores: max(runtime.NumCPU(), 1)}
}

func scanHostProcessesPlatform() ([]rawOSProcess, error) {
	return nil, nil
}

func isPIDAlivePlatform(int) bool {
	return true
}

func lookupProcessStartTimeMsPlatform(int) (int64, bool) {
	return 0, false
}

func lookupSingleProcessBasicPlatform(int) (int64, string, int64, bool) {
	return 0, "", 0, false
}

func inspectLiveProcessPlatform(int) (rawOSProcess, bool) {
	return rawOSProcess{}, false
}

func probeProcessIdentityPlatform(_ int, _ int64) otherproc.ProcessProbeStatus {
	return otherproc.ProbeUnknown
}

func verifyProcessIdentityPlatform(_ int, _ int64) bool {
	return false
}

func signalVerifiedProcessAtomicPlatform(
	_ int,
	_ int64,
	_ bool,
	_ func(send func() error) error,
) error {
	return errors.New("process signaling is unsupported on this platform")
}

func signalProcessPlatform(_ int, _ bool) error {
	return errors.New("process signaling is unsupported on this platform")
}
