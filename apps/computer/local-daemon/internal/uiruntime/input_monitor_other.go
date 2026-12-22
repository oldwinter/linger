//go:build !darwin && !windows

package uiruntime

type noopInputMonitor struct{}

func newPlatformInputMonitor(_ func(int) bool) InputMonitor {
	return noopInputMonitor{}
}

func (noopInputMonitor) Start(_ func(InputSignal)) (bool, error) {
	return true, nil
}

func (noopInputMonitor) StartWithHealth(_ func(InputSignal), _ func(MonitorStatusEvent)) (MonitorStatusEvent, error) {
	return MonitorStatusEvent{
		Health: MonitorHealthUnavailable,
		Reason: "unsupported_platform",
	}, nil
}

func (noopInputMonitor) Stop() {}
