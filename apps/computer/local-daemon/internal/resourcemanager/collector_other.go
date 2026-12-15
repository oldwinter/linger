//go:build !darwin && !linux && !windows

package resourcemanager

import (
	"errors"
	"runtime"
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

func lookupSingleProcessBasicPlatform(int) (int64, int64, bool) {
	return 0, 0, false
}

func verifyProcessIdentityPlatform(_ int, _ int64) bool {
	return false
}

func signalVerifiedProcessPlatform(_ int, _ int64, _ bool) error {
	return errors.New("process signaling is unsupported on this platform")
}

func signalProcessPlatform(_ int, _ bool) error {
	return errors.New("process signaling is unsupported on this platform")
}

func signalProcessGroupPlatform(_ int, _ bool) error {
	return errors.New("process group signaling is unsupported on this platform")
}
