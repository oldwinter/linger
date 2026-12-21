//go:build !darwin && !windows

package uiruntime

type noopInputMonitor struct{}

func newPlatformInputMonitor(_ func(int) bool) InputMonitor {
	return noopInputMonitor{}
}

func (noopInputMonitor) Start(_ func(InputSignal)) (bool, error) {
	return true, nil
}

func (noopInputMonitor) Stop() {}
